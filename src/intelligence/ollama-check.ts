/**
 * Read-only questions to an Ollama host, for init's and settings' model check
 * (local-model choice). Never changes the host: no pull, no context setting.
 * `load` and `unload` are the only calls with an effect: the caller asks the
 * person first, and unloads straight after reading the context (nothing is
 * left loaded by the check).
 *
 * Every answer is the host's own report. Capabilities absent (Ollama before
 * 0.6.4) are `null` — unknown — never guessed from the model's name. The
 * window is read from GET /api/ps (the loaded copy), never /api/show's
 * training maximum.
 */

import {
  HTTP_PROBE_TIMEOUT_MS,
  hostRoot,
  parseOllamaPs,
  parseOllamaPsAll,
  type HttpFetcher,
  type OllamaLoadedRow,
  type OllamaRunningRow,
} from "./http.js";

/** Loading a 7B model from disk can take a while on a laptop. */
export const OLLAMA_LOAD_TIMEOUT_MS = 120_000;
/**
 * How long a model the check loads may stay resident if the explicit unload
 * never runs (Ctrl+C exits the walk without `finally`; a timed-out load).
 * The normal path unloads at once with `keep_alive: 0`.
 */
export const OLLAMA_CHECK_KEEP_ALIVE = "1m";
/** /api/show reads a manifest; a little more room than the /models probe. */
const OLLAMA_SHOW_TIMEOUT_MS = 3_000;

export interface OllamaCheck {
  /** The host's version when it answers like Ollama (GET /api/version), else null. */
  version(baseUrl: string): Promise<string | null>;
  /**
   * What the host says the model is (POST /api/show): its capabilities; `null`
   * when the answer has no capabilities field (Ollama before 0.6.4);
   * `"failed"` when the request itself failed (not reachable, not 200, not JSON).
   */
  capabilities(baseUrl: string, model: string): Promise<string[] | null | "failed">;
  /**
   * Load the model into memory without generating anything (empty prompt),
   * with `keep_alive: OLLAMA_CHECK_KEEP_ALIVE` so it leaves on its own if the
   * unload never comes. True when it loaded.
   */
  load(baseUrl: string, model: string): Promise<boolean>;
  /** Unload the model now (`keep_alive: 0`). True when the host accepted it. */
  unload(baseUrl: string, model: string): Promise<boolean>;
  /**
   * The loaded copy of the model (GET /api/ps); null when the host answered and
   * the model is not loaded; `"failed"` when the request failed (timeout,
   * non-200, not an /api/ps answer) — never read as "not loaded".
   */
  loaded(baseUrl: string, model: string): Promise<OllamaLoadedRow | null | "failed">;
}

async function getJson(
  fetchImpl: HttpFetcher,
  url: string,
  timeoutMs: number,
  body?: Record<string, unknown>,
): Promise<string | null> {
  try {
    const res = await fetchImpl(url, {
      method: body ? "POST" : "GET",
      headers: body
        ? { accept: "application/json", "content-type": "application/json" }
        : { accept: "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

function parse(text: string | null): Record<string, unknown> | null {
  if (text == null) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v != null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function ollamaCheck(fetchImpl: HttpFetcher = fetch): OllamaCheck {
  return {
    async version(baseUrl) {
      const body = parse(
        await getJson(fetchImpl, `${hostRoot(baseUrl)}/api/version`, HTTP_PROBE_TIMEOUT_MS),
      );
      const v = body?.version;
      return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
    },
    async capabilities(baseUrl, model) {
      const body = parse(
        await getJson(fetchImpl, `${hostRoot(baseUrl)}/api/show`, OLLAMA_SHOW_TIMEOUT_MS, {
          model,
        }),
      );
      if (body == null) return "failed";
      const caps = body.capabilities;
      if (!Array.isArray(caps)) return null;
      return caps.filter((c): c is string => typeof c === "string").map((c) => c.toLowerCase());
    },
    async load(baseUrl, model) {
      const body = parse(
        await getJson(fetchImpl, `${hostRoot(baseUrl)}/api/generate`, OLLAMA_LOAD_TIMEOUT_MS, {
          model,
          prompt: "",
          stream: false,
          keep_alive: OLLAMA_CHECK_KEEP_ALIVE,
        }),
      );
      return body != null && body.error == null;
    },
    async unload(baseUrl, model) {
      const body = parse(
        await getJson(fetchImpl, `${hostRoot(baseUrl)}/api/generate`, OLLAMA_SHOW_TIMEOUT_MS, {
          model,
          keep_alive: 0,
        }),
      );
      return body != null && body.error == null;
    },
    async loaded(baseUrl, model) {
      const text = await getJson(fetchImpl, `${hostRoot(baseUrl)}/api/ps`, HTTP_PROBE_TIMEOUT_MS);
      if (text == null) return "failed";
      const rows = parseOllamaPs(text, model);
      if (rows == null) return "failed";
      if (rows.length === 0) return null;
      // Several loaded copies: the smallest window is the one a call may land on.
      return rows.reduce((a, b) =>
        (b.window ?? Infinity) < (a.window ?? Infinity) ? b : a,
      );
    },
  };
}

/**
 * What doctor may ask an Ollama host with `--online`: three GETs, nothing that
 * loads, unloads or runs a model, nothing that changes the host.
 */
export interface OllamaHostRead {
  /** GET /api/version: the version when the host answers like Ollama, else null. */
  version(baseUrl: string): Promise<string | null>;
  /** GET /api/tags: the names of the installed models; `"failed"` when unread. */
  installed(baseUrl: string): Promise<string[] | "failed">;
  /** GET /api/ps: every loaded model; `"failed"` when unread (never read as "none loaded"). */
  running(baseUrl: string): Promise<OllamaRunningRow[] | "failed">;
}

export function ollamaHostRead(fetchImpl: HttpFetcher = fetch): OllamaHostRead {
  return {
    version: (baseUrl) => ollamaCheck(fetchImpl).version(baseUrl),
    async installed(baseUrl) {
      const body = parse(
        await getJson(fetchImpl, `${hostRoot(baseUrl)}/api/tags`, OLLAMA_SHOW_TIMEOUT_MS),
      );
      if (body == null || !Array.isArray(body.models)) return "failed";
      return (body.models as unknown[]).flatMap((m) => {
        if (m == null || typeof m !== "object") return [];
        const r = m as Record<string, unknown>;
        const name = [r.name, r.model].find((v): v is string => typeof v === "string" && v.trim() !== "");
        return name === undefined ? [] : [name];
      });
    },
    async running(baseUrl) {
      const text = await getJson(fetchImpl, `${hostRoot(baseUrl)}/api/ps`, HTTP_PROBE_TIMEOUT_MS);
      if (text == null) return "failed";
      return parseOllamaPsAll(text) ?? "failed";
    },
  };
}

/** What a model is, as far as the host said. */
export type ModelKind = "text" | "vision" | "thinking" | "embedding" | "unknown" | "unread";

/**
 * The one verdict for a model's capabilities. Embedding wins (never a chat
 * model), then vision, then thinking; `completion` alone is text. No
 * capabilities field: unknown (older Ollama). A failed request: unread.
 */
export function modelKind(caps: string[] | null | "failed"): ModelKind {
  if (caps === "failed") return "unread";
  if (caps == null) return "unknown";
  if (caps.includes("embedding")) return "embedding";
  if (caps.includes("vision")) return "vision";
  if (caps.includes("thinking")) return "thinking";
  return "text";
}
