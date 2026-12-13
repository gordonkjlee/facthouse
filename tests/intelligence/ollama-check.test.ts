import { describe, expect, it } from "vitest";
import { modelKind, ollamaCheck } from "../../src/intelligence/ollama-check.js";
import { parseOllamaPs, probeOllamaWindow, type HttpFetcher } from "../../src/intelligence/http.js";

const BASE = "http://localhost:11434/v1";

function host(routes: Record<string, { status?: number; body: unknown } | "throw">): HttpFetcher & {
  seen: Array<{ url: string; method: string; body?: string }>;
} {
  const seen: Array<{ url: string; method: string; body?: string }> = [];
  const f = (async (url, init) => {
    seen.push({ url, method: init.method, body: init.body });
    const path = new URL(url).pathname;
    const r = routes[path];
    if (r === undefined) return { ok: false, status: 404, text: async () => "not found" };
    if (r === "throw") throw new Error("connection refused");
    const status = r.status ?? 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(r.body) };
  }) as HttpFetcher & { seen: typeof seen };
  f.seen = seen;
  return f;
}

describe("ollamaCheck", () => {
  it("reads the version from the host root, not under /v1", async () => {
    const f = host({ "/api/version": { body: { version: "0.40.22" } } });
    expect(await ollamaCheck(f).version(BASE)).toBe("0.40.22");
    expect(f.seen[0]!.url).toBe("http://localhost:11434/api/version");
  });

  it("is not Ollama when /api/version is absent or the host is down", async () => {
    expect(await ollamaCheck(host({})).version(BASE)).toBeNull();
    expect(await ollamaCheck(host({ "/api/version": "throw" })).version(BASE)).toBeNull();
    expect(await ollamaCheck(host({ "/api/version": { body: { name: "x" } } })).version(BASE)).toBeNull();
  });

  it("reports capabilities, and null (unknown) when an older Ollama leaves them out", async () => {
    const f = host({ "/api/show": { body: { capabilities: ["completion", "Vision"] } } });
    expect(await ollamaCheck(f).capabilities(BASE, "qwen2.5vl:7b")).toEqual(["completion", "vision"]);
    expect(JSON.parse(f.seen[0]!.body!)).toEqual({ model: "qwen2.5vl:7b" });
    const old = host({ "/api/show": { body: { details: { family: "qwen2" } } } });
    expect(await ollamaCheck(old).capabilities(BASE, "qwen2.5:7b")).toBeNull();
    // A failed request is not the same as an absent field.
    expect(await ollamaCheck(host({ "/api/show": "throw" })).capabilities(BASE, "x")).toBe("failed");
    expect(await ollamaCheck(host({})).capabilities(BASE, "x")).toBe("failed");
  });

  it("loads with an empty prompt (no generation) and reports failure", async () => {
    const ok = host({ "/api/generate": { body: { done: true, done_reason: "load" } } });
    expect(await ollamaCheck(ok).load(BASE, "qwen2.5:7b")).toBe(true);
    // A short keep_alive: if the unload never comes (Ctrl+C, a timed-out load), it leaves on its own.
    expect(JSON.parse(ok.seen[0]!.body!)).toEqual({
      model: "qwen2.5:7b",
      prompt: "",
      stream: false,
      keep_alive: "1m",
    });
    const missing = host({ "/api/generate": { status: 404, body: { error: "model not found" } } });
    expect(await ollamaCheck(missing).load(BASE, "nope")).toBe(false);
  });

  it("unloads with keep_alive 0", async () => {
    const f = host({ "/api/generate": { body: { done: true, done_reason: "unload" } } });
    expect(await ollamaCheck(f).unload(BASE, "qwen2.5:7b")).toBe(true);
    expect(JSON.parse(f.seen[0]!.body!)).toEqual({ model: "qwen2.5:7b", keep_alive: 0 });
  });

  it("reads the window from /api/ps, never the training maximum from /api/show", async () => {
    const f = host({
      "/api/show": { body: { model_info: { "qwen2.context_length": 131072 }, capabilities: ["completion"] } },
      "/api/ps": {
        body: {
          models: [{ name: "qwen2.5:7b", context_length: 4096, size: 5_000_000_000, size_vram: 4_000_000_000 }],
        },
      },
    });
    const row = await ollamaCheck(f).loaded(BASE, "qwen2.5:7b");
    expect(row).toEqual({ window: 4096, size: 5_000_000_000, sizeVram: 4_000_000_000 });
    expect(f.seen.map((s) => new URL(s.url).pathname)).toEqual(["/api/ps"]);
  });

  it("returns null when the model is not loaded", async () => {
    const f = host({ "/api/ps": { body: { models: [{ name: "other:1b", context_length: 8192 }] } } });
    expect(await ollamaCheck(f).loaded(BASE, "qwen2.5:7b")).toBeNull();
  });

  it("says failed — never 'not loaded' — when /api/ps cannot be read", async () => {
    expect(await ollamaCheck(host({ "/api/ps": "throw" })).loaded(BASE, "m")).toBe("failed");
    expect(await ollamaCheck(host({})).loaded(BASE, "m")).toBe("failed");
    expect(await ollamaCheck(host({ "/api/ps": { body: { data: [] } } })).loaded(BASE, "m")).toBe("failed");
  });

  it("takes the smallest window when several copies are loaded", async () => {
    const f = host({
      "/api/ps": {
        body: {
          models: [
            { name: "qwen2.5:7b", context_length: 16384, size: 1, size_vram: 1 },
            { model: "qwen2.5:7b", context_length: 8192, size: 1, size_vram: 1 },
          ],
        },
      },
    });
    const row = await ollamaCheck(f).loaded(BASE, "qwen2.5:7b");
    expect(row !== null && row !== "failed" && row.window).toBe(8192);
  });
});

describe("parseOllamaPs (one definition with the extract window probe)", () => {
  it("matches names with and without :latest, case-insensitively", () => {
    const rows = parseOllamaPs(
      JSON.stringify({ models: [{ name: "Llama3.1:latest", context_length: 8192, size: 2, size_vram: 0 }] }),
      "llama3.1",
    );
    expect(rows).toEqual([{ window: 8192, size: 2, sizeVram: 0 }]);
  });

  it("is null for a body that is not an /api/ps answer", () => {
    expect(parseOllamaPs("not json", "x")).toBeNull();
    expect(parseOllamaPs(JSON.stringify({ data: [] }), "x")).toBeNull();
  });

  it("still feeds probeOllamaWindow's minimum", async () => {
    const f = host({
      "/api/ps": {
        body: {
          models: [
            { name: "m:1b", context_length: 32768 },
            { name: "m:1b", context_length: 12288 },
          ],
        },
      },
    });
    expect(await probeOllamaWindow(BASE, "m:1b", f)).toBe(12288);
  });
});

describe("modelKind", () => {
  it("decides embedding, then vision, then thinking, else text; null is unknown", () => {
    expect(modelKind(null)).toBe("unknown");
    expect(modelKind("failed")).toBe("unread");
    expect(modelKind(["embedding", "completion"])).toBe("embedding");
    expect(modelKind(["completion", "vision", "thinking"])).toBe("vision");
    expect(modelKind(["completion", "thinking"])).toBe("thinking");
    expect(modelKind(["completion", "tools"])).toBe("text");
  });
});
