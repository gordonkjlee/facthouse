/**
 * Extract quarantine: a chunk that keeps failing cannot stall its conversation.
 *
 * A row is a failure streak for one conversation at one start sequence (the
 * first line after that conversation's extract mark — the one place a failing
 * chunk can begin). `consecutive_runs` counts runs, never retries inside a run.
 * At `QUARANTINE_AFTER_RUNS` the next run sets `quarantined_at`, moves the mark
 * past `end_sequence` and carries on; the lines stay in D (prune skips them)
 * until `consolidate --retry-quarantine` reads them again.
 */

import type { Db } from "./connection.js";
import type { ExtractConversationRef } from "./extract-watermarks.js";
import { SKIPPED_SQL } from "./extract-skips.js";

/** Consecutive failing runs before a chunk is skipped. A constant, not a knob. */
export const QUARANTINE_AFTER_RUNS = 2;

export type QuarantineRef = { kind: "client" | "mcp"; id: string };

export interface QuarantineRow {
  kind: QuarantineRef["kind"];
  conversation_id: string;
  start_sequence: number;
  end_sequence: number;
  consecutive_runs: number;
  last_kind: string;
  quarantined_at: string | null;
}

/** Conversation key of event alias `e`, in the order every extract path uses. */
const EVENT_KIND = `CASE
         WHEN NULLIF(e.client_session_id, '') IS NOT NULL THEN 'client'
         WHEN NULLIF(e.mcp_session_id, '') IS NOT NULL THEN 'mcp'
         ELSE 'unkeyed'
       END`;
const EVENT_CONVERSATION = `CASE
         WHEN NULLIF(e.client_session_id, '') IS NOT NULL THEN e.client_session_id
         WHEN NULLIF(e.mcp_session_id, '') IS NOT NULL THEN e.mcp_session_id
         ELSE e.id
       END`;

/**
 * True for event alias `e` inside a quarantined interval of its own
 * conversation. Sequences are global and conversations interleave, so the
 * conversation must match as well as the range.
 */
export const QUARANTINED_EVENT_SQL = `EXISTS (
    SELECT 1 FROM extract_quarantine q
     WHERE q.quarantined_at IS NOT NULL
       AND q.kind = ${EVENT_KIND}
       AND q.conversation_id = ${EVENT_CONVERSATION}
       AND e.sequence BETWEEN q.start_sequence AND q.end_sequence)`;

function toRow(r: Record<string, unknown>): QuarantineRow {
  return {
    kind: r.kind as QuarantineRef["kind"],
    conversation_id: String(r.conversation_id),
    start_sequence: Number(r.start_sequence),
    end_sequence: Number(r.end_sequence),
    consecutive_runs: Number(r.consecutive_runs),
    last_kind: String(r.last_kind),
    quarantined_at: r.quarantined_at == null ? null : String(r.quarantined_at),
  };
}

/**
 * Count one run's failure of the chunk `[start, end]`. Same start as the
 * conversation's open streak → one more run; a different start → a new
 * streak of one (the conversation got further, or failed somewhere else).
 */
export async function recordExtractFailure(
  db: Db,
  ref: QuarantineRef,
  start: number,
  end: number,
  kind: string,
  now: string = new Date().toISOString(),
): Promise<number> {
  const open = (await db
    .prepare(
      `SELECT start_sequence, consecutive_runs FROM extract_quarantine
        WHERE kind = ? AND conversation_id = ? AND quarantined_at IS NULL`,
    )
    .all(ref.kind, ref.id)) as Array<Record<string, unknown>>;
  const same = open.find((r) => Number(r.start_sequence) === start);
  if (same) {
    const runs = Number(same.consecutive_runs) + 1;
    await db
      .prepare(
        `UPDATE extract_quarantine
            SET consecutive_runs = ?, end_sequence = ?, last_kind = ?, last_failed_at = ?
          WHERE kind = ? AND conversation_id = ? AND start_sequence = ?`,
      )
      .run(runs, end, kind, now, ref.kind, ref.id, start);
    return runs;
  }
  await db
    .prepare(
      `DELETE FROM extract_quarantine
        WHERE kind = ? AND conversation_id = ? AND quarantined_at IS NULL`,
    )
    .run(ref.kind, ref.id);
  await db
    .prepare(
      `INSERT INTO extract_quarantine
         (kind, conversation_id, start_sequence, end_sequence, consecutive_runs,
          last_kind, first_failed_at, last_failed_at, quarantined_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, NULL)`,
    )
    .run(ref.kind, ref.id, start, end, kind, now, now);
  return 1;
}

