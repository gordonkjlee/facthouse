/**
 * fix/postgres-threshold-gate — the threshold moment on both store dialects.
 *
 * `facthouse record` writes a line and then sends the running server a
 * threshold moment; the server's scheduler checks a gate (has anything
 * changed, are enough lines waiting) and runs extract when it passes. The
 * gate read `PRAGMA data_version`, which only SQLite answers: on Postgres the
 * read failed, the gate's catch said "nothing to do", and a threshold never
 * ran however many lines were waiting.
 *
 * Challenge 1 (CA-1) found the same symptom on SQLite: data_version moves only
 * for another connection's commits, so lines the server adds on its own
 * connection (held lines, `ingestHeldEvents` just before the moment) never
 * reached the count, and a store whose lines arrive that way never ran. A
 * threshold is due when enough lines wait, outside the throttle, on both
 * engines.
 *
 * Real stores, real scheduler: SQLite through two connections on one file (the
 * scheduler's, and a writer standing in for `record`, as in production), and
 * Postgres through PGlite. Only `runConsolidate` is a stand-in: what is under
 * test is whether the scheduler decides to call it.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "../../src/db/connection.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { startScheduler } = await import("../../src/scheduler.js");
const { holdEvent, ingestHeldEvents } = await import("../../src/db/held-events.js");
const { MOMENT_POLICY } = await import("../../src/intelligence/steps.js");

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

/** One scratch folder for the file, deleted whole; nothing else is removed. */
let scratch: string;
let fileNo = 0;
beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "fh-pgthresh-"));
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

interface Store {
  /** The server's handle: the one the scheduler reads. */
  server: Db;
  /** Writes lines, as `record` does. */
  record: (n: number) => Promise<void>;
  /** Statements the store refused (Postgres), so a swallowed failure shows. */
  refused: string[];
  close: () => Promise<void>;
}

async function lineWriter(db: Db): Promise<(n: number) => Promise<void>> {
  const session = (await createSession(db, { source_tool: "test", project: "synthetic" })).id;
  let i = 0;
  return async (n) => {
    for (let k = 0; k < n; k++) {
      await insertEvent(db, {
        mcp_session_id: session,
        event_type: "message",
        role: "user",
        content: `synthetic line ${i++}`,
      });
    }
  };
}

const DIALECTS: Array<{ name: "sqlite" | "postgres"; open: () => Promise<Store> }> = [
  {
    name: "sqlite",
    open: async () => {
      const file = path.join(scratch, `store-${fileNo++}.db`);
      const server = openDatabase(file);
      await applySchema(server);
      // data_version moves only for another connection's commits: `record`
      // is another process in production.
      const writer = openDatabase(file);
      return {
        server,
        record: await lineWriter(writer),
        refused: [],
        close: async () => {
          await closeDatabase(writer);
          await closeDatabase(server);
        },
      };
    },
  },
  {
    name: "postgres",
    open: async () => {
      const refused: string[] = [];
      const db = await openPgliteDatabase({
        onError: (sql, err) => refused.push(`${sql.trim().split(/\s+/).slice(0, 3).join(" ")}: ${(err as Error).message}`),
      });
      return { server: db, record: await lineWriter(db), refused, close: () => closeDatabase(db) };
    },
  },
];

