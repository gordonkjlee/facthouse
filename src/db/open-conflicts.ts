/**
 * Open conflicts: two current facts the store holds side by side without
 * knowing which applies.
 *
 * One definition, read by search, the entity tools, the briefing and stats.
 * A pair is open while a `kept_alongside` / `uncertain` relation joins two
 * facts that are both active and latest, unless the user confirmed both or
 * said one holds only in a stated situation. It closes by state, never by
 * narrative: one side is denied or replaced, both are confirmed, or one
 * carries a condition (then the two no longer contradict). A confirmation
 * counts towards "both confirmed" only if it was given after the other side
 * last dropped a condition: before that it answered a different question.
 *
 * A conflict is not evidence about either fact, so it never changes
 * `confidence`. It sets a floor on how a fact is used instead: a side the
 * user has not confirmed is at most "hedge" (`assertAs` in credence.ts).
 */

import type { Db } from "./connection.js";
import { currencyClause } from "./facts.js";
import { recordedInByFactId } from "./fact-relations.js";

/**
 * Reason prefix for a clash integrate records itself: two candidates wanted
 * the same replacement, or the target was replaced before this run wrote.
 */
export const REPLACEMENT_CLASH = "replacement clash: ";

/** Entities shown per side as distinguishing evidence. */
const SEEN_WITH_MAX = 5;
const LOOKUP_CHUNK = 400;

/** What separates one side of a conflict from the other. A hint, not a finding. */
export interface ConflictWith {
  fact_id: string;
  content: string;
  /** Where the other fact was recorded, when known. */
  recorded_in: string | null;
  /** The day the store recorded the other fact; not the day it was said. */
  recorded_on: string;
  /** Who said it, when the store knows. */
  said_by: string | null;
  /**
   * Things mentioned in the other fact's conversation and not in this one's,
   * with how many facts mention each. Empty when both came from the same
   * conversation or nothing distinguishes them.
   */
  seen_with: Array<{ name: string; facts: number }>;
}

export interface FactConflicts {
  /** True when this side must be at most "hedge": the user has not confirmed it. */
  floor: boolean;
  with: ConflictWith[];
}

interface PairRow {
  a_id: string;
  a_content: string;
  a_session: string | null;
  a_created: string;
  a_meta: string | null;
  b_id: string;
  b_content: string;
  b_session: string | null;
  b_created: string;
  b_meta: string | null;
  opened_at: string;
}

interface Side {
  id: string;
  content: string;
  session_id: string | null;
  created_at: string;
  source_metadata: string | null;
}

export interface OpenConflictPair {
  /** The fact recorded first. */
  older: Side;
  newer: Side;
  opened_at: string;
}

const PAIR_SELECT = `
  SELECT a.id AS a_id, a.content AS a_content, a.session_id AS a_session,
         a.created_at AS a_created, sa.metadata AS a_meta,
         b.id AS b_id, b.content AS b_content, b.session_id AS b_session,
         b.created_at AS b_created, sb.metadata AS b_meta,
         r.created_at AS opened_at
  FROM fact_relations r
  JOIN facts a ON a.id = r.fact_id
  JOIN facts b ON b.id = r.related_fact_id
  LEFT JOIN sources sa ON sa.id = a.source_id
  LEFT JOIN sources sb ON sb.id = b.source_id
  WHERE r.kind = 'kept_alongside' AND r.basis = 'uncertain'
    AND a.id <> b.id
    AND ${currencyClause("a").sql}
    AND ${currencyClause("b").sql}`;

function pairKey(x: string, y: string): string {
  return x < y ? `${x}|${y}` : `${y}|${x}`;
}

interface LatestAnswer {
  answer: string;
  /** The user said it holds only in a stated situation. */
  conditional: boolean;
  created_at: string;
  /** When the user last dropped a condition this fact carried, if ever. */
  cleared_at?: string;
}