/** A conversation read past `through` cleanly: its open streaks up to there are over. */
export async function clearPassedStreaks(
  db: Db,
  ref: ExtractConversationRef,
  through: number,
): Promise<void> {
  if (ref.kind === "unkeyed") return;
  await db
    .prepare(
      `DELETE FROM extract_quarantine
        WHERE kind = ? AND conversation_id = ? AND quarantined_at IS NULL
          AND start_sequence <= ?`,
    )
    .run(ref.kind, ref.id, through);
}

/** Streaks that have reached the threshold and are not yet quarantined. */
export async function streaksDue(db: Db): Promise<QuarantineRow[]> {
  const rows = (await db
    .prepare(
      `SELECT * FROM extract_quarantine
        WHERE quarantined_at IS NULL AND consecutive_runs >= ?
        ORDER BY start_sequence`,
    )
    .all(QUARANTINE_AFTER_RUNS)) as Array<Record<string, unknown>>;
  return rows.map(toRow);
}

/**
 * Quarantine a due streak. `protectFrom` widens the held interval down to the
 * first line after the conversation's mark: every line the skip moves past is
 * kept and retried, not only the chunk that failed.
 */
export async function markQuarantined(
  db: Db,
  row: QuarantineRow,
  protectFrom: number = row.start_sequence,
  now: string = new Date().toISOString(),
): Promise<void> {
  await db
    .prepare(
      `UPDATE extract_quarantine SET quarantined_at = ?, start_sequence = ?
        WHERE kind = ? AND conversation_id = ? AND start_sequence = ?`,
    )
    .run(now, Math.min(protectFrom, row.start_sequence), row.kind, row.conversation_id, row.start_sequence);
}

export async function deleteQuarantineRow(db: Db, row: QuarantineRow): Promise<void> {
  await db
    .prepare(
      `DELETE FROM extract_quarantine
        WHERE kind = ? AND conversation_id = ? AND start_sequence = ?`,
    )
    .run(row.kind, row.conversation_id, row.start_sequence);
}

/**
 * Automatic re-reads of a quarantined chunk, recorded in `last_kind` as one
 * prefix that replaces the last (never stacked).
 *
 * - `auto-retried:<kind>`: re-read once by a release before the prompt fit
 *   (0.52.0–0.54.0) and failed. Such a chunk was often parked only because
 *   the prompt did not fit the host's window, so it gets one more automatic
 *   re-read now.
 * - `fit-retried:<kind>`: its automatic re-read with the prompt fit failed
 *   (`<kind>` is that re-read's own failure). Never re-read automatically
 *   again; `consolidate --retry-quarantine` still re-reads it.
 *
 * A chunk parked from now on gets one automatic re-read and, if it fails,
 * goes straight to `fit-retried:`.
 */
export const AUTO_RETRIED_PREFIX = "auto-retried:";
export const FIT_RETRIED_PREFIX = "fit-retried:";

/** The last automatic re-read has happened: never re-read automatically again. */
export function isFitRetried(row: QuarantineRow): boolean {
  return row.last_kind.startsWith(FIT_RETRIED_PREFIX);
}

/** Record a failed automatic re-read, with that re-read's own failure kind. */
export async function markFitRetried(db: Db, row: QuarantineRow, failedKind: string): Promise<void> {
  await db
    .prepare(
      `UPDATE extract_quarantine SET last_kind = ?
        WHERE kind = ? AND conversation_id = ? AND start_sequence = ?`,
    )
    .run(`${FIT_RETRIED_PREFIX}${failedKind}`, row.kind, row.conversation_id, row.start_sequence);
}

export async function listQuarantined(db: Db): Promise<QuarantineRow[]> {
  const rows = (await db
    .prepare(
      `SELECT * FROM extract_quarantine
        WHERE quarantined_at IS NOT NULL
        ORDER BY start_sequence`,
    )
    .all()) as Array<Record<string, unknown>>;
  return rows.map(toRow);
}

/**
 * A set-aside line (event alias `e`): inside a quarantined chunk of its own
 * conversation and not skipped by the person's choice. A line is never
 * counted both set aside and skipped. One definition: stats, after-run and
 * doctor count with it.
 */
export function SET_ASIDE_LINE_SQL(): string {
  return `${QUARANTINED_EVENT_SQL} AND NOT ${SKIPPED_SQL("e")}`;
}

