/**
 * fix/shutdown-on-client-close: what the built server does when its client
 * closes the connection (ends the server's stdin).
 *
 * The decided behaviour: no integrate is started at close; the server leaves
 * at once when nothing is running, and what waits is integrated by the next
 * server start. A consolidate the assistant already started is not cut by the
 * close: it finishes, integrates and answers before the server leaves.
 *
 * Real surface: the built server over stdio (raw JSON-RPC and the SDK
 * client), synthetic stores made by `init --yes` in one temp folder, home
 * variables inside it, every FACTHOUSE_* variable stripped. No model: the
 * heuristic provider, or a fake OpenAI-compatible host in this process whose
 * first answer the test holds. `session_start` is off where a start-of-session
 * run would otherwise race the captures.
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");

const SERVER = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const runnable = existsSync(SERVER) && existsSync(CLI);

/** Longest a server with nothing running may take to leave after stdin ends. */
const IDLE_EXIT_MS = 1_500;
/** Ceiling on any wait for an exit or a store state: a hang fails, it does not stall. */
const CEILING_MS = 30_000;

const FACTS = [
  "The user prefers green tea in the afternoon.",
  "The user's colleague Robin works at Acme on the billing team.",
  "The user is learning to play the cello.",
  "The user's sister Alex lives in a small coastal town.",
  "The user dislikes early morning meetings.",
];

let root: string | undefined;
let host: Server | null = null;
const children: ChildProcess[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  if (host) await new Promise<void>((r) => host!.close(() => r()));
  host = null;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

type StoreConfig = {
  consolidation: { triggers: string[] };
  intelligence: Record<string, unknown>;
  sources?: unknown[];
  embedding?: Record<string, unknown>;
};

/** A synthetic store and home inside one temp folder. */
function makeStore(edit: (config: StoreConfig) => void): { dataDir: string; env: Record<string, string> } {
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
  const init = spawnSync(process.execPath, [CLI, "init", dataDir, "--yes"], { env, encoding: "utf-8" });
  expect(init.status, init.stderr).toBe(0);
  editConfig(dataDir, edit);
  env.FACTHOUSE_DATA = dataDir;
  return { dataDir, env };
}

function editConfig(dataDir: string, edit: (config: StoreConfig) => void): void {
  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf-8")) as StoreConfig;
  edit(config);
  writeFileSync(configPath, JSON.stringify(config, null, 2));
}

/** Integrate's model stages go to the fake host; reconcile and supersede stay off any model, so no `claude` is ever started. */
function onFakeHost(config: StoreConfig, baseUrl: string): void {
  config.sources = [];
  config.embedding = { ...(config.embedding ?? {}), provider: null };
  config.intelligence = {
    ...config.intelligence,
    provider: "cli",
    http: { base_url: baseUrl, model: "fake-local", timeout_ms: CEILING_MS },
    stages: {
      extract: { provider: "http" },
      summarise: { provider: "http" },
      reconcile: { provider: "heuristic" },
      supersede: { provider: "heuristic" },
    },
  };
}

const withoutSessionStart = (config: StoreConfig): void => {
  config.consolidation.triggers = config.consolidation.triggers.filter((t) => t !== "session_start");
};

interface StoreCounts {
  pending: number;
  integrated: number;
  /** Facts claimed by a run that left no consolidations row. */
  stranded: number;
}

function counts(dataDir: string): StoreCounts {
  const db = new DatabaseSync(path.join(dataDir, "memory.db"), { readOnly: true });
  try {
    const one = (sql: string) => Number((db.prepare(sql).get() as { n: number | null }).n ?? 0);
    return {
      pending: one(`SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`),
      integrated: one(`SELECT SUM(facts_integrated) AS n FROM consolidations`),
      stranded: one(
        `SELECT COUNT(*) AS n FROM session_facts sf
          WHERE sf.consolidation_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM consolidations c WHERE c.id = sf.consolidation_id)`,
      ),
    };
  } finally {
    db.close();
  }
}

type RpcReply = { result?: { isError?: boolean; content?: Array<{ text?: string }> } };

/**
 * Test-only seam: a preload that turns a message from this test into the
 * SIGINT a terminal's Ctrl+C delivers (Windows cannot send one to a child).
 * The IPC channel is unref'd so it never keeps the server up.
 */
function sigintPreload(): string {
  const preload = path.join(root!, "sigint-on-message.mjs");
  writeFileSync(
    preload,
    `process.on("message", (m) => { if (m === "sigint") process.emit("SIGINT", "SIGINT"); });\n` +
      `process.channel?.unref();\n`,
  );
  return pathToFileURL(preload).href;
}

/** Five facts waiting for integrate, written straight into the store. */
async function seedPending(dataDir: string): Promise<void> {
  const store = openDatabase(path.join(dataDir, "memory.db"));
  try {
    for (const content of FACTS) {
      expect(await insertSessionFact(store, { session_id: "conv-alex", content, source_origin: "explicit" })).not.toBeNull();
    }
  } finally {
    await closeDatabase(store);
  }
  expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
}

/** A raw JSON-RPC client over the server's stdin/stdout; `sigint` adds the Ctrl+C seam. */
function rawServer(env: Record<string, string>, opts: { sigint?: boolean } = {}) {
  const child = opts.sigint
    ? spawn(process.execPath, ["--import", sigintPreload(), SERVER], { env, stdio: ["pipe", "pipe", "pipe", "ipc"] })
    : spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let buffer = "";
  const waiting = new Map<number, (msg: RpcReply) => void>();
  child.stdout.setEncoding("utf-8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as RpcReply & { id?: number };
      if (typeof msg.id === "number") waiting.get(msg.id)?.(msg);
    }
  });
  child.stderr.resume();
  const exited = new Promise<{ code: number | null; at: number }>((resolve) =>
    child.once("exit", (code) => resolve({ code, at: Date.now() })),
  );
  let nextId = 1;
  const request = (method: string, params: unknown) =>
    new Promise<RpcReply>((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const start = async (name: string) => {
    const init = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name, version: "1.0.0" },
    });
    expect(init.result).toBeDefined();
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  };
  const capture = async () => {
    for (const content of FACTS) {
      const saved = await request("tools/call", { name: "capture_fact", arguments: { content } });
      expect(saved.result?.isError, saved.result?.content?.[0]?.text).toBeFalsy();
    }
  };
  const sigint = () => child.send!("sigint");
  return { child, request, start, capture, exited, sigint };
}

