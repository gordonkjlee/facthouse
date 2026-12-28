/**
 * Step slots: who holds which consolidation step (src/db/consolidation-lock.ts).
 *
 * The lock API on its own, one store, no model: hand-over on release, a stop
 * racing a hand-over, stale and foreign entries, one run's heartbeat never
 * refreshing another's, the store-wide holders (import, prune --skipped)
 * still refused by a person-only row, and the last entry out deleting the row.
 * Run ids are synthetic.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import type { Db } from "../../src/db/connection.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const {
  acquireLock,
  announceRun,
  getLockState,
  leaseHeld,
  refreshRunEntries,
  releaseRun,
  releaseStep,
  slotState,
  takeStep,
  waitForStep,
  STALE_LOCK_MS,
  SLOT_WAIT_POLL_MS,
} = await import("../../src/db/consolidation-lock.js");
const { pruneSkippedEvents, SkippedPruneBusyError } = await import("../../src/db/prune.js");
const { machineIdentity } = await import("../../src/process-identity.js");

let db: Db;

beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
});

afterEach(async () => {
  for (const id of ["auto", "person", "third", "a", "b"]) await releaseRun(db, id);
  await closeDatabase(db);
});

type Doc = {
  steps: Record<string, { id: string; by: string; since: string; at: string } | undefined>;
  wants?: Record<string, { id: string } | undefined>;
  people?: Record<string, unknown>;
};

async function doc(): Promise<Doc | null> {
  const state = await getLockState(db);
  return state ? (JSON.parse(state.holder) as Doc) : null;
}

async function writeRow(holder: object): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(`INSERT INTO consolidation_lock (id, holder, started_at, heartbeat_at) VALUES (1, ?, ?, ?)`)
    .run(JSON.stringify({ v: 1, ...holder }), now, now);
}

describe("hand-over", () => {
  it("a holder's release with a live want names the wanter, so a third run finds it held", async () => {
    expect(await takeStep(db, "auto", "extract", "server")).toEqual({ held: true });
    const asked = await takeStep(db, "person", "extract", "cli");
    expect(asked).toMatchObject({ held: false, wait: { step: "extract", by: "server", reason: "held" } });

    const released = await releaseStep(db, "auto", "extract");
    expect(released.handedTo).toMatchObject({ step: "extract", by: "cli", reason: "handed-over" });
    const after = await doc();
    expect(after?.steps.extract?.id).toBe("person");
    expect(after?.wants?.extract).toBeUndefined();

    // No gap: the step went straight to the wanter.
    const third = await takeStep(db, "third", "extract", "cli");
    expect(third).toMatchObject({ held: false, busy: { step: "extract", by: "cli", reason: "held" } });
    expect(await waitForStep(db, "person", "extract")).toEqual({ held: true });
  });

  it("a third run is told who holds the step and since when, never the run that is only waiting", async () => {
    expect(await takeStep(db, "auto", "extract", "server")).toEqual({ held: true });
    const holderSince = (await doc())!.steps.extract!.since;
    await new Promise((r) => setTimeout(r, 5));
    expect(await takeStep(db, "person", "extract", "cli")).toMatchObject({ held: false, wait: { by: "server" } });
    const third = await takeStep(db, "third", "extract", "cli");
    // On ed08066 the third run was told a run "you started" held it: the waiter.
    expect(third).toEqual({ held: false, busy: { step: "extract", by: "server", since: holderSince, reason: "held" } });
  });

  it("a waiter whose want was replaced is told the run holding the step, not the new waiter", async () => {
    expect(await takeStep(db, "auto", "extract", "server")).toEqual({ held: true });
    const holderSince = (await doc())!.steps.extract!.since;
    expect(await takeStep(db, "person", "extract", "cli")).toMatchObject({ held: false, wait: {} });
    // The person's want goes stale (its heartbeat starved); a second person's run wants the step.
    const row = (await doc())!;
    const stale = new Date(Date.now() - STALE_LOCK_MS - 1_000).toISOString();
    (row.wants!.extract as unknown as { at: string }).at = stale;
    await db.prepare(`UPDATE consolidation_lock SET holder = ? WHERE id = 1`).run(JSON.stringify({ v: 1, ...row }));
    expect(await takeStep(db, "second", "extract", "cli")).toMatchObject({ held: false, wait: {} });
    // The first person's run looks again: refused, naming the holder (on 9810bd7: the second waiter).
    expect(await waitForStep(db, "person", "extract")).toEqual({
      held: false,
      busy: { step: "extract", by: "server", since: holderSince, reason: "held" },
    });
  });

  it("with no live holder and another run about to take the step, says it is starting there, not running", async () => {
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    // The holder has died (its heartbeat is stale); a person's run wants the step and has not taken it yet.
    await writeRow({
      steps: { extract: { id: "auto", by: "server", since: iso(now - 600_000), at: iso(now - STALE_LOCK_MS - 1_000), pid: 1, machine: "0f0f0f0f" } },
      wants: { extract: { id: "person", by: "cli", since: iso(now), at: iso(now), pid: 1, machine: "0f0f0f0f" } },
    });
    const third = await takeStep(db, "third", "extract", "cli");
    expect(third).toMatchObject({ held: false, busy: { step: "extract", by: "cli", reason: "held", starting: true } });
    const { stepsBusyLines } = await import("../../src/intelligence/steps-busy.js");
    const said = stepsBusyLines([(third as { busy: never }).busy]);
    expect(said).toEqual([expect.stringMatching(/^Extract is starting in another Facthouse run you started/)]);
  });

  it("a stop racing a hand-over leaves no slot naming the stopped run", async () => {
    await takeStep(db, "auto", "extract", "server");
    await takeStep(db, "person", "extract", "cli");
    // The hand-over lands first ...
    await releaseStep(db, "auto", "extract");
    expect((await doc())?.steps.extract?.id).toBe("person");
    // ... then the person's stop.
    const stop = new AbortController();
    stop.abort();
    expect(await waitForStep(db, "person", "extract", stop.signal)).toEqual({ held: false, aborted: true });
    expect(await getLockState(db)).toBeNull();
  });

  it("a stale want is ignored: the holder is not asked to yield", async () => {
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    await writeRow({
      steps: { extract: { id: "auto", by: "server", since: iso(now), at: iso(now), pid: 1, machine: "elsewhere" } },
      wants: {
        extract: { id: "gone", by: "cli", since: iso(now), at: iso(now - STALE_LOCK_MS - 1_000), pid: 1, machine: "elsewhere" },
      },
    });
    expect(await slotState(db, "auto", "extract", "server")).toBe("own");
  });
});

describe("liveness", () => {
  it("an entry of another machine is judged by its heartbeat, never by a pid this machine cannot see", async () => {
    const now = new Date().toISOString();
    // A pid that is surely not running here; the entry says another machine wrote it.
    await writeRow({
      steps: { extract: { id: "wsl-run", by: "cli", since: now, at: now, pid: 2_147_483_000, machine: "0f0f0f0f" } },
    });
    expect(machineIdentity()).not.toBe("0f0f0f0f");
    expect(await takeStep(db, "person", "extract", "cli")).toMatchObject({
      held: false,
      busy: { step: "extract", by: "cli", reason: "held" },
    });
  });

  it("the same pid on this machine identity, gone, frees the step at once", async () => {
    const now = new Date().toISOString();
    await writeRow({
      steps: {
        extract: { id: "dead", by: "cli", since: now, at: now, pid: 2_147_483_000, machine: machineIdentity() },
      },
    });
    expect(await takeStep(db, "person", "extract", "cli")).toEqual({ held: true });
  });

  it("one run's heartbeat refreshes its own entries and never another run's", async () => {
    await takeStep(db, "a", "extract", "cli");
    await takeStep(db, "b", "integrate", "cli");
    const before = await doc();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await refreshRunEntries(db, "a");
    const after = await doc();
    expect(Date.parse(after!.steps.extract!.at)).toBeGreaterThan(Date.parse(before!.steps.extract!.at));
    expect(after!.steps.integrate!.at).toBe(before!.steps.integrate!.at);
  });
});

/** An automatic holder written by hand: `machine` decides whether its pid is judged here. */
async function holderRow(entry: { pid: number; machine: string; atMs?: number }): Promise<void> {
  const iso = new Date(entry.atMs ?? Date.now()).toISOString();
  await writeRow({
    steps: { extract: { id: "auto", by: "server", since: iso, at: iso, pid: entry.pid, machine: entry.machine } },
  });
}

