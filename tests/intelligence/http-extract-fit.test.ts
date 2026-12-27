/**
 * HTTP extract never takes a cut prompt as read.
 *
 * The fake host behaves like Ollama with a text model, as measured on a real
 * host: a prompt longer than the window is cut to half the window plus the
 * kept tokens and answered with HTTP 200, so the answer (here `{"facts":[]}`)
 * would look like a clean, empty extract. Synthetic content only.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Db } from "../../src/db/connection.js";
import type { SessionEvent } from "../../src/types/data.js";
import type { HttpFetcher } from "../../src/intelligence/http.js";
import type { IntelligenceConfig } from "../../src/types/config.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { consolidate, PROVIDER_CHECK_LINE } = await import("../../src/intelligence/consolidate.js");
const { conversationExtractThrough, setConversationExtractThrough } = await import(
  "../../src/db/extract-watermarks.js"
);
const { createStageRouter } = await import("../../src/intelligence/stage-router.js");
const { mergeUsage } = await import("../../src/intelligence/usage.js");
import { runRecorder } from "../helpers/run-meter.js";
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const {
  answerLooped,
  CONTEXT_FREE_CONFIDENCE,
  EXTRACT_CHARS_PER_TOKEN_FLOOR,
  checkPromptWhole,
  classifyHttpFailure,
  completeFactItems,
  normaliseFactItems,
  createHttpProvider,
  hostAnswersAgain,
  hostRoot,
  overPessimisticBudget,
  probeOllamaWindow,
  promptRecoverableBySplit,
  windowFromBody,
} = await import("../../src/intelligence/http.js");
const { EXTRACT_HOST_SPLIT_KEY } = await import("../../src/db/extract-quarantine.js");
const { insertFact } = await import("../../src/db/facts.js");
const { newExtractSession } = await import("../../src/intelligence/types.js");
const { HTTP_ANSWER_CAP_TOKENS, HTTP_DEFAULT_TIMEOUT_MS, HTTP_EXTRACT_MIN_WINDOW, httpAnswerReserve } =
  await import("../../src/types/config.js");
const { evaluateTokenBudget, parseIntelligenceTokenBudget } = await import(
  "../../src/intelligence/token-budget.js"
);
const { foldStageUsage } = await import("../../src/intelligence/usage.js");
const { buildExtractPrompt, fitExtractPrompt, EXTRACT_FIT_FLOORS } = await import(
  "../../src/intelligence/extract-prompt.js"
);
const { insertIntelligenceRun } = await import("../../src/db/intelligence-runs.js");
const { getStats } = await import("../../src/db/stats.js");
const { mcpConsolidatePayload } = await import("../../src/tools/fact-manager.js");
const { PERSONAL_VOCABULARY } = await import("../fixtures/vocabulary.js");

const MODEL = "qwen2.5:7b";
const noSleep = async () => {};

let db: Db;
beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
});
afterEach(async () => {
  await closeDatabase(db);
});

// ── the fake host ──────────────────────────────────────────────────────────

interface ChatRequest {
  prompt: string;
  candidates: string[];
  reminders: number;
  maxTokens?: number;
  frequencyPenalty?: number;
}

type Reply =
  | { status: number; body: string }
  | {
      content: string;
      promptTokens?: number | null;
      completionTokens?: number;
      finish?: string;
    };

interface FakeHost {
  fetch: HttpFetcher;
  chats: ChatRequest[];
  /** Answers sent after cutting the prompt. */
  cuts: number;
}

/** Tokens the fake counts: about four characters each, plus the template. */
const tokensOf = (chars: number) => Math.ceil(chars / 4) + 30;

