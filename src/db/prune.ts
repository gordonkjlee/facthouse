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
 * The CLI is dry-run by default. A store that set `retention.disk_budget`
 * applies this same rule automatically when new lines are refused
 * (`deleteUnreachable`, from the disk budget's clean-up). That path does not
 * VACUUM.
 *
 * "No fact source names this line" has one definition per engine
 * (`noFactSourceNames`): on SQLite an uncorrelated `NOT IN` over
 * `session_fact_sources.event_id` (NOT NULL, so exact), read once into a list
 * rather than scanned once per line (that table has no index on event_id); on
 * Postgres `NOT EXISTS`, which it plans as an anti-join (it cannot do so for
 * `NOT IN`, and past its hash memory that plan goes quadratic).
 */

import { withTransaction, type Db, type SqlParam } from "./connection.js";
import { EXTRACT_WATERMARK_SQL } from "./extract-watermarks.js";
import { QUARANTINED_EVENT_SQL } from "./extract-quarantine.js";
import { lockExtractCommit, SKIPPED_LINES_FROM, SKIPPED_SQL } from "./extract-skips.js";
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
function unreachableSql(db: Db): string {
  return `
      r.sequence <= (${EXTRACT_WATERMARK_SQL})
  AND r.rn > ?
  AND ${noFactSourceNames(db, "r")}
  AND NOT EXISTS (
    SELECT 1 FROM session_events e
     WHERE e.id = r.id AND ${QUARANTINED_EVENT_SQL})
  AND NOT ${SKIPPED_SQL("r")}`;
}

/**
 * True for line alias `alias` when no fact's provenance names it: the one
 * definition for each engine (see the module comment for why they differ).
 */
export function noFactSourceNames(db: Db, alias: string): string {
  return db.dialect === "postgres"
    ? `NOT EXISTS (SELECT 1 FROM session_fact_sources s WHERE s.event_id = ${alias}.id)`
    : `${alias}.id NOT IN (SELECT event_id FROM session_fact_sources)`;
}

/**
 * Rank each event within its own session, newest first.
 *
 * Must match `conversationRef` in sessions.ts: client id first (the Claude
 * chat), then mcp id (our connection), then the event id so an unkeyed row is
 * its own partition rather than being lumped in with every other orphan.
 * NULLIF matches JS truthiness (empty string is missing). Window functions
 * cannot call JS, so the expression is duplicated here on purpose.
 *
 * `partitions`: only the conversations whose key (the same expression) is in
 * a JSON array bound three times — exactly membership of those partitions,
 * written so the client and mcp indexes can serve it. SQLite only.
 */
function rankedSql(partitions = false): string {
  const filter = partitions
    ? `
     WHERE e.client_session_id IN (SELECT value FROM json_each(?))
        OR (NULLIF(e.client_session_id, '') IS NULL
            AND (e.mcp_session_id IN (SELECT value FROM json_each(?))
                 OR (NULLIF(e.mcp_session_id, '') IS NULL
                     AND e.id IN (SELECT value FROM json_each(?)))))`
    : "";
  return `
  WITH ranked AS (
    SELECT e.id AS id,
           e.sequence AS sequence,
           LENGTH(COALESCE(e.content, '')) AS size,
           ROW_NUMBER() OVER (
             PARTITION BY COALESCE(NULLIF(e.client_session_id, ''), NULLIF(e.mcp_session_id, ''), e.id)
             ORDER BY e.sequence DESC
           ) AS rn
      FROM session_events e${filter}
  )`;
}

const RANKED = rankedSql();

/**
 * What `pruneEvents` would remove, without removing it.
 *
 * @param keepPerSession events per session to spare as working memory — pass
 *   `extraction.working_memory_size` so the guard tracks the setting it exists
 *   to protect rather than a second copy of the number.
 * @param opts.conversations only these conversations (their partition keys,
 *   as `conversationRef` orders them). SQLite only: the disk budget's recount
 *   after its own clean-up, when only those conversations can have changed.
 */
export async function prunableEvents(
  db: Db,
  keepPerSession: number,
  opts: { conversations?: ReadonlySet<string> } = {},
): Promise<PruneStats> {
  const keep = Math.max(0, keepPerSession) as SqlParam;
  const keys = opts.conversations ? JSON.stringify([...opts.conversations]) : null;
  if (keys !== null && db.dialect !== "sqlite") {
    throw new Error("prunableEvents: a conversation filter is SQLite only");
  }
  const row = (await db
    .prepare(
      `${keys !== null ? rankedSql(true) : RANKED}
       SELECT COUNT(*) AS events, COALESCE(SUM(r.size), 0) AS bytes
         FROM ranked r
        WHERE ${unreachableSql(db)}`,
    )
    .get(...(keys !== null ? [keys, keys, keys, keep] : [keep]))) as
    | { events: number | string; bytes: number | string }
    | undefined;
  return { events: Number(row?.events ?? 0), bytes: Number(row?.bytes ?? 0) };
}

/** The one delete of unreachable events. Callers own the transaction. */
async function deleteUnreachableRows(db: Db, keepPerSession: number): Promise<number> {
  const result = await db
    .prepare(
      `DELETE FROM session_events
        WHERE id IN (${RANKED} SELECT r.id FROM ranked r WHERE ${unreachableSql(db)})`,
    )
    .run(Math.max(0, keepPerSession) as SqlParam);
  return Number(result.changes ?? 0);
}

/**
 * Delete unreachable events, in their own transaction, and return how many
 * went. No count first: the disk budget's automatic clean-up needs only the
 * number removed.
 */
export async function deleteUnreachable(db: Db, keepPerSession: number): Promise<number> {
  return withTransaction(db, () => deleteUnreachableRows(db, keepPerSession));
}

/**
 * Delete unreachable events. Returns what was actually removed.
 *
 * Counts before deleting and inside the same transaction, so the number
 * reported is the number removed even if something writes concurrently.
 */
export async function pruneEvents(db: Db, keepPerSession: number): Promise<PruneStats> {
  return withTransaction(db, async () => {
    const before = await prunableEvents(db, keepPerSession);
    await deleteUnreachableRows(db, keepPerSession);
    return before;
  });
}

/**
 * Lines skipped by choice that `prune --skipped` may delete: the lines
 * skipped by a history window (`SKIPPED_LINES_FROM`, the one definition) that
 * no fact's provenance names (none should; the guard stays). No
 * working-memory spare: these lines were never read.
 */
function skippedRemovableSql(db: Db): string {
  return `${SKIPPED_LINES_FROM("e")}
   AND ${noFactSourceNames(db, "e")}`;
}

/** What `pruneSkippedEvents` would remove, without removing it. */
export async function skippedPrunable(db: Db): Promise<PruneStats> {
  const row = (await db
    .prepare(
      `SELECT COUNT(*) AS events, COALESCE(SUM(LENGTH(COALESCE(e.content, ''))), 0) AS bytes
       ${skippedRemovableSql(db)}`,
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
      .prepare(`DELETE FROM session_events WHERE id IN (SELECT e.id ${skippedRemovableSql(db)})`)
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
