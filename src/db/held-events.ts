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
import type { Db } from "./connection.js";
import {
  createSession,
  ensureSession,
  getLatestSession,
  insertEvent,
} from "./sessions.js";
import type { SessionEvent } from "../types/data.js";

/** Folder under the data directory. One definition. */
export const HELD_EVENTS_DIR = "pending";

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
  const mcpSessionId = ev.session_id ? null : await resolveOwnSession(db, ev.label_project);
  if (ev.session_id) {
    await ensureSession(db, { id: ev.session_id, source_tool: "cli", project: ev.project });
  }
  return insertEvent(db, {
    id: ev.id,
    created_at: ev.created_at,
    mcp_session_id: mcpSessionId,
    client_session_id: ev.session_id,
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
  files: number;
  bytes: number;
}

/** How many events are held, and their size. Zero when there is no folder. */
export function heldEventCounts(dataDir: string): HeldCounts {
  const dir = heldEventsPath(dataDir);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return { files: 0, bytes: 0 };
  }
  let bytes = 0;
  for (const name of names) {
    try {
      bytes += statSync(path.join(dir, name)).size;
    } catch {
      // Ingested between the listing and the stat.
    }
  }
  return { files: names.length, bytes };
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
    counts.files >= HELD_EVENTS_MAX_FILES ||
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

/**
 * Insert every held event, oldest first, deleting each file after its own
 * commit. A file that does not parse is renamed `.bad` and left for a person
 * (never retried for ever, never silently deleted). Returns how many were
 * inserted.
 */
export async function ingestHeldEvents(db: Db, dataDir: string): Promise<number> {
  const dir = heldEventsPath(dataDir);
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith(".json"))
      .sort();
  } catch {
    return 0;
  }
  let inserted = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    let ev: RecordedEvent;
    try {
      ev = JSON.parse(readFileSync(file, "utf-8")) as RecordedEvent;
      if (!ev.id || typeof ev.content !== "string") throw new Error("not a held event");
    } catch {
      try {
        renameSync(file, `${file}.bad`);
      } catch {
        // Another opener took it.
      }
      continue;
    }
    await insertRecordedEvent(db, ev);
    inserted += 1;
    try {
      unlinkSync(file);
    } catch {
      // Already ingested and deleted by another opener; the id keeps it single.
    }
  }
  return inserted;
}
