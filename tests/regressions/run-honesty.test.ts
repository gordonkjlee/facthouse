/**
 * Run honesty: what a consolidate run tells the person about itself.
 *
 * Each test asserts the correct behaviour on the surface the person reads
 * (the human summary, the stats budget report, the wrapped run lines, the
 * recorded usage the budget reads, the continue command printed after a
 * stop or a pause). Written to fail before the fix.
 *
 *   (a) integrate refused by the token budget while extract ran: the summary
 *       says nothing, and the reason claims extract was refused.
 *   (b) the budget's reset time is when the oldest run ages out, not when
 *       the window is back under its cap.
 *   (c) the run lines wrap between a count and its clause.
 *   (f) a call that never reached the model (spawn error, a node wrapper
 *       that cannot find its module) is recorded as a billed call; an
 *       is-error or non-zero-exit envelope's usage is dropped; one counted
 *       call masks later uncounted failures in the same stage; an uncounted
 *       call keeps the CLI refused (fail-closed, owner's decision) but the
 *       refusal names the wrong step, gives no date and a false way out.
 *   (g) the continue command after a stop or a pause drops the step flags;
 *       an interrupted scoped init prints a command it cannot honour.
 *   Gate coverage: with the CLI refused, integrate still runs and spawns a
 *       billed CLI call for the entities stage (extract's route); init does
 *       not say integrate was refused.
 *
 * Synthetic stores, a fake `claude` script, no model calls. Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/db/connection.js";
import type { IntelligenceUsage, StoredIntelligenceRun } from "../../src/intelligence/usage.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { insertIntelligenceRun } = await import("../../src/db/intelligence-runs.js");
const { getStats } = await import("../../src/db/stats.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { createCliProvider } = await import("../../src/intelligence/cli.js");
const { ConsolidateAbortError } = await import("../../src/intelligence/abort.js");
const { evaluateTokenBudget, bindTokenBudget, formatResetAt } = await import("../../src/intelligence/token-budget.js");
const { extractRunLines, wrapRunLines } = await import("../../src/intelligence/http.js");
const { newExtractEventCounts } = await import("../../src/intelligence/types.js");
const { formatConsolidate } = await import("../../src/cli/query.js");

const STORE = "C:/dev/app/.facthouse";
const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;

let db: Db;
let scratch: string;
const prevProvider = process.env.FACTHOUSE_PROVIDER;

beforeEach(async () => {
  delete process.env.FACTHOUSE_PROVIDER;
  db = openDatabase(":memory:");
  await applySchema(db);
  scratch = mkdtempSync(path.join(tmpdir(), "fh-run-honesty-"));
});

afterEach(async () => {
  await closeDatabase(db);
  bindTokenBudget(db, null);
  vi.restoreAllMocks();
  if (prevProvider === undefined) delete process.env.FACTHOUSE_PROVIDER;
  else process.env.FACTHOUSE_PROVIDER = prevProvider;
  rmSync(scratch, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function seedLine(content = "The user prefers oat milk at Acme"): Promise<void> {
  const session = await createSession(db, { source_tool: "test-client", project: "app" });
  await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content });
}

async function seedPendingFact(): Promise<void> {
  const session = await createSession(db, { source_tool: "test-client", project: "app" });
  await insertSessionFact(db, {
    session_id: session.id,
    content: "The user prefers oat milk in coffee",
    domain_hint: "preferences",
  });
}

async function seedCliRun(opts: { tokens?: number; unmetered?: boolean; createdAt?: string; stage?: string }): Promise<void> {
  const stage = opts.unmetered
    ? { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 10 }
    : { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 10, input_tokens: opts.tokens ?? 100, output_tokens: 0 };
  await insertIntelligenceRun(db, {
    kind: "consolidate",
    usage: {
      calls: 1,
      elapsed_ms: 10,
      stages: { [opts.stage ?? "extract"]: stage },
      ...(opts.unmetered ? {} : { input_tokens: opts.tokens ?? 100, output_tokens: 0 }),
    } as IntelligenceUsage,
    createdAt: opts.createdAt ?? new Date().toISOString(),
  });
}

/** Extract that reads every line as one preference fact and bills nothing. */
function localExtract() {
  return {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
      return {
        facts: events.map(() => ({ content: "The user prefers oat milk", domain_hint: "preferences" })),
        degraded: false,
      };
    },
  };
}

/** What the budget makes of a provider's recorded usage, as one stored run. */
function budgetView(usage: IntelligenceUsage | null | undefined) {
  const run: StoredIntelligenceRun = {
    id: "probe",
    kind: "consolidate",
    consolidation_id: null,
    created_at: new Date().toISOString(),
    usage: usage ?? { calls: 0, elapsed_ms: 0, stages: {} },
    trigger: "cli",
  } as StoredIntelligenceRun;
  const report = evaluateTokenBudget([run], { cli: { week: 10_000_000 } });
  const cli = report.providers.cli!;
  return { unmetered: cli.unmetered, used: cli.windows[0]!.used };
}

/** A fake `claude`: a node script given as `intelligence.cli.command`. */
function fakeClaude(name: string, body: string): string[] {
  const file = path.join(scratch, `${name}.cjs`);
  writeFileSync(file, body, "utf-8");
  return [process.execPath, file];
}

const EVENT = { id: "e1", role: "user", content: "The user prefers oat milk at Acme", sequence: 1 } as never;

/** The first line `claude -p --output-format stream-json` prints once a session has started. */
const SYSTEM_INIT = JSON.stringify({ type: "system", subtype: "init", session_id: "synthetic-session", model: "haiku" });

/** A fake body that opens a session (system/init line), touches `marker`, then hangs. */
function startedThenHang(marker: string): string {
  return (
    `process.stdout.write(${JSON.stringify(SYSTEM_INIT)} + "\\n", () => {\n` +
    `  require("fs").writeFileSync(${JSON.stringify(marker)}, "1");\n` +
    `  setInterval(() => {}, 1000);\n});\n`
  );
}

async function waitFor(file: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!existsSync(file) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  expect(existsSync(file), `never saw ${file}`).toBe(true);
}

/** One stored consolidate run carrying a provider's recorded usage, written now. */
async function recordUsage(usage: IntelligenceUsage | null | undefined): Promise<number> {
  const at = Date.now();
  await insertIntelligenceRun(db, {
    kind: "consolidate",
    usage: usage ?? ({ calls: 0, elapsed_ms: 0, stages: {} } as IntelligenceUsage),
    createdAt: new Date(at).toISOString(),
  });
  return at;
}

/** A capped-CLI run of `step` alone over the in-memory store (refused by the budget, or not). */
function cappedRun(step: "extract" | "integrate") {
  return consolidate(
    db,
    localExtract() as never,
    {
      extraction: { enabled: true } as never,
      intelligence: { provider: "cli", api_key: null, token_budget: { cli: { week: "10M" } } },
    } as never,
    null,
    { copy: false, extract: step === "extract", integrate: step === "integrate" },
  );
}

/**
 * Fail-closed refusal, told honestly: it names the refused step (and does not
 * blame the other), gives the date the uncounted call (recorded at
 * `recordedAt`) leaves the week, and offers no false way out. Behaviour, not
 * wording.
 */