/** Settle whichever comes first: the wait, or a check made after it was given time. */
async function stillWaiting(wait: Promise<unknown>): Promise<boolean> {
  const marker = Symbol("waiting");
  const first = await Promise.race([wait, new Promise((r) => setImmediate(() => r(marker)))]);
  return first === marker;
}

describe("a person's run waiting for an automatic holder that dies", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes the step once the holder's heartbeat is older than the stale window, not before", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    // Another machine's holder: judged only by its heartbeat, which stops now.
    await holderRow({ pid: 4242, machine: "0f0f0f0f" });
    expect(await takeStep(db, "person", "extract", "cli")).toMatchObject({ held: false, wait: { by: "server" } });
    const wait = waitForStep(db, "person", "extract");

    await vi.advanceTimersByTimeAsync(STALE_LOCK_MS - 5_000);
    expect(await stillWaiting(wait)).toBe(true);
    expect((await doc())?.steps.extract?.id).toBe("auto");

    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stillWaiting(wait)).toBe(false);
    expect(await wait).toEqual({ held: true });
    expect((await doc())?.steps.extract?.id).toBe("person");
  });

  it("on this machine, takes the step at the next look once the holder's process has gone", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await new Promise((r) => child.once("spawn", r));
    try {
      // The wait's polls run on faked timers: each advance below is exactly
      // one look at the holder, whatever the machine's load. The holder's
      // process stays real.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      await holderRow({ pid: child.pid!, machine: machineIdentity() });
      expect(await takeStep(db, "person", "extract", "cli")).toMatchObject({ held: false, wait: { by: "server" } });
      const wait = waitForStep(db, "person", "extract");
      // Three looks while the holder's process is alive: the step stays its.
      for (let look = 0; look < 3; look++) {
        await vi.advanceTimersByTimeAsync(SLOT_WAIT_POLL_MS);
        expect(await stillWaiting(wait)).toBe(true);
      }
      expect((await doc())?.steps.extract?.id).toBe("auto");

      child.kill();
      await new Promise((r) => child.once("exit", r));
      // The next look takes it, never the two-minute window.
      await vi.advanceTimersByTimeAsync(SLOT_WAIT_POLL_MS);
      expect(await stillWaiting(wait)).toBe(false);
      expect(await wait).toEqual({ held: true });
      expect((await doc())?.steps.extract?.id).toBe("person");
    } finally {
      child.kill();
    }
  }, 20_000);
});

