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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/db/connection.js";
import type { HttpFetcher } from "../../src/intelligence/http.js";
import type { IntelligenceConfig } from "../../src/types/config.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";
import { bindLoopback } from "../../src/loopback.js";
import { insertOlderSessionFact } from "../helpers/older-session-fact.js";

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
/**
 * Pending, hinted `work`: goes straight to reconcile and supersede. Worded so
 * the built-in rules (negation + word overlap) replace ACME_FACT, which makes
 * a rules answer visible in a supersession count.
 */
const INITECH_FACT = "Alex no longer works at Acme as a data engineer";
/** Pending, no hint: goes to classify. */
const SAM_FACT = "Sam leads the platform team at Initech";
const PRIOR_SUMMARY = "Alex works at Acme.";
/** A third pending fact, no hint, for a mixed classify chunk. */
const ROBIN_FACT = "Robin runs the Acme design studio";

/** Which of the classify input's facts is Robin's (the prompt carries content). */
function robinIndex(input: { facts?: Array<{ id: string; content?: string }> }): number {
  return (input.facts ?? []).findIndex((f) => f.content === ROBIN_FACT);
}

type Stage = "classify" | "entities" | "reconcile" | "supersede" | "summarise" | "extract";

function stageOf(prompt: string): Stage {
  if (prompt.startsWith("You route already-extracted facts")) return "classify";
  if (prompt.startsWith("You identify the named things")) return "entities";
  if (prompt.startsWith("You decide whether a candidate fact")) return "reconcile";
  if (prompt.startsWith("You detect whether a new fact supersedes")) return "supersede";
  if (prompt.startsWith("You summarise")) return "summarise";
  return "extract";
}

