/**
 * fix/http-stage-reply-shapes: a local model's classify, reconcile,
 * supersede or summarise reply of the wrong shape must not lose an
 * integrate run.
 *
 * Measured on main before 0.60.3: an HTTP classify answering
 * `{"classifications":[null]}` made `consolidate --integrate` exit 1 with the
 * facts left pending; the next run asks the same model the same question, so
 * a store can stay stuck. HTTP sends JSON mode, not a schema, so nothing but
 * the engine checks the reply's shape (the `claude` CLI enforces its
 * `--json-schema`).
 *
 * The rule these tests hold (code.md § Local models, "A model reply is data,
 * not a typed value"): each stage reply is checked once against one shape; an
 * unusable item is never thrown on, never given an invented value, and its
 * fact still integrates:
 * - classify: a row that is not `{id: string, domain: usable string}` is no
 *   answer for that fact, so the built-in rules route it, counted as a rules
 *   fallback (said once after the run);
 * - reconcile / supersede: an unusable decision is no decision;
 * - summarise: an unusable summary keeps the rolling summary (the rules'
 *   summary carries the prior forward); threads that are not strings are not
 *   stored.
 *
 * Synthetic store, a fake OpenAI-compatible host, a fake `claude` that never
 * calls a model. Alex / Acme / Initech only.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/db/connection.js";
import type { HttpFetcher } from "../../src/intelligence/http.js";
import type { IntelligenceConfig } from "../../src/types/config.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { createStageRouter } = await import("../../src/intelligence/stage-router.js");

// ---------------------------------------------------------------------------
// The store and the replies
// ---------------------------------------------------------------------------

/** Integrated before the run under test, so reconcile and supersede have something to compare. */
const ACME_FACT = "Alex works at Acme as a data engineer";
/** Pending, hinted `work`: goes straight to reconcile and supersede. */
const INITECH_FACT = "Alex now works at Initech as a data engineer";
/** Pending, no hint: goes to classify. */
const SAM_FACT = "Sam leads the platform team at Initech";
const PRIOR_SUMMARY = "Alex works at Acme.";

type Stage = "classify" | "entities" | "reconcile" | "supersede" | "summarise" | "extract";

function stageOf(prompt: string): Stage {
  if (prompt.startsWith("You route already-extracted facts")) return "classify";
  if (prompt.startsWith("You identify the named things")) return "entities";
  if (prompt.startsWith("You decide whether a candidate fact")) return "reconcile";
  if (prompt.startsWith("You detect whether a new fact supersedes")) return "supersede";
  if (prompt.startsWith("You summarise")) return "summarise";
  return "extract";
}

type Input = { facts?: Array<{ id: string }>; candidates?: Array<{ id: string }>; new?: Array<{ id: string }> };

/** Well-formed answers: work, no entities, add, no supersession, a summary. */
const WELL_FORMED: Record<Stage, (input: Input) => unknown> = {
  classify: (input) => ({
    classifications: (input.facts ?? []).map((f) => ({ id: f.id, domain: "work", subdomain: null })),
  }),
  entities: (input) => ({ facts: (input.facts ?? []).map((f) => ({ id: f.id, entities: [] })) }),
  reconcile: (input) => ({ decisions: (input.candidates ?? []).map((c) => ({ id: c.id, decision: "add" })) }),
  supersede: () => ({ supersessions: [] }),
  summarise: () => ({ summary: "Alex moved from Acme to Initech; Sam leads a team there.", openThreads: [] }),
  extract: () => ({ facts: [] }),
};

type Replies = Partial<Record<Stage, (input: Input) => unknown>>;

function answerFor(prompt: string, replies: Replies): { stage: Stage; content: unknown } {
  const stage = stageOf(prompt);
  const at = prompt.indexOf("INPUT:");
  const input = (at >= 0 ? JSON.parse(prompt.slice(at + "INPUT:".length)) : {}) as Input;
  return { stage, content: (replies[stage] ?? WELL_FORMED[stage])(input) };
}

