/**
 * The built MCP server over stdio when its session could not be started.
 *
 * Trigger: another connection holds the store's write lock (BEGIN IMMEDIATE)
 * past the busy timeout while the server writes its session row after the
 * handshake: the same thing a long write by another Facthouse process does.
 * The server opens and answers `initialize` without writing, so only the
 * session start fails.
 *
 * Every tool that needs the session must then say why, in one JSON shape,
 * naming no call the assistant cannot make, at once while the retry spacing
 * runs (no busy wait, and a read beside it is not held); once the store is
 * free and the spacing has passed, the next call starts the session (one row,
 * the client the server measured).
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { SCHEMA_VERSION } = await import("../../src/db/schema-version.js");
const { SQLITE_BUSY_TIMEOUT_MS } = await import("../../src/db/connection.js");
const { STORE_GUARD_FUNCTION } = await import("../../src/db/store-guard.js");
const sessionMod = await import("../../src/tools/session-manager.js");
/** The design's named constant; absent until the fix (the last test pins it). */
const EXPORTED_SPACING = (sessionMod as Record<string, unknown>).SESSION_RETRY_SPACING_MS;

const SERVER = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const runnable = existsSync(SERVER) && existsSync(CLI);

const CLIENT_NAME = "no-session-client";

let root: string | undefined;
const clients: Client[] = [];
const locks: DatabaseSync[] = [];

afterEach(async () => {
  for (const raw of locks.splice(0)) {
    try {
      if (raw.isTransaction) raw.exec("ROLLBACK");
      raw.close();
    } catch {
      // already closed
    }
  }
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/** A fresh store in one temp folder, with a home of its own. */
function setUp(): { env: Record<string, string>; data: string } {
  root = mkdtempSync(path.join(tmpdir(), "fh-no-session-"));
  const home = path.join(root, "home");
  mkdirSync(home);
  const data = path.join(root, "store");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(withoutStoreEnv(process.env))) {
    if (v !== undefined && !k.startsWith("CLAUDE_")) env[k] = v;
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    FACTHOUSE_DATA: data,
    FACTHOUSE_PROVIDER: "heuristic",
  });
  const init = spawnSync(process.execPath, [CLI, "init", data, "--yes"], { env, encoding: "utf-8" });
  expect(init.status, init.stderr).toBe(0);
  return { env, data };
}

/** Hold the store's write lock from another connection. */
function holdWriteLock(data: string): DatabaseSync {
  const raw = new DatabaseSync(path.join(data, "memory.db"));
  locks.push(raw);
  raw.exec("BEGIN IMMEDIATE");
  return raw;
}

/** Connect, then wait until the server has reported its session start failed. */
async function connectAndFailStart(env: Record<string, string>): Promise<{ client: Client; failedAt: number }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env,
    stderr: "pipe",
  });
  let stderr = "";
  const failed = new Promise<void>((resolve) => {
    transport.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
      if (/Could not start the session/.test(stderr)) resolve();
    });
  });
  const client = new Client({ name: CLIENT_NAME, version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  clients.push(client);
  await failed;
  return { client, failedAt: Date.now() };
}

/** Time one call. */
async function timed<T>(call: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const t0 = Date.now();
  const result = await call();
  return { result, ms: Date.now() - t0 };
}

const text = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "");
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

/** The one error shape: `{"error": "<sentence>"}` with isError. */
function errorOf(r: unknown): string {
  expect(isError(r), text(r)).toBe(true);
  let parsed: unknown;
  expect(() => (parsed = JSON.parse(text(r))), `not JSON: ${text(r)}`).not.toThrow();
  const error = (parsed as { error?: unknown }).error;
  expect(typeof error, text(r)).toBe("string");
  return error as string;
}

