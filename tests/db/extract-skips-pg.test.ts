/**
 * Lines skipped by choice on Postgres (PGlite): migration 37's table, the
 * one recording step, the waiting count, prune and `prune --skipped`, the
 * same as SQLite. Synthetic fixtures only.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { closeDatabase } from "../../src/db/connection.js";
import { insertEvent } from "../../src/db/sessions.js";
import { setConversationExtractThrough, unexaminedEventCount } from "../../src/db/extract-watermarks.js";
import { clearSkips, recordSkippedByChoice, skippedByChoice } from "../../src/db/extract-skips.js";
import { prunableEvents, pruneSkippedEvents } from "../../src/db/prune.js";
import { getSchemaVersion } from "../../src/db/schema.js";
import { readStoreMeta } from "../../src/db/store-guard.js";
import { readExtractBacklog } from "../../src/db/extract-health.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const OLD = (d: number) => new Date(Date.UTC(2020, 2, d)).toISOString();

describe("lines skipped by choice (PGlite)", () => {
  let db: Db;

  beforeAll(async () => {
    db = await openPgliteDatabase();
  }, 60_000);

  afterAll(async () => {
    if (db) await closeDatabase(db);
  });

  it("records, counts, keeps from prune, clears and deletes on request", async () => {
    expect(await getSchemaVersion(db)).toBe(37);
    expect((await readStoreMeta(db)).minWrite).toBe(37);
    const old = await insertEvent(db, { client_session_id: "pg-alex", event_type: "message", role: "user", content: "old line from Alex at Acme", occurred_at: OLD(1) });
    const old2 = await insertEvent(db, { client_session_id: "pg-alex", event_type: "message", role: "user", content: "old line two from Alex at Acme", occurred_at: OLD(2) });
    const recent = await insertEvent(db, { client_session_id: "pg-alex", event_type: "message", role: "user", content: "recent line from Alex at Acme", occurred_at: new Date().toISOString() });
    expect(await unexaminedEventCount(db)).toBe(3);

    const r = await recordSkippedByChoice(db, new Date(Date.now() - 7 * 86_400_000), "init");
    expect(r.lines).toBe(2);
    expect(r.oldest.oldestId).toBe(recent.id);
    expect((await readExtractBacklog(db))?.waiting_at_scan).toBe(1);
    expect(await unexaminedEventCount(db)).toBe(1);
    expect((await skippedByChoice(db))?.lines).toBe(2);
    // Recording again records nothing new.
    expect((await recordSkippedByChoice(db, new Date(Date.now() - 7 * 86_400_000), "init")).lines).toBe(0);

    await setConversationExtractThrough(db, { kind: "client", id: "pg-alex" }, recent.sequence);
    expect((await prunableEvents(db, 0)).events).toBe(1);

    await clearSkips(db, [old2.id]);
    expect((await skippedByChoice(db))?.lines).toBe(1);
    expect((await pruneSkippedEvents(db)).events).toBe(1);
    expect(await skippedByChoice(db)).toBeNull();
    const left = (await db.prepare(`SELECT id FROM session_events ORDER BY sequence`).all()) as Array<{ id: string }>;
    expect(left.map((x) => x.id)).not.toContain(old.id);
  });
});

describe("Postgres: one advisory lock orders recording and extract commits (PGlite)", () => {
  // PGlite has one session, so two transactions cannot contend here; this
  // asserts the lock statement is the first thing each transaction issues.
  it("recording, the walk's commit and the retry's commit each take pg_advisory_xact_lock first", async () => {
    const { consolidate } = await import("../../src/intelligence/consolidate.js");
    const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
    const { EXTRACT_SKIPS_ADVISORY_KEY } = await import("../../src/db/extract-skips.js");
    const db = await openPgliteDatabase();
    try {
      const sql: string[] = [];
      const spied = new Proxy(db, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver) as unknown;
          if (prop === "exec" || prop === "prepare") {
            return (q: string) => {
              sql.push(q);
              return (value as (x: string) => unknown).call(target, q);
            };
          }
          return typeof value === "function" ? (value as (...x: unknown[]) => unknown).bind(target) : value;
        },
      }) as Db;
      const lock = `SELECT pg_advisory_xact_lock(${EXTRACT_SKIPS_ADVISORY_KEY})`;
      const at = (pattern: RegExp) => sql.findIndex((q) => pattern.test(q));
      const old = await insertEvent(db, { client_session_id: "pg-old", event_type: "message", role: "user", content: "old line from Alex at Acme", occurred_at: OLD(1) });
      await insertEvent(db, { client_session_id: "pg-new", event_type: "message", role: "user", content: "new line from Alex at Acme", occurred_at: new Date().toISOString() });
      const provider = {
        ...createHeuristicProvider([]),
        async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
          return { facts: events.map((e) => ({ content: String(e.content), domain_hint: "preferences" })), degraded: false };
        },
      };
      const config = { extraction: { enabled: true, batch_size: 1 }, intelligence: { provider: "cli", api_key: null } } as never;
      await consolidate(spied, provider as never, config, null, { copy: false, extract: true, integrate: false }, {
        extractLimit: null,
        extractSince: new Date(Date.now() - 7 * 86_400_000),
      } as never);
      // Recording: the lock comes before its INSERT into extract_skips.
      const recordLock = sql.indexOf(lock);
      expect(recordLock).toBeGreaterThanOrEqual(0);
      expect(recordLock).toBeLessThan(at(/INSERT OR IGNORE INTO extract_skips/));
      // The walk's commit: a second lock before its clear.
      const walkLock = sql.indexOf(lock, recordLock + 1);
      expect(walkLock).toBeGreaterThan(recordLock);
      expect(walkLock).toBeLessThan(at(/DELETE FROM extract_skips WHERE event_id = ANY/));

      // The retry's commit: a set-aside chunk re-read on request.
      await db.prepare(`DELETE FROM extract_skips`).run();
      await db
        .prepare(
          `INSERT INTO extract_quarantine (kind, conversation_id, start_sequence, end_sequence, consecutive_runs, last_kind, first_failed_at, last_failed_at, quarantined_at)
           VALUES ('client', 'pg-old', ?, ?, 2, 'other', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
        )
        .run(old.sequence, old.sequence);
      await setConversationExtractThrough(db, { kind: "client", id: "pg-old" }, old.sequence);
      sql.length = 0;
      const r = await consolidate(spied, provider as never, config, null, { copy: false, extract: true, integrate: false }, { retryQuarantine: true } as never);
      expect(r.quarantine?.cleared).toBe(1);
      expect(sql.indexOf(lock)).toBeGreaterThanOrEqual(0);
      expect(sql.indexOf(lock)).toBeLessThan(at(/DELETE FROM extract_skips WHERE event_id = ANY/));
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});