/** The malformed replies under test. Each is one reply a small local model can send in JSON mode. */
const CASES: Array<{ name: string; stage: Stage; reply: (input: Input) => unknown }> = [
  // The measured crash.
  { name: "classify answers [null]", stage: "classify", reply: () => ({ classifications: [null] }) },
  {
    name: "classify answers a number for domain",
    stage: "classify",
    reply: (input) => ({ classifications: (input.facts ?? []).map((f) => ({ id: f.id, domain: 7 })) }),
  },
  {
    name: "classify answers a list for domain",
    stage: "classify",
    reply: (input) => ({ classifications: (input.facts ?? []).map((f) => ({ id: f.id, domain: ["work"] })) }),
  },
  {
    name: "classify answers an object for subdomain",
    stage: "classify",
    reply: (input) => ({
      classifications: (input.facts ?? []).map((f) => ({ id: f.id, domain: "work", subdomain: { name: "eng" } })),
    }),
  },
  { name: "reconcile answers [null]", stage: "reconcile", reply: () => ({ decisions: [null] }) },
  { name: "reconcile answers a string", stage: "reconcile", reply: () => ({ decisions: ["add"] }) },
  { name: "supersede answers [null]", stage: "supersede", reply: () => ({ supersessions: [null] }) },
  { name: "supersede answers a string", stage: "supersede", reply: () => ({ supersessions: ["replace"] }) },
];

/** What a run that survives leaves behind, whatever reply it got. */
interface StoreState {
  facts: Array<{ content: string; domain: unknown; subdomain: unknown }>;
  pending: number;
}

async function readState(db: Db): Promise<StoreState> {
  const facts = (await db
    .prepare(`SELECT content, domain, subdomain FROM facts ORDER BY content`)
    .all()) as Array<{ content: string; domain: unknown; subdomain: unknown }>;
  const pending = (await db
    .prepare(`SELECT count(*) AS n FROM session_facts WHERE consolidation_id IS NULL`)
    .get()) as { n: number | string };
  return { facts, pending: Number(pending.n) };
}

function expectBothIntegrated(state: StoreState): void {
  expect(state.pending, "no fact is left pending").toBe(0);
  const contents = state.facts.map((f) => f.content);
  expect(contents).toContain(INITECH_FACT);
  expect(contents).toContain(SAM_FACT);
  for (const f of state.facts) {
    expect(typeof f.domain, `domain of "${f.content}" is text`).toBe("string");
    expect(f.subdomain === null || typeof f.subdomain === "string", `subdomain of "${f.content}" is text or null`).toBe(
      true,
    );
  }
}

const INTEGRATE = { copy: false, extract: false, integrate: true } as const;

/** ACME_FACT integrated (with a rolling summary), then INITECH_FACT and SAM_FACT pending in the same session. */
async function seed(db: Db): Promise<string> {
  const session = await createSession(db, { source_tool: "test", project: null });
  await insertSessionFact(db, {
    session_id: session.id,
    content: ACME_FACT,
    source_origin: "inferred",
    domain_hint: "work",
    consolidation_id: null,
    source_quality: "http",
  });
  const first = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, INTEGRATE);
  expect(first.factsIntegrated, "precondition: the existing fact is integrated").toBe(1);
  await db.prepare(`UPDATE consolidations SET summary = ? WHERE session_id = ?`).run(PRIOR_SUMMARY, session.id);
  await insertSessionFact(db, {
    session_id: session.id,
    content: INITECH_FACT,
    source_origin: "inferred",
    domain_hint: "work",
    consolidation_id: null,
    source_quality: "http",
  });
  await insertSessionFact(db, {
    session_id: session.id,
    content: SAM_FACT,
    source_origin: "inferred",
    consolidation_id: null,
    source_quality: "http",
  });
  return session.id;
}

async function latestConsolidation(
  db: Db,
  sessionId: string,
): Promise<{ summary: string | null; open_threads: string | null }> {
  const row = (await db
    .prepare(
      `SELECT summary, open_threads FROM consolidations WHERE session_id = ?
        ORDER BY created_at DESC, last_event_sequence DESC LIMIT 1`,
    )
    .get(sessionId)) as { summary: string | null; open_threads: string | null };
  return row;
}

// ---------------------------------------------------------------------------
// In process: the real HTTP provider behind the stage router, a fake fetch
// ---------------------------------------------------------------------------

const BASE_URL = "http://127.0.0.1:9/v1";

