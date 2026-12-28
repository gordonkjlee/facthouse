/**
 * Events `record` could not write yet, held on disk until a writable opener
 * ingests them.
 *
 * `record` runs from hooks: short timeouts, stderr nobody reads, and in record
 * mode there is no copy behind it, so an event it drops is lost. It never
 * upgrades a store (a backup and a rescore do not fit in a hook). When the
 * store is older than this Facthouse, or this Facthouse may not change it, the
 * event is held here instead:
 *
 * - one file per event (`.tmp`, then rename), so hooks firing together on
 *   Windows cannot interleave their lines in a shared file;
 * - each carries an id minted when it was held and its original times, so
 *   ingesting it twice (a crash between commit and delete) inserts it once;
 * - ingested in file-name order (the name starts with the time), each file
 *   deleted after its own commit;
 * - capped, so a store nobody opens again cannot fill the disk.
 *
 * The folder holds raw conversation text outside the database. `stats` counts
 * it and the README names it beside the store's other files.
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isSqliteFullError, isStoreBusyError, type Db } from "./connection.js";
import {
  clientSessionId,
  createSession,
  ensureSession,
  getLatestSession,
  getSession,
  insertEvent,
} from "./sessions.js";
import type { SessionEvent } from "../types/data.js";
import { isStoreGuardError } from "./store-guard.js";
import { DiskBudgetError, type DiskBudgetFacts } from "./disk-budget.js";

/** Folder under the data directory. One definition. */
export const HELD_EVENTS_DIR = "held";

/** At most this many held events… */
export const HELD_EVENTS_MAX_FILES = 1000;
/** …and this many bytes of them. Past either, a new event is dropped and counted. */
export const HELD_EVENTS_MAX_BYTES = 50 * 1024 * 1024;

/** One event `record` was asked to write, with everything it resolved then. */
export interface RecordedEvent {
  role: SessionEvent["role"];
  event_type: SessionEvent["event_type"];
  content: string;
  content_type: SessionEvent["content_type"];
  /** The client's conversation id, when the hook gave one. */
  session_id: string | null;
  speaker: string | null;
  occurred_at: string | null;
  /** The project the event was said in (see `sessionProject`). */
  project: string | null;
  /** An explicit project label (`FACTHOUSE_PROJECT`), for the fallback session. */
  label_project: string | null;
  /**
   * With no session id: the store's latest session when the line was held,
   * so it joins the session it would have joined then, not whichever is
   * latest when it is finally added.
   */
  fallback_session_id?: string | null;
  /** Set when held: inserting it again is then a no-op. */
  id?: string;
  created_at?: string;
}

export function heldEventsPath(dataDir: string): string {
  return path.join(dataDir, HELD_EVENTS_DIR);
}

/**
 * Insert one recorded event. The one path `record` and the ingest of held
 * events share, so a held event lands exactly as it would have.
 *
 * With no session id the event joins the most recent session (or a new one on
 * a store that has none): see `recordEvent` for why that fallback exists.
 */
export async function insertRecordedEvent(db: Db, ev: RecordedEvent): Promise<SessionEvent> {
  // The hook's conversation id as this store keeps it; one that names nothing
  // is a line with no id (a held file from an older engine can carry one).
  const sessionId = await clientSessionId(db, ev.session_id);
  const held = ev.fallback_session_id ? await getSession(db, ev.fallback_session_id) : null;
  const mcpSessionId = sessionId
    ? null
    : held
      ? held.id
      : await resolveOwnSession(db, ev.label_project);
  if (sessionId) {
    await ensureSession(db, { id: sessionId, source_tool: "cli", project: ev.project });
  }
  return insertEvent(db, {
    id: ev.id,
    created_at: ev.created_at,
    mcp_session_id: mcpSessionId,
    client_session_id: sessionId,
    event_type: ev.event_type,
    role: ev.role,
    content: ev.content,
    content_type: ev.content_type,
    occurred_at: ev.occurred_at,
    speaker: ev.speaker,
  });
}

async function resolveOwnSession(db: Db, project: string | null): Promise<string> {
  const latest = await getLatestSession(db);
  if (latest) {
    if (latest.project == null && project != null) {
      await ensureSession(db, { id: latest.id, source_tool: latest.source_tool, project });
    }
    return latest.id;
  }
  return (await createSession(db, { source_tool: "cli", project })).id;
}

export interface HeldCounts {
  /** Lines waiting to be added. */
  files: number;
  /** Bytes on disk in the folder, including set-aside and unfinished files. */
  bytes: number;
  /** Files set aside (`.bad`) or never finished (`.tmp`): kept for a person. */
  setAside: number;
}

