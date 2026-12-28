/**
 * OpenAI-compatible HTTP intelligence (Ollama / LM Studio / vLLM / llama.cpp).
 *
 * Chat completions + JSON mode. Not Ollama's native generate API, and not the
 * embedding provider — those fail differently.
 */

import { displayUrl, requestUrl, withoutCredentials } from "../redact-url.js";
import { envValue, LOG_PREFIX } from "../identity.js";
import {
  HTTP_DEFAULT_BASE_URL,
  HTTP_EXTRACT_MIN_WINDOW,
  HTTP_ANSWER_CAP_TOKENS,
  HTTP_DEFAULT_TIMEOUT_MS,
  HTTP_WELL_KNOWN_BASE_URLS,
  httpAnswerReserve,
  type DomainDef,
  type HttpProviderConfig,
} from "../types/config.js";
import {
  newExtractEventCounts,
  newExtractSession,
  type ExtractCutCounts,
  type ExtractDegradedKind,
  type ExtractEventCounts,
  type ExtractExtras,
  type ExtractSession,
  type ExtractWindowSource,
  type ExtractedEntity,
  type ExtractedFact,
  type ExtractionOutcome,
  type IntelligenceProvider,
  type Referent,
} from "./types.js";
import type { Fact, SessionEvent } from "../types/data.js";
import { SUBJECT_OF } from "../db/entities.js";
import {
  ENTITY_REQUIRED_KEYS,
  ENTITY_SHAPE_INSTRUCTION,
  entityListsById,
  entityRowIds,
  usableEntities,
} from "./entity-shape.js";
import {
  EXTRACT_REREAD_CONFIDENCE,
  EXTRACT_START_CHARS_PER_TOKEN,
  FACT_ITEM_REPAIR,
  SUBJECT_MARKING_CONTRACT,
  REFERENT_CAP,
  buildExtractPrompt,
  fitExtractPrompt,
  parseExtractedIso,
  type ExtractPromptParts,
} from "./extract-prompt.js";
import { domainRoutingInstruction } from "../schemas/domains.js";
import {
  REPLY_SENTENCE,
  classificationsById,
  knownDomainNames,
  reconcileDecisionOf,
  supersessionVerdict,
  usableSummary,
} from "./stage-shapes.js";
import { addOptional, currentRunMeter, noteRulesFallback } from "./usage.js";
import { createHeuristicProvider } from "./heuristic.js";
import {
  SUPERSESSION_CONTEXT_INSTRUCTION,
  buildSupersessionCandidate,
  noteSupersessionAnswer,
  supersessionCandidates,
  supersessionPayload,
} from "./supersession.js";
import { ConsolidateAbortError } from "./abort.js";

export function httpModelOf(config: HttpProviderConfig | undefined): string | null {
  const model = config?.model?.trim();
  return model ? model : null;
}

export function httpBaseUrlOf(config: HttpProviderConfig | undefined): string {
  const raw = config?.base_url?.trim() || HTTP_DEFAULT_BASE_URL;
  // Credentials are not supported in a model-host URL: dropped here, once.
  return requestUrl(raw).replace(/\/+$/, "");
}

/** True when the store asked for HTTP, even if the model is not pinned yet. */
export function httpIsOptedIn(config: {
  http?: HttpProviderConfig;
  provider?: string;
}): boolean {
  if (httpModelOf(config.http) != null) return true;
  if (config.http?.base_url?.trim()) return true;
  return config.provider === "http";
}

export const HTTP_PROBE_TIMEOUT_MS = 800;

export function isEmbedOnlyModel(id: string): boolean {
  return /embed/i.test(id);
}

export function partitionHttpModels(ids: string[]): {
  chat: string[];
  embed: string[];
} {
  const chat: string[] = [];
  const embed: string[] = [];
  for (const id of ids) {
    if (isEmbedOnlyModel(id)) embed.push(id);
    else chat.push(id);
  }
  return { chat, embed };
}

function parseModelsList(text: string): string[] {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return [];
  }
  if (!body || typeof body !== "object") return [];
  const rec = body as Record<string, unknown>;
  const fromData = Array.isArray(rec.data)
    ? rec.data
        .map((row) =>
          row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string"
            ? (row as { id: string }).id
            : "",
        )
        .filter(Boolean)
    : [];
  if (fromData.length > 0) return fromData;
  const models = rec.models;
  if (!Array.isArray(models)) return [];
  return models
    .map((row) => {
      if (typeof row === "string") return row;
      if (row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string") {
        return (row as { id: string }).id;
      }
      if (row && typeof row === "object" && typeof (row as { name?: unknown }).name === "string") {
        return (row as { name: string }).name;
      }
      return "";
    })
    .filter(Boolean);
}

export async function probeHttpModels(
  baseUrl: string,
  fetchImpl: HttpFetcher = fetch,
  timeoutMs = HTTP_PROBE_TIMEOUT_MS,
  /** A stop: a probe it cuts throws ConsolidateAbortError, never "host down". */
  abort?: AbortSignal,
): Promise<{ ok: boolean; baseUrl: string; ids: string[] }> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: abort ? AbortSignal.any([timeout, abort]) : timeout,
    });
    if (!res.ok) return { ok: false, baseUrl, ids: [] };
    const ids = parseModelsList(await res.text());
    return { ok: true, baseUrl, ids };
  } catch {
    if (abort?.aborted) throw new ConsolidateAbortError();
    return { ok: false, baseUrl, ids: [] };
  }
}

export function wellKnownHttpUrlHint(): string {
  return HTTP_WELL_KNOWN_BASE_URLS.map((row) => `${row.host} ${row.base_url}`).join(
    "; ",
  );
}

export function httpExtractFailHint(baseUrl: string): string {
  return (
    `Nothing usable at ${displayUrl(baseUrl)}. OpenAI-compat chat is POST /v1/chat/completions; ` +
    `typical roots: ${wellKnownHttpUrlHint()}. A running host lists names at GET {base}/models ` +
    `(chat models, not nomic-embed-text). Set intelligence.http.base_url and ` +
    `intelligence.http.model in this store's config.json.`
  );
}

export function formatHttpModelHint(opts: {
  baseUrl: string;
  chat: string[];
  embed: string[];
}): string {
  const embedNote =
    opts.embed.length > 0 ? ` Embed-only (not extract): ${opts.embed.join(", ")}.` : "";
  if (opts.chat.length === 0) {
    return (
      `Host at ${displayUrl(opts.baseUrl)} answered but listed no chat model.${embedNote} ` +
      `Set intelligence.http.model to a chat model.`
    );
  }
  if (opts.chat.length === 1) {
    return (
      `Using ${opts.chat[0]} at ${displayUrl(opts.baseUrl)} for this run. Pin ` +
      `intelligence.http.model in config.json so the next run does not guess.`
    );
  }
  return (
    `Host at ${displayUrl(opts.baseUrl)} lists chat models: ${opts.chat.join(", ")}.` +
    `${embedNote} Set intelligence.http.model to one of those.`
  );
}

export interface ResolvedHttpTarget {
  ok: boolean;
  baseUrl: string;
  model: string | null;
  hint: string;
}

export async function resolveHttpChatTarget(opts: {
  preferredBaseUrl: string;
  fetchImpl?: HttpFetcher;
}): Promise<ResolvedHttpTarget> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const preferred = opts.preferredBaseUrl.replace(/\/+$/, "");
  const primary = await probeHttpModels(preferred, fetchImpl);
  if (primary.ok) {
    const parts = partitionHttpModels(primary.ids);
    if (parts.chat.length === 1) {
      return {
        ok: true,
        baseUrl: preferred,
        model: parts.chat[0]!,
        hint: formatHttpModelHint({ baseUrl: preferred, ...parts }),
      };
    }
    return {
      ok: false,
      baseUrl: preferred,
      model: null,
      hint: formatHttpModelHint({ baseUrl: preferred, ...parts }),
    };
  }
  const others = HTTP_WELL_KNOWN_BASE_URLS.map((row) => row.base_url).filter(
    (url) => url !== preferred,
  );
  const probed = await Promise.all(
    others.map((url) => probeHttpModels(url, fetchImpl)),
  );
  const hit = probed.find((row) => row.ok);
  if (hit) {
    const parts = partitionHttpModels(hit.ids);
    if (parts.chat.length === 1) {
      return {
        ok: true,
        baseUrl: hit.baseUrl,
        model: parts.chat[0]!,
        hint: formatHttpModelHint({ baseUrl: hit.baseUrl, ...parts }),
      };
    }
    return {
      ok: false,
      baseUrl: hit.baseUrl,
      model: null,
      hint: formatHttpModelHint({ baseUrl: hit.baseUrl, ...parts }),
    };
  }
  return {
    ok: false,
    baseUrl: preferred,
    model: null,
    hint: httpExtractFailHint(preferred),
  };
}

export interface HttpChatResult {
  json: unknown;
  input_tokens?: number;
  output_tokens?: number;
  elapsed_ms: number;
}

