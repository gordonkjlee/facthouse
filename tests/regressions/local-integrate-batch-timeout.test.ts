/**
 * fix/local-integrate-batch-timeout.
 *
 * `consolidate --integrate` on a local model sent every pending fact that
 * needs a domain in ONE classify prompt, and every fact that needs entities
 * in ONE entities prompt. On a real GPU (qwen2.5:7b, 80 facts) entities ran
 * past the 120 s HTTP timeout and classify took 87 s; both then fell back to
 * the built-in rules, and the run did not say so.
 *
 * The host here is fake and deterministic: its answer takes PER_FACT_MS for
 * every fact the prompt carries (a model writes one answer row per fact), so
 * a prompt's time grows with its size, as a real one does. No model is called.
 * Alex / Acme / Lark Labs only.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");

const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));

/** What a prompt of n facts costs the fake host. */
const PER_FACT_MS = 25;
/** The store's HTTP timeout: 80 facts (2 s) cannot fit; 20 facts (0.5 s) can. */
const TIMEOUT_MS = 1_500;
const FACTS = 80;
const MODEL_DOMAIN = "projects";
const MODEL_ENTITY = { name: "Lark Labs", type: "organisation", relationship: "works with" };

type Stage = "classify" | "entities" | "summarise" | "other";
interface Seen {
  stage: Stage;
  ids: number;
  answered: boolean;
}

let scratch: string;
let server: Server | null = null;

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "fh-batchto-"));
});

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  rmSync(scratch, { recursive: true, force: true });
});

function stageOf(prompt: string): Stage {
  if (prompt.startsWith("You route already-extracted facts")) return "classify";
  if (prompt.startsWith("You identify the named things")) return "entities";
  if (prompt.startsWith("You summarise")) return "summarise";
  return "other";
}

interface HostOpts {
  /** Stages answered with a 503 at once (a crashed or overloaded host). */
  refuse?: Stage[];
  /** Stages accepted and never answered (a host that hangs). */
  hang?: Stage[];
  /** Chat models `GET /models` lists; absent = 404 (the store names its model). */
  models?: string[];
}

/** The most classify/entities requests the host ever held at once. */
let maxInFlight = 0;

/**
 * A fake OpenAI-compatible host that serves ONE request at a time, as Ollama
 * does with one model: a request that arrives while another runs waits, and
 * its client's clock runs while it waits. So chunks sent side by side would
 * queue here and time out, as they would on the real host.
 */
async function fakeHost(seen: Seen[], opts: HostOpts = {}): Promise<string> {
  maxInFlight = 0;
  let inFlight = 0;
  const queue: Array<() => void> = [];
  let busy = false;
  const next = (): void => {
    if (busy) return;
    const job = queue.shift();
    if (!job) return;
    busy = true;
    job();
  };
  const done = (): void => {
    busy = false;
    next();
  };
  server = createServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      if (!opts.models) {
        res.statusCode = 404;
        res.end("{}");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: opts.models.map((id) => ({ id, object: "model" })) }));
      return;
    }
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.statusCode = 404;
      res.end("{}");
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const prompt = String(JSON.parse(body).messages?.[0]?.content ?? "");
      const stage = stageOf(prompt);
      const input = prompt.includes("INPUT:\n")
        ? (JSON.parse(prompt.slice(prompt.indexOf("INPUT:\n") + 7)) as {
            facts?: Array<{ id: string }>;
            integrated?: unknown[];
          })
        : {};
      const ids = (input.facts ?? []).map((f) => f.id);
      const row: Seen = { stage, ids: ids.length || (input.integrated?.length ?? 0), answered: false };
      seen.push(row);
      const factStage = stage === "classify" || stage === "entities";
      if (factStage) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
      }
      let closed = false;
      let started = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (closed) return;
        closed = true;
        if (factStage) inFlight -= 1;
        if (timer) clearTimeout(timer);
        if (started) done();
      };
      // The client gave up (its timeout): the answer is never sent, and the
      // host moves on to the next request.
      res.on("close", () => {
        const waiting = queue.indexOf(job);
        if (waiting >= 0) queue.splice(waiting, 1);
        finish();
      });
      const job = (): void => {
        started = true;
        if (closed) {
          done();
          return;
        }
        if (opts.refuse?.includes(stage)) {
          res.statusCode = 503;
          res.end("busy");
          return;
        }
        if (opts.hang?.includes(stage)) return;
        const content =
          stage === "classify"
            ? { classifications: ids.map((id) => ({ id, domain: MODEL_DOMAIN, subdomain: null })) }
            : stage === "entities"
              ? { facts: ids.map((id) => ({ id, entities: [MODEL_ENTITY] })) }
              : { summary: "Alex works with Lark Labs on Acme projects.", openThreads: [] };
        timer = setTimeout(() => {
          row.answered = true;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10 * row.ids, completion_tokens: 10 * row.ids },
            }),
          );
        }, PER_FACT_MS * row.ids);
      };
      queue.push(job);
      next();
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`;
}

/** A store with FACTS pending facts, none with a domain or entities yet. */
async function storeWithBacklog(
  baseUrl: string,
  opts: { pinModel?: boolean } = {},
): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const home = scratch;
  const dir = path.join(scratch, "store");
  const env = {
    ...withoutStoreEnv(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
  } as NodeJS.ProcessEnv;
  delete env.FACTHOUSE_PROVIDER;
  const init = spawnSync(process.execPath, [CLI, "init", dir, "--yes"], { encoding: "utf-8", env });
  expect(init.status, init.stderr).toBe(0);
  const configPath = path.join(dir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf-8"));
  config.sources = [];
  config.embedding = { ...(config.embedding ?? {}), provider: null };
  config.intelligence = {
    ...config.intelligence,
    provider: "cli",
    // Unpinned: the engine finds the model from the host's GET /models.
    http:
      opts.pinModel === false
        ? { base_url: baseUrl, timeout_ms: TIMEOUT_MS }
        : { base_url: baseUrl, model: "qwen2.5:7b", timeout_ms: TIMEOUT_MS },
    // Classify and entities follow extract (the local model); reconcile and
    // supersede stay off the model so only the stages under test call it.
    stages: {
      extract: { provider: "http" },
      summarise: { provider: "http" },
      reconcile: { provider: "heuristic" },
      supersede: { provider: "heuristic" },
    },
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const store = openDatabase(path.join(dir, "memory.db"));
  for (let i = 1; i <= FACTS; i++) {
    const made = await insertSessionFact(store, {
      session_id: `conv-alex-${1 + (i % 12)}`,
      content: `The user's Acme project ${i} ships to Lark Labs on day ${i}.`,
      source_origin: "explicit",
    });
    expect(made, `fact ${i} inserted`).not.toBeNull();
  }
  await closeDatabase(store);
  return { dir, env };
}

