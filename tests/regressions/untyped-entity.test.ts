/**
 * fix/untyped-entity-crash: one malformed entity in a model reply must not
 * lose an integrate run.
 *
 * Found 2026-12-22 on a synthetic store against a local qwen2.5:7b:
 * `consolidate --integrate` died with "Provided value cannot be bound to
 * SQLite parameter 2" inside `createEntity` when the model returned an entity
 * with no `type`. The run rolls back, the facts stay pending, and the next run
 * asks the same model the same question, so a store can stay stuck.
 *
 * The rule these tests hold: an entity is usable only when `name`, `type` and
 * `relationship` are non-blank strings; anything else is dropped and its fact
 * still integrates. `existing_id` that is not a string is ignored (the entity
 * resolves by name instead). Applies to every path entities reach the graph
 * by: a provider's entity stage and entities stored on a pending fact.
 *
 * Synthetic store, a fake OpenAI-compatible host, a fake `claude` that never
 * calls a model. Alex / Acme / Initech only.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");

/** Every malformed shape seen or plausible from a small local model. */
const MALFORMED: unknown[] = [
  { name: "Northwind", relationship: "mentions" }, // no type (the reported crash)
  { name: "Globex", type: null, relationship: "mentions" },
  { name: "Umbrella", type: 7, relationship: "mentions" },
  { name: "Hooli", type: ["organisation"], relationship: "mentions" },
  { name: "Soylent", type: "", relationship: "mentions" },
  { type: "person", relationship: "mentions" }, // no name
  { name: "", type: "person", relationship: "mentions" },
  { name: "   ", type: "person", relationship: "mentions" },
  { name: 42, type: "person", relationship: "mentions" },
  { name: "Vandelay", type: "organisation" }, // no relationship
  { name: "Wonka", type: "organisation", relationship: { role: "mentions" } },
  "Stark Industries",
  null,
  ["Tyrell", "organisation"],
];
const MALFORMED_NAMES = ["Northwind", "Globex", "Umbrella", "Hooli", "Soylent", "Vandelay", "Wonka", "Stark Industries", "Tyrell"];

const ACME = { name: "Acme", type: "organisation", relationship: "subject_of" };
/** Well formed apart from an `existing_id` that is not an id. */
const INITECH_BAD_ID = { name: "Initech", type: "organisation", relationship: "subject_of", existing_id: { id: 1 } };

const ALEX_FACT = "Alex works at Acme as a data engineer";
const SAM_FACT = "Sam leads the platform team at Initech";

interface StoreState {
  facts: string[];
  pending: number;
  entities: Array<{ name: string; type: unknown }>;
  links: Array<{ content: string; name: string; relationship: string }>;
}

async function readState(db: Db): Promise<StoreState> {
  const facts = (await db.prepare(`SELECT content FROM facts ORDER BY content`).all()) as Array<{ content: string }>;
  const pending = (await db
    .prepare(`SELECT count(*) AS n FROM session_facts WHERE consolidation_id IS NULL`)
    .get()) as { n: number };
  const entities = (await db
    .prepare(`SELECT name, type FROM entities WHERE is_self = 0 ORDER BY name`)
    .all()) as Array<{ name: string; type: unknown }>;
  const links = (await db
    .prepare(
      `SELECT f.content AS content, e.name AS name, fe.relationship AS relationship
         FROM fact_entities fe JOIN facts f ON f.id = fe.fact_id JOIN entities e ON e.id = fe.entity_id
        WHERE e.is_self = 0 ORDER BY f.content, e.name`,
    )
    .all()) as Array<{ content: string; name: string; relationship: string }>;
  return { facts: facts.map((f) => f.content), pending: pending.n, entities, links };
}

/** What a fixed engine leaves behind, whatever path the entities took. */
function expectOnlyWellFormedEntities(state: StoreState): void {
  expect(state.facts, "both facts integrate; one bad entity does not cost the run").toEqual([ALEX_FACT, SAM_FACT]);
  expect(state.pending).toBe(0);
  expect(state.entities).toEqual([
    { name: "Acme", type: "organisation" },
    { name: "Initech", type: "organisation" },
  ]);
  expect(state.links).toEqual([
    { content: ALEX_FACT, name: "Acme", relationship: "subject_of" },
    { content: SAM_FACT, name: "Initech", relationship: "subject_of" },
  ]);
  for (const name of MALFORMED_NAMES) {
    expect(state.entities.map((e) => e.name)).not.toContain(name);
  }
}