export type HttpFetcher = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface HttpProviderOpts {
  baseUrl?: string;
  model: string;
  timeoutMs?: number;
  fetch?: HttpFetcher;
  abort?: AbortSignal;
  /** Pause before a retry. Injected by tests; real time otherwise. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Characters per token for sizing a prompt: pessimistic at first, then 0.9 of
 * the smallest ratio this run saw on whole calls under a confirmed window.
 * Sizing only; never used to decide whether a prompt was cut.
 */
/** Pessimistic characters per token. The floor a dead host is judged against. */
export const EXTRACT_CHARS_PER_TOKEN_FLOOR = 1.5;
/** The most characters per token the sizer will assume after a whole read. */
export const EXTRACT_CHARS_PER_TOKEN_CEILING = 6;

export function charsPerTokenOf(session: ExtractSession): number {
  if (session.ratioMin == null) return EXTRACT_START_CHARS_PER_TOKEN;
  return Math.min(
    EXTRACT_CHARS_PER_TOKEN_CEILING,
    Math.max(EXTRACT_CHARS_PER_TOKEN_FLOOR, 0.9 * session.ratioMin),
  );
}

/**
 * True when `chars` exceeds the fit budget at the pessimistic floor.
 * The budget is the same one `fitExtractPrompt` is given: nine tenths of the
 * window, minus the answer cap.
 */
export function overPessimisticBudget(chars: number, window: number, maxTokens: number): boolean {
  return Math.ceil(chars / EXTRACT_CHARS_PER_TOKEN_FLOOR) > Math.floor(window * 0.9) - maxTokens;
}

/**
 * True when this call's fitted prompt is over the pessimistic floor and some
 * left prefix the walker will send, fitted again from these same parts, is
 * under it. The prefixes are `ceil(n/2)`, then ceil of that, down to one line.
 * A preflight overflow (the prompt does not fit even at the floors) is not
 * recoverable this way: the caller already splits those before a call.
 */
export function promptRecoverableBySplit(
  given: ExtractPromptParts,
  window: number,
  maxTokens: number,
  charsPerToken: number,
): boolean {
  if (given.candidates.length <= 1) return false;
  const budget = Math.floor(window * 0.9) - maxTokens;
  const fitted = fitExtractPrompt(given, budget, charsPerToken);
  if (!fitted.fits) return false;
  if (!overPessimisticBudget(buildExtractPrompt(fitted.parts).length, window, maxTokens)) return false;
  let width = given.candidates.length;
  while (width > 1) {
    width = Math.ceil(width / 2);
    const prefix = fitExtractPrompt(
      { ...given, candidates: given.candidates.slice(0, width) },
      budget,
      charsPerToken,
    );
    if (
      prefix.fits &&
      !overPessimisticBudget(buildExtractPrompt(prefix.parts).length, window, maxTokens)
    ) {
      return true;
    }
    if (width === 1) break;
  }
  return false;
}

/** Window probes per run before the run carries on without one. */
export const WINDOW_PROBE_TRIES = 3;

/** Pause before retrying a host that timed out, reset, or refused (ms). */
export const HTTP_RETRY_PAUSE_MS = 2000;

/**
 * Facts per classify or entities call to a local host. The call must finish
 * inside the HTTP timeout, and its time follows the answer: one row per fact,
 * each echoing the fact's id. Measured on a consumer GPU with the recommended
 * model, 10 facts took 8.8 s to classify and 16.5 s for entities; 40 took 41 s
 * and 99 s. So 10 leaves a host several times slower room inside the default
 * timeout, where one call carrying a whole backlog did not fit at all.
 */
export const HTTP_FACT_STAGE_BATCH = 10;

/**
 * Calls in a row, in one classify or entities stage, that time out or find
 * the host not answering before the rest of the stage goes to the built-in
 * rules. Matches extract, which stops a host after it fails twice.
 */
export const HTTP_FACT_STAGE_STRIKES = 2;

/** A real pause; a stop clears its timer, so a stopped pause never holds the process open. */
export const realSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const onAbort = (): void => clearTimeout(timer);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Wait `ms` with `sleep`, or stop at once when `abort` fires: a server that is
 * stopping must not sit out a retry pause (an MCP client kills a server it has
 * asked to stop within about two seconds). The one definition of a pause a
 * stop cuts short; every retry pause here goes through it.
 */
export function pauseUnlessStopped(
  /** Given the stop too, so a real timer is cleared (an injected one may ignore it). */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
  ms: number,
  abort?: AbortSignal,
): Promise<void> {
  if (!abort) return sleep(ms);
  if (abort.aborted) return Promise.reject(new ConsolidateAbortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(new ConsolidateAbortError());
    abort.addEventListener("abort", onAbort, { once: true });
    sleep(ms, abort).then(
      () => {
        abort.removeEventListener("abort", onAbort);
        resolve();
      },
      (err: unknown) => {
        abort.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function parseHttpUsage(body: Record<string, unknown>): {
  input_tokens?: number;
  output_tokens?: number;
} {
  const usage = body.usage;
  if (!usage || typeof usage !== "object") return {};
  const u = usage as Record<string, unknown>;
  const input = addOptional(
    asFiniteNumber(u.prompt_tokens),
    asFiniteNumber(u.input_tokens),
  );
  const output = addOptional(
    asFiniteNumber(u.completion_tokens),
    asFiniteNumber(u.output_tokens),
  );
  return {
    ...(input != null ? { input_tokens: input } : {}),
    ...(output != null ? { output_tokens: output } : {}),
  };
}

/** One stage call (classify, entities, reconcile, supersede, summarise) as its caller sees it. */
type StageCall =
  | { ok: true; json: unknown }
  | { ok: false; kind: "timeout" | "network" | "other"; message: string };

/** One chat call, classified. Nothing here decides what a failure means for a run. */
export type HttpCallOutcome =
  | {
      kind: "ok";
      content: string | undefined;
      finishReason?: string;
      input_tokens?: number;
      output_tokens?: number;
      elapsed_ms: number;
    }
  | { kind: "http-error"; status: number; body: string; elapsed_ms: number }
  | { kind: "network"; message: string; elapsed_ms: number }
  | { kind: "timeout"; elapsed_ms: number }
  | { kind: "aborted"; elapsed_ms: number }
  | { kind: "bad-envelope"; elapsed_ms: number };

/** The host's error text, shortened to one line for a log. Never prompt content. */
export function bodySnippet(body: string, max = 300): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * After a network error: pause, then ask the host for its model list. true =
 * worth one more try (a host restart or model reload answers again within the
 * pause); false = this host is not answering. Every network error gets the
 * same check: Node's fetch words a refused, unresolved and reset connection
 * alike ("fetch failed"), so they cannot be told apart reliably. The one
 * definition of "not answering after a network error", for extract and for
 * the classify and entities stages.
 */
export async function hostAnswersAgain(
  baseUrl: string,
  fetchImpl: HttpFetcher,
  sleep: (ms: number) => Promise<void>,
  /** A stop cuts the pause and the probe short (ConsolidateAbortError). */
  abort?: AbortSignal,
): Promise<boolean> {
  await pauseUnlessStopped(sleep, HTTP_RETRY_PAUSE_MS, abort);
  return (await probeHttpModels(baseUrl, fetchImpl, HTTP_PROBE_TIMEOUT_MS, abort)).ok;
}

export async function httpChatCall(opts: {
  baseUrl: string;
  model: string;
  prompt: string;
  timeoutMs: number;
  fetchImpl: HttpFetcher;
  abort?: AbortSignal;
  maxTokens?: number;
  /** Sent only on the one retry of an answer that looped. */
  frequencyPenalty?: number;
}): Promise<HttpCallOutcome> {
  const started = Date.now();
  const url = `${opts.baseUrl}/chat/completions`;
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal =
    opts.abort && typeof AbortSignal.any === "function"
      ? AbortSignal.any([timeout, opts.abort])
      : timeout;
  let response: { ok: boolean; status: number; text(): Promise<string> };
  try {
    response = await opts.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: opts.model,
        temperature: 0,
        response_format: { type: "json_object" },
        ...(opts.maxTokens != null ? { max_tokens: opts.maxTokens } : {}),
        ...(opts.frequencyPenalty != null ? { frequency_penalty: opts.frequencyPenalty } : {}),
        messages: [{ role: "user", content: opts.prompt }],
      }),
      signal,
    });
  } catch (err) {
    const elapsed_ms = Date.now() - started;
    if (opts.abort?.aborted) return { kind: "aborted", elapsed_ms };
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") return { kind: "timeout", elapsed_ms };
    const cause = err instanceof Error ? (err as Error & { cause?: { code?: string } }).cause : undefined;
    // A runtime's message can quote the request URL, credentials and all.
    const message = withoutCredentials(
      `${err instanceof Error ? err.message : String(err)}${cause?.code ? ` (${cause.code})` : ""}`,
      [url, opts.baseUrl],
    );
    return { kind: "network", message, elapsed_ms };
  }
  const elapsed_ms = Date.now() - started;
  const text = await response.text();
  if (!response.ok) return { kind: "http-error", status: response.status, body: text, elapsed_ms };
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { kind: "bad-envelope", elapsed_ms };
  }
  const choices = body.choices;
  const first =
    Array.isArray(choices) && choices[0] && typeof choices[0] === "object"
      ? (choices[0] as { message?: { content?: unknown }; finish_reason?: unknown })
      : undefined;
  const content = first?.message?.content;
  return {
    kind: "ok",
    content: typeof content === "string" ? content : undefined,
    ...(typeof first?.finish_reason === "string" ? { finishReason: first.finish_reason } : {}),
    elapsed_ms,
    ...parseHttpUsage(body),
  };
}

export async function httpChatJson(
  opts: {
    baseUrl: string;
    model: string;
    prompt: string;
    timeoutMs: number;
    fetchImpl: HttpFetcher;
    abort?: AbortSignal;
  },
): Promise<HttpChatResult> {
  const out = await httpChatCall(opts);
  const elapsed_ms = out.elapsed_ms;
  // Every error carries the call's outcome kind, so a caller can tell a
  // timeout or a network error from a host that answered with something unusable.
  switch (out.kind) {
    case "aborted":
      throw Object.assign(new Error("http aborted"), { elapsed_ms, aborted: true, kind: out.kind });
    case "timeout":
      throw Object.assign(new Error("http timeout"), { elapsed_ms, kind: out.kind });
    case "network":
      throw Object.assign(new Error(out.message), { elapsed_ms, kind: out.kind });
    case "http-error":
      throw Object.assign(new Error(`http ${out.status}: ${bodySnippet(out.body)}`), {
        elapsed_ms,
        kind: out.kind,
      });
    case "bad-envelope":
      throw Object.assign(new Error("http non-json envelope"), { elapsed_ms, kind: out.kind });
    case "ok":
      break;
  }
  if (typeof out.content !== "string") {
    throw Object.assign(new Error("http empty content"), { elapsed_ms, kind: "bad-content" });
  }
  let json: unknown;
  try {
    json = JSON.parse(out.content);
  } catch {
    throw Object.assign(new Error("http non-json content"), { elapsed_ms, kind: "bad-content" });
  }
  return {
    json,
    elapsed_ms,
    ...(out.input_tokens != null ? { input_tokens: out.input_tokens } : {}),
    ...(out.output_tokens != null ? { output_tokens: out.output_tokens } : {}),
  };
}

/**
 * What each host says when a prompt does not fit its window (lower case).
 * Ollama (models with a projector), llama.cpp, vLLM (prompt or completion),
 * LM Studio.
 */
const OVERFLOW_PHRASES = [
  "longer than the context length",
  "exceed_context_size_error",
  "exceeds the available context size",
  "input is too large",
  "maximum context length",
  "context length of only",
];

