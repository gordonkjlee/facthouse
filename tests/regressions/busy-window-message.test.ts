/**
 * fix/busy-window-message: what a tool says once the server has stopped
 * waiting for a busy store. fix/busy-window-lines: what it says while that
 * wait runs (the upgrade may already be done), when the server stops inside
 * it, and the start line on stderr.
 *
 * The server upgrades an older store after the handshake and retries while
 * another app holds the store's write lock. Once that window runs out the
 * gate settles refused for the rest of the server's life: trying again can
 * never succeed until the app restarts, so the sentence must not tell the
 * assistant to try again.
 *
 * Real surface: the built server over stdio with raw JSON-RPC, a synthetic
 * store made by `init --yes` in one temp folder (home variables inside it,
 * every FACTHOUSE_* and CLAUDE_* variable stripped), rewritten to format 35.
 * This process holds the store's write lock. The window is not waited out:
 * a test-only `--import` preload moves `Date.now()` past it once a file the
 * test names exists (written after the server says the upgrade started, so
 * the window's start is read on the real clock). If the jump came too early
 * the window would not end and the test would time out, never pass falsely.
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withoutStoreEnv } from "../helpers/cli-env.js";
import { stopChild } from "../helpers/stdio-servers.js";
import { DEFERRED_UPGRADE_START_LINE, STORE_BUSY_MESSAGE } from "../../src/db/store-open.js";
import { STOPPING_MESSAGE, UPGRADING_MESSAGE } from "../../src/tools/store-gate.js";

const { openDatabase, closeDatabase, pragmaWrite } = await import("../../src/db/connection.js");
const { MIGRATIONS } = await import("../../src/db/schema.js");

const SERVER = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const runnable = existsSync(SERVER) && existsSync(CLI);

/** Ceiling on any wait: a hang fails, it does not stall. */
const CEILING_MS = 60_000;
/** Past the server's busy window (120 s). */
const JUMP_MS = 121_000;

let root: string | undefined;
const children: ChildProcess[] = [];
/** Write locks this process holds as "another app"; released after each test. */
const holders: DatabaseSync[] = [];