/** End of the first JSON object in `slice`, so a repair sentence after INPUT is not part of it. */
function endOfJsonObject(slice: string): number | null {
  if (!slice.startsWith("{")) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < slice.length; i++) {
    const c = slice[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return null;
}

function parseRequest(body: string | undefined): ChatRequest {
  const parsed = JSON.parse(body ?? "{}");
  const prompt: string = parsed.messages?.[0]?.content ?? "";
  const at = prompt.indexOf("INPUT:\n");
  const slice = at >= 0 ? prompt.slice(at + "INPUT:\n".length) : "";
  const end = endOfJsonObject(slice);
  const input = slice ? JSON.parse(end == null ? slice : slice.slice(0, end)) : {};
  return {
    prompt,
    candidates: (input.candidate_events ?? []).map((e: { content: string }) => e.content),
    reminders: (input.reminder_events ?? []).length,
    maxTokens: parsed.max_tokens,
    frequencyPenalty: parsed.frequency_penalty,
  };
}

function factsFor(candidates: string[]): string {
  return JSON.stringify({
    facts: candidates.map((c) => ({ content: c, domain: "preferences" })),
  });
}

function fakeOllama(opts: {
  window: number;
  /** Override the reply; return undefined for the default behaviour. */
  reply?: (req: ChatRequest, n: number) => Reply | undefined;
  psName?: string;
  /** The model is already loaded (by another client) before our first call. */
  preloaded?: boolean;
}): FakeHost {
  const host: FakeHost = { fetch: null as never, chats: [], cuts: 0 };
  host.fetch = async (url, init) => {
    if (init.method === "GET") {
      if (url.endsWith("/api/ps")) {
        // Like Ollama: only a loaded model is listed, and our first call loads it.
        if (!opts.preloaded && host.chats.length === 0) return json(200, { models: [] });
        return json(200, {
          models: [
            { name: opts.psName ?? MODEL, model: opts.psName ?? MODEL, context_length: opts.window },
          ],
        });
      }
      if (url.endsWith("/models")) return json(200, { data: [{ id: MODEL }] });
      return json(404, { error: "not found" });
    }
    const req = parseRequest(init.body);
    host.chats.push(req);
    const custom = opts.reply?.(req, host.chats.length);
    if (custom && "status" in custom) {
      return { ok: custom.status < 400, status: custom.status, text: async () => custom.body };
    }
    let reply: Exclude<Reply, { status: number }>;
    if (custom) {
      reply = custom;
    } else if (tokensOf(req.prompt.length) > opts.window) {
      // Ollama, text model: cut to half the window, answer 200 anyway.
      host.cuts += 1;
      reply = { content: '{"facts":[]}', promptTokens: opts.window / 2 + 2 };
    } else {
      reply = { content: factsFor(req.candidates) };
    }
    const promptTokens =
      reply.promptTokens === null ? undefined : (reply.promptTokens ?? tokensOf(req.prompt.length));
    return json(200, {
      choices: [{ message: { content: reply.content }, finish_reason: reply.finish ?? "stop" }],
      ...(promptTokens != null
        ? { usage: { prompt_tokens: promptTokens, completion_tokens: reply.completionTokens ?? 20 } }
        : {}),
    });
  };
  return host;
}

function json(status: number, body: unknown) {
  return { ok: status < 400, status, text: async () => JSON.stringify(body) };
}

function event(content: string, sequence = 1): SessionEvent {
  return {
    id: `e${sequence}`,
    mcp_session_id: "s",
    client_session_id: "s",
    sequence,
    event_type: "message",
    role: "user",
    content_type: "text",
    content,
    content_ref: null,
    occurred_at: null,
    speaker: null,
    metadata: null,
    created_at: "2026-12-01T12:00:00.000Z",
  };
}

async function line(
  session: string,
  content: string,
  role: "user" | "assistant" = "user",
): Promise<number> {
  const e = await insertEvent(db, {
    client_session_id: session,
    event_type: "message",
    role,
    content,
  });
  return e.sequence;
}

/** A line of `n` characters about a synthetic person. */
const longLine = (n: number, i: number) =>
  `Alex note ${i}: ` + "Alex keeps the Acme rota on paper and prefers green tea. ".repeat(60).slice(0, n);

function httpConfig(onFail: "none" | "cli" = "none", extra: Partial<IntelligenceConfig> = {}) {
  const intelligence: IntelligenceConfig = {
    provider: "cli",
    api_key: null,
    http: { model: MODEL },
    stages: { extract: { provider: "http", on_fail: onFail } },
    ...extra,
  };
  return {
    extraction: { enabled: true, batch_size: 50, max_content_length: 2000 },
    intelligence,
  } as never;
}

function router(host: FakeHost, cli?: unknown, onFail: "none" | "cli" = "none") {
  return createStageRouter(
    {
      provider: "cli",
      api_key: null,
      http: { model: MODEL },
      stages: { extract: { provider: "http", on_fail: onFail } },
    },
    { fetch: host.fetch, sleep: noSleep, ...(cli ? { cli: cli as never } : {}) },
  );
}

const extractOnly = { copy: false, extract: true, integrate: false } as const;

/** httpConfig with lines kept whole up to 40,000 characters. */
function roomyConfig() {
  const c = httpConfig() as unknown as { extraction: Record<string, unknown> };
  return { ...c, extraction: { ...c.extraction, max_content_length: 40_000 } } as never;
}

async function sessionFactCount(): Promise<number> {
  const r = (await db.prepare(`SELECT COUNT(*) AS n FROM session_facts`).get()) as { n: number };
  return Number(r.n);
}

async function quarantineRows(): Promise<number> {
  const r = (await db.prepare(`SELECT COUNT(*) AS n FROM extract_quarantine`).get()) as { n: number };
  return Number(r.n);
}

/** The answer cap the fitter subtracts. Same call the provider uses. */
function answerCapOf(window: number): number {
  return Math.min(httpAnswerReserve(window), HTTP_ANSWER_CAP_TOKENS);
}

/** A prompt the pessimistic floor would refuse, whatever the learned ratio sent. */
function overFloor(prompt: string, window: number): boolean {
  return overPessimisticBudget(prompt.length, window, answerCapOf(window));
}

const CONFIRM_LINE = "CONFIRM the window before the chunk.";

function isConfirm(req: ChatRequest): boolean {
  return req.candidates.some((c) => c.startsWith("CONFIRM"));
}

function isCheck(req: ChatRequest): boolean {
  return req.candidates.includes(PROVIDER_CHECK_LINE);
}

/** A whole read that teaches `prompt.length / perToken` characters per token. */
function taught(req: ChatRequest, perToken: number, content = '{"facts":[]}'): Reply {
  return { content, promptTokens: req.prompt.length / perToken };
}

/**
 * Window already loaded. A short whole read confirms it and teaches the ratio.
 * Anything over the pessimistic floor is an HTTP 500, retried once by the provider.
 */
function floorHost(window: number, perToken = 4) {
  return fakeOllama({
    window,
    preloaded: true,
    reply: (req) => {
      if (isConfirm(req) || isCheck(req)) return taught(req, perToken);
      if (overFloor(req.prompt, window)) return { status: 500, body: "busy" };
      return taught(req, perToken, factsFor(req.candidates));
    },
  });
}

async function plantConfirm(): Promise<void> {
  await line("sess-confirm", CONFIRM_LINE);
}

async function hostSplitMarks(): Promise<Array<{ kind: string; id: string; start: number; runs: number }> | null> {
  const row = (await db.prepare(`SELECT value FROM store_meta WHERE key = ?`).get(EXTRACT_HOST_SPLIT_KEY)) as
    | { value: string }
    | undefined;
  if (!row) return null;
  return JSON.parse(row.value) as Array<{ kind: string; id: string; start: number; runs: number }>;
}

interface StreakRow {
  conversation_id: string;
  start_sequence: number;
  end_sequence: number;
  consecutive_runs: number;
  last_kind: string;
  quarantined_at: string | null;
}

async function streakRows(): Promise<StreakRow[]> {
  return (await db
    .prepare(
      `SELECT conversation_id, start_sequence, end_sequence, consecutive_runs, last_kind, quarantined_at
         FROM extract_quarantine ORDER BY start_sequence`,
    )
    .all()) as StreakRow[];
}

async function insertStreak(
  id: string,
  start: number,
  end: number,
  lastKind: string,
  runs = 2,
  quarantinedAt: string | null = null,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO extract_quarantine
         (kind, conversation_id, start_sequence, end_sequence, consecutive_runs,
          last_kind, first_failed_at, last_failed_at, quarantined_at)
       VALUES ('client', ?, ?, ?, ?, ?, '2026-12-01', '2026-12-02', ?)`,
    )
    .run(id, start, end, runs, lastKind, quarantinedAt);
}

/** Evidence below the watermark, then the lines the walk will send. */
async function evidenceThen(
  session: string,
  evidence: string[],
  candidates: string[],
): Promise<number[]> {
  let lastEv = 0;
  for (const content of evidence) lastEv = await line(session, content, "assistant");
  if (lastEv > 0) {
    await setConversationExtractThrough(db, { kind: "client", id: session }, lastEv);
  }
  const seqs: number[] = [];
  for (const content of candidates) seqs.push(await line(session, content));
  return seqs;
}

const EVIDENCE_MARK = "EVIDENCEMARK stays with the parent chunk.";
const RELATED_MARK = "RELATEDMARK Acme rota stays on the parent list.";

async function plantRelated(): Promise<void> {
  await insertFact(db, {
    content: RELATED_MARK,
    domain: "work",
    source_type: "explicit",
  });
}

// ── pure parts ─────────────────────────────────────────────────────────────

describe("checkPromptWhole", () => {
  const W = 8192;
  it("flags Ollama's half-window cut for prose, UUID-dense and CJK prompts just over the window", () => {
    // Measured on a real host: every prompt over 8,192 tokens came back as 4,098.
    for (const chars of [36_000, 17_755, 22_955]) {
      expect(checkPromptWhole({ chars, promptTokens: 4098, completionTokens: 20, window: W })).not.toBe(
        "whole",
      );
    }
    // Dense content: only the half-window rule catches it.
    for (const chars of [17_755, 22_955]) {
      expect(checkPromptWhole({ chars, promptTokens: 4098, completionTokens: 20, window: W })).toBe(
        "half-window",
      );
    }
  });

  it("misses a dense cut without the window — which is why the window is probed", () => {
    // 17,755 UUID-heavy characters cut to 4,098: 4,098 is not below 17,755 / 6.
    expect(checkPromptWhole({ chars: 17_755, promptTokens: 4098, window: null })).toBe("whole");
    expect(checkPromptWhole({ chars: 104_618, promptTokens: 4098, window: null })).toBe("cut");
  });

  it("flags prompt plus answer past the window (the host shifted the prompt out while answering)", () => {
    expect(
      checkPromptWhole({ chars: 30_000, promptTokens: 7635, completionTokens: 600, window: W }),
    ).toBe("cut");
  });

  it("flags an answer cut at max_tokens, and a host that reports no usage", () => {
    expect(checkPromptWhole({ chars: 100, promptTokens: 40, window: W, finishReason: "length" })).toBe(
      "length",
    );
    expect(checkPromptWhole({ chars: 100, window: W })).toBe("no-usage");
    expect(checkPromptWhole({ chars: 100, promptTokens: 0, window: W })).toBe("no-usage");
  });

  it("accepts whole prompts of every density", () => {
    expect(checkPromptWhole({ chars: 26_000, promptTokens: 5609, window: W })).toBe("whole");
    expect(checkPromptWhole({ chars: 7_000, promptTokens: 3900, window: W })).toBe("whole");
    expect(checkPromptWhole({ chars: 5_448, promptTokens: 1246, window: W })).toBe("whole");
  });
});

describe("classifyHttpFailure and windowFromBody", () => {
  it("reads each host's overflow error", () => {
    const bodies = [
      '{"error":{"message":"the prompt is longer than the context length currently available to the model; shorten the prompt"}}',
      '{"error":{"code":400,"message":"request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it","type":"exceed_context_size_error","n_prompt_tokens":9000,"n_ctx":8192}}',
      "This model's maximum context length is 8192 tokens. However, your prompt contains 9000 input tokens",
      "Trying to keep the first 9000 tokens when context the overflows. However, the model is loaded with context length of only 8192 tokens",
    ];
    for (const b of bodies) expect(classifyHttpFailure(400, b)).toBe("overflow");
    expect(classifyHttpFailure(500, '{"error":"input is too large to process"}')).toBe("overflow");
    expect(windowFromBody(bodies[1]!)).toBe(8192);
    expect(windowFromBody(bodies[2]!)).toBe(8192);
    expect(windowFromBody(bodies[0]!)).toBeNull();
  });

  it("treats an unlisted host's refusal about context and tokens as overflow, never a chunk failure", () => {
    expect(classifyHttpFailure(400, '{"error":"prompt exceeds the model context of 8192 tokens"}')).toBe(
      "overflow",
    );
    expect(classifyHttpFailure(413, "Request too long for context length")).toBe("overflow");
  });

  it("names a wrong or missing model as unreachable, and an output cap as max-tokens", () => {
    expect(classifyHttpFailure(404, '{"error":"model \'x\' not found"}')).toBe("unreachable");
    expect(classifyHttpFailure(400, '{"error":"\\"nomic-embed-text\\" does not support chat"}')).toBe(
      "unreachable",
    );
    expect(classifyHttpFailure(400, '{"error":"max_tokens must be at most 2048"}')).toBe("max-tokens");
    expect(classifyHttpFailure(503, "busy")).toBe("transient");
    expect(classifyHttpFailure(400, "bad request")).toBe("other");
  });
});

describe("probeOllamaWindow", () => {
  it("matches the model with or without :latest, takes the smallest row, keeps a proxy prefix", async () => {
    const seen: string[] = [];
    const fetchImpl: HttpFetcher = async (url) => {
      seen.push(url);
      return json(200, {
        models: [
          { name: "nomic-embed-text:latest", model: "nomic-embed-text:latest", context_length: 2048 },
          { name: "qwen2.5:latest", model: "qwen2.5:latest", context_length: 16384 },
          { name: "qwen2.5:latest", model: "qwen2.5:latest", context_length: 8192 },
        ],
      });
    };
    expect(await probeOllamaWindow("https://proxy.example/ollama/v1", "qwen2.5", fetchImpl)).toBe(8192);
    expect(seen[0]).toBe("https://proxy.example/ollama/api/ps");
    expect(await probeOllamaWindow("http://h/v1", "llama3", fetchImpl)).toBeNull();
    expect(hostRoot("http://localhost:11434/v1/")).toBe("http://localhost:11434");
  });

  it("is null when the host is not Ollama", async () => {
    const fetchImpl: HttpFetcher = async () => json(404, { error: "not found" });
    expect(await probeOllamaWindow("http://localhost:8080/v1", MODEL, fetchImpl)).toBeNull();
  });
});

// ── the provider ───────────────────────────────────────────────────────────

describe("HTTP extract outcomes", () => {
  const provider = (fetchImpl: HttpFetcher, timeoutMs?: number) =>
    createHttpProvider({ model: MODEL, fetch: fetchImpl, sleep: noSleep, timeoutMs });
  const lines = (n: number, size: number) =>
    Array.from({ length: n }, (_, i) => event(longLine(size, i), i + 1));

  it("discards a 200 whose prompt the host cut, and asks for a split", async () => {
    const host = fakeOllama({ window: 8192 });
    const out = await provider(host.fetch).extractFactsFromEvents(lines(20, 1900), [], null, [], {
      session: newExtractSession(),
    });
    // Precondition: the host answered 200 with an empty extract.
    expect(host.cuts).toBe(1);
    expect(out.degraded).toBe(true);
    expect(out.degradedKind).toBe("overflow");
    expect(out.sizeFailure).toBe(true);
    expect(out.cut).toBe(true);
    expect(out.facts).toEqual([]);
  });

  it("sends max_tokens from the window once it is known", async () => {
    const host = fakeOllama({ window: 16384 });
    const session = newExtractSession();
    const p = provider(host.fetch);
    await p.extractFactsFromEvents([event("Alex prefers green tea.")], [], null, [], { session });
    await p.extractFactsFromEvents([event("Robin prefers coffee.")], [], null, [], { session });
    // The answer cap, whatever the window: a loop cannot outlast the deadline.
    expect(host.chats[0]!.maxTokens).toBe(HTTP_ANSWER_CAP_TOKENS);
    expect(host.chats[1]!.maxTokens).toBe(Math.min(httpAnswerReserve(16384), HTTP_ANSWER_CAP_TOKENS));
  });

  it("stops the provider when the host's window is under the minimum", async () => {
    const host = fakeOllama({ window: 4096 });
    const out = await provider(host.fetch).extractFactsFromEvents(
      [event("Alex prefers green tea.")],
      [],
      null,
      [],
      { session: newExtractSession() },
    );
    expect(HTTP_EXTRACT_MIN_WINDOW).toBe(8192);
    expect(out.degradedKind).toBe("context-too-small");
    expect(out.providerStop).toBe(true);
    expect(out.degradedDetail).toMatch(/4,096-token window; extract needs at least 8,192/);
    expect(out.facts).toEqual([]);
  });

  it("confirms a one-line prompt that lands in the half-window band before stopping", async () => {
    // Legitimately 4,100 tokens: the confirm resend (less context) changes the count.
    const legit = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.candidates.length === 1
          ? {
              content: factsFor(req.candidates),
              promptTokens: legitTokens(req),
            }
          : undefined,
    });
    const evidence = [event("Robin moved the Acme rota to Tuesdays.", 9)];
    const ok = await provider(legit.fetch).extractFactsFromEvents(
      [event("Alex prefers green tea.")],
      evidence,
      null,
      [],
      { session: newExtractSession() },
    );
    expect(legit.chats).toHaveLength(2);
    expect(ok.degraded).toBe(false);
    expect(ok.facts).toHaveLength(1);

    // A host cut: the count stays at W/2 + 2 whatever is sent. The line is
    // long enough that, even with its context emptied, it needs more than
    // half of what the window leaves: that line's failure, not the host's.
    const cutting = fakeOllama({
      window: 8192,
      reply: () => ({ content: '{"facts":[]}', promptTokens: 4098 }),
    });
    const bad = await provider(cutting.fetch).extractFactsFromEvents(
      [event("Alex wrote: " + "Alex keeps the Acme rota on paper and prefers green tea. ".repeat(360))],
      evidence,
      null,
      [],
      { session: newExtractSession() },
    );
    expect(cutting.chats).toHaveLength(2);
    // One line that does not fit at a window above the minimum: that chunk's
    // failure, never a provider stop.
    expect(bad.degradedKind).toBe("overflow");
    expect(bad.providerStop).toBeUndefined();
    expect(bad.cut).toBe(true);
    expect(bad.degradedDetail).toMatch(/One line is too long/);
  });

  it("retries vLLM's completion overflow with the room its error names, before any split", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req, n) =>
        n === 1
          ? {
              status: 400,
              body: '{"object":"error","message":"This model\'s maximum context length is 8192 tokens. However, you requested 9200 tokens (7700 in the messages, 1500 in the completion)."}',
            }
          : undefined,
    });
    const out = await provider(host.fetch).extractFactsFromEvents(
      [event("Alex prefers green tea.")],
      [],
      null,
      [],
      { session: newExtractSession() },
    );
    expect(host.chats).toHaveLength(2);
    expect(host.chats[1]!.maxTokens).toBe(8192 - 7700 - 64);
    expect(out.degraded).toBe(false);
  });

  it("halves max_tokens once when a host caps output", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (_req, n) =>
        n === 1 ? { status: 400, body: '{"error":"max_tokens must be at most 2048"}' } : undefined,
    });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex prefers tea.")], []);
    expect(host.chats[1]!.maxTokens).toBe(HTTP_ANSWER_CAP_TOKENS / 2);
    expect(out.degraded).toBe(false);
  });

  it("stops on a host that reports no token usage: it cannot prove a prompt arrived whole", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req) => ({ content: factsFor(req.candidates), promptTokens: null }),
    });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex prefers tea.")], []);
    expect(out.degradedKind).toBe("no-usage");
    expect(out.providerStop).toBe(true);
    expect(out.facts).toEqual([]);
  });

  it("reports an answer without the extract format as model-shape, chunk-scoped", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: () => ({ content: '{"name":"Alex","age":25}' }),
    });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex prefers tea.")], []);
    expect(out.degradedKind).toBe("model-shape");
    expect(out.providerStop).toBeUndefined();
  });

  it("stops after a timeout and its one retry", async () => {
    let posts = 0;
    const fetchImpl: HttpFetcher = async (url, init) => {
      if (init.method === "GET") return json(404, {});
      posts += 1;
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    };
    const out = await provider(fetchImpl).extractFactsFromEvents([event("Alex prefers tea.")], []);
    expect(posts).toBe(2);
    expect(out.degradedKind).toBe("timeout");
    expect(out.providerStop).toBe(true);
  });

  it("names an embedding-only model as unreachable, not a chunk failure", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: () => ({ status: 400, body: '{"error":"\\"nomic-embed-text\\" does not support chat"}' }),
    });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex prefers tea.")], []);
    expect(out.degradedKind).toBe("unreachable");
    expect(out.providerStop).toBe(true);
    expect(out.degradedDetail).not.toMatch(/Nothing usable/);
  });

  it("counts a half-window cut confirmed by the resend as a half-window cut", async () => {
    // The host cuts to W/2 + 2 whatever is sent: the resend comes back at the same count.
    const cutting = fakeOllama({
      window: 8192,
      reply: () => ({ content: '{"facts":[]}', promptTokens: 4098 }),
    });
    const session = newExtractSession();
    await provider(cutting.fetch).extractFactsFromEvents(
      [event("Alex wrote: " + "Alex keeps the Acme rota on paper and prefers green tea. ".repeat(100))],
      [event("Robin moved the Acme rota to Tuesdays.", 9)],
      null,
      [],
      { session },
    );
    expect(cutting.chats).toHaveLength(2);
    expect(session.events?.cuts).toEqual({ prompt: 0, answer: 0, shift: 0, half: 1 });
  });

  it("probes the window again after a probe that found nothing, so the half-window check comes back", async () => {
    let psCalls = 0;
    const host = fakeOllama({ window: 8192 });
    const fetchImpl: HttpFetcher = async (url, init) => {
      if (url.endsWith("/api/ps")) {
        psCalls += 1;
        if (psCalls <= 2) return json(500, {});
      }
      return host.fetch(url, init);
    };
    const session = newExtractSession();
    const p = provider(fetchImpl);
    // Before the first call and after it: both find nothing.
    await p.extractFactsFromEvents([event("Alex prefers tea.")], [], null, [], { session });
    expect(session.window).toBeNull();
    expect(psCalls).toBe(2);
    // No probe before later calls (another client's load could show there);
    // the probe after the next call finds it and confirms it.
    await p.extractFactsFromEvents([event("Robin prefers coffee.")], [], null, [], { session });
    expect(session.window).toBe(8192);
    expect(session.windowConfirmed).toBe(true);
    expect(psCalls).toBe(3);
  });

  it("never prints credentials from the host URL", async () => {
    const p = createHttpProvider({
      baseUrl: "http://alex:s3cret@gpu.example/v1",
      model: MODEL,
      sleep: noSleep,
      fetch: async () => {
        throw new Error("fetch failed (ECONNREFUSED)");
      },
    });
    const out = await p.extractFactsFromEvents([event("Alex prefers tea.")], []);
    expect(out.degradedDetail).toMatch(/gpu\.example/);
    expect(out.degradedDetail).not.toMatch(/s3cret|alex:/);
  });

  it("re-probes once after a refused connection and carries on when the host is back", async () => {
    let posts = 0;
    const modelLists: string[] = [];
    const pauses: number[] = [];
    const host = fakeOllama({ window: 8192 });
    const fetchImpl: HttpFetcher = async (url, init) => {
      if (init.method !== "GET") {
        posts += 1;
        if (posts === 1) throw new Error("fetch failed (ECONNREFUSED)");
      } else if (url.endsWith("/models")) {
        modelLists.push(url);
      }
      return host.fetch(url, init);
    };
    const p = createHttpProvider({
      model: MODEL,
      fetch: fetchImpl,
      sleep: async (ms) => {
        pauses.push(ms);
      },
    });
    const out = await p.extractFactsFromEvents([event("Alex prefers tea.")], []);
    expect(pauses, "one pause before the check").toEqual([2000]);
    expect(modelLists, "exactly one GET /models").toHaveLength(1);
    expect(posts).toBe(2);
    expect(out.degraded).toBe(false);
  });

  it("does not resend after a refused connection when the host still does not list its models", async () => {
    let posts = 0;
    const modelLists: string[] = [];
    const pauses: number[] = [];
    const fetchImpl: HttpFetcher = async (url, init) => {
      if (init.method !== "GET") posts += 1;
      else if (url.endsWith("/models")) modelLists.push(url);
      throw new Error("fetch failed (ECONNREFUSED)");
    };
    const p = createHttpProvider({
      model: MODEL,
      fetch: fetchImpl,
      sleep: async (ms) => {
        pauses.push(ms);
      },
    });
    const out = await p.extractFactsFromEvents([event("Alex prefers tea.")], []);
    expect(pauses, "one pause before the check").toEqual([2000]);
    expect(modelLists, "exactly one GET /models").toHaveLength(1);
    expect(posts, "no resend: the check failed").toBe(1);
    expect(out.degradedKind).toBe("unreachable");
    expect(out.providerStop).toBe(true);
  });

  it("hostAnswersAgain pauses, then asks the host for its model list once", async () => {
    const order: string[] = [];
    const sleep = async (ms: number) => {
      order.push(`pause ${ms}`);
    };
    const listing: HttpFetcher = async (url) => {
      order.push(`GET ${url}`);
      return json(200, { data: [{ id: MODEL }] });
    };
    expect(await hostAnswersAgain("http://127.0.0.1:9/v1", listing, sleep)).toBe(true);
    expect(order).toEqual(["pause 2000", "GET http://127.0.0.1:9/v1/models"]);
    const down: HttpFetcher = async () => {
      throw new Error("fetch failed (ECONNREFUSED)");
    };
    expect(await hostAnswersAgain("http://127.0.0.1:9/v1", down, sleep)).toBe(false);
    const refusing: HttpFetcher = async () => json(503, { error: "loading" });
    expect(await hostAnswersAgain("http://127.0.0.1:9/v1", refusing, sleep)).toBe(false);
  });

  it("checks the host before resending after any network error, reset or refused", async () => {
    // A reset connection is worded "fetch failed" by Node's fetch too; every
    // network error gets the same pause and check.
    let posts = 0;
    const modelLists: string[] = [];
    const fetchImpl: HttpFetcher = async (url, init) => {
      if (init.method !== "GET") posts += 1;
      else if (url.endsWith("/models")) modelLists.push(url);
      throw Object.assign(new TypeError("other side closed"), { cause: { code: "UND_ERR_SOCKET" } });
    };
    const out = await provider(fetchImpl).extractFactsFromEvents([event("Alex prefers tea.")], []);
    expect(modelLists, "the check ran").toHaveLength(1);
    expect(posts, "no resend: the check failed").toBe(1);
    expect(out.providerStop).toBe(true);
  });
});

/** A one-line prompt's real token count, set so the full prompt sits in the half-window band. */
function legitTokens(req: ChatRequest): number {
  // With evidence: inside the band (4,096–4,160). Without it: clearly smaller.
  return req.prompt.includes("Robin moved the Acme rota") ? 4100 : 3000;
}

// ── consolidate ────────────────────────────────────────────────────────────

describe("consolidate with HTTP extract", () => {
  it("reads every line of a chunk the host would have cut, by splitting, and quarantines nothing", async () => {
    const host = fakeOllama({ window: 8192 });
    for (let i = 0; i < 20; i += 1) await line("sess-aaa", longLine(1900, i));
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    // Precondition: the first, full-size prompt was cut and answered 200.
    expect(host.cuts).toBeGreaterThan(0);
    expect(result.extractionDegraded).toBeFalsy();
    expect(await sessionFactCount()).toBe(20);
    expect(result.extractFit?.splits).toBeGreaterThan(0);
    expect(result.extractFit?.cuts).toBeGreaterThan(0);
    expect(await quarantineRows()).toBe(0);
    expect(mcpConsolidatePayload(result).extract_fit?.splits).toBeGreaterThan(0);
  });

  it("holds a store whose window is too small and never sends it to the CLI, run after run", async () => {
    const host = fakeOllama({ window: 4096 });
    let cliCalls = 0;
    const cli = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents() {
        cliCalls += 1;
        return { facts: [], degraded: false };
      },
    };
    await line("sess-aaa", "Alex prefers green tea.");
    await line("sess-bbb", "Robin prefers coffee.");
    for (let run = 0; run < 3; run += 1) {
      const result = await consolidate(
        db,
        router(host, cli, "cli") as never,
        httpConfig("cli"),
        null,
        extractOnly,
      );
      expect(result.extractionDegraded).toBe(true);
      expect(result.extractStop?.kind).toBe("context-too-small");
      expect(result.extractStop?.switchedTo).toBeNull();
      const payload = mcpConsolidatePayload(result);
      expect(payload.extract_stop?.kind).toBe("context-too-small");
      expect(payload.extract_stop?.switched_to).toBeNull();
      expect(payload.extract_stop?.detail).toMatch(/at least 8,192/);
    }
    expect(cliCalls).toBe(0);
    expect(await quarantineRows()).toBe(0);
    expect(await conversationExtractThrough(db, { kind: "client", id: "sess-aaa" })).toBe(0);
    // One attempt per run: the second conversation is never tried once HTTP stopped.
    expect(host.chats).toHaveLength(3);
  });

  it("counts a reread that does not fit as an unconfident reread: examined, nothing written", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.reminders > 0
          ? { status: 400, body: '{"error":"the prompt is longer than the context length currently available to the model"}' }
          : { content: JSON.stringify({ facts: [], confidence: 0.2 }) },
    });
    const seq = await line("sess-aaa", "it is the one we said, use that.");
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(host.chats).toHaveLength(2);
    expect(result.extractionDegraded).toBeFalsy();
    expect(await conversationExtractThrough(db, { kind: "client", id: "sess-aaa" })).toBe(seq);
    expect(await sessionFactCount()).toBe(0);
  });

  it("stops a model that never returns the extract format, without parking any chunk", async () => {
    const host = fakeOllama({ window: 8192, reply: () => ({ content: '{"name":"Alex"}' }) });
    await line("sess-aaa", "Alex prefers green tea.");
    await line("sess-bbb", "Robin prefers coffee.");
    await line("sess-ccc", "Sam prefers cocoa.");
    for (let run = 0; run < 3; run += 1) {
      const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
      expect(result.extractStop?.kind).toBe("model-shape");
    }
    expect(await quarantineRows()).toBe(0);
  });

  it("stops after two entity-object repairs fail, and parks nothing", async () => {
    const entityFacts = JSON.stringify({
      facts: [{ name: "Alex", type: "person", relationship: "subject_of", subject_of: "subject_of" }],
    });
    const host = fakeOllama({ window: 8192, reply: () => ({ content: entityFacts }) });
    await line("sess-aaa", "The user prefers green tea.");
    await line("sess-bbb", "The user prefers coffee.");
    await line("sess-ccc", "The user prefers cocoa.");
    const stopped = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(stopped.extractStop?.kind).toBe("model-shape");
    // Two strikes, each one answer plus its repair. The third conversation is not read.
    expect(host.chats).toHaveLength(4);
    expect(await quarantineRows()).toBe(0);
    expect(await sessionFactCount()).toBe(0);
  });

  it("keeps the fact when the repair names content", async () => {
    const entityFacts = JSON.stringify({
      facts: [{ name: "Alex", type: "person", relationship: "subject_of", subject_of: "subject_of" }],
    });
    const host = fakeOllama({
      window: 8192,
      reply: (_req, n) =>
        n === 1
          ? { content: entityFacts }
          : { content: JSON.stringify({ facts: [{ content: "The user prefers cocoa." }] }) },
    });
    await line("sess-aaa", "The user prefers cocoa.");
    const kept = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(kept.extractStop).toBeUndefined();
    expect(host.chats).toHaveLength(2);
    expect(await sessionFactCount()).toBe(1);
  });

  it("reads the lines when the repair finds nothing", async () => {
    const entityOnly = JSON.stringify({
      facts: [{ name: "Alex", type: "person", relationship: "subject_of", subject_of: "subject_of" }],
    });
    const host = fakeOllama({
      window: 8192,
      reply: (_req, n) => (n === 1 ? { content: entityOnly } : { content: '{"facts":[]}' }),
    });
    const seq = await line("sess-aaa", "The user prefers cocoa.");
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(result.extractStop).toBeUndefined();
    expect(host.chats).toHaveLength(2);
    expect(await sessionFactCount()).toBe(0);
    expect(await conversationExtractThrough(db, { kind: "client", id: "sess-aaa" })).toBe(seq);
  });

  it("counts a wrong-format chunk once the run read another chunk cleanly", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.candidates.some((c) => c.startsWith("ODD"))
          ? { content: '{"name":"Alex"}' }
          : undefined,
    });
    await line("sess-aaa", "Alex prefers green tea.");
    await line("sess-bbb", "ODD line the model mangles.");
    await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    const r = (await db
      .prepare(`SELECT last_kind FROM extract_quarantine`)
      .all()) as Array<{ last_kind: string }>;
    expect(r.map((x) => x.last_kind)).toEqual(["model-shape"]);
  });

  it("gates a billed fallback mid-run against the CLI cap", async () => {
    let cliCalls = 0;
    const billing = runRecorder({ provider: "cli", model: "haiku" });
    const cli = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents(events: SessionEvent[]) {
        cliCalls += 1;
        billing.record("extract", { elapsed_ms: 1, input_tokens: 80 });
        return {
          facts: events.map((e) => ({ content: e.content as string, domain_hint: "preferences" })),
          degraded: false,
        };
      },
    };
    const down: HttpFetcher = async () => {
      throw new Error("fetch failed (ECONNREFUSED)");
    };
    await line("sess-aaa", "Alex prefers green tea.");
    await line("sess-bbb", "Robin prefers coffee.");
    await line("sess-ccc", "Sam prefers cocoa.");
    const provider = createStageRouter(
      {
        provider: "cli",
        api_key: null,
        http: { model: MODEL },
        stages: { extract: { provider: "http", on_fail: "cli" } },
      },
      { fetch: down, sleep: noSleep, cli: cli as never },
    );
    const result = await consolidate(
      db,
      provider as never,
      httpConfig("cli", { token_budget: { cli: { week: "100" } } } as never),
      null,
      extractOnly,
    );
    expect(result.extractStop?.switchedTo).toBe("cli");
    // 80 tokens after the first fallback conversation, 160 after the second:
    // the cap (100) stops the run before the third.
    expect(cliCalls).toBe(2);
    expect(result.budgetStop?.provider).toBe("cli");
  });

  it("re-reads each parked chunk once automatically, and marks one that fails again", async () => {
    const seqA = await line("sess-aaa", "Alex prefers green tea.");
    const seqB = await line("sess-bbb", "BAD line the host always rejects.");
    const park = async (id: string, seq: number) =>
      db
        .prepare(
          `INSERT INTO extract_quarantine
             (kind, conversation_id, start_sequence, end_sequence, consecutive_runs,
              last_kind, first_failed_at, last_failed_at, quarantined_at)
           VALUES ('client', ?, ?, ?, 2, 'other', '2026-12-01', '2026-12-02', '2026-12-03')`,
        )
        .run(id, seq, seq);
    await park("sess-aaa", seqA);
    await park("sess-bbb", seqB);
    const { setConversationExtractThrough } = await import("../../src/db/extract-watermarks.js");
    await setConversationExtractThrough(db, { kind: "client", id: "sess-aaa" }, seqA);
    await setConversationExtractThrough(db, { kind: "client", id: "sess-bbb" }, seqB);

    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.candidates.some((c) => c.startsWith("BAD")) ? { status: 400, body: "bad request" } : undefined,
    });
    const first = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(first.quarantine?.retried).toBe(2);
    expect(first.quarantine?.cleared).toBe(1);
    const left = (await db.prepare(`SELECT last_kind FROM extract_quarantine`).all()) as Array<{
      last_kind: string;
    }>;
    expect(left.map((r) => r.last_kind)).toEqual(["fit-retried:other"]);

    const before = host.chats.length;
    await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(host.chats.length).toBe(before);
  });

  // Ten lines of about 2,000 characters. The fitter sends them (they fit at
  // 3.0 and at 3.6 characters per token) and the same prompt is over the
  // budget at 1.5. The host rejects that fitted prompt, not "6 or more lines":
  // a right half of five is under the floor and must be accepted.
  async function tenLongLines(): Promise<number[]> {
    await plantConfirm();
    await plantRelated();
    return evidenceThen(
      "sess-aaa",
      [EVIDENCE_MARK],
      Array.from({ length: 10 }, (_, i) => longLine(2000, i)),
    );
  }

  function siblingPrompts(host: FakeHost): string[] {
    return host.chats.filter((c) => c.candidates[0]?.startsWith("Alex note 5:")).map((c) => c.prompt);
  }

  function expectParentSnapshot(prompts: string[]): void {
    expect(prompts.length).toBeGreaterThan(0);
    for (const prompt of prompts) {
      expect(prompt).toContain(EVIDENCE_MARK);
      expect(prompt).toContain(RELATED_MARK);
      // The kept half's lines and the domain it just named stay off this prompt.
      expect(prompt).not.toContain("Alex note 0:");
      expect(prompt).not.toContain("preferences");
    }
  }

  it("reads a multi-line chunk the host rejected with HTTP 500, by splitting", async () => {
    await tenLongLines();
    const host = floorHost(16384);
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(host.chats.filter((c) => c.candidates.length === 10)).toHaveLength(2);
    expectParentSnapshot(siblingPrompts(host));
    expect(await sessionFactCount()).toBe(10);
    expect(result.extractPaused).toBeUndefined();
    expect(await quarantineRows()).toBe(0);
  });

  it("reads a multi-line chunk the host rejected with a non-overflow HTTP 400, by splitting", async () => {
    await tenLongLines();
    const host = fakeOllama({
      window: 16384,
      preloaded: true,
      reply: (req) => {
        if (isConfirm(req) || isCheck(req)) return taught(req, 4);
        if (overFloor(req.prompt, 16384)) return { status: 400, body: "bad request" };
        return taught(req, 4, factsFor(req.candidates));
      },
    });
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    // A 400 is not retried. The full chunk is sent once, then both halves.
    expect(host.chats.filter((c) => c.candidates.length === 10)).toHaveLength(1);
    expectParentSnapshot(siblingPrompts(host));
    expect(await sessionFactCount()).toBe(10);
    expect(result.extractPaused).toBeUndefined();
    expect(await quarantineRows()).toBe(0);
  });

  it("reads a multi-line other streak already at the threshold instead of parking it", async () => {
    const seqs = await tenLongLines();
    await insertStreak("sess-aaa", seqs[0]!, seqs[9]!, "other");
    const host = floorHost(16384);
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(await sessionFactCount()).toBe(10);
    expect(result.extractPaused).toBeUndefined();
    expect(await quarantineRows()).toBe(0);
    expect(await conversationExtractThrough(db, { kind: "client", id: "sess-aaa" })).toBe(seqs[9]);
    // Written while the row was still due, and not rewritten after the clean read cleared it.
    expect(await hostSplitMarks()).toEqual([
      { kind: "client", id: "sess-aaa", start: seqs[0], runs: 2 },
    ]);
  });

  it("leaves a due multi-line streak open when an earlier conversation stops the provider", async () => {
    await line("sess-early", CONFIRM_LINE);
    const seqs: number[] = [];
    for (let i = 0; i < 10; i += 1) seqs.push(await line("sess-aaa", longLine(2000, i)));
    await insertStreak("sess-aaa", seqs[0]!, seqs[9]!, "other");
    const stopped = fakeOllama({
      window: 16384,
      preloaded: true,
      reply: () => ({ content: '{"facts":[]}', promptTokens: null }),
    });
    await consolidate(db, router(stopped) as never, httpConfig(), null, extractOnly);
    const open = await streakRows();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      conversation_id: "sess-aaa",
      start_sequence: seqs[0],
      consecutive_runs: 2,
      quarantined_at: null,
    });
    expect(await hostSplitMarks()).toEqual([
      { kind: "client", id: "sess-aaa", start: seqs[0], runs: 2 },
    ]);

    const later = floorHost(16384);
    const second = await consolidate(db, router(later) as never, httpConfig(), null, extractOnly);
    expect(await sessionFactCount()).toBe(10);
    expect(second.extractPaused).toBeUndefined();
    expect(await quarantineRows()).toBe(0);
  });

  it("does not park a due streak when the provider check also fails", async () => {
    const seqs: number[] = [];
    for (let i = 0; i < 10; i += 1) seqs.push(await line("sess-aaa", longLine(2000, i)));
    await insertStreak("sess-aaa", seqs[0]!, seqs[9]!, "other");
    const host = fakeOllama({
      window: 16384,
      preloaded: true,
      reply: () => ({ status: 500, body: "busy" }),
    });
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    const open = await streakRows();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ consecutive_runs: 2, quarantined_at: null, start_sequence: seqs[0] });
    expect(result.extractPaused?.parking).toBe(0);
    expect(result.extractPaused?.conversations).toBe(1);
    expect(await sessionFactCount()).toBe(0);
  });

  it("parks a due streak on the next run after every piece, including the first half, fails", async () => {
    await plantConfirm();
    const seqs: number[] = [];
    for (let i = 0; i < 10; i += 1) seqs.push(await line("sess-aaa", longLine(2000, i)));
    await insertStreak("sess-aaa", seqs[0]!, seqs[9]!, "other");
    const host = fakeOllama({
      window: 16384,
      preloaded: true,
      reply: (req) => {
        if (isConfirm(req) || isCheck(req)) return taught(req, 4);
        return { status: 500, body: "busy" };
      },
    });
    const first = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(host.chats.some((c) => c.candidates.length === 5)).toBe(true);
    const open = await streakRows();
    expect(open).toHaveLength(1);
    // Same start updates the open row's end to the piece that failed. The
    // left half is that piece, so the row no longer covers the later lines.
    expect(open[0]).toMatchObject({
      start_sequence: seqs[0],
      end_sequence: seqs[4],
      consecutive_runs: 3,
      quarantined_at: null,
    });
    expect(first.extractPaused?.parking).toBe(1);
    expect(await sessionFactCount()).toBe(0);

    await consolidate(db, router(floorHost(16384)) as never, httpConfig(), null, extractOnly);
    const rows = await streakRows();
    const parked = rows.filter((row) => row.quarantined_at != null);
    const remainder = rows.filter((row) => row.quarantined_at == null);
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({
      end_sequence: seqs[4],
      consecutive_runs: 3,
    });
    expect(parked[0]?.start_sequence).toBeLessThanOrEqual(seqs[0]!);
    expect(remainder).toHaveLength(1);
    expect(remainder[0]).toMatchObject({
      start_sequence: seqs[5],
      end_sequence: seqs[9],
      consecutive_runs: 1,
      quarantined_at: null,
    });
    expect(await conversationExtractThrough(db, { kind: "client", id: "sess-aaa" })).toBe(seqs[4]);
    expect(await hostSplitMarks()).toEqual([]);
    expect(await sessionFactCount()).toBe(0);
  });

  it("records a later failed piece as a new one-run streak and does not park it", async () => {
    await plantConfirm();
    const seqs: number[] = [];
    for (let i = 0; i < 10; i += 1) seqs.push(await line("sess-aaa", longLine(2000, i)));
    await insertStreak("sess-aaa", seqs[0]!, seqs[9]!, "other");
    const host = fakeOllama({
      window: 16384,
      preloaded: true,
      reply: (req) => {
        if (isConfirm(req) || isCheck(req)) return taught(req, 4);
        const later = req.candidates[0]?.startsWith("Alex note 5:");
        if (later || overFloor(req.prompt, 16384)) return { status: 500, body: "busy" };
        return taught(req, 4, factsFor(req.candidates));
      },
    });
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    const rows = await streakRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      start_sequence: seqs[5],
      consecutive_runs: 1,
      quarantined_at: null,
    });
    expect(result.extractPaused?.atRisk).toBe(1);
    expect(result.extractPaused?.parking).toBe(0);
    expect(await sessionFactCount()).toBe(5);
  });

  it("does not split a short chunk the host rejects", async () => {
    await line("sess-aaa", "Alex prefers green tea.");
    await line("sess-aaa", "Robin prefers coffee.");
    const host = fakeOllama({
      window: 16384,
      reply: () => ({ status: 500, body: "busy" }),
    });
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    // The chunk is one rejection plus its transient retry. The provider check
    // is a separate call and is not a split of these lines.
    const real = host.chats.filter((c) => !c.candidates.includes(PROVIDER_CHECK_LINE));
    expect(real).toHaveLength(2);
    expect(real.every((c) => c.candidates.length === 2)).toBe(true);
    expect(await sessionFactCount()).toBe(0);
    expect(result.extractPaused?.conversations).toBe(1);
  });

  it("does not split a multi-line chunk whose answer is not JSON", async () => {
    for (let i = 0; i < 10; i += 1) await line("sess-aaa", longLine(2000, i));
    const host = fakeOllama({
      window: 16384,
      reply: (req) =>
        req.candidates.includes(PROVIDER_CHECK_LINE)
          ? undefined
          : { content: "not json at all" },
    });
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    const real = host.chats.filter((c) => !c.candidates.includes(PROVIDER_CHECK_LINE));
    expect(real).toHaveLength(1);
    expect(real[0]?.candidates).toHaveLength(10);
    expect(await sessionFactCount()).toBe(0);
    expect(result.extractPaused?.conversations).toBe(1);
  });

  it("does not split three short lines whose evidence still puts one line over the floor", async () => {
    await plantConfirm();
    await evidenceThen(
      "sess-aaa",
      Array.from({ length: 8 }, () => "e".repeat(2000)),
      ["Alex prefers green tea.", "Robin prefers coffee.", "Sam prefers cocoa."],
    );
    const host = floorHost(16384);
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    const real = host.chats.filter((c) => !isConfirm(c) && !isCheck(c));
    expect(real).toHaveLength(2);
    expect(real.every((c) => c.candidates.length === 3)).toBe(true);
    expect(await sessionFactCount()).toBe(0);
    expect(result.extractPaused?.conversations).toBe(1);
  });

  it("does not split a reread the host then rejects", async () => {
    await plantConfirm();
    for (let i = 0; i < 10; i += 1) await line("sess-aaa", longLine(2000, i));
    let firstTen = true;
    const host = fakeOllama({
      window: 16384,
      preloaded: true,
      reply: (req) => {
        if (isConfirm(req) || isCheck(req)) return taught(req, 4);
        if (req.candidates.length !== 10) return { status: 500, body: "busy" };
        if (firstTen) {
          firstTen = false;
          return taught(req, 4, '{"facts":[],"confidence":0.1}');
        }
        return { status: 500, body: "busy" };
      },
    });
    await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    const tens = host.chats.filter((c) => c.candidates.length === 10);
    // The unconfident read, then the reread and its transient retry. No half.
    expect(tens).toHaveLength(3);
    expect(host.chats.some((c) => c.candidates.length > 1 && c.candidates.length < 10)).toBe(false);
    expect(await sessionFactCount()).toBe(0);
  });

  it("does not split when the repair send is rejected", async () => {
    await plantConfirm();
    for (let i = 0; i < 10; i += 1) await line("sess-aaa", longLine(2000, i));
    let repair = false;
    const host = fakeOllama({
      window: 16384,
      preloaded: true,
      reply: (req) => {
        if (isConfirm(req) || isCheck(req)) return taught(req, 4);
        if (req.candidates.length !== 10) return { status: 500, body: "busy" };
        if (!repair) {
          repair = true;
          return taught(
            req,
            4,
            JSON.stringify({ facts: [{ name: "Alex", type: "person", relationship: "knows" }] }),
          );
        }
        return { status: 500, body: "busy" };
      },
    });
    await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    const tens = host.chats.filter((c) => c.candidates.length === 10);
    expect(tens).toHaveLength(2);
    expect(host.chats.some((c) => c.candidates.length > 1 && c.candidates.length < 10)).toBe(false);
    expect(await sessionFactCount()).toBe(0);
  });

  it("parks a one-line answer-limit streak and records no multi-line grace", async () => {
    const seq = await line("sess-aaa", "Alex prefers green tea.");
    await insertStreak("sess-aaa", seq, seq, "answer-limit");
    const host = floorHost(16384);
    await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    const rows = await streakRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.quarantined_at).not.toBeNull();
    expect(await hostSplitMarks()).toEqual([]);
    expect(await sessionFactCount()).toBe(0);
  });

  it("writes an empty grace list, then parks a later multi-line streak", async () => {
    await line("sess-aaa", "Alex prefers green tea.");
    const host = floorHost(16384);
    await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(await hostSplitMarks()).toEqual([]);
    expect(await sessionFactCount()).toBe(1);

    const a = await line("sess-later", "Alex notes the later rota.");
    const b = await line("sess-later", "Robin notes the later rota.");
    await insertStreak("sess-later", a, b, "other");
    await consolidate(db, router(floorHost(16384)) as never, httpConfig(), null, extractOnly);
    const rows = await streakRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ conversation_id: "sess-later", quarantined_at: expect.any(String) });
    expect(rows[0]?.quarantined_at).not.toBeNull();
    expect(await sessionFactCount()).toBe(1);
    expect(await hostSplitMarks()).toEqual([]);
  });

  it("sends a chunk no left prefix can land, and does not halve it", async () => {
    // Long enough that the overflow names the window without stopping the provider,
    // and short of a whole read, so the ratio stays at the cold 3.
    await line("sess-overflow", "O".repeat(16_000));
    await evidenceThen(
      "sess-aaa",
      Array.from({ length: 8 }, () => "e".repeat(2000)),
      Array.from({ length: 22 }, (_, i) => `Alex line ${i}: ${"c".repeat(1000)}`),
    );
    const host = fakeOllama({
      window: 16384,
      preloaded: true,
      reply: (req) => {
        if (req.candidates[0]?.startsWith("OOOO")) {
          return { status: 400, body: "maximum context length is 16384 tokens" };
        }
        if (isCheck(req)) return taught(req, 4);
        if (overFloor(req.prompt, 16384)) return { status: 500, body: "busy" };
        return taught(req, 4, factsFor(req.candidates));
      },
    });
    await consolidate(db, router(host) as never, roomyConfig(), null, extractOnly);
    const big = host.chats.filter((c) => c.candidates.length === 22);
    expect(big).toHaveLength(2);
    expect(host.chats.some((c) => c.candidates.length > 1 && c.candidates.length < 22)).toBe(false);
    expect(await sessionFactCount()).toBe(0);
  });

  it("sends the sibling the parent's vocabulary, so four new names stay off a one-line it can read", async () => {
    const names = [0, 1, 2, 3].map((i) => `${i}${"m".repeat(63)}`);
    await plantConfirm();
    const seqs = await evidenceThen(
      "sess-aaa",
      Array.from({ length: 8 }, (_, i) => `e${i}${"v".repeat(198)}`),
      Array.from({ length: 5 }, (_, i) => `Alex line ${i}: ${"c".repeat(786)}`),
    );
    let named = false;
    const host = fakeOllama({
      window: 8192,
      preloaded: true,
      reply: (req) => {
        if (isConfirm(req) || isCheck(req)) return taught(req, 2);
        if (overFloor(req.prompt, 8192)) return { status: 500, body: "busy" };
        if (!named && req.candidates.length === 1) {
          named = true;
          return taught(
            req,
            2,
            JSON.stringify({
              facts: names.map((domain) => ({ content: `${req.candidates[0]} ${domain}`, domain })),
            }),
          );
        }
        return taught(req, 2, factsFor(req.candidates));
      },
    });
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    const oneLines = host.chats.filter(
      (c) => c.candidates.length === 1 && !isConfirm(c) && !isCheck(c),
    );
    expect(oneLines.length).toBeGreaterThanOrEqual(5);
    for (const chat of oneLines) {
      for (const name of names) expect(chat.prompt).not.toContain(name);
      expect(overFloor(chat.prompt, 8192)).toBe(false);
    }
    const sample = oneLines[0]!.prompt;
    const emptyVocab = "This store has no domains yet; you are choosing its vocabulary. ";
    const withNames =
      `Domains already in use — reuse the exact spelling where one fits: ${names.join(", ")}. `;
    expect(sample).toContain(emptyVocab);
    expect(overFloor(sample.replace(emptyVocab, withNames), 8192)).toBe(true);
    expect(await sessionFactCount()).toBeGreaterThanOrEqual(5);
    expect(result.extractPaused).toBeUndefined();
    expect(await conversationExtractThrough(db, { kind: "client", id: "sess-aaa" })).toBe(seqs[4]);
  });

  it("sends a parked chunk's sibling the parent's related facts and vocabulary", async () => {
    await plantRelated();
    const short = await line("sess-short", CONFIRM_LINE);
    const seqs: number[] = [];
    for (let i = 0; i < 10; i += 1) seqs.push(await line("sess-big", longLine(2000, i)));
    await setConversationExtractThrough(db, { kind: "client", id: "sess-short" }, short);
    await setConversationExtractThrough(db, { kind: "client", id: "sess-big" }, seqs[9]!);
    await insertStreak("sess-short", short, short, "other", 2, "2026-12-03");
    await insertStreak("sess-big", seqs[0]!, seqs[9]!, "other", 2, "2026-12-03");
    const host = floorHost(16384);
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    const siblings = siblingPrompts(host);
    expect(siblings.length).toBeGreaterThan(0);
    for (const prompt of siblings) {
      expect(prompt).toContain(RELATED_MARK);
      expect(prompt).not.toContain("Alex note 0:");
      expect(prompt).not.toContain("preferences");
    }
    expect(result.quarantine?.cleared).toBe(2);
    expect(await sessionFactCount()).toBe(10);
  });

  it("fits the sibling at the parent's ratio, so a restored related fact stays dropped", async () => {
    await line("sess-overflow", "O".repeat(4500));
    // Related facts are ordered by each fact's best token score. Each of these
    // three is the only match for a different word, so those scores tie and
    // the older long fact stays last. The fitter keeps the first two. Evidence
    // is long enough that the fitted two-line prompt is over the floor and the
    // one-line prefix is under it.
    const longFact = `quartz LONGFACT ${"L".repeat(9855)}`;
    expect(longFact).toHaveLength(9871);
    await insertFact(db, { content: longFact, domain: "work", source_type: "explicit" });
    await insertFact(db, {
      content: "alpha bravo marker one about Acme.",
      domain: "work",
      source_type: "explicit",
    });
    await insertFact(db, {
      content: "orchid marker two about Acme.",
      domain: "work",
      source_type: "explicit",
    });
    const pad = "rota ".repeat(140);
    const first = `alpha bravo orchid quartz lineone ${pad}`;
    const second = `alpha bravo orchid quartz linetwo ${pad}`;
    await evidenceThen("sess-aaa", ["e".repeat(1400)], [first, second]);
    const host = fakeOllama({
      window: 8192,
      preloaded: true,
      reply: (req) => {
        if (req.candidates[0]?.startsWith("OOOO")) {
          return { status: 400, body: "maximum context length is 8192 tokens" };
        }
        if (isCheck(req)) return taught(req, 4);
        if (overFloor(req.prompt, 8192)) return { status: 500, body: "busy" };
        return taught(req, 4, factsFor(req.candidates));
      },
    });
    await consolidate(db, router(host) as never, roomyConfig(), null, extractOnly);
    expect(host.chats.filter((c) => c.candidates.length === 2)).toHaveLength(2);
    const sibling = host.chats.filter((c) => c.candidates.length === 1 && c.candidates[0] === second);
    expect(sibling.length).toBeGreaterThan(0);
    for (const chat of sibling) {
      expect(chat.prompt).not.toContain("LONGFACT");
      expect(chat.prompt).not.toContain("preferences");
    }
    const kept = host.chats.filter((c) => c.candidates.length === 1 && c.candidates[0] === first);
    expect(kept.length).toBeGreaterThan(0);
    for (const chat of kept) expect(chat.prompt).not.toContain("LONGFACT");
    expect(await sessionFactCount()).toBe(2);
    expect(await conversationExtractThrough(db, { kind: "client", id: "sess-aaa" })).not.toBeNull();
  });
});

describe("promptRecoverableBySplit", () => {
  function parts(
    candidates: string[],
    evidence: string[] = [],
    related: Array<{ id: string; content: string; domain: string }> = [],
  ) {
    return {
      candidates: candidates.map((content) => ({ role: "user", content, occurred_at: null })),
      evidence: evidence.map((content) => ({ role: "assistant", content, occurred_at: null })),
      related,
      summary: null,
      now: null,
      referents: [],
      segments: [],
      vocabulary: [],
      entityTypes: [],
      reminder: [],
    };
  }

  function recovers(given: ReturnType<typeof parts>, window: number, ratio: number): boolean {
    return promptRecoverableBySplit(given, window, answerCapOf(window), ratio);
  }

  it("is true for ten lines of 2,000 and false for one line", () => {
    const ten = parts(Array.from({ length: 10 }, () => "a".repeat(2000)));
    expect(recovers(ten, 16384, 3)).toBe(true);
    expect(recovers(parts(["a".repeat(2000)]), 16384, 3)).toBe(false);
  });

  it("is true for the four-line shape whose half is under and whose one line is over", () => {
    const given = parts(
      Array.from({ length: 4 }, () => "a".repeat(120)),
      Array.from({ length: 8 }, () => "e".repeat(2000)),
      [
        { id: "f0", content: "r".repeat(180), domain: "work" },
        { id: "f1", content: "r".repeat(180), domain: "work" },
      ],
    );
    expect(recovers(given, 8192, 1.8)).toBe(true);
    const one = fitExtractPrompt(
      { ...given, candidates: given.candidates.slice(0, 1) },
      Math.floor(8192 * 0.9) - answerCapOf(8192),
      1.8,
    );
    expect(overPessimisticBudget(buildExtractPrompt(one.parts).length, 8192, answerCapOf(8192))).toBe(true);
  });

  it("is false when every left prefix stays over, and when the full prompt is under", () => {
    const evidence = Array.from({ length: 8 }, () => "e".repeat(2000));
    expect(recovers(parts(Array.from({ length: 22 }, () => "a".repeat(1000)), evidence), 16384, 3)).toBe(false);
    expect(
      recovers(
        parts(["Alex prefers green tea.", "Robin prefers coffee.", "Sam prefers cocoa."], evidence),
        16384,
        3,
      ),
    ).toBe(false);
    expect(recovers(parts(Array.from({ length: 6 }, () => "a".repeat(2000))), 16384, 3)).toBe(false);
  });

  it("is true for five lines of 800 whose only under prefix is one line", () => {
    const given = parts(
      Array.from({ length: 5 }, () => "a".repeat(800)),
      Array.from({ length: 8 }, () => "e".repeat(200)),
    );
    expect(recovers(given, 8192, 1.8)).toBe(true);
  });
});

// ── usage ──────────────────────────────────────────────────────────────────

describe("usage across a provider stop", () => {
  it("keeps HTTP and CLI extract apart, and the cap counts the CLI's tokens", async () => {
    const merged = mergeUsage(
      [
        {
          calls: 2,
          elapsed_ms: 10,
          input_tokens: 9000,
          stages: { extract: { provider: "cli", model: "haiku", calls: 2, elapsed_ms: 10, input_tokens: 9000 } },
        },
        {
          calls: 1,
          elapsed_ms: 5,
          stages: { extract: { provider: "http", model: MODEL, calls: 1, elapsed_ms: 5 } },
        },
      ],
      () => "http",
    )!;
    expect(merged.stages.extract?.provider).toBe("http");
    expect(merged.stages["extract@cli"]?.input_tokens).toBe(9000);
    expect(foldStageUsage(merged.stages).extract?.calls).toBe(3);

    await insertIntelligenceRun(db, { kind: "consolidate", usage: merged });
    const budget = parseIntelligenceTokenBudget({
      provider: "cli",
      api_key: null,
      token_budget: { cli: { week: "10000" } },
    } as never)!;
    const report = evaluateTokenBudget(
      [{ id: "r", kind: "consolidate", consolidation_id: null, created_at: new Date().toISOString(), usage: merged }],
      budget,
    );
    expect(report.providers.cli?.windows[0]?.used).toBe(9000);
  });

  it("sums two parts of the same provider and model under one key", () => {
    const part = {
      calls: 1,
      elapsed_ms: 1,
      stages: { extract: { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 1, input_tokens: 5 } },
    };
    const merged = mergeUsage([part, part], () => "cli")!;
    expect(Object.keys(merged.stages)).toEqual(["extract"]);
    expect(merged.stages.extract?.input_tokens).toBe(10);
  });
});

// ── PR 1.1: answer format and answer size ──────────────────────────────────

/** An answer cut at the cap, its `facts` list unfinished. */
function cutAnswer(items: string[]): string {
  return `{"facts": [${items.map((c) => JSON.stringify({ content: c, domain: "preferences" })).join(", ")}, {"content": "The user`;
}
const loopItems = (n: number) =>
  Array.from({ length: n }, (_, i) => (i % 2 ? "The user is aware of the BOM problem." : "Alex owns the Acme parser."));
const distinctItems = (n: number) => Array.from({ length: n }, (_, i) => `Alex noted item ${i} about the Acme rota.`);

describe("answer format (H1)", () => {
  it("keeps facts that leave out domain, facts given as plain strings, and drops only unusable items", () => {
    const { items, dropped } = normaliseFactItems([
      { content: "Alex's sister Robin lives in Leeds." },
      "Sam leads the Acme data platform team.",
      { content: "Alex prefers tea.", domain: 7, subdomain: { x: 1 }, entities: "Alex" },
      { subject_of: "Alex" },
      "",
    ]);
    expect(items.map((i) => i.content)).toEqual([
      "Alex's sister Robin lives in Leeds.",
      "Sam leads the Acme data platform team.",
      "Alex prefers tea.",
    ]);
    expect(items[2]!.domain).toBeUndefined();
    expect(items[2]!.entities).toBeUndefined();
    // `entities: "Alex"` is not a list: one skipped entity, counted with the
    // unusable items (the same rule integrate applies), so 2 items + 1.
    expect(dropped).toBe(3);
  });

  it("reads an answer whose facts have no domain (rejected as the wrong format before)", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req) => ({
        content: JSON.stringify({ facts: req.candidates.map((c) => ({ subject_of: "Alex", content: c })) }),
      }),
    });
    const out = await createHttpProvider({ model: MODEL, fetch: host.fetch, sleep: noSleep }).extractFactsFromEvents(
      [event("Alex's sister Robin lives in Leeds.")],
      [],
    );
    expect(out.degraded).toBe(false);
    expect(out.facts).toHaveLength(1);
    expect(out.facts[0]!.domain_hint).toBeNull();
  });

  it("still calls an answer with no usable item the wrong format", async () => {
    const host = fakeOllama({ window: 8192, reply: () => ({ content: '{"facts":[{"name":"Alex"}]}' }) });
    const out = await createHttpProvider({ model: MODEL, fetch: host.fetch, sleep: noSleep }).extractFactsFromEvents(
      [event("Alex prefers tea.")],
      [],
    );
    expect(out.degradedKind).toBe("model-shape");
  });

  const entityFacts = JSON.stringify({
    facts: [{ name: "Alex", type: "person", relationship: "subject_of", subject_of: "subject_of" }],
    session_now: "choosing tea",
    referents: [],
    topic_shifted: false,
    confidence: 0.4,
  });

  it("asks once more when every fact item is an entity, and keeps the repaired fact", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (_req, n) =>
        n === 1
          ? { content: entityFacts }
          : {
              content: JSON.stringify({
                facts: [
                  {
                    content: "The user prefers tea.",
                    entities: [{ name: "Alex", type: "person", relationship: "subject_of" }],
                  },
                ],
              }),
            },
    });
    const out = await createHttpProvider({ model: MODEL, fetch: host.fetch, sleep: noSleep }).extractFactsFromEvents(
      [event("The user prefers tea.")],
      [],
    );
    expect(host.chats).toHaveLength(2);
    expect(host.chats[1]!.prompt).toContain("The previous answer listed named things as facts.");
    expect(host.chats[1]!.prompt).toContain('A fact is an object with a non-empty string "content"');
    expect(out.degraded).toBe(false);
    expect(out.facts.map((f) => f.content)).toEqual(["The user prefers tea."]);
    expect(out.facts[0]!.entities).toEqual([
      { name: "Alex", type: "person", relationship: "subject_of" },
    ]);
  });

  it("counts one model-shape when the repair is entity objects again", async () => {
    const host = fakeOllama({ window: 8192, reply: () => ({ content: entityFacts }) });
    const out = await createHttpProvider({ model: MODEL, fetch: host.fetch, sleep: noSleep }).extractFactsFromEvents(
      [event("The user prefers tea.")],
      [],
    );
    expect(host.chats).toHaveLength(2);
    expect(out.degradedKind).toBe("model-shape");
    expect(out.providerStop).toBeUndefined();
  });

  it("does not repair a wrong shape that is not an entity object", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: () => ({ content: '{"name":"Alex","age":25}' }),
    });
    const out = await createHttpProvider({ model: MODEL, fetch: host.fetch, sleep: noSleep }).extractFactsFromEvents(
      [event("The user prefers tea.")],
      [],
    );
    expect(host.chats).toHaveLength(1);
    expect(out.degradedKind).toBe("model-shape");
  });

  it("does not repair an answer that is not a facts array", async () => {
    const host = fakeOllama({ window: 8192, reply: () => ({ content: "{}" }) });
    const out = await createHttpProvider({ model: MODEL, fetch: host.fetch, sleep: noSleep }).extractFactsFromEvents(
      [event("The user prefers tea.")],
      [],
    );
    expect(host.chats).toHaveLength(1);
    expect(out.degradedKind).toBe("model-shape");
  });

  it("stops the provider when the repair reports no token usage", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (_req, n) =>
        n === 1
          ? { content: entityFacts }
          : {
              content: '{"facts":[{"content":"The user prefers tea."}]}',
              finish: "length",
              completionTokens: HTTP_ANSWER_CAP_TOKENS,
              promptTokens: null,
            },
    });
    const out = await createHttpProvider({ model: MODEL, fetch: host.fetch, sleep: noSleep }).extractFactsFromEvents(
      [event("The user prefers tea.")],
      [],
    );
    expect(host.chats).toHaveLength(2);
    expect(out.degradedKind).toBe("no-usage");
    expect(out.providerStop).toBe(true);
  });

  it("returns answer-limit when the repair hits the cap, with no third call", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (_req, n) =>
        n === 1
          ? { content: entityFacts }
          : {
              content: '{"facts":[{"name":"Al',
              finish: "length",
              completionTokens: HTTP_ANSWER_CAP_TOKENS,
            },
    });
    const out = await createHttpProvider({ model: MODEL, fetch: host.fetch, sleep: noSleep }).extractFactsFromEvents(
      [event("The user prefers tea.")],
      [],
    );
    expect(host.chats).toHaveLength(2);
    expect(out.degradedKind).toBe("answer-limit");
    expect(host.chats[1]!.frequencyPenalty).toBeUndefined();
  });

  it("does not repair a truncated answer", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: () => ({
        content: '{"facts":[{"name":"Alex","type":"person"',
        finish: "length",
        completionTokens: HTTP_ANSWER_CAP_TOKENS,
      }),
    });
    const out = await createHttpProvider({ model: MODEL, fetch: host.fetch, sleep: noSleep }).extractFactsFromEvents(
      [event("The user prefers tea.", 1), event("The user keeps the Acme rota.", 2)],
      [],
    );
    expect(host.chats).toHaveLength(1);
    expect(out.degradedKind).toBe("answer-limit");
  });

  it("treats an empty repair as a clean extract", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (_req, n) => (n === 1 ? { content: entityFacts } : { content: '{"facts":[]}' }),
    });
    const out = await createHttpProvider({ model: MODEL, fetch: host.fetch, sleep: noSleep }).extractFactsFromEvents(
      [event("The user prefers tea.")],
      [],
    );
    expect(host.chats).toHaveLength(2);
    expect(out.degraded).toBe(false);
    expect(out.facts).toHaveLength(0);
    expect(out.providerStop).toBeUndefined();
  });

  it("keeps the confidence a repair states when the line still had its context", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (_req, n) =>
        n === 1
          ? { content: entityFacts }
          : {
              content: JSON.stringify({
                facts: [{ content: "The user prefers tea.", confidence: 0.95 }],
                confidence: 0.9,
              }),
            },
    });
    const out = await createHttpProvider({ model: MODEL, fetch: host.fetch, sleep: noSleep }).extractFactsFromEvents(
      [event("The user prefers tea.")],
      [],
    );
    expect(host.chats).toHaveLength(2);
    expect(out.degraded).toBe(false);
    expect(out.facts[0]!.confidence_signal).toBe(0.95);
    expect(out.confidence).toBe(0.9);
  });
});

