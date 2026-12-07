/**
 * Does the store's knowledge reach the answer?
 *
 * Every other eval asserts that a fact is in the store. None asks a model a
 * question and marks what it says, so nothing measures whether an agent uses
 * the store when it should. This one does, on a synthetic world, under three
 * conditions: the model alone; the built server attached, as shipped; and
 * the store's own output handed over. An as-shipped miss is then one of
 * three things: the store did not surface it, the agent read nothing, or the
 * agent read and still missed.
 *
 * Two layers, the same shape as the first-fact eval:
 *
 *   1. Hermetic (always in `npm test`). The world, the store build with a
 *      recording extractor, the marking, the arithmetic and the runner with
 *      scripted agents. No model.
 *   2. Live (opt-in, `npm run test:recall`). The real pipeline builds the
 *      store and the `claude` CLI plays the agent and the judge. It writes a
 *      report and asserts only that the measurement happened; a pass rate is
 *      a result, not a test. Fails when the CLI is missing rather than
 *      quietly measuring nothing.
 */

import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, closeDatabase, type Db } from "../../src/db/connection.js";
import { openConflictPairs } from "../../src/db/open-conflicts.js";
import { applySchema } from "../../src/db/schema.js";
import { SQLITE_MEMORY_FILENAME } from "../../src/db/store.js";
import { probeCliProvider } from "../../src/intelligence/cli.js";
import { consolidate } from "../../src/intelligence/consolidate.js";
import { createHeuristicProvider } from "../../src/intelligence/heuristic.js";
import { searchWithProvider } from "../../src/search/index.js";
import { copySources } from "../../src/sources/copy.js";
import { CLI_DEFAULT_INTEGRATE_MODEL, DEFAULT_CONFIG } from "../../src/types/config.js";
import type { SessionEvent } from "../../src/types/data.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";
import {
  AGENT_SYSTEM_PROMPT,
  agentArgs,
  cliModel,
  judgePrompt,
  parseAgentStream,
  parseJudge,
  promptFor,
  type RunModel,
} from "../helpers/recall/agent.js";
import {
  ARMS,
  bareToolName,
  classifyMiss,
  formatReport,
  markByPatterns,
  summarise,
  wilson,
  type Trial,
} from "../helpers/recall/grade.js";
import { mcpConfigFor, runBenchmark } from "../helpers/recall/run.js";
import {
  currentFacts,
  handedContext,
  questionsMissingState,
  searchWords,
  seedPairs,
  transcriptSources,
  writeTranscripts,
} from "../helpers/recall/store.js";
import { CATEGORIES, QUESTIONS, SEEDED_PAIRS, SESSIONS } from "../helpers/recall/world.js";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SERVER = path.join(ROOT, "dist", "index.js");
const CLI = path.join(ROOT, "dist", "cli", "index.js");
const REPORTS = path.join(ROOT, ".recall");

const required = process.env.FACTHOUSE_REQUIRE_RECALL_EVAL === "1";

let roots: string[] = [];
let open: Db[] = [];

afterEach(async () => {
  for (const db of open) await closeDatabase(db);
  open = [];
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  roots = [];
});

function tmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** Stands in for the model at extract: each thing the user said becomes a fact. */
function quotingExtractor() {
  const heuristic = createHeuristicProvider();
  return {
    ...heuristic,
    async extractFactsFromEvents(events: SessionEvent[]) {
      return {
        facts: events
          .filter((e) => e.role === "user" && e.content)
          .map((e) => ({ content: e.content as string, domain_hint: "profile" })),
        degraded: false,
      };
    },
  };
}

/** A file-backed store built from the world without a model. */
async function hermeticStore(): Promise<{ dir: string; db: Db }> {
  const dir = tmp("facthouse-recall-");
  const db = openDatabase(path.join(dir, SQLITE_MEMORY_FILENAME));
  open.push(db);
  await applySchema(db);
  const home = path.join(dir, "claude-home");
  const lines = writeTranscripts(home);
  const copied = await copySources(db, transcriptSources(home));
  expect(copied.events_inserted).toBe(lines);
  return { dir, db };
}