describe("a want while the person's run waits", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is kept fresh by the run's heartbeat past the stale window, the same want throughout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    // A live automatic holder: its own heartbeat keeps its slot.
    expect(await takeStep(db, "auto", "extract", "server")).toEqual({ held: true });
    expect(await takeStep(db, "person", "extract", "cli")).toMatchObject({ held: false, wait: {} });
    const posted = (await doc())!.wants!.extract as { id: string; since: string; at: string };
    const wait = waitForStep(db, "person", "extract");

    await vi.advanceTimersByTimeAsync(STALE_LOCK_MS + 60_000);
    expect(await stillWaiting(wait)).toBe(true);
    const later = (await doc())!.wants!.extract as { id: string; since: string; at: string };
    // Refreshed in place, never dropped and posted again.
    expect(later.id).toBe("person");
    expect(later.since).toBe(posted.since);
    expect(Date.parse(later.at)).toBeGreaterThan(Date.parse(posted.at));
    // A third run still finds the step wanted (it is refused, naming the
    // holder, rather than posting a want of its own).
    expect(await takeStep(db, "third", "extract", "cli")).toMatchObject({ held: false, busy: { by: "server" } });
    expect(((await doc())!.wants!.extract as { id: string }).id).toBe("person");

    await releaseStep(db, "auto", "extract");
    await vi.advanceTimersByTimeAsync(0);
    expect(await wait).toEqual({ held: true });
  });

  it("a want whose run has gone is dropped by the next write and never handed the step", async () => {
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    expect(await takeStep(db, "auto", "extract", "server")).toEqual({ held: true });
    const row = await doc();
    await db
      .prepare(`UPDATE consolidation_lock SET holder = ? WHERE id = 1`)
      .run(
        JSON.stringify({
          v: 1,
          ...row,
          wants: { extract: { id: "gone", by: "cli", since: iso(now), at: iso(now - STALE_LOCK_MS - 1_000), pid: 1, machine: "0f0f0f0f" } },
        }),
      );
    await refreshRunEntries(db, "auto");
    expect((await doc())?.wants).toBeUndefined();
    // Released with no live want: the step goes, not to the dead wanter.
    expect((await releaseStep(db, "auto", "extract")).handedTo).toBeNull();
    expect(await getLockState(db)).toBeNull();
  });
});

