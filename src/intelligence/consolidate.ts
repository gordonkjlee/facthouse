/**
 * Consolidation pipeline — the core intelligence engine.
 * Three steps, each optional per run (see ./steps.ts):
 *   copy:      sources → D, through the caller's copier
 *   extract:   D → I, candidate facts from raw events, capped per run
 *   integrate: I → K, classify, entities, reconcile, supersede, embed
 * consolidate = all three. Which moments run which steps is MOMENT_POLICY.
 *
 * Loose analogy to human memory: rapid, context-rich capture during a session
 * is separated from a later batch that integrates new information with prior
 * knowledge. Not a model of hippocampal-cortical dynamics, and not a dream
 * that invents facts nobody said.
 */

import { isReplacementBasis } from "../types/data.js";
import { randomUUID } from "node:crypto";
import { isStoreBusyError, withTransaction } from "../db/connection.js";
import type { Db } from "../db/connection.js";
import type {
  ContextVerdict,
  Entity,
  Fact,
  FactRelationKind,
  Referent,
  SessionEvent,
  SessionFact,
  SourceQuality,
  SupersessionBasis,
  TopicSegment,
} from "../types/data.js";
import {
  DEFAULT_CONFIDENCE,
  DEFAULT_IMPORTANCE,
  DEFAULT_CONFIG,
  type ServerConfig,
} from "../types/config.js";
import {
  newExtractEventCounts,
  newExtractSession,
  type ExtractSession,
  type IntelligenceProvider,
  type ClassifiedFact,
  type ExtractedEntity,
  type ExtractedFact,
  type ExtractDegradedKind,
  type ExtractionOutcome,
  type SupersessionBatchItem,
  type SupersessionCandidate,
  type SupersessionContext,
} from "./types.js";
import {
  NEGATION_WORDS,
  SUPERSESSION_JACCARD_MIN,
  carriedSummary,
  jaccardSimilarity,
} from "./heuristic.js";
import {
  domainSpellings,
  knownDomainNames,
  usableDomain,
  usableHintPair,
  usableSubdomain,
} from "./stage-shapes.js";
import { getProjectsForSessions, personLineIds, wholeLines } from "../db/sessions.js";
import { insertFactRelation } from "../db/fact-relations.js";
import { projectKey, projectRelation } from "../sources/resolve.js";
import {
  EXTRACT_EVIDENCE_SLICE,
  EXTRACT_REREAD_CONFIDENCE,
  EXTRACT_REREAD_WINDOW,
  capReferents,
  packEventsForExtract,
} from "./extract-prompt.js";
import { saidAtFor } from "./line-time.js";
import { ConsolidateAbortError, isConsolidateAbort, throwIfAborted } from "./abort.js";
import { LOG_PREFIX } from "../identity.js";
import { charsPerTokenOf, extractRunLines, totalCuts, wrapRunLines } from "./http.js";
import { entitySkipLine, usableEntities } from "./entity-shape.js";
import { relatedFactsForExtract } from "./related-k.js";
import {
  TOOL_RUN_LOOK_BACK,
  asRawLines,
  prepareCandidates,
  rawOf,
  readScopeOf,
  shapeContext,
  toolNamesOf,
  type CutLine,
  type RawLine,
  type ReadScope,
  type ToolNames,
} from "./read-scope.js";
import {
  closedGistsSince,
  insertSituationRow,
  summarySituation,
  latestConversationSituation,
  NEWEST_CONSOLIDATION,
  type ConversationSituation,
} from "../db/consolidations.js";
import { normaliseForDedup } from "./heuristic.js";
import { attachBackingSources } from "./backing.js";
import { hasText, storableText, storableTextOrNull } from "../db/stored-text.js";
import {
  claimForConsolidation,
  compareSaidOrder,
  countClaimedFacts,
  countPendingFacts,
  getClaimedFacts,
  insertSessionFact,
  linkFactSource,
  releaseStrandedClaims,
  primaryEventForFact,
  speakerRoleOf,
  speakerNameOf,
  UTTERED_BY,
} from "../db/session-facts.js";
import { type ConversationRef } from "../db/sessions.js";
import {
  DiskBudgetError,
  diskBudgetFacts,
  diskBudgetRefusedMessage,
  reclaimForLines,
  EXTRACT_BYTES_PER_LINE,
  factsAllowed,
  type DiskBudgetFacts,
} from "../db/disk-budget.js";
import { noteExtractRun, writeExtractBacklog, writeExtractLastRun } from "../db/extract-health.js";
import {
  clearSkips,
  lockExtractCommit,
  recordSkippedByChoice,
  scanOldestWaiting,
  SKIPPED_SQL,
  type SkipOrigin,
  type SkippedByChoice,
} from "../db/extract-skips.js";
import {
  clearPassedStreaks,
  deleteQuarantineRow,
  hostSplitCovers,
  isFitRetried,
  listOpenStreaks,
  listQuarantined,
  markFitRetried,
  markQuarantined,
  QUARANTINE_AFTER_RUNS,
  quarantineCounts,
  readExtractHostSplit,
  recordExtractFailure,
  retainOpenHostSplit,
  streaksDue,
  writeExtractHostSplit,
  type HostSplitMark,
  type QuarantineRef,
  type QuarantineRow,
} from "../db/extract-quarantine.js";
import {
  insertFact,
  countFactsByDomain,
  getFactsByDomain,
  isFactActive,
  listCurrentFactWordings,
  supersedeFact,
} from "../db/facts.js";
import { createSource } from "../db/sources.js";
import {
  findOrCreateEntity,
  resolveEntityFamily,
  foldEntityToken,
  storedCanonicalName,
  getEntityById,
  linkFactEntity,
  upsertEntityEdge,
  recordSameAsForLinkedFoldPair,
  isSaidFoldIdentityPair,
  ensureSelfEntity,
  SUBJECT_OF,
  listEntityTypes,
} from "../db/entities.js";
import { isAboutTheUser } from "./subject.js";
import {
  HELD_FOR_DENIAL,
  deniedWordings,
  recomputeConfidence,
  recomputeDeniedRepeats,
} from "./credence.js";
import { REPLACEMENT_CLASH, currentHeadOf } from "../db/open-conflicts.js";
import { conditionsFor, withCondition } from "../db/fact-checks.js";
import { ensureDomain, loadStoreVocabulary } from "../db/domains.js";
import { DEFAULT_DOMAIN, importanceDefaults, normaliseDomainName } from "../schemas/domains.js";
import {
  announceRun,
  fenceStep,
  releaseRun,
  releaseStep,
  slotState,
  standingDownFor,
  stepHolder,
  takeStep,
  waitForStep,
  LOCK_LOST_REASON,
  type RunBy,
  type SlotState,
  type Step,
  type StepBusy,
} from "../db/consolidation-lock.js";
import { stepsBusyLines } from "./steps-busy.js";
import {
  advanceExtractMarksToCurrentMax,
  conversationExtractThrough,
  extractWatermark,
  listUnexaminedConversations,
  setConversationExtractThrough,
  unexaminedEventCount,
} from "../db/extract-watermarks.js";
import {
  ALL_STEPS,
  EXTRACT_CAP_EVENTS,
  resolveIntegrateBatchFacts,
  type ConsolidateSteps,
} from "./steps.js";
import { count } from "../cli/plural.js";
import type { EmbeddingProvider, EmbeddingResult } from "../embedding/types.js";
import {
  countFactsMissingEmbeddings,
  getFactsMissingEmbeddings,
  insertEmbeddings,
} from "../db/embeddings.js";
import { listIntelligenceRunsSince, upsertRunSpend } from "../db/intelligence-runs.js";
import {
  RunMeter,
  RunMeterMissingError,
  withRunMeter,
  type IntelligenceUsage,
  type RulesFallback,
  type StoredIntelligenceRun,
} from "./usage.js";
import {
  integrateProviderStages,
  resolveStageOnFail,
  resolveStageProviderType,
  stageModelLabel,
  extractFallbackLabel,
} from "./stage-router.js";
import type { DomainDef, IntelligenceConfig } from "../types/config.js";
import {
  billedCapName,
  breachForProvider,
  budgetSkipLines,
  budgetStepSkip,
  evaluateTokenBudget,
  latestClearingRefusal,
  type BudgetStepSkip,
  getBoundTokenBudget,
  isBilledProvider,
  loadRunsForBudget,
  longestWindowMs,
  parseIntelligenceTokenBudget,
  verdictForProvider,
  type ParsedTokenBudget,
  type TokenBudgetBreach,
  type TokenWindow,
} from "./token-budget.js";

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

/** Which steps of consolidate() to run: copy, extract, integrate. */
export type { ConsolidateSteps } from "./steps.js";

export interface ConsolidateCaller {
  trigger?: "mcp" | "cli" | "scheduler" | null;
  sourceTool?: string | null;
  project?: string | null;
  /**
   * The copy step. Sources → D, supplied by the caller so this module keeps
   * no opinion about where D comes from: the server passes its heartbeat,
   * the CLI passes copyIfGrown. Absent means the copy step is a no-op.
   */
  copy?: () => Promise<{ events_inserted: number }>;
  /**
   * How many of the oldest unexamined lines extract may examine this run.
   * Undefined means the default cap (EXTRACT_CAP_EVENTS); null lifts it.
   */
  extractLimit?: number | null;
  /**
   * A history window the person chose (init's `7d` / `30d`, `consolidate
   * --since`). Before the lock, every waiting or set-aside line said before
   * this instant (said-at, else Cursor file time, else copy time) is recorded
   * as skipped by choice: kept in the store, never read. Automatic runs do
   * not set this.
   */
  extractSince?: Date;
  /** Who chose the window (stored with each skip). Default `consolidate`. */
  skipOrigin?: SkipOrigin;
  /** Recording the window started (true) and ended (false): a stop waits for it. */
  onRecordingChoice?: (recording: boolean) => void;
  /**
   * Re-extract quarantined chunks before the normal walk (`consolidate
   * --retry-quarantine`). A chunk that succeeds is written to I and its row
   * cleared; one that fails again stays quarantined.
   */
  retryQuarantine?: boolean;
  abort?: AbortSignal;
  /** Override progress denominator (historic chosenCount). */
  progressTotal?: number;
  /** Counter after each examined chunk. Not a tick during the model call. */
  onExtractProgress?: (examined: number, total: number) => void;
  onModelChunk?: (lines: number, durationMs: number) => void;
  onIntegrateStart?: (pendingI: number) => void;
  /**
   * Integrate progress. `step` names the loop (omitted means reconcile), so a
   * screen can label the long replaced-fact check instead of sitting on the
   * last reconcile count. Observation only: no step waits on its caller.
   */
  onIntegrateProgress?: (
    done: number,
    total: number,
    step?: IntegrateProgressStep,
  ) => void;
  /** Fired only when extract degraded because the CLI subprocess timed out. */
  onExtractTimeout?: () => void;
  /**
   * A run the person started is waiting for an automatic run to hand a step
   * over (after the chunk or batch in hand). Once per wait; observation only.
   */
  onStepWait?: (holder: StepBusy) => void;
  onEmbedStart?: () => void;
  onEmbedProgress?: (
    done: number,
    total: number,
    batch?: { durationMs: number; factCount: number },
  ) => void;
  onEmbedEnd?: () => void;
}

/**
 * Integrate loops that report progress, in the order they run; `batches` is
 * the one run-level count a run of several batches reports instead.
 */
export type IntegrateProgressStep = "reconcile" | "supersede" | "summarise" | "batches";

export interface ConsolidationRelation {
  kind: FactRelationKind;
  fact_id: string;
  related_fact_id: string | null;
  context_verdict: ContextVerdict;
  reason: string;
}

export interface ConsolidationResult {
  consolidationId: string;
  factsIn: number;
  factsIntegrated: number;
  factsRejected: number;
  entitiesCreated: number;
  entitiesLinked: number;
  /** Entities the model returned without a usable name, type or relationship
   *  (`usableEntities`), counted only for facts this run wrote. Not stored. */
  entitiesSkipped: number;
  supersessions: number;
  /** Pairs kept active because the decision declined a supersession. */
  keptAlongside: number;
  /** Exact restatements and paraphrases recorded against an existing fact. */
  corroborations: number;
  /** Decision rows written this run, in write order. */
  relations: ConsolidationRelation[];
  /** Events the copy step inserted this run (0 when copy did not run). */
  eventsCopied: number;
  /** Unexamined events left in D after this run. Non-zero after a capped extract. */
  eventsRemaining: number;
  /**
   * Lines of conversations extract committed this run (on a stop, too). The
   * resume limit after `--limit n` is n minus this. Absent when extract did
   * not run.
   */
  eventsExamined?: number;
  /** Session facts still waiting for integrate after this run (`countPendingFacts`). */
  pendingFacts?: number;
  /**
   * Lines this run recorded as skipped by the person's choice of history
   * window (`extractSince`), and the cut-off. Absent when no window was given.
   */
  skippedByChoice?: SkippedByChoice;
  summary: string | null;
  openThreads: string[];
  skipped: boolean;
  skipReason?: string;
  /**
   * Model steps this run asked for and did not do because of another run:
   * another run is doing it (`held`), a run the person started is active so
   * this automatic run stood down, or this run handed its step to that run.
   * Absent when none. `skipped` is true when no asked model step ran.
   */
  stepsBusy?: StepBusy[];
  /**
   * When integrate did not run (it is in `stepsBusy`): the facts this run's
   * extract committed that no run had taken when the result was built, i.e.
   * what waits for the next integrate. Absent when this run committed none.
   * `factsIn` stays the extracted count.
   */
  waitingFound?: number;
  /**
   * A configured extract call failed, so some events were not examined.
   * A prefix of earlier events may still have been kept; examinedThrough is
   * how far the watermark moved (held, a prefix, or complete).
   *
   * Reported because the failure is otherwise invisible: facts captured
   * explicitly still integrate, so the run returns healthy-looking counts while
   * unread conversation looks like a successful empty extract.
   */
  extractionDegraded?: boolean;
  /** Watermark this run wrote, or the previous value if held. */
  examinedThrough: number;
  /** True when a later extract call failed but an honest prefix was kept. */
  prefixCommitted?: boolean;
  /** User Ctrl+C / abort. Integrate did not claim, or was unclaimed. */
  aborted?: boolean;
  /**
   * Session facts a run claimed and never committed (it was killed or lost
   * the lock), released and integrated by this run. Absent when none, and on
   * a skipped run (the facts are pending again, not integrated).
   */
  recoveredClaims?: number;
  /**
   * Set when this run stopped because the token budget was reached after
   * work had already started. A normal finish: not `skipped`, not degraded.
   * Absent when the budget is unset, the run stayed under the cap, or the
   * cap was already full before the run started (that path is `skipped`).
   */
  budgetStop?: ConsolidationBudgetStop;
  /**
   * Set when the token budget stopped integrate between batches: its own
   * provider and window, and the facts left waiting (`factsWaiting`). Also
   * `budgetStop` when nothing stopped earlier; beside an extract stop on
   * another provider, both are set and both are said.
   */
  integrateBudgetStop?: ConsolidationBudgetStop & { step: "integrate"; factsWaiting: number };
  /**
   * Steps the token budget refused in this run (at the start, or integrate at
   * the check before it), once per step, with the provider that clears last.
   * Absent when none was refused.
   */
  budgetSkipped?: BudgetStepSkip[];
  /**
   * Billed intelligence for this run. Absent when nothing was billed (heuristic,
   * skip-if-busy, or a provider that does not report). Token keys are omitted
   * rather than zero when the provider did not send usage.
   */
  usage?: IntelligenceUsage;
  /**
   * Set when this run included integrate. Absent on copy-only / extract-only.
   * `model` is null when semantic search is off. `error` is set when the
   * provider threw — facts are still committed; the missing rows are the queue.
   */
  embedding?: EmbedRunReport;
  /**
   * Set when extract ran and a chunk is, or was this run, quarantined: a
   * chunk that failed in two consecutive runs that otherwise reached the
   * provider. Its lines are kept in D (not pruned) for `--retry-quarantine`.
   */
  quarantine?: ExtractQuarantineReport;
  /**
   * Extract's provider stopped for the rest of this run (host down, window too
   * small, a model that cannot follow the extract format, no token usage to
   * prove a prompt arrived whole), and what the run did next. The lines it did
   * not read stay unread; this is the sentence that says why.
   */
  extractStop?: ExtractProviderStop;
  /**
   * Prompts that did not fit the HTTP host's window this run: chunks split
   * smaller, and cut prompts read again in smaller parts.
   * Absent when nothing was split or cut.
   */
  extractFit?: { splits: number; cuts: number };
  /**
   * Conversations paused at a failed chunk this run, by kind, and how close
   * their failed chunks are to quarantine. Absent when none were paused.
   */
  extractPaused?: ExtractPaused;
  /**
   * Facts this run took in whose domain (classify) or entities came from the
   * built-in rules because the model gave no answer for them. Counts every
   * fact classify or entities saw, including ones the run then rejected (a
   * twin, a no-op, an enrichment). `timedOut`: at least one was a local-host
   * call that ran out of time. Absent when none, or when the run did not
   * commit its integrate batch.
   */
  rulesFallback?: RulesFallback;
  /**
   * The store's disk budget refused something this run: the copy step's new
   * lines, or (kind `ceiling`) a model step, integrate's claim or an embed
   * batch. The run goes on where it can: reading is how room is made.
   */
  diskBudget?: DiskBudgetFacts;
}

export interface ExtractQuarantineReport {
  /** Chunks skipped for the first time this run. */
  newlyQuarantined: number;
  /** Quarantined chunks a retry finished this run (read, or failed again). */
  retried: number;
  /** Of those, the ones read into I and cleared. */
  cleared: number;
  /** Chunks still held after this run. */
  chunks: number;
  /** Lines those chunks hold. */
  lines: number;
  /** The caller asked for `--retry-quarantine`. */
  retryRequested: boolean;
}

/** What the embed step did. Not a second coverage table — stats remains that. */
export interface EmbedRunReport {
  model: string | null;
  dimensions: number | null;
  /** Vectors written this run. */
  embedded: number;
  /** Current facts still without a vector for this model. Omitted when the pair is unknown. */
  missing?: number;
  error?: string;
  /** The disk budget stopped embedding before a batch; the facts left are the normal queue. */
  refused?: "disk-budget";
}

/**
 * A consolidate run that stopped on the token budget after it had started.
 * The batch in flight is included in `used`. `eventsUnexamined` is the tail
 * still waiting, including a batch that was not started.
 */
export interface ConsolidationBudgetStop {
  stopped: true;
  /**
   * Where the budget stopped the run: `extract` stopped after the batch that
   * reached the cap; `integrate` either did not start (and is in
   * `budgetSkipped`) or stopped between batches (`factsWaiting` set, and the
   * same stop is `integrateBudgetStop`).
   */
  step: "extract" | "integrate";
  /**
   * Set only on an integrate stop between batches: its committed batches
   * stay, and this many waiting facts were left for a later run. Never on
   * an extract stop.
   */
  factsWaiting?: number;
  provider: string;
  scale: TokenWindow;
  used: number;
  cap: number;
  /** `billedCapName` — "CLI weekly cap". */
  capName: string;
  resetsAt: string | null;
  eventsUnexamined: number;
  /** A billed call in the window did not report tokens. */
  unmetered?: boolean;
  /** Unmetered by a row without the `uncounted` key (the sentence's wording). */
  legacy?: boolean;
}

/** Same predicate as `formatConsolidate` / MCP consolidate JSON. */
export function embedReportVisible(e: EmbedRunReport | undefined): boolean {
  return Boolean(e && (e.error || (e.model && e.dimensions)));
}

/**
 * Named speaker is source. After `same_as`, the family can hold several
 * person rows that are one identity — still link, preferring the row whose
 * stored name matches the speaker string. No person in the family: do not
 * guess (leave unlinked). Do not mint from a display name.
 */
function pickUtteredByPerson(persons: Entity[], speakerName: string): Entity | null {
  if (persons.length === 0) return null;
  const canon = storedCanonicalName(speakerName);
  return persons.find((e) => e.canonical_name === canon) ?? persons[0]!;
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

/** What an integrate run's committed batches hold, summed. */
type CommittedCounts = Pick<
  ConsolidationResult,
  | "factsIn"
  | "factsIntegrated"
  | "factsRejected"
  | "entitiesCreated"
  | "entitiesLinked"
  | "entitiesSkipped"
  | "supersessions"
  | "keptAlongside"
  | "corroborations"
  | "relations"
>;

/** Tries at the run's last spend-row write while another process holds the store. */
const SPEND_SETTLE_ATTEMPTS = 3;

export function consolidate(
  db: Db,
  intelligence: IntelligenceProvider,
  config?: Partial<ServerConfig>,
  embeddingProvider: EmbeddingProvider | null = null,
  steps: ConsolidateSteps = ALL_STEPS,
  caller: ConsolidateCaller = {},
): Promise<ConsolidationResult> {
  // The run owns every call made for it: providers record here, never on the
  // provider object the server shares between runs.
  const intel: IntelligenceConfig = config?.intelligence ?? { provider: "cli", api_key: null };
  const meter = new RunMeter((stage) => resolveStageProviderType(intel, stage));
  const consolidationId = randomUUID();
  return withRunMeter(meter, async () => {
    try {
      return await consolidateRun(
        meter,
        consolidationId,
        db,
        intelligence,
        config,
        embeddingProvider,
        steps,
        caller,
      );
    } finally {
      // Every exit (a finish, a skip, a stop, a throw) gives back every step,
      // want and person entry this run holds; a held step is handed to a run
      // that wants it.
      await releaseRun(db, consolidationId);
    }
  });
}

/** Who started a run, as the step slots name it. A library call with no trigger is the person's. */
function runByOf(trigger: ConsolidateCaller["trigger"]): RunBy {
  return trigger === "scheduler" ? "server" : trigger === "mcp" ? "assistant" : "cli";
}

/** Of these session facts, how many no run has claimed (read in chunks of 500 ids). */
async function countUnclaimed(db: Db, ids: readonly string[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const row = (await db
      .prepare(
        `SELECT COUNT(*) AS n FROM session_facts
         WHERE consolidation_id IS NULL AND id IN (${chunk.map(() => "?").join(", ")})`,
      )
      .get(...chunk)) as { n: number | bigint | string } | undefined;
    n += Number(row?.n ?? 0);
  }
  return n;
}

/** A fenced write found its step held by another run: it wrote nothing. */
class SlotLostError extends Error {
  constructor() {
    super(LOCK_LOST_REASON);
    this.name = "SlotLostError";
  }
}

/** Tries of a fenced write while another process holds the store's write lock. */
const FENCED_WRITE_ATTEMPTS = 3;
/** Pause between those tries: a timer, so the event loop runs between them. */
const FENCED_WRITE_PAUSE_MS = 100;

/**
 * One write transaction that starts with the step's fence: everything in it
 * is written while this run holds the step, or nothing is (`SlotLostError`).
 * A store busy past its busy timeout (another process's write transaction,
 * e.g. integrate's commit) is tried again, up to FENCED_WRITE_ATTEMPTS: each
 * try waits at most one busy timeout, so a write survives another writer
 * holding the lock for about three of them.
 */
async function fencedWrite<T>(db: Db, fence: () => Promise<boolean>, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTransaction(db, async () => {
        if (!(await fence())) throw new SlotLostError();
        return fn();
      });
    } catch (err) {
      if (attempt >= FENCED_WRITE_ATTEMPTS || !isStoreBusyError(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, FENCED_WRITE_PAUSE_MS));
    }
  }
}

