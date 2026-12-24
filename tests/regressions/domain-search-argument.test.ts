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
const { structuredSearch } = await import("../../src/search/index.js");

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
  return { client, search };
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
});
