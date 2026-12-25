/**
 * Integration test: notify → scheduler.run(moment) → runConsolidate.
 *
 * Unit tests cover each layer in isolation. This test composes them
 * together to catch wiring bugs that don't surface in isolation.
 *
 * The listener hands each moment to `scheduler.run`, which returns a promise
 * that settles when the moment's run (or refusal) is done. The tests hold
 * those promises and wait on them, never on a sleep: under load a sleep ends
 * before a run that is merely slow, and a refusal that came late would pass.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "../../src/db/connection.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { startScheduler } = await import("../../src/scheduler.js");
const { startNotifyListener, notifyServer } = await import(
  "../../src/ipc/scheduler-ipc.js"
);

let dir: string;
let db: Db;

/**
 * How long a test's `notifyServer` waits for the listener (in this same
 * process) to answer. The product's 500 ms default is the hook's budget; on a
 * loaded runner this process's own event loop can miss it, and a moment that
 * was never written is not a wiring bug. (The listener's own 1 s idle timeout
 * can still end a connection it has not read, under a stall over 1 s; no wait
 * here can recover that moment. See tests/ipc/scheduler-ipc.test.ts.)
 */
const NOTIFY_WAIT_MS = 10_000;
let sessionId: string;

const STUB_RESULT = {
  consolidationId: "r1",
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

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "om-int-"));
  db = openDatabase(path.join(dir, "memory.db"));
  await applySchema(db);
  sessionId = (await createSession(db, { source_tool: "test", project: "om" })).id;
});

afterEach(async () => {
  await closeDatabase(db);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

async function writeEventsFromAnotherConnection(n: number) {
  // A second connection stands in for the record CLI, which writes from
  // another process in production.
  const writerDb = openDatabase(path.join(dir, "memory.db"));
  const writerSession = (await createSession(writerDb, {
    source_tool: "cli",
    project: "om",
  })).id;
  for (let i = 0; i < n; i++) {
    await insertEvent(writerDb, {
      mcp_session_id: writerSession,
      event_type: "message",
      role: "user",
      content: `event ${i}`,
    });
  }
  await closeDatabase(writerDb);
}

/**
 * A listener that hands each delivered moment to the scheduler and keeps the
 * promise `scheduler.run` returned, so a test can wait for that run to end.
 */
async function listenInto(scheduler: { run: (m: "threshold" | "compaction") => Promise<unknown> }) {
  const runs: Promise<unknown>[] = [];
  const listener = await startNotifyListener(dir, (moment) => {
    runs.push(scheduler.run(moment));
  });
  return { listener, runs };
}

describe("notify → scheduler integration", () => {
  it("a threshold moment above threshold runs extract", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
    const scheduler = startScheduler({ db, runConsolidate, threshold: 5 });
    const { listener, runs } = await listenInto(scheduler);

    try {
      await writeEventsFromAnotherConnection(5);

      const delivered = await notifyServer(dir, "threshold", NOTIFY_WAIT_MS);
      expect(delivered).toBe(true);

      // "delivered" means the listener took the moment: its run is held.
      expect(runs).toHaveLength(1);
      expect(await runs[0]).toEqual(STUB_RESULT);
      expect(runConsolidate).toHaveBeenCalledTimes(1);
      expect(runConsolidate).toHaveBeenCalledWith(
        { copy: false, extract: true, integrate: false },
        "threshold",
      );
    } finally {
      await listener.close();
      scheduler.stop();
    }
  });

  it("a threshold moment below threshold does nothing", async () => {
    const runConsolidate = vi.fn();
    const scheduler = startScheduler({ db, runConsolidate, threshold: 100 });
    const { listener, runs } = await listenInto(scheduler);

    try {
      await writeEventsFromAnotherConnection(1);
      expect(await notifyServer(dir, "threshold", NOTIFY_WAIT_MS)).toBe(true);
      // The moment's gate has read the count and refused: nothing ran.
      expect(runs).toHaveLength(1);
      expect(await runs[0]).toBeNull();
      expect(runConsolidate).not.toHaveBeenCalled();
    } finally {
      await listener.close();
      scheduler.stop();
    }
  });

  it("a compaction moment runs every step regardless of threshold", async () => {
    const runConsolidate = vi.fn().mockResolvedValue(STUB_RESULT);
    const scheduler = startScheduler({ db, runConsolidate, threshold: 1000 });
    const { listener, runs } = await listenInto(scheduler);

    try {
      // Zero events — compaction still fires, and copies first.
      const delivered = await notifyServer(dir, "compaction", NOTIFY_WAIT_MS);
      expect(delivered).toBe(true);
      expect(runs).toHaveLength(1);
      expect(await runs[0]).toEqual(STUB_RESULT);
      expect(runConsolidate).toHaveBeenCalledTimes(1);
      expect(runConsolidate).toHaveBeenCalledWith(
        { copy: true, extract: true, integrate: true },
        "compaction",
      );
    } finally {
      await listener.close();
      scheduler.stop();
    }
  });

  it("notifyServer returns false when no MCP server is listening", async () => {
    // No listener — emulates the MCP server not running.
    const delivered = await notifyServer(dir, "threshold", 200);
    expect(delivered).toBe(false);
  });
});
