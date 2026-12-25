/**
 * Search engine — keyword (every-word and any-word), domain, entity and
 * optional semantic lists merged by RRF, then a temporal multiplier.
 * Temporal ranking uses a rational decay 1/(1 + t/τ). Wixted & Ebbesen (1991)
 * showed forgetting follows a power function at^(-b) — the rational form used
 * here is a computationally convenient approximation (bounded in (0, 1], finite
 * at t=0, avoids the t^(-b) singularity), not the empirically best-fitting
 * curve. Importance rescales the effective time constant.
 */

import { assertAs } from "../intelligence/credence.js";
import { openConflictsFor, type FactConflicts } from "../db/open-conflicts.js";
import { conditionsFor, withCondition } from "../db/fact-checks.js";
import type { Db, SqlParam } from "../db/connection.js";
import type {
  Fact,
  SearchResult,
  SearchResponse,
  PendingFact,
  EpisodeSlice,
} from "../types/data.js";
import {
  keywordSearch as fts5Search,
  keywordSearchAny,
  keywordQuery,
  countFactsByDomain,
  getFactsByDomains,
  getFactsByEntity,
  type FactReadOpts,
} from "../db/facts.js";
import { normaliseDomainName } from "../schemas/domains.js";
import { resolveEntityFamily, getEntitiesForFacts } from "../db/entities.js";
import { keywordSearchPending, getBackingKindsByContent } from "../db/session-facts.js";
import {
  decisionsByFactId,
  lastHeardByFactId,
  recordedInByFactId,
} from "../db/fact-relations.js";
import { vectorSearch, type VectorSearchOpts } from "./vector.js";
import { interlocutorRankMultiplier } from "./interlocutor-rank.js";
import type { InterlocutorConfig } from "../types/config.js";
import { EPISODE_NOTE, EPISODE_REFINEMENT, searchEpisodes } from "./episodes.js";
import type { EmbeddingProvider } from "../embedding/types.js";
import { storableText } from "../db/stored-text.js";

/** The any-word keyword list's name in the rank merge. */
const ANY_WORD_LIST = "fts5_any";

// ---------------------------------------------------------------------------
// A caller's domain
// ---------------------------------------------------------------------------

/**
 * The stored spellings a caller's domain argument names: every spelling facts
 * are filed under that the domain rule (`normaliseDomainName`) makes the same
 * name — so "Preferences", " work life " or an accent typed as two characters
 * name the domain its facts sit under, and a store that holds the name under
 * more than one spelling is read under all of them — plus the argument exactly
 * as sent, so every spelling it matched byte for byte is still read.
 *
 * A blank argument names no domain (the rule would map it to the fallback,
 * which nobody asked for); only its exact spelling is read. An argument with a
 * NUL is not sent to the store: Postgres refuses one in a parameter, and the
 * rule never writes one. Empty when nothing is named.
 */
export async function storedDomainSpellings(
  db: Db,
  raw: string | undefined,
): Promise<string[]> {
  if (!raw) return [];
  const spellings = new Set<string>();
  if (raw.trim() !== "") {
    const name = normaliseDomainName(raw);
    for (const { domain } of await countFactsByDomain(db)) {
      if (typeof domain === "string" && normaliseDomainName(domain) === name) spellings.add(domain);
    }
  }
  if (!raw.includes("\u0000")) spellings.add(raw);
  return [...spellings];
}

// ---------------------------------------------------------------------------
// Structured search
// ---------------------------------------------------------------------------

export interface StructuredFilters {
  domain?: string;
  subdomain?: string;
  entity_id?: string;
  status?: string;
  is_latest?: boolean;
  limit?: number;
  /**
   * ISO 8601 instant. When set, return facts the system believed at that
   * instant rather than what is currently true. Already parsed.
   */
  asOfSystemTime?: string;
}

/**
 * Query facts via structured filters — domain, subdomain, entity, status.
 * Defaults to active + is_latest = true.
 */