async function seedPending(db: Db, entitiesJson: { alex?: string; sam?: string } = {}): Promise<void> {
  const session = await createSession(db, { source_tool: "test", project: null });
  await insertSessionFact(db, {
    session_id: session.id,
    content: ALEX_FACT,
    source_origin: "inferred",
    consolidation_id: null,
    source_quality: "http",
    entities_json: entitiesJson.alex ?? null,
  });
  await insertSessionFact(db, {
    session_id: session.id,
    content: SAM_FACT,
    source_origin: "inferred",
    consolidation_id: null,
    source_quality: "http",
    entities_json: entitiesJson.sam ?? null,
  });
}

/** Entity answers keyed by fact content, so the test does not depend on ids. */
function entityAnswer(byContent: Record<string, unknown[]>) {
  return (facts: Array<{ id: string; content: string }>) => ({
    facts: facts.map((f) => ({ id: f.id, entities: byContent[f.content] ?? [] })),
  });
}

// ---------------------------------------------------------------------------
// In process: any provider's entity stage
// ---------------------------------------------------------------------------

describe("integrate keeps its facts when a provider returns malformed entities", () => {
  let db: Db;
  beforeEach(async () => {
    db = openDatabase(":memory:");
    await applySchema(db);
  });
  afterEach(async () => {
    await closeDatabase(db).catch(() => undefined);
    vi.restoreAllMocks();
  });

  it("drops each malformed entity, links the well-formed ones, integrates every fact", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seedPending(db);
    const answer = entityAnswer({
      [ALEX_FACT]: [...MALFORMED, ACME],
      [SAM_FACT]: [INITECH_BAD_ID],
    });
    const provider = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractEntities(facts: Array<{ id: string; content: string }>) {
        // What a provider hands back today: the model's list, unchecked.
        return new Map(answer(facts).facts.map((f) => [f.id, f.entities])) as never;
      },
    };
    const result = await consolidate(
      db,
      provider as never,
      undefined,
      null,
      { copy: false, extract: false, integrate: true },
    );
    expect(result.factsIntegrated).toBe(2);
    expectOnlyWellFormedEntities(await readState(db));
  });

  it("entities stored on a pending fact go through the same rule", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seedPending(db, {
      alex: JSON.stringify([...MALFORMED, ACME]),
      sam: JSON.stringify([INITECH_BAD_ID]),
    });
    const provider = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractEntities() {
        throw new Error("stored entities must not be re-asked");
      },
    };
    const result = await consolidate(
      db,
      provider as never,
      undefined,
      null,
      { copy: false, extract: false, integrate: true },
    );
    expect(result.factsIntegrated).toBe(2);
    expectOnlyWellFormedEntities(await readState(db));
  });
});

// ---------------------------------------------------------------------------
// The surface the owner saw: consolidate --integrate on the command line
// ---------------------------------------------------------------------------

const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));

