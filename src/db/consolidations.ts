/**
 * Data access for consolidation runs.
 */

import type { Db } from "./connection.js";
import { storableTextOrNull } from "./stored-text.js";
import type {
  Consolidation,
  Referent,
  TopicSegment,
} from "../types/data.js";

/**
 * Newest consolidation when `created_at` ties.
 *
 * `new Date().toISOString()` is millisecond resolution. Two consolidations in
 * the same millisecond (fast machines, Node 24 CI) then sort unstably on
 * created_at alone — the test that rebinds a referent and the live extract
 * that reads `now` both picked the earlier row. last_event_sequence is how
 * far the run got; rowid is insert order.
 */
export const NEWEST_CONSOLIDATION =
  "created_at DESC, last_event_sequence DESC, rowid DESC";

/** Shape as stored: open_threads / now_referents / segments are JSON TEXT. */
interface ConsolidationRow {
  id: string;
  session_id: string | null;
  facts_in: number;
  facts_integrated: number;
  facts_rejected: number;
  entities_created: number;
  entities_linked: number;
  supersessions: number;
  summary: string | null;
  open_threads: string | null;
  now: string | null;
  now_start_sequence: number | null;
  now_referents: string | null;
  segments: string | null;
  created_at: string;
}

function parseReferents(raw: string | null): Referent[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const out: Referent[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Referent).phrase === "string" &&
        typeof (item as Referent).binding === "string"
      ) {
        out.push({
          phrase: (item as Referent).phrase,
          binding: (item as Referent).binding,
        });
      }
    }
    return out;
  } catch {
    return null;
  }
}

function parseSegments(raw: string | null): TopicSegment[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const out: TopicSegment[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as TopicSegment).start_sequence === "number" &&
        typeof (item as TopicSegment).end_sequence === "number" &&
        typeof (item as TopicSegment).gist === "string"
      ) {
        const referents = Array.isArray((item as TopicSegment).referents)
          ? ((item as TopicSegment).referents as Referent[]).filter(
              (r) =>
                r &&
                typeof r.phrase === "string" &&
                typeof r.binding === "string",
            )
          : [];
        const closedAt = (item as TopicSegment).closed_at_sequence;
        out.push({
          start_sequence: (item as TopicSegment).start_sequence,
          end_sequence: (item as TopicSegment).end_sequence,
          gist: (item as TopicSegment).gist,
          referents,
          ...(typeof closedAt === "number" ? { closed_at_sequence: closedAt } : {}),
          ...((item as TopicSegment).given === true ? { given: true as const } : {}),
        });
      }
    }
    return out;
  } catch {
    return null;
  }
}

function hydrate(row: ConsolidationRow): Consolidation {
  let openThreads: string[] | null = null;
  if (row.open_threads) {
    try {
      const parsed = JSON.parse(row.open_threads);
      if (Array.isArray(parsed)) openThreads = parsed as string[];
    } catch {
      // Malformed JSON — treat as absent rather than failing the read.
    }
  }
  return {
    id: row.id,
    session_id: row.session_id,
    facts_in: row.facts_in,
    facts_integrated: row.facts_integrated,
    facts_rejected: row.facts_rejected,
    entities_created: row.entities_created,
    entities_linked: row.entities_linked,
    supersessions: row.supersessions,
    summary: row.summary,
    open_threads: openThreads,
    now: row.now ?? null,
    now_start_sequence: row.now_start_sequence ?? null,
    now_referents: parseReferents(row.now_referents),
    segments: parseSegments(row.segments),
    created_at: row.created_at,
  };
}

/** Situation stored for one conversation, read from the latest row that has it. */
export interface ConversationSituation {
  now: string | null;
  now_start_sequence: number | null;
  referents: Referent[];
  segments: TopicSegment[];
}

/** The most recent consolidation run, or null if none have happened. */
export async function getLatestConsolidation(
  db: Db,
): Promise<Consolidation | null> {
  const row = (await db
    .prepare(
      `SELECT * FROM consolidations ORDER BY ${NEWEST_CONSOLIDATION} LIMIT 1`,
    )
    .get()) as unknown as ConsolidationRow | undefined;
  return row ? hydrate(row) : null;
}

