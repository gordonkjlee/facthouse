/**
 * `facthouse doctor` model health. Offline: what the store and its config say
 * about extract (the last run, a failing streak, quarantined chunks, lines
 * waiting). `--online`: a scripted Ollama host answers three GETs; nothing is
 * loaded, unloaded or run. Synthetic homes and stores only; no real Ollama.
 */
import { formatDay } from "../../src/when.js";
import { describe, it, expect, afterEach, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  formatDoctor,
  doctorExitCode,
  probeStoreOnDisk,
  runDoctor,
  storeModelsOf,
  type DoctorContext,
  type StoreProbe,
} from "../../src/cli/doctor.js";
import { openDatabase, closeDatabase } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { insertEvent } from "../../src/db/sessions.js";
import {
  noteExtractRun,
  readExtractHealth,
  writeExtractLastRun,
  type ExtractLastRun,
} from "../../src/db/extract-health.js";
import { getStats } from "../../src/db/stats.js";
import { formatStats } from "../../src/cli/query.js";
import { ollamaHostRead } from "../../src/intelligence/ollama-check.js";
import { ollamaProcessor, parseOllamaPsAll, type HttpFetcher } from "../../src/intelligence/http.js";
import { displayUrl, requestUrl, resetUrlCredentialWarning, withoutCredentials } from "../../src/redact-url.js";
import { createStageRouter } from "../../src/intelligence/stage-router.js";
import { defaultServerConfig, mergeConfig } from "../../src/config.js";
import type { ServerConfig } from "../../src/types/config.js";
import { storeCommand } from "../../src/identity.js";
import { SCHEMA_VERSION } from "../../src/db/schema-version.js";

const HOME = "C:/Users/alex";
const STORE = `${HOME}/.facthouse`;
const OLLAMA = "http://localhost:11434";

const LAST_RUN: ExtractLastRun = {
  model: "http/qwen2.5:7b",
  window: 8192,
  window_source: "host-confirmed",
  lines: 490,
  ms: 49 * 60_000,
  calls: 120,
  clean: 96,
  cuts_by_rule: { prompt: 0, answer: 20, shift: 4, half: 0 },
  loops: 3,
  at: "2026-12-13T10:00:00.000Z",
};

const HTTP_MODELS = storeModelsOf(
  {
    intelligence: { provider: "cli", http: { base_url: `${OLLAMA}/v1`, model: "qwen2.5:7b" } },
    embedding: { provider: "ollama", model: "nomic-embed-text" },
  },
  {},
);

/** One tool on one store, pinned to the command line's version: the version checks are clean. */
function ctxFor(probe: StoreProbe, extra: Partial<DoctorContext> = {}): DoctorContext {
  const files: Record<string, string> = {
    [`${HOME}/.claude.json`]: JSON.stringify({
      mcpServers: { facthouse: { command: "npx", args: ["-y", "@facthouse/mcp@0.57.0"] } },
    }),
  };
  return {
    home: HOME,
    env: {},
    cwd: `${HOME}/Desktop`,
    platform: "win32",
    cliVersion: "0.57.0",
    cliStore: STORE,
    readText: (p) => (Object.prototype.hasOwnProperty.call(files, p) ? files[p]! : null),
    isDir: (p) => p.toLowerCase() === STORE.toLowerCase(),
    listDir: () => [],
    probeStore: (dir) => (dir.toLowerCase() === STORE.toLowerCase() ? probe : { provider: "sqlite", missing: true }),
    sleep: async () => {},
    ...extra,
  };
}

const healthyProbe = (extract: StoreProbe["extract"] = {}): StoreProbe => ({
  provider: "sqlite",
  schema: SCHEMA_VERSION,
  backups: 0,
  models: HTTP_MODELS,
  extract,
});

type Route = { status?: number; body: unknown } | "throw";

