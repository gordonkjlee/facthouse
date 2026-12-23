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
 * naming no call the assistant cannot make; and once the store is free, the
 * next call starts the session (one row, the client the server measured).
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { SCHEMA_VERSION } = await import("../../src/db/schema-version.js");
const { STORE_GUARD_FUNCTION } = await import("../../src/db/store-guard.js");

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
async function connectAndFailStart(env: Record<string, string>): Promise<Client> {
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
  return client;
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
  it("capture_fact, log_event and get_events say why, in one JSON shape", async () => {
    const { env, data } = setUp();
    holdWriteLock(data);
    const client = await connectAndFailStart(env);

    const results = [
      await client.callTool({
        name: "capture_fact",
        arguments: { content: "The user prefers green tea in the afternoon." },
      }),
      await client.callTool({
        name: "log_event",
        arguments: { event_type: "message", role: "user", content: "hello" },
      }),
      await client.callTool({ name: "get_events", arguments: {} }),
    ];
    for (const r of results) {
      const error = errorOf(r);
      expect(error).toMatch(/^The session could not be started: /);
      expect(error).toMatch(/busy/i);
      // No call the assistant cannot make, and no CLI command, in tool text.
      expect(error).not.toMatch(/startSession|\bfacthouse\s+[a-z]/);
    }
  }, 90_000);

  it("the next call after the store is free starts the session, once, for the measured client", async () => {
    const { env, data } = setUp();
    const raw = holdWriteLock(data);
    const client = await connectAndFailStart(env);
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

  it("get_events on a store this build may only read says why, in the same shape", async () => {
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

    const events = await client.callTool({ name: "get_events", arguments: {} });
    const error = errorOf(events);
    expect(error).toMatch(/^The session could not be started: /);
    expect(error).toMatch(/can read it but not change it/);
    expect(error).not.toMatch(/startSession|\bfacthouse\s+[a-z]/);
  }, 60_000);
});