function expectHonestRefusal(text: string, step: "extract" | "integrate", recordedAt: number): void {
  if (step === "integrate") {
    expect(text, text).toMatch(/integrat/i);
    expect(text, text).not.toMatch(/\bextract (ran|is skipped|is at)\b|Further \w+ extract|Billed \w+ extract/i);
  } else {
    expect(text, text).toMatch(/\bextract/i);
  }
  expect(text, text).not.toMatch(/usage envelopes/i);
  const dates = [recordedAt + WEEK - 60_000, recordedAt + WEEK + 60_000].map((t) => formatResetAt(new Date(t).toISOString()));
  expect(dates.some((d) => text.includes(d)), `${text}\nexpected the clear date ${dates.join(" or ")}`).toBe(true);
}

// ---------------------------------------------------------------------------
// (a) integrate refused by the budget while extract ran
// ---------------------------------------------------------------------------

describe("(a) integrate refused by the token budget while extract ran", () => {
  it("the summary says integrate did not run because of the budget, and does not say extract was refused", async () => {
    await seedLine();
    await seedCliRun({ tokens: 100 });
    // Extract on the local host (not billed); integrate's reconcile/supersede on the CLI, at its cap.
    const intelligence = {
      provider: "cli" as const,
      api_key: null,
      http: { model: "qwen2.5:7b" },
      token_budget: { cli: { week: "100" } },
    };
    const result = await consolidate(db, localExtract() as never, {
      extraction: { enabled: true } as never,
      intelligence,
    } as never);
    // Precondition: extract really ran and integrate really did not.
    expect(result.factsIn).toBeGreaterThan(0);
    expect(result.factsIntegrated).toBe(0);

    const text = formatConsolidate(result, STORE);
    const integrateLine = text.split("\n").find((l) => /integrat/i.test(l) && /budget|cap/i.test(l));
    expect(integrateLine, `summary:\n${text}`).toBeDefined();
    expect(text).not.toMatch(/extract is at its token budget|Chat was not examined/i);
    expect(result.skipReason ?? "").not.toMatch(/extract is at its token budget|Chat was not examined/i);
  });
});

// ---------------------------------------------------------------------------
// (b) the reset time
// ---------------------------------------------------------------------------

describe("(b) when the weekly budget resets", () => {
  it("stats reports a reset time at which the window is actually back under its cap", async () => {
    const now = Date.now();
    // 7 runs of 4M over six days: 28M against a 10M week.
    const ages = [6, 5, 4, 3, 2, 1, 0.01].map((d) => d * DAY);
    const rows = ages.map((age) => ({ at: now - age, tokens: 4_000_000 }));
    for (const r of rows) await seedCliRun({ tokens: r.tokens, createdAt: new Date(r.at).toISOString() });
    const cap = 10_000_000;
    bindTokenBudget(db, { cli: { week: cap } });

    const week = (await getStats(db)).token_budget!.providers.cli!.windows.find((w) => w.scale === "week")!;
    expect(week.used).toBe(28_000_000);
    expect(week.resets_at).not.toBeNull();

    // Used tokens at an instant t: runs still inside (t - week, t].
    const usedAt = (t: number) => rows.filter((r) => r.at > t - WEEK && r.at <= t).reduce((s, r) => s + r.tokens, 0);
    // The first instant the window is below the cap: drop the oldest runs until the rest are under it.
    const sorted = [...rows].sort((a, b) => a.at - b.at);
    let total = sorted.reduce((s, r) => s + r.tokens, 0);
    let expected = 0;
    for (const r of sorted) {
      total -= r.tokens;
      expected = r.at + WEEK;
      if (total < cap) break;
    }
    expect(usedAt(expected + 1)).toBeLessThan(cap);

    const reported = Date.parse(week.resets_at!);
    expect(usedAt(reported + 1), `resets_at ${week.resets_at}`).toBeLessThan(cap);
    expect(Math.abs(reported - expected)).toBeLessThan(60_000);
  });
});

// ---------------------------------------------------------------------------
// (c) wrapping the run lines
// ---------------------------------------------------------------------------

describe("(c) the run lines wrap whole clauses", () => {
  function cutLines() {
    const events = newExtractEventCounts();
    events.cuts.prompt = 1;
    events.cuts.half = 2;
    return extractRunLines({
      model: "http/qwen2.5:7b",
      calls: 40,
      probes: 1,
      splits: 0,
      window: 8192,
      windowSource: "host-confirmed",
      events,
    });
  }

  it("never separates a count from its clause, at width 103 or anywhere from 60 to 140", () => {
    const lines = cutLines();
    // Precondition: the unwrapped sentence holds both clauses.
    expect(lines.join("\n")).toContain("1 had their prompt cut");
    expect(lines.join("\n")).toContain("2 got only half");
    for (const width of [103, ...Array.from({ length: 81 }, (_, i) => 60 + i)]) {
      const out = wrapRunLines(lines, width).map((l) => l.trim().replace(/\s+/g, " "));
      expect(out.some((l) => l.includes("1 had their prompt cut")), `width ${width}:\n${out.join("\n")}`).toBe(true);
      expect(out.some((l) => l.includes("2 got only half")), `width ${width}:\n${out.join("\n")}`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// (f) what a failed CLI attempt records
// ---------------------------------------------------------------------------

describe("(f) recorded usage of failed CLI attempts", () => {
  it("a spawn error (no such command) is not recorded as a billed call that makes the CLI unmetered", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = createCliProvider({ command: [path.join(scratch, "no-such-claude.exe")] });
    await provider.extractFactsFromEvents([EVENT], []);
    const view = budgetView(provider.takeUsage?.());
    expect(view.unmetered).toBe(false);
  });

  it("an aborted in-flight call stays a billed call with no count: the next extract is refused, honestly (step and date)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The call reached the model (its stream opened a session), then hung.
    const started = path.join(scratch, "hang-started");
    const hang = fakeClaude("hang", startedThenHang(started));
    const stop = new AbortController();
    const provider = createCliProvider({ command: hang, timeoutMs: 60_000 });
    const call = provider.extractFactsFromEvents([EVENT], [], null, [], { abort: stop.signal } as never);
    await waitFor(started);
    stop.abort();
    await expect(call).rejects.toBeInstanceOf(ConsolidateAbortError);
    const recordedAt = await recordUsage(provider.takeUsage?.());
    await seedLine();
    const result = await cappedRun("extract");
    // Fail-closed (owner decision): the uncounted call keeps the CLI refused.
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    expectHonestRefusal(formatConsolidate(result, STORE), "extract", recordedAt);
  });

  it("an is-error answer that reports usage keeps its tokens", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const envelope = {
      type: "result",
      is_error: true,
      result: "Alex's request failed",
      usage: { input_tokens: 500, output_tokens: 7 },
    };
    const isError = fakeClaude(
      "is-error",
      `process.stdin.resume();\nprocess.stdin.on("end", () => { process.stdout.write(${JSON.stringify(JSON.stringify(envelope))} + "\\n"); });\n`,
    );
    const provider = createCliProvider({ command: isError, timeoutMs: 30_000 });
    await provider.extractFactsFromEvents([EVENT], []);
    const view = budgetView(provider.takeUsage?.());
    expect(view.used).toBe(507);
    expect(view.unmetered).toBe(false);
  });

  it("a counted call does not mask later uncounted failures in the same stage: the CLI is unmetered", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const answered = path.join(scratch, "mixed-answered");
    // First spawn answers with usage; every later spawn opens a session, then exits 3 with no count.
    const mixed = fakeClaude(
      "mixed",
      `const fs = require("fs");\n` +
        `if (fs.existsSync(${JSON.stringify(answered)})) { process.stdout.write(${JSON.stringify(SYSTEM_INIT)} + "\\n", () => process.exit(3)); }\n` +
        `else { fs.writeFileSync(${JSON.stringify(answered)}, "1"); ${ANSWERING} }\n`,
    );
    const provider = createCliProvider({ command: mixed, timeoutMs: 30_000 });
    await provider.extractFactsFromEvents([EVENT], []);
    await provider.extractFactsFromEvents([EVENT], []);
    const usage = provider.takeUsage?.();
    const view = budgetView(usage);
    // Precondition: the answered call's tokens were counted, and the later calls were recorded.
    expect(view.used, JSON.stringify(usage)).toBe(12);
    expect(usage?.calls ?? 0, JSON.stringify(usage)).toBeGreaterThan(1);
    expect(view.unmetered, JSON.stringify(usage)).toBe(true);
  });

  it("a node wrapper that cannot find its module never reached the model: not recorded, not unmetered", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errors.push(a.join(" ")));
    // The way resolveCommand runs an npm install: node + cli-wrapper.cjs, here a path that does not exist.
    vi.stubEnv("CLAUDE_CLI_PATH", path.join(scratch, "missing-install", "cli-wrapper.cjs"));
    try {
      const provider = createCliProvider({ timeoutMs: 30_000 });
      await provider.extractFactsFromEvents([EVENT], []);
      const usage = provider.takeUsage?.();
      // Precondition: the wrapper really failed to load.
      expect(errors.join("\n")).toMatch(/Cannot find module/);
      expect(usage?.calls ?? 0, JSON.stringify(usage)).toBe(0);
      expect(budgetView(usage).unmetered, JSON.stringify(usage)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a call that opened a session and then went silent until the timeout is an uncounted call: unmetered", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const started = path.join(scratch, "silent-started");
    const provider = createCliProvider({ command: fakeClaude("silent", startedThenHang(started)), timeoutMs: 2_000 });
    await provider.extractFactsFromEvents([EVENT], []);
    expect(existsSync(started)).toBe(true);
    const usage = provider.takeUsage?.();
    expect(usage?.calls ?? 0, JSON.stringify(usage)).toBeGreaterThan(0);
    expect(budgetView(usage).unmetered, JSON.stringify(usage)).toBe(true);
  }, 30_000);

  it("an integrate run refused for unmetered CLI usage names integrate, not extract", async () => {
    await seedPendingFact();
    await seedCliRun({ unmetered: true });
    const result = await consolidate(
      db,
      localExtract() as never,
      {
        extraction: { enabled: true } as never,
        intelligence: { provider: "cli", api_key: null, token_budget: { cli: { week: "10M" } } },
      } as never,
      null,
      { copy: false, extract: false, integrate: true },
    );
    // Precondition: the budget refused the run.
    expect(result.skipped).toBe(true);
    const text = formatConsolidate(result, STORE);
    expect(text, text).toMatch(/integrat/i);
    expect(text, text).not.toMatch(/\bextract (ran|is skipped|is at)\b|Further \w+ extract/i);
  });
});

// ---------------------------------------------------------------------------
// (g) the continue command keeps the run's step flags
// ---------------------------------------------------------------------------

const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));
const runnable = existsSync(CLI);