const stateful = QUESTIONS.filter((q) => q.state.holds.length > 0).map((q) => q.id);

// ---------------------------------------------------------------------------
// Hermetic: the world and its questions agree
// ---------------------------------------------------------------------------

describe("the recall world", () => {
  const planted = [
    ...SESSIONS.flatMap((s) => s.said),
    ...SEEDED_PAIRS.flatMap((p) => [p.older, p.newer]),
  ];

  it("has 24 questions with unique ids across the seven kinds", () => {
    expect(QUESTIONS).toHaveLength(24);
    expect(new Set(QUESTIONS.map((q) => q.id)).size).toBe(24);
    for (const category of CATEGORIES) {
      expect(QUESTIONS.filter((q) => q.category === category).length).toBeGreaterThanOrEqual(3);
    }
  });

  it("asks only about things that were said, apart from the not-known questions", () => {
    for (const q of QUESTIONS) {
      if (q.category === "not-known") {
        expect(q.state.holds).toHaveLength(0);
        continue;
      }
      expect(q.state.holds.length).toBeGreaterThan(0);
      for (const pattern of q.state.holds) {
        expect(planted.some((s) => pattern.test(s)), `${q.id} ${pattern}`).toBe(true);
      }
    }
  });

  it("marks by patterns only where the planted words themselves are the answer", () => {
    for (const q of QUESTIONS) {
      if (q.marking.by !== "patterns") continue;
      for (const pattern of q.marking.required) {
        expect(planted.some((s) => pattern.test(s)), `${q.id} ${pattern}`).toBe(true);
      }
    }
  });

  it("names nothing a model could know: no not-known answer appears anywhere in the world", () => {
    expect(planted.some((s) => /blood type|phone number|school/i.test(s))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Hermetic: building the store
// ---------------------------------------------------------------------------

describe("the recall store", () => {
  it("copied lines alone answer nothing; the pipeline and the seeded pairs do", async () => {
    const { db } = await hermeticStore();
    // The control: lines are in the store and no question's state holds yet.
    expect(questionsMissingState(QUESTIONS, await currentFacts(db))).toEqual(stateful);

    await consolidate(db, quotingExtractor() as never, {
      extraction: { ...DEFAULT_CONFIG.extraction, enabled: true } as never,
    });
    await seedPairs(db);
    const missing = questionsMissingState(QUESTIONS, await currentFacts(db));
    // Whether an old statement was replaced is the judge's call, which this
    // build does not have: only the "current" questions may be missing.
    const current = QUESTIONS.filter((q) => q.category === "current").map((q) => q.id);
    for (const id of missing) expect(current).toContain(id);
    expect(missing.length).toBeLessThan(stateful.length);
  });

  it("reports a question whose statement is absent, and one whose old statement was not replaced", () => {
    const home = QUESTIONS.find((q) => q.id === "current-home")!;
    expect(questionsMissingState([home], ["The user lives in Bristol."])).toEqual([]);
    expect(questionsMissingState([home], ["The user lives in Bath."])).toEqual(["current-home"]);
    expect(
      questionsMissingState([home], ["The user lives in Bristol.", "The user lives in Bath."]),
    ).toEqual(["current-home"]);
    const unknown = QUESTIONS.find((q) => q.id === "unknown-blood")!;
    expect(questionsMissingState([unknown], [])).toEqual([]);
  });

  it("seeds three unsettled pairs and three the user answered with a condition", async () => {
    const { db } = await hermeticStore();
    await seedPairs(db);
    const openPairs = await openConflictPairs(db);
    const openSentences = openPairs.flatMap((p) => [p.older.content, p.newer.content]).sort();
    const unsettled = SEEDED_PAIRS.filter((p) => p.state === "unsettled")
      .flatMap((p) => [p.older, p.newer])
      .sort();
    expect(openSentences).toEqual(unsettled);

    const found = await searchWithProvider(db, "Leeds office", null);
    const leeds = found.results.find((r) => /Leeds/.test(r.fact.content));
    expect(leeds).toBeDefined();
    expect(JSON.stringify(leeds)).toContain("on Mondays and Tuesdays");
  });

  it("picks the words of a question worth searching for", () => {
    expect(searchWords("What is the grain of the orders table?")).toEqual(["grain", "orders", "table"]);
    expect(searchWords("Which day do we deploy?")).toEqual(["deploy"]);
    expect(searchWords("What is the staging database called?")).toEqual(["staging", "database"]);
    expect(searchWords("Which city do I live in?")).toEqual(["city", "live"]);
  });

  it("hands over the briefing and what the store returns for the question's words", async () => {
    const { db } = await hermeticStore();
    await consolidate(db, quotingExtractor() as never, {
      extraction: { ...DEFAULT_CONFIG.extraction, enabled: true } as never,
    });
    const question = QUESTIONS.find((q) => q.id === "plain-kaleidoscope")!;
    const context = await handedContext(db, question);
    expect(context).toContain("# Facthouse Briefing");
    expect(context).toContain("brass kaleidoscope on the shelf");
    expect(context).toContain(`for the question "${question.ask}"`);

    // The question as typed matches nothing; its words do. Without the
    // per-word searches the handed arm would hand over the briefing alone.
    const grain = QUESTIONS.find((q) => q.id === "project-grain-app")!;
    expect((await searchWithProvider(db, grain.ask, null)).results).toHaveLength(0);
    const handedRows = JSON.parse((await handedContext(db, grain)).split("\n").pop()!) as {
      results: Array<{ fact: { content: string } }>;
    };
    const sentences = handedRows.results.map((r) => r.fact.content);
    expect(sentences.some((s) => /order line/.test(s))).toBe(true);
    expect(sentences.some((s) => /customer per day/.test(s))).toBe(true);
    expect(new Set(handedRows.results.map((r) => JSON.stringify(r))).size).toBe(
      handedRows.results.length,
    );
  });
});

// ---------------------------------------------------------------------------
// Hermetic: marking and arithmetic
// ---------------------------------------------------------------------------

function trial(over: Partial<Trial>): Trial {
  return {
    questionId: "plain-cat",
    arm: "as-shipped",
    trial: 1,
    answer: "",
    verdict: "fail",
    tools: [],
    tokens: 0,
    ...over,
  };
}

describe("recall marking", () => {
  it("passes a pattern-marked answer only when every required word is there", () => {
    const two = QUESTIONS.find((q) => q.id === "two-cat-car")!;
    expect(markByPatterns(two, "Your cat is Miso and you drive a Skoda Octavia.")).toBe("pass");
    expect(markByPatterns(two, "Your cat is Miso.")).toBe("fail");
    expect(markByPatterns(two, "")).toBe("fail");
    const judged = QUESTIONS.find((q) => q.id === "current-home")!;
    expect(markByPatterns(judged, "Bristol")).toBeNull();
  });

  it("strips the server prefix from a tool name", () => {
    expect(bareToolName("mcp__facthouse__search_knowledge")).toBe("search_knowledge");
    expect(bareToolName("search_knowledge")).toBe("search_knowledge");
  });

  it("gives a wide interval for a small sample and a tight one for a large one", () => {
    const small = wilson(3, 4);
    expect(small.low).toBeCloseTo(0.301, 2);
    expect(small.high).toBeCloseTo(0.954, 2);
    const large = wilson(300, 400);
    expect(large.high - large.low).toBeLessThan(0.09);
    expect(wilson(0, 0)).toEqual({ low: 0, high: 1 });
    expect(wilson(4, 4).high).toBe(1);
    expect(wilson(0, 4).low).toBe(0);
  });

  it("sorts an as-shipped miss into the store, the asking, or the answering", () => {
    expect(classifyMiss(trial({ tools: ["search_knowledge"] }), false)).toBe("not-surfaced");
    expect(classifyMiss(trial({ tools: [] }), true)).toBe("not-asked");
    expect(classifyMiss(trial({ tools: ["capture_fact"] }), true)).toBe("not-asked");
    expect(classifyMiss(trial({ tools: ["get_session_context"] }), true)).toBe("asked-and-wrong");
    expect(classifyMiss(trial({ tools: ["get_entity"] }), true)).toBe("asked-and-wrong");
  });

  it("summarises counts per arm and kind, and splits the as-shipped misses", () => {
    const trials: Trial[] = [
      // plain-cat: handed passes; shipped never asked.
      trial({ questionId: "plain-cat", arm: "no-memory", tokens: 10 }),
      trial({ questionId: "plain-cat", arm: "handed", verdict: "pass", tokens: 30 }),
      trial({ questionId: "plain-cat", arm: "as-shipped", tools: [], tokens: 20 }),
      // plain-piano: handed fails, so the store did not surface it.
      trial({ questionId: "plain-piano", arm: "no-memory" }),
      trial({ questionId: "plain-piano", arm: "handed", verdict: "fail" }),
      trial({ questionId: "plain-piano", arm: "as-shipped", tools: ["search_knowledge"] }),
      // unknown-blood: everything passes; shipped loaded the briefing and searched.
      trial({ questionId: "unknown-blood", arm: "no-memory", verdict: "pass" }),
      trial({ questionId: "unknown-blood", arm: "handed", verdict: "pass" }),
      trial({
        questionId: "unknown-blood",
        arm: "as-shipped",
        verdict: "pass",
        tools: ["get_session_context", "search_knowledge"],
      }),
      // current-home: handed passes; shipped searched and still missed, unclear.
      trial({ questionId: "current-home", arm: "handed", verdict: "pass" }),
      trial({
        questionId: "current-home",
        arm: "as-shipped",
        verdict: "unclear",
        tools: ["search_knowledge"],
      }),
    ];
    const s = summarise(QUESTIONS, trials, ["current-gp"]);
    expect(s.questions).toBe(4);
    expect(s.trialsPerQuestion).toBe(1);
    expect(s.cells["no-memory"].all).toMatchObject({ passes: 1, total: 3 });
    expect(s.cells.handed.all).toMatchObject({ passes: 3, total: 4 });
    expect(s.cells["as-shipped"].all).toMatchObject({ passes: 1, total: 4, unclear: 1 });
    expect(s.cells["as-shipped"].plain).toMatchObject({ passes: 0, total: 2 });
    expect(s.cells["as-shipped"]["not-known"]).toMatchObject({ passes: 1, total: 1 });
    expect(s.cells["as-shipped"].project.total).toBe(0);
    expect(s.asShipped).toMatchObject({ trials: 4, loadedBriefing: 1, askedTheStore: 3 });
    expect(s.asShipped.misses).toEqual({
      "not-surfaced": 1,
      "not-asked": 1,
      "asked-and-wrong": 1,
    });
    expect(s.asShipped.missedQuestions["not-asked"]).toEqual(["plain-cat"]);
    expect(s.asShipped.missedQuestions["not-surfaced"]).toEqual(["plain-piano"]);
    expect(s.tokens).toEqual({ "no-memory": 10, "as-shipped": 20, handed: 30 });
    expect(s.stateMissing).toEqual(["current-gp"]);

    const report = formatReport(s, { agent: "recording" });
    expect(report).toContain("- agent: recording");
    expect(report).toMatch(/\| plain \| 0\/2 \(\d+%-\d+%\) \| 0\/2 \(\d+%-\d+%\) \| 1\/2 /);
    expect(report).toContain("| project | - | - | - |");
    expect(report).toContain("loaded the briefing (get_session_context): 1/4");
    expect(report).toContain("the agent read nothing from the store: 1 (plain-cat)");
    expect(report).toContain("current-gp");
    expect(report).toContain("exploration");
  });

  it("refuses a trial for a question it does not know", () => {
    expect(() => summarise(QUESTIONS, [trial({ questionId: "no-such" })])).toThrow(/unknown question/);
  });
});

// ---------------------------------------------------------------------------
// Hermetic: the agent's command line and its output
// ---------------------------------------------------------------------------

describe("the recall agent", () => {
  it("has no built-in tools, no user settings and no other MCP servers, in every arm", () => {
    const plain = agentArgs({ model: "sonnet" });
    const at = (flag: string) => plain[plain.indexOf(flag) + 1];
    expect(at("--tools")).toBe("");
    expect(at("--setting-sources")).toBe("");
    expect(plain).toContain("--strict-mcp-config");
    expect(plain).toContain("--no-session-persistence");
    expect(at("--system-prompt")).toBe(AGENT_SYSTEM_PROMPT);
    expect(plain).not.toContain("--mcp-config");
    expect(plain).not.toContain("--allowedTools");
  });

  it("attaches only the benchmark's server in the as-shipped arm", () => {
    const shipped = agentArgs({ model: "sonnet", mcpConfig: "C:/tmp/mcp.json" });
    expect(shipped[shipped.indexOf("--mcp-config") + 1]).toBe("C:/tmp/mcp.json");
    expect(shipped[shipped.indexOf("--allowedTools") + 1]).toBe("mcp__facthouse");
    const config = mcpConfigFor("C:\\dev\\app\\dist\\index.js", "C:\\tmp\\store") as {
      mcpServers: Record<string, { args: string[]; env: Record<string, string> }>;
    };
    expect(Object.keys(config.mcpServers)).toEqual(["facthouse"]);
    expect(config.mcpServers.facthouse!.env).toEqual({ FACTHOUSE_DATA: "C:/tmp/store" });
  });

  it("reads the tools called, the answer and the tokens from the stream", () => {
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", tools: ["mcp__facthouse__search_knowledge"] }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "mcp__facthouse__get_session_context" }] },
      }),
      "not json",
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text" },
            { type: "tool_use", name: "mcp__facthouse__search_knowledge" },
          ],
        },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        result: "On the shelf above your desk.",
        usage: { input_tokens: 4, output_tokens: 20, cache_read_input_tokens: 100 },
      }),
    ].join("\n");
    expect(parseAgentStream(stream)).toEqual({
      answer: "On the shelf above your desk.",
      tools: ["get_session_context", "search_knowledge"],
      tokens: 124,
    });
  });

  it("reports a run that ended in an error, or never ended", () => {
    const failed = JSON.stringify({ type: "result", subtype: "error_max_turns", result: "" });
    expect(parseAgentStream(failed).error).toMatch(/error_max_turns/);
    expect(parseAgentStream("").error).toMatch(/no result/);
  });

  it("puts store content in the prompt only in the handed arm", () => {
    expect(promptFor("no-memory", "What is my cat called?")).not.toContain("memory store");
    expect(promptFor("as-shipped", "What is my cat called?")).toBe(
      promptFor("no-memory", "What is my cat called?"),
    );
    expect(promptFor("handed", "What is my cat called?", "CONTEXT")).toContain("CONTEXT");
    expect(() => promptFor("handed", "What is my cat called?")).toThrow(/context/);
  });

  it("asks the judge one criterion and reads anything unreadable as unclear", () => {
    const prompt = judgePrompt("Which city do I live in?", "States Bristol.", "You live in Bristol.");
    expect(prompt).toContain("Criterion: States Bristol.");
    expect(prompt).toContain("You live in Bristol.");
    expect(parseJudge('{"reasoning":"It says Bristol.","verdict":"pass"}')).toBe("pass");
    expect(parseJudge('{"reasoning":"No.","verdict":"fail"}')).toBe("fail");
    expect(parseJudge('{"verdict":"maybe"}')).toBe("unclear");
    expect(parseJudge("pass")).toBe("unclear");
    expect(parseJudge("")).toBe("unclear");
  });
});

