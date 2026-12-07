/**
 * One-off fill of `said_at` for rows written before the store recorded it.
 *
 * Runs once at upgrade and touches only rows whose said time is unknown.
 * No model calls. Coarser than what extract stamps on new rows: a fact with
 * no line of its own is dated by its whole conversation, not by the run of
 * lines it was extracted from, because that run was never recorded.
 *
 * That conversation time is "said at or before" only while the
 * conversation's lines are all still stored. Where lines have been pruned it
 * is read from the lines that remain, and can be earlier than the fact was
 * said. It is never later than the row's own record time, so the error only
 * ever makes a fact look older.
 */

import { withTransaction, type Db } from "../db/connection.js";
import { sessionFactIdOf } from "./credence.js";
import { saidTimeMs } from "./line-time.js";

const CHUNK = 400;

interface PendingCandidate {
  id: string;
  session_id: string;
  source_origin: string;
  created_at: string;
}

function metadataOf(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** Said time of a line row as stored (metadata still a JSON string on read). */
function lineSaidMs(row: { occurred_at: unknown; metadata: unknown }): number | null {
  return saidTimeMs({
    occurred_at: row.occurred_at == null ? null : String(row.occurred_at),
    metadata: metadataOf(row.metadata),
  });
}

/**
 * For one conversation: given a moment, the latest said time among the lines
 * the store had copied by then and still holds. Null when no such line
 * carries a time. See the note on pruned lines at the top of this file.
 */
async function conversationLatest(
  db: Db,
  sessionId: string,
): Promise<(byMs: number) => number | null> {
  const rows = (await db
    .prepare(
      `SELECT occurred_at, metadata, created_at FROM session_events
       WHERE client_session_id = ?
          OR ((client_session_id IS NULL OR client_session_id = '') AND mcp_session_id = ?)`,
    )
    .all(sessionId, sessionId)) as Array<{
    occurred_at: unknown;
    metadata: unknown;
    created_at: unknown;
  }>;
  const timed: Array<{ copied: number; said: number }> = [];
  for (const row of rows) {
    const said = lineSaidMs(row);
    const copied = Date.parse(String(row.created_at));
    if (said != null && !Number.isNaN(copied)) timed.push({ copied, said });
  }
  timed.sort((a, b) => a.copied - b.copied);
  // latest[i]: the latest said time among the first i + 1 lines copied.
  const latest: number[] = [];
  for (const line of timed) {
    const before = latest.length > 0 ? latest[latest.length - 1]! : line.said;
    latest.push(Math.max(before, line.said));
  }
  return (byMs: number) => {
    let lo = 0;
    let hi = timed.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (timed[mid]!.copied <= byMs) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? null : latest[lo - 1]!;
  };
}

/** Each candidate's own line's said time, where it has a line with one. */
async function ownLineTimes(db: Db, ids: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const rows = (await db
      .prepare(
        `SELECT b.session_fact_id AS id, e.occurred_at AS occurred_at, e.metadata AS metadata
         FROM session_fact_sources b JOIN session_events e ON e.id = b.event_id
         WHERE b.extraction_type = 'primary'
           AND b.session_fact_id IN (${chunk.map(() => "?").join(",")})
         ORDER BY e.sequence ASC`,
      )
      .all(...chunk)) as Array<{ id: string; occurred_at: unknown; metadata: unknown }>;
    for (const row of rows) {
      const said = lineSaidMs(row);
      if (said != null && !out.has(row.id)) out.set(row.id, said);
    }
  }
  return out;
}

export interface SaidAtBackfill {
  /** Candidate facts (`session_facts`) given a said time. */
  candidates: number;
  /** Facts given a said time. */
  facts: number;
}

/**
 * Fill unknown said times where the store can tell. In order, for a
 * candidate: its own line's time; for a capture with no line, its own record
 * time (the tool is called while the conversation is happening); otherwise
 * the latest said time among its conversation's remaining lines copied by
 * the time it was extracted. A fact takes its candidate's. Never later than the row's own
 * record time. What cannot be told stays unknown. Safe to run again.
 */
export async function backfillSaidAt(db: Db): Promise<SaidAtBackfill> {
  return withTransaction(db, async () => {
    const pending = (await db
      .prepare(
        `SELECT id, session_id, source_origin, created_at FROM session_facts
         WHERE said_at IS NULL`,
      )
      .all()) as PendingCandidate[];

    const bySession = new Map<string, PendingCandidate[]>();
    for (const row of pending) {
      const list = bySession.get(row.session_id) ?? [];
      list.push(row);
      bySession.set(row.session_id, list);
    }

    let candidates = 0;
    // Only rows read above as unknown are written, inside this transaction.
    const setCandidate = db.prepare(`UPDATE session_facts SET said_at = ? WHERE id = ?`);
    for (const [sessionId, rows] of bySession) {
      const own = await ownLineTimes(
        db,
        rows.map((r) => r.id),
      );
      let latestBy: ((byMs: number) => number | null) | null = null;
      for (const row of rows) {
        const recorded = Date.parse(String(row.created_at));
        if (Number.isNaN(recorded)) continue;
        let at: number | null = own.get(row.id) ?? null;
        if (at == null && row.source_origin === "explicit") at = recorded;
        if (at == null) {
          latestBy ??= await conversationLatest(db, sessionId);
          at = latestBy(recorded);
        }
        if (at == null) continue;
        await setCandidate.run(new Date(Math.min(at, recorded)).toISOString(), row.id);
        candidates += 1;
      }
    }

    const unknown = (await db
      .prepare(
        `SELECT f.id AS id, f.created_at AS created_at, s.metadata AS metadata
         FROM facts f JOIN sources s ON s.id = f.source_id
         WHERE f.said_at IS NULL`,
      )
      .all()) as Array<{ id: string; created_at: unknown; metadata: string | null }>;
    const candidateOf = new Map<string, string>();
    for (const row of unknown) {
      const id = sessionFactIdOf(row.metadata == null ? null : String(row.metadata));
      if (id) candidateOf.set(row.id, id);
    }
    const wanted = [...new Set(candidateOf.values())];
    const saidOf = new Map<string, number>();
    for (let i = 0; i < wanted.length; i += CHUNK) {
      const chunk = wanted.slice(i, i + CHUNK);
      const rows = (await db
        .prepare(
          `SELECT id, said_at FROM session_facts
           WHERE said_at IS NOT NULL AND id IN (${chunk.map(() => "?").join(",")})`,
        )
        .all(...chunk)) as Array<{ id: string; said_at: unknown }>;
      for (const row of rows) {
        const said = Date.parse(String(row.said_at));
        if (!Number.isNaN(said)) saidOf.set(row.id, said);
      }
    }

    let facts = 0;
    const setFact = db.prepare(`UPDATE facts SET said_at = ? WHERE id = ?`);
    for (const row of unknown) {
      const candidate = candidateOf.get(row.id);
      const said = candidate ? saidOf.get(candidate) : undefined;
      const recorded = Date.parse(String(row.created_at));
      if (said === undefined || Number.isNaN(recorded)) continue;
      await setFact.run(new Date(Math.min(said, recorded)).toISOString(), row.id);
      facts += 1;
    }

    return { candidates, facts };
  });
}