describe("telling a loop from an honest long answer", () => {
  it("parses complete items from a cut answer, strings and objects", () => {
    expect(completeFactItems(cutAnswer(["a one", "b two"]))).toHaveLength(2);
    expect(completeFactItems('{"facts": ["x", "y", "z')).toEqual(["x", "y"]);
    expect(completeFactItems('{"session_now": "s"}')).toEqual([]);
  });

  it("calls repeats, or fewer than two items, a loop, and keeps numbers apart", () => {
    expect(answerLooped(loopItems(6))).toBe(true);
    expect(answerLooped(["The user is aware of the BOM problem!", "the user is aware of the bom problem"])).toBe(true);
    expect(answerLooped(["only one"])).toBe(true);
    expect(answerLooped(distinctItems(30))).toBe(false);
    expect(answerLooped(["Rate limit is 600 per minute.", "Rate limit is 900 per minute."])).toBe(false);
  });
});

describe("answer size (H2)", () => {
  const provider = (fetchImpl: HttpFetcher, timeoutMs?: number) =>
    createHttpProvider({ model: MODEL, fetch: fetchImpl, sleep: noSleep, timeoutMs });
  const atCap = (items: string[]) => (req: ChatRequest) => ({
    content: cutAnswer(items),
    finish: "length",
    completionTokens: req.maxTokens,
  });

  it("gives HTTP its own 120 s deadline, not the CLI's 45 s idle timeout", () => {
    expect(HTTP_DEFAULT_TIMEOUT_MS).toBe(120_000);
  });

  it("splits a multi-line chunk whose answer looped, without a penalty", async () => {
    const host = fakeOllama({ window: 8192, reply: atCap(loopItems(20)) });
    const out = await provider(host.fetch).extractFactsFromEvents(
      [event("Alex owns the Acme parser.", 1), event("The BOM bug again.", 2)],
      [],
    );
    expect(out.degradedKind).toBe("answer-limit");
    expect(out.sizeFailure).toBeUndefined();
    expect(host.chats).toHaveLength(1);
    expect(host.chats[0]!.frequencyPenalty).toBeUndefined();
  });

  it("retries one line that looped once, with the penalty, and reads the answer", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req, n) => (n === 1 ? atCap(loopItems(20))(req) : undefined),
    });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex owns the Acme parser.")], []);
    expect(host.chats).toHaveLength(2);
    expect(host.chats[1]!.frequencyPenalty).toBe(0.6);
    expect(out.degraded).toBe(false);
    expect(out.facts).toHaveLength(1);
    // Read under the penalty: kept, but its confidence stays modest.
    expect(out.facts[0]!.confidence_signal).toBeLessThanOrEqual(0.5);
  });

  it("counts a penalised re-read on the session and prints nothing per event without FACTHOUSE_DEBUG", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req, n) => (n === 1 ? atCap(loopItems(20))(req) : undefined),
    });
    const session = newExtractSession();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const prior = process.env.FACTHOUSE_DEBUG;
    delete process.env.FACTHOUSE_DEBUG;
    try {
      await provider(host.fetch).extractFactsFromEvents([event("Alex owns the Acme parser.")], [], null, [], { session });
      expect(session.events?.penaltyRereads).toBe(1);
      expect(errors.mock.calls.flat().join(" ")).not.toMatch(/repetition penalty/);
      process.env.FACTHOUSE_DEBUG = "1";
      const again = fakeOllama({
        window: 8192,
        reply: (req, n) => (n === 1 ? atCap(loopItems(20))(req) : undefined),
      });
      await provider(again.fetch).extractFactsFromEvents([event("Robin owns the Acme rota.")], [], null, [], { session });
      expect(session.events?.penaltyRereads).toBe(2);
      expect(errors.mock.calls.flat().join(" ")).toMatch(/repetition penalty/);
    } finally {
      if (prior === undefined) delete process.env.FACTHOUSE_DEBUG;
      else process.env.FACTHOUSE_DEBUG = prior;
      errors.mockRestore();
    }
  });

  it("never penalises an honest long answer; one line gets the room the window has left", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req, n) =>
        n === 1
          ? { ...atCap(distinctItems(24))(req), promptTokens: 2000 }
          : { content: factsFor(req.candidates) },
    });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex listed the Acme rota.")], []);
    expect(host.chats).toHaveLength(2);
    expect(host.chats[1]!.frequencyPenalty).toBeUndefined();
    expect(host.chats[1]!.maxTokens).toBe(Math.min(8192 - 2000 - 64, 2 * HTTP_ANSWER_CAP_TOKENS));
    expect(out.degraded).toBe(false);
  });

  it("makes one line that keeps looping a chunk failure, never a provider stop", async () => {
    const host = fakeOllama({ window: 8192, reply: atCap(loopItems(20)) });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex owns the Acme parser.")], []);
    expect(host.chats).toHaveLength(2);
    expect(out.degradedKind).toBe("answer-limit");
    expect(out.providerStop).toBeUndefined();
  });

  it("treats a host that refuses the penalty as an unrescued loop, and never sends it again", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.frequencyPenalty != null
          ? { status: 400, body: '{"error":"Unknown parameter: frequency_penalty"}' }
          : atCap(loopItems(20))(req),
    });
    const session = newExtractSession();
    const p = provider(host.fetch);
    const first = await p.extractFactsFromEvents([event("Alex owns the Acme parser.")], [], null, [], { session });
    expect(first.degradedKind).toBe("answer-limit");
    expect(session.penaltyRejected).toBe(true);
    const before = host.chats.length;
    await p.extractFactsFromEvents([event("Robin owns the rota.")], [], null, [], { session });
    expect(host.chats.slice(before).every((c) => c.frequencyPenalty === undefined)).toBe(true);
  });

  it("calls a prompt that filled the window while the answer ran on a cut, not a long answer", async () => {
    // Measured: prompt 7,970 + completion 1,500 > 8,192, finish length.
    const host = fakeOllama({
      window: 8192,
      reply: (req) => ({ ...atCap(distinctItems(30))(req), promptTokens: 7970 }),
    });
    const out = await provider(host.fetch).extractFactsFromEvents(
      [event(longLine(1900, 1), 1), event(longLine(1900, 2), 2)],
      [],
      null,
      [],
      { session: newExtractSession() },
    );
    expect(out.degradedKind).toBe("overflow");
    expect(out.cut).toBe(true);
  });

  it("treats an answer at the cap as size when the window is not known", async () => {
    const fetchImpl: HttpFetcher = async (url, init) => {
      if (init.method === "GET") return json(404, {});
      const req = parseRequest(init.body);
      return json(200, {
        choices: [{ message: { content: cutAnswer(distinctItems(30)) }, finish_reason: "length" }],
        usage: { prompt_tokens: tokensOf(req.prompt.length), completion_tokens: req.maxTokens },
      });
    };
    const out = await provider(fetchImpl).extractFactsFromEvents(
      [event("Alex owns the Acme parser.", 1), event("Robin owns the rota.", 2)],
      [],
    );
    expect(out.degradedKind).toBe("overflow");
    expect(out.sizeFailure).toBe(true);
  });

  it("makes a timeout on the retry of a capped answer that line's failure, not a provider stop", async () => {
    let posts = 0;
    const host = fakeOllama({ window: 8192, reply: atCap(loopItems(20)) });
    const fetchImpl: HttpFetcher = async (url, init) => {
      if (init.method !== "GET") {
        posts += 1;
        if (posts === 2) {
          const err = new Error("timed out");
          err.name = "TimeoutError";
          throw err;
        }
      }
      return host.fetch(url, init);
    };
    const out = await provider(fetchImpl).extractFactsFromEvents([event("Alex owns the Acme parser.")], []);
    expect(posts).toBe(2);
    expect(out.degradedKind).toBe("answer-limit");
    expect(out.providerStop).toBeUndefined();
  });
});

