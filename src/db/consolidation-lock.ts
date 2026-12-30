/**
 * Who is consolidating this store, step by step.
 *
 * One row (`consolidation_lock`, id 1) is the store's single "consolidation
 * under way" marker; every engine honours it by its age (`heartbeat_at`, else
 * `started_at`). Two kinds of holder write it:
 *
 * - **A plain holder** (a run id as the whole `holder` text): `import --from`
 *   and every older engine. It holds every step. `acquireLock` /
 *   `refreshLock` / `releaseLock` below are that path.
 * - **Step slots** (`holder` is a small JSON document, `{"v":1,…}`): one slot
 *   per model step, so one run can extract while another integrates. The
 *   document also carries a person's run from its first moment (`people`, so
 *   automatic runs stand down while it is active) and a person's run waiting
 *   for a step an automatic run holds (`wants`, handed over at its next
 *   release). Every entry has its own heartbeat (`at`); every write is one
 *   compare-and-swap on the whole `holder` text and refreshes `heartbeat_at`,
 *   so older engines see the row fresh while any entry lives. The document is
 *   read only by engines that write it; older engines compare `holder` only
 *   for equality with their own id.
 *
 * An entry is dead when its heartbeat is older than STALE_LOCK_MS, or at once
 * when it was written on this machine (`machineIdentity`) and its process has
 * gone (a reused pid holds it until its heartbeat ages). Dead entries are
 * dropped by the next write.
 *
 * Postgres also takes session advisory locks on a connection kept open for
 * the run: a plain holder takes `CONSOLIDATION_ADVISORY_LOCK_KEY` exclusively;
 * a run with step slots takes it shared, plus one exclusive key per step it
 * holds. So an older engine fails while any new run holds a step, and new
 * runs fail while an older engine runs. SQLite uses the row alone.
 */

import { onDatabaseClose, withTransaction } from "./connection.js";
import type { Db } from "./connection.js";
import { isConnectionLimitError, postgresSessionOpener, releaseReadSession } from "./postgres.js";
import type { PostgresBackend } from "./postgres.js";
import { machineIdentity, pidAlive } from "../process-identity.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LockState {
  holder: string;
  /** When this run took the lease. Heartbeats do not move it. */
  started_at: string;
  /**
   * Last heartbeat. Null on a row written before heartbeats existed;
   * the lease is then `started_at`.
   */
  heartbeat_at: string | null;
}

export interface LockHeartbeat {
  /** Stop the timer. Does not release the lease. */
  stop(): void;
  /** True once a refresh saw that this holder no longer owns the row. */
  lost(): boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * How often the holder refreshes the lease while the run is alive.
 * Timer-driven, so a single long model call still counts as alive.
 */
export const LOCK_HEARTBEAT_MS = 30_000;

/**
 * A lease older than this may be taken. Four heartbeats: one missed
 * refresh is not a dead run.
 */
export const STALE_LOCK_MS = 2 * 60 * 1000;

/**
 * `pg_try_advisory_lock` / `pg_advisory_unlock` key. One consolidation
 * per database. Fits in a JS safe integer so the driver does not round it.
 */
export const CONSOLIDATION_ADVISORY_LOCK_KEY = 7_483_921_654_032_211;

/** Skip reason when a refresh finds the row is no longer ours. */
export const LOCK_LOST_REASON = "Lost the consolidation lock and stopped.";

// ---------------------------------------------------------------------------
// Heartbeat
// ---------------------------------------------------------------------------

interface Beat {
  timer: ReturnType<typeof setInterval>;
  lost: boolean;
}

interface AdvisoryHold {
  holder: string;
  session: PostgresBackend;
}

const beats = new WeakMap<object, Map<string, Beat>>();
const advisoryByDb = new WeakMap<object, AdvisoryHold>();
const closeWatch = new WeakSet<object>();

function beatsFor(db: object): Map<string, Beat> {
  let map = beats.get(db);
  if (!map) {
    map = new Map();
    beats.set(db, map);
  }
  return map;
}

function stopBeat(db: object, holder: string): void {
  const map = beats.get(db);
  const beat = map?.get(holder);
  if (!beat) return;
  clearInterval(beat.timer);
  map!.delete(holder);
}

function watchClose(db: Db): void {
  if (closeWatch.has(db)) return;
  closeWatch.add(db);
  onDatabaseClose(db, async () => {
    const map = beats.get(db);
    if (map) {
      for (const holder of [...map.keys()]) stopBeat(db, holder);
    }
    const hold = advisoryByDb.get(db);
    if (hold) await releaseAdvisory(db, hold.holder);
    for (const runId of [...(runBeats.get(db)?.keys() ?? [])]) stopRunHeartbeat(db, runId);
    for (const runId of [...(runSessions.get(db)?.keys() ?? [])]) await closeRunSession(db, runId);
  });
}

/**
 * Refresh the lease every LOCK_HEARTBEAT_MS until `stop`, `releaseLock`,
 * or the database closes. The timer is unref'd so it cannot keep the
 * process alive after the run has finished.
 */
export function startLockHeartbeat(db: Db, holder: string): LockHeartbeat {
  watchClose(db);
  stopBeat(db, holder);
  const beat: Beat = {
    timer: setInterval(() => {
      void refreshLock(db, holder).then(
        (ok) => {
          if (!beats.get(db)?.get(holder)) return;
          if (!ok) {
            beat.lost = true;
            stopBeat(db, holder);
          }
        },
        () => {
          // A closed database or a dropped connection. The next ownership
          // check reads the row and stops the run if the lease is gone.
        },
      );
    }, LOCK_HEARTBEAT_MS),
    lost: false,
  };
  if (typeof beat.timer.unref === "function") beat.timer.unref();
  beatsFor(db).set(holder, beat);
  return {
    stop() {
      stopBeat(db, holder);
    },
    lost() {
      return beat.lost;
    },
  };
}

/**
 * Self-fence. `UPDATE ... WHERE id = 1 AND holder = ?`.
 * Zero rows means this run lost the lease and must not write again.
 */
export async function refreshLock(db: Db, holder: string): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `UPDATE consolidation_lock SET heartbeat_at = ?
       WHERE id = 1 AND holder = ?`,
    )
    .run(now, holder);
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Advisory lock (Postgres session)
// ---------------------------------------------------------------------------

