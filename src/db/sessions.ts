/**
 * Data access for sessions and session events.
 */

import { randomUUID } from "node:crypto";
import { withTransaction } from "./connection.js";
import type { Db } from "./connection.js";
import type { Session, SessionEvent } from "../types/data.js";
import { speakerNameOf } from "./session-facts.js";
import { lookupId, storableId, storableTextOrNull, wholeSqliteText } from "./stored-text.js";
import {
  conversationKeyOf,
  DiskBudgetError,
  getBoundDiskBudget,
  lineAdmission,
  reclaimForLines,
  storedLineBytes,
} from "./disk-budget.js";

// ---------------------------------------------------------------------------
// Input types
// ---------------------------------------------------------------------------

export interface NewSession {
  source_tool: string | null;
  project: string | null;
}

export interface NewSessionEvent {
  mcp_session_id?: string | null;
  client_session_id?: string | null;
  event_type: SessionEvent["event_type"];
  role: SessionEvent["role"];
  content_type?: SessionEvent["content_type"];
  content: string | null;
  content_ref?: string | null;
  metadata?: Record<string, unknown> | null;
  /**
   * When the turn was said, if the source recorded it. Omit or null when
   * unknown — do not copy copy time here.
   */
  occurred_at?: string | null;
  speaker?: string | null;
  /**
   * An id minted before the store could be written (a `record` held while the
   * store was being upgraded). With it, a second insert of the same event is
   * ignored, so ingesting a held event twice is harmless.
   */
  id?: string;
  /** When the event was first recorded, for a held event; else now. */
  created_at?: string;
}

export interface GetEventsOpts {
  after_sequence?: number;
  limit?: number;
}

/**
 * The conversation an event belongs to.
 *
 * `client_session_id` is the client's own conversation (a Claude Code JSONL
 * file, `record --session-id`, `FACTHOUSE_CLIENT_SESSION`). Prefer it:
 * `mcp_session_id` is our MCP connection, one per handshake, not one per chat.
 *
 * Pull writes only the client column and never calls `getLatestSession()`.
 * Events with neither column are unkeyed — examined and declined, not attached
 * to whatever was last active. SQL that partitions sessions must use the same
 * order: `COALESCE(NULLIF(client_session_id, ''), NULLIF(mcp_session_id, ''), id)` in `prune.ts`.
 */
export type ConversationRef = { kind: "client" | "mcp"; id: string };

