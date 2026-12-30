/**
 * Data access for integrated facts (DIKW: Knowledge layer).
 */

import { randomUUID } from "node:crypto";
import { withTransaction } from "./connection.js";
import type { Db, SqlParam } from "./connection.js";
import type { Fact, EntityFact, SpeakerRole, SourceQuality } from "../types/data.js";
// The one reserved relationship value. Imported rather than repeated, because a
// second copy of a magic string is a second definition with its own future.
import { SUBJECT_OF } from "./entities.js";
import { speakerNameOf } from "./session-facts.js";
import { lookupId } from "./stored-text.js";
import { ftsQueryText, pgAnyWord, type KeywordQuery } from "./keyword-query.js";
import { saidNoLaterThan } from "../intelligence/line-time.js";

// ---------------------------------------------------------------------------
// Input types
// ---------------------------------------------------------------------------

export interface NewFact {
  content: string;
  domain: string;
  subdomain?: string | null;
  confidence?: number;
  importance?: number;
  source_type: string;
  source_tool?: string | null;
  source_id?: string | null;
  valid_from?: string | null;
  session_id?: string | null;
  capture_context?: string | null;
  /** Which intelligence provider produced this fact. Defaults to 'heuristic'. */
  source_quality?: SourceQuality;
  speaker_role?: SpeakerRole | null;
  speaker?: string | null;
  /** When it was said, if known. Omitted or null: unknown. */
  said_at?: string | null;
}

/** Options for a supersession write. */
export interface SupersedeOpts {
  /**
   * When true, stamp `system_retired_at` on the old fact (bi-temporal mode).
   * Default false — simple mode never writes the fourth clock.
   */
  retireSystemTime?: boolean;
}

/**
 * Optional as-of system-time filter on a fact read.
 *
 * `asOfSystemTime` must already be an ISO 8601 instant (`parseSystemTime`).
 * When set, the query is "what the system believed at T" rather than "what
 * is currently true": `created_at <= T AND (system_retired_at IS NULL OR
 * system_retired_at > T)`. That includes superseded facts the store still
 * held at T, and excludes facts it learned afterwards.
 */
export interface FactReadOpts {
  asOfSystemTime?: string;
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

type FactRow = Omit<Fact, "is_latest"> & { is_latest: number | boolean };

function mapFact(row: FactRow): Fact {
  return { ...row, is_latest: row.is_latest === 1 || row.is_latest === true };
}

/**
 * Normalise an as-of system-time argument to an ISO 8601 instant.
 *
 * Stored clocks are `Date.toISOString()` values. Comparing a date-only string
 * against those lexicographically drops every fact written later that UTC day,
 * so this parses through `Date` and re-emits the same format the columns use.
 */
export function parseSystemTime(input: string): string {
  const trimmed = input.trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    throw new Error(
      `Invalid as-of system time '${input}'. Use an ISO 8601 instant, e.g. 2026-03-15T12:00:00Z.`,
    );
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `Invalid as-of system time '${input}'. Use an ISO 8601 instant, e.g. 2026-03-15T12:00:00Z.`,
    );
  }
  return parsed.toISOString();
}

/**
 * Currency predicate for a fact read — currently true, or believed at T.
 *
 * One definition. Callers that inlined `status = 'active' AND is_latest = 1`
 * would drift the first time either side of this fork changed.
 */
export function currencyClause(
  alias = "",
  asOfSystemTime?: string,
): { sql: string; params: SqlParam[] } {
  const c = alias ? `${alias}.` : "";
  if (asOfSystemTime !== undefined) {
    return {
      sql:
        `${c}created_at <= ? AND (${c}system_retired_at IS NULL OR ` +
        `${c}system_retired_at > ?)`,
      params: [asOfSystemTime, asOfSystemTime],
    };
  }
  return {
    sql:
      `${c}status = 'active' AND ${c}is_latest = 1 ` +
      `AND (${c}valid_until IS NULL OR ${c}valid_until > datetime('now'))`,
    params: [],
  };
}

/**
 * Every currently true fact's id, wording and conversation, in every domain:
 * what integrate compares a new fact's wording with, so one wording is one
 * current fact whatever domain each copy is classified into.
 */
export async function listCurrentFactWordings(
  db: Db,
): Promise<Array<{ id: string; content: string; session_id: string | null }>> {
  const currency = currencyClause("");
  return (await db
    .prepare(`SELECT id, content, session_id FROM facts WHERE ${currency.sql} ORDER BY created_at, id`)
    .all(...currency.params)) as Array<{ id: string; content: string; session_id: string | null }>;
}

