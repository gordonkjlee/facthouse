/**
 * fix/busy-window-message: what a tool says once the server has stopped
 * waiting for a busy store.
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
import { STORE_BUSY_MESSAGE } from "../../src/db/store-open.js";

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

/** Kill a server and wait until it has gone: on Windows its open store blocks removing the folder until then. */
async function stop(c: ChildProcess): Promise<void> {
  if (c.exitCode !== null || c.signalCode !== null) return;
  const gone = new Promise<void>((resolve) => c.once("exit", () => resolve()));
  c.kill("SIGKILL");
  await gone;
}

afterEach(async () => {
  for (const c of children.splice(0)) await stop(c);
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

/** Test-only seam: `Date.now()` reads `JUMP_MS` ahead from the moment `trigger` exists. */
function clockJumpPreload(trigger: string): string {
  const preload = path.join(root!, "clock-jump.mjs");
  writeFileSync(
    preload,
    `import { existsSync } from "node:fs";\n` +
      `const realNow = Date.now;\n` +
      `let jumped = false;\n` +
      `Date.now = () => { if (!jumped && existsSync(${JSON.stringify(trigger)})) jumped = true; return realNow() + (jumped ? ${JUMP_MS} : 0); };\n`,
  );
  return pathToFileURL(preload).href;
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
    } finally {
      if (!released) {
        holder.exec("ROLLBACK");
        holder.close();
      }
    }
    for (const c of children.splice(0)) await stop(c);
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