describe("consolidate with answer-size failures", () => {
  it("reads a chunk whose answer looped by splitting it, and parks nothing", async () => {
    // Two lines loop together; each line alone answers cleanly.
    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.candidates.length > 1
          ? { content: cutAnswer(loopItems(20)), finish: "length", completionTokens: req.maxTokens }
          : undefined,
    });
    await line("sess-aaa", "Alex owns the Acme parser.");
    await line("sess-aaa", "Robin owns the rota.");
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(result.extractionDegraded).toBeFalsy();
    expect(await sessionFactCount()).toBe(2);
    expect(await quarantineRows()).toBe(0);
    expect(host.chats.every((c) => c.frequencyPenalty === undefined)).toBe(true);
  });

  it("treats a reread whose answer ran to its cap as an unconfident reread: examined, nothing written, no split", async () => {
    // Call 1 reads the chunk unconfidently; call 2 is its reread (a fresh
    // conversation has no reminder lines, so the call order identifies it).
    const host = fakeOllama({
      window: 8192,
      reply: (req, n) =>
        n === 1
          ? { content: JSON.stringify({ facts: [], confidence: 0.2 }) }
          : { content: cutAnswer(loopItems(20)), finish: "length", completionTokens: req.maxTokens },
    });
    await line("sess-aaa", "it is the one we said, use that.");
    const last = await line("sess-aaa", "yes that one.");
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    // The first read and its reread only: the capped reread is not split.
    expect(host.chats).toHaveLength(2);
    expect(result.extractionDegraded).toBeFalsy();
    expect(await conversationExtractThrough(db, { kind: "client", id: "sess-aaa" })).toBe(last);
    expect(await sessionFactCount()).toBe(0);
  });

  it("never counts a capped answer against a line when the run read nothing cleanly", async () => {
    // Loops on every real line, but answers the tiny provider-check line
    // cleanly, as a working model does: the check must not confirm a loop.
    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.candidates.some((c) => c === PROVIDER_CHECK_LINE)
          ? undefined
          : { content: cutAnswer(loopItems(20)), finish: "length", completionTokens: req.maxTokens },
    });
    await line("sess-aaa", "Alex owns the Acme parser.");
    for (let run = 0; run < 2; run += 1) {
      const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
      expect(result.extractionDegraded).toBe(true);
    }
    // The provider check (a tiny clean line) must not confirm it either.
    expect(await quarantineRows()).toBe(0);
    expect(await conversationExtractThrough(db, { kind: "client", id: "sess-aaa" })).toBe(0);
  });

  it("counts a one-line failure at a big enough window against that line, not the provider", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.candidates.some((c) => c.startsWith("HUGE"))
          ? { status: 400, body: '{"error":"the prompt is longer than the context length currently available to the model"}' }
          : undefined,
    });
    await line("sess-aaa", "Alex prefers green tea.");
    await line("sess-bbb", "HUGE " + "Alex keeps the Acme rota on paper and prefers green tea. ".repeat(600));
    await line("sess-ccc", "Sam prefers cocoa.");
    const result = await consolidate(db, router(host) as never, roomyConfig(), null, extractOnly);
    expect(result.extractStop).toBeUndefined();
    // The other conversations were read; the one line is counted, not the host.
    expect(await sessionFactCount()).toBe(2);
    const rows = (await db.prepare(`SELECT last_kind FROM extract_quarantine`).all()) as Array<{ last_kind: string }>;
    expect(rows.map((r) => r.last_kind)).toEqual(["overflow"]);
  });
});