type AdvisoryOutcome = "na" | "busy" | "held" | "acquired";

function isPgTrue(value: unknown): boolean {
  return value === true || value === 1 || value === "t" || value === "true";
}

async function releaseAdvisory(db: object, holder: string): Promise<void> {
  const hold = advisoryByDb.get(db);
  if (!hold || hold.holder !== holder) return;
  advisoryByDb.delete(db);
  try {
    await hold.session.query(`SELECT pg_advisory_unlock($1::bigint)`, [
      CONSOLIDATION_ADVISORY_LOCK_KEY,
    ]);
  } catch {
    // Dropping the session releases a session lock either way.
  }
  await hold.session.close().catch(() => undefined);
}

/** How long the lock's open is retried after giving up the reads' session. */
const LOCK_OPEN_RETRY_MS = 1_000;
const LOCK_OPEN_PAUSE_MS = 100;

/** Open a session, retrying only connection-limit refusals, for at most `LOCK_OPEN_RETRY_MS`. */
async function openWithinLimit(open: () => Promise<PostgresBackend>): Promise<PostgresBackend> {
  const until = Date.now() + LOCK_OPEN_RETRY_MS;
  for (;;) {
    try {
      return await open();
    } catch (err) {
      if (!isConnectionLimitError(err) || Date.now() >= until) throw err;
      await new Promise((resolve) => setTimeout(resolve, LOCK_OPEN_PAUSE_MS));
    }
  }
}

/**
 * Take the advisory lock on a dedicated session before the row is touched.
 * `acquired` means this call opened that session and must release it if
 * the row lease is not ours. `held` means this process already has it.
 */