type Input = {
  facts?: Array<{ id: string; content?: string }>;
  candidates?: Array<{ id: string; content?: string }>;
  new?: Array<{ id: string }>;
  existing?: Array<{ id: string; content?: string }>;
};
/** Marks a fake reply whose message is this text as sent (not JSON). */
const RAW = "__raw_text__";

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
    // `{[RAW]: text}` sends text that is not JSON as the model's message.
    const message = content !== null && typeof content === "object" && RAW in content ? String((content as Record<string, unknown>)[RAW]) : JSON.stringify(content);
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          choices: [{ message: { content: message }, finish_reason: "stop" }],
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

  it("one chunk, mixed rows: the usable row keeps the model's domain, the fact with no usable row goes to the rules, counted once", async () => {
    const sessionId = await seed(db);
    await insertSessionFact(db, {
      session_id: sessionId,
      content: ROBIN_FACT,
      source_origin: "inferred",
      consolidation_id: null,
      source_quality: "http",
    });
    const asked: Stage[] = [];
    const result = await consolidate(
      db,
      router(
        {
          classify: (input) => {
            const ids = (input.facts ?? []).map((f) => f.id);
            expect(ids, "precondition: both unhinted facts are in one chunk").toHaveLength(2);
            return {
              classifications: [
                null,
                7,
                "work",
                { domain: "work" },
                // Robin's row is usable; Sam's only row is not.
                ...ids.map((id, i) => (i === robinIndex(input) ? { id, domain: "studio" } : { id, domain: 7 })),
              ],
            };
          },
        },
        asked,
      ) as never,
      undefined,
      null,
      INTEGRATE,
    );
    expect(asked.filter((s) => s === "classify")).toHaveLength(1);
    expect(result.factsIntegrated).toBe(3);
    const state = await readState(db);
    expect(state.facts.find((f) => f.content === ROBIN_FACT)?.domain).toBe("studio");
    expect(state.facts.find((f) => f.content === SAM_FACT)?.domain).not.toBe(7);
    expect(result.rulesFallback, "only Sam's fact is counted").toEqual({ classify: 1, entities: 0, timedOut: false });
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
  // with a NUL never reaches a Postgres store (Postgres refuses it), so only
  // length is tested here; the SQLite NUL row is in unchecked-domain-hints.
  for (const [name, hint] of [["3000 characters", varied(3000, 11)]] as const) {
    it(`a stored domain hint with ${name}: the fact is classified instead, and integrates`, async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { openPgliteDatabase } = await import("../helpers/pglite-store.js");
      const db = await openPgliteDatabase();
      try {
        const session = await createSession(db, { source_tool: "test", project: null });
        // As an older engine stored it: the write now checks hints, so only a
        // plain INSERT can leave one for integrate's read check to meet.
        await insertOlderSessionFact(db, { session_id: session.id, content: SAM_FACT, domain_hint: hint });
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
    return `http://127.0.0.1:${await bindLoopback(server)}/v1`;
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

// ---------------------------------------------------------------------------
// Design v2 (challenge round 1): a model's "none", hints under every
// classify path, closed topics under the rules summary, CLI schemas frozen
// ---------------------------------------------------------------------------

const { insertSituationRow } = await import("../../src/db/consolidations.js");
const { createCliProvider } = await import("../../src/intelligence/cli.js");
const { inRun } = await import("../helpers/run-meter.js");

async function acmeStatus(db: Db): Promise<string> {
  const row = (await db.prepare(`SELECT status FROM facts WHERE content = ?`).get(ACME_FACT)) as { status: string };
  return row.status;
}

/** Whether the supersede call is about the new fact with this content. */
function asksAbout(input: Input, content: string): boolean {
  return (input.new?.[0] as { content?: string } | undefined)?.content === content;
}

/** kept_alongside relations naming Acme, by the new fact's content, sorted. */
async function keptAlongsideAcme(db: Db): Promise<Array<{ fact: string; basis: string }>> {
  return (await db
    .prepare(
      `SELECT nf.content AS fact, r.basis AS basis FROM fact_relations r
         JOIN facts f ON f.id = r.related_fact_id
         JOIN facts nf ON nf.id = r.fact_id
        WHERE r.kind = 'kept_alongside' AND f.content = ?
        ORDER BY nf.content`,
    )
    .all(ACME_FACT)) as Array<{ fact: string; basis: string }>;
}

/** The supersede input's one new fact id, so a reply can name it. */
function askedNewId(input: Input): string {
  const id = input.new?.[0]?.id;
  expect(id, "precondition: the supersede call names its new fact").toBeTypeOf("string");
  return id!;
}

describe("supersede: a model's 'none' is an answer; only a reply naming no new fact is no answer (SQLite)", () => {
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

  it("precondition: the built-in rules replace Acme with Initech on this pair (so a rules answer is visible)", async () => {
    await seed(db);
    const result = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, INTEGRATE);
    expect(result.supersessions).toBe(1);
    expect(await acmeStatus(db)).not.toBe("active");
  });

  it("[null] parses as JSON and names no replacement: 'none', the rules are not asked", async () => {
    await seed(db);
    const asked: Stage[] = [];
    const result = await consolidate(
      db,
      router({ supersede: () => ({ supersessions: [null] }) }, asked) as never,
      undefined,
      null,
      INTEGRATE,
    );
    expect(asked).toContain("supersede");
    expect(result.factsIntegrated).toBe(2);
    expect(result.supersessions).toBe(0);
    expect(await acmeStatus(db)).toBe("active");
  });

  it("a reply that is not JSON: the rules decide (and replace) — guard", async () => {
    await seed(db);
    const asked: Stage[] = [];
    const result = await consolidate(
      db,
      router({ supersede: () => ({ [RAW]: "No supersession applies here." }) }, asked) as never,
      undefined,
      null,
      INTEGRATE,
    );
    expect(asked).toContain("supersede");
    expect(result.factsIntegrated).toBe(2);
    expect(result.supersessions, "the rules answered").toBe(1);
  });

  for (const [name, row] of [
    ["existing_id null", (id: string) => ({ new_id: id, existing_id: null, reason: "no supersession", basis: "coexists" })],
    ["existing_id missing", (id: string) => ({ new_id: id, reason: "no supersession", basis: "coexists" })],
    ["existing_id empty", (id: string) => ({ new_id: id, existing_id: "", reason: "no supersession", basis: "coexists" })],
  ] as const) {
    it(`a row naming the asked fact with ${name} is the model's 'none': nothing is replaced`, async () => {
      await seed(db);
      const result = await consolidate(
        db,
        router({ supersede: (input) => ({ supersessions: [row(askedNewId(input))] }) }) as never,
        undefined,
        null,
        INTEGRATE,
      );
      expect(result.factsIntegrated).toBe(2);
      expect(result.supersessions).toBe(0);
      expect(await acmeStatus(db)).toBe("active");
    });
  }

  it("unusable rows beside a row naming the asked fact: that row decides ('none'), the rules are not asked", async () => {
    await seed(db);
    const result = await consolidate(
      db,
      router({
        supersede: (input) => ({
          supersessions: [null, 7, { new_id: askedNewId(input), existing_id: null, reason: "no supersession", basis: "coexists" }],
        }),
      }) as never,
      undefined,
      null,
      INTEGRATE,
    );
    expect(result.factsIntegrated).toBe(2);
    expect(result.supersessions).toBe(0);
    expect(await acmeStatus(db)).toBe("active");
  });
});

describe("supersede on the CLI batch path: the same rule, per item", () => {
  let scratch: string;
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    scratch = mkdtempSync(path.join(tmpdir(), "fh-stageshape-batch-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(scratch, { recursive: true, force: true });
  });

  /** A fake `claude` that answers every call with `reply` as structured output and counts calls. */
  function fakeClaude(reply: unknown): { command: string[]; calls: () => number } {
    const replyPath = path.join(scratch, "reply.json");
    const log = path.join(scratch, "calls.txt");
    writeFileSync(replyPath, JSON.stringify(reply));
    const script = path.join(scratch, "claude.cjs");
    writeFileSync(
      script,
      `const fs = require("fs");\n` +
        `process.stdin.resume();\nprocess.stdin.on("data", () => {});\n` +
        `process.stdin.on("end", () => {\n` +
        `  fs.appendFileSync(${JSON.stringify(log)}, "call\\n");\n` +
        `  const reply = JSON.parse(fs.readFileSync(${JSON.stringify(replyPath)}, "utf-8"));\n` +
        `  process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "", structured_output: reply }) + "\\n");\n` +
        `  process.exit(0);\n` +
        `});\n`,
    );
    return {
      command: [process.execPath, script],
      calls: () => (existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter(Boolean).length : 0),
    };
  }

  const fact = (id: string, content: string) =>
    ({ id, content, domain: "profile", status: "active", is_latest: true }) as never;
  const context = () => ({ project: "app", verdicts: new Map(), projects: new Map() }) as never;
  const LISBON = fact("f1", "The user lives in Lisbon.");
  const FIAT = fact("f2", "Robin drives a Fiat.");
  const items = () => [
    { newFact: { id: "s1", content: "The user moved to Porto.", domain: "profile" } as never, existingFacts: [LISBON, FIAT], context: context() },
    { newFact: { id: "s2", content: "The user moved to Braga.", domain: "profile" } as never, existingFacts: [LISBON, FIAT], context: context() },
    { newFact: { id: "s3", content: "Robin bought a Skoda.", domain: "profile" } as never, existingFacts: [LISBON, FIAT], context: context() },
  ];

  it("a 'none' row, an unusable row and a real row: each item takes its own row; no item is asked again", async () => {
    const claude = fakeClaude({
      supersessions: [
        { new_id: "n1", existing_id: null, reason: "no supersession", basis: "coexists" },
        null,
        { new_id: "n3", existing_id: "e2", reason: "new car", basis: "change" },
      ],
    });
    const provider = createCliProvider({ command: claude.command, timeoutMs: 30_000 }, createHeuristicProvider());
    const batch = items();
    const { value } = await inRun(() => provider.detectSupersessionBatch!(batch));
    expect(claude.calls(), "one batch call, no per-item retries").toBe(1);
    expect(value.map((r) => r?.existingFactId ?? null)).toEqual([null, null, "f2"]);
    expect(batch.map((i) => (i.context as { answeredBy?: string }).answeredBy)).toEqual(["cli", "cli", "cli"]);
  }, 60_000);

  it("[null] parses and names no replacement: every item is 'none', one call, answered by the model", async () => {
    const claude = fakeClaude({ supersessions: [null] });
    const provider = createCliProvider({ command: claude.command, timeoutMs: 30_000 }, createHeuristicProvider());
    const batch = items();
    const { value } = await inRun(() => provider.detectSupersessionBatch!(batch));
    expect(claude.calls(), "one batch call, no per-item re-ask").toBe(1);
    expect(value).toEqual([null, null, null]);
    expect(batch.map((i) => (i.context as { answeredBy?: string }).answeredBy)).toEqual(["cli", "cli", "cli"]);
  }, 60_000);
});

describe("the CLI stage schemas stay exactly as they are (claude enforces them; the usability rule is a separate subset)", () => {
  let scratch: string;
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    scratch = mkdtempSync(path.join(tmpdir(), "fh-stageshape-schema-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(scratch, { recursive: true, force: true });
  });

  /** As sent to `claude --json-schema` on origin/main ff4354b (captured from the built CLI). */
  const FROZEN = [
    {"type":"object","properties":{"classifications":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"domain":{"type":"string"},"subdomain":{"type":["string","null"]}},"required":["id","domain"]}}},"required":["classifications"]},
    {"type":"object","properties":{"decisions":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"decision":{"type":"string","enum":["add","noop","enrich"]},"existingFactId":{"type":["string","null"]}},"required":["id","decision"]}}},"required":["decisions"]},
    {"type":"object","properties":{"supersessions":{"type":"array","items":{"type":"object","properties":{"new_id":{"type":"string"},"existing_id":{"type":"string"},"reason":{"type":"string"},"basis":{"type":"string","enum":["correction","change","coexists","uncertain"]}},"required":["new_id","existing_id","reason","basis"]}}},"required":["supersessions"]},
    {"type":"object","properties":{"summary":{"type":"string"},"openThreads":{"type":"array","items":{"type":"string"}}},"required":["summary","openThreads"]},
  ];

  it("classify, reconcile, supersede and summarise send the same schemas as before", async () => {
    const log = path.join(scratch, "schemas.txt");
    const script = path.join(scratch, "claude.cjs");
    writeFileSync(
      script,
      `const a = process.argv.slice(2);\nprocess.stdin.resume();\nprocess.stdin.on("data", () => {});\n` +
        `process.stdin.on("end", () => {\n` +
        `  require("fs").appendFileSync(${JSON.stringify(log)}, a[a.indexOf("--json-schema") + 1] + "\\n");\n` +
        `  process.exit(3);\n` +
        `});\n`,
    );
    const provider = createCliProvider({ command: [process.execPath, script], timeoutMs: 30_000 }, createHeuristicProvider());
    const f = { id: "s1", content: "x", domain_hint: null } as never;
    const existing = [{ id: "f1", content: "y", domain: "work", status: "active", is_latest: true }] as never;
    await inRun(async () => {
      await provider.classifyFacts([f]);
      await provider.reconcile(f, existing);
      await provider.detectSupersession({ id: "s1", content: "x", domain: "work", subdomain: null } as never, existing);
      await provider.summarise([f], [{ content: "x", domain: "work", subdomain: null }] as never, null, []);
    });
    const sent = readFileSync(log, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(sent).toEqual(FROZEN);
  }, 60_000);
});