/** Resolve with the value, or "timeout" after `ms`: a hang is a failure. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A fake OpenAI-compatible host. It answers every integrate stage with a
 * well-formed reply, but holds its FIRST chat request until `release()`.
 * `firstRequest` resolves when that request has arrived (the run is in flight).
 */
async function heldHost() {
  let markArrived!: () => void;
  const firstRequest = new Promise<void>((r) => (markArrived = r));
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let chats = 0;
  host = createServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [{ id: "fake-local", object: "model" }] }));
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const prompt = String(JSON.parse(body).messages?.[0]?.content ?? "");
      const input = prompt.includes("INPUT:\n")
        ? (JSON.parse(prompt.slice(prompt.indexOf("INPUT:\n") + 7)) as { facts?: Array<{ id: string }> })
        : {};
      const ids = (input.facts ?? []).map((f) => f.id);
      const content = prompt.startsWith("You route already-extracted facts")
        ? { classifications: ids.map((id) => ({ id, domain: "preferences", subdomain: null })) }
        : prompt.startsWith("You identify the named things")
          ? { facts: ids.map((id) => ({ id, entities: [] })) }
          : { summary: "The user shared a few preferences.", openThreads: [] };
      const answer = () => {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          }),
        );
      };
      chats += 1;
      if (chats === 1) {
        markArrived();
        void released.then(answer);
      } else {
        answer();
      }
    });
  });
  await new Promise<void>((r) => host!.listen(0, "127.0.0.1", () => r()));
  const baseUrl = `http://127.0.0.1:${(host!.address() as AddressInfo).port}/v1`;
  return { baseUrl, firstRequest, release, chats: () => chats };
}

