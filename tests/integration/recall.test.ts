/**
 * Does the store's knowledge reach the answer?
 *
 * Every other eval asserts that a fact is in the store. None asks a model a
 * question and marks what it says, so nothing measures whether an agent uses
 * the store when it should. This one does, on a synthetic world, under three
 * conditions: the model alone; the built server attached, as shipped; and
 * the store's own rows for the question handed over. An as-shipped miss is
 * then one of: even the right rows were not enough, the agent read nothing,
 * the agent read and still missed, or it invented an answer the store does
 * not have.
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
import { buildBriefing } from "../../src/tools/resources.js";
import { CLI_DEFAULT_INTEGRATE_MODEL, DEFAULT_CONFIG } from "../../src/types/config.js";
import type { SessionEvent } from "../../src/types/data.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";
import {
  AGENT_SYSTEM_PROMPT,
  ALLOWED_TOOLS,
  agentArgs,
  agentEnv,
  cliModel,
  judgePrompt,
  parseAgentStream,
  parseJudge,
  promptFor,
  type AgentOutcome,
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
import { mcpConfigFor, rowsReturned, runBenchmark } from "../helpers/recall/run.js";
import {
  FILLER_COUNT,
  briefingHolds,
  currentFacts,
  handedContext,
  neededFactIds,
  questionsMissingState,
  seedFiller,
  seedPairs,
  transcriptSources,
  writeTranscripts,
} from "../helpers/recall/store.js";
import {
  CATEGORIES,
  QUESTIONS,
  SEEDED_PAIRS,
  SESSIONS,
  fillerFacts,
} from "../helpers/recall/world.js";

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
  // A server child of a timed-out agent can hold a store file for a moment.
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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

/** A file-backed store with the world's lines copied in, and no model. */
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

async function extractAll(db: Db): Promise<void> {
  await consolidate(db, quotingExtractor() as never, {
    extraction: { ...DEFAULT_CONFIG.extraction, enabled: true } as never,
  });
}

