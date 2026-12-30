/**
 * Knowledge capture and session-context recall tools.
 * Provides capture_fact (fast append-only capture buffer) and
 * get_session_context (retrieves facts captured in the current session).
 */

import type { ExtractDegradedKind } from "../intelligence/types.js";
import {
  CHECK_ANSWERS,
  CONDITION_MAX_CHARS,
  recordFactCheck,
  withCondition,
  type FactCheckResult,
} from "../db/fact-checks.js";
import { assertAs } from "../intelligence/credence.js";
import { saidAtFor } from "../intelligence/line-time.js";
import { openConflictsFor } from "../db/open-conflicts.js";
import type { Db } from "../db/connection.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionFact } from "../types/data.js";
import { type ServerConfig } from "../types/config.js";
import type { SessionManager } from "./session-manager.js";
import type { IntelligenceProvider } from "../intelligence/types.js";
import type { EmbeddingProvider } from "../embedding/types.js";
import { envValue } from "../identity.js";
import {
  insertSessionFact,
  getUnconsolidatedSessionFacts,
  linkFactSource,
  speakerRoleOf,
} from "../db/session-facts.js";
import { getEventById } from "../db/sessions.js";
import { hasText, storableId } from "../db/stored-text.js";
import { toolError } from "./tool-error.js";
import { ConsolidateAbortError, isConsolidateAbort } from "../intelligence/abort.js";
import { loadStoreVocabulary } from "../db/domains.js";
import { knownDomainNames, needsKnownDomains } from "../intelligence/stage-shapes.js";
import { diskBudgetRefusedMessage, requireFactsAllowed } from "../db/disk-budget.js";
import {
  consolidate,
  embedReportVisible,
  type ConsolidationResult,
  type ConsolidateSteps,
  type ConsolidateCaller,
} from "../intelligence/consolidate.js";
import { ALL_STEPS, EXTRACT_CAP_EVENTS } from "../intelligence/steps.js";
import { captureFactDescription } from "./capture-fact-description.js";
import {
  briefingOptionsFor,
  buildBriefing,
  sessionContextDescription,
} from "./resources.js";

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

export interface FactManager {
  /** Capture a fact into the session staging buffer. Returns null if duplicate. */
  captureFact(opts: {
    content: string;
    domain_hint?: string | null;
    confidence?: number | null;
    importance?: number | null;
    capture_context?: string | null;
    source_event_id?: string | null;
  }): Promise<SessionFact | null>;

  /** Retrieve session facts for the current or specified session. */
  getSessionContext(sessionId?: string): Promise<SessionFact[]>;

  /** Run the consolidation pipeline. Default: copy, extract, integrate. */
  runConsolidate(
    steps?: ConsolidateSteps,
    caller?: ConsolidateCaller,
  ): Promise<ConsolidationResult>;

  /**
   * Resolves when no run is in flight and no consolidate tool call is still
   * building or sending its answer. Starts nothing. The server's stop waits
   * here before it closes the store and the connection.
   */
  settled(): Promise<void>;