async function consolidateRun(
  meter: RunMeter,
  consolidationId: string,
  db: Db,
  intelligence: IntelligenceProvider,
  config?: Partial<ServerConfig>,
  /**
   * Optional — null means semantic search is off, which is the shipped default.
   * Passed in rather than constructed here so consolidation keeps no opinion
   * about providers, exactly as it keeps none about intelligence providers.
   */
  embeddingProvider: EmbeddingProvider | null = null,
  steps: ConsolidateSteps = ALL_STEPS,
  caller: ConsolidateCaller = {},
): Promise<ConsolidationResult> {
  const doExtract = steps.extract;
  const doIntegrate = steps.integrate;
  const by = runByOf(caller.trigger);
  // Model steps this run did not do because of another run (stepsBusy).
  const stepsBusy: StepBusy[] = [];
  // Session facts this run's extract committed (ids), for what still waits.
  const insertedIds: string[] = [];
  const askedSteps: Step[] = [
    ...(doExtract ? (["extract"] as const) : []),
    ...(doIntegrate ? (["integrate"] as const) : []),
  ];
  // A run the person started is visible from its first moment, copy
  // included: automatic runs stand down from model steps while it lives.
  if (by === "cli" && askedSteps.length > 0) {
    await announceRun(db, consolidationId, askedSteps);
  }
  // Extract is bounded per run unless the caller lifted the cap (null).
  const extractLimit =
    caller.extractLimit === undefined ? EXTRACT_CAP_EVENTS : caller.extractLimit;
  const remainingEvents = () => unexaminedEventCount(db);

  // The store's disk budget, once something this run did was refused by it.
  let diskBudget: DiskBudgetFacts | undefined;
  // A stop the copy step reported stays told when the run is then refused at
  // the ceiling: the ceiling's facts carry the same pass's stops.
  const ceilingFacts = (): Promise<DiskBudgetFacts> =>
    diskBudgetFacts(db, "ceiling", undefined, { stoppedAt: diskBudget?.stoppedAt ?? [] });

  // Step 1: copy. Sources → D through the caller's copier. Runs before the
  // lock: copying is an append and needs no exclusivity. A copy the disk
  // budget stopped keeps what it copied, and the run goes on: reading is how
  // room is made.
  let eventsCopied = 0;
  if (steps.copy && caller.copy) {
    try {
      eventsCopied = (await caller.copy()).events_inserted;
    } catch (err) {
      if (!(err instanceof DiskBudgetError)) throw err;
      eventsCopied = err.partial?.events_inserted ?? 0;
      diskBudget = err.facts ?? (await err.settle(db)).facts ?? undefined;
    }
  }

  // The person's history window, recorded before the lock in one step a stop
  // cannot cut short: a busy lock, a budget refusal, a lost lease or a stop
  // at any later moment all leave the whole choice in place.
  let skipped: SkippedByChoice | undefined;
  if (steps.extract && caller.extractSince) {
    caller.onRecordingChoice?.(true);
    let recorded: Awaited<ReturnType<typeof recordSkippedByChoice>>;
    try {
      recorded = await recordSkippedByChoice(
        db,
        caller.extractSince,
        caller.skipOrigin ?? "consolidate",
      );
    } finally {
      caller.onRecordingChoice?.(false);
    }
    skipped = { lines: recorded.lines, before: recorded.before };
  }
  // Every result this run returns carries the choice it recorded, and the
  // disk budget's refusal when there was one.
  const withSkip = <T extends ConsolidationResult>(r: T): T => ({
    ...r,
    ...(skipped ? { skippedByChoice: skipped } : {}),
    ...(diskBudget ? { diskBudget } : {}),
    ...(stepsBusy.length > 0 ? { stepsBusy: [...stepsBusy] } : {}),
  });
  // The one stop before the lock: no lock was held, so none is released and
  // no usage row is written. The partial is built in a try: a read that
  // fails drops the partial, never the stop or the recorded choice.
  if (caller.abort?.aborted) {
    const err = new ConsolidateAbortError();
    if (skipped) err.skippedByChoice = skipped;
    try {
      err.partial = withSkip({
        consolidationId,
        factsIn: 0,
        factsIntegrated: 0,
        factsRejected: 0,
        entitiesCreated: 0,
        entitiesLinked: 0,
        entitiesSkipped: 0,
        supersessions: 0,
        keptAlongside: 0,
        corroborations: 0,
        relations: [],
        summary: null,
        openThreads: [],
        skipped: false,
        aborted: true,
        eventsCopied,
        eventsRemaining: await remainingEvents(),
        examinedThrough: await extractWatermark(db),
        eventsExamined: 0,
        pendingFacts: await countPendingFacts(db),
      });
    } catch {
      delete err.partial;
    }
    throw err;
  }
  const extractionEnabled = config?.extraction?.enabled ?? false;
  // Read from the vocabulary the user configured, not a separate map. Importance
  // is a property of a domain — a domain's calibration belongs with the domain,
  // and a second list keyed by name is one more thing to drift. Whoever owns the
  // vocabulary owns its calibration: a missed allergy is the costliest error in a
  // personal store, a missed SLA breach in a corporate one, and the engine cannot
  // know which it is looking at.
  const storeVocabulary = await loadStoreVocabulary(db, config?.domains ?? []);
  const defaultsByDomain = importanceDefaults(storeVocabulary);

  // The disk budget: at the budget plus its reserve no model step runs
  // (embedding included), since nothing it found could be saved. Lines
  // already read that no fact cites are removed first, as the room pass after a run
  // would: the check then judges the state the run would leave, so the
  // reason a refused run gives is the state it reports.
  if ((doExtract || doIntegrate) && !(await factsAllowed(db))) {
    await reclaimForLines(db).catch(() => 0);
  }
  if ((doExtract || doIntegrate) && !(await factsAllowed(db))) {
    diskBudget = await ceilingFacts();
    return withSkip({
      consolidationId,
      factsIn: 0,
      factsIntegrated: 0,
      factsRejected: 0,
      entitiesCreated: 0,
      entitiesLinked: 0,
      entitiesSkipped: 0,
      supersessions: 0,
      keptAlongside: 0,
      corroborations: 0,
      relations: [],
      summary: null,
      openThreads: [],
      skipped: true,
      // The true reason, as every skip carries one (`diskBudget` holds its facts).
      skipReason: diskBudgetRefusedMessage(diskBudget),
      eventsCopied,
      eventsRemaining: await remainingEvents(),
      examinedThrough: await extractWatermark(db),
    });
  }

  // No lock for the whole run: each model step takes its own slot when it
  // starts (extract below, integrate at its gate) and gives it back when it
  // ends, so another run can do the other step meanwhile.

  // Live extract clock, not MAX(consolidations.last_event_sequence).
  // An empty run that does not advance this number is not worth a row.
  const prevWatermark = await extractWatermark(db);

  // Set when the configured extractor could not run. The events it was meant to
  // read have not been examined, so the watermark must stay where it was and
  // leave them eligible for the next run. Advancing regardless is what made a
  // transient provider failure discard a batch of conversation for good.
  let extractionDegraded = false;
  let extractPending: ExtractPending[] = [];
  let prefixCommitted = false;

  // Integrate's batches (see the loop at integrate's gate). The batch in hand
  // claims under `batchId`; only it is released on an exit before its commit.
  let batchId = consolidationId;
  let batchCommitted = false;
  let batchesCommitted = 0;
  // The run's scope (facts waiting at its first claim) and what is left of it.
  let scope = 0;
  let scopeLeft = 0;
  // More than one batch in scope: progress is one run-level count.
  let severalBatches = false;
  // Facts claimed by committed batches (the run-level progress count).
  let claimedCommitted = 0;
  // Each committed batch's one conversation, or null when it had several.
  const batchSessions: Array<string | null> = [];
  let lastSummary: { text: string | null; threads: string[] } = { text: null, threads: [] };
  // Facts the rules classified or gave no entities, read once an integrate
  // batch is committed: before then a stop sends those facts back to pending.
  let committedFallback: RulesFallback | null = null;
  // Counts the committed consolidations rows hold, summed over the run's
  // batches; a stop after a commit reports them.
  let committedCounts = null as CommittedCounts | null;
  // Extract's result, once it has returned (a stop during integrate reads it).
  let extractReturned: ExtractResult | undefined;
  // Waiting facts claimed per integrate batch (`integrate.batch_facts`).
  const batchFacts = resolveIntegrateBatchFacts(config?.integrate);
  // Set only by the check between integrate batches: the refusal that
  // stopped integrate part-way (its own provider and window) and the facts
  // it left waiting. Independent of an extract stop on another provider.
  let integratePartWay: { breach: TokenBudgetBreach; factsWaiting: number } | null = null;
  // Set when the token budget stopped the run part-way, and where.
  let tokenBreach: TokenBudgetBreach | null = null;
  let stoppedForBudget = false;
  let budgetStopStep: ConsolidationBudgetStop["step"] = "extract";
  let quarantineRun: Omit<ExtractQuarantineReport, "chunks" | "lines"> | null = null;
  let extractProviderStop: ExtractProviderStop | undefined;
  let extractFit: { splits: number; cuts: number } | undefined;
  let extractPaused: ExtractPaused | undefined;
  let recoveredClaims = 0;
  // One clock for the whole run's windows so a long extract does not slide them.
  const budgetNow = new Date();

  // The run's spend row: one id for the whole run, rewritten after every call
  // it makes (so other runs and processes count finished calls at once) and
  // once at its end. It carries the time of the run's latest call. Each write
  // is one plain statement; a failed one is rewritten by the next write.
  const spendRowId = randomUUID();
  let spendWrites: Promise<void> = Promise.resolve();
  let spendWriteFailed = false;
  const writeSpendRow = async (): Promise<void> => {
    const usage = meter.peek();
    if (!usage || !meter.latestCallAt) return;
    await upsertRunSpend(db, {
      id: spendRowId,
      consolidationId,
      usage,
      at: meter.latestCallAt,
      trigger: caller.trigger ?? null,
      sourceTool: caller.sourceTool ?? null,
      project: caller.project ?? null,
    });
  };
  // After a call: one note per run, since the closing write tries again.
  const noteSpendWriteFailure = (err: unknown): void => {
    if (spendWriteFailed) return;
    spendWriteFailed = true;
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `${LOG_PREFIX} could not write this run's spend after a call (the run writes it again when it ends): ${message}`,
    );
  };
  meter.onRecord = () => {
    spendWrites = spendWrites.then(writeSpendRow).catch(noteSpendWriteFailure);
  };
  // The meter's record count when the closing write last ran: a backstop
  // with nothing recorded since does not repeat it (or its busy waits).
  let settledAtRecord: number | null = null;
  /**
   * The run's spend, written once more and returned: what its row, its result
   * and its stop all report. Waits for queued writes, tries a busy store at
   * most SPEND_SETTLE_ATTEMPTS times, and never throws (spend is derived; it
   * must not cost the run).
   */
  const settleSpend = async (): Promise<IntelligenceUsage | null> => {
    await spendWrites;
    if (settledAtRecord === meter.recordCount) return meter.peek();
    settledAtRecord = meter.recordCount;
    for (let attempt = 1; ; attempt++) {
      try {
        await writeSpendRow();
        break;
      } catch (err) {
        if (attempt < SPEND_SETTLE_ATTEMPTS && isStoreBusyError(err)) continue;
        const message = err instanceof Error ? err.message : String(err);
        console.error(
          `${LOG_PREFIX} this run's spend was not recorded: ${message}. ` +
            `Calls it made since its spend was last written are missing from the token budget and stats.`,
        );
        break;
      }
    }
    return meter.peek();
  };
  const finish = async (result: ConsolidationResult, persist = true) => {
    if (skipped) result.skippedByChoice = skipped;
    if (stepsBusy.length > 0) result.stepsBusy = [...stepsBusy];
    // Integrate did not run here: of the facts this run's extract committed,
    // how many no run has taken yet (another run's integrate may already
    // have claimed some of them while this run read on).
    if (insertedIds.length > 0 && stepsBusy.some((b) => b.step === "integrate")) {
      result.waitingFound = await countUnclaimed(db, insertedIds);
    }
    if (result.embedding?.refused === "disk-budget" && !diskBudget) diskBudget = await ceilingFacts();
    if (diskBudget) result.diskBudget = diskBudget;
    if (extractReturned) result.eventsExamined = extractReturned.committed ?? 0;
    result.pendingFacts = await countPendingFacts(db);
    // A skipped run integrated nothing; its recovered facts are simply pending.
    if (recoveredClaims > 0 && !result.skipped) result.recoveredClaims = recoveredClaims;
    if (extractProviderStop) result.extractStop = extractProviderStop;
    if (committedFallback && !result.skipped) result.rulesFallback = committedFallback;
    if (extractPaused && extractPaused.conversations > 0) result.extractPaused = extractPaused;
    if (extractFit && (extractFit.splits > 0 || extractFit.cuts > 0)) {
      result.extractFit = extractFit;
    }
    if (quarantineRun) {
      const held = await quarantineCounts(db);
      if (
        held.chunks > 0 ||
        quarantineRun.newlyQuarantined > 0 ||
        quarantineRun.retried > 0 ||
        quarantineRun.retryRequested
      ) {
        result.quarantine = { ...quarantineRun, chunks: held.chunks, lines: held.lines };
      }
    }
    // A stopped run has already settled its spend (before any read that can throw).
    if (!persist) return result;
    const usage = await settleSpend();
    if (usage) result.usage = usage;
    return result;
  };

  const intel: IntelligenceConfig = config?.intelligence ?? {
    provider: "cli",
    api_key: null,
  };
  let skipExtract = false;
  let skipIntegrate = false;
  // Steps the token budget refused this run, once per step (never per provider).
  const budgetSkipped: BudgetStepSkip[] = [];
  // The billed providers integrate calls: its own stages plus extract's route.
  const integrateProviders = [
    ...new Set(integrateProviderStages(intel).map((s) => s.provider)),
  ].filter(isBilledProvider);
  // HTTP-primary extract may hand the rest of a run to the CLI after a
  // provider stop. Decided here, once; never per chunk.
  const extractFallback: ExtractFallback = {
    allowed:
      doExtract &&
      resolveStageProviderType(intel, "extract") === "http" &&
      resolveStageOnFail(intel, "extract") === "cli",
  };
  const parsedBudget =
    getBoundTokenBudget(db) ?? parseIntelligenceTokenBudget(intel);
  if (parsedBudget && (doExtract || doIntegrate)) {
    const budgetRuns = await loadRunsForBudget(
      (since) => listIntelligenceRunsSince(db, since),
      parsedBudget,
      budgetNow,
    );
    const report = evaluateTokenBudget(budgetRuns, parsedBudget, budgetNow);
    if (doExtract) {
      const extractType = resolveStageProviderType(intel, "extract");
      const breach = breachForProvider(report, extractType);
      if (breach) {
        skipExtract = true;
        budgetSkipped.push(budgetStepSkip("extract", breach));
      }
      if (extractFallback.allowed) {
        const cliVerdict = verdictForProvider(report, "cli");
        if (cliVerdict.skip) {
          extractFallback.allowed = false;
          extractFallback.blockedReason = cliVerdict.reason;
        }
      }
    }
    if (doIntegrate) {
      // Every billed provider integrate calls, none skipped at the first.
      const refusal = latestClearingRefusal(
        integrateProviders.map((provider) => breachForProvider(report, provider)),
      );
      if (refusal) {
        skipIntegrate = true;
        budgetSkipped.push(budgetStepSkip("integrate", refusal));
      }
    }
    const extractWillRun = doExtract && !skipExtract;
    const integrateWillRun = doIntegrate && !skipIntegrate;
    if (!extractWillRun && !integrateWillRun && (skipExtract || skipIntegrate)) {
      return withSkip({
        consolidationId,
        factsIn: 0,
        factsIntegrated: 0,
        factsRejected: 0,
        entitiesCreated: 0,
        entitiesLinked: 0,
        entitiesSkipped: 0,
        supersessions: 0,
        keptAlongside: 0,
        corroborations: 0,
        relations: [],
        summary: null,
        openThreads: [],
        skipped: true,
        // A shared reason appears once.
        skipReason: budgetSkipLines(budgetSkipped).join(" "),
        budgetSkipped,
        eventsCopied,
        eventsRemaining: await remainingEvents(),
        examinedThrough: prevWatermark,
      });
    }
  }

  let extractNow = doExtract && !skipExtract;
  let integrateNow = doIntegrate && !skipIntegrate;

  // Every other run's spend as stored now (re-read on every check: other runs
  // write their rows after each call), plus this run's own from its meter,
  // never from its row. Evaluated even before this run has billed anything.
  const liveBreach = async (provider: string): Promise<TokenBudgetBreach | null> => {
    if (!parsedBudget || !isBilledProvider(provider)) return null;
    const windows = parsedBudget[provider];
    if (!windows) return null;
    const since = new Date(budgetNow.getTime() - longestWindowMs(windows)).toISOString();
    const others = (await listIntelligenceRunsSince(db, since)).filter((r) => r.id !== spendRowId);
    const usage = meter.peek();
    const own: StoredIntelligenceRun[] =
      usage && meter.latestCallAt
        ? [
            {
              id: spendRowId,
              kind: "consolidate",
              consolidation_id: consolidationId,
              // The instant this run's row carries, so the stop line and stats agree.
              created_at: meter.latestCallAt.toISOString(),
              usage,
            },
          ]
        : [];
    const report = evaluateTokenBudget([...others, ...own], parsedBudget, budgetNow);
    return breachForProvider(report, provider);
  };

  const budgetStopFor = (
    eventsUnexamined: number,
    breach: TokenBudgetBreach | null,
    stopped: boolean,
  ): ConsolidationBudgetStop | undefined => {
    if (!stopped || !breach) return undefined;
    return {
      stopped: true,
      step: budgetStopStep,
      provider: breach.provider,
      scale: breach.scale,
      used: breach.used,
      cap: breach.cap,
      capName: billedCapName(breach.provider, breach.scale),
      resetsAt: breach.resets_at,
      eventsUnexamined,
      ...(breach.unmetered ? { unmetered: true } : {}),
      ...(breach.unmetered && breach.legacy ? { legacy: true } : {}),
    };
  };

  // The run's budget stops: the extract stop (or integrate refused at its
  // start), and integrate stopped between batches, each with its own breach.
  // `budgetStop` is the first of them that happened; `integrateBudgetStop`
  // is the part-way stop whenever there was one.
  const budgetStopsFor = (
    eventsUnexamined: number,
  ): Pick<ConsolidationResult, "budgetStop" | "integrateBudgetStop"> => {
    const first = budgetStopFor(eventsUnexamined, tokenBreach, stoppedForBudget);
    const partWay = integratePartWay
      ? {
          ...budgetStopFor(eventsUnexamined, integratePartWay.breach, true)!,
          step: "integrate" as const,
          factsWaiting: integratePartWay.factsWaiting,
        }
      : undefined;
    const budgetStop = first ?? partWay;
    return {
      ...(budgetStop ? { budgetStop } : {}),
      ...(partWay ? { integrateBudgetStop: partWay } : {}),
    };
  };

  // Lost a step to another run. Not a thrown error: the caller sees a skip,
  // and nothing past the last finished extract batch is written.
  const skipLost = async (): Promise<ConsolidationResult> => {
    const examinedThrough = await extractWatermark(db);
    const factsIn = extractPending.reduce((n, p) => n + p.facts.length, 0);
    return withSkip({
      consolidationId,
      factsIn,
      factsIntegrated: 0,
      factsRejected: 0,
      entitiesCreated: 0,
      entitiesLinked: 0,
      entitiesSkipped: 0,
      supersessions: 0,
      keptAlongside: 0,
      corroborations: 0,
      relations: [],
      summary: null,
      openThreads: [],
      skipped: true,
      skipReason: LOCK_LOST_REASON,
      eventsCopied,
      eventsRemaining: await remainingEvents(),
      examinedThrough,
      extractionDegraded,
      prefixCommitted,
    });
  };

  /**
   * Integrate went to another run after this run committed a batch: that
   * run, as the slot names it, else `other` (unreadable, or no live holder)
   * with the moment the loss was found.
   */
  const lostIntegrate = async (): Promise<StepBusy> => {
    const holder = await stepHolder(db, "integrate").catch(() => null);
    return {
      step: "integrate",
      by: holder?.by ?? "other",
      since: holder?.since ?? new Date().toISOString(),
      reason: "lost",
    };
  };
  /**
   * Take `step` for this run. A person's run that meets an automatic holder
   * waits for the hand-over (saying so once); anything else that is busy is
   * recorded in `stepsBusy`, and false comes back.
   */
  const takeOwnStep = async (step: Step): Promise<boolean> => {
    const asked = await takeStep(db, consolidationId, step, by);
    if (asked.held) return true;
    if ("busy" in asked) {
      stepsBusy.push(asked.busy);
      return false;
    }
    caller.onStepWait?.(asked.wait);
    const waited = await waitForStep(db, consolidationId, step, caller.abort);
    if (waited.held) return true;
    if ("aborted" in waited) throw new ConsolidateAbortError();
    stepsBusy.push(waited.busy);
    return false;
  };
  // No asked model step could run: the whole run is a skip, its reason the
  // first busy sentence (the after-run owner says each once).
  const busySkip = async (): Promise<ConsolidationResult> =>
    withSkip({
      consolidationId,
      factsIn: 0,
      factsIntegrated: 0,
      factsRejected: 0,
      entitiesCreated: 0,
      entitiesLinked: 0,
      entitiesSkipped: 0,
      supersessions: 0,
      keptAlongside: 0,
      corroborations: 0,
      relations: [],
      summary: null,
      openThreads: [],
      skipped: true,
      skipReason: stepsBusyLines(stepsBusy)[0] ?? "Another consolidation is in progress",
      eventsCopied,
      eventsRemaining: await remainingEvents(),
      examinedThrough: prevWatermark,
      ...(budgetSkipped.length ? { budgetSkipped } : {}),
    });
  const extractSlot: ExtractSlot = {
    state: () => slotState(db, consolidationId, "extract", by),
    fence: () => fenceStep(db, consolidationId, "extract"),
  };
  const integrateFence = (): Promise<boolean> => fenceStep(db, consolidationId, "integrate");
  /**
   * Give a step back when this run is done with it. A store busy past its
   * timeout must not cost a run whose work is committed: the step is given
   * back again when the run ends (`releaseRun`), or expires on its own.
   */
  const giveBack = async (step: Step): Promise<{ handedTo: StepBusy | null }> => {
    try {
      return await releaseStep(db, consolidationId, step);
    } catch (err) {
      if (!isStoreBusyError(err)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      console.error(`${LOG_PREFIX} could not give ${step} back yet (the store is busy): ${message}`);
      return { handedTo: null };
    }
  };
  let holdsExtract = false;
  let holdsIntegrate = false;
  // Extract ran under this run's slot (a skip is whole only when no step ran).
  let extractTook = false;

  try {
    // Phase B: D→I event extraction (if this run examines events), under
    // this run's extract slot. Session facts land unclaimed so a later run
    // that includes integrate can claim them; which moments run which steps
    // is MOMENT_POLICY.
    if (extractNow) {
      holdsExtract = await takeOwnStep("extract");
      extractTook = holdsExtract;
      if (!holdsExtract) {
        extractNow = false;
        if (!integrateNow) return await busySkip();
      }
    }
    if (extractNow && extractionEnabled) {
      const extractStartedAt = Date.now();
      const extracted = await extractFactsFromEvents(
        db,
        intelligence,
        config,
        extractLimit,
        caller.onExtractProgress,
        caller.onExtractTimeout,
        caller.abort,
        caller.progressTotal,
        caller.onModelChunk,
        // Only a cap on the provider extract bills against can stop extract.
        // Local HTTP is not billed, and a cap on another provider (an
        // integrate-only CLI cap beside HTTP extract) never breaches here.
        // Absent, extract may run conversations side by side; present, it
        // runs one at a time so calls in flight cannot overshoot the cap.
        //
        // A billed fallback (the CLI after an HTTP provider stop) is gated the
        // same way, so the cap holds mid-run, not only at the run's start.
        extractCapped(parsedBudget, resolveStageProviderType(intel, "extract"))
          ? async () => {
              const extractType = resolveStageProviderType(intel, "extract");
              if (!isBilledProvider(extractType)) return null;
              return liveBreach(extractType);
            }
          : extractFallback.allowed && extractCapped(parsedBudget, "cli")
            ? async () => liveBreach("cli")
            : undefined,
        extractSlot,
        caller.retryQuarantine ?? false,
        {
          fallback: extractFallback,
          // Chunks parked by HTTP extract before overflow was classified get
          // an automatic re-read (see FIT_RETRIED_PREFIX: each chunk at most
          // one more, never again once it carries that mark).
          autoRetryParked:
            caller.retryQuarantine !== true &&
            resolveStageProviderType(intel, "extract") === "http",
          factsAllowed: (pendingBytes) => factsAllowed(db, { pendingBytes }),
          inserted: insertedIds,
        },
      );
      extractReturned = extracted;
      if (extracted.diskBudgetHalt) diskBudget = await ceilingFacts();
      extractProviderStop = extracted.providerStop;
      extractFit = extracted.fit;
      extractPaused = extracted.paused;
      const runSession = extracted.session;
      // One count of cut prompts: every cut the host made this run (the
      // provider counts each, including ones re-read within the same call),
      // so the summary row and the per-run line agree.
      if (extractFit && runSession?.events) extractFit.cuts = totalCuts(runSession.events.cuts);
      if (runSession && resolveStageProviderType(intel, "extract") === "http") {
        // One line per run: the window and where it came from, what had to be
        // fitted to it, and every provider event, counted.
        const lines = extractRunLines({
          model: stageModelLabel(intel, "extract"),
          calls: runSession.calls ?? 0,
          window: runSession.window,
          ...(runSession.windowSource ? { windowSource: runSession.windowSource } : {}),
          probes: runSession.windowProbes ?? 0,
          splits: extractFit?.splits ?? 0,
          events: runSession.events ?? newExtractEventCounts(),
          ...(extracted.read ? { read: extracted.read } : {}),
        });
        for (const line of wrapRunLines(lines, process.stderr.isTTY ? process.stderr.columns : undefined)) {
          console.error(`${LOG_PREFIX} ${line}`);
        }
      }
      quarantineRun = {
        newlyQuarantined: extracted.newlyQuarantined,
        retried: extracted.retried,
        cleared: extracted.cleared,
        retryRequested: caller.retryQuarantine === true,
      };
      extractionDegraded = extracted.degraded;
      extractPending = extracted.pending;
      prefixCommitted = extracted.prefixCommitted;
      if (extracted.lockLost) return await finish(await skipLost());
      // Extract's closing writes, fenced like every extract write: a run
      // that lost the step at the very end leaves them to the new holder.
      const writeExtractEnd = async (): Promise<void> => {
        // The backlog as this finished walk leaves it: how many lines wait and
        // when the oldest was said. Display only; a read never scans for it.
        const oldest = await scanOldestWaiting(db);
        await writeExtractBacklog(db, {
          oldest_waiting_at: oldest.oldestAt,
          oldest_waiting_id: oldest.oldestId,
          waiting_at_scan: oldest.waiting,
          at: new Date().toISOString(),
        });
        if (extracted.calls && extracted.calls.made > 0 && !extracted.lockLost) {
          // The last run's facts: display, estimates and doctor only — never
          // read by the fit (the window is the host's, each run).
          const ev = runSession?.events ?? newExtractEventCounts();
          const readBy = extracted.readBy ?? { primary: false, fallback: false };
          await writeExtractLastRun(db, {
            model: stageModelLabel(intel, "extract"),
            // Who read the lines: the extract model, the CLI fallback after a
            // provider stop, or both ("mixed"). An estimate holds only for one.
            read_by:
              readBy.primary && readBy.fallback
                ? "mixed"
                : readBy.fallback
                  ? extractFallbackLabel(intel)
                  : stageModelLabel(intel, "extract"),
            window: runSession?.window ?? null,
            window_source: runSession?.windowSource ?? null,
            lines: extracted.examined ?? 0,
            ms: Date.now() - extractStartedAt,
            calls: extracted.calls.made,
            clean: extracted.calls.clean,
            cuts_by_rule: { ...ev.cuts },
            loops: ev.penaltyRereads,
            at: new Date().toISOString(),
            ...(extracted.read
              ? {
                  read: extracted.read.scope,
                  repeats: extracted.read.repeats,
                  left_out: extracted.read.leftOut,
                  shortened: extracted.read.shortened,
                }
              : {}),
          });
        }
        if (extracted.calls) {
          // Whether extract keeps failing run after run (stats, get_stats and
          // the session briefing report a streak of two or more).
          await noteExtractRun(db, {
            calls: extracted.calls.made,
            cleanCalls: extracted.calls.clean,
            providerAnswered: extracted.calls.providerAnswered === true,
            onlyReReads: extracted.calls.onlyReReads === true,
            provider: resolveStageProviderType(intel, "extract"),
            ...(extracted.providerStop ? { providerStop: extracted.providerStop } : {}),
          });
        }
      };
      try {
        await fencedWrite(db, extractSlot.fence, writeExtractEnd);
      } catch (err) {
        if (!(err instanceof SlotLostError)) throw err;
      }
      if (extracted.extractStopped && extracted.tokenBreach) {
        tokenBreach = extracted.tokenBreach;
        stoppedForBudget = true;
      }
    } else if (extractNow && !extractionEnabled) {
      // Policy decline, not provider-down: every conversation is examined
      // as empty through its current max sequence. An extract write: under
      // the slot, fenced.
      try {
        await fencedWrite(db, extractSlot.fence, () => advanceExtractMarksToCurrentMax(db));
      } catch (err) {
        if (!(err instanceof SlotLostError)) throw err;
        return await finish(await skipLost());
      }
    }

    // Extract is done: its step goes now, before integrate, so another run
    // can extract while this one integrates; a run that wants it gets it.
    if (holdsExtract) {
      const released = await giveBack("extract");
      holdsExtract = false;
      if (extractReturned?.yielded) {
        // This automatic run gave way to a run the person started: it says
        // so, and does no integrate either while that run is active (said
        // too, when it was asked to integrate).
        const person = await standingDownFor(db, consolidationId, "integrate");
        const why = released.handedTo ?? (person ? { ...person, step: "extract" as const } : null);
        if (why) {
          stepsBusy.push(why);
          if (integrateNow) {
            stepsBusy.push(person ?? { step: "integrate", by: why.by, since: why.since, reason: "stood-down" });
            integrateNow = false;
          }
        }
      }
    }

    // Integrate-only leaves extract marks untouched. Extract writes per-id
    // marks as it goes; the run row audits the global MIN through.
    const effectiveWatermark = await extractWatermark(db);

    // The token budget, before integrate starts (and again before every
    // further batch, below). Refused here, nothing is claimed and the facts
    // stay pending.
    if (integrateNow && parsedBudget) {
      // Same coverage as the start gate: every billed provider integrate calls.
      const refusal = latestClearingRefusal(
        await Promise.all(integrateProviders.map((p) => liveBreach(p))),
      );
      if (refusal) {
        integrateNow = false;
        // An extract stop already named the stop; otherwise integrate is where it stopped.
        if (!stoppedForBudget) budgetStopStep = "integrate";
        tokenBreach = tokenBreach ?? refusal;
        stoppedForBudget = true;
        budgetSkipped.push(budgetStepSkip("integrate", refusal));
      }
    }

    // The disk budget, checked once before integrate's first claim: refused,
    // nothing is claimed and the facts stay pending. Once begun, integrate
    // finishes its scope.
    if (integrateNow && !(await factsAllowed(db))) {
      integrateNow = false;
      diskBudget = await ceilingFacts();
    }

    // Integrate takes its step here, at its gate, never at the run's start: a
    // run still extracting does not refuse another run's integrate.
    if (integrateNow) {
      throwIfAborted(caller.abort);
      holdsIntegrate = await takeOwnStep("integrate");
      if (!holdsIntegrate) {
        integrateNow = false;
        if (!extractTook) return await busySkip();
      }
    }

    // Integrate works in batches: each claims at most `batchFacts`
    // waiting facts in said order, is committed with its own row, and has its
    // conversations' summaries written, before the next is claimed. A stop
    // loses only the batch in hand. The run's scope is fixed at its first
    // claim: as many facts as wait then, unless it hands integrate over,
    // loses it, is stopped, or the token budget refuses the next batch.
    for (let batchNo = 0; ; batchNo++) {
    if (integrateNow) {
      throwIfAborted(caller.abort);
      // Each batch has its own claim id, which is its row id: a batch whose
      // run died before its commit has no row, and any engine's
      // `releaseStrandedClaims` frees it. The first batch is the run's id.
      batchId = batchNo === 0 ? consolidationId : randomUUID();
      batchCommitted = false;
      // Ownership, recovery and claim in one transaction: a run that slept
      // between them must not release a live run's claims and take them.
      // Recovery first, so a crashed run's claims are this run's work.
      const claimed = await withTransaction(db, async () => {
        if (!(await integrateFence())) return null;
        if (batchNo === 0) {
          recoveredClaims = await releaseStrandedClaims(db, batchId);
          scopeLeft = scope = await countPendingFacts(db);
        }
        if (scopeLeft <= 0) return 0;
        return await claimForConsolidation(db, batchId, Math.min(batchFacts, scopeLeft));
      });
      if (claimed === null) {
        // The step went to another run; the committed batches stay.
        if (batchesCommitted > 0) {
          holdsIntegrate = false;
          stepsBusy.push(await lostIntegrate());
          break;
        }
        return await finish(await skipLost());
      }
      scopeLeft -= claimed;
      if (batchNo === 0) {
        // A run of several batches reports one run-level count; a run of one
        // batch reports its steps.
        severalBatches = scope > batchFacts;
        if (severalBatches) caller.onIntegrateProgress?.(0, scope, "batches");
        else caller.onIntegrateStart?.(claimed);
      }
    }
    const sessionFacts = integrateNow
      ? await getClaimedFacts(db, batchId)
      : [];
    const stepProgress = severalBatches ? undefined : caller.onIntegrateProgress;

    if (sessionFacts.length === 0) {
      // Nothing left in scope after a committed batch: the run is done.
      if (batchesCommitted > 0) break;
      // Only record an empty run when this run examined events and the
      // watermark actually advances. Integrate-only with nothing pending is
      // a PreCompact no-op — do not spam rows or pretend D was read.
      if (extractNow && effectiveWatermark > prevWatermark) {
        const onlyId =
          extractPending.length === 1 ? extractPending[0].group.ref.id : null;
        await db.prepare(
          `INSERT INTO consolidations
           (id, session_id, facts_in, facts_integrated, facts_rejected,
            entities_created, entities_linked, supersessions,
            summary, open_threads, last_event_sequence, created_at)
           VALUES (?, ?, 0, 0, 0, 0, 0, 0, NULL, NULL, ?, ?)`,
        ).run(
          consolidationId,
          onlyId,
          effectiveWatermark,
          new Date().toISOString(),
        );
      }
      // Repeats of a denied statement stored before that rule must be caught
      // on a quiet store too (a write to K: under the integrate step).
      if (integrateNow) await recomputeDeniedRepeats(db);
      if (holdsIntegrate) {
        await giveBack("integrate");
        holdsIntegrate = false;
      }
      // Backfill on the empty path too. This branch is "nothing new integrated",
      // which is exactly the state a store is in when it has a backlog and no
      // fresh input — semantic search switched on over an existing store, or a
      // previous run whose provider was down. Returning here without embedding
      // would mean the backlog only ever drains on runs that happen to have new
      // facts, which for a quiet store is never. Embeddings need no step: a
      // fact without a vector is its own queue.
      const embedding = integrateNow
        ? await embedIntegratedFacts(db, embeddingProvider, config, caller)
        : undefined;

      const extractedCount = extractPending.reduce((n, p) => n + p.facts.length, 0);
      const eventsRemaining = await remainingEvents();
      const budgetStops = budgetStopsFor(eventsRemaining);
      return await finish({
        consolidationId,
        extractionDegraded,
        factsIn: extractedCount,
        factsIntegrated: 0,
        factsRejected: 0,
        entitiesCreated: 0,
        entitiesLinked: 0,
        entitiesSkipped: 0,
        supersessions: 0,
        keptAlongside: 0,
        corroborations: 0,
        relations: [],
        eventsCopied,
        eventsRemaining,
        summary: null,
        openThreads: [],
        skipped: false,
        ...(budgetSkipped.length ? { budgetSkipped } : {}),
        examinedThrough: effectiveWatermark,
        prefixCommitted,
        ...(embedding ? { embedding } : {}),
        ...budgetStops,
      });
    }

    // Phase C: I→K integration pipeline (LLM calls happen here, outside transaction)

    // Build lookup map for O(1) access in Phase C and D
    const sessionFactMap = new Map(sessionFacts.map((f) => [f.id, f]));
    // The claimed facts with text. A row an older engine stored as nothing
    // but NULs reads blank once repaired (getClaimedFacts): it stays in the
    // claim (the fence and the run's row see it, so it is settled) and counts
    // as rejected, but no model stage, summary or record session sees it.
    const withText = sessionFacts.filter((f) => hasText(f.content));
    const projectBySession = await getProjectsForSessions(
      db,
      [...new Set(sessionFacts.map((f) => f.session_id))],
    );

    // Step 1: Classify domains. For session_facts that carry a domain_hint
    // from extraction (set by CLI/sampling providers via subdomain_hint etc.),
    // trust that directly and don't re-call the classifier. Falls through to
    // the heuristic (or configured provider) for explicit-capture facts.
    //
    // A stored hint is a model's or a client's reply, so it passes the same
    // domain rule as a classify answer (stage-shapes.ts). A hint that fails it
    // is cleared and the fact classified like an unhinted one: the hint is
    // never re-sent to a model, nor honoured verbatim by the rules. The write
    // already applies the rule; this read is for rows written before it, or
    // copied in by `import --from`.
    const knownDomains = knownDomainNames(storeVocabulary);
    const needsClassification: SessionFact[] = [];
    const autoClassified: ClassifiedFact[] = [];
    for (const f of withText) {
      if (!f.domain_hint) {
        needsClassification.push(f);
        continue;
      }
      const hints = usableHintPair(f.domain_hint, f.subdomain_hint, knownDomains);
      if (hints.domain === null) {
        needsClassification.push({ ...f, domain_hint: null, subdomain_hint: null });
        continue;
      }
      autoClassified.push({
        id: f.id,
        content: f.content,
        domain: hints.domain,
        subdomain: hints.subdomain,
      });
    }
    throwIfAborted(caller.abort);
    const explicitClassified = needsClassification.length
      ? await intelligence.classifyFacts(needsClassification)
      : [];
    // Canonicalise every domain's spelling, whatever produced it: a caller's
    // hint (which skips classification) or a provider's output. This merges
    // "Preferences" into "preferences" so one domain cannot exist twice.
    //
    // It deliberately does not coerce an unknown domain into `general`. The
    // taxonomy is open beyond the core, and the label a classifier chose is the
    // most distinctive thing about a fact that fits nothing else — discarding it
    // is the lossy step. Retrieval must therefore never depend on the label
    // matching exactly; see docs/design/data-model.md § Domains.
    //
    // A store an older engine wrote may file a name under a spelling that is
    // not in Unicode NFC; new facts join the spelling its facts already use
    // (`domainSpellings`), mapped here, before reconcile and supersession read
    // the domain's facts. A subdomain is checked again beside that spelling,
    // since the pair's byte bound counts what is written.
    const spellings = domainSpellings(await countFactsByDomain(db));
    const classified = [...autoClassified, ...explicitClassified].map((cf) => {
      const name = normaliseDomainName(cf.domain);
      const domain = spellings.get(name) ?? name;
      return {
        ...cf,
        domain,
        subdomain: domain === name ? cf.subdomain : usableSubdomain(cf.subdomain, domain),
      };
    });

    // Step 2: Build entity map. Prefer pre-extracted entities stored on the
    // session_fact (populated by stage 1's holistic extraction) — saves an LLM
    // call. This is the one place entities enter integrate: every list, stored
    // or from any provider, passes `usableEntities` here, so nothing past this
    // point sees a malformed entity. A stored list with no usable entity
    // (empty, unusable, not a list, not JSON) is asked again, and its drops are
    // not counted: the stage's answer replaces it.
    const entityMap = new Map<string, { entities: ExtractedEntity[]; skipped: number }>();
    const needsEntityExtraction: SessionFact[] = [];
    for (const sf of withText) {
      if (sf.entities_json) {
        let stored: unknown;
        try {
          stored = JSON.parse(sf.entities_json);
        } catch {
          stored = undefined;
        }
        const usable = usableEntities(stored);
        if (usable.entities.length > 0) {
          entityMap.set(sf.id, { entities: usable.entities, skipped: usable.dropped });
          continue;
        }
      }
      needsEntityExtraction.push(sf);
    }
    throwIfAborted(caller.abort);
    if (needsEntityExtraction.length > 0) {
      const extracted = await intelligence.extractEntities(needsEntityExtraction);
      for (const [id, raw] of extracted.entries()) {
        const usable = usableEntities(raw);
        entityMap.set(id, { entities: usable.entities, skipped: usable.dropped });
      }
    }

    // Domain cache shared between reconcile and supersession passes.
    // Domain scan gives both passes a consistent candidate pool and avoids re-fetching.
    // FTS5 would miss paraphrased duplicates (AND-semantics requires all terms to match).
    const domainCache = new Map<string, Fact[]>();
    const getDomainFacts = async (domain: string): Promise<Fact[]> => {
      let cached = domainCache.get(domain);
      if (!cached) {
        cached = await getFactsByDomain(db, domain);
        domainCache.set(domain, cached);
        const missing: string[] = [];
        const seen = new Set<string>();
        for (const fact of cached) {
          const id = fact.session_id;
          if (!id || projectBySession.has(id) || seen.has(id)) continue;
          seen.add(id);
          missing.push(id);
        }
        if (missing.length > 0) {
          const more = await getProjectsForSessions(db, missing);
          for (const [id, project] of more) projectBySession.set(id, project);
        }
      }
      return cached;
    };

    // Step 3: Reconcile each fact against existing knowledge
    const toIntegrate: Array<{
      sessionFactId: string;
      content: string;
      domain: string;
      subdomain: string | null;
      confidence: number;
      importance: number;
    }> = [];
    let rejected = sessionFacts.length - withText.length;
    /** Existing facts a candidate paraphrased ("enrich"). Not integrated as
     *  new facts; their scores are recomputed from the corroboration rows. */
    const enrichments: Array<{ existingFactId: string }> = [];
    // Intra-batch dedup. The value is the session fact that will receive the
    // one K. A later twin recorded in a different project does not get a
    // second K; the winner is explicit-first, then earliest created_at.
    // That choice does not reorder `classified`.
    const seenBatchContent = new Map<string, string>();
    const batchTwins: Array<{ winnerSessionFactId: string; loserSessionFactId: string }> = [];
    const absorbedTwins: Array<{
      factId: string;
      sessionFactId: string;
      verdict: ContextVerdict;
      factProject: string | null;
      candidateProject: string | null;
      reason: string;
    }> = [];
    const projectOf = (sessionId: string | null | undefined): string | null => {
      if (!sessionId) return null;
      return projectBySession.get(sessionId) ?? null;
    };
    const preferRestatementWinner = (current: SessionFact, incumbent: SessionFact): SessionFact => {
      const currentExplicit = current.source_origin === "explicit";
      const incumbentExplicit = incumbent.source_origin === "explicit";
      if (currentExplicit !== incumbentExplicit) return currentExplicit ? current : incumbent;
      if (current.created_at < incumbent.created_at) return current;
      return incumbent;
    };
    // Every current fact's wording, in every domain: one wording is one
    // current fact, across batches and runs, whatever domain each copy is
    // classified into (inside a batch, `seenBatchContent` does the same).
    const storedWording = new Map<string, { id: string; session_id: string | null }>();
    for (const fact of await listCurrentFactWordings(db)) {
      const key = normaliseForDedup(fact.content);
      if (!storedWording.has(key)) storedWording.set(key, { id: fact.id, session_id: fact.session_id });
    }
    // Captures that repeated a fact the store holds, or one this batch keeps:
    // written as `restated`, whose one effect is when the fact was last heard.
    // Only a capture that names a line the store holds, spoken by a person:
    // a capture with no line, a line the store does not hold, or the
    // assistant's or a tool's own line may be the assistant echoing a fact it
    // just read, which is not the fact being heard again (a plain duplicate,
    // no row). Read from the stored lines at integrate, so a capture stored
    // by an older engine follows the same rule.
    const personLines = await personLineIds(
      db,
      withText.flatMap((f) => (f.source_origin === "explicit" && f.source_event_id ? [f.source_event_id] : [])),
    );
    const captureNamesItsLine = (sf: SessionFact): boolean =>
      sf.source_origin === "explicit" && !!sf.source_event_id && personLines.has(sf.source_event_id);
    const restatements: Array<{
      factId: string | null;
      winnerSessionFactId: string | null;
      sessionFactId: string;
      verdict: ContextVerdict;
      factProject: string | null;
      candidateProject: string | null;
    }> = [];
    /**
     * A candidate a stored fact already says: nothing new to integrate. From
     * another project it corroborates that fact; a capture that names its line,
     * from the same (or no) project, is a restatement of it (recency only);
     * anything else leaves no row.
     */
    const recordStoredTwin = async (
      twin: { id: string; session_id: string | null },
      sessionFact: SessionFact,
    ): Promise<void> => {
      if (twin.session_id && !projectBySession.has(twin.session_id)) {
        for (const [id, project] of await getProjectsForSessions(db, [twin.session_id])) {
          projectBySession.set(id, project);
        }
      }
      const verdict = projectRelation(projectOf(sessionFact.session_id), projectOf(twin.session_id));
      const row = {
        factId: twin.id,
        sessionFactId: sessionFact.id,
        verdict,
        factProject: projectOf(twin.session_id),
        candidateProject: projectOf(sessionFact.session_id),
      };
      if (verdict === "different") absorbedTwins.push({ ...row, reason: "restatement" });
      else if (captureNamesItsLine(sessionFact)) restatements.push({ ...row, winnerSessionFactId: null });
    };

    let integrateDone = 0;
    for (const cf of classified) {
      throwIfAborted(caller.abort);
      const sessionFact = sessionFactMap.get(cf.id);
      if (!sessionFact) continue;

      // Shared normalisation with cross-batch reconcile (heuristic.ts) so
      // "I prefer coffee" vs "I prefer coffee." is consistently handled.
      const normalised = normaliseForDedup(cf.content);
      const storedTwin = storedWording.get(normalised);
      if (storedTwin) {
        await recordStoredTwin(storedTwin, sessionFact);
        rejected++;
        continue;
      }
      const incumbentId = seenBatchContent.get(normalised);
      let displacedId: string | null = null;
      if (incumbentId) {
        const incumbent = sessionFactMap.get(incumbentId);
        const relation = projectRelation(
          projectOf(sessionFact.session_id),
          projectOf(incumbent?.session_id),
        );
        if (relation === "different" && incumbent && preferRestatementWinner(sessionFact, incumbent).id === sessionFact.id) {
          // This fact becomes the single K. The incumbent is rejected below,
          // once reconcile agrees it should be integrated.
          displacedId = incumbentId;
          seenBatchContent.delete(normalised);
        } else {
          if (relation === "different" && incumbent) {
            batchTwins.push({
              winnerSessionFactId: incumbentId,
              loserSessionFactId: sessionFact.id,
            });
          } else if (captureNamesItsLine(sessionFact)) {
            // The same rule as a capture of a stored fact: a restatement of
            // the fact this batch keeps.
            restatements.push({
              factId: null,
              winnerSessionFactId: incumbentId,
              sessionFactId: sessionFact.id,
              verdict: relation,
              factProject: projectOf(incumbent?.session_id),
              candidateProject: projectOf(sessionFact.session_id),
            });
          }
          rejected++;
          continue;
        }
      }

      const domainFacts = await getDomainFacts(cf.domain);
      const decision = await intelligence.reconcile(sessionFact, domainFacts);
      integrateDone += 1;
      stepProgress?.(integrateDone, classified.length);

      if (decision.kind === "noop") {
        if (displacedId) seenBatchContent.set(normalised, displacedId);
        // A stored fact with this exact wording was caught by the wording
        // check above, so a noop here is a judgement, not a twin: no row.
        rejected++;
        continue;
      }

      if (decision.kind === "enrich") {
        // Validate the targeted ID is in our domain candidates. If the LLM
        // hallucinated an id, fall through to the add path as a safer default.
        const target = domainFacts.find((f) => f.id === decision.existingFactId);
        if (target) {
          if (displacedId) seenBatchContent.set(normalised, displacedId);
          enrichments.push({
            existingFactId: decision.existingFactId,
          });
          absorbedTwins.push({
            factId: target.id,
            sessionFactId: sessionFact.id,
            verdict: projectRelation(
              projectOf(sessionFact.session_id),
              projectOf(target.session_id),
            ),
            factProject: projectOf(target.session_id),
            candidateProject: projectOf(sessionFact.session_id),
            reason: "paraphrase (enrich)",
          });
          rejected++;
          continue;
        }
        // else: hallucinated id → treat as add
      }

      if (displacedId) {
        const idx = toIntegrate.findIndex((item) => item.sessionFactId === displacedId);
        if (idx >= 0) toIntegrate.splice(idx, 1);
        rejected++;
        batchTwins.push({
          winnerSessionFactId: sessionFact.id,
          loserSessionFactId: displacedId,
        });
      }
      seenBatchContent.set(normalised, cf.id);
      // Confidence/importance: explicit captures carry their own values; for
      // inferred facts the extraction signals are the most informative input.
      // Precedence: explicit > LLM signal > default.
      const resolvedConfidence =
        sessionFact.confidence ??
        sessionFact.confidence_signal ??
        DEFAULT_CONFIDENCE;
      // Resolution order, per data-model.md: the assistant's explicit value, a
      // provider's signal, the domain's default, then the neutral baseline.
      //
      // The domain default is applied HERE rather than at capture because this
      // is the first point the domain is actually known. capture_fact resolves
      // it from the caller's domain_hint, which callers rarely pass — so for an
      // ordinary capture the config layer never fired and everything landed on
      // DEFAULT_IMPORTANCE. Keying off the classified domain is what makes the
      // documented order real.
      const resolvedImportance =
        sessionFact.importance ??
        sessionFact.importance_signal ??
        // Keyed by the normalised name: the written spelling may be an older store's.
        defaultsByDomain[normaliseDomainName(cf.domain)] ??
        DEFAULT_IMPORTANCE;
      toIntegrate.push({
        sessionFactId: cf.id,
        content: cf.content,
        domain: cf.domain,
        subdomain: cf.subdomain,
        confidence: resolvedConfidence,
        importance: resolvedImportance,
      });
    }

    // The run row carries this id when every fact this batch belongs to one
    // conversation. Mixed batches leave it null — per-session rolling
    // summaries are written as satellite consolidations rows below, not
    // dropped.
    const uniqueSessionIds = new Set(withText.map((f) => f.session_id));
    const recordSessionId =
      uniqueSessionIds.size === 1 ? [...uniqueSessionIds][0] : null;

    // Step 4: Detect supersessions (outside transaction — may involve LLM)
    // A candidate is judged against what would be current when it was said:
    // the stored facts of its domain, plus the facts this run will write that
    // were said before it, minus anything this run has already replaced. So
    // "sold the car" replaces "drives a Fiat" whether the two arrive in
    // separate runs or in one import.
    //
    // sessionFactId → what it replaces: a stored fact's id, or the candidate
    // id of an earlier fact of this run (`runFactIds`), resolved to that
    // fact's id once it is written.
    const supersessionMap = new Map<string, string>();
    const alreadySuperseded = new Set<string>(); // ids already replaced in this run
    const claimedBy = new Map<string, string>(); // replaced id → session of the fact that replaced it
    const runFacts: Fact[] = []; // facts this run will write, in said order, under their candidate ids
    const runFactIds = new Set<string>();
    // Said order, not extract order: "earlier" must mean earlier in the
    // conversation. The one order the claim uses too (`compareSaidOrder`), so
    // a batch's cut never reorders facts said at the same time.
    // Insertion order is the claimed facts' read position (getClaimedFacts
    // reads them by creation time, then rowid).
    const readPosition = new Map(sessionFacts.map((f, i) => [f.id, i]));
    const ordered = (id: string) => ({ ...sessionFactMap.get(id)!, seq: readPosition.get(id)! });
    toIntegrate.sort((a, b) => compareSaidOrder(ordered(a.sessionFactId), ordered(b.sessionFactId)));
    // Wordings the user denied. A repeat of one may not retire another fact:
    // it is kept alongside as uncertain, so both stay current until the user
    // settles it.
    const denied = await deniedWordings(db);
    // Track supersession intents that were dropped because another candidate
    // in the same batch claimed the target first. Surfaced via openThreads so
    // the user knows their contradiction signal was partially lost.
    // Replacement clashes: this candidate wanted to replace a fact another
    // candidate replaced first. Kept as an independent fact, and recorded as
    // an open conflict with whatever now holds that place.
    const clashes: Array<{
      sessionFactId: string;
      targetId: string;
      targetedContent: string;
      factProject: string | null;
      why: string;
    }> = [];
    const pendingRelations: Array<{
      sessionFactId: string;
      kind: FactRelationKind;
      relatedFactId: string;
      verdict: ContextVerdict;
      basis: SupersessionBasis | null;
      reason: string;
      decidedBy: SourceQuality | null;
      factProject: string | null;
      candidateProject: string | null;
    }> = [];
    let keptAlongside = 0;
    const recordedProject = (sessionId: string | null | undefined): string | null => {
      if (!sessionId) return null;
      return projectBySession.get(sessionId) ?? null;
    };

    // toIntegrate is in said order. The first candidate to replace a fact
    // wins; later candidates are shown its replacement instead.
    // The candidate pool is the domain scan. The project each fact was
    // recorded in is evidence on the decision, not a filter on that pool.
    const conditionsByDomain = new Map<string, Map<string, string>>();
    // A fact of this run, as later candidates see it before it is written.
    const runFactOf = (item: (typeof toIntegrate)[number], sessionFact: SessionFact): Fact => ({
      id: item.sessionFactId,
      content: item.content,
      domain: item.domain,
      subdomain: item.subdomain,
      confidence: item.confidence,
      importance: item.importance,
      source_type: "conversation",
      source_tool: sessionFact.source_tool,
      source_id: null,
      status: "active",
      superseded_by: null,
      is_latest: true,
      created_at: sessionFact.created_at,
      valid_from: sessionFact.valid_from_hint ?? null,
      valid_until: null,
      system_retired_at: null,
      session_id: sessionFact.session_id,
      capture_context: sessionFact.capture_context ?? null,
      access_count: 0,
      source_quality: sessionFact.source_quality,
      speaker_role: sessionFact.speaker_role,
      speaker: sessionFact.speaker,
      said_at: sessionFact.said_at,
    });
    // Batched decisions. A provider that judges several facts per call is
    // asked for the next facts of the same domain and project, in said
    // order. Each fact is judged against the same candidate list a
    // one-at-a-time run would build for it (the candidates of the first,
    // plus the batch's earlier facts); the prompt also shows the batch's
    // other new facts. Only the call moves earlier; every decision below is
    // still applied one fact at a time in said order. Facts of other domains
    // are skipped over: a decision reads only its own domain's state.
    const batchLimit = intelligence.detectSupersessionBatch
      ? Math.max(1, Math.floor(intelligence.supersessionBatchLimit?.() ?? 1))
      : 1;
    const decided = new Map<
      string,
      {
        result: SupersessionCandidate | null;
        context: SupersessionContext;
        /** Ids of the facts this one was judged against. */
        listed: Set<string>;
        /** Ids of the new facts of its batch. */
        batch: Set<string>;
      }
    >();
    // sessionFactId → the later facts of its batch. When a fact of a batch
    // replaces something, those were judged against a list that still held
    // it; their decisions are dropped and they are asked again, so each is
    // judged against the list a one-fact-at-a-time run would build.
    const laterInBatch = new Map<string, string[]>();
    const decideBatch = async (
      start: number,
      firstShown: Fact[],
      firstProject: string | null,
    ): Promise<void> => {
      const first = toIntegrate[start]!;
      const members: Array<(typeof toIntegrate)[number]> = [];
      for (let j = start; j < toIntegrate.length && members.length < batchLimit; j++) {
        const next = toIntegrate[j]!;
        if (next.domain !== first.domain) continue;
        const nextProject = recordedProject(sessionFactMap.get(next.sessionFactId)?.session_id);
        if (projectKey(nextProject) !== projectKey(firstProject)) break;
        members.push(next);
      }
      const items: SupersessionBatchItem[] = [];
      const earlier: Fact[] = [];
      for (const member of members) {
        const sessionFact = sessionFactMap.get(member.sessionFactId);
        const memberProject = recordedProject(sessionFact?.session_id);
        const existingFacts = [...firstShown, ...earlier];
        const verdicts = new Map<string, ContextVerdict>();
        const projects = new Map<string, string | null>();
        for (const existing of existingFacts) {
          const existingProject = recordedProject(existing.session_id);
          verdicts.set(existing.id, projectRelation(memberProject, existingProject));
          projects.set(existing.id, projectKey(existingProject));
        }
        items.push({
          newFact: {
            id: member.sessionFactId,
            content: member.content,
            domain: member.domain,
            subdomain: member.subdomain,
          },
          existingFacts,
          context: { project: projectKey(memberProject), verdicts, projects },
        });
        if (sessionFact) earlier.push(runFactOf(member, sessionFact));
      }
      const results = await intelligence.detectSupersessionBatch!(items);
      const batch = new Set(members.map((m) => m.sessionFactId));
      members.forEach((member, index) => {
        decided.set(member.sessionFactId, {
          result: results[index] ?? null,
          context: items[index]!.context,
          listed: new Set(items[index]!.existingFacts.map((f) => f.id)),
          batch,
        });
        laterInBatch.set(
          member.sessionFactId,
          members.slice(index + 1).map((m) => m.sessionFactId),
        );
      });
    };
    let supersedeSeen = 0;
    for (const [itemIndex, item] of toIntegrate.entries()) {
      // One provider call per fact (or per batch) once anything is
      // comparable: a long run must still stop when asked.
      throwIfAborted(caller.abort);
      stepProgress?.(supersedeSeen, toIntegrate.length, "supersede");
      supersedeSeen += 1;
      const sessionFact = sessionFactMap.get(item.sessionFactId);
      const stored = await getDomainFacts(item.domain);
      const candidates = [
        ...stored,
        ...runFacts.filter((fact) => fact.domain === item.domain),
      ].filter((fact) => !alreadySuperseded.has(fact.id));
      const factProject = recordedProject(sessionFact?.session_id);
      const verdicts = new Map<string, ContextVerdict>();
      const projects = new Map<string, string | null>();
      for (const existing of candidates) {
        const candidateProject = recordedProject(existing.session_id);
        verdicts.set(existing.id, projectRelation(factProject, candidateProject));
        projects.set(existing.id, projectKey(candidateProject));
      }
      const context: SupersessionContext = {
        project: projectKey(factProject),
        verdicts,
        projects,
      };
      const candidate = {
        id: item.sessionFactId,
        content: item.content,
        domain: item.domain,
        subdomain: item.subdomain,
      };
      // The provider judges the candidate against what a reader would see:
      // an existing fact the user said holds only in a stated situation is
      // shown with that situation, so "lives in Leeds" is not read as
      // replacing "lives in Bath (applies: for tax purposes)".
      let conditions = conditionsByDomain.get(item.domain);
      if (!conditions) {
        // Only a stored fact can carry a condition: the user sets one on a
        // fact they were shown.
        conditions = await conditionsFor(
          db,
          stored.map((c) => c.id),
        );
        conditionsByDomain.set(item.domain, conditions);
      }
      const shown =
        conditions.size === 0
          ? candidates
          : candidates.map((c) =>
              conditions!.has(c.id)
                ? { ...c, content: withCondition(c.content, conditions!.get(c.id)) }
                : c,
            );
      let result: SupersessionCandidate | null;
      let decidedContext = context;
      if (batchLimit > 1) {
        if (!decided.has(item.sessionFactId)) {
          await decideBatch(itemIndex, shown, factProject);
        }
        const cached = decided.get(item.sessionFactId)!;
        decided.delete(item.sessionFactId);
        result = cached.result;
        decidedContext = cached.context;
        // Facts in one prompt can sway each other: a judge may give an old
        // fact to the later of two facts that both replace it ("sold the
        // Fiat", "bought a Skoda") and leave the earlier with nothing. One at
        // a time, the earlier would have taken it. So when this fact got
        // nothing and a later fact of its batch claims to replace a fact on
        // this fact's list (not a new fact of the batch, and not a claim
        // that the two coexist or that it cannot tell), this fact is asked
        // again on its own. At most one extra call per fact, and none for a
        // fact already decided by a call of its own. This repairs only the
        // empty result; other ways a batch can change a decision are
        // accepted.
        if (!result && !cached.context.judgedAlone) {
          const claimedLater = (laterInBatch.get(item.sessionFactId) ?? []).some((later) => {
            const claim = decided.get(later)?.result;
            if (!claim) return false;
            if (claim.basis === "coexists" || claim.basis === "uncertain") return false;
            return cached.listed.has(claim.existingFactId) && !cached.batch.has(claim.existingFactId);
          });
          if (claimedLater) {
            result = await intelligence.detectSupersession(candidate, shown, context);
            decidedContext = context;
          }
        }
      } else {
        result = await intelligence.detectSupersession(candidate, shown, context);
      }
      // Intentional: confidence is NOT compared here. A low-confidence new fact
      // with a clear negation marker ("I no longer prefer X") can supersede a
      // high-confidence prior. The negation signal is itself strong evidence
      // of a belief update; requiring confidence parity would make it impossible
      // for tentative corrections to update stale knowledge.
      const decidedBy = decidedContext.answeredBy ?? result?.source_quality ?? null;
      const proposedId = result?.existingFactId;
      const proposedVerdict = proposedId ? verdicts.get(proposedId) : undefined;
      if (result && proposedId) {
        const repeatsDenial = denied.has(normaliseForDedup(item.content));
        // What integrate would decide for this proposal on its own.
        const wouldAccept =
          result.basis === "coexists" ? false
          : result.basis === "uncertain" ? false
          : proposedVerdict !== "different" ? true
          : isReplacementBasis(result.basis) ? true
          : NEGATION_WORDS.test(item.content);
        // Only a held replacement is unsettled. A repeat the provider says
        // coexists with the other fact is not in conflict with it; the
        // repeat is already capped by the denial of its wording.
        const basis = repeatsDenial && wouldAccept ? "uncertain" : result.basis;
        const accept = repeatsDenial ? false : wouldAccept;
        // A provider may name a fact this run already replaced, which is no
        // longer among the candidates it was shown.
        const related =
          candidates.find((c) => c.id === proposedId) ??
          stored.find((c) => c.id === proposedId) ??
          runFacts.find((c) => c.id === proposedId);
        const given = result.reason.trim() !== "" ? result.reason : "no reason returned";
        // A replacement integrate would have made, held back because the
        // candidate repeats a denied statement. The provider's basis is kept
        // as given ("none" when it gave none), so the user confirming the
        // repeat can apply exactly that (fact-checks.ts).
        const reason =
          repeatsDenial && wouldAccept
            ? `${HELD_FOR_DENIAL}${result.basis ?? "none"}: ${given}`
            : given;
        if (accept) {
          if (!alreadySuperseded.has(proposedId)) {
            supersessionMap.set(item.sessionFactId, proposedId);
            alreadySuperseded.add(proposedId);
            // The rest of this fact's batch was judged with proposedId still
            // in its list: ask again from the list as it now stands.
            for (const later of laterInBatch.get(item.sessionFactId) ?? []) {
              decided.delete(later);
            }
            if (sessionFact) claimedBy.set(proposedId, sessionFact.session_id);
            pendingRelations.push({
              sessionFactId: item.sessionFactId,
              kind: "supersedes",
              relatedFactId: proposedId,
              verdict: proposedVerdict ?? "not_comparable",
              basis: basis ?? null,
              reason,
              decidedBy,
              factProject,
              candidateProject: recordedProject(related?.session_id),
            });
          } else if (claimedBy.get(proposedId) !== sessionFact?.session_id) {
            clashes.push({
              sessionFactId: item.sessionFactId,
              targetId: proposedId,
              targetedContent: related?.content ?? proposedId,
              factProject,
              why: "another candidate in the same run replaced it first",
            });
          }
          // Else: two statements of one conversation replaced the same fact
          // ("sold the Fiat", "bought a Skoda"). They agree, so the second is
          // kept as a fact of its own with nothing to settle.
        } else {
          keptAlongside += 1;
          pendingRelations.push({
            sessionFactId: item.sessionFactId,
            kind: "kept_alongside",
            relatedFactId: proposedId,
            verdict: proposedVerdict ?? "not_comparable",
            basis: basis ?? null,
            reason,
            decidedBy,
            factProject,
            candidateProject: recordedProject(related?.session_id),
          });
        }
      }

      if (proposedVerdict !== "different") {
        let best: { id: string; similarity: number } | null = null;
        for (const existing of candidates) {
          if (existing.id === proposedId) continue;
          if (verdicts.get(existing.id) !== "different") continue;
          const similarity = jaccardSimilarity(item.content, existing.content);
          if (similarity < SUPERSESSION_JACCARD_MIN) continue;
          if (!best || similarity > best.similarity) best = { id: existing.id, similarity };
        }
        if (best) {
          const related = candidates.find((c) => c.id === best.id);
          const pct = (best.similarity * 100).toFixed(0);
          let reason = `no supersession proposed; overlap ${pct}%`;
          if (NEGATION_WORDS.test(item.content)) reason += "; lexical trigger fired";
          pendingRelations.push({
            sessionFactId: item.sessionFactId,
            kind: "overlap_noted",
            relatedFactId: best.id,
            verdict: "different",
            basis: null,
            reason,
            decidedBy,
            factProject,
            candidateProject: recordedProject(related?.session_id),
          });
        }
      }

      if (sessionFact) {
        runFactIds.add(item.sessionFactId);
        runFacts.push(runFactOf(item, sessionFact));
      }
    }
    if (toIntegrate.length > 0) {
      stepProgress?.(toIntegrate.length, toIntegrate.length, "supersede");
    }
    let supersessionCount = supersessionMap.size;

    const integratedFacts: Fact[] = [];

    // Phase D: Write results in a transaction. A later batch that finds its
    // step gone at the fence writes nothing and ends the loop; the committed
    // batches stay (the first batch's loss is a skip, in the catch below).
    const writeResults = await withTransaction(db, async () => {
      // Fence. Everything above was decided against a snapshot of K. If this
      // run lost the lock, or another run took its claims, writing now would
      // duplicate facts or fork a supersession chain. Checked first, inside
      // the transaction, so the batch is written whole or not at all.
      if (
        !(await integrateFence()) ||
        (await countClaimedFacts(db, batchId)) !== sessionFacts.length
      ) {
        throw new IntegrateLockLostError();
      }
      let entitiesCreated = 0;
      let entitiesLinked = 0;
      let entitiesSkipped = 0;
      const factIdBySessionFact = new Map<string, string>();
      // A fact of this run was named by its candidate id while the run
      // decided; it has a fact id once written. Said order guarantees the
      // earlier fact is written before whatever replaces or relates to it.
      const storedId = (id: string): string =>
        runFactIds.has(id) ? (factIdBySessionFact.get(id) ?? id) : id;

      // Ensure all unique domains exist once, before the per-fact loop
      const uniqueDomains = new Set(toIntegrate.map((item) => item.domain));
      for (const domain of uniqueDomains) {
        await ensureDomain(db, domain);
      }

      for (const item of toIntegrate) {
        const sessionFact = sessionFactMap.get(item.sessionFactId)!;

        // Write provenance source linking integrated fact back to its session_fact
        // (and through session_fact_sources, to the originating events).
        const source = await createSource(db, {
          type: "session-fact",
          tool_id: sessionFact.source_tool,
          raw_content: sessionFact.content,
          metadata: {
            session_fact_id: sessionFact.id,
            session_id: sessionFact.session_id,
            source_origin: sessionFact.source_origin,
          },
        });

        const replaces = supersessionMap.get(item.sessionFactId);
        let supersededId = replaces === undefined ? undefined : storedId(replaces);
        if (supersededId && !(await isFactActive(db, supersededId))) {
          // Only an active fact can be superseded. Keep the new fact as an
          // independent one and say so, as for a supersede another candidate won.
          // The target was replaced between this run's read and its write.
          // Whatever holds its place now was not the fact the provider was
          // asked to replace, so the pair is recorded as unsettled: a hedge
          // and one question cost less than two contradictory facts stated
          // plainly.
          clashes.push({
            sessionFactId: item.sessionFactId,
            targetId: supersededId,
            targetedContent:
              (await getDomainFacts(item.domain)).find((f) => f.id === supersededId)?.content ??
              runFacts.find((f) => f.id === replaces)?.content ??
              supersededId,
            factProject: recordedProject(sessionFact.session_id),
            why: "it had already been replaced when this run wrote",
          });
          const at = pendingRelations.findIndex(
            (r) => r.sessionFactId === item.sessionFactId && r.kind === "supersedes",
          );
          if (at >= 0) pendingRelations.splice(at, 1);
          supersessionMap.delete(item.sessionFactId);
          supersessionCount -= 1;
          supersededId = undefined;
        }

        // Capture context: prefer the LLM-derived hint over the explicit one.
        const captureContext =
          sessionFact.capture_context ?? null;

        // World time if extract stated a real ISO day; explicit null if not.
        // Do not omit the field — insertFact would then default to now, and a
        // past event would look as if it became true at integration.
        const validFrom = sessionFact.valid_from_hint;

        const integratedFact = supersededId
          ? await supersedeFact(db, supersededId, {
              content: item.content,
              domain: item.domain,
              subdomain: item.subdomain,
              confidence: item.confidence,
              importance: item.importance,
              source_type: "conversation",
              source_tool: sessionFact.source_tool,
              source_id: source.id,
              session_id: sessionFact.session_id,
              capture_context: captureContext,
              source_quality: sessionFact.source_quality,
              speaker_role: sessionFact.speaker_role,
              speaker: sessionFact.speaker,
              said_at: sessionFact.said_at,
              valid_from: validFrom,
            }, {
              // Fourth clock is config-gated: simple mode (the default) never
              // writes system_retired_at. Bi-temporal mode stamps the instant
              // the system retracted belief in the old fact.
              retireSystemTime: config?.temporal?.mode === "bitemporal",
            })
          : await insertFact(db, {
              content: item.content,
              domain: item.domain,
              subdomain: item.subdomain,
              confidence: item.confidence,
              importance: item.importance,
              source_type: "conversation",
              source_tool: sessionFact.source_tool,
              source_id: source.id,
              session_id: sessionFact.session_id,
              capture_context: captureContext,
              source_quality: sessionFact.source_quality,
              speaker_role: sessionFact.speaker_role,
              speaker: sessionFact.speaker,
              said_at: sessionFact.said_at,
              valid_from: validFrom,
            });
        integratedFacts.push(integratedFact);
        factIdBySessionFact.set(item.sessionFactId, integratedFact.id);

        // Link entities (already checked by `usableEntities` in Step 2). Skips
        // are counted here, for a fact this run wrote, so a duplicate fact or
        // a rolled-back run counts nothing.
        const entityEntry = entityMap.get(item.sessionFactId);
        if (entityEntry) {
          entitiesSkipped += entityEntry.skipped;
          const factId = integratedFact.id;
          const resolvedIds: string[] = [];
          const resolvedEntities: Entity[] = [];

          for (const entity of entityEntry.entities) {
            let resolved: Entity | null = null;

            // LLM-resolved existing entity — validate the id, fall through if
            // hallucinated.
            if (entity.existing_id) {
              resolved = await getEntityById(db, entity.existing_id);
            }

            if (!resolved) {
              const created = await findOrCreateEntity(db, {
                type: entity.type,
                name: entity.name,
              });
              if (created.created) entitiesCreated++;
              resolved = created.entity;
            }

            resolvedIds.push(resolved.id);
            resolvedEntities.push(resolved);
            await linkFactEntity(db, factId, resolved.id, entity.relationship);
            entitiesLinked++;
          }

          await recordSameAsForLinkedFoldPair(db, resolvedEntities);

          // Create entity-entity edges for co-occurring entities (using cached IDs).
          // co_mentioned is undirected — canonicalise by putting smaller id first
          // so (A, B) and (B, A) collapse to one row. Skip a pair that the said
          // rule just united: identity is not co-mention.
          for (let i = 0; i < resolvedIds.length; i++) {
            for (let j = i + 1; j < resolvedIds.length; j++) {
              // Two mentions that resolved to one entity are not a co-mention
              // of itself (a self-edge is invalid in the graph).
              if (resolvedIds[i] === resolvedIds[j]) continue;
              if (isSaidFoldIdentityPair(resolvedEntities[i]!, resolvedEntities[j]!)) {
                continue;
              }
              const [a, b] = resolvedIds[i] < resolvedIds[j]
                ? [resolvedIds[i], resolvedIds[j]]
                : [resolvedIds[j], resolvedIds[i]];
              await upsertEntityEdge(db, a, b, "co_mentioned");
            }
          }
        }

        // Mark the subject, where it can be known without guessing.
        //
        // Outside the `entityEntry` branch above deliberately: a fact can
        // be about the user and name nobody at all ("The user prefers dark
        // mode"), which is precisely the fact that most needs an anchor and the
        // one an extractor returns nothing for.
        //
        // Only the deterministic self-case is handled here. Third-party
        // subjects come from the provider's entity list (subject_of). A wrong
        // automatic guess is worse than a mention-only link.
        if (isAboutTheUser(integratedFact.content)) {
          await linkFactEntity(db, integratedFact.id, (await ensureSelfEntity(db)).id, SUBJECT_OF);
          entitiesLinked++;
        }

        // Named speaker is source, not subject. Link only when the person
        // already exists — do not mint an entity from a Teams display name.
        if (sessionFact.speaker) {
          const family = await resolveEntityFamily(db, sessionFact.speaker);
          const persons = family.filter(
            (e) => foldEntityToken(e.type) === "person",
          );
          const speakerEntity = pickUtteredByPerson(persons, sessionFact.speaker);
          if (speakerEntity) {
            await linkFactEntity(db, integratedFact.id, speakerEntity.id, UTTERED_BY);
            entitiesLinked++;
          }
        } else if (sessionFact.speaker_role === "user") {
          // Unnamed user-channel speech is said by the store's owner.
          // Do not write speaker "self" or "the user" — the link is the id.
          await linkFactEntity(
            db,
            integratedFact.id,
            (await ensureSelfEntity(db)).id,
            UTTERED_BY,
          );
          entitiesLinked++;
        }
      }

      const relations: ConsolidationRelation[] = [];
      for (const rel of pendingRelations) {
        const factId = factIdBySessionFact.get(rel.sessionFactId);
        if (!factId) continue;
        const relatedFactId = storedId(rel.relatedFactId);
        const written = await insertFactRelation(db, {
          consolidationId: batchId,
          factId,
          relatedFactId,
          sessionFactId: rel.sessionFactId,
          kind: rel.kind,
          contextVerdict: rel.verdict,
          factProject: rel.factProject,
          candidateProject: rel.candidateProject,
          basis: rel.basis,
          reason: rel.reason,
          decidedBy: rel.decidedBy,
        });
        relations.push({
          kind: rel.kind,
          fact_id: factId,
          related_fact_id: relatedFactId,
          context_verdict: rel.verdict,
          // The reason as stored: the payload and the row are one value.
          reason: written.reason,
        });
      }

      // A clash is state: a relation between the kept fact and the current
      // fact at the end of the target's chain. It stays until the user
      // settles it or one side is replaced (open-conflicts.ts).
      for (const clash of clashes) {
        const factId = factIdBySessionFact.get(clash.sessionFactId);
        const holder = await currentHeadOf(db, storedId(clash.targetId));
        if (!factId || !holder || holder === factId) continue;
        const written = await insertFactRelation(db, {
          consolidationId: batchId,
          factId,
          relatedFactId: holder,
          sessionFactId: clash.sessionFactId,
          kind: "kept_alongside",
          contextVerdict: "not_comparable",
          factProject: clash.factProject,
          candidateProject: null,
          basis: "uncertain",
          reason: `${REPLACEMENT_CLASH}would have replaced "${clash.targetedContent}", but ${clash.why}`,
          decidedBy: null,
        });
        relations.push({
          kind: "kept_alongside",
          fact_id: factId,
          related_fact_id: holder,
          context_verdict: "not_comparable",
          reason: written.reason,
        });
      }

      const writeCorroboration = async (row: {
        factId: string;
        sessionFactId: string;
        verdict: ContextVerdict;
        factProject: string | null;
        candidateProject: string | null;
        reason: string;
      }) => {
        const written = await insertFactRelation(db, {
          consolidationId: batchId,
          factId: row.factId,
          relatedFactId: null,
          sessionFactId: row.sessionFactId,
          kind: "corroborated_by",
          contextVerdict: row.verdict,
          factProject: row.factProject,
          candidateProject: row.candidateProject,
          basis: null,
          reason: row.reason,
          decidedBy: null,
        });
        relations.push({
          kind: "corroborated_by",
          fact_id: row.factId,
          related_fact_id: null,
          context_verdict: row.verdict,
          reason: written.reason,
        });
      };
      for (const twin of batchTwins) {
        const factId = factIdBySessionFact.get(twin.winnerSessionFactId);
        if (!factId) continue;
        const winner = sessionFactMap.get(twin.winnerSessionFactId);
        const loser = sessionFactMap.get(twin.loserSessionFactId);
        await writeCorroboration({
          factId,
          sessionFactId: twin.loserSessionFactId,
          verdict: "different",
          factProject: projectOf(winner?.session_id),
          candidateProject: projectOf(loser?.session_id),
          reason: "restatement",
        });
      }
      for (const twin of absorbedTwins) await writeCorroboration(twin);
      // A capture that named its line and repeated a fact: its one effect is
      // when the fact was last heard. Not evidence (no confidence, no
      // corroboration count), and not a decision a reader lists (kept out of
      // the run's relations, search, entity and inspect payloads, and the
      // conflict briefing's last-touched).
      for (const r of restatements) {
        const factId = r.factId ?? (r.winnerSessionFactId ? factIdBySessionFact.get(r.winnerSessionFactId) : undefined);
        if (!factId) continue;
        await insertFactRelation(db, {
          consolidationId: batchId,
          factId,
          relatedFactId: null,
          sessionFactId: r.sessionFactId,
          kind: "restated",
          contextVerdict: r.verdict,
          factProject: r.factProject,
          candidateProject: r.candidateProject,
          basis: null,
          reason: "capture_repeat",
          decidedBy: null,
        });
      }

      // Confidence is derived from the evidence rows, never accumulated: a
      // paraphrase (enrich) adds a corroboration row, and the score is
      // recomputed from all rows, so a rerun cannot inflate it.
      await recomputeConfidence(db, [
        ...integratedFacts.map((f) => f.id),
        ...enrichments.map((e) => e.existingFactId),
        // Every fact a decision row names: corroboration raises it.
        ...relations.flatMap((r) =>
          r.related_fact_id ? [r.fact_id, r.related_fact_id] : [r.fact_id],
        ),
      ]);
      // Repeats of a denied statement ask first. Returns at once when the
      // store holds no denials; otherwise one scan of current facts.
      await recomputeDeniedRepeats(db);

      // Insert consolidation record
      await db.prepare(
        `INSERT INTO consolidations
         (id, session_id, facts_in, facts_integrated, facts_rejected,
          entities_created, entities_linked, supersessions,
          summary, open_threads, last_event_sequence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        batchId,
        recordSessionId,
        sessionFacts.length,
        toIntegrate.length,
        rejected,
        entitiesCreated,
        entitiesLinked,
        supersessionCount,
        null, // summary filled below
        null,
        effectiveWatermark,
        new Date().toISOString(),
      );

      return { entitiesCreated, entitiesLinked, entitiesSkipped, relations };
    }).catch((err: unknown) => {
      if (err instanceof IntegrateLockLostError && batchesCommitted > 0) return null;
      throw err;
    });
    if (writeResults === null) {
      await db.prepare(
        `UPDATE session_facts SET consolidation_id = NULL WHERE consolidation_id = ?`,
      ).run(batchId);
      holdsIntegrate = false;
      stepsBusy.push(await lostIntegrate());
      break;
    }
    batchCommitted = true;
    batchesCommitted += 1;
    // Classify and entities ran before the commit (Phase C): the meter holds
    // them all, this batch's and every committed batch's before it.
    committedFallback = meter.rulesFallback();
    // What the committed rows now hold, summed over this run's batches: every
    // exit after this point reports it.
    const before = committedCounts as CommittedCounts | null;
    committedCounts = {
      factsIn: (before?.factsIn ?? 0) + sessionFacts.length,
      factsIntegrated: (before?.factsIntegrated ?? 0) + toIntegrate.length,
      factsRejected: (before?.factsRejected ?? 0) + rejected,
      entitiesCreated: (before?.entitiesCreated ?? 0) + writeResults.entitiesCreated,
      entitiesLinked: (before?.entitiesLinked ?? 0) + writeResults.entitiesLinked,
      entitiesSkipped: (before?.entitiesSkipped ?? 0) + writeResults.entitiesSkipped,
      supersessions: (before?.supersessions ?? 0) + supersessionCount,
      keptAlongside: (before?.keptAlongside ?? 0) + keptAlongside,
      corroborations:
        (before?.corroborations ?? 0) +
        writeResults.relations.filter((row) => row.kind === "corroborated_by").length,
      relations: [...(before?.relations ?? []), ...writeResults.relations],
    };
    claimedCommitted += sessionFacts.length;
    batchSessions.push(recordSessionId);

    // Generate summaries (non-critical — don't lose a successful consolidation
    // on failure). One conversation updates the run row. Several conversations
    // leave the run row as the watermark clock and insert a summary row per
    // conversation, stamped when it is written, so the next extract of that
    // conversation reads the newest summary.
    //
    // Still under the integrate step: a conversation's rolling summary has
    // one owner. Its prior is read, summarised and written while no other run
    // can summarise it, so the newest summary is always written from the one
    // before it; another run's integrate waits these minutes. A summary row
    // also carries the conversation's whole current situation, read in the
    // same write after extract's commit lock (so any version reads it as the
    // situation, 0.60.x included), with the closed topics given so far marked
    // `given`: each closed topic reaches a summary. A summary written after
    // the step was lost is dropped.
    const summaryOf = async (
      sessionId: string,
      facts: SessionFact[],
      integrated: Fact[],
    ): Promise<{ summary: string; openThreads: string[]; given: TopicSegment[] }> => {
      // The conversation's newest summary other than this batch's own row: an
      // earlier batch's, so each batch builds on the one before it.
      const prior = await latestSessionSummaryRow(db, sessionId, batchId);
      const given = await closedGistsSince(db, sessionId);
      const gists = given.map((s) => s.gist);
      // The summary is built from stored pieces: a closed topic's gist from
      // segments an older engine stored can hold a NUL (JSON keeps it escaped).
      // Made storable once, here, so the stored rows and the run's result
      // carry one value.
      const storable = (summary: string, openThreads: string[]) => ({
        summary: storableText(summary),
        openThreads: openThreads.map((t) => storableText(t)),
        given,
      });
      // The one owner of a conversation that integrated nothing: no provider is
      // asked; the prior summary, its open threads and the closed topics carry over.
      if (integrated.length === 0) {
        return storable(carriedSummary(prior?.summary ?? null, gists), prior?.openThreads ?? []);
      }
      const result = await intelligence.summarise(facts, integrated, prior?.summary ?? null, gists);
      return storable(result.summary, result.openThreads);
    };
    let summaryText: string | null = null;
    let threads: string[] = [];
    if (recordSessionId) {
      try {
        stepProgress?.(0, 1, "summarise");
        const summaryResult = await summaryOf(recordSessionId, withText, integratedFacts);
        stepProgress?.(1, 1, "summarise");
        await fencedWrite(db, integrateFence, async () => {
          await lockExtractCommit(db);
          const situation = await summarySituation(db, recordSessionId, summaryResult.given);
          await db.prepare(
            `UPDATE consolidations
             SET summary = ?, open_threads = ?, now = ?, now_start_sequence = ?, now_referents = ?, segments = ?
             WHERE id = ?`,
          ).run(
            summaryResult.summary,
            JSON.stringify(summaryResult.openThreads),
            situation?.now ?? null,
            situation?.now_start_sequence ?? null,
            situation?.now_referents ?? null,
            situation?.segments ?? null,
            batchId,
          );
        });
        summaryText = summaryResult.summary;
        threads = summaryResult.openThreads;
      } catch (err) {
        // A billed call with no run is a bug, not a missing summary.
        if (err instanceof RunMeterMissingError) throw err;
        // Non-critical: the run stands without its summary.
      }
    } else {
      let summarised = 0;
      for (const sessionId of uniqueSessionIds) {
        stepProgress?.(summarised, uniqueSessionIds.size, "summarise");
        summarised += 1;
        const factsFor = withText.filter((f) => f.session_id === sessionId);
        const integratedFor = integratedFacts.filter(
          (f) => f.session_id === sessionId,
        );
        try {
          const summaryResult = await summaryOf(sessionId, factsFor, integratedFor);
          await fencedWrite(db, integrateFence, async () => {
            await lockExtractCommit(db);
            const situation = await summarySituation(db, sessionId, summaryResult.given);
            await db.prepare(
              `INSERT INTO consolidations
               (id, session_id, facts_in, facts_integrated, facts_rejected,
                entities_created, entities_linked, supersessions,
                summary, open_threads, last_event_sequence, created_at,
                now, now_start_sequence, now_referents, segments)
               VALUES (?, ?, 0, 0, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              randomUUID(),
              sessionId,
              summaryResult.summary,
              JSON.stringify(summaryResult.openThreads),
              effectiveWatermark,
              new Date().toISOString(),
              situation?.now ?? null,
              situation?.now_start_sequence ?? null,
              situation?.now_referents ?? null,
              situation?.segments ?? null,
            );
          });
        } catch (err) {
          // A billed call with no run is a bug, not a missing summary.
          if (err instanceof RunMeterMissingError) throw err;
          // A summary row is non-critical — the run row already advanced
          // the watermark and the facts are integrated.
        }
      }
      if (uniqueSessionIds.size > 0) {
        stepProgress?.(uniqueSessionIds.size, uniqueSessionIds.size, "summarise");
      }
    }
    lastSummary = { text: summaryText, threads };
    if (severalBatches) caller.onIntegrateProgress?.(claimedCommitted, scope, "batches");

    // Between batches. The scope is done; or the step went to another run;
    // or an automatic run gives it to the person's run that wants it (or
    // stands down for one), as extract does after a chunk. A stop the
    // summary catch swallowed is honoured at the next claim's abort check.
    if (scopeLeft <= 0) break;
    // The token budget, before every further batch: a drain of many batches
    // stops at the first boundary after the cap is reached (at most one
    // batch past it). Committed batches stay; nothing more is claimed.
    if (parsedBudget) {
      const refusal = latestClearingRefusal(
        await Promise.all(integrateProviders.map((p) => liveBreach(p))),
      );
      if (refusal) {
        integratePartWay = { breach: refusal, factsWaiting: await countPendingFacts(db) };
        break;
      }
    }
    const state = await slotState(db, consolidationId, "integrate", by);
    if (state === "lost") {
      holdsIntegrate = false;
      stepsBusy.push(await lostIntegrate());
      break;
    }
    if (state === "yield") {
      const released = await giveBack("integrate");
      holdsIntegrate = false;
      const why = released.handedTo ?? (await standingDownFor(db, consolidationId, "integrate"));
      if (why) {
        stepsBusy.push(why);
        break;
      }
      // Nobody took it (the run that wanted it withdrew): take it back and go on.
      holdsIntegrate = await takeOwnStep("integrate");
      if (!holdsIntegrate) break;
    }
    }

    // One counts-only line per run, from here so every surface (CLI, init,
    // the server's moments, MCP) says it without a caller deciding.
    if (committedCounts && committedCounts.entitiesSkipped > 0) {
      console.error(`${LOG_PREFIX} ${entitySkipLine(committedCounts.entitiesSkipped)}`);
    }

    // The summaries are written: integrate's step goes (to a run that wants
    // it, when one does).
    if (holdsIntegrate) {
      await giveBack("integrate");
      holdsIntegrate = false;
    }

    // Phase E: embed the facts that just integrated, if semantic search is on.
    //
    // After the commit, deliberately. An embedding is derived data, and no
    // failure here may cost a fact: the provider is a network call or a local
    // service, and both fail in ways consolidation must survive. Facts are
    // already durable at this point, so the worst case is that they carry no
    // vector until the next run picks them up.
    //
    // Outside the integrate step: a fact without a vector is its own queue,
    // and two runs embedding one fact write the same row.
    const embedding = await embedIntegratedFacts(
      db,
      embeddingProvider,
      config,
      caller,
    );

    const eventsRemaining = await remainingEvents();
    const budgetStops = budgetStopsFor(eventsRemaining);
    // A summary is the run's only when every batch was one conversation.
    const oneConversation =
      batchSessions.length > 0 && batchSessions.every((id) => id !== null && id === batchSessions[0]);
    return await finish({
      consolidationId,
      extractionDegraded,
      ...committedCounts!,
      eventsCopied,
      eventsRemaining,
      embedding,
      summary: oneConversation ? lastSummary.text : null,
      openThreads: oneConversation ? lastSummary.threads : [],
      skipped: false,
      ...(budgetSkipped.length ? { budgetSkipped } : {}),
      examinedThrough: effectiveWatermark,
      prefixCommitted,
      ...budgetStops,
    });
  } catch (err) {
    if (err instanceof IntegrateLockLostError) {
      // The first batch's commit rolled back (a later batch's loss ends the
      // loop instead). Release only this batch's own claims (any another run
      // took carry its id, not ours) and report a skip, not a crash.
      await db.prepare(
        `UPDATE session_facts SET consolidation_id = NULL WHERE consolidation_id = ?`,
      ).run(batchId);
      return await finish(await skipLost());
    }
    // Only unclaim the batch in hand, and only if it has not committed:
    // committed batches are integrated, and unclaiming them would cause
    // re-processing on the next run.
    if (!batchCommitted) {
      await db.prepare(
        `UPDATE session_facts SET consolidation_id = NULL WHERE consolidation_id = ?`,
      ).run(batchId);
    }
    // An error after committed batches: say what they kept, measured, on the
    // log every surface's operator reads (the error itself follows).
    if (!(err instanceof ConsolidateAbortError) && batchesCommitted > 0 && committedCounts) {
      console.error(
        `${LOG_PREFIX} integrate kept ${count(committedCounts.factsIntegrated, "fact")} from the batches it committed before this error.`,
      );
    }
    // Every step this run holds is given back by consolidate()'s finally.
    // Spend first and unconditionally: a read below may throw.
    const settled = await settleSpend();
    if (err instanceof ConsolidateAbortError) {
      // First: the recorded choice survives any failure building the partial.
      if (skipped) err.skippedByChoice = skipped;
      // A stop keeps the throw and carries what the run had done, so the
      // after-run lines are told from the run itself. If this cannot be
      // built, the original stop is rethrown without it.
      try {
        const eventsRemaining = await remainingEvents();
        // Both stops, as the run's normal finish carries them: a stop after
        // integrate stopped part-way must not lose that stop.
        const budgetStops = budgetStopsFor(eventsRemaining);
        err.partial = await finish(
          {
            consolidationId,
            factsIn: 0,
            factsIntegrated: 0,
            factsRejected: 0,
            entitiesCreated: 0,
            entitiesLinked: 0,
            entitiesSkipped: 0,
            supersessions: 0,
            keptAlongside: 0,
            corroborations: 0,
            relations: [],
            ...(committedCounts ?? {}),
            eventsCopied,
            eventsRemaining,
            summary: null,
            openThreads: [],
            skipped: false,
            aborted: true,
            ...(budgetSkipped.length ? { budgetSkipped } : {}),
            ...budgetStops,
            extractionDegraded,
            prefixCommitted,
            examinedThrough: await extractWatermark(db),
          },
          false,
        );
        // Extract stopped before it returned: only conversations it committed count.
        if (!extractReturned) err.partial.eventsExamined = err.examined ?? 0;
        // The stop reports the spend its row holds.
        if (settled) err.partial.usage = settled;
      } catch {
        delete err.partial;
      }
    }
    throw err;
  } finally {
    // Backstop for any exit not settled above. A no-op when the closing write
    // already ran and nothing was recorded since.
    await settleSpend();
  }
}

