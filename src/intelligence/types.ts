/**
 * Intelligence provider interface for the consolidation pipeline.
 * All methods are async from day one — heuristic resolves synchronously,
 * but sampling/API providers will need async.
 */

import type {
  SessionFact,
  SessionEvent,
  Fact,
  Referent,
  TopicSegment,
  SourceQuality,
  ContextVerdict,
  SupersessionBasis,
} from "../types/data.js";

export type { Referent, TopicSegment };

/** A fact with domain classification applied. */
export interface ClassifiedFact {
  /** Original SessionFact ID. */
  id: string;
  content: string;
  domain: string;
  subdomain: string | null;
}

/** An entity extracted from a fact. */
export interface ExtractedEntity {
  name: string;
  type: string;
  relationship: string;
  /** If the LLM resolved this mention to an existing entity (by id in the
   *  candidate set passed to the provider), that id is here. Absence means
   *  create a new entity. */
  existing_id?: string;
}

/**
 * What came back from an extraction attempt, and whether the attempt happened.
 *
 * An empty `facts` list has two very different causes: a batch of small talk
 * that genuinely holds nothing worth keeping, and an extractor that could not
 * run. Both used to be reported as `[]`, so consolidation could not tell them
 * apart — and it advances its event watermark on an empty run, deliberately, to
 * avoid stalling for ever on a batch that will never yield anything.
 *
 * The result was that a transient model failure permanently discarded a batch of
 * conversation: the events stayed in the database, the watermark moved past
 * them, and nothing ever looked at them again. Silently, behind a
 * successful-looking result.
 *
 * `degraded` separates the two. It means "the configured provider could not do
 * its job", not "the provider found nothing" — a store deliberately configured
 * to use the zero-dependency heuristic is working as intended and must not be
 * treated as failing, or its watermark would never advance at all.
 */
export interface ExtractionOutcome {
  facts: ExtractedFact[];
  /** The configured extractor could not run, and this is a fallback result. */
  degraded: boolean;
  /** User abort. Never a degrade; never heuristic. */
  aborted?: boolean;
  /**
   * Why extract degraded. Only `"timeout"` fires `onExtractTimeout`.
   * Other kinds still hold the watermark; they are not skip-marked.
   */
  degradedKind?: ExtractDegradedKind;
  /**
   * The provider itself cannot do this run's extract (host down, window too
   * small, model cannot follow the format, no token usage to verify a prompt
   * arrived whole). Consolidate stops that provider for the rest of the run;
   * the failure never counts toward a chunk's quarantine streak.
   */
  providerStop?: boolean;
  /**
   * The call failed because the prompt did not fit (rejected or cut by the
   * host). Only the HTTP provider sets it. A reread that fails this way is
   * treated like an unconfident reread, never split.
   */
  sizeFailure?: boolean;
  /**
   * A non-overflow host rejection of a prompt the walker can bring under the
   * pessimistic floor by sending fewer lines. Not a new degraded kind: the
   * outcome stays `other`. Set only on the main extract loop, and only when
   * the window is already confirmed.
   */
  hostError?: boolean;
  /** One line for the person: what failed and what to do. No content. */
  degradedDetail?: string;
  /** The host cut a prompt and the answer was discarded (counted per run). */
  cut?: boolean;
  /**
   * Split before any call: the chunk could not fit the window even with its
   * context at the floors. Planning, not a failure; never reported as one.
   */
  preflight?: boolean;
  /**
   * A chunk failure that counts toward quarantine only when the run read some
   * real chunk cleanly (it might be the host, not the chunk).
   */
  countOnlyWithCleanCall?: boolean;
  /**
   * 0–1, optional. Absent + !degraded means confident — the heuristic empty
   * extract must not trigger a reread or the watermark would never move.
   * Below EXTRACT_REREAD_CONFIDENCE the caller may show a short reminder.
   */
  confidence?: number;
  /** Current activity gist. Optional; omitting it must not mark degraded. */
  now?: string | null;
  /** Last-known deictic board for this now. Optional. */
  referents?: Referent[];
  /**
   * True only for a return-worthy break ("back to the previous thing").
   * Binding churn and refinements are false/omitted.
   */
  topic_shifted?: boolean;
}