export type HttpFailureClass =
  | "overflow"
  | "unreachable"
  | "max-tokens"
  | "transient"
  | "other";

/** Classify a non-2xx answer from its status and the host's own error text. */
export function classifyHttpFailure(status: number, body: string): HttpFailureClass {
  const text = body.toLowerCase();
  if (OVERFLOW_PHRASES.some((p) => text.includes(p))) return "overflow";
  // A host whose wording is not listed above: a refusal about the context and
  // its tokens is still a size failure, never a reason to park the chunk.
  if ((status === 400 || status === 413) && /context/.test(text) && /token|length/.test(text)) {
    return "overflow";
  }
  if (
    status === 404 ||
    (status >= 400 && status < 500 && /not found|does not support chat/.test(text))
  ) {
    return "unreachable";
  }
  if (status >= 400 && status < 500 && /max_tokens|max_completion_tokens/.test(text)) {
    return "max-tokens";
  }
  if (status >= 500) return "transient";
  return "other";
}

/** A window a host named in its overflow error (llama.cpp, vLLM), else null. */
export function windowFromBody(body: string): number | null {
  const patterns = [
    /"n_ctx"\s*:\s*(\d+)/,
    /available context size \((\d+) tokens\)/i,
    /maximum context length is (\d+) tokens/i,
    /context length of only (\d+)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(body);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

/**
 * Did the host read the whole prompt? Judged only from what the host itself
 * reported, never from an estimate of tokens: one store's lines run from about
 * 1.8 to 4.7 characters per token, so an estimate-based check discards good
 * prompts.
 *
 * - `length`: the prompt arrived whole but the answer stopped at max_tokens
 *   (checked last, so a cut is never mistaken for a long answer).
 * - `no-usage`: the host did not say how many tokens it read; unverifiable.
 * - `cut`: far fewer tokens than any text produces (no text runs above six
 *   characters per token), or prompt plus answer reached a known window.
 * - `half-window`: a known window, and the count sits just above half of it
 *   with more than half the window's worth sent. Ollama cuts an over-long
 *   prompt to exactly half its window plus a few kept tokens and answers 200.
 */
export type PromptCheck = "whole" | "length" | "no-usage" | "cut" | "half-window";

export function checkPromptWhole(opts: {
  chars: number;
  promptTokens?: number;
  completionTokens?: number;
  window: number | null;
  finishReason?: string;
}): PromptCheck {
  // The cut checks come first: a host that cut the prompt can also let the
  // confused model run to the answer cap, and that is a cut, not a long answer.
  const p = opts.promptTokens;
  if (p == null || p <= 0) return "no-usage";
  if (p < opts.chars / 6) return "cut";
  if (opts.window != null) {
    if (p + (opts.completionTokens ?? 0) >= opts.window) return "cut";
    const half = opts.window / 2;
    if (p >= half && p <= half + 64 && opts.chars > half) return "half-window";
  }
  if (opts.finishReason === "length") return "length";
  return "whole";
}

/** The host root for non-OpenAI routes: one trailing /v1 removed, any proxy prefix kept. */
export function hostRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

export function ollamaModelKey(name: string): string {
  const n = name.trim().toLowerCase();
  return n.includes(":") ? n : `${n}:latest`;
}

/** One loaded copy of a model, as GET /api/ps reports it (null: field absent). */
export interface OllamaLoadedRow {
  /** The window this copy was loaded with — never the training maximum. */
  window: number | null;
  /** Bytes the loaded model takes in all. */
  size: number | null;
  /** Bytes of it on the GPU; below `size` means part runs on the CPU. */
  sizeVram: number | null;
}

/** One row of GET /api/ps with the name the host gave it. */
export interface OllamaRunningRow extends OllamaLoadedRow {
  name: string;
}

/** The rows of an /api/ps body with every name each row carries; null when not an /api/ps answer. */
function psRows(text: string): Array<OllamaLoadedRow & { names: string[] }> | null {
  let body: { models?: unknown };
  try {
    body = JSON.parse(text) as { models?: unknown };
  } catch {
    return null;
  }
  if (body == null || typeof body !== "object" || !Array.isArray(body.models)) return null;
  const positive = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
  const out: Array<OllamaLoadedRow & { names: string[] }> = [];
  for (const row of body.models as Array<Record<string, unknown>>) {
    if (row == null || typeof row !== "object") continue;
    const names = [row.name, row.model].filter(
      (v): v is string => typeof v === "string" && v.trim() !== "",
    );
    const vram = row.size_vram;
    out.push({
      names,
      window: positive(row.context_length),
      size: positive(row.size),
      sizeVram: typeof vram === "number" && Number.isFinite(vram) && vram >= 0 ? vram : null,
    });
  }
  return out;
}

/**
 * The rows of a GET /api/ps body for one model, or null when the body is not
 * an /api/ps answer. One definition: the extract window probe, the init model
 * check and doctor all read /api/ps through this or `parseOllamaPsAll`.
 */
export function parseOllamaPs(text: string, model: string): OllamaLoadedRow[] | null {
  const rows = psRows(text);
  if (rows == null) return null;
  const want = ollamaModelKey(model);
  return rows
    .filter((r) => r.names.some((n) => ollamaModelKey(n) === want))
    .map(({ window, size, sizeVram }) => ({ window, size, sizeVram }));
}

/** Every loaded model in a GET /api/ps body (doctor), or null when not an /api/ps answer. */
export function parseOllamaPsAll(text: string): OllamaRunningRow[] | null {
  const rows = psRows(text);
  if (rows == null) return null;
  return rows
    .filter((r) => r.names.length > 0)
    .map(({ names, window, size, sizeVram }) => ({ name: names[0]!, window, size, sizeVram }));
}

/**
 * What `ollama ps` prints in its PROCESSOR column for one loaded model:
 * `100% GPU`, `100% CPU`, or `48%/52% CPU/GPU`. Null when the host did not
 * report the sizes (or they do not add up).
 */
export function ollamaProcessor(row: Pick<OllamaLoadedRow, "size" | "sizeVram">): string | null {
  if (row.size == null || row.sizeVram == null) return null;
  if (row.sizeVram === 0) return "100% CPU";
  if (row.sizeVram === row.size) return "100% GPU";
  if (row.sizeVram > row.size) return null;
  const cpu = Math.round(((row.size - row.sizeVram) / row.size) * 100);
  return `${cpu}%/${100 - cpu}% CPU/GPU`;
}

/**
 * The window Ollama has loaded this model with (GET /api/ps), or null when the
 * host is not Ollama, the model is not loaded, or the answer has no field.
 * Never the model's training maximum.
 */
export async function probeOllamaWindow(
  baseUrl: string,
  model: string,
  fetchImpl: HttpFetcher = fetch,
  timeoutMs = HTTP_PROBE_TIMEOUT_MS,
): Promise<number | null> {
  try {
    const res = await fetchImpl(`${hostRoot(baseUrl)}/api/ps`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    let found: number | null = null;
    for (const row of parseOllamaPs(await res.text(), model) ?? []) {
      if (row.window != null) found = found == null ? row.window : Math.min(found, row.window);
    }
    return found;
  } catch {
    return null;
  }
}

/** Per-event extract lines on stderr (otherwise one summary per run). */
export function extractDebugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = envValue("DEBUG", env)?.toLowerCase();
  return v !== undefined && v !== "0" && v !== "false" && v !== "no";
}

/** How a cut prompt was detected (see `checkPromptWhole`). */
export function cutRule(chars: number, promptTokens: number | undefined): "prompt" | "answer" {
  // R1: far fewer tokens read than the prompt holds. Otherwise prompt plus
  // answer reached the window: the answer ran into it.
  return promptTokens != null && promptTokens > 0 && promptTokens < chars / 6 ? "prompt" : "answer";
}

export function countCut(cuts: ExtractCutCounts, rule: keyof ExtractCutCounts): void {
  cuts[rule] += 1;
}

export function totalCuts(cuts: ExtractCutCounts): number {
  return cuts.prompt + cuts.answer + cuts.shift + cuts.half;
}

export const WINDOW_SOURCE_WORDS: Record<ExtractWindowSource, string> = {
  "host-provisional": "listed by the host before the first call",
  "host-confirmed": "reported by the host after a call",
  refusal: "named by the host when it refused a prompt",
};

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * Once per HTTP run: a short first line (the window and where it came from),
 * then one line for each part that has something to say: what had to be
 * fitted, prompts the host cut, lines read again, other problems. Empty when
 * the run made no HTTP extract call.
 */
export function extractRunLines(r: {
  model: string;
  calls: number;
  window: number | null;
  windowSource?: ExtractWindowSource;
  probes: number;
  splits: number;
  events: ExtractEventCounts;
  /** What the read scope left out of prompts this run (`extraction.read`). */
  read?: { shortened: number; repeats: number };
}): string[] {
  if (r.calls === 0) return [];
  const lines: string[] = [];
  lines.push(
    r.window != null && r.windowSource
      ? `${r.model}: window ${formatTokens(r.window)} tokens (${WINDOW_SOURCE_WORDS[r.windowSource]}).`
      : `${r.model}: window unknown (the host did not say).`,
  );
  // Its own part, so the first line stays short whatever the window.
  if (r.probes > 1) lines.push(`Window checked ${r.probes} times.`);
  const e = r.events;
  const cuts = totalCuts(e.cuts);
  if (r.splits > 0) {
    lines.push(`${plural(r.splits, "chunk was", "chunks were")} read in smaller parts because the prompt was too long.`);
  }
  if (cuts > 0) {
    const why = [
      e.cuts.answer > 0 ? `${e.cuts.answer} ran into the window` : "",
      e.cuts.prompt > 0 ? `${e.cuts.prompt} had their prompt cut by the host` : "",
      e.cuts.half > 0 ? `${e.cuts.half} got only half the window from the host` : "",
      e.cuts.shift > 0 ? `${e.cuts.shift} ${e.cuts.shift === 1 ? "was" : "were"} stopped early by the host` : "",
    ].filter(Boolean);
    lines.push(
      (cuts === 1
        ? "1 answer was not used and its chunk was read again (split or with less context): "
        : `${cuts} answers were not used and their chunks were read again (split or with less context): `) +
        `${why.join(", ")}.`,
    );
  }
  const reread = [
    e.penaltyRereads > 0
      ? `${plural(e.penaltyRereads, "line", "lines")} with a repetition penalty after the answer looped`
      : "",
    e.contextFreeRereads > 0
      ? `${plural(e.contextFreeRereads, "line", "lines")} without the surrounding conversation`
      : "",
  ].filter(Boolean);
  if (reread.length > 0) lines.push(`Read again: ${reread.join("; ")}.`);
  const problems = [
    e.malformedDropped > 0 ? `${plural(e.malformedDropped, "malformed item", "malformed items")} dropped` : "",
    e.notJson > 0 ? `${plural(e.notJson, "answer", "answers")} not JSON` : "",
    e.wrongFormat > 0 ? `${plural(e.wrongFormat, "answer", "answers")} not in the extract format` : "",
    e.timeouts > 0 ? `${plural(e.timeouts, "call", "calls")} with no answer in time` : "",
    e.hostErrors > 0 ? `${plural(e.hostErrors, "host error", "host errors")}` : "",
  ].filter(Boolean);
  if (problems.length > 0) lines.push(`Also: ${problems.join("; ")}.`);
  if (r.read && (r.read.shortened > 0 || r.read.repeats > 0)) {
    lines.push(
      `Read: ${plural(r.read.shortened, "tool line", "tool lines")} shortened, ` +
        `${plural(r.read.repeats, "repeated output", "repeated outputs")} skipped.`,
    );
  }
  // Only when there were events a debug run would print one by one.
  if (!extractDebugEnabled() && (cuts > 0 || reread.length > 0 || problems.length > 0)) {
    lines.push("Set FACTHOUSE_DEBUG=1 to see each one as it happens.");
  }
  return lines;
}

/**
 * The run lines for a terminal: the first as it is, the rest indented under
 * it, each wrapped below the terminal's width (a line that reaches the last
 * column wraps badly on some terminals). No width (piped): not wrapped.
 */
export function wrapRunLines(lines: string[], columns: number | undefined, prefixWidth = 12): string[] {
  const out: string[] = [];
  lines.forEach((line, i) => {
    const indent = i === 0 ? "" : "  ";
    const max = columns && columns > 0 ? Math.max(30, columns - 1 - prefixWidth) : Infinity;
    if (indent.length + line.length <= max) {
      out.push(indent + line);
      return;
    }
    // Whole clauses (split after ", ", "; ", ": ") are packed onto lines, so a
    // count never sits on one line and its clause on the next.
    const cont = `${indent}  `;
    let current = indent;
    const flush = () => {
      if (current.trim() !== "") out.push(current.trimEnd());
      current = cont;
    };
    const fits = (text: string) => text.trimEnd().length <= max;
    for (const clause of line.split(/(?<=, |; |: )/)) {
      if (fits(current + clause)) {
        current += clause;
        continue;
      }
      if (current.trim() !== "") flush();
      if (fits(current + clause)) {
        current += clause;
        continue;
      }
      // A clause longer than a line: word-wrap it, a number kept with the word after it.
      for (const unit of wrapUnits(clause.trimEnd())) {
        const next = current.trim() === "" ? `${current}${unit}` : `${current.trimEnd()} ${unit}`;
        if (next.length > max && current.trim() !== "") {
          flush();
          current = `${cont}${unit}`;
        } else {
          current = next;
        }
      }
      if (clause.endsWith(" ")) current += " ";
    }
    if (current.trim() !== "") out.push(current.trimEnd());
  });
  return out;
}

/** Words of a clause, a numeric word joined to the word after it ("2 got"). */
function wrapUnits(clause: string): string[] {
  const words = clause.split(" ").filter((w) => w.length > 0);
  const units: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (/^\d[\d,.]*%?$/.test(word) && i + 1 < words.length) {
      units.push(`${word} ${words[i + 1]}`);
      i++;
    } else {
      units.push(word);
    }
  }
  return units;
}

const formatTokens = (n: number): string => n.toLocaleString("en-GB");

/** The sentence for a window known to be below the minimum. */
export function contextTooSmallLine(model: string, window: number): string {
  return (
    `${model} serves a ${formatTokens(window)}-token window; extract needs at least ` +
    `${formatTokens(HTTP_EXTRACT_MIN_WINDOW)}. Raise the context length on the host ` +
    "(Ollama: the app's Context length setting, or OLLAMA_CONTEXT_LENGTH for the server)."
  );
}

/** The most confidence a fact read without its surrounding context carries (below the default). */
export const CONTEXT_FREE_CONFIDENCE = 0.5;

/** The host refused even a small, context-free prompt: its real window is smaller than it says. */
export function effectiveWindowLine(model: string, window: number): string {
  return (
    `${model} refused or cut one line even without its surrounding context, though the host reports a ` +
    `${formatTokens(window)}-token window: the window it actually gives is smaller. Raise the ` +
    "context length on the host (Ollama: the app's Context length setting, or OLLAMA_CONTEXT_LENGTH for the server)."
  );
}

/** The sentence for one line that does not fit with its context (a chunk failure). */
export function oneLineTooLongLine(model: string): string {
  return `One line is too long for ${model}'s context window with its surrounding context.`;
}

/**
 * The penalty sent on the one retry of an answer that looped. On one local
 * host with synthetic data, 0.6 rescued 4 of 6 replayed loops; 1.0 reworded
 * the facts and 1.5 broke the format.
 */
export const ANSWER_LOOP_PENALTY = 0.6;

/** The most confidence a fact read under the loop penalty carries (below the default). */
export const PENALISED_CONFIDENCE = 0.5;

/** One extract answer item, as the rest of the pipeline reads it. */
interface FactItem {
  content: string;
  domain?: string;
  subdomain?: string | null;
  confidence?: number;
  importance?: number;
  capture_context?: string | null;
  valid_from?: unknown;
  valid_until?: unknown;
  /** Already checked by `usableEntities` (entity-shape.ts). */
  entities?: ExtractedEntity[];
}

/**
 * The usable items of an extract answer. A plain string is a fact's content;
 * an object needs a string `content`. Optional fields of the wrong type are
 * dropped rather than failing the item (the classify stage assigns a domain
 * when the model gave none). Never throws.
 */
export function normaliseFactItems(facts: unknown[]): { items: FactItem[]; dropped: number } {
  const items: FactItem[] = [];
  let dropped = 0;
  for (const raw of facts) {
    if (typeof raw === "string") {
      if (raw.trim()) items.push({ content: raw });
      else dropped += 1;
      continue;
    }
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof (raw as { content?: unknown }).content !== "string" ||
      !((raw as { content: string }).content.trim())
    ) {
      dropped += 1;
      continue;
    }
    const f = raw as Record<string, unknown>;
    const item: FactItem = { content: f.content as string };
    if (typeof f.domain === "string") item.domain = f.domain;
    if (typeof f.subdomain === "string") item.subdomain = f.subdomain;
    if (typeof f.confidence === "number") item.confidence = f.confidence;
    if (typeof f.importance === "number") item.importance = f.importance;
    if (typeof f.capture_context === "string") item.capture_context = f.capture_context;
    if (f.valid_from != null) item.valid_from = f.valid_from;
    if (f.valid_until != null) item.valid_until = f.valid_until;
    if (f.entities !== undefined) {
      // The one rule for a usable entity. A value that is not a list counts as
      // one skipped entity and leaves `entities` unset: the fact is stored with
      // `[]` and integrate asks the entity stage for it.
      const usable = usableEntities(f.entities);
      dropped += usable.dropped;
      if (Array.isArray(f.entities)) item.entities = usable.entities;
    }
    items.push(item);
  }
  return { items, dropped };
}

