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
 *   (f) failed CLI attempts are recorded as billed calls with no tokens
 *       (marking the provider unmetered); an is-error envelope's usage is
 *       dropped; the unmetered refusal of an integrate run names extract.
 *   (g) the continue command after a stop or a pause drops the step flags.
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
const { evaluateTokenBudget, bindTokenBudget } = await import("../../src/intelligence/token-budget.js");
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

  it("an aborted attempt is not recorded as a billed call that makes the CLI unmetered", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const hang = fakeClaude("hang", "setInterval(() => {}, 1000);\n");
    const stop = new AbortController();
    const provider = createCliProvider({ command: hang, timeoutMs: 60_000 });
    const call = provider.extractFactsFromEvents([EVENT], [], null, [], { abort: stop.signal } as never);
    setTimeout(() => stop.abort(), 200);
    await expect(call).rejects.toBeInstanceOf(ConsolidateAbortError);
    const view = budgetView(provider.takeUsage?.());
    expect(view.unmetered).toBe(false);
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
  async function stoppedRun(flags: string[]): Promise<string> {
    const dir = path.join(scratch, `stop-${flags.join("")}`);
    const marker = path.join(scratch, `started-${flags.join("")}`);
    const hang = fakeClaude(
      `hang-${flags.join("")}`,
      // The first call hangs until Ctrl+C. A later spawn fails at once, so a run that ignored the stop cannot hang the suite.
      `const fs = require("fs");\nif (fs.existsSync(${JSON.stringify(marker)})) process.exit(3);\n` +
        `fs.writeFileSync(${JSON.stringify(marker)}, "1");\nsetInterval(() => {}, 1000);\n`,
    );
    await cliStoreInProcess(dir, 3, hang);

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

  async function cliStoreInProcess(dir: string, n: number, command: string[]): Promise<void> {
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
});

// ---------------------------------------------------------------------------
// challenge-1 findings (A1-1, A1-2, A1-3, A2-1, A2-2)
// ---------------------------------------------------------------------------

const { listUnexaminedEventRows } = await import("../../src/db/extract-watermarks.js");
const { lineTimeMs } = await import("../../src/intelligence/line-time.js");
const { formatResetAt } = await import("../../src/intelligence/token-budget.js");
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

describe.skipIf(!serverRunnable)("A2-1 server: session_start with extract refused by the budget and integrate run", () => {
  it("does not print 'still waiting … after this run's cap' when extract never ran", async () => {
    const dir = path.join(scratch, "store-a21-server");
    await cappedCliStore(
      dir,
      3,
      fakeClaude("a21-server", FAILING),
      {
        // Extract on the capped CLI; integrate's stages on the local heuristic, never billed.
        cli: { command: fakeClaude("a21-server-cmd", FAILING), model: "haiku", integrate_model: "sonnet" },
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
    try {
      // Wait for the session_start run's integrate to land the pending fact.
      const store = openDatabase(path.join(dir, "memory.db"));
      let integrated = 0;
      const deadline = Date.now() + 30_000;
      try {
        while (Date.now() < deadline) {
          integrated = ((await store.prepare("SELECT COUNT(*) AS n FROM facts").get()) as { n: number }).n;
          if (integrated > 0) break;
          await new Promise((r) => setTimeout(r, 200));
        }
        // Precondition: integrate ran and extract did not.
        expect(integrated, stderr).toBeGreaterThan(0);
        expect((await listUnexaminedEventRows(store)).length, stderr).toBe(3);
      } finally {
        await closeDatabase(store);
      }
      // The run's result handler prints right after the run.
      await new Promise((r) => setTimeout(r, 1500));
      expect(stderr, stderr).not.toMatch(/still waiting/);
    } finally {
      await client.close();
    }
  }, 60_000);
});


describe("A2-2 an interrupted 7-day historic extract keeps the person's skip", () => {
  /**
   * Extract every line with a 7-day window (init's `7d`: extractLimit null,
   * extractSince now - 7 days), stop it the way Ctrl+C does while the first
   * model call is in flight, and return the lines older than the window that
   * are still unexamined (a later `--all` would extract them).
   */
  async function interrupted(conversations: Array<{ id: string; ages: Array<number | "2020"> }>, intelligence: Record<string, unknown>) {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const now = Date.now();
    let n = 0;
    for (const conv of conversations) {
      for (const age of conv.ages) {
        n += 1;
        await insertEvent(db, {
          client_session_id: conv.id,
          event_type: "message",
          role: "user",
          content: `${n} The user prefers oat milk at Acme`,
          occurred_at: age === "2020" ? new Date(Date.UTC(2020, 2, n)).toISOString() : new Date(now - age).toISOString(),
        });
      }
    }
    const marker = path.join(scratch, `a22-started-${conversations.length}`);
    const hang = fakeClaude(
      `a22-hang-${conversations.length}`,
      `const fs = require("fs");\nif (fs.existsSync(${JSON.stringify(marker)})) process.exit(3);\n` +
        `fs.writeFileSync(${JSON.stringify(marker)}, "1");\nsetInterval(() => {}, 1000);\n`,
    );
    const provider = createCliProvider({ command: hang, timeoutMs: 60_000 });
    const stop = new AbortController();
    const since = new Date(now - 7 * DAY);
    const run = consolidate(
      db,
      provider as never,
      {
        extraction: { enabled: true, batch_size: 1 } as never,
        intelligence: { provider: "cli", api_key: null, ...intelligence },
      } as never,
      null,
      { copy: false, extract: true, integrate: false },
      { extractLimit: null, extractSince: since, abort: stop.signal } as never,
    ).catch((e: unknown) => e);
    const deadline = Date.now() + 30_000;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    // Precondition: the first model call was in flight when the person stopped.
    expect(existsSync(marker)).toBe(true);
    stop.abort();
    expect(await run).toBeInstanceOf(ConsolidateAbortError);
    const old = (await listUnexaminedEventRows(db)).filter((e) => lineTimeMs(e) < since.getTime());
    // Precondition: the window really split the lines (recent ones exist and were not skipped).
    expect((await listUnexaminedEventRows(db)).some((e) => lineTimeMs(e) >= since.getTime())).toBe(true);
    return old.map((e) => e.sequence);
  }

  it("capped run (one conversation at a time): a recent conversation, then one of three 2020 lines", async () => {
    const old = await interrupted(
      [
        { id: "conv-alex-recent", ages: [DAY] },
        { id: "conv-alex-2020", ages: ["2020", "2020", "2020"] },
      ],
      { token_budget: { cli: { week: "10M" } } },
    );
    expect(old, "lines older than the window still unexamined").toEqual([]);
  }, 60_000);

  it("uncapped run: the conversation in flight began before the window", async () => {
    const old = await interrupted(
      [{ id: "conv-alex-long", ages: ["2020", "2020", "2020", DAY] }],
      {},
    );
    expect(old, "lines older than the window still unexamined").toEqual([]);
  }, 60_000);
});

describe.skipIf(!runnable)("A1-1 a provider that always fails is bounded", () => {
  const cap = { token_budget: { cli: { week: "10M" } } };

  it("one capped CLI extract run over 6 conversations spawns at most 3 times", async () => {
    const dir = path.join(scratch, "store-a11");
    const counter = path.join(scratch, "a11-spawns");
    await cappedCliStore(dir, 6, countingClaude("a11", counter, FAILING), cap);
    const r = runCli(["consolidate", "-e", "--data", dir], scratch);
    const n = spawns(counter);
    // Precondition: the run reached the model.
    expect(n, `${r.stderr}\n${r.stdout}`).toBeGreaterThan(0);
    expect(n, `spawned ${n} times\n${r.stderr}`).toBeLessThanOrEqual(3);
  }, 60_000);

  it("failed calls do not block the next runs; past 10 in the window the provider is refused with the count and a date", async () => {
    const dir = path.join(scratch, "store-a11-tolerance");
    const counter = path.join(scratch, "a11-tolerance-spawns");
    await cappedCliStore(dir, 6, countingClaude("a11t", counter, FAILING), cap);
    const perRun: number[] = [];
    let refused: { text: string; before: number } | null = null;
    for (let i = 0; i < 8 && !refused; i++) {
      const before = spawns(counter);
      const r = runCli(["consolidate", "-e", "--data", dir], scratch);
      const ran = spawns(counter) - before;
      perRun.push(ran);
      if (ran === 0) refused = { text: r.stderr + r.stdout, before };
    }
    // ≤ 3 unanswered calls a run: the first four runs stay under the tolerance of 10 and must run.
    expect(perRun.slice(0, 4).every((n) => n > 0), `spawns per run: ${perRun.join(", ")}`).toBe(true);
    expect(refused, `spawns per run: ${perRun.join(", ")}`).not.toBeNull();
    expect(refused!.before, `spawns per run: ${perRun.join(", ")}`).toBeGreaterThan(10);
    // The refusal names how many unanswered calls sit in the window and when the excess ages out.
    expect(refused!.text, refused!.text).toContain(String(refused!.before));
    const ages = [formatResetAt(new Date(Date.now() + WEEK).toISOString()), formatResetAt(new Date(Date.now() + WEEK - DAY).toISOString())];
    expect(ages.some((d) => refused!.text.includes(d)), `${refused!.text}\nexpected one of ${ages.join(" / ")}`).toBe(true);
  }, 180_000);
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

describe("A1-3 an is-error answer without usage", () => {
  it("does not leave the capped CLI reported unmetered", async () => {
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
    const view = budgetView(usage);
    expect(view.unmetered, JSON.stringify(usage)).toBe(false);
  });
});