describe("a stored hint never reaches the store unchecked, whoever classifies (PGlite)", () => {
  afterEach(() => vi.restoreAllMocks());

  async function pendingWithHints(db: Db, hints: { domain: string | null; subdomain?: string | null }): Promise<void> {
    const session = await createSession(db, { source_tool: "test", project: null });
    // As an older engine stored it (see insertOlderSessionFact).
    await insertOlderSessionFact(db, {
      session_id: session.id,
      content: SAM_FACT,
      domain_hint: hints.domain,
      subdomain_hint: hints.subdomain ?? null,
    });
  }

  async function onPglite(fn: (db: Db) => Promise<void>): Promise<void> {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { openPgliteDatabase } = await import("../helpers/pglite-store.js");
    const db = await openPgliteDatabase();
    try {
      await fn(db);
    } finally {
      await closeDatabase(db);
    }
  }

  function expectUsableDomains(state: StoreState): void {
    expect(state.pending).toBe(0);
    expect(state.facts).toHaveLength(1);
    const [f] = state.facts;
    expect(typeof f!.domain).toBe("string");
    expect([...String(f!.domain)].length).toBeLessThanOrEqual(64);
    expect(f!.subdomain === null || [...String(f!.subdomain)].length <= 64).toBe(true);
  }

  it("a 3000-character domain hint under the built-in rules only: the fact integrates under a usable domain", async () => {
    await onPglite(async (db) => {
      await pendingWithHints(db, { domain: varied(3000, 21) });
      const result = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, INTEGRATE);
      expect(result.factsIntegrated).toBe(1);
      expectUsableDomains(await readState(db));
    });
  }, 60_000);

  it("a 3000-character domain hint and a classify answer with no row: the rules route it under a usable domain", async () => {
    await onPglite(async (db) => {
      await pendingWithHints(db, { domain: varied(3000, 22) });
      const result = await consolidate(db, router({ classify: () => ({ classifications: [] }) }) as never, undefined, null, INTEGRATE);
      expect(result.factsIntegrated).toBe(1);
      expectUsableDomains(await readState(db));
    });
  }, 60_000);

  it("a 3000-character domain hint and the local host down: the rules route it under a usable domain", async () => {
    await onPglite(async (db) => {
      await pendingWithHints(db, { domain: varied(3000, 23) });
      const down: HttpFetcher = async () => {
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      };
      const provider = createStageRouter(ALL_HTTP, {
        heuristic: createHeuristicProvider(PERSONAL_VOCABULARY),
        vocabulary: PERSONAL_VOCABULARY,
        fetch: down,
        sleep: async () => {},
        env: {},
      });
      const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
      expect(result.factsIntegrated).toBe(1);
      expectUsableDomains(await readState(db));
    });
  }, 60_000);

  it("an unusable domain hint is not sent to the model as the fact's hint", async () => {
    await onPglite(async (db) => {
      await pendingWithHints(db, { domain: varied(3000, 24), subdomain: varied(3000, 25) });
      let sent: Array<{ domain_hint?: unknown }> = [];
      await consolidate(
        db,
        router({
          classify: (input) => {
            sent = (input.facts ?? []) as Array<{ domain_hint?: unknown }>;
            return WELL_FORMED.classify(input);
          },
        }) as never,
        undefined,
        null,
        INTEGRATE,
      );
      expect(sent, "precondition: classify was asked").toHaveLength(1);
      expect(sent[0]!.domain_hint ?? null).toBeNull();
      expect((await readState(db)).facts.map((f) => f.domain)).toEqual(["work"]);
    });
  }, 60_000);

  it("a usable domain hint with a 3000-character subdomain hint: the fact integrates under its domain, no subdomain", async () => {
    await onPglite(async (db) => {
      await pendingWithHints(db, { domain: "work", subdomain: varied(3000, 26) });
      const result = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, INTEGRATE);
      expect(result.factsIntegrated).toBe(1);
      const state = await readState(db);
      expect(state.facts.map((f) => [f.domain, f.subdomain])).toEqual([["work", null]]);
    });
  }, 60_000);
});