export async function structuredSearch(
  db: Db,
  filters: StructuredFilters,
): Promise<Fact[]> {
  const limit = filters.limit ?? 20;

  const readOpts: FactReadOpts | undefined = filters.asOfSystemTime
    ? { asOfSystemTime: filters.asOfSystemTime }
    : undefined;

  // Entity-based path
  if (filters.entity_id) {
    const facts = await getFactsByEntity(db, filters.entity_id, readOpts);
    // getFactsByEntity already applies currency; apply limit
    return facts.slice(0, limit);
  }

  // Domain-based path. A domain that names nothing stored returns nothing,
  // never the unfiltered fallback below.
  if (filters.domain) {
    const facts = await getFactsByDomains(
      db,
      await storedDomainSpellings(db, filters.domain),
      filters.subdomain,
      readOpts,
    );
    return facts.slice(0, limit);
  }

  // Fallback: query facts table directly with provided filters
  const conditions: string[] = [];
  const params: SqlParam[] = [];

  if (filters.asOfSystemTime) {
    conditions.push(
      "created_at <= ? AND (system_retired_at IS NULL OR system_retired_at > ?)",
    );
    params.push(filters.asOfSystemTime, filters.asOfSystemTime);
  } else {
    const status = filters.status ?? "active";
    conditions.push("status = ?");
    params.push(status);

    const isLatest = filters.is_latest ?? true;
    conditions.push("is_latest = ?");
    params.push(isLatest ? 1 : 0);

    // Defence-in-depth: exclude facts whose validity window has closed,
    // matching getFactsByDomain/getFactsByEntity/keywordSearch in facts.ts.
    conditions.push("(valid_until IS NULL OR valid_until > datetime('now'))");
  }

  // Only apply subdomain filter when domain is also specified — subdomains
  // are not globally unique ("beverages" in preferences vs medical).
  if (filters.subdomain && filters.domain) {
    conditions.push("subdomain = ?");
    params.push(filters.subdomain);
  }

  const sql = `SELECT * FROM facts WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC LIMIT ?`;
  params.push(limit);

  const rows = (await db.prepare(sql).all(...params)) as Array<
    Omit<Fact, "is_latest"> & { is_latest: number | boolean }
  >;

  return rows.map((row) => ({
    ...row,
    is_latest: row.is_latest === 1 || row.is_latest === true,
  }));
}

// ---------------------------------------------------------------------------
// RRF merge
// ---------------------------------------------------------------------------

const RRF_K = 60;

interface RankedFact {
  fact: Fact;
  rrfScore: number;
  /** Track which search paths contributed to this result. */
  paths: Set<string>;
}

/**
 * Merge multiple ranked lists via Reciprocal Rank Fusion.
 * score = sum(1 / (k + rank_i)) for each path that returns the fact.
 */
function rrfMerge(
  lists: Array<{ name: string; facts: Fact[] }>,
): Map<string, RankedFact> {
  const merged = new Map<string, RankedFact>();

  for (const list of lists) {
    for (let rank = 0; rank < list.facts.length; rank++) {
      const fact = list.facts[rank];
      const contribution = 1 / (RRF_K + rank);

      const existing = merged.get(fact.id);
      if (existing) {
        existing.rrfScore += contribution;
        existing.paths.add(list.name);
      } else {
        merged.set(fact.id, {
          fact,
          rrfScore: contribution,
          paths: new Set([list.name]),
        });
      }
    }
  }

  return merged;
}

// ---------------------------------------------------------------------------
// Temporal ranking
// ---------------------------------------------------------------------------

/**
 * Compute temporal decay score. Facts said or confirmed more recently score
 * higher, modulated by importance — important facts decay more slowly.
 *
 *   temporal_score = 1 / (1 + days_since / (30 * importance))
 *
 * The clock runs from the last time the fact was said or confirmed: when it
 * was said (`said_at`), or the day it was recorded where that is unknown,
 * or `lastHeard` when it was said again or confirmed since. It does not run
 * from `valid_from`. When a thing became true is not how stale
 * the knowledge is: a date of birth said today is fresh.
 */
