/**
 * MCP resources — automatically-loaded context.
 *
 * Tools require the AI to decide to call them; resources are loaded by the
 * client without a decision. That is the whole point of these two: a session
 * starts with the user's context present, rather than depending on the model
 * remembering to go looking for it.
 *
 * Both are read-only computed views over the same database the read tools
 * query. Their lead section is the store's highest-importance facts — a
 * cue-less, always-available digest of what matters most, ranked by the store's
 * own importance calibration rather than by a fixed domain. That is what makes
 * them work for any store: a personal one surfaces identity and medical facts,
 * a corporate one surfaces incidents and clients, with no engine-side opinion.
 *
 * Content is markdown rather than JSON: it is injected into a model's context,
 * so it should read as prose, not as a payload to parse.
 */

import { readStoreMeta, storeTooNewMessage, transitionNotice } from "../db/store-guard.js";
import { extractFailing, extractFailingBriefingLine } from "../db/extract-health.js";
import { SCHEMA_VERSION } from "../db/schema-version.js";
import { packageVersion } from "../package-version.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Db } from "../db/connection.js";
import { unexaminedEventCount } from "../db/extract-watermarks.js";
import { composeBriefing, composeProfile, DEFAULT_BRIEFING_TOKENS } from "./briefing.js";
import { EXTRACT_CAP_EVENTS } from "../intelligence/steps.js";

// The URI keeps its historical name so existing subscribers do not break; the
// content is no longer domain-scoped. It is the store's key facts, whatever the
// store is about.
export const PROFILE_URI = "memory://profile";
export const BRIEFING_URI = "memory://briefing";

/**
 * How a tools-only client gets the briefing.
 *
 * `memory://briefing` is the right artefact. Cursor, Windsurf, and Grok never
 * fetch resources, so a session starts with no working set. This string is the
 * one instruction that closes the gap: MCP initialize `instructions`, and the
 * lead of `get_session_context`. Do not paste a third copy.
 */
export const SESSION_BOOTSTRAP_INSTRUCTIONS =
  "At the start of every conversation, before answering, call get_session_context " +
  "unless you already loaded the memory://briefing resource. That call returns the " +
  "same working briefing the resource would have injected. Tools-only clients never " +
  "fetch resources.";

/**
 * When a store turns the briefing off (`briefing.max_tokens` 0) there is no
 * session-start call to ask for: memory is reached by search.
 */
export const SEARCH_ONLY_INSTRUCTIONS =
  "Facthouse memory is available through its tools. Call search_knowledge " +
  "before answering questions that might benefit from what this store knows.";

/** MCP initialize instructions: the bootstrap call when the briefing is on. */
export function sessionInstructions(briefingTokens: number): string {
  return briefingTokens > 0 ? SESSION_BOOTSTRAP_INSTRUCTIONS : SEARCH_ONLY_INSTRUCTIONS;
}

const SESSION_FACTS_NOTE =
  "returns facts captured in this session that have not been consolidated " +
  "yet. Call it before re-capturing a fact you may have already stored this " +
  "session.";

/**
 * Tool description for get_session_context. When the briefing is on, the lead
 * is SESSION_BOOTSTRAP_INSTRUCTIONS; when it is off, only the session facts.
 */
export function sessionContextDescription(
  briefingTokens: number = DEFAULT_BRIEFING_TOKENS,
): string {
  return briefingTokens > 0
    ? `${SESSION_BOOTSTRAP_INSTRUCTIONS}\n\nAlso ${SESSION_FACTS_NOTE}`
    : `The session-start briefing is off for this store. This tool ${SESSION_FACTS_NOTE}`;
}

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

async function pendingEventCount(db: Db): Promise<number> {
  return unexaminedEventCount(db);
}

async function consolidationRunCount(db: Db): Promise<number> {
  return ((await db.prepare(`SELECT COUNT(*) AS n FROM consolidations`).get()) as { n: number }).n;
}

/**
 * Next step when the store has no integrated facts. The reader is the
 * assistant, through MCP, so this names MCP tools and their arguments, never
 * a CLI command (tool output names no CLI command). Pending count is since
 * the last watermark; extract is capped per run, so a large backfill is told
 * it takes several runs, or `consolidate` with `all: true`.
 */
async function emptyStoreNextStep(db: Db): Promise<string> {
  const pending = await pendingEventCount(db);
  if (pending > 0) {
    const capNote =
      pending <= EXTRACT_CAP_EVENTS
        ? " A later MCP session start will take this leftover."
        : ` More than ${EXTRACT_CAP_EVENTS} lines wait; each run extracts that many oldest first. To take them all at once, ask the user first (it spends model calls), then call \`consolidate\` with \`all: true\`.`;
    return "Nothing captured yet. Copied lines are waiting — call the `consolidate` tool." + capNote;
  }
  if ((await consolidationRunCount(db)) > 0) {
    // Reached when examined lines produced nothing: the store chose heuristic
    // extraction, or a model found nothing to keep. (A model that could not
    // run holds the lines back instead, so they show as waiting above.)
    // Examined lines are not read again: promise nothing for them.
    return (
      "Nothing captured yet. Lines were examined but produced no facts: " +
      "either this store uses heuristic extraction, which does not read " +
      "transcripts (a language-model provider, the claude CLI by default, " +
      "can extract facts from lines copied after it is set), or the model " +
      "found nothing worth keeping. Lines already examined are not read again."
    );
  }
  return (
    "Nothing captured yet. If this store copies conversations, call " +
    "`consolidate`; otherwise save facts with `capture_fact` as they come up."
  );
}

