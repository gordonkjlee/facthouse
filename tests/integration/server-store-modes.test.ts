/**
 * The built MCP server against stores it must treat differently: an older
 * store it upgrades after the handshake (a tool waits a while for it, then works), and a store
 * a newer Facthouse upgraded (reads work, saves are refused with the reason).
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase, closeDatabase, pragmaWrite } = await import("../../src/db/connection.js");
const { MIGRATIONS, getSchemaVersion } = await import("../../src/db/schema.js");
const { SCHEMA_VERSION } = await import("../../src/db/schema-version.js");
const { STORE_GUARD_FUNCTION } = await import("../../src/db/store-guard.js");

const SERVER = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const runnable = existsSync(SERVER) && existsSync(CLI);

let root: string | undefined;
const clients: Client[] = [];
/** One per server started: settles when that child has ended and its pipes have closed. */
const exits: Array<Promise<void>> = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  // The client's close returns once it has sent the last of its stop signals,
  // not when the server has gone (it waits at most 2 s per step). Windows
  // refuses to remove a file a live process holds open (EPERM), so the folder
  // goes only after every server this test started has ended.
  await Promise.all(exits.splice(0));
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/**
 * Connect a client to the built server. `log` receives, in order, every
 * stderr chunk and a "connected" marker when `initialize` has been answered.
 */
async function connect(dataDir: string, log?: string[]): Promise<Client> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(withoutStoreEnv(process.env))) if (v !== undefined) env[k] = v;
  env.FACTHOUSE_DATA = dataDir;
  env.FACTHOUSE_PROVIDER = "heuristic";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env,
    stderr: log ? "pipe" : "ignore",
  });
  if (log) transport.stderr?.on("data", (chunk) => log.push(`stderr:${String(chunk)}`));
  // The transport calls onclose on the child's "close" event; the client keeps
  // this handler and runs its own after it.
  exits.push(new Promise<void>((resolve) => (transport.onclose = resolve)));
  const client = new Client({ name: "store-modes", version: "1.0.0" }, { capabilities: {} });
  // Registered for closing before the handshake: a server still starting when
  // a test fails is stopped too, not only waited on.
  clients.push(client);
  await client.connect(transport);
  log?.push("connected");
  return client;
}

async function storeAt35(dir: string, rows = 0): Promise<void> {
  const db = openDatabase(path.join(dir, "memory.db"));
  for (const step of MIGRATIONS) {
    if (step.to > 35) break;
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = OFF");
    await db.transaction(() => step.apply(db, 0));
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = ON");
    await pragmaWrite(db, `user_version = ${step.to}`);
  }
  await db.transaction(async () => {
    for (let i = 0; i < rows; i += 1) {
      await db
        .prepare(
          `INSERT INTO session_events (id, client_session_id, sequence, event_type, role, content_type, content, created_at)
           VALUES (?, 'c', ?, 'message', 'user', 'text', ?, '2026-01-01T00:00:00.000Z')`,
        )
        .run(`e${i}`, i, `Alex said line ${i} about the garden, the tea and the weather.`);
    }
  });
  await closeDatabase(db);
}

const text = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "");