export function conversationRef(event: {
  client_session_id: string | null;
  mcp_session_id: string | null;
}): ConversationRef | null {
  // Empty string is the same as null: COALESCE would treat it as a key,
  // so prune uses NULLIF to match this truthiness.
  const client = event.client_session_id || null;
  const mcp = event.mcp_session_id || null;
  if (client) return { kind: "client", id: client };
  if (mcp) return { kind: "mcp", id: mcp };
  return null;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** Create a new session and return it. */
export async function createSession(
  db: Db,
  opts: NewSession,
): Promise<Session> {
  const id = randomUUID();
  const now = new Date().toISOString();
  // Labels as a store can hold them: a client's own name can hold a NUL.
  const sourceTool = storableTextOrNull(opts.source_tool);
  const project = storableTextOrNull(opts.project);

  await db.prepare(
    `INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, sourceTool, project, now, now);

  return {
    id,
    source_tool: sourceTool,
    project,
    started_at: now,
    last_activity_at: now,
  };
}

/**
 * Make sure a session row exists for this id.
 *
 * Pull uses the client's conversation id (the JSONL file name / payload
 * sessionId) as `sessions.id`, so `client_session_id` on events joins to
 * `sessions.project`. MCP `createSession` still mints a UUID.
 *
 * `project` is provenance of which project group produced the conversation,
 * not a tenant. A later call fills a null project; it does not overwrite one
 * that is already set.
 */
export async function ensureSession(
  db: Db,
  opts: { id: string; source_tool: string | null; project: string | null },
): Promise<Session> {
  // Labels as a store can hold them (stored-text.ts). The id is the caller's:
  // a client-minted one has been through `clientSessionId`.
  const sourceTool = storableTextOrNull(opts.source_tool);
  const project = storableTextOrNull(opts.project);
  const existing = await getSession(db, opts.id);
  if (existing) {
    if (existing.project == null && project != null) {
      await db.prepare(
        `UPDATE sessions SET project = ? WHERE id = ? AND project IS NULL`,
      ).run(project, opts.id);
      return { ...existing, project };
    }
    return existing;
  }

  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(opts.id, sourceTool, project, now, now);

  return {
    id: opts.id,
    source_tool: sourceTool,
    project,
    started_at: now,
    last_activity_at: now,
  };
}

/** Update the last_activity_at timestamp for a session. */
export async function updateLastActivity(
  db: Db,
  sessionId: string,
): Promise<void> {
  await db.prepare(
    `UPDATE sessions SET last_activity_at = ? WHERE id = ?`,
  ).run(new Date().toISOString(), sessionId);
}

/** How many session ids one `IN` lookup binds. Callers with more chunk. */
const PROJECT_LOOKUP_CHUNK = 500;

/**
 * The project recorded on each session, keyed by session id.
 *
 * One `SELECT id, project FROM sessions WHERE id IN (...)` per chunk of
 * {@link PROJECT_LOOKUP_CHUNK}. Ids with no session row are absent from
 * the map. A session whose project is null is present, with a null value.
 * The stored project string is returned as recorded — not rewritten.
 */
export async function getProjectsForSessions(
  db: Db,
  ids: readonly string[],
): Promise<Map<string, string | null>> {
  const projects = new Map<string, string | null>();
  for (let offset = 0; offset < ids.length; offset += PROJECT_LOOKUP_CHUNK) {
    const chunk = ids.slice(offset, offset + PROJECT_LOOKUP_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = (await db
      .prepare(`SELECT id, project FROM sessions WHERE id IN (${placeholders})`)
      .all(...chunk)) as Array<{ id: string; project: string | null }>;
    for (const row of rows) projects.set(row.id, row.project);
  }
  return projects;
}

/** Retrieve a session by ID, or null if not found. */
export async function getSession(
  db: Db,
  sessionId: string,
): Promise<Session | null> {
  const row = await db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(sessionId);
  return (row as unknown as Session) ?? null;
}

/**
 * A conversation id a client minted (a transcript's `sessionId`, a hook
 * payload's `session_id`) as this store keeps it, or null when it names
 * nothing and the caller's fallback for a missing id applies. An id holding a
 * NUL is kept only where a session with exactly that id already exists — an
 * older SQLite store keyed the conversation that way, and its next line
 * belongs with it (`lookupId`); anywhere else it would be a new id no engine
 * holds safely (stored-text.ts).
 */
export async function clientSessionId(db: Db, id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  if (storableId(id) !== null) return id;
  const held = lookupId(db, id);
  if (held === null) return null;
  const row = await db.prepare(`SELECT 1 AS found FROM sessions WHERE id = ?`).get(held);
  return row ? held : null;
}

/** Get the most recently active session, or null if none exist. */
export async function getLatestSession(
  db: Db,
): Promise<Session | null> {
  const row = await db.prepare(
    `SELECT * FROM sessions ORDER BY last_activity_at DESC, rowid DESC LIMIT 1`,
  ).get();
  return (row as unknown as Session) ?? null;
}

// ---------------------------------------------------------------------------
// Session Events
// ---------------------------------------------------------------------------

/**
 * Insert a new event. Assigns the next global sequence number
 * and updates the MCP session's last_activity_at (if applicable).
 *
 * On a store with a disk budget the line is checked by what it stores
 * (`storedLineBytes`) before the write transaction — refusing at once a line
 * larger than the store takes, and cleaning up read lines when lines are
 * refused — and again inside it, so another writer's line that landed in
 * between is seen. A refusal is a settled `DiskBudgetError`; nothing is
 * written before a check passes. `lineAdmitted`: the copy already checked
 * this line inside its own transaction.
 */
export async function insertEvent(
  db: Db,
  event: NewSessionEvent,
  opts: { lineAdmitted?: boolean } = {},
): Promise<SessionEvent> {
  const binding = opts.lineAdmitted ? null : getBoundDiskBudget(db);
  if (!binding) return writeEvent(db, event, null);

  const at = { dialect: db.dialect, budgetBytes: binding.bytes, lineBytes: storedLineBytes([event]) };
  // A refused line was not written; its conversation is still the one whose
  // ranks it would have shifted.
  // An unkeyed line with no id yet is its own (empty) partition.
  const ownKey = conversationKeyOf({ ...event, id: event.id ?? "" });
  const ownConversation = new Set(ownKey ? [ownKey] : []);
  let cleaned = false;
  const first = await lineAdmission(db, at.lineBytes);
  if (first === "oversized") throw await new DiskBudgetError("oversized", at).settle(db);
  if (first === "lines") {
    if (db.dialect !== "sqlite") throw await new DiskBudgetError("lines", at).settle(db);
    await reclaimForLines(db);
    cleaned = true;
  }
  const settled = (err: DiskBudgetError) =>
    err.settle(db, cleaned ? { writtenSince: ownConversation } : {});
  try {
    return await writeEvent(db, event, at);
  } catch (err) {
    if (!(err instanceof DiskBudgetError) || err.facts) throw err;
    if (err.kind !== "lines" || cleaned || db.dialect !== "sqlite") throw await settled(err);
  }
  // Refused inside the transaction after the first check passed: another
  // writer's line landed in between. Clean up once and try once more.
  await reclaimForLines(db);
  cleaned = true;
  try {
    return await writeEvent(db, event, at);
  } catch (err) {
    if (err instanceof DiskBudgetError && !err.facts) throw await settled(err);
    throw err;
  }
}

/**
 * The insert itself, in its write transaction. `check`: the line's size and
 * budget, checked again inside the transaction (BEGIN IMMEDIATE holds the
 * only write lock), before anything is written.
 */
async function writeEvent(
  db: Db,
  event: NewSessionEvent,
  check: { dialect: "sqlite" | "postgres"; budgetBytes: number; lineBytes: number } | null,
): Promise<SessionEvent> {
  const id = event.id ?? randomUUID();
  const now = event.created_at ?? new Date().toISOString();
  // Empty string is missing — same truthiness as conversationRef / prune NULLIF.
  // `??` would store "" and then working-memory SQL (`IS NULL`) would skip the row.
  const mcpSessionId = event.mcp_session_id || null;
  const clientSessionId = event.client_session_id || null;
  const contentType = event.content_type ?? "text";
  // A line's text and speaker as a store can hold them (NUL removed); a
  // reference holding a NUL names no file, so it is not kept (stored-text.ts).
  const content = storableTextOrNull(event.content);
  const contentRef = storableId(event.content_ref);
  const metadata = event.metadata ? JSON.stringify(event.metadata) : null;
  const occurredAt = event.occurred_at || null;
  const speaker = speakerNameOf(event.speaker);

  const result = await withTransaction(db, async () => {
    if (check) {
      const admission = await lineAdmission(db, check.lineBytes);
      if (admission !== "ok") throw new DiskBudgetError(admission, check);
    }
    const seqRow = (await db
      .prepare(
        `SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM session_events`,
      )
      .get()) as { max_seq: number };

    const sequence = seqRow.max_seq + 1;

    const inserted = await db.prepare(
      `INSERT INTO session_events
         (id, mcp_session_id, client_session_id, sequence, event_type, role,
          content_type, content, content_ref, metadata, created_at, occurred_at,
          speaker)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${event.id ? " ON CONFLICT(id) DO NOTHING" : ""}`,
    ).run(
      id,
      mcpSessionId,
      clientSessionId,
      sequence,
      event.event_type,
      event.role,
      contentType,
      content,
      contentRef,
      metadata,
      now,
      occurredAt,
      speaker,
    );

    // A held line added later keeps its own time, so it must not move a
    // session's last activity backwards; a duplicate moves nothing.
    if (mcpSessionId && inserted.changes > 0) {
      await db.prepare(
        `UPDATE sessions SET last_activity_at = ? WHERE id = ? AND last_activity_at < ?`,
      ).run(now, mcpSessionId, now);
    }

    return {
      id,
      mcp_session_id: mcpSessionId,
      client_session_id: clientSessionId,
      sequence,
      event_type: event.event_type,
      role: event.role,
      content_type: contentType,
      content,
      content_ref: contentRef,
      metadata: event.metadata ?? null,
      created_at: now,
      occurred_at: occurredAt,
      speaker,
    } satisfies SessionEvent;
  });

  return result;
}

/**
 * Of these line ids, the ones the store holds as a line a person said (role
 * `user`), returned as given. An id the store does not hold, or a line by the
 * assistant, a tool or the system, is left out. Each id is bound through
 * `lookupId` (on Postgres an id holding a NUL names nothing) and checked on
 * its own, so the answer is the caller's id, never a row's id as read back
 * (node:sqlite can read an older NUL id cut).
 */
export async function personLineIds(db: Db, ids: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const held = db.prepare(`SELECT 1 AS hit FROM session_events WHERE role = 'user' AND id = ? LIMIT 1`);
  for (const id of new Set(ids)) {
    const bound = lookupId(db, id);
    if (bound === null) continue;
    if (await held.get(bound)) out.add(id);
  }
  return out;
}

/** Look up one event by id, read as the line write stores it (`wholeLines`). */
export async function getEventById(db: Db, id: string): Promise<SessionEvent | null> {
  const row = (await db
    .prepare(`SELECT * FROM session_events WHERE id = ?`)
    .get(id)) as
    | (Omit<SessionEvent, "metadata"> & { metadata: string | null })
    | undefined;
  if (!row) return null;
  const [event] = await wholeLines(db, [
    {
      ...row,
      metadata: row.metadata
        ? (JSON.parse(row.metadata) as Record<string, unknown>)
        : null,
    },
  ]);
  return event ?? null;
}

/** How many line ids one whole re-read binds. */
const WHOLE_LINES_CHUNK = 500;

/**
 * Lines as the line write stores them now: text and speaker with no NUL. The
 * one read of lines that become model input or a new write (extract's loads,
 * `getEventById`). A line an older SQLite engine stored with a NUL reads back
 * cut at it on some node:sqlite releases and whole on others; read as bytes
 * (`wholeSqliteText`) it is whole on every release, then stripped. The stored
 * line is not changed.
 */
export async function wholeLines<T extends SessionEvent>(db: Db, events: T[]): Promise<T[]> {
  const whole = new Map<string, Record<string, string | null>>();
  if (db.dialect === "sqlite") {
    for (let i = 0; i < events.length; i += WHOLE_LINES_CHUNK) {
      const ids = events.slice(i, i + WHOLE_LINES_CHUNK).map((e) => e.id);
      const found = await wholeSqliteText(
        db,
        "session_events",
        ["content", "speaker"],
        `id IN (${ids.map(() => "?").join(", ")})`,
        ids,
      );
      for (const [id, text] of found) whole.set(id, text);
    }
  }
  return events.map((event) => {
    const text = whole.get(event.id);
    const content = text ? text.content : event.content;
    const speaker = text ? text.speaker : event.speaker;
    return { ...event, content: storableTextOrNull(content), speaker: speakerNameOf(speaker) };
  });
}

/** Retrieve events for a session, ordered by sequence. */
export async function getEvents(
  db: Db,
  sessionId: string,
  opts?: GetEventsOpts,
): Promise<SessionEvent[]> {
  const afterSeq = opts?.after_sequence ?? 0;
  const limit = opts?.limit ?? 1000;
  // A client's lookup: an id this store cannot hold names no session.
  const id = lookupId(db, sessionId);
  if (id === null) return [];

  const rows = (await db
    .prepare(
      `SELECT * FROM session_events
       WHERE (mcp_session_id = ? OR client_session_id = ?) AND sequence > ?
       ORDER BY sequence ASC
       LIMIT ?`,
    )
    .all(id, id, afterSeq, limit)) as Array<
    Omit<SessionEvent, "metadata"> & { metadata: string | null }
  >;

  return rows.map((row) => ({
    ...row,
    metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
  }));
}

/** Count the total number of events matching a session ID. */
export async function getEventCount(
  db: Db,
  sessionId: string,
): Promise<number> {
  const id = lookupId(db, sessionId);
  if (id === null) return 0;
  const row = (await db
    .prepare(
      `SELECT COUNT(*) AS count FROM session_events
       WHERE mcp_session_id = ? OR client_session_id = ?`,
    )
    .get(id, id)) as { count: number };
  return row.count;
}
