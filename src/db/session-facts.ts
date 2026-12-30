/**
 * Data access for session facts and their provenance sources.
 */

import { randomUUID, createHash } from "node:crypto";
import { withTransaction } from "./connection.js";
import type { Db } from "./connection.js";
import type {
  SessionEvent,
  SessionFact,
  SessionFactSource,
  SpeakerRole,
  ExtractionType,
  BackingType,
  SourceQuality,
} from "../types/data.js";
import { BACKING_TYPES } from "../types/data.js";
import { pgAnyWord, type KeywordQuery } from "./keyword-query.js";
import { saidNoLaterThan } from "../intelligence/line-time.js";
import { usableHintPair } from "../intelligence/stage-shapes.js";
import { hasText, lookupId, storableText, storableTextOrNull, wholeSqliteText } from "./stored-text.js";

const SPEAKER_ROLES: readonly SpeakerRole[] = [
  "user",
  "assistant",
  "system",
  "tool",
];

/** Channel of an event, or null if it is not a known speaker role. */
export function speakerRoleOf(role: string | null | undefined): SpeakerRole | null {
  if (role && (SPEAKER_ROLES as readonly string[]).includes(role)) {
    return role as SpeakerRole;
  }
  return null;
}

/**
 * Named participant on a transcript line. Empty and non-strings are missing.
 * Not lowercased: display is preserved; entity match uses canonical_name.
 */
export function speakerNameOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = storableText(value).trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Fact→entity relationship used when a named speaker already exists as an
 * entity. Not reserved like subject_of — the fact is still *about* its
 * subject; this only records who said it.
 */
export const UTTERED_BY = "uttered_by";

/**
 * The event that stated this fact, if its text still contains the sentence.
 * Rewritten extracts often match none — then there is no primary, and no
 * speaker, rather than guessing the first line in the batch.
 */
export function primaryEventForFact(
  events: SessionEvent[],
  factContent: string,
): SessionEvent | null {
  return events.find((e) => e.content && e.content.includes(factContent)) ?? null;
}

// ---------------------------------------------------------------------------
// Input types
// ---------------------------------------------------------------------------

export interface NewSessionFact {
  session_id: string;
  content: string;
  source_origin?: "explicit" | "inferred";
  source_event_id?: string | null;
  domain_hint?: string | null;
  subdomain_hint?: string | null;
  confidence?: number | null;
  importance?: number | null;
  /** LLM self-assessed signals — distinct from the explicit capture values.
   *  Providers like the CLI provider fill these when they have LLM judgements
   *  from extraction; consolidation can blend them with the explicit values. */
  confidence_signal?: number | null;
  importance_signal?: number | null;
  valid_from_hint?: string | null;
  valid_until_hint?: string | null;
  /** Pre-extracted entities carried through from holistic extraction.
   *  When present, consolidate() uses these directly instead of calling
   *  intelligence.extractEntities() again. */
  entities_json?: string | null;
  /** Provenance of this session fact's extraction quality. */
  source_quality?: SourceQuality;
  source_tool?: string | null;
  capture_context?: string | null;
  consolidation_id?: string | null;
  speaker_role?: SpeakerRole | null;
  speaker?: string | null;
  /** When it was said, if known. Omitted or null: unknown. */
  said_at?: string | null;
}

