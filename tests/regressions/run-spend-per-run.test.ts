/**
 * A run's spend is its own: consolidate runs on one provider object.
 *
 * The server builds one intelligence provider and hands it to every run (the
 * scheduler's moments and the consolidate tool alike). Usage is tallied on
 * that object and drained by whichever run finishes first, so when runs
 * overlap the first to finish records the other's calls as its own, and the
 * other's in-run budget check stops seeing what it has already spent.
 *
 * Overlap today needs no new feature: a run releases the lease before its
 * per-session summaries (model calls), so the next run can take the lease
 * and extract while the first is still summarising.
 *
 * Every run here goes through the real CLI provider (`createCliProvider`)
 * with a fake `claude`: a node script that answers each stage, reports
 * fixed token counts, logs which stage it served, and can hold a call until
 * the test drops a release file. So the same fixture is red before the fix
 * and green after it, whatever the provider keeps internally. Orderings are
 * decided by those held calls, never by a wall-clock ratio.
 *
 * Synthetic stores, fake model processes, no model calls. Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "../../src/db/connection.js";
import type { IntelligenceUsage } from "../../src/intelligence/usage.js";
import type { HttpFetcher } from "../../src/intelligence/http.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { listIntelligenceRuns } = await import("../../src/db/intelligence-runs.js");
const { getStats } = await import("../../src/db/stats.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { ConsolidateAbortError } = await import("../../src/intelligence/abort.js");
const { createCliProvider } = await import("../../src/intelligence/cli.js");
const { createHttpProvider } = await import("../../src/intelligence/http.js");
const { createSamplingProvider } = await import("../../src/intelligence/sampling.js");
const { createStageRouter } = await import("../../src/intelligence/stage-router.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { evaluateTokenBudget } = await import("../../src/intelligence/token-budget.js");
const { DEFAULT_CONFIG } = await import("../../src/types/config.js");
const { startScheduler } = await import("../../src/scheduler.js");
const { RunMeterMissingError, RunMeter } = await import("../../src/intelligence/usage.js");
import { DatabaseSync } from "node:sqlite";
import { inRun, ownedByOneRun } from "../helpers/run-meter.js";

/** The context this module loaded in: no run is active here. */
const outsideAnyRun = AsyncLocalStorage.snapshot();

let db: Db;
let scratch: string;

beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
  scratch = mkdtempSync(path.join(tmpdir(), "fh-run-spend-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await closeDatabase(db);
  rmSync(scratch, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// The fake `claude`
// ---------------------------------------------------------------------------

type Stage = "extract" | "classify" | "entities" | "reconcile" | "supersede" | "summarise";

const SYSTEM_INIT = JSON.stringify({ type: "system", subtype: "init", session_id: "synthetic-session", model: "haiku" });

const OUTPUT: Record<Stage, unknown> = {
  extract: {
    facts: [{ content: "Alex prefers oat milk at Acme", domain: "preferences", confidence: 0.9, entities: [] }],
    confidence: 0.9,
  },
  classify: { classifications: [] },
  entities: { facts: [] },
  reconcile: { decisions: [] },
  supersede: { supersessions: [] },
  summarise: { summary: "Alex prefers oat milk.", openThreads: [] },
};

/**
 * A fake `claude` for every stage. Each spawn appends its stage to `log`,
 * prints a session line, touches `started-<stage>-<n>`, and answers with
 * `tokens[stage]` input tokens (absent: a session with no result line, an
 * uncounted call). When `hold-<stage>-<n>` exists it waits for
 * `hold-<stage>-<n>.go` before answering.
 */
function fakeClaude(dir: string, tokens: Partial<Record<Stage, number | null>>): string[] {
  const file = path.join(dir, "claude.cjs");
  const body = `
const fs = require("fs");
const path = require("path");
const D = ${JSON.stringify(dir)};
const TOKENS = ${JSON.stringify(tokens)};
const OUTPUT = ${JSON.stringify(OUTPUT)};
const a = process.argv.slice(2);
const s = a[a.indexOf("--json-schema") + 1] || "";
const stage = s.includes('"session_now"') ? "extract"
  : s.includes('"classifications"') ? "classify"
  : s.includes('"decisions"') ? "reconcile"
  : s.includes('"supersessions"') ? "supersede"
  : s.includes('"openThreads"') ? "summarise"
  : "entities";
process.stdin.resume();
process.stdin.on("end", () => {
  const log = path.join(D, "log");
  const before = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n").filter((l) => l === stage).length : 0;
  const n = before + 1;
  fs.appendFileSync(log, stage + "\\n");
  process.stdout.write(${JSON.stringify(SYSTEM_INIT)} + "\\n", () => {
    fs.writeFileSync(path.join(D, "started-" + stage + "-" + n), "1");
    const answer = () => {
      const t = TOKENS[stage];
      if (t === null) { process.exit(1); return; }
      process.stdout.write(JSON.stringify({
        type: "result", is_error: false, result: "",
        usage: { input_tokens: t ?? 0, output_tokens: 0 },
        structured_output: OUTPUT[stage],
      }) + "\\n");
    };
    const gate = path.join(D, "hold-" + stage + "-" + n);
    if (!fs.existsSync(gate)) return answer();
    const t = setInterval(() => {
      if (fs.existsSync(gate + ".go")) { clearInterval(t); answer(); }
    }, 20);
  });
});
`;
  writeFileSync(file, body, "utf-8");
  return [process.execPath, file];
}

/** The fake `claude` and its control files, in one directory per test. */
function claudeHarness(tokens: Partial<Record<Stage, number | null>>) {
  const dir = mkdtempSync(path.join(scratch, "claude-"));
  const command = fakeClaude(dir, tokens);
  return {
    dir,
    /** A fresh CLI provider (one object: the server's shape when shared). */
    provider: () => createCliProvider({ command, timeoutMs: 60_000 }, createHeuristicProvider(PERSONAL_VOCABULARY), PERSONAL_VOCABULARY),
    hold: (stage: Stage, n: number) => writeFileSync(path.join(dir, `hold-${stage}-${n}`), "1"),
    release: (stage: Stage, n: number) => writeFileSync(path.join(dir, `hold-${stage}-${n}.go`), "1"),
    started: (stage: Stage, n: number) => waitFile(path.join(dir, `started-${stage}-${n}`)),
    /** How many times each stage was spawned. */
    spawns: (stage: Stage): number => {
      const log = path.join(dir, "log");
      return existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter((l) => l === stage).length : 0;
    },
  };
}

/** Real-timer polling by turns, so it also works with a faked Date. */
async function waitFile(file: string): Promise<void> {
  for (let turn = 0; !existsSync(file); turn++) {
    expect(turn, `never saw ${path.basename(file)}`).toBeLessThan(1500);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---------------------------------------------------------------------------
// Store and run helpers
// ---------------------------------------------------------------------------

const INTEGRATE_ONLY = { copy: false, extract: false, integrate: true };
const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
const EXTRACT_INTEGRATE = { copy: false, extract: true, integrate: true };

function cliConfig(cap?: Record<string, number>) {
  return {
    extraction: { enabled: true, batch_size: 1 } as never,
    intelligence: {
      provider: "cli" as const,
      api_key: null,
      ...(cap == null ? {} : { token_budget: { cli: cap } }),
    },
  } as never;
}

async function seedPendingFact(): Promise<void> {
  const session = await createSession(db, { source_tool: "test-client", project: "app" });
  await insertSessionFact(db, {
    session_id: session.id,
    content: "Alex prefers oat milk in coffee",
    domain_hint: "preferences",
  });
}

/** One pending fact in each of `n` sessions (one summary call per session). */
async function seedPendingFactsInSessions(n: number): Promise<void> {
  const contents = ["Alex prefers oat milk in coffee", "Alex works at Acme as an engineer", "Alex cycles to work"];
  for (let i = 0; i < n; i++) {
    const session = await createSession(db, { source_tool: `client-${i + 1}`, project: "app" });
    await insertSessionFact(db, { session_id: session.id, content: contents[i]!, domain_hint: "preferences" });
  }
}

/** Lines in one conversation, each wide enough to be its own batch. */
async function seedLines(n: number, conversation = "sess-extract"): Promise<void> {
  const width = DEFAULT_CONFIG.extraction.max_content_length;
  for (let i = 0; i < n; i++) {
    await insertEvent(db, {
      client_session_id: conversation,
      event_type: "message",
      role: "user",
      content: `line ${i + 1}: Alex prefers oat milk at Acme `.padEnd(width, "x"),
    });
  }
}

async function rowFor(consolidationId: string) {
  const rows = (await listIntelligenceRuns(db)).filter((r) => r.consolidation_id === consolidationId);
  expect(rows, `spend rows for ${consolidationId}`).toHaveLength(1);
  return rows[0]!;
}

const plainStages = (u: IntelligenceUsage) => Object.keys(u.stages).map((k) => k.split("@")[0]).sort();

/** CLI tokens the budget reads from one usage blob. */
function cliUsed(usage: IntelligenceUsage): number {
  const report = evaluateTokenBudget(
    [{ id: "r", kind: "consolidate", consolidation_id: "r", created_at: new Date().toISOString(), usage }],
    { cli: { week: 10_000_000 } },
  );
  return report.providers.cli!.windows[0]!.used;
}

// ---------------------------------------------------------------------------
// Overlap: two runs on one provider
// ---------------------------------------------------------------------------

describe("two runs on one provider: each records its own spend", () => {
  it("the run that finishes first does not record the other run's calls (rows, results, get_stats)", async () => {
    await seedPendingFact();
    await seedLines(1);
    const claude = claudeHarness({ extract: 1000, summarise: 100 });
    const provider = claude.provider();
    claude.hold("summarise", 1);

    // A: an automatic moment integrating; held in its summary, lease released.
    const runA = consolidate(db, provider as never, cliConfig(), null, INTEGRATE_ONLY, { trigger: "scheduler" });
    await claude.started("summarise", 1);

    // B: the consolidate tool, extracting, runs to the end meanwhile.
    const b = await consolidate(db, provider as never, cliConfig(), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    claude.release("summarise", 1);
    const a = await runA;
    expect(a.skipped).toBe(false);
    expect(b.skipped).toBe(false);
    const extractCalls = claude.spawns("extract");
    expect(extractCalls).toBeGreaterThan(0);

    const rowA = await rowFor(a.consolidationId);
    const rowB = await rowFor(b.consolidationId);
    expect(rowA.trigger).toBe("scheduler");
    expect(plainStages(rowA.usage)).not.toContain("extract");
    expect(rowA.usage.stages.summarise?.input_tokens).toBe(100);
    expect(rowB.trigger).toBe("mcp");
    expect(plainStages(rowB.usage)).toEqual(["extract"]);
    expect(rowB.usage.input_tokens).toBe(1000 * extractCalls);

    // What each run returned is what it recorded.
    expect(a.usage).toEqual(rowA.usage);
    expect(b.usage).toEqual(rowB.usage);

    // get_stats' recent runs: one per run, each with its own stages.
    const recent = (await getStats(db)).intelligence.recent;
    const byId = new Map(recent.map((r) => [r.consolidation_id, r]));
    expect(byId.get(a.consolidationId)?.trigger).toBe("scheduler");
    expect(Object.keys(byId.get(a.consolidationId)?.stages ?? {})).not.toContain("extract");
    expect(byId.get(b.consolidationId)?.trigger).toBe("mcp");
    expect(Object.keys(byId.get(b.consolidationId)?.stages ?? {})).toEqual(["extract"]);
  }, 120_000);

  it("control: one run alone stops at the cap after its second call", async () => {
    await seedLines(3);
    const claude = claudeHarness({ extract: 1000 });
    const b = await consolidate(db, claude.provider() as never, cliConfig({ week: 1500 }), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    expect(claude.spawns("extract")).toBe(2);
    expect(b.budgetStop).toMatchObject({ stopped: true, step: "extract", used: 2000, cap: 1500 });
    expect((await rowFor(b.consolidationId)).usage.input_tokens).toBe(2000);
  }, 120_000);

  it("the token cap still sees a run's own spend after another run finishes, and each row is its own", async () => {
    // Cap 1500; each extract call bills 1000. Alone, B makes two calls.
    await seedPendingFact();
    await seedLines(3);
    const claude = claudeHarness({ extract: 1000, summarise: 0 });
    const provider = claude.provider();
    claude.hold("summarise", 1);
    claude.hold("extract", 2);

    const runA = consolidate(db, provider as never, cliConfig({ week: 1500 }), null, INTEGRATE_ONLY, { trigger: "scheduler" });
    await claude.started("summarise", 1);
    const runB = consolidate(db, provider as never, cliConfig({ week: 1500 }), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    // B's first call has answered (and been recorded); its second is in flight.
    await claude.started("extract", 2);

    // A finishes now, then B's second call answers.
    claude.release("summarise", 1);
    const a = await runA;
    claude.release("extract", 2);
    const b = await runB;

    expect(claude.spawns("extract"), "B stops at the cap after its second call").toBe(2);
    expect(b.budgetStop).toMatchObject({ stopped: true, step: "extract", provider: "cli", cap: 1500, used: 2000 });
    expect(plainStages((await rowFor(a.consolidationId)).usage)).not.toContain("extract");
    const rowB = await rowFor(b.consolidationId);
    expect(rowB.usage.stages.extract?.input_tokens).toBe(2000);
    expect(b.usage).toEqual(rowB.usage);
  }, 120_000);

  it("window edge: a run that started outside the cap's window cannot carry this run's spend out of it", async () => {
    // Hourly cap 1500. A starts 61 minutes before B; whatever A records is
    // stamped at A's start, outside B's hour. B's own 1000 per call must
    // still count: two calls, then the stop.
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-12-01T09:00:00.000Z").getTime();
    vi.setSystemTime(t0);
    await seedPendingFact();
    await seedLines(3);
    const claude = claudeHarness({ extract: 1000, summarise: 0 });
    const provider = claude.provider();
    claude.hold("summarise", 1);
    claude.hold("extract", 2);

    const runA = consolidate(db, provider as never, cliConfig({ hour: 1500 }), null, INTEGRATE_ONLY, { trigger: "scheduler" });
    await claude.started("summarise", 1);
    vi.setSystemTime(t0 + 61 * 60 * 1000);
    const runB = consolidate(db, provider as never, cliConfig({ hour: 1500 }), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    await claude.started("extract", 2);
    claude.release("summarise", 1);
    await runA;
    claude.release("extract", 2);
    const b = await runB;

    expect(claude.spawns("extract"), "B stops at the cap after its second call").toBe(2);
    expect(b.budgetStop).toMatchObject({ stopped: true, step: "extract", scale: "hour", used: 2000, cap: 1500 });
    expect((await rowFor(b.consolidationId)).usage.stages.extract?.input_tokens).toBe(2000);
  }, 120_000);

  it("the token cap counts a run that finished while this one was running", async () => {
    // Cap 2500; extract bills 1000 per call, A's summary 600. A finishes
    // during B's second call: 2000 of B's own plus A's 600 is over the cap,
    // so B makes no third call. B's own 2000 alone is not.
    await seedPendingFact();
    await seedLines(3);
    const claude = claudeHarness({ extract: 1000, summarise: 600 });
    const provider = claude.provider();
    claude.hold("summarise", 1);
    claude.hold("extract", 2);

    const runA = consolidate(db, provider as never, cliConfig({ week: 2500 }), null, INTEGRATE_ONLY, { trigger: "scheduler" });
    await claude.started("summarise", 1);
    const runB = consolidate(db, provider as never, cliConfig({ week: 2500 }), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    await claude.started("extract", 2);
    claude.release("summarise", 1);
    await runA;
    claude.release("extract", 2);
    const b = await runB;

    expect(claude.spawns("extract"), "B stops at the cap after its second call").toBe(2);
    expect(b.budgetStop).toMatchObject({ stopped: true, step: "extract", provider: "cli", cap: 2500, used: 2600 });
  }, 120_000);

  it("another run's finished calls count at once: B's cap sees A's first summary while A is still summarising", async () => {
    // A summarises two sessions: the first summary (600) has answered, the
    // second is held. Cap 1500; B's first extract call bills 1000. 1600 is
    // over the cap, so B makes no second call. A's row already holds its
    // first summary while A runs, and B's row is B's alone.
    await seedPendingFactsInSessions(2);
    await seedLines(3);
    const claude = claudeHarness({ extract: 1000, summarise: 600 });
    const provider = claude.provider();
    claude.hold("summarise", 2);
    const runA = consolidate(db, provider as never, cliConfig({ week: 1500 }), null, INTEGRATE_ONLY, { trigger: "scheduler" });
    await claude.started("summarise", 2);

    const b = await consolidate(db, provider as never, cliConfig({ week: 1500 }), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    const midway = (await listIntelligenceRuns(db)).filter((r) => r.trigger === "scheduler");
    claude.release("summarise", 2);
    const a = await runA;

    expect(claude.spawns("extract"), "B stops at the cap after its first call").toBe(1);
    expect(b.budgetStop).toMatchObject({ stopped: true, step: "extract", provider: "cli", cap: 1500, used: 1600 });
    expect(midway, "A's row exists while A is still summarising").toHaveLength(1);
    expect(midway[0]!.usage.stages.summarise?.input_tokens).toBe(600);
    expect(plainStages((await rowFor(b.consolidationId)).usage)).toEqual(["extract"]);
    expect((await rowFor(a.consolidationId)).usage.stages.summarise?.input_tokens).toBe(1200);
  }, 120_000);

  it("the integrate gate counts other runs' spend even when this run has billed nothing yet", async () => {
    // Week cap 1500. After B's start gate, another run's row (2000 CLI
    // tokens) lands: here a trigger writes it when B advances its extract
    // marks (extraction off). B has billed nothing, so its own meter is
    // empty; the gate must still refuse integrate on the stored rows.
    await seedPendingFact();
    await seedLines(1);
    const claude = claudeHarness({ summarise: 100 });
    const other = JSON.stringify({
      calls: 1,
      elapsed_ms: 1,
      input_tokens: 2000,
      output_tokens: 0,
      stages: { reconcile: { provider: "cli", model: "sonnet", calls: 1, elapsed_ms: 1, input_tokens: 2000, output_tokens: 0 } },
    });
    await db.exec(
      `CREATE TEMP TRIGGER other_run_lands AFTER INSERT ON extract_watermarks
       BEGIN
         INSERT INTO intelligence_runs (id, kind, consolidation_id, created_at, usage, trigger)
         VALUES ('other-run', 'consolidate', 'other-run', strftime('%Y-%m-%dT%H:%M:%fZ','now'), '${other}', 'cli');
       END;`,
    );
    const config = {
      extraction: { enabled: false } as never,
      intelligence: { provider: "cli" as const, api_key: null, token_budget: { cli: { week: 1500 } } },
    } as never;
    const b = await consolidate(db, claude.provider() as never, config, null, EXTRACT_INTEGRATE, { trigger: "mcp" });
    // Precondition: the other run's row landed during B.
    expect((await listIntelligenceRuns(db)).some((r) => r.id === "other-run")).toBe(true);

    expect((b.budgetSkipped ?? []).map((s) => s.step), JSON.stringify(b)).toContain("integrate");
    expect(claude.spawns("classify") + claude.spawns("entities") + claude.spawns("reconcile") + claude.spawns("summarise")).toBe(0);
    const pending = (await db.prepare(`SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`).get()) as { n: number };
    expect(pending.n).toBe(1);
  }, 120_000);

  it("another run's call that finishes after this run started is seen by this run's next check", async () => {
    // A (two sessions) is held before its first summary; B extracts under a
    // week cap of 2500 at 1000 per call. After B's first call, A's first
    // summary (600) answers while A is still running. B's own 2000 alone is
    // under the cap; with A's 600 it is over, so B makes no third call.
    await seedPendingFactsInSessions(2);
    await seedLines(3);
    const claude = claudeHarness({ extract: 1000, summarise: 600 });
    const provider = claude.provider();
    claude.hold("summarise", 1);
    claude.hold("summarise", 2);
    claude.hold("extract", 2);
    const runA = consolidate(db, provider as never, cliConfig({ week: 2500 }), null, INTEGRATE_ONLY, { trigger: "scheduler" });
    await claude.started("summarise", 1);
    const runB = consolidate(db, provider as never, cliConfig({ week: 2500 }), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    await claude.started("extract", 2);
    claude.release("summarise", 1);
    await claude.started("summarise", 2);
    claude.release("extract", 2);
    const b = await runB;
    claude.release("summarise", 2);
    const a = await runA;

    expect(claude.spawns("extract"), "B stops at the cap after its second call").toBe(2);
    expect(b.budgetStop).toMatchObject({ stopped: true, step: "extract", provider: "cli", cap: 2500, used: 2600 });
    expect(plainStages((await rowFor(b.consolidationId)).usage)).toEqual(["extract"]);
    expect((await rowFor(a.consolidationId)).usage.stages.summarise?.input_tokens).toBe(1200);
  }, 120_000);

  it("a long run's row is stamped at its latest call, so its spend counts in the window it was billed in", async () => {
    // Hourly cap 1500. A starts at t0 and bills its first summary (600) at
    // t0 + 61 min, then holds its second. B starts at t0 + 61 min (1000 per
    // call). A's 600 was billed inside B's hour: 1600, so B stops after one
    // call. Stamped at A's start (t0), it would fall outside B's hour.
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-12-01T09:00:00.000Z").getTime();
    vi.setSystemTime(t0);
    await seedPendingFactsInSessions(2);
    await seedLines(3);
    const claude = claudeHarness({ extract: 1000, summarise: 600 });
    const provider = claude.provider();
    claude.hold("summarise", 1);
    claude.hold("summarise", 2);
    const runA = consolidate(db, provider as never, cliConfig({ hour: 1500 }), null, INTEGRATE_ONLY, { trigger: "scheduler" });
    await claude.started("summarise", 1);
    const later = t0 + 61 * 60 * 1000;
    vi.setSystemTime(later);
    claude.release("summarise", 1);
    await claude.started("summarise", 2);

    const b = await consolidate(db, provider as never, cliConfig({ hour: 1500 }), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    claude.release("summarise", 2);
    const a = await runA;

    expect(claude.spawns("extract"), "B stops at the cap after its first call").toBe(1);
    expect(b.budgetStop).toMatchObject({ stopped: true, step: "extract", scale: "hour", cap: 1500, used: 1600 });
    expect(plainStages((await rowFor(b.consolidationId)).usage)).toEqual(["extract"]);
    const rowA = await rowFor(a.consolidationId);
    expect(Date.parse(rowA.created_at), "A's row sits at its latest call").toBe(later);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Every exit that writes a row: the row is the run's, and the run says so
// ---------------------------------------------------------------------------

describe("every exit after billing records the run's own spend once, and returns it", () => {
  it("lease lost before an extract commit: A's row is A's, A reports it, and the next run has none", async () => {
    await seedLines(1);
    const claude = claudeHarness({ extract: 1000 });
    const provider = claude.provider();
    claude.hold("extract", 1);

    const runA = consolidate(db, provider as never, cliConfig(), null, EXTRACT_ONLY, {
      trigger: "scheduler",
      extractLimit: null,
    });
    await claude.started("extract", 1);
    await db.prepare(`DELETE FROM consolidation_lock`).run();
    claude.release("extract", 1);
    const a = await runA;
    expect(a.skipped).toBe(true);

    // B: a later run on the same provider that calls no model.
    const b = await consolidate(db, provider as never, cliConfig(), null, INTEGRATE_ONLY, { trigger: "mcp" });
    expect(claude.spawns("extract")).toBe(1);

    const runs = await listIntelligenceRuns(db);
    expect(runs.find((r) => r.consolidation_id === b.consolidationId), "B made no model call").toBeUndefined();
    const rowA = await rowFor(a.consolidationId);
    expect(rowA.trigger).toBe("scheduler");
    expect(rowA.usage.input_tokens).toBe(1000);
    expect(a.usage).toEqual(rowA.usage);
  }, 120_000);

  it("lease lost after extract committed, at integrate's claim: the row is written and returned", async () => {
    await seedLines(1);
    const claude = claudeHarness({ extract: 1000 });
    // Integrate's step is taken by another holder the moment this run takes
    // it: after extract committed, before integrate claims.
    const thief = "7a1b2c3d-0000-4000-8000-0000000000ee";
    for (const on of ["INSERT", "UPDATE"]) {
      await db.exec(
        `CREATE TEMP TRIGGER lose_integrate_${on.toLowerCase()} AFTER ${on} ON consolidation_lock
           WHEN NEW.holder LIKE '%"integrate":%'
         BEGIN UPDATE consolidation_lock SET holder = '${thief}' WHERE id = 1; END;`,
      );
    }
    const a = await consolidate(db, claude.provider() as never, cliConfig(), null, EXTRACT_INTEGRATE, {
      trigger: "mcp",
      extractLimit: null,
    });
    // Precondition: extract billed and committed, then the claim found the lease gone.
    expect(claude.spawns("extract")).toBe(1);
    expect(a.skipped).toBe(true);
    const pending = (await db.prepare(`SELECT COUNT(*) AS n FROM session_facts`).get()) as { n: number };
    expect(pending.n).toBeGreaterThan(0);

    const rowA = await rowFor(a.consolidationId);
    expect(rowA.usage.input_tokens).toBe(1000);
    expect(a.usage).toEqual(rowA.usage);
  }, 120_000);

  it("stopped (Ctrl+C) mid-call: the partial reports the same usage as the row", async () => {
    await seedLines(1);
    const claude = claudeHarness({ extract: 1000 });
    claude.hold("extract", 1);
    const abort = new AbortController();
    const run = consolidate(db, claude.provider() as never, cliConfig(), null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
      abort: abort.signal,
    } as never);
    await claude.started("extract", 1);
    abort.abort();
    const err = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConsolidateAbortError);
    const partial = (err as InstanceType<typeof ConsolidateAbortError>).partial;
    expect(partial, "the stop carries what the run did").toBeDefined();

    const runs = await listIntelligenceRuns(db);
    expect(runs, "the started call is recorded").toHaveLength(1);
    expect(runs[0]!.usage.calls).toBe(1);
    expect(partial!.usage).toEqual(runs[0]!.usage);
  }, 120_000);

  it("a spend row whose first insert fails is still written once", async () => {
    await seedLines(1);
    const claude = claudeHarness({ extract: 1000 });
    // The first insert into intelligence_runs fails (and only the first).
    await db.exec(`CREATE TEMP TABLE insert_failures (n INTEGER NOT NULL); INSERT INTO insert_failures VALUES (0);`);
    await db.exec(
      `CREATE TEMP TRIGGER fail_first_spend_row BEFORE INSERT ON intelligence_runs
         WHEN (SELECT n FROM insert_failures) = 0
       BEGIN UPDATE insert_failures SET n = 1; SELECT RAISE(FAIL, 'synthetic insert failure'); END;`,
    );
    const a = await consolidate(db, claude.provider() as never, cliConfig(), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    // Precondition: the first insert was refused.
    const failures = (await db.prepare(`SELECT n FROM insert_failures`).get()) as { n: number };
    expect(failures.n).toBe(1);
    expect(claude.spawns("extract")).toBe(1);

    const rowA = await rowFor(a.consolidationId);
    expect(rowA.usage.input_tokens).toBe(1000);
    expect(a.usage).toEqual(rowA.usage);
  }, 120_000);

  it("a busy store at the run's last spend write is retried, and the run still ends normally", async () => {
    // The first three writes of the run's row find the store busy: the write
    // after its call and the closing write's first two tries. Its third try
    // lands. With fewer tries the run ends with no row (the closing write is
    // the run's last: nothing repeats it).
    await seedLines(1);
    const claude = claudeHarness({ extract: 1000 });
    await db.exec(`CREATE TEMP TABLE busy_writes (n INTEGER NOT NULL); INSERT INTO busy_writes VALUES (0);`);
    await db.exec(
      `CREATE TEMP TRIGGER busy_spend_row BEFORE INSERT ON intelligence_runs
         WHEN (SELECT n FROM busy_writes) < 3
       BEGIN UPDATE busy_writes SET n = n + 1; SELECT RAISE(FAIL, 'database is locked'); END;`,
    );
    const a = await consolidate(db, claude.provider() as never, cliConfig(), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    const busy = (await db.prepare(`SELECT n FROM busy_writes`).get()) as { n: number };
    expect(busy.n).toBe(3);
    expect(a.skipped).toBe(false);
    const rowA = await rowFor(a.consolidationId);
    expect(rowA.usage.input_tokens).toBe(1000);
  }, 120_000);

  it("while another connection holds the write lock, the closing write tries at most three times, and says the spend was not recorded", async () => {
    // A file store with a short busy timeout, and a second connection that
    // holds BEGIN IMMEDIATE from the run's last call until it ends. Every
    // write the run makes in that time waits out the timeout and fails. The
    // spend row may be written: after the call, then the closing write's
    // three tries. A backstop that repeats the closing write doubles the stall.
    const file = path.join(scratch, "locked.db");
    const store = openDatabase(file);
    await applySchema(store);
    await store.exec("PRAGMA busy_timeout = 100");
    try {
      const session = await createSession(store, { source_tool: "test-client", project: "app" });
      await insertSessionFact(store, { session_id: session.id, content: "Alex prefers oat milk in coffee", domain_hint: "preferences" });
      const claude = claudeHarness({ summarise: 100 });
      claude.hold("summarise", 1);
      let spendWrites = 0;
      const prepare = store.prepare.bind(store);
      (store as { prepare: typeof store.prepare }).prepare = ((sql: string) => {
        const stmt = prepare(sql);
        if (!/INSERT INTO intelligence_runs/.test(sql)) return stmt;
        return {
          ...stmt,
          run: (...args: unknown[]) => {
            spendWrites += 1;
            return (stmt.run as (...a: unknown[]) => unknown)(...args);
          },
        } as typeof stmt;
      }) as typeof store.prepare;
      const run = consolidate(store, claude.provider() as never, cliConfig(), null, INTEGRATE_ONLY, { trigger: "mcp" });
      await claude.started("summarise", 1);
      const before = spendWrites;
      const locker = new DatabaseSync(file);
      locker.exec("BEGIN IMMEDIATE");
      try {
        claude.release("summarise", 1);
        await run;
      } finally {
        locker.exec("COMMIT");
        locker.close();
      }
      expect(spendWrites - before, "the write after the call, then at most three closing tries").toBeLessThanOrEqual(4);
      const said = vi.mocked(console.error).mock.calls.map((c) => c.map(String).join(" ")).filter((l) => /spend/.test(l));
      expect(said.at(-1)).toMatch(/spend was not recorded/);
      expect(said.at(-1)).not.toMatch(/\byet\b/);
    } finally {
      await closeDatabase(store);
    }
  }, 120_000);

  it("when no write of the run's spend row lands, the person is told plainly", async () => {
    await seedLines(1);
    const claude = claudeHarness({ extract: 1000 });
    await db.exec(`CREATE TEMP TRIGGER always_fail BEFORE INSERT ON intelligence_runs BEGIN SELECT RAISE(FAIL, 'synthetic insert failure'); END;`);
    await consolidate(db, claude.provider() as never, cliConfig(), null, EXTRACT_ONLY, { trigger: "mcp", extractLimit: null });
    expect(await listIntelligenceRuns(db)).toHaveLength(0);
    const said = vi.mocked(console.error).mock.calls.map((c) => c.map(String).join(" ")).filter((l) => /spend/.test(l));
    expect(said.at(-1)).toMatch(/spend was not recorded/);
    expect(said.at(-1)).not.toMatch(/\byet\b/);
  }, 120_000);

  it("a test provider owned by one run still records on the consolidate run that calls it", async () => {
    await seedLines(1);
    const claude = claudeHarness({ extract: 1000 });
    const wrapped = ownedByOneRun(claude.provider());
    const a = await consolidate(db, wrapped as never, cliConfig(), null, EXTRACT_ONLY, { trigger: "mcp", extractLimit: null });
    expect(claude.spawns("extract")).toBe(1);
    const rowA = await rowFor(a.consolidationId);
    expect(rowA.usage.input_tokens).toBe(1000);
    expect(a.usage).toEqual(rowA.usage);
    expect(wrapped.peekUsage(), "the helper's own meter saw nothing").toBeNull();
  }, 120_000);

  it("guard: an insert whose outcome is ambiguous never leaves two rows for one run", async () => {
    // The row is written, then the statement reports failure (AFTER INSERT
    // trigger, RAISE(FAIL) keeps the row). A retry must not add a second.
    await seedLines(1);
    const claude = claudeHarness({ extract: 1000 });
    await db.exec(`CREATE TEMP TABLE insert_failures (n INTEGER NOT NULL); INSERT INTO insert_failures VALUES (0);`);
    await db.exec(
      `CREATE TEMP TRIGGER fail_after_first_spend_row AFTER INSERT ON intelligence_runs
         WHEN (SELECT n FROM insert_failures) = 0
       BEGIN UPDATE insert_failures SET n = 1; SELECT RAISE(FAIL, 'ambiguous insert outcome'); END;`,
    );
    const a = await consolidate(db, claude.provider() as never, cliConfig(), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    const failures = (await db.prepare(`SELECT n FROM insert_failures`).get()) as { n: number };
    expect(failures.n).toBe(1);
    const rowA = await rowFor(a.consolidationId);
    expect(rowA.usage.input_tokens).toBe(1000);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// One run, two providers on one stage: each keeps its own entry
// ---------------------------------------------------------------------------

describe("HTTP extract stops and the CLI takes over: the row keeps both providers", () => {
  it("HTTP tokens stay on extract (http), CLI tokens on extract@cli, and the CLI cap reads only the CLI's", async () => {
    const MODEL = "qwen2.5:7b";
    let chats = 0;
    let httpIn = 0;
    const json = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    // Answers the first chat, then the host is gone.
    const fetchImpl: HttpFetcher = async (url, init) => {
      if (init.method === "GET") {
        if (url.endsWith("/api/ps")) {
          return json(200, { models: chats === 0 ? [] : [{ name: MODEL, model: MODEL, context_length: 8192 }] });
        }
        if (url.endsWith("/models")) return json(200, { data: [{ id: MODEL }] });
        return json(404, { error: "not found" });
      }
      chats += 1;
      if (chats > 1) throw new Error("fetch failed (ECONNREFUSED)");
      // Like the host: about four characters a token, plus its template.
      const prompt: string = JSON.parse(init.body ?? "{}").messages?.[0]?.content ?? "";
      httpIn = Math.ceil(prompt.length / 4) + 30;
      return json(200, {
        choices: [
          {
            message: { content: JSON.stringify({ facts: [{ content: "Alex prefers green tea", domain: "preferences" }] }) },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: httpIn, completion_tokens: 20 },
      });
    };
    for (const [conv, content] of [["sess-aaa", "Alex prefers green tea."], ["sess-bbb", "Alex works at Acme."]]) {
      await insertEvent(db, { client_session_id: conv, event_type: "message", role: "user", content });
    }
    const claude = claudeHarness({ extract: 1000 });
    const intelligence = {
      provider: "cli" as const,
      api_key: null,
      http: { model: MODEL },
      stages: { extract: { provider: "http" as const, on_fail: "cli" as const } },
    };
    const provider = createStageRouter(intelligence, {
      fetch: fetchImpl,
      sleep: async () => {},
      cli: claude.provider() as never,
    });
    const result = await consolidate(
      db,
      provider as never,
      { extraction: { enabled: true, batch_size: 1 } as never, intelligence } as never,
      null,
      EXTRACT_ONLY,
      { trigger: "mcp", extractLimit: null },
    );
    // Precondition: HTTP answered once, then stopped and the CLI took the rest.
    expect(result.extractStop?.switchedTo, JSON.stringify({ stop: result.extractStop, chats, usage: result.usage })).toBe("cli");
    const cliCalls = claude.spawns("extract");
    expect(cliCalls).toBeGreaterThan(0);

    const row = await rowFor(result.consolidationId);
    expect(row.usage.stages.extract?.provider).toBe("http");
    expect(row.usage.stages.extract?.input_tokens).toBe(httpIn);
    expect(row.usage.stages["extract@cli"]?.provider).toBe("cli");
    expect(row.usage.stages["extract@cli"]?.input_tokens).toBe(1000 * cliCalls);
    expect(cliUsed(row.usage)).toBe(1000 * cliCalls);
    expect(result.usage).toEqual(row.usage);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// A billed call needs a run to own it
// ---------------------------------------------------------------------------

describe("a billed call outside any run is refused before it is made", () => {
  it("CLI: refused with RunMeterMissingError and `claude` is never spawned", async () => {
    const claude = claudeHarness({ extract: 1000 });
    const provider = claude.provider();
    const err = await provider
      .extractFactsFromEvents(
        [{ id: "e1", role: "user", content: "Alex prefers oat milk at Acme", sequence: 1 } as never],
        [],
      )
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect((err as Error | null)?.name).toBe("RunMeterMissingError");
    expect(claude.spawns("extract")).toBe(0);
  }, 60_000);

  it("sampling: refused with RunMeterMissingError (not swallowed by its fallback) and no message is sent", async () => {
    const createMessage = vi.fn().mockResolvedValue({ content: { type: "text", text: '{"decision":"add"}' } });
    const server = { getClientCapabilities: () => ({ sampling: {} }), createMessage };
    const provider = createSamplingProvider(server as never, createHeuristicProvider(PERSONAL_VOCABULARY), PERSONAL_VOCABULARY);
    const err = await provider
      .reconcile({ id: "s1", content: "Alex prefers oat milk" } as never, [{ id: "f1", content: "Alex works at Acme" } as never])
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect((err as Error | null)?.name).toBe("RunMeterMissingError");
    expect(createMessage).not.toHaveBeenCalled();
  });

  it("summarise in a run whose context was lost: the run fails loudly, not silently without a summary", async () => {
    await seedPendingFact();
    const claude = claudeHarness({ summarise: 100 });
    const cli = claude.provider();
    // Same provider, but summarise runs outside the run's async context.
    const provider = {
      ...cli,
      summarise: (...args: Parameters<typeof cli.summarise>) => outsideAnyRun(() => cli.summarise(...args)),
    };
    const err = await consolidate(db, provider as never, cliConfig(), null, INTEGRATE_ONLY, { trigger: "mcp" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as Error | null)?.name).toBe("RunMeterMissingError");
    expect(claude.spawns("summarise")).toBe(0);
  }, 60_000);

  it("satellite summaries (several sessions) in a run whose context was lost: the run fails loudly", async () => {
    await seedPendingFactsInSessions(2);
    const claude = claudeHarness({ summarise: 100 });
    const cli = claude.provider();
    const provider = {
      ...cli,
      summarise: (...args: Parameters<typeof cli.summarise>) => outsideAnyRun(() => cli.summarise(...args)),
    };
    const err = await consolidate(db, provider as never, cliConfig(), null, INTEGRATE_ONLY, { trigger: "mcp" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as Error | null)?.name).toBe("RunMeterMissingError");
    expect(claude.spawns("summarise")).toBe(0);
  }, 60_000);

  it("the scheduler names a RunMeterMissingError instead of swallowing it", async () => {
    const errors = vi.mocked(console.error);
    errors.mockClear();
    const bug = new RunMeterMissingError();
    const scheduler = startScheduler({ db, runConsolidate: async () => { throw bug; }, threshold: 1 });
    const result = await scheduler.run("manual");
    expect(result).toBeNull();
    const logged = errors.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
    expect(logged).toContain("RunMeterMissingError");
    expect(logged).toContain(bug.message);
  });

  it("guard: unbilled HTTP outside a run still answers (it records nothing and throws nothing)", async () => {
    const fetchImpl: HttpFetcher = async (url, init) => {
      if (init.method === "GET") {
        const body = url.endsWith("/models")
          ? { data: [{ id: "qwen2.5:7b" }] }
          : { models: [{ name: "qwen2.5:7b", model: "qwen2.5:7b", context_length: 8192 }] };
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      }
      const prompt: string = JSON.parse(init.body ?? "{}").messages?.[0]?.content ?? "";
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ facts: [{ content: "Alex prefers green tea", domain: "preferences" }] }) }, finish_reason: "stop" }],
            usage: { prompt_tokens: Math.ceil(prompt.length / 4) + 30, completion_tokens: 5 },
          }),
      };
    };
    const provider = createHttpProvider({ model: "qwen2.5:7b", fetch: fetchImpl, sleep: async () => {} } as never);
    const out = await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "Alex prefers green tea", sequence: 1 } as never],
      [],
    );
    expect(out.degraded, JSON.stringify(out)).toBe(false);
    expect(out.facts.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// What a run's meter records
// ---------------------------------------------------------------------------

describe("a run's meter", () => {
  it("keeps a part's model only while every call names it", () => {
    const meter = new RunMeter();
    meter.record("extract", { provider: "cli", model: "haiku", elapsed_ms: 1, input_tokens: 10 });
    meter.record("extract", { provider: "cli", model: "haiku", elapsed_ms: 1, input_tokens: 10 });
    expect(meter.peek()!.stages.extract!.model).toBe("haiku");
    meter.record("extract", { provider: "cli", model: "sonnet", elapsed_ms: 1, input_tokens: 10 });
    meter.record("extract", { provider: "cli", model: "sonnet", elapsed_ms: 1, input_tokens: 10 });
    expect(meter.peek()!.stages.extract!.model).toBeUndefined();
    expect(meter.peek()!.stages.extract!.calls).toBe(4);
  });

  it("HTTP stage calls (not only extract) are recorded on the run", async () => {
    const fetchImpl: HttpFetcher = async (_url, init) => {
      const prompt: string = JSON.parse(init.body ?? "{}").messages?.[0]?.content ?? "";
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ summary: "Alex prefers oat milk.", openThreads: [] }) }, finish_reason: "stop" }],
            usage: { prompt_tokens: Math.ceil(prompt.length / 4) + 30, completion_tokens: 7 },
          }),
      };
    };
    const provider = createHttpProvider({ model: "qwen2.5:7b", fetch: fetchImpl, sleep: async () => {} } as never);
    const fact = { id: "f1", content: "Alex prefers oat milk", domain: "preferences", subdomain: null } as never;
    const { value, usage } = await inRun(() => provider.summarise([fact], [fact], null, []));
    expect(value.summary).toBe("Alex prefers oat milk.");
    expect(usage?.stages.summarise?.provider).toBe("http");
    expect(usage?.stages.summarise?.calls).toBe(1);
    expect(usage?.stages.summarise?.output_tokens).toBe(7);
  });

  it("a sampling call that failed is still a recorded call (sampling reports no tokens: counted by calls)", async () => {
    const createMessage = vi.fn().mockRejectedValue(new Error("transport error"));
    const server = { getClientCapabilities: () => ({ sampling: {} }), createMessage };
    const provider = createSamplingProvider(server as never, createHeuristicProvider(PERSONAL_VOCABULARY), PERSONAL_VOCABULARY);
    const { usage } = await inRun(() =>
      provider.reconcile({ id: "s1", content: "Alex prefers oat milk" } as never, [{ id: "f1", content: "Alex works at Acme" } as never]),
    );
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(usage?.stages.reconcile?.provider).toBe("sampling");
    expect(usage?.stages.reconcile?.calls).toBe(1);
  });
});
