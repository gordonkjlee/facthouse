/**
 * Knowledge base statistics.
 *
 * Shared by the `get_stats` MCP tool and the `facthouse stats` CLI so the two
 * can never disagree about what the store contains.
 */

import { DEFAULT_READ_SCOPE, type ReadScope } from "../intelligence/read-scope.js";
import { countCopySkips } from "./copy-skips.js";
import { getSchemaVersion } from "./schema.js";
import { packageVersion } from "../package-version.js";
import { composeBriefing, DEFAULT_BRIEFING_TOKENS, estimateTokens } from "../tools/briefing.js";
import { INTEGRATE_BATCH_FACTS } from "../intelligence/steps.js";
import { checkCounts } from "./fact-checks.js";
import { openConflictCount } from "./open-conflicts.js";
import type { Db } from "./connection.js";
import { prunableEvents } from "./prune.js";
import { diskBudgetUsage, getBoundDiskBudget, keepPerSessionOf, storeBytes } from "./disk-budget.js";
import { extractWatermark, unexaminedEventCount } from "./extract-watermarks.js";
import { quarantineCounts } from "./extract-quarantine.js";
import { countPendingFacts } from "./session-facts.js";
import {
  backlogEstimateHours,
  extractFailing,
  readExtractBacklog,
  readExtractLastRun,
} from "./extract-health.js";
import { skippedByChoice } from "./extract-skips.js";

import { currencyClause } from "./facts.js";
import { listIntelligenceRuns, listIntelligenceRunsSince } from "./intelligence-runs.js";
import type { SemanticIntent } from "../embedding/provider.js";
import {
  rollupRuns,
  type IntelligenceSpendStats,
} from "../intelligence/usage.js";
import {
  evaluateTokenBudget,
  getBoundTokenBudget,
  loadRunsForBudget,
  type TokenBudgetReport,
} from "../intelligence/token-budget.js";