/** `memory://profile` — the store's most important facts, under the budget. */
export async function buildProfile(
  db: Db,
  maxTokens: number = DEFAULT_BRIEFING_TOKENS,
): Promise<string> {
  return composeProfile(db, maxTokens, () => emptyStoreNextStep(db));
}

/**
 * `memory://briefing` — key facts, open threads, the last consolidation and
 * recent knowledge, under one token budget (src/tools/briefing.ts). The one
 * view an assistant should read at the start of a session.
 */
export async function buildBriefing(
  db: Db,
  maxTokens: number = DEFAULT_BRIEFING_TOKENS,
): Promise<string> {
  const text = (await composeBriefing(db, maxTokens, () => emptyStoreNextStep(db))).text;
  // For a while after an upgrade stopped older Facthouse versions changing
  // this store, say so: those tools can only show SQLite's own error text.
  // On a store this version may only read, the line says so instead.
  const meta = await readStoreMeta(db);
  const notice =
    SCHEMA_VERSION < meta.minWrite
      ? storeTooNewMessage(meta, packageVersion(), "read")
      : transitionNotice(meta);
  // While extract keeps failing, say so first: new conversation is not being
  // turned into knowledge, and only the user can fix the cause. Outside the
  // budget, like the store notices, so it is never dropped for room.
  const failing = await extractFailing(db);
  const lead = [failing ? extractFailingBriefingLine(failing) : null, notice].filter(
    (l): l is string => l !== null,
  );
  return lead.length > 0 ? `${lead.join("\n\n")}\n\n${text}` : text;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export interface ResourceNotifier {
  /** Tell subscribed clients the resource content changed. Never throws. */
  notifyUpdated(): void;
  /** Currently-subscribed URIs. Exposed for tests. */
  subscriptions(): ReadonlySet<string>;
}

/**
 * Register both resources and the subscribe/unsubscribe handlers.
 *
 * MUST be called before `server.connect()` — registering a resource registers
 * the `resources` capability, and capabilities cannot change after a transport
 * is attached.
 *
 * The SDK ships `resources/subscribe` as a type but implements no handler, so
 * a client calling it would get MethodNotFound. We implement it here: content
 * changes on consolidation, and `resources/updated` is the notification that
 * says so. `resources/list_changed` would be wrong — the list of resources
 * never changes, only what they contain.
 */
export function registerResources(
  server: McpServer,
  db: Db,
  beforeRead?: () => Promise<void>,
  briefingTokens: number = DEFAULT_BRIEFING_TOKENS,
): ResourceNotifier {
  const subscribed = new Set<string>();

  server.registerResource(
    "profile",
    PROFILE_URI,
    {
      title: "Key facts",
      description:
        briefingTokens > 0
          ? "The most important facts this store holds, ranked by importance, under a size budget — the fastest cue-less way to see what matters here."
          : "Off for this store (briefing.max_tokens is 0). Use search_knowledge.",
      mimeType: "text/markdown",
    },
    async (uri) => {
      await beforeRead?.();
      return {
        contents: [
          { uri: uri.href, mimeType: "text/markdown", text: await buildProfile(db, briefingTokens) },
        ],
      };
    },
  );

  server.registerResource(
    "briefing",
    BRIEFING_URI,
    {
      title: "Memory briefing",
      description:
        briefingTokens > 0
          ? "The most important things this store knows right now, under a size budget: its key facts, open threads, the last consolidation, and recent knowledge. Read this first — it is the fastest way to load context at the start of a session. A fact marked (hedge) or (ask) says how to use it, with its id for check_fact."
          : "Off for this store (briefing.max_tokens is 0). Use search_knowledge.",
      mimeType: "text/markdown",
    },
    async (uri) => {
      await beforeRead?.();
      return {
        contents: [
          { uri: uri.href, mimeType: "text/markdown", text: await buildBriefing(db, briefingTokens) },
        ],
      };
    },
  );

  server.server.setRequestHandler(SubscribeRequestSchema, async (req) => {
    subscribed.add(req.params.uri);
    return {};
  });

  server.server.setRequestHandler(UnsubscribeRequestSchema, async (req) => {
    subscribed.delete(req.params.uri);
    return {};
  });

  return {
    notifyUpdated() {
      for (const uri of subscribed) {
        // Rejects when no transport is attached — consolidation can finish
        // during shutdown. A failed notification must never surface as an
        // error: the data is already committed, and the scheduler swallows
        // throws anyway, which would hide a real one.
        void server.server.sendResourceUpdated({ uri }).catch(() => undefined);
      }
    },
    subscriptions: () => subscribed,
  };
}