function runIntegrate(dir: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "consolidate", "--integrate", "--data", dir], { env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });
}

/** The one after-run line about the built-in rules; undefined when absent. */
function rulesLine(out: string): string | undefined {
  return out.split(/\r?\n/).find((l) => l.includes("by the built-in rules"));
}

async function storeFacts(dir: string): Promise<{ domains: Record<string, number>; linked: number; total: number }> {
  const store = openDatabase(path.join(dir, "memory.db"));
  try {
    const rows = (await store.prepare(`SELECT domain, COUNT(*) AS n FROM facts GROUP BY domain`).all()) as Array<{
      domain: string;
      n: number;
    }>;
    const domains = Object.fromEntries(rows.map((r) => [r.domain, Number(r.n)]));
    const linked = (await store
      .prepare(
        `SELECT COUNT(DISTINCT fe.fact_id) AS n FROM fact_entities fe
         JOIN entities e ON e.id = fe.entity_id WHERE e.name = ?`,
      )
      .get(MODEL_ENTITY.name)) as { n: number };
    const total = Object.values(domains).reduce((a, b) => a + b, 0);
    return { domains, linked: Number(linked.n), total };
  } finally {
    await closeDatabase(store);
  }
}

describe.runIf(existsSync(CLI))("integrate on a local model with a backlog of pending facts", () => {
  it(`routes and links all ${FACTS} facts with the model's answers: no call outlives the timeout`, async () => {
    const seen: Seen[] = [];
    const baseUrl = await fakeHost(seen);
    const { dir, env } = await storeWithBacklog(baseUrl);

    const run = await runIntegrate(dir, env);
    expect(run.code, run.out).toBe(0);

    // Precondition: both stages reached the host, every fact was offered.
    const classify = seen.filter((s) => s.stage === "classify");
    const entities = seen.filter((s) => s.stage === "entities");
    expect(classify.length, "classify calls").toBeGreaterThan(0);
    expect(entities.length, "entities calls").toBeGreaterThan(0);
    expect(classify.reduce((a, s) => a + s.ids, 0), "facts offered to classify").toBe(FACTS);
    expect(entities.reduce((a, s) => a + s.ids, 0), "facts offered to entities").toBe(FACTS);

    // Every call the host started, it answered: none ran past the client's timeout.
    expect(classify.filter((s) => !s.answered).map((s) => s.ids), "classify calls with no answer").toEqual([]);
    expect(entities.filter((s) => !s.answered).map((s) => s.ids), "entities calls with no answer").toEqual([]);

    // One request at a time: a local host serves one, so chunks sent side by
    // side would queue behind each other with their clocks running.
    expect(maxInFlight, "classify/entities requests in flight at once").toBe(1);

    // The model's answers, not the built-in rules', are in the store.
    const facts = await storeFacts(dir);
    expect(facts.total, "facts integrated").toBe(FACTS);
    expect(facts.domains, "domains").toEqual({ [MODEL_DOMAIN]: FACTS });
    expect(facts.linked, `facts linked to ${MODEL_ENTITY.name}`).toBe(FACTS);
  }, 120_000);

  it("says how many facts the built-in rules routed when the local model gave no answer", async () => {
    const seen: Seen[] = [];
    const baseUrl = await fakeHost(seen, { refuse: ["classify", "entities"] });
    const { dir, env } = await storeWithBacklog(baseUrl);

    const run = await runIntegrate(dir, env);
    expect(run.code, run.out).toBe(0);
    // Precondition: the host was asked and refused both stages.
    expect(seen.some((s) => s.stage === "classify"), "classify asked").toBe(true);
    expect(seen.some((s) => s.stage === "entities"), "entities asked").toBe(true);
    const facts = await storeFacts(dir);
    expect(facts.total).toBe(FACTS);
    expect(facts.domains[MODEL_DOMAIN] ?? 0, "no model domains").toBe(0);

    // The person is told, in counts, which stage fell back and for how many facts.
    expect(run.out).toMatch(new RegExp(`domains: ${FACTS} facts by the built-in rules`));
    expect(run.out).toMatch(new RegExp(`entities: ${FACTS} facts by the built-in rules`));
    // A refusal is not slowness: a longer timeout would not help, so the line
    // does not offer one.
    const line = rulesLine(run.out);
    expect(line, "the rules line").toBeDefined();
    expect(line).not.toContain("timeout_ms");
  }, 120_000);

  it("stops asking a host that does not answer: two chunks, then the rules for the rest of the run", async () => {
    const seen: Seen[] = [];
    const baseUrl = await fakeHost(seen, { hang: ["classify", "entities"] });
    const { dir, env } = await storeWithBacklog(baseUrl);

    const run = await runIntegrate(dir, env);
    expect(run.code, run.out).toBe(0);

    // Two classify chunks, each waiting its full timeout; after the second,
    // nothing more is sent to the host for classify or entities this run.
    expect(seen.filter((s) => s.stage === "classify").map((s) => s.ids), "classify chunks sent").toEqual([10, 10]);
    expect(seen.filter((s) => s.stage === "entities").map((s) => s.ids), "entities chunks sent").toEqual([]);

    const facts = await storeFacts(dir);
    expect(facts.total).toBe(FACTS);
    expect(facts.domains[MODEL_DOMAIN] ?? 0, "no model domains").toBe(0);
    // Every fact is counted, and because a chunk timed out, the setting that
    // gives a slow host longer is named.
    expect(run.out).toMatch(new RegExp(`domains: ${FACTS} facts by the built-in rules`));
    expect(run.out).toMatch(new RegExp(`entities: ${FACTS} facts by the built-in rules`));
    expect(rulesLine(run.out)).toContain("intelligence.http.timeout_ms");
  }, 120_000);

  it("finds the local model for classify and entities when the store names none (integrate only)", async () => {
    const seen: Seen[] = [];
    const baseUrl = await fakeHost(seen, { models: ["qwen2.5:7b"] });
    const { dir, env } = await storeWithBacklog(baseUrl, { pinModel: false });

    const run = await runIntegrate(dir, env);
    expect(run.code, run.out).toBe(0);

    expect(seen.filter((s) => s.stage === "classify").length, "classify calls").toBeGreaterThan(0);
    expect(seen.filter((s) => s.stage === "entities").length, "entities calls").toBeGreaterThan(0);
    const facts = await storeFacts(dir);
    expect(facts.domains, "domains").toEqual({ [MODEL_DOMAIN]: FACTS });
    expect(facts.linked, `facts linked to ${MODEL_ENTITY.name}`).toBe(FACTS);
    expect(rulesLine(run.out), "no rules line").toBeUndefined();
  }, 120_000);

  it("says so when no local model can be found for classify and entities", async () => {
    const seen: Seen[] = [];
    // Two chat models: discovery cannot choose, so no model resolves (and it
    // never looks at other hosts, because this one answered).
    const baseUrl = await fakeHost(seen, { models: ["qwen2.5:7b", "llama3.1:8b"] });
    const { dir, env } = await storeWithBacklog(baseUrl, { pinModel: false });

    const run = await runIntegrate(dir, env);
    expect(run.code, run.out).toBe(0);

    expect(seen.filter((s) => s.stage === "classify" || s.stage === "entities"), "fact-stage calls").toEqual([]);
    const facts = await storeFacts(dir);
    expect(facts.total).toBe(FACTS);
    expect(run.out).toMatch(new RegExp(`domains: ${FACTS} facts by the built-in rules`));
    expect(run.out).toMatch(new RegExp(`entities: ${FACTS} facts by the built-in rules`));
    expect(rulesLine(run.out)).not.toContain("timeout_ms");
  }, 120_000);
});
