/**
 * Live Postgres advisory lock for consolidation.
 *
 * Hermetic `npm test` skips when FACTHOUSE_TEST_POSTGRES_URL is unset.
 * The Linux CI job sets that URL and FACTHOUSE_REQUIRE_POSTGRES=1.
 * Do not key the require flag off CI=true: GitHub sets CI on Windows,
 * which has no Postgres service. Never point this at a real memory store.
 */

import { randomUUID } from "node:crypto";
import { describe, it, expect, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";

const { closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { connectPostgres } = await import("../../src/db/pg-backend.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const {
  acquireLock,
  getLockState,
  releaseLock,
  releaseRun,
  takeStep,
  CONSOLIDATION_ADVISORY_LOCK_KEY,
  STALE_LOCK_MS,
} = await import("../../src/db/consolidation-lock.js");

const liveUrl = process.env.FACTHOUSE_TEST_POSTGRES_URL?.trim();
const requireLive = process.env.FACTHOUSE_REQUIRE_POSTGRES === "1";

let schema = "";
const open: Db[] = [];

afterEach(async () => {
  for (const db of open.splice(0)) {
    await closeDatabase(db).catch(() => undefined);
  }
  if (!liveUrl || !schema) return;
  const admin = await connectPostgres(liveUrl).catch(() => null);
  if (!admin) return;
  try {
    await admin.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    schema = "";
    await closeDatabase(admin).catch(() => undefined);
  }
});

async function connected(): Promise<Db> {
  const db = await connectPostgres(liveUrl as string);
  open.push(db);
  await db.exec(`SET search_path TO ${schema}`);
  return db;
}

describe("postgres consolidation advisory lock", () => {
  it.skipIf(!requireLive)("FACTHOUSE_TEST_POSTGRES_URL is set in CI", () => {
    expect(liveUrl).toBeTruthy();
  });

  describe.skipIf(!liveUrl)("session lock", () => {
    it("skips a second run while the advisory lock is held", async () => {
      schema = `lh_${randomUUID().replace(/-/g, "")}`;
      const setup = await connectPostgres(liveUrl as string);
      open.push(setup);
      await setup.exec(`CREATE SCHEMA ${schema}`);
      await setup.exec(`SET search_path TO ${schema}`);
      await applySchema(setup);

      const holder = await connected();
      const other = await connected();
      expect(await acquireLock(holder, "holder-a")).toBe(true);

      const probe = await connected();
      const denied = (await probe
        .prepare(`SELECT pg_try_advisory_lock(?::bigint) AS locked`)
        .get(CONSOLIDATION_ADVISORY_LOCK_KEY)) as { locked: boolean };
      expect(denied.locked).toBe(false);

      const result = await consolidate(other, {} as never);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("Another Facthouse run (an older version, or import) holds this store");
      expect((await getLockState(holder))?.holder).toBe("holder-a");
      await releaseLock(holder, "holder-a");
    }, 20_000);

    it("step slots take the store key shared and one key per step, on one session per run", async () => {
      schema = `lh_${randomUUID().replace(/-/g, "")}`;
      const setup = await connectPostgres(liveUrl as string);
      open.push(setup);
      await setup.exec(`CREATE SCHEMA ${schema}`);
      await setup.exec(`SET search_path TO ${schema}`);
      await applySchema(setup);

      // Two runs on one handle (the server's scheduler and the assistant's tool).
      const shared = await connected();
      expect(await takeStep(shared, "run-1", "integrate", "server")).toEqual({ held: true });
      expect(await takeStep(shared, "run-2", "extract", "assistant")).toEqual({ held: true });

      const probe = await connected();
      const tryKey = async (key: number): Promise<boolean> => {
        const row = (await probe
          .prepare(`SELECT pg_try_advisory_lock(?::bigint) AS locked`)
          .get(key)) as { locked: boolean };
        if (row.locked) await probe.prepare(`SELECT pg_advisory_unlock(?::bigint)`).run(key);
        return row.locked;
      };
      // An older engine (or import) takes the store key exclusively: refused.
      expect(await tryKey(CONSOLIDATION_ADVISORY_LOCK_KEY)).toBe(false);
      // Run 1 ends: run 2's extract key is still held, on its own session.
      await releaseRun(shared, "run-1");
      expect(await tryKey(CONSOLIDATION_ADVISORY_LOCK_KEY + 1)).toBe(false);
      expect(await tryKey(CONSOLIDATION_ADVISORY_LOCK_KEY + 2)).toBe(true);
      // A live holder the row was wrongly stripped of keeps its step: the key
      // is taken before the row names a run, so another process is refused.
      const row = await getLockState(shared);
      const stripped = JSON.parse(row!.holder) as { steps: Record<string, unknown> };
      delete stripped.steps.extract;
      await shared.prepare(`UPDATE consolidation_lock SET holder = ? WHERE id = 1`).run(JSON.stringify(stripped));
      const other = await connected();
      expect(await takeStep(other, "run-3", "extract", "cli")).toMatchObject({
        held: false,
        busy: { step: "extract", reason: "held" },
      });
      await releaseRun(other, "run-3");

      await releaseRun(shared, "run-2");
      expect(await tryKey(CONSOLIDATION_ADVISORY_LOCK_KEY + 1)).toBe(true);
      expect(await tryKey(CONSOLIDATION_ADVISORY_LOCK_KEY)).toBe(true);
    }, 20_000);

    it("no free connection for the run's lock at integrate's gate: a busy step said plainly, not an error", async () => {
      schema = `lh_${randomUUID().replace(/-/g, "")}`;
      const setup = await connectPostgres(liveUrl as string);
      open.push(setup);
      await setup.exec(`CREATE SCHEMA ${schema}`);
      await setup.exec(`SET search_path TO ${schema}`);
      await applySchema(setup);

      // The store's own connection is live; every second session is refused
      // as at the role's connection limit (53300).
      const { Client } = await import("pg");
      const { attachPostgres } = await import("../../src/db/index.js");
      const client = new Client({ connectionString: liveUrl as string });
      await client.connect();
      await client.query(`SET search_path TO ${schema}`);
      let opens = 0;
      const store = attachPostgres({
        async query(sql, params) {
          const r = await client.query(sql, params ?? []);
          return { rows: r.rows as Record<string, unknown>[], rowCount: r.rowCount ?? r.rows.length };
        },
        async exec(sql) {
          const r = await client.query(sql);
          return { command: (Array.isArray(r) ? r.at(-1)?.command : r.command) as string | undefined };
        },
        async close() {
          await client.end();
        },
        async openSession() {
          opens += 1;
          throw Object.assign(new Error('too many connections for role "fh"'), { code: "53300" });
        },
      });
      open.push(store);
      const { createSession } = await import("../../src/db/sessions.js");
      const { insertSessionFact } = await import("../../src/db/session-facts.js");
      const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
      const { afterRunLines } = await import("../../src/cli/after-run.js");
      const session = await createSession(store, { source_tool: "test-client", project: "app" });
      await insertSessionFact(store, { session_id: session.id, content: "Alex prefers oat milk" });

      const steps = { copy: false, extract: false, integrate: true };
      const result = await consolidate(store, createHeuristicProvider(), undefined, null, steps, { trigger: "cli" });
      expect(opens).toBeGreaterThan(0);
      expect(result.skipped).toBe(true);
      expect(result.stepsBusy).toEqual([
        expect.objectContaining({ step: "integrate", by: "other", reason: "held", noConnection: true }),
      ]);
      const busy = afterRunLines(result, { steps, extractLimit: undefined, choice: "run" }, "C:/Users/alex/.facthouse").filter(
        (l) => l.kind === "busy",
      );
      expect(busy.map((l) => l.text)).toEqual([expect.stringMatching(/no free connection/i)]);
      expect(await getLockState(store)).toBeNull();
    }, 20_000);

    it("frees the advisory lock when the holder's connection closes", async () => {
      schema = `lh_${randomUUID().replace(/-/g, "")}`;
      const setup = await connectPostgres(liveUrl as string);
      open.push(setup);
      await setup.exec(`CREATE SCHEMA ${schema}`);
      await setup.exec(`SET search_path TO ${schema}`);
      await applySchema(setup);

      const holder = await connected();
      expect(await acquireLock(holder, "holder-a")).toBe(true);
      await closeDatabase(holder);
      open.splice(open.indexOf(holder), 1);

      const probe = await connected();
      const freed = (await probe
        .prepare(`SELECT pg_try_advisory_lock(?::bigint) AS locked`)
        .get(CONSOLIDATION_ADVISORY_LOCK_KEY)) as { locked: boolean };
      expect(freed.locked).toBe(true);
      await probe.prepare(`SELECT pg_advisory_unlock(?::bigint)`).run(
        CONSOLIDATION_ADVISORY_LOCK_KEY,
      );

      const other = await connected();
      expect(await acquireLock(other, "holder-b")).toBe(false);
      expect((await getLockState(other))?.holder).toBe("holder-a");
      await releaseLock(other, "holder-b");
    }, 20_000);

    it("takes a stale row only after the advisory lock is held", async () => {
      schema = `lh_${randomUUID().replace(/-/g, "")}`;
      const setup = await connectPostgres(liveUrl as string);
      open.push(setup);
      await setup.exec(`CREATE SCHEMA ${schema}`);
      await setup.exec(`SET search_path TO ${schema}`);
      await applySchema(setup);

      const holder = await connected();
      const other = await connected();
      expect(await acquireLock(holder, "holder-a")).toBe(true);
      const stale = new Date(Date.now() - STALE_LOCK_MS - 5_000).toISOString();
      await holder.prepare(
        `UPDATE consolidation_lock SET started_at = ?, heartbeat_at = ? WHERE id = 1`,
      ).run(stale, stale);

      expect(await acquireLock(other, "holder-b")).toBe(false);
      expect((await getLockState(other))?.holder).toBe("holder-a");

      await closeDatabase(holder);
      open.splice(open.indexOf(holder), 1);

      expect(await acquireLock(other, "holder-b")).toBe(true);
      const state = await getLockState(other);
      expect(state?.holder).toBe("holder-b");
      expect(Date.parse(state!.heartbeat_at!)).toBeGreaterThan(Date.parse(stale));
      await releaseLock(other, "holder-b");
    }, 20_000);
  });
});