async function holdAdvisory(db: Db, holder: string): Promise<AdvisoryOutcome> {
  const existing = advisoryByDb.get(db);
  if (existing) return existing.holder === holder ? "held" : "busy";

  const open = postgresSessionOpener(db);
  if (!open) return "na";

  let session: PostgresBackend;
  try {
    session = await open();
  } catch (err) {
    // At a connection limit the reads' session may hold the last connection:
    // give it up (reads wait on the store's connection meanwhile) and open
    // again. Postgres frees a closed session's slot a moment after its last
    // query ends, so the open is retried for a short, bounded while. The
    // lock's session is then held for the lease's whole life.
    if (!isConnectionLimitError(err) || !(await releaseReadSession(db))) throw err;
    session = await openWithinLimit(open);
  }
  try {
    const result = await session.query(
      `SELECT pg_try_advisory_lock($1::bigint) AS locked`,
      [CONSOLIDATION_ADVISORY_LOCK_KEY],
    );
    if (!isPgTrue(result.rows[0]?.locked)) {
      await session.close().catch(() => undefined);
      return "busy";
    }
  } catch (err) {
    await session.close().catch(() => undefined);
    throw err;
  }
  advisoryByDb.set(db, { holder, session });
  // The lock dies with its session; the store's own connection is not affected.
  session.onLost?.((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[facthouse] Lost the Postgres session that held the consolidation lock: ${message}`);
  });
  watchClose(db);
  return "acquired";
}

// ---------------------------------------------------------------------------
// Lease row
// ---------------------------------------------------------------------------

interface LeaseRow {
  holder: string;
  started_at: string;
  heartbeat_at: string | null;
}

function leaseAt(row: LeaseRow): string {
  return row.heartbeat_at ?? row.started_at;
}

async function writeLease(db: Db, holder: string): Promise<boolean> {
  const now = new Date().toISOString();
  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO consolidation_lock
         (id, holder, started_at, heartbeat_at)
       VALUES (1, ?, ?, ?)`,
    )
    .run(holder, now, now);
  if (inserted.changes > 0) return true;

  const existing = (await db
    .prepare(
      `SELECT holder, started_at, heartbeat_at
       FROM consolidation_lock WHERE id = 1`,
    )
    .get()) as LeaseRow | undefined;
  if (!existing) return false;

  if (existing.holder === holder) {
    const refreshed = await db
      .prepare(
        `UPDATE consolidation_lock SET heartbeat_at = ?
         WHERE id = 1 AND holder = ?`,
      )
      .run(now, holder);
    return refreshed.changes > 0;
  }

  const stamp = leaseAt(existing);
  const elapsed = Date.parse(now) - Date.parse(stamp);
  if (!(elapsed > STALE_LOCK_MS)) return false;

  // Optimistic compare-and-swap: the row we read is still the row we take.
  const taken = await db
    .prepare(
      `UPDATE consolidation_lock
         SET holder = ?, started_at = ?, heartbeat_at = ?
       WHERE id = 1
         AND holder = ?
         AND COALESCE(heartbeat_at, started_at) = ?`,
    )
    .run(holder, now, now, existing.holder, stamp);
  return taken.changes > 0;
}

/** Try to acquire the lock. Returns true if this holder owns the lease. */
export async function acquireLock(db: Db, holder: string): Promise<boolean> {
  const advisory = await holdAdvisory(db, holder);
  if (advisory === "busy") return false;
  try {
    const ok = await withTransaction(db, () => writeLease(db, holder));
    if (!ok && advisory === "acquired") await releaseAdvisory(db, holder);
    return ok;
  } catch (err) {
    if (advisory === "acquired") await releaseAdvisory(db, holder);
    throw err;
  }
}

/**
 * Release the lease if we still hold it, stop the heartbeat, and drop
 * the advisory connection. A holder mismatch deletes nothing — a run
 * that already lost the row must not remove the new holder's lease.
 */
export async function releaseLock(db: Db, holder: string): Promise<boolean> {
  stopBeat(db, holder);
  try {
    const result = await db
      .prepare(`DELETE FROM consolidation_lock WHERE id = 1 AND holder = ?`)
      .run(holder);
    return result.changes > 0;
  } finally {
    await releaseAdvisory(db, holder);
  }
}

/**
 * True while a consolidate run holds a live lease on this store (a row whose
 * heartbeat is younger than STALE_LOCK_MS). Read-only.
 */
export async function leaseHeld(db: Db, now: Date = new Date()): Promise<boolean> {
  const row = await getLockState(db);
  if (!row) return false;
  const stamp = Date.parse(String(row.heartbeat_at ?? row.started_at));
  return Number.isFinite(stamp) && now.getTime() - stamp <= STALE_LOCK_MS;
}

/** Check if a lock exists and return its state. */
export async function getLockState(db: Db): Promise<LockState | null> {
  const row = (await db
    .prepare(
      `SELECT holder, started_at, heartbeat_at
       FROM consolidation_lock WHERE id = 1`,
    )
    .get()) as LockState | undefined;
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Step slots
// ---------------------------------------------------------------------------

/** A model step a run can hold on its own. Copy needs no slot (an append). */
export type Step = "extract" | "integrate";

/** Who started a run: the person (CLI, init, a library call), the server's moments, the assistant's tool. */
export type RunBy = "cli" | "server" | "assistant";

/** Who holds a step: a run's `by`, or `other` for a plain holder (an older engine, or import). */
export type HolderBy = RunBy | "other";

/**
 * A step this run did not do, and why: `held` another run is doing it now;
 * `stood-down` a run the person started is active, so this automatic run does
 * no model step; `handed-over` this run gave its step to that run; `lost`
 * another run took integrate from this run after it had committed a batch
 * (the committed batches stay; `by` and `since` name that run as the slot
 * does, or `other` and the moment of finding when it cannot be read).
 */
export interface StepBusy {
  step: Step;
  by: HolderBy;
  /** When the holder took the step (held), or the person's run started. ISO. */
  since: string;
  reason: "held" | "stood-down" | "handed-over" | "lost";
  /** Stood down: the steps the person's run asked for (what it does). */
  holderSteps?: Step[];
  /**
   * Held: no live run holds the step yet; the run named (`by`, `since`) is
   * about to take it (it was waiting for a holder that has gone).
   */
  starting?: true;
  /**
   * Postgres: no connection was free for this run's lock session (the
   * server's or the role's connection limit). Nobody holds the step; it did
   * not start. `by` is `other`.
   */
  noConnection?: true;
}

interface SlotEntry {
  id: string;
  by: RunBy;
  since: string;
  at: string;
  pid: number;
  machine: string;
}

interface PersonEntry {
  since: string;
  at: string;
  pid: number;
  machine: string;
  steps: Step[];
}

interface SlotDoc {
  steps: Partial<Record<Step, SlotEntry>>;
  wants: Partial<Record<Step, SlotEntry>>;
  people: Record<string, PersonEntry>;
}

/** How often a waiting run looks at the row again (an in-process write wakes it at once). */
export const SLOT_WAIT_POLL_MS = 1_000;

/** Compare-and-swap conflicts tolerated in one slot write before it gives up. */
const SLOT_WRITE_ATTEMPTS = 8;

/** Advisory key per step: `CONSOLIDATION_ADVISORY_LOCK_KEY` + 1 or + 2 (still safe integers). */
const STEP_ADVISORY_KEY: Record<Step, number> = {
  extract: CONSOLIDATION_ADVISORY_LOCK_KEY + 1,
  integrate: CONSOLIDATION_ADVISORY_LOCK_KEY + 2,
};

const STEPS: Step[] = ["extract", "integrate"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The document a new engine wrote, or null for a plain holder. */
function parseDoc(holder: string): SlotDoc | null {
  if (!holder.startsWith("{")) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(holder);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.steps)) return null;
  return {
    steps: { ...(raw.steps as SlotDoc["steps"]) },
    wants: isRecord(raw.wants) ? { ...(raw.wants as SlotDoc["wants"]) } : {},
    people: isRecord(raw.people) ? { ...(raw.people as SlotDoc["people"]) } : {},
  };
}

function serialiseDoc(doc: SlotDoc): string {
  return JSON.stringify({
    v: 1,
    steps: doc.steps,
    ...(Object.keys(doc.wants).length > 0 ? { wants: doc.wants } : {}),
    ...(Object.keys(doc.people).length > 0 ? { people: doc.people } : {}),
  });
}

function docEmpty(doc: SlotDoc): boolean {
  return (
    Object.keys(doc.steps).length === 0 &&
    Object.keys(doc.wants).length === 0 &&
    Object.keys(doc.people).length === 0
  );
}

/**
 * An entry is live while its own heartbeat is younger than STALE_LOCK_MS, and
 * not when this machine wrote it and its process has gone.
 */
function entryLive(entry: { at?: unknown; pid?: unknown; machine?: unknown }, now: number): boolean {
  if (
    typeof entry.machine === "string" &&
    entry.machine === machineIdentity() &&
    typeof entry.pid === "number" &&
    !pidAlive(entry.pid)
  ) {
    return false;
  }
  const at = Date.parse(String(entry.at));
  return Number.isFinite(at) && now - at <= STALE_LOCK_MS;
}

/** The document with dead entries left out. */
function pruneDoc(doc: SlotDoc, now: number): SlotDoc {
  const out: SlotDoc = { steps: {}, wants: {}, people: {} };
  for (const step of STEPS) {
    const slot = doc.steps[step];
    if (isRecord(slot) && entryLive(slot, now)) out.steps[step] = slot;
    const want = doc.wants[step];
    if (isRecord(want) && entryLive(want, now)) out.wants[step] = want;
  }
  for (const [id, person] of Object.entries(doc.people)) {
    if (isRecord(person) && entryLive(person, now)) out.people[id] = person;
  }
  return out;
}

/** The row as a slot write sees it. */
interface SlotView {
  /** The row read, for the compare-and-swap; null when there is no row. */
  raw: LeaseRow | null;
  /** The document as written (dead entries included); null for no row or a plain holder. */
  written: SlotDoc | null;
  /** A fresh plain holder: every step is its. */
  plain: { since: string } | null;
  /** The live entries (empty for no row, or a plain holder gone stale). */
  doc: SlotDoc;
  now: number;
}

const emptyDoc = (): SlotDoc => ({ steps: {}, wants: {}, people: {} });

async function readView(db: Db): Promise<SlotView> {
  const now = Date.now();
  const row = (await db
    .prepare(`SELECT holder, started_at, heartbeat_at FROM consolidation_lock WHERE id = 1`)
    .get()) as LeaseRow | undefined;
  if (!row) return { raw: null, written: null, plain: null, doc: emptyDoc(), now };
  const parsed = parseDoc(String(row.holder));
  if (parsed) return { raw: row, written: parsed, plain: null, doc: pruneDoc(parsed, now), now };
  const stamp = Date.parse(String(leaseAt(row)));
  const fresh = Number.isFinite(stamp) && now - stamp <= STALE_LOCK_MS;
  return {
    raw: row,
    written: null,
    plain: fresh ? { since: String(row.started_at) } : null,
    doc: emptyDoc(),
    now,
  };
}

/** Write `next` over the row `view` read, by compare-and-swap. False on a conflict. */
async function writeDoc(db: Db, view: SlotView, next: SlotDoc): Promise<boolean> {
  const now = new Date(view.now).toISOString();
  const raw = view.raw;
  if (!raw) {
    if (docEmpty(next)) return true;
    const inserted = await db
      .prepare(
        `INSERT OR IGNORE INTO consolidation_lock (id, holder, started_at, heartbeat_at)
         VALUES (1, ?, ?, ?)`,
      )
      .run(serialiseDoc(next), now, now);
    return inserted.changes > 0;
  }
  if (view.written === null) {
    // A plain holder gone stale: taken over exactly as the lease is.
    const stamp = leaseAt(raw);
    const changed = docEmpty(next)
      ? await db
          .prepare(
            `DELETE FROM consolidation_lock
             WHERE id = 1 AND holder = ? AND COALESCE(heartbeat_at, started_at) = ?`,
          )
          .run(raw.holder, stamp)
      : await db
          .prepare(
            `UPDATE consolidation_lock SET holder = ?, started_at = ?, heartbeat_at = ?
             WHERE id = 1 AND holder = ? AND COALESCE(heartbeat_at, started_at) = ?`,
          )
          .run(serialiseDoc(next), now, now, raw.holder, stamp);
    return changed.changes > 0;
  }
  const changed = docEmpty(next)
    ? await db.prepare(`DELETE FROM consolidation_lock WHERE id = 1 AND holder = ?`).run(raw.holder)
    : await db
        .prepare(`UPDATE consolidation_lock SET holder = ?, heartbeat_at = ? WHERE id = 1 AND holder = ?`)
        .run(serialiseDoc(next), now, raw.holder);
  return changed.changes > 0;
}

const ROW_KEPT_CHANGING = "The consolidation lock row kept changing; try again.";

/**
 * Read the row, decide, write by compare-and-swap; on a conflict read again.
 * `decide` returns `next` to write (a copy of `view.doc`, changed), or no
 * `next` to leave the row as it is.
 */
async function updateSlots<T>(
  db: Db,
  decide: (view: SlotView) => { next?: SlotDoc; result: T },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const view = await readView(db);
    const { next, result } = decide(view);
    if (next === undefined) return result;
    if (await writeDoc(db, view, next)) {
      wakeSlotWaiters();
      return result;
    }
    if (attempt >= SLOT_WRITE_ATTEMPTS) throw new Error(ROW_KEPT_CHANGING);
  }
}