// ── PR 2a: fit each call to the window ─────────────────────────────────────

const domain = (name: string) => ({ name, subdomains: [], description: `${name} facts` });
function bigParts(n = 8) {
  const ev = (i: number) => ({ role: "assistant", content: longLine(1900, i), occurred_at: null });
  return {
    candidates: [{ role: "user", content: "Alex prefers green tea.", occurred_at: null }],
    evidence: Array.from({ length: n }, (_, i) => ev(i)),
    related: Array.from({ length: n }, (_, i) => ({
      id: `f${i}`,
      content: `Alex noted fact ${i} about the Acme rota and its owners.`,
      domain: "work",
    })),
    summary: "Alex and the assistant planned the Acme rota. ".repeat(40),
    now: "Planning the Acme rota.",
    referents: Array.from({ length: 8 }, (_, i) => ({ phrase: `the thing ${i}`, binding: `Acme item ${i}` })),
    segments: Array.from({ length: 6 }, (_, i) => ({
      gist: `Closed topic ${i}: ${"details of the Acme migration ".repeat(10)}`,
      referents: [],
      start_sequence: i,
      end_sequence: i,
    })),
    vocabulary: ["work", "preferences", "people", "health", "projects", "places"].map(domain),
    entityTypes: Array.from({ length: 30 }, (_, i) => `type${i}`),
    reminder: [] as Array<{ role: string; content: string | null; occurred_at?: string | null }>,
  };
}

