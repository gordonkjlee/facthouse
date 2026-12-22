/**
 * fix/compaction-after-threshold — on the surface a hook uses.
 *
 * The built server on a synthetic store; `facthouse notify threshold` arrives
 * inside the throttle window that the server's session_start run opened, then
 * `facthouse notify compaction`. The compaction must integrate the pending
 * facts. Before the fix the throttled threshold left the scheduler holding a
 * settled promise, every later moment was handed its `null`, and the facts
 * stayed pending until someone called the `consolidate` tool.
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const SERVER = path.resolve(fileURLToPath(new URL("../../dist/index.js", import.meta.url)));
const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));
const runnable = existsSync(SERVER) && existsSync(CLI);

let root: string;
let store: string;
let env: Record<string, string>;
let client: Client | null = null;

function count(sql: string): number {
  const db = new DatabaseSync(path.join(store, "memory.db"), { readOnly: true });
  try {
    return Number((db.prepare(sql).get() as { n: number | bigint }).n);
  } finally {
    db.close();
  }
}
const pending = () =>
  count("SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL");
const runs = () => count("SELECT COUNT(*) AS n FROM consolidations");

function cli(...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`${args[0]} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

/** Wait on what the store records, never on a fixed sleep. */
async function until(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

beforeEach(() => {
  if (!runnable) return;
  root = mkdtempSync(path.join(tmpdir(), "fh-compaction-after-threshold-"));
  store = path.join(root, "store");
  env = {};
  for (const [k, v] of Object.entries(withoutStoreEnv())) if (v !== undefined) env[k] = v;
  Object.assign(env, {
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    // No model: the built-in rules extract and integrate.
    FACTHOUSE_PROVIDER: "heuristic",
  });
  delete env.FACTHOUSE_DATA;
});

afterEach(async () => {
  if (!runnable) return;
  await client?.close().catch(() => undefined);
  client = null;
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!runnable)("notify compaction after notify threshold (built server)", () => {
  it("integrates the pending facts", async () => {
    cli("init", store, "--yes");
    // Lines recorded before the server starts (no server to notify), so the
    // session_start run has work and leaves a consolidations row when it ends.
    for (let i = 0; i < 3; i++) {
      cli("record", "--content", `The user lives in Exampletown ${i}.`, "--data", store);
    }

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...env, FACTHOUSE_DATA: store },
      stderr: "ignore",
    });
    client = new Client({ name: "repro", version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);
    // The row is written inside session_start's run, a moment before the run
    // ends and starts the throttle window. The notify below is a fresh Node
    // process (hundreds of ms) against that gap (microseconds), so the
    // threshold lands inside the window. If the margin were ever lost, this
    // test would pass on the buggy build, never fail on a good one; the unit
    // tests in tests/scheduler.test.ts hold the behaviour deterministically.
    expect(await until(() => runs() >= 1, 20_000), "session_start ran").toBe(true);
    const runsAfterStart = runs();

    for (let i = 0; i < 8; i++) {
      const r: any = await client.callTool({
        name: "capture_fact",
        arguments: { content: `The user owns synthetic widget number ${i}.` },
      });
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    }
    expect(pending()).toBe(8);

    // Inside the two-minute window session_start opened: refused, no run.
    expect(JSON.parse(cli("notify", "threshold", "--data", store))).toEqual({
      delivered: true,
      moment: "threshold",
    });
    expect(JSON.parse(cli("notify", "compaction", "--data", store))).toEqual({
      delivered: true,
      moment: "compaction",
    });

    expect(await until(() => pending() === 0, 20_000), "compaction integrated").toBe(true);
    expect(runs()).toBeGreaterThan(runsAfterStart);
  }, 60_000);
});
