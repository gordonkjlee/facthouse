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
 * `relationship` are non-blank strings with no NUL character; anything else is
 * skipped and its fact still integrates. `type` is trimmed; a relationship that
 * is `subject_of` apart from case and spaces is the subject link. An
 * `existing_id` that is not a non-empty string without NUL is ignored (the
 * entity resolves by name instead). Applies to every path entities reach the
 * graph by: a provider's entity stage and entities stored on a pending fact.
 * A stored list with no usable entity is asked again, as an empty one is.
 * Skipped entities are counted for facts the run wrote, said once per run on
 * stderr, on the CLI card and as `entities_skipped` over MCP.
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
  // NUL: SQLite stores it, Postgres refuses the whole run (challenge EA-1).
  { name: "Nul\u0000corp", type: "organisation", relationship: "mentions" },
  { name: "Pied Piper", type: "organi\u0000sation", relationship: "mentions" },
  { name: "Massive Dynamic", type: "organisation", relationship: "men\u0000tions" },
  // Nothing left once folded (challenge R2-3): a zero-width space, a dash.
  { name: "\u200b", type: "organisation", relationship: "mentions" },
  { name: "Cyberdyne", type: "\u2014", relationship: "mentions" },
];
const MALFORMED_NAMES = [
  "Northwind", "Globex", "Umbrella", "Hooli", "Soylent", "Vandelay", "Wonka",
  "Stark Industries", "Tyrell", "Pied Piper", "Massive Dynamic", "Cyberdyne",
];
/** The run line every surface prints (stderr) when a run skipped entities. */
const SKIP_LINE = /integrate: skipped (\d+) entit(?:y|ies) without a usable name, type or relationship/;

const ACME = { name: "Acme", type: "organisation", relationship: "subject_of" };
/** The same entity again, by another spelling, with an id Postgres cannot bind (NUL). */
const ACME_AGAIN = { name: "ACME", type: "organisation", relationship: "employer", existing_id: "acme\u0000" };
/** Usable: an `existing_id` that is not an id, a padded type, a near-miss subject link. */
const INITECH_BAD_ID = { name: "Initech", type: " organisation ", relationship: " Subject_Of ", existing_id: { id: 1 } };
const INITECH = { name: "Initech", type: "organisation", relationship: "subject_of" };
const ALEX_ENTITIES = [...MALFORMED, ACME, ACME_AGAIN];

const ALEX_FACT = "Alex works at Acme as a data engineer";
const SAM_FACT = "Sam leads the platform team at Initech";