/** Thrown by supersedeFact when the target exists but is no longer active. */
export class FactNotActiveError extends Error {
  constructor(readonly factId: string) {
    super(`Cannot supersede fact '${factId}': it is no longer active`);
    this.name = "FactNotActiveError";
  }
}

/** True when the fact exists and has not been superseded or rejected. */
export async function isFactActive(db: Db, id: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 FROM facts WHERE id = ? AND status = 'active'`)
    .get(id);
  return row !== undefined && row !== null;
}

/** Insert a integrated fact. Returns the created Fact.
 *  valid_from defaults to now if not provided. Pass null explicitly for unknown validity start (e.g., historical imports). */
export async function insertFact(db: Db, fact: NewFact): Promise<Fact> {
  const id = randomUUID();
  const now = new Date().toISOString();
  const confidence = fact.confidence ?? 0.7;
  const importance = fact.importance ?? 0.5;
  const subdomain = fact.subdomain ?? null;
  const sourceTool = fact.source_tool ?? null;
  const sourceId = fact.source_id ?? null;
  const validFrom = fact.valid_from !== undefined ? fact.valid_from : now;
  const sessionId = fact.session_id ?? null;
  const captureContext = fact.capture_context ?? null;
  const sourceQuality = fact.source_quality ?? "heuristic";
  const speakerRole = fact.speaker_role ?? null;
  const speaker = speakerNameOf(fact.speaker);
  const saidAt = saidNoLaterThan(fact.said_at, now);

  const result = await db.prepare(
    `INSERT INTO facts
       (id, content, domain, subdomain, confidence, importance,
        source_type, source_tool, source_id, status, superseded_by,
        is_latest, created_at, valid_from, valid_until,
        system_retired_at, session_id, capture_context, access_count, source_quality,
        speaker_role, speaker, said_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL,
             1, ?, ?, NULL, NULL, ?, ?, 0, ?, ?, ?, ?)`,
  ).run(
    id,
    fact.content,
    fact.domain,
    subdomain,
    confidence,
    importance,
    fact.source_type,
    sourceTool,
    sourceId,
    now,
    validFrom,
    sessionId,
    captureContext,
    sourceQuality,
    speakerRole,
    speaker,
    saidAt,
  );

  if (result.changes === 0) {
    throw new Error(`Failed to insert fact '${id}'`);
  }

  return {
    id,
    content: fact.content,
    domain: fact.domain,
    subdomain,
    confidence,
    importance,
    source_type: fact.source_type,
    source_tool: sourceTool,
    source_id: sourceId,
    status: "active",
    superseded_by: null,
    is_latest: true,
    created_at: now,
    valid_from: validFrom,
    valid_until: null,
    system_retired_at: null,
    session_id: sessionId,
    capture_context: captureContext,
    access_count: 0,
    source_quality: sourceQuality,
    speaker_role: speakerRole,
    speaker,
    said_at: saidAt,
  };
}

/** Retrieve a fact by ID. */
export async function getFact(db: Db, id: string): Promise<Fact | null> {
  // A client's id (check_fact, inference evidence): one this store cannot hold names nothing.
  const key = lookupId(db, id);
  if (key === null) return null;
  const row = (await db.prepare(`SELECT * FROM facts WHERE id = ?`).get(key)) as
    | FactRow
    | undefined;
  if (!row) return null;
  return mapFact(row);
}

/**
 * Retrieve several facts by id, currently-true only — or believed at T when
 * `opts.asOfSystemTime` is set.
 *
 * For hydrating the winners of a ranked scan: the semantic path scores every
 * stored vector but only needs the top handful of fact rows, and one query
 * beats N round trips through `getFact`.
 *
 * Returns in arbitrary order and silently omits ids that are missing or no
 * longer in the requested set — callers hold their own ranking and re-project
 * through it.
 */
export async function getFactsByIds(
  db: Db,
  ids: string[],
  opts?: FactReadOpts,
): Promise<Fact[]> {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const currency = currencyClause("", opts?.asOfSystemTime);
  const rows = (await db
    .prepare(
      `SELECT * FROM facts
        WHERE id IN (${placeholders})
          AND ${currency.sql}`,
    )
    .all(...(ids as SqlParam[]), ...currency.params)) as FactRow[];
  return rows.map(mapFact);
}

/**
 * How many facts were ever filed under each stored domain spelling, whatever
 * their status or validity (facts are never deleted, so a count only grows).
 */
export async function countFactsByDomain(
  db: Db,
): Promise<Array<{ domain: string; count: number }>> {
  const rows = (await db
    .prepare(`SELECT domain, COUNT(*) AS count FROM facts GROUP BY domain`)
    .all()) as Array<{ domain: string; count: number | string | bigint }>;
  return rows.map((r) => ({ domain: r.domain, count: Number(r.count) }));
}

/** Get all currently-true facts for a domain — or those believed at T. */
export async function getFactsByDomain(
  db: Db,
  domain: string,
  subdomain?: string,
  opts?: FactReadOpts,
): Promise<Fact[]> {
  return await getFactsByDomains(db, [domain], subdomain, opts);
}

/**
 * Currently-true facts (or those believed at T) filed under any of these exact
 * domain spellings, newest first across all of them. One statement, so the
 * order spans every spelling before a caller cuts the list. Empty in, empty out.
 */
export async function getFactsByDomains(
  db: Db,
  domains: readonly string[],
  subdomain?: string,
  opts?: FactReadOpts,
): Promise<Fact[]> {
  if (domains.length === 0) return [];
  const currency = currencyClause("", opts?.asOfSystemTime);
  let sql = `SELECT * FROM facts
             WHERE domain IN (${domains.map(() => "?").join(", ")}) AND ${currency.sql}`;
  const params: SqlParam[] = [...domains, ...currency.params];

  if (subdomain !== undefined) {
    sql += ` AND subdomain = ?`;
    params.push(subdomain);
  }

  // Deterministic ordering: newest first. Required for stable supersession candidate selection.
  sql += ` ORDER BY created_at DESC`;

  const rows = (await db.prepare(sql).all(...params)) as FactRow[];
  return rows.map(mapFact);
}

/** Get facts linked to an entity. */
export async function getFactsByEntity(
  db: Db,
  entityId: string,
  opts?: FactReadOpts,
): Promise<EntityFact[]> {
  const currency = currencyClause("f", opts?.asOfSystemTime);
  const rows = (await db
    .prepare(
      // Facts *about* this entity come first, then facts that merely name it,
      // and importance orders within each group.
      //
      // Ranking, not filtering. Returning subjects alone would be wrong twice
      // over: "Robin approved Alex's transfer" is worth surfacing when asked
      // about Robin even though it is not about him, and no provider emits
      // subject links yet, so a subject-only query would answer almost every
      // question with nothing. This is the same conclusion the domain gate
      // reached the hard way — a signal that ranks degrades where one that
      // filters fails absolutely.
      //
      // MAX() because an entity can be linked to one fact more than once, with
      // different relationships; the fact is about it if any link says so.
      // A CASE, not a bare comparison: Postgres has no MAX over a boolean.
      `SELECT f.*, MAX(CASE WHEN fe.relationship = ? THEN 1 ELSE 0 END) AS is_subject
         FROM facts f
         JOIN fact_entities fe ON f.id = fe.fact_id
        WHERE fe.entity_id = ? AND ${currency.sql}
        GROUP BY f.id
        ORDER BY is_subject DESC, f.importance DESC, f.created_at DESC`,
    )
    .all(SUBJECT_OF, entityId, ...currency.params)) as Array<
    FactRow & { is_subject: number }
  >;

  return rows.map((row) => ({
    ...row,
    is_latest: row.is_latest === 1 || row.is_latest === true,
    is_subject: Number(row.is_subject) === 1,
  }));
}

/**
 * Facts the system believed at instant T.
 *
 * `created_at <= T AND (system_retired_at IS NULL OR system_retired_at > T)`.
 * In simple mode `system_retired_at` is never written, so this is not a
 * meaningful audit — callers that expose it must gate on bi-temporal mode.
 */
export async function getFactsAsOfSystemTime(db: Db, at: string, limit = 100): Promise<Fact[]> {
  const instant = parseSystemTime(at);
  const currency = currencyClause("", instant);
  const rows = (await db
    .prepare(
      `SELECT * FROM facts
        WHERE ${currency.sql}
        ORDER BY created_at DESC
        LIMIT ?`,
    )
    .all(...currency.params, limit)) as FactRow[];
  return rows.map(mapFact);
}

/** Supersede a fact: mark old as superseded, insert new. Returns the new Fact.
 *  valid_from on the replacement is the stated world-time if given, otherwise
 *  now — a preference change becomes true at supersession; a dated correction
 *  keeps the day extract resolved.
 *  Throws if oldId does not exist.
 *  `system_retired_at` is written only when `opts.retireSystemTime` is true
 *  (bi-temporal mode). Simple mode — the default — never populates it. */
export async function supersedeFact(
  db: Db,
  oldId: string,
  newFact: NewFact,
  opts?: SupersedeOpts,
): Promise<Fact> {
  const newId = randomUUID();
  const now = new Date().toISOString();
  const confidence = newFact.confidence ?? 0.7;
  const importance = newFact.importance ?? 0.5;
  const subdomain = newFact.subdomain ?? null;
  const sourceTool = newFact.source_tool ?? null;
  const sourceId = newFact.source_id ?? null;
  const sessionId = newFact.session_id ?? null;
  const captureContext = newFact.capture_context ?? null;
  const sourceQuality = newFact.source_quality ?? "heuristic";
  const speakerRole = newFact.speaker_role ?? null;
  const speaker = speakerNameOf(newFact.speaker);
  const saidAt = saidNoLaterThan(newFact.said_at, now);
  const retireSystemTime = opts?.retireSystemTime === true;
  const validFrom =
    newFact.valid_from !== undefined && newFact.valid_from !== null
      ? newFact.valid_from
      : now;

  const result = await withTransaction(db, async () => {
    const updated = retireSystemTime
      ? await db.prepare(
          `UPDATE facts
           SET status = 'superseded', superseded_by = ?, is_latest = 0,
               valid_until = ?, system_retired_at = ?
           WHERE id = ? AND status = 'active'`,
        ).run(newId, now, now, oldId)
      : await db.prepare(
          `UPDATE facts
           SET status = 'superseded', superseded_by = ?, is_latest = 0, valid_until = ?
           WHERE id = ? AND status = 'active'`,
        ).run(newId, now, oldId);

    if (updated.changes === 0) {
      // Only an active fact can be superseded. Re-superseding one would
      // overwrite its superseded_by and leave two live successors.
      const exists = await db.prepare(`SELECT 1 FROM facts WHERE id = ?`).get(oldId);
      if (exists) throw new FactNotActiveError(oldId);
      throw new Error(`Cannot supersede fact '${oldId}': not found`);
    }

    await db.prepare(
      `INSERT INTO facts
         (id, content, domain, subdomain, confidence, importance,
          source_type, source_tool, source_id, status, superseded_by,
          is_latest, created_at, valid_from, valid_until,
          system_retired_at, session_id, capture_context, access_count, source_quality,
          speaker_role, speaker, said_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL,
               1, ?, ?, NULL, NULL, ?, ?, 0, ?, ?, ?, ?)`,
    ).run(
      newId,
      newFact.content,
      newFact.domain,
      subdomain,
      confidence,
      importance,
      newFact.source_type,
      sourceTool,
      sourceId,
      now,
      validFrom,
      sessionId,
      captureContext,
      sourceQuality,
      speakerRole,
      speaker,
      saidAt,
    );

    return {
      id: newId,
      content: newFact.content,
      domain: newFact.domain,
      subdomain,
      confidence,
      importance,
      source_type: newFact.source_type,
      source_tool: sourceTool,
      source_id: sourceId,
      status: "active" as const,
      superseded_by: null,
      is_latest: true,
      created_at: now,
      valid_from: validFrom,
      valid_until: null,
      system_retired_at: null,
      session_id: sessionId,
      capture_context: captureContext,
      access_count: 0,
      source_quality: sourceQuality,
      speaker_role: speakerRole,
      speaker,
      said_at: saidAt,
    } satisfies Fact;
  });

  return result;
}

export { sanitiseFtsQuery, ftsQueryText, keywordQuery } from "./keyword-query.js";

/** Keyword search via FTS5. Returns facts with BM25 rank.
 *  @throws {SqliteError} on malformed FTS5 syntax. Use sanitiseFtsQuery for untrusted input. */
export async function keywordSearch(
  db: Db,
  query: string,
  limit?: number,
  opts?: FactReadOpts,
): Promise<Array<{ fact: Fact; rank: number }>> {
  const effectiveLimit = limit ?? 20;
  const currency = currencyClause("f", opts?.asOfSystemTime);

  if (db.dialect === "postgres") {
    const text = ftsQueryText(query);
    if (!text) return [];
    const rows = (await db
      .prepare(
        `SELECT f.*, ts_rank(f.content_tsv, q) AS rank
         FROM facts f, plainto_tsquery('simple', ?) q
         WHERE f.content_tsv @@ q AND ${currency.sql}
         ORDER BY rank DESC
         LIMIT ?`,
      )
      .all(text, ...currency.params, effectiveLimit)) as Array<
      FactRow & { rank: number }
    >;
    return rows.map((row) => {
      const { rank, ...rest } = row;
      return { fact: mapFact(rest), rank };
    });
  }

  const rows = (await db
    .prepare(
      `SELECT f.*, fts.rank
       FROM facts_fts fts
       JOIN facts f ON f.rowid = fts.rowid
       WHERE facts_fts MATCH ? AND ${currency.sql}
       ORDER BY fts.rank
       LIMIT ?`,
    )
    .all(query, ...currency.params, effectiveLimit)) as Array<
    FactRow & { rank: number }
  >;

  return rows.map((row) => {
    const { rank, ...rest } = row;
    return { fact: mapFact(rest), rank };
  });
}

/**
 * Keyword search accepting any of the query's words, ranked. Finds a fact
 * from a query that carries a word the fact does not. Empty when the query
 * has fewer than two words: one word is the every-word search.
 *
 * On both engines, rows with more of the caller's distinct words come first,
 * and the engine's own rank (BM25 on SQLite, `ts_rank` on Postgres) orders
 * within that. The returned `rank` is the engine's; the order is not rank
 * alone.
 */
export async function keywordSearchAny(
  db: Db,
  query: KeywordQuery,
  limit?: number,
  opts?: FactReadOpts,
): Promise<Array<{ fact: Fact; rank: number }>> {
  if (query.any === null) return [];
  const effectiveLimit = limit ?? 20;
  const currency = currencyClause("f", opts?.asOfSystemTime);

  if (db.dialect === "postgres") {
    const any = pgAnyWord("f.content_tsv", query.words);
    const rows = (await db
      .prepare(
        `SELECT f.*, ts_rank(f.content_tsv, q.q) AS rank, (${any.matched}) AS matched_words
         FROM facts f, (SELECT ${any.tsquery} AS q) q
         WHERE f.content_tsv @@ q.q AND ${currency.sql}
         ORDER BY matched_words DESC, rank DESC
         LIMIT ?`,
      )
      .all(...any.params, ...any.params, ...currency.params, effectiveLimit)) as Array<
      FactRow & { rank: number; matched_words: number }
    >;
    return rows.map((row) => {
      const { rank, matched_words: _matched, ...rest } = row;
      return { fact: mapFact(rest), rank };
    });
  }

  const rows = (await db
    .prepare(
      `SELECT f.*, fts.rank
       FROM facts_fts fts
       JOIN facts f ON f.rowid = fts.rowid
       WHERE facts_fts MATCH ? AND ${currency.sql}
       ORDER BY fts.rank
       LIMIT ?`,
    )
    .all(query.any, ...currency.params, effectiveLimit)) as Array<FactRow & { rank: number }>;

  // BM25 weighs a word by how rare it is, and in a small store nothing is
  // rare: a row repeating one of the words can outrank a row with two of
  // them. So, as on Postgres, rows with more of the caller's words come
  // first, and BM25 orders within that. The sort is stable, and it reorders
  // the rows fetched: a row outside BM25's top `limit` is not brought in.
  const found = rows.map((row) => {
    const { rank, ...rest } = row;
    // The index covers the domain and subdomain too, and Postgres counts them.
    const indexed = `${rest.content} ${rest.domain} ${rest.subdomain ?? ""}`;
    return { fact: mapFact(rest), rank, words: wordsMatched(indexed, query.words) };
  });
  found.sort((x, y) => y.words - x.words);
  return found.map(({ fact, rank }) => ({ fact, rank }));
}

/**
 * Letters-and-digits pieces of a text, lower-cased and without accents:
 * close to how the index splits and folds it.
 */
function wordPieces(text: string): string[] {
  const folded = text.normalize("NFD").replace(/\p{M}+/gu, "");
  return folded.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * How many of the query's words a sentence contains. A query word that the
 * index would split ("user's") counts when all of its pieces are present.
 * Used only to order rows the index has already matched.
 */
export function wordsMatched(content: string, words: readonly string[]): number {
  const present = new Set(wordPieces(content));
  let matched = 0;
  for (const word of words) {
    const pieces = wordPieces(word);
    if (pieces.length > 0 && pieces.every((piece) => present.has(piece))) matched += 1;
  }
  return matched;
}

/** Increment access_count for a fact. */
export async function incrementFactAccess(
  db: Db,
  factId: string,
): Promise<void> {
  await db.prepare(
    `UPDATE facts SET access_count = access_count + 1 WHERE id = ?`,
  ).run(factId);
}