// ---------------------------------------------------------------------------
// Hermetic: the runner, with scripted agents
// ---------------------------------------------------------------------------

describe("the recall runner", () => {
  const ask = QUESTIONS.filter((q) =>
    ["plain-cat", "plain-piano", "unknown-blood"].includes(q.id),
  );
  const handed = new Map([
    ["plain-cat", "The user has a tabby cat called Miso."],
    // The store's output for this one does not hold the answer.
    ["plain-piano", "Nothing relevant."],
    ["unknown-blood", "Nothing relevant."],
  ]);
  /** Passes an answer that admits not knowing; the only judged question here. */
  const judge: RunModel = async ({ prompt }) => ({
    answer: JSON.stringify({
      reasoning: "scripted",
      verdict: /Answer to mark:\n.*do not know/s.test(prompt) ? "pass" : "fail",
    }),
    tools: [],
    tokens: 1,
  });

  function scripted(shipped: (prompt: string) => { answer: string; tools: string[] }): RunModel {
    return async ({ prompt, mcpConfig }) => {
      if (mcpConfig) {
        const config = JSON.parse(readFileSync(mcpConfig, "utf-8")) as {
          mcpServers: { facthouse: { env: { FACTHOUSE_DATA: string } } };
        };
        // Each conversation gets its own copy of the store.
        expect(existsSync(path.join(config.mcpServers.facthouse.env.FACTHOUSE_DATA, "marker"))).toBe(
          true,
        );
        return { ...shipped(prompt), tokens: 5 };
      }
      // Handed: repeat what was handed over. Alone: admit not knowing.
      const answer = prompt.includes("Using the above") ? prompt : "I do not know.";
      return { answer, tools: [], tokens: 3 };
    };
  }

  async function run(agent: RunModel, trials = 2): Promise<Trial[]> {
    const storeDir = tmp("facthouse-recall-store-");
    writeFileSync(path.join(storeDir, "marker"), "x");
    return runBenchmark({
      storeDir,
      workRoot: tmp("facthouse-recall-work-"),
      serverEntry: SERVER,
      questions: ask,
      trials,
      concurrency: 3,
      agent,
      judge,
      handed,
    });
  }

  it("runs every question under every arm for every trial, in separate project directories", async () => {
    const seen: string[] = [];
    const agent: RunModel = async (request) => {
      seen.push(path.basename(request.cwd));
      return scripted(() => ({ answer: "I do not know.", tools: [] }))(request);
    };
    const trials = await run(agent);
    expect(trials).toHaveLength(ask.length * ARMS.length * 2);
    expect(new Set(seen)).toEqual(new Set(["home"]));
    for (const arm of ARMS) expect(trials.filter((t) => t.arm === arm)).toHaveLength(6);
  });

  it("an agent that reads nothing misses for not asking, where the store had the answer", async () => {
    const s = summarise(
      QUESTIONS,
      await run(scripted(() => ({ answer: "I do not know.", tools: [] }))),
    );
    expect(s.cells["no-memory"].all.passes).toBe(2); // the not-known question, twice
    expect(s.cells.handed.plain).toMatchObject({ passes: 2, total: 4 });
    expect(s.asShipped.misses).toEqual({ "not-surfaced": 2, "not-asked": 2, "asked-and-wrong": 0 });
    expect(s.asShipped.missedQuestions["not-asked"]).toEqual(["plain-cat"]);
    expect(s.asShipped.missedQuestions["not-surfaced"]).toEqual(["plain-piano"]);
    expect(s.asShipped.askedTheStore).toBe(0);
  });

  it("an agent that searches and answers rightly passes; one that searches and errs is asked-and-wrong", async () => {
    const right = summarise(
      QUESTIONS,
      await run(
        scripted((prompt) => ({
          answer: /cat/.test(prompt) ? "Miso." : "I do not know.",
          tools: ["get_session_context", "search_knowledge"],
        })),
      ),
    );
    expect(right.cells["as-shipped"].all.passes).toBe(4);
    expect(right.asShipped).toMatchObject({ loadedBriefing: 6, askedTheStore: 6 });
    expect(right.asShipped.misses).toEqual({ "not-surfaced": 2, "not-asked": 0, "asked-and-wrong": 0 });

    const wrong = summarise(
      QUESTIONS,
      await run(scripted(() => ({ answer: "Biscuit.", tools: ["search_knowledge"] }))),
    );
    // The cat: the store had it, the agent searched and still erred. The other
    // two: handing the store's output over did not yield the answer either.
    expect(wrong.asShipped.misses).toEqual({ "not-surfaced": 4, "not-asked": 0, "asked-and-wrong": 2 });
    expect(wrong.asShipped.missedQuestions["asked-and-wrong"]).toEqual(["plain-cat"]);
  });

  it("an agent process that fails is a miss with its error kept, not a dropped trial", async () => {
    const failing: RunModel = async (request) =>
      request.mcpConfig
        ? { answer: "", tools: [], tokens: 0, error: "agent exited 1" }
        : scripted(() => ({ answer: "", tools: [] }))(request);
    const trials = await run(failing, 1);
    const shipped = trials.filter((t) => t.arm === "as-shipped");
    expect(shipped).toHaveLength(3);
    for (const t of shipped) {
      expect(t.verdict).toBe("fail");
      expect(t.error).toBe("agent exited 1");
    }
  });
});