  /** Register capture_fact, get_session_context, and consolidate MCP tools. */
  registerTools(server: McpServer): void;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface FactManagerOpts {
  autoLinkEvents?: number;
  /** The session-start briefing budget (0 = off). Resolved from config. */
  briefingTokens?: number;
  intelligence?: IntelligenceProvider;
  /** Null when semantic search is off — the shipped default. */
  embedding?: EmbeddingProvider | null;
  serverConfig?: Partial<ServerConfig>;
  /**
   * Called after a consolidation run commits, for runs that did work. Used to
   * tell subscribed clients that the computed resources have changed.
   *
   * Hooked here rather than at the scheduler because consolidation has two
   * entry points — the scheduler and the `consolidate` tool — and both funnel
   * through runConsolidate. Must not throw: consolidation has already
   * committed by this point, and the scheduler swallows exceptions, so a
   * throwing hook would be invisible.
   */
  onConsolidated?: (result: ConsolidationResult) => void;
  /**
   * This store's `config.sources`. Named sources → correction-only
   * capture_fact description; empty/omitted → proactive capture. The
   * description is the one instruction layer every client reads.
   */
  sources?: unknown;
  /**
   * Called at the start of MCP capture_fact / get_session_context /
   * consolidate. Used to copy new lines on a copy store. Must not throw.
   */
  beforeRead?: () => Promise<void>;
  /**
   * The copy step for consolidate: the server's heartbeat. Returns how many
   * events landed so the run can report it. Absent on a record store.
   */
  copy?: () => Promise<{ events_inserted: number }>;
  /**
   * After every run (the tool and each moment), before anything is told:
   * room for new lines (the server passes `afterRunRoom`). May change the
   * result's `diskBudget`.
   */
  afterRun?: (result: ConsolidationResult) => Promise<void>;
  /**
   * Aborted when the server stops: every run in flight stops at its next
   * check, and no new run starts. A model call already in flight is cut only
   * when the provider was built with the same signal (the server builds it so).
   */
  stop?: AbortSignal;
}

/** A run asked for after the server began to stop. Thrown before anything is copied, claimed or spent. */
export class ServerStoppingError extends Error {
  constructor() {
    super(CONSOLIDATE_STOPPING_REFUSED);
    this.name = "ServerStoppingError";
  }
}

/** The consolidate tool's answer when the server is stopping and starts nothing. */
export const CONSOLIDATE_STOPPING_REFUSED =
  "Facthouse is stopping, so it started nothing: nothing was copied, extracted or integrated, and what waits still waits.";

/** The consolidate tool's answer when a stop cut its run; the run's counts follow it. */
export const CONSOLIDATE_STOPPED =
  "Facthouse is stopping, so this consolidate stopped where it was. " +
  "The counts below are what it finished; facts it had not integrated still wait.";

/** The same, when the stopped run's counts could not be read: no counts are promised. */
export const CONSOLIDATE_STOPPED_NO_COUNTS =
  "Consolidate stopped where it was. Facts it had not integrated still wait.";

/**
 * When to call check_fact. The answer is a label the store keeps; a denial
 * retires the fact (kept for history, no longer returned).
 */
export const CHECK_FACT_DESCRIPTION =
  `Report the user's answer after you checked a fact with them. Call this ` +
  `when a fact came back with assert_as ask, or any fact you checked with the ` +
  `user, and when the user tells you unprompted that something you recalled ` +
  `was never right.

` +
  `confirmed raises its confidence, usually to assert_as state. denied means ` +
  `the user says it was never right: it is retired, kept in history but no ` +
  `longer returned; if they gave the right version, also call capture_fact ` +
  `with it. A fact that was right but has changed (they moved, changed job, ` +
  `renamed something) is not denied: call capture_fact with the new version ` +
  `and the old one is superseded with its history. unsure records the answer ` +
  `and leaves the fact stored; a fact in a conflict stays flagged. Report ` +
  `each check once.

` +
  `For a fact that carries conflict_with, report each side the user answers ` +
  `for: confirmed for a side that holds, denied for one that was never right, ` +
  `confirmed for both when the user says both hold. The result repeats ` +
  `conflict_with while the other side still needs an answer.

` +
  `conditional means the user said the fact is right only in a stated ` +
  `situation (a purpose, a place, a time of year): pass when, a short phrase ` +
  `in the user's words such as "for tax purposes" or "in winter". The fact ` +
  `is kept as it is and returned from then on with "(applies: …)" after it, ` +
  `and its conflict is settled. The condition stays through a later ` +
  `confirmed or unsure for that fact; to change the phrase, send conditional ` +
  `again. unconditional means the user said the fact holds whatever the ` +
  `situation, not only in the one they gave: the condition is dropped and ` +
  `no other fact is changed. It counts as their confirmation, so do not also ` +
  `send confirmed. Its result carries content without the condition and no ` +
  `applies_when, and repeats conflict_with when the other side needs an ` +
  `answer again. A conditional result carries applies_when and content as ` +
  `the fact now reads; no conflict_with in a result means nothing is left ` +
  `to ask. When each of ` +
  `two conflicting facts holds in ` +
  `its own situation, call once per fact; when the user gives a situation ` +
  `for only one, report that one and do not invent a condition for the ` +
  `other. conditional is only for a fact that carries, or carried, ` +
  `conflict_with. It is not for a change over time: capture the new version ` +
  `instead. It is not for something the user says to others without holding ` +
  `it: report that fact as denied and capture what the user says as their ` +
  `statement, for example "The user tells clients they are based in Leeds". ` +
  `Record what the user said, not a judgement of it. A condition is text: ` +
  `every connected client can read every fact.`;

/**
 * What check_fact returns: the fact after the answer, and, while it is still
 * in an open conflict, the other side, so the caller knows whether that one
 * still needs asking.
 */
export async function checkFactPayload(
  db: Db,
  result: FactCheckResult,
): Promise<Record<string, unknown>> {
  const conflict =
    result.fact.status === "active"
      ? (await openConflictsFor(db, [result.fact.id])).get(result.fact.id)
      : undefined;
  return {
    fact_id: result.fact.id,
    answer: result.answer,
    retired: result.retired,
    status: result.fact.status,
    confidence: result.fact.confidence,
    assert_as: assertAs(result.fact.confidence, conflict?.floor ?? false),
    ...(result.applies_when
      ? {
          applies_when: result.applies_when,
          content: withCondition(result.fact.content, result.applies_when),
        }
      : // After a condition is dropped, show the fact as it now reads.
        result.answer === "unconditional"
        ? { content: result.fact.content }
        : {}),
    ...(conflict ? { conflict_with: conflict.with } : {}),
  };
}

export function createFactManager(
  db: Db,
  sessionManager: SessionManager,
  opts?: FactManagerOpts,
): FactManager {
  const linkCount = opts?.autoLinkEvents ?? 5;
  const intelligence = opts?.intelligence;
  const embedding = opts?.embedding ?? null;
  const serverConfig = opts?.serverConfig;
  const stop = opts?.stop;

  /**
   * Every consolidate run in flight, and every consolidate tool call still
   * building its answer. Both entry points (the scheduler and the tool) run
   * through this manager, so it is the one owner the server's stop waits on.
   */
  const inFlight = new Set<Promise<unknown>>();
  function track<T>(work: Promise<T>): Promise<T> {
    inFlight.add(work);
    const done = (): void => void inFlight.delete(work);
    work.then(done, done);
    return work;
  }

  /** One run: the caller's stop and the server's stop both reach consolidate's own checks. */
  async function runOne(
    provider: IntelligenceProvider,
    steps: ConsolidateSteps,
    caller: ConsolidateCaller,
  ): Promise<ConsolidationResult> {
    const session = sessionManager.getActiveSession();
    const abort = caller.abort && stop ? AbortSignal.any([caller.abort, stop]) : (caller.abort ?? stop);
    const result = await consolidate(db, provider, serverConfig, embedding, steps, {
      // The copy step is the same heartbeat every tool read uses, so a
      // consolidate never reads stale D and never walks the disk twice.
      copy: caller.copy ?? opts?.copy,
      extractLimit: caller.extractLimit,
      trigger: caller.trigger ?? "mcp",
      sourceTool: caller.sourceTool ?? session?.source_tool ?? null,
      project: caller.project ?? envValue("PROJECT") ?? session?.project ?? null,
      abort,
    });
    await opts?.afterRun?.(result);

    // Skipped runs (lock contention, nothing pending) changed no knowledge,
    // so there is nothing for subscribers to re-read.
    if (!result.skipped && opts?.onConsolidated) {
      try {
        opts.onConsolidated(result);
      } catch {
        // A notification failure must never fail a committed consolidation.
      }
    }
    return result;
  }

  /**
   * Importance at capture is whatever the caller stated, or nothing.
   *
   * Capture cannot know a fact's domain — the classifier has not run — so it
   * cannot apply a domain's default. It used to try, keyed on the caller's
   * `domain_hint`, which callers rarely pass. Everything else resolves at
   * integration, where the domain is known. Null means "not scored yet", which
   * is true.
   */
  function resolveImportance(explicit: number | null | undefined): number | null {
    return explicit ?? null;
  }

  /** Auto-link to the last N events in the session as contextual sources. */
  async function autoLinkRecentEvents(sessionFactId: string, sessionId: string): Promise<void> {
    if (linkCount <= 0) return;

    // Match either column — events may be tagged with the MCP session id
    // (tool-originated) or the client session id (hook-originated). See schema v2.
    const rows = (await db
      .prepare(
        `SELECT id FROM session_events
         WHERE mcp_session_id = ? OR client_session_id = ?
         ORDER BY sequence DESC
         LIMIT ?`,
      )
      .all(sessionId, sessionId, linkCount)) as Array<{ id: string }>;

    for (const row of rows) {
      await linkFactSource(db, {
        session_fact_id: sessionFactId,
        event_id: row.id,
        relevance: 0.5,
        extraction_type: "contextual",
      });
    }
  }

  const manager: FactManager = {
    async captureFact(input) {
      // Starts the session if an earlier start failed; else says why not.
      const session = await sessionManager.requireSession("capture_fact");

      // Blank once NULs are removed is empty: the store keeps no NUL (stored-text.ts).
      if (!hasText(input.content)) {
        throw new Error("Fact content must not be empty.");
      }
      // A line id holding a NUL names no line the store holds.
      const sourceEventId = storableId(input.source_event_id);

      const importance = resolveImportance(input.importance);

      // The store's disk budget: at the budget plus its reserve no new
      // knowledge is written (checked before anything is).
      await requireFactsAllowed(db);

      const sourceEvent = sourceEventId
        ? await getEventById(db, sourceEventId)
        : null;

      // The store's domain names, read only when they could change what the
      // domain rule makes of this hint (a name too long for a new one, or with
      // no word in it, that the store may already route to). The same names
      // integrate under this config would accept, read outside the insert.
      const known = needsKnownDomains(input.domain_hint)
        ? knownDomainNames(await loadStoreVocabulary(db, serverConfig?.domains ?? []))
        : new Set<string>();

      const fact = await insertSessionFact(db, {
        session_id: session.id,
        content: input.content,
        source_origin: "explicit",
        source_event_id: sourceEventId,
        speaker_role: speakerRoleOf(sourceEvent?.role),
        speaker: sourceEvent?.speaker ?? null,
        // The named line's time when it has one; otherwise now. This tool
        // is called while the conversation is happening.
        said_at: saidAtFor(sourceEvent, []) ?? new Date().toISOString(),
        domain_hint: input.domain_hint ?? null,
        // Null when the caller gave none. A given value is a hedge: the
        // fact's score is derived from evidence, and this can only lower it.
        confidence: input.confidence ?? null,
        // Left null when nothing knows yet — deliberately, and this is the
        // whole point. Stamping DEFAULT_IMPORTANCE here made the column
        // non-null forever, and integration resolves
        // `importance ?? importance_signal ?? domain default ?? baseline`.
        // A non-null value short-circuits that chain at its first link, so both
        // the provider's LLM judgement and the domain's default were unreachable
        // for every explicit capture: everything scored 0.5, and "The user is
        // called Alex Rivera" ranked level with "Minor trivial detail".
        // resolveImportance already says "let downstream logic decide" — this
        // lets it.
        importance,
        source_tool: session.source_tool,
        capture_context: input.capture_context ?? null,
        // Facts captured deliberately by the AI/user via this tool are
        // 'explicit' regardless of which intelligence provider is active —
        // they didn't come from regex extraction or LLM inference.
        source_quality: "explicit",
      }, known);

      if (!fact) return null; // duplicate

      // Link explicit source first (primary takes priority over contextual)
      if (sourceEventId) {
        await linkFactSource(db, {
          session_fact_id: fact.id,
          event_id: sourceEventId,
          relevance: 1.0,
          extraction_type: "primary",
        });
      }

      // Auto-link to recent events (INSERT OR IGNORE skips already-linked primary)
      await autoLinkRecentEvents(fact.id, session.id);

      return fact;
    },

    async getSessionContext(sessionId) {
      const id = sessionId ?? (await sessionManager.activeSession())?.id;
      if (!id) return [];
      return await getUnconsolidatedSessionFacts(db, id);
    },

    async runConsolidate(
      steps: ConsolidateSteps = ALL_STEPS,
      caller: ConsolidateCaller = { trigger: "mcp" },
    ) {
      // First, before the copy step (a store write) or any claim: a server
      // that is stopping starts nothing.
      if (stop?.aborted) throw new ServerStoppingError();
      if (!intelligence) {
        throw new Error("No intelligence provider configured for consolidation.");
      }
      return track(runOne(intelligence, steps, caller));
    },

    settled: async () => {
      for (;;) {
        while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
        // One macrotask: every microtask has then run, so the SDK has written
        // the answer of a consolidate that just settled before anyone closes
        // the connection.
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (inFlight.size === 0) return;
      }
    },

    registerTools(server) {
      // ---------------------------------------------------------------
      // capture_fact
      // ---------------------------------------------------------------
      server.tool(
        "capture_fact",
        captureFactDescription(opts?.sources),
        {
          content: z.string().describe("The fact to capture"),
          domain_hint: z
            .string()
            .optional()
            .describe(
              "Suggested domain. Domains are whatever this store uses, not a " +
                "fixed list — call get_schemas to see them, reuse an existing one " +
                "where it fits, and propose a new short lowercase noun when none " +
                "does. Omit it and the server will classify.",
            ),
          confidence: z
            .number()
            .min(0)
            .max(1)
            .optional()
            .describe(
              "Optional. Leave it out unless you doubt the fact. A value can only " +
                "lower how firmly the fact is held, never raise it: use it for a " +
                "hedge such as \"the user might be…\" (0.0–1.0).",
            ),
          importance: z
            .number()
            .min(0)
            .max(1)
            .optional()
            .describe(
              "How important (0.0–1.0). High for medical/safety, low for casual preferences",
            ),
          capture_context: z
            .string()
            .optional()
            .describe("What the conversation is about right now"),
          source_event_id: z
            .string()
            .optional()
            .describe("ID of the event that prompted this capture"),
        },
        async (args) => {
          try {
            await opts?.beforeRead?.();
            // The hint is stored as the domain rule makes it (normalised, so
            // "medicaL " cannot become a sibling domain; unusable → none).
            const fact = await manager.captureFact({
              content: args.content,
              domain_hint: args.domain_hint,
              confidence: args.confidence,
              importance: args.importance,
              capture_context: args.capture_context,
              source_event_id: args.source_event_id,
            });

            if (!fact) {
              return {
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify({ duplicate: true }),
                  },
                ],
              };
            }

            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify({
                    fact_id: fact.id,
                    session_id: fact.session_id,
                    content_hash: fact.content_hash,
                    duplicate: false,
                  }),
                },
              ],
            };
          } catch (err: unknown) {
            return toolError(err instanceof Error ? err.message : String(err));
          }
        },
      );

      // ---------------------------------------------------------------
      // check_fact
      // ---------------------------------------------------------------
      server.tool(
        "check_fact",
        CHECK_FACT_DESCRIPTION,
        {
          fact_id: z.string().describe("The id of the fact you checked (fact.id from a result)"),
          answer: z
            .enum(CHECK_ANSWERS)
            .describe(
              "confirmed: the user said it is right. denied: the user said it " +
                "was never right (not that it has changed). conditional: the user " +
                "said it is right only in a stated situation; pass when. " +
                "unconditional: the user said it holds whatever the " +
                "situation, dropping the one they gave before. unsure: the " +
                "user did not know.",
            ),
          when: z
            .string()
            .optional()
            .describe(
              `Required with conditional; otherwise omit. The situation in the ` +
                `user's words, a short phrase of at most ${CONDITION_MAX_CHARS} ` +
                `characters, for example "for tax purposes" or "in winter". Not ` +
                `a sentence, not a change over time, and not who the user says ` +
                `it to.`,
            ),
        },
        async (args) => {
          try {
            await opts?.beforeRead?.();
            const result = await recordFactCheck(db, {
              factId: args.fact_id,
              answer: args.answer,
              when: args.when ?? null,
              sessionId: (await sessionManager.activeSession())?.id ?? null,
              retireSystemTime: serverConfig?.temporal?.mode === "bitemporal",
            });
            return {
              content: [
                { type: "text" as const, text: JSON.stringify(await checkFactPayload(db, result)) },
              ],
            };
          } catch (err: unknown) {
            return toolError(err instanceof Error ? err.message : String(err));
          }
        },
      );

      // ---------------------------------------------------------------
      // get_session_context
      // ---------------------------------------------------------------
      server.tool(
        "get_session_context",
        sessionContextDescription(opts?.briefingTokens),
        {
          session_id: z
            .string()
            .optional()
            .describe(
              "Session to query. Omit for the current session.",
            ),
        },
        async (args) => {
          await opts?.beforeRead?.();
          // One read of the session: the facts and session_id answer the same one.
          const sessionId =
            args.session_id ?? (await sessionManager.activeSession())?.id ?? null;
          const facts = sessionId ? await manager.getSessionContext(sessionId) : [];

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  session_id: sessionId,
                  briefing: await buildBriefing(
                    db,
                    opts?.briefingTokens,
                    briefingOptionsFor(opts?.serverConfig?.intelligence),
                  ),
                  count: facts.length,
                  facts: facts.map((f) => ({
                    id: f.id,
                    content: f.content,
                    domain_hint: f.domain_hint,
                    importance: f.importance,
                    capture_context: f.capture_context,
                    source_origin: f.source_origin,
                    created_at: f.created_at,
                  })),
                }),
              },
            ],
          };
        },
      );

      // ---------------------------------------------------------------
      // consolidate
      // ---------------------------------------------------------------
      if (intelligence) {
        server.tool(
          "consolidate",
          `Copy, extract, and integrate. Copies new lines from named sources, ` +
            `extracts candidate facts from them, and integrates pending facts: ` +
            `domains, entities, duplicates, contradictions, the knowledge graph.\n\n` +
            `Call this after capturing several facts, at a topic change, or ` +
            `before the conversation ends.\n\n` +
            `Extract is capped at ${EXTRACT_CAP_EVENTS} of the oldest waiting ` +
            `lines per call; events_remaining in the result says how many wait. ` +
            `Pass all: true to take the whole backlog in one call, or limit: N ` +
            `for the oldest N.\n\n` +
            `When meaning search is on, integrate also embeds currently-true facts ` +
            `that have no vector for the working model. A result with ` +
            `facts_integrated: 0 can still have written vectors — read embedding ` +
            `(embedded, missing, error). Call get_stats for store-wide coverage.\n\n` +
            `entities_skipped counts named things the model returned without a ` +
            `usable name, type or relationship; they were not linked, and their ` +
            `facts were still integrated.\n\n` +
            `quarantine is present when extract has set chunks aside: a chunk ` +
            `that failed in two consecutive runs while the model was otherwise ` +
            `answering is set aside so its conversation carries on, and its lines ` +
            `are kept. newly_quarantined is set aside this run; retried and cleared ` +
            `count chunks re-read this run (a retry the user ran, or the one ` +
            `automatic re-read a local model gives each held chunk); chunks and ` +
            `lines are what is still held. ` +
            `When chunks is above 0, tell the user those lines are kept but not in ` +
            `memory yet; do not call consolidate again for them.\n\n` +
            `extract_stop is present when the model that extracts stopped for the ` +
            `rest of this run (host down or not answering in time, its context ` +
            `window too small, it could not follow the extract format, or it does ` +
            `not report token usage). Tell the user its detail. switched_to "cli" ` +
            `means the rest went to the CLI fallback, which is billed and capped ` +
            `(budget_stop says if the cap ended the run); null means the remaining ` +
            `lines wait, and fallback_blocked, when present, says why the fallback ` +
            `was not used. While switched_to is null, do not call consolidate ` +
            `again until the user has fixed the cause.\n\n` +
            `rules_fallback is set (not null) when the model gave no answer for ` +
            `some facts this run took in, so the built-in rules chose their domain ` +
            `(classify) or they got no entities (entities); the numbers count ` +
            `facts. Tell the user. When timed_out is true, tell them also that a ` +
            `slow local host can be given longer with the ` +
            `intelligence.http.timeout_ms setting.\n\n` +
            `steps_skipped lists steps the token budget refused in this run, with ` +
            `the reason and resets_at; those steps will be refused again until ` +
            `resets_at. Other steps run only if the budget does not refuse them ` +
            `as well. Tell the user the reason.\n\n` +
            `steps_busy lists steps this call did not run, or stopped early, with the same news as ` +
            `skip_reason when the whole call was skipped: held means another run ` +
            `is doing that step now; stood-down means a consolidate run the user ` +
            `started is active, so this call stopped that step (after the chunk or batch in hand; facts_in ` +
            `counts what it did) or never started it, and runs no further model step while it is active; ` +
            `handed-over means this call gave its step to that run; lost means another run took ` +
            `integrate after this call had committed some batches (facts_integrated counts them); by ` +
            `and since name that run, or other when it cannot be read. ` +
            `by is cli for a run the user ` +
            `started; server for runs an MCP server on this store started itself, this one or another; ` +
            `assistant for a consolidate call from an assistant, possibly another client's; ` +
            `other for an older version or an import. Do not call ` +
            `consolidate again for those steps while that run is active. no_connection: true means ` +
            `no Postgres connection was free for this run's lock: not another run, though by says other; ` +
            `consolidate may be called again later.\n\n` +
            `budget_stop is present when the token budget stopped this run: step ` +
            `"extract" means extract stopped after the batch that reached the cap ` +
            `(events_unexamined wait); step "integrate" means integrate did not ` +
            `start, and steps_skipped carries the same refusal, or, when ` +
            `facts_waiting is set, that integrate stopped between batches: what ` +
            `it committed is kept and facts_waiting facts wait. ` +
            `integrate_budget_stop is present whenever integrate stopped between ` +
            `batches, with its own provider and facts_waiting, also when ` +
            `budget_stop is an extract stop on another provider; then tell the ` +
            `user about both stops. Tell the user once, ` +
            `with resets_at. skip_reason is set only when the whole run was ` +
            `skipped; on a partial run it is null and steps_skipped says what did ` +
            `not run.\n\n` +
            `disk_budget is present while the store is at its disk budget, or when ` +
            `this run refused a line too big for the store. Tell the user what it ` +
            `says, once; what was already saved is kept. When the whole run was ` +
            `refused for the disk budget, skip_reason is that same text: do not ` +
            `call consolidate again in this conversation. Tell the user, and that ` +
            `raising the retention.disk_budget setting makes room.`,
          {
            all: z
              .boolean()
              .optional()
              .describe("Extract the whole backlog this call instead of the capped oldest batch"),
            limit: z
              .number()
              .int()
              .min(1)
              .optional()
              .describe("Extract at most this many of the oldest waiting lines"),
          },
          // The whole answer is tracked, not only the run: the server's stop
          // waits until the assistant's answer exists before it closes.
          ({ all, limit }) =>
            track(
              (async () => {
                try {
                  // No beforeRead here: the copy step inside consolidate walks the
                  // sources itself, past the heartbeat debounce, so the result can
                  // report events_copied honestly.
                  const result = await manager.runConsolidate(ALL_STEPS, {
                    trigger: "mcp",
                    extractLimit: all ? null : limit,
                  });

                  return {
                    content: [
                      {
                        type: "text" as const,
                        text: JSON.stringify(mcpConsolidatePayload(result)),
                      },
                    ],
                  };
                } catch (err: unknown) {
                  if (err instanceof ServerStoppingError) return toolError(CONSOLIDATE_STOPPING_REFUSED);
                  if (isConsolidateAbort(err) && stop?.aborted) {
                    const partial = (err as ConsolidateAbortError).partial;
                    return partial
                      ? toolError(CONSOLIDATE_STOPPED, mcpConsolidatePayload(partial))
                      : toolError(CONSOLIDATE_STOPPED_NO_COUNTS);
                  }
                  return toolError(err instanceof Error ? err.message : String(err));
                }
              })(),
            ),
        );
      }
    },
  };

  return manager;
}

