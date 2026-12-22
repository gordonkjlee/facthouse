/**
 * fix/shutdown-on-client-close: a client that closes the connection (ends the
 * server's stdin) must get the shutdown moment's integrate before the server
 * exits. Before the fix the stdio transport never noticed the end of stdin,
 * nothing else held the event loop, and the process exited within a tenth of
 * a second with every captured fact still pending.
 *
 * Real surface: the built server over stdio, raw JSON-RPC and the SDK client,
 * on a synthetic store made by `init --yes` in one temp folder. No model: the
 * heuristic provider. `session_start` is taken out of the store's triggers so
 * no start-of-session run can integrate the captures and hide the bug.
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

const SERVER = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const runnable = existsSync(SERVER) && existsSync(CLI);

/** Longest a server with nothing to do may take to leave after stdin ends. */
const IDLE_EXIT_MS = 1_500;
/** Generous ceiling for the heuristic integrate of five facts, then exit. */
const EXIT_CEILING_MS = 20_000;

const FACTS = [
  "The user prefers green tea in the afternoon.",
  "The user's colleague Robin works at Acme on the billing team.",
  "The user is learning to play the cello.",
  "The user's sister Alex lives in a small coastal town.",
  "The user dislikes early morning meetings.",
];

let root: string | undefined;
const children: ChildProcess[] = [];

afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill("SIGKILL");
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/** A synthetic store and home inside one temp folder; session_start off. */
function makeStore(): { dataDir: string; env: Record<string, string> } {
  root = mkdtempSync(path.join(tmpdir(), "fh-shutdown-close-"));
  const home = path.join(root, "home");
  const dataDir = path.join(root, "store");
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(withoutStoreEnv(process.env))) {
    if (v !== undefined && !k.startsWith("FACTHOUSE_")) env[k] = v;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = path.join(home, "AppData", "Roaming");
  env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  env.FACTHOUSE_PROVIDER = "heuristic";
  const init = spawnSync(process.execPath, [CLI, "init", dataDir, "--yes"], { env, encoding: "utf-8" });
  expect(init.status, init.stderr).toBe(0);
  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf-8")) as {
    consolidation: { triggers: string[] };
  };
  config.consolidation.triggers = config.consolidation.triggers.filter((t) => t !== "session_start");
  expect(config.consolidation.triggers).toContain("shutdown");
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  env.FACTHOUSE_DATA = dataDir;
  return { dataDir, env };
}

function pendingFacts(dataDir: string): number {
  const db = new DatabaseSync(path.join(dataDir, "memory.db"), { readOnly: true });
  try {
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`)
      .get() as { n: number };
    return Number(row.n);
  } finally {
    db.close();
  }
}

/** A raw JSON-RPC client over the server's stdin/stdout. */
function rawServer(env: Record<string, string>) {
  const child = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let buffer = "";
  const waiting = new Map<number, (msg: unknown) => void>();
  child.stdout.setEncoding("utf-8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as { id?: number };
      if (typeof msg.id === "number") waiting.get(msg.id)?.(msg);
    }
  });
  child.stderr.resume();
  const exited = new Promise<{ code: number | null; at: number }>((resolve) =>
    child.once("exit", (code) => resolve({ code, at: Date.now() })),
  );
  let nextId = 1;
  const request = (method: string, params: unknown) =>
    new Promise<{ result?: { isError?: boolean; content?: Array<{ text?: string }> } }>((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve as (msg: unknown) => void);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const notify = (method: string) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  return { child, request, notify, exited };
}

/** Wait for exit, but never longer than `ms`: a hang is a failure, not a stall. */
async function exitWithin(
  exited: Promise<{ code: number | null; at: number }>,
  ms: number,
): Promise<{ code: number | null; at: number } | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  try {
    return await Promise.race([exited, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

describe.skipIf(!runnable)("shutdown integrate when the client closes the connection", () => {
  it("raw JSON-RPC: ending stdin integrates the pending facts before the server exits", async () => {
    const { dataDir, env } = makeStore();
    const server = rawServer(env);
    const init = await server.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "shutdown-close", version: "1.0.0" },
    });
    expect(init.result).toBeDefined();
    server.notify("notifications/initialized");
    for (const content of FACTS) {
      const saved = await server.request("tools/call", { name: "capture_fact", arguments: { content } });
      expect(saved.result?.isError, saved.result?.content?.[0]?.text).toBeFalsy();
    }
    // Precondition: the facts are waiting, so a pass below means the close ran integrate.
    expect(pendingFacts(dataDir)).toBe(FACTS.length);

    server.child.stdin.end();
    const exit = await exitWithin(server.exited, EXIT_CEILING_MS);
    expect(exit, "the server did not leave after its client closed stdin").not.toBe("timeout");
    expect((exit as { code: number | null }).code).toBe(0);
    expect(pendingFacts(dataDir)).toBe(0);
  }, 60_000);

  it("SDK client close(): the pending facts are integrated before the server is gone", async () => {
    const { dataDir, env } = makeStore();
    const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "ignore" });
    const client = new Client({ name: "shutdown-close-sdk", version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);
    for (const content of FACTS) {
      const saved = await client.callTool({ name: "capture_fact", arguments: { content } });
      expect((saved as { isError?: boolean }).isError).toBeFalsy();
    }
    expect(pendingFacts(dataDir)).toBe(FACTS.length);
    // close() ends stdin, waits up to 2 s for the exit, then terminates.
    await client.close();
    expect(pendingFacts(dataDir)).toBe(0);
  }, 60_000);

  it("nothing pending: the server still leaves promptly after stdin ends", async () => {
    const { env } = makeStore();
    const server = rawServer(env);
    const init = await server.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "shutdown-close-idle", version: "1.0.0" },
    });
    expect(init.result).toBeDefined();
    server.notify("notifications/initialized");
    // A round trip after `initialized`, so its handler has run.
    await server.request("tools/list", {});
    const endedAt = Date.now();
    server.child.stdin.end();
    const exit = await exitWithin(server.exited, EXIT_CEILING_MS);
    expect(exit).not.toBe("timeout");
    const { code, at } = exit as { code: number | null; at: number };
    expect(code).toBe(0);
    expect(at - endedAt).toBeLessThan(IDLE_EXIT_MS);
  }, 60_000);
});