/** The latest answer the user gave for each of these facts. */
async function latestAnswers(
  db: Db,
  ids: readonly string[],
): Promise<Map<string, LatestAnswer>> {
  const out = new Map<string, LatestAnswer>();
  for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
    const chunk = ids.slice(i, i + LOOKUP_CHUNK);
    const rows = (await db
      .prepare(
        `SELECT fact_id, answer, applies_when, created_at FROM fact_checks
         WHERE fact_id IN (${chunk.map(() => "?").join(",")})
         ORDER BY created_at, id`,
      )
      .all(...chunk)) as Array<{
      fact_id: string;
      answer: string;
      applies_when: string | null;
      created_at: string;
    }>;
    // Ordered oldest first, so the last row seen for a fact is its latest.
    for (const r of rows) {
      const before = out.get(r.fact_id);
      const at = String(r.created_at);
      out.set(r.fact_id, {
        answer: r.answer,
        conditional: !!r.applies_when,
        created_at: at,
        cleared_at: before?.conditional && !r.applies_when ? at : before?.cleared_at,
      });
    }
  }
  return out;
}

function toPairs(rows: PairRow[]): OpenConflictPair[] {
  const seen = new Map<string, OpenConflictPair>();
  for (const r of rows) {
    const a: Side = {
      id: r.a_id,
      content: r.a_content,
      session_id: r.a_session,
      created_at: String(r.a_created),
      source_metadata: r.a_meta,
    };
    const b: Side = {
      id: r.b_id,
      content: r.b_content,
      session_id: r.b_session,
      created_at: String(r.b_created),
      source_metadata: r.b_meta,
    };
    const key = pairKey(a.id, b.id);
    const opened = String(r.opened_at);
    const existing = seen.get(key);
    if (existing) {
      if (opened < existing.opened_at) existing.opened_at = opened;
      continue;
    }
    const aFirst = a.created_at < b.created_at || (a.created_at === b.created_at && a.id < b.id);
    seen.set(key, { older: aFirst ? a : b, newer: aFirst ? b : a, opened_at: opened });
  }
  return [...seen.values()];
}

async function dropSettled(
  db: Db,
  pairs: OpenConflictPair[],
): Promise<{ pairs: OpenConflictPair[]; answers: Map<string, LatestAnswer> }> {
  const ids = [...new Set(pairs.flatMap((p) => [p.older.id, p.newer.id]))];
  const answers = await latestAnswers(db, ids);
  const confirmed = (id: string) => answers.get(id)?.answer === "confirmed";
  const conditional = (id: string) => answers.get(id)?.conditional === true;
  // A confirmation given while the other side carried a condition answered
  // a different question. Once that condition is dropped it no longer
  // settles the pair; an answer given since does.
  const answeredSinceCleared = (id: string, other: string) => {
    const cleared = answers.get(other)?.cleared_at;
    return cleared === undefined || (answers.get(id)?.created_at ?? "") > cleared;
  };
  const bothConfirmed = (x: string, y: string) =>
    confirmed(x) && confirmed(y) && answeredSinceCleared(x, y) && answeredSinceCleared(y, x);
  return {
    // Both confirmed: the user said each holds. A condition on either side:
    // the user said when it holds, so the two no longer contradict. Either
    // way nothing is left to ask.
    pairs: pairs.filter(
      (p) =>
        !bothConfirmed(p.older.id, p.newer.id) &&
        !conditional(p.older.id) &&
        !conditional(p.newer.id),
    ),
    answers,
  };
}

/** Every open conflict, oldest first. */
export async function openConflictPairs(db: Db): Promise<OpenConflictPair[]> {
  const rows = (await db.prepare(PAIR_SELECT).all()) as PairRow[];
  const { pairs } = await dropSettled(db, toPairs(rows));
  return pairs.sort(
    (x, y) => x.opened_at.localeCompare(y.opened_at) || x.older.id.localeCompare(y.older.id),
  );
}

