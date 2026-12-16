/**
 * Reclaiming raw events that nothing can reach.
 *
 * `session_events` is the D layer of the pipeline: raw conversation and tool
 * output, read once by extraction and then kept for ever. On a store in daily
 * use that is almost all of the database — measured at 47,000 events and 493 MB
 * against 21 integrated facts, because agentic tool output is logged wholesale
 * and dwarfs everything a person actually says.
 *
 * **The rule is reachability, not age.** A clock is the wrong instrument here:
 * an event's value has nothing to do with how old it is, and a store that is
 * quiet for a month should not lose the events it has not extracted yet. An
 * event may go when nothing can ever reach it again — which is a question the
 * database can answer exactly.
 *
 * Three conditions, each protecting a different reader:
 *
 *   1. **Extraction has read it** (`sequence <= extractWatermark()`). Ahead
 *      of the global through the event is still input. The through is MIN of
 *      unexamined sequences, so a neighbour’s high per-conversation mark
 *      cannot make this event look examined.
 *   2. **No fact's provenance points at it.** Facts chain back through
 *      `session_fact_sources.event_id`, so a referenced event is the answer to
 *      "why does it believe this?". Deleting it would leave facts whose
 *      justification is a dangling id — and there is no foreign key to notice.
 *   3. **It is not recent reachable D for its own session.** Forgetfulness
 *      reread and the short evidence prefix both read already-extracted events
 *      of this conversation. Without this spare, prune would delete the notes
 *      extract glances at when now/referents are not enough.
 *
 * Lines skipped by the person's choice of history window are never
 * unreachable: they were kept on purpose, unread. `prune --skipped` deletes
 * them, and only on that request (`pruneSkippedEvents`).
 *
 * The CLI is dry-run by default and never automatic. A store that set
 * `retention.disk_budget` may apply this same rule before more D copy,
 * then refuse if the file is still at the ceiling. That path does not VACUUM.
 */

import { withTransaction, type Db, type SqlParam } from "./connection.js";
import { EXTRACT_WATERMARK_SQL } from "./extract-watermarks.js";
import { QUARANTINED_EVENT_SQL } from "./extract-quarantine.js";
import { lockExtractCommit, SKIPPED_SQL } from "./extract-skips.js";
import { leaseHeld } from "./consolidation-lock.js";

/**
 * `prune --skipped` refused: a consolidate run holds the store's lease. A run
 * in flight may already have sent a line that a choice has since skipped;
 * deleting it would take the source of a fact the run is about to write.
 */
export class SkippedPruneBusyError extends Error {
  constructor() {
    super("A consolidate run is using this store");
    this.name = "SkippedPruneBusyError";
  }
}

export interface PruneStats {
  /** Number of events matching the rule. */
  events: number;
  /** Bytes of event content they hold. */
  bytes: number;
}

/**
 * The single definition of "unreachable", as a WHERE clause over `ranked`.
 *
 * Written once and used by both the count and the delete, so the two can never
 * disagree about what would be removed — a dry run that reports a different set
 * from the one the apply deletes is worse than no dry run at all.
 */
const UNREACHABLE = `
      r.sequence <= (${EXTRACT_WATERMARK_SQL})
  AND r.rn > ?
  AND NOT EXISTS (SELECT 1 FROM session_fact_sources s WHERE s.event_id = r.id)
  AND NOT EXISTS (
    SELECT 1 FROM session_events e
     WHERE e.id = r.id AND ${QUARANTINED_EVENT_SQL})
  AND NOT ${SKIPPED_SQL("r")}`;

/**
 * Rank each event within its own session, newest first.
 *
 * Must match `conversationRef` in sessions.ts: client id first (the Claude
 * chat), then mcp id (our connection), then the event id so an unkeyed row is
 * its own partition rather than being lumped in with every other orphan.
 * NULLIF matches JS truthiness (empty string is missing). Window functions
 * cannot call JS, so the expression is duplicated here on purpose.
 */
const RANKED = `
  WITH ranked AS (
    SELECT e.id AS id,
           e.sequence AS sequence,
           LENGTH(COALESCE(e.content, '')) AS size,
           ROW_NUMBER() OVER (
             PARTITION BY COALESCE(NULLIF(e.client_session_id, ''), NULLIF(e.mcp_session_id, ''), e.id)
             ORDER BY e.sequence DESC
           ) AS rn
      FROM session_events e
  )`;

