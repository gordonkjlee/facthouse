/**
 * Run honesty: what a consolidate run tells the person about itself.
 *
 * Each test asserts the correct behaviour on the surface the person reads
 * (the consolidate summary card, the stats budget report, the wrapped run
 * lines, the recorded usage the budget reads, the consolidate tool
 * description). Written to fail before the fix.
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
 *   Gate coverage: with the CLI refused, integrate still runs and spawns a
 *       billed CLI call for the entities stage (extract's route).
 *
 * What a person is told after a run (continue commands, "still waiting",
 * init's lines) is after-run.test.ts.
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
import { ownedByOneRun } from "../helpers/run-meter.js";
import { StdioServers } from "../helpers/stdio-servers.js";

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
const { afterRunLines } = await import("../../src/cli/after-run.js");
const { ALL_STEPS } = await import("../../src/intelligence/steps.js");

/**
 * What `facthouse consolidate` prints after a run: the after-run lines
 * (stderr), then the card (stdout). The card keeps counts only; refusals,
 * dates and next steps are the after-run lines.
 */
function printedSummary(result: Parameters<typeof formatConsolidate>[0]): string {
  const lines = afterRunLines(result, { steps: { ...ALL_STEPS }, extractLimit: undefined, choice: "run" }, STORE);
  return [...lines.map((l) => l.text), formatConsolidate(result, STORE)].join("\n");
}

const STORE = "C:/dev/app/.facthouse";
const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;

let db: Db;
let scratch: string;
const servers = new StdioServers();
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
  await servers.closeAll();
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

    const text = printedSummary(result);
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
    const provider = ownedByOneRun(createCliProvider({ command: [path.join(scratch, "no-such-claude.exe")] }));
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
    const provider = ownedByOneRun(createCliProvider({ command: hang, timeoutMs: 60_000 }));
    const call = provider.extractFactsFromEvents([EVENT], [], null, [], { abort: stop.signal } as never);
    await waitFor(started);
    stop.abort();
    await expect(call).rejects.toBeInstanceOf(ConsolidateAbortError);
    const recordedAt = await recordUsage(provider.takeUsage?.());
    await seedLine();
    const result = await cappedRun("extract");
    // Fail-closed (owner decision): the uncounted call keeps the CLI refused.
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    expectHonestRefusal(printedSummary(result), "extract", recordedAt);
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
    const provider = ownedByOneRun(createCliProvider({ command: isError, timeoutMs: 30_000 }));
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
    const provider = ownedByOneRun(createCliProvider({ command: mixed, timeoutMs: 30_000 }));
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
      const provider = ownedByOneRun(createCliProvider({ timeoutMs: 30_000 }));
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
    const provider = ownedByOneRun(createCliProvider({ command: fakeClaude("silent", startedThenHang(started)), timeoutMs: 2_000 }));
    // The idle window also runs while the fake's Node starts: on a loaded
    // machine a spawn can be killed before it opens a session, and is rightly
    // not recorded. So call until a spawn has opened one, by either side's
    // account (its marker, or a recorded call), at most five calls of two
    // spawns each: only ten starved spawns in a row leave nothing to judge.
    const recorded = () => provider.peekUsage?.()?.calls ?? 0;
    for (let call = 0; call < 5 && !existsSync(started) && recorded() === 0; call++) {
      await provider.extractFactsFromEvents([EVENT], []);
    }
    const usage = provider.takeUsage?.();
    // Precondition: a session was opened, and recorded as a call.
    expect(usage?.calls ?? 0, JSON.stringify(usage)).toBeGreaterThan(0);
    expect(budgetView(usage).unmetered, JSON.stringify(usage)).toBe(true);
  }, 60_000);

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
    const text = printedSummary(result);
    expect(text, text).toMatch(/integrat/i);
    expect(text, text).not.toMatch(/\bextract (ran|is skipped|is at)\b|Further \w+ extract/i);
  });
});

// ---------------------------------------------------------------------------
// Running the built CLI and server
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