/** Entity keys a fact item may carry without being a fact. `content` is not one of them. */
const ENTITY_OBJECT_KEYS = new Set<string>([...ENTITY_REQUIRED_KEYS, SUBJECT_OF, "existing_id"]);

/**
 * A non-empty `facts` array whose every element is only an entity object.
 * The one collision the stage-1 repair answers. A missing array, an empty
 * array, a string, or any other key (including `content`) is not this.
 */
function entityObjectsOnly(facts: unknown): boolean {
  if (!Array.isArray(facts) || facts.length === 0) return false;
  return facts.every((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
    const keys = Object.keys(item as object);
    return keys.length > 0 && keys.every((key) => ENTITY_OBJECT_KEYS.has(key));
  });
}

/**
 * The complete top-level items of `facts` in an answer that may have been cut
 * mid-list. Used only to tell a loop from an honest long answer; nothing it
 * returns is stored.
 */
export function completeFactItems(content: string): unknown[] {
  const key = content.indexOf('"facts"');
  if (key < 0) return [];
  const open = content.indexOf("[", key);
  if (open < 0) return [];
  const items: unknown[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let i = open + 1; i < content.length; i += 1) {
    const ch = content[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') {
        inString = false;
        if (depth === 0 && start >= 0) {
          try {
            items.push(JSON.parse(content.slice(start, i + 1)));
          } catch {
            /* not a complete item */
          }
          start = -1;
        }
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      if (depth === 0) start = i;
      continue;
    }
    if (ch === "{" || ch === "[") {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      if (depth === 0) break; // the end of the facts array
      depth -= 1;
      if (depth === 0 && start >= 0) {
        try {
          items.push(JSON.parse(content.slice(start, i + 1)));
        } catch {
          /* not a complete item */
        }
        start = -1;
      }
    }
  }
  return items;
}

/**
 * Did an answer that ran to its cap loop? A repeated item (normalised: lower
 * case, every run of other characters to one space, digits kept because an
 * honest list can differ only by a number) means it did. Fewer than two
 * complete items cannot show an honest answer, so they count as a loop too.
 * On ten replays at a 1,500-token cap (one local host, synthetic data) every
 * runaway repeated items and no clean answer did.
 */