/**
 * The most recent consolidation that actually produced a narrative summary.
 *
 * Distinct from `getLatestConsolidation`: a run inserts its row with a NULL
 * summary and fills it in afterwards, and runs that integrate nothing record a
 * row with no summary at all. So the newest row is often not the newest
 * *narrative* — callers wanting prose want this one.
 */
export async function getLatestSummarised(
  db: Db,
): Promise<Consolidation | null> {
  const row = (await db
    .prepare(
      `SELECT * FROM consolidations
       WHERE summary IS NOT NULL
       ORDER BY ${NEWEST_CONSOLIDATION}
       LIMIT 1`,
    )
    .get()) as unknown as ConsolidationRow | undefined;
  return row ? hydrate(row) : null;
}

/** Rows read for briefing conflicts; the briefing shows at most a few. */
const BRIEFING_CONFLICT_ROWS = 50;

/**
 * Open threads for the session briefing: conflicts recorded by runs after the
 * latest summary (a run whose summary failed still records its conflicts,
 * with no summary), newest first, then that summary's own threads. Duplicates
 * are dropped. Once a summary lands again, older rows drop out ("the latest
 * run wins"). Until one does, the rows read are capped.
 *
 * "After" is a later created_at or a later watermark: summaries are written
 * after the lock is released, so a run that took the lock meanwhile can be
 * stamped before an older run's summary row while having read further.
 */