// ---------------------------------------------------------------------------
// Phase B: D→I event extraction
// ---------------------------------------------------------------------------

/** session_events row as SQLite returns it — metadata is still a JSON string. */
type SessionEventRow = Omit<SessionEvent, "metadata"> & { metadata: string | null };

/** Integrate's commit fence failed: the lease or the claims are no longer this run's. */
class IntegrateLockLostError extends Error {
  constructor() {
    super(LOCK_LOST_REASON);
    this.name = "IntegrateLockLostError";
  }
}

function parseEventRow(row: SessionEventRow): SessionEvent {
  return {
    ...row,
    metadata: row.metadata
      ? (JSON.parse(row.metadata) as Record<string, unknown>)
      : null,
  };
}

async function latestSessionSummary(
  db: Db,
  sessionId: string,
  excludeId?: string,
): Promise<string | null> {
  return (await latestSessionSummaryRow(db, sessionId, excludeId))?.summary ?? null;
}

/** The conversation's newest summary and that same row's open threads (strings only). */
async function latestSessionSummaryRow(
  db: Db,
  sessionId: string,
  excludeId?: string,
): Promise<{ summary: string; openThreads: string[] } | null> {
  type Row = { summary: string; open_threads: string | null };
  const row = excludeId
    ? ((await db
        .prepare(
          `SELECT summary, open_threads FROM consolidations
           WHERE session_id = ? AND id != ? AND summary IS NOT NULL
           ORDER BY ${NEWEST_CONSOLIDATION}
           LIMIT 1`,
        )
        .get(sessionId, excludeId)) as Row | undefined)
    : ((await db
        .prepare(
          `SELECT summary, open_threads FROM consolidations
           WHERE session_id = ? AND summary IS NOT NULL
           ORDER BY ${NEWEST_CONSOLIDATION}
           LIMIT 1`,
        )
        .get(sessionId)) as Row | undefined);
  if (!row) return null;
  let openThreads: string[] = [];
  try {
    const parsed: unknown = row.open_threads ? JSON.parse(row.open_threads) : [];
    if (Array.isArray(parsed)) openThreads = parsed.filter((t): t is string => typeof t === "string");
  } catch {
    // Malformed threads carry nothing forward.
  }
  return { summary: row.summary, openThreads };
}