const FAILING = "process.stdin.resume();\nprocess.stdin.on('end', () => { process.stderr.write('boom'); process.exit(3); });\n";
const ANSWERING =
  "process.stdin.resume();\nprocess.stdin.on('end', () => { process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '', " +
  "usage: { input_tokens: 10, output_tokens: 2 }, structured_output: { facts: [{ content: 'The user prefers oat milk at Acme', domain: 'preferences', confidence: 0.9, entities: [] }], confidence: 0.9 } }) + '\\n'); });\n";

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

// ---------------------------------------------------------------------------
// Budget reset agreement, rate-limit and non-zero-exit usage, the entities
// bypass, the consolidate tool description, the double refusal
// ---------------------------------------------------------------------------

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
    const provider = ownedByOneRun(createCliProvider({ command: limited, timeoutMs: 30_000 }));
    await provider.extractFactsFromEvents([EVENT], []);
    const usage = provider.takeUsage?.();
    // Precondition: the call was made and recorded.
    expect(usage?.calls ?? 0, JSON.stringify(usage)).toBeGreaterThan(0);
    const recordedAt = await recordUsage(usage);
    await seedPendingFact();
    const result = await cappedRun("integrate");
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    expectHonestRefusal(printedSummary(result), "integrate", recordedAt);
    // The budget report agrees: the CLI is refused until a date.
    bindTokenBudget(db, { cli: { week: 10_000_000 } });
    const cli = (await getStats(db)).token_budget!.providers.cli!;
    expect(cli.unmetered, JSON.stringify(cli)).toBe(true);
  });
});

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
    const provider = ownedByOneRun(createCliProvider({ command: failing, timeoutMs: 30_000 }));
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

describe.skipIf(!serverRunnable)("v5 the MCP consolidate tool description", () => {
  it("says budget-skipped steps are refused again until resets_at, other steps run only if the budget does not refuse them too, with no CLI command", async () => {
    const root = path.join(scratch, "v5-mcp");
    const init = runCli(["init", root, "--yes"], scratch);
    expect(init.status, init.stderr).toBe(0);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(withoutStoreEnv())) if (v !== undefined) env[k] = v;
    Object.assign(env, { HOME: scratch, USERPROFILE: scratch, FACTHOUSE_DATA: root, FACTHOUSE_PROVIDER: "heuristic" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "ignore" });
    const client = new Client({ name: "desc-audit", version: "1.0.0" }, { capabilities: {} });
    await servers.connect(client, transport);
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
    const text = printedSummary(result);
    // Cause 1: an uncounted call. Cause 2: the window is over its 10M cap.
    expect(text, text).toMatch(/token count|without reporting tokens|unmetered|uncounted/i);
    expect(text, text).toMatch(/\b10M\b/);
    const later = [overAt + WEEK - 60_000, overAt + WEEK + 60_000].map((t) => formatResetAt(new Date(t).toISOString(), new Date(now)));
    expect(later.some((d) => text.includes(d)), `${text}\nexpected the later date ${later.join(" or ")}`).toBe(true);
    const sooner = formatResetAt(new Date(uncountedAt + WEEK).toISOString(), new Date(now));
    expect(text, `${text}\nmust not give the uncounted call's date ${sooner}`).not.toContain(sooner);
  });
});

// ---------------------------------------------------------------------------
// Design v6.1: one governing window, a result line before a timeout, legacy
// uncounted rows, and the stats date for an unmetered provider
// ---------------------------------------------------------------------------

/** A capped-CLI extract run over the in-memory store with these caps. */
function extractRunWithCaps(caps: Record<string, string>) {
  return consolidate(
    db,
    localExtract() as never,
    {
      extraction: { enabled: true } as never,
      intelligence: { provider: "cli", api_key: null, token_budget: { cli: caps } },
    } as never,
    null,
    { copy: false, extract: true, integrate: false },
  );
}

/** A stored run whose CLI stage started a session but reported no tokens (new shape: `uncounted`). */
async function seedUncountedCliRun(createdAt: string): Promise<void> {
  await insertIntelligenceRun(db, {
    kind: "consolidate",
    usage: {
      calls: 1,
      elapsed_ms: 10,
      stages: { extract: { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 10, uncounted: 1 } },
    } as unknown as IntelligenceUsage,
    createdAt,
  });
}