describe("fitExtractPrompt", () => {
  it("returns the parts unchanged when they fit (a large window behaves exactly as before)", () => {
    const parts = bigParts();
    const fitted = fitExtractPrompt(parts as never, 1_000_000, 3);
    expect(fitted.shrunk).toBe(false);
    expect(fitted.parts).toBe(parts);
    expect(buildExtractPrompt(fitted.parts)).toBe(buildExtractPrompt(parts as never));
  });

  it("shrinks every context part toward its floor, never the candidates", () => {
    const parts = bigParts();
    // Just above the floors: every part must shrink close to its floor.
    const budget = fitExtractPrompt(parts as never, 0, 3).estimate + 100;
    const fitted = fitExtractPrompt(parts as never, budget, 3);
    expect(fitted.fits).toBe(true);
    expect(fitted.shrunk).toBe(true);
    expect(fitted.estimate).toBeLessThanOrEqual(budget);
    expect(fitted.parts.candidates).toEqual(parts.candidates);
    expect(fitted.parts.evidence.length).toBeLessThan(parts.evidence.length);
    expect(fitted.parts.evidence.length).toBeGreaterThanOrEqual(EXTRACT_FIT_FLOORS.evidence);
    // The newest evidence is kept: the line nearest the candidates.
    expect(fitted.parts.evidence.at(-1)).toBe(parts.evidence.at(-1));
    expect(fitted.parts.related[0]).toBe(parts.related[0]);
    expect(fitted.parts.segments.at(-1)).toBe(parts.segments.at(-1));
    // The newest part of the summary, marked as shortened.
    expect(fitted.parts.summary!.startsWith("…")).toBe(true);
    expect(parts.summary.endsWith(fitted.parts.summary!.slice(1))).toBe(true);
  });

  it("never drops the store's domains or entity types, even at the floors", () => {
    // A store whose config names no domain: shrinking its list would tell the
    // model the store has none, and it would coin synonyms.
    const parts = bigParts();
    const fitted = fitExtractPrompt(parts as never, 500, 3);
    expect(fitted.parts.vocabulary).toEqual(parts.vocabulary);
    expect(fitted.parts.entityTypes).toEqual(parts.entityTypes);
    expect(buildExtractPrompt(fitted.parts)).not.toMatch(/no domains yet/);
  });

  it("returns the floors with fits false when even they are too big", () => {
    const parts = bigParts();
    const fitted = fitExtractPrompt(parts as never, 500, 3);
    expect(fitted.fits).toBe(false);
    expect(fitted.parts.evidence).toHaveLength(EXTRACT_FIT_FLOORS.evidence);
    expect(fitted.parts.related).toHaveLength(EXTRACT_FIT_FLOORS.related);
    expect(fitted.parts.segments).toHaveLength(EXTRACT_FIT_FLOORS.segments);
    expect(fitted.parts.referents).toHaveLength(EXTRACT_FIT_FLOORS.referents);
  });

  it("builds the prompt text it always has (pinned)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
    try {
      const parts = bigParts(2);
      expect(buildExtractPrompt({ ...parts, summary: "Short summary.", entityTypes: ["person", "project"] } as never)).toMatchSnapshot();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("fitting calls to the window", () => {
  const provider = (fetchImpl: HttpFetcher) =>
    createHttpProvider({ model: MODEL, fetch: fetchImpl, sleep: noSleep });
  const confirmed = (window: number) => ({ ...newExtractSession(), window, windowConfirmed: true });

  it("splits a multi-line chunk that cannot fit before spending a call, and reports it as planning", async () => {
    const host = fakeOllama({ window: 8192 });
    const out = await provider(host.fetch).extractFactsFromEvents(
      Array.from({ length: 20 }, (_, i) => event(longLine(1900, i), i + 1)),
      [],
      null,
      [],
      { session: confirmed(8192) },
    );
    expect(host.chats).toHaveLength(0);
    expect(out.degradedKind).toBe("overflow");
    expect(out.preflight).toBe(true);
  });

  it("always sends one line, however pessimistic the estimate", async () => {
    const host = fakeOllama({ window: 8192 });
    const out = await provider(host.fetch).extractFactsFromEvents(
      [event(longLine(1900, 1))],
      Array.from({ length: 8 }, (_, i) => event(longLine(1900, i), i + 10)),
      null,
      [],
      { session: confirmed(8192) },
    );
    expect(host.chats).toHaveLength(1);
    expect(out.degraded).toBe(false);
  });

  it("never splits a reread before the call", async () => {
    const host = fakeOllama({ window: 8192 });
    await provider(host.fetch).extractFactsFromEvents(
      Array.from({ length: 20 }, (_, i) => event(longLine(1900, i), i + 1)),
      [],
      null,
      [],
      { session: confirmed(8192), reminderEvents: [] },
    );
    expect(host.chats.length).toBeGreaterThan(0);
  });

  it("checks the first answer against the window our own call loaded, not another client's", async () => {
    // Another client loaded the model at 16k; our /v1 call reloads it at 8k
    // and the host cuts our prompt to half of that.
    let loadedAt = 16384;
    const host = fakeOllama({
      window: 8192,
      reply: () => ({ content: '{"facts":[]}', promptTokens: 4098 }),
    });
    const fetchImpl: HttpFetcher = async (url, init) => {
      if (url.endsWith("/api/ps")) {
        return json(200, { models: [{ name: MODEL, model: MODEL, context_length: loadedAt }] });
      }
      const res = await host.fetch(url, init);
      loadedAt = 8192;
      return res;
    };
    const session = newExtractSession();
    const out = await provider(fetchImpl).extractFactsFromEvents(
      [event(longLine(1900, 1), 1), event(longLine(1900, 2), 2), event(longLine(1900, 3), 3), event(longLine(1900, 4), 4), event(longLine(1900, 5), 5)],
      [],
      null,
      [],
      { session },
    );
    expect(session.window).toBe(8192);
    expect(session.windowConfirmed).toBe(true);
    expect(out.degraded).toBe(true);
    expect(out.cut).toBe(true);
  });

  it("does not put back the old topic's referents after a topic shift", async () => {
    const parts = bigParts();
    const host = fakeOllama({
      window: 8192,
      reply: (req) => ({
        content: JSON.stringify({
          facts: req.candidates.map((c) => ({ content: c })),
          referents: [{ phrase: "the new thing", binding: "Robin's draft" }],
          topic_shifted: true,
        }),
      }),
    });
    const out = await provider(host.fetch).extractFactsFromEvents(
      [event("Alex prefers green tea.")],
      parts.evidence.map((e, i) => event(e.content!, i + 10)),
      parts.summary,
      parts.related.map((r) => ({ ...r }) as never),
      { session: confirmed(8192), now: parts.now, referents: parts.referents, segments: parts.segments as never, entityTypes: parts.entityTypes },
    );
    expect((out.referents ?? []).map((r) => r.phrase)).toEqual(["the new thing"]);
  });

  it("puts back referents the fit did not send, after the answer's own", async () => {
    const parts = bigParts();
    const host = fakeOllama({
      window: 8192,
      reply: (req) => ({
        content: JSON.stringify({
          facts: req.candidates.map((c) => ({ content: c })),
          referents: [{ phrase: "the new thing", binding: "Robin's draft" }],
        }),
      }),
    });
    const out = await provider(host.fetch).extractFactsFromEvents(
      [event("Alex prefers green tea.")],
      parts.evidence.map((e, i) => event(e.content!, i + 10)),
      parts.summary,
      parts.related.map((r) => ({ ...r }) as never),
      {
        session: confirmed(8192),
        now: parts.now,
        referents: parts.referents,
        segments: parts.segments as never,
        entityTypes: parts.entityTypes,
      },
    );
    const sent = JSON.parse(host.chats[0]!.prompt.slice(host.chats[0]!.prompt.indexOf("INPUT:\n") + 7))
      .referents as Array<{ phrase: string }>;
    expect(sent.length).toBeLessThan(parts.referents.length);
    const phrases = (out.referents ?? []).map((r) => r.phrase);
    expect(phrases[0]).toBe("the new thing");
    const unsent = parts.referents.filter((r) => !sent.some((x) => x.phrase === r.phrase));
    for (const r of unsent.slice(0, 7)) expect(phrases).toContain(r.phrase);
  });

  it("learns the size estimate only from whole calls under a confirmed window", async () => {
    const host = fakeOllama({ window: 8192 });
    const p = provider(host.fetch);
    const provisional = { ...newExtractSession(), window: 8192, windowConfirmed: false, calls: 0 };
    // Confirmed by the probe after our call, then the estimate is learned.
    await p.extractFactsFromEvents([event(longLine(1900, 1))], [], null, [], { session: provisional });
    expect(provisional.windowConfirmed).toBe(true);
    expect(provisional.ratioMin).toBeGreaterThan(3);
  });

  it("retries a reread the host refused once with half its reminder", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req, n) =>
        n === 1
          ? { status: 400, body: '{"error":"the prompt is longer than the context length currently available to the model"}' }
          : undefined,
    });
    const reminder = Array.from({ length: 8 }, (_, i) => event(`Earlier line ${i} about the Acme rota.`, i + 20));
    const out = await provider(host.fetch).extractFactsFromEvents(
      [event("it is the one we said.")],
      [],
      null,
      [],
      { session: newExtractSession(), reminderEvents: reminder },
    );
    expect(host.chats).toHaveLength(2);
    expect(host.chats[0]!.reminders).toBe(8);
    expect(host.chats[1]!.reminders).toBe(4);
    expect(out.degraded).toBe(false);
  });

  it("reads LM Studio's window from its overflow error", () => {
    expect(
      windowFromBody(
        "Trying to keep the first 9000 tokens when context the overflows. However, the model is loaded with context length of only 8192 tokens",
      ),
    ).toBe(8192);
  });
});