type EventGroup = { ref: ConversationRef; events: SessionEvent[] };

/**
 * The one read of lines for extract: every loader below ends here, so each
 * line reaches the model, provenance and backing as the line write stores it
 * now (`wholeLines`: an older SQLite line holding a NUL read whole, without it).
 */
async function readLines(db: Db, sql: string, params: Array<string | number>): Promise<SessionEvent[]> {
  const rows = (await db.prepare(sql).all(...params)) as SessionEventRow[];
  return wholeLines(db, rows.map(parseEventRow));
}

/** A `session_events` row (unaliased) skipped by the person's choice. */
const NOT_SKIPPED_ROW = SKIPPED_SQL("session_events");

async function loadSessionWindow(
  db: Db,
  watermark: number,
  ref: ConversationRef,
  limit: number,
  fromSequence?: number,
): Promise<SessionEvent[]> {
  if (limit <= 0) return [];
  // Kind-branched on purpose: binding the same string to both columns is how
  // two conversations share a window. Client-keyed groups match the client
  // column only; mcp-keyed groups match mcp-only rows (no client id).
  const fromClause =
    fromSequence != null ? " AND sequence >= ?" : "";
  // A line skipped by the person's choice is never context: the window may
  // hold fewer lines than its limit.
  const sql =
    ref.kind === "client"
      ? `SELECT * FROM session_events
         WHERE sequence <= ? AND client_session_id = ?${fromClause} AND NOT ${NOT_SKIPPED_ROW}
         ORDER BY sequence DESC
         LIMIT ?`
      : `SELECT * FROM session_events
         WHERE sequence <= ? AND client_session_id IS NULL AND mcp_session_id = ?${fromClause} AND NOT ${NOT_SKIPPED_ROW}
         ORDER BY sequence DESC
         LIMIT ?`;
  const params =
    fromSequence != null
      ? [watermark, ref.id, fromSequence, limit]
      : [watermark, ref.id, limit];
  return (await readLines(db, sql, params)).reverse();
}

