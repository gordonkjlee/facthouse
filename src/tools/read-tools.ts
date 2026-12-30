/**
 * Read tools — search and retrieve integrated knowledge.
 */

import type { ReadScope } from "../intelligence/read-scope.js";
import { EXTRACT_FAILING_RUNS } from "../db/extract-health.js";
import { APPLIES_WHEN_RULE, ASSERT_AS_RULE, CONFLICT_WITH_RULE } from "./assert-rule.js";
import type { Db } from "../db/connection.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { PARTIAL_MATCH_CONFIDENCE, searchWithProvider } from "../search/index.js";
import type { VectorSearchOpts } from "../search/vector.js";
import type { EmbeddingProvider } from "../embedding/types.js";
import { parseSystemTime } from "../db/facts.js";
import { getTopicContext, lookupNamedSubject } from "../search/entity.js";
import { getDomains } from "../db/domains.js";
import { getStats } from "../db/stats.js";
import type { SemanticIntent } from "../embedding/provider.js";
import type { InterlocutorConfig, TemporalConfig } from "../types/config.js";
import { systemTimeWarning } from "../config.js";

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerReadTools(
  server: McpServer,
  db: Db,
  /** Null when semantic search is off, which is the shipped default. */
  embedding: EmbeddingProvider | null = null,
  /** How much of the semantic ranking survives. Store-configured. */
  tuning?: VectorSearchOpts,
  /**
   * Temporal mode. Bi-temporal exposes `as_of_system_time` on search;
   * simple (the default) omits it so the tool description costs no extra tokens.
   */
  temporal?: TemporalConfig,
  interlocutor?: InterlocutorConfig,
  /** Copy new lines on a copy store. Must not throw. */
  beforeRead?: () => Promise<void>,
  /** Resolved embedding intent. Same factory as search; no HTTP. */
  semanticIntent?: SemanticIntent | null,
  /** The session-start briefing budget, reported by get_stats. */
  briefingTokens?: number,
  /** What extract reads of tool lines (`extraction.read`), reported by get_stats. */
  readScope?: ReadScope,
  /** The model extract uses now, for get_stats' backlog estimate. */
  extractModel?: string,
  /** Waiting facts per integrate batch (`integrate.batch_facts`), reported by get_stats. */
  integrateBatchFacts?: number,
): void {
  const bitemporal = temporal?.mode === "bitemporal";
  // -----------------------------------------------------------------
  // search_knowledge
  // -----------------------------------------------------------------
  // How to use assert_as: one definition (assert-rule.ts), shared with the
  // briefing's legend.
  const ASSERT_AS_GUIDE =
    `Each result also carries assert_as: ${ASSERT_AS_RULE} fact.confidence scores ` +
    `the evidence behind the fact; it is not a probability that it is true, and ` +
    `result_confidence is about the match, not the fact. assert_as says how ` +
    `firmly to state a fact you have judged relevant, not that it is relevant. ` +
    `${CONFLICT_WITH_RULE} ` +
    `${APPLIES_WHEN_RULE}`;
  const searchDescription =
    `Search the knowledge base. Call this BEFORE answering ` +
    `questions that might benefit from what this store knows. If you have not ` +
    `called get_session_context (or loaded memory://briefing) this conversation, ` +
    `do that first — otherwise you start without this store's context. Returns facts ` +
    `ranked by relevance with source attribution and confidence scores. A result ` +
    `need not contain every word of the query: facts with all of the words rank ` +
    `higher than facts with only some. When no fact has all of them (and ` +
    `none was found by meaning), ` +
    `result_confidence is at most ${PARTIAL_MATCH_CONFIDENCE} and suggested_refinement says so; read ` +
    `suggested_refinement whenever it is not null. Judge such a result against ` +
    `the question: sharing a word with it is not answering it.\n\n` +
    `Three lists come back. \`results\` is integrated knowledge: deduplicated, ` +
    `reconciled against everything else known, entities resolved. Each result ` +
    `carries speaker_role when the primary event is known (user, assistant, ` +
    `system, or tool) and speaker when the transcript named the person — ` +
    `who uttered it, not who it is about. ${ASSERT_AS_GUIDE} \`pending\` ` +
    `is what was captured recently and not yet consolidated — real, and ` +
    `usually the most recent thing you were told, but not yet checked against ` +
    `existing knowledge, so it may duplicate or contradict a fact in results. ` +
    `Trust results first; use pending to avoid forgetting something you were ` +
    `told minutes ago. It is matched on any of the query's words, so check a ` +
    `pending line is about what was asked. \`episodes\` is filled only when ` +
    `results holds no firm match (it is empty, or suggested_refinement says its ` +
    `facts share only some of the query's words and a raw line has all of them): a ` +
    `short raw-log window around a keyword hit in the copied transcript, not ` +
    `yet extracted. It is not knowledge of the same standing — do not report ` +
    `it as an integrated fact.

` +
    `When semantic search is enabled, \`results\` also matches on meaning, so a ` +
    `query can surface a fact that shares none of its words. \`pending\` and ` +
    `\`episodes\` never do — they are keyword-only. A just-captured fact is ` +
    `findable by its own words but not yet by a paraphrase of them.` +
    (bitemporal
      ? `\n\nThis store records when the system retracted a belief. When you ` +
        `need what it believed at a past instant — not what is true now, and ` +
        `not when a fact was true in the world — pass as_of_system_time as an ` +
        `ISO 8601 instant. Superseded facts the system still held then come ` +
        `back; facts it learned afterwards do not. Omit it for current ` +
        `knowledge, which is almost always what you want. Queries before this ` +
        `store switched on that recording may be incomplete; the response then ` +
        `includes system_time_warning.`
      : "");

  const searchSchema = {
    query: z.string().describe("What to search for"),
    domain: z
      .string()
      .optional()
      .describe(
        `Prioritise a domain. Domains are whatever this store uses — they are ` +
          `not a fixed list, so call get_schemas to see them rather than ` +
          `guessing. This biases ranking rather than filtering: facts in the ` +
          `domain are surfaced and rank higher, but a strong match elsewhere ` +
          `still appears. Domains are assigned by a classifier and are ` +
          `approximate, so a hard filter would hide a fact filed under a ` +
          `near-synonym. Omit it to search everything.`,
      ),
    ...(bitemporal
      ? {
          as_of_system_time: z
            .string()
            .optional()
            .describe(
              `ISO 8601 instant (e.g. 2026-03-15T12:00:00Z). Returns facts ` +
                `the system believed at that instant, including ones it later ` +
                `superseded. Omit for current knowledge.`,
            ),
        }
      : {}),
  };

  server.tool(
    "search_knowledge",
    searchDescription,
    searchSchema,
    async (args) => {
      await beforeRead?.();
      const rawAsOf =
        bitemporal &&
        "as_of_system_time" in args &&
        typeof args.as_of_system_time === "string"
          ? args.as_of_system_time
          : undefined;
      const asOfSystemTime = rawAsOf ? parseSystemTime(rawAsOf) : undefined;
      const response = await searchWithProvider(db, args.query, embedding, {
        domain: args.domain,
        tuning,
        asOfSystemTime,
        interlocutor,
      });
      if (asOfSystemTime) {
        response.system_time_warning = systemTimeWarning(
          asOfSystemTime,
          temporal?.bitemporal_since ?? null,
        );
      }

      return {
        content: [
          { type: "text" as const, text: JSON.stringify(response) },
        ],
      };
    },
  );

  // get_profile and get_preferences were removed. Both selected a fixed domain
  // ('profile', 'preferences') on an engine that ships no vocabulary — so they
  // returned nothing for any store that does not happen to use those names, and
  // named the engine after one use case. Their value is served universally
  // elsewhere: the memory://briefing resource is the cue-less session-start
  // digest (importance-ranked, vocabulary-agnostic), and search_knowledge /
  // get_context / get_entity answer on-demand. "The user's preferences" is just
  // search_knowledge with a domain the store actually uses.

  // -----------------------------------------------------------------
  // get_entity
  // -----------------------------------------------------------------
  server.tool(
    "get_entity",
    `Get everything known about a named thing — who or what it is, the facts ` +
      `about it, and how it connects to other things.\n\n` +
      `A "thing" is any subject this store holds knowledge about: a person, an ` +
      `organisation, a project, a place, a product, a system — whatever the ` +
      `store is used for. This is the "tell me about X" tool.\n\n` +
      `Call this WHENEVER a named thing is mentioned or alluded to and knowing ` +
      `it would improve your answer — including indirect references like "my ` +
      `manager", "the Helsinki office", "the payments service". Call it before ` +
      `advising on anything involving that thing, and before asking who or what ` +
      `something is — you may already know.\n\n` +
      `Facts come back most relevant first, each flagged with is_subject. True ` +
      `means the fact is ABOUT this thing; false means it only mentions it. ` +
      `Treat the difference as real when you answer: "Alex's transfer was ` +
      `approved by Robin" is worth knowing when asked about Robin, but it is a ` +
      `fact about Alex, and reporting it as something you know about Robin ` +
      `would be wrong. Other relationship values are the same kind of role — ` +
      `this entity's part in this fact, free text, not a directed graph edge. ` +
      `Do not infer who did what to whom from the wording.\n\n` +
      `If several entity rows share that name under different types (the ` +
      `extractor labelled one thing two ways), facts from all of them come ` +
      `back. Hyphens, underscores, and stray punctuation count as the same ` +
      `letters only when that does not join two names already stored as ` +
      `separate rows. If this store has no entity by that name, facts that ` +
      `mention the wording still come back (is_subject false) rather than an ` +
      `empty miss. found is whether an entity row exists, not whether ` +
      `anything is known. Each fact carries assert_as: ${ASSERT_AS_RULE} ` +
      `${CONFLICT_WITH_RULE} ${APPLIES_WHEN_RULE}`,
    {
      name: z
        .string()
        .describe(
          "The thing's name. Resolve an indirect reference to a name first " +
            "if you can (e.g. via get_context or a prior fact).",
        ),
      type: z
        .string()
        .optional()
        .describe(
          "Optional type filter, only for disambiguation when one name refers " +
            "to two different things (a person and a project both called " +
            "'Mercury'). Types are whatever this store uses — omit it to match " +
            "any type, which is almost always what you want.",
        ),
    },
    async (args) => {
      await beforeRead?.();
      // Type omitted matches any entity type. The engine ships no entity
      // vocabulary either — a corporate store's subjects are systems and
      // suppliers, not people — so defaulting to a fixed type would make most
      // subjects invisible to the one tool meant to find them.
      const lookup = await lookupNamedSubject(db, args.name, args.type);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              found: lookup.found,
              name: lookup.name,
              entity: lookup.entity,
              entities: lookup.entities,
              facts: lookup.facts,
              relationships: lookup.relationships,
              type_missed: lookup.type_missed,
            }),
          },
        ],
      };
    },
  );

  // -----------------------------------------------------------------
  // get_context
  // -----------------------------------------------------------------
  server.tool(
    "get_context",
    `Get everything known about a topic, combining search with entity ` +
      `relationship traversal. More comprehensive than search_knowledge — it ` +
      `follows entity connections outward: from a named subject to the things ` +
      `it relates to, and the facts about those in turn.\n\n` +
      `Call this when you need the COMPLETE picture of a topic, subject, or ` +
      `domain rather than a specific fact — planning something involving a ` +
      `person, project or system, catching up on a subject, or answering an ` +
      `open-ended question about any of them.\n\n` +
      `Prefer search_knowledge when you want one fact fast; prefer this when ` +
      `missing a connection would make your answer wrong. Every search result ` +
      `and every connected fact carries assert_as: ${ASSERT_AS_RULE} ` +
      `${CONFLICT_WITH_RULE} ${APPLIES_WHEN_RULE}`,
    {
      topic: z
        .string()
        .describe("Topic, person, project, or domain to explore"),
    },
    async (args) => {
      await beforeRead?.();
      // Union type-split nodes. First-match would hide edges attached to a
      // sibling type (stg_orders as model vs table).
      const ctx = await getTopicContext(db, args.topic, interlocutor);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              search: ctx.search,
              entity: ctx.entity,
              entities: ctx.entities,
              connected: ctx.connected,
            }),
          },
        ],
      };
    },
  );

  // -----------------------------------------------------------------
  // get_schemas
  // -----------------------------------------------------------------
  server.tool(
    "get_schemas",
    `List the knowledge domains this user's memory actually uses, and their ` +
      `subdomains. The set is not fixed — beyond the core domains it grows to ` +
      `fit the user, so it is worth asking rather than assuming.\n\n` +
      `Call this before filtering a search by domain, before choosing a ` +
      `domain_hint for capture_fact, or when you want to know how this user's ` +
      `knowledge is organised. Rarely needed mid-conversation — search_knowledge ` +
      `and get_context work without it.`,
    {},
    async () => {
      const domains = await getDomains(db);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ domains }),
          },
        ],
      };
    },
  );

  // -----------------------------------------------------------------
  // get_stats
  // -----------------------------------------------------------------
  server.tool(
    "get_stats",
    `Get knowledge base statistics — how many facts are currently true, how ` +
      `many are held in total including superseded history, entity and domain ` +
      `counts, how facts are distributed across domains, and how much raw log ` +
      `can be reclaimed.\n\n` +
      `Call this when the user asks what you know or remember about them, how ` +
      `much you have stored, or whether their memory is working. This answers ` +
      `"how much do you know", not "what do you know" — use search_knowledge, ` +
      `get_entity or get_context for actual recall.

` +
      `\`semantic\` is present when this store is configured for meaning search. ` +
      `\`semantic.stored\` is how many currently-true facts already have a vector ` +
      `for the working model (and dimension, when known). \`embeddings\` lists ` +
      `every vector group the store holds, including leftovers from a previous ` +
      `model — leftover rows do not serve meaning search. No \`semantic\` object ` +
      `means keyword-only, which is the default, even if \`embeddings\` still ` +
      `lists leftover rows. When \`semantic\` is present and \`semantic.stored\` ` +
      `is well below \`facts.active_latest\`, facts are findable by wording but ` +
      `not yet by meaning — call consolidate. Search does not wait for full ` +
      `coverage: unembedded facts still match on words.\n\n` +
      `\`extract.read\` is what extract reads of tool lines: \`all\` (each line ` +
      `whole, up to a length cap), \`excerpts\` (the start of file reads and ` +
      `searches, the start and end of command output, the new text of edits) or ` +
      `\`conversation\` (tool lines left out of the prompt; they still count as ` +
      `examined). ` +
      `\`extract.unextracted_events\` is how many transcript lines are waiting ` +
      `for extract; lines the user chose to skip are not counted. ` +
      `\`pending_facts\` is I not yet integrated. ` +
      `A large unextracted count with a healthy fact count means capture is ` +
      `writing D that extract has not examined. \`extract.backlog\` (waiting, ` +
      `oldest_waiting_at, as_of, estimate_hours): \`waiting\` is live; ` +
      `\`oldest_waiting_at\` is when the oldest waiting line was said, measured ` +
      `when an extract run finishes or a history window is chosen (\`as_of\`), ` +
      `and is null when it has not been measured yet; \`estimate_hours\` is the ` +
      `time to read the waiting lines at the last run's pace, and is null when ` +
      `no extract run that called the model is recorded, when the last one was ` +
      `recorded by an older version, read no lines or took no measurable time, ` +
      `or when it read with a different model from the one extract uses now. ` +
      `\`extract.skipped_by_choice\` (lines, before) is present only when the ` +
      `user chose to skip older history: those lines are kept in the store but ` +
      `not read. \`extract.quarantined\` (chunks, lines) is present only when ` +
      `extract has set chunks aside — the ` +
      `same chunks consolidate's quarantine reports. Mention it to the user: ` +
      `those lines are kept but not in memory yet. \`extract.failing\` is ` +
      `present only ` +
      `when extract has failed in ${EXTRACT_FAILING_RUNS} or more runs in a row ` +
      `that tried to extract; \`detail\` says why. Tell the user, so they can ` +
      `fix the cause: new conversation is kept but not turned into knowledge ` +
      `meanwhile, unless \`switched_to\` is \`cli\`, which means the CLI ` +
      `fallback read the lines instead and its model calls were billed.\n\n` +
      `\`checks\` counts the user's latest answer per fact through check_fact ` +
      `(confirmed, denied; a conditional or unconditional answer counts as confirmed), plus supersessions the provider recorded as ` +
      `corrections (its reading of a replacement, not the user's answer); ` +
      `\`facts.rejected\` counts facts the user denied. \`open_conflicts\` ` +
      `counts pairs of current facts held side by side that await the user's ` +
      `answer; do not raise them unprompted. Each appears only when ` +
      `non-zero.\n\n` +
      `\`briefing\` is the session-start briefing's estimated size against its ` +
      `budget (max_tokens; 0 means it is off), and how many facts it shows ` +
      `(facts_shown) of the current facts stored (facts_total). The rest are ` +
      `reached by search.\n\n` +
      `\`engine\` holds this server's Facthouse version. \`store_schema\` is the ` +
      `store's format number; \`min_write_schema\` is the lowest format a ` +
      `Facthouse version must support to change this store (an app running an ` +
      `older version can read it but not save to it). It is omitted when the ` +
      `store records no such limit.\n\n` +
      `\`intelligence\` is billed consolidation spend (calls, tokens, elapsed), ` +
      `broken down by stage and provider for the last 24 hours, all time, and ` +
      `the last few runs. Embeddings are not this number — they are a separate ` +
      `API. Token fields are omitted when the provider did not report them, ` +
      `not shown as zero.\n\n` +
      `\`token_budget\` is remaining room under optional ` +
      `intelligence.token_budget caps (per billed provider, rolling hour / day / ` +
      `week / month). Unset means unlimited. When a billed provider is refused ` +
      `at the start of a run (over a cap, or unmetered), consolidate skips each ` +
      `step whose own provider is refused (extract holds the watermark; integrate ` +
      `leaves facts pending) and does not fall back to the heuristic; a refused ` +
      `provider that is only a fallback is simply not used. resets_at is when a window at its cap is under it again ` +
      `(null while it has room). unmetered means a billed call reported no token ` +
      `count; that provider is refused until the later of unmetered_until and ` +
      `each refusing window's resets_at. A Claude CLI attempt that never started ` +
      `a session is not recorded. A run already underway stops after the current extract ` +
      `batch and does not start integrate, or, once integrate has started, stops ` +
      `before its next batch of facts (integrate.batch_facts in the output is the ` +
      `batch size). Local HTTP extract is not billed and ` +
      `does not trip that stop.\n\n` +
      `\`store.limit\` is present only when a disk budget is set ` +
      `(retention.disk_budget). lines_refused true means new conversation lines ` +
      `are not being saved; facts_refused true means facts are not being saved ` +
      `either. When either is true, tell the user, and that raising the ` +
      `retention.disk_budget setting makes room.`,
    {},
    async () => {
      // Shared with `facthouse stats` so the tool and the CLI can't disagree.
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(await getStats(db, semanticIntent ?? null, briefingTokens, { readScope, extractModel, integrateBatchFacts })) },
        ],
      };
    },
  );
}