/** How many lines are held, and the folder's size. Zero when there is no folder. */
export function heldEventCounts(dataDir: string): HeldCounts {
  const dir = heldEventsPath(dataDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return { files: 0, bytes: 0, setAside: 0 };
  }
  let bytes = 0;
  let files = 0;
  let setAside = 0;
  for (const name of names) {
    if (name.endsWith(".json")) files += 1;
    else if (name.endsWith(".bad") || name.endsWith(".tmp")) setAside += 1;
    else continue;
    try {
      bytes += statSync(path.join(dir, name)).size;
    } catch {
      // Added between the listing and the stat.
    }
  }
  return { files, bytes, setAside };
}

export type HoldResult =
  | { held: true; id: string; created_at: string; file: string }
  | { held: false; reason: "full" };

/** Hold one event on disk. Never throws for a full folder; says so instead. */
export function holdEvent(dataDir: string, ev: RecordedEvent, now: Date = new Date()): HoldResult {
  const dir = heldEventsPath(dataDir);
  mkdirSync(dir, { recursive: true });
  const id = ev.id ?? randomUUID();
  const createdAt = ev.created_at ?? now.toISOString();
  const body = JSON.stringify({ ...ev, id, created_at: createdAt });
  const counts = heldEventCounts(dataDir);
  if (
    counts.files + counts.setAside >= HELD_EVENTS_MAX_FILES ||
    counts.bytes + Buffer.byteLength(body) > HELD_EVENTS_MAX_BYTES
  ) {
    return { held: false, reason: "full" };
  }
  // The name sorts by time; pid and random bytes keep two hooks in the same
  // millisecond apart.
  const stamp = createdAt.replace(/[:.]/g, "-");
  const name = `${stamp}-${process.pid}-${randomBytes(4).toString("hex")}.json`;
  const file = path.join(dir, name);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, body, "utf-8");
  renameSync(tmp, file);
  return { held: true, id, created_at: createdAt, file };
}

export interface IngestResult {
  inserted: number;
  /** Lines that could not be added this pass (kept for a later one), or set aside. */
  failed: number;
  /** Lines still waiting after this pass. */
  waiting: number;
  reason: string | null;
  /** The last disk-budget refusal's facts, when one refused a line. */
  refused: DiskBudgetFacts | null;
}

/**
 * The store refused a write for now, not for anything wrong with the line:
 * another version's guard, a busy lock, the disk budget, or a full disk. The
 * one list: a held line refused for one of these is kept for the next try.
 */
export function isTransientStoreRefusal(err: unknown): boolean {
  return (
    isStoreGuardError(err) ||
    isStoreBusyError(err) ||
    err instanceof DiskBudgetError ||
    isSqliteFullError(err)
  );
}

/**
 * Add every held line, oldest first, deleting each file after its own commit.
 * Best-effort, never throws: it stops at the first line the store refuses
 * for now and leaves the rest for the next opener. A file that does not
 * parse, or whose insert fails for a reason outside
 * {@link isTransientStoreRefusal}, is renamed `.bad` and left for a person
 * (never retried for ever, never silently deleted; renaming it back to
 * `.json` puts it in the queue again). A line larger than the store takes in
 * one line under its disk budget is passed over and kept as it is (it goes in
 * by itself once the limit is raised); the lines behind it still go in.
 */
export async function ingestHeldEvents(db: Db, dataDir: string): Promise<IngestResult> {
  const dir = heldEventsPath(dataDir);
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith(".json"))
      .sort();
  } catch {
    return { inserted: 0, failed: 0, waiting: 0, reason: null, refused: null };
  }
  let inserted = 0;
  let passedOver = 0;
  let reason: string | null = null;
  let refused: DiskBudgetFacts | null = null;
  for (let i = 0; i < names.length; i += 1) {
    const file = path.join(dir, names[i]);
    let ev: RecordedEvent;
    try {
      ev = JSON.parse(readFileSync(file, "utf-8")) as RecordedEvent;
      if (!ev.id || typeof ev.content !== "string") throw new Error("not a held line");
    } catch {
      setAside(file);
      continue;
    }
    try {
      await insertRecordedEvent(db, ev);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof DiskBudgetError) refused = err.facts;
      if (err instanceof DiskBudgetError && err.kind === "oversized") {
        // Too big for this store's limit, whatever is removed: kept, and the
        // lines behind it go on.
        passedOver += 1;
        reason = message;
        continue;
      }
      const transient = isTransientStoreRefusal(err);
      if (!transient) setAside(file);
      return {
        inserted,
        failed: passedOver + 1,
        waiting: passedOver + names.length - i - (transient ? 0 : 1),
        reason: message,
        refused,
      };
    }
    inserted += 1;
    try {
      unlinkSync(file);
    } catch {
      // Already added and deleted by another opener; the id keeps it single.
    }
  }
  return { inserted, failed: passedOver, waiting: passedOver, reason, refused };
}

function setAside(file: string): void {
  try {
    renameSync(file, `${file}.bad`);
  } catch {
    // Another opener took it.
  }
}