describe("a closed topic given to a summary the rules wrote is in that summary (SQLite)", () => {
  let db: Db;
  const GIST = "Planning the move to Initech";
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db = openDatabase(":memory:");
    await applySchema(db);
  });
  afterEach(async () => {
    await closeDatabase(db);
    vi.restoreAllMocks();
  });

  async function seedWithClosedTopic(): Promise<string> {
    const sessionId = await seed(db);
    await insertSituationRow(
      db,
      "situation-1",
      sessionId,
      {
        now: null,
        now_start_sequence: null,
        referents: [],
        segments: [{ start_sequence: 1, end_sequence: 2, gist: GIST, referents: [], closed_at_sequence: 3 }],
      },
      3,
    );
    return sessionId;
  }

  async function newestSummary(sessionId: string): Promise<{ summary: string | null; segments: string | null }> {
    return (await db
      .prepare(
        `SELECT summary, segments FROM consolidations WHERE session_id = ? AND summary IS NOT NULL
          ORDER BY created_at DESC, last_event_sequence DESC LIMIT 1`,
      )
      .get(sessionId)) as { summary: string | null; segments: string | null };
  }

  it("the local model's summary is unusable: the rules' summary carries the closed topic it is marked as given", async () => {
    const sessionId = await seedWithClosedTopic();
    await consolidate(db, router({ summarise: () => ({ summary: 7, openThreads: [] }) }) as never, undefined, null, INTEGRATE);
    const row = await newestSummary(sessionId);
    expect(JSON.parse(row.segments ?? "[]").some((s: { given?: boolean }) => s.given === true), "precondition: marked given").toBe(true);
    expect(row.summary ?? "").toContain(GIST);
    expect(row.summary ?? "").toContain(PRIOR_SUMMARY);
  });

  it("the built-in rules alone: the same", async () => {
    const sessionId = await seedWithClosedTopic();
    await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, INTEGRATE);
    const row = await newestSummary(sessionId);
    expect(JSON.parse(row.segments ?? "[]").some((s: { given?: boolean }) => s.given === true), "precondition: marked given").toBe(true);
    expect(row.summary ?? "").toContain(GIST);
  });
});

// ---------------------------------------------------------------------------
// Design v3 (challenge round 2): when in doubt a supersede reply is "none";
// summaries of a conversation that integrated nothing keep its prior and its
// closed topics; a domain the store already uses is usable whatever its length
// ---------------------------------------------------------------------------

