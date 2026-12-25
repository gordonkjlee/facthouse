/**
 * fix/domain-search-argument: `search_knowledge` (and `facthouse search
 * --domain`, and `structuredSearch`) passed the caller's `domain` to the store
 * as sent, while every fact is filed under the domain rule's spelling
 * (`normaliseDomainName`: lower case, `_` for whitespace, Unicode NFC) — or,
 * in a store an older engine wrote, under the spelling its facts already use.
 * So "Preferences", " work life " or a decomposed "cafe" + U+0301 named no
 * stored domain, and the domain's facts never joined the ranking.
 *
 * Driven through an in-memory MCP client on both engines (PGlite for
 * Postgres). Synthetic store; Alex / Acme only. The query shares no word with
 * any fact, so a fact comes back only through the domain list.
 */

import { describe, it, expect, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertFact } = await import("../../src/db/facts.js");
const { registerReadTools } = await import("../../src/tools/read-tools.js");
const { runSearch } = await import("../../src/cli/query.js");
const { structuredSearch, hybridSearch, storedDomainSpellings } = await import("../../src/search/index.js");
const { ensureDomain } = await import("../../src/db/domains.js");

type Engine = "sqlite" | "postgres";
const ENGINES: Engine[] = ["sqlite", "postgres"];

/** Precomposed: c a f U+00E9. */
const NFC = "caf\u00e9";
/** Decomposed: c a f e U+0301. */
const NFD = "cafe\u0301";
/** Shares no word with any fact below. */
const QUERY = "zeppelin";

const open: Db[] = [];
async function store(engine: Engine): Promise<Db> {
  let db: Db;
  if (engine === "sqlite") {
    db = openDatabase(":memory:");
    await applySchema(db);
  } else {
    db = await openPgliteDatabase();
  }
  open.push(db);
  return db;
}
afterEach(async () => {
  for (const db of open.splice(0)) await closeDatabase(db);
});

async function seed(db: Db, facts: Array<[content: string, domain: string]>): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const [content, domain] of facts) {
    const f = await insertFact(db, { content, domain, source_type: "test" });
    ids.set(content, f.id);
  }
  return ids;
}