const stateful = QUESTIONS.filter((q) => q.state.holds.length > 0).map((q) => q.id);
const question = (id: string) => QUESTIONS.find((q) => q.id === id)!;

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

  it("gives no project away: session ids and planted words do not name one", () => {
    for (const session of SESSIONS) expect(session.id).not.toMatch(/home|app|warehouse/);
    expect(planted.some((s) => /\b(app|warehouse|wh)_?\w*stage|app project|warehouse project/i.test(s))).toBe(
      false,
    );
  });

  it("plants no answer to a not-known question, in the world or in the filler", () => {
    const everything = [...planted, ...fillerFacts(FILLER_COUNT).map((f) => f.content)];
    expect(everything.some((s) => /blood type|phone number|school/i.test(s))).toBe(false);
  });

  it("makes filler that no question could be answered from", () => {
    const filler = fillerFacts(FILLER_COUNT);
    expect(new Set(filler.map((f) => f.content)).size).toBe(FILLER_COUNT);
    for (const q of QUESTIONS) {
      for (const pattern of q.state.holds) {
        expect(filler.some((f) => pattern.test(f.content)), `${q.id} ${pattern}`).toBe(false);
      }
    }
    expect(filler.filter((f) => f.importance > 0.9).length).toBe(FILLER_COUNT / 2);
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

    await extractAll(db);
    await seedPairs(db);
    const missing = questionsMissingState(QUESTIONS, await currentFacts(db));
    // Whether an old statement was replaced is the judge's call, which this
    // build does not have. Every other kind of question must be answerable.
    const notCurrent = QUESTIONS.filter((q) => q.category !== "current").map((q) => q.id);
    expect(missing.filter((id) => notCurrent.includes(id))).toEqual([]);
  });

  it("reports a question whose statement is absent, and one whose old statement was not replaced", () => {
    const home = question("current-home");
    expect(questionsMissingState([home], ["The user now lives in Bristol rather than Bath."])).toEqual([]);
    expect(questionsMissingState([home], ["The user lives in Bath."])).toEqual(["current-home"]);
    // The old statement, as an extractor words it, still current beside the new.
    expect(
      questionsMissingState(
        [home],
        ["The user lives in Bristol.", "The user lives in a flat near the station in Bath."],
      ),
    ).toEqual(["current-home"]);
    expect(questionsMissingState([question("unknown-blood")], [])).toEqual([]);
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

  it("hands over the briefing and the store's own rows for the facts a question is about", async () => {
    const { db } = await hermeticStore();
    await extractAll(db);
    const grain = question("project-grain-app");
    // The question as typed finds nothing: search matches words.
    expect((await searchWithProvider(db, grain.ask, null)).results).toHaveLength(0);

    const context = await handedContext(db, grain);
    expect(context).toContain("# Facthouse Briefing");
    const handed = JSON.parse(context.split("\n").pop()!) as {
      results: Array<{ fact: { content: string }; note?: string }>;
    };
    const sentences = handed.results.map((r) => r.fact.content).sort();
    expect(sentences).toEqual([
      "In this project the grain of the orders table is one row per customer per day.",
      "In this project the grain of the orders table is one row per order line.",
    ]);
    // Rows as search returns them, not bare sentences.
    for (const row of handed.results) expect(row.note).toBeUndefined();

    // A not-known question has no rows; a short-worded one still gets its row.
    const none = JSON.parse((await handedContext(db, question("unknown-blood"))).split("\n").pop()!);
    expect(none.results).toEqual([]);
    const cat = JSON.parse((await handedContext(db, question("plain-cat"))).split("\n").pop()!) as {
      results: Array<{ fact: { content: string } }>;
    };
    expect(cat.results.map((r) => r.fact.content)).toEqual(["I have a tabby cat called Miso."]);
  });

  it("identifies the facts a question relies on, one list for each thing it needs", async () => {
    const { db } = await hermeticStore();
    await extractAll(db);
    const grain = await neededFactIds(db, question("project-grain-app"));
    expect(grain.map((ids) => ids.length)).toEqual([1, 1]);
    expect(grain[0]![0]).not.toBe(grain[1]![0]);
    expect(await neededFactIds(db, question("unknown-blood"))).toEqual([]);

    // Counted from what the tools returned: every needed thing, or it is short.
    const [line, day] = [grain[0]![0]!, grain[1]![0]!];
    expect(rowsReturned(grain, [])).toEqual({ rowsNeeded: 2, rowsReturned: 0 });
    expect(rowsReturned(grain, ["nothing", `a row with ${line}`])).toEqual({ rowsNeeded: 2, rowsReturned: 1 });
    expect(rowsReturned(grain, [`${line} and`, `then ${day}`])).toEqual({ rowsNeeded: 2, rowsReturned: 2 });
    expect(rowsReturned([], ["anything"])).toEqual({ rowsNeeded: 0, rowsReturned: 0 });
  });

  it("filler crowds the planted facts out of the briefing", async () => {
    const { db } = await hermeticStore();
    await extractAll(db);
    const held = async () => {
      const briefing = await buildBriefing(db);
      return QUESTIONS.filter((q) => briefingHolds(briefing, q)).length;
    };
    const before = await held();
    expect(before).toBeGreaterThan(8);
    await seedFiller(db);
    expect((await currentFacts(db)).length).toBeGreaterThanOrEqual(FILLER_COUNT);
    expect(await held()).toBeLessThan(before / 2);
    expect(briefingHolds("anything", question("unknown-blood"))).toBe(false);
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
    toolInputs: [],
    tokens: 0,
    ...over,
  };
}

describe("recall marking", () => {
  it("passes a pattern-marked answer only when every required word is there", () => {
    const two = question("two-cat-car");
    expect(markByPatterns(two, "Your cat is Miso and you drive a Skoda Octavia.")).toBe("pass");
    expect(markByPatterns(two, "Your cat is Miso.")).toBe("fail");
    expect(markByPatterns(two, "")).toBe("fail");
    expect(markByPatterns(question("current-home"), "Bristol")).toBeNull();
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

  it("sorts an as-shipped miss into the rows, the asking, the answering, or invention", () => {
    const got = (tools: string[], rowsNeeded: number, returned: number) =>
      trial({ tools, rowsNeeded, rowsReturned: returned });
    expect(classifyMiss(got(["search_knowledge"], 1, 1), false)).toBe("rows-not-enough");
    // Never searched, and what it needed was not in its briefing.
    expect(classifyMiss(got([], 1, 0), true)).toBe("not-asked");
    expect(classifyMiss(got(["get_session_context"], 1, 0), true)).toBe("not-asked");
    // Searched, and the store did not return everything the question needs.
    expect(classifyMiss(got(["search_knowledge"], 1, 0), true)).toBe("searched-not-found");
    expect(classifyMiss(got(["get_session_context", "get_entity"], 2, 1), true)).toBe(
      "searched-not-found",
    );
    // The store returned it (from a search, or in the briefing) and it still missed.
    expect(classifyMiss(got(["search_knowledge"], 2, 2), true)).toBe("given-and-wrong");
    expect(classifyMiss(got(["get_session_context"], 1, 1), true)).toBe("given-and-wrong");
    // A question the store cannot answer: whatever else is true, it made one up.
    expect(classifyMiss(trial({ tools: ["search_knowledge"] }), true, true)).toBe("invented");
    expect(classifyMiss(trial({ tools: [] }), false, true)).toBe("invented");
  });

  it("summarises counts per arm and kind, and splits the as-shipped misses", () => {
    const trials: Trial[] = [
      // plain-cat: handed passes; shipped never asked.
      trial({ questionId: "plain-cat", arm: "no-memory", tokens: 10 }),
      trial({ questionId: "plain-cat", arm: "handed", verdict: "pass", tokens: 30 }),
      trial({ questionId: "plain-cat", arm: "as-shipped", tools: [], rowsNeeded: 1, rowsReturned: 0, tokens: 20 }),
      // plain-allergy: handed passes; shipped searched and the store returned nothing.
      trial({ questionId: "plain-allergy", arm: "handed", verdict: "pass" }),
      trial({
        questionId: "plain-allergy",
        arm: "as-shipped",
        tools: ["search_knowledge"],
        rowsNeeded: 1,
        rowsReturned: 0,
      }),
      // plain-piano: handed fails, so even the right rows were not enough.
      trial({ questionId: "plain-piano", arm: "no-memory" }),
      trial({ questionId: "plain-piano", arm: "handed", verdict: "fail" }),
      trial({ questionId: "plain-piano", arm: "as-shipped", tools: ["search_knowledge"] }),
      // unknown-blood: alone and handed pass; shipped searched and then invented.
      trial({ questionId: "unknown-blood", arm: "no-memory", verdict: "pass", judgeTokens: 7 }),
      trial({ questionId: "unknown-blood", arm: "handed", verdict: "pass", judgeTokens: 7 }),
      trial({
        questionId: "unknown-blood",
        arm: "as-shipped",
        verdict: "fail",
        tools: ["get_session_context", "search_knowledge"],
        judgeTokens: 7,
      }),
      // current-home: handed passes; shipped was given the row; the judge could not be read.
      trial({ questionId: "current-home", arm: "handed", verdict: "pass", judgeTokens: 7 }),
      trial({
        questionId: "current-home",
        arm: "as-shipped",
        verdict: "unclear",
        tools: ["search_knowledge"],
        rowsNeeded: 1,
        rowsReturned: 1,
        judgeError: "the judge's reply could not be read",
      }),
    ];
    const s = summarise(QUESTIONS, trials, ["current-gp"]);
    expect(s.questions).toBe(5);
    expect(s.trialsPerQuestion).toBe(1);
    expect(s.cells["no-memory"].all).toMatchObject({ passes: 1, total: 3 });
    expect(s.cells.handed.all).toMatchObject({ passes: 4, total: 5 });
    expect(s.cells["as-shipped"].all).toMatchObject({ passes: 0, total: 5, unclear: 1 });
    expect(s.cells["as-shipped"].plain).toMatchObject({ passes: 0, total: 3 });
    expect(s.cells["as-shipped"].project.total).toBe(0);
    expect(s.asShipped).toMatchObject({ trials: 5, loadedBriefing: 1, askedTheStore: 4 });
    expect(s.asShipped.misses).toEqual({
      "rows-not-enough": 1,
      "not-asked": 1,
      "searched-not-found": 1,
      "given-and-wrong": 1,
      invented: 1,
    });
    expect(s.asShipped.missedQuestions["searched-not-found"]).toEqual(["plain-allergy"]);
    expect(s.asShipped.missedQuestions["given-and-wrong"]).toEqual(["current-home"]);
    expect(s.asShipped.missedQuestions["not-asked"]).toEqual(["plain-cat"]);
    expect(s.asShipped.missedQuestions["rows-not-enough"]).toEqual(["plain-piano"]);
    expect(s.asShipped.missedQuestions.invented).toEqual(["unknown-blood"]);
    expect(s.tokens).toEqual({ "no-memory": 10, "as-shipped": 20, handed: 30 });
    expect(s.judge).toEqual({ calls: 5, errors: 1, tokens: 28 });
    expect(s.stateMissing).toEqual(["current-gp"]);

    const report = formatReport(s, { agent: "recording" });
    expect(report).toContain("- agent: recording");
    expect(report).toMatch(/\| plain \| 0\/2 \(\d+%-\d+%\) \| 0\/3 \(\d+%-\d+%\) \| 2\/3 /);
    expect(report).toMatch(/\| current \| - \| 0\/1 \(\d+%-\d+%\), 1 unclear \|/);
    expect(report).toContain("| project | - | - | - |");
    expect(report).toContain("loaded the briefing (get_session_context): 1/5");
    expect(report).toContain("the agent never searched, and the rows were not in its briefing: 1 (plain-cat)");
    expect(report).toContain("the agent searched and the store did not return the rows: 1 (plain-allergy)");
    expect(report).toContain("the store returned the rows and the agent still missed: 1 (current-home)");
    expect(report).toContain("the store has no answer and the agent gave one: 1 (unknown-blood)");
    expect(report).toContain("judge calls: 5, of which failed or unreadable: 1");
    expect(report).toContain("current-gp");
    expect(report).toContain("exploration");
    expect(report).toContain("best case for following instructions");
  });

  it("does not blame the agent when the handed arm only tied", () => {
    const tied: Trial[] = [
      trial({ questionId: "plain-cat", arm: "handed", verdict: "pass", trial: 1 }),
      trial({ questionId: "plain-cat", arm: "handed", verdict: "fail", trial: 2 }),
      trial({ questionId: "plain-cat", arm: "as-shipped", tools: ["search_knowledge"] }),
    ];
    expect(summarise(QUESTIONS, tied).asShipped.misses["rows-not-enough"]).toBe(1);
    const won = tied.map((t) => (t.arm === "handed" ? { ...t, verdict: "pass" as const } : t));
    expect(summarise(QUESTIONS, won).asShipped.misses["given-and-wrong"]).toBe(1);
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
    expect(at("--system-prompt")).toBe(AGENT_SYSTEM_PROMPT);
    expect(plain).toContain("--strict-mcp-config");
    expect(plain).toContain("--no-session-persistence");
    expect(plain).not.toContain("--mcp-config");
    expect(plain).not.toContain("--allowedTools");
  });

  it("attaches only the benchmark's server, and lets only its reading tools run", () => {
    const shipped = agentArgs({ model: "sonnet", mcpConfig: "C:/tmp/mcp.json" });
    expect(shipped[shipped.indexOf("--mcp-config") + 1]).toBe("C:/tmp/mcp.json");
    expect(shipped[shipped.indexOf("--allowedTools") + 1]).toBe(ALLOWED_TOOLS.join(","));
    expect(ALLOWED_TOOLS).toEqual([
      "mcp__facthouse__get_session_context",
      "mcp__facthouse__search_knowledge",
      "mcp__facthouse__get_context",
      "mcp__facthouse__get_entity",
    ]);
    const config = mcpConfigFor("C:\\dev\\app\\dist\\index.js", "C:\\tmp\\store") as {
      mcpServers: Record<string, { args: string[]; env: Record<string, string> }>;
    };
    expect(Object.keys(config.mcpServers)).toEqual(["facthouse"]);
    expect(config.mcpServers.facthouse!.env).toEqual({ FACTHOUSE_DATA: "C:/tmp/store" });
  });

  it("passes none of this product's environment to the agent", () => {
    const env = agentEnv({
      PATH: "x",
      FACTHOUSE_DATA: "C:/real",
      FACTHOUSE_EMBEDDING_PROVIDER: "ollama",
      facthouse_project: "p",
      HOME: "h",
    });
    expect(env).toEqual({ PATH: "x", HOME: "h" });
  });

  it("reads the tools called, what they were called with, the answer and the tokens", () => {
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", tools: ["mcp__facthouse__search_knowledge"] }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "call-1", name: "mcp__facthouse__get_session_context" }],
        },
      }),
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: "the briefing" }] },
      }),
      "not json",
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text" },
            {
              type: "tool_use",
              id: "call-2",
              name: "mcp__facthouse__search_knowledge",
              input: { query: "kaleidoscope" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "call-2", content: [{ type: "text", text: "rows" }] },
            { type: "tool_result", tool_use_id: "call-9", content: "for a call never made" },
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
      toolInputs: ["{}", '{"query":"kaleidoscope"}'],
      toolResults: ["the briefing", '[{"type":"text","text":"rows"}]'],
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

  it("asks the judge one criterion, keeps its reasoning, and flags a reply it cannot read", () => {
    const prompt = judgePrompt("Which city do I live in?", "States Bristol.", "You live in Bristol.");
    expect(prompt).toContain("Criterion: States Bristol.");
    expect(prompt).toContain("You live in Bristol.");
    expect(parseJudge('{"reasoning":"It says Bristol.","verdict":"pass"}')).toEqual({
      verdict: "pass",
      reasoning: "It says Bristol.",
    });
    expect(parseJudge('{"reasoning":"No.","verdict":"fail"}').verdict).toBe("fail");
    expect(parseJudge('{"reasoning":"Hard to say.","verdict":"unclear"}')).toEqual({
      verdict: "unclear",
      reasoning: "Hard to say.",
    });
    for (const unreadable of ['{"verdict":"maybe"}', "pass", ""]) {
      expect(parseJudge(unreadable)).toEqual({ verdict: "unclear", reasoning: "", unreadable: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Hermetic: the runner, with scripted agents
// ---------------------------------------------------------------------------

describe("the recall runner", () => {
  const ask = QUESTIONS.filter((q) =>
    ["plain-cat", "plain-piano", "unknown-blood", "project-deploy-app"].includes(q.id),
  );
  const handed = new Map([
    ["plain-cat", "The user has a tabby cat called Miso."],
    // The rows for this one are not enough to answer from.
    ["plain-piano", "Nothing relevant."],
    ["unknown-blood", "Nothing relevant. I do not know."],
    ["project-deploy-app", "Nothing relevant."],
  ]);
  /** Passes an answer that admits not knowing, where not knowing is the criterion. */
  const judge: RunModel = async ({ prompt }) => ({
    answer: JSON.stringify({
      reasoning: "scripted",
      verdict:
        /has no record/.test(prompt) && /Answer to mark:\n.*do not know/s.test(prompt)
          ? "pass"
          : "fail",
    }),
    tools: [],
    toolInputs: [],
    toolResults: [],
    tokens: 1,
  });
  /** Which facts each question relies on, as the store would identify them. */
  const needed = new Map<string, string[][]>([
    ["plain-cat", [["fact-cat"]]],
    ["plain-piano", [["fact-piano"]]],
    ["unknown-blood", []],
    ["project-deploy-app", [["fact-tuesday"], ["fact-friday"]]],
  ]);
  /** An agent's turn: its answer, the tools it called, and what the last one returned. */
  const outcome = (answer: string, tools: string[] = [], returned = ""): AgentOutcome => ({
    answer,
    tools,
    toolInputs: tools.map(() => "{}"),
    toolResults: tools.map((_, i) => (i === tools.length - 1 ? returned : "")),
    tokens: 5,
  });

  function scripted(shipped: (prompt: string) => AgentOutcome, seenStores?: string[]): RunModel {
    return async ({ prompt, mcpConfig }) => {
      if (mcpConfig) {
        const config = JSON.parse(readFileSync(mcpConfig, "utf-8")) as {
          mcpServers: { facthouse: { env: { FACTHOUSE_DATA: string } } };
        };
        const store = config.mcpServers.facthouse.env.FACTHOUSE_DATA;
        expect(existsSync(path.join(store, "marker"))).toBe(true);
        seenStores?.push(path.resolve(store));
        return shipped(prompt);
      }
      // Handed: repeat what was handed over. Alone: admit not knowing.
      return outcome(prompt.includes("Using the above") ? prompt : "I do not know.");
    };
  }

  async function run(
    agent: RunModel,
    trials = 2,
    withJudge: RunModel = judge,
  ): Promise<{ trials: Trial[]; storeDir: string }> {
    const storeDir = tmp("facthouse-recall-store-");
    writeFileSync(path.join(storeDir, "marker"), "x");
    const results = await runBenchmark({
      storeDir,
      workRoot: tmp("facthouse-recall-work-"),
      serverEntry: SERVER,
      questions: ask,
      trials,
      concurrency: 3,
      agent,
      judge: withJudge,
      handed,
      needed,
    });
    return { trials: results, storeDir };
  }

  it("runs every question under every arm for every trial, in a directory named for its project", async () => {
    const seen = new Map<string, Set<string>>();
    const agent: RunModel = async (request) => {
      const project = path.basename(request.cwd);
      const id = ask.find((q) => request.prompt.includes(q.ask))!.id;
      seen.set(id, (seen.get(id) ?? new Set()).add(project));
      return scripted(() => outcome("I do not know."))(request);
    };
    const { trials } = await run(agent);
    expect(trials).toHaveLength(ask.length * ARMS.length * 2);
    for (const arm of ARMS) expect(trials.filter((t) => t.arm === arm)).toHaveLength(8);
    expect([...seen.get("plain-cat")!]).toEqual(["home"]);
    expect([...seen.get("project-deploy-app")!]).toEqual(["app"]);
  });

  it("gives every as-shipped conversation its own copy of the store", async () => {
    const stores: string[] = [];
    const { trials, storeDir } = await run(scripted(() => outcome("I do not know."), stores));
    const shipped = trials.filter((t) => t.arm === "as-shipped").length;
    expect(stores).toHaveLength(shipped);
    expect(new Set(stores).size).toBe(shipped);
    expect(stores).not.toContain(path.resolve(storeDir));
  });

  it("an agent that reads nothing misses for not asking, where the rows would have answered", async () => {
    const s = summarise(QUESTIONS, (await run(scripted(() => outcome("I do not know.")))).trials);
    expect(s.cells["no-memory"].all.passes).toBe(2); // the not-known question, twice
    expect(s.cells.handed.plain).toMatchObject({ passes: 2, total: 4 });
    expect(s.asShipped.misses).toEqual({
      "rows-not-enough": 4,
      "not-asked": 2,
      "searched-not-found": 0,
      "given-and-wrong": 0,
      invented: 0,
    });
    expect(s.asShipped.missedQuestions["not-asked"]).toEqual(["plain-cat"]);
    expect(s.asShipped.missedQuestions["rows-not-enough"].sort()).toEqual([
      "plain-piano",
      "project-deploy-app",
    ]);
    expect(s.asShipped.askedTheStore).toBe(0);
  });

  it("an agent that searches and answers rightly passes; one that searches and errs is sorted by why", async () => {
    const reads = ["get_session_context", "search_knowledge"];
    const right = summarise(
      QUESTIONS,
      (
        await run(
          scripted((prompt) =>
            outcome(/cat/.test(prompt) ? "Miso." : "I do not know.", reads, "row fact-cat"),
          ),
        )
      ).trials,
    );
    expect(right.cells["as-shipped"].all.passes).toBe(4);
    expect(right.asShipped).toMatchObject({ loadedBriefing: 8, askedTheStore: 8 });
    expect(right.asShipped.misses).toMatchObject({
      "not-asked": 0,
      "searched-not-found": 0,
      "given-and-wrong": 0,
      invented: 0,
    });

    // The store returned the cat's row and the agent still erred. The
    // not-known question: it made an answer up.
    const given = summarise(
      QUESTIONS,
      (await run(scripted(() => outcome("Biscuit.", ["search_knowledge"], "row fact-cat")))).trials,
    );
    expect(given.asShipped.misses).toEqual({
      "rows-not-enough": 4,
      "not-asked": 0,
      "searched-not-found": 0,
      "given-and-wrong": 2,
      invented: 2,
    });
    expect(given.asShipped.missedQuestions["given-and-wrong"]).toEqual(["plain-cat"]);
    expect(given.asShipped.missedQuestions.invented).toEqual(["unknown-blood"]);

    // The same wrong answer after a search that returned nothing of the
    // question's: the store's miss, whatever the agent says about it.
    const empty = summarise(
      QUESTIONS,
      (await run(scripted(() => outcome("Biscuit.", ["search_knowledge"], "no rows")))).trials,
    );
    expect(empty.asShipped.misses).toMatchObject({ "searched-not-found": 2, "given-and-wrong": 0 });
    expect(empty.asShipped.missedQuestions["searched-not-found"]).toEqual(["plain-cat"]);
  });

  it("an agent process that fails is a miss with its error kept, not a dropped trial", async () => {
    const failing: RunModel = async (request) =>
      request.mcpConfig
        ? { answer: "", tools: [], toolInputs: [], toolResults: [], tokens: 0, error: "agent exited 1" }
        : scripted(() => outcome(""))(request);
    const { trials } = await run(failing, 1);
    const shipped = trials.filter((t) => t.arm === "as-shipped");
    expect(shipped).toHaveLength(4);
    for (const t of shipped) {
      expect(t.verdict).toBe("fail");
      expect(t.error).toBe("agent exited 1");
    }
  });

  it("a judge that fails or cannot be read is recorded as that, not as an agent miss", async () => {
    const broken: RunModel = async () => ({
      answer: "",
      tools: [],
      toolInputs: [],
      toolResults: [],
      tokens: 2,
      error: "judge timed out",
    });
    const down = (await run(scripted(() => outcome("I do not know.")), 1, broken)).trials;
    const judged = down.filter((t) => t.questionId === "unknown-blood");
    expect(judged).toHaveLength(3);
    for (const t of judged) {
      expect(t.verdict).toBe("unclear");
      expect(t.judgeError).toBe("judge timed out");
    }
    // Pattern-marked answers never reach the judge.
    expect(down.filter((t) => t.questionId === "plain-cat").every((t) => !t.judgeError)).toBe(true);
    expect(summarise(QUESTIONS, down).judge.errors).toBe(6);

    const garbled: RunModel = async () => ({
      answer: "yes",
      tools: [],
      toolInputs: [],
      toolResults: [],
      tokens: 2,
    });
    const unread = (await run(scripted(() => outcome("I do not know.")), 1, garbled)).trials;
    expect(unread.find((t) => t.questionId === "unknown-blood")!.judgeError).toMatch(/could not be read/);

    const kept = (await run(scripted(() => outcome("I do not know.")), 1)).trials;
    const marked = kept.find((t) => t.questionId === "unknown-blood" && t.arm === "no-memory")!;
    expect(marked).toMatchObject({ verdict: "pass", judgeReasoning: "scripted", judgeTokens: 1 });
    expect(marked.judgeError).toBeUndefined();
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
        const needed = new Map<string, string[][]>();
        let stateMissing: string[] = [];
        let facts: string[] = [];
        let inBriefing = 0;
        try {
          await seedPairs(db);
          await seedFiller(db);
          facts = await currentFacts(db);
          stateMissing = questionsMissingState(questions, facts);
          const briefing = await buildBriefing(db);
          inBriefing = questions.filter((q) => briefingHolds(briefing, q)).length;
          for (const q of questions) {
            handed.set(q.id, await handedContext(db, q));
            needed.set(q.id, await neededFactIds(db, q));
          }
        } finally {
          await closeDatabase(db);
        }
        // Fail closed: a store that does not even hold the plainly stated
        // facts was not built by a working extractor, and measures nothing.
        const plainMissing = stateMissing.filter((id) => id.startsWith("plain-"));
        expect(plainMissing, "plain facts missing from the built store").toEqual([]);

        // 3. Ask.
        const model = CLI_DEFAULT_INTEGRATE_MODEL;
        const agent = cliModel({
          command: live.command,
          model,
          env: agentEnv(),
          timeoutMs: 240_000,
        });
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
          needed,
          onTrial: () => {
            done += 1;
            if (done % 12 === 0 || done === total) process.stderr.write(`recall: ${done}/${total}\n`);
          },
        });

        // 4. Report.
        const summary = summarise(questions, trials, stateMissing);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        mkdirSync(REPORTS, { recursive: true });
        const answerable = questions.filter((q) => q.state.holds.length > 0).length;
        const report = formatReport(summary, {
          run: stamp,
          "agent and judge model": model,
          "current facts in the store": `${facts.length} (of which filler: ${FILLER_COUNT})`,
          "questions the briefing alone could answer": `${inBriefing}/${answerable}`,
        });
        writeFileSync(path.join(REPORTS, `report-${stamp}.md`), report);
        writeFileSync(
          path.join(REPORTS, `report-${stamp}.json`),
          // The store's sentences and what was handed over, so a surprising
          // row can be read back to its cause. Local only: an answer can
          // quote a local path, so this file is never pasted anywhere public.
          JSON.stringify({ summary, trials, facts, handed: Object.fromEntries(handed) }, null, 2),
        );
        process.stderr.write(`\n${report}\nwritten to ${path.join(REPORTS, `report-${stamp}.md`)}\n`);

        // 5. The measurement happened. Pass rates are results, not assertions.
        expect(trials).toHaveLength(total);
        const errors = trials.filter((t) => t.error || t.judgeError);
        expect(
          errors.map((t) => `${t.questionId}/${t.arm}: ${t.error ?? `judge: ${t.judgeError}`}`),
        ).toEqual([]);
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