/** A client model for sampling that answers supersede with `supersede` and everything else plainly. */
function samplingWithSupersede(supersede: unknown) {
  return {
    getClientCapabilities: () => ({ sampling: {} }),
    createMessage: async (req: { systemPrompt: string }) => {
      const sp = req.systemPrompt;
      const content = sp.startsWith("You detect whether")
        ? supersede
        : sp.startsWith("You decide whether")
          ? { decision: "add" }
          : sp.startsWith("You maintain a rolling summary")
            ? { summary: "Alex left Acme.", openThreads: [] }
            : sp.startsWith("You classify user facts")
              ? []
              : {};
      return { content: { type: "text", text: JSON.stringify(content) } };
    },
  };
}

describe("supersede: coherent 'none' replies stay 'none' (guards, green on main)", () => {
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

  for (const [name, row] of [
    ["the asked fact under `id` with a null target", (id: string) => ({ id, existing_id: null, reason: "no supersession" })],
    ["the asked fact under camelCase `newId` with a null target", (id: string) => ({ newId: id, existingId: null, reason: "no supersession" })],
  ] as const) {
    it(`HTTP: a row naming ${name} is 'none': nothing is replaced`, async () => {
      await seed(db);
      const result = await consolidate(
        db,
        router({ supersede: (input) => ({ supersessions: [row(askedNewId(input))] }) }) as never,
        undefined,
        null,
        INTEGRATE,
      );
      expect(result.factsIntegrated).toBe(2);
      expect(result.supersessions).toBe(0);
      expect(await acmeStatus(db)).toBe("active");
    });
  }

  for (const [name, reply] of [
    ["an empty list", []],
    ["[{existingFactId: null}]", [{ existingFactId: null }]],
  ] as const) {
    it(`sampling: ${name} is 'none': nothing is replaced`, async () => {
      await seed(db);
      const { createSamplingProvider } = await import("../../src/intelligence/sampling.js");
      const provider = createSamplingProvider(
        samplingWithSupersede(reply) as never,
        createHeuristicProvider(PERSONAL_VOCABULARY),
        PERSONAL_VOCABULARY,
      );
      const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
      expect(result.factsIntegrated).toBe(2);
      expect(result.supersessions).toBe(0);
      expect(await acmeStatus(db)).toBe("active");
    });
  }
});

describe("a conversation that integrated nothing keeps its rolling summary and its closed topics", () => {
  const RESTATED_SAM = `${SAM_FACT}.`;
  const GIST = "Planning the move to Initech";
  let db: Db;
  let scratch: string;
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db = openDatabase(":memory:");
    await applySchema(db);
    scratch = mkdtempSync(path.join(tmpdir(), "fh-stageshape-empty-"));
  });
  afterEach(async () => {
    await closeDatabase(db);
    vi.restoreAllMocks();
    rmSync(scratch, { recursive: true, force: true });
  });

  /**
   * Conversation B (seed's): prior summary, one closed topic, and a pending
   * exact restatement of ACME_FACT, which integrates nothing. Conversation A:
   * one new fact. Two conversations, so each gets its own summary row.
   */
  async function twoConversations(): Promise<string> {
    const b = await seed(db);
    // seed left INITECH_FACT and SAM_FACT pending in B; integrate them first so B's only pending fact is the restatement.
    await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, INTEGRATE);
    await db.prepare(`UPDATE consolidations SET summary = ? WHERE session_id = ? AND summary IS NOT NULL`).run(PRIOR_SUMMARY, b);
    await insertSituationRow(
      db,
      "situation-b",
      b,
      {
        now: null,
        now_start_sequence: null,
        referents: [],
        segments: [{ start_sequence: 1, end_sequence: 2, gist: GIST, referents: [], closed_at_sequence: 3 }],
      },
      3,
    );
    // A restatement (trailing full stop: a new line, the same fact), so it integrates nothing.
    const restated = await insertSessionFact(db, {
      session_id: b,
      content: RESTATED_SAM,
      source_origin: "inferred",
      domain_hint: "work",
      consolidation_id: null,
      source_quality: "http",
    });
    expect(restated, "precondition: B has a pending fact").not.toBeNull();
    const a = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, {
      session_id: a.id,
      content: ROBIN_FACT,
      source_origin: "inferred",
      domain_hint: "work",
      consolidation_id: null,
      source_quality: "http",
    });
    return b;
  }

  async function newestSummaryOf(sessionId: string): Promise<string | null> {
    const row = (await db
      .prepare(
        `SELECT summary FROM consolidations WHERE session_id = ? AND summary IS NOT NULL
          ORDER BY created_at DESC, last_event_sequence DESC, rowid DESC LIMIT 1`,
      )
      .get(sessionId)) as { summary: string | null } | undefined;
    return row?.summary ?? null;
  }

  it("HTTP: B's newest summary still carries its prior summary and its closed topic", async () => {
    const b = await twoConversations();
    const result = await consolidate(
      db,
      router({
        reconcile: (input) => ({
          decisions: (input.candidates ?? []).map((c) => ({
            id: c.id,
            decision: (c as { content?: string }).content === RESTATED_SAM ? "noop" : "add",
          })),
        }),
      }) as never,
      undefined,
      null,
      INTEGRATE,
    );
    expect(result.factsIntegrated, "precondition: A integrated, B's restatement did not").toBe(1);
    const summary = await newestSummaryOf(b);
    expect(summary ?? "").toContain(PRIOR_SUMMARY);
    expect(summary ?? "").toContain(GIST);
  });

  it("CLI (a fake `claude`): the same", async () => {
    const b = await twoConversations();
    const script = path.join(scratch, "claude.cjs");
    writeFileSync(
      script,
      `let input = "";\nprocess.stdin.on("data", (d) => (input += d));\n` +
        `process.stdin.on("end", () => {\n` +
        `  const out = input.startsWith("You summarise") ? { summary: "Robin runs the studio.", openThreads: [] } : {};\n` +
        `  process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "", structured_output: out }) + "\\n");\n` +
        `  process.exit(0);\n` +
        `});\n`,
    );
    const provider = createCliProvider(
      { command: [process.execPath, script], timeoutMs: 30_000 },
      createHeuristicProvider(PERSONAL_VOCABULARY),
      PERSONAL_VOCABULARY,
    );
    const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
    expect(result.factsIntegrated, "precondition: A integrated, B's restatement did not").toBe(1);
    const summary = await newestSummaryOf(b);
    expect(summary ?? "").toContain(PRIOR_SUMMARY);
    expect(summary ?? "").toContain(GIST);
  }, 60_000);
});

