/**
 * fix/compaction-after-threshold — on the surface a hook uses.
 *
 * The built server on a synthetic store. A first `facthouse notify threshold`
 * runs extract and opens the two-minute throttle window; a second one arrives
 * inside that window and is refused; then `facthouse notify compaction`. The
 * compaction must integrate the pending facts. Before the fix the throttled
 * threshold left the scheduler holding a settled promise, every later moment
 * was handed its `null`, and the facts stayed pending until someone called the
 * `consolidate` tool.
 *
 * Every wait for a run is on a signal the server gives when the run has
 * ended, never on a margin: the client subscribes to a resource, and the
 * server sends `resources/updated` once per finished run, after the run's
 * commit and before the scheduler takes its next moment. (One margin is the
 * product's own: `notify` reports `delivered: false` when the server has not
 * answered within its 500 ms connect window. And "delivered" means the server
 * took the moment, not that it reached the scheduler: if the refused threshold
 * reached it only after the compaction had run, this test would pass on the
 * bug — a pass-direction margin of one CLI start.) (A store poll is not that signal:
 * integrate claims the facts in one transaction and writes its consolidations
 * row in a later one, so "nothing pending" is true while the run is still
 * working; a Windows CI runner read the row count in that gap.)
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { withoutStoreEnv } from "../helpers/cli-env.js";
import { StdioServers } from "../helpers/stdio-servers.js";
import { BRIEFING_URI } from "../../src/tools/resources.js";

const SERVER = path.resolve(fileURLToPath(new URL("../../dist/index.js", import.meta.url)));
const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));
const runnable = existsSync(SERVER) && existsSync(CLI);

let root: string;
let store: string;
let env: Record<string, string>;
let client: Client | null = null;
const servers = new StdioServers();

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

/** Resolve with the value, or "timeout" after `ms`: a hang fails, it does not stall. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ceiling on any wait: a hang fails, it does not stall. */
const CEILING_MS = 20_000;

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
  await servers.closeAll();
  client = null;
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!runnable)("notify compaction after notify threshold (built server)", () => {
  it("integrates the pending facts", async () => {
    cli("init", store, "--yes");
    // No session_start run: the first threshold opens the throttle window, so
    // every run this test sees is one it asked for.
    const configPath = path.join(store, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    config.consolidation.triggers = config.consolidation.triggers.filter((t: string) => t !== "session_start");
    // A small gate, so the setup records few lines (one CLI process each).
    const threshold = 3;
    config.consolidation.threshold = threshold;
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    // Enough lines for the threshold's gate, recorded before the server starts
    // (no server to notify).
    for (let i = 0; i < threshold; i++) {
      cli("record", "--content", `The user lives in Exampletown ${i}.`, "--data", store);
    }

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...env, FACTHOUSE_DATA: store },
      stderr: "ignore",
    });
    client = new Client({ name: "repro", version: "1.0.0" }, { capabilities: {} });
    // One resources/updated per finished run; each wait takes the next one.
    let ended = 0;
    const waiters: Array<{ n: number; resolve: () => void }> = [];
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, () => {
      ended += 1;
      for (const w of waiters.splice(0)) {
        if (ended >= w.n) w.resolve();
        else waiters.push(w);
      }
    });
    const runEnded = (n: number) =>
      ended >= n ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ n, resolve }));
    await servers.connect(client, transport);
    await client.subscribeResource({ uri: BRIEFING_URI });

    // The notify listener starts after the handshake: the first delivered
    // threshold is the one that runs (the gate sees `threshold` lines waiting).
    const deadline = Date.now() + CEILING_MS;
    let first: { delivered: boolean };
    do {
      first = JSON.parse(cli("notify", "threshold", "--data", store));
    } while (!first.delivered && Date.now() < deadline);
    expect(first, "the notify listener never came up").toEqual({ delivered: true, moment: "threshold" });
    expect(await within(runEnded(1), CEILING_MS), "the first threshold ran").not.toBe("timeout");
    const runsAfterFirst = runs();
    expect(runsAfterFirst, "the threshold run recorded itself").toBeGreaterThanOrEqual(1);
    const extracted = pending();

    for (let i = 0; i < 8; i++) {
      const r: any = await client.callTool({
        name: "capture_fact",
        arguments: { content: `The user owns synthetic widget number ${i}.` },
      });
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    }
    expect(pending()).toBe(extracted + 8);
    // Lines waiting again, so the next threshold is due: only the throttle
    // refuses it (as a hook's threshold after `record` is, in real use). Each
    // `record` also sends its own threshold, refused the same way.
    for (let i = 0; i < threshold; i++) {
      cli("record", "--content", `The user visited Sampleville ${i}.`, "--data", store);
    }

    // Inside the two-minute window the first threshold's run opened: refused, no run.
    expect(JSON.parse(cli("notify", "threshold", "--data", store))).toEqual({
      delivered: true,
      moment: "threshold",
    });
    expect(JSON.parse(cli("notify", "compaction", "--data", store))).toEqual({
      delivered: true,
      moment: "compaction",
    });

    expect(await within(runEnded(2), CEILING_MS), "compaction integrated").not.toBe("timeout");
    expect(ended, "the refused threshold started no run").toBe(2);
    expect(pending()).toBe(0);
    expect(runs()).toBeGreaterThan(runsAfterFirst);
  }, 90_000);
});