export async function briefingOpenThreads(
  db: Db,
  latest: Consolidation | null,
): Promise<string[]> {
  const rows = (latest
    ? await db
        .prepare(
          `SELECT open_threads FROM consolidations
           WHERE summary IS NULL AND open_threads IS NOT NULL
             AND (created_at > ?
                  OR last_event_sequence >
                     (SELECT last_event_sequence FROM consolidations WHERE id = ?))
           ORDER BY ${NEWEST_CONSOLIDATION}
           LIMIT ${BRIEFING_CONFLICT_ROWS}`,
        )
        .all(latest.created_at, latest.id)
    : await db
        .prepare(
          `SELECT open_threads FROM consolidations
           WHERE summary IS NULL AND open_threads IS NOT NULL
           ORDER BY ${NEWEST_CONSOLIDATION}
           LIMIT ${BRIEFING_CONFLICT_ROWS}`,
        )
        .all()) as Array<{ open_threads: string }>;
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (t: unknown) => {
    if (typeof t !== "string" || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  for (const r of rows) {
    try {
      const parsed: unknown = JSON.parse(r.open_threads);
      if (Array.isArray(parsed)) parsed.forEach(add);
    } catch {
      // A malformed row contributes nothing.
    }
  }
  (latest?.open_threads ?? []).forEach(add);
  return out;
}

/**
 * A row that carries a conversation's situation: the condition earlier
 * versions read with too, so older engines on this store pick the same row. A
 * summary row carries the conversation's whole current situation (`summarySituation`),
 * or none of these columns.
 */
const SITUATION_ROW = "(now IS NOT NULL OR now_referents IS NOT NULL OR segments IS NOT NULL)";

/**
 * Latest now / referents / segments for one conversation.
 *
 * Same "newest row for this session_id" pattern as the rolling summary.
 */
export async function latestConversationSituation(
  db: Db,
  sessionId: string,
  excludeId?: string,
): Promise<ConversationSituation | null> {
  const row = excludeId
    ? ((await db
        .prepare(
          `SELECT now, now_start_sequence, now_referents, segments
           FROM consolidations
           WHERE session_id = ? AND id != ? AND ${SITUATION_ROW}
           ORDER BY ${NEWEST_CONSOLIDATION}
           LIMIT 1`,
        )
        .get(sessionId, excludeId)) as
        | Pick<
            ConsolidationRow,
            "now" | "now_start_sequence" | "now_referents" | "segments"
          >
        | undefined)
    : ((await db
        .prepare(
          `SELECT now, now_start_sequence, now_referents, segments
           FROM consolidations
           WHERE session_id = ? AND ${SITUATION_ROW}
           ORDER BY ${NEWEST_CONSOLIDATION}
           LIMIT 1`,
        )
        .get(sessionId)) as
        | Pick<
            ConsolidationRow,
            "now" | "now_start_sequence" | "now_referents" | "segments"
          >
        | undefined);
  if (!row) return null;
  return {
    // A `now` an older engine stored with a NUL reads back with it on some
    // node:sqlite releases: read as a write stores it now, so the summary
    // rows that copy it forward never carry the NUL on.
    now: storableTextOrNull(row.now),
    now_start_sequence: row.now_start_sequence ?? null,
    referents: parseReferents(row.now_referents) ?? [],
    segments: parseSegments(row.segments) ?? [],
  };
}

/** Where a closed topic closed: its own key, else the line after its last (older rows). */
function closedAt(segment: TopicSegment): number {
  return segment.closed_at_sequence ?? segment.end_sequence + 1;
}

/**
 * How far a conversation's closed topics have been given to summaries: where
 * the latest topic marked `given` on any of its summary rows closed. Rows
 * without the mark (older versions' run rows list every closed topic, given
 * or not) count as giving nothing: a topic may reach a summary twice, never
 * none.
 */
async function givenThrough(db: Db, sessionId: string): Promise<number> {
  const rows = (await db
    .prepare(
      `SELECT segments FROM consolidations
       WHERE session_id = ? AND summary IS NOT NULL AND segments IS NOT NULL`,
    )
    .all(sessionId)) as Array<{ segments: string | null }>;
  let through = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    for (const segment of parseSegments(row.segments) ?? []) {
      if (segment.given === true) through = Math.max(through, closedAt(segment));
    }
  }
  return through;
}

/**
 * The closed topics of a conversation that no summary has been given yet,
 * oldest first: the closed segments of its newest situation row (they
 * accumulate) that closed after the last one a summary was given. The caller
 * holds the integrate step, so no other summary is written between this read
 * and its own.
 */
export async function closedGistsSince(db: Db, sessionId: string): Promise<TopicSegment[]> {
  const situation = await latestConversationSituation(db, sessionId);
  if (!situation || situation.segments.length === 0) return [];
  const through = await givenThrough(db, sessionId);
  return situation.segments.filter((segment) => closedAt(segment) > through);
}

/** The situation columns of a summary row, as stored (JSON text for the lists). */
export interface SummarySituation {
  now: string | null;
  now_start_sequence: number | null;
  now_referents: string;
  segments: string;
}

/**
 * What a summary row carries besides its summary: the conversation's whole
 * current situation (its newest, so every reader, older versions included,
 * finds the same situation whichever row is newest), with each closed topic
 * given to this summary or an earlier one marked `given`. Null when the
 * conversation has no situation. Read in the summary's own write transaction,
 * after extract's commit lock, so no extract commit lands between the read
 * and the row.
 */
export async function summarySituation(
  db: Db,
  sessionId: string,
  given: readonly TopicSegment[],
): Promise<SummarySituation | null> {
  const situation = await latestConversationSituation(db, sessionId);
  if (!situation) return null;
  let through = await givenThrough(db, sessionId);
  for (const segment of given) through = Math.max(through, closedAt(segment));
  const segments = situation.segments.map((segment) => {
    const { given: _was, ...rest } = segment;
    return closedAt(segment) <= through ? { ...rest, given: true as const } : rest;
  });
  return {
    now: situation.now,
    now_start_sequence: situation.now_start_sequence,
    now_referents: JSON.stringify(situation.referents),
    segments: JSON.stringify(segments),
  };
}

/**
 * One conversation's situation, saved with the facts extract read for it (in
 * the same write transaction), in a row of its own: never the run's id, which
 * marks the facts a run claimed.
 */
export async function insertSituationRow(
  db: Db,
  id: string,
  sessionId: string,
  situation: ConversationSituation,
  lastEventSequence: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO consolidations
       (id, session_id, facts_in, facts_integrated, facts_rejected,
        entities_created, entities_linked, supersessions,
        summary, open_threads, last_event_sequence, created_at,
        now, now_start_sequence, now_referents, segments)
       VALUES (?, ?, 0, 0, 0, 0, 0, 0, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      sessionId,
      lastEventSequence,
      new Date().toISOString(),
      // A model's own words: stored as a store can hold them (stored-text.ts).
      storableTextOrNull(situation.now),
      situation.now_start_sequence,
      JSON.stringify(situation.referents),
      JSON.stringify(situation.segments),
    );
}