/** How many open conflicts wait for an answer. */
export async function openConflictCount(db: Db): Promise<number> {
  return (await openConflictPairs(db)).length;
}

/**
 * Open conflicts to show at session start: oldest first. A pair the user
 * answered "unsure" about is left out until a later run records something
 * new about either fact; it stays flagged wherever the facts are read.
 */
export async function briefingConflictPairs(db: Db): Promise<OpenConflictPair[]> {
  const pairs = await openConflictPairs(db);
  if (pairs.length === 0) return pairs;
  const ids = [...new Set(pairs.flatMap((p) => [p.older.id, p.newer.id]))];
  const answers = await latestAnswers(db, ids);
  const lastTouched = new Map<string, string>();
  for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
    const chunk = ids.slice(i, i + LOOKUP_CHUNK);
    const marks = chunk.map(() => "?").join(",");
    const rows = (await db
      .prepare(
        // A capture repeating a fact (`restated`) is recency only: it is not
        // something new about the fact, so it never reopens an unsure pair.
        `SELECT fact_id, related_fact_id, created_at FROM fact_relations
         WHERE (fact_id IN (${marks}) OR related_fact_id IN (${marks})) AND kind <> 'restated'`,
      )
      .all(...chunk, ...chunk)) as Array<{
      fact_id: string;
      related_fact_id: string | null;
      created_at: string;
    }>;
    for (const r of rows) {
      for (const id of [r.fact_id, r.related_fact_id]) {
        if (!id) continue;
        const at = String(r.created_at);
        if ((lastTouched.get(id) ?? "") < at) lastTouched.set(id, at);
      }
    }
  }
  // An "unsure" holds until something new is recorded about either side.
  const snoozed = (p: OpenConflictPair): boolean => {
    const touched = [lastTouched.get(p.older.id) ?? "", lastTouched.get(p.newer.id) ?? ""].sort()[1]!;
    return [p.older.id, p.newer.id].some((id) => {
      const a = answers.get(id);
      return a?.answer === "unsure" && a.created_at >= touched;
    });
  };
  return pairs.filter((p) => !snoozed(p));
}

function sessionFactIdOf(metadata: string | null): string | null {
  if (!metadata) return null;
  try {
    const parsed = JSON.parse(metadata) as { session_fact_id?: unknown };
    return typeof parsed.session_fact_id === "string" ? parsed.session_fact_id : null;
  } catch {
    return null;
  }
}

/** Who said each fact, when its session fact recorded a speaker. */
async function speakers(db: Db, sides: Side[]): Promise<Map<string, string | null>> {
  const bySessionFact = new Map<string, string>();
  for (const s of sides) {
    const sf = sessionFactIdOf(s.source_metadata);
    if (sf) bySessionFact.set(sf, s.id);
  }
  const out = new Map<string, string | null>();
  const ids = [...bySessionFact.keys()];
  for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
    const chunk = ids.slice(i, i + LOOKUP_CHUNK);
    const rows = (await db
      .prepare(
        `SELECT id, speaker, speaker_role FROM session_facts
         WHERE id IN (${chunk.map(() => "?").join(",")})`,
      )
      .all(...chunk)) as Array<{ id: string; speaker: string | null; speaker_role: string | null }>;
    for (const r of rows) {
      const factId = bySessionFact.get(r.id);
      if (factId) out.set(factId, r.speaker ?? r.speaker_role ?? null);
    }
  }
  return out;
}

