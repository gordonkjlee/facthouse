/**
 * After a run: what a person is told once consolidate or init stops, pauses
 * or is refused (the continue command and its step flags, "still waiting",
 * init's after-run lines, the server's moment log). Moved out of
 * run-honesty.test.ts, logic unchanged: these belong to the second fix, which
 * gives those lines a single owner.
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
import type { IntelligenceUsage } from "../../src/intelligence/usage.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";
import { StdioServers } from "../helpers/stdio-servers.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { insertIntelligenceRun } = await import("../../src/db/intelligence-runs.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { createCliProvider } = await import("../../src/intelligence/cli.js");
const { bindTokenBudget, formatResetAt } = await import("../../src/intelligence/token-budget.js");
const { listUnexaminedEventRows, unexaminedEventCount } = await import("../../src/db/extract-watermarks.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
// Static: the (g) Ctrl+C tests reset modules, and init's abort check is an instanceof.
const { offerInitBackfill } = await import("../../src/cli/init-backfill.js");
const { measureHistoricSelection } = await import("../../src/intelligence/historic-selection.js");

let db: Db;
let scratch: string;
const servers = new StdioServers();
const prevProvider = process.env.FACTHOUSE_PROVIDER;

// ---------------------------------------------------------------------------
// Helpers (duplicated from run-honesty.test.ts)
// ---------------------------------------------------------------------------

async function seedLine(content = "The user prefers oat milk at Acme"): Promise<void> {
  const session = await createSession(db, { source_tool: "test-client", project: "app" });
  await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content });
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

/** A fake `claude`: a node script given as `intelligence.cli.command`. */
function fakeClaude(name: string, body: string): string[] {
  const file = path.join(scratch, `${name}.cjs`);
  writeFileSync(file, body, "utf-8");
  return [process.execPath, file];
}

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

describe("PR 2: single after-run owner", () => {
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

  /** Resolve with the value, or "timeout" after `ms`: a hang fails, it does not stall. */
  async function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([p, new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)))]);
    } finally {
      clearTimeout(timer);
    }
  }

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
      // The server's stderr ends when the process has gone: every line it
      // printed has been read, and nothing more can change the store.
      const stderrEnded = new Promise<void>((r) => transport.stderr?.once("end", () => r()));
      const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
      await servers.connect(client, transport);
      // The server process itself: the SDK's close() ends stdin but kills a
      // server still up 2 s later, which would hide one that lingers.
      const child = (transport as unknown as { _process?: import("node:child_process").ChildProcess })._process;
      expect(child, "the SDK transport's child process").toBeDefined();
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        child!.once("exit", (code, signal) => resolve({ code, signal })),
      );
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
          // The refusal is the run's own after-run line, printed once the run
          // has ended. End the server's stdin (it starts nothing and leaves by
          // itself) and wait for it to exit cleanly and its stderr to end, so
          // what follows reads everything it printed and its final store.
          child!.stdin?.end();
          const exit = await within(exited, 30_000);
          expect(exit, "the server did not leave").not.toBe("timeout");
          expect(exit, stderr).toEqual({ code: 0, signal: null });
          expect(await within(stderrEnded, 30_000), "the server's stderr did not end").not.toBe("timeout");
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

  describe("B2-3 an interrupted scoped ('oldest 3') init", () => {
    it("prints no consolidate command, and says the choice was not finished", async () => {
      const text = await interruptedInit("b23", "3");
      const dataDir = initDataDir("b23");
      // Design v4: a scoped init cannot be resumed truthfully by a printed command (the scope is not durable).
      // No command may read lines again; finishing integration (facts already extracted) may be offered,
      // since it never widens the choice.
      for (const c of continueCommands(text, dataDir)) {
        expect(c, text).not.toMatch(/(^|\s)(-e|--extract|--all|-a|-l|--limit)(\s|$)/);
        expect(c, text).toMatch(/^consolidate --integrate(\s|$)/);
      }
      expect(text, text).not.toMatch(/Continue:[^\n]*consolidate(?![^\n]*--integrate)/);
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

  // A days choice is recorded before the run (lines older than the window are
  // skipped by choice), so continuing with --all reads no older line.
  describe("v5 a days (7d) init where a chunk failed after part of its conversation was kept", () => {
    it("continues with --all: the choice was recorded before the run", async () => {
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
      const commands = continueCommands(text, dataDir);
      expect(commands, text).toHaveLength(1);
      expect(commands[0], text).toMatch(/--all/);
      expect(text, text).not.toMatch(/Your choice .* was not finished/);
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

});
