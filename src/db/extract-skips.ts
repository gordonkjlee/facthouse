/**
 * Lines skipped by a person's choice of history window (init's `7d` / `30d`,
 * `consolidate --since`). The one owner of that fact.
 *
 * A line is **waiting** when it sits above its conversation's extract mark
 * and has no `extract_skips` row; **skipped by choice** when it has a row.
 * No extract path sends a skipped line to a model, as a candidate or as
 * context; plain prune keeps it; `prune --skipped` deletes it on request.
 * A line sent in a committed chunk never keeps a row (`clearSkips` runs first
 * in every extract commit). The extract mark keeps its meaning: how far the
 * walk has passed.
 *
 * Function declarations only at the top level: extract-watermarks.ts builds
 * its SQL from {@link WAITING_SQL} at load time, and this module imports it
 * back, so nothing here may be evaluated before that module has run.
 */

import type { Db } from "./connection.js";
import { EXTRACT_WATERMARK_JOIN } from "./extract-watermarks.js";
import { QUARANTINED_EVENT_SQL } from "./extract-quarantine.js";
import { lineTimeMs } from "../intelligence/line-time.js";
import { writeExtractBacklog } from "./extract-health.js";

/** Who recorded a choice. */
export type SkipOrigin = "init" | "consolidate";

/** Lines skipped by choice: how many, and the latest cut-off they were skipped by. */
export interface SkippedByChoice {
  lines: number;
  /** ISO instant: every skipped line was said before it. */
  before: string;
}

/** True for event alias `alias` when the line was skipped by choice. */
export function SKIPPED_SQL(alias: string): string {
  return `EXISTS (SELECT 1 FROM extract_skips k WHERE k.event_id = ${alias}.id)`;
}

/**
 * True for event alias `alias` when the line waits for extract: above its
 * conversation's mark (`w`, from `EXTRACT_WATERMARK_JOIN`) and not skipped.
 */
export function WAITING_SQL(alias: string): string {
  return `${ABOVE_MARK_SQL(alias)} AND NOT ${SKIPPED_SQL(alias)}`;
}

/**
 * Above the conversation's mark, skips ignored: what waiting meant before
 * `extract_skips` existed. Only doctor reads it, on a store older than that
 * table (format 36 or below).
 */
export function ABOVE_MARK_SQL(alias: string): string {
  return `${alias}.sequence > COALESCE(w.last_event_sequence, 0)`;
}

/** Lines a choice may record: waiting, or inside a set-aside chunk. */
function eligibleSql(): string {
  return `((${WAITING_SQL("e")}) OR ${QUARANTINED_EVENT_SQL})`;
}

/**
 * Postgres transaction-scoped advisory lock taken first in every transaction
 * that records skips or commits extracted lines (the walk's commit, the
 * quarantine retry's commit, recording a choice). Under READ COMMITTED those
 * writes do not conflict row by row, so without it a choice could skip a line
 * a commit is sending. SQLite needs nothing: BEGIN IMMEDIATE already
 * serialises every write transaction.
 */
export const EXTRACT_SKIPS_ADVISORY_KEY = 7_483_921_654_032_337;

/** Serialise skip recording with extract commits (Postgres only). Call first inside the transaction. */
export async function lockExtractCommit(db: Db): Promise<void> {
  if (db.dialect !== "postgres") return;
  await db.exec(`SELECT pg_advisory_xact_lock(${EXTRACT_SKIPS_ADVISORY_KEY})`);
}

/** Ids per insert statement inside the one recording transaction. */
const RECORD_BATCH = 5_000;