/**
 * All events in a conversation, including lines too short to extract, but
 * never a line skipped by choice (a sent line loses its skip before its facts
 * are linked, so backing still finds it).
 */
async function loadConversationEvents(
  db: Db,
  ref: ConversationRef,
): Promise<SessionEvent[]> {
  const sql =
    ref.kind === "client"
      ? `SELECT * FROM session_events WHERE client_session_id = ? AND NOT ${NOT_SKIPPED_ROW} ORDER BY sequence ASC`
      : `SELECT * FROM session_events
         WHERE client_session_id IS NULL AND mcp_session_id = ? AND NOT ${NOT_SKIPPED_ROW}
         ORDER BY sequence ASC`;
  return readLines(db, sql, [ref.id]);
}

async function loadConversationEventsAfter(
  db: Db,
  ref: ConversationRef,
  afterSequence: number,
  limit: number = Number.POSITIVE_INFINITY,
): Promise<SessionEvent[]> {
  // The cap is applied in SQL so a capped run over a long transcript does
  // not materialise and parse the whole conversation to examine 50 lines.
  // Lines skipped by choice are left out in SQL, so the cap counts waiting
  // lines only.
  const bounded = Number.isFinite(limit);
  const sql =
    (ref.kind === "client"
      ? `SELECT * FROM session_events
         WHERE sequence > ? AND client_session_id = ? AND NOT ${NOT_SKIPPED_ROW}
         ORDER BY sequence ASC`
      : `SELECT * FROM session_events
         WHERE sequence > ? AND client_session_id IS NULL AND mcp_session_id = ? AND NOT ${NOT_SKIPPED_ROW}
         ORDER BY sequence ASC`) + (bounded ? ` LIMIT ?` : ``);
  return readLines(
    db,
    sql,
    bounded ? [afterSequence, ref.id, Math.max(0, Math.floor(limit))] : [afterSequence, ref.id],
  );
}

