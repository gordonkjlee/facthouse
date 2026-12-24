import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Db } from "../src/db/connection.js";

const { openDatabase, closeDatabase } = await import("../src/db/connection.js");
const { applySchema } = await import("../src/db/schema.js");
const { createSession, insertEvent } = await import("../src/db/sessions.js");
const { startScheduler } = await import("../src/scheduler.js");
const { MOMENT_POLICY } = await import("../src/intelligence/steps.js");

let db: Db;
let sessionId: string;

beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
  sessionId = (await createSession(db, { source_tool: "test", project: "om" })).id;
});

afterEach(async () => {
  await closeDatabase(db);
});

async function seedEvents(n: number) {
  for (let i = 0; i < n; i++) {
    await insertEvent(db, {
      mcp_session_id: sessionId,
      event_type: "message",
      role: "user",
      content: `event ${i}`,
    });
  }
}

const STUB_RESULT = {
  consolidationId: "x",
  factsIn: 0,
  factsIntegrated: 0,
  factsRejected: 0,
  entitiesCreated: 0,
  entitiesLinked: 0,
  supersessions: 0,
  eventsCopied: 0,
  eventsRemaining: 0,
  summary: null,
  openThreads: [],
  skipped: false,
  examinedThrough: 0,
};

/**
 * A stand-in store for the scheduler's gate read (the unexamined count), so a
 * test can hold a read the way a Postgres round trip would hold it. It still
 * answers `PRAGMA data_version` as SQLite does, and counts those reads, so a
 * test can show the scheduler no longer sends one (fix/postgres-threshold-gate).
 */
function fakeGateDb() {
  const state = {
    dataVersion: 1,
    unexamined: 20,
    versionReads: 0,
    countReads: 0,
    holdNextCount: null as null | Promise<void>,
  };
  const db = {
    dialect: "sqlite",
    prepare(sql: string) {
      return {
        async get() {
          if (sql.includes("data_version")) {
            state.versionReads += 1;
            return { data_version: state.dataVersion };
          }
          state.countReads += 1;
          if (state.holdNextCount) {
            const wait = state.holdNextCount;
            state.holdNextCount = null;
            await wait;
          }
          return { n: state.unexamined };
        },
      };
    },
  } as unknown as Db;
  return {
    db,
    get dataVersion() {
      return state.dataVersion;
    },
    set dataVersion(v: number) {
      state.dataVersion = v;
    },
    get versionReads() {
      return state.versionReads;
    },
    get countReads() {
      return state.countReads;
    },
    /** Hold the next unexamined-count read until the returned function is called. */
    holdNextCountRead(): () => void {
      let release!: () => void;
      state.holdNextCount = new Promise<void>((r) => (release = r));
      return release;
    },
  };
}