describe("a domain the store already uses is usable whatever its length", () => {
  afterEach(() => vi.restoreAllMocks());

  /** The stage router as the CLI builds it: the store's vocabulary merged with config. */
  async function storeRouter(db: Db, replies: Replies) {
    const { loadStoreVocabulary } = await import("../../src/db/domains.js");
    const vocabulary = await loadStoreVocabulary(db, PERSONAL_VOCABULARY);
    return createStageRouter(ALL_HTTP, {
      heuristic: createHeuristicProvider(vocabulary),
      vocabulary,
      fetch: fakeFetch(replies),
      sleep: async () => {},
      env: {},
    });
  }

  it("SQLite: a stored 80-character domain answered by the model is kept, not counted (guard, green on main)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = openDatabase(":memory:");
    await applySchema(db);
    try {
      const { ensureDomain } = await import("../../src/db/domains.js");
      const long = `platform_${"x".repeat(71)}`;
      expect([...long].length).toBe(80);
      await ensureDomain(db, long);
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertSessionFact(db, { session_id: session.id, content: SAM_FACT, source_origin: "inferred", consolidation_id: null, source_quality: "http" });
      const provider = await storeRouter(db, {
        classify: (input) => ({ classifications: (input.facts ?? []).map((f) => ({ id: f.id, domain: long })) }),
      });
      const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
      expect(result.factsIntegrated).toBe(1);
      expect(result.rulesFallback ?? null).toBeNull();
      expect((await readState(db)).facts.map((f) => f.domain)).toEqual([long]);
    } finally {
      await closeDatabase(db);
    }
  });

  it("PGlite: a stored domain near the index limit, answered with a long subdomain: kept without the subdomain", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { openPgliteDatabase } = await import("../helpers/pglite-store.js");
    const db = await openPgliteDatabase();
    try {
      const { ensureDomain } = await import("../../src/db/domains.js");
      const long = varied(2600, 31).toLowerCase().replace(/\s+/g, "_");
      await ensureDomain(db, long);
      // 64 varied three-byte letters: usable as a new name, too long beside this domain.
      const sub = Array.from({ length: 64 }, (_, i) => String.fromCodePoint(0x4e00 + ((i * 7919) % 20000))).join("");
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertSessionFact(db, { session_id: session.id, content: SAM_FACT, source_origin: "inferred", consolidation_id: null, source_quality: "http" });
      const provider = await storeRouter(db, {
        classify: (input) => ({ classifications: (input.facts ?? []).map((f) => ({ id: f.id, domain: long, subdomain: sub })) }),
      });
      const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
      expect(result.factsIntegrated).toBe(1);
      const state = await readState(db);
      expect(state.facts.map((f) => [f.domain === long, f.subdomain])).toEqual([[true, null]]);
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Design v4 (challenge round 3, owner: "Fix these, then build"): any parsed
// supersede reply that names no usable replacement is "none"; a replacement
// row beats a "none" row for the same fact; nothing-integrated keeps the
// briefing's threads; known domain names are bounded by measured bytes
// ---------------------------------------------------------------------------

const { briefingOpenThreads, getLatestSummarised } = await import("../../src/db/consolidations.js");

describe("supersede v4: every parsed reply naming no usable replacement is 'none' (SQLite)", () => {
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

  async function runWith(reply: (input: Input) => unknown) {
    await seed(db);
    const asked: Stage[] = [];
    const result = await consolidate(db, router({ supersede: reply }, asked) as never, undefined, null, INTEGRATE);
    expect(asked, "precondition: supersede was asked").toContain("supersede");
    expect(result.factsIntegrated).toBe(2);
    return result;
  }

  // F1 guards (green on main): lists of non-objects.
  for (const list of [["none"], [false], [0], [[]], ["no supersession applies"]] as unknown[][]) {
    it(`HTTP ${JSON.stringify(list)}: 'none'`, async () => {
      const result = await runWith(() => ({ supersessions: list }));
      expect(result.supersessions).toBe(0);
      expect(await acmeStatus(db)).toBe("active");
    });
  }

  // F2 (red on main: the rules answer and replace): a parsed object with no list.
  for (const body of [{}, { supersessions: null }, { supersessions: "none" }, { supersessions: {} }] as unknown[]) {
    it(`HTTP ${JSON.stringify(body)}: 'none'`, async () => {
      const result = await runWith(() => body);
      expect(result.supersessions).toBe(0);
      expect(await acmeStatus(db)).toBe("active");
    });
  }

  // F3: among rows naming the asked fact, an allowed replacement wins, in either order.
  const noneRow = (id: string) => ({ new_id: id, existing_id: null, reason: "no supersession", basis: "coexists" });
  const changeRow = (id: string, acme: string) => ({ new_id: id, existing_id: acme, reason: "left Acme", basis: "change" });
  const coexistsRow = (id: string, acme: string) => ({ new_id: id, existing_id: acme, reason: "both hold", basis: "coexists" });
  const acmeIdOf = (input: Input) => {
    const acme = (input.existing ?? []).find((e) => e.content === ACME_FACT)?.id;
    expect(acme, "precondition: Acme is a candidate").toBeTypeOf("string");
    return acme!;
  };
  for (const [name, rows] of [
    ["a 'none' row, then a change row", (i: Input) => [noneRow(askedNewId(i)), changeRow(askedNewId(i), acmeIdOf(i))]],
    ["a change row, then a 'none' row", (i: Input) => [changeRow(askedNewId(i), acmeIdOf(i)), noneRow(askedNewId(i))]],
  ] as const) {
    it(`HTTP ${name} for the same fact: the replacement wins`, async () => {
      const result = await runWith((input) => ({ supersessions: rows(input) }));
      expect(result.supersessions).toBe(1);
      expect(await acmeStatus(db)).not.toBe("active");
    });
  }

  // Addendum 2: a reply that both replaces and keeps the same pair contradicts itself: "none", either order.
  const uncertainRow = (id: string, acme: string) => ({ new_id: id, existing_id: acme, reason: "cannot tell", basis: "uncertain" });
  for (const [name, rows] of [
    ["a coexists row, then a change row", (i: Input) => [coexistsRow(askedNewId(i), acmeIdOf(i)), changeRow(askedNewId(i), acmeIdOf(i))]],
    ["a change row, then a coexists row", (i: Input) => [changeRow(askedNewId(i), acmeIdOf(i)), coexistsRow(askedNewId(i), acmeIdOf(i))]],
    ["an uncertain row, then a change row", (i: Input) => [uncertainRow(askedNewId(i), acmeIdOf(i)), changeRow(askedNewId(i), acmeIdOf(i))]],
    ["a change row, then an uncertain row", (i: Input) => [changeRow(askedNewId(i), acmeIdOf(i)), uncertainRow(askedNewId(i), acmeIdOf(i))]],
  ] as const) {
    // fix/supersede-unknown-basis Design v3 (CB-1, C2-M1): the keep row is the
    // verdict, so the model's doubt is recorded (kept_alongside; uncertain opens
    // a conflict). The seed leaves two new facts pending; the rows answer only
    // the Initech fact's call ([] for Sam's), so exactly one keep is expected.
    it(`HTTP ${name} about the same pair: nothing is replaced, the keep row is recorded`, async () => {
      const result = await runWith((input) => ({ supersessions: asksAbout(input, INITECH_FACT) ? rows(input) : [] }));
      expect(result.supersessions).toBe(0);
      expect(await acmeStatus(db)).toBe("active");
      const keepBasis = name.includes("uncertain") ? "uncertain" : "coexists";
      expect(await keptAlongsideAcme(db)).toEqual([{ fact: INITECH_FACT, basis: keepBasis }]);
      const { openConflictCount } = await import("../../src/db/open-conflicts.js");
      expect(await openConflictCount(db)).toBe(keepBasis === "uncertain" ? 1 : 0);
    });
  }

  // Design v3 §4: the same reply sent to BOTH new facts' calls records a keep
  // per new fact (main recorded none): uncertain opens two conflicts.
  it("HTTP an uncertain row and a change row sent for both new facts: a keep per new fact, two conflicts", async () => {
    const result = await runWith((input) => ({
      supersessions: [changeRow(askedNewId(input), acmeIdOf(input)), uncertainRow(askedNewId(input), acmeIdOf(input))],
    }));
    expect(result.supersessions).toBe(0);
    expect(await acmeStatus(db)).toBe("active");
    expect(await keptAlongsideAcme(db)).toEqual([
      { fact: INITECH_FACT, basis: "uncertain" },
      { fact: SAM_FACT, basis: "uncertain" },
    ]);
    const { openConflictCount } = await import("../../src/db/open-conflicts.js");
    expect(await openConflictCount(db)).toBe(2);
  });

  // Addendum 1: the row can arrive in other shapes a model uses; each is read, then the same rule.
  for (const [name, reply] of [
    ["a top-level list", (i: Input) => [changeRow(askedNewId(i), acmeIdOf(i))]],
    ["`supersessions` as one object", (i: Input) => ({ supersessions: changeRow(askedNewId(i), acmeIdOf(i)) })],
    ["`supersession` as a list", (i: Input) => ({ supersession: [changeRow(askedNewId(i), acmeIdOf(i))] })],
    ["`supersession` as one object", (i: Input) => ({ supersession: changeRow(askedNewId(i), acmeIdOf(i)) })],
    ["a top-level row", (i: Input) => changeRow(askedNewId(i), acmeIdOf(i))],
  ] as const) {
    it(`HTTP ${name} naming a replacement: read, and Acme is replaced`, async () => {
      const result = await runWith(reply);
      expect(result.supersessions).toBe(1);
      expect(await acmeStatus(db)).not.toBe("active");
    });
  }

  // F1 guards (green on main): sampling scalars.
  for (const scalar of [false, "none", 0, "null", "No supersession"] as unknown[]) {
    it(`sampling ${JSON.stringify(scalar)}: 'none'`, async () => {
      await seed(db);
      const { createSamplingProvider } = await import("../../src/intelligence/sampling.js");
      const provider = createSamplingProvider(
        samplingWithSupersede(scalar) as never,
        createHeuristicProvider(PERSONAL_VOCABULARY),
        PERSONAL_VOCABULARY,
      );
      const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
      expect(result.factsIntegrated).toBe(2);
      expect(result.supersessions).toBe(0);
      expect(await acmeStatus(db)).toBe("active");
    });
  }
});

describe("a conversation that integrated nothing keeps the briefing's open threads (F4)", () => {
  it("HTTP: briefingOpenThreads still lists the prior summary's threads", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = openDatabase(":memory:");
    await applySchema(db);
    try {
      const sessionId = await seed(db);
      // Integrate seed's pending facts, then give the conversation a summary with threads.
      await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, INTEGRATE);
      await db
        .prepare(`UPDATE consolidations SET summary = ?, open_threads = ? WHERE session_id = ? AND summary IS NOT NULL`)
        .run(PRIOR_SUMMARY, JSON.stringify(["Ask Sam about the team"]), sessionId);
      const before = await briefingOpenThreads(db, await getLatestSummarised(db));
      expect(before, "precondition: the briefing shows the thread").toEqual(["Ask Sam about the team"]);
      // One pending restatement: this conversation integrates nothing.
      await insertSessionFact(db, {
        session_id: sessionId,
        content: `${SAM_FACT}.`,
        source_origin: "inferred",
        domain_hint: "work",
        consolidation_id: null,
        source_quality: "http",
      });
      const result = await consolidate(
        db,
        router({
          reconcile: (input) => ({ decisions: (input.candidates ?? []).map((c) => ({ id: c.id, decision: "noop" })) }),
        }) as never,
        undefined,
        null,
        INTEGRATE,
      );
      expect(result.factsIntegrated).toBe(0);
      expect(await briefingOpenThreads(db, await getLatestSummarised(db))).toEqual(["Ask Sam about the team"]);
      expect((await getLatestSummarised(db))?.summary ?? "").toContain(PRIOR_SUMMARY);
    } finally {
      await closeDatabase(db);
    }
  });
});

describe("known domain names are bounded by measured bytes (F5, PGlite)", () => {
  afterEach(() => vi.restoreAllMocks());

  async function onPglite(fn: (db: Db) => Promise<void>): Promise<void> {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { openPgliteDatabase } = await import("../helpers/pglite-store.js");
    const db = await openPgliteDatabase();
    try {
      await fn(db);
    } finally {
      await closeDatabase(db);
    }
  }

  async function answeredWith(db: Db, domain: string, config: Array<{ name: string; subdomains: string[] }> = []) {
    const { loadStoreVocabulary } = await import("../../src/db/domains.js");
    const vocabulary = await loadStoreVocabulary(db, [...PERSONAL_VOCABULARY, ...config]);
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, { session_id: session.id, content: SAM_FACT, source_origin: "inferred", consolidation_id: null, source_quality: "http" });
    const provider = createStageRouter(ALL_HTTP, {
      heuristic: createHeuristicProvider(vocabulary),
      vocabulary,
      fetch: fakeFetch({
        classify: (input) => ({ classifications: (input.facts ?? []).map((f) => ({ id: f.id, domain })) }),
      }),
      sleep: async () => {},
      env: {},
    });
    return consolidate(db, provider as never, undefined, null, INTEGRATE);
  }

  it("a stored 2690-byte name (fits domains_pkey, too long for a fact's index row): routed by the rules, counted", async () => {
    await onPglite(async (db) => {
      const { ensureDomain } = await import("../../src/db/domains.js");
      const name = varied(2690, 41).toLowerCase().replace(/\s+/g, "_");
      expect(Buffer.byteLength(name)).toBe(2690);
      await ensureDomain(db, name);
      const result = await answeredWith(db, name);
      expect(result.factsIntegrated).toBe(1);
      expect(result.rulesFallback).toEqual({ classify: 1, entities: 0, timedOut: false });
      expect((await readState(db)).facts.map((f) => f.domain === name)).toEqual([false]);
    });
  }, 60_000);

  it("a config-only 3000-character name: not usable, routed by the rules", async () => {
    await onPglite(async (db) => {
      const name = varied(3000, 42).toLowerCase().replace(/\s+/g, "_");
      const result = await answeredWith(db, name, [{ name, subdomains: [] }]);
      expect(result.factsIntegrated).toBe(1);
      expect(result.rulesFallback).toEqual({ classify: 1, entities: 0, timedOut: false });
    });
  }, 60_000);

  it("a config-only 2500-byte name: kept, and it fits both indexes", async () => {
    await onPglite(async (db) => {
      const name = varied(2500, 43).toLowerCase().replace(/\s+/g, "_");
      const result = await answeredWith(db, name, [{ name, subdomains: [] }]);
      expect(result.factsIntegrated).toBe(1);
      expect(result.rulesFallback ?? null).toBeNull();
      expect((await readState(db)).facts.map((f) => f.domain === name)).toEqual([true]);
    });
  }, 60_000);
});