export function temporalScore(fact: Fact, lastHeard?: string): number {
  const recordedMs = new Date(fact.created_at).getTime();
  // Said time when known, and never later than the record: a wrong clock on
  // the machine that wrote a transcript cannot buy freshness.
  const saidMs = fact.said_at ? new Date(fact.said_at).getTime() : NaN;
  const firstMs = Number.isNaN(saidMs) ? recordedMs : Math.min(saidMs, recordedMs);
  const heardMs = lastHeard === undefined ? NaN : new Date(lastHeard).getTime();
  const anchorMs = Number.isNaN(heardMs) ? firstMs : Math.max(firstMs, heardMs);
  const nowMs = Date.now();
  const daysSince = Math.max(0, (nowMs - anchorMs) / (1000 * 60 * 60 * 24));
  // Floor at 0.1: importance=0 gives τ=0 → instant decay (score=0), meaning the
  // fact fully vanishes from temporal ranking. The floor ensures even low-importance
  // facts retain a ~3-day effective half-life rather than becoming invisible.
  const importance = Math.max(fact.importance, 0.1);
  return 1 / (1 + daysSince / (30 * importance));
}

// ---------------------------------------------------------------------------
// Retrieval quality heuristics
// ---------------------------------------------------------------------------

/**
 * Said when no fact has every word of the query and none was found by
 * meaning: the results are facts that share only some of the words. Such a
 * result may be the answer or only a neighbour of it.
 */
export const PARTIAL_MATCH_REFINEMENT =
  "No fact contains every word of the query; `results` holds facts with some of them. That is usual when a question is phrased in full, so a result that answers the question is still the answer. One that only shares a word with it is not: if none answers it, treat it as not known here, or search again with fewer, more distinctive words.";

/** `result_confidence` never exceeds this when the match is partial. */
export const PARTIAL_MATCH_CONFIDENCE = 0.5;

interface RetrievalQualitySignals {
  coverage_estimate: number;
  result_confidence: number;
  suggested_refinement: string | null;
}

/** Compute retrieval quality signals from a scored result set.
 *  @precondition results must be sorted by score descending (results[0] is the
 *  top hit). The caller (hybridSearch) is responsible for sorting.
 *  @param partial no fact has every word of the query, and none was found
 *  by meaning; the results share only some of its words. Confidence is
 *  capped and the refinement says so. */
export function computeRetrievalQuality(
  results: Array<{ score: number }>,
  limit: number,
  partial = false,
): RetrievalQualitySignals {
  if (results.length === 0) {
    return {
      coverage_estimate: 0,
      result_confidence: 0,
      suggested_refinement: "Nothing matched: no fact contains any of these words. Try other words for the same thing.",
    };
  }

  // Coverage: truncated result set = 0.5, otherwise 0.7.
  // The results.length === 0 case is handled by the early return above.
  const coverage_estimate = results.length >= limit ? 0.5 : 0.7;

  // Confidence: based on result count and top-vs-runner-up gap
  // (not top-vs-average, which penalises uniformly-high-quality result sets).
  let result_confidence: number;
  if (results.length === 1) {
    // Single definitive match — moderate-to-high confidence
    result_confidence = 0.7;
  } else {
    const scores = results.map((r) => r.score);
    const topScore = scores[0];
    const runnerUp = scores[1];
    // How much better is the winner than the closest competitor?
    const topGap = topScore > 0 ? (topScore - runnerUp) / topScore : 0;

    if (topGap > 0.5) {
      // Clear winner — high confidence in ranking
      result_confidence = 0.9;
    } else if (topGap > 0.2) {
      // Moderate lead over runner-up
      result_confidence = 0.7;
    } else {
      // Top and runner-up are close — multiple valid candidates
      result_confidence = 0.5;
    }
  }
  if (partial) result_confidence = Math.min(result_confidence, PARTIAL_MATCH_CONFIDENCE);
  result_confidence = Math.round(result_confidence * 100) / 100;

  const suggested_refinement = partial
    ? PARTIAL_MATCH_REFINEMENT
    : result_confidence <= 0.5
      ? "Several facts match about equally well. Add a distinctive word the fact itself would contain, or name a domain to prioritise."
      : null;

  return { coverage_estimate, result_confidence, suggested_refinement };
}

// ---------------------------------------------------------------------------
// Semantic entry point
// ---------------------------------------------------------------------------