describe("consolidate with a fitted window", () => {
  it("reads a big chunk in planned parts without a host cut, and reports no window failure", async () => {
    // The model is listed before our first call (another client's load at
    // the same size): the first chunk is planned to fit, never cut.
    const host = fakeOllama({ window: 8192, preloaded: true });
    for (let i = 0; i < 20; i += 1) await line("sess-aaa", longLine(1900, i));
    const result = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(result.extractionDegraded).toBeFalsy();
    expect(await sessionFactCount()).toBe(20);
    expect(host.cuts).toBe(0);
    expect(result.extractFit).toBeUndefined();
    expect(await quarantineRows()).toBe(0);
  });
});

// ── PR 2b: one line that does not fit, and parked chunks ───────────────────

describe("one line that does not fit", () => {
  const provider = (fetchImpl: HttpFetcher) =>
    createHttpProvider({ model: MODEL, fetch: fetchImpl, sleep: noSleep });
  const refuse = { status: 400, body: '{"error":"the prompt is longer than the context length available"}' };
  const inputOf = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf("INPUT:\n") + 7));
  const evidence = Array.from({ length: 6 }, (_, i) => event(longLine(1900, i), i + 2));

  it("resends one refused line with its context emptied, and keeps its facts modestly", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.prompt.length > 9000
          ? refuse
          : {
              content: JSON.stringify({
                facts: [{ content: "Alex prefers green tea.", domain: "preferences", confidence: 0.95 }],
                session_now: "Something else entirely.",
                referents: [{ phrase: "it", binding: "the wrong thing" }],
                topic_shifted: true,
                confidence: 0.9,
              }),
            },
    });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex prefers green tea.")], evidence, null, [], {
      session: newExtractSession(),
      now: "Planning the Acme rota.",
      referents: [{ phrase: "the rota", binding: "the Acme rota" }],
    });
    expect(host.chats).toHaveLength(2);
    const first = inputOf(host.chats[0].prompt);
    const second = inputOf(host.chats[1].prompt);
    expect(first.recent_events.length).toBeGreaterThan(0);
    // Emptied: no surrounding lines; the activity, the board and the line kept.
    expect(second.recent_events ?? []).toHaveLength(0);
    expect(second.session_now).toBe("Planning the Acme rota.");
    expect(second.referents).toHaveLength(1);
    expect(second.candidate_events[0].content).toBe("Alex prefers green tea.");
    expect(out.degraded).toBe(false);
    expect(out.facts).toHaveLength(1);
    expect(out.facts[0].confidence_signal).toBeLessThanOrEqual(CONTEXT_FREE_CONFIDENCE);
    // Its view of the conversation is not trusted.
    expect(out.now).toBeUndefined();
    expect(out.referents).toBeUndefined();
    expect(out.topic_shifted).toBeUndefined();
    expect(out.confidence).toBeUndefined();
  });

  it("stops the provider when a short line is refused even emptied, on a confirmed window", async () => {
    const host = fakeOllama({ window: 8192, reply: () => refuse });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex prefers green tea.")], evidence, null, [], {
      session: newExtractSession(),
    });
    expect(host.chats).toHaveLength(2);
    expect(out.providerStop).toBe(true);
    expect(out.degradedKind).toBe("context-too-small");
    expect(out.degradedDetail).toMatch(/the window it actually gives is smaller/);
  });

  it("counts a refused short line against that line when the window is not known", async () => {
    // /api/ps lists another model: the window is never confirmed.
    const host = fakeOllama({ window: 8192, psName: "other-model:1b", reply: () => refuse });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex prefers green tea.")], evidence, null, [], {
      session: newExtractSession(),
    });
    expect(host.chats).toHaveLength(2);
    expect(out.providerStop).toBeUndefined();
    expect(out.degradedKind).toBe("overflow");
    expect(out.countOnlyWithCleanCall).toBe(true);
  });

  it("writes nothing when the model, read without context, still cannot tell", async () => {
    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.prompt.length > 9000
          ? refuse
          : { content: JSON.stringify({ facts: [{ content: "It is better.", domain: "preferences" }], confidence: 0.2 }) },
    });
    const out = await provider(host.fetch).extractFactsFromEvents([event("It is better.")], evidence, null, [], {
      session: newExtractSession(),
    });
    expect(host.chats).toHaveLength(2);
    expect(out.degraded).toBe(false);
    expect(out.facts).toHaveLength(0);
  });

  it("keeps an emptied repair as modest as a context-free read", async () => {
    const entity = JSON.stringify({
      facts: [{ name: "Alex", type: "person", relationship: "subject_of", subject_of: "subject_of" }],
    });
    const repaired = JSON.stringify({
      facts: [{ content: "Alex prefers green tea.", domain: "preferences", confidence: 0.95 }],
      session_now: "Something else entirely.",
      referents: [{ phrase: "it", binding: "the wrong thing" }],
      topic_shifted: true,
      confidence: 0.9,
    });
    const session = newExtractSession();
    const host = fakeOllama({
      window: 8192,
      reply: (req, n) => {
        if (req.prompt.length > 9000) return refuse;
        return n === 2 ? { content: entity } : { content: repaired };
      },
    });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex prefers green tea.")], evidence, null, [], {
      session,
      now: "Planning the Acme rota.",
      referents: [{ phrase: "the rota", binding: "the Acme rota" }],
    });
    expect(host.chats).toHaveLength(3);
    expect(host.chats[2]!.prompt).toContain("The previous answer listed named things as facts.");
    expect(out.degraded).toBe(false);
    expect(out.facts).toHaveLength(1);
    expect(out.facts[0]!.confidence_signal).toBeLessThanOrEqual(CONTEXT_FREE_CONFIDENCE);
    expect(out.now).toBeUndefined();
    expect(out.referents).toBeUndefined();
    expect(out.topic_shifted).toBeUndefined();
    expect(out.confidence).toBeUndefined();
    expect(session.events?.contextFreeRereads).toBe(1);
  });

  it("writes nothing when an emptied repair still cannot tell", async () => {
    const entity = JSON.stringify({
      facts: [{ name: "Alex", type: "person", relationship: "subject_of", subject_of: "subject_of" }],
    });
    const host = fakeOllama({
      window: 8192,
      reply: (req, n) => {
        if (req.prompt.length > 9000) return refuse;
        return n === 2
          ? { content: entity }
          : { content: JSON.stringify({ facts: [{ content: "It is better.", domain: "preferences" }], confidence: 0.2 }) };
      },
    });
    const out = await provider(host.fetch).extractFactsFromEvents([event("It is better.")], evidence, null, [], {
      session: newExtractSession(),
    });
    expect(host.chats).toHaveLength(3);
    expect(out.degraded).toBe(false);
    expect(out.facts).toHaveLength(0);
    expect(out.confidence).toBeUndefined();
  });

  it("does not resend a line with nothing around it, and an ambiguous count is that line's failure", async () => {
    // Every prompt is reported at W/2 + 2: on a bare line no resend could tell
    // a cut from a whole prompt, so it is never read as evidence about the host.
    const host = fakeOllama({ window: 8192, reply: () => ({ content: '{"facts":[]}', promptTokens: 4098 }) });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex prefers green tea.")], [], null, [], {
      session: newExtractSession(),
    });
    expect(host.chats).toHaveLength(1);
    expect(out.providerStop).toBeUndefined();
    expect(out.degradedKind).toBe("overflow");
  });

  it("never empties a reread's context", async () => {
    const host = fakeOllama({ window: 8192, reply: () => refuse });
    const out = await provider(host.fetch).extractFactsFromEvents([event("Alex prefers green tea.")], evidence, null, [], {
      session: newExtractSession(),
      reminderEvents: [event("Alex said it earlier.", 1), event("Robin agreed.", 2)],
    });
    expect(host.chats.length).toBeGreaterThan(0);
    for (const c of host.chats) expect(inputOf(c.prompt).recent_events.length).toBeGreaterThan(0);
    expect(out.providerStop).toBeUndefined();
  });
});