export function answerLooped(items: unknown[]): boolean {
  if (items.length < 2) return true;
  const seen = new Set<string>();
  for (const item of items) {
    const text =
      typeof item === "string"
        ? item
        : item && typeof item === "object" && typeof (item as { content?: unknown }).content === "string"
          ? (item as { content: string }).content
          : JSON.stringify(item);
    const key = text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export function createHttpProvider(
  userOpts: HttpProviderOpts,
  fallback: IntelligenceProvider = createHeuristicProvider(),
  vocabulary: DomainDef[] = [],
): IntelligenceProvider {
  const baseUrl = requestUrl(userOpts.baseUrl ?? HTTP_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const model = userOpts.model;
  const timeoutMs = userOpts.timeoutMs ?? HTTP_DEFAULT_TIMEOUT_MS;
  const fetchImpl = userOpts.fetch ?? fetch;
  const sleep = userOpts.sleep ?? realSleep;
  // The names this store already routes to (stage-shapes.ts `usableDomain`).
  const known = knownDomainNames(vocabulary);

  /**
   * Learn the window the host serves this model.
   *
   * - `before`: before our first call, when nothing is known. Ollama may have
   *   the model loaded for another client at that client's context length,
   *   so what this finds is only provisional.
   * - `after`: after one of our calls, before its answer is checked. Our own
   *   call loaded the model as Facthouse will use it, so this confirms (or
   *   overrides) the window; finding nothing turns a provisional window back
   *   into unknown, never into the window.
   * - `after-cut`: once more after a detected cut, in case the host reloaded.
   *
   * At most WINDOW_PROBE_TRIES probes per run; concurrent calls share one.
   */
  function probeWindow(session: ExtractSession, when: "before" | "after" | "after-cut"): Promise<void> {
    // Before our very first call only: afterwards the host may show another
    // client's load, so only a probe after one of our calls confirms.
    if (when === "before" && (session.window != null || session.windowConfirmed || (session.calls ?? 0) > 0)) {
      return Promise.resolve();
    }
    if (when === "after" && session.windowConfirmed) return Promise.resolve();
    if (session.windowProbe) return session.windowProbe;
    if ((session.windowProbes ?? 0) >= WINDOW_PROBE_TRIES) {
      // Out of probes: a provisional window is never trusted as confirmed.
      if (when === "after" && !session.windowConfirmed) {
        session.window = null;
        delete session.windowSource;
      }
      return Promise.resolve();
    }
    session.windowProbes = (session.windowProbes ?? 0) + 1;
    const probe = (async () => {
      const w = await probeOllamaWindow(baseUrl, model, fetchImpl);
      if (when === "before") {
        if (w != null && session.window == null && !session.windowConfirmed) {
          session.window = w;
          session.windowSource = "host-provisional";
        }
        return;
      }
      if (w != null) {
        session.window = w;
        session.windowConfirmed = true;
        session.windowSource = "host-confirmed";
      } else if (!session.windowConfirmed) {
        session.window = null;
        delete session.windowSource;
      }
    })();
    session.windowProbe = probe.finally(() => {
      session.windowProbe = null;
    });
    return session.windowProbe;
  }

  /**
   * One extract call, made only when the host provably read the whole prompt.
   * Never trims a candidate line; a size failure is the caller's to repair
   * (split), and one line that cannot fit stops this provider for the run.
   */
  async function extractOnce(
    events: SessionEvent[],
    workingMemory: SessionEvent[],
    sessionSummary: string | null | undefined,
    longTermMemory: Fact[] | undefined,
    extras: ExtractExtras | undefined,
  ): Promise<ExtractionOutcome> {
    const session = extras?.session ?? newExtractSession();
    const single = events.length === 1;
    const fail = (
      kind: ExtractDegradedKind,
      more: Partial<ExtractionOutcome> = {},
    ): ExtractionOutcome => ({ facts: [], degraded: true, degradedKind: kind, ...more });
    // Only a window known to be below the minimum stops the provider: that
    // evidence does not depend on any one chunk's content.
    const tooSmall = (window: number): ExtractionOutcome =>
      fail("context-too-small", {
        providerStop: true,
        sizeFailure: true,
        degradedDetail: contextTooSmallLine(model, window),
      });
    // Did not fit. Several lines: split. One line: a failure of that chunk
    // (bounded by quarantine, its lines kept), never a provider stop.
    const sizeFail = (cut: boolean): ExtractionOutcome =>
      fail("overflow", {
        sizeFailure: true,
        cut,
        ...(single ? { degradedDetail: oneLineTooLongLine(model) } : {}),
      });
    // A chunk failure for an answer that ran to its cap (see the 200 branch).
    const answerLimit = (detail: string): ExtractionOutcome =>
      fail("answer-limit", { degradedDetail: detail });
    const counts = (session.events ??= newExtractEventCounts());
    // A provider stop: rare, ends HTTP for the run, always said.
    const log = (what: string): void => {
      // Same `http/<model>:` lead as the run's summary lines.
      console.error(`${LOG_PREFIX} http/${model}: ${what}`);
    };
    // Per-event detail: counted on the session and summarised once per run
    // (extractRunLines); one line each only with FACTHOUSE_DEBUG set.
    const debugLog = (what: string): void => {
      if (extractDebugEnabled()) log(what);
    };

    // Everything this call would send, as given by consolidate.
    const given: ExtractPromptParts = {
      candidates: events,
      evidence: workingMemory,
      related: (longTermMemory ?? []).map((f) => ({ id: f.id, content: f.content, domain: f.domain })),
      summary: sessionSummary ?? null,
      now: extras?.now ?? null,
      referents: extras?.referents ?? [],
      segments: extras?.segments ?? [],
      vocabulary: extras?.vocabulary ?? vocabulary,
      entityTypes: extras?.entityTypes ?? [],
      reminder: extras?.reminderEvents ?? [],
    };
    // A reread carries a reminder (possibly empty): it never splits before a
    // call, or our own estimate would discard what the first read found.
    const isReread = extras?.reminderEvents !== undefined;
    const answerCap = (): number =>
      session.window != null
        ? Math.min(httpAnswerReserve(session.window), HTTP_ANSWER_CAP_TOKENS)
        : HTTP_ANSWER_CAP_TOKENS;

    // Learn the window before the first call if nothing is known yet
    // (provisional: confirmed only after a call of ours).
    await probeWindow(session, "before");
    let maxTokens = answerCap();
    // The budget this call is fitted against. Later retries may shrink the
    // answer cap; the host-error check still uses the cap the prompt was fitted with.
    const fitTokens = maxTokens;
    const charsPerToken = extras?.charsPerToken ?? charsPerTokenOf(session);

    // Fit the context to the window. W unknown: send what was given.
    let parts = given;
    if (session.window != null) {
      const fitted = fitExtractPrompt(
        given,
        Math.floor(session.window * 0.9) - maxTokens,
        charsPerToken,
      );
      if (!fitted.fits && !single && !isReread) {
        // Too big even with its context at the floors: split, no call spent.
        return fail("overflow", { sizeFailure: true, preflight: true });
      }
      parts = fitted.parts;
    }

    // One line the host refused or cut gets one resend with its surrounding
    // context emptied (the line itself whole; the current activity and the
    // referent board kept: they are short and say what "it" means). This is
    // also the half-window confirm: any change in the reported count shows
    // the first prompt arrived whole. Never on a reread: a reread keeps the
    // context the first read had.
    let emptied = false;
    const nothingAround = (): boolean =>
      parts.evidence.length === 0 && parts.related.length === 0 && !parts.summary && parts.segments.length === 0;
    // One line sent with nothing around it already: judged as an emptied line
    // without a resend (which would be the same prompt).
    const bareLine = (): boolean => single && !isReread && !emptied && nothingAround();
    const emptyContext = (): boolean => {
      // Nothing around the line to drop: a resend would be the same prompt,
      // and its unchanged count would read as a cut that is not there.
      if (!single || isReread || emptied || nothingAround()) return false;
      emptied = true;
      parts = { ...parts, evidence: [], related: [], summary: null, segments: [] };
      return true;
    };
    // The emptied line still did not fit. Evidence about the host, not the
    // line, stops the provider: a confirmed window, and the emptied prompt at
    // the pessimistic estimate used at most half of what that window leaves.
    // Anything else is that line's failure, counted only when the run read
    // some real chunk cleanly (so a host problem cannot park every line).
    const emptiedStillTooBig = (cut: boolean): ExtractionOutcome => {
      const w = session.window;
      if (w != null && session.windowConfirmed) {
        const usable = Math.floor(w * 0.9) - maxTokens;
        const estimate = Math.ceil(prompt.length / EXTRACT_START_CHARS_PER_TOKEN);
        if (estimate <= usable / 2) {
          return fail("context-too-small", {
            providerStop: true,
            sizeFailure: true,
            cut,
            degradedDetail: effectiveWindowLine(model, w),
          });
        }
      }
      return fail("overflow", {
        sizeFailure: true,
        cut,
        countOnlyWithCleanCall: true,
        degradedDetail: oneLineTooLongLine(model),
      });
    };
    // A reread the host refused or cut gets one more try with half its reminder.
    let halvedReminder = false;
    const halveReminder = (): boolean => {
      if (!isReread || halvedReminder || parts.reminder.length === 0) return false;
      halvedReminder = true;
      parts = { ...parts, reminder: parts.reminder.slice(Math.ceil(parts.reminder.length / 2)) };
      return true;
    };

    let prompt = buildExtractPrompt(parts);
    // Set on the one retry of an answer that looped.
    let penalty: number | undefined;
    // A resend after an answer ran to its cap: a timeout there is that
    // chunk's failure, never a reason to stop the provider.
    let afterAnswerLimit = false;
    let retriedTransient = false;
    let retriedWindow = false;
    let retriedMaxTokens = false;
    let halfWindowTokens: number | null = null;

    // One accept for a whole answer that has the extract shape. The repair
    // uses it too: stripping the context does not make that read a full one.
    const acceptWhole = (
      json: Record<string, unknown>,
      items: FactItem[],
      contextFree: boolean,
    ): ExtractionOutcome => {
      if (contextFree) {
        // Read with no surrounding context: keep the facts, modestly.
        counts.contextFreeRereads += 1;
        debugLog("one line was read again without its surrounding context");
        for (const item of items) {
          item.confidence = Math.min(item.confidence ?? CONTEXT_FREE_CONFIDENCE, CONTEXT_FREE_CONFIDENCE);
        }
      }
      const outcome = toOutcome(json, items);
      if (contextFree && typeof outcome.confidence === "number" && outcome.confidence < EXTRACT_REREAD_CONFIDENCE) {
        // Read without context and the model still could not tell what was
        // meant: the lines are examined and nothing is written, as when a
        // reread cannot tell.
        outcome.facts = [];
      }
      if (contextFree) {
        // Without context its view of the conversation is not to be trusted:
        // no new activity, board or topic shift, and no confidence that could
        // send it to a reread (which would discard these facts).
        delete outcome.now;
        delete outcome.referents;
        delete outcome.topic_shifted;
        delete outcome.confidence;
        return outcome;
      }
      // The fit sent fewer referents than the board holds: the ones never
      // sent go back after the answer's own, so a fit cannot shrink the board
      // (a referent the model saw and dropped stays dropped).
      // After a topic shift the old board is closed with its segment: nothing to restore.
      if (outcome.referents && !outcome.topic_shifted && parts.referents.length < given.referents.length) {
        const unsent = given.referents.filter((r) => !parts.referents.includes(r));
        const phrases = new Set(outcome.referents.map((r) => r.phrase));
        outcome.referents = [
          ...outcome.referents,
          ...unsent.filter((r) => !phrases.has(r.phrase)),
        ].slice(0, REFERENT_CAP);
      }
      return outcome;
    };

    // One more send, judged on its own. Continuing the fit loop would resend
    // under the length penalty or rebuild the prompt without the repair sentence.
    const judgeRepair = async (repairPrompt: string): Promise<ExtractionOutcome> => {
      let repairRetried = false;
      for (;;) {
        session.calls = (session.calls ?? 0) + 1;
        const meter = currentRunMeter();
        const out = await httpChatCall({
          baseUrl,
          model,
          prompt: repairPrompt,
          timeoutMs,
          fetchImpl,
          abort: userOpts.abort,
          maxTokens,
        });
        meter?.record("stage-1-extract", {
          provider: "http",
          model,
          elapsed_ms: out.elapsed_ms,
          ...(out.kind === "ok"
            ? { input_tokens: out.input_tokens, output_tokens: out.output_tokens }
            : {}),
        });
        if (out.kind === "aborted") throw new ConsolidateAbortError();
        if (out.kind === "network") {
          if (!repairRetried) {
            repairRetried = true;
            if (await hostAnswersAgain(baseUrl, fetchImpl, sleep, userOpts.abort)) continue;
          }
          log(`unreachable — ${out.message}`);
          meter?.stopHost(baseUrl, "unreachable");
          return fail("unreachable", {
            providerStop: true,
            degradedDetail: httpExtractFailHint(baseUrl),
          });
        }
        if (out.kind === "timeout") {
          if (!repairRetried) {
            repairRetried = true;
            await pauseUnlessStopped(sleep, HTTP_RETRY_PAUSE_MS, userOpts.abort);
            continue;
          }
          counts.timeouts += 1;
          log(`no answer within ${Math.round(timeoutMs / 1000)}s, twice`);
          meter?.stopHost(baseUrl, "timeout");
          return fail("timeout", {
            providerStop: true,
            degradedDetail:
              `${model} at ${displayUrl(baseUrl)} did not answer within ${Math.round(timeoutMs / 1000)}s, twice. ` +
              "A slow host can be given longer with intelligence.http.timeout_ms.",
          });
        }
        if (out.kind === "bad-envelope") {
          counts.notJson += 1;
          debugLog("the host's answer was not JSON");
          return fail("other");
        }
        if (out.kind === "http-error") {
          const cls = classifyHttpFailure(out.status, out.body);
          if (cls === "overflow") {
            const named = windowFromBody(out.body);
            if (named != null) {
              session.window = named;
              session.windowConfirmed = true;
              session.windowSource = "refusal";
              if (named < HTTP_EXTRACT_MIN_WINDOW) return tooSmall(named);
            }
            return sizeFail(false);
          }
          if (cls === "unreachable") {
            log(`${out.status} ${bodySnippet(out.body)}`);
            return fail("unreachable", {
              providerStop: true,
              degradedDetail: `${displayUrl(baseUrl)} refused ${model} (HTTP ${out.status}). Check intelligence.http.model; the server log has the host's reply.`,
            });
          }
          counts.hostErrors += 1;
          debugLog(`${out.status} ${bodySnippet(out.body)}`);
          return fail("other");
        }
        await probeWindow(session, "after");
        if (session.window != null && session.window < HTTP_EXTRACT_MIN_WINDOW) {
          return tooSmall(session.window);
        }
        const check = checkPromptWhole({
          chars: repairPrompt.length,
          promptTokens: out.input_tokens,
          completionTokens: out.output_tokens,
          window: session.window,
          finishReason: out.finishReason,
        });
        if (check === "no-usage") {
          log("the host reported no token usage");
          return fail("no-usage", {
            providerStop: true,
            degradedDetail:
              `${displayUrl(baseUrl)} does not report token usage, so Facthouse cannot tell whether ${model} ` +
              "read the whole prompt. Use a host that reports usage (Ollama, llama.cpp, vLLM, LM Studio).",
          });
        }
        if (check === "cut" || check === "half-window") {
          countCut(
            counts.cuts,
            check === "half-window" ? "half" : cutRule(repairPrompt.length, out.input_tokens),
          );
          return sizeFail(true);
        }
        if (check === "length") {
          if (out.output_tokens === maxTokens) return fail("answer-limit", {});
          counts.cuts.shift += 1;
          return sizeFail(true);
        }
        if (session.windowConfirmed && repairPrompt.length >= 2000 && (out.input_tokens ?? 0) > 0) {
          const observed = repairPrompt.length / out.input_tokens!;
          session.ratioMin = Math.min(session.ratioMin ?? observed, observed);
        }
        let json: unknown;
        try {
          json = typeof out.content === "string" ? JSON.parse(out.content) : null;
        } catch {
          json = null;
        }
        if (!json || typeof json !== "object" || Array.isArray(json)) {
          counts.notJson += 1;
          debugLog("the answer was not JSON");
          return fail("other");
        }
        const answered = json as Record<string, unknown>;
        const answeredFacts = answered.facts;
        const kept = Array.isArray(answeredFacts) ? normaliseFactItems(answeredFacts) : null;
        if (!kept || (kept.items.length === 0 && kept.dropped > 0)) {
          counts.wrongFormat += 1;
          debugLog("the answer did not have the extract format");
          return fail("model-shape", {
            degradedDetail: `${model} did not return the extract format.`,
          });
        }
        if (kept.dropped > 0) {
          counts.malformedDropped += kept.dropped;
          debugLog(`${kept.dropped} malformed item(s) or entities were dropped`);
        }
        return acceptWhole(answered, kept.items, emptied);
      }
    };

    for (;;) {
      session.calls = (session.calls ?? 0) + 1;
      // Unbilled: recorded for the run that owns the call, if any (evals have none).
      const meter = currentRunMeter();
      const out = await httpChatCall({
        baseUrl,
        model,
        prompt,
        timeoutMs,
        fetchImpl,
        abort: userOpts.abort,
        maxTokens,
        ...(penalty != null ? { frequencyPenalty: penalty } : {}),
      });
      meter?.record("stage-1-extract", {
        provider: "http",
        model,
        elapsed_ms: out.elapsed_ms,
        ...(out.kind === "ok"
          ? { input_tokens: out.input_tokens, output_tokens: out.output_tokens }
          : {}),
      });
      if (out.kind === "aborted") throw new ConsolidateAbortError();

      if (out.kind === "network") {
        if (!retriedTransient) {
          retriedTransient = true;
          if (await hostAnswersAgain(baseUrl, fetchImpl, sleep, userOpts.abort)) continue;
        }
        log(`unreachable — ${out.message}`);
        // The run's other stages on this host read the stop (classify and
        // entities check the host once more before trusting it).
        meter?.stopHost(baseUrl, "unreachable");
        return fail("unreachable", {
          providerStop: true,
          degradedDetail: httpExtractFailHint(baseUrl),
        });
      }
      if (out.kind === "timeout") {
        if (afterAnswerLimit) {
          counts.timeouts += 1;
          debugLog("the retry of an answer that ran to its cap did not finish in time");
          return answerLimit(`${model} did not finish its answer for this chunk.`);
        }
        if (!retriedTransient) {
          retriedTransient = true;
          await pauseUnlessStopped(sleep, HTTP_RETRY_PAUSE_MS, userOpts.abort);
          continue;
        }
        counts.timeouts += 1;
        log(`no answer within ${Math.round(timeoutMs / 1000)}s, twice`);
        meter?.stopHost(baseUrl, "timeout");
        return fail("timeout", {
          providerStop: true,
          degradedDetail:
            `${model} at ${displayUrl(baseUrl)} did not answer within ${Math.round(timeoutMs / 1000)}s, twice. ` +
            "A slow host can be given longer with intelligence.http.timeout_ms.",
        });
      }
      if (out.kind === "bad-envelope") {
        counts.notJson += 1;
        debugLog("the host's answer was not JSON");
        return fail("other");
      }
      if (out.kind === "http-error") {
        if (
          penalty != null &&
          (out.status === 400 || out.status === 422) &&
          classifyHttpFailure(out.status, out.body) !== "overflow" &&
          /frequency_penalty/i.test(out.body)
        ) {
          // The host refuses the penalty: never send it again this run. The
          // line is not resent without it (one call saved); it becomes a
          // counted chunk failure, bounded by quarantine.
          session.penaltyRejected = true;
          log("the host does not accept frequency_penalty");
          return answerLimit(`${model} repeated its input instead of answering for this chunk.`);
        }
        const cls = classifyHttpFailure(out.status, out.body);
        if (cls === "overflow") {
          const named = windowFromBody(out.body);
          if (named != null) {
            session.window = named;
            session.windowConfirmed = true;
            session.windowSource = "refusal";
            if (named < HTTP_EXTRACT_MIN_WINDOW) return tooSmall(named);
            // vLLM counts max_tokens against the window and says how many
            // tokens the messages took: the answer may fit in what is left.
            const messages = /(\d+) in the messages/i.exec(out.body);
            const room = messages ? named - Number(messages[1]) - 64 : -1;
            if (!retriedWindow && room >= 256 && room < maxTokens) {
              retriedWindow = true;
              maxTokens = room;
              continue;
            }
          } else {
            // The host loaded the model for our call before refusing it, so
            // what it lists now is the window our call met.
            await probeWindow(session, "after");
          }
          if (emptyContext() || halveReminder()) {
            prompt = buildExtractPrompt(parts);
            continue;
          }
          if (emptied || bareLine()) return emptiedStillTooBig(false);
          return sizeFail(false);
        }
        if (cls === "max-tokens" && !retriedMaxTokens) {
          retriedMaxTokens = true;
          maxTokens = Math.max(256, Math.floor(maxTokens / 2));
          continue;
        }
        if (cls === "unreachable") {
          log(`${out.status} ${bodySnippet(out.body)}`);
          return fail("unreachable", {
            providerStop: true,
            // The host's own text goes to the log only: this sentence is kept
            // and shown in later briefings, so it carries no response body.
            degradedDetail: `${displayUrl(baseUrl)} refused ${model} (HTTP ${out.status}). Check intelligence.http.model; the server log has the host's reply.`,
          });
        }
        if (cls === "transient" && !retriedTransient) {
          retriedTransient = true;
          await pauseUnlessStopped(sleep, HTTP_RETRY_PAUSE_MS, userOpts.abort);
          continue;
        }
        counts.hostErrors += 1;
        debugLog(`${out.status} ${bodySnippet(out.body)}`);
        // Fewer lines can land under the floor. A reread, a repair send, an
        // unconfirmed window, and a prompt no left prefix can land are not this.
        const hostError =
          !single &&
          !isReread &&
          session.windowConfirmed === true &&
          session.window != null &&
          promptRecoverableBySplit(given, session.window, fitTokens, charsPerToken);
        return fail("other", hostError ? { hostError: true } : {});
      }

      // 200. The answer is read only if the host provably read the whole prompt,
      // checked against the window our own call loaded (confirmed here).
      await probeWindow(session, "after");
      if (session.window != null && session.window < HTTP_EXTRACT_MIN_WINDOW) {
        return tooSmall(session.window);
      }
      let check = checkPromptWhole({
        chars: prompt.length,
        promptTokens: out.input_tokens,
        completionTokens: out.output_tokens,
        window: session.window,
        finishReason: out.finishReason,
      });
      let halfConfirmed = false;
      if (check === "half-window" && halfWindowTokens != null) {
        // The confirm resend: a cut comes back at the same size whatever was
        // sent; a different count means the first prompt arrived whole.
        halfConfirmed = out.input_tokens === halfWindowTokens;
        check = halfConfirmed ? "cut" : "whole";
      } else if (check === "half-window" && emptyContext()) {
        halfWindowTokens = out.input_tokens ?? null;
        prompt = buildExtractPrompt(parts);
        continue;
      }
      if (check === "no-usage") {
        log("the host reported no token usage");
        return fail("no-usage", {
          providerStop: true,
          degradedDetail:
            `${displayUrl(baseUrl)} does not report token usage, so Facthouse cannot tell whether ${model} ` +
            "read the whole prompt. Use a host that reports usage (Ollama, llama.cpp, vLLM, LM Studio).",
        });
      }
      if (check === "length") {
        // The prompt arrived whole; the answer stopped at max_tokens. Only an
        // answer that used every token it was allowed, with the window known,
        // is judged by its own items; anything else is treated as size.
        const atCap = out.output_tokens === maxTokens;
        // Below the cap: the host stopped the answer (generation-time shift),
        // a cut. At the cap with the window unknown: cannot be judged, size.
        if (!atCap) {
          counts.cuts.shift += 1;
          await probeWindow(session, "after-cut");
          if (emptyContext() || halveReminder()) {
            prompt = buildExtractPrompt(parts);
            continue;
          }
          if (emptied || bareLine()) return emptiedStillTooBig(true);
          return sizeFail(true);
        }
        if (session.window == null) return sizeFail(false);
        const looped = answerLooped(completeFactItems(out.content ?? ""));
        if (!single) {
          // Less input, a shorter answer. Never penalised: a penalty on an
          // honest long answer drops whole kinds of fact.
          return fail("answer-limit", {});
        }
        if (afterAnswerLimit) {
          return answerLimit(
            looped
              ? `${model} repeated its input instead of answering for this line.`
              : `${model}'s answer for this line is longer than its window allows.`,
          );
        }
        afterAnswerLimit = true;
        if (looped) {
          if (session.penaltyRejected) {
            return answerLimit(`${model} repeated its input instead of answering for this line.`);
          }
          penalty = ANSWER_LOOP_PENALTY;
          continue;
        }
        // An honest long answer for one line: once more with the room the
        // window has left, bounded so a missed loop cannot outlast the deadline.
        const room = Math.min(
          session.window - (out.input_tokens ?? 0) - 64,
          2 * HTTP_ANSWER_CAP_TOKENS,
        );
        if (room <= HTTP_ANSWER_CAP_TOKENS) {
          return answerLimit(`${model}'s answer for this line is longer than its window allows.`);
        }
        maxTokens = room;
        continue;
      }
      if (check !== "whole") {
        // A detected cut: the host may have reloaded the model smaller.
        countCut(
          counts.cuts,
          halfConfirmed || check === "half-window" ? "half" : cutRule(prompt.length, out.input_tokens),
        );
        await probeWindow(session, "after-cut");
        if (emptyContext() || halveReminder()) {
          prompt = buildExtractPrompt(parts);
          continue;
        }
        // An unconfirmed half-window count on a bare line is ambiguous (no
        // resend could tell): that line's failure, never a provider stop.
        if (emptied || (check !== "half-window" && bareLine())) return emptiedStillTooBig(true);
        return sizeFail(true);
      }
      // A whole read under a confirmed window teaches the size estimate.
      if (session.windowConfirmed && prompt.length >= 2000 && (out.input_tokens ?? 0) > 0) {
        const observed = prompt.length / out.input_tokens!;
        session.ratioMin = Math.min(session.ratioMin ?? observed, observed);
      }

      let json: unknown;
      try {
        json = typeof out.content === "string" ? JSON.parse(out.content) : null;
      } catch {
        json = null;
      }
      if (!json || typeof json !== "object") {
        counts.notJson += 1;
        debugLog("the answer was not JSON");
        return fail("other");
      }
      const facts = (json as { facts?: unknown }).facts;
      const usable = Array.isArray(facts) ? normaliseFactItems(facts) : null;
      if (!usable || (usable.items.length === 0 && usable.dropped > 0)) {
        // The repair is its own send. It does not continue this loop, so the
        // loop's penalty and answer-limit flags stay as they are.
        if (entityObjectsOnly(facts)) {
          debugLog("the answer listed named things as facts; asking once more");
          return judgeRepair(buildExtractPrompt(parts) + "\n\n" + FACT_ITEM_REPAIR);
        }
        counts.wrongFormat += 1;
        debugLog("the answer did not have the extract format");
        return fail("model-shape", {
          degradedDetail: `${model} did not return the extract format.`,
        });
      }
      if (usable.dropped > 0) {
        counts.malformedDropped += usable.dropped;
        debugLog(`${usable.dropped} malformed item(s) or entities were dropped`);
      }
      if (penalty != null) {
        // Read under the loop penalty, which can drop kinds of fact from an
        // answer: say so, and keep these facts' own confidence modest.
        counts.penaltyRereads += 1;
        debugLog("one line was read again with a repetition penalty after its answer looped");
        for (const item of usable.items) {
          item.confidence = Math.min(item.confidence ?? PENALISED_CONFIDENCE, PENALISED_CONFIDENCE);
        }
      }
      return acceptWhole(json as Record<string, unknown>, usable.items, emptied);
    }
  }

  /**
   * One stage call, recorded on the run's meter. Ctrl+C throws; any other
   * failure comes back with its kind (timeout, network, or anything else:
   * an HTTP error status, an answer that is not JSON) and a printable message.
   */
  async function callStage(stageName: string, prompt: string): Promise<StageCall> {
    const meter = currentRunMeter();
    try {
      const result = await httpChatJson({
        baseUrl,
        model,
        prompt,
        timeoutMs,
        fetchImpl,
        abort: userOpts.abort,
      });
      meter?.record(stageName, {
        provider: "http",
        model,
        elapsed_ms: result.elapsed_ms,
        input_tokens: result.input_tokens,
        output_tokens: result.output_tokens,
      });
      return { ok: true, json: result.json };
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "aborted" in err &&
        (err as { aborted?: boolean }).aborted
      ) {
        throw new ConsolidateAbortError();
      }
      const elapsed_ms =
        err && typeof err === "object" && "elapsed_ms" in err
          ? Number((err as { elapsed_ms: number }).elapsed_ms)
          : 0;
      meter?.record(stageName, { provider: "http", model, elapsed_ms });
      const kind = err && typeof err === "object" ? (err as { kind?: unknown }).kind : undefined;
      return {
        ok: false,
        kind: kind === "timeout" ? "timeout" : kind === "network" ? "network" : "other",
        message: withoutCredentials(err instanceof Error ? err.message : String(err), [baseUrl]),
      };
    }
  }

  /** A stage call that logs its failure and answers null (reconcile, supersede, summarise). */
  async function runStage(stageName: string, prompt: string): Promise<unknown | null> {
    const out = await callStage(stageName, prompt);
    if (out.ok) return out.json;
    console.error(`${LOG_PREFIX} http ${stageName}:`, out.message);
    return null;
  }

  /**
   * Classify or entities over any number of facts: chunks of
   * HTTP_FACT_STAGE_BATCH in input order, each awaited before the next (one
   * local host serves one request at a time). A chunk the model gave no
   * usable answer for goes to the built-in rules and is counted on the run;
   * the other chunks keep the model's answers.
   *
   * A network error gets extract's pause and check (`hostAnswersAgain`) and,
   * if the host answers, one resend. A timeout, or a network error the check
   * or the resend confirms, is a strike; any answer resets the count. After
   * HTTP_FACT_STAGE_STRIKES in a row the rest of the call goes to the rules
   * and the host is stopped for the run, so the run's next stage sends
   * nothing. A host the run already stopped is not asked; a stop after a
   * network error is first checked once per call, because a host that
   * restarted for longer than extract's pause is back by now.
   *
   * Per-call state only: the provider object is shared between runs.
   */
  async function factStage<T, R>(
    stage: "classify" | "entities",
    facts: T[],
    send: (chunk: T[]) => Promise<StageCall>,
    answered: (chunk: T[], json: unknown) => Promise<R | null>,
    rules: (chunk: T[]) => Promise<R>,
  ): Promise<R[]> {
    const stageName = `stage-${stage}`;
    let logged = false;
    // One stderr line per call (the first failure); the rest only when debugging.
    const say = (what: string): void => {
      if (logged && !extractDebugEnabled()) return;
      logged = true;
      console.error(`${LOG_PREFIX} http ${stageName}:`, what);
    };
    const stop = currentRunMeter()?.hostStopped(baseUrl);
    let skipRest =
      stop === "timeout" ||
      (stop === "unreachable" && !(await probeHttpModels(baseUrl, fetchImpl, HTTP_PROBE_TIMEOUT_MS, userOpts.abort)).ok);
    let strikes = 0;
    const out: R[] = [];
    for (let i = 0; i < facts.length; i += HTTP_FACT_STAGE_BATCH) {
      const chunk = facts.slice(i, i + HTTP_FACT_STAGE_BATCH);
      if (skipRest) {
        if (extractDebugEnabled()) say("not asked: the host is not answering this run");
        noteRulesFallback(stage, chunk.length, false);
        out.push(await rules(chunk));
        continue;
      }
      let call = await send(chunk);
      // The one resend: a network error on it is a strike at once.
      if (!call.ok && call.kind === "network" && (await hostAnswersAgain(baseUrl, fetchImpl, sleep, userOpts.abort))) {
        call = await send(chunk);
      }
      if (call.ok) {
        // The host answered: alive, whatever the answer's shape.
        strikes = 0;
        const rows = await answered(chunk, call.json);
        if (rows !== null) {
          out.push(rows);
          continue;
        }
        noteRulesFallback(stage, chunk.length, false);
        out.push(await rules(chunk));
        continue;
      }
      say(call.message);
      if (call.kind === "timeout" || call.kind === "network") {
        strikes += 1;
        if (strikes >= HTTP_FACT_STAGE_STRIKES) {
          currentRunMeter()?.stopHost(baseUrl, call.kind === "timeout" ? "timeout" : "unreachable");
          skipRest = true;
        }
      } else {
        strikes = 0;
      }
      noteRulesFallback(stage, chunk.length, call.kind === "timeout");
      out.push(await rules(chunk));
    }
    return out;
  }

  function toOutcome(json: Record<string, unknown>, facts: FactItem[]): ExtractionOutcome {
      const extracted: ExtractedFact[] = facts.map((f) => {
        return {
          content: f.content,
          domain_hint: f.domain ?? null,
          subdomain_hint: f.subdomain ?? null,
          confidence_signal: typeof f.confidence === "number" ? f.confidence : null,
          importance_signal: typeof f.importance === "number" ? f.importance : null,
          capture_context: f.capture_context ?? null,
          valid_from: parseExtractedIso(f.valid_from),
          valid_until: parseExtractedIso(f.valid_until),
          entities: Array.isArray(f.entities) ? f.entities.map((e) => ({ ...e })) : [],
          source_quality: "http",
        };
      });
      const result = json as {
        session_now?: string | null;
        referents?: Referent[];
        topic_shifted?: boolean;
        confidence?: number;
      };
      return {
        facts: extracted,
        degraded: false,
        now: result.session_now,
        referents: Array.isArray(result.referents) ? result.referents : undefined,
        topic_shifted: result.topic_shifted,
        confidence:
          typeof result.confidence === "number" ? result.confidence : undefined,
      };
  }

  return {
    async extractFactsFromEvents(events, workingMemory, sessionSummary, longTermMemory, extras) {
      if (events.length === 0) return { facts: [], degraded: false };
      return extractOnce(events, workingMemory, sessionSummary, longTermMemory, extras);
    },

    async classifyFacts(facts, sessionContext) {
      if (facts.length === 0) return [];
      const parts = await factStage(
        "classify",
        facts,
        (chunk) =>
          callStage(
            "stage-classify",
            "You route already-extracted facts into domains. " +
              `${domainRoutingInstruction(vocabulary)} ` +
              "Also give an optional short lowercase subdomain where one is " +
              "genuinely useful, or null. " +
              "Return a classification for EVERY fact you are given, keyed by its " +
              `id. ${REPLY_SENTENCE.classify}` +
              `\n\nINPUT:\n${JSON.stringify({
                session_context: sessionContext ?? null,
                facts: chunk.map((f) => ({
                  id: f.id,
                  content: f.content,
                  domain_hint: f.domain_hint ?? null,
                })),
              })}`,
          ),
        async (chunk, json) => {
          const classifications =
            json !== null && typeof json === "object"
              ? (json as { classifications?: unknown }).classifications
              : undefined;
          if (!Array.isArray(classifications)) return null;
          // Only usable rows count (stage-shapes.ts); a fact without one was not answered.
          const byId = classificationsById(classifications, known);
          // An id the answer skipped, or answered unusably, still comes back classified, by the rules.
          const missing = chunk.filter((f) => !byId.has(f.id));
          noteRulesFallback("classify", missing.length, false);
          const heuristicForMissing = missing.length
            ? await fallback.classifyFacts(missing, sessionContext)
            : [];
          const heuristicById = new Map(heuristicForMissing.map((c) => [c.id, c]));
          return chunk.map((f) => {
            const c = byId.get(f.id);
            if (!c) return heuristicById.get(f.id)!;
            return { id: f.id, content: f.content, domain: c.domain, subdomain: c.subdomain };
          });
        },
        (chunk) => fallback.classifyFacts(chunk, sessionContext),
      );
      return parts.flat();
    },

    async extractEntities(facts) {
      if (facts.length === 0) return new Map();
      const parts = await factStage(
        "entities",
        facts,
        (chunk) =>
          callStage(
            "stage-entities",
            "You identify the named things each fact concerns — people, " +
              "organisations, places, projects, products, systems, concepts — " +
              "whatever the fact is about, each with a short lowercase type. " +
              SUBJECT_MARKING_CONTRACT +
              " " +
              ENTITY_SHAPE_INSTRUCTION +
              " " +
              "Return an entry for every fact, with an empty list where a fact " +
              "names nothing. Return strictly {facts: [{id, entities}]}." +
              `\n\nINPUT:\n${JSON.stringify({
                facts: chunk.map((f) => ({ id: f.id, content: f.content })),
              })}`,
          ),
        async (chunk, json) => {
          const rows = (json as { facts?: unknown } | null)?.facts;
          if (!json || !Array.isArray(rows)) return null;
          // Raw lists, one per fact: consolidate checks each with usableEntities,
          // so a malformed entity is a counted skip there, not a rules fallback.
          const map = entityListsById(rows);
          // A fact with no row at all was not answered (the prompt asks for an
          // entry for every fact): the rules take it, counted. Any row, even an
          // empty or unusable list, is the model's answer.
          const answered = entityRowIds(rows);
          const missing = chunk.filter((f) => !answered.has(f.id));
          if (missing.length > 0) {
            noteRulesFallback("entities", missing.length, false);
            for (const [id, entities] of await fallback.extractEntities(missing)) map.set(id, entities);
          }
          return map;
        },
        (chunk) => fallback.extractEntities(chunk),
      );
      const map = new Map<string, unknown>();
      for (const part of parts) for (const [id, entities] of part) map.set(id, entities);
      return map;
    },

    async reconcile(candidate, existingFacts) {
      if (existingFacts.length === 0) return { kind: "add" };
      const json = await runStage(
        "stage-2-reconcile",
        "You decide whether a candidate fact is already covered by an existing fact. " +
          "'noop' = the EXACT same information exists. " +
          "'enrich' = a paraphrase or corroboration of a specific existing fact — " +
          "set existingFactId to that fact's id. " +
          "'add' = the candidate adds something new or stands alone. " +
          "Supersession (contradictions) is handled separately — treat contradictions as 'add'. " +
          REPLY_SENTENCE.reconcile +
          `\n\nINPUT:\n${JSON.stringify({
            candidates: [{ id: candidate.id, content: candidate.content }],
            existing: existingFacts.map((f) => ({ id: f.id, content: f.content })),
          })}`,
      );
      const decisions =
        json !== null && typeof json === "object" ? (json as { decisions?: unknown }).decisions : undefined;
      // No usable decision is no answer: the rules decide, as when the call fails.
      return (
        reconcileDecisionOf(decisions, new Set(existingFacts.map((f) => f.id))) ??
        fallback.reconcile(candidate, existingFacts)
      );
    },

    async detectSupersession(newFact, existingFacts, context) {
      const candidates = supersessionCandidates(newFact, existingFacts);
      if (candidates.length === 0) return null;
      const payload = supersessionPayload(newFact, candidates, context);
      const out = await callStage(
        "stage-3-supersede",
        "You detect whether a new fact supersedes (invalidates and replaces) an existing one. " +
          "Supersession applies for negations, updates, or replacements. " +
          "Paraphrase or additional detail is NOT supersession. " +
          `${REPLY_SENTENCE.supersede} — ` +
          "omit entries where no supersession applies. " +
          SUPERSESSION_CONTEXT_INSTRUCTION +
          `\n\nINPUT:\n${JSON.stringify({
            new: [payload.incoming],
            existing: payload.existing,
          })}`,
      );
      // Only a failed call, or text that is not JSON, goes to the rules.
      if (!out.ok) {
        console.error(`${LOG_PREFIX} http stage-3-supersede:`, out.message);
        return fallback.detectSupersession(newFact, existingFacts, context);
      }
      // Any parsed reply is the model's answer: a usable replacement, or "none".
      noteSupersessionAnswer(context, "http");
      const hit = supersessionVerdict(out.json, newFact.id, (id) => candidates.some((f) => f.id === id));
      return hit ? buildSupersessionCandidate(hit.existingId, hit.reason, hit.basis, "http") : null;
    },

    async summarise(sessionFacts, integratedFacts, priorSummary, closedTopics) {
      // Nothing integrated: the rules carry the prior summary and the closed topics.
      if (integratedFacts.length === 0) {
        return fallback.summarise(sessionFacts, integratedFacts, priorSummary, closedTopics);
      }
      const json = await runStage(
        "stage-4-summarise",
        "You summarise a consolidation run. " +
          "Produce a CUMULATIVE summary that folds what was just learned " +
          "into prior_summary — one natural paragraph — and list up to 5 open threads. " +
          REPLY_SENTENCE.summarise +
          `\n\nINPUT:\n${JSON.stringify({
            prior_summary: priorSummary ?? null,
            closed_topics: closedTopics ?? [],
            integrated: integratedFacts.map((f) => ({
              content: f.content,
              domain: f.domain,
              subdomain: f.subdomain,
            })),
          })}`,
      );
      return (
        usableSummary(json) ??
        fallback.summarise(sessionFacts, integratedFacts, priorSummary, closedTopics)
      );
    },

  };
}