for (const dialect of DIALECTS) {
  describe(`threshold gate on ${dialect.name}`, () => {
    it("a threshold runs extract once the waiting lines reach the threshold", async () => {
      const store = await dialect.open();
      try {
        await store.record(10);
        const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
        const scheduler = startScheduler({ db: store.server, runConsolidate, threshold: 5, minIntervalMs: 0 });

        expect(await scheduler.run("threshold")).toBe(STUB_RESULT);
        expect(runConsolidate).toHaveBeenCalledTimes(1);
        expect(runConsolidate).toHaveBeenCalledWith({ ...MOMENT_POLICY.threshold.steps }, "threshold");
        expect(store.refused).toEqual([]);
        scheduler.stop();
      } finally {
        await store.close();
      }
    });

    it("a threshold below the threshold does not run", async () => {
      const store = await dialect.open();
      try {
        await store.record(3);
        const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
        const scheduler = startScheduler({ db: store.server, runConsolidate, threshold: 5, minIntervalMs: 0 });

        expect(await scheduler.run("threshold")).toBeNull();
        expect(runConsolidate).not.toHaveBeenCalled();
        expect(store.refused).toEqual([]);
        scheduler.stop();
      } finally {
        await store.close();
      }
    });

    // The server's path for a moment (src/server.ts): add held lines on its own
    // connection, then run the moment.
    async function heldThenThreshold(store: Store, scheduler: ReturnType<typeof startScheduler>, n: number) {
      const dataDir = path.join(scratch, `data-${fileNo++}`);
      mkdirSync(dataDir);
      for (let k = 0; k < n; k++) {
        const held = holdEvent(dataDir, {
          role: "user",
          event_type: "message",
          content: `synthetic held line ${k}`,
          content_type: "text",
          session_id: "synthetic-conversation",
          speaker: null,
          occurred_at: null,
          project: null,
          label_project: null,
        });
        expect(held.held).toBe(true);
      }
      const ingest = await ingestHeldEvents(store.server, dataDir);
      expect(ingest.inserted).toBe(n);
      return scheduler.run("threshold");
    }

    it("lines the server adds itself (held lines) reach the threshold", async () => {
      const store = await dialect.open();
      try {
        const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
        const scheduler = startScheduler({ db: store.server, runConsolidate, threshold: 5, minIntervalMs: 0 });

        expect(await heldThenThreshold(store, scheduler, 6)).toBe(STUB_RESULT);
        expect(runConsolidate).toHaveBeenCalledWith({ ...MOMENT_POLICY.threshold.steps }, "threshold");
        expect(store.refused).toEqual([]);
        scheduler.stop();
      } finally {
        await store.close();
      }
    });

    it("3 recorded lines, then 4 held lines, at threshold 5: the threshold runs", async () => {
      const store = await dialect.open();
      try {
        const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
        const scheduler = startScheduler({ db: store.server, runConsolidate, threshold: 5, minIntervalMs: 0 });

        await store.record(3);
        expect(await scheduler.run("threshold")).toBeNull(); // 3 waiting
        expect(runConsolidate).not.toHaveBeenCalled();

        expect(await heldThenThreshold(store, scheduler, 4)).toBe(STUB_RESULT); // 7 waiting
        expect(runConsolidate).toHaveBeenCalledTimes(1);
        // And a later moment with nothing new still sees them waiting.
        expect(await scheduler.run("threshold")).toBe(STUB_RESULT);
        expect(runConsolidate).toHaveBeenCalledTimes(2);
        expect(store.refused).toEqual([]);
        scheduler.stop();
      } finally {
        await store.close();
      }
    });

    it("lines recorded after a threshold that did not run, and after a run, are extracted at the next threshold", async () => {
      const store = await dialect.open();
      try {
        const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
        const scheduler = startScheduler({ db: store.server, runConsolidate, threshold: 5, minIntervalMs: 0 });

        await store.record(3);
        expect(await scheduler.run("threshold")).toBeNull();
        expect(runConsolidate).not.toHaveBeenCalled();

        await store.record(3); // 6 waiting
        expect(await scheduler.run("threshold")).toBe(STUB_RESULT);
        expect(runConsolidate).toHaveBeenCalledTimes(1);

        // The stand-in run extracted nothing, so the lines still wait; new
        // ones arrive after the run, and the next threshold runs again.
        await store.record(1);
        expect(await scheduler.run("threshold")).toBe(STUB_RESULT);
        expect(runConsolidate).toHaveBeenCalledTimes(2);
        expect(store.refused).toEqual([]);
        scheduler.stop();
      } finally {
        await store.close();
      }
    });
  });
}