export interface KnowledgeStats {
  facts: {
    /** Currently-true facts: active, latest, and within their validity window. */
    active_latest: number;
    /** Every fact ever recorded, including superseded ones (history is kept). */
    total: number;
    /** Facts the user said were wrong (check_fact denied). Present only when any. */
    rejected?: number;
  };
  /**
   * What the user said when a client checked facts with them (latest answer
   * per fact), and supersessions recorded as corrections (the old statement
   * was wrong). Labels only; nothing is learned from them yet. Present only
   * when any exist.
   */
  checks?: { confirmed: number; denied: number; corrections: number };
  /**
   * Pairs of current facts the store holds side by side without knowing
   * which applies, waiting for the user's answer. Present only when any.
   */
  open_conflicts?: number;
  /**
   * The session-start briefing: its approximate size (characters / 4) against
   * `briefing.max_tokens` (0 = off), and how many facts it shows (key facts
   * first, by importance) of the current facts stored.
   */
  /** Integrate settings in force: waiting facts claimed per batch (`integrate.batch_facts`). */
  integrate?: { batch_facts: number };
  briefing?: {
    max_tokens: number;
    tokens_estimate: number;
    facts_shown: number;
    facts_total: number;
  };
  entities: number;
  domains: number;
  consolidations: number;
  domain_distribution: Array<{ domain: string; count: number }>;
  /**
   * Semantic-search coverage, one entry per model+dimension pair the store
   * holds vectors for. Empty when semantic search has never run.
   *
   * Grouped by model rather than counted against the configured one, because
   * the two disagreements worth seeing are both invisible otherwise: partial
   * coverage (a provider that failed mid-run, or a store consolidated before
   * embeddings were switched on), and vectors left behind by a model the store
   * no longer uses. Comparing `count` against `facts.active_latest` gives the
   * first; a pair that isn't the configured one gives the second.
   */
  embeddings: Array<{ model: string; dimensions: number; count: number }>;
  /**
   * What this process would search with, plus how many current facts already
   * have a vector for that pair. Omitted when the embedding factory would
   * return null (keyword-only, kill-switch, missing key).
   *
   * `stored` is a fact count (sum of matching `embeddings[].count`), not a
   * group count. Leftover groups stay in `embeddings` and are not `stored`.
   */
  semantic?: SemanticIntent & { stored: number };
  /**
   * The raw event layer beneath the facts.
   *
   * Reported because it is invisible everywhere else and routinely dwarfs
   * everything above it: a store in daily use was measured at 47,000 events and
   * 493 MB against 21 integrated facts, almost all of it logged tool output. The
   * facts were healthy, so no other number in this object hinted at it. See
   * `facthouse prune`.
   */
  events: {
    count: number;
    bytes: number;
    /** Unreachable D the existing prune rule would remove. Always computed. */
    reclaimable: { events: number; bytes: number };
  };
  /**
   * Conversations the copy step skipped as automated runs (one-off
   * `claude -p` / Agent SDK sessions). Present only when there are any.
   */
  copy?: { automated_runs_skipped: number };
  /**
   * Main store size (SQLite pages, or Postgres database size) and the
   * optional disk budget. Omitted fields mean unknown or unset.
   */
  store?: {
    bytes?: number;
    budget_bytes?: number;
    /**
     * The disk budget's limits now, when one is set: new lines stop at
     * `budget_bytes`, reading and new facts at `ceiling_bytes` (the budget plus
     * `reserve_bytes`). Postgres: reserve, ceiling and room are null and facts
     * are never refused.
     */
    limit?: {
      budget_bytes: number;
      used_bytes: number | null;
      reserve_bytes: number | null;
      ceiling_bytes: number | null;
      room_bytes: number | null;
      lines_refused: boolean;
      facts_refused: boolean;
    };
  };
  /**
   * The answering engine's version and the store's format number
   * (`PRAGMA user_version`; Postgres: the newest applied migration).
   * `min_write_schema` is present only when the store records the oldest
   * format allowed to change it.
   */
  engine?: { version: string | null; store_schema: number; min_write_schema?: number };
  /**
   * How far D→I has read. `watermark` is the global through (MIN of
   * unexamined sequences). `unextracted_events` is the count of events not
   * covered by `extract_watermarks`, not `max(sequence) − watermark` — that
   * subtraction treats a neighbour’s high mark as a drained backlog.
   */
  extract: {
    watermark: number;
    unextracted_events: number;
    /** What extract reads of tool lines, from config (`extraction.read`). Always set by getStats. */
    read?: ReadScope;
    /**
     * Present only when a chunk is quarantined: it failed in two consecutive
     * runs that otherwise reached the provider, so extract skipped it and its
     * conversation carried on. `lines` are kept in D, not pruned.
     */
    quarantined?: { chunks: number; lines: number };
    /**
     * Present only when the person chose to skip older history (init's `7d`
     * / `30d`, `consolidate --since`): lines kept in the store, never read,
     * and the latest cut-off they were skipped by (every one was said before
     * it). Not counted in `unextracted_events`.
     */
    skipped_by_choice?: { lines: number; before: string };
    /**
     * Present only while lines wait. `waiting` is live; `oldest_waiting_at`
     * (the oldest waiting line's said time) is as of `as_of`, when an extract
     * run last finished or a history window was last chosen, and null when
     * not measured yet. `estimate_hours` is the time to read the waiting
     * lines at the last run's pace, null without a basis.
     */
    backlog?: {
      waiting: number;
      oldest_waiting_at: string | null;
      as_of: string | null;
      estimate_hours: number | null;
      basis: "last run";
    };
    /**
     * Present only while extract has failed in `EXTRACT_FAILING_RUNS` or more
     * runs in a row (a provider stop, or calls with no clean read). One clean
     * run clears it. `kind` is the stop's kind, or `chunks`.
     */
    failing?: {
      since: string;
      runs: number;
      kind: string;
      detail: string;
      switched_to: "cli" | null;
    };
  };
  /** session_facts not yet claimed by a integrate (`consolidation_id` is null). */
  pending_facts: number;
  /**
   * Billed intelligence: 24h and all-time roll-ups plus the last N runs.
   * Embeddings are not this number. Token keys are omitted when the provider
   * did not report them.
   */
  intelligence: IntelligenceSpendStats;
  /** Remaining token budget when `intelligence.token_budget` is set. */
  token_budget?: TokenBudgetReport;
  /**
   * CLI-only: whether a scheduler is bound for this data dir. MCP `get_stats`
   * omits it — the process answering the tool *is* the listener.
   */
  listener?: boolean;
  /**
   * Lines `record` held on disk because this store could not be changed when
   * the hook ran; the next Facthouse that can change it inserts them. Present
   * only when any (CLI only: it is a folder beside the store).
   */
  held_events?: { files: number; bytes: number; setAside: number };
}

/** Currently-true facts. One definition: `currencyClause` in facts.ts. */
const current = (alias = "") => currencyClause(alias).sql;
const CURRENT = current();