function cliEnv(home: string): NodeJS.ProcessEnv {
  const env = withoutStoreEnv();
  env.HOME = home;
  env.USERPROFILE = home;
  env.FACTHOUSE_PROVIDER = "cli";
  return env as NodeJS.ProcessEnv;
}

function runCli(args: string[], home: string) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf-8", env: cliEnv(home), timeout: 60_000 });
}

/** A store at `dir` with `n` lines in one conversation and the CLI provider pointed at `command`. */
async function cliStore(dir: string, home: string, n: number, command: string[]): Promise<void> {
  const init = runCli(["init", dir, "--yes"], home);
  expect(init.status, init.stderr).toBe(0);
  const configPath = path.join(dir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf-8"));
  config.extraction = { ...config.extraction, enabled: true, batch_size: 1, max_content_length: 64 };
  config.intelligence = {
    ...config.intelligence,
    provider: "cli",
    cli: { ...(config.intelligence?.cli ?? {}), command },
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
  const store = openDatabase(path.join(dir, "memory.db"));
  for (let i = 0; i < n; i++) {
    await insertEvent(store, {
      client_session_id: "conv-alex",
      event_type: "message",
      role: "user",
      content: `${i + 1} The user prefers oat milk at Acme`,
    });
  }
  await closeDatabase(store);
}

/** The commands a printed line tells the person to run on this store. */
function continueCommands(text: string, dir: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((l) => l.includes(`--data ${dir.replace(/\\/g, "/")}`) && /consolidate/.test(l))
    .map((l) => l.slice(l.indexOf("consolidate")));
}

const FAILING = "process.stdin.resume();\nprocess.stdin.on('end', () => { process.stderr.write('boom'); process.exit(3); });\n";
const ANSWERING =
  "process.stdin.resume();\nprocess.stdin.on('end', () => { process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '', " +
  "usage: { input_tokens: 10, output_tokens: 2 }, structured_output: { facts: [{ content: 'The user prefers oat milk at Acme', domain: 'preferences', confidence: 0.9, entities: [] }], confidence: 0.9 } }) + '\\n'); });\n";

describe.skipIf(!runnable)("(g) the continue command after a paused or capped extract keeps the step flags", () => {
  it("a failed extract run started with -e tells the person to continue with -e, not every step", async () => {
    const dir = path.join(scratch, "store-e");
    await cliStore(dir, scratch, 3, fakeClaude("fail", FAILING));
    const r = runCli(["consolidate", "-e", "--data", dir], scratch);
    const cmds = continueCommands(r.stderr + r.stdout, dir);
    expect(cmds.length, `output:\n${r.stderr}\n${r.stdout}`).toBeGreaterThan(0);
    for (const c of cmds) expect(c, c).toMatch(/(^|\s)(-e|--extract)(\s|$)/);
  });

  it("a failed extract run started with -e --limit 500 keeps -e and the limit (no --all)", async () => {
    const dir = path.join(scratch, "store-e-limit");
    await cliStore(dir, scratch, 3, fakeClaude("fail", FAILING));
    const r = runCli(["consolidate", "-e", "--limit", "500", "--data", dir], scratch);
    const cmds = continueCommands(r.stderr + r.stdout, dir);
    expect(cmds.length, `output:\n${r.stderr}\n${r.stdout}`).toBeGreaterThan(0);
    for (const c of cmds) {
      expect(c, c).toMatch(/(^|\s)(-e|--extract)(\s|$)/);
      expect(c, c).toMatch(/(-l|--limit) 500/);
      expect(c, c).not.toMatch(/--all/);
    }
  });

  it("lines still waiting after an -e --limit run: the command keeps -e", async () => {
    const dir = path.join(scratch, "store-e-waiting");
    await cliStore(dir, scratch, 3, fakeClaude("answer", ANSWERING));
    const r = runCli(["consolidate", "-e", "--limit", "1", "--data", dir], scratch);
    expect(r.stderr).toMatch(/still waiting/);
    const cmds = continueCommands(r.stderr, dir);
    expect(cmds.length, r.stderr).toBeGreaterThan(0);
    for (const c of cmds) expect(c, c).toMatch(/(^|\s)(-e|--extract)(\s|$)/);
  });
});

describe("(g) the continue command after Ctrl+C keeps the step flags", () => {
  /**
   * Drive the real `facthouse consolidate` in this process (run.ts runs main()
   * on import), stop it the way Ctrl+C does (its SIGINT listener), and read
   * the line it prints. `process.exit` is caught, not taken.
   */
  async function stoppedRun(flags: string[], seed?: (store: Db) => Promise<void>): Promise<string> {
    const dir = path.join(scratch, `stop-${flags.join("")}`);
    const marker = path.join(scratch, `started-${flags.join("")}`);
    const hang = fakeClaude(
      `hang-${flags.join("")}`,
      // The first call hangs until Ctrl+C. A later spawn fails at once, so a run that ignored the stop cannot hang the suite.
      `const fs = require("fs");\nif (fs.existsSync(${JSON.stringify(marker)})) process.exit(3);\n` +
        `fs.writeFileSync(${JSON.stringify(marker)}, "1");\nsetInterval(() => {}, 1000);\n`,
    );
    await cliStoreInProcess(dir, 3, hang, seed);

    const saved = { argv: process.argv, env: { ...process.env } };
    const env = withoutStoreEnv();
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env, { HOME: scratch, USERPROFILE: scratch, FACTHOUSE_PROVIDER: "cli" });
    process.argv = [process.execPath, "facthouse", "consolidate", ...flags, "--data", dir];

    const printed: string[] = [];
    let exited: (code: number) => void = () => {};
    const exit = new Promise<number>((resolve) => (exited = resolve));
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exited(code ?? 0);
      return undefined as never;
    }) as never);
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void printed.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void printed.push(a.join(" ")));

    const before = new Set(process.listeners("SIGINT"));
    try {
      vi.resetModules();
      await import("../../src/cli/run.js");
      const deadline = Date.now() + 30_000;
      while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(existsSync(marker)).toBe(true);
      const added = process.listeners("SIGINT").filter((l) => !before.has(l));
      // run.ts's own Ctrl+C handler is the last listener it adds.
      const ctrlC = added.at(-1);
      expect(ctrlC).toBeDefined();
      (ctrlC as () => void)();
      // Never hang the suite: a run that does not stop fails here with what it printed.
      const code = await Promise.race([exit, new Promise<number>((r) => setTimeout(() => r(-1), 20_000))]);
      expect(code, printed.join("\n")).toBe(130);
      return printed.join("\n");
    } finally {
      process.argv = saved.argv;
      for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k];
      Object.assign(process.env, saved.env);
    }
  }

  async function cliStoreInProcess(
    dir: string,
    n: number,
    command: string[],
    seed?: (store: Db) => Promise<void>,
  ): Promise<void> {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true });
    const { DEFAULT_CONFIG } = await import("../../src/types/config.js");
    const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    config.extraction = { ...config.extraction, enabled: true, batch_size: 1, max_content_length: 64 };
    config.intelligence = { ...config.intelligence, provider: "cli", cli: { ...(config.intelligence?.cli ?? {}), command } };
    config.sources = [];
    writeFileSync(path.join(dir, "config.json"), JSON.stringify(config, null, 2), "utf-8");
    const store = openDatabase(path.join(dir, "memory.db"));
    await applySchema(store);
    for (let i = 0; i < n; i++) {
      await insertEvent(store, {
        client_session_id: "conv-alex",
        event_type: "message",
        role: "user",
        content: `${i + 1} The user prefers oat milk at Acme`,
      });
    }
    if (seed) await seed(store);
    await closeDatabase(store);
  }

  it("a stopped -e run prints a continue command that keeps -e", async () => {
    const text = await stoppedRun(["-e"]);
    expect(text).toMatch(/Stopped\./);
    const cmds = continueCommands(text, path.join(scratch, "stop--e"));
    expect(cmds.length, text).toBeGreaterThan(0);
    for (const c of cmds) expect(c, c).toMatch(/(^|\s)(-e|--extract)(\s|$)/);
  });

  it("a stopped -e --limit 500 run keeps -e and the limit, and does not switch to --all", async () => {
    const text = await stoppedRun(["-e", "--limit", "500"]);
    expect(text).toMatch(/Stopped\./);
    const cmds = continueCommands(text, path.join(scratch, "stop--e--limit500"));
    expect(cmds.length, text).toBeGreaterThan(0);
    for (const c of cmds) {
      expect(c, c).toMatch(/(^|\s)(-e|--extract)(\s|$)/);
      expect(c, c).toMatch(/(-l|--limit) 500/);
      expect(c, c).not.toMatch(/--all/);
    }
  });

  // Design v5 (D-B4): integrate never reads the unread lines; what is left is the pending fact.
  it("a stopped `consolidate -i` names the pending fact and continues with --integrate, not a count of unread lines", async () => {
    const text = await stoppedRun(["-i"], async (store) => {
      const session = await createSession(store, { source_tool: "test-client", project: "app" });
      await insertSessionFact(store, {
        session_id: session.id,
        content: "Alex prefers oat milk at Acme",
        domain_hint: "preferences",
      });
    });
    expect(text).toMatch(/Stopped\./);
    expect(text, text).toMatch(/\bfacts?\b[^\n]*\bpending\b|\bpending\b[^\n]*\bfacts?\b/i);
    const cmds = continueCommands(text, path.join(scratch, "stop--i"));
    expect(cmds.length, text).toBeGreaterThan(0);
    for (const c of cmds) expect(c, c).toMatch(/(^|\s)(-i|--integrate)(\s|$)/);
    expect(text, text).not.toMatch(/line\(s\) still waiting|lines? (are )?still waiting/i);
  });
});

