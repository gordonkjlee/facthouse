/**
 * Step slots: who holds which consolidation step (src/db/consolidation-lock.ts).
 *
 * The lock API on its own, one store, no model: hand-over on release, a stop
 * racing a hand-over, stale and foreign entries, one run's heartbeat never
 * refreshing another's, the store-wide holders (import, prune --skipped)
 * still refused by a person-only row, and the last entry out deleting the row.
 * Run ids are synthetic.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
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