/**
 * Search with semantic recall when a provider is configured, keyword-only when
 * not.
 *
 * Every other recall path is a local index read; only this one is a network or
 * subprocess call, and it is optional. Callers that have not enabled it should
 * not pay for an embedding, and the tool and CLI should not each grow their own
 * copy of "embed the query, then search".
 *
 * **A failed embedding degrades to keyword search rather than failing the
 * search.** Retrieval is a read path: returning fewer results is recoverable,
 * returning an error to an assistant mid-answer is not. The failure is silent
 * here by design — `facthouse init` is where a broken provider is reported,
 * because that is a moment someone is watching.
 */
export async function searchWithProvider(
  db: Db,
  given: string,
  provider: EmbeddingProvider | null,
  opts?: HybridSearchOpts & { tuning?: VectorSearchOpts },
): Promise<SearchResponse> {
  // Matched (and embedded) as stored text is stored: no NUL (stored-text.ts).
  const query = storableText(given);
  if (!provider) return await hybridSearch(db, query, opts);

  try {
    // Embedded as a query, not a document. Retrieval models are trained
    // asymmetrically; using the wrong side degrades every result and raises
    // nothing.
    const r = await provider.embed([query], "query");
    if (r.vectors.length !== 1 || !r.dimensions) return await hybridSearch(db, query, opts);
    return await hybridSearch(db, query, {
      ...opts,
      semantic: {
        vector: r.vectors[0],
        model: r.model,
        dimensions: r.dimensions,
        // The store's setting wins; the provider's measured value is the
        // fallback. Resolved here because this is the only place that knows
        // both — `vectorSearch` sees a number, not a model.
        tuning: {
          ...opts?.tuning,
          minSimilarity: opts?.tuning?.minSimilarity ?? provider.defaultMinSimilarity,
        },
      },
    });
  } catch {
    return await hybridSearch(db, query, opts);
  }
}

// ---------------------------------------------------------------------------
// Hybrid search
// ---------------------------------------------------------------------------

export interface HybridSearchOpts {
  domain?: string;
  limit?: number;
  /**
   * Match only facts that contain every word of the query. For a caller
   * whose query is a name, not a question: half of a name is another thing.
   */
  everyWordOnly?: boolean;
  /**
   * ISO 8601 instant. When set, search facts the system believed at that
   * instant rather than what is currently true. Already parsed.
   */
  asOfSystemTime?: string;
  /**
   * Pre-computed embedding of the query, plus the model and dimension it came
   * from. Omit for keyword-only search — the shipped default.
   *
   * Passed in rather than computed here because embedding is a network or
   * subprocess call. `hybridSearch` ranks from a vector it is given;
   * `searchWithProvider` is the single place that embeds then searches.
   */
  semantic?: {
    vector: Float32Array;
    model: string;
    dimensions: number;
    /**
     * How much of the ranked list survives. Omit for the defaults — see
     * `embedding.min_similarity_ratio` and `embedding.min_similarity`.
     */
    tuning?: VectorSearchOpts;
  };
  /**
   * Optional ranking priors by speaker role or name. Omit for no change.
   */
  interlocutor?: InterlocutorConfig;
}

/**
 * Hybrid search: FTS5 keyword + structured domain, merged via RRF with
 * temporal decay boosting.
 *
 * Steps:
 * 1. Keyword search, twice: facts with every word, and facts with any word
 * 2. Structured domain search (if a domain is given), entity and semantic lists
 * 3. RRF merge
 * 4. Temporal decay boost
 * 5. Sort by final score, take top limit (the domain ranks, never gates)
 * 6. Compute retrieval quality signals
 *
 * A domain widens recall and biases ranking — its facts join the merge, so one
 * the keyword path missed can still surface, and a fact in both paths outranks
 * a fact in one. It does NOT filter: a strong match outside the domain still
 * appears, because domain labels are approximate and a gate on one would hide a
 * fact filed under a synonym.
 */