describe.skipIf(!runnable)("the server when its client closes the connection", () => {
  it("a consolidate already running when stdin ends still finishes, integrates and answers", async () => {
    const fake = await heldHost();
    const { dataDir, env } = makeStore((config) => {
      withoutSessionStart(config);
      onFakeHost(config, fake.baseUrl);
    });
    const server = rawServer(env);
    await server.start("shutdown-close-running");
    await server.capture();
    expect(counts(dataDir).pending).toBe(FACTS.length);

    const reply = server.request("tools/call", { name: "consolidate", arguments: {} });
    // Precondition: the run is in flight, held inside a model call.
    expect(await within(fake.firstRequest, CEILING_MS)).not.toBe("timeout");
    server.child.stdin.end();
    // Give a server that (wrongly) leaves on stdin end the time to do so
    // before the held answer is released; a correct one keeps running.
    await new Promise((r) => setTimeout(r, 500));
    fake.release();

    const answered = await within(reply, CEILING_MS);
    expect(answered, "the consolidate the assistant started got no answer").not.toBe("timeout");
    expect((answered as RpcReply).result?.isError, (answered as RpcReply).result?.content?.[0]?.text).toBeFalsy();
    const exit = await within(server.exited, CEILING_MS);
    expect(exit, "the server did not leave after the run").not.toBe("timeout");
    expect((exit as { code: number | null }).code).toBe(0);
    expect(fake.chats()).toBeGreaterThan(1);
    expect(counts(dataDir)).toEqual({ pending: 0, integrated: FACTS.length, stranded: 0 });
  }, 90_000);

  it("nothing running: the server leaves promptly and starts no integrate", async () => {
    const { dataDir, env } = makeStore(withoutSessionStart);
    env.FACTHOUSE_PROVIDER = "heuristic";
    const server = rawServer(env);
    await server.start("shutdown-close-idle");
    await server.capture();
    // A round trip after the captures, so every handler has returned.
    await server.request("tools/list", {});
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });

    const endedAt = Date.now();
    server.child.stdin.end();
    const exit = await within(server.exited, CEILING_MS);
    expect(exit).not.toBe("timeout");
    const { code, at } = exit as { code: number | null; at: number };
    expect(code).toBe(0);
    expect(at - endedAt).toBeLessThan(IDLE_EXIT_MS);
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
  }, 60_000);

  it("what a closed session left waiting is integrated when the next server starts", async () => {
    const { dataDir, env } = makeStore(withoutSessionStart);
    env.FACTHOUSE_PROVIDER = "heuristic";
    const first = rawServer(env);
    await first.start("shutdown-close-first");
    await first.capture();
    await first.request("tools/list", {});
    first.child.stdin.end();
    expect(await within(first.exited, CEILING_MS)).not.toBe("timeout");
    expect(counts(dataDir).pending).toBe(FACTS.length);

    editConfig(dataDir, (config) => {
      config.consolidation.triggers = [...config.consolidation.triggers, "session_start"];
    });
    const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "ignore" });
    const client = new Client({ name: "shutdown-close-next", version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);
    clients.push(client);

    // The start-of-session run is asynchronous: wait on the store state the
    // reader sees, with a ceiling.
    const deadline = Date.now() + CEILING_MS;
    let now = counts(dataDir);
    while (now.integrated < FACTS.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      now = counts(dataDir);
    }
    expect(now).toEqual({ pending: 0, integrated: FACTS.length, stranded: 0 });
  }, 60_000);
  it("Ctrl+C while a session-start run is integrating: the server waits for it, starts none, strands nothing", async () => {
    const fake = await heldHost();
    // Default triggers: session_start on, and no exit moment.
    const { dataDir, env } = makeStore((config) => onFakeHost(config, fake.baseUrl));
    await seedPending(dataDir);
    const server = rawServer(env, { sigint: true });
    await server.start("shutdown-sigint");
    const exited = server.exited.then((e) => e.code);

    // Precondition: the session-start run is in flight, held inside a model call.
    expect(await within(fake.firstRequest, CEILING_MS)).not.toBe("timeout");
    server.sigint();
    // Give a server that does not wait (or starts its own run) the time to act
    // before the held answer is released.
    await new Promise((r) => setTimeout(r, 500));
    fake.release();

    expect(await within(exited, CEILING_MS), "the server did not leave after Ctrl+C").not.toBe("timeout");
    // Store state, not the exit code: a Windows exit right after an HTTP run
    // can end in a native crash after everything is written (its own row).
    expect(counts(dataDir)).toEqual({ pending: 0, integrated: FACTS.length, stranded: 0 });
  }, 90_000);

  it("Ctrl+C with facts waiting and nothing running: the server starts no run", async () => {
    const { dataDir, env } = makeStore(withoutSessionStart);
    env.FACTHOUSE_PROVIDER = "heuristic";
    await seedPending(dataDir);
    const server = rawServer(env, { sigint: true });
    await server.start("shutdown-sigint-idle");
    // A round trip after `initialized`, so its handler has run.
    await server.request("tools/list", {});
    server.sigint();
    expect(await within(server.exited, CEILING_MS), "the server did not leave after Ctrl+C").not.toBe("timeout");
    expect(counts(dataDir)).toEqual({ pending: FACTS.length, integrated: 0, stranded: 0 });
  }, 60_000);
});