describe.skipIf(!runnable)("MCP server and the store's mode", () => {
  it("upgrades an older store after the handshake; the first tool waits for it", async () => {
    root = mkdtempSync(path.join(tmpdir(), "fh-server-upgrade-"));
    await storeAt35(root);

    const client = await connect(root);
    const saved = await client.callTool({
      name: "capture_fact",
      arguments: { content: "The user prefers green tea in the afternoon." },
    });
    expect((saved as { isError?: boolean }).isError, text(saved)).toBeFalsy();
    const found = await client.callTool({ name: "search_knowledge", arguments: { query: "green tea" } });
    expect(text(found)).toContain("green tea");

    const check = openDatabase(path.join(root, "memory.db"));
    try {
      expect(await getSchemaVersion(check)).toBe(SCHEMA_VERSION);
    } finally {
      await closeDatabase(check);
    }
    expect(readdirSync(path.join(root, "backups")).some((n) => n.startsWith("memory.v35."))).toBe(true);
  }, 60_000);

  it("reads but refuses to save on a store a newer Facthouse upgraded", async () => {
    root = mkdtempSync(path.join(tmpdir(), "fh-server-readonly-"));
    const init = spawnSync(process.execPath, [CLI, "init", root, "--yes"], {
      env: withoutStoreEnv(process.env),
      encoding: "utf-8",
    });
    expect(init.status, init.stderr).toBe(0);
    const first = await connect(root);
    const saved = await first.callTool({
      name: "capture_fact",
      arguments: { content: "The user prefers green tea in the afternoon." },
    });
    expect((saved as { isError?: boolean }).isError, text(saved)).toBeFalsy();
    await first.close();

    // A newer Facthouse (format above this build) upgraded the store.
    const raw = new DatabaseSync(path.join(root, "memory.db"));
    raw.function(STORE_GUARD_FUNCTION, () => 999);
    raw.prepare(`UPDATE store_meta SET value = ? WHERE key = 'min_write_schema'`).run(String(SCHEMA_VERSION + 1));
    raw
      .prepare(`UPDATE store_meta SET value = ? WHERE key = 'upgraded_by'`)
      .run(JSON.stringify([{ engine: "9.9.0", from: SCHEMA_VERSION, to: SCHEMA_VERSION + 1, at: new Date().toISOString() }]));
    raw.close();

    const client = await connect(root);
    const found = await client.callTool({ name: "search_knowledge", arguments: { query: "green tea" } });
    expect((found as { isError?: boolean }).isError).toBeFalsy();
    expect(text(found)).toContain("green tea");
    const refused = await client.callTool({
      name: "capture_fact",
      arguments: { content: "The user moved to Leeds." },
    });
    expect((refused as { isError?: boolean }).isError).toBe(true);
    expect(text(refused)).toContain("upgraded by Facthouse 9.9.0");
    expect(text(refused)).toContain("can read it but not change it");
  }, 60_000);

  it("answers initialize before it backs up and upgrades the store", async () => {
    root = mkdtempSync(path.join(tmpdir(), "fh-server-order-"));
    // Big enough that a copy and an upgrade take a noticeable moment.
    await storeAt35(root, 20_000);
    const log: string[] = [];
    const client = await connect(root, log);
    // The first tool waits for the upgrade, then works.
    const found = await client.callTool({ name: "get_stats", arguments: {} });
    expect((found as { isError?: boolean }).isError, text(found)).toBeFalsy();
    const connected = log.indexOf("connected");
    const upgraded = log.findIndex((l) => l.includes("Store upgraded"));
    expect(connected).toBeGreaterThanOrEqual(0);
    expect(upgraded, log.join("|")).toBeGreaterThan(connected);
  }, 120_000);

  it("waits out another app holding the store, then upgrades", async () => {
    root = mkdtempSync(path.join(tmpdir(), "fh-server-busy-"));
    await storeAt35(root);
    // Another app holds the write lock past one busy timeout (5 s).
    const holder = new DatabaseSync(path.join(root, "memory.db"));
    holder.exec("PRAGMA journal_mode = WAL");
    holder.exec("BEGIN IMMEDIATE");
    const release = setTimeout(() => {
      holder.exec("COMMIT");
      holder.close();
    }, 6_500);
    try {
      const client = await connect(root);
      const saved = await client.callTool({
        name: "capture_fact",
        arguments: { content: "The user prefers green tea in the afternoon." },
      });
      expect((saved as { isError?: boolean }).isError, text(saved)).toBeFalsy();
    } finally {
      clearTimeout(release);
      try {
        holder.exec("COMMIT");
        holder.close();
      } catch {
        // Already released.
      }
    }
    const check = openDatabase(path.join(root, "memory.db"));
    try {
      expect(await getSchemaVersion(check)).toBe(SCHEMA_VERSION);
    } finally {
      await closeDatabase(check);
    }
  }, 120_000);
});