/**
 * What `pruneEvents` would remove, without removing it.
 *
 * @param keepPerSession events per session to spare as working memory — pass
 *   `extraction.working_memory_size` so the guard tracks the setting it exists
 *   to protect rather than a second copy of the number.
 */
export async function prunableEvents(db: Db, keepPerSession: number): Promise<PruneStats> {
  const row = (await db
    .prepare(
      `${RANKED}
       SELECT COUNT(*) AS events, COALESCE(SUM(r.size), 0) AS bytes
         FROM ranked r
        WHERE ${UNREACHABLE}`,
    )
    .get(Math.max(0, keepPerSession) as SqlParam)) as
    | { events: number; bytes: number }
    | undefined;
  return { events: row?.events ?? 0, bytes: row?.bytes ?? 0 };
}

/**
 * Delete unreachable events. Returns what was actually removed.
 *
 * Counts before deleting and inside the same transaction, so the number
 * reported is the number removed even if something writes concurrently.
 */
export async function pruneEvents(db: Db, keepPerSession: number): Promise<PruneStats> {
  const keep = Math.max(0, keepPerSession) as SqlParam;

  return withTransaction(db, async () => {
    const before = await prunableEvents(db, keepPerSession);
    await db
      .prepare(
        `DELETE FROM session_events
        WHERE id IN (${RANKED} SELECT r.id FROM ranked r WHERE ${UNREACHABLE})`,
      )
      .run(keep);
    return before;
  });
}

/**
 * Lines skipped by choice that `prune --skipped` may delete: every one no
 * fact's provenance names (none should; the guard stays). No working-memory
 * spare: these lines were never read.
 */
const SKIPPED_REMOVABLE = `
  FROM session_events e
  JOIN extract_skips k ON k.event_id = e.id
 WHERE NOT EXISTS (SELECT 1 FROM session_fact_sources s WHERE s.event_id = e.id)`;

/** What `pruneSkippedEvents` would remove, without removing it. */
export async function skippedPrunable(db: Db): Promise<PruneStats> {
  const row = (await db
    .prepare(
      `SELECT COUNT(*) AS events, COALESCE(SUM(LENGTH(COALESCE(e.content, ''))), 0) AS bytes
       ${SKIPPED_REMOVABLE}`,
    )
    .get()) as { events: number | string; bytes: number | string } | undefined;
  return { events: Number(row?.events ?? 0), bytes: Number(row?.bytes ?? 0) };
}

/**
 * Delete the lines skipped by choice, and only those (`prune --skipped
 * --apply`). One transaction: the lines, then their `extract_skips` rows.
 * No model call. Returns what was removed.
 */
export async function pruneSkippedEvents(db: Db): Promise<PruneStats> {
  return withTransaction(db, async () => {
    // Ordered with recording and extract commits on Postgres; checked inside
    // the write transaction so a run cannot take the lease in between.
    await lockExtractCommit(db);
    if (await leaseHeld(db)) throw new SkippedPruneBusyError();
    const before = await skippedPrunable(db);
    await db
      .prepare(`DELETE FROM session_events WHERE id IN (SELECT e.id ${SKIPPED_REMOVABLE})`)
      .run();
    await db
      .prepare(
        `DELETE FROM extract_skips
          WHERE NOT EXISTS (SELECT 1 FROM session_events e WHERE e.id = extract_skips.event_id)`,
      )
      .run();
    return before;
  });
}

/** Lines skipped by choice that plain prune keeps, and their size. */
export async function skippedKept(db: Db): Promise<PruneStats> {
  const row = (await db
    .prepare(
      `SELECT COUNT(*) AS events, COALESCE(SUM(LENGTH(COALESCE(e.content, ''))), 0) AS bytes
         FROM session_events e JOIN extract_skips k ON k.event_id = e.id`,
    )
    .get()) as { events: number | string; bytes: number | string } | undefined;
  return { events: Number(row?.events ?? 0), bytes: Number(row?.bytes ?? 0) };
}

/**
 * Rebuild the file to actually give the space back.
 *
 * Deleting rows leaves free pages inside the database; the file does not shrink
 * until it is rewritten. Separate from `pruneEvents` because VACUUM rewrites the
 * whole database, needs free disk space roughly equal to its current size, and
 * cannot run inside a transaction — so the caller should choose it knowingly
 * rather than discover it as a pause.
 */
export async function vacuum(db: Db): Promise<void> {
  await db.exec("VACUUM");
}
