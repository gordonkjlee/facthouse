/**
 * The built MCP server over stdio when its session could not be started.
 *
 * Trigger: another connection holds the store's write lock (BEGIN IMMEDIATE)
 * past the busy timeout while the server writes its session row after the
 * handshake: the same thing a long write by another Facthouse process does.
 * The server opens and answers `initialize` without writing, so only the
 * session start fails.
 *
 * The session_start moment is turned off in these stores: on a busy store its
 * run freezes the server on its own (an existing behaviour on main, measured
 * ~11 s), which would hide what the session start itself costs.
 *
 * Every tool that needs the session must then say why, in one JSON shape,
 * naming no call the assistant cannot make; a capture's start attempt waits
 * only a short busy wait, so a read sent alongside it is not held for
 * seconds; once the store is free, the next capture starts the session (one
 * row, the client the server measured).
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { withoutStoreEnv } from "../helpers/cli-env.js";
import { StdioServers, stopChild } from "../helpers/stdio-servers.js";

const { SCHEMA_VERSION } = await import("../../src/db/schema-version.js");
const { SQLITE_BUSY_TIMEOUT_MS } = await import("../../src/db/connection.js");
const { STORE_GUARD_FUNCTION } = await import("../../src/db/store-guard.js");

const SERVER = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const runnable = existsSync(SERVER) && existsSync(CLI);

const CLIENT_NAME = "no-session-client";

let root: string | undefined;
const servers = new StdioServers();
/** Servers a test spawned itself: stopped and waited on before the folder goes, even after a timeout. */
const children: ChildProcess[] = [];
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
  await servers.closeAll();
  for (const c of children.splice(0)) await stopChild(c);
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
  const configPath = path.join(data, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf-8")) as {
    consolidation?: { triggers?: string[] };
  };
  config.consolidation = { ...(config.consolidation ?? {}), triggers: ["manual"] };
  writeFileSync(configPath, JSON.stringify(config, null, 2));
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
  await servers.connect(client, transport);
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
  it("capture_fact, log_event and get_events say why, in one JSON shape, and a read sent alongside an attempt is not held", async () => {
    const { env, data } = setUp();
    holdWriteLock(data);
    const { client } = await connectAndFailStart(env);

    // A capture (which attempts a start) and a search sent together.
    const t0 = Date.now();
    const capture = client
      .callTool({ name: "capture_fact", arguments: { content: "The user prefers green tea in the afternoon." } })
      .then((r) => ({ r, ms: Date.now() - t0 }));
    const search = client
      .callTool({ name: "search_knowledge", arguments: { query: "green tea" } })
      .then((r) => ({ r, ms: Date.now() - t0 }));
    const [captured, found] = await Promise.all([capture, search]);
    expect(isError(found.r), text(found.r)).toBe(false);
    // The attempt waits only its short busy wait: neither answer takes a busy timeout.
    expect(found.ms).toBeLessThan(SQLITE_BUSY_TIMEOUT_MS / 2);
    expect(captured.ms).toBeLessThan(SQLITE_BUSY_TIMEOUT_MS / 2);
    expect(errorOf(captured.r)).toBe(
      "The session could not be started: another app was changing this store. " +
        "This fact was not saved; calling capture_fact again can save it. " +
        "If calling it again does not save it, tell the person.",
    );

    const logged = await timed(() =>
      client.callTool({ name: "log_event", arguments: { event_type: "message", role: "user", content: "hello" } }),
    );
    expect(logged.ms).toBeLessThan(SQLITE_BUSY_TIMEOUT_MS / 2);
    expect(errorOf(logged.result)).toBe(
      "The session could not be started: another app was changing this store. " +
        "This line was not saved; calling log_event again can save it. " +
        "If calling it again does not save it, tell the person.",
    );

    const events = await timed(() => client.callTool({ name: "get_events", arguments: {} }));
    expect(events.ms).toBeLessThan(SQLITE_BUSY_TIMEOUT_MS / 2);
    expect(errorOf(events.result)).toBe(
      "The session could not be started: another app was changing this store. " +
        "No lines were read; saving a fact or line with capture_fact or log_event can start the session.",
    );
  }, 90_000);

  it("the next capture after the store is free starts the session, once, for the measured client", async () => {
    const { env, data } = setUp();
    const raw = holdWriteLock(data);
    const { client } = await connectAndFailStart(env);
    raw.exec("ROLLBACK");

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
  }, 90_000);

  it("a store busy for a second when the client connects still gets its session, as before", async () => {
    // The connect-time start stamps `started_at` just before the INSERT that
    // waits on the lock (createSession), and nothing else writes the session
    // first here (no tool is called until the store is free). So a row
    // started before the rollback is a start that waited on the lock; one
    // started after it never met the lock (a server slow to begin), which
    // proves nothing either way: try again on a fresh store, at most three
    // times. Only three slow starts in a row leave nothing to judge.
    let waited = false;
    for (let attempt = 0; attempt < 3 && !waited; attempt++) {
      if (attempt > 0) {
        await servers.closeAll();
        for (const l of locks.splice(0)) l.close();
        rmSync(root!, { recursive: true, force: true });
      }
      const { env, data } = setUp();
      const raw = holdWriteLock(data);
      const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "ignore" });
      const client = new Client({ name: CLIENT_NAME, version: "1.0.0" }, { capabilities: {} });
      await servers.connect(client, transport);
      // The start at connect is waiting on the lock; free the store a second later.
      await new Promise((r) => setTimeout(r, 1_000));
      const rollbackAt = Date.now();
      raw.exec("ROLLBACK");

      const context = await client.callTool({ name: "get_session_context", arguments: {} });
      expect(isError(context), text(context)).toBe(false);
      const sessionId = (JSON.parse(text(context)) as { session_id: string | null }).session_id;
      expect(sessionId).not.toBeNull();
      const rows = raw.prepare("SELECT id, source_tool, started_at FROM sessions").all() as Array<{
        id: string;
        source_tool: string | null;
        started_at: string;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(sessionId);
      expect(rows[0].source_tool).toBe(CLIENT_NAME);
      waited = Date.parse(rows[0].started_at) < rollbackAt;
    }
    // Precondition: the start really met the held lock and waited it out.
    expect(waited, "the session start never began while the store was busy").toBe(true);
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
    await servers.connect(client, transport);

    // The gate's sentence, as capture_fact gets it.
    const gate = errorOf(
      await client.callTool({ name: "capture_fact", arguments: { content: "The user moved to Leeds." } }),
    );
    expect(gate).toMatch(/can read it but not change it/);
    const events = await client.callTool({ name: "get_events", arguments: {} });
    expect(errorOf(events)).toBe(gate);
  }, 60_000);

  it("a client that has not said it is ready is told the session has not started, and to tell the person if it keeps happening", async () => {
    const { env } = setUp();
    const child = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "ignore"] });
    children.push(child);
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
      expect(errorOf(result)).toBe(
        "The session has not started: the AI tool has not finished connecting to Facthouse. " +
          "This line was not saved. If this keeps happening, tell the person; restarting the AI tool may help.",
      );
    } finally {
      await stopChild(child);
    }
  }, 60_000);
});