const ALL_HTTP: IntelligenceConfig = {
  provider: "http",
  api_key: null,
  http: { base_url: BASE_URL, model: "qwen2.5:7b", timeout_ms: 5_000 },
  stages: {
    extract: { provider: "http" },
    summarise: { provider: "http" },
    reconcile: { provider: "http" },
    supersede: { provider: "http" },
  },
} as IntelligenceConfig;

function fakeFetch(replies: Replies, asked: Stage[] = []): HttpFetcher {
  return async (url, init) => {
    if (!String(url).endsWith("/chat/completions")) {
      return { ok: false, status: 404, async text() { return "{}"; } };
    }
    const prompt = String(JSON.parse(init.body ?? "{}").messages?.[0]?.content ?? "");
    const { stage, content } = answerFor(prompt, replies);
    asked.push(stage);
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        });
      },
    };
  };
}

function router(replies: Replies, asked: Stage[] = []) {
  return createStageRouter(ALL_HTTP, {
    heuristic: createHeuristicProvider(PERSONAL_VOCABULARY),
    vocabulary: PERSONAL_VOCABULARY,
    fetch: fakeFetch(replies, asked),
    sleep: async () => {},
    env: {},
  });
}

describe("integrate keeps its facts when a local model's stage reply has the wrong shape (SQLite)", () => {
  let db: Db;
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db = openDatabase(":memory:");
    await applySchema(db);
  });
  afterEach(async () => {
    await closeDatabase(db);
    vi.restoreAllMocks();
  });

  for (const c of CASES) {
    it(`${c.name}: both facts integrate`, async () => {
      await seed(db);
      const asked: Stage[] = [];
      const result = await consolidate(db, router({ [c.stage]: c.reply }, asked) as never, undefined, null, INTEGRATE);
      expect(asked, `precondition: the ${c.stage} stage was asked`).toContain(c.stage);
      expect(result.factsIntegrated).toBe(2);
      expectBothIntegrated(await readState(db));
    });
  }

  it("classify rows that are not usable are routed by the rules and counted, the usable ones keep the model's domain", async () => {
    await seed(db);
    const result = await consolidate(
      db,
      router({
        classify: (input) => ({
          classifications: [null, 7, "work", { domain: "work" }, ...(input.facts ?? []).map((f) => ({ id: f.id, domain: 7 }))],
        }),
      }) as never,
      undefined,
      null,
      INTEGRATE,
    );
    expect(result.factsIntegrated).toBe(2);
    expect(result.rulesFallback, "the classify fact the model gave no usable row for is counted").toEqual({
      classify: 1,
      entities: 0,
      timedOut: false,
    });
  });

  it("well-formed replies (control): the model's domain, no rules fallback", async () => {
    await seed(db);
    const result = await consolidate(db, router({}) as never, undefined, null, INTEGRATE);
    expect(result.factsIntegrated).toBe(2);
    expect(result.rulesFallback ?? null).toBeNull();
    const sam = (await readState(db)).facts.find((f) => f.content === SAM_FACT);
    expect(sam?.domain).toBe("work");
  });

  it("an unusable reconcile decision is no decision: the fact is added, not dropped as a duplicate", async () => {
    await seed(db);
    const result = await consolidate(
      db,
      router({ reconcile: () => ({ decisions: [{ id: "x", decision: 7 }] }) }) as never,
      undefined,
      null,
      INTEGRATE,
    );
    expect(result.factsIntegrated).toBe(2);
  });

  it("summarise: threads that are not strings are not stored", async () => {
    const sessionId = await seed(db);
    const result = await consolidate(
      db,
      router({
        summarise: () => ({ summary: "Alex moved to Initech.", openThreads: [null, 7, { t: 1 }, "Ask Sam about the team"] }),
      }) as never,
      undefined,
      null,
      INTEGRATE,
    );
    expect(result.factsIntegrated).toBe(2);
    const row = await latestConsolidation(db, sessionId);
    expect(row.summary).toBe("Alex moved to Initech.");
    expect(JSON.parse(row.open_threads ?? "null")).toEqual(["Ask Sam about the team"]);
  });

  it("summarise: a blank summary keeps the rolling summary", async () => {
    const sessionId = await seed(db);
    await consolidate(
      db,
      router({ summarise: () => ({ summary: "   ", openThreads: [] }) }) as never,
      undefined,
      null,
      INTEGRATE,
    );
    const row = await latestConsolidation(db, sessionId);
    expect(row.summary ?? "", "the prior rolling summary is carried forward").toContain(PRIOR_SUMMARY);
  });
});