/** Extra D→I context beyond the four positional extract arguments. */
export interface ExtractExtras {
  now?: string | null;
  referents?: Referent[];
  segments?: TopicSegment[];
  reminderEvents?: SessionEvent[];
  /**
   * Bounded related integrated facts for this extract (hybrid search, capped).
   * Same list as the longTermMemory argument. Cue, not veto.
   */
  relatedFacts?: Fact[];
  /**
   * Domains this store already uses (table + config). Extract must name these
   * so the model reuses `warehouse` rather than coining `data-warehouse`.
   */
  vocabulary?: import("../types/config.js").DomainDef[];
  /**
   * Entity types already in the graph, most-used first. Same job as vocabulary
   * for `type` spellings (`dbt_model` vs `model`).
   */
  entityTypes?: string[];
  abort?: AbortSignal;
  /**
   * State learned during one consolidate run (the HTTP host's window). Owned by
   * the run, never by the provider: the provider object lives for the server
   * process, and the host's window can change between runs.
   */
  session?: ExtractSession;
  /**
   * Which provider serves this call when extract has a fallback. Consolidate
   * decides once per run after a provider stop; the router only reads it.
   */
  route?: "primary" | "fallback";
  /**
   * Characters per token for this call's fit and for the host-error split
   * check. A host-error sibling passes the parent call's ratio so a whole
   * read in between cannot change the prompt the check measured. Absent: the
   * session's current ratio.
   */
  charsPerToken?: number;
}

export type ExtractDegradedKind =
  | "timeout"
  | "overflow"
  | "other"
  | "context-too-small"
  | "unreachable"
  | "model-shape"
  | "no-usage"
  | "answer-limit";

/** Learned during one run; see ExtractExtras.session. */
export interface ExtractSession {
  /** Tokens the host serves for this model; null while unknown. */
  window: number | null;
  /** The probe in flight, shared by concurrent calls. */
  windowProbe: Promise<void> | null;
  /** Probes made this run (a probe that found nothing may be tried again). */
  windowProbes?: number;
  /** The host refused frequency_penalty this run; never sent again. */
  penaltyRejected?: boolean;
  /**
   * The window was seen after one of our own calls (or named in a host
   * error). A window probed before any of our calls may be another client's
   * load and is only provisional.
   */
  windowConfirmed?: boolean;
  /** Smallest characters-per-token seen on whole calls under a confirmed window. */
  ratioMin?: number;
  /** Calls this run has made to the host (the window is probed before the first only). */
  calls?: number;
  /**
   * Where `window` came from. Display only (the run's summary line and
   * the last-run record); the fit reads `window` and `windowConfirmed`, never this.
   */
  windowSource?: ExtractWindowSource;
  /** Provider events this run, summarised once at the end instead of one line each. */
  events?: ExtractEventCounts;
}

/**
 * - `host-provisional`: listed by the host before any call of ours (may be
 *   another client's load).
 * - `host-confirmed`: listed by the host after one of our calls.
 * - `refusal`: named in the host's refusal of an over-long prompt.
 */
export type ExtractWindowSource = "host-provisional" | "host-confirmed" | "refusal";

/** A prompt the host cut, by how the cut was detected. */
export interface ExtractCutCounts {
  /** The host read far fewer tokens than the prompt holds: the prompt was cut. */
  prompt: number;
  /** Prompt plus answer reached the window: the answer ran into it. */
  answer: number;
  /** The answer stopped below its cap: the host shifted the context while answering. */
  shift: number;
  /** The host read exactly half its window, confirmed by a resend. */
  half: number;
}