async function count(db: Db, sql: string): Promise<number> {
  const row = (await db.prepare(sql).get()) as { count: number } | undefined;
  return row?.count ?? 0;
}

/** `facts.rejected`, only when the user has rejected any. */
async function rejectedField(db: Db): Promise<{ rejected?: number }> {
  const n = await count(db, `SELECT COUNT(*) as count FROM facts WHERE status = 'rejected'`);
  return n > 0 ? { rejected: n } : {};
}

/** `checks`, only when the user has checked a fact or a correction was recorded. */
async function checksField(
  db: Db,
): Promise<{ checks?: { confirmed: number; denied: number; corrections: number } }> {
  const c = await checkCounts(db);
  return c.confirmed + c.denied + c.corrections > 0 ? { checks: c } : {};
}

/** `open_conflicts`, only when a pair is waiting for an answer. */
async function openConflictsField(db: Db): Promise<{ open_conflicts?: number }> {
  const n = await openConflictCount(db);
  return n > 0 ? { open_conflicts: n } : {};
}

/** `extract.quarantined`, only when something is held. */
async function quarantineField(
  db: Db,
): Promise<{ quarantined?: { chunks: number; lines: number } }> {
  const held = await quarantineCounts(db);
  return held.chunks > 0 ? { quarantined: held } : {};
}

/** `extract.failing`, only while extract keeps failing. */
async function failingField(db: Db): Promise<{ failing?: NonNullable<KnowledgeStats["extract"]["failing"]> }> {
  const h = await extractFailing(db);
  if (!h) return {};
  return {
    failing: { since: h.since, runs: h.runs, kind: h.kind, detail: h.detail, switched_to: h.switched_to },
  };
}

async function copyField(db: Db): Promise<{ copy?: { automated_runs_skipped: number } }> {
  const n = await countCopySkips(db);
  return n > 0 ? { copy: { automated_runs_skipped: n } } : {};
}

/** Options for {@link getStats}: what config says, which the store cannot. */
export interface StatsOptions {
  /** What extract reads of tool lines (`extraction.read`). */
  readScope?: ReadScope;
  /** The model extract uses now (`stageModelLabel(intel, "extract")`), for the estimate. */
  extractModel?: string;
  /** Waiting facts per integrate batch in force (`integrate.batch_facts`). */
  integrateBatchFacts?: number;
}

/** `extract.skipped_by_choice` and `extract.backlog`. The count is live; the date is the cache's. */
async function backlogFields(
  db: Db,
  waiting: number,
  extractModel: string | undefined,
): Promise<Pick<KnowledgeStats["extract"], "skipped_by_choice" | "backlog">> {
  const skipped = await skippedByChoice(db);
  const out: Pick<KnowledgeStats["extract"], "skipped_by_choice" | "backlog"> = skipped
    ? { skipped_by_choice: skipped }
    : {};
  if (waiting > 0) {
    const cache = await readExtractBacklog(db);
    out.backlog = {
      waiting,
      oldest_waiting_at: cache?.oldest_waiting_at ?? null,
      as_of: cache?.at ?? null,
      estimate_hours: backlogEstimateHours(waiting, await readExtractLastRun(db), extractModel),
      basis: "last run",
    };
  }
  return out;
}