describe("the same rule for an MCP client's model (sampling): no schema there either", () => {
  let db: Db;
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db = openDatabase(":memory:");
    await applySchema(db);
  });
  afterEach(async () => {
    await closeDatabase(db);
    vi.restoreAllMocks();
  });

  /** A client whose model answers each stage by its system prompt. */
  function samplingClient(replies: Replies, asked: Stage[] = []) {
    return {
      getClientCapabilities: () => ({ sampling: {} }),
      createMessage: async (req: { systemPrompt: string; messages: Array<{ content: { text: string } }> }) => {
        const sp = req.systemPrompt;
        const stage: Stage = sp.startsWith("You classify user facts")
          ? "classify"
          : sp.startsWith("You extract the named things")
            ? "entities"
            : sp.startsWith("You decide whether")
              ? "reconcile"
              : sp.startsWith("You detect whether")
                ? "supersede"
                : sp.startsWith("You maintain a rolling summary")
                  ? "summarise"
                  : "extract";
        asked.push(stage);
        const reply = replies[stage];
        // Classify sends `Classify these facts:\n[{id, …}]`; the rest are read whole.
        const text = req.messages[0]?.content.text ?? "";
        const at = text.indexOf("[");
        const input: Input = stage === "classify" && at >= 0 ? { facts: JSON.parse(text.slice(at, text.lastIndexOf("]") + 1)) } : {};
        const content =
          reply?.(input) ??
          (stage === "classify"
            ? []
            : stage === "entities"
              ? {}
              : stage === "reconcile"
                ? { decision: "add" }
                : stage === "supersede"
                  ? null
                  : { summary: "Alex moved to Initech.", openThreads: [] });
        return { content: { type: "text", text: JSON.stringify(content) } };
      },
    };
  }

  it("classify answers a number for domain: both facts integrate", async () => {
    await seed(db);
    const { createSamplingProvider } = await import("../../src/intelligence/sampling.js");
    const asked: Stage[] = [];
    const provider = createSamplingProvider(
      samplingClient({ classify: (input) => (input.facts ?? []).map((f) => ({ id: f.id, domain: 7 })) }, asked) as never,
      createHeuristicProvider(PERSONAL_VOCABULARY),
      PERSONAL_VOCABULARY,
    );
    const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
    expect(asked, "precondition: the classify stage was asked").toContain("classify");
    expect(result.factsIntegrated).toBe(2);
    expectBothIntegrated(await readState(db));
  });

  it("summarise: threads that are not strings are not stored", async () => {
    const sessionId = await seed(db);
    const { createSamplingProvider } = await import("../../src/intelligence/sampling.js");
    const provider = createSamplingProvider(
      samplingClient({
        summarise: () => ({ summary: "Alex moved to Initech.", openThreads: [null, 7, "Ask Sam about the team"] }),
      }) as never,
      createHeuristicProvider(PERSONAL_VOCABULARY),
      PERSONAL_VOCABULARY,
    );
    await consolidate(db, provider as never, undefined, null, INTEGRATE);
    const row = await latestConsolidation(db, sessionId);
    expect(JSON.parse(row.open_threads ?? "null")).toEqual(["Ask Sam about the team"]);
  });
});