// ---------------------------------------------------------------------------
// challenge-1 findings (A1-2, A1-3, A2-1). A1-1 withdrawn (owner chose
// fail-closed metering); A2-2 moved to init-window-durable.test.ts.
// ---------------------------------------------------------------------------

const { listUnexaminedEventRows } = await import("../../src/db/extract-watermarks.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");

const SERVER = path.resolve(fileURLToPath(new URL("../../dist/index.js", import.meta.url)));
const serverRunnable = existsSync(SERVER) && runnable;

/** A fake `claude` that appends one line to `counter` each time it is spawned, then runs `rest`. */
function countingClaude(name: string, counter: string, rest: string): string[] {
  return fakeClaude(name, `require("fs").appendFileSync(${JSON.stringify(counter)}, "x\\n");\n${rest}`);
}

function spawns(counter: string): number {
  return existsSync(counter) ? readFileSync(counter, "utf-8").split("\n").filter(Boolean).length : 0;
}

/** A CLI store with one conversation per entry of `conversations` (n lines each), a capped CLI. */
async function cappedCliStore(
  dir: string,
  conversations: number,
  command: string[],
  intelligence: Record<string, unknown>,
  seed?: (store: Db) => Promise<void>,
): Promise<void> {
  const init = runCli(["init", dir, "--yes"], scratch);
  expect(init.status, init.stderr).toBe(0);
  const configPath = path.join(dir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf-8"));
  config.extraction = { ...config.extraction, enabled: true, batch_size: 1, max_content_length: 64 };
  config.intelligence = {
    ...config.intelligence,
    provider: "cli",
    cli: { ...(config.intelligence?.cli ?? {}), command },
    ...intelligence,
  };
  config.sources = [];
  writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
  const store = openDatabase(path.join(dir, "memory.db"));
  for (let c = 0; c < conversations; c++) {
    await insertEvent(store, {
      client_session_id: `conv-alex-${c + 1}`,
      event_type: "message",
      role: "user",
      content: `${c + 1} The user prefers oat milk at Acme`,
    });
  }
  if (seed) await seed(store);
  await closeDatabase(store);
}

async function seedCliTokens(store: Db, tokens: number): Promise<void> {
  await insertIntelligenceRun(store, {
    kind: "consolidate",
    usage: {
      calls: 1,
      elapsed_ms: 10,
      input_tokens: tokens,
      output_tokens: 0,
      stages: { extract: { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 10, input_tokens: tokens, output_tokens: 0 } },
    } as IntelligenceUsage,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  });
}

describe.skipIf(!runnable)("A2-1 'still waiting' after the budget refused extract", () => {
  it("CLI: consolidate -e refused by the week cap does not say lines are still waiting", async () => {
    const dir = path.join(scratch, "store-a21");
    const counter = path.join(scratch, "a21-spawns");
    await cappedCliStore(dir, 3, countingClaude("a21", counter, FAILING), { token_budget: { cli: { week: "100" } } }, (s) =>
      seedCliTokens(s, 200),
    );
    const r = runCli(["consolidate", "-e", "--data", dir], scratch);
    // Precondition: the budget refused extract, so no model was asked.
    expect(spawns(counter)).toBe(0);
    expect(r.stderr + r.stdout, `${r.stderr}\n${r.stdout}`).toMatch(/budget/i);
    expect(r.stderr, r.stderr).not.toMatch(/still waiting/);
  });
});

describe.skipIf(!serverRunnable)("A2-1 server: session_start with the capped CLI on extract's route", () => {
  it("refuses integrate too (its entities/classify calls ride extract's route), says so, spawns nothing, and does not say lines are still waiting", async () => {
    const dir = path.join(scratch, "store-a21-server");
    const counter = path.join(scratch, "a21-server-spawns");
    const counting = countingClaude("a21-server", counter, FAILING);
    await cappedCliStore(
      dir,
      3,
      counting,
      {
        // Extract on the capped CLI; reconcile/supersede/summarise on the heuristic. Classify and
        // entities follow extract's route, so integrate needs the refused CLI as well.
        cli: { command: counting, model: "haiku", integrate_model: "sonnet" },
        stages: {
          extract: { provider: "cli" },
          reconcile: { provider: "heuristic" },
          supersede: { provider: "heuristic" },
          summarise: { provider: "heuristic" },
        },
        token_budget: { cli: { week: "100" } },
      },
      async (s) => {
        await seedCliTokens(s, 200);
        const session = await createSession(s, { source_tool: "test-client", project: "app" });
        await insertSessionFact(s, {
          session_id: session.id,
          content: "The user prefers oat milk in coffee",
          domain_hint: "preferences",
        });
      },
    );
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(withoutStoreEnv())) if (v !== undefined) env[k] = v;
    delete env.FACTHOUSE_PROVIDER;
    Object.assign(env, { HOME: scratch, USERPROFILE: scratch, FACTHOUSE_DATA: dir });
    const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "pipe" });
    let stderr = "";
    transport.stderr?.on("data", (b: Buffer) => (stderr += b.toString()));
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);
    const namesIntegrateRefusal = (text: string) =>
      text.split(/\r?\n/).some((l) => /integrat/i.test(l) && /budget|cap/i.test(l));
    try {
      // Wait for the session_start run to report the refusal (or, today, to integrate the pending fact).
      const store = openDatabase(path.join(dir, "memory.db"));
      let integrated = 0;
      const deadline = Date.now() + 30_000;
      try {
        while (Date.now() < deadline) {
          integrated = ((await store.prepare("SELECT COUNT(*) AS n FROM facts").get()) as { n: number }).n;
          if (integrated > 0 || namesIntegrateRefusal(stderr)) break;
          await new Promise((r) => setTimeout(r, 200));
        }
        // The run's result handler prints right after the run.
        await new Promise((r) => setTimeout(r, 1500));
        integrated = ((await store.prepare("SELECT COUNT(*) AS n FROM facts").get()) as { n: number }).n;
        // No billed CLI call after the gate refused the CLI.
        expect(spawns(counter), stderr).toBe(0);
        // Integrate refused: the pending fact stays pending; extract refused: every line unexamined.
        expect(integrated, stderr).toBe(0);
        expect((await listUnexaminedEventRows(store)).length, stderr).toBe(3);
      } finally {
        await closeDatabase(store);
      }
      expect(namesIntegrateRefusal(stderr), stderr).toBe(true);
      expect(stderr, stderr).not.toMatch(/still waiting/);
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe("A1-2 the budget stop and stats agree on when the window resets", () => {
  it("after a slow capped run, budget_stop resets_at equals the stats resets_at (±1 s)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let c = 0; c < 2; c++) {
      await insertEvent(db, {
        client_session_id: `conv-alex-${c + 1}`,
        event_type: "message",
        role: "user",
        content: `${c + 1} The user prefers oat milk at Acme`,
      });
    }
    const slow = fakeClaude(
      "a12-slow",
      "process.stdin.resume();\nprocess.stdin.on('end', () => setTimeout(() => { process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '', " +
        "usage: { input_tokens: 10, output_tokens: 2 }, structured_output: { facts: [{ content: 'The user prefers oat milk at Acme', domain: 'preferences', confidence: 0.9, entities: [] }], confidence: 0.9 } }) + '\\n'); }, 2000));\n",
    );
    const provider = createCliProvider({ command: slow, timeoutMs: 30_000 });
    const result = await consolidate(
      db,
      provider as never,
      {
        extraction: { enabled: true, batch_size: 1 } as never,
        intelligence: { provider: "cli", api_key: null, token_budget: { cli: { week: "10" } } },
      } as never,
      null,
      { copy: false, extract: true, integrate: false },
    );
    // Precondition: the run stopped at the cap with a reset time.
    expect(result.budgetStop?.stopped, JSON.stringify(result)).toBe(true);
    expect(result.budgetStop!.resetsAt).not.toBeNull();

    bindTokenBudget(db, { cli: { week: 10 } });
    const week = (await getStats(db)).token_budget!.providers.cli!.windows.find((w) => w.scale === "week")!;
    expect(week.resets_at).not.toBeNull();
    const gap = Math.abs(Date.parse(result.budgetStop!.resetsAt!) - Date.parse(week.resets_at!));
    expect(gap, `budget_stop ${result.budgetStop!.resetsAt} vs stats ${week.resets_at}`).toBeLessThanOrEqual(1000);
  }, 60_000);
});