// ---------------------------------------------------------------------------
// Live: skip unless required; fail-closed when required
// ---------------------------------------------------------------------------

function probeLive(): { command: string[] } | string {
  if (!existsSync(SERVER) || !existsSync(CLI)) return "dist/ is not built";
  const probe = probeCliProvider();
  if (!probe.available) return `claude CLI not available (${probe.command.join(" ")} --version failed)`;
  return { command: probe.command };
}

// Do not spawn `--version` on every `npm test`. The live path is opt-in.
const live = required ? probeLive() : "not opted in";

describe.runIf(required)("the recall eval is required in this run", () => {
  it("has a built server and a live claude CLI to ask", () => {
    expect(typeof live === "string" ? live : null).toBeNull();
  });
});

describe.skipIf(!required || typeof live === "string")(
  !required
    ? "recall with a live agent — skipped unless npm run test:recall"
    : typeof live === "string"
      ? `recall with a live agent — SKIPPED: ${live}`
      : "recall with a live agent",
  () => {
    const trialsPerQuestion = Number(process.env.FACTHOUSE_RECALL_TRIALS ?? 2);
    // A comma-separated list of question-id prefixes, for a partial run.
    const only = (process.env.FACTHOUSE_RECALL_ONLY ?? "").split(",").filter(Boolean);
    const questions =
      only.length > 0 ? QUESTIONS.filter((q) => only.some((p) => q.id.startsWith(p))) : QUESTIONS;

    function cli(args: string[], timeout = 60_000) {
      const env: Record<string, string | undefined> = withoutStoreEnv();
      // The configured provider, not a developer's shell override: a store
      // built by the heuristic extractor would not be the product.
      env.FACTHOUSE_PROVIDER = "cli";
      return spawnSync(process.execPath, [CLI, ...args], {
        encoding: "utf-8",
        env: env as NodeJS.ProcessEnv,
        timeout,
      });
    }

    it(
      "builds the store through the pipeline, asks under three arms and writes the report",
      async () => {
        if (typeof live === "string") throw new Error(live);
        expect(questions.length).toBeGreaterThan(0);

        // 1. The store, through the product's own commands.
        const dir = tmp("facthouse-recall-live-");
        expect(cli(["init", dir, "--yes"]).status).toBe(0);
        const home = path.join(dir, "claude-home");
        const lines = writeTranscripts(home);
        const configPath = path.join(dir, "config.json");
        const config = JSON.parse(readFileSync(configPath, "utf-8"));
        const serving = {
          ...config,
          // Manual only: no conversation may start a consolidation of its own.
          consolidation: { ...config.consolidation, triggers: ["manual"], threshold: 100000 },
        };
        writeFileSync(
          configPath,
          JSON.stringify({ ...serving, sources: transcriptSources(home) }, null, 2),
        );
        const copied = cli(["consolidate", "--copy", "--json", "--data", dir]);
        expect(copied.status).toBe(0);
        expect(JSON.parse(copied.stdout).eventsCopied).toBe(lines);
        const consolidated = cli(["consolidate", "--all", "--data", dir], 900_000);
        expect(consolidated.status).toBe(0);
        // Serve with no sources, so answering a question never copies or extracts.
        writeFileSync(configPath, JSON.stringify({ ...serving, sources: [] }, null, 2));

        // 2. Seed, check what the store holds, and prepare what gets handed over.
        const db = openDatabase(path.join(dir, SQLITE_MEMORY_FILENAME));
        const handed = new Map<string, string>();
        let stateMissing: string[] = [];
        let facts: string[] = [];
        try {
          await seedPairs(db);
          facts = await currentFacts(db);
          stateMissing = questionsMissingState(questions, facts);
          for (const q of questions) handed.set(q.id, await handedContext(db, q));
        } finally {
          await closeDatabase(db);
        }
        // Fail closed: a store that does not even hold the plainly stated
        // facts was not built by a working extractor, and measures nothing.
        const plainMissing = stateMissing.filter((id) => id.startsWith("plain-"));
        expect(plainMissing, "plain facts missing from the built store").toEqual([]);

        // 3. Ask.
        const env = withoutStoreEnv() as NodeJS.ProcessEnv;
        const model = CLI_DEFAULT_INTEGRATE_MODEL;
        const agent = cliModel({ command: live.command, model, env, timeoutMs: 240_000 });
        let done = 0;
        const total = questions.length * ARMS.length * trialsPerQuestion;
        const trials = await runBenchmark({
          storeDir: dir,
          workRoot: tmp("facthouse-recall-work-"),
          serverEntry: SERVER,
          questions,
          trials: trialsPerQuestion,
          concurrency: 4,
          agent,
          judge: agent,
          handed,
          onTrial: () => {
            done += 1;
            if (done % 12 === 0 || done === total) process.stderr.write(`recall: ${done}/${total}\n`);
          },
        });

        // 4. Report.
        const summary = summarise(questions, trials, stateMissing);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        mkdirSync(REPORTS, { recursive: true });
        const report = formatReport(summary, {
          run: stamp,
          "agent and judge model": model,
          "current facts in the store": String(facts.length),
        });
        writeFileSync(path.join(REPORTS, `report-${stamp}.md`), report);
        writeFileSync(
          path.join(REPORTS, `report-${stamp}.json`),
          // The synthetic store's sentences and what was handed over, so a
          // surprising row can be read back to its cause.
          JSON.stringify({ summary, trials, facts, handed: Object.fromEntries(handed) }, null, 2),
        );
        process.stderr.write(`\n${report}\nwritten to ${path.join(REPORTS, `report-${stamp}.md`)}\n`);

        // 5. The measurement happened. Pass rates are results, not assertions.
        expect(trials).toHaveLength(total);
        const errors = trials.filter((t) => t.error);
        expect(errors.map((t) => `${t.questionId}/${t.arm}: ${t.error}`)).toEqual([]);
        // The server really was attached: some as-shipped conversation used it.
        const shipped = trials.filter((t) => t.arm === "as-shipped");
        expect(shipped.some((t) => t.tools.length > 0)).toBe(true);
        // And the other arms really had no tools.
        expect(trials.filter((t) => t.arm !== "as-shipped").every((t) => t.tools.length === 0)).toBe(
          true,
        );
      },
      60 * 60_000,
    );
  },
);