const MCP_RELATION_CAP = 20;

/** JSON body of the consolidate tool. Relation reasons are capped. */
export function mcpConsolidatePayload(result: ConsolidationResult): {
  consolidation_id: string;
  facts_in: number;
  facts_integrated: number;
  facts_rejected: number;
  entities_created: number;
  entities_linked: number;
  entities_skipped: number;
  supersessions: number;
  kept_alongside: number;
  corroborations: number;
  facts_recovered: number;
  reasons: Array<{
    kind: ConsolidationResult["relations"][number]["kind"];
    fact_id: string;
    related_fact_id: string | null;
    context_verdict: string;
    reason: string;
  }>;
  events_copied: number;
  events_remaining: number;
  summary: string | null;
  skipped: boolean;
  skip_reason: string | null;
  extraction_degraded: boolean;
  examined_through: number;
  embedding: ReturnType<typeof mcpEmbeddingField>;
  quarantine: {
    newly_quarantined: number;
    retried: number;
    cleared: number;
    chunks: number;
    lines: number;
  } | null;
  budget_stop: {
    stopped: true;
    step: "extract" | "integrate";
    provider: string;
    scale: string;
    used: number;
    cap: number;
    cap_name: string;
    resets_at: string | null;
    events_unexamined: number;
    facts_waiting?: number;
    unmetered?: boolean;
  } | null;
  integrate_budget_stop?: {
    step: "integrate";
    provider: string;
    scale: string;
    used: number;
    cap: number;
    cap_name: string;
    resets_at: string | null;
    facts_waiting: number;
    unmetered?: boolean;
  };
  steps_skipped: Array<{
    step: "extract" | "integrate";
    provider: string;
    reason: string;
    resets_at: string | null;
  }>;
  /** Steps another consolidate run is doing, or this call left to a run the user started. */
  steps_busy: Array<{
    step: "extract" | "integrate";
    by: "cli" | "server" | "assistant" | "other";
    since: string;
    reason: "held" | "stood-down" | "handed-over" | "lost";
    /** No Postgres connection was free for this run's lock: not another run. */
    no_connection?: true;
  }>;
  extract_stop: {
    kind: ExtractDegradedKind;
    detail: string;
    switched_to: "cli" | null;
    fallback_blocked?: string;
  } | null;
  extract_fit: { splits: number; cuts: number } | null;
  /** Facts the built-in rules handled because the model gave no answer. */
  rules_fallback: { classify: number; entities: number; timed_out: boolean } | null;
  /** The store's disk budget refused something this run: the one sentence. */
  disk_budget?: string;
} {
  return {
    consolidation_id: result.consolidationId,
    facts_in: result.factsIn,
    facts_integrated: result.factsIntegrated,
    facts_rejected: result.factsRejected,
    entities_created: result.entitiesCreated,
    entities_linked: result.entitiesLinked,
    entities_skipped: result.entitiesSkipped,
    supersessions: result.supersessions,
    kept_alongside: result.keptAlongside,
    corroborations: result.corroborations,
    facts_recovered: result.recoveredClaims ?? 0,
    reasons: result.relations.slice(0, MCP_RELATION_CAP).map((row) => ({
      kind: row.kind,
      fact_id: row.fact_id,
      related_fact_id: row.related_fact_id,
      context_verdict: row.context_verdict,
      reason: row.reason,
    })),
    events_copied: result.eventsCopied,
    events_remaining: result.eventsRemaining,
    summary: result.summary,
    skipped: result.skipped,
    skip_reason: result.skipReason ?? null,
    extraction_degraded: result.extractionDegraded === true,
    examined_through: result.examinedThrough,
    embedding: mcpEmbeddingField(result),
    quarantine: result.quarantine
      ? {
          newly_quarantined: result.quarantine.newlyQuarantined,
          retried: result.quarantine.retried,
          cleared: result.quarantine.cleared,
          chunks: result.quarantine.chunks,
          lines: result.quarantine.lines,
        }
      : null,
    budget_stop: result.budgetStop
      ? {
          stopped: true,
          step: result.budgetStop.step,
          provider: result.budgetStop.provider,
          scale: result.budgetStop.scale,
          used: result.budgetStop.used,
          cap: result.budgetStop.cap,
          cap_name: result.budgetStop.capName,
          resets_at: result.budgetStop.resetsAt,
          events_unexamined: result.budgetStop.eventsUnexamined,
          // Only an integrate stop between batches leaves facts waiting.
          ...(result.budgetStop.step === "integrate" && result.budgetStop.factsWaiting !== undefined
            ? { facts_waiting: result.budgetStop.factsWaiting }
            : {}),
          ...(result.budgetStop.unmetered ? { unmetered: true } : {}),
        }
      : null,
    // Present only when integrate stopped between batches.
    ...(result.integrateBudgetStop
      ? {
          integrate_budget_stop: {
            step: "integrate" as const,
            provider: result.integrateBudgetStop.provider,
            scale: result.integrateBudgetStop.scale,
            used: result.integrateBudgetStop.used,
            cap: result.integrateBudgetStop.cap,
            cap_name: result.integrateBudgetStop.capName,
            resets_at: result.integrateBudgetStop.resetsAt,
            facts_waiting: result.integrateBudgetStop.factsWaiting,
            ...(result.integrateBudgetStop.unmetered ? { unmetered: true } : {}),
          },
        }
      : {}),
    steps_skipped: (result.budgetSkipped ?? []).map((s) => ({
      step: s.step,
      provider: s.provider,
      reason: s.reason,
      resets_at: s.resetsAt,
    })),
    steps_busy: (result.stepsBusy ?? []).map((b) => ({
      step: b.step,
      by: b.by,
      since: b.since,
      reason: b.reason,
      ...(b.noConnection ? { no_connection: true as const } : {}),
    })),
    extract_stop: result.extractStop
      ? {
          kind: result.extractStop.kind,
          detail: result.extractStop.detail,
          switched_to: result.extractStop.switchedTo,
          ...(result.extractStop.fallbackBlocked
            ? { fallback_blocked: result.extractStop.fallbackBlocked }
            : {}),
        }
      : null,
    extract_fit: result.extractFit ?? null,
    rules_fallback: result.rulesFallback
      ? {
          classify: result.rulesFallback.classify,
          entities: result.rulesFallback.entities,
          timed_out: result.rulesFallback.timedOut,
        }
      : null,
    ...(result.diskBudget ? { disk_budget: diskBudgetRefusedMessage(result.diskBudget) } : {}),
  };
}

export function mcpEmbeddingField(result: ConsolidationResult): {
  model: string | null;
  dimensions: number | null;
  embedded: number;
  missing?: number;
  error?: string;
} | null {
  const e = result.embedding;
  if (!embedReportVisible(e) || !e) return null;
  return {
    model: e.model,
    dimensions: e.dimensions,
    embedded: e.embedded,
    ...(e.missing != null ? { missing: e.missing } : {}),
    ...(e.error ? { error: e.error } : {}),
  };
}