describe("the same replies on Postgres (PGlite)", () => {
  afterEach(() => vi.restoreAllMocks());

  const PG_CASES: Array<{ name: string; stage: Stage; reply: (input: Input) => unknown }> = [
    ...CASES.filter((c) => c.name === "classify answers [null]" || c.name === "supersede answers [null]"),
    {
      name: "classify answers a domain with a NUL",
      stage: "classify",
      reply: (input) => ({ classifications: (input.facts ?? []).map((f) => ({ id: f.id, domain: "wo\u0000rk" })) }),
    },
    {
      name: "classify answers a 3000-character domain",
      stage: "classify",
      reply: (input) => ({
        classifications: (input.facts ?? []).map((f) => ({ id: f.id, domain: varied(3000, 7) })),
      }),
    },
    {
      name: "supersede answers a reason with a NUL",
      stage: "supersede",
      reply: (input) => ({
        supersessions: (input.new ?? []).map((n) => ({
          new_id: n.id,
          existing_id: EXISTING_ID_PLACEHOLDER,
          reason: "moved\u0000jobs",
          basis: "change",
        })),
      }),
    },
  ];

  for (const c of PG_CASES) {
    it(`${c.name}: both facts integrate`, async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { openPgliteDatabase } = await import("../helpers/pglite-store.js");
      const db = await openPgliteDatabase();
      try {
        await seed(db);
        const existing = (await db.prepare(`SELECT id FROM facts WHERE content = ?`).get(ACME_FACT)) as { id: string };
        const asked: Stage[] = [];
        const reply = (input: Input) =>
          JSON.parse(JSON.stringify(c.reply(input)).split(EXISTING_ID_PLACEHOLDER).join(existing.id));
        const result = await consolidate(db, router({ [c.stage]: reply }, asked) as never, undefined, null, INTEGRATE);
        expect(asked, `precondition: the ${c.stage} stage was asked`).toContain(c.stage);
        expect(result.factsIntegrated).toBe(2);
        expectBothIntegrated(await readState(db));
      } finally {
        await closeDatabase(db);
      }
    }, 60_000);
  }

  // The same domain rule for a domain an earlier extract stored as the fact's
  // hint (integrate trusts a hint and does not classify the fact). A hint
  // with a NUL never reaches a Postgres store (the extract write refuses it),
  // so only length is tested here.
  for (const [name, hint] of [["3000 characters", varied(3000, 11)]] as const) {
    it(`a stored domain hint with ${name}: the fact is classified instead, and integrates`, async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { openPgliteDatabase } = await import("../helpers/pglite-store.js");
      const db = await openPgliteDatabase();
      try {
        const session = await createSession(db, { source_tool: "test", project: null });
        await insertSessionFact(db, {
          session_id: session.id,
          content: SAM_FACT,
          source_origin: "inferred",
          domain_hint: hint,
          consolidation_id: null,
          source_quality: "http",
        });
        const asked: Stage[] = [];
        const result = await consolidate(db, router({}, asked) as never, undefined, null, INTEGRATE);
        expect(result.factsIntegrated).toBe(1);
        expect(asked, "the fact went to classify").toContain("classify");
        const state = await readState(db);
        expect(state.pending).toBe(0);
        expect(state.facts.map((f) => f.domain)).toEqual(["work"]);
      } finally {
        await closeDatabase(db);
      }
    }, 60_000);
  }
});

const EXISTING_ID_PLACEHOLDER = "__existing_acme_id__";

/** Non-repetitive text, so Postgres cannot compress it under its index-row limit. */
function varied(n: number, seed: number): string {
  const letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let s = seed >>> 0;
  let out = "";
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out += i % 9 === 8 ? " " : letters[s % letters.length];
  }
  return out;
}

// ---------------------------------------------------------------------------
// The surface the owner saw: consolidate --integrate on the command line
// ---------------------------------------------------------------------------

const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));