async function searchClient(db: Db) {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
  registerReadTools(server, db);
  const [x, y] = InMemoryTransport.createLinkedPair();
  await server.connect(x);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(y);
  const schemas = async (): Promise<string[]> => {
    const r = (await client.callTool({ name: "get_schemas", arguments: {} })) as { content: Array<{ text: string }> };
    const body = JSON.parse(r.content.map((c) => c.text).join("")) as { domains: Array<{ name: string }> };
    return body.domains.map((d) => d.name);
  };
  const search = async (args: Record<string, unknown>): Promise<string[]> => {
    const r = (await client.callTool({ name: "search_knowledge", arguments: args })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    const text = r.content.map((c) => c.text).join("");
    expect(r.isError, text).not.toBe(true);
    const body = JSON.parse(text) as { results: Array<{ fact: { id: string } }> };
    return body.results.map((x) => x.fact.id);
  };
  return { client, search, schemas };
}

const FACTS: Array<[string, string]> = [
  ["Alex prefers oat milk in coffee", "preferences"],
  ["Alex leads the platform team at Acme", "work_life"],
  ["Alex meets clients at the corner cafe on Fridays", NFC],
  ["Alex keeps a spare umbrella in the car", "general"],
];

describe.each(ENGINES)("search's domain argument names the stored domain (%s)", (engine) => {
  it("control: the stored spelling brings the domain's fact in, and no domain brings none", async () => {
    const db = await store(engine);
    const ids = await seed(db, FACTS);
    const { client, search } = await searchClient(db);
    try {
      expect(await search({ query: QUERY })).toEqual([]);
      expect(await search({ query: QUERY, domain: "preferences" })).toEqual([ids.get(FACTS[0][0])]);
    } finally {
      await client.close();
    }
  });

  it.each([
    ["capitalised", "Preferences", 0],
    ["padded, with a space for the underscore", " work life ", 1],
    ["decomposed accent", NFD, 2],
    ["upper case and decomposed", "CAFE\u0301", 2],
  ] as const)("a %s domain finds the facts filed under the domain rule's spelling", async (_label, domain, index) => {
    const db = await store(engine);
    const ids = await seed(db, FACTS);
    const { client, search } = await searchClient(db);
    try {
      expect(await search({ query: QUERY, domain })).toEqual([ids.get(FACTS[index][0])]);
    } finally {
      await client.close();
    }
  });

  it("a store an older engine filed under the decomposed spelling: the precomposed argument finds those facts", async () => {
    const db = await store(engine);
    const ids = await seed(db, [
      ["Alex meets clients at the corner cafe on Fridays", NFD],
      ["Alex orders a flat white every morning", NFD],
    ]);
    const { client, search } = await searchClient(db);
    try {
      expect((await search({ query: QUERY, domain: NFC })).sort()).toEqual([...ids.values()].sort());
    } finally {
      await client.close();
    }
  });

  it("a store already split between the two spellings: every spelling of the name brings in both halves", async () => {
    // Facts under both spellings (only where an older engine split the name):
    // two under the decomposed one, one under the precomposed one.
    const db = await store(engine);
    const ids = await seed(db, [
      ["Alex meets clients at the corner cafe on Fridays", NFD],
      ["Alex orders a flat white every morning", NFD],
      ["Alex tips the barista in cash", NFC],
    ]);
    const all = [...ids.values()].sort();
    const { client, search } = await searchClient(db);
    try {
      // The exact minority spelling found its fact before this fix; it must still, and the rest too.
      for (const domain of [NFC, NFD, "CAF\u00c9", " Cafe\u0301 "]) {
        expect((await search({ query: QUERY, domain })).sort(), JSON.stringify(domain)).toEqual(all);
      }
    } finally {
      await client.close();
    }
  });

  it("a blank domain is no domain: it does not bring in the fallback domain's facts", async () => {
    const db = await store(engine);
    await seed(db, FACTS);
    const { client, search } = await searchClient(db);
    try {
      expect(await search({ query: QUERY, domain: "   " })).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("facthouse search --domain takes the same argument the same way", async () => {
    const db = await store(engine);
    const ids = await seed(db, FACTS);
    const response = await runSearch(db, { query: QUERY, domain: "Preferences" });
    expect(response.results.map((r) => r.fact.id)).toEqual([ids.get(FACTS[0][0])]);
  });

  it("structuredSearch's domain filter takes the same argument the same way", async () => {
    const db = await store(engine);
    const ids = await seed(db, [
      ["Alex meets clients at the corner cafe on Fridays", NFD],
      ["Alex prefers oat milk in coffee", "preferences"],
    ]);
    expect((await structuredSearch(db, { domain: "Preferences" })).map((f) => f.id)).toEqual([
      ids.get("Alex prefers oat milk in coffee"),
    ]);
    expect((await structuredSearch(db, { domain: NFC })).map((f) => f.id)).toEqual([
      ids.get("Alex meets clients at the corner cafe on Fridays"),
    ]);
  });
  it.each([
    ["precomposed", NFC, NFD],
    ["decomposed", NFD, NFC],
  ] as const)("past the cut: a newer fact under the less-used spelling comes back first, the many filed %s", async (_label, manySpelling, newSpelling) => {
    // More facts under one spelling than either read keeps (hybridSearch's
    // pool is 50, structuredSearch's limit 20), then one newer under the
    // other. Both directions, so no fixed spelling order can pass both.
    const db = await store(engine);
    const many: Array<[string, string]> = [];
    for (let i = 0; i < 60; i++) many.push([`Alex visited cafe number ${i}`, manySpelling]);
    await seed(db, many);
    await db.prepare(`UPDATE facts SET created_at = ?`).run("2026-01-01T00:00:00.000Z");
    const ids = await seed(db, [["Alex tips the barista in cash", newSpelling]]);
    const newest = ids.get("Alex tips the barista in cash")!;
    for (const domain of [NFC, NFD, "CAF\u00c9"]) {
      const found = (await hybridSearch(db, QUERY, { domain })).results.map((r) => r.fact.id);
      expect(found, JSON.stringify(domain)).toContain(newest);
      expect((await structuredSearch(db, { domain }))[0]?.id, JSON.stringify(domain)).toBe(newest);
    }
  });

  it.each([
    ["whitespace only", "   ", "   "],
    // A lone surrogate is stored as U+FFFD; the argument as sent still matches it, as on main.
    ["holding a lone surrogate", "x\ud800y", "x\ud800y"],
  ] as const)("a stored spelling %s the rule never makes: its exact argument still finds it", async (_label, stored, argument) => {
    const db = await store(engine);
    const ids = await seed(db, [["Alex keeps a spare key with a neighbour", stored]]);
    const found = (await hybridSearch(db, QUERY, { domain: argument })).results.map((r) => r.fact.id);
    expect(found).toEqual([...ids.values()]);
    expect((await structuredSearch(db, { domain: argument })).map((f) => f.id)).toEqual([...ids.values()]);
  });

  it("the spelling get_schemas lists finds the domain's facts, even when init seeded it as written", async () => {
    // init seeds `domains` from config names as written; facts are filed under the rule's spelling.
    const db = await store(engine);
    await ensureDomain(db, "Work Life");
    const ids = await seed(db, [["Alex leads the platform team at Acme", "work_life"]]);
    const { client, search, schemas } = await searchClient(db);
    try {
      expect(await schemas()).toContain("Work Life");
      expect(await search({ query: QUERY, domain: "Work Life" })).toEqual([...ids.values()]);
    } finally {
      await client.close();
    }
  });

  it("a spelling the rule never makes (written verbatim by a merge's domain map) is found with the rule's spelling too", async () => {
    const db = await store(engine);
    const ids = await seed(db, [
      ["Alex leads the platform team at Acme", "Work Life"],
      ["Alex reviews budgets on Mondays", "work_life"],
    ]);
    const all = [...ids.values()].sort();
    for (const domain of ["work_life", "Work Life", "WORK LIFE"]) {
      const found = (await hybridSearch(db, QUERY, { domain })).results.map((r) => r.fact.id).sort();
      expect(found, domain).toEqual(all);
    }
  });

  it("structuredSearch: a domain that names nothing returns nothing, never every fact", async () => {
    const db = await store(engine);
    await seed(db, FACTS);
    for (const domain of ["nosuch", "   ", "pref\u0000erences"]) {
      expect(await structuredSearch(db, { domain }), JSON.stringify(domain)).toEqual([]);
    }
  });

  it("a NUL in the domain argument is no stored domain: no error, no domain list", async () => {
    const db = await store(engine);
    await seed(db, FACTS);
    const response = await hybridSearch(db, QUERY, { domain: "pref\u0000erences" });
    expect(response.results).toEqual([]);
  });
  it("storedDomainSpellings: the stored spellings of the name plus the argument as sent", async () => {
    const db = await store(engine);
    await seed(db, [
      ["Alex visits the cafe", NFC],
      ["Alex tips the barista", NFD],
      ["Alex leads the platform team at Acme", "Work Life"],
      ["Alex prefers tea", "preferences"],
    ]);
    const sorted = async (raw: string | undefined) => (await storedDomainSpellings(db, raw)).sort();
    expect(await sorted(undefined)).toEqual([]);
    expect(await sorted("")).toEqual([]);
    expect(await sorted("   ")).toEqual(["   "]);
    expect(await sorted("CAF\u00c9")).toEqual(["CAF\u00c9", NFC, NFD].sort());
    expect(await sorted(NFD)).toEqual([NFC, NFD].sort());
    expect(await sorted("work_life")).toEqual(["Work Life", "work_life"]);
    expect(await sorted("nosuch")).toEqual(["nosuch"]);
    expect(await sorted("pref\u0000erences")).toEqual([]);
  });
});
