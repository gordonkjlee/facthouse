#!/usr/bin/env node
/**
 * A released Facthouse from before the store's write guard, against a store
 * this build created: it must start, answer a read, and fail to save.
 *
 * Needs a build (dist/) and the network (it installs the published 0.49.2
 * into a temporary folder). CI runs it as its own job; the normal suite does
 * not touch the network.
 *
 *   node scripts/old-engine-check.mjs [version]
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const OLD = process.argv[2] ?? "0.49.2";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist", "cli", "index.js");
const work = mkdtempSync(path.join(tmpdir(), "facthouse-old-engine-"));
const store = path.join(work, "store");
const oldPrefix = path.join(work, "old");

/** Environment with no store selected from the runner's own shell. */
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (key.startsWith("FACTHOUSE_")) delete env[key];
  }
  // No model calls from either engine during this check.
  env.FACTHOUSE_PROVIDER = "heuristic";
  return env;
}

function run(cmd, args, opts = {}) {
  // npm is a .cmd shim on Windows; node itself is not.
  const shell = cmd === "npm" && process.platform === "win32";
  const result = spawnSync(cmd, args, { encoding: "utf-8", shell, ...opts });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited ${result.status}\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

function fail(message) {
  console.error(`old-engine check FAILED: ${message}`);
  process.exitCode = 1;
}

async function connect(serverEntry) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, "--data", store],
    env: cleanEnv(),
    stderr: "pipe",
  });
  const client = new Client({ name: "old-engine-check", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

/**
 * Everything an old engine could have changed: the schema version, the
 * stamps and history, and the row count of every base table. Read through a
 * read-only connection.
 */
function snapshot() {
  const db = new DatabaseSync(path.join(store, "memory.db"), { readOnly: true });
  try {
    const out = { user_version: db.prepare("PRAGMA user_version").get().user_version };
    out.store_meta = db.prepare("SELECT key, value FROM store_meta ORDER BY key").all();
    const tables = db
      .prepare("PRAGMA table_list")
      .all()
      .filter((t) => t.schema === "main" && t.type === "table" && !t.name.startsWith("sqlite_"))
      .map((t) => t.name)
      .sort();
    out.rows = Object.fromEntries(
      tables.map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n]),
    );
    return JSON.stringify(out);
  } finally {
    db.close();
  }
}

/** The ways a release from before the guard reports a refused save. */
const REFUSALS = [/no such function: update_facthouse_engine_schema_check/, /No active session/];

function text(result) {
  return (result.content ?? []).map((c) => c.text ?? "").join("\n");
}

try {
  // 1. A store at this build's format, with one fact saved by this build.
  run(process.execPath, [cli, "init", store, "--yes"], { env: cleanEnv() });
  const fresh = await connect(path.join(root, "dist", "index.js"));
  const saved = await fresh.callTool({
    name: "capture_fact",
    arguments: { content: "Alex prefers green tea in the afternoon." },
  });
  if (saved.isError) fail(`this build could not save to its own store: ${text(saved)}`);
  await fresh.close();

  const before = snapshot();

  // 2. The released version, from npm.
  run("npm", ["install", "--prefix", oldPrefix, "--no-audit", "--no-fund", `@facthouse/mcp@${OLD}`]);
  const oldEntry = path.join(oldPrefix, "node_modules", "@facthouse", "mcp", "dist", "index.js");

  // 3. It starts, reads, and cannot save.
  const old = await connect(oldEntry);
  const found = await old.callTool({ name: "search_knowledge", arguments: { query: "green tea" } });
  if (found.isError) fail(`${OLD} could not read: ${text(found)}`);
  else if (!text(found).includes("green tea")) fail(`${OLD} read nothing: ${text(found)}`);
  const write = await old.callTool({
    name: "capture_fact",
    arguments: { content: "Alex moved to Leeds." },
  });
  // The old engine cannot even save its session row, so its capture fails
  // with whichever error it meets first ("no such function:
  // update_facthouse_engine_schema_check", or no active session). What
  // matters is that it fails and that nothing lands (step 4).
  const said = text(write);
  if (!write.isError) fail(`${OLD} was not stopped from saving: ${said}`);
  else if (!REFUSALS.some((r) => r.test(said))) fail(`${OLD} refused with an unexpected text: ${said}`);
  else console.log(`${OLD} capture_fact refused: ${said}`);
  const logged = await old.callTool({
    name: "log_event",
    arguments: { role: "user", event_type: "message", content: "Alex moved to Leeds." },
  });
  if (!logged.isError) fail(`${OLD} log_event was not stopped: ${text(logged)}`);
  else if (!REFUSALS.some((r) => r.test(text(logged)))) {
    fail(`${OLD} log_event refused with an unexpected text: ${text(logged)}`);
  }
  else console.log(`${OLD} log_event refused: ${text(logged)}`);
  await old.close();

  // 4. Nothing it tried reached the store: every table, the stamps and the
  // schema are exactly as before it started.
  const after0 = snapshot();
  if (after0 !== before) fail(`${OLD} changed the store:\nbefore ${before}\nafter  ${after0}`);
  const after = await connect(path.join(root, "dist", "index.js"));
  const leeds = await after.callTool({ name: "search_knowledge", arguments: { query: "Leeds" } });
  if (text(leeds).includes("Leeds")) fail(`a save from ${OLD} reached the store`);
  await after.close();

  if (!process.exitCode) console.log(`old-engine check passed: ${OLD} reads, cannot save.`);
} catch (err) {
  fail(err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    // Windows may still hold a handle; the temp folder is the runner's.
  }
}
