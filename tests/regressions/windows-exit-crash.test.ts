/**
 * fix/windows-exit-crash: how the built server leaves while a model run over
 * HTTP is in flight, and when its client stops reading its pipes.
 *
 * A Ctrl+C stops every run in flight (a session-start run or a consolidate
 * the assistant started) at the model call it is in: the facts it claimed
 * wait again, its spend is recorded, nothing runs against a closed store,
 * and the process leaves by letting its loop drain (exit 0), never by a
 * forced exit. A client that stops reading stdout (the protocol channel)
 * makes the server leave the same way; one that does not read stderr
 * (diagnostics) does not end the session. Before the fix, on Windows with Node 24, a Ctrl+C
 * right after HTTP traffic ended in a native assertion in libuv
 * (`!(handle->flags & UV_HANDLE_CLOSING)`, src\win\async.c, exit
 * 0xC0000409), and a reply written into a destroyed pipe was an uncaught
 * EPIPE (exit 1, then the same assertion).
 *
 * Real surface: the built server over stdio with raw JSON-RPC, a synthetic
 * store made by `init --yes` in one temp folder, home variables inside it,
 * every FACTHOUSE_* and CLAUDE_* variable stripped. No model: a fake
 * OpenAI-compatible host in this process holds one chat request until the
 * test releases it (held promise), so the run is provably in flight.
 *
 * The Ctrl+C is a test-only `--import` preload that emits SIGINT when a file
 * the test names appears (Windows cannot send a console Ctrl+C to a child).
 * It polls on an unref'd timer, so the seam opens no handle of its own that
 * a real Ctrl+C would not have (an IPC channel would be one).
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withoutStoreEnv } from "../helpers/cli-env.js";
import { stopChild } from "../helpers/stdio-servers.js";
import { bindLoopback } from "../../src/loopback.js";

const { openDatabase, closeDatabase, pragmaWrite } = await import("../../src/db/connection.js");
const { MIGRATIONS } = await import("../../src/db/schema.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");

const SERVER = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const runnable = existsSync(SERVER) && existsSync(CLI);

/** Ceiling on any wait for an exit or an answer: a hang fails, it does not stall. */
const CEILING_MS = 30_000;
/** Longest a server with nothing running may take to leave after Ctrl+C. */
const IDLE_EXIT_MS = 1_500;
/**
 * Longest the stop path may wait on a handle it does not own. The fix's
 * fallback bound (a few seconds) plus start-up slack; a hang is far longer.
 */
const STUCK_EXIT_MS = 10_000;

const FACTS = [
  "The user prefers green tea in the afternoon.",
  "The user's colleague Robin works at Acme on the billing team.",
  "The user is learning to play the cello.",
  "The user's sister Alex lives in a small coastal town.",
  "The user dislikes early morning meetings.",
];

let root: string | undefined;
let host: Server | null = null;
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const c of children.splice(0)) await stopChild(c);
  if (host) {
    host.closeAllConnections();
    await new Promise<void>((r) => host!.close(() => r()));
  }
  host = null;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

type StoreConfig = {
  consolidation: { triggers: string[] };
  intelligence: Record<string, unknown>;
  sources?: unknown[];
  embedding?: Record<string, unknown>;
};

/** A synthetic store and home inside one temp folder. */
function makeStore(edit: (config: StoreConfig) => void): { dataDir: string; env: Record<string, string> } {
  root = mkdtempSync(path.join(tmpdir(), "fh-exit-crash-"));
  const home = path.join(root, "home");
  const dataDir = path.join(root, "store");
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(withoutStoreEnv(process.env))) {
    if (v !== undefined && !k.startsWith("FACTHOUSE_") && !k.startsWith("CLAUDE_")) env[k] = v;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = path.join(home, "AppData", "Roaming");
  env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  const init = spawnSync(process.execPath, [CLI, "init", dataDir, "--yes"], { env, encoding: "utf-8" });
  expect(init.status, init.stderr).toBe(0);
  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf-8")) as StoreConfig;
  edit(config);
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  env.FACTHOUSE_DATA = dataDir;
  return { dataDir, env };
}

/** Integrate's model stages go to the fake host; reconcile and supersede stay off any model. */
function onFakeHost(config: StoreConfig, baseUrl: string): void {
  config.sources = [];
  config.embedding = { ...(config.embedding ?? {}), provider: null };
  config.intelligence = {
    ...config.intelligence,
    provider: "cli",
    http: { base_url: baseUrl, model: "fake-local", timeout_ms: CEILING_MS },
    stages: {
      extract: { provider: "http" },
      summarise: { provider: "http" },
      reconcile: { provider: "heuristic" },
      supersede: { provider: "heuristic" },
    },
  };
}

const withoutSessionStart = (config: StoreConfig): void => {
  config.consolidation.triggers = config.consolidation.triggers.filter((t) => t !== "session_start");
};

interface StoreCounts {
  pending: number;
  integrated: number;
  /** Facts claimed by a run that left no consolidations row. */
  stranded: number;
}