/** Entities mentioned by current facts recorded in each conversation. */
async function entitiesBySession(
  db: Db,
  sessionIds: string[],
): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  for (let i = 0; i < sessionIds.length; i += LOOKUP_CHUNK) {
    const chunk = sessionIds.slice(i, i + LOOKUP_CHUNK);
    const rows = (await db
      .prepare(
        `SELECT f.session_id AS session_id, e.name AS name, COUNT(DISTINCT f.id) AS n
         FROM facts f
         JOIN fact_entities fe ON fe.fact_id = f.id
         JOIN entities e ON e.id = fe.entity_id
         WHERE f.session_id IN (${chunk.map(() => "?").join(",")})
           AND ${currencyClause("f").sql}
         GROUP BY f.session_id, e.name`,
      )
      .all(...chunk)) as Array<{ session_id: string; name: string; n: number | string }>;
    for (const r of rows) {
      const m = out.get(r.session_id) ?? new Map<string, number>();
      m.set(r.name, Number(r.n));
      out.set(r.session_id, m);
    }
  }
  return out;
}

/**
 * For each of these facts that is in an open conflict: whether it is floored
 * to "hedge", and the facts it conflicts with, each with what distinguishes
 * it. Facts in no open conflict are absent.
 */
export async function openConflictsFor(
  db: Db,
  ids: readonly string[],
): Promise<Map<string, FactConflicts>> {
  const out = new Map<string, FactConflicts>();
  if (ids.length === 0) return out;
  const rows: PairRow[] = [];
  for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
    const chunk = ids.slice(i, i + LOOKUP_CHUNK);
    const marks = chunk.map(() => "?").join(",");
    rows.push(
      ...((await db
        // On the relation's own columns, which are indexed.
        .prepare(
          `${PAIR_SELECT} AND (r.fact_id IN (${marks}) OR r.related_fact_id IN (${marks}))`,
        )
        .all(...chunk, ...chunk)) as PairRow[]),
    );
  }
  if (rows.length === 0) return out;
  const { pairs, answers } = await dropSettled(db, toPairs(rows));
  if (pairs.length === 0) return out;

  const sides = pairs.flatMap((p) => [p.older, p.newer]);
  const recorded = await recordedInByFactId(db, sides);
  const saidBy = await speakers(db, sides);
  const sessions = [
    ...new Set(sides.map((s) => s.session_id).filter((s): s is string => !!s)),
  ];
  const mentioned = await entitiesBySession(db, sessions);

  const wanted = new Set(ids);
  const describe = (other: Side, self: Side): ConflictWith => {
    const theirs = other.session_id ? mentioned.get(other.session_id) : undefined;
    const ours = self.session_id ? mentioned.get(self.session_id) : undefined;
    const seen =
      !theirs || other.session_id === self.session_id
        ? []
        : [...theirs.entries()]
            .filter(([name]) => !ours?.has(name))
            .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
            .slice(0, SEEN_WITH_MAX)
            .map(([name, facts]) => ({ name, facts }));
    return {
      fact_id: other.id,
      content: other.content,
      recorded_in: recorded.get(other.id) ?? null,
      recorded_on: other.created_at.slice(0, 10),
      said_by: saidBy.get(other.id) ?? null,
      seen_with: seen,
    };
  };
  const add = (self: Side, other: Side): void => {
    if (!wanted.has(self.id)) return;
    const entry = out.get(self.id) ?? {
      floor: answers.get(self.id)?.answer !== "confirmed",
      with: [],
    };
    entry.with.push(describe(other, self));
    out.set(self.id, entry);
  };
  for (const p of pairs) {
    add(p.older, p.newer);
    add(p.newer, p.older);
  }
  return out;
}

/**
 * The current fact at the end of a replaced fact's chain, or null when the
 * chain ends in a fact that is not current (denied, or replaced by nothing).
 */
export async function currentHeadOf(db: Db, factId: string): Promise<string | null> {
  let id: string | null = factId;
  for (let hop = 0; id && hop < 64; hop += 1) {
    const row = (await db
      .prepare(`SELECT status, is_latest, superseded_by FROM facts WHERE id = ?`)
      .get(id)) as
      | { status: string; is_latest: number | boolean; superseded_by: string | null }
      | undefined;
    if (!row) return null;
    if (row.status === "active" && (row.is_latest === 1 || row.is_latest === true)) return id;
    id = row.superseded_by;
  }
  return null;
}