describe("scheduler", () => {
  it("threshold is a no-op when the unexamined count is below threshold", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);

    await seedEvents(5);
    const scheduler = startScheduler({ db, runConsolidate, threshold: 10 });

    const result = await scheduler.run("threshold");
    expect(result).toBeNull();
    expect(runConsolidate).not.toHaveBeenCalled();

    scheduler.stop();
  });

  it("threshold runs extract only once the count reaches threshold", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);

    await seedEvents(10);
    const scheduler = startScheduler({ db, runConsolidate, threshold: 10 });

    const result = await scheduler.run("threshold");
    expect(result).not.toBeNull();
    expect(runConsolidate).toHaveBeenCalledTimes(1);
    expect(runConsolidate).toHaveBeenCalledWith(
      { copy: false, extract: true, integrate: false },
      "threshold",
    );

    scheduler.stop();
  });

  it("serialises concurrent moments", async () => {
    let resolver: (value: any) => void = () => {};
    const runConsolidate = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolver = resolve;
        }),
    );

    await seedEvents(20);
    const scheduler = startScheduler({ db, runConsolidate, threshold: 5 });

    const first = scheduler.run("threshold");
    const second = scheduler.run("threshold");
    // run() awaits SQL before calling runConsolidate; resolve once it has.
    while (runConsolidate.mock.calls.length === 0) {
      await Promise.resolve();
    }
    resolver({ consolidationId: "x", factsIn: 0 } as any);
    await Promise.all([first, second]);

    expect(runConsolidate).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it("a threshold runs once lines another connection wrote reach the threshold", async () => {
    // A second connection stands in for the CLI's record writer, another
    // process in production.
    const os = await import("node:os");
    const pathMod = await import("node:path");
    const fs = await import("node:fs");
    const tmp = pathMod.join(
      os.tmpdir(),
      `om-sched-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
    );

    const readerDb = openDatabase(tmp);
    await applySchema(readerDb);
    const writerDb = openDatabase(tmp);
    const writerSessionId = (await createSession(writerDb, {
      source_tool: "test",
      project: "om",
    })).id;

    async function writeEvents(n: number) {
      for (let i = 0; i < n; i++) {
        await insertEvent(writerDb, {
          mcp_session_id: writerSessionId,
          event_type: "message",
          role: "user",
          content: `event ${i}`,
        });
      }
    }

    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);

    await writeEvents(3);
    const scheduler = startScheduler({ db: readerDb, runConsolidate, threshold: 10 });

    await scheduler.run("threshold");
    await scheduler.run("threshold");
    expect(runConsolidate).not.toHaveBeenCalled(); // 3 waiting < 10

    await writeEvents(10);
    await scheduler.run("threshold");
    expect(runConsolidate).toHaveBeenCalledTimes(1);

    scheduler.stop();
    await closeDatabase(writerDb);
    await closeDatabase(readerDb);
    try {
      fs.unlinkSync(tmp);
      fs.unlinkSync(`${tmp}-wal`);
      fs.unlinkSync(`${tmp}-shm`);
    } catch {
      /* best effort */
    }
    // An explicit budget, because this is the only test in the file that touches
    // real disk — two SQLite connections against a temp file, where the rest run
    // in memory. It takes ~114ms locally and exceeded the 5s default once on a
    // loaded CI runner, which failed the test step that gates npm publication.
  }, 30_000);

  // fix/postgres-threshold-gate (challenge 1, CA-1): "a threshold is due" is
  // one definition on both engines: enough lines waiting, outside the
  // throttle. data_version moves only for another connection's commits, so it
  // skipped the count exactly when the server's own connection had added the
  // lines (held lines), and Postgres refuses the PRAGMA. No data_version read,
  // before or after a run; every gated moment outside the window counts.
  it("every threshold outside the window counts, with no data_version read", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
    const fake = fakeGateDb();
    const scheduler = startScheduler({ db: fake.db, runConsolidate, threshold: 25, minIntervalMs: 0 });

    expect(await scheduler.run("threshold")).toBeNull(); // 20 waiting < 25
    expect(await scheduler.run("threshold")).toBeNull(); // nothing new committed elsewhere
    expect(fake.countReads).toBe(2);

    expect(await scheduler.run("compaction")).toBe(STUB_RESULT); // a run, and its end
    expect(await scheduler.run("threshold")).toBeNull();
    expect(fake.countReads).toBe(3);
    expect(fake.versionReads).toBe(0);
    scheduler.stop();
  });

  it("respects minIntervalMs between threshold-driven runs", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);

    await seedEvents(20);
    const scheduler = startScheduler({
      db,
      runConsolidate,
      threshold: 5,
      minIntervalMs: 500,
    });

    await scheduler.run("threshold");
    expect(runConsolidate).toHaveBeenCalledTimes(1);

    // Immediate second moment — within throttle window → no-op.
    await scheduler.run("threshold");
    expect(runConsolidate).toHaveBeenCalledTimes(1);

    scheduler.stop();
  });

  // fix/compaction-after-threshold: a threshold moment the throttle refused
  // returned before the run's first await, so the in-flight slot was cleared
  // before it was assigned and kept a settled promise for ever. Every later
  // moment — compaction, threshold — was handed that `null`.
  describe("a moment the throttle refuses leaves the scheduler free", () => {
    const later = ["compaction", "session_start", "manual"] as const;
    for (const moment of later) {
      it(`${moment} still runs after a throttled threshold`, async () => {
        const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
        await seedEvents(20);
        const scheduler = startScheduler({
          db,
          runConsolidate,
          threshold: 5,
          minIntervalMs: 60_000, // the whole test sits inside the window
        });

        // A forced run sets the throttle's clock, as session_start does when
        // the server starts.
        await scheduler.run("compaction");
        expect(runConsolidate).toHaveBeenCalledTimes(1);

        // Inside the window: refused, no run.
        expect(await scheduler.run("threshold")).toBeNull();
        expect(runConsolidate).toHaveBeenCalledTimes(1);

        // The next moment is its own run, with its own steps.
        const result = await scheduler.run(moment);
        expect(result).toBe(STUB_RESULT);
        expect(runConsolidate).toHaveBeenCalledTimes(2);
        expect(runConsolidate).toHaveBeenLastCalledWith(
          { ...MOMENT_POLICY[moment].steps },
          moment,
        );
        scheduler.stop();
      });
    }

    it("a refused threshold and a compaction in the same turn: the compaction runs", async () => {
      const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
      await seedEvents(20);
      const scheduler = startScheduler({ db, runConsolidate, threshold: 5, minIntervalMs: 60_000 });
      await scheduler.run("compaction"); // sets the throttle's clock

      const [t, c] = await Promise.all([scheduler.run("threshold"), scheduler.run("compaction")]);
      expect(t).toBeNull();
      expect(c).toBe(STUB_RESULT);
      expect(runConsolidate.mock.calls.map((call) => call[1])).toEqual(["compaction", "compaction"]);
      scheduler.stop();
    });

    it("a due threshold and a compaction in the same turn: the compaction runs with its own steps", async () => {
      const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
      await seedEvents(20);
      const scheduler = startScheduler({ db, runConsolidate, threshold: 5 });

      await Promise.all([scheduler.run("threshold"), scheduler.run("compaction")]);
      expect(runConsolidate.mock.calls.map((call) => call[1])).toContain("compaction");
      const call = runConsolidate.mock.calls.find((c) => c[1] === "compaction")!;
      expect(call[0]).toEqual({ ...MOMENT_POLICY.compaction.steps });
      scheduler.stop();
    });

    it("a threshold after the window still extracts", async () => {
      const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
      const fake = fakeGateDb();
      let now = 1_000_000;
      const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        const scheduler = startScheduler({
          db: fake.db,
          runConsolidate,
          threshold: 5,
          minIntervalMs: 1_000,
        });
        await scheduler.run("compaction");
        expect(await scheduler.run("threshold")).toBeNull(); // inside the window

        now += 2_000;
        expect(await scheduler.run("threshold")).toBe(STUB_RESULT);
        expect(runConsolidate).toHaveBeenLastCalledWith(
          { ...MOMENT_POLICY.threshold.steps },
          "threshold",
        );
        scheduler.stop();
      } finally {
        spy.mockRestore();
      }
    });
  });

  // fix/compaction-after-threshold, challenge 1 (CA-1): a threshold whose gate
  // reads are still on their way (a Postgres round trip) must not swallow a
  // forced moment that arrives meanwhile. No run exists yet, so there is
  // nothing to fold it into.
  it("a forced moment arriving during a threshold's gate read runs at once", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
    const fake = fakeGateDb();
    const release = fake.holdNextCountRead();
    const scheduler = startScheduler({ db: fake.db, runConsolidate, threshold: 5 });

    const threshold = scheduler.run("threshold");
    await new Promise((r) => setImmediate(r)); // the gate read is now pending
    expect(fake.countReads).toBe(1);

    const compaction = scheduler.run("compaction");
    await new Promise((r) => setImmediate(r));
    // The gate is still held: the compaction did not wait for it.
    expect(runConsolidate.mock.calls.map((c) => c[1])).toEqual(["compaction"]);
    expect(runConsolidate).toHaveBeenLastCalledWith(
      { ...MOMENT_POLICY.compaction.steps },
      "compaction",
    );
    expect(await compaction).toBe(STUB_RESULT);

    release();
    await threshold;
    scheduler.stop();
  });

  // Challenge 2 (C2-1): a run that ends while a threshold's gate reads are
  // pending restarts the throttle; the threshold must not start a second run.
  it("a threshold whose gate passes just after a run ended is refused by the throttle", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
    const fake = fakeGateDb();
    const release = fake.holdNextCountRead();
    const scheduler = startScheduler({ db: fake.db, runConsolidate, threshold: 5, minIntervalMs: 60_000 });

    const threshold = scheduler.run("threshold");
    await new Promise((r) => setImmediate(r));
    expect(fake.countReads).toBe(1); // held

    expect(await scheduler.run("compaction")).toBe(STUB_RESULT);
    release();
    expect(await threshold).toBeNull();
    expect(runConsolidate.mock.calls.map((c) => c[1])).toEqual(["compaction"]);
    // The refusal holds no slot: a later moment still runs.
    expect(await scheduler.run("compaction")).toBe(STUB_RESULT);
    expect(runConsolidate.mock.calls.map((c) => c[1])).toEqual(["compaction", "compaction"]);
    scheduler.stop();
  });

  // Challenge 2 (C2-2): thresholds arriving while one is still reading its
  // gate share it: one set of reads, one promise.
  it("thresholds in one burst share one gate check", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
    const fake = fakeGateDb();
    const release = fake.holdNextCountRead();
    const scheduler = startScheduler({ db: fake.db, runConsolidate, threshold: 5 });

    const first = scheduler.run("threshold");
    await new Promise((r) => setImmediate(r));
    const second = scheduler.run("threshold");
    const third = scheduler.run("threshold");
    expect(second).toBe(first);
    expect(third).toBe(first);

    release();
    expect(await first).toBe(STUB_RESULT);
    expect(fake.countReads).toBe(1);
    expect(runConsolidate).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it("compaction bypasses the throttle", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);

    const scheduler = startScheduler({
      db,
      runConsolidate,
      threshold: 0,
      minIntervalMs: 60_000, // 1 min — way larger than the test window
    });

    await scheduler.run("compaction");
    await scheduler.run("compaction");
    await scheduler.run("compaction");
    expect(runConsolidate).toHaveBeenCalledTimes(3);
    scheduler.stop();
  });

  it("compaction runs every step regardless of the unexamined count", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);

    // 0 events — below any threshold
    const scheduler = startScheduler({ db, runConsolidate, threshold: 100 });

    await scheduler.run("compaction");
    expect(runConsolidate).toHaveBeenCalledTimes(1);
    expect(runConsolidate).toHaveBeenCalledWith(
      { copy: true, extract: true, integrate: true },
      "compaction",
    );
    scheduler.stop();
  });

  // fix/shutdown-on-client-close: a stopping server waits for work already
  // begun and starts none of its own.
  describe("idle()", () => {
    it("with nothing running resolves at once and starts no run", async () => {
      const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
      const scheduler = startScheduler({ db, runConsolidate, threshold: 100 });
      await scheduler.idle();
      expect(runConsolidate).not.toHaveBeenCalled();
      scheduler.stop();
    });

    it("waits for the run in flight, then resolves without starting another", async () => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const runConsolidate = vi.fn(async () => {
        await held;
        return STUB_RESULT;
      });
      const scheduler = startScheduler({ db, runConsolidate, threshold: 100 });
      const run = scheduler.run("session_start");
      let idled = false;
      const idle = scheduler.idle().then(() => {
        idled = true;
      });
      await new Promise((r) => setImmediate(r));
      expect(runConsolidate).toHaveBeenCalledTimes(1);
      expect(idled).toBe(false);
      release();
      await idle;
      await run;
      expect(idled).toBe(true);
      expect(runConsolidate).toHaveBeenCalledTimes(1);
      scheduler.stop();
    });

    it("looks again when a gated read refuses after a forced run started meanwhile", async () => {
      const gate = fakeGateDb();
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const runConsolidate = vi.fn(async () => {
        await held;
        return STUB_RESULT;
      });
      // 20 lines waiting, threshold 100: the gated read will refuse.
      const scheduler = startScheduler({ db: gate.db, runConsolidate, threshold: 100 });
      const releaseRead = gate.holdNextCountRead();
      const refused = scheduler.run("threshold");
      let idled = false;
      // idle() starts while only the gated read is pending, so it waits on that.
      const idle = scheduler.idle().then(() => {
        idled = true;
      });
      await new Promise((r) => setImmediate(r));
      // A forced run starts while idle() waits on the read.
      const forced = scheduler.run("compaction");
      expect(runConsolidate).toHaveBeenCalledTimes(1);
      releaseRead();
      expect(await refused).toBeNull();
      for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
      // The read refused, but the forced run is still in flight: idle() waits.
      expect(idled).toBe(false);
      release();
      await idle;
      await forced;
      expect(idled).toBe(true);
      expect(runConsolidate).toHaveBeenCalledTimes(1);
      scheduler.stop();
    });

    it("waits for a gated moment whose read is pending, and the run it starts", async () => {
      const gate = fakeGateDb();
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const runConsolidate = vi.fn(async () => {
        await held;
        return STUB_RESULT;
      });
      const scheduler = startScheduler({ db: gate.db, runConsolidate, threshold: 5 });
      const releaseRead = gate.holdNextCountRead();
      const moment = scheduler.run("threshold");
      let idled = false;
      const idle = scheduler.idle().then(() => {
        idled = true;
      });
      await new Promise((r) => setImmediate(r));
      expect(idled).toBe(false);
      releaseRead();
      // The read settles and starts the run; idle keeps waiting for it.
      for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
      expect(runConsolidate).toHaveBeenCalledTimes(1);
      expect(idled).toBe(false);
      release();
      await idle;
      await moment;
      expect(idled).toBe(true);
      expect(runConsolidate).toHaveBeenCalledTimes(1);
      scheduler.stop();
    });
  });

  it("session_start runs every step, forced", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
    const scheduler = startScheduler({ db, runConsolidate, threshold: 100 });
    await scheduler.run("session_start");
    expect(runConsolidate).toHaveBeenCalledWith(
      { copy: true, extract: true, integrate: true },
      "session_start",
    );
    scheduler.stop();
  });

  it("passes a copy of the policy steps, never the frozen table", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
    const scheduler = startScheduler({ db, runConsolidate, threshold: 100 });
    await scheduler.run("manual");
    const passed = runConsolidate.mock.calls[0]![0];
    expect(passed).toEqual(MOMENT_POLICY.manual.steps);
    expect(passed).not.toBe(MOMENT_POLICY.manual.steps);
    scheduler.stop();
  });
});