describe.skipIf(!runnable)("MCP tools after the session could not be started", () => {
  it("capture_fact, log_event and get_events say why at once, in one JSON shape, and a read beside them is not held", async () => {
    const { env, data } = setUp();
    holdWriteLock(data);
    const { client } = await connectAndFailStart(env);

    const calls: Array<[string, () => Promise<unknown>, RegExp]> = [
      [
        "capture_fact",
        () => client.callTool({ name: "capture_fact", arguments: { content: "The user prefers green tea in the afternoon." } }),
        /This fact was not saved; calling capture_fact again in \d+ seconds? can save it\./,
      ],
      [
        "log_event",
        () => client.callTool({ name: "log_event", arguments: { event_type: "message", role: "user", content: "hello" } }),
        /This line was not saved; calling log_event again in \d+ seconds? can save it\./,
      ],
      [
        "get_events",
        () => client.callTool({ name: "get_events", arguments: {} }),
        /calling get_events again in \d+ seconds?/,
      ],
    ];
    for (const [name, call, says] of calls) {
      const { result, ms } = await timed(call);
      const error = errorOf(result);
      expect(error, name).toMatch(/^The session could not be started: another app was changing this store\./);
      expect(error, name).toMatch(says);
      // No call the assistant cannot make, and no CLI command, in tool text.
      expect(error, name).not.toMatch(/startSession|\bfacthouse\s+[a-z]/);
      // Inside the spacing: no attempt, so no busy wait.
      expect(ms, name).toBeLessThan(SQLITE_BUSY_TIMEOUT_MS / 2);
    }
    const { result: found, ms } = await timed(() =>
      client.callTool({ name: "search_knowledge", arguments: { query: "green tea" } }),
    );
    expect(isError(found), text(found)).toBe(false);
    expect(ms).toBeLessThan(SQLITE_BUSY_TIMEOUT_MS / 2);
  }, 90_000);

  it("the next call after the store is free starts the session, once, for the measured client", async () => {
    const { env, data } = setUp();
    const raw = holdWriteLock(data);
    const { client, failedAt } = await connectAndFailStart(env);
    raw.exec("ROLLBACK");
    // Past the spacing that follows the failed start (no wait while the
    // constant is missing: the calls below then fail on the bug itself).
    const spacing = typeof EXPORTED_SPACING === "number" ? EXPORTED_SPACING : 0;
    const left = failedAt + spacing + 500 - Date.now();
    if (left > 0) await new Promise((r) => setTimeout(r, left));

    const saved = await client.callTool({
      name: "capture_fact",
      arguments: { content: "The user prefers green tea in the afternoon." },
    });
    expect(isError(saved), text(saved)).toBe(false);
    const logged = await client.callTool({
      name: "log_event",
      arguments: { event_type: "message", role: "user", content: "hello" },
    });
    expect(isError(logged), text(logged)).toBe(false);
    const events = await client.callTool({ name: "get_events", arguments: {} });
    expect(isError(events), text(events)).toBe(false);
    const listed = JSON.parse(text(events)) as { session_id: string; events: Array<{ content: string }> };
    expect(listed.events.map((e) => e.content)).toContain("hello");

    const rows = raw.prepare("SELECT id, source_tool FROM sessions").all() as Array<{
      id: string;
      source_tool: string | null;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].source_tool).toBe(CLIENT_NAME);
    expect(listed.session_id).toBe(rows[0].id);
    expect((JSON.parse(text(saved)) as { session_id: string }).session_id).toBe(rows[0].id);
    expect(typeof EXPORTED_SPACING).toBe("number");
  }, 120_000);

  it("get_events on a store this build may only read answers the store's own sentence, in the same shape", async () => {
    const { env, data } = setUp();
    // A newer Facthouse (format above this build) upgraded the store.
    const raw = new DatabaseSync(path.join(data, "memory.db"));
    raw.function(STORE_GUARD_FUNCTION, () => 999);
    raw.prepare(`UPDATE store_meta SET value = ? WHERE key = 'min_write_schema'`).run(String(SCHEMA_VERSION + 1));
    raw.close();

    const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "ignore" });
    const client = new Client({ name: CLIENT_NAME, version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);
    clients.push(client);

    // The gate's sentence, as capture_fact gets it.
    const gate = errorOf(
      await client.callTool({ name: "capture_fact", arguments: { content: "The user moved to Leeds." } }),
    );
    expect(gate).toMatch(/can read it but not change it/);
    const events = await client.callTool({ name: "get_events", arguments: {} });
    expect(errorOf(events)).toBe(gate);
  }, 60_000);

  it("a client that never says it is ready is told the session will not start on this connection", async () => {
    const { env } = setUp();
    const child = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "ignore"] });
    try {
      let buffer = "";
      const replies = new Map<number, unknown>();
      const waiters = new Map<number, (v: unknown) => void>();
      child.stdout.on("data", (chunk) => {
        buffer += String(chunk);
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number; result?: unknown };
          if (typeof msg.id === "number") {
            replies.set(msg.id, msg.result);
            waiters.get(msg.id)?.(msg.result);
          }
        }
      });
      const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + "\n");
      const request = (id: number, method: string, params: object) =>
        new Promise<unknown>((resolve) => {
          waiters.set(id, resolve);
          send({ jsonrpc: "2.0", id, method, params });
        });
      await request(1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: CLIENT_NAME, version: "1.0.0" },
      });
      // No notifications/initialized.
      const result = await request(2, "tools/call", {
        name: "log_event",
        arguments: { event_type: "message", role: "user", content: "hello" },
      });
      const error = errorOf(result);
      expect(error).toMatch(/not finished connecting/);
      expect(error).toMatch(/will not change on this connection/);
      expect(error).toMatch(/Tell the person/);
      expect(error).not.toMatch(/startSession|\bfacthouse\s+[a-z]/);
    } finally {
      // Wait for the exit: on Windows the store's files stay locked until then.
      const exited = new Promise<void>((r) => child.once("exit", () => r()));
      child.kill();
      await exited;
    }
  }, 60_000);
});
