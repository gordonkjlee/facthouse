/**
 * fix/extract-cap-overrun: every automatic run, and `consolidate` without
 * `--all`, extracts at most EXTRACT_CAP_EVENTS waiting lines (`--limit N`: N).
 *
 * A line with neither session column (an older store's, or one merged in by
 * `import --from`) is its own conversation; extract examines and declines it
 * without a model call. Before the fix those lines took no place under the
 * cap, so one run cleared every one of them ("Reading lines: 300 of 50").
 *
 * Real surfaces: the built CLI (`consolidate`, no flags and `--limit`) and
 * the built server's session-start run, on synthetic stores made by
 * `init --yes` inside one temp folder, home variables inside it, every
 * FACTHOUSE_* variable stripped, the heuristic provider (no model).
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { unexaminedEventCount } = await import("../../src/db/extract-watermarks.js");
const { EXTRACT_CAP_EVENTS } = await import("../../src/intelligence/steps.js");

const SERVER = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const runnable = existsSync(SERVER) && existsSync(CLI);

const CEILING_MS = 30_000;
const UNKEYED = EXTRACT_CAP_EVENTS + 10;

let root: string | undefined;
const clients: Client[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/** A heuristic store holding `unkeyed` lines with neither session column. */
async function makeStore(unkeyed: number): Promise<{ dataDir: string; env: Record<string, string> }> {
  root = mkdtempSync(path.join(tmpdir(), "fh-cap-overrun-"));
  const home = path.join(root, "home");
  const dataDir = path.join(root, "store");
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(withoutStoreEnv(process.env))) {
    // CLAUDE_CONFIG_DIR can name a real profile whose sources point at a real store.
    if (v !== undefined && !k.startsWith("FACTHOUSE_") && !k.startsWith("CLAUDE_")) env[k] = v;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = path.join(home, "AppData", "Roaming");
  env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  const init = spawnSync(process.execPath, [CLI, "init", dataDir, "--yes"], { env, encoding: "utf-8" });
  expect(init.status, init.stderr).toBe(0);
  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, any>;
  config.sources = [];
  config.intelligence = { ...config.intelligence, provider: "heuristic" };
  config.consolidation = { ...config.consolidation, triggers: ["session_start", "manual"] };
  writeFileSync(configPath, JSON.stringify(config, null, 2));

  const db = openDatabase(path.join(dataDir, "memory.db"));
  try {
    for (let i = 0; i < unkeyed; i++) {
      await insertEvent(db, {
        event_type: "message",
        role: "user",
        content: `The user said line ${i + 1}: Alex works at Acme`,
      });
    }
  } finally {
    await closeDatabase(db);
  }
  return { dataDir, env };
}

async function waiting(dataDir: string): Promise<number> {
  const db = openDatabase(path.join(dataDir, "memory.db"));
  try {
    return await unexaminedEventCount(db);
  } finally {
    await closeDatabase(db);
  }
}

function consolidate(dataDir: string, env: Record<string, string>, ...flags: string[]) {
  const r = spawnSync(process.execPath, [CLI, "consolidate", ...flags, "--data", dataDir], {
    env,
    encoding: "utf-8",
    timeout: CEILING_MS,
  });
  expect(r.status, r.stderr).toBe(0);
  return r;
}

describe.skipIf(!runnable)("extract cap on lines with no conversation", () => {
  it("consolidate with no flags reads at most the cap", async () => {
    const { dataDir, env } = await makeStore(UNKEYED);
    expect(await waiting(dataDir)).toBe(UNKEYED);

    const r = consolidate(dataDir, env);

    expect(await waiting(dataDir)).toBe(UNKEYED - EXTRACT_CAP_EVENTS);
    // Piped progress never claims more than the run's total.
    const reads = [...r.stdout.matchAll(/Reading lines: (\d+) of (\d+)/g)];
    expect(reads.length).toBeGreaterThan(0);
    for (const m of reads) expect(Number(m[1])).toBeLessThanOrEqual(Number(m[2]));
  });

  it("consolidate --limit N reads at most N, and --json counts what it read", async () => {
    const { dataDir, env } = await makeStore(UNKEYED);

    const r = consolidate(dataDir, env, "--limit", "20", "--json");

    expect(await waiting(dataDir)).toBe(UNKEYED - 20);
    const json = JSON.parse(r.stdout.slice(r.stdout.indexOf("{"))) as { eventsExamined: number };
    expect(json.eventsExamined).toBe(20);
  });

  it("the server's session-start run reads at most the cap", async () => {
    const { dataDir, env } = await makeStore(UNKEYED);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...env, FACTHOUSE_DATA: dataDir },
      stderr: "pipe",
    });
    const client = new Client({ name: "cap-overrun", version: "0" });
    clients.push(client);
    await client.connect(transport);

    // Wait for the run to record itself, then for the waiting count to settle.
    const started = Date.now();
    let ran = false;
    while (!ran && Date.now() - started < CEILING_MS) {
      await new Promise((r) => setTimeout(r, 200));
      ran = (await waiting(dataDir)) < UNKEYED;
    }
    expect(ran).toBe(true);
    await new Promise((r) => setTimeout(r, 1_500));

    expect(await waiting(dataDir)).toBe(UNKEYED - EXTRACT_CAP_EVENTS);
  });
});