/** One conversation's lines in `[from, to]` not skipped by choice, for a quarantine retry. */
async function loadConversationEventsBetween(
  db: Db,
  ref: ConversationRef,
  from: number,
  to: number,
): Promise<SessionEvent[]> {
  const sql =
    ref.kind === "client"
      ? `SELECT * FROM session_events
         WHERE sequence BETWEEN ? AND ? AND client_session_id = ? AND NOT ${NOT_SKIPPED_ROW}
         ORDER BY sequence ASC`
      : `SELECT * FROM session_events
         WHERE sequence BETWEEN ? AND ? AND client_session_id IS NULL AND mcp_session_id = ? AND NOT ${NOT_SKIPPED_ROW}
         ORDER BY sequence ASC`;
  return readLines(db, sql, [from, to, ref.id]);
}

async function linkExtractedFactToEvents(
  db: Db,
  sessionFactId: string,
  factContent: string,
  groupEvents: SessionEvent[],
): Promise<void> {
  // Only the FIRST match is primary. `groupEvents` is ordered by sequence, so
  // that is the earliest occurrence — the point the information actually
  // arrived. Later matches are the same text appearing again, which is what
  // `corroborating` means ("mentioned again"), and repeated tool output
  // makes that common: one fact in a real store claimed 145 separate events
  // as the one it came from. Provenance answers "where did this come from",
  // and a question with 145 answers has none.
  //
  // Scoped to this conversation. A mixed pull of two JSONL files used to
  // walk every candidate in the watermark window, so a fact from A could
  // claim B's rows as contextual origin.
  let linkedPrimary = false;
  let primary: SessionEvent | null = null;
  for (const event of groupEvents) {
    if (event.content && event.content.includes(factContent)) {
      if (!linkedPrimary) {
        await linkFactSource(db, {
          session_fact_id: sessionFactId,
          event_id: event.id,
          relevance: 0.8,
          extraction_type: "primary",
        });
        linkedPrimary = true;
        primary = event;
      }
    }
  }
  if (!linkedPrimary) {
    // Rewritten extracts are not a substring of any event. Linking every
    // event in the conversation as contextual makes provenance unanswerable
    // (hundreds of 0.3 rows, one primary). Leave the fact unlinked rather
    // than claiming the whole episode as origin.
    return;
  }

  await attachBackingSources(db, sessionFactId, factContent, groupEvents);

  // Same speaker repeating the sentence is fluency, not backing.
  for (const event of groupEvents) {
    if (!primary || event.id === primary.id) continue;
    if (!event.content || !event.content.includes(factContent)) continue;
    if (event.speaker !== primary.speaker || event.role !== primary.role) continue;
    await linkFactSource(db, {
      session_fact_id: sessionFactId,
      event_id: event.id,
      relevance: 0.5,
      extraction_type: "corroborating",
    });
  }
}

type ExtractPending = {
  group: EventGroup;
  facts: ExtractedFact[];
  /** The conversation's situation after these lines, when it changed: saved in the commit. */
  situation: ConversationSituation | null;
};

function needsReread(outcome: ExtractionOutcome): boolean {
  if (outcome.degraded) return false;
  if (typeof outcome.confidence !== "number") return false;
  return outcome.confidence < EXTRACT_REREAD_CONFIDENCE;
}

/**
 * A failed call to repair by reading fewer lines at once: the prompt did not
 * fit (`overflow`), or the answer ran to its cap (`answer-limit`: less input,
 * a shorter answer). Only when the chunk has more than one line.
 */
function splitsOnFailure(outcome: ExtractionOutcome): boolean {
  return (
    outcome.degraded &&
    (outcome.degradedKind === "overflow" ||
      outcome.degradedKind === "answer-limit" ||
      outcome.hostError === true)
  );
}

/**
 * What a host-error sibling is fitted from. The kept piece still updates the
 * live evidence, situation, related facts, vocabulary and ratio for the next
 * chunk; a sibling queued by this split does not see those updates.
 */
interface HostSplitHold {
  evidence: SessionEvent[];
  now: string | null;
  referents: Referent[];
  segments: TopicSegment[];
  related: Fact[];
  vocabulary: DomainDef[];
  charsPerToken: number;
}

interface WorkPiece {
  events: CutLine[];
  hold: HostSplitHold | null;
}

function halved(events: CutLine[], hold: HostSplitHold | null): WorkPiece[] {
  const mid = Math.ceil(events.length / 2);
  return [
    { events: events.slice(0, mid), hold },
    { events: events.slice(mid), hold },
  ];
}

/**
 * A reread whose prompt did not fit the host's window is an unconfident
 * reread: the first call read every candidate line (it passed the host's
 * own check), only the extra reminder lines did not fit. The chunk counts as
 * examined with no information written. Never split, never a provider stop.
 */
function rereadThatFit(outcome: ExtractionOutcome): ExtractionOutcome {
  // A reread whose answer ran to its cap is the same: the first read passed.
  if (outcome.degraded && (outcome.sizeFailure || outcome.degradedKind === "answer-limit")) {
    return { facts: [], degraded: false, confidence: 0, ...(outcome.cut ? { cut: true } : {}) };
  }
  return outcome;
}

function buildSituation(
  prev: ConversationSituation | null,
  outcome: ExtractionOutcome,
  watermark: number,
  firstCandidateSeq: number,
): { situation: ConversationSituation | null } {
  const hasNow = outcome.now !== undefined;
  const hasReferents = outcome.referents !== undefined;
  const shifted = outcome.topic_shifted === true;
  if (!hasNow && !hasReferents && !shifted) {
    return { situation: null };
  }

  const prevReferents = prev?.referents ?? [];
  const prevSegments = prev?.segments ?? [];
  const prevNow = prev?.now ?? null;
  const prevStart = prev?.now_start_sequence ?? null;
  const referents = hasReferents ? capReferents(outcome.referents) : prevReferents;
  // A model's words enter the run once, as a store can hold them: the row,
  // later prompts, a closed topic's gist and the summary all carry this text.
  const now = hasNow ? storableTextOrNull(outcome.now) : prevNow;

  if (shifted && (prevNow != null || prevReferents.length > 0)) {
    const closed: TopicSegment = {
      start_sequence: prevStart ?? watermark,
      end_sequence: watermark,
      gist: prevNow ?? "",
      referents: prevReferents,
      // Where it closed: the first line of the topic that replaced it.
      closed_at_sequence: firstCandidateSeq,
    };
    return {
      situation: {
        now,
        now_start_sequence: firstCandidateSeq,
        referents,
        segments: [...prevSegments, closed],
      },
    };
  }

  return {
    situation: {
      now,
      now_start_sequence: prevStart ?? firstCandidateSeq,
      referents,
      segments: prevSegments,
    },
  };
}

function situationChanged(
  prev: ConversationSituation | null,
  next: ConversationSituation,
): boolean {
  if (!prev) return true;
  return JSON.stringify(prev) !== JSON.stringify(next);
}

/** Closed topics as a model is shown them: where each closed is bookkeeping, never prompt text. */
function promptSegments(segments: TopicSegment[] | undefined): TopicSegment[] {
  return (segments ?? []).map(({ start_sequence, end_sequence, gist, referents }) => ({
    start_sequence,
    end_sequence,
    gist,
    referents,
  }));
}

/**
 * Each conversation's situation after this commit, saved beside its facts
 * and mark in the same transaction: the next chunk of the conversation reads
 * it, whichever run reads it, and whatever an older conversation still waits
 * for. A row of its own per conversation, never the run's id.
 */
async function saveSituations(db: Db, pending: ExtractPending[]): Promise<void> {
  const latest = new Map<string, { sessionId: string; situation: ConversationSituation }>();
  for (const item of pending) {
    if (item.situation) latest.set(item.group.ref.id, { sessionId: item.group.ref.id, situation: item.situation });
  }
  if (latest.size === 0) return;
  // Read inside the commit, after the marks moved: the clock this row audits.
  const through = await extractWatermark(db);
  for (const { sessionId, situation } of latest.values()) {
    await insertSituationRow(db, randomUUID(), sessionId, situation, through);
  }
}

type ExtractResult = {
  degraded: boolean;
  pending: ExtractPending[];
  prefixCommitted: boolean;
  /** Set only when a later batch or conversation was left unexamined. */
  tokenBreach: TokenBudgetBreach | null;
  extractStopped: boolean;
  /** The lease was lost. Pending holds only batches already committed. */
  lockLost: boolean;
  /** Chunks quarantined (skipped) at the start of this run. */
  newlyQuarantined: number;
  /** Quarantined chunks a retry finished this run. */
  retried: number;
  /** Of those, the ones read and cleared. */
  cleared: number;
  /** Extract's provider stopped for the rest of the run, and why. */
  providerStop?: ExtractProviderStop;
  /** Chunks split because they did not fit, and answers discarded as cut. */
  fit?: { splits: number; cuts: number };
  /**
   * Extract calls this run made, and how many were clean reads of a real
   * chunk. Set only when the walk finished normally (the health streak).
   */
  calls?: { made: number; clean: number; providerAnswered?: boolean; onlyReReads?: boolean };
  /** Conversations paused at a failed chunk this run (see `ExtractPaused`). */
  paused?: ExtractPaused;
  /** Lines this run examined (read, or passed as ineligible). */
  examined?: number;
  /**
   * Lines of conversations this run committed (read and kept, or passed as
   * ineligible). A conversation walked but not kept is not counted: its
   * lines are read again.
   */
  committed?: number;
  /** The run's provider session: window, its source and counted events (display only). */
  session?: ExtractSession;
  /** What extract read of tool lines this run, and what it did not send (display only). */
  read?: ExtractReadCounts;
  /** Which route read a real chunk cleanly this run (the last run's `read_by`). */
  readBy?: { primary: boolean; fallback: boolean };
  /** The disk budget halted planning: conversations not planned stay waiting. */
  diskBudgetHalt?: boolean;
  /**
   * Gave the step way to a run the person started: the chunks in hand were
   * committed, nothing more was planned. Not a stop (no `extractStopped`).
   */
  yielded?: boolean;
};

/** The read scope a run used, and the tool lines it did not send whole. */
export interface ExtractReadCounts {
  scope: ReadScope;
  /** Tool results not sent because the same output was already sent this run. */
  repeats: number;
  /** Tool lines not sent (`conversation`). */
  leftOut: number;
  /** Tool lines sent as an excerpt. */
  shortened: number;
}

/**
 * Conversations a run paused at a failed chunk. Each keeps its mark; its
 * lines are read again next run. Only failures recorded toward quarantine
 * this run count: provider-level stops and failures the run could not
 * attribute to the chunk do not.
 */
export interface ExtractPaused {
  conversations: number;
  /** Of these, conversations whose lines before the failed chunk were kept. */
  kept: number;
  /** Other conversations this run read through to their end. */
  others: number;
  /** Failed chunks now one failure from quarantine (set aside if they fail again next run). */
  atRisk: number;
  /** Failed chunks that reached the quarantine count: set aside at the start of the next run. */
  parking: number;
  /** Failure kind → conversations paused for it. */
  kinds: Record<string, number>;
}

/** A provider that stopped mid-run, and what happened next. */
export interface ExtractProviderStop {
  kind: ExtractDegradedKind;
  /** One sentence for the person; never content. */
  detail: string;
  /** The rest of the run went to the CLI. */
  switchedTo: "cli" | null;
  /** The CLI fallback was configured but its token cap refused it. */
  fallbackBlocked?: string;
}

/** What the run does with extract's fallback when its provider stops. */
export interface ExtractFallback {
  allowed: boolean;
  /** Why it is not allowed, when a cap refused it. */
  blockedReason?: string;
}

/** A billed cap is set for the provider extract runs on. */
function extractCapped(
  budget: ParsedTokenBudget | null | undefined,
  extractType: string,
): boolean {
  return !!budget && isBilledProvider(extractType) && budget[extractType] !== undefined;
}

function lastSeq(events: SessionEvent[]): number | null {
  if (events.length === 0) return null;
  return Math.max(...events.map((e) => e.sequence));
}

function prefixIsHonest(examined: SessionEvent[], remaining: SessionEvent[]): boolean {
  if (examined.length === 0) return false;
  // Math.min(...[]) is Infinity, which would make any non-empty examined look honest.
  // Empty remaining on a degrade path is a programming error, not a prefix — fail closed.
  if (remaining.length === 0) return false;
  const maxExamined = Math.max(...examined.map((e) => e.sequence));
  const minRemaining = Math.min(...remaining.map((e) => e.sequence));
  return maxExamined < minRemaining;
}

/**
 * The lines each extracted fact came from. Chunks of one conversation are
 * merged below, so the merged group no longer says which lines a fact was
 * read from; its said time needs exactly that.
 */
const chunkLinesOf = new WeakMap<ExtractedFact, SessionEvent[]>();

/**
 * Add the domains these facts name to a vocabulary later extract calls are
 * shown. The store's own list is read once, before the walk, and a domain is
 * only written at integrate; without this, each conversation of a first import
 * names its domains unseen by the next. A conversation sees the domains of the
 * conversations already committed before it, and its own; not those of
 * conversations still being read beside it, so on a first import those can
 * still coin a synonym. Integrate normalises spelling only, not synonyms.
 *
 * A hint is a model's reply: only a name the domain rule allows
 * (`usableDomain`) joins the list, so a NUL, an over-long name, a name with no
 * word in it or a value that is not a string never reaches a later prompt.
 */
function noteRunDomains(
  vocabulary: DomainDef[],
  facts: ExtractedFact[],
  seen: Set<string>,
): void {
  const known = knownDomainNames(vocabulary);
  for (const fact of facts) {
    const name = usableDomain(fact.domain_hint, known);
    if (name !== null) seen.add(name);
  }
  for (const name of seen) {
    if (name === DEFAULT_DOMAIN || known.has(name)) continue;
    vocabulary.push({ name, subdomains: [] });
  }
}

function mergeChunk(pending: ExtractPending[], chunk: ExtractPending): void {
  // A copy: the first chunk's own array becomes the merged group's and grows.
  const lines = [...chunk.group.events];
  for (const fact of chunk.facts) chunkLinesOf.set(fact, lines);
  const last = pending[pending.length - 1];
  const same =
    last &&
    last.group.ref.kind === chunk.group.ref.kind &&
    last.group.ref.id === chunk.group.ref.id;
  if (!same) {
    pending.push(chunk);
    return;
  }
  last.group.events.push(...chunk.group.events);
  last.facts.push(...chunk.facts);
  if (chunk.situation) last.situation = chunk.situation;
}

/**
 * Writes the facts of `pending` as unclaimed session facts; returns the ids it
 * inserted. `known` is the store's domain names, read before the commit, for
 * the hint check in `insertSessionFact`.
 */
async function persistPending(
  db: Db,
  pending: ExtractPending[],
  known: ReadonlySet<string>,
): Promise<string[]> {
  const inserted: string[] = [];
  // Clear first: a walk planned before a choice can send a line the choice
  // then recorded. A sent line never keeps a skip, and the backing loader
  // below must see it to link the facts read from it.
  await clearSkips(
    db,
    pending.flatMap((p) => p.group.events.map((e) => e.id)),
  );
  // Each conversation's lines are loaded once per commit (after the clear, so
  // a sent line is there), not once per fact: the commit holds the write
  // lock, and a conversation of thousands of lines with hundreds of facts
  // held it for seconds. Writing facts and links adds no line, so the one
  // load stays true for the whole commit.
  const windows = new Map<string, SessionEvent[]>();
  const conversationOf = async (ref: ConversationRef): Promise<SessionEvent[]> => {
    const key = `${ref.kind}\u0000${ref.id}`;
    let window = windows.get(key);
    if (!window) {
      window = await loadConversationEvents(db, ref);
      windows.set(key, window);
    }
    return window;
  };
  for (const { group, facts } of pending) {
    for (const item of facts) {
      // The text as it will be stored (NUL removed), so the fact is matched
      // to its line by what it says, not by a character no line keeps.
      const content = storableText(item.content);
      const primary = primaryEventForFact(group.events, content);
      // Said time is read from the lines this fact was extracted from: the
      // same sentence in another chunk of the conversation is another time.
      const readFrom = chunkLinesOf.get(item) ?? group.events;
      const fact = await insertSessionFact(db, {
        session_id: group.ref.id,
        content,
        source_origin: "inferred",
        domain_hint: item.domain_hint,
        subdomain_hint: item.subdomain_hint ?? null,
        confidence_signal: item.confidence_signal ?? null,
        importance_signal: item.importance_signal ?? null,
        capture_context: item.capture_context ?? null,
        valid_from_hint: item.valid_from ?? null,
        valid_until_hint: item.valid_until ?? null,
        entities_json: item.entities ? JSON.stringify(item.entities) : null,
        source_quality: item.source_quality ?? "heuristic",
        speaker_role: speakerRoleOf(primary?.role),
        speaker: speakerNameOf(primary?.speaker),
        said_at: saidAtFor(primaryEventForFact(readFrom, content), readFrom),
        // Unclaimed: a later run's integrate (this run's, or the next) picks these up.
        consolidation_id: null,
      }, known);

      if (fact) {
        inserted.push(fact.id);
        // Assent lines are shorter than min_content_length, so they are not
        // extract candidates. Backing still needs the whole conversation.
        // Only lines the store holds now: a line deleted while the run was
        // reading it is never named as a source (the fact is kept without it).
        const window = await conversationOf(group.ref);
        await linkExtractedFactToEvents(db, fact.id, content, window);
      }
    }
  }
  return inserted;
}

function isEligibleEvent(
  event: SessionEvent,
  eventTypes: string[] | null,
  roles: string[] | null,
  minContentLength: number,
): boolean {
  if (eventTypes && !eventTypes.includes(event.event_type)) return false;
  if (roles && !roles.includes(event.role)) return false;
  return (event.content?.length ?? 0) >= minContentLength;
}

/**
 * The run's extract step, as the walk sees it. `state` is a read (own, yield,
 * lost), made before every chunk; `fence` opens every extract write
 * transaction, so nothing is written once another run holds the step.
 */
interface ExtractSlot {
  state: () => Promise<SlotState>;
  fence: () => Promise<boolean>;
}