/** A scripted host: answers only the routes given; records every request. */
function host(routes: Record<string, Route>): HttpFetcher & {
  seen: Array<{ url: string; method: string }>;
} {
  const seen: Array<{ url: string; method: string }> = [];
  const f = (async (url, init) => {
    seen.push({ url, method: init.method });
    const r = routes[new URL(url).pathname];
    if (r === undefined) return { ok: false, status: 404, text: async () => "not found" };
    if (r === "throw") throw new Error("connection refused");
    const status = r.status ?? 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(r.body) };
  }) as HttpFetcher & { seen: typeof seen };
  f.seen = seen;
  return f;
}

const GB = 1_000_000_000;

describe("doctor model health, offline", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("reads the last run, the failing streak, quarantined chunks and lines waiting from a store, without changing it", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "fh-doctor-model-"));
    const dbPath = path.join(dir, "memory.db");
    const db = openDatabase(dbPath);
    await applySchema(db);
    const seqs: number[] = [];
    for (const content of ["The user prefers tea", "Robin moved to Leeds", "Alex works at Acme"]) {
      const e = await insertEvent(db, { client_session_id: "conv-a", event_type: "message", role: "user", content });
      seqs.push(e.sequence);
    }
    await db
      .prepare(
        `INSERT INTO extract_quarantine (kind, conversation_id, start_sequence, end_sequence, consecutive_runs,
           last_kind, first_failed_at, last_failed_at, quarantined_at)
         VALUES ('client', 'conv-a', ?, ?, 2, 'not-json', '2026-12-12T00:00:00Z', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')`,
      )
      .run(seqs[0]!, seqs[0]!);
    const stop = { kind: "context-too-small", detail: "qwen2.5:7b has a 4,096-token context window.", switchedTo: null };
    await noteExtractRun(db, { calls: 2, cleanCalls: 0, providerStop: stop }, new Date("2026-12-12T09:00:00Z"));
    await noteExtractRun(db, { calls: 2, cleanCalls: 0, providerStop: stop }, new Date("2026-12-13T09:00:00Z"));
    await writeExtractLastRun(db, LAST_RUN);
    await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    await closeDatabase(db);
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        intelligence: { http: { base_url: "http://alex:secret@localhost:11434/v1", model: "qwen2.5:7b" } },
        embedding: { provider: "ollama" },
      }),
    );
    const before = readFileSync(dbPath);
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    const version = (reader.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    reader.close();

    const probe = probeStoreOnDisk(dir, {});

    expect(probe.extract).toEqual({
      waiting: 3,
      // No extract run finished on this store and no window was chosen: not measured.
      oldest_waiting_at: null,
      as_of: null,
      // The last run predates read_by: no estimate.
      estimate_hours: null,
      quarantined: { chunks: 1, lines: 1 },
      failing: {
        since: "2026-12-12T09:00:00.000Z",
        runs: 2,
        kind: "context-too-small",
        detail: stop.detail,
        switched_to: null,
      },
      last_run: LAST_RUN,
    });
    expect(probe.models).toEqual({
      extract: "http/qwen2.5:7b",
      // HTTP opted in with no stages: extract and summarise run on it.
      chat: [{ base_url: "http://localhost:11434/v1", model: "qwen2.5:7b", stages: ["extract", "summarise"] }],
      embedding: { provider: "ollama", model: "nomic-embed-text", host: OLLAMA },
    });
    // The password in the URL is never carried into the report.
    expect(JSON.stringify(probe)).not.toContain("secret");
    // Read-only: the same bytes and the same format afterwards.
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    const after = new DatabaseSync(dbPath);
    expect((after.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(version);
    after.close();
  });

  it("does not report one failed run as failing, and reads an older store with none of these tables", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "fh-doctor-model-"));
    const db = openDatabase(path.join(dir, "memory.db"));
    await applySchema(db);
    await noteExtractRun(db, { calls: 2, cleanCalls: 0 }, new Date("2026-12-13T09:00:00Z"));
    await closeDatabase(db);
    const probe = probeStoreOnDisk(dir, {});
    expect(probe.extract).toEqual({ waiting: 0 });

    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(path.join(tmpdir(), "fh-doctor-model-"));
    const old = new DatabaseSync(path.join(dir, "memory.db"));
    old.exec("CREATE TABLE facts (id TEXT); PRAGMA user_version = 20;");
    old.close();
    const oldProbe = probeStoreOnDisk(dir, {});
    expect(oldProbe.schema).toBe(20);
    expect(oldProbe.extract).toBeUndefined();
  });

  it("names the models as this shell resolves them, and the environment can switch the provider", () => {
    expect(storeModelsOf({}, {}).chat).toEqual([]);
    expect(storeModelsOf({}, {}).extract.startsWith("cli/")).toBe(true);
    expect(storeModelsOf({}, {}).embedding).toBeUndefined();
    const doc = { intelligence: { http: { model: "qwen2.5:7b" } } };
    expect(storeModelsOf(doc, {}).chat).toHaveLength(1);
    expect(storeModelsOf(doc, { FACTHOUSE_PROVIDER: "heuristic" }).chat).toEqual([]);
    expect(storeModelsOf(doc, { FACTHOUSE_PROVIDER: "heuristic" }).extract).toBe("heuristic");
  });

  it("reports the streak, quarantine and a small window as findings, keeps the version verdict, and calls no host", async () => {
    const calls: string[] = [];
    const ctx = ctxFor(
      healthyProbe({
        waiting: 86_900,
        quarantined: { chunks: 2, lines: 30 },
        failing: { since: "2026-12-12T09:00:00.000Z", runs: 3, kind: "chunks", detail: "Every chunk failed.", switched_to: null },
        last_run: { ...LAST_RUN, window: 4096, window_source: "host-provisional" },
      }),
      {
        ollama: {
          version: async (u) => (calls.push(u), "0.40.0"),
          installed: async (u) => (calls.push(u), []),
          running: async (u) => (calls.push(u), []),
        },
      },
    );
    const report = await runDoctor(ctx);
    expect(calls).toEqual([]);
    expect(report.local_models).toBeUndefined();
    const texts = report.findings.map((f) => `${f.severity} ${f.text} | ${f.fix ?? ""}`);
    // The version verdict speaks for pins only: model warnings do not take it away.
    expect(report.findings[0]).toMatchObject({ severity: "ok", text: "Every tool found is on one exact version per store." });
    expect(texts.some((t) => t.startsWith(`warn ${STORE}: extract has failed in 3 runs in a row that tried to extract (since ${formatDay(Date.parse("2026-12-12T09:00:00.000Z"))}). Every chunk failed.`))).toBe(true);
    const q = report.findings.find((f) => f.text.includes("set aside after failing twice"));
    expect(q).toBeDefined();
    expect(q!.severity).toBe("info");
    expect(q!.text).toBe(`${STORE}: 2 chunk(s), 30 line(s) kept, set aside after failing twice.`);
    expect(q!.fix).toBe(`Re-read them: ${storeCommand("consolidate --retry-quarantine", STORE)}`);
    const w = report.findings.find((f) => f.text.includes("4,096-token context"));
    expect(w).toBeDefined();
    expect(w!.severity).toBe("warn");
    expect(w!.fix).toContain("OLLAMA_CONTEXT_LENGTH");
    // Warnings alone exit 0.
    expect(doctorExitCode(report)).toBe(0);

    const out = formatDoctor(report);
    expect(out).toContain("models: extract http/qwen2.5:7b at http://localhost:11434/v1 · embedding ollama/nomic-embed-text");
    expect(out).toContain("extract: 86,900 lines waiting · quarantined 2 chunk(s), 30 line(s) kept · failing in 3 runs in a row");
    expect(out).toContain(
      `last run ${formatDay(Date.parse(LAST_RUN.at))} · http/qwen2.5:7b · 490 lines in 49 min (≈10 lines/min) · 120 calls, 96 clean · ` +
        "24 answers not used, chunks read again · 3 lines read again after the answer looped · " +
        "window 4,096 tokens (listed by the host before the first call)",
    );
    expect(out).not.toContain("Local models");
  });

  it("says nothing about model health when the store has nothing to say", async () => {
    const report = await runDoctor(ctxFor(healthyProbe({ waiting: 0, last_run: LAST_RUN })));
    expect(report.findings.map((f) => f.severity)).toEqual(["ok"]);
  });
});