function datesNear(at: number, now: number): string[] {
  return [at - 60_000, at, at + 60_000].map((t) => formatResetAt(new Date(t).toISOString(), new Date(now)));
}

describe("v6.1 the refusal names the governing window", () => {
  it("day 4M + week 10M, both over: names the week (the later reset) and the week's date, never 'daily' with it", async () => {
    const now = Date.now();
    const oldAt = now - 5 * DAY;
    await seedCliRun({ tokens: 30_000_000, createdAt: new Date(oldAt).toISOString() });
    await seedCliRun({ tokens: 5_000_000, createdAt: new Date(now - 2 * 60 * 60 * 1000).toISOString() });
    await seedLine();
    const result = await extractRunWithCaps({ day: "4M", week: "10M" });
    // Precondition: the budget refused the run.
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    const text = printedSummary(result);
    // The week clears once the 30M row leaves it (oldAt + 7 days); the day clears sooner.
    const weekDates = datesNear(oldAt + WEEK, now);
    expect(weekDates.some((d) => text.includes(d)), `${text}\nexpected the week's date ${weekDates.join(" or ")}`).toBe(true);
    expect(text, text).toMatch(/weekly|last 7 days/i);
    expect(text, text).toMatch(/\b10M\b/);
    expect(text, `${text}\nmust not pair the day cap with the week's date`).not.toMatch(/daily|last 24 hours|\b4M\b/i);
  });

  it("unmetered with hour + week caps: names the longest window (the week), not the hour", async () => {
    const now = Date.now();
    const recordedAt = now - 60_000;
    await seedUncountedCliRun(new Date(recordedAt).toISOString());
    await seedLine();
    const result = await extractRunWithCaps({ hour: "1M", week: "10M" });
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    const text = printedSummary(result);
    expect(text, text).toMatch(/last 7 days|weekly/i);
    expect(text, text).not.toMatch(/last hour|hourly/i);
    expectHonestRefusal(text, "extract", recordedAt);
  });
});

describe("v6.1 a result line, then silence until the idle timeout", () => {
  it("keeps the result line's usage (507 per spawn): not an uncounted call", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Two marks per fake: `spawned` at its first statement, `reached` once its
    // result line has been written to stdout. A spawn the idle timeout kills
    // before its first line (a slow Node start on a loaded machine) reached no
    // model and is not billed; one killed after writing but before its write
    // callback ran was read and is billed. So the billed calls lie between the
    // two counts under any interleaving: asserting equality with either one
    // flakes. (A spawn that never started being billed is pinned by the (f)
    // tests above; here every spawn normally starts.)
    const spawned = path.join(scratch, "result-then-hang-spawned");
    const reached = path.join(scratch, "result-then-hang-reached");
    const envelope = {
      type: "result",
      is_error: false,
      result: "",
      usage: { input_tokens: 500, output_tokens: 7 },
      structured_output: {
        facts: [{ content: "The user prefers oat milk at Acme", domain: "preferences", confidence: 0.9, entities: [] }],
        confidence: 0.9,
      },
    };
    const hang = countingClaude(
      "result-then-hang",
      spawned,
      `process.stdin.resume();\nprocess.stdin.on("end", () => {\n` +
        `  process.stdout.write(${JSON.stringify(SYSTEM_INIT)} + "\\n" + ${JSON.stringify(JSON.stringify(envelope))} + "\\n", () => {\n` +
        `    require("fs").appendFileSync(${JSON.stringify(reached)}, "x\\n");\n` +
        `  });\n` +
        `  setInterval(() => {}, 1000);\n});\n`,
    );
    const provider = ownedByOneRun(createCliProvider({ command: hang, timeoutMs: 2_000 }));
    // Until a spawn has reached the model, by either side's account (at most
    // five calls, two spawns each): only ten starved spawns in a row, about
    // 20 s with no fake running, leave nothing to judge.
    const billed = () => provider.peekUsage?.()?.calls ?? 0;
    for (let call = 0; call < 5 && spawns(reached) === 0 && billed() === 0; call++) {
      await provider.extractFactsFromEvents([EVENT], []);
    }
    const usage = provider.takeUsage?.();
    const calls = usage?.calls ?? 0;
    // Precondition: the model was reached.
    expect(calls, JSON.stringify(usage)).toBeGreaterThan(0);
    // Every spawn that wrote its result line is a call; no spawn that never started is.
    expect(calls, JSON.stringify(usage)).toBeGreaterThanOrEqual(spawns(reached));
    expect(calls, JSON.stringify(usage)).toBeLessThanOrEqual(spawns(spawned));
    // Each call kept its result line's usage.
    expect(usage?.input_tokens, JSON.stringify(usage)).toBe(500 * calls);
    expect(usage?.output_tokens, JSON.stringify(usage)).toBe(7 * calls);
    const view = budgetView(usage);
    expect(view.used, JSON.stringify(usage)).toBe(507 * calls);
    expect(view.unmetered, JSON.stringify(usage)).toBe(false);
  }, 60_000);
});