afterEach(async () => {
  for (const h of holders.splice(0)) {
    h.exec("ROLLBACK");
    h.close();
  }
  for (const c of children.splice(0)) await stopChild(c);
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function storeFormat(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  } finally {
    db.close();
  }
}

/**
 * A synthetic store and its home, in one temp folder: at format 35 (an older
 * release wrote it), or with no store file yet (another app is about to make it).
 */
async function makeStore(kind: "older" | "none"): Promise<{ file: string; env: Record<string, string> }> {
  root = mkdtempSync(path.join(tmpdir(), "fh-busy-window-"));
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
  const config = JSON.parse(readFileSync(configPath, "utf-8")) as { consolidation: { triggers: string[] } };
  config.consolidation.triggers = ["manual"];
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const file = path.join(dataDir, "memory.db");
  for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
  env.FACTHOUSE_DATA = dataDir;
  env.FACTHOUSE_PROVIDER = "heuristic";
  if (kind === "none") return { file, env };
  const db = openDatabase(file);
  for (const step of MIGRATIONS) {
    if (step.to > 35) break;
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = OFF");
    await db.transaction(() => step.apply(db, 0));
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = ON");
    await pragmaWrite(db, `user_version = ${step.to}`);
  }
  await closeDatabase(db);
  expect(storeFormat(file)).toBe(35);
  return { file, env };
}

/**
 * Test-only seam: `Date.now()` reads `JUMP_MS` ahead from the moment `trigger`
 * exists. With `pauseSelfEntity`, the first time the server prepares its
 * self-entity insert (after the upgrade has finished) it writes
 * `pauseSelfEntity.reached` and blocks until `pauseSelfEntity.resume` exists,
 * so the test can take the store's write lock at exactly that point: the
 * insert then meets a real busy store. With `stop`, a stdin chunk carrying a
 * `tools/call` writes `stop.callRead` before the server handles it, and the
 * server is sent Ctrl+C (`process.emit`, as Windows delivers none) once
 * `stop.trigger` exists — or, with `stop.afterCall`, one `setImmediate` turn
 * after that chunk (before the upgrade the call starts has run its first turn).
 */
function clockJumpPreload(
  trigger: string,
  opts: {
    pauseSelfEntity?: { reached: string; resume: string };
    stop?: { trigger: string; callRead: string; afterCall?: boolean };
  } = {},
): string {
  const preload = path.join(root!, "clock-jump.mjs");
  const { pauseSelfEntity, stop } = opts;
  const pause = pauseSelfEntity
    ? `import { DatabaseSync } from "node:sqlite";\n` +
      `const realPrepare = DatabaseSync.prototype.prepare;\n` +
      `let paused = false;\n` +
      `DatabaseSync.prototype.prepare = function (sql, ...rest) {\n` +
      `  if (!paused && /INSERT INTO entities/.test(String(sql))) {\n` +
      `    paused = true;\n` +
      `    writeFileSync(${JSON.stringify(pauseSelfEntity.reached)}, "");\n` +
      `    const cell = new Int32Array(new SharedArrayBuffer(4));\n` +
      `    const until = realNow() + ${CEILING_MS};\n` +
      `    while (!existsSync(${JSON.stringify(pauseSelfEntity.resume)}) && realNow() < until) Atomics.wait(cell, 0, 0, 20);\n` +
      `  }\n` +
      `  return realPrepare.call(this, sql, ...rest);\n` +
      `};\n`
    : "";
  const stopper = stop
    ? `const realOn = process.stdin.on.bind(process.stdin);\n` +
      `process.stdin.on = (event, listener) => event === "data"\n` +
      `  ? realOn(event, (chunk) => {\n` +
      `      if (String(chunk).includes('"tools/call"')) {\n` +
      `        writeFileSync(${JSON.stringify(stop.callRead)}, "");\n` +
      (stop.afterCall ? `        setImmediate(() => process.emit("SIGINT", "SIGINT"));\n` : "") +
      `      }\n` +
      `      return listener(chunk);\n` +
      `    })\n` +
      `  : realOn(event, listener);\n` +
      `const stopPoll = setInterval(() => { if (existsSync(${JSON.stringify(stop.trigger)})) { clearInterval(stopPoll); process.emit("SIGINT", "SIGINT"); } }, 20);\n` +
      `stopPoll.unref();\n`
    : "";
  writeFileSync(
    preload,
    `import { existsSync, writeFileSync } from "node:fs";\n` +
      `const realNow = Date.now;\n` +
      `let jumped = false;\n` +
      `Date.now = () => { if (!jumped && existsSync(${JSON.stringify(trigger)})) jumped = true; return realNow() + (jumped ? ${JUMP_MS} : 0); };\n` +
      pause +
      stopper,
  );
  return pathToFileURL(preload).href;
}

/** The server's own stderr lines, in order (Node's warnings and the like left out). */
function facthouseLines(stderr: string): string[] {
  return stderr.split(/\r?\n/).filter((l) => l.startsWith("[facthouse]"));
}

/**
 * The server's stderr lines once at least `n` have arrived. Stderr is its own
 * pipe: a line the server wrote before a stdout reply, or before a marker file,
 * can still be on its way to this process when that reply or file is seen.
 */
async function linesOnce(stderr: () => string, n: number): Promise<string[]> {
  await waitFor(() => facthouseLines(stderr()).length >= n, `the server's first ${n} stderr lines`);
  return facthouseLines(stderr());
}

/** Resolves to "timeout" after `ms`: a request that is never answered fails with a name, not at the test's own timeout. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + CEILING_MS;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  expect(check(), what).toBe(true);
}

type RpcReply = { result?: { isError?: boolean; content?: Array<{ text?: string }> } };

function rawServer(env: Record<string, string>, preload?: string) {
  const args = preload ? ["--import", preload, SERVER] : [SERVER];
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
  let nextId = 1;
  const request = (method: string, params: unknown) =>
    new Promise<RpcReply>((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return { child, request, stderr: () => stderr };
}

describe.skipIf(!runnable)("a busy store after the server stopped waiting for it", () => {
  it("tells the assistant to have the app restarted, not to try again, and that stays true", async () => {
    const { file, env } = await makeStore("older");
    const trigger = path.join(root!, "window-over");
    // Another app holds the store's write lock for the whole window.
    const holder = new DatabaseSync(file);
    holder.exec("BEGIN IMMEDIATE");
    let released = false;
    try {
      const server = rawServer(env, clockJumpPreload(trigger));
      const init = await server.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "busy-window", version: "1.0.0" },
      });
      expect(init.result).toBeDefined();
      server.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const deadline = Date.now() + CEILING_MS;
      while (!/Upgrading this store/.test(server.stderr()) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(server.stderr()).toMatch(/Upgrading this store/);
      // The window's start has been read; from now on the server's clock is past it.
      writeFileSync(trigger, "");
      const capture = () =>
        server.request("tools/call", { name: "capture_fact", arguments: { content: "The user prefers green tea." } });

      const first = await capture();
      expect(first.result?.isError, server.stderr()).toBe(true);
      const firstText = JSON.parse(first.result?.content?.[0]?.text ?? "{}") as { error?: string };
      expect(firstText).toEqual({ error: STORE_BUSY_MESSAGE });
      expect(firstText.error).not.toMatch(/try again|upgrad/i);

      // The other app finishes. The server does not try again, so the sentence
      // it gave must not have promised that it would.
      holder.exec("ROLLBACK");
      holder.close();
      released = true;
      const second = await capture();
      expect(second.result?.isError).toBe(true);
      expect(JSON.parse(second.result?.content?.[0]?.text ?? "{}")).toEqual({ error: STORE_BUSY_MESSAGE });
      // Everything the server said: the upgrade starts, then the busy store. No line
      // promises how tools wait.
      expect(DEFERRED_UPGRADE_START_LINE).toBeTypeOf("string");
      expect(await linesOnce(server.stderr, 2)).toEqual([
        `[facthouse] ${DEFERRED_UPGRADE_START_LINE}`,
        "[facthouse] database is locked",
      ]);
    } finally {
      if (!released) {
        holder.exec("ROLLBACK");
        holder.close();
      }
    }
    for (const c of children.splice(0)) await stopChild(c);
    expect(storeFormat(file)).toBe(35);
  }, 90_000);

  /**
   * Starts a server on an older store, lets the upgrade finish, and pauses it
   * at its self-entity write; this process then holds the store's write lock,
   * so that write meets a busy store and the server retries it.
   */
  async function upgradedThenBusy(name: string) {
    const { file, env } = await makeStore("older");
    const trigger = path.join(root!, "window-over");
    const reached = path.join(root!, "self-entity-reached");
    const resume = path.join(root!, "self-entity-resume");
    const stopper = { trigger: path.join(root!, "stop-now"), callRead: path.join(root!, "call-read") };
    const server = rawServer(env, clockJumpPreload(trigger, { pauseSelfEntity: { reached, resume }, stop: stopper }));
    const init = await server.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name, version: "1.0.0" },
    });
    expect(init.result).toBeDefined();
    server.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    // The upgrade runs unhindered and finishes; the server is about to write its self entity.
    await waitFor(() => existsSync(reached), "the server reached its self-entity write");
    // State pin, read from the store itself: the upgrade has finished.
    expect(storeFormat(file)).toBeGreaterThan(35);
    // Another app takes the write lock now, so that write meets a busy store.
    const holder = new DatabaseSync(file);
    holder.exec("BEGIN IMMEDIATE");
    holders.push(holder);
    writeFileSync(resume, "");
    // The server said so before the pause, but stderr is its own pipe: the line
    // can reach this process after the marker file, and a write still queued in
    // the server finishes only once its thread runs again (after the resume).
    await waitFor(() => /Store upgraded/.test(server.stderr()), "the server said the store was upgraded");
    const capture = () =>
      server.request("tools/call", { name: "capture_fact", arguments: { content: "The user prefers green tea." } });
    return { file, server, trigger, capture, stopper };
  }

  it("upgrade finished, self-entity write busy: a waiting tool is told the store is not ready, not that it is upgrading", async () => {
    const { server, trigger, capture } = await upgradedThenBusy("busy-self-entity");

    // Inside the window: the tool waits its while, then is told to try again.
    const during = await capture();
    expect(during.result?.isError, server.stderr()).toBe(true);
    const duringText = JSON.parse(during.result?.content?.[0]?.text ?? "{}") as { error?: string };
    expect(UPGRADING_MESSAGE).toBeTypeOf("string");
    expect(duringText).toEqual({ error: UPGRADING_MESSAGE });
    expect(duringText.error).not.toMatch(/upgrad/i);

    // The window runs out: refused for the server's life.
    writeFileSync(trigger, "");
    const after = await capture();
    expect(JSON.parse(after.result?.content?.[0]?.text ?? "{}")).toEqual({ error: STORE_BUSY_MESSAGE });
    expect(DEFERRED_UPGRADE_START_LINE).toBeTypeOf("string");
    expect(await linesOnce(server.stderr, 3)).toEqual([
      `[facthouse] ${DEFERRED_UPGRADE_START_LINE}`,
      expect.stringMatching(/^\[facthouse\] Store upgraded; a copy from before is at \S+\.db\.$/),
      "[facthouse] database is locked",
    ]);
  }, 120_000);

  it("upgrade finished, self-entity write busy, then the server stops: the waiting tool is told it stopped, not that an upgrade is left", async () => {
    const { file, server, capture, stopper } = await upgradedThenBusy("busy-self-entity-stop");
    const waiting = capture();
    // Stop only once the server has read the call, so it is waiting on the gate.
    await waitFor(() => existsSync(stopper.callRead), "the server read the tool call");
    writeFileSync(stopper.trigger, "");
    const reply = await within(waiting, CEILING_MS);
    expect(reply, "the waiting tool call was not answered after the stop").not.toBe("timeout");
    const answered = reply as RpcReply;
    expect(answered.result?.isError, server.stderr()).toBe(true);
    const text = JSON.parse(answered.result?.content?.[0]?.text ?? "{}") as { error?: string };
    expect(STOPPING_MESSAGE).toBeTypeOf("string");
    expect(text).toEqual({ error: STOPPING_MESSAGE });
    expect(text.error).not.toMatch(/upgrad/i);
    // State pin: the upgrade had finished before the stop.
    expect(storeFormat(file)).toBeGreaterThan(35);
  }, 120_000);

  it("a stop before the upgrade's first turn: the tool that started it is told the server is stopping", async () => {
    const { file, env } = await makeStore("older");
    const callRead = path.join(root!, "call-read");
    const server = rawServer(
      env,
      clockJumpPreload(path.join(root!, "window-over"), {
        stop: { trigger: path.join(root!, "never"), callRead, afterCall: true },
      }),
    );
    const init = await server.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "stop-before-upgrade", version: "1.0.0" },
    });
    expect(init.result).toBeDefined();
    // No `initialized`: the call is what starts the upgrade, and the stop lands
    // one turn later, before the upgrade's first turn.
    const reply = await within(
      server.request("tools/call", { name: "capture_fact", arguments: { content: "The user prefers green tea." } }),
      CEILING_MS,
    );
    expect(reply, "the tool call was not answered after the stop").not.toBe("timeout");
    const answered = reply as RpcReply;
    expect(existsSync(callRead)).toBe(true);
    expect(answered.result?.isError, server.stderr()).toBe(true);
    expect(STOPPING_MESSAGE).toBeTypeOf("string");
    expect(JSON.parse(answered.result?.content?.[0]?.text ?? "{}")).toEqual({ error: STOPPING_MESSAGE });
    // State pin: the stop came before any attempt, so nothing was said and the store is unchanged.
    expect(facthouseLines(server.stderr())).toEqual([]);
    for (const c of children.splice(0)) await stopChild(c);
    expect(storeFormat(file)).toBe(35);
  }, 90_000);

  it("a new store another app holds while the server starts: the same sentence, and it stays true", async () => {
    const { file, env } = await makeStore("none");
    // Another app is making the store and holds its write lock.
    const holder = new DatabaseSync(file);
    holder.exec("PRAGMA journal_mode = WAL");
    holder.exec("BEGIN IMMEDIATE");
    holder.exec("CREATE TABLE other_app (x)");
    let released = false;
    try {
      const server = rawServer(env);
      const init = await server.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "busy-at-start", version: "1.0.0" },
      });
      expect(init.result, server.stderr()).toBeDefined();
      server.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const stats = () => server.request("tools/call", { name: "get_stats", arguments: {} });

      const first = await stats();
      expect(first.result?.isError, server.stderr()).toBe(true);
      const firstText = JSON.parse(first.result?.content?.[0]?.text ?? "{}") as { error?: string };
      expect(firstText).toEqual({ error: STORE_BUSY_MESSAGE });
      expect(firstText.error).not.toMatch(/try again|upgrad/i);

      holder.exec("ROLLBACK");
      holder.close();
      released = true;
      const second = await stats();
      expect(second.result?.isError).toBe(true);
      expect(JSON.parse(second.result?.content?.[0]?.text ?? "{}")).toEqual({ error: STORE_BUSY_MESSAGE });
    } finally {
      if (!released) {
        holder.exec("ROLLBACK");
        holder.close();
      }
    }
  }, 90_000);
});