describe.runIf(existsSync(CLI))("consolidate --integrate on the command line, local model returns malformed entities", () => {
  let scratch: string;
  let server: Server | null = null;
  let entityReplies = 0;

  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "fh-enttype-"));
    entityReplies = 0;
  });
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = null;
    rmSync(scratch, { recursive: true, force: true });
  });

  /** A fake OpenAI-compatible host: classify routes to work; the entity stage answers `byContent`. */
  async function fakeHost(byContent: Record<string, unknown[]>): Promise<string> {
    const answerEntities = entityAnswer(byContent);
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const prompt = String(JSON.parse(body || "{}").messages?.[0]?.content ?? "");
        const at = prompt.indexOf("INPUT:");
        const input = at >= 0 ? JSON.parse(prompt.slice(at + "INPUT:".length)) : {};
        let answer: unknown = {};
        if (prompt.startsWith("You identify the named things")) {
          entityReplies += 1;
          answer = answerEntities(input.facts);
        } else if (prompt.startsWith("You route already-extracted facts")) {
          answer = { classifications: input.facts.map((f: { id: string }) => ({ id: f.id, domain: "work" })) };
        } else if (prompt.startsWith("You summarise")) {
          answer = { summary: "Alex and Sam at work.", openThreads: [] };
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: "stop" }] }));
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`;
  }

  /** A store on the owner's shape: HTTP for extract and summarise, a fake `claude` for the rest. */
  function store(baseUrl: string): { dir: string; env: NodeJS.ProcessEnv; claudeCalls: () => number } {
    const dir = path.join(scratch, "store");
    const env = { ...withoutStoreEnv(), HOME: scratch, USERPROFILE: scratch } as NodeJS.ProcessEnv;
    delete env.FACTHOUSE_PROVIDER;
    delete env.FACTHOUSE_DEBUG;
    const init = spawnSync(process.execPath, [CLI, "init", dir, "--yes"], {
      encoding: "utf-8",
      env: { ...env, FACTHOUSE_PROVIDER: "cli" },
    });
    expect(init.status, init.stderr).toBe(0);
    const counter = path.join(scratch, "claude-calls.txt");
    const claude = path.join(scratch, "claude.cjs");
    writeFileSync(
      claude,
      `require("fs").appendFileSync(${JSON.stringify(counter)}, "x\\n");\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(3));\n`,
    );
    const configPath = path.join(dir, "config.json");
    const doc = JSON.parse(readFileSync(configPath, "utf-8"));
    doc.intelligence = {
      ...doc.intelligence,
      provider: "http",
      cli: { ...(doc.intelligence?.cli ?? {}), command: [process.execPath, claude] },
      http: { base_url: baseUrl, model: "qwen2.5:7b" },
    };
    doc.sources = [];
    writeFileSync(configPath, JSON.stringify(doc, null, 2));
    return {
      dir,
      env,
      claudeCalls: () => (existsSync(counter) ? readFileSync(counter, "utf-8").split("\n").filter(Boolean).length : 0),
    };
  }

  async function withStore<T>(dir: string, fn: (db: Db) => Promise<T>): Promise<T> {
    const db = openDatabase(path.join(dir, "memory.db"));
    try {
      return await fn(db);
    } finally {
      await closeDatabase(db);
    }
  }

  /** Async: the fake host answers from this process, so a sync spawn would deadlock. */
  function integrate(s: { dir: string; env: NodeJS.ProcessEnv }): Promise<{ status: number | null; output: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, "consolidate", "--integrate", "--data", s.dir], { env: s.env });
      let output = "";
      child.stdout.on("data", (d) => (output += d));
      child.stderr.on("data", (d) => (output += d));
      child.on("close", (status) => resolve({ status, output }));
    });
  }

  it("the entity stage's reply (no type, null type, no name, wrong shapes): the run completes", async () => {
    const baseUrl = await fakeHost({ [ALEX_FACT]: [...MALFORMED, ACME], [SAM_FACT]: [INITECH_BAD_ID] });
    const s = store(baseUrl);
    await withStore(s.dir, (db) => seedPending(db));

    const run = await integrate(s);

    expect(entityReplies, "the entity stage was asked").toBeGreaterThan(0);
    expect(run.output).not.toMatch(/cannot be bound|NOT NULL constraint|Cannot read properties|Unknown named parameter/);
    expect(run.status, run.output).toBe(0);
    expectOnlyWellFormedEntities(await withStore(s.dir, readState));
  }, 120_000);

  it("entities stored on pending facts by an earlier extract: the run completes", async () => {
    const baseUrl = await fakeHost({});
    const s = store(baseUrl);
    await withStore(s.dir, (db) =>
      seedPending(db, {
        alex: JSON.stringify([...MALFORMED, ACME]),
        sam: JSON.stringify([INITECH_BAD_ID]),
      }),
    );

    const run = await integrate(s);

    expect(run.output).not.toMatch(/cannot be bound|NOT NULL constraint|Cannot read properties|Unknown named parameter/);
    expect(run.status, run.output).toBe(0);
    expectOnlyWellFormedEntities(await withStore(s.dir, readState));
  }, 120_000);
});