describe("Postgres: no free connection for the run's lock", () => {
  it("is a busy step said plainly, with the normal after-run lines, not a thrown error", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const { attachPostgres } = await import("../../src/db/index.js");
    const { createSession } = await import("../../src/db/sessions.js");
    const { insertSessionFact } = await import("../../src/db/session-facts.js");
    const { consolidate } = await import("../../src/intelligence/consolidate.js");
    const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
    const { afterRunLines } = await import("../../src/cli/after-run.js");
    const { formatConsolidate } = await import("../../src/cli/query.js");
    const { mcpConsolidatePayload } = await import("../../src/tools/fact-manager.js");
    const pg = new PGlite();
    await pg.waitReady;
    let opens = 0;
    // A role at its connection limit: every second session is refused (53300).
    const pgdb = attachPostgres({
      async query(sql, params) {
        const result = await pg.query(sql, params ?? []);
        return {
          rows: result.rows as Record<string, unknown>[],
          rowCount: result.affectedRows ?? result.rowCount ?? result.rows.length,
        };
      },
      async exec(sql) {
        const results = await pg.exec(sql);
        return { command: results.at(-1)?.command };
      },
      async close() {
        await pg.close();
      },
      async openSession() {
        opens += 1;
        throw Object.assign(new Error('too many connections for role "fh"'), { code: "53300" });
      },
    });
    try {
      await applySchema(pgdb);
      const session = await createSession(pgdb, { source_tool: "test-client", project: "app" });
      await insertSessionFact(pgdb, { session_id: session.id, content: "Alex prefers oat milk" });

      const result = await consolidate(
        pgdb,
        createHeuristicProvider(),
        undefined,
        null,
        { copy: false, extract: false, integrate: true },
        { trigger: "cli" },
      );
      // The open was tried at integrate's gate and refused.
      expect(opens).toBeGreaterThan(0);
      expect(result.skipped).toBe(true);
      expect(result.stepsBusy).toEqual([
        expect.objectContaining({ step: "integrate", by: "other", reason: "held" }),
      ]);
      const lines = afterRunLines(result, { steps: { copy: false, extract: false, integrate: true }, extractLimit: undefined, choice: "run" }, "C:/Users/alex/.facthouse");
      const busy = lines.filter((l) => l.kind === "busy");
      expect(busy).toHaveLength(1);
      // What happened, not "another run holds this store".
      expect(busy[0]!.text).toMatch(/no free connection/i);
      expect(busy[0]!.text).not.toMatch(/older version|holds this store/i);
      expect(lines.map((l) => l.text).filter((t) => /consolidate --/.test(t))).toEqual([]);
      expect(formatConsolidate(result, "C:/Users/alex/.facthouse")).toContain("busy — see the message above");
      expect(mcpConsolidatePayload(result).skip_reason).toMatch(/no free connection/i);
      // Nothing was claimed; the row holds nothing of this run.
      const pending = (await pgdb.prepare(`SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`).get()) as { n: number | string };
      expect(Number(pending.n)).toBe(1);
      expect(await getLockState(pgdb)).toBeNull();

      // A full run meets the same refusal at both gates: one cause, one line
      // (both steps stay listed for the MCP payload).
      const all = { copy: false, extract: true, integrate: true };
      const full = await consolidate(pgdb, createHeuristicProvider(), { extraction: { enabled: true } } as never, null, all, { trigger: "cli" });
      expect(full.skipped).toBe(true);
      expect(full.stepsBusy?.map((b) => [b.step, b.noConnection])).toEqual([
        ["extract", true],
        ["integrate", true],
      ]);
      const fullBusy = afterRunLines(full, { steps: all, extractLimit: undefined, choice: "run" }, "C:/Users/alex/.facthouse").filter(
        (l) => l.kind === "busy",
      );
      // On ed08066: two lines, "Extract did not start …" and "Integrate did not start …".
      expect(fullBusy.map((l) => l.text)).toEqual([
        "Extract and integrate did not start: the Postgres server has no free connection for this run's lock; facts waiting stay for the next integrate.",
      ]);
    } finally {
      await closeDatabase(pgdb);
    }
  }, 30_000);
});