/** What the provider did this run, counted (one summary line, not one line each). */
export interface ExtractEventCounts {
  /** One line read again with a repetition penalty after its answer looped. */
  penaltyRereads: number;
  /** One line read again without its surrounding context. */
  contextFreeRereads: number;
  /** Malformed fact items or entities dropped from otherwise usable answers. */
  malformedDropped: number;
  /** Answers (or envelopes) that were not JSON. */
  notJson: number;
  /** Answers that were JSON but not the extract format. */
  wrongFormat: number;
  /** Calls with no answer in time (each after one quiet retry). */
  timeouts: number;
  /** Other host errors returned for a chunk (not a provider stop). */
  hostErrors: number;
  cuts: ExtractCutCounts;
}

export function newExtractEventCounts(): ExtractEventCounts {
  return {
    penaltyRereads: 0,
    contextFreeRereads: 0,
    malformedDropped: 0,
    notJson: 0,
    wrongFormat: 0,
    timeouts: 0,
    hostErrors: 0,
    cuts: { prompt: 0, answer: 0, shift: 0, half: 0 },
  };
}

export function newExtractSession(): ExtractSession {
  return { window: null, windowProbe: null, events: newExtractEventCounts() };
}

/** Rich per-fact output from holistic D→I extraction. */
export interface ExtractedFact {
  content: string;
  domain_hint: string | null;
  /** Short subdomain tag (e.g. "beverage", "dietary"). */
  subdomain_hint?: string | null;
  /** LLM self-assessed confidence 0–1 for this extraction. */
  confidence_signal?: number | null;
  /** LLM-assessed durability/importance 0–1. */
  importance_signal?: number | null;
  /** Short description of what the conversation was about when this was stated. */
  capture_context?: string | null;
  /** ISO timestamp when the fact became true, if stated. */
  valid_from?: string | null;
  /** ISO timestamp when the fact stopped being true, if stated. */
  valid_until?: string | null;
  /** Entities mentioned in this fact, pre-resolved against existing candidates. */
  entities?: ExtractedEntity[];
  /** Which provider produced this extraction. Consolidate uses this to
   *  propagate source_quality through to integrated facts. */
  source_quality?: SourceQuality;
}

/** A candidate for superseding an existing fact. */
export interface SupersessionCandidate {
  existingFactId: string;
  reason: string;
  /** Absent when the provider did not say, or said something outside the list. */
  basis?: SupersessionBasis;
  /** The provider that produced this proposal. The fallback reports itself. */
  source_quality: SourceQuality;
}

/**
 * Evidence passed into supersession. `project` and `projects` are short
 * keys. `verdicts` compares the new fact's recorded project with each
 * existing fact's. `answeredBy` is filled by the provider that actually
 * answered, including a decision not to propose.
 */
export interface SupersessionContext {
  project: string | null;
  verdicts: ReadonlyMap<string, ContextVerdict>;
  projects: ReadonlyMap<string, string | null>;
  answeredBy?: SourceQuality;
  /**
   * Set by a batching provider when this fact was decided by a call of its
   * own (its batch call failed), so integrate does not ask it alone again.
   */
  judgedAlone?: boolean;
}

/** One new fact of a batched supersession call, with what it is judged against. */
export interface SupersessionBatchItem {
  newFact: ClassifiedFact;
  existingFacts: Fact[];
  context: SupersessionContext;
}

/** Result of reconciling a candidate against existing knowledge.
 *  'add' = genuinely new, 'noop' = duplicate, 'enrich' = paraphrase/corroboration
 *  of an existing fact (boost the existing fact's confidence instead of creating).
 *  Supersession is a separate mechanism — not a reconcile decision. */
export type ReconcileDecision =
  | { kind: "add" }
  | { kind: "noop" }
  | { kind: "enrich"; existingFactId: string };

/** Session summary produced during consolidation. */
export interface SessionSummary {
  summary: string;
  openThreads: string[];
}

/**
 * Intelligence provider — pluggable backend for consolidation intelligence.
 * Implementations: heuristic (keyword/regex), sampling (MCP client LLM),
 * cli (subprocess), http (OpenAI-compat chat), api (stub).
 */