describe("A1-3 a rate-limit failure with no usage", () => {
  it("leaves the capped CLI refused (fail-closed), and a following integrate run's summary names integrate and the clear date", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const envelope = { type: "result", is_error: true, result: "rate limit exceeded" };
    const limited = fakeClaude(
      "rate-limited",
      `process.stdin.resume();\nprocess.stdin.on("end", () => { process.stdout.write(${JSON.stringify(JSON.stringify(envelope))} + "\\n"); });\n`,
    );
    const provider = createCliProvider({ command: limited, timeoutMs: 30_000 });
    await provider.extractFactsFromEvents([EVENT], []);
    const usage = provider.takeUsage?.();
    // Precondition: the call was made and recorded.
    expect(usage?.calls ?? 0, JSON.stringify(usage)).toBeGreaterThan(0);
    const recordedAt = await recordUsage(usage);
    await seedPendingFact();
    const result = await cappedRun("integrate");
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    expectHonestRefusal(formatConsolidate(result, STORE), "integrate", recordedAt);
    // The budget report agrees: the CLI is refused until a date.
    bindTokenBudget(db, { cli: { week: 10_000_000 } });
    const cli = (await getStats(db)).token_budget!.providers.cli!;
    expect(cli.unmetered, JSON.stringify(cli)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// challenge-2 findings kept under design v3 (B1-4, B2-3) and the entities
// budget bypass seen in the 9d0b242 server run
// ---------------------------------------------------------------------------

// Static: the (g) Ctrl+C tests reset modules, and init's abort check is an instanceof.
const { offerInitBackfill } = await import("../../src/cli/init-backfill.js");
const { unexaminedEventCount } = await import("../../src/db/extract-watermarks.js");
const { measureHistoricSelection } = await import("../../src/intelligence/historic-selection.js");

describe("B1-4 a non-zero exit that printed a usage envelope", () => {
  it("keeps the envelope's tokens (507 per spawn) in the recorded usage", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const counter = path.join(scratch, "b14-spawns");
    const envelope = {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "Alex's request failed",
      usage: { input_tokens: 500, output_tokens: 7 },
    };
    const failing = countingClaude(
      "b14",
      counter,
      `process.stdin.resume();\nprocess.stdin.on("end", () => { process.stdout.write(${JSON.stringify(JSON.stringify(envelope))} + "\\n", () => process.exit(1)); });\n`,
    );
    const provider = createCliProvider({ command: failing, timeoutMs: 30_000 });
    await provider.extractFactsFromEvents([EVENT], []);
    const usage = provider.takeUsage?.();
    const n = spawns(counter);
    // Precondition: the model was reached and the attempt recorded.
    expect(n).toBeGreaterThan(0);
    expect(usage?.calls ?? 0, JSON.stringify(usage)).toBe(n);
    const view = budgetView(usage);
    expect(view.used, JSON.stringify(usage)).toBe(507 * n);
    expect(view.unmetered, JSON.stringify(usage)).toBe(false);
  });
});

/**
 * Init's historic offer over the in-memory store (6 lines, one per conversation),
 * the person answering `choice`, stopped (Ctrl+C) while the second CLI call is in
 * flight. Returns everything init wrote.
 */
async function interruptedInit(name: string, choice: string): Promise<string> {
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (let c = 0; c < 6; c++) {
    await insertEvent(db, {
      client_session_id: `conv-alex-${c + 1}`,
      event_type: "message",
      role: "user",
      content: `${c + 1} The user prefers oat milk at Acme`,
      occurred_at: new Date(Date.UTC(2026, 0, c + 1)).toISOString(),
    });
  }
  // The first call answers; the second hangs until the person stops.
  const first = path.join(scratch, `${name}-first`);
  const second = path.join(scratch, `${name}-second`);
  const answerOnce = fakeClaude(
    name,
    `const fs = require("fs");\n` +
      `if (fs.existsSync(${JSON.stringify(first)})) { fs.writeFileSync(${JSON.stringify(second)}, "1"); setInterval(() => {}, 1000); }\n` +
      `else { fs.writeFileSync(${JSON.stringify(first)}, "1"); ${ANSWERING} }\n`,
  );
  const provider = createCliProvider({ command: answerOnce, timeoutMs: 60_000 });
  const config = {
    extraction: { enabled: true, batch_size: 1 } as never,
    intelligence: { provider: "cli", api_key: null, token_budget: { cli: { week: "10M" } } },
  } as never;
  const dataDir = initDataDir(name);
  const stop = new AbortController();
  const writes: string[] = [];
  const answers = ["", choice];
  const io = {
    isTTY: true,
    async question() {
      if (answers.length === 0) throw new Error("unexpected question");
      return answers.shift()!;
    },
    write(text: string) {
      writes.push(text);
    },
  };
  let committedFirst = -1;
  const watch = (async () => {
    const deadline = Date.now() + 30_000;
    while (!existsSync(second) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    committedFirst = await unexaminedEventCount(db);
    stop.abort();
  })();
  await offerInitBackfill(io as never, dataDir, {
    providerIsHeuristic: false,
    abort: stop.signal,
    copy: async () => ({ events_inserted: 6 }),
    unextracted: () => unexaminedEventCount(db),
    selection: (_dir, sel) => measureHistoricSelection(db, sel),
    consolidate: (_dir, opts) =>
      consolidate(db, provider as never, config, null, { copy: false, extract: true, integrate: true }, {
        extractLimit: opts.extractLimit,
        extractSince: opts.extractSince,
        progressTotal: opts.progressTotal,
        abort: opts.abort,
      } as never) as never,
  });
  await watch;
  const text = writes.join("\n");
  // Precondition: the second call was in flight, and only the first line was examined.
  expect(existsSync(second), text).toBe(true);
  expect(committedFirst, text).toBe(5);
  expect(text, text).toMatch(/Stopped/);
  return text;
}

const initDataDir = (name: string) => path.join(scratch, `store-${name}`);

describe("B2-3 an interrupted scoped ('oldest 3') init", () => {
  it("prints no consolidate command, and says the choice was not finished", async () => {
    const text = await interruptedInit("b23", "3");
    const dataDir = initDataDir("b23");
    // Design v4: a scoped init cannot be resumed truthfully by a printed command (the scope is not durable).
    expect(continueCommands(text, dataDir), text).toEqual([]);
    expect(text, text).not.toMatch(/Continue:[^\n]*consolidate/);
    expect(text, text).toMatch(/choice|chose|selection|selected|oldest/i);
    expect(text, text).toMatch(/\b(not|n't)\b[^\n.]*\b(finish|complet)|unfinished|incomplete/i);
  }, 60_000);
});

describe("(v) an interrupted 'all history' init", () => {
  it("prints `consolidate --all` on this store, with no step flags and no limit", async () => {
    const text = await interruptedInit("all-hist", "all");
    const cmds = continueCommands(text, initDataDir("all-hist"));
    expect(cmds.length, text).toBeGreaterThan(0);
    for (const c of cmds) {
      expect(c, c).toMatch(/^consolidate --all(\s|$)/);
      expect(c, c).not.toMatch(/(-l|--limit)\b/);
      expect(c, c).not.toMatch(/(^|\s)(-e|--extract|-i|--integrate|-c|--copy)(\s|$)/);
    }
  }, 60_000);
});

describe("(iv) init where extract ran locally and integrate's CLI is over its cap", () => {
  it("init's output says integrate did not run because of the token budget", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seedLine();
    await seedCliRun({ tokens: 100 });
    // As (a): extract on the local host, integrate's reconcile/supersede on the CLI at its cap.
    const config = {
      extraction: { enabled: true } as never,
      intelligence: { provider: "cli", api_key: null, http: { model: "qwen2.5:7b" }, token_budget: { cli: { week: "100" } } },
    } as never;
    const writes: string[] = [];
    const answers = ["", "all"];
    const io = {
      isTTY: true,
      async question() {
        if (answers.length === 0) throw new Error("unexpected question");
        return answers.shift()!;
      },
      write(text: string) {
        writes.push(text);
      },
    };
    let ran: { factsIn?: number; factsIntegrated?: number } = {};
    await offerInitBackfill(io as never, initDataDir("iv"), {
      providerIsHeuristic: false,
      copy: async () => ({ events_inserted: 1 }),
      unextracted: () => unexaminedEventCount(db),
      selection: (_dir, sel) => measureHistoricSelection(db, sel),
      consolidate: async (_dir, opts) => {
        const result = await consolidate(db, localExtract() as never, config, null, { copy: false, extract: true, integrate: true }, {
          extractLimit: opts.extractLimit,
          progressTotal: opts.progressTotal,
        } as never);
        ran = result as never;
        return result as never;
      },
    });
    const text = writes.join("\n");
    // Precondition: extract ran and integrate did not.
    expect(ran.factsIn ?? 0, text).toBeGreaterThan(0);
    expect(ran.factsIntegrated, text).toBe(0);
    const line = text.split(/\r?\n/).find((l) => /integrat/i.test(l) && /budget|cap/i.test(l) && /\b(not|n't)\b|refused|skipped/i.test(l));
    expect(line, `init wrote:\n${text}`).toBeDefined();
  });
});

describe.skipIf(!runnable)("budget bypass: a CLI over its week cap is not called for the entities stage", () => {
  it("extract on the capped CLI, reconcile/supersede/summarise on the heuristic: integrate is refused and named, and no billed CLI call is spawned", async () => {
    const dir = path.join(scratch, "store-entities");
    const log = path.join(scratch, "entities-spawns");
    // Logs each spawn's stage (from its --json-schema) and fails.
    const logging = fakeClaude(
      "entities-log",
      `const fs = require("fs");\nconst a = process.argv.slice(2);\nconst s = a[a.indexOf("--json-schema") + 1] || "";\n` +
        `const stage = /"required":\\["id","entities"\\]/.test(s) ? "entities" : /"facts"/.test(s) ? "extract-or-other" : "other";\n` +
        `fs.appendFileSync(${JSON.stringify(log)}, stage + " " + a.slice(a.indexOf("--model"), a.indexOf("--model") + 2).join(" ") + "\\n");\n` +
        FAILING,
    );
    await cappedCliStore(
      dir,
      3,
      logging,
      {
        cli: { command: logging, model: "haiku", integrate_model: "sonnet" },
        stages: {
          extract: { provider: "cli" },
          reconcile: { provider: "heuristic" },
          supersede: { provider: "heuristic" },
          summarise: { provider: "heuristic" },
        },
        token_budget: { cli: { week: "100" } },
      },
      async (s) => {
        await seedCliTokens(s, 200);
        const session = await createSession(s, { source_tool: "test-client", project: "app" });
        // A captured fact: no entities yet, so integrate asks for them.
        await insertSessionFact(s, {
          session_id: session.id,
          content: "Alex prefers oat milk at Acme",
          domain_hint: "preferences",
        });
      },
    );
    const r = runCli(["consolidate", "--data", dir], scratch);
    const out = `${r.stderr}\n${r.stdout}`;
    // No billed CLI call after the gate refused the CLI (the bypass spawned entities calls here).
    const spawned = existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter(Boolean) : [];
    expect(spawned, `billed CLI spawns after the gate refused the CLI:\n${spawned.join("\n")}\n${out}`).toEqual([]);
    // Integrate needs the refused CLI for entities, so the budget refuses it too: nothing integrated, every line unexamined.
    const store = openDatabase(path.join(dir, "memory.db"));
    try {
      expect((await listUnexaminedEventRows(store)).length, out).toBe(3);
      const facts = ((await store.prepare("SELECT COUNT(*) AS n FROM facts").get()) as { n: number }).n;
      expect(facts, out).toBe(0);
    } finally {
      await closeDatabase(store);
    }
    // The summary says integrate did not run because of the budget.
    const line = out.split(/\r?\n/).find((l) => /integrat/i.test(l) && /budget|cap/i.test(l));
    expect(line, out).toBeDefined();
  }, 60_000);
});

// ---------------------------------------------------------------------------
// challenge-4 findings, design v5: after-run lines have one owner (init and
// consolidate -i), the consolidate tool's skip guidance, the double refusal,
// and a sampling call that never left the process.
// ---------------------------------------------------------------------------

/** An init io that answers `answers` in order; `onAsk` may throw instead (Ctrl+C at a prompt). */
function scriptedIo(answers: string[], writes: string[], onAsk?: (prompt: string, n: number) => void) {
  let n = 0;
  return {
    isTTY: true,
    async question(prompt: string) {
      onAsk?.(prompt, n++);
      if (answers.length === 0) throw new Error(`unexpected question: ${prompt}`);
      return answers.shift()!;
    },
    write(text: string) {
      writes.push(text);
    },
  };
}

/** Wire offerInitBackfill to consolidate over the in-memory store; `ran` receives the result. */
function initDeps(provider: unknown, config: unknown, ran: { result?: Record<string, unknown> }, abort?: AbortSignal) {
  return {
    providerIsHeuristic: false,
    abort,
    copy: async () => ({ events_inserted: 1 }),
    unextracted: () => unexaminedEventCount(db),
    selection: (_dir: string, sel: never) => measureHistoricSelection(db, sel),
    consolidate: async (_dir: string, opts: { extractLimit: number | null; extractSince?: Date; progressTotal?: number; abort?: AbortSignal }) => {
      const result = await consolidate(db, provider as never, config as never, null, { copy: false, extract: true, integrate: true }, {
        extractLimit: opts.extractLimit,
        extractSince: opts.extractSince,
        progressTotal: opts.progressTotal,
        abort: opts.abort,
      } as never);
      ran.result = result as never;
      return result as never;
    },
  };
}

describe("v5 a scoped (7d) init where a chunk failed after part of its conversation was kept", () => {
  it("prints no command with --all, and says the choice was not finished", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // One conversation, three recent lines, read one chunk at a time.
    for (let i = 0; i < 3; i++) {
      await insertEvent(db, {
        client_session_id: "conv-alex",
        event_type: "message",
        role: "user",
        content: `${i + 1} The user prefers oat milk at Acme`,
        occurred_at: new Date(Date.now() - (3 - i) * 60 * 60 * 1000).toISOString(),
      });
    }
    // The first chunk answers; every later call fails.
    const first = path.join(scratch, "v5-scoped-first");
    const answerThenFail = fakeClaude(
      "v5-scoped",
      `const fs = require("fs");\n` +
        `if (fs.existsSync(${JSON.stringify(first)})) { ${FAILING} }\n` +
        `else { fs.writeFileSync(${JSON.stringify(first)}, "1"); ${ANSWERING} }\n`,
    );
    const provider = createCliProvider({ command: answerThenFail, timeoutMs: 30_000 });
    const config = {
      extraction: { enabled: true, batch_size: 1, max_content_length: 64 } as never,
      intelligence: { provider: "cli", api_key: null, token_budget: { cli: { week: "10M" } } },
    };
    const writes: string[] = [];
    const ran: { result?: Record<string, unknown> } = {};
    const dataDir = initDataDir("v5-scoped");
    await offerInitBackfill(scriptedIo(["", "7d"], writes) as never, dataDir, initDeps(provider, config, ran) as never);
    const text = writes.join("\n");
    // Precondition: the chunk failed after part was kept.
    expect(ran.result?.extractPaused, `${text}\n${JSON.stringify(ran.result)}`).toBeDefined();
    expect((ran.result?.extractPaused as { kept: number }).kept, text).toBeGreaterThan(0);
    for (const c of continueCommands(text, dataDir)) expect(c, text).not.toMatch(/--all/);
    expect(text, text).not.toMatch(/--all/);
    expect(text, text).toMatch(/\b(not|n't)\b[^\n.]*\b(finish|complet)|unfinished|incomplete/i);
  }, 60_000);
});

describe("v5 Ctrl+C at init's confirm prompt (choice 600 over 2000 lines)", () => {
  it("prints no Continue line: the run never started", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 2000; i++) {
      await insertEvent(db, {
        client_session_id: `conv-alex-${(i % 20) + 1}`,
        event_type: "message",
        role: "user",
        content: `${i + 1} The user prefers oat milk at Acme`,
      });
    }
    const counter = path.join(scratch, "v5-confirm-spawns");
    const provider = createCliProvider({ command: countingClaude("v5-confirm", counter, FAILING), timeoutMs: 30_000 });
    const config = {
      extraction: { enabled: true } as never,
      intelligence: { provider: "cli", api_key: null, token_budget: { cli: { week: "10M" } } },
    };
    const stop = new AbortController();
    const writes: string[] = [];
    const prompts: string[] = [];
    const ran: { result?: Record<string, unknown> } = {};
    const io = scriptedIo(["", "600"], writes, (prompt, n) => {
      prompts.push(prompt);
      if (n === 2) {
        // The third question is the confirm prompt: the person presses Ctrl+C.
        stop.abort();
        const e = new Error("The operation was aborted");
        e.name = "AbortError";
        throw e;
      }
    });
    await offerInitBackfill(io as never, initDataDir("v5-confirm"), initDeps(provider, config, ran, stop.signal) as never);
    const text = writes.join("\n");
    // Precondition: the third question was the confirm prompt, and nothing ran.
    expect(prompts.length, prompts.join("\n---\n")).toBe(3);
    expect(prompts[2], prompts[2]).toMatch(/600/);
    expect(ran.result, text).toBeUndefined();
    expect(spawns(counter)).toBe(0);
    expect(text, text).not.toMatch(/Continue:/);
  }, 120_000);
});

describe("v5 an 'all history' init stopped mid-run by the token budget", () => {
  it("says the budget stopped it, names the date, and prints no consolidate command", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let c = 0; c < 4; c++) {
      await insertEvent(db, {
        client_session_id: `conv-alex-${c + 1}`,
        event_type: "message",
        role: "user",
        content: `${c + 1} The user prefers oat milk at Acme`,
      });
    }
    // Every call answers and reports 12 tokens (10 in, 2 out); the week cap is 12.
    const provider = createCliProvider({ command: fakeClaude("v5-cap", ANSWERING), timeoutMs: 30_000 });
    const config = {
      extraction: { enabled: true, batch_size: 1 } as never,
      intelligence: { provider: "cli", api_key: null, token_budget: { cli: { week: "12" } } },
    };
    const writes: string[] = [];
    const ran: { result?: Record<string, unknown> } = {};
    const dataDir = initDataDir("v5-cap");
    await offerInitBackfill(scriptedIo(["", "all"], writes) as never, dataDir, initDeps(provider, config, ran) as never);
    const text = writes.join("\n");
    // Precondition: the budget stopped the run part-way, with a reset date.
    const stopInfo = ran.result?.budgetStop as { stopped?: boolean; resetsAt?: string | null } | undefined;
    expect(stopInfo?.stopped, `${text}\n${JSON.stringify(ran.result)}`).toBe(true);
    expect(stopInfo!.resetsAt, JSON.stringify(stopInfo)).toBeTruthy();
    expect((ran.result?.eventsRemaining as number) ?? 0, text).toBeGreaterThan(0);
    const when = formatResetAt(stopInfo!.resetsAt!);
    const line = text.split(/\r?\n/).find((l) => /budget|cap/i.test(l) && l.includes(when));
    expect(line, `init wrote:\n${text}\nexpected a budget line naming ${when}`).toBeDefined();
    expect(text, text).not.toMatch(/takes the lot/);
    expect(continueCommands(text, dataDir), text).toEqual([]);
  }, 60_000);
});

describe.skipIf(!serverRunnable)("v5 the MCP consolidate tool description", () => {
  it("says budget-skipped steps are refused again until resets_at and the other steps still run, with no CLI command", async () => {
    const root = path.join(scratch, "v5-mcp");
    const init = runCli(["init", root, "--yes"], scratch);
    expect(init.status, init.stderr).toBe(0);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(withoutStoreEnv())) if (v !== undefined) env[k] = v;
    Object.assign(env, { HOME: scratch, USERPROFILE: scratch, FACTHOUSE_DATA: root, FACTHOUSE_PROVIDER: "heuristic" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "ignore" });
    const client = new Client({ name: "desc-audit", version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);
    try {
      const tools = (await client.listTools()).tools;
      const tool = tools.find((t) => t.name === "consolidate");
      expect(tool, tools.map((t) => t.name).join(", ")).toBeDefined();
      const d = tool!.description ?? "";
      expect(d, d).toMatch(/steps_skipped/);
      expect(d, d).toMatch(/refused again[^.]*resets_at|until resets_at/i);
      expect(d, d).toMatch(/other steps[^.]*(still )?run|still runs? the other steps/i);
      expect(d, d).not.toMatch(/facthouse /i);
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe("v5 a CLI both unmetered and over its week cap", () => {
  it("the refusal names both causes and gives the later date (the cap's), not the uncounted call's", async () => {
    const now = Date.now();
    const uncountedAt = now - 6 * DAY;
    const overAt = now - 1 * DAY;
    await seedCliRun({ unmetered: true, createdAt: new Date(uncountedAt).toISOString() });
    await seedCliRun({ tokens: 20_000_000, createdAt: new Date(overAt).toISOString() });
    await seedLine();
    const result = await cappedRun("extract");
    // Precondition: the budget refused the run.
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    const text = formatConsolidate(result, STORE);
    // Cause 1: an uncounted call. Cause 2: the window is over its 10M cap.
    expect(text, text).toMatch(/token count|without reporting tokens|unmetered|uncounted/i);
    expect(text, text).toMatch(/\b10M\b/);
    const later = [overAt + WEEK - 60_000, overAt + WEEK + 60_000].map((t) => formatResetAt(new Date(t).toISOString(), new Date(now)));
    expect(later.some((d) => text.includes(d)), `${text}\nexpected the later date ${later.join(" or ")}`).toBe(true);
    const sooner = formatResetAt(new Date(uncountedAt + WEEK).toISOString(), new Date(now));
    expect(text, `${text}\nmust not give the uncounted call's date ${sooner}`).not.toContain(sooner);
  });
});

describe("v5 a sampling call that never left the process", () => {
  it("'Not connected' (no transport) records no call, so a sampling cap is not made unmetered", async () => {
    const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
    const { createSamplingProvider } = await import("../../src/intelligence/sampling.js");
    const server = new Server({ name: "probe", version: "0.0.0" }, { capabilities: {} });
    // The client advertised sampling, but the transport is gone.
    (server as unknown as { _clientCapabilities: unknown })._clientCapabilities = { sampling: {} };
    const errors: string[] = [];
    const real = server.createMessage.bind(server);
    vi.spyOn(server, "createMessage").mockImplementation(async (...args: Parameters<typeof real>) => {
      try {
        return await real(...args);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        throw err;
      }
    });
    const provider = createSamplingProvider(server as never, createHeuristicProvider(PERSONAL_VOCABULARY));
    await provider.extractFactsFromEvents([EVENT], []);
    // Precondition: the SDK refused before a request left.
    expect(errors.join("\n")).toMatch(/Not connected/);
    const usage = provider.takeUsage?.();
    expect(usage?.calls ?? 0, JSON.stringify(usage)).toBe(0);
    const run = {
      id: "probe",
      kind: "consolidate",
      consolidation_id: null,
      created_at: new Date().toISOString(),
      usage: usage ?? { calls: 0, elapsed_ms: 0, stages: {} },
      trigger: "mcp",
    } as StoredIntelligenceRun;
    const report = evaluateTokenBudget([run], { sampling: { week: 10_000_000 } });
    expect(report.providers.sampling?.unmetered ?? false, JSON.stringify(report.providers)).toBe(false);
  });
});