describe("a give-back the busy store refused", () => {
  it("is not kept alive by the run's heartbeat: the step expires unless the run gives it back later", async () => {
    await takeStep(db, "a", "extract", "cli");
    await takeStep(db, "a", "integrate", "cli");
    // Another process holds the write lock: this give-back fails.
    const prepare = db.prepare.bind(db);
    (db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      if (/^\s*(UPDATE|DELETE)\s+(FROM\s+)?consolidation_lock/i.test(sql)) {
        return { run: () => Promise.reject(new Error("database is locked")) };
      }
      return prepare(sql);
    }) as typeof db.prepare;
    try {
      await expect(releaseStep(db, "a", "extract")).rejects.toThrow(/database is locked/);
    } finally {
      (db as { prepare: typeof db.prepare }).prepare = prepare;
    }
    const before = await doc();
    await new Promise((r) => setTimeout(r, 5));
    await refreshRunEntries(db, "a");
    const after = await doc();
    // The step it gave up keeps its old heartbeat (so it expires); the one it holds is refreshed.
    expect(after!.steps.extract!.at).toBe(before!.steps.extract!.at);
    expect(Date.parse(after!.steps.integrate!.at)).toBeGreaterThan(Date.parse(before!.steps.integrate!.at));
    // The run's end gives it back.
    await releaseRun(db, "a");
    expect(await getLockState(db)).toBeNull();
  });
});

describe("the store-wide view", () => {
  it("a person's run with no step yet still makes the row fresh: import and prune --skipped are refused", async () => {
    await announceRun(db, "person", ["extract"]);
    expect(await leaseHeld(db)).toBe(true);
    expect(await acquireLock(db, "import-run")).toBe(false);
    await expect(pruneSkippedEvents(db)).rejects.toBeInstanceOf(SkippedPruneBusyError);
  });

  it("automatic runs stand down while a person's run lives; the person's own steps are free", async () => {
    await announceRun(db, "person", ["integrate"]);
    expect(await takeStep(db, "auto", "extract", "server")).toMatchObject({
      held: false,
      busy: { step: "extract", by: "cli", reason: "stood-down", holderSteps: ["integrate"] },
    });
    expect(await takeStep(db, "person", "integrate", "cli")).toEqual({ held: true });
  });

  it("the last entry out deletes the row; a release never removes another run's slot", async () => {
    await takeStep(db, "a", "extract", "cli");
    await takeStep(db, "b", "integrate", "cli");
    // b releasing extract (which it does not hold) changes nothing.
    await releaseStep(db, "b", "extract");
    expect((await doc())?.steps.extract?.id).toBe("a");
    await releaseRun(db, "a");
    expect((await doc())?.steps.extract).toBeUndefined();
    await releaseRun(db, "b");
    expect(await getLockState(db)).toBeNull();
  });
});