/** Set-aside chunks: quarantine rows holding at least one set-aside line. */
export function SET_ASIDE_CHUNKS_COUNT_SQL(): string {
  return `SELECT COUNT(*) AS n FROM extract_quarantine q2
        WHERE q2.quarantined_at IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM session_events e
             WHERE ${EVENT_KIND} = q2.kind
               AND ${EVENT_CONVERSATION} = q2.conversation_id
               AND e.sequence BETWEEN q2.start_sequence AND q2.end_sequence
               AND NOT ${SKIPPED_SQL("e")})`;
}

/**
 * Quarantined chunks and the lines they hold (lines still in D), counting
 * only lines not skipped by choice.
 */
/** `store_meta` key: multi-line `other` streaks already due when this binary first parked. */
export const EXTRACT_HOST_SPLIT_KEY = "extract_host_split";

/** One due streak spared for a single read. `runs` is the `consecutive_runs` it had when snapshotted. */
export interface HostSplitMark {
  kind: QuarantineRef["kind"];
  id: string;
  start: number;
  runs: number;
}

/** Open streaks (not yet set aside), oldest start first. */
export async function listOpenStreaks(db: Db): Promise<QuarantineRow[]> {
  const rows = (await db
    .prepare(
      `SELECT * FROM extract_quarantine
        WHERE quarantined_at IS NULL
        ORDER BY start_sequence`,
    )
    .all()) as Array<Record<string, unknown>>;
  return rows.map(toRow);
}

/**
 * The one-shot list, or null when the key is absent or its value cannot be
 * read. The caller rewrites null. An empty array is a real snapshot.
 */
export async function readExtractHostSplit(db: Db): Promise<HostSplitMark[] | null> {
  const row = (await db
    .prepare(`SELECT value FROM store_meta WHERE key = ?`)
    .get(EXTRACT_HOST_SPLIT_KEY)) as { value: string } | undefined;
  if (!row) return null;
  return parseHostSplit(row.value);
}

export async function writeExtractHostSplit(db: Db, marks: HostSplitMark[]): Promise<void> {
  await db
    .prepare(`INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, '')`)
    .run(EXTRACT_HOST_SPLIT_KEY);
  await db
    .prepare(`UPDATE store_meta SET value = ? WHERE key = ?`)
    .run(JSON.stringify(marks), EXTRACT_HOST_SPLIT_KEY);
}

/** True when this due row is still the snapshotted streak (same start, same runs). */
export function hostSplitCovers(marks: HostSplitMark[], row: QuarantineRow): boolean {
  return marks.some(
    (mark) =>
      mark.kind === row.kind &&
      mark.id === row.conversation_id &&
      mark.start === row.start_sequence &&
      mark.runs === row.consecutive_runs,
  );
}

/** Drop a mark whose open row is gone or whose runs no longer match. */
export function retainOpenHostSplit(marks: HostSplitMark[], open: QuarantineRow[]): HostSplitMark[] {
  return marks.filter((mark) =>
    open.some(
      (row) =>
        row.kind === mark.kind &&
        row.conversation_id === mark.id &&
        row.start_sequence === mark.start &&
        row.consecutive_runs === mark.runs,
    ),
  );
}

function parseHostSplit(value: string): HostSplitMark[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const marks: HostSplitMark[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") return null;
    const rec = item as Record<string, unknown>;
    if (rec.kind !== "client" && rec.kind !== "mcp") return null;
    if (typeof rec.id !== "string" || rec.id.length === 0) return null;
    if (typeof rec.start !== "number" || !Number.isInteger(rec.start)) return null;
    if (typeof rec.runs !== "number" || !Number.isInteger(rec.runs)) return null;
    marks.push({ kind: rec.kind, id: rec.id, start: rec.start, runs: rec.runs });
  }
  return marks;
}

export async function quarantineCounts(
  db: Db,
): Promise<{ chunks: number; lines: number }> {
  const chunks = (await db.prepare(SET_ASIDE_CHUNKS_COUNT_SQL()).get()) as
    | { n: number | string }
    | undefined;
  const lines = (await db
    .prepare(`SELECT COUNT(*) AS n FROM session_events e WHERE ${SET_ASIDE_LINE_SQL()}`)
    .get()) as { n: number | string } | undefined;
  return { chunks: Number(chunks?.n ?? 0), lines: Number(lines?.n ?? 0) };
}