function cloneDoc(doc: SlotDoc): SlotDoc {
  return { steps: { ...doc.steps }, wants: { ...doc.wants }, people: { ...doc.people } };
}

function entryFor(runId: string, by: RunBy, now: number): SlotEntry {
  const iso = new Date(now).toISOString();
  return { id: runId, by, since: iso, at: iso, pid: process.pid, machine: machineIdentity() };
}

/** The oldest live person's run other than `runId`. */
function otherPerson(doc: SlotDoc, runId: string): PersonEntry | null {
  const others = Object.entries(doc.people)
    .filter(([id]) => id !== runId)
    .map(([, p]) => p)
    .sort((a, b) => String(a.since).localeCompare(String(b.since)));
  return others[0] ?? null;
}

function standDown(step: Step, person: PersonEntry): StepBusy {
  return {
    step,
    by: "cli",
    since: person.since,
    reason: "stood-down",
    ...(Array.isArray(person.steps) ? { holderSteps: [...person.steps] } : {}),
  };
}

function heldBy(step: Step, entry: { by: HolderBy; since: string }): StepBusy {
  return { step, by: entry.by, since: entry.since, reason: "held" };
}

// In-process waiters: any slot write in this process wakes them to look again.
const slotWaiters = new Set<() => void>();

function wakeSlotWaiters(): void {
  for (const wake of [...slotWaiters]) wake();
}