describe("v6.1 a legacy uncounted row (no `uncounted` key)", () => {
  it("the refusal says the call was recorded without a token count, not that Facthouse made a call that reported none", async () => {
    const recordedAt = Date.now() - 60_000;
    await insertIntelligenceRun(db, {
      kind: "consolidate",
      // A stored row as older engines wrote it: the stage has no tokens and no `uncounted` key.
      usage: { calls: 1, elapsed_ms: 10, stages: { extract: { provider: "cli", calls: 1 } } } as unknown as IntelligenceUsage,
      createdAt: new Date(recordedAt).toISOString(),
    });
    await seedLine();
    const result = await extractRunWithCaps({ week: "10M" });
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    const text = printedSummary(result);
    expect(text, text).toMatch(/recorded a billed \w+ call without a token count/i);
    expect(text, text).not.toMatch(/made a billed \w+ call that reported/i);
  });
});

describe.skipIf(!runnable)("v6.1 CLI stats for an unmetered provider", () => {
  it("shows the date the CLI is refused until, though the week cap has room", async () => {
    const dir = path.join(scratch, "store-stats-unmetered");
    const init = runCli(["init", dir, "--yes"], scratch);
    expect(init.status, init.stderr).toBe(0);
    const configPath = path.join(dir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    config.intelligence = { ...config.intelligence, provider: "cli", token_budget: { cli: { week: "10M" } } };
    writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
    const now = Date.now();
    const recordedAt = now - DAY;
    const store = openDatabase(path.join(dir, "memory.db"));
    try {
      await insertIntelligenceRun(store, {
        kind: "consolidate",
        usage: {
          calls: 1,
          elapsed_ms: 10,
          stages: { extract: { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 10, uncounted: 1 } },
        } as unknown as IntelligenceUsage,
        createdAt: new Date(recordedAt).toISOString(),
      });
    } finally {
      await closeDatabase(store);
    }
    const r = runCli(["stats", "--data", dir], scratch);
    const out = `${r.stdout}\n${r.stderr}`;
    expect(r.status, out).toBe(0);
    // Precondition: the week has room.
    expect(out, out).toMatch(/0 used · 10M remaining/);
    const dates = datesNear(recordedAt + WEEK, now);
    expect(
      dates.some((d) => new RegExp(`refused until ${d}`).test(out)),
      `${out}\nexpected "refused until ${dates.join(" or ")}"`,
    ).toBe(true);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Design v6.2: the governing window when the provider is also unmetered, the
// stats-html paused date, and an abort that settles before the child closes
// ---------------------------------------------------------------------------

const { renderSpendBoard } = await import("../../src/cli/stats-html.js");

/** The Cost hero card of the stats HTML up to its how-to (lead, cap meters, paused text). */
function costCard(html: string): string {
  const start = html.indexOf("<h2>Cost</h2>");
  expect(start, "no Cost card").toBeGreaterThan(-1);
  const end = html.indexOf('<p class="do">', start);
  return html.slice(start, end > start ? end : undefined);
}

describe("v6.2 G-1 unmetered and over one window, with room in a longer one", () => {
  it("day 4M + week 100M: the refusal names the day's figures (5M of 4M, the day), not the week's 100M", async () => {
    const now = Date.now();
    await seedUncountedCliRun(new Date(now - 60 * 60 * 1000).toISOString());
    await seedCliRun({ tokens: 5_000_000, createdAt: new Date(now - 2 * 60 * 60 * 1000).toISOString() });
    await seedLine();
    const result = await extractRunWithCaps({ day: "4M", week: "100M" });
    // Precondition: the budget refused the run.
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    const text = printedSummary(result);
    // The day is the window over its cap: its figures and its label govern.
    expect(text, text).toMatch(/\b5M of 4M\b/);
    expect(text, text).toMatch(/last 24 hours|daily/i);
    expect(text, text).not.toMatch(/of 100M/);
  });
});

describe("v6.2 G-2 stats-html reads the same breach as the stop line", () => {
  it("day 4M + week 10M, both over: the paused date is the week's (the breach), not the day's", async () => {
    const now = Date.now();
    const oldAt = now - 5 * DAY;
    const recentAt = now - 2 * 60 * 60 * 1000;
    await seedCliRun({ tokens: 30_000_000, createdAt: new Date(oldAt).toISOString() });
    await seedCliRun({ tokens: 5_000_000, createdAt: new Date(recentAt).toISOString() });
    bindTokenBudget(db, { cli: { day: 4_000_000, week: 10_000_000 } });
    const stats = await getStats(db);
    // Precondition: get_stats puts the week's clear date at oldAt + 7 days (the stop line's date).
    const week = stats.token_budget!.providers.cli!.windows.find((w) => w.scale === "week")!;
    expect(Math.abs(Date.parse(week.resets_at!) - (oldAt + WEEK)), JSON.stringify(week)).toBeLessThan(60_000);
    const card = costCard(renderSpendBoard(stats));
    const weekDates = datesNear(oldAt + WEEK, now);
    expect(weekDates.some((d) => card.includes(d)), `${card}\nexpected the week's date ${weekDates.join(" or ")}`).toBe(true);
    for (const d of datesNear(recentAt + DAY, now)) {
      expect(card, `${card}\nmust not give the day's date ${d}`).not.toContain(d);
    }
  });

  it("an unmetered-only CLI: the paused text gives the date it is refused until", async () => {
    const now = Date.now();
    const recordedAt = now - DAY;
    await seedUncountedCliRun(new Date(recordedAt).toISOString());
    bindTokenBudget(db, { cli: { week: 10_000_000 } });
    const stats = await getStats(db);
    // Precondition: the CLI is unmetered.
    expect(stats.token_budget!.providers.cli!.unmetered).toBe(true);
    const card = costCard(renderSpendBoard(stats));
    const dates = datesNear(recordedAt + WEEK, now);
    expect(dates.some((d) => card.includes(d)), `${card}\nexpected the date ${dates.join(" or ")}`).toBe(true);
  });
});

describe("v6.2 G-3 an abort settles only after the child closes", () => {
  it("a result line written before the abort, unread while the loop is busy, keeps its usage (507)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const initSeen = path.join(scratch, "g3-init");
    const go = path.join(scratch, "g3-go");
    const resultWritten = path.join(scratch, "g3-result");
    const envelope = {
      type: "result",
      is_error: false,
      result: "",
      usage: { input_tokens: 500, output_tokens: 7 },
      structured_output: {
        facts: [{ content: "The user prefers oat milk at Acme", domain: "preferences", confidence: 0.9, entities: [] }],
        confidence: 0.9,
      },
    };
    // Writes the init line, waits for `go`, writes the result line, touches `resultWritten`, then hangs.
    const child = fakeClaude(
      "g3",
      `const fs = require("fs");\n` +
        `process.stdout.write(${JSON.stringify(SYSTEM_INIT)} + "\\n", () => {\n` +
        `  fs.writeFileSync(${JSON.stringify(initSeen)}, "1");\n` +
        `  const t = setInterval(() => {\n` +
        `    if (!fs.existsSync(${JSON.stringify(go)})) return;\n` +
        `    clearInterval(t);\n` +
        `    process.stdout.write(${JSON.stringify(JSON.stringify(envelope))} + "\\n", () => {\n` +
        `      fs.writeFileSync(${JSON.stringify(resultWritten)}, "1");\n` +
        `      setInterval(() => {}, 1000);\n` +
        `    });\n` +
        `  }, 10);\n` +
        `});\n`,
    );
    const stop = new AbortController();
    const provider = ownedByOneRun(createCliProvider({ command: child, timeoutMs: 60_000 }));
    const call = provider.extractFactsFromEvents([EVENT], [], null, [], { abort: stop.signal } as never);
    // The loop runs while we wait, so the parent reads the init line: a session has started.
    await waitFor(initSeen);
    await new Promise((r) => setTimeout(r, 200));
    // From here the loop is blocked: the result line reaches the pipe but the parent cannot read it
    // before the abort fires (abort listeners run synchronously).
    writeFileSync(go, "1");
    const deadline = Date.now() + 20_000;
    while (!existsSync(resultWritten) && Date.now() < deadline) {
      /* busy-wait: no event-loop turn */
    }
    expect(existsSync(resultWritten), "the child never wrote its result line").toBe(true);
    stop.abort();
    await expect(call).rejects.toBeInstanceOf(ConsolidateAbortError);
    const usage = provider.takeUsage?.();
    const view = budgetView(usage);
    expect(view.used, JSON.stringify(usage)).toBe(507);
    expect(view.unmetered, JSON.stringify(usage)).toBe(false);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Design v6.3: the reset walk counts rows that also carry an uncounted stage;
// the refusing window governs the date over unmetered_until
// ---------------------------------------------------------------------------

const { breachForProvider } = await import("../../src/intelligence/token-budget.js");

describe("v6.3 H-1 a row with tokens and an uncounted stage", () => {
  it("week 10M, R1 (8M + uncounted, -6 d) and R2 (3M, -1 d): the refusal date is R1 + 7 d, and the gate is open a minute later", async () => {
    const now = Date.now();
    const r1At = now - 6 * DAY;
    const r2At = now - DAY;
    const r1: IntelligenceUsage = {
      calls: 2,
      elapsed_ms: 20,
      input_tokens: 8_000_000,
      output_tokens: 0,
      stages: {
        extract: { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 10, input_tokens: 8_000_000, output_tokens: 0 },
        reconcile: { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 10, uncounted: 1 },
      },
    } as unknown as IntelligenceUsage;
    await insertIntelligenceRun(db, { kind: "consolidate", usage: r1, createdAt: new Date(r1At).toISOString() });
    await seedCliRun({ tokens: 3_000_000, createdAt: new Date(r2At).toISOString() });
    await seedLine();
    const result = await extractRunWithCaps({ week: "10M" });
    // Precondition: the budget refused the run.
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    const text = printedSummary(result);
    // Both the week's walk (drop R1 → 3M < 10M) and unmetered_until land at R1 + 7 d.
    const dates = datesNear(r1At + WEEK, now);
    expect(dates.some((d) => text.includes(d)), `${text}\nexpected the date ${dates.join(" or ")}`).toBe(true);
    // And runs really go through a minute after that date.
    const stored = (at: number, usage: IntelligenceUsage, id: string) =>
      ({ id, kind: "consolidate", consolidation_id: null, created_at: new Date(at).toISOString(), usage, trigger: "cli" }) as StoredIntelligenceRun;
    const r2 = {
      calls: 1,
      elapsed_ms: 10,
      input_tokens: 3_000_000,
      output_tokens: 0,
      stages: { extract: { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 10, input_tokens: 3_000_000, output_tokens: 0 } },
    } as IntelligenceUsage;
    const later = evaluateTokenBudget([stored(r1At, r1, "r1"), stored(r2At, r2, "r2")], { cli: { week: 10_000_000 } }, new Date(r1At + WEEK + 60_000));
    expect(breachForProvider(later, "cli"), JSON.stringify(later)).toBeNull();
  });
});

describe("v6.3 H-2 a refusing day window outlasts unmetered_until", () => {
  it("day 4M at exactly 4M (-1 h), week 100M, uncounted -6.5 d: names the day (4M of 4M) and the day's reset (+23 h), not +12 h", async () => {
    const now = Date.now();
    const dayAt = now - 60 * 60 * 1000;
    const uncountedAt = now - 6.5 * DAY;
    await seedUncountedCliRun(new Date(uncountedAt).toISOString());
    await seedCliRun({ tokens: 4_000_000, createdAt: new Date(dayAt).toISOString() });
    await seedLine();
    const result = await extractRunWithCaps({ day: "4M", week: "100M" });
    // Precondition: the budget refused the run.
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    const text = printedSummary(result);
    expect(text, text).toMatch(/\b4M of 4M\b/);
    expect(text, text).toMatch(/last 24 hours|daily/i);
    const dayDates = datesNear(dayAt + DAY, now);
    expect(dayDates.some((d) => text.includes(d)), `${text}\nexpected the day's reset ${dayDates.join(" or ")}`).toBe(true);
    for (const d of datesNear(uncountedAt + WEEK, now)) {
      expect(text, `${text}\nmust not give unmetered_until ${d}`).not.toContain(d);
    }
  });
});

// ---------------------------------------------------------------------------
// Design v7: billed sampling stays fail-closed (it never reports tokens), a
// mixed row is judged per stage, and the wording follows the newest row
// ---------------------------------------------------------------------------

/** A sampling-capped extract run over the in-memory store. */
function samplingExtractRun() {
  return consolidate(
    db,
    localExtract() as never,
    {
      extraction: { enabled: true } as never,
      intelligence: { provider: "sampling", api_key: null, token_budget: { sampling: { week: "10M" } } },
    } as never,
    null,
    { copy: false, extract: true, integrate: false },
  );
}

describe("v7 L-1 billed sampling with a cap", () => {
  it("one sampling call (no tokens, no `uncounted` key) keeps sampling refused (guard)", async () => {
    const recordedAt = Date.now() - 60_000;
    await insertIntelligenceRun(db, {
      kind: "consolidate",
      usage: { calls: 1, elapsed_ms: 10, stages: { extract: { provider: "sampling", calls: 1, elapsed_ms: 10 } } } as IntelligenceUsage,
      createdAt: new Date(recordedAt).toISOString(),
    });
    await seedLine();
    const result = await samplingExtractRun();
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    const text = printedSummary(result);
    expect(text, text).toMatch(/sampling/);
    expectHonestRefusal(text, "extract", recordedAt);
  });

  it("a mixed row (CLI stage uncounted: 1, sampling stage without the key) keeps sampling refused", async () => {
    const recordedAt = Date.now() - 60_000;
    await insertIntelligenceRun(db, {
      kind: "consolidate",
      usage: {
        calls: 2,
        elapsed_ms: 20,
        stages: {
          extract: { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 10, uncounted: 1 },
          reconcile: { provider: "sampling", calls: 1, elapsed_ms: 10 },
        },
      } as unknown as IntelligenceUsage,
      createdAt: new Date(recordedAt).toISOString(),
    });
    await seedLine();
    const result = await samplingExtractRun();
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    expectHonestRefusal(printedSummary(result), "extract", recordedAt);
  });
});

describe("v7 I-2 a new uncounted row (-6 d) and a newer legacy one (-1 d)", () => {
  it("the refusal uses the legacy wording (the newest unmetered row is legacy)", async () => {
    const now = Date.now();
    await seedUncountedCliRun(new Date(now - 6 * DAY).toISOString());
    await seedCliRun({ unmetered: true, createdAt: new Date(now - DAY).toISOString() });
    await seedLine();
    const result = await extractRunWithCaps({ week: "10M" });
    expect(result.skipped, JSON.stringify(result)).toBe(true);
    const text = printedSummary(result);
    expect(text, text).toMatch(/recorded a billed CLI call without a token count/);
    expect(text, text).not.toMatch(/made a billed CLI call that reported/);
    // The date is the newer (legacy) row's: it leaves the week last.
    const dates = datesNear(now - DAY + WEEK, now);
    expect(dates.some((d) => text.includes(d)), `${text}\nexpected ${dates.join(" or ")}`).toBe(true);
  });
});