describe.runIf(existsSync(CLI))("consolidate --integrate on the command line, local model replies of the wrong shape", () => {
  let scratch: string;
  let server: Server | null = null;
  let asked: Stage[] = [];

  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "fh-stageshape-"));
    asked = [];
  });
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = null;
    rmSync(scratch, { recursive: true, force: true });
  });

  async function fakeHost(replies: Replies): Promise<string> {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (!String(req.url).endsWith("/chat/completions")) {
          res.statusCode = 404;
          res.end("{}");
          return;
        }
        const prompt = String(JSON.parse(body || "{}").messages?.[0]?.content ?? "");
        const { stage, content } = answerFor(prompt, replies);
        asked.push(stage);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }] }));
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`;
  }

  /** Every stage on the local host; a fake `claude` that records and fails, never a model. */
  function store(baseUrl: string): { dir: string; env: NodeJS.ProcessEnv; claudeAttempts: () => number } {
    const dir = path.join(scratch, "store");
    const env = {
      ...withoutStoreEnv(),
      HOME: scratch,
      USERPROFILE: scratch,
      APPDATA: path.join(scratch, "AppData"),
    } as NodeJS.ProcessEnv;
    delete env.FACTHOUSE_PROVIDER;
    delete env.FACTHOUSE_DEBUG;
    const init = spawnSync(process.execPath, [CLI, "init", dir, "--yes"], {
      encoding: "utf-8",
      env: { ...env, FACTHOUSE_PROVIDER: "cli" },
    });
    expect(init.status, init.stderr).toBe(0);
    const counter = path.join(scratch, "claude-calls.txt");
    const claude = path.join(scratch, "claude.cjs");
    writeFileSync(
      claude,
      `require("fs").appendFileSync(${JSON.stringify(counter)}, "call\\n");\nprocess.exit(3);\n`,
    );
    const configPath = path.join(dir, "config.json");
    const doc = JSON.parse(readFileSync(configPath, "utf-8"));
    doc.intelligence = {
      ...doc.intelligence,
      provider: "http",
      cli: { ...(doc.intelligence?.cli ?? {}), command: [process.execPath, claude] },
      http: { base_url: baseUrl, model: "qwen2.5:7b" },
      stages: ALL_HTTP.stages,
    };
    doc.sources = [];
    writeFileSync(configPath, JSON.stringify(doc, null, 2));
    return {
      dir,
      env,
      claudeAttempts: () =>
        existsSync(counter) ? readFileSync(counter, "utf-8").split("\n").filter(Boolean).length : 0,
    };
  }

  async function withStore<T>(dir: string, fn: (db: Db) => Promise<T>): Promise<T> {
    const db = openDatabase(path.join(dir, "memory.db"));
    try {
      return await fn(db);
    } finally {
      await closeDatabase(db);
    }
  }

  /** Async: the fake host answers from this process, so a sync spawn would deadlock. */
  function integrate(s: { dir: string; env: NodeJS.ProcessEnv }): Promise<{ status: number | null; output: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, "consolidate", "--integrate", "--data", s.dir], { env: s.env });
      let output = "";
      child.stdout.on("data", (d) => (output += d));
      child.stderr.on("data", (d) => (output += d));
      child.on("close", (status) => resolve({ status, output }));
    });
  }

  const CRASH = /cannot be bound|Cannot read properties|is not a function|TypeError/;
  const RULES_LINE = /Without a model answer — domains: (\d+) facts? by the built-in rules/;

  for (const c of CASES) {
    it(`${c.name}: the run completes and both facts integrate`, async () => {
      const s = store(await fakeHost({ [c.stage]: c.reply }));
      await withStore(s.dir, (db) => seed(db));

      const run = await integrate(s);

      expect(asked, `precondition: the ${c.stage} stage was asked`).toContain(c.stage);
      expect(run.status, run.output).toBe(0);
      expect(run.output).not.toMatch(CRASH);
      expectBothIntegrated(await withStore(s.dir, readState));
      expect(s.claudeAttempts(), "no stage fell back to the billed CLI").toBe(0);
      if (c.stage === "classify" && c.name !== "classify answers an object for subdomain") {
        // The fact the model gave no usable domain for was routed by the rules: said once.
        const said = run.output.split("\n").filter((l) => RULES_LINE.test(l));
        expect(said, run.output).toHaveLength(1);
        expect(said[0]).toMatch(/domains: 1 fact by the built-in rules/);
      }
    }, 120_000);
  }

  it("well-formed replies (control): the run completes, no rules line, no billed call", async () => {
    const s = store(await fakeHost({}));
    await withStore(s.dir, (db) => seed(db));

    const run = await integrate(s);

    for (const stage of ["classify", "reconcile", "supersede", "summarise"] as const) {
      expect(asked, `precondition: the ${stage} stage was asked`).toContain(stage);
    }
    expect(run.status, run.output).toBe(0);
    expect(run.output).not.toMatch(RULES_LINE);
    expectBothIntegrated(await withStore(s.dir, readState));
    expect(s.claudeAttempts()).toBe(0);
  }, 120_000);
});