// ---------------------------------------------------------------------------
// Postgres: one advisory session per run
// ---------------------------------------------------------------------------

interface RunSession {
  session: PostgresBackend;
  steps: Set<Step>;
}

/**
 * One advisory session per run, keyed by run id, never shared between runs on
 * one handle: advisory locks re-enter within a session, so two runs on one
 * session could each "take" a step's key and the key would mean nothing.
 */
const runSessions = new WeakMap<object, Map<string, RunSession>>();

function runSessionsFor(db: object): Map<string, RunSession> {
  let map = runSessions.get(db);
  if (!map) {
    map = new Map();
    runSessions.set(db, map);
  }
  return map;
}

type KeyOutcome = "na" | "ok" | "busy" | "other" | "limit";

/**
 * The run's session, opened at its first step and held until `releaseRun`,
 * with the store's key taken shared. `other`: an older engine or import holds
 * that key; `limit`: no connection is free.
 */
async function ensureRunSession(db: Db, runId: string): Promise<KeyOutcome> {
  if (runSessionsFor(db).has(runId)) return "ok";
  const open = postgresSessionOpener(db);
  if (!open) return "na";
  let session: PostgresBackend;
  try {
    try {
      session = await open();
    } catch (err) {
      if (!isConnectionLimitError(err) || !(await releaseReadSession(db))) throw err;
      session = await openWithinLimit(open);
    }
  } catch (err) {
    if (isConnectionLimitError(err)) return "limit";
    throw err;
  }
  try {
    const result = await session.query(`SELECT pg_try_advisory_lock_shared($1::bigint) AS locked`, [
      CONSOLIDATION_ADVISORY_LOCK_KEY,
    ]);
    if (!isPgTrue(result.rows[0]?.locked)) {
      await session.close().catch(() => undefined);
      return "other";
    }
  } catch (err) {
    await session.close().catch(() => undefined);
    throw err;
  }
  runSessionsFor(db).set(runId, { session, steps: new Set() });
  session.onLost?.((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[facthouse] Lost the Postgres session that held a consolidation step: ${message}`);
  });
  watchClose(db);
  return "ok";
}

/** Take the step's key on the run's own session (before the row names the run). */
async function takeStepKey(db: Db, runId: string, step: Step): Promise<KeyOutcome> {
  const opened = await ensureRunSession(db, runId);
  if (opened !== "ok") return opened;
  const run = runSessionsFor(db).get(runId)!;
  if (run.steps.has(step)) return "ok";
  const result = await run.session.query(`SELECT pg_try_advisory_lock($1::bigint) AS locked`, [
    STEP_ADVISORY_KEY[step],
  ]);
  if (!isPgTrue(result.rows[0]?.locked)) return "busy";
  run.steps.add(step);
  return "ok";
}

async function dropStepKey(db: object, runId: string, step: Step): Promise<void> {
  const run = runSessions.get(db)?.get(runId);
  if (!run || !run.steps.has(step)) return;
  run.steps.delete(step);
  try {
    await run.session.query(`SELECT pg_advisory_unlock($1::bigint)`, [STEP_ADVISORY_KEY[step]]);
  } catch {
    // Dropping the session releases a session lock either way.
  }
}

async function closeRunSession(db: object, runId: string): Promise<void> {
  const map = runSessions.get(db);
  const run = map?.get(runId);
  if (!run) return;
  map!.delete(runId);
  await run.session.close().catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Heartbeat: one timer per run refreshes every entry it holds
// ---------------------------------------------------------------------------

const runBeats = new WeakMap<object, Map<string, ReturnType<typeof setInterval>>>();

/**
 * Steps a run has given back (or tried to: a busy store can refuse the
 * write). Its heartbeat never refreshes them, so a give-back the store
 * refused expires on its own unless `releaseRun` gives it back first.
 */
const givenUp = new WeakMap<object, Map<string, Set<Step>>>();

function givenUpBy(db: object, runId: string): Set<Step> {
  let map = givenUp.get(db);
  if (!map) {
    map = new Map();
    givenUp.set(db, map);
  }
  let steps = map.get(runId);
  if (!steps) {
    steps = new Set();
    map.set(runId, steps);
  }
  return steps;
}

function startRunHeartbeat(db: Db, runId: string): void {
  let map = runBeats.get(db);
  if (!map) {
    map = new Map();
    runBeats.set(db, map);
  }
  if (map.has(runId)) return;
  watchClose(db);
  const timer = setInterval(() => {
    void refreshRunEntries(db, runId).catch(() => {
      // A busy or closed store skips this beat; the next one tries again,
      // and a commit's fence reads the row itself.
    });
  }, LOCK_HEARTBEAT_MS);
  if (typeof timer.unref === "function") timer.unref();
  map.set(runId, timer);
}

function stopRunHeartbeat(db: object, runId: string): void {
  const map = runBeats.get(db);
  const timer = map?.get(runId);
  if (timer === undefined) return;
  clearInterval(timer);
  map!.delete(runId);
}

/** Every entry carrying `runId` gets a new `at`, in one write. Never another run's. */
export async function refreshRunEntries(db: Db, runId: string): Promise<void> {
  await updateSlots(db, (view) => {
    if (!view.written) return { result: undefined };
    const next = cloneDoc(view.doc);
    const at = new Date(view.now).toISOString();
    const gaveUp = givenUp.get(db)?.get(runId);
    let mine = false;
    for (const step of STEPS) {
      const slot = view.written.steps[step];
      if (slot?.id === runId && !gaveUp?.has(step)) {
        next.steps[step] = { ...slot, at };
        mine = true;
      }
      const want = view.written.wants[step];
      if (want?.id === runId) {
        next.wants[step] = { ...want, at };
        mine = true;
      }
    }
    const person = view.written.people[runId];
    if (person) {
      next.people[runId] = { ...person, at };
      mine = true;
    }
    return mine ? { next, result: undefined } : { result: undefined };
  });
}

// ---------------------------------------------------------------------------
// The API: the one owner of who holds which step
// ---------------------------------------------------------------------------

/**
 * A run the person started posts itself before copy, with the model steps it
 * asked for, so automatic runs stand down from its first moment. Never
 * written into a plain holder (every step is busy then anyway).
 */
export async function announceRun(db: Db, runId: string, steps: Step[]): Promise<void> {
  const posted = await updateSlots(db, (view) => {
    if (view.plain) return { result: false };
    const next = cloneDoc(view.doc);
    const iso = new Date(view.now).toISOString();
    next.people[runId] = {
      since: iso,
      at: iso,
      pid: process.pid,
      machine: machineIdentity(),
      steps: [...steps],
    };
    return { next, result: true };
  });
  if (posted) startRunHeartbeat(db, runId);
}

export type TakeStep =
  | { held: true }
  | { held: false; busy: StepBusy }
  | { held: false; wait: StepBusy };

/** What a run asking for `step` meets in the row, before any key is taken. */
type Verdict = { kind: "busy"; busy: StepBusy } | { kind: "free" } | { kind: "want"; holder: SlotEntry };

function verdictFor(view: SlotView, runId: string, step: Step, by: RunBy): Verdict {
  if (view.plain) return { kind: "busy", busy: heldBy(step, { by: "other", since: view.plain.since }) };
  const doc = view.doc;
  if (by !== "cli") {
    const person = otherPerson(doc, runId);
    if (person) return { kind: "busy", busy: standDown(step, person) };
  }
  const slot = doc.steps[step];
  const want = doc.wants[step];
  const wantedByOther = want !== undefined && want.id !== runId;
  if (slot && slot.id !== runId) {
    // A person's run waits for an automatic holder; never for another person's.
    if (by === "cli" && slot.by !== "cli" && !wantedByOther) return { kind: "want", holder: slot };
    // Name the run doing the step, never one that is only waiting for it.
    return { kind: "busy", busy: heldBy(step, slot) };
  }
  // No live holder: the waiting run is about to take the step, not doing it.
  if (wantedByOther) return { kind: "busy", busy: { ...heldBy(step, want), starting: true } };
  return { kind: "free" };
}

/**
 * Ask for a step. Free (or dead) → this run holds it. An automatic run while
 * a person's run is active → stood down. A person's run meeting an automatic
 * holder → its want is posted and `wait` names the holder (`waitForStep`
 * next). Anything else → `held`, naming who and since. On Postgres the
 * step's key is taken before the row names this run, so a live holder the
 * row was wrongly stripped of still keeps its step.
 */
export async function takeStep(db: Db, runId: string, step: Step, by: RunBy): Promise<TakeStep> {
  for (let attempt = 1; ; attempt++) {
    const view = await readView(db);
    const verdict = verdictFor(view, runId, step, by);
    if (verdict.kind === "busy") return { held: false, busy: verdict.busy };
    const next = cloneDoc(view.doc);
    if (verdict.kind === "want") {
      next.wants[step] = entryFor(runId, by, view.now);
      if (await writeDoc(db, view, next)) {
        wakeSlotWaiters();
        startRunHeartbeat(db, runId);
        return { held: false, wait: heldBy(step, verdict.holder) };
      }
    } else {
      const nowIso = new Date(view.now).toISOString();
      const key = await takeStepKey(db, runId, step);
      if (key === "limit") {
        return { held: false, busy: { ...heldBy(step, { by: "other", since: nowIso }), noConnection: true } };
      }
      if (key === "other") {
        return { held: false, busy: heldBy(step, { by: "other", since: nowIso }) };
      }
      if (key === "busy") {
        return { held: false, busy: heldBy(step, view.doc.steps[step] ?? { by: "other", since: nowIso }) };
      }
      next.steps[step] = entryFor(runId, by, view.now);
      if (next.wants[step]?.id === runId) delete next.wants[step];
      if (await writeDoc(db, view, next)) {
        wakeSlotWaiters();
        givenUp.get(db)?.get(runId)?.delete(step);
        startRunHeartbeat(db, runId);
        return { held: true };
      }
      await dropStepKey(db, runId, step);
    }
    if (attempt >= SLOT_WRITE_ATTEMPTS) throw new Error(ROW_KEPT_CHANGING);
  }
}

export type WaitForStep = { held: true } | { held: false; busy: StepBusy } | { held: false; aborted: true };

/**
 * A person's run waits for a step an automatic run holds: the holder hands it
 * over at its next release (after the chunk or integrate batch in hand; an
 * older engine's integrate, after its whole claimed pass).
 * Also taken when the holder dies (its entry goes stale, or its process is
 * gone on this machine). An abort withdraws the want and returns.
 */
export async function waitForStep(
  db: Db,
  runId: string,
  step: Step,
  abort?: AbortSignal,
): Promise<WaitForStep> {
  let keyDeadline: number | null = null;
  for (;;) {
    if (abort?.aborted) {
      await withdrawWant(db, runId, step);
      // Handed over while stopping: give it up (or hand it on).
      await releaseStep(db, runId, step);
      return { held: false, aborted: true };
    }
    const outcome = await updateSlots<"held" | "waiting" | StepBusy>(db, (view) => {
      if (view.plain) return { result: heldBy(step, { by: "other", since: view.plain.since }) };
      const next = cloneDoc(view.doc);
      const slot = next.steps[step];
      const want = next.wants[step];
      if (slot?.id === runId) return { result: "held" };
      // Another run now waits in our place: name the run doing the step, or
      // (no live holder) the run about to take it, never as doing it.
      if (want && want.id !== runId) {
        return { result: slot ? heldBy(step, slot) : { ...heldBy(step, want), starting: true as const } };
      }
      if (!slot) {
        next.steps[step] = entryFor(runId, "cli", view.now);
        delete next.wants[step];
        return { next, result: "held" };
      }
      if (slot.by === "cli") return { result: heldBy(step, slot) };
      if (!want) {
        // Our want went stale (a starved heartbeat): post it again.
        next.wants[step] = entryFor(runId, "cli", view.now);
        return { next, result: "waiting" };
      }
      return { result: "waiting" };
    });
    if (outcome === "held") {
      const key = await takeStepKey(db, runId, step);
      if (key === "ok" || key === "na") {
        givenUp.get(db)?.get(runId)?.delete(step);
        return { held: true };
      }
      // The holder has not let go of its key yet: a moment more, then busy.
      keyDeadline ??= Date.now() + LOCK_OPEN_RETRY_MS;
      if (key === "busy" && Date.now() < keyDeadline) {
        await new Promise((resolve) => setTimeout(resolve, LOCK_OPEN_PAUSE_MS));
        continue;
      }
      await releaseStep(db, runId, step);
      return { held: false, busy: heldBy(step, { by: "other", since: new Date().toISOString() }) };
    }
    if (outcome !== "waiting") {
      await withdrawWant(db, runId, step);
      return { held: false, busy: outcome };
    }
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        slotWaiters.delete(done);
        abort?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, SLOT_WAIT_POLL_MS);
      slotWaiters.add(done);
      abort?.addEventListener("abort", done, { once: true });
    });
  }
}

async function withdrawWant(db: Db, runId: string, step: Step): Promise<void> {
  await updateSlots(db, (view) => {
    if (view.written?.wants[step]?.id !== runId) return { result: undefined };
    const next = cloneDoc(view.doc);
    delete next.wants[step];
    return { next, result: undefined };
  });
}

export type SlotState = "own" | "yield" | "lost";

/**
 * Read only: does this run still hold `step`, and should it yield it? `yield`:
 * a person's run wants it, or this automatic run sees a person's run active;
 * a yielding run finishes the chunk (or integrate batch) in hand, commits it and
 * releases. `lost`: another run, or a plain holder, has the step.
 */
export async function slotState(db: Db, runId: string, step: Step, by: RunBy): Promise<SlotState> {
  const view = await readView(db);
  // Our own slot is never judged dead by us: we are running.
  if (view.written?.steps[step]?.id !== runId) return "lost";
  const want = view.doc.wants[step];
  if (want && want.id !== runId) return "yield";
  if (by !== "cli" && otherPerson(view.doc, runId)) return "yield";
  return "own";
}

/**
 * Read only: who holds `step` now, and since when; a plain holder (an older
 * engine or import) is `other`. Null when no live run holds it.
 */
export async function stepHolder(db: Db, step: Step): Promise<{ by: HolderBy; since: string } | null> {
  const view = await readView(db);
  if (view.plain) return { by: "other", since: view.plain.since };
  const slot = view.doc.steps[step];
  return slot ? { by: slot.by, since: slot.since } : null;
}

/**
 * Read only: the person's run an automatic run stands down for (when it
 * started, what it does), or null when none is active.
 */
export async function standingDownFor(db: Db, runId: string, step: Step): Promise<StepBusy | null> {
  const view = await readView(db);
  const person = otherPerson(view.doc, runId);
  return person ? standDown(step, person) : null;
}

/**
 * The fence, first inside a write transaction: true while this run still
 * holds `step` (its heartbeat is refreshed in the same write); false means
 * the transaction must write nothing.
 */
export async function fenceStep(db: Db, runId: string, step: Step): Promise<boolean> {
  return updateSlots(db, (view) => {
    const own = view.written?.steps[step];
    if (!own || own.id !== runId) return { result: false };
    const next = cloneDoc(view.doc);
    next.steps[step] = { ...own, at: new Date(view.now).toISOString() };
    return { next, result: true };
  });
}

/** One release of a slot: handed to a live want of another run, else removed. */
function releaseInto(next: SlotDoc, runId: string, step: Step, now: number): StepBusy | null {
  const want = next.wants[step];
  if (want && want.id !== runId) {
    const iso = new Date(now).toISOString();
    next.steps[step] = { ...want, since: iso, at: iso };
    delete next.wants[step];
    return { step, by: want.by, since: iso, reason: "handed-over" };
  }
  delete next.steps[step];
  return null;
}

/**
 * Give up `step`. With a live want from another run this is a handover: the
 * wanter becomes the holder (`since` now), so no third run slips in between.
 * Otherwise the slot goes; the last entry out deletes the row.
 */
export async function releaseStep(
  db: Db,
  runId: string,
  step: Step,
): Promise<{ handedTo: StepBusy | null }> {
  // From now on the heartbeat leaves this step alone, even if the write fails.
  givenUpBy(db, runId).add(step);
  // The key goes first: the wanter takes it once it sees its id.
  await dropStepKey(db, runId, step);
  return updateSlots(db, (view) => {
    if (view.written?.steps[step]?.id !== runId) return { result: { handedTo: null } };
    const next = cloneDoc(view.doc);
    const handedTo = releaseInto(next, runId, step, view.now);
    return { next, result: { handedTo } };
  });
}

/**
 * Everything this run holds goes: its slots (each handed over when wanted),
 * its wants, its person entry, its heartbeat and its Postgres session. Called
 * in every run's `finally`; a slot handed to this run while it was stopping
 * is released (or handed on) the same way. Never throws: a failure is logged
 * and the entries go stale by their own heartbeat.
 */
export async function releaseRun(db: Db, runId: string): Promise<void> {
  stopRunHeartbeat(db, runId);
  try {
    for (const step of STEPS) await dropStepKey(db, runId, step);
    await updateSlots(db, (view) => {
      const written = view.written;
      if (!written) return { result: undefined };
      const next = cloneDoc(view.doc);
      let changed = false;
      for (const step of STEPS) {
        if (written.steps[step]?.id === runId) {
          releaseInto(next, runId, step, view.now);
          changed = true;
        }
        if (written.wants[step]?.id === runId) {
          delete next.wants[step];
          changed = true;
        }
      }
      if (written.people[runId]) {
        delete next.people[runId];
        changed = true;
      }
      return changed ? { next, result: undefined } : { result: undefined };
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[facthouse] could not release this run's consolidation steps (they expire on their own): ${message}`);
  } finally {
    givenUp.get(db)?.delete(runId);
    await closeRunSession(db, runId);
  }
}
