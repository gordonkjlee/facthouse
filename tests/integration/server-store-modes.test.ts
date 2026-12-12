/**
 * The built MCP server against stores it must treat differently: an older
 * store it upgrades after the handshake (tools wait, then work), and a store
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

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function connect(dataDir: string): Promise<Client> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(withoutStoreEnv(process.env))) if (v !== undefined) env[k] = v;
  env.FACTHOUSE_DATA = dataDir;
  env.FACTHOUSE_PROVIDER = "heuristic";
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "ignore" });
  const client = new Client({ name: "store-modes", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  clients.push(client);
  return client;
}

const text = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "");

describe.skipIf(!runnable)("MCP server and the store's mode", () => {
  it("upgrades an older store after the handshake; the first tool waits for it", async () => {
    root = mkdtempSync(path.join(tmpdir(), "fh-server-upgrade-"));
    const db = openDatabase(path.join(root, "memory.db"));
    for (const step of MIGRATIONS) {
      if (step.to > 35) break;
      if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = OFF");
      await db.transaction(() => step.apply(db, 0));
      if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = ON");
      await pragmaWrite(db, `user_version = ${step.to}`);
    }
    await closeDatabase(db);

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
});