export async function hybridSearch(
  db: Db,
  given: string,
  opts?: HybridSearchOpts,
): Promise<SearchResponse> {
  // Matched as stored text is stored: no NUL (stored-text.ts). FTS5 stops at
  // one ("unterminated string") and Postgres refuses it.
  const query = storableText(given);
  const limit = opts?.limit ?? 20;
  const domain = opts?.domain;
  const asOf = opts?.asOfSystemTime;
  const readOpts: FactReadOpts | undefined = asOf
    ? { asOfSystemTime: asOf }
    : undefined;

  // How many candidates each recall path contributes to the merge, before the
  // final cut to `limit`.
  //
  // This must exceed `limit`. A fact only earns a path's RRF credit if it
  // appears in THAT path's results, so fetching exactly `limit` per path starves
  // the merge: an in-domain fact that misses the keyword top-`limit` loses its
  // second list and ranks as though it were out of domain — the domain signal
  // silently stops working at small limits. Measured before this existed: with
  // limit=3 over 8 matching facts, an out-of-domain fact outranked an in-domain
  // one; the same query at limit=8 ordered correctly.
  //
  // Over-fetching is cheap here (tens of rows from a local SQLite index) and is
  // standard for rank-fusion retrieval: merge from a wide pool, then cut.
  const candidatePool = Math.max(limit * 5, 50);

  // 1. Keyword search, in two forms from one builder (which also keeps the
  //    caller's text out of the query syntax).
  //
  //    Every word: precise, and empty as soon as the caller adds a word the
  //    fact lacks. Any word: finds the fact anyway. Both join the merge, so a
  //    fact matching every word sits in two lists and outranks one matching
  //    some, by the same mechanism that makes a named domain a ranking signal.
  const keywords = keywordQuery(query);
  const sanitised = keywords.every;
  const ftsResults = sanitised
    ? await fts5Search(db, sanitised, candidatePool, readOpts)
    : [];
  const ftsFacts = ftsResults.map((r) => r.fact);
  // A fact with every word has, by definition, more of the words than any
  // other, so those lead the any-word list. Put there explicitly: the
  // any-word search is cut at the pool size, and in a store crowded with
  // partial matches a full match can fall outside it.
  const anyWordFacts: Fact[] = [];
  if (opts?.everyWordOnly !== true) {
    const anyWord = await keywordSearchAny(db, keywords, candidatePool, readOpts);
    if (anyWord.length > 0) {
      const leading = new Set(ftsFacts.map((f) => f.id));
      anyWordFacts.push(...ftsFacts, ...anyWord.map((r) => r.fact).filter((f) => !leading.has(f.id)));
    }
  }

  // 2. Structured domain path (if a domain was named). This is what makes the
  //    domain a ranking signal: its facts join the merge, so a fact in both this
  //    list and the keyword list outranks a fact in only one.
  const searchLists: Array<{ name: string; facts: Fact[] }> = [
    { name: "fts5", facts: ftsFacts },
  ];
  if (anyWordFacts.length > 0) searchLists.push({ name: ANY_WORD_LIST, facts: anyWordFacts });

  const spellings = await storedDomainSpellings(db, domain);
  if (spellings.length > 0) {
    // One read across every spelling of the name, newest first, so the cut
    // below keeps the newest facts whichever spelling they are filed under.
    const domainFacts = (await getFactsByDomains(db, spellings, undefined, readOpts)).slice(
      0,
      candidatePool,
    );
    searchLists.push({ name: "domain", facts: domainFacts });
  }

  // 3. Structured entity path: if the query mentions a known entity,
  // add facts linked to that family as an RRF signal.
  // No uppercase filter — stored canonical is lower(trim(name)), and
  // resolveEntityFamily also folds hyphen/underscore/punctuation so
  // lowercase queries ("who's alex?") and `stg-orders` match too.
  // Short terms dropped to avoid noisy lookups on pronouns/articles;
  // first 5 terms cap work for pathological long queries.
  const terms = query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 3)
    .slice(0, 5);
  const entityFacts: Fact[] = [];
  const seenEntityFactIds = new Set<string>();
  for (const term of terms) {
    const family = await resolveEntityFamily(db, term);
    for (const entity of family) {
      for (const fact of await getFactsByEntity(db, entity.id, readOpts)) {
        if (!seenEntityFactIds.has(fact.id)) {
          seenEntityFactIds.add(fact.id);
          entityFacts.push(fact);
        }
      }
    }
  }
  if (entityFacts.length > 0) {
    searchLists.push({ name: "entity", facts: entityFacts.slice(0, candidatePool) });
  }

  // 3b. Semantic path — cosine over stored vectors (exact scan, or HNSW
  // when the working set is large).
  //
  // Ranks, never gates: a fact with no embedding is not excluded from search,
  // it simply earns no credit from this list. That matters most while a store
  // is partially embedded, which every store is immediately after semantic
  // search is switched on.
  //
  // Note what RRF does with this signal. A fact ranked first here but absent
  // from every other list scores 1/60; a fact ranked first in keyword *and*
  // second here scores 1/60 + 1/61. Corroboration across signals wins, which is
  // the intended behaviour — and it means semantic search moves results most
  // where keyword returns nothing at all, which is exactly the case it exists
  // for.
  if (opts?.semantic) {
    const { vector, model, dimensions, tuning } = opts.semantic;
    const semanticFacts = await vectorSearch(
      db,
      vector,
      model,
      dimensions,
      candidatePool,
      tuning,
      asOf,
    );
    if (semanticFacts.length > 0) {
      searchLists.push({ name: "semantic", facts: semanticFacts });
    }
  }

  // No fact has every word of the query: what comes back shares only some of
  // the caller's words, and is reported as a partial match. That holds
  // whatever a named domain lists (its facts by recency, whatever the query
  // says) and whatever one word of the query names in the entity graph (facts
  // about "Robin" are not an answer to "Robin phone number"). A match on
  // meaning is the exception: it is found without the words, so when the
  // semantic list has anything the result is not called partial.
  const partialOnly =
    ftsFacts.length === 0 &&
    anyWordFacts.length > 0 &&
    !searchLists.some((list) => list.name === "semantic" && list.facts.length > 0);

  // 4. RRF merge
  const merged = rrfMerge(searchLists);

  // 5. Apply temporal ranking boost
  const scored: Array<{ fact: Fact; score: number }> = [];
  const lastHeard = await lastHeardByFactId(
    db,
    [...merged.values()].map((ranked) => ranked.fact.id),
    asOf,
  );
  for (const ranked of merged.values()) {
    const tScore = temporalScore(ranked.fact, lastHeard.get(ranked.fact.id));
    const prior = interlocutorRankMultiplier(ranked.fact, opts?.interlocutor);
    const finalScore = ranked.rrfScore * (1 + 0.3 * tScore) * prior;
    scored.push({ fact: ranked.fact, score: finalScore });
  }

  // 6. Sort by final score descending, take top limit.
  //
  // A domain deliberately does NOT filter here. It joins the RRF merge as its
  // own list (step 2), which is already what makes it a ranking signal: a fact
  // that both matches the query and sits in the domain appears in two lists and
  // outranks everything; an out-of-domain keyword match appears in one and
  // ranks below it, but still surfaces.
  //
  // That degradation is the point. Domain labels are assigned by a stochastic
  // classifier at consolidation and would have to be matched exactly here, by a
  // different process — a cue/encoding mismatch. A classifier may answer
  // "health" one run and "medical" the next, so an equality gate turns a label
  // that drifted into an empty result set, silently, with no way for the caller
  // to tell "nothing is known" from "it was filed under a synonym". Ranking
  // degrades where a gate fails absolutely.
  //
  // An earlier revision did filter, to honour a tool description that promised
  // "filter to a specific domain". The description was the thing that was wrong.
  // See docs/design/data-model.md § Domains.
  //
  // (upstream DAL queries already apply current-state or as-of-system-time)
  scored.sort((a, b) => b.score - a.score);
  const topResults = scored.slice(0, limit);

  // 7. Build SearchResult objects.
  // access_count column exists in the schema for future ranking boosts but is
  // not incremented here — writing 20 UPDATEs per search for a field the ranker
  // doesn't read is unjustified write amplification. Add the increment back
  // when access_count is wired into the ranker.
  // Entities are attached here rather than left to the caller. The field was
  // hardcoded empty on the reasoning that the tool layer would enrich if it
  // needed to — and no caller ever did, so every consumer of a search result,
  // the CLI renderer and `search_knowledge` alike, saw a fact stripped of the
  // graph it belongs to. An entity graph nothing surfaces is not a feature.
  //
  // One batched query for the whole page, keyed by fact, rather than a lookup
  // per result.
  const entitiesByFact = await getEntitiesForFacts(db, topResults.map(({ fact }) => fact.id));
  const backingByContent = await getBackingKindsByContent(
    db,
    topResults.map(({ fact }) => fact.content),
  );
  // After ranking. These fields describe a result; they do not choose it.
  const pageFacts = topResults.map(({ fact }) => fact);
  const recordedByFact = await recordedInByFactId(db, pageFacts);
  const decisionsByFact = await decisionsByFactId(
    db,
    pageFacts.map((fact) => fact.id),
  );

  // A reconstruction of a past instant is not asked about today's conflicts.
  const conflictsByFact = asOf
    ? new Map<string, FactConflicts>()
    : await openConflictsFor(
        db,
        pageFacts.map((fact) => fact.id),
      );

  // A condition the user had stated by that instant is still shown: the
  // fact's score reflects their answer, so the answer's terms go with it.
  // The stored content is what keys every lookup above; the condition is
  // rendered into what is returned.
  const conditionByFact = await conditionsFor(
    db,
    pageFacts.map((fact) => fact.id),
    asOf,
  );

  const results: SearchResult[] = topResults.map(({ fact, score }) => {
    const backing = backingByContent.get(fact.content);
    const relations = decisionsByFact.get(fact.id) ?? [];
    const conflict = conflictsByFact.get(fact.id);
    const when = conditionByFact.get(fact.id);
    return {
      fact: when ? { ...fact, content: withCondition(fact.content, when) } : fact,
      ...(when ? { applies_when: when } : {}),
      score: Math.round(score * 10000) / 10000,
      assert_as: assertAs(fact.confidence, conflict?.floor ?? false),
      ...(conflict ? { conflict_with: conflict.with } : {}),
      entities: entitiesByFact.get(fact.id) ?? [],
      source: null,
      ...(backing && backing.length > 0 ? { backing } : {}),
      recorded_in: recordedByFact.get(fact.id) ?? null,
      ...(relations.length > 0 ? { relations } : {}),
    };
  });

  // 8. Unconsolidated facts.
  //
  // capture_fact writes to session_facts; only integrated facts reach the `facts`
  // table above. Without this a fact the assistant was told a minute ago is
  // unfindable until consolidation runs — by default after ten events or at
  // session end — so "I just told you that" silently failed.
  //
  // Returned separately rather than merged into `results`: a pending fact has
  // been through none of the pipeline, so it is neither deduplicated against
  // what is already known nor reconciled with a fact it may contradict. It is
  // real knowledge and must be findable; it is not yet knowledge of the same
  // standing.
  // As-of system time asks what K believed at T. Pending (I) and episodes (D)
  // are the current staging and raw log, not a reconstruction of that instant.
  const pending: PendingFact[] = asOf
    ? []
    : (
        sanitised ? await keywordSearchPending(db, keywords, limit) : []
      ).map((sf) => ({
        id: sf.id,
        content: sf.content,
        source_origin: sf.source_origin,
        domain_hint: sf.domain_hint,
        confidence: sf.confidence,
        created_at: sf.created_at,
        session_id: sf.session_id,
      }));

  // 9. Compute retrieval quality signals.
  // Deliberately computed from integrated results only: these signals describe
  // how well the knowledge base answered, and a pending fact has not been
  // integrated into it yet. Counting it would report coverage the store does
  // not actually have.
  const quality = computeRetrievalQuality(
    topResults.map(({ score }) => ({ score })),
    limit,
    partialOnly,
  );

  // D only when K has no real match. An always-on search of raw lines would
  // be a second retrieval product; a copied line that never integrated is the
  // named gap. With no results at all, any raw line sharing a word is shown.
  // Beside partial matches, which most full-sentence questions produce, a raw
  // line is shown only when it holds every word of the query: the gap the
  // partial facts did not fill, without a window on nearly every search.
  let episodes: EpisodeSlice[] = [];
  if (
    !asOf &&
    opts?.everyWordOnly !== true &&
    (results.length === 0 || partialOnly) &&
    sanitised
  ) {
    episodes = await searchEpisodes(db, keywords, results.length > 0);
    if (episodes.length > 0) {
      quality.suggested_refinement = partialOnly
        ? `${PARTIAL_MATCH_REFINEMENT} ${EPISODE_NOTE}`
        : EPISODE_REFINEMENT;
    }
  }

  return {
    results,
    pending,
    episodes,
    ...quality,
  };
}