function counts(dataDir: string): StoreCounts {
  const db = new DatabaseSync(path.join(dataDir, "memory.db"), { readOnly: true });
  try {
    const one = (sql: string) => Number((db.prepare(sql).get() as { n: number | null }).n ?? 0);
    return {
      pending: one(`SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`),
      integrated: one(`SELECT SUM(facts_integrated) AS n FROM consolidations`),
      stranded: one(
        `SELECT COUNT(*) AS n FROM session_facts sf
          WHERE sf.consolidation_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM consolidations c WHERE c.id = sf.consolidation_id)`,
      ),
    };
  } finally {
    db.close();
  }
}

/** Spend rows the store holds (one per run that recorded a model call). */
function spendRows(dataDir: string): number {
  const db = new DatabaseSync(path.join(dataDir, "memory.db"), { readOnly: true });
  try {
    return Number((db.prepare(`SELECT COUNT(*) AS n FROM intelligence_runs`).get() as { n: number }).n);
  } finally {
    db.close();
  }
}

/**
 * Longest a stop may take while a model call is held and never answered:
 * far under the provider's timeout (`timeout_ms`, CEILING_MS here), so only
 * a stop that cuts the call itself leaves in time.
 */
const HELD_STOP_MS = 5_000;

/**
 * Longest a stop may take when it lands in the pause after a network error:
 * well under the 2 s an MCP client waits before it kills the server, and
 * under the pause itself (HTTP_RETRY_PAUSE_MS, 2 s), so only a pause that
 * stops with the run leaves in time.
 */
const NETWORK_STOP_MS = 1_000;

/** What the assistant is told when a stop cuts its consolidate (the stop's own sentence starts so). */
const STOPPED_OPENING = /^Facthouse is stopping, so this consolidate stopped where it was\./;