describe("consolidate with one line that does not fit", () => {
  const park = async (id: string, seq: number, lastKind: string) =>
    db
      .prepare(
        `INSERT INTO extract_quarantine
           (kind, conversation_id, start_sequence, end_sequence, consecutive_runs,
            last_kind, first_failed_at, last_failed_at, quarantined_at)
         VALUES ('client', ?, ?, ?, 2, ?, '2026-12-01', '2026-12-02', '2026-12-03')`,
      )
      .run(id, seq, seq, lastKind);

  it("does not count a line's failure when the run read nothing cleanly", async () => {
    // The host answers the tiny provider check but refuses the real line:
    // the check proves nothing about real lines, so nothing is counted.
    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.candidates.some((c) => c.startsWith("HUGE"))
          ? { status: 400, body: '{"error":"the prompt is longer than the context length available"}' }
          : undefined,
    });
    await line("sess-bbb", "HUGE " + "Alex keeps the Acme rota on paper and prefers green tea. ".repeat(600));
    const result = await consolidate(db, router(host) as never, roomyConfig(), null, extractOnly);
    expect(host.chats.length).toBeGreaterThan(0);
    expect(result.extractStop).toBeUndefined();
    const rows = (await db.prepare(`SELECT consecutive_runs FROM extract_quarantine`).all()) as unknown[];
    expect(rows).toHaveLength(0);
  });

  it("keeps a parked chunk's last re-read when the run read nothing cleanly", async () => {
    const refusing = {
      status: 400,
      body: '{"error":"the prompt is longer than the context length available"}',
    };
    const seqB = await line("sess-bbb", "Alex prefers green tea.");
    await park("sess-bbb", seqB, "auto-retried:other");
    const { setConversationExtractThrough } = await import("../../src/db/extract-watermarks.js");
    await setConversationExtractThrough(db, { kind: "client", id: "sess-bbb" }, seqB);
    // The window is never confirmed and every real line is refused: this
    // could be the host, so the chunk keeps its one more automatic re-read.
    const host = fakeOllama({ window: 8192, psName: "other-model:1b", reply: () => refusing });
    await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(host.chats.length).toBeGreaterThan(0);
    let rows = (await db.prepare(`SELECT last_kind FROM extract_quarantine`).all()) as Array<{ last_kind: string }>;
    expect(rows.map((r) => r.last_kind)).toEqual(["auto-retried:other"]);

    // The same failure in a run that read another chunk cleanly is the line's.
    await line("sess-ccc", "Sam prefers cocoa.");
    const mixed = fakeOllama({
      window: 8192,
      psName: "other-model:1b",
      reply: (req) => (req.candidates.some((c) => c.startsWith("Alex")) ? refusing : undefined),
    });
    await consolidate(db, router(mixed) as never, httpConfig(), null, extractOnly);
    rows = (await db.prepare(`SELECT last_kind FROM extract_quarantine`).all()) as Array<{ last_kind: string }>;
    expect(rows.map((r) => r.last_kind)).toEqual(["fit-retried:overflow"]);
  });

  it("re-reads a chunk an earlier release had already re-read once more, then never again", async () => {
    const seqA = await line("sess-aaa", "Alex prefers green tea.");
    const seqB = await line("sess-bbb", "BAD line the host always rejects.");
    await park("sess-aaa", seqA, "auto-retried:timeout");
    await park("sess-bbb", seqB, "auto-retried:other");
    const { setConversationExtractThrough } = await import("../../src/db/extract-watermarks.js");
    await setConversationExtractThrough(db, { kind: "client", id: "sess-aaa" }, seqA);
    await setConversationExtractThrough(db, { kind: "client", id: "sess-bbb" }, seqB);
    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.candidates.some((c) => c.startsWith("BAD")) ? { status: 400, body: "bad request" } : undefined,
    });
    const first = await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(first.quarantine?.retried).toBe(2);
    expect(first.quarantine?.cleared).toBe(1);
    const left = (await db.prepare(`SELECT last_kind FROM extract_quarantine`).all()) as Array<{ last_kind: string }>;
    // One prefix, replaced not stacked, naming this re-read's own failure.
    expect(left.map((r) => r.last_kind)).toEqual(["fit-retried:other"]);
    const before = host.chats.length;
    await consolidate(db, router(host) as never, httpConfig(), null, extractOnly);
    expect(host.chats.length).toBe(before);
  });
});

// ── extract health across runs ─────────────────────────────────────────────

describe("extract health across consolidate runs", () => {
  const failingOf = async () => (await getStats(db)).extract.failing;

  it("reports a host that keeps failing after two runs, and clears on a clean run", async () => {
    await line("sess-aaa", "Alex prefers green tea.");
    // A 4,096-token window is under the minimum: a provider stop every run.
    const small = fakeOllama({ window: 4096 });
    await consolidate(db, router(small) as never, httpConfig(), null, extractOnly);
    expect(await failingOf()).toBeUndefined();
    await consolidate(db, router(small) as never, httpConfig(), null, extractOnly);
    const f = await failingOf();
    expect(f?.runs).toBe(2);
    expect(f?.kind).toBe("context-too-small");
    expect(f?.detail).toMatch(/8,192/);

    // The host is fixed: one clean run clears it.
    const fixed = fakeOllama({ window: 8192 });
    await consolidate(db, router(fixed) as never, httpConfig(), null, extractOnly);
    expect(fixed.chats.length).toBeGreaterThan(0);
    expect(await sessionFactCount()).toBe(1);
    expect(await failingOf()).toBeUndefined();
  });

  it("re-reading only parked chunks that fail again does not raise the warning", async () => {
    const seq = await line("sess-bbb", "BAD line the host always rejects.");
    await db
      .prepare(
        `INSERT INTO extract_quarantine
           (kind, conversation_id, start_sequence, end_sequence, consecutive_runs,
            last_kind, first_failed_at, last_failed_at, quarantined_at)
         VALUES ('client', 'sess-bbb', ?, ?, 2, 'other', '2026-12-01', '2026-12-02', '2026-12-03')`,
      )
      .run(seq, seq);
    const { setConversationExtractThrough } = await import("../../src/db/extract-watermarks.js");
    await setConversationExtractThrough(db, { kind: "client", id: "sess-bbb" }, seq);
    const host = fakeOllama({
      window: 8192,
      reply: (req) =>
        req.candidates.some((c) => c.startsWith("BAD")) ? { status: 400, body: "bad request" } : undefined,
    });
    // Nothing new waits; each run re-reads the parked chunk, which fails again.
    for (let i = 0; i < 2; i++) {
      await consolidate(db, router(host) as never, httpConfig(), null, extractOnly, { retryQuarantine: true });
    }
    expect(host.chats.length).toBeGreaterThanOrEqual(2);
    expect(await failingOf()).toBeUndefined();
  });

  it("a run with nothing to extract leaves the streak alone", async () => {
    await line("sess-aaa", "Alex prefers green tea.");
    const small = fakeOllama({ window: 4096 });
    await consolidate(db, router(small) as never, httpConfig(), null, extractOnly);
    await consolidate(db, router(small) as never, httpConfig(), null, extractOnly);
    expect((await failingOf())?.runs).toBe(2);
    // Mark everything read without a model: the next run has nothing to try.
    const { setConversationExtractThrough } = await import("../../src/db/extract-watermarks.js");
    const max = (await db.prepare(`SELECT MAX(sequence) AS s FROM session_events`).get()) as { s: number };
    await setConversationExtractThrough(db, { kind: "client", id: "sess-aaa" }, max.s);
    const idle = fakeOllama({ window: 8192 });
    await consolidate(db, router(idle) as never, httpConfig(), null, extractOnly);
    expect(idle.chats).toHaveLength(0);
    expect((await failingOf())?.runs).toBe(2);
  });
});