export interface NewFactSource {
  session_fact_id: string;
  event_id: string;
  relevance?: number;
  extraction_type?: ExtractionType;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/** Compute a SHA-256 hex digest of the given content string. */
export function computeContentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

// ---------------------------------------------------------------------------
// Session Facts
// ---------------------------------------------------------------------------

/**
 * Insert a new session fact with intra-session dedup.
 * Returns the inserted SessionFact, or null if a duplicate already exists
 * (matched on session_id + content_hash).
 *
 * The domain and subdomain hints are a client's or a model's reply, so they
 * are stored only as the domain rule allows (`usableHintPair`): an unusable
 * hint is stored as null and the fact is still written. `known` is the
 * store's domain names, which may be longer than a new name; it is required
 * so no caller forgets it. The fallback covers callers the type checker does
 * not see.
 *
 * The fact's text is stored as a store can hold it (`storableText`: every NUL
 * removed), and the hash is of that text, so a fact with and without a NUL is
 * one fact. Text that is blank once NULs are removed is no fact: nothing is
 * written and null is returned.
 */
export async function insertSessionFact(
  db: Db,
  fact: NewSessionFact,
  known: ReadonlySet<string>,
): Promise<SessionFact | null> {
  if (!hasText(fact.content)) return null;
  const content = storableText(fact.content);
  const id = randomUUID();
  const now = new Date().toISOString();
  const contentHash = computeContentHash(content);
  const sourceOrigin = fact.source_origin ?? "explicit";
  const sourceEventId = fact.source_event_id ?? null;
  const hints = usableHintPair(fact.domain_hint, fact.subdomain_hint, known ?? new Set<string>());
  const domainHint = hints.domain;
  const subdomainHint = hints.subdomain;
  const confidence = fact.confidence ?? null;
  const importance = fact.importance ?? null;
  const confidenceSignal = fact.confidence_signal ?? null;
  const importanceSignal = fact.importance_signal ?? null;
  const validFromHint = fact.valid_from_hint ?? null;
  const validUntilHint = fact.valid_until_hint ?? null;
  const entitiesJson = fact.entities_json ?? null;
  const sourceQuality = fact.source_quality ?? "heuristic";
  const sourceTool = fact.source_tool ?? null;
  const captureContext = storableTextOrNull(fact.capture_context);
  const consolidationId = fact.consolidation_id ?? null;
  const speakerRole = fact.speaker_role ?? null;
  const speaker = speakerNameOf(fact.speaker);
  const saidAt = saidNoLaterThan(fact.said_at, now);

  return await withTransaction(db, async () => {
    const result = await db.prepare(
      `INSERT OR IGNORE INTO session_facts
         (id, session_id, content, content_hash, source_origin, source_event_id,
          domain_hint, subdomain_hint, confidence, importance,
          confidence_signal, importance_signal,
          valid_from_hint, valid_until_hint, entities_json, source_quality,
          source_tool, capture_context,
          consolidation_id, created_at, speaker_role, speaker, said_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      fact.session_id,
      content,
      contentHash,
      sourceOrigin,
      sourceEventId,
      domainHint,
      subdomainHint,
      confidence,
      importance,
      confidenceSignal,
      importanceSignal,
      validFromHint,
      validUntilHint,
      entitiesJson,
      sourceQuality,
      sourceTool,
      captureContext,
      consolidationId,
      now,
      speakerRole,
      speaker,
      saidAt,
    );

    if (result.changes === 0) {
      return null;
    }

    return {
      id,
      session_id: fact.session_id,
      content,
      content_hash: contentHash,
      source_origin: sourceOrigin,
      source_event_id: sourceEventId,
      domain_hint: domainHint,
      subdomain_hint: subdomainHint,
      confidence,
      importance,
      confidence_signal: confidenceSignal,
      importance_signal: importanceSignal,
      valid_from_hint: validFromHint,
      valid_until_hint: validUntilHint,
      entities_json: entitiesJson,
      source_quality: sourceQuality,
      source_tool: sourceTool,
      capture_context: captureContext,
      consolidation_id: consolidationId,
      created_at: now,
      speaker_role: speakerRole,
      speaker,
      said_at: saidAt,
    } satisfies SessionFact;
  });
}

/** Retrieve all facts for a session, ordered by creation time ascending. */
export async function getSessionFacts(
  db: Db,
  sessionId: string,
): Promise<SessionFact[]> {
  return (await db
    .prepare(
      `SELECT * FROM session_facts WHERE session_id = ? ORDER BY created_at ASC`,
    )
    .all(sessionId)) as unknown as SessionFact[];
}

/** Retrieve all session facts that have not yet been claimed by a consolidation run. */
export async function getUnconsolidatedFacts(
  db: Db,
): Promise<SessionFact[]> {
  return (await db
    .prepare(
      `SELECT * FROM session_facts WHERE consolidation_id IS NULL ORDER BY created_at ASC`,
    )
    .all()) as unknown as SessionFact[];
}

/** Retrieve unconsolidated session facts for a specific session. */
export async function getUnconsolidatedSessionFacts(
  db: Db,
  sessionId: string,
): Promise<SessionFact[]> {
  // A client's session id (get_session_context): one this store cannot hold names nothing.
  const id = lookupId(db, sessionId);
  if (id === null) return [];
  return (await db
    .prepare(
      `SELECT * FROM session_facts
       WHERE session_id = ? AND consolidation_id IS NULL
       ORDER BY created_at ASC`,
    )
    .all(id)) as unknown as SessionFact[];
}

/**
 * When a session fact was said, for ordering: its said time, else its row
 * time; a time that does not parse sorts last. Compared as instants, never
 * as text (an offset changes the text, not the instant).
 */
export function saidOrderMs(row: { said_at?: string | null; created_at: string }): number {
  const ms = Date.parse(row.said_at ?? row.created_at ?? "");
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

/**
 * Said order: the one order integrate takes waiting facts in, both when it
 * claims a batch and inside the batch. Said time, then creation time, then
 * insertion order (`seq`: the row's `rowid`, or its position when read in
 * creation-then-rowid order), so facts said at the same instant (a copied
 * file's lines share one time) are ordered the same way whether a batch's
 * cut falls among them or not, and as they were written.
 */
export function compareSaidOrder(
  a: { said_at?: string | null; created_at: string; seq: number },
  b: { said_at?: string | null; created_at: string; seq: number },
): number {
  const am = saidOrderMs(a);
  const bm = saidOrderMs(b);
  if (am !== bm) return am < bm ? -1 : 1;
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.seq - b.seq;
}

/**
 * Claim waiting session facts for one integrate batch: the first `limit` in
 * said order (`compareSaidOrder`), or every waiting fact when `limit` is null
 * (how older engines claimed; kept for tests that stand in for one). Caller
 * must hold the integrate step — see consolidation-lock.ts — and runs this in
 * the transaction that checks it. Returns the number of facts claimed.
 */
export async function claimForConsolidation(
  db: Db,
  consolidationId: string,
  limit: number | null,
): Promise<number> {
  if (limit === null) {
    const result = await db.prepare(
      `UPDATE session_facts SET consolidation_id = ? WHERE consolidation_id IS NULL`,
    ).run(consolidationId);
    return Number(result.changes);
  }
  if (limit <= 0) return 0;
  const rows = (await db
    .prepare(`SELECT id, said_at, created_at, rowid AS seq FROM session_facts WHERE consolidation_id IS NULL`)
    .all()) as Array<{ id: string; said_at: string | null; created_at: string; seq: number | string | bigint }>;
  const waiting = rows.map((row) => ({ ...row, seq: Number(row.seq) }));
  waiting.sort(compareSaidOrder);
  const ids = waiting.slice(0, limit).map((row) => row.id);
  let claimed = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const result = await db
      .prepare(
        `UPDATE session_facts SET consolidation_id = ?
         WHERE consolidation_id IS NULL AND id IN (${chunk.map(() => "?").join(", ")})`,
      )
      .run(consolidationId, ...chunk);
    claimed += Number(result.changes);
  }
  return claimed;
}

/**
 * Release claims left by a run that never committed.
 *
 * Integrate writes its `consolidations` row in the same transaction as its
 * facts, so a claim whose run has no row belongs to a run that died between
 * claim and commit (the client quit, the machine slept and lost the lock).
 * Nothing else would ever pick those session facts up. Caller must hold the
 * consolidation lock. Returns the number released.
 */
export async function releaseStrandedClaims(
  db: Db,
  consolidationId: string,
): Promise<number> {
  const result = await db.prepare(
    `UPDATE session_facts SET consolidation_id = NULL
     WHERE consolidation_id IS NOT NULL AND consolidation_id <> ?
       AND NOT EXISTS (
         SELECT 1 FROM consolidations c WHERE c.id = session_facts.consolidation_id
       )`,
  ).run(consolidationId);
  return Number(result.changes);
}

/**
 * Session facts waiting for integrate (extracted, not yet claimed by a run).
 * The one definition: stats `pending_facts` and a run's `pendingFacts` read it.
 */
export async function countPendingFacts(db: Db): Promise<number> {
  const row = (await db
    .prepare(`SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`)
    .get()) as { n: number | string | bigint } | undefined;
  return Number(row?.n ?? 0);
}

/** Count the session facts still claimed by a run. */
export async function countClaimedFacts(
  db: Db,
  consolidationId: string,
): Promise<number> {
  const row = (await db
    .prepare(`SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id = ?`)
    .get(consolidationId)) as { n: number | string | bigint } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * Retrieve all session facts claimed by a specific consolidation run: every
 * claimed row, so the run's claim count and what it read agree. A row an
 * older SQLite engine stored with a NUL is read whole (`olderSessionFactText`):
 * content, context and speaker as a write stores them now; hints whole, for
 * the domain rule to refuse. Its content may then be blank, which integrate
 * treats as no fact.
 */
export async function getClaimedFacts(
  db: Db,
  consolidationId: string,
): Promise<SessionFact[]> {
  const rows = (await db
    .prepare(
      `SELECT * FROM session_facts WHERE consolidation_id = ? ORDER BY created_at ASC, rowid ASC`,
    )
    .all(consolidationId)) as unknown as SessionFact[];
  const whole = await wholeSqliteText(db, "session_facts", OLDER_TEXT_COLUMNS, "consolidation_id = ?", [consolidationId]);
  if (whole.size === 0) return rows;
  return rows.map((row) => {
    const text = whole.get(row.id);
    return text ? olderSessionFactText(row, text) : row;
  });
}

/** The session fact columns an older engine may have stored with a NUL that integrate reads. */
const OLDER_TEXT_COLUMNS = ["content", "capture_context", "speaker", "domain_hint", "subdomain_hint"] as const;

/**
 * A session fact an older SQLite engine stored with a NUL, given its whole
 * text (`wholeSqliteText`): content, context and speaker as a write stores
 * them now (NUL removed). The hints are handed on whole, NUL included, so
 * integrate's one domain rule (`usableHintPair`) refuses them as it refuses
 * any hint holding a NUL — read cut, "wo\0rk" would pass it as "wo".
 */
export function olderSessionFactText(
  row: SessionFact,
  whole: Record<string, string | null>,
): SessionFact {
  return {
    ...row,
    content: storableText(whole.content ?? row.content),
    capture_context: storableTextOrNull(whole.capture_context),
    speaker: speakerNameOf(whole.speaker),
    domain_hint: whole.domain_hint,
    subdomain_hint: whole.subdomain_hint,
  };
}

// ---------------------------------------------------------------------------
// Session Fact Sources
// ---------------------------------------------------------------------------

/**
 * Link a session event as a provenance source for a session fact.
 * Uses INSERT OR IGNORE so duplicate links are silently ignored.
 */
export async function linkFactSource(
  db: Db,
  source: NewFactSource,
): Promise<void> {
  const relevance = source.relevance ?? 1.0;
  const extractionType = source.extraction_type ?? "contextual";

  await db.prepare(
    `INSERT OR IGNORE INTO session_fact_sources
       (session_fact_id, event_id, relevance, extraction_type)
     VALUES (?, ?, ?, ?)`,
  ).run(source.session_fact_id, source.event_id, relevance, extractionType);
}

/** Retrieve all provenance sources for a session fact. */
export async function getFactSources(
  db: Db,
  sessionFactId: string,
): Promise<SessionFactSource[]> {
  return (await db
    .prepare(
      `SELECT * FROM session_fact_sources WHERE session_fact_id = ?`,
    )
    .all(sessionFactId)) as unknown as SessionFactSource[];
}

/** Backing kinds (assent / observation / restatement) keyed by fact sentence. */
export async function getBackingKindsByContent(
  db: Db,
  contents: string[],
): Promise<Map<string, BackingType[]>> {
  const out = new Map<string, BackingType[]>();
  if (contents.length === 0) return out;
  const placeholders = contents.map(() => "?").join(", ");
  const kindPlaceholders = BACKING_TYPES.map(() => "?").join(", ");
  const rows = (await db
    .prepare(
      `SELECT sf.content AS content, sfs.extraction_type AS kind
         FROM session_fact_sources sfs
         JOIN session_facts sf ON sf.id = sfs.session_fact_id
        WHERE sf.content IN (${placeholders})
          AND sfs.extraction_type IN (${kindPlaceholders})`,
    )
    .all(...contents, ...BACKING_TYPES)) as Array<{ content: string; kind: string }>;
  for (const row of rows) {
    const kind = row.kind as BackingType;
    if (!(BACKING_TYPES as readonly string[]).includes(kind)) continue;
    const list = out.get(row.content) ?? [];
    if (!list.includes(kind)) list.push(kind);
    out.set(row.content, list);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Keyword search over unconsolidated facts
// ---------------------------------------------------------------------------

/**
 * Keyword-search facts that have been captured but not yet consolidated.
 *
 * These are knowledge the assistant was told and has not yet integrated. They
 * are deliberately kept apart from integrated facts rather than merged into the
 * same ranking: a session fact has been through none of the pipeline. It is not
 * deduplicated, not reconciled against existing knowledge, may contradict a fact
 * already held, and its domain_hint is a suggestion rather than a routing
 * decision. Presenting it as equal to integrated knowledge would overstate it.
 *
 * Not scoped to the current session. An unconsolidated fact from a session that
 * ended without consolidating is exactly the fact most at risk of being lost —
 * get_session_context cannot see it either, so this is its only route back.
 *
 * Keyword only: FTS5 is the sole signal that means anything before entities are
 * resolved and domains are routed.
 *
 * Any of the query's words may match, ranked: these are the most recent
 * things said, and a caller's extra word must not hide them.
 */
export async function keywordSearchPending(
  db: Db,
  query: KeywordQuery,
  limit?: number,
): Promise<SessionFact[]> {
  const effectiveLimit = limit ?? 20;
  if (query.words.length === 0) return [];

  if (db.dialect === "postgres") {
    // One word has one form; `pgAnyWord` over a single word is that form.
    const any = pgAnyWord("sf.content_tsv", query.words);
    return (await db
      .prepare(
        `SELECT sf.*
         FROM session_facts sf, (SELECT ${any.tsquery} AS q) q
         WHERE sf.content_tsv @@ q.q
           AND sf.consolidation_id IS NULL
         ORDER BY (${any.matched}) DESC, ts_rank(sf.content_tsv, q.q) DESC
         LIMIT ?`,
      )
      .all(...any.params, ...any.params, effectiveLimit)) as unknown as SessionFact[];
  }

  const rows = (await db
    .prepare(
      `SELECT sf.*
       FROM session_facts_fts fts
       JOIN session_facts sf ON sf.rowid = fts.rowid
       WHERE session_facts_fts MATCH ?
         AND sf.consolidation_id IS NULL
       ORDER BY fts.rank
       LIMIT ?`,
    )
    .all(query.any ?? query.every, effectiveLimit)) as unknown as SessionFact[];

  return rows;
}