async function extractFactsFromEvents(
  db: Db,
  intelligence: IntelligenceProvider,
  config?: Partial<ServerConfig>,
  limit: number | null = null,
  onProgress?: (examined: number, total: number) => void,
  onTimeout?: () => void,
  abort?: AbortSignal,
  progressTotal?: number,
  onModelChunk?: (lines: number, durationMs: number) => void,
  onTokenBudget?: () => Promise<TokenBudgetBreach | null>,
  slot?: ExtractSlot,
  retryQuarantine = false,
  opts: {
    fallback?: ExtractFallback;
    autoRetryParked?: boolean;
    /** The disk budget's facts check, with the bytes planned and not yet committed. */
    factsAllowed?: (pendingBytes: number) => Promise<boolean>;
    /** Receives the ids of the session facts this run committed, as each write commits. */
    inserted?: string[];
  } = {},
): Promise<ExtractResult> {
  const fallback: ExtractFallback = opts.fallback ?? { allowed: false };
  // Learned during this run only (the HTTP host's window).
  const session = newExtractSession();
  // Which provider serves the next call. Switches once, after a provider stop.
  let route: "primary" | "fallback" = "primary";
  let providerStop: ExtractProviderStop | undefined;
  // No more conversations this run: the provider stopped and nothing takes over.
  let haltForProvider = false;
  // No more conversations planned this run: the store reached its disk budget
  // plus the reserve. Walks already planned finish and commit.
  let haltForDiskBudget = false;
  // Lines loaded by plans not yet committed, by conversation index.
  const plannedLines = new Map<number, number>();
  const fit = { splits: 0, cuts: 0 };
  // Calls whose answer was a clean read of a real chunk.
  let cleanCalls = 0;
  // Which route read those chunks: the run's `read_by` (display and estimates).
  const readBy = { primary: false, fallback: false };
  // Failed automatic re-reads that may say more about the host than the
  // chunk: marked at the end of the run, and only if it read a real chunk
  // cleanly (as with the counted failures below).
  const deferredMarks: Array<{ row: QuarantineRow; kind: string }> = [];
  // The provider check after trailing failures came back clean.
  let providerAnswered = false;
  let modelShapeStrikes = 0;
  /**
   * A provider-level failure: stop this provider for the rest of the run.
   * Hand the rest of the run to the fallback when one is configured and
   * allowed, except for a window too small for one line (the owner's rule:
   * that is a setting to change, never a reason to spend the subscription).
   */
  const noteProviderStop = (outcome: ExtractionOutcome): void => {
    if (providerStop) return;
    const kind = outcome.degradedKind ?? "other";
    const switchTo =
      route === "primary" && fallback.allowed && kind !== "context-too-small";
    providerStop = {
      kind,
      detail: outcome.degradedDetail ?? `Extract stopped (${kind}).`,
      switchedTo: switchTo ? "cli" : null,
      ...(fallback.blockedReason && kind !== "context-too-small"
        ? { fallbackBlocked: fallback.blockedReason }
        : {}),
    };
    console.error(`${LOG_PREFIX} ${providerStop.detail}`);
    if (switchTo) {
      route = "fallback";
      console.error(`${LOG_PREFIX} The rest of this run's extract goes to the CLI.`);
    } else {
      haltForProvider = true;
      if (providerStop.fallbackBlocked) {
        console.error(`${LOG_PREFIX} CLI fallback is blocked: ${providerStop.fallbackBlocked}`);
      }
    }
  };
  const extractExtras = () => ({ session, route });
  const empty: ExtractResult = {
    degraded: false,
    pending: [],
    prefixCommitted: false,
    tokenBreach: null,
    extractStopped: false,
    lockLost: false,
    newlyQuarantined: 0,
    retried: 0,
    cleared: 0,
  };
  const workingMemorySize =
    config?.extraction?.working_memory_size ??
    DEFAULT_CONFIG.extraction.working_memory_size;
  const maxContentLength =
    config?.extraction?.max_content_length ??
    DEFAULT_CONFIG.extraction.max_content_length;
  const batchSize = Math.max(
    1,
    config?.extraction?.batch_size ?? DEFAULT_CONFIG.extraction.batch_size,
  );
  const eventTypes = config?.extraction?.event_types ?? null;
  const roles = config?.extraction?.roles ?? null;
  const minContentLength = config?.extraction?.min_content_length ?? 0;
  const evidenceLimit = Math.min(EXTRACT_EVIDENCE_SLICE, workingMemorySize);
  const rereadLimit = Math.min(EXTRACT_REREAD_WINDOW, workingMemorySize);
  // What extract reads of tool lines: read once per run.
  const scope = readScopeOf(config);
  const read: ExtractReadCounts = { scope, repeats: 0, leftOut: 0, shortened: 0 };
  const isCandidate = (e: SessionEvent): boolean =>
    isEligibleEvent(e, eventTypes, roles, minContentLength);
  // How far back an evidence or reminder window can reach before `through`.
  const windowReach = Math.max(evidenceLimit, rereadLimit);
  /**
   * The conversation's one pairing of tool results with their calls, over
   * contiguous D lines: every line a window can hold before `through`, then
   * `lines` (the lines this plan or retry loads), with the tool-run look-back
   * before them. Candidates and windows read their kinds from it, so the same
   * raw line is always cut as the same kind. Only `excerpts` shapes by kind.
   */
  const pairingFor = async (
    ref: ConversationRef,
    through: number,
    lines: readonly RawLine[],
  ): Promise<ToolNames | undefined> => {
    if (scope !== "excerpts") return undefined;
    const reach = windowReach + TOOL_RUN_LOOK_BACK;
    const earlier = asRawLines(await loadSessionWindow(db, through, ref, reach));
    // Fewer lines than asked for: the conversation starts inside them.
    const full = earlier.length === reach;
    const before = full ? earlier.slice(0, TOOL_RUN_LOOK_BACK) : [];
    const context = full ? earlier.slice(TOOL_RUN_LOOK_BACK) : earlier;
    return toolNamesOf(before, [...context, ...lines]);
  };
  /** A window of raw D lines, shaped once, with the conversation's pairing. */
  const shapeWindow = (lines: readonly RawLine[], pairing: ToolNames | undefined): CutLine[] =>
    shapeContext(lines, [], scope, maxContentLength, pairing);

  // A run the person started wants this step, or (for an automatic run) is
  // active: the walk finishes the chunk in hand, commits what it read, and
  // plans nothing more. Not a budget cut: finished walks still commit.
  let yielding = false;
  /** The step's state, read before each chunk and plan. */
  const slotNow = async (): Promise<SlotState> => {
    if (!slot) return "own";
    const state = await slot.state();
    if (state === "yield") yielding = true;
    return state;
  };
  /** Every extract write: one transaction opened by the step's fence. */
  const write = <T>(fn: () => Promise<T>): Promise<T> =>
    fencedWrite(db, slot ? slot.fence : async () => true, fn);
  // Every model call this run is numbered. A failure counts towards a
  // quarantine streak only when a clean call came after it, so the provider
  // was answering at that point; failures after the last clean call need the
  // provider check at the end of the run.
  let calls = 0;
  let lastCleanCall = 0;
  const retried: ExtractPending[] = [];
  let retriedRows = 0;
  let cleared = 0;
  // Domains named by this run's extract calls, so far.
  const runDomains = new Set<string>();
  const partial = (): ExtractResult => ({
    ...empty,
    pending: retried,
    lockLost: true,
    retried: retriedRows,
    cleared,
  });

  if (retryQuarantine || opts.autoRetryParked) {
    // Asked for: every held chunk. Automatic: each chunk at most once.
    const rows = (await listQuarantined(db)).filter(
      (row) => retryQuarantine || !isFitRetried(row),
    );
    if (rows.length > 0) {
      const retryVocabulary = await loadStoreVocabulary(db, config?.domains ?? []);
      // The store's names as loaded, for the hint check at commit (read once, never inside the commit).
      const retryKnown = knownDomainNames(retryVocabulary);
      const retryTypes = await listEntityTypes(db);
      retryRows: for (const row of rows) {
        throwIfAborted(abort);
        const rowState = await slotNow();
        if (rowState === "lost") return partial();
        if (rowState === "yield") break retryRows;
        const ref: ConversationRef = { kind: row.kind, id: row.conversation_id };
        const lines = asRawLines(
          await loadConversationEventsBetween(db, ref, row.start_sequence, row.end_sequence),
        );
        // The same owner over the held range; repeats are this range's own.
        const retryPairing = await pairingFor(ref, row.start_sequence - 1, lines);
        const prepared = prepareCandidates(lines, [], scope, maxContentLength, isCandidate, retryPairing);
        if (prepared.send.length === 0) {
          // No line left to read (skipped by choice since, or none eligible):
          // the row goes, counted in neither retried nor cleared, so
          // `cleared <= retried` always holds.
          try {
            await write(() => deleteQuarantineRow(db, row));
          } catch (err) {
            if (err instanceof SlotLostError) return partial();
            throw err;
          }
          continue;
        }
        read.repeats += prepared.repeats;
        read.leftOut += prepared.leftOut;
        read.shortened += prepared.shortened;
        const work: WorkPiece[] = packEventsForExtract(
          prepared.send,
          batchSize,
          maxContentLength,
        ).map((events) => ({ events, hold: null }));
        // The same working memory the walk would give these lines: the
        // conversation's latest situation, summary and the lines before them.
        const situation = await latestConversationSituation(db, ref.id);
        const summary = await latestSessionSummary(db, ref.id);
        const windowEvidence = shapeWindow(
          asRawLines(await loadSessionWindow(db, row.start_sequence - 1, ref, evidenceLimit)),
          retryPairing,
        );
        const got: ExtractPending[] = [];
        let ok = true;
        let failedKind = "other";
        let failedCleanOnly = false;
        while (work.length > 0) {
          // The disk budget, before each chunk is sent: at the budget plus the
          // reserve the row stays set aside, unread, as after a token stop.
          if (opts.factsAllowed && !(await opts.factsAllowed(0))) {
            haltForDiskBudget = true;
            break retryRows;
          }
          // The step, before each chunk: a run that wants it waits at most
          // one chunk. Cut short like a token stop: the row stays set aside,
          // the chunks read in it are dropped, it is not marked re-read.
          const chunkState = await slotNow();
          if (chunkState === "lost") return partial();
          if (chunkState === "yield") break retryRows;
          const piece = work.shift()!;
          const chunk = piece.events;
          const held = piece.hold;
          const evidence = held ? held.evidence : windowEvidence;
          const relatedFacts = held ? held.related : await relatedFactsForExtract(db, chunk);
          const vocabularyForCall = held ? held.vocabulary : retryVocabulary;
          const extras = {
            now: held ? held.now : (situation?.now ?? null),
            referents: held ? held.referents : (situation?.referents ?? []),
            segments: held ? held.segments : promptSegments(situation?.segments),
            relatedFacts,
            vocabulary: vocabularyForCall,
            entityTypes: retryTypes,
            abort,
            ...(held ? { charsPerToken: held.charsPerToken } : {}),
            ...extractExtras(),
          };
          // Taken before the call: a whole read updates the session ratio
          // before this function returns.
          const parentHold: HostSplitHold = held ?? {
            evidence: [...evidence],
            now: extras.now ?? null,
            referents: [...extras.referents],
            segments: [...extras.segments],
            related: [...relatedFacts],
            vocabulary: [...vocabularyForCall],
            charsPerToken: charsPerTokenOf(session),
          };
          let outcome = await intelligence.extractFactsFromEvents(
            chunk,
            evidence,
            summary,
            relatedFacts,
            extras,
          );
          throwIfAborted(abort);
          if (outcome.aborted) throw new ConsolidateAbortError();
          calls += 1;
          if (outcome.cut) fit.cuts += 1;
          if (outcome.providerStop) {
            noteProviderStop(outcome);
            ok = false;
            break;
          }
          if (splitsOnFailure(outcome) && chunk.length > 1) {
            if (outcome.sizeFailure && !outcome.preflight) fit.splits += 1;
            const nextHold = outcome.hostError === true ? parentHold : null;
            work.unshift(...halved(chunk, nextHold));
            continue;
          }
          if (!outcome.degraded && needsReread(outcome)) {
            const reminder = shapeWindow(
              asRawLines(await loadSessionWindow(db, row.start_sequence - 1, ref, rereadLimit)),
              retryPairing,
            );
            outcome = rereadThatFit(
              await intelligence.extractFactsFromEvents(
                chunk,
                evidence,
                summary,
                relatedFacts,
                { ...extras, reminderEvents: reminder },
              ),
            );
            throwIfAborted(abort);
            if (outcome.aborted) throw new ConsolidateAbortError();
            calls += 1;
            if (outcome.cut) fit.cuts += 1;
            if (outcome.providerStop) {
              noteProviderStop(outcome);
              ok = false;
              break;
            }
          }
          if (outcome.degraded) {
            ok = false;
            failedKind = outcome.degradedKind ?? "other";
            failedCleanOnly =
              outcome.countOnlyWithCleanCall === true ||
              failedKind === "model-shape" ||
              failedKind === "answer-limit";
            break;
          }
          lastCleanCall = calls;
          cleanCalls += 1;
          readBy[extras.route] = true;
          if (!needsReread(outcome)) noteRunDomains(retryVocabulary, outcome.facts, runDomains);
          mergeChunk(got, {
            group: { ref, events: [...chunk] },
            facts: needsReread(outcome) ? [] : outcome.facts,
            situation: null,
          });
          // Retry spends model calls under the same token budget as the walk.
          // A row cut short stays quarantined, unread.
          if (onTokenBudget && (await onTokenBudget())) break retryRows;
        }
        retriedRows += 1;
        try {
          if (ok) {
            // One write transaction, as a walk's commit: skips cleared, facts
            // linked and the row gone together.
            const ids = await write(async () => {
              await lockExtractCommit(db);
              const written = await persistPending(db, got, retryKnown);
              await deleteQuarantineRow(db, row);
              return written;
            });
            opts.inserted?.push(...ids);
            retried.push(...got);
            cleared += 1;
          } else if (!retryQuarantine && !providerStop) {
            // Its automatic re-read failed on a working provider: it stays held,
            // marked with this re-read's own failure, and is never re-read
            // automatically again.
            if (failedCleanOnly) {
              deferredMarks.push({ row, kind: failedKind });
            } else {
              await write(() => markFitRetried(db, row, failedKind));
            }
          }
        } catch (err) {
          if (err instanceof SlotLostError) return partial();
          throw err;
        }
        if (providerStop) break;
      }
    }
  }

  // A streak that reached the threshold in an earlier run is skipped now
  // (never in the run that counted it): the conversation's mark moves past the
  // chunk and the walk below carries on after it. Every line the mark moves
  // past is held, from the first after the old mark. A streak the
  // conversation has already passed is stale and dropped.
  let newlyQuarantined = 0;
  // The parking section is skipped when the step was already given up. The
  // one-shot list is written here, before any row is set aside, and only
  // when this binary has not written it yet.
  if (!yielding) {
    const due = await streaksDue(db);
    let grace = await readExtractHostSplit(db);
    if (grace === null) {
      const snap: HostSplitMark[] = due
        .filter((row) => row.last_kind === "other" && row.end_sequence > row.start_sequence)
        .map((row) => ({
          kind: row.kind,
          id: row.conversation_id,
          start: row.start_sequence,
          runs: row.consecutive_runs,
        }));
      try {
        await write(() => writeExtractHostSplit(db, snap));
      } catch (err) {
        if (err instanceof SlotLostError) return partial();
        throw err;
      }
      grace = snap;
    }
    for (const row of due) {
      const rowState = await slotNow();
      if (rowState === "lost") return partial();
      if (rowState === "yield") break;
      if (hostSplitCovers(grace, row)) continue;
      const ref: ConversationRef = { kind: row.kind, id: row.conversation_id };
      try {
        // Each move is one fenced write: the mark and the set-aside row together.
        newlyQuarantined += await write(async () => {
          const markNow = await conversationExtractThrough(db, ref);
          if (markNow < row.start_sequence) {
            await markQuarantined(db, row, markNow + 1);
            await setConversationExtractThrough(db, ref, row.end_sequence);
            return 1;
          }
          await deleteQuarantineRow(db, row);
          return 0;
        });
      } catch (err) {
        if (err instanceof SlotLostError) return partial();
        throw err;
      }
    }
    const kept = retainOpenHostSplit(grace, await listOpenStreaks(db));
    if (JSON.stringify(kept) !== JSON.stringify(grace)) {
      try {
        await write(() => writeExtractHostSplit(db, kept));
      } catch (err) {
        if (err instanceof SlotLostError) return partial();
        throw err;
      }
    }
  }
  // Gave the step way before any conversation was planned: what the re-reads
  // committed stands; the rest is the person's run's. Failed re-reads this
  // run marks only once a real chunk was read cleanly are marked here too,
  // before the step goes, or they would be re-read automatically again.
  if (yielding) {
    if (deferredMarks.length > 0 && cleanCalls > 0) {
      try {
        await write(async () => {
          for (const m of deferredMarks) await markFitRetried(db, m.row, m.kind);
        });
      } catch (err) {
        if (err instanceof SlotLostError) return partial();
        throw err;
      }
    }
    return {
      ...empty,
      pending: retried,
      newlyQuarantined,
      retried: retriedRows,
      cleared,
      providerStop,
      fit,
      calls: { made: calls, clean: cleanCalls, onlyReReads: true },
      read,
      readBy,
      yielded: true,
      committed: 0,
    };
  }
  const failures: Array<{
    ref: QuarantineRef;
    start: number;
    end: number;
    kind: string;
    /** Counts only when the run read some real chunk cleanly. */
    cleanOnly?: boolean;
    /** Which call of the run failed. */
    at: number;
  }> = [];
  // Every conversation paused at a failed chunk this run, with its counted
  // failure when it has one (provider-level stops have none).
  const pausedConversations: Array<{
    kind: string;
    kept: boolean;
    failure: (typeof failures)[number] | null;
  }> = [];
  // Conversations this run read through to their end (for the closing line).
  let conversationsRead = 0;

  const conversations = await listUnexaminedConversations(db);
  if (conversations.length === 0) {
    return {
      ...empty,
      pending: retried,
      newlyQuarantined,
      retried: retriedRows,
      cleared,
      providerStop,
      fit,
      // Re-reads of parked chunks count toward extract health too. Only
      // parked chunks were tried (no provider check ran), so a run of failed
      // re-reads says nothing about the provider unless it stopped.
      calls: { made: calls, clean: cleanCalls, onlyReReads: true },
      read,
      readBy,
      ...(haltForDiskBudget ? { diskBudgetHalt: true } : {}),
    };
  }
  const counted = await unexaminedEventCount(db);
  const total =
    progressTotal ??
    (limit == null ? counted : Math.min(limit, counted));
  let examinedLines = 0;
  // Lines of committed conversations only: what a stopped run truly read.
  let committedLines = 0;
  /** A stop carries the committed count, so the resume limit is exact. */
  const stopWith = (err: ConsolidateAbortError): ConsolidateAbortError => {
    err.examined = committedLines;
    return err;
  };
  onProgress?.(0, total);

  const vocabulary = await loadStoreVocabulary(db, config?.domains ?? []);
  // The store's names as loaded (before this run adds any), for the hint
  // check at commit: read once here, never inside the commit.
  const storeKnown = knownDomainNames(vocabulary);
  noteRunDomains(vocabulary, [], runDomains);
  const entityTypes = await listEntityTypes(db);

  const pending: ExtractPending[] = [...retried];
  let degraded = false;
  let advanced = false;
  let tokenBreach: TokenBudgetBreach | null = null;
  let extractStopped = false;

  const lostExtract = (): ExtractResult => ({
    degraded,
    pending,
    prefixCommitted: degraded && advanced,
    providerStop,
    fit,
    tokenBreach: extractStopped ? tokenBreach : null,
    extractStopped,
    lockLost: true,
    newlyQuarantined,
    retried: retriedRows,
    cleared,
  });

  // Oldest conversations first, bounded by `limit` events across the run. A
  // per-conversation mark advances only through what this run examined, so a
  // truncated tail is simply the next run's work — never a claim to have read it.
  //
  // Conversations are planned in order (the line budget is consumed in that
  // order), walked by a small pool, and committed in order. Chunks inside one
  // conversation stay sequential: each carries the previous chunk's situation.
  // A walk makes no store writes; the commit makes exactly the writes the
  // one-at-a-time loop made, in the same order, so rows, marks and the order
  // integrate reads are the same at any concurrency. A conversation that
  // finishes before an earlier one waits for it, so a crash never leaves a
  // mark past work an earlier, unfinished conversation still had to do.
  // A history choice is recorded before the run (extract_skips), so the
  // loaders never return a skipped line and the budget counts waiting lines.
  let budget = limit ?? Number.POSITIVE_INFINITY;

  type ConversationPlan =
    | { kind: "unkeyed"; conv: (typeof conversations)[number] }
    | {
        kind: "skip";
        ref: ConversationRef;
        maxLoaded: number | null;
        chosen: number;
      }
    | {
        kind: "walk";
        ref: ConversationRef;
        through: number;
        loaded: SessionEvent[];
        chunks: CutLine[][];
        /** The conversation's one pairing (excerpts only), for candidates and windows. */
        pairing: ToolNames | undefined;
      };
  type ConversationWalk = {
    thisPending: ExtractPending[];
    /** Write thisPending and add it to `pending`. */
    keep: boolean;
    /** Where this conversation's mark moves; null leaves it. */
    mark: number | null;
    /** A clean finish: streaks the mark passed are cleared. */
    clean: boolean;
    degraded: boolean;
    /**
     * Lines the mark passes that were chosen but not sent (ineligible, left
     * out, repeats), counted at commit: `unsentThrough(mark)`.
     */
    remainder: number;
    /** Planned lines never sent (after a failed chunk): returned to the budget at commit. */
    refund?: number;
    /** The token budget cut this conversation short: the run stops after it. */
    budgetCut: boolean;
    /**
     * Gave the step way before its next chunk (a person's run wants it): kept
     * up to the chunk in hand. Unlike a budget cut, later finished walks still
     * commit.
     */
    yielded?: boolean;
    lockLost: boolean;
    /** Domains this conversation's facts named, in the order they appeared. */
    domains: string[];
  };

  // A billed cap is a promise about tokens: calls already in flight would
  // overshoot it, so a run under a cap takes one conversation at a time.
  const concurrency = onTokenBudget
    ? 1
    : Math.max(1, Math.floor(intelligence.extractConcurrency ?? 1));
  // How far planning may run ahead of the oldest uncommitted conversation.
  // Finished conversations wait here for the ones before them, holding their
  // loaded lines; a wide window keeps the pool busy behind one long
  // conversation (measured: 4c kept 1.7× of 3, 16c kept 2.5×).
  const windowSize = concurrency * 16;
  // Stops every in-flight call: the caller's Ctrl+C, a lost lock, or an error
  // in a sibling walk.
  const stopper = new AbortController();
  const onCallerAbort = (): void => stopper.abort();
  if (abort?.aborted) stopper.abort();
  else abort?.addEventListener("abort", onCallerAbort, { once: true });
  const walkAbort = stopper.signal;
  // Wall time each reported chunk added, so a remaining-time estimate made
  // from these samples stays honest when calls overlap.
  let lastChunkReport = 0;

  // The domain names each committed conversation's facts used, by index.
  const committedDomains = new Map<number, string[]>();

  async function walkConversation(
    plan: Extract<ConversationPlan, { kind: "walk" }>,
    index: number,
  ): Promise<ConversationWalk> {
    const { ref, through, loaded, chunks } = plan;
    const thisPending: ExtractPending[] = [];
    // The domains this walk names in its prompts: the store's, plus those
    // named by the conversations committed so far (always earlier ones:
    // commits are in order and this one is not committed), refreshed before
    // each chunk, plus its own as it goes. Never a conversation still being
    // read beside it, nor a later one. Which earlier ones have committed when
    // a chunk starts depends on timing; that is accepted so a long
    // conversation does not hold the others back. One at a time it is every
    // earlier conversation whose facts were kept; a degraded conversation
    // whose facts were not kept no longer lends its domains.
    const walkSeen = new Set<string>();
    const walkVocabulary = [...vocabulary];
    let seenThrough = 0;
    const refreshSeen = (): void => {
      for (; seenThrough < nextCommit && seenThrough < index; seenThrough++) {
        for (const name of committedDomains.get(seenThrough) ?? []) walkSeen.add(name);
      }
      noteRunDomains(walkVocabulary, [], walkSeen);
    };
    const ownDomains: string[] = [];
    let prior = await latestConversationSituation(db, ref.id);
    const priorSummary = await latestSessionSummary(db, ref.id);
    // Windows hold raw lines and are shaped once (a sent line is never cut again).
    const dbEvidenceRaw = asRawLines(await loadSessionWindow(db, through, ref, evidenceLimit));
    const dbEvidence = shapeWindow(dbEvidenceRaw, plan.pairing);
    const earlierThisRun: RawLine[] = [];
    const work: WorkPiece[] = chunks.map((events) => ({ events, hold: null }));
    // One definition of the lines a mark passes without sending: loaded (a
    // skipped line is never loaded), at or below the mark, and not sent. A
    // clean finish passes them all; a walk that stops early passes those
    // before its mark.
    const sentSequences = chunks.flat().map((e) => e.sequence);
    const unsentThrough = (mark: number | null): number =>
      mark == null
        ? 0
        : loaded.filter((e) => e.sequence <= mark).length -
          sentSequences.filter((seq) => seq <= mark).length;
    const lost: ConversationWalk = {
      thisPending,
      keep: false,
      mark: null,
      clean: false,
      degraded: false,
      remainder: 0,
      budgetCut: false,
      lockLost: true,
      domains: ownDomains,
    };
    // The chunk that ended this conversation's walk, for the quarantine count.
    // Recorded at the end of the run, once the run shows the provider works.
    const noteFailure = (
      chunk: SessionEvent[],
      kind: string | undefined,
      count = true,
      cleanOnly = false,
    ): (typeof failures)[number] | null => {
      if (!count) return null;
      const start = chunk[0]?.sequence;
      const end = lastSeq(chunk);
      if (start == null || end == null) return null;
      const failure = {
        ref: { kind: ref.kind as QuarantineRef["kind"], id: ref.id },
        start,
        end,
        kind: kind ?? "other",
        cleanOnly,
        at: calls,
      };
      failures.push(failure);
      return failure;
    };
    // A degraded call ends the walk. The batches before it are kept only when
    // they are an honest prefix of what was loaded.
    // `count` false: a provider-level stop, never a mark against the chunk.
    const degradedWalk = (
      chunk: SessionEvent[],
      kind: string | undefined,
      count = true,
      cleanOnly = false,
    ): ConversationWalk => {
      const remaining = [...chunk, ...work.flatMap((queued) => queued.events)];
      const examined = thisPending.flatMap((p) => p.group.events);
      const honest = prefixIsHonest(examined, remaining);
      const failure = noteFailure(chunk, kind, count, cleanOnly);
      pausedConversations.push({ kind: kind ?? "other", kept: honest && examined.length > 0, failure });
      if (kind === "timeout") onTimeout?.();
      onProgress?.(examinedLines, total);
      // The lines planned after the failed chunk were charged to the run's
      // line budget but never sent: they go back to it at commit, so
      // `--limit N` still reads N lines from the other conversations. The
      // failed chunk stays charged (it cost a call). One at a time (HTTP)
      // the refund goes to the next conversation in order; with several
      // walks in flight (CLI) a later conversation may already be planned,
      // so it goes to whichever is planned next — still oldest first, but
      // only approximately.
      const failedThrough = lastSeq(chunk) ?? Number.POSITIVE_INFINITY;
      const refund = loaded.filter((e) => e.sequence > failedThrough).length;
      const mark = honest ? lastSeq(examined) : null;
      return {
        thisPending,
        keep: honest,
        mark,
        clean: false,
        degraded: true,
        remainder: unsentThrough(mark),
        refund,
        budgetCut: false,
        lockLost: false,
        domains: ownDomains,
      };
    };
    // After each batch: has the token budget been crossed? Mid-conversation
    // the walk stops on the last finished batch; on the last batch the
    // conversation finishes and the run stops before the next one.
    const noteBudgetAfterBatch = async (): Promise<"ok" | "cut" | "stop-after"> => {
      if (!onTokenBudget) return "ok";
      const breach = await onTokenBudget();
      if (!breach) return "ok";
      tokenBreach = breach;
      return work.length > 0 ? "cut" : "stop-after";
    };
    const cutWalk = (): ConversationWalk => {
      const mark = lastSeq(thisPending.flatMap((p) => p.group.events));
      return {
        thisPending,
        keep: true,
        mark,
        clean: false,
        degraded: false,
        remainder: unsentThrough(mark),
        budgetCut: true,
        lockLost: false,
        domains: ownDomains,
      };
    };
    // A person's run wants the step: kept up to the chunk in hand, committed
    // like a cut, and the run plans nothing more.
    const yieldWalk = (): ConversationWalk => ({ ...cutWalk(), budgetCut: false, yielded: true });

    while (work.length > 0) {
      throwIfAborted(walkAbort);
      const state = await slotNow();
      if (state === "lost") return lost;
      if (state === "yield") return yieldWalk();
      refreshSeen();
      const piece = work.shift()!;
      const chunk = piece.events;
      const held = piece.hold;
      const evidence = held
        ? held.evidence
        : earlierThisRun.length > 0
          ? shapeWindow([...dbEvidenceRaw, ...earlierThisRun].slice(-evidenceLimit), plan.pairing)
          : dbEvidence;
      const relatedFacts = held ? held.related : await relatedFactsForExtract(db, chunk);
      const vocabularyForCall = held ? held.vocabulary : walkVocabulary;
      const extras = {
        now: held ? held.now : (prior?.now ?? null),
        referents: held ? held.referents : (prior?.referents ?? []),
        segments: held ? held.segments : promptSegments(prior?.segments),
        relatedFacts,
        vocabulary: vocabularyForCall,
        entityTypes,
        abort: walkAbort,
        ...(held ? { charsPerToken: held.charsPerToken } : {}),
        ...extractExtras(),
      };
      // Taken before the call: a whole read updates the session ratio before this returns.
      const parentHold: HostSplitHold = held ?? {
        evidence: [...evidence],
        now: extras.now ?? null,
        referents: [...extras.referents],
        segments: [...extras.segments],
        related: [...relatedFacts],
        vocabulary: [...vocabularyForCall],
        charsPerToken: charsPerTokenOf(session),
      };

      const started = Date.now();
      let outcome = await intelligence.extractFactsFromEvents(
        chunk,
        evidence,
        priorSummary,
        relatedFacts,
        extras,
      );
      throwIfAborted(walkAbort);
      if (outcome.aborted) throw new ConsolidateAbortError();
      // Lost while the call ran: nothing to keep. A yield keeps this chunk
      // (the loop's next turn ends the walk).
      if ((await slotNow()) === "lost") return lost;
      calls += 1;
      if (outcome.cut) fit.cuts += 1;
      if (!outcome.degraded) {
        lastCleanCall = calls;
        cleanCalls += 1;
        readBy[extras.route] = true;
      }
      if (outcome.providerStop) {
        noteProviderStop(outcome);
        // Switched to the fallback: this chunk wrote nothing, so reading it
        // again there keeps the conversation's prefix honest. Otherwise held.
        if (route === "fallback" && extras.route === "primary") {
          work.unshift(piece);
          continue;
        }
        return degradedWalk(chunk, outcome.degradedKind, false);
      }
      if (
        splitsOnFailure(outcome) &&
        chunk.length > 1
      ) {
        if (outcome.sizeFailure && !outcome.preflight) fit.splits += 1;
        const nextHold = outcome.hostError === true ? parentHold : null;
        work.unshift(...halved(chunk, nextHold));
        continue;
      }
      if (outcome.degradedKind === "model-shape") {
        // Twice with no clean read of a real chunk: the model, not the chunk.
        modelShapeStrikes += 1;
        if (modelShapeStrikes >= 2 && cleanCalls === 0) {
          noteProviderStop({
            ...outcome,
            degradedDetail: `${outcome.degradedDetail ?? "The model did not return the extract format."} Choose another chat model.`,
          });
          if (route === "fallback" && extras.route === "primary") {
            work.unshift(piece);
            continue;
          }
          return degradedWalk(chunk, "model-shape", false);
        }
      }
      if (outcome.degraded) {
        return degradedWalk(chunk, outcome.degradedKind, true, outcome.countOnlyWithCleanCall === true);
      }
      if (needsReread(outcome)) {
        const reminder = asRawLines(
          await loadSessionWindow(
            db,
            through,
            ref,
            rereadLimit,
            prior?.now_start_sequence ?? undefined,
          ),
        );
        const reminderLines = [...reminder, ...earlierThisRun].slice(-rereadLimit);
        outcome = rereadThatFit(
          await intelligence.extractFactsFromEvents(
            chunk,
            evidence,
            priorSummary,
            relatedFacts,
            {
              ...extras,
              reminderEvents: shapeWindow(reminderLines, plan.pairing),
            },
          ),
        );
        throwIfAborted(walkAbort);
        if (outcome.aborted) throw new ConsolidateAbortError();
        if ((await slotNow()) === "lost") return lost;
        calls += 1;
        if (outcome.cut) fit.cuts += 1;
        if (!outcome.degraded) {
          lastCleanCall = calls;
          cleanCalls += 1;
          readBy[extras.route] = true;
        }
        if (outcome.providerStop) {
          noteProviderStop(outcome);
          if (route === "fallback" && extras.route === "primary") {
            work.unshift(piece);
            continue;
          }
          return degradedWalk(chunk, outcome.degradedKind, false);
        }
        if (
          splitsOnFailure(outcome) &&
          chunk.length > 1
        ) {
          // A reread is not a host-error split. Overflow here keeps today's growth.
          work.unshift(...halved(chunk, null));
          continue;
        }
        if (outcome.degraded) {
        return degradedWalk(chunk, outcome.degradedKind, true, outcome.countOnlyWithCleanCall === true);
      }
        if (needsReread(outcome)) {
          mergeChunk(thisPending, {
            group: { ref, events: [...chunk] },
            facts: [],
            situation: null,
          });
          earlierThisRun.push(...chunk.map(rawOf));
          examinedLines += chunk.length;
          onProgress?.(examinedLines, total);
          const rereadBudget = await noteBudgetAfterBatch();
          if (rereadBudget === "cut") return cutWalk();
          if (rereadBudget === "stop-after") break;
          continue;
        }
      }

      const finished = Date.now();
      onModelChunk?.(chunk.length, finished - Math.max(started, lastChunkReport));
      lastChunkReport = finished;
      const firstSeq = chunk[0]?.sequence ?? through + 1;
      const built = buildSituation(
        prior,
        outcome,
        lastSeq(earlierThisRun) ?? through,
        firstSeq,
      );
      const situation =
        built.situation && situationChanged(prior, built.situation)
          ? built.situation
          : null;
      if (built.situation) prior = built.situation;
      noteRunDomains(walkVocabulary, outcome.facts, walkSeen);
      // Lent to later conversations' prompts: only names the domain rule allows.
      const walkKnown = knownDomainNames(walkVocabulary);
      for (const fact of outcome.facts) {
        const name = usableDomain(fact.domain_hint, walkKnown);
        if (name !== null && !ownDomains.includes(name)) ownDomains.push(name);
      }
      mergeChunk(thisPending, {
        group: { ref, events: [...chunk] },
        facts: outcome.facts,
        situation,
      });
      earlierThisRun.push(...chunk.map(rawOf));
      examinedLines += chunk.length;
      onProgress?.(examinedLines, total);
      const batchBudget = await noteBudgetAfterBatch();
      if (batchBudget === "cut") return cutWalk();
      if (batchBudget === "stop-after") break;
    }

    return {
      thisPending,
      keep: true,
      mark: lastSeq(loaded),
      clean: true,
      degraded: false,
      remainder: unsentThrough(lastSeq(loaded)),
      budgetCut: false,
      lockLost: false,
      domains: ownDomains,
    };
  }

  // Planning and committing share one queue: both touch the store, and
  // planning must consume the line budget in conversation order.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn);
    queue = run.catch(() => undefined);
    return run;
  }

  let nextPlan = 0;
  let nextCommit = 0;
  let stopped = false;
  let lockLost = false;
  let firstError: unknown = null;
  const finished = new Map<
    number,
    { plan: ConversationPlan; walk: ConversationWalk | null }
  >();
  let committedWaiters: Array<() => void> = [];
  const wakeWaiters = (): void => {
    const waiting = committedWaiters;
    committedWaiters = [];
    for (const wake of waiting) wake();
  };

  async function planNext(): Promise<{ index: number; plan: ConversationPlan } | null> {
    while (nextPlan < conversations.length) {
      if (stopped || yielding || haltForProvider || haltForDiskBudget) return null;
      throwIfAborted(abort);
      if (opts.factsAllowed) {
        let planned = 0;
        for (const n of plannedLines.values()) planned += n;
        if (!(await opts.factsAllowed(planned * EXTRACT_BYTES_PER_LINE))) {
          haltForDiskBudget = true;
          extractStopped = true;
          return null;
        }
      }
      const state = await slotNow();
      if (state === "lost") {
        lockLost = true;
        stopped = true;
        stopper.abort();
        return null;
      }
      // Giving the step way: walks in flight finish their chunk and commit.
      if (state === "yield") return null;
      if (budget <= 0) return null;
      const index = nextPlan++;
      const conv = conversations[index]!;
      if (conv.kind === "unkeyed") {
        // A line with no conversation is declined without a model call, but it
        // is a waiting line: it takes its one place under the line budget here,
        // when it is planned, since planning runs ahead of commits.
        budget -= 1;
        return { index, plan: { kind: "unkeyed", conv } };
      }
      const ref: ConversationRef = { kind: conv.kind, id: conv.id };
      const through = await conversationExtractThrough(db, ref);
      const loaded = await loadConversationEventsAfter(db, ref, through, budget);
      if (loaded.length === 0) {
        // Nothing to do here; committed as a no-op so the order holds.
        return { index, plan: { kind: "skip", ref, maxLoaded: null, chosen: 0 } };
      }
      budget -= loaded.length;
      // Every loaded line goes to the read-scope owner, so pairing sees each
      // tool run's boundaries; the eligibility rules apply to the raw line
      // first, as before. Serial, so repeats are the same at any concurrency.
      const loadedRaw = asRawLines(loaded);
      const pairing = await pairingFor(ref, through, loadedRaw);
      const prepared = prepareCandidates(
        loadedRaw,
        [],
        scope,
        maxContentLength,
        isCandidate,
        pairing,
      );
      read.repeats += prepared.repeats;
      read.leftOut += prepared.leftOut;
      read.shortened += prepared.shortened;
      if (prepared.send.length === 0) {
        // Nothing to send (ineligible, left out or repeats): examined, no call.
        return {
          index,
          plan: { kind: "skip", ref, maxLoaded: lastSeq(loaded), chosen: loaded.length },
        };
      }
      const chunks = packEventsForExtract(prepared.send, batchSize, maxContentLength);
      plannedLines.set(index, loaded.length);
      return {
        index,
        plan: {
          kind: "walk",
          ref,
          through,
          loaded,
          chunks,
          pairing,
        },
      };
    }
    return null;
  }

  /**
   * The writes the one-at-a-time loop made for one conversation, each in one
   * transaction opened by the step's fence (`SlotLostError`: nothing written).
   */
  async function commitOne(index: number, plan: ConversationPlan, walk: ConversationWalk | null): Promise<void> {
    if (plan.kind === "unkeyed") {
      await write(() => setConversationExtractThrough(db, plan.conv, plan.conv.minSequence));
      plannedLines.delete(index);
      advanced = true;
      committedLines += 1;
      examinedLines += 1;
      onProgress?.(examinedLines, total);
      return;
    }
    if (plan.kind === "skip") {
      if (plan.maxLoaded != null) {
        const through = plan.maxLoaded;
        await write(() => setConversationExtractThrough(db, plan.ref, through));
        advanced = true;
      }
      plannedLines.delete(index);
      if (plan.chosen > 0) {
        committedLines += plan.chosen;
        examinedLines += plan.chosen;
        onProgress?.(examinedLines, total);
      }
      return;
    }
    if (!walk) {
      plannedLines.delete(index);
      return;
    }
    if (walk.keep) {
      // One write transaction per conversation: its lines' skips cleared, its
      // facts and their links written, its mark moved and its situation
      // saved together, so a history choice recorded by another run sees
      // either none of it or all of it (never a sent line that is still
      // waiting), and the next chunk of the conversation (in any run) reads
      // the situation these lines left. Store writes only: no model or
      // embedding call, no await on anything but the store.
      const ids = await write(async () => {
        await lockExtractCommit(db);
        const written = await persistPending(db, walk.thisPending, storeKnown);
        if (walk.mark != null) {
          await setConversationExtractThrough(db, plan.ref, walk.mark);
          if (walk.clean) await clearPassedStreaks(db, plan.ref, walk.mark);
        }
        await saveSituations(db, walk.thisPending);
        return written;
      });
      // Only once the write has committed (a retried write runs again).
      opts.inserted?.push(...ids);
    }
    plannedLines.delete(index);
    committedDomains.set(index, walk.keep ? walk.domains : []);
    if (walk.degraded) degraded = true;
    // Serial and in order: lands before the next plan at any concurrency.
    if ((walk.refund ?? 0) > 0) budget += walk.refund!;
    if (!walk.degraded && !walk.budgetCut && !walk.yielded) conversationsRead += 1;
    if (walk.keep) {
      committedLines +=
        walk.thisPending.reduce((n, p) => n + p.group.events.length, 0) + walk.remainder;
      if (walk.mark != null) advanced = true;
      if (walk.remainder > 0) {
        examinedLines += walk.remainder;
        onProgress?.(examinedLines, total);
      }
      pending.push(...walk.thisPending);
    }
    if (walk.budgetCut) {
      extractStopped = true;
      stopped = true;
      return;
    }
    // The conversation's own chunks are done. Stop before the next
    // conversation's first batch. The last conversation has nothing further
    // to skip — integrate makes its own check.
    if (tokenBreach && index < conversations.length - 1) {
      extractStopped = true;
      stopped = true;
      return;
    }
    if (tokenBreach && !extractStopped) tokenBreach = null;
  }

  /** Commit every finished conversation that is next in order. */
  async function drainInOrder(): Promise<void> {
    while (!stopped && finished.has(nextCommit)) {
      const done = finished.get(nextCommit)!;
      try {
        await commitOne(nextCommit, done.plan, done.walk);
      } catch (err) {
        if (!(err instanceof SlotLostError)) throw err;
        // Another run holds the step now: this conversation was not written.
        lockLost = true;
        stopped = true;
        stopper.abort();
        break;
      }
      finished.delete(nextCommit);
      nextCommit += 1;
    }
    wakeWaiters();
  }

  async function worker(): Promise<void> {
    try {
      for (;;) {
        while (!stopped && nextPlan - nextCommit >= windowSize) {
          await new Promise<void>((resolve) => committedWaiters.push(resolve));
        }
        // Checked before planning, so plans can run up to c - 1 beyond the
        // window while siblings plan; that only holds a few loaded lines.
        const next = await serial(planNext);
        if (!next) return;
        const walk =
          next.plan.kind === "walk" ? await walkConversation(next.plan, next.index) : null;
        if (walk?.lockLost) {
          lockLost = true;
          stopped = true;
          stopper.abort();
          return;
        }
        finished.set(next.index, { plan: next.plan, walk });
        await serial(drainInOrder);
      }
    } catch (err) {
      // The first failure stops the siblings; theirs are its consequence.
      if (firstError === null) firstError = err;
      stopped = true;
      stopper.abort();
    } finally {
      wakeWaiters();
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, conversations.length) }, () => worker()),
    );
    await queue;
  } finally {
    abort?.removeEventListener("abort", onCallerAbort);
  }

  if (lockLost) return lostExtract();
  if (firstError !== null) {
    if (abort?.aborted || isConsolidateAbort(firstError)) {
      // Stopped by the user. Conversations that finished are kept, each up to
      // its own mark; one still in flight keeps its old mark. Each commit is
      // fenced: once another run holds the step, nothing more is written.
      try {
        for (const index of [...finished.keys()].sort((a, b) => a - b)) {
          const done = finished.get(index)!;
          await commitOne(index, done.plan, done.walk);
        }
      } catch (err) {
        if (!(err instanceof SlotLostError)) throw err;
      }
      if (firstError instanceof ConsolidateAbortError) throw stopWith(firstError);
      // A sibling failed before the stop arrived. The run still ends as a
      // stop, but that failure is reported, not swallowed.
      console.error(`${LOG_PREFIX} extract failed before the stop:`, firstError);
      const stop = new ConsolidateAbortError();
      (stop as Error & { cause?: unknown }).cause = firstError;
      throw stopWith(stop);
    }
    throw firstError;
  }

  if (deferredMarks.length > 0 && cleanCalls > 0) {
    try {
      await write(async () => {
        for (const m of deferredMarks) await markFitRetried(db, m.row, m.kind);
      });
    } catch (err) {
      if (err instanceof SlotLostError) return lostExtract();
      throw err;
    }
  }

  // Failures recorded toward quarantine this run → consecutive failed runs.
  const recorded = new Map<(typeof failures)[number], number>();
  if (failures.length > 0) {
    // A failure followed by a clean call was the chunk, not an outage. For
    // failures after the last clean call (an outage may have begun), one
    // small fixed call decides; it is skipped when the budget already stopped
    // the run or the provider already stopped itself. Its output is discarded.
    //
    // A wrong-format answer, one that ran to its cap, or one line that did
    // not fit even without its context counts only when the run read some
    // real chunk cleanly, before or after it: the tiny check line proves
    // nothing about real chunks.
    const modelBound = (f: { kind: string; cleanOnly?: boolean }): boolean =>
      f.cleanOnly === true || f.kind === "model-shape" || f.kind === "answer-limit";
    const shape = failures.filter((f) => modelBound(f));
    const others = failures.filter((f) => !modelBound(f));
    const confirmed = [
      ...(cleanCalls > 0 ? shape : []),
      ...others.filter((f) => f.at < lastCleanCall),
    ];
    const trailing = others.filter((f) => f.at >= lastCleanCall);
    if (
      trailing.length > 0 &&
      !extractStopped &&
      !providerStop &&
      // Giving the step way: no model call beyond the chunks in hand.
      !yielding &&
      !(onTokenBudget && (await onTokenBudget()))
    ) {
      const probe = await intelligence.extractFactsFromEvents(
        [providerCheckEvent()],
        [],
        null,
        [],
        {
          now: null,
          referents: [],
          segments: [],
          relatedFacts: [],
          vocabulary,
          entityTypes,
          abort,
          // The provider whose failures are being judged, never its fallback.
          session,
          route: "primary",
        },
      );
      if (abort?.aborted || probe.aborted) throw stopWith(new ConsolidateAbortError());
      if (!probe.degraded) {
        confirmed.push(...trailing);
        // The provider answered the check: these failures are the chunks',
        // not the provider's, so this run says nothing about extract health.
        providerAnswered = true;
      }
    }
    if (confirmed.length > 0) {
      try {
        await write(async () => {
          for (const f of confirmed) {
            recorded.set(f, await recordExtractFailure(db, f.ref, f.start, f.end, f.kind));
          }
        });
      } catch (err) {
        if (err instanceof SlotLostError) return lostExtract();
        throw err;
      }
    }
  }

  const paused: ExtractPaused = {
    conversations: pausedConversations.length,
    kept: 0,
    others: conversationsRead,
    atRisk: 0,
    parking: 0,
    kinds: {},
  };
  for (const h of pausedConversations) {
    paused.kinds[h.kind] = (paused.kinds[h.kind] ?? 0) + 1;
    if (h.kept) paused.kept += 1;
    const runs = h.failure ? recorded.get(h.failure) : undefined;
    if (runs !== undefined) {
      if (runs >= QUARANTINE_AFTER_RUNS) paused.parking += 1;
      else paused.atRisk += 1;
    }
  }

  return {
    degraded,
    pending,
    prefixCommitted: degraded && advanced,
    providerStop,
    fit,
    tokenBreach: extractStopped ? tokenBreach : null,
    extractStopped,
    lockLost: false,
    newlyQuarantined,
    retried: retriedRows,
    cleared,
    calls: { made: calls, clean: cleanCalls, providerAnswered },
    paused,
    examined: examinedLines,
    committed: committedLines,
    session,
    read,
    readBy,
    ...(haltForDiskBudget ? { diskBudgetHalt: true } : {}),
    ...(yielding ? { yielded: true } : {}),
  };
}