describe("doctor model health, --online against a scripted Ollama host", () => {
  const ps = (models: unknown[]) => ({ body: { models } });

  it("checks the host, the configured models and what is loaded, using only three GETs", async () => {
    const f = host({
      "/api/version": { body: { version: "0.40.0" } },
      "/api/tags": { body: { models: [{ name: "nomic-embed-text:latest" }, { name: "llava:7b" }] } },
      "/api/ps": ps([{ name: "llava:7b", size: 6 * GB, size_vram: 6 * GB, context_length: 4096 }]),
    });
    const report = await runDoctor(ctxFor(healthyProbe(), { ollama: ollamaHostRead(f) }), { online: true });

    // One host for the chat and embedding models, asked once each.
    expect(f.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      `GET ${OLLAMA}/api/version`,
      `GET ${OLLAMA}/api/tags`,
      `GET ${OLLAMA}/api/ps`,
    ]);
    expect(report.local_models).toEqual([
      {
        host: OLLAMA,
        ollama: "0.40.0",
        installed: ["nomic-embed-text:latest", "llava:7b"],
        loaded: [{ name: "llava:7b", context: 4096, processor: "100% GPU" }],
        wanted: [
          { model: "qwen2.5:7b", uses: ["extract", "summarise"], installed: false },
          { model: "nomic-embed-text", uses: ["embedding"], installed: true },
        ],
      },
    ]);
    const missing = report.findings.find((x) => x.text.startsWith("qwen2.5:7b (extract, summarise) is not installed"));
    expect(missing).toBeDefined();
    expect(missing!.severity).toBe("warn");
    expect(missing!.fix).toBe("Install it: ollama pull qwen2.5:7b");
    // Another model holds the GPU while the extract model is not loaded (finding e).
    const other = report.findings.find((x) => x.text.includes("has other models loaded now"));
    expect(other).toBeDefined();
    expect(other!.text).toContain("llava:7b (100% GPU)");
    expect(other!.fix).toContain("ollama stop llava:7b");

    const out = formatDoctor(report);
    expect(out).toContain("Local models (asked with --online)");
    expect(out).toContain("      Ollama 0.40.0");
    expect(out).toContain("      qwen2.5:7b (extract, summarise): not installed");
    expect(out).toContain("      nomic-embed-text (embedding): installed");
    expect(out).toContain("        llava:7b · 4,096-token context · 100% GPU");
  });

  it("warns when the extract model runs partly on the CPU, naming the other models and how to unload them", async () => {
    const f = host({
      "/api/version": { body: { version: "0.40.0" } },
      "/api/tags": { body: { models: [{ name: "qwen2.5:7b" }, { name: "nomic-embed-text:latest" }] } },
      "/api/ps": ps([
        { name: "qwen2.5:7b", size: 10 * GB, size_vram: 6 * GB, context_length: 8192 },
        { name: "llava:7b", size: 6 * GB, size_vram: 6 * GB },
      ]),
    });
    const report = await runDoctor(ctxFor(healthyProbe(), { ollama: ollamaHostRead(f) }), { online: true });
    const spill = report.findings.find((x) => x.text.startsWith("qwen2.5:7b is loaded"));
    expect(spill).toBeDefined();
    expect(spill!.severity).toBe("warn");
    expect(spill!.text).toBe(
      `qwen2.5:7b is loaded on ${OLLAMA} with 40%/60% CPU/GPU now, so extract is slow while it stays that way. Also loaded: llava:7b (100% GPU).`,
    );
    expect(spill!.fix).toBe("Unloading the other models frees GPU memory (ollama stop llava:7b); Facthouse does not unload them.");
    expect(report.findings.some((x) => x.text.includes("not installed"))).toBe(false);
    // Doctor only reads: nothing that loads, unloads or runs a model.
    expect(f.seen.every((s) => s.method === "GET")).toBe(true);
    expect(f.seen.some((s) => /\/api\/(generate|chat|show|pull|delete)|\/v1\//.test(s.url))).toBe(false);
  });

  it("says when the host does not answer, and how to start Ollama", async () => {
    const f = host({ "/api/version": "throw" });
    const report = await runDoctor(ctxFor(healthyProbe(), { ollama: ollamaHostRead(f) }), { online: true });
    const down = report.findings.find((x) => x.text.startsWith(`${OLLAMA} did not answer like Ollama`));
    expect(down).toBeDefined();
    expect(down!.severity).toBe("warn");
    expect(down!.text).toContain("qwen2.5:7b, nomic-embed-text could not be checked");
    expect(down!.fix).toBe("If it is Ollama, start it: open the Ollama app, or run ollama serve.");
    // Nothing more is asked of a host that is not there.
    expect(f.seen).toHaveLength(1);
    expect(report.local_models).toEqual([
      expect.objectContaining({ host: OLLAMA, ollama: null }),
    ]);
  });

  it("does not warn about another kind of host it knows by its port", async () => {
    const models = storeModelsOf({ intelligence: { http: { base_url: "http://localhost:1234/v1", model: "qwen2.5-7b-instruct" } } }, {});
    const f = host({});
    const report = await runDoctor(
      ctxFor({ ...healthyProbe(), models }, { ollama: ollamaHostRead(f) }),
      { online: true },
    );
    const note = report.findings.find((x) => x.text.startsWith("http://localhost:1234 did not answer like Ollama"));
    expect(note).toBeDefined();
    expect(note!.severity).toBe("info");
    expect(note!.text).toContain("LM Studio");
  });

  it("never reads an unreadable /api/ps as nothing loaded", async () => {
    const f = host({
      "/api/version": { body: { version: "0.40.0" } },
      "/api/tags": { body: { models: [{ name: "qwen2.5:7b" }, { name: "nomic-embed-text" }] } },
      "/api/ps": { status: 500, body: {} },
    });
    const report = await runDoctor(ctxFor(healthyProbe(), { ollama: ollamaHostRead(f) }), { online: true });
    expect(report.local_models![0]!.loaded).toBe("failed");
    expect(report.findings.some((x) => x.text === `Could not read what ${OLLAMA} has loaded.`)).toBe(true);
    expect(formatDoctor(report)).toContain("loaded now: could not be read");
  });

  it("asks no host when no store uses a local model", async () => {
    const f = host({ "/api/version": { body: { version: "0.40.0" } } });
    const report = await runDoctor(
      ctxFor({ ...healthyProbe(), models: storeModelsOf({}, {}) }, { ollama: ollamaHostRead(f) }),
      { online: true },
    );
    expect(f.seen).toEqual([]);
    expect(report.local_models).toEqual([]);
  });
});

describe("credentials in a model-host URL: requests follow the parser, print hides them", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    resetUrlCredentialWarning();
  });

  /** Every password shape from the review rounds. */
  const LEAKS: Array<[string, string]> = [
    ["digits then /", "2024/hunter2"],
    ["digits then ?", "12?ss"],
    ["digits then #", "12#ss"],
    ["digits then \\", "12\\ss"],
    ["an @", "p@ss-9x"],
    ["a /", "Zm9v/YmFy+cXV4"],
    ["a ?", "pa?ss-9x"],
    ["a #", "a#b-9x"],
    ["a \\", "a\\b-9x"],
    ["a space", "my pass-9x"],
    ["a tab", "my\tpass-9x"],
  ];

  const quiet = () => {
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(" "));
    });
    return { errors, restore: () => spy.mockRestore() };
  };

  it("requestUrl leaves a URL without credentials byte for byte, and does not warn", () => {
    const q = quiet();
    try {
      for (const url of [
        "http://localhost:11434/v1",
        "https://gw.example.com/@org/v1",
        "http://h/v1?key=a@b",
        "http://h/@acme.com/v1",
        "https://gw.example.com/v1#frag@x",
        // An empty user name is no credential to the parser.
        "http://@localhost:11434/v1",
      ]) {
        expect(requestUrl(url)).toBe(url);
      }
    } finally {
      q.restore();
    }
    expect(q.errors).toEqual([]);
  });

  it("requestUrl removes user information exactly as the URL parser reads it, and nothing else", () => {
    const q = quiet();
    try {
      expect(requestUrl("http://alex:pw@localhost:11434/v1")).toBe("http://localhost:11434/v1");
      expect(requestUrl("http://alex@localhost:11434")).toBe("http://localhost:11434");
      expect(requestUrl("HTTP://alex:pw@GPU:11434/v1")).toBe("HTTP://GPU:11434/v1");
      expect(requestUrl("http://alex:p@ss@localhost:11434/v1?x=a@b")).toBe("http://localhost:11434/v1?x=a@b");
      expect(requestUrl("http://alex:my pass@localhost:11434/v1")).toBe("http://localhost:11434/v1");
      // The host it keeps is the host the parser chose.
      expect(new URL(requestUrl("http://alex:p@ss@localhost:11434/v1")).host).toBe(
        new URL("http://alex:p@ss@localhost:11434/v1").host,
      );
      // Not credentials to the parser: the request goes where it would anyway.
      expect(requestUrl("http://admin:2024/hunter2@gpu-box:11434/v1")).toBe(
        "http://admin:2024/hunter2@gpu-box:11434/v1",
      );
      expect(requestUrl("alex:pw@localhost:11434")).toBe("alex:pw@localhost:11434");
      expect(requestUrl("http://admin:a#b@gpu-box:11434")).toBe("http://admin:a#b@gpu-box:11434");
    } finally {
      q.restore();
    }
    // Warned once, and only because something was removed; never with the secret.
    expect(q.errors).toHaveLength(1);
    expect(q.errors[0]).toContain("not supported and were ignored");
    expect(q.errors[0]).not.toMatch(/alex|\bpw\b|my pass|p@ss|localhost/);
  });

  it("displayUrl hides everything through the last @", () => {
    expect(displayUrl("http://localhost:11434/v1")).toBe("http://localhost:11434/v1");
    expect(displayUrl("alex:pw@localhost:11434")).toBe("localhost:11434");
    for (const [, pw] of LEAKS) {
      expect(displayUrl(`http://admin:${pw}@gpu-box:11434/v1`)).toBe("http://gpu-box:11434/v1");
      expect(displayUrl(`admin:${pw}@gpu-box:11434`)).toBe("gpu-box:11434");
    }
  });

  it.each(LEAKS)("a password with %s never reaches anything doctor prints or logs", async (_what, pw) => {
    const q = quiet();
    let report;
    const f = host({
      "/api/version": { body: { version: "0.40.0" } },
      "/api/tags": { body: { models: [] } },
      "/api/ps": { body: { models: [] } },
    });
    const chatUrl = `http://admin:${pw}@gpu-box:11434/v1`;
    try {
      const models = storeModelsOf(
        {
          intelligence: { http: { base_url: chatUrl, model: "qwen2.5:7b" } },
          embedding: { provider: "ollama", host: `bob:${pw}@gpu-box:11434` },
        },
        {},
      );
      expect(models.chat[0]!.base_url).toBe("http://gpu-box:11434/v1");
      expect(models.embedding!.host).toBe("gpu-box:11434");
      report = await runDoctor(ctxFor({ ...healthyProbe(), models }, { ollama: ollamaHostRead(f) }), {
        online: true,
      });
    } finally {
      q.restore();
    }
    // The GETs go where the engine's own requests go.
    expect(f.seen.some((x) => x.url.startsWith(`${requestUrl(chatUrl).replace(/\/v1$/, "")}/api/`))).toBe(true);
    expect(report.local_models!.map((h) => h.host).sort()).toEqual(["gpu-box:11434", "http://gpu-box:11434"]);
    for (const printed of [formatDoctor(report), JSON.stringify(report), ...q.errors]) {
      expect(printed).not.toContain(pw);
      expect(printed).not.toContain("admin");
      expect(printed).not.toContain("bob");
    }
    expect(formatDoctor(report)).toContain("gpu-box:11434");
  });

  it("asks each request host itself, even when two print the same", async () => {
    // Two Ollama hosts; only the real one at localhost has the embedding model.
    const seen: Array<{ url: string; method: string }> = [];
    const f = (async (url: string, init: { method: string }) => {
      seen.push({ url, method: init.method });
      const mine = url.startsWith("http://localhost:11434/");
      const body = url.endsWith("/api/version")
        ? { version: "0.40.0" }
        : url.endsWith("/api/tags")
          ? { models: mine ? [{ name: "nomic-embed-text:latest" }] : [] }
          : { models: [] };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    }) as unknown as HttpFetcher & { seen: typeof seen };
    f.seen = seen;
    const q = quiet();
    let report;
    try {
      const models = storeModelsOf(
        {
          intelligence: { http: { base_url: "http://127.0.0.9:9/p@localhost:11434/v1", model: "qwen2.5:7b" } },
          embedding: { provider: "ollama", host: "http://localhost:11434" },
        },
        {},
      );
      report = await runDoctor(ctxFor({ ...healthyProbe(), models }, { ollama: ollamaHostRead(f) }), {
        online: true,
      });
    } finally {
      q.restore();
    }
    const asked = f.seen.map((x) => x.url);
    // Each entry's three GETs go to its own request host.
    for (const root of ["http://127.0.0.9:9/p@localhost:11434", "http://localhost:11434"]) {
      expect(asked.filter((u) => u.startsWith(`${root}/api/`)).map((u) => u.slice(root.length))).toEqual([
        "/api/version",
        "/api/tags",
        "/api/ps",
      ]);
    }
    expect(report.local_models).toHaveLength(2);
    // The embedding model is judged on the host that has it.
    const embed = report.local_models!.find((h) => h.wanted.some((w) => w.uses.includes("embedding")));
    expect(embed).toBeDefined();
    expect(embed!.wanted.find((w) => w.uses.includes("embedding"))!.installed).toBe(true);
    // Both print in display form only.
    for (const h of report.local_models!) expect(h.host).toBe("http://localhost:11434");
    expect(JSON.stringify(report)).not.toContain("127.0.0.9");
  });

  it("builds stored extract details from the clean URL (the real router path)", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const config = mergeConfig<ServerConfig>(defaultServerConfig(), {
        intelligence: { provider: "http", http: { base_url: "http://admin:2024/hunter2@gpu-box:11434/v1" } },
      });
      const notFound = (async () => ({ ok: false, status: 404, text: async () => "" })) as unknown as HttpFetcher;
      const router = createStageRouter(config.intelligence, { env: {}, fetch: notFound });
      const out = await router.extractFactsFromEvents([], [], undefined, undefined, undefined);
      expect(out.degradedDetail).toBe("No chat model to use at http://gpu-box:11434/v1. Set intelligence.http.model.");
    } finally {
      spy.mockRestore();
    }
  });

  it("withoutCredentials leaves model ids, emails and an @ in a URL's path alone", () => {
    for (const text of [
      "claude-sonnet-4@20250514 refused the prompt",
      "@cf/meta/llama-3.1-8b-instruct is not installed",
      "write to admin@example.com",
      "see (http://host/x@y) now",
      "http://gpu-box/v1/@team answered",
    ]) {
      expect(withoutCredentials(text)).toBe(text);
    }
    // What it is for: user information in someone else's text.
    expect(withoutCredentials("at http://admin:2024/hunter2@gpu-box:11434/v1.")).toBe("at http://gpu-box:11434/v1.");
    expect(withoutCredentials("at http://alex:p@ss@gpu:11434/v1.")).toBe("at http://gpu:11434/v1.");
    expect(withoutCredentials("at http://ss@gpu:11434/v1.")).toBe("at http://gpu:11434/v1.");
    expect(withoutCredentials("at alex:secret@gpu:11434/v1.")).toBe("at gpu:11434/v1.");
    expect(withoutCredentials("fetch failed: http://alice:my%20pass@127.0.0.1:9/v1")).toBe(
      "fetch failed: http://127.0.0.1:9/v1",
    );
    // The configured URL, quoted as written (a space in its password), goes first.
    const configured = "http://alice:my pass@127.0.0.1:9/v1";
    expect(withoutCredentials(`failed: ${configured}/chat/completions`, [configured])).toBe(
      "failed: http://127.0.0.1:9/v1/chat/completions",
    );
  });

  it.each([
    // 0.57.0 cut a password at its first "@": "http://alex:p@ss@gpu…" was stored as this.
    ["a password cut at its first @", "No chat model to use at http://ss@gpu:11434/v1. Set intelligence.http.model.", "ss@"],
    // …and did not redact a URL with no scheme at all.
    ["a URL with no scheme", "No chat model to use at alex:secret@gpu:11434/v1. Set intelligence.http.model.", "secret"],
    ["a password with digits then /", "No chat model to use at http://admin:2024/hunter2@gpu:11434/v1. Set intelligence.http.model.", "hunter2"],
  ])("redacts a stored extract detail written by an older Facthouse (%s), for doctor and stats", async (_what, stored, leak) => {
    dir = mkdtempSync(path.join(tmpdir(), "fh-doctor-model-"));
    const db = openDatabase(path.join(dir, "memory.db"));
    await applySchema(db);
    const legacy = {
      since: "2026-12-12T09:00:00.000Z",
      runs: 2,
      kind: "unreachable",
      detail: stored,
      switched_to: null,
      updated_at: "2026-12-13T09:00:00.000Z",
    };
    await db
      .prepare(`INSERT INTO store_meta (key, value) VALUES ('extract_health', ?)`)
      .run(JSON.stringify(legacy));
    // Every reader goes through the one parser.
    const h = await readExtractHealth(db);
    expect(h).not.toBeNull();
    expect(h!.detail).toBe("No chat model to use at gpu:11434/v1. Set intelligence.http.model.".replace(
      "at gpu",
      stored.includes("http://") ? "at http://gpu" : "at gpu",
    ));
    const statsText = formatStats(await getStats(db), dir);
    expect(statsText).toContain("gpu:11434/v1");
    expect(statsText).not.toContain(leak);
    await closeDatabase(db);

    const probe = probeStoreOnDisk(dir, {});
    expect(probe.extract!.failing!.detail).toBe(h!.detail);
    const report = await runDoctor(ctxFor(probe));
    for (const printed of [formatDoctor(report), JSON.stringify(report)]) {
      expect(printed).toContain("gpu:11434/v1");
      expect(printed).not.toContain(leak);
    }
  });

  it("reads no API key while naming the embedding model", () => {
    const read: string[] = [];
    const env = new Proxy({} as Record<string, string | undefined>, {
      get(_t, key) {
        if (typeof key === "string") read.push(key);
        return key === "VOYAGE_API_KEY" || key === "ACME_EMBED_KEY" ? "sk-should-not-be-read" : undefined;
      },
      has: () => false,
    });
    const models = storeModelsOf({ embedding: { provider: "voyage", api_key_env: "ACME_EMBED_KEY" } }, env);
    expect(models.embedding).toEqual({ provider: "voyage", model: "voyage-4-lite" });
    expect(read.filter((k) => /KEY/i.test(k) || k === "ACME_EMBED_KEY")).toEqual([]);
    expect(JSON.stringify(models)).not.toContain("sk-should-not-be-read");
  });
});

describe("what `ollama ps` calls PROCESSOR", () => {
  it("matches Ollama's own column", () => {
    expect(ollamaProcessor({ size: 10, sizeVram: 10 })).toBe("100% GPU");
    expect(ollamaProcessor({ size: 10, sizeVram: 0 })).toBe("100% CPU");
    expect(ollamaProcessor({ size: 100, sizeVram: 52 })).toBe("48%/52% CPU/GPU");
    expect(ollamaProcessor({ size: null, sizeVram: 5 })).toBeNull();
    expect(ollamaProcessor({ size: 5, sizeVram: 9 })).toBeNull();
  });

  it("lists every loaded model with its name", () => {
    expect(
      parseOllamaPsAll(JSON.stringify({ models: [{ model: "qwen2.5:7b", size: 4, size_vram: 4 }, { size: 1 }] })),
    ).toEqual([{ name: "qwen2.5:7b", window: null, size: 4, sizeVram: 4 }]);
    expect(parseOllamaPsAll("not json")).toBeNull();
    expect(parseOllamaPsAll(JSON.stringify({ data: [] }))).toBeNull();
  });
});