function metadataOf(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** The oldest line that waits (by said time), as the backlog cache stores it. */
export interface OldestWaiting {
  /** Lines waiting at the scan. */
  waiting: number;
  /** Said time of the oldest waiting line (ISO), or null when none waits. */
  oldestAt: string | null;
  oldestId: string | null;
}

type ScanRow = {
  id: string;
  occurred_at: string | null;
  created_at: string | null;
  metadata: unknown;
  waiting: number | boolean | string;
};

/** No content: ids, times and whether the line waits. */
async function scanLines(db: Db, includeSetAside: boolean): Promise<ScanRow[]> {
  const where = includeSetAside ? eligibleSql() : `(${WAITING_SQL("e")})`;
  return (await db
    .prepare(
      `SELECT e.id, e.occurred_at, e.created_at, e.metadata,
              CASE WHEN ${WAITING_SQL("e")} THEN 1 ELSE 0 END AS waiting
         FROM session_events e
         ${EXTRACT_WATERMARK_JOIN}
        WHERE ${where}`,
    )
    .all()) as ScanRow[];
}

function isWaiting(row: ScanRow): boolean {
  return row.waiting === 1 || row.waiting === true || row.waiting === "1";
}

function oldestOf(rows: Iterable<{ row: ScanRow; at: number }>): OldestWaiting {
  let waiting = 0;
  let oldest: { row: ScanRow; at: number } | null = null;
  for (const r of rows) {
    waiting += 1;
    if (oldest === null || r.at < oldest.at) oldest = r;
  }
  return {
    waiting,
    oldestAt: oldest && Number.isFinite(oldest.at) ? new Date(oldest.at).toISOString() : null,
    oldestId: oldest && Number.isFinite(oldest.at) ? String(oldest.row.id) : null,
  };
}

/** The oldest waiting line, by said time (`lineTimeMs`). One scan, no content. */
export async function scanOldestWaiting(db: Db): Promise<OldestWaiting> {
  const rows = await scanLines(db, false);
  return oldestOf(
    rows.map((row) => ({ row, at: lineTimeMs({ ...row, metadata: metadataOf(row.metadata) }) })),
  );
}

/**
 * Record a choice: every waiting or set-aside line said before `before` gets
 * a row. One step a stop cannot cut short: a scan with no transaction, then
 * one write transaction that re-checks each id (a line a walk committed
 * meanwhile, or a set-aside line a retry cleared meanwhile, is never
 * recorded) and drops set-aside chunks left with no line to read. The abort
 * signal is not polled here.
 *
 * Returns the lines recorded by this call and the oldest line still waiting
 * after it (for the backlog cache).
 */
export async function recordSkippedByChoice(
  db: Db,
  before: Date,
  origin: SkipOrigin,
  now: Date = new Date(),
): Promise<{ lines: number; before: string; oldest: OldestWaiting }> {
  const cutoff = before.getTime();
  const beforeIso = before.toISOString();
  const rows = await scanLines(db, true);
  const ids: string[] = [];
  const staying: Array<{ row: ScanRow; at: number }> = [];
  for (const row of rows) {
    const at = lineTimeMs({ ...row, metadata: metadataOf(row.metadata) });
    if (at < cutoff) ids.push(String(row.id));
    else if (isWaiting(row)) staying.push({ row, at });
  }
  let recorded = 0;
  const chosenAt = now.toISOString();
  await db.transaction(async () => {
    await lockExtractCommit(db);
    for (let i = 0; i < ids.length; i += RECORD_BATCH) {
      const batch = ids.slice(i, i + RECORD_BATCH);
      const pg = db.dialect === "postgres";
      const source = pg ? `unnest(?::text[]) AS j(value)` : `json_each(?) j`;
      const t = pg ? "::text" : "";
      const result = await db
        .prepare(
          `INSERT OR IGNORE INTO extract_skips (event_id, before, chosen_at, origin)
           SELECT e.id, ?${t}, ?${t}, ?${t}
             FROM ${source}
             JOIN session_events e ON e.id = j.value
             ${EXTRACT_WATERMARK_JOIN}
            WHERE ${eligibleSql()}`,
        )
        .run(beforeIso, chosenAt, origin, pg ? (batch as never) : JSON.stringify(batch));
      recorded += Number(result.changes ?? 0);
    }
    if (ids.length > 0) await dropUnreadableChunks(db);
    // The backlog as the choice leaves it (the scan already has it).
    const oldest = oldestOf(staying);
    await writeExtractBacklog(db, {
      oldest_waiting_at: oldest.oldestAt,
      oldest_waiting_id: oldest.oldestId,
      waiting_at_scan: oldest.waiting,
      at: chosenAt,
    });
  });
  return { lines: recorded, before: beforeIso, oldest: oldestOf(staying) };
}

/**
 * A chunk with no line left that is not skipped is not set aside any more:
 * delete its quarantine row (set-aside rows and open streaks alike). A partly
 * skipped chunk keeps its row.
 */
async function dropUnreadableChunks(db: Db): Promise<void> {
  await db.exec(`
    DELETE FROM extract_quarantine
     WHERE NOT EXISTS (
       SELECT 1 FROM session_events e
        WHERE (CASE
                 WHEN NULLIF(e.client_session_id, '') IS NOT NULL THEN 'client'
                 WHEN NULLIF(e.mcp_session_id, '') IS NOT NULL THEN 'mcp'
                 ELSE 'unkeyed'
               END) = extract_quarantine.kind
          AND (CASE
                 WHEN NULLIF(e.client_session_id, '') IS NOT NULL THEN e.client_session_id
                 WHEN NULLIF(e.mcp_session_id, '') IS NOT NULL THEN e.mcp_session_id
                 ELSE e.id
               END) = extract_quarantine.conversation_id
          AND e.sequence BETWEEN extract_quarantine.start_sequence AND extract_quarantine.end_sequence
          AND NOT ${SKIPPED_SQL("e")})`);
}

/**
 * Lines sent in a committed chunk lose their row (first, in the same commit,
 * so provenance links them). A walk planned before a choice can send a line
 * the choice then recorded.
 */
export async function clearSkips(db: Db, eventIds: readonly string[]): Promise<void> {
  for (let i = 0; i < eventIds.length; i += RECORD_BATCH) {
    const batch = eventIds.slice(i, i + RECORD_BATCH);
    if (db.dialect === "postgres") {
      await db.prepare(`DELETE FROM extract_skips WHERE event_id = ANY(?::text[])`).run(batch as never);
    } else {
      await db
        .prepare(`DELETE FROM extract_skips WHERE event_id IN (SELECT value FROM json_each(?))`)
        .run(JSON.stringify(batch));
    }
  }
}

/** Lines skipped by choice in the store, or null when none. */
export async function skippedByChoice(db: Db): Promise<SkippedByChoice | null> {
  const row = (await db
    .prepare(`SELECT COUNT(*) AS n, MAX(before) AS b FROM extract_skips`)
    .get()) as { n: number | string; b: string | null } | undefined;
  const lines = Number(row?.n ?? 0);
  if (lines < 1 || !row?.b) return null;
  return { lines, before: String(row.b) };
}