/** Snapshot of what the knowledge base currently holds. */
export async function getStats(
  db: Db,
  intent?: SemanticIntent | null,
  briefingTokens: number = DEFAULT_BRIEFING_TOKENS,
  opts: StatsOptions = {},
): Promise<KnowledgeStats> {
  const readScope = opts.readScope ?? DEFAULT_READ_SCOPE;
  const waiting = await unexaminedEventCount(db);
  const domainDistribution = (await db
    .prepare(
      `SELECT domain, COUNT(*) as count FROM facts
       WHERE ${CURRENT}
       GROUP BY domain
       ORDER BY count DESC
       LIMIT 50`,
    )
    .all()) as Array<{ domain: string; count: number }>;

  const embeddingCoverage = (await db
    .prepare(
      `SELECT e.model AS model, e.dimensions AS dimensions, COUNT(*) AS count
         FROM fact_embeddings e
         JOIN facts f ON f.id = e.fact_id
        WHERE ${current("f")}
        GROUP BY e.model, e.dimensions
        ORDER BY count DESC`,
    )
    .all()) as Array<{ model: string; dimensions: number; count: number }>;

  const eventVolume = (await db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(COALESCE(content, ''))), 0) AS bytes
         FROM session_events`,
    )
    .get()) as { count: number; bytes: number };

  const reclaimable = await prunableEvents(db, keepPerSessionOf(db));
  const bytes = await storeBytes(db);
  const budgetBytes = getBoundDiskBudget(db)?.bytes;
  const usage = await diskBudgetUsage(db);
  const store =
    bytes != null || budgetBytes != null
      ? {
          ...(bytes != null ? { bytes } : {}),
          ...(budgetBytes != null ? { budget_bytes: budgetBytes } : {}),
          ...(usage
            ? {
                limit: {
                  budget_bytes: usage.budgetBytes,
                  used_bytes: usage.usedBytes,
                  reserve_bytes: usage.reserveBytes,
                  ceiling_bytes: usage.ceilingBytes,
                  room_bytes: usage.roomBytes,
                  lines_refused: !usage.linesAllowed,
                  facts_refused: !usage.factsAllowed,
                },
              }
            : {}),
        }
      : undefined;

  const semantic = intent
    ? {
        provider: intent.provider,
        model: intent.model,
        ...(intent.dimensions != null ? { dimensions: intent.dimensions } : {}),
        stored: embeddingCoverage
          .filter(
            (e) =>
              e.model === intent.model &&
              (intent.dimensions == null || e.dimensions === intent.dimensions),
          )
          .reduce((n, e) => n + e.count, 0),
      }
    : undefined;

  return {
    facts: {
      active_latest: await count(db, `SELECT COUNT(*) as count FROM facts WHERE ${CURRENT}`),
      total: await count(db, `SELECT COUNT(*) as count FROM facts`),
      ...(await rejectedField(db)),
    },
    ...(await checksField(db)),
    ...(await openConflictsField(db)),
    entities: await count(db, `SELECT COUNT(*) as count FROM entities`),
    domains: await count(db, `SELECT COUNT(*) as count FROM domains`),
    consolidations: await count(db, `SELECT COUNT(*) as count FROM consolidations`),
    domain_distribution: domainDistribution,
    embeddings: embeddingCoverage,
    ...(semantic ? { semantic } : {}),
    events: { ...eventVolume, reclaimable },
    ...(await copyField(db)),
    store,
    engine: await engineField(db),
    extract: {
      watermark: await extractWatermark(db),
      unextracted_events: waiting,
      read: readScope,
      ...(await quarantineField(db)),
      ...(await backlogFields(db, waiting, opts.extractModel)),
      ...(await failingField(db)),
    },
    pending_facts: await countPendingFacts(db),
    intelligence: rollupRuns(await listIntelligenceRuns(db)),
    ...(await tokenBudgetStats(db)),
    briefing: await briefingStats(db, briefingTokens),
    integrate: { batch_facts: opts.integrateBatchFacts ?? INTEGRATE_BATCH_FACTS },
  };
}

/** Engine version and store format. Reads only. */
async function engineField(db: Db): Promise<NonNullable<KnowledgeStats["engine"]>> {
  const engine: NonNullable<KnowledgeStats["engine"]> = {
    version: packageVersion(),
    store_schema: await getSchemaVersion(db),
  };
  try {
    const row = (await db
      .prepare(`SELECT value FROM store_meta WHERE key = 'min_write_schema'`)
      .get()) as { value?: unknown } | undefined;
    const n = Number(row?.value);
    if (row && Number.isFinite(n)) engine.min_write_schema = n;
  } catch {
    // No store_meta table: the store records no write floor.
  }
  return engine;
}

/** The session-start briefing's size against its budget. */
async function briefingStats(
  db: Db,
  maxTokens: number,
): Promise<NonNullable<KnowledgeStats["briefing"]>> {
  const composed = await composeBriefing(db, maxTokens, async () => "");
  return {
    max_tokens: maxTokens,
    tokens_estimate: maxTokens === 0 ? 0 : estimateTokens(composed.text),
    facts_shown: composed.keyShown,
    facts_total: composed.keyTotal,
  };
}

async function tokenBudgetStats(
  db: Db,
): Promise<{ token_budget?: TokenBudgetReport }> {
  const parsed = getBoundTokenBudget(db);
  if (!parsed) return {};
  const runs = await loadRunsForBudget(
    (since) => listIntelligenceRunsSince(db, since),
    parsed,
  );
  return { token_budget: evaluateTokenBudget(runs, parsed) };
}