export interface IntelligenceProvider {
  /** Classify facts into domains/subdomains.
   *  sessionContext is optional — reserved for future providers that need
   *  a conversation summary (LLM-based providers). The heuristic provider ignores it. */
  classifyFacts(
    facts: SessionFact[],
    sessionContext?: string,
  ): Promise<ClassifiedFact[]>;

  /** Extract entities from facts holistically across the batch. Each fact's
   *  entity list as the model returned it, one per fact by `entityListsById`
   *  (entity-shape.ts): a reply is data, not a typed value, so consolidate
   *  checks every list with `usableEntities` before anything reaches the graph. */
  extractEntities(
    facts: SessionFact[],
  ): Promise<Map<string, unknown>>;

  /** Extract facts from raw session events (D→I transition). */
  /** Extract durable facts from events since the last consolidation.
   *  @param events           Session events with sequence > last watermark
   *                          — candidates for extraction. The only lines to
   *                          extract from.
   *  @param workingMemory    Short raw prefix of THIS conversation (evidence
   *                          that session_now has not drifted). NOT the
   *                          disambiguation table and NOT re-extracted.
   *  @param sessionSummary   Rolling gist of the episode (optional).
   *  @param longTermMemory   Small related set of integrated facts (optional).
   *                          Same list as extras.relatedFacts. Cue and
   *                          de-dupe; must not veto a contradicting new line.
   *  @param extras           session_now, referents, closed segments, and
   *                          optional reminder_events on a forgetfulness retry. */
  extractFactsFromEvents(
    events: SessionEvent[],
    workingMemory: SessionEvent[],
    sessionSummary?: string | null,
    longTermMemory?: Fact[],
    extras?: ExtractExtras,
  ): Promise<ExtractionOutcome>;

  /**
   * Detect if a new fact supersedes an existing one.
   * `context`, when present, carries the project each fact was recorded in.
   * Reconcile does not take it.
   */
  detectSupersession(
    newFact: ClassifiedFact,
    existingFacts: Fact[],
    context?: SupersessionContext,
  ): Promise<SupersessionCandidate | null>;

  /**
   * How many new facts one `detectSupersessionBatch` call may judge. A
   * provider without batching omits both methods (or reports 1), and
   * integrate makes one `detectSupersession` call per fact.
   */
  supersessionBatchLimit?(): number;

  /**
   * Judge several new facts in one call. Result k aims to return what
   * `detectSupersession(items[k].newFact, items[k].existingFacts,
   * items[k].context)` would: same list, same validation, though the prompt
   * also shows the batch's other new facts. Integrate guarantees: items are in said
   * order, in one domain, recorded in one project; item k's `existingFacts`
   * is one shared list plus items 0..k-1 as would-be facts, so a later fact
   * may replace an earlier one of the same batch.
   */
  detectSupersessionBatch?(
    items: SupersessionBatchItem[],
  ): Promise<Array<SupersessionCandidate | null>>;

  /** Reconcile candidate against existing knowledge: 'add' if new, 'noop' if
   *  duplicate. Supersession is a separate mechanism via detectSupersession. */
  reconcile(
    candidate: SessionFact,
    existingFacts: Fact[],
  ): Promise<ReconcileDecision>;

  /** Generate the rolling session summary. The returned `summary` is the
   *  CUMULATIVE summary of the session as of this consolidation — combining
   *  any prior summary with what was just integrated. Stored on the
   *  consolidations row; the latest row's summary acts as long-range working
   *  memory for the next consolidation in the same session.
   *  @param priorSummary  Rolling summary from the latest prior consolidation
   *                       in this session, if any. Null/undefined for the
   *                       first consolidation in a session. */
  summarise(
    facts: SessionFact[],
    integratedFacts: Fact[],
    priorSummary?: string | null,
    closedTopics?: string[],
  ): Promise<SessionSummary>;

  /**
   * How many conversations' extract calls this provider can run side by side.
   * Absent means 1. Chunks inside one conversation always run in order (each
   * carries the previous chunk's situation); this is across conversations.
   */
  readonly extractConcurrency?: number;
}