interface StoreState {
  facts: string[];
  pending: number;
  entities: Array<{ name: string; type: unknown }>;
  links: Array<{ content: string; name: string; relationship: string }>;
  selfEdges: number;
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
        WHERE e.is_self = 0 ORDER BY f.content, e.name, fe.relationship`,
    )
    .all()) as Array<{ content: string; name: string; relationship: string }>;
  const selfEdges = (await db
    .prepare(`SELECT count(*) AS n FROM entity_edges WHERE from_entity = to_entity`)
    .get()) as { n: number | string };
  return {
    facts: facts.map((f) => f.content),
    pending: Number(pending.n),
    entities,
    links,
    selfEdges: Number(selfEdges.n),
  };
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
    { content: ALEX_FACT, name: "Acme", relationship: "employer" },
    { content: ALEX_FACT, name: "Acme", relationship: "subject_of" },
    { content: SAM_FACT, name: "Initech", relationship: "subject_of" },
  ]);
  expect(state.selfEdges, "two mentions of one entity are not a co-mention of itself").toBe(0);
  for (const name of MALFORMED_NAMES) {
    expect(state.entities.map((e) => e.name)).not.toContain(name);
  }
  expect(state.entities.some((e) => e.name.includes("\u0000"))).toBe(false);
}

/** The stderr lines that report skipped entities, from a console.error spy. */
function skipLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => SKIP_LINE.test(l));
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

const INTEGRATE = { copy: false, extract: false, integrate: true } as const;

/** A provider whose entity stage hands back `byContent`, as received, and records what it was asked. */
function entityProvider(byContent: Record<string, unknown>, asked: string[][] = []) {
  return {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    async extractEntities(facts: Array<{ id: string; content: string }>) {
      asked.push(facts.map((f) => f.content));
      return new Map(facts.filter((f) => f.content in byContent).map((f) => [f.id, byContent[f.content]])) as never;
    },
  };
}

const neverAsked = {
  ...createHeuristicProvider(PERSONAL_VOCABULARY),
  async extractEntities() {
    throw new Error("stored entities must not be re-asked");
  },
};

describe("integrate keeps its facts when a provider returns malformed entities", () => {
  let db: Db;
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    db = openDatabase(":memory:");
    await applySchema(db);
    errors = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    await closeDatabase(db).catch(() => undefined);
    vi.restoreAllMocks();
  });

  it("drops each malformed entity, links the well-formed ones, integrates every fact", async () => {
    await seedPending(db);
    const provider = entityProvider({ [ALEX_FACT]: ALEX_ENTITIES, [SAM_FACT]: [INITECH_BAD_ID] });
    const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
    expect(result.factsIntegrated).toBe(2);
    expect(result.entitiesCreated).toBe(2);
    expect(result.entitiesLinked).toBe(3);
    expect(result.entitiesSkipped).toBe(MALFORMED.length);
    expectOnlyWellFormedEntities(await readState(db));
  });

  it("says once on stderr how many it skipped, counts only, no entity text", async () => {
    await seedPending(db);
    const provider = entityProvider({ [ALEX_FACT]: ALEX_ENTITIES, [SAM_FACT]: [INITECH_BAD_ID] });
    await consolidate(db, provider as never, undefined, null, INTEGRATE);
    const lines = skipLines(errors);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.match(SKIP_LINE)![1]).toBe(String(MALFORMED.length));
    for (const name of [...MALFORMED_NAMES, "Acme", "Initech", "Nul"]) expect(lines[0]).not.toContain(name);
  });

  it("well-formed entities only: nothing skipped, no skip line", async () => {
    await seedPending(db);
    const provider = entityProvider({ [ALEX_FACT]: [ACME], [SAM_FACT]: [INITECH] });
    const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
    expect(result.entitiesSkipped).toBe(0);
    expect(skipLines(errors)).toEqual([]);
  });

  it("entities stored on a pending fact go through the same rule", async () => {
    await seedPending(db, {
      alex: JSON.stringify(ALEX_ENTITIES),
      sam: JSON.stringify([INITECH_BAD_ID]),
    });
    const result = await consolidate(db, neverAsked as never, undefined, null, INTEGRATE);
    expect(result.factsIntegrated).toBe(2);
    expect(result.entitiesSkipped).toBe(MALFORMED.length);
    expectOnlyWellFormedEntities(await readState(db));
  });

  it("a list that is not a list is skipped as one entity; no list is nothing", async () => {
    await seedPending(db);
    const provider = entityProvider({ [ALEX_FACT]: "Acme", [SAM_FACT]: null });
    const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
    expect(result.factsIntegrated).toBe(2);
    expect(result.entitiesSkipped).toBe(1);
    expect((await readState(db)).entities).toEqual([]);
  });

  it("counts skipped entities only for facts the run wrote (a duplicate's are not counted)", async () => {
    const stored = JSON.stringify([ACME, { name: "Northwind", relationship: "mentions" }]);
    const session = await createSession(db, { source_tool: "test", project: null });
    for (let i = 0; i < 2; i++) {
      await insertSessionFact(db, {
        session_id: session.id,
        content: ALEX_FACT,
        source_origin: "inferred",
        consolidation_id: null,
        source_quality: "http",
        entities_json: stored,
      });
    }
    const result = await consolidate(db, neverAsked as never, undefined, null, INTEGRATE);
    expect((await readState(db)).facts).toEqual([ALEX_FACT]);
    expect(result.entitiesSkipped).toBe(1);
  });

  // One rule for a stored list: no usable entity means ask the entity stage,
  // as an empty stored list is asked today; drops in a list that is replaced
  // are not counted.
  for (const [label, stored] of [
    ["an empty list", "[]"],
    ["text that is not JSON", "not json"],
    ["JSON null", "null"],
    ["an object, not a list", JSON.stringify({ name: "Acme" })],
    ["a list with no usable entity", JSON.stringify([{ name: "Northwind", relationship: "mentions" }])],
    ["a list of a null and a string", JSON.stringify([null, "Acme"])],
  ] as const) {
    it(`a stored entity list that is ${label}: the entity stage is asked for that fact`, async () => {
      await seedPending(db, { alex: stored, sam: JSON.stringify([INITECH]) });
      const asked: string[][] = [];
      const provider = entityProvider({ [ALEX_FACT]: [ACME] }, asked);
      const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
      expect(asked).toEqual([[ALEX_FACT]]);
      expect(result.factsIntegrated).toBe(2);
      expect(result.entitiesSkipped).toBe(0);
      expect((await readState(db)).links).toEqual([
        { content: ALEX_FACT, name: "Acme", relationship: "subject_of" },
        { content: SAM_FACT, name: "Initech", relationship: "subject_of" },
      ]);
    });
  }

  it("two well-formed mentions of one entity write no co_mentioned edge to itself", async () => {
    await seedPending(db);
    const provider = entityProvider({
      [ALEX_FACT]: [ACME, { name: "ACME", type: "organisation", relationship: "employer" }],
      [SAM_FACT]: [],
    });
    await consolidate(db, provider as never, undefined, null, INTEGRATE);
    expect((await readState(db)).selfEdges).toBe(0);
  });

  it("a padded type is trimmed and a near-miss subject_of is the subject link", async () => {
    await seedPending(db);
    const provider = entityProvider({
      [ALEX_FACT]: [],
      [SAM_FACT]: [{ name: "Initech", type: " organisation ", relationship: " Subject_Of " }],
    });
    await consolidate(db, provider as never, undefined, null, INTEGRATE);
    const state = await readState(db);
    expect(state.entities).toEqual([{ name: "Initech", type: "organisation" }]);
    expect(state.links).toEqual([{ content: SAM_FACT, name: "Initech", relationship: "subject_of" }]);
  });

  // Challenge R3-2: a name needs one visible character, not a letter. The
  // engine before this fix stored these and found them again by their exact
  // canonical name; a zero-width space or a dash alone is still no name.
  it("names made only of emoji or punctuation are kept and found again; invisible or dash-only names are not", async () => {
    const HEART = "\u2764\ufe0f";
    const band = (name: string) => ({ name, type: "band", relationship: "mentions" });
    await seedPending(db);
    const provider = entityProvider({
      [ALEX_FACT]: [band(HEART), band("!!!"), band("\u200b"), band("\u2014")],
      [SAM_FACT]: [band(HEART)],
    });
    const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
    expect(result.factsIntegrated).toBe(2);
    expect(result.entitiesCreated).toBe(2);
    expect(result.entitiesLinked).toBe(3);
    expect(result.entitiesSkipped).toBe(2);
    const state = await readState(db);
    expect(state.entities.map((e) => e.name).sort()).toEqual(["!!!", HEART].sort());
    expect(state.links).toEqual(
      [
        { content: ALEX_FACT, name: "!!!", relationship: "mentions" },
        { content: ALEX_FACT, name: HEART, relationship: "mentions" },
        { content: SAM_FACT, name: HEART, relationship: "mentions" },
      ].sort((a, b) => (a.content + a.name).localeCompare(b.content + b.name)),
    );

    // Found again by a later run: no second entity for the same name.
    const session = await createSession(db, { source_tool: "test", project: null });
    const LATER = "Robin saw the band play in Leeds";
    await insertSessionFact(db, {
      session_id: session.id,
      content: LATER,
      source_origin: "inferred",
      consolidation_id: null,
      source_quality: "http",
      entities_json: JSON.stringify([band("!!!"), band(HEART)]),
    });
    const again = await consolidate(db, neverAsked as never, undefined, null, INTEGRATE);
    expect(again.factsIntegrated).toBe(1);
    expect(again.entitiesCreated).toBe(0);
    expect(again.entitiesLinked).toBe(2);
    expect((await readState(db)).entities).toHaveLength(2);
  });

  // Challenge R3-1: a model that sends two rows for one fact, the first with
  // no usable entity, loses nothing: the first list with a usable entity wins.
  it("two rows for one fact from the HTTP entity stage, the first unusable: the usable one is linked", async () => {
    const { createHttpProvider } = await import("../../src/intelligence/http.js");
    await seedPending(db);
    const ids = (await db.prepare(`SELECT id, content FROM session_facts`).all()) as Array<{ id: string; content: string }>;
    const idOf = (content: string) => ids.find((r) => r.content === content)!.id;
    const http = createHttpProvider({
      model: "qwen2.5:7b",
      fetch: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    facts: [
                      { id: idOf(ALEX_FACT), entities: [{ name: "Acme", relationship: "subject_of" }] },
                      { id: idOf(ALEX_FACT), entities: [ACME] },
                      { id: idOf(SAM_FACT), entities: [INITECH] },
                    ],
                  }),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 4 },
          });
        },
      }),
    });
    const provider = { ...createHeuristicProvider(PERSONAL_VOCABULARY), extractEntities: http.extractEntities };
    const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
    expect(result.factsIntegrated).toBe(2);
    expect(result.entitiesSkipped).toBe(0);
    expect((await readState(db)).links).toEqual([
      { content: ALEX_FACT, name: "Acme", relationship: "subject_of" },
      { content: SAM_FACT, name: "Initech", relationship: "subject_of" },
    ]);
  });

  it("MCP consolidate carries entities_skipped, and its description names the field", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { createSessionManager } = await import("../../src/tools/session-manager.js");
    const { createFactManager } = await import("../../src/tools/fact-manager.js");
    await seedPending(db);
    const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
    const sessions = createSessionManager(db);
    await sessions.startSession("test", null);
    const facts = createFactManager(db, sessions, {
      autoLinkEvents: 0,
      intelligence: entityProvider({ [ALEX_FACT]: ALEX_ENTITIES, [SAM_FACT]: [INITECH_BAD_ID] }) as never,
      serverConfig: { domains: PERSONAL_VOCABULARY, extraction: { enabled: true } } as never,
    });
    facts.registerTools(server);
    const [x, y] = InMemoryTransport.createLinkedPair();
    await server.connect(x);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(y);
    try {
      const r = (await client.callTool({ name: "consolidate", arguments: {} })) as { content: Array<{ text: string }> };
      const body = JSON.parse(r.content.map((c) => c.text).join("")) as Record<string, unknown>;
      expect(body.facts_integrated, JSON.stringify(body).slice(0, 400)).toBe(2);
      expect(body.entities_skipped).toBe(MALFORMED.length);
      const description = (await client.listTools()).tools.find((t) => t.name === "consolidate")?.description ?? "";
      expect(description).toMatch(/entities_skipped/);
      expect(description).not.toMatch(/facthouse [a-z]|--[a-z]/);
    } finally {
      await client.close();
    }
  });
});

describe("the same run on Postgres (PGlite)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("drops each malformed entity (NUL included), links the well-formed ones, integrates every fact", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { openPgliteDatabase } = await import("../helpers/pglite-store.js");
    const db = await openPgliteDatabase();
    try {
      await seedPending(db);
      const provider = entityProvider({ [ALEX_FACT]: ALEX_ENTITIES, [SAM_FACT]: [INITECH_BAD_ID] });
      const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
      expect(result.factsIntegrated).toBe(2);
      expect(result.entitiesSkipped).toBe(MALFORMED.length);
      expectOnlyWellFormedEntities(await readState(db));
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);

  // Challenge R2-1: Postgres refuses a btree index row over 2704 bytes
  // (idx_entities_canonical_type holds name and type, idx_entities_type the
  // type, fact_entities_pkey the relationship). SQLite stores any length.
  /** 3000 varied characters: non-repetitive, so Postgres cannot compress it under the limit. */
  function varied(n: number, seed: number): string {
    const letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let s = seed >>> 0;
    let out = "";
    for (let i = 0; i < n; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      out += i % 9 === 8 ? " " : letters[s % letters.length];
    }
    return out;
  }
  for (const field of ["name", "type", "relationship"] as const) {
    it(`a 3000-character ${field} does not lose the run`, async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { openPgliteDatabase } = await import("../helpers/pglite-store.js");
      const db = await openPgliteDatabase();
      try {
        await seedPending(db);
        const provider = entityProvider({
          [ALEX_FACT]: [{ ...ACME, [field]: varied(3000, field.length) }],
          [SAM_FACT]: [INITECH],
        });
        const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
        expect(result.factsIntegrated).toBe(2);
        expect(result.entitiesSkipped).toBe(1);
        const state = await readState(db);
        expect(state.entities).toEqual([{ name: "Initech", type: "organisation" }]);
        expect(state.links).toEqual([{ content: SAM_FACT, name: "Initech", relationship: "subject_of" }]);
      } finally {
        await closeDatabase(db);
      }
    }, 60_000);
  }

  it("a NUL in an otherwise well-formed name does not lose the run", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { openPgliteDatabase } = await import("../helpers/pglite-store.js");
    const db = await openPgliteDatabase();
    try {
      await seedPending(db);
      const provider = entityProvider({
        [ALEX_FACT]: [{ name: "Acme\u0000", type: "organisation", relationship: "subject_of" }],
        [SAM_FACT]: [INITECH],
      });
      const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
      expect(result.factsIntegrated).toBe(2);
      expect(result.entitiesSkipped).toBe(1);
      expect((await readState(db)).entities).toEqual([{ name: "Initech", type: "organisation" }]);
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// The surface the owner saw: consolidate --integrate on the command line
// ---------------------------------------------------------------------------

const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));

describe.runIf(existsSync(CLI))("consolidate --integrate on the command line, local model returns malformed entities", () => {
  let scratch: string;
  let server: Server | null = null;
  let entityReplies = 0;
  let entityPrompts: string[] = [];

  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "fh-enttype-"));
    entityReplies = 0;
    entityPrompts = [];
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
          entityPrompts.push(prompt);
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
  function store(baseUrl: string): {
    dir: string;
    env: NodeJS.ProcessEnv;
    claudeAttempts: () => number;
    claudeEntityCalls: () => number;
  } {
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
      // Records which stage each billed attempt was for, then fails; never a model.
      `let input = process.argv.slice(2).join(" ");\n` +
        `process.stdin.on("data", (d) => (input += d));\n` +
        `process.stdin.on("end", () => {\n` +
        `  const stage = input.includes("You identify the named things") ? "entities" : "other";\n` +
        `  require("fs").appendFileSync(${JSON.stringify(counter)}, stage + "\\n");\n` +
        `  process.exit(3);\n` +
        `});\n`,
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
      // Integrate's reconcile and supersede go to the (failing) CLI on this
      // config whatever the entities; what must not happen is the entity
      // stage falling back to the billed CLI.
      claudeAttempts: () =>
        existsSync(counter) ? readFileSync(counter, "utf-8").split("\n").filter(Boolean).length : 0,
      claudeEntityCalls: () =>
        existsSync(counter) ? readFileSync(counter, "utf-8").split("\n").filter((l) => l === "entities").length : 0,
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

  const CRASH = /cannot be bound|NOT NULL constraint|Cannot read properties|Unknown named parameter/;

  it("the entity stage's reply (no type, null type, no name, wrong shapes): the run completes", async () => {
    const baseUrl = await fakeHost({ [ALEX_FACT]: ALEX_ENTITIES, [SAM_FACT]: [INITECH_BAD_ID] });
    const s = store(baseUrl);
    await withStore(s.dir, (db) => seedPending(db));

    const run = await integrate(s);

    expect(entityReplies, "the entity stage was asked").toBeGreaterThan(0);
    expect(run.output).not.toMatch(CRASH);
    expect(run.status, run.output).toBe(0);
    expectOnlyWellFormedEntities(await withStore(s.dir, readState));
    // The card keeps its row; the run line says it once; no model was billed.
    expect(run.output).toMatch(new RegExp(`Entities\\s+2 created, 3 linked, ${MALFORMED.length} skipped`));
    expect(run.output.split("\n").filter((l) => SKIP_LINE.test(l))).toHaveLength(1);
    expect(s.claudeEntityCalls(), "the entity stage never fell back to the billed CLI").toBe(0);
    // The prompt states the shape the rule enforces (one definition, every key).
    for (const key of ["name", "type", "relationship"]) {
      expect(entityPrompts[0], `entity-stage prompt names "${key}"`).toContain(`"${key}"`);
    }
  }, 120_000);

  it("entities stored on pending facts by an earlier extract: the run completes", async () => {
    const baseUrl = await fakeHost({});
    const s = store(baseUrl);
    await withStore(s.dir, (db) =>
      seedPending(db, {
        alex: JSON.stringify(ALEX_ENTITIES),
        sam: JSON.stringify([INITECH_BAD_ID]),
      }),
    );

    const run = await integrate(s);

    expect(entityReplies, "stored lists with a usable entity are not asked again").toBe(0);
    expect(run.output).not.toMatch(CRASH);
    expect(run.status, run.output).toBe(0);
    expectOnlyWellFormedEntities(await withStore(s.dir, readState));
    expect(run.output).toMatch(new RegExp(`Entities\\s+2 created, 3 linked, ${MALFORMED.length} skipped`));
    expect(run.output.split("\n").filter((l) => SKIP_LINE.test(l))).toHaveLength(1);
    expect(s.claudeEntityCalls(), "the entity stage never fell back to the billed CLI").toBe(0);
  }, 120_000);

  it("well-formed entities only (control): no skipped count, no skip line, no billed entity call", async () => {
    const baseUrl = await fakeHost({ [ALEX_FACT]: [ACME], [SAM_FACT]: [INITECH] });
    const s = store(baseUrl);
    await withStore(s.dir, (db) => seedPending(db));

    const run = await integrate(s);

    expect(run.status, run.output).toBe(0);
    expect(run.output).toMatch(/Entities\s+2 created, 2 linked\s*$/m);
    expect(run.output).not.toMatch(SKIP_LINE);
    expect(s.claudeAttempts(), "precondition: the fake CLI is reached on this config, so its count measures something").toBeGreaterThan(0);
    expect(s.claudeEntityCalls(), "the entity stage never fell back to the billed CLI").toBe(0);
  }, 120_000);
});