/** The provider check's one synthetic line. Never stored. */
export const PROVIDER_CHECK_LINE = "I take my coffee black.";

/** A fixed synthetic line for the provider check. Never stored. */
function providerCheckEvent(): SessionEvent {
  return {
    id: "facthouse-provider-check",
    mcp_session_id: null,
    client_session_id: null,
    sequence: 0,
    event_type: "message",
    role: "user",
    content_type: "text",
    content: PROVIDER_CHECK_LINE,
    content_ref: null,
    speaker: null,
    metadata: null,
    created_at: new Date(0).toISOString(),
    occurred_at: null,
  };
}


// ---------------------------------------------------------------------------
// Phase E: embedding
// ---------------------------------------------------------------------------

/**
 * Embed facts that have no vector for the configured model.
 *
 * Works from *the store*, not from what this run happened to integrate. That is
 * what makes it a backfill as well as a write: a run whose provider was down, a
 * store where semantic search was switched on later, and a model change all
 * present identically — facts with no row for the current model — and all drain
 * through this one path with no separate retry bookkeeping.
 *
 * Provider errors never throw (abort does). Semantic search is an enhancement to retrieval; losing it for a
 * run costs recall until the next consolidation, and the alternative — failing
 * a consolidation that has already committed its facts — costs far more.
 * The report is how the CLI can say so: a swallowed error used to look like a
 * successful empty integrate.
 */
async function embedIntegratedFacts(
  db: Db,
  provider: EmbeddingProvider | null,
  config?: Partial<ServerConfig>,
  caller: Pick<
    ConsolidateCaller,
    "abort" | "onEmbedStart" | "onEmbedProgress" | "onEmbedEnd"
  > = {},
): Promise<EmbedRunReport> {
  if (!provider) {
    return { model: null, dimensions: null, embedded: 0, missing: 0 };
  }

  const batchSize = config?.embedding?.batch_size ?? 128;
  let embedded = 0;
  let model: string | null = provider.model ?? null;
  let dimensions: number | null =
    provider.dimensions > 0 ? provider.dimensions : null;
  let started = false;

  const missingOf = async (): Promise<number> => {
    if (!model || !dimensions) return 0;
    return countFactsMissingEmbeddings(db, model, dimensions);
  };

  try {
    throwIfAborted(caller.abort);
    started = true;
    caller.onEmbedStart?.();

    // Dimension is only known after the provider's first call on some backends,
    // so probe with a trivial embed rather than assuming a configured value.
    let probe: EmbeddingResult;
    try {
      probe = await provider.embed(["dimension probe"], "document");
    } catch (err) {
      throwIfAborted(caller.abort);
      throw err;
    }
    throwIfAborted(caller.abort);
    model = probe.model;
    dimensions = probe.dimensions;
    if (!dimensions) {
      return {
        model,
        dimensions: 0,
        embedded: 0,
        error: "provider returned no dimension",
      };
    }

    // Drain the queue rather than taking one batch. `batch_size` bounds the
    // size of a request, which is a property of the provider; it must not also
    // decide how much of the backlog a run clears, or turning semantic search
    // on over an existing store would need one consolidation per 128 facts
    // with no indication that more were owed. The backlog is a one-off — a
    // steady-state run embeds the handful of facts that just integrated.
    const total = await missingOf();
    if (total > 0) caller.onEmbedProgress?.(0, total);

    const attempted = new Set<string>();
    for (;;) {
      throwIfAborted(caller.abort);
      // The disk budget, before each batch: at the budget plus the reserve the
      // facts left without vectors wait, as after any other stop.
      if (!(await factsAllowed(db))) {
        return { model, dimensions, embedded, missing: await missingOf(), refused: "disk-budget" };
      }
      const pending = await getFactsMissingEmbeddings(db, model, dimensions, batchSize);
      if (pending.length === 0) {
        return { model, dimensions, embedded, missing: 0 };
      }

      // If a batch comes back entirely made of facts already written this run,
      // the writes are not clearing the queue and another pass would repeat
      // itself for ever. Stop rather than spin; the rows still missing are the
      // queue, exactly as after any other failure.
      if (pending.every((f) => attempted.has(f.id))) {
        return {
          model,
          dimensions,
          embedded,
          missing: await missingOf(),
          error: "embed queue did not drain",
        };
      }
      for (const f of pending) attempted.add(f.id);

      const t0 = Date.now();
      let result: EmbeddingResult;
      try {
        result = await provider.embed(
          pending.map((f) => f.content),
          // Stored facts are documents. Embedding them as queries would put them
          // in the wrong half of an asymmetrically-trained model and silently
          // degrade every subsequent search.
          "document",
        );
      } catch (err) {
        throwIfAborted(caller.abort);
        throw err;
      }

      if (result.vectors.length !== pending.length) {
        // Misalignment would attach each fact to a different fact's meaning —
        // wrong in a way no downstream check could detect.
        throw new Error(
          `embedding returned ${result.vectors.length} vectors for ${pending.length} facts`,
        );
      }

      // Committed per batch, so a failure part-way through a long backlog keeps
      // everything embedded so far instead of costing the whole run.
      await insertEmbeddings(
        db,
        pending.map((f, i) => ({ fact_id: f.id, vector: result.vectors[i] })),
        result.model,
        result.dimensions,
      );
      embedded += pending.length;
      caller.onEmbedProgress?.(embedded, total, {
        durationMs: Date.now() - t0,
        factCount: pending.length,
      });

      if (pending.length < batchSize) {
        return { model, dimensions, embedded, missing: await missingOf() };
      }
    }
  } catch (err) {
    if (isConsolidateAbort(err)) throw err;
    // Swallowed on purpose. The missing rows are the retry queue; the next run
    // finds exactly these facts again and tries once more. The report is what
    // makes that visible on the CLI. Omit `missing` when the working pair was
    // never known — do not invent a second (model-only) queue.
    return {
      model,
      dimensions,
      embedded,
      ...(model && dimensions ? { missing: await missingOf() } : {}),
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (started) caller.onEmbedEnd?.();
  }
}
