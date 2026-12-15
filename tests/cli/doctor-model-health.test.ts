/**
 * `facthouse doctor` model health. Offline: what the store and its config say
 * about extract (the last run, a failing streak, quarantined chunks, lines
 * waiting). `--online`: a scripted Ollama host answers three GETs; nothing is
 * loaded, unloaded or run. Synthetic homes and stores only; no real Ollama.
 */
import { describe, it, expect, afterEach } from "vitest";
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
import { ollamaProcessor, parseOllamaPsAll, printableUrl, type HttpFetcher } from "../../src/intelligence/http.js";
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
    expect(texts.some((t) => t.startsWith(`warn ${STORE}: extract has failed in 3 runs in a row that tried to extract (since 2026-12-12). Every chunk failed.`))).toBe(true);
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
      "last run 2026-12-13 · http/qwen2.5:7b · 490 lines in 49 min (≈10 lines/min) · 120 calls, 96 clean · " +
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

  it("asks the host at the URL as configured, credentials included, and never prints them", async () => {
    const models = storeModelsOf(
      {
        intelligence: { http: { base_url: "http://alex:s3cr3t-pw@localhost:11434/v1", model: "qwen2.5:7b" } },
        embedding: { provider: "ollama", host: "http://alex:s3cr3t-pw@localhost:11434" },
      },
      {},
    );
    const f = host({
      "/api/version": { body: { version: "0.40.0" } },
      "/api/tags": { body: { models: [{ name: "nomic-embed-text:latest" }] } },
      "/api/ps": ps([{ name: "llava:7b", size: 6 * GB, size_vram: 6 * GB }]),
    });
    const report = await runDoctor(ctxFor({ ...healthyProbe(), models }, { ollama: ollamaHostRead(f) }), {
      online: true,
    });
    // The user's own host: the requests carry what they configured.
    expect(f.seen.map((x) => x.url)).toEqual([
      "http://alex:s3cr3t-pw@localhost:11434/api/version",
      "http://alex:s3cr3t-pw@localhost:11434/api/tags",
      "http://alex:s3cr3t-pw@localhost:11434/api/ps",
    ]);
    // Findings name the host (a model is missing) without the credentials.
    expect(report.findings.some((x) => x.text.includes("is not installed on http://localhost:11434"))).toBe(true);
    for (const printed of [formatDoctor(report), JSON.stringify(report), JSON.stringify(models)]) {
      expect(printed).toContain("localhost:11434");
      expect(printed).not.toContain("s3cr3t-pw");
      expect(printed).not.toContain("alex:");
    }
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

describe("credentials never reach what doctor prints", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("printableUrl removes a user name and password up to the last @ before the path, with or without a scheme", () => {
    expect(printableUrl("http://localhost:11434/v1")).toBe("http://localhost:11434/v1");
    expect(printableUrl("http://alex:pw@localhost:11434/v1")).toBe("http://localhost:11434/v1");
    expect(printableUrl("http://alex@localhost:11434")).toBe("http://localhost:11434");
    // A raw @ inside a password is valid: a URL parser reads the host after the last one.
    expect(new URL("http://alex:p@ss@localhost:11434/v1").hostname).toBe("localhost");
    expect(printableUrl("http://alex:p@ss@localhost:11434/v1")).toBe("http://localhost:11434/v1");
    expect(printableUrl("alex:pw@localhost:11434")).toBe("localhost:11434");
    expect(printableUrl("alex:p@ss@localhost:11434/v1")).toBe("localhost:11434/v1");
    // An @ in the path is not a credential.
    expect(printableUrl("https://proxy.example/v1/@team")).toBe("https://proxy.example/v1/@team");
    expect(printableUrl("HTTP://alex:pw@GPU:11434/v1")).toBe("HTTP://GPU:11434/v1");
    // A raw "/", "?" or "#" in a password: no parser accepts it, and none of it is printed.
    expect(printableUrl("http://alice:Zm9v/YmFy+cXV4@gpu:11434/v1")).toBe("http://gpu:11434/v1");
    expect(printableUrl("http://bob:a#b@gpu:11434")).toBe("http://gpu:11434");
    expect(printableUrl("http://u:pa?ss@h")).toBe("http://h");
  });

  it.each([
    ["/", "Zm9v/YmFy+cXV4"],
    ["?", "pa?ss-9x"],
    ["#", "a#b-9x"],
  ])("keeps a password with a raw %s out of everything doctor prints", async (_c, pw) => {
    const models = storeModelsOf(
      {
        intelligence: { http: { base_url: `http://alice:${pw}@gpu:11434/v1`, model: "qwen2.5:7b" } },
        embedding: { provider: "ollama", host: `http://bob:${pw}@gpu:11434` },
      },
      {},
    );
    expect(models.chat[0]!.base_url).toBe("http://gpu:11434/v1");
    expect(models.embedding!.host).toBe("http://gpu:11434");
    const seen: string[] = [];
    const f = (async (url: string) => {
      seen.push(url);
      throw new TypeError(`Request cannot be constructed from a URL that includes credentials: ${url}`);
    }) as unknown as HttpFetcher;
    const report = await runDoctor(ctxFor({ ...healthyProbe(), models }, { ollama: ollamaHostRead(f) }), {
      online: true,
    });
    // Asked as configured.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((u) => u.includes(pw))).toBe(true);
    expect(report.local_models!.map((h) => h.host)).toEqual(["http://gpu:11434"]);
    for (const printed of [formatDoctor(report), JSON.stringify(report)]) {
      expect(printed).toContain("gpu:11434");
      expect(printed).not.toContain(pw);
      expect(printed).not.toContain("alice");
      expect(printed).not.toContain("bob");
    }
  });

  it("keeps a password with @ out of doctor's text, JSON, hosts, models and a stored extract detail", async () => {
    const SECRET = "p@ss-9x";
    const chatUrl = `http://alex:${SECRET}@localhost:11434/v1`;
    const embedHost = `alex:${SECRET}@localhost:11434`;
    // The stored detail comes from the real router: no chat model at the host.
    const config = mergeConfig<ServerConfig>(defaultServerConfig(), {
      intelligence: { provider: "http", http: { base_url: chatUrl } },
    });
    const notFound = (async () => ({ ok: false, status: 404, text: async () => "" })) as unknown as HttpFetcher;
    const router = createStageRouter(config.intelligence, { env: {}, fetch: notFound });
    const out = await router.extractFactsFromEvents([], [], undefined, undefined, undefined);
    expect(out.degradedDetail).toBeDefined();
    expect(out.degradedDetail).toContain("localhost:11434");
    expect(out.degradedDetail).not.toContain(SECRET);

    dir = mkdtempSync(path.join(tmpdir(), "fh-doctor-model-"));
    const db = openDatabase(path.join(dir, "memory.db"));
    await applySchema(db);
    const stop = { kind: "unreachable", detail: out.degradedDetail!, switchedTo: null };
    await noteExtractRun(db, { calls: 1, cleanCalls: 0, providerStop: stop }, new Date("2026-12-12T09:00:00Z"));
    await noteExtractRun(db, { calls: 1, cleanCalls: 0, providerStop: stop }, new Date("2026-12-13T09:00:00Z"));
    await closeDatabase(db);
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        intelligence: { http: { base_url: chatUrl, model: "qwen2.5:7b" } },
        embedding: { provider: "ollama", host: embedHost },
      }),
    );
    const probe = probeStoreOnDisk(dir, {});
    expect(probe.models!.chat[0]!.base_url).toBe("http://localhost:11434/v1");
    expect(probe.models!.embedding!.host).toBe("localhost:11434");
    expect(probe.extract!.failing!.detail).toBe(out.degradedDetail);

    const f = host({
      "/api/version": { body: { version: "0.40.0" } },
      "/api/tags": { body: { models: [] } },
      "/api/ps": { body: { models: [] } },
    });
    const report = await runDoctor(ctxFor(probe, { ollama: ollamaHostRead(f) }), { online: true });
    // Requests carry what was configured.
    expect(f.seen.some((x) => x.url.includes(SECRET))).toBe(true);
    expect(report.local_models!.map((h) => h.host).sort()).toEqual(["http://localhost:11434", "localhost:11434"]);
    for (const printed of [formatDoctor(report), JSON.stringify(report)]) {
      expect(printed).toContain("localhost:11434");
      expect(printed).not.toContain(SECRET);
      expect(printed).not.toContain("ss-9x");
      expect(printed).not.toContain("alex:");
    }
  });

  it.each([
    // 0.57.0 cut a password at its first "@": "http://alex:p@ss@gpu…" was stored as this.
    ["a password cut at its first @", "No chat model to use at http://ss@gpu:11434/v1. Set intelligence.http.model.", "ss@"],
    // …and did not redact a URL with no scheme at all.
    ["a URL with no scheme", "No chat model to use at alex:secret@gpu:11434/v1. Set intelligence.http.model.", "secret"],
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