/** The tool's answer for a consolidate a stop cut: the stop sentence plus what the run finished. */
function expectStoppedAnswer(answered: RpcReply | "timeout"): void {
  expect(answered).not.toBe("timeout");
  const result = (answered as RpcReply).result;
  expect(result?.isError, result?.content?.[0]?.text).toBe(true);
  const body = JSON.parse(result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
  expect(String(body.error)).toMatch(STOPPED_OPENING);
  expect(String(body.error)).not.toMatch(AFTER_CLOSE);
  // The counts come from the stopped run itself.
  expect(typeof body.consolidation_id).toBe("string");
  expect(body.facts_integrated).toBe(0);
}

/** Spend rows whose usage holds a call with no reported tokens (`uncounted`). */
function uncountedSpendRows(dataDir: string): number {
  const db = new DatabaseSync(path.join(dataDir, "memory.db"), { readOnly: true });
  try {
    return Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM intelligence_runs WHERE usage LIKE '%uncounted%'`).get() as { n: number }).n,
    );
  } finally {
    db.close();
  }
}

/** Lines a run that kept going against a closed store prints. */
const AFTER_CLOSE = /connection is closed|spend was not recorded/i;

/** Five facts waiting for integrate, written straight into the store. */
async function seedPending(dataDir: string): Promise<void> {
  const store = openDatabase(path.join(dataDir, "memory.db"));
  try {
    for (const content of FACTS) {
      expect(await insertSessionFact(store, { session_id: "conv-alex", content, source_origin: "explicit" })).not.toBeNull();
    }
  } finally {
    await closeDatabase(store);
  }
  expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
}

/** The store's format (SQLite user_version), read without opening it for writing. */
function storeFormat(dataDir: string): number {
  const db = new DatabaseSync(path.join(dataDir, "memory.db"), { readOnly: true });
  try {
    return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  } finally {
    db.close();
  }
}

/** Replace the store's file with one an older release (format 35) wrote, as the upgrade tests build it. */
async function makeOlderStore(dataDir: string): Promise<void> {
  const file = path.join(dataDir, "memory.db");
  for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
  const db = openDatabase(file);
  for (const step of MIGRATIONS) {
    if (step.to > 35) break;
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = OFF");
    await db.transaction(() => step.apply(db, 0));
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = ON");
    await pragmaWrite(db, `user_version = ${step.to}`);
  }
  await closeDatabase(db);
  expect(storeFormat(dataDir)).toBe(35);
}

type RpcReply = { result?: { isError?: boolean; content?: Array<{ text?: string }> } };

/** What a tool waiting on an older store's upgrade is told when the server stops first (server.ts). */
const UPGRADE_STOPPED =
  "Facthouse is stopping, so it stopped waiting to upgrade this store. The next start upgrades it.";

/** What the preload prints, with the time, when it delivers the file-triggered Ctrl+C. */
const SIGINT_MARK = "[test] sigint at ";

/** When the server handled the file-triggered Ctrl+C (ms since the epoch), from its stderr. */
function sigintAt(stderr: string): number {
  const m = new RegExp(`${SIGINT_MARK.replace(/[[\]]/g, "\\$&")}(\\d+)`).exec(stderr);
  expect(m, "the Ctrl+C was never delivered").not.toBeNull();
  return Number(m![1]);
}

/** What the preload prints when anything calls `process.exit` or `process.reallyExit`. */
const EXIT_MARK = "[test] process.exit(";

interface PreloadOpts {
  /** Open one ref'd timer the server does not own (a handle that keeps a drained loop alive). */
  hold?: boolean;
  /**
   * Emit the SIGINT inside the server right after its Nth model call (POST)
   * has answered and before the caller sees the answer: the stop lands
   * outside any model call, so only a run that checks its own stop sees it.
   */
  sigintAfterChat?: number;
  /**
   * Emit the SIGINT inside the server in the same turn as the client's
   * `notifications/initialized` arrives, just before the server reads it: the
   * stop begins while the start-of-session work is being set up.
   */
  sigintOnInitialized?: boolean;
  /**
   * Queue the SIGINT (one macrotask later) once the server has read the
   * client's `notifications/initialized`: the stop lands after the start of
   * the session has run its first synchronous part, before anything it
   * deferred to the next turn.
   */
  sigintAfterInitialized?: boolean;
}

/**
 * Test-only seam: a preload that emits the SIGINT a console Ctrl+C delivers
 * once `trigger` exists. Its timer is unref'd: it never keeps the server up
 * and adds no handle a real Ctrl+C would not have. It also reports every
 * `process.exit` and `process.reallyExit` call on stderr (either one forces
 * the exit that skips the drain), and writes one line to stderr when
 * `stderrPing` exists (a write into a stderr pipe the client may have closed).
 */
function sigintPreload(trigger: string, stderrPing: string, opts: PreloadOpts): string {
  const preload = path.join(root!, "sigint-on-file.mjs");
  writeFileSync(
    preload,
    `import { existsSync } from "node:fs";\n` +
      `const realExit = process.exit;\n` +
      `process.exit = function (code) { process.stderr.write(${JSON.stringify(EXIT_MARK)} + String(code) + ")\\n"); return realExit.call(process, code); };\n` +
      `const realReallyExit = process.reallyExit;\n` +
      `process.reallyExit = function (code) { process.stderr.write(${JSON.stringify(EXIT_MARK)} + "really " + String(code) + ")\\n"); return realReallyExit.call(process, code); };\n` +
      (opts.hold ? `setInterval(() => undefined, 60_000);\n` : "") +
      (opts.sigintAfterChat
        ? `const realFetch = globalThis.fetch;\n` +
          `let posts = 0;\n` +
          `globalThis.fetch = async (url, init) => {\n` +
          `  const res = await realFetch(url, init);\n` +
          `  if (init?.method === "POST" && ++posts === ${opts.sigintAfterChat}) {\n` +
          `    const body = await res.text();\n` +
          `    process.emit("SIGINT", "SIGINT");\n` +
          `    return new Response(body, { status: res.status, headers: res.headers });\n` +
          `  }\n` +
          `  return res;\n` +
          `};\n`
        : "") +
      (opts.sigintOnInitialized || opts.sigintAfterInitialized
        ? `const realOn = process.stdin.on;\n` +
          `const realOff = process.stdin.off;\n` +
          `const wrapped = new WeakMap();\n` +
          `let fired = false;\n` +
          `process.stdin.on = function (event, listener) {\n` +
          `  if (event !== "data") return realOn.call(this, event, listener);\n` +
          `  const w = function (chunk) {\n` +
          `    if (!fired && String(chunk).includes("notifications/initialized")) { fired = true; ${
            opts.sigintAfterInitialized ? `setImmediate(() => process.emit("SIGINT", "SIGINT"));` : `process.emit("SIGINT", "SIGINT");`
          } }\n` +
          `    return listener.call(this, chunk);\n` +
          `  };\n` +
          `  wrapped.set(listener, w);\n` +
          `  return realOn.call(this, event, w);\n` +
          `};\n` +
          // Removing a listener removes its wrapper, as the transport's close expects.
          `process.stdin.off = process.stdin.removeListener = function (event, listener) {\n` +
          `  return realOff.call(this, event, wrapped.get(listener) ?? listener);\n` +
          `};\n`
        : "") +
      // The moment the server handles the Ctrl+C, so a test can time the stop itself
      // (a synchronous busy wait can hold the server before it sees the signal).
      `const t = setInterval(() => { if (existsSync(${JSON.stringify(trigger)})) { clearInterval(t); process.stderr.write(${JSON.stringify(SIGINT_MARK)} + Date.now() + "\\n"); process.emit("SIGINT", "SIGINT"); } }, 20);\n` +
      `t.unref();\n` +
      `const p = setInterval(() => { if (existsSync(${JSON.stringify(stderrPing)})) { clearInterval(p); process.stderr.write("[test] stderr ping\\n"); } }, 20);\n` +
      `p.unref();\n`,
  );
  return pathToFileURL(preload).href;
}

/** A raw JSON-RPC client over the server's stdin/stdout. */
function rawServer(env: Record<string, string>, opts: { sigint?: boolean } & PreloadOpts = {}) {
  const trigger = path.join(root!, "sigint-now");
  const stderrPing = path.join(root!, "stderr-ping");
  const args = opts.sigint ? ["--import", sigintPreload(trigger, stderrPing, opts), SERVER] : [SERVER];
  const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let buffer = "";
  let stderr = "";
  const waiting = new Map<number, (msg: RpcReply) => void>();
  child.stdout.setEncoding("utf-8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as RpcReply & { id?: number };
      if (typeof msg.id === "number") waiting.get(msg.id)?.(msg);
    }
  });
  child.stderr.setEncoding("utf-8");
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  const exited = new Promise<{ code: number | null; at: number }>((resolve) =>
    child.once("exit", (code) => resolve({ code, at: Date.now() })),
  );
  let nextId = 1;
  const request = (method: string, params: unknown) =>
    new Promise<RpcReply>((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const hello = async (name: string) => {
    const init = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name, version: "1.0.0" },
    });
    expect(init.result).toBeDefined();
  };
  const start = async (name: string) => {
    const init = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name, version: "1.0.0" },
    });
    expect(init.result).toBeDefined();
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  };
  const capture = async () => {
    for (const content of FACTS) {
      const saved = await request("tools/call", { name: "capture_fact", arguments: { content } });
      expect(saved.result?.isError, saved.result?.content?.[0]?.text).toBeFalsy();
    }
  };
  const sigint = () => writeFileSync(trigger, "");
  const pingStderr = () => writeFileSync(stderrPing, "");
  return { child, request, hello, start, capture, exited, sigint, pingStderr, stderr: () => stderr };
}

/** Resolve with the value, or "timeout" after `ms`: a hang is a failure. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A fake OpenAI-compatible host. It answers every integrate stage with a
 * well-formed reply, but holds chat request number `holdAt` (1 = the first)
 * until `release()`, and drops the connection of request `dropAt` (a network
 * error for the caller; `dropped` resolves then). `firstRequest` resolves when that request has arrived
 * (the run is in flight, inside a model call).
 */
async function heldHost(holdAt = 1, opts: { dropAt?: number } = {}) {
  let markDropped!: () => void;
  const dropped = new Promise<void>((r) => (markDropped = r));
  let markArrived!: () => void;
  const firstRequest = new Promise<void>((r) => (markArrived = r));
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let chats = 0;
  host = createServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [{ id: "fake-local", object: "model" }] }));
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const prompt = String(JSON.parse(body).messages?.[0]?.content ?? "");
      const input = prompt.includes("INPUT:\n")
        ? (JSON.parse(prompt.slice(prompt.indexOf("INPUT:\n") + 7)) as { facts?: Array<{ id: string }> })
        : {};
      const ids = (input.facts ?? []).map((f) => f.id);
      const content = prompt.startsWith("You route already-extracted facts")
        ? { classifications: ids.map((id) => ({ id, domain: "preferences", subdomain: null })) }
        : prompt.startsWith("You identify the named things")
          ? { facts: ids.map((id) => ({ id, entities: [] })) }
          : { summary: "The user shared a few preferences.", openThreads: [] };
      const answer = () => {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          }),
        );
      };
      chats += 1;
      if (chats === opts.dropAt) {
        // The host drops the connection mid-call: the run sees a network error.
        req.socket.destroy();
        markDropped();
        return;
      }
      if (chats === holdAt) {
        markArrived();
        void released.then(answer);
      } else {
        answer();
      }
    });
  });
  const baseUrl = `http://127.0.0.1:${await bindLoopback(host)}/v1`;
  return { baseUrl, firstRequest, dropped, release, chats: () => chats };
}

describe.skipIf(!runnable)("the server leaving while an HTTP model run is in flight", () => {
  it("Ctrl+C during a session-start run over HTTP: stops the run cleanly, then exits 0", async () => {
    // Held at the second call, so the run has recorded one call before the stop.
    const fake = await heldHost(2);
    // Default triggers: session_start on.
    const { dataDir, env } = makeStore((config) => onFakeHost(config, fake.baseUrl));
    await seedPending(dataDir);
    const server = rawServer(env, { sigint: true });
    await server.start("exit-crash-sigint");

    // Precondition: the session-start run is in flight, held inside a model call.
    expect(await within(fake.firstRequest, CEILING_MS)).not.toBe("timeout");
    server.sigint();
    // The Ctrl+C has been seen before the held answer is released.
    await new Promise((r) => setTimeout(r, 300));
    fake.release();

    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "the server did not leave after Ctrl+C").not.toBe("timeout");
    // The stop cut the run: no model call after the one in flight; the facts
    // it had claimed wait again for the next start; its spend is recorded.
    expect(fake.chats()).toBe(2);
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
    expect(spendRows(dataDir)).toBeGreaterThan(0);
    expect(server.stderr()).not.toMatch(AFTER_CLOSE);
    // The person is told the session-start run stopped, from the run's own counts.
    expect(server.stderr()).toMatch(/Stopped\. .*still pending/);
    // Windows, Node 24: process.exit right after HTTP traffic crashed here.
    expect((exit as { code: number | null }).code, server.stderr()).toBe(0);
    expect(server.stderr()).not.toMatch(/Assertion failed/);
    // Every OS: the stop path ends by letting the loop drain, never by a
    // forced exit (which skips the drain of V8's background work).
    expect(server.stderr()).not.toContain(EXIT_MARK);
  }, 90_000);

  it("Ctrl+C during a consolidate the assistant started over HTTP: stops it, answers, exits 0", async () => {
    const fake = await heldHost(2);
    const { dataDir, env } = makeStore((config) => {
      withoutSessionStart(config);
      onFakeHost(config, fake.baseUrl);
    });
    const server = rawServer(env, { sigint: true });
    await server.start("exit-crash-sigint-tool");
    await server.capture();
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });

    const reply = server.request("tools/call", { name: "consolidate", arguments: {} });
    // Precondition: the tool's run is in flight, held inside its second model call.
    expect(await within(fake.firstRequest, CEILING_MS)).not.toBe("timeout");
    server.sigint();
    await new Promise((r) => setTimeout(r, 300));
    fake.release();

    // The assistant is told the run stopped, before the server leaves.
    const answered = await within(reply, CEILING_MS);
    expect(answered, "the consolidate got no answer before the server left").not.toBe("timeout");
    expectStoppedAnswer(answered);

    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "the server did not leave after Ctrl+C").not.toBe("timeout");
    expect(fake.chats()).toBe(2);
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
    expect(spendRows(dataDir)).toBeGreaterThan(0);
    expect(server.stderr()).not.toMatch(AFTER_CLOSE);
    expect((exit as { code: number | null }).code, server.stderr()).toBe(0);
    // No forced exit, the 2 s fallback included: the stop settled the run first.
    expect(server.stderr()).not.toContain(EXIT_MARK);
  }, 90_000);

  it("Ctrl+C with nothing running: leaves promptly with exit 0, without process.exit", async () => {
    const { dataDir, env } = makeStore(withoutSessionStart);
    env.FACTHOUSE_PROVIDER = "heuristic";
    await seedPending(dataDir);
    const server = rawServer(env, { sigint: true });
    await server.start("exit-crash-sigint-idle");
    // A round trip after `initialized`, so its handler has run.
    await server.request("tools/list", {});
    const sentAt = Date.now();
    server.sigint();
    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "the server did not leave after Ctrl+C").not.toBe("timeout");
    const { code, at } = exit as { code: number | null; at: number };
    expect(code, server.stderr()).toBe(0);
    expect(at - sentAt).toBeLessThan(IDLE_EXIT_MS);
    expect(server.stderr()).not.toContain(EXIT_MARK);
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
  }, 60_000);

  it("Ctrl+C while a handle the server does not own keeps the loop alive: still leaves, exit 0", async () => {
    const { dataDir, env } = makeStore(withoutSessionStart);
    env.FACTHOUSE_PROVIDER = "heuristic";
    const server = rawServer(env, { sigint: true, hold: true });
    await server.start("exit-crash-sigint-held");
    await server.request("tools/list", {});
    server.sigint();
    // Bounded: the stop path must not wait on a handle it cannot close.
    const exit = await within(server.exited, STUCK_EXIT_MS);
    expect(exit, "a stuck handle kept the server up after Ctrl+C").not.toBe("timeout");
    expect((exit as { code: number | null }).code, server.stderr()).toBe(0);
    expect(counts(dataDir).stranded).toBe(0);
  }, 60_000);

  it("the client destroys its pipes while a consolidate runs over HTTP: the run finishes and the server exits 0", async () => {
    const fake = await heldHost();
    const { dataDir, env } = makeStore((config) => {
      withoutSessionStart(config);
      onFakeHost(config, fake.baseUrl);
    });
    const server = rawServer(env);
    await server.start("exit-crash-epipe");
    await server.capture();
    expect(counts(dataDir).pending).toBe(FACTS.length);

    void server.request("tools/call", { name: "consolidate", arguments: {} });
    // Precondition: the run is in flight, held inside a model call.
    expect(await within(fake.firstRequest, CEILING_MS)).not.toBe("timeout");
    // The client goes the way a killed parent's pipes go: nobody reads the
    // server's stdout or stderr any more, and its stdin ends.
    server.child.stdout.destroy();
    server.child.stdin.destroy();
    // Give the server's side time to see the read ends close before the
    // reply has to be written into them.
    await new Promise((r) => setTimeout(r, 300));
    fake.release();

    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "the server did not leave after the run").not.toBe("timeout");
    expect(fake.chats()).toBeGreaterThan(1);
    expect(counts(dataDir)).toEqual({ pending: 0, integrated: FACTS.length, stranded: 0 });
    // Every OS: a reply written into a pipe nobody reads is EPIPE; it must
    // not be an uncaught exception (exit 1, then on Windows the native crash).
    expect((exit as { code: number | null }).code, server.stderr()).toBe(0);
    expect(server.stderr()).not.toMatch(/EPIPE|Assertion failed/);
  }, 90_000);

  it("the client stops reading stdout but keeps stdin open: the server leaves with exit 0", async () => {
    const { dataDir, env } = makeStore(withoutSessionStart);
    env.FACTHOUSE_PROVIDER = "heuristic";
    const server = rawServer(env, { sigint: true });
    await server.start("exit-crash-stdout-only");
    await server.request("tools/list", {});
    server.child.stdout.destroy();
    await new Promise((r) => setTimeout(r, 300));
    // A request whose answer has to be written into the broken pipe. stdin
    // stays open: nothing but the broken pipe tells the server to leave.
    server.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }) + "\n");

    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "a server whose client stopped reading stayed up").not.toBe("timeout");
    expect((exit as { code: number | null }).code, server.stderr()).toBe(0);
    expect(server.stderr()).not.toMatch(/EPIPE|Assertion failed/);
    expect(server.stderr()).not.toContain(EXIT_MARK);
    expect(counts(dataDir).stranded).toBe(0);
  }, 60_000);

  it("Ctrl+C while a model call is held and never answered: the call is cut, the assistant answered, exit 0", async () => {
    const fake = await heldHost(2);
    const { dataDir, env } = makeStore((config) => {
      withoutSessionStart(config);
      onFakeHost(config, fake.baseUrl);
    });
    const server = rawServer(env, { sigint: true });
    await server.start("exit-crash-sigint-never");
    await server.capture();

    const reply = server.request("tools/call", { name: "consolidate", arguments: {} });
    // Precondition: the run is in flight, inside its second model call,
    // which this host never answers (it is not released in this test).
    expect(await within(fake.firstRequest, CEILING_MS)).not.toBe("timeout");
    const sentAt = Date.now();
    server.sigint();

    // Well under the provider's timeout: only cutting the call itself does this.
    const answered = await within(reply, HELD_STOP_MS);
    expect(answered, "the consolidate was not answered while its model call hung").not.toBe("timeout");
    expectStoppedAnswer(answered);
    const exit = await within(server.exited, HELD_STOP_MS);
    expect(exit, "the server waited on a model call that never answers").not.toBe("timeout");
    const { code, at } = exit as { code: number | null; at: number };
    expect(at - sentAt).toBeLessThan(HELD_STOP_MS);
    expect(code, server.stderr()).toBe(0);
    expect(fake.chats()).toBe(2);
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
    expect(server.stderr()).not.toMatch(AFTER_CLOSE);
    // No forced exit: the 2 s fallback did not have to end it.
    expect(server.stderr()).not.toContain(EXIT_MARK);
  }, 90_000);

  it("a stop that lands between model calls: the run itself stops before integrating, exit 0", async () => {
    // Never held: every call is answered. The preload emits the SIGINT the
    // moment the second call (entities) has answered, before the run sees
    // the answer, so no model call is in flight when the stop begins.
    const fake = await heldHost(Number.POSITIVE_INFINITY);
    const { dataDir, env } = makeStore((config) => {
      withoutSessionStart(config);
      onFakeHost(config, fake.baseUrl);
    });
    const server = rawServer(env, { sigint: true, sigintAfterChat: 2 });
    await server.start("exit-crash-between-calls");
    await server.capture();
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });

    const reply = server.request("tools/call", { name: "consolidate", arguments: {} });
    const answered = await within(reply, CEILING_MS);
    expect(answered, "the consolidate got no answer before the server left").not.toBe("timeout");
    expect((answered as RpcReply).result?.isError, (answered as RpcReply).result?.content?.[0]?.text).toBe(true);
    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "the server did not leave after the stop").not.toBe("timeout");
    // The run checked its own stop after the answer: nothing integrated,
    // the claims returned, no further model call.
    expect(fake.chats()).toBe(2);
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
    expect(spendRows(dataDir)).toBeGreaterThan(0);
    expect(server.stderr()).not.toMatch(AFTER_CLOSE);
    expect((exit as { code: number | null }).code, server.stderr()).toBe(0);
    expect(server.stderr()).not.toContain(EXIT_MARK);
  }, 90_000);

  it("the client does not read stderr: the server keeps answering on stdout", async () => {
    const { env } = makeStore(withoutSessionStart);
    env.FACTHOUSE_PROVIDER = "heuristic";
    const server = rawServer(env, { sigint: true });
    await server.start("exit-crash-stderr-only");
    await server.request("tools/list", {});
    // Nobody reads stderr any more; stdin and stdout stay open.
    server.child.stderr.destroy();
    await new Promise((r) => setTimeout(r, 300));
    // A line written into the broken stderr pipe.
    server.pingStderr();
    await new Promise((r) => setTimeout(r, 500));

    // Stderr is diagnostics, not the protocol: the session goes on.
    const listed = await within(server.request("tools/list", {}), CEILING_MS);
    expect(listed, "the server stopped answering after a stderr write failed").not.toBe("timeout");
    expect(server.child.exitCode).toBeNull();
    // And it still leaves normally when the client closes.
    server.child.stdin.end();
    const exit = await within(server.exited, CEILING_MS);
    expect(exit).not.toBe("timeout");
    expect((exit as { code: number | null }).code).toBe(0);
  }, 60_000);

  it("Ctrl+C in the pause after a network error: the pause stops with the run, exit 0 well under 2 s", async () => {
    // The host drops the second call's connection; the run then pauses
    // before asking the host whether it answers again.
    const fake = await heldHost(Number.POSITIVE_INFINITY, { dropAt: 2 });
    const { dataDir, env } = makeStore((config) => {
      withoutSessionStart(config);
      onFakeHost(config, fake.baseUrl);
    });
    const server = rawServer(env, { sigint: true });
    await server.start("exit-crash-network-pause");
    await server.capture();

    const reply = server.request("tools/call", { name: "consolidate", arguments: {} });
    expect(await within(fake.dropped, CEILING_MS)).not.toBe("timeout");
    // Inside the pause (it lasts 2 s).
    await new Promise((r) => setTimeout(r, 100));
    const sentAt = Date.now();
    server.sigint();

    const answered = await within(reply, CEILING_MS);
    expectStoppedAnswer(answered);
    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "the server did not leave after Ctrl+C").not.toBe("timeout");
    const { code, at } = exit as { code: number | null; at: number };
    expect(at - sentAt, "the stop waited out the retry pause").toBeLessThan(NETWORK_STOP_MS);
    expect(code, server.stderr()).toBe(0);
    // No call after the dropped one: the probe and the retry stopped too.
    expect(fake.chats()).toBe(2);
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
    expect(spendRows(dataDir)).toBeGreaterThan(0);
    expect(server.stderr()).not.toMatch(AFTER_CLOSE);
    expect(server.stderr()).not.toContain(EXIT_MARK);
  }, 90_000);

  it("Ctrl+C as the client's initialized arrives: nothing is started or written after the stop, exit 0", async () => {
    // Default triggers (session start, threshold, compaction): the start-of-session
    // work would open a session, bind the notify listener and start a run.
    const { dataDir, env } = makeStore(() => undefined);
    env.FACTHOUSE_PROVIDER = "heuristic";
    await seedPending(dataDir);
    const server = rawServer(env, { sigint: true, sigintOnInitialized: true });
    await server.start("exit-crash-sigint-initialized");
    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "the server did not leave").not.toBe("timeout");
    const { code } = exit as { code: number | null };
    expect(code, server.stderr()).toBe(0);
    // Nothing reached the store after it closed, and nothing forced the exit.
    expect(server.stderr()).not.toMatch(AFTER_CLOSE);
    expect(server.stderr()).not.toContain(EXIT_MARK);
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
    // The stop came first: no session was opened for this client.
    const db = new DatabaseSync(path.join(dataDir, "memory.db"), { readOnly: true });
    try {
      const opened = db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE source_tool = ?`).get("exit-crash-sigint-initialized") as { n: number };
      expect(Number(opened.n)).toBe(0);
    } finally {
      db.close();
    }
  }, 60_000);

  it("Ctrl+C while an older store waits for another process's write lock: leaves within 1 s, store unchanged", async () => {
    const { dataDir, env } = makeStore(withoutSessionStart);
    env.FACTHOUSE_PROVIDER = "heuristic";
    await makeOlderStore(dataDir);
    // Another process holds the store's write lock: the upgrade waits and retries.
    const holder = new DatabaseSync(path.join(dataDir, "memory.db"));
    holder.exec("BEGIN IMMEDIATE");
    try {
      const server = rawServer(env, { sigint: true });
      await server.start("exit-crash-busy-upgrade");
      const deadline = Date.now() + CEILING_MS;
      while (!/Upgrading this store/.test(server.stderr()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      expect(server.stderr()).toMatch(/Upgrading this store/);
      // A tool call waiting on the upgrade across the Ctrl+C.
      const waiting = server.request("tools/call", { name: "capture_fact", arguments: { content: FACTS[0] } });
      server.sigint();
      const answered = await within(waiting, CEILING_MS);
      expect(answered, "the waiting tool call was not answered before the server left").not.toBe("timeout");
      expect((answered as RpcReply).result?.isError).toBe(true);
      expect(JSON.parse((answered as RpcReply).result?.content?.[0]?.text ?? "{}")).toEqual({ error: UPGRADE_STOPPED });
      const exit = await within(server.exited, CEILING_MS);
      expect(exit, "the stop waited for the busy upgrade").not.toBe("timeout");
      const { code, at } = exit as { code: number | null; at: number };
      // From the moment the server handled the Ctrl+C (an attempt already in
      // its busy wait finishes first: SQLite waits synchronously).
      expect(at - sigintAt(server.stderr())).toBeLessThan(1_000);
      expect(code, server.stderr()).toBe(0);
      expect(server.stderr()).not.toMatch(AFTER_CLOSE);
      expect(server.stderr()).not.toContain(EXIT_MARK);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    expect(storeFormat(dataDir)).toBe(35);
  }, 90_000);

  it("Ctrl+C as initialized arrives on an older store: no upgrade starts, exit 0", async () => {
    const { dataDir, env } = makeStore(withoutSessionStart);
    env.FACTHOUSE_PROVIDER = "heuristic";
    await makeOlderStore(dataDir);
    const server = rawServer(env, { sigint: true, sigintOnInitialized: true });
    await server.start("exit-crash-older-initialized");
    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "the server did not leave").not.toBe("timeout");
    expect((exit as { code: number | null }).code, server.stderr()).toBe(0);
    expect(server.stderr()).not.toContain(EXIT_MARK);
    expect(server.stderr()).not.toMatch(AFTER_CLOSE);
    expect(server.stderr()).not.toMatch(/Upgrading this store/);
    expect(storeFormat(dataDir)).toBe(35);
  }, 60_000);

  it("Ctrl+C just after the server read initialized on an older store: the deferred upgrade starts nothing, exit 0", async () => {
    const { dataDir, env } = makeStore(withoutSessionStart);
    env.FACTHOUSE_PROVIDER = "heuristic";
    await makeOlderStore(dataDir);
    const server = rawServer(env, { sigint: true, sigintAfterInitialized: true });
    await server.start("exit-crash-older-after-initialized");
    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "the server did not leave").not.toBe("timeout");
    expect((exit as { code: number | null }).code, server.stderr()).toBe(0);
    expect(server.stderr()).not.toContain(EXIT_MARK);
    expect(server.stderr()).not.toMatch(AFTER_CLOSE);
    expect(server.stderr()).not.toMatch(/Upgrading this store/);
    expect(storeFormat(dataDir)).toBe(35);
  }, 60_000);

  it("Ctrl+C within 3 s of connecting to an older store, before initialized: exit 0 promptly", async () => {
    const { dataDir, env } = makeStore(withoutSessionStart);
    env.FACTHOUSE_PROVIDER = "heuristic";
    await makeOlderStore(dataDir);
    const server = rawServer(env, { sigint: true });
    // The client says initialize but not yet initialized: the upgrade would
    // start on its own 3 s after connecting.
    await server.hello("exit-crash-older-early");
    server.sigint();
    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "the server did not leave").not.toBe("timeout");
    const { code, at } = exit as { code: number | null; at: number };
    expect(at - sigintAt(server.stderr())).toBeLessThan(IDLE_EXIT_MS);
    expect(code, server.stderr()).toBe(0);
    expect(server.stderr()).not.toContain(EXIT_MARK);
    expect(server.stderr()).not.toMatch(/Upgrading this store/);
    expect(storeFormat(dataDir)).toBe(35);
  }, 60_000);
});

describe.skipIf(!runnable)("the server leaving while a claude -p call never answers", () => {
  /**
   * A fake `claude`: answers `--version`; for a call it reads the prompt,
   * prints a session line (so the call is a started, billed call), touches
   * `started`, and then never answers.
   */
  function silentClaude(dir: string): { command: string[]; started: string } {
    const script = path.join(dir, "claude-silent.cjs");
    const started = path.join(dir, "claude-started");
    writeFileSync(
      script,
      `const fs = require("fs");\n` +
        `if (process.argv.includes("--version")) { process.stdout.write("2.1.0 (Claude Code)\\n"); process.exit(0); }\n` +
        `process.stdin.resume();\n` +
        `process.stdin.on("end", () => {\n` +
        `  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "synthetic-session", model: "haiku" }) + "\\n", () => {\n` +
        `    fs.writeFileSync(${JSON.stringify(started)}, "1");\n` +
        `    setInterval(() => undefined, 60_000);\n` +
        `  });\n` +
        `});\n`,
    );
    return { command: [process.execPath, script], started };
  }

  it("Ctrl+C while claude -p never answers: the call is cut, spend recorded as uncounted, exit 0", async () => {
    let fake!: { command: string[]; started: string };
    const { dataDir, env } = makeStore((config) => {
      withoutSessionStart(config);
      config.sources = [];
      config.embedding = { ...(config.embedding ?? {}), provider: null };
      fake = silentClaude(root!);
      config.intelligence = {
        ...config.intelligence,
        provider: "cli",
        cli: { ...((config.intelligence as { cli?: object }).cli ?? {}), command: fake.command, timeout_ms: CEILING_MS },
      };
    });
    const server = rawServer(env, { sigint: true });
    await server.start("exit-crash-claude-silent");
    await server.capture();

    const reply = server.request("tools/call", { name: "consolidate", arguments: {} });
    // Precondition: a claude -p call has started and will never answer.
    const deadline = Date.now() + CEILING_MS;
    while (!existsSync(fake.started) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(fake.started), "the fake claude was never started").toBe(true);
    const sentAt = Date.now();
    server.sigint();

    const answered = await within(reply, HELD_STOP_MS);
    expect(answered, "the consolidate was not answered while claude -p hung").not.toBe("timeout");
    expectStoppedAnswer(answered);
    const exit = await within(server.exited, HELD_STOP_MS);
    expect(exit, "the server waited on a claude -p call that never answers").not.toBe("timeout");
    const { code, at } = exit as { code: number | null; at: number };
    expect(at - sentAt).toBeLessThan(HELD_STOP_MS);
    expect(code, server.stderr()).toBe(0);
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
    // A started call with no reported usage is spend, counted as uncounted (fail-closed).
    expect(uncountedSpendRows(dataDir)).toBeGreaterThan(0);
    expect(server.stderr()).not.toMatch(AFTER_CLOSE);
    expect(server.stderr()).not.toContain(EXIT_MARK);
  }, 90_000);
});
