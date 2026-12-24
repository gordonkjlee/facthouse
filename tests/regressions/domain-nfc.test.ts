/**
 * fix/domain-nfc: a domain name spelt with a precomposed letter ("café",
 * U+00E9) and the same name spelt with a combining accent ("cafe" + U+0301)
 * look identical and are one domain to anyone reading them, but the domain
 * rule (`normaliseDomainName`) folds only case and whitespace, so they were
 * stored, routed and listed as two domains. Facts split between them, and
 * integrate's same-domain checks (duplicates, supersession) saw only half.
 *
 * Driven on the real write path: `capture_fact` through an in-memory MCP
 * client, then integrate with the built-in rules. Both engines (PGlite for
 * Postgres). Synthetic store; Alex / Acme only.
 */

import { describe, it, expect, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { createSessionManager } = await import("../../src/tools/session-manager.js");
const { createFactManager } = await import("../../src/tools/fact-manager.js");
const { DOMAIN_MAX_CHARS, KNOWN_DOMAIN_MAX_BYTES, DOMAIN_PAIR_MAX_BYTES } = await import("../../src/intelligence/stage-shapes.js");
const { ensureDomain } = await import("../../src/db/domains.js");
const { insertFact } = await import("../../src/db/facts.js");
const { createSession } = await import("../../src/db/sessions.js");
const { insertOlderSessionFact } = await import("../helpers/older-session-fact.js");

type Engine = "sqlite" | "postgres";
const ENGINES: Engine[] = ["sqlite", "postgres"];

/** Precomposed: c a f U+00E9. */
const NFC = "caf\u00e9";
/** Decomposed: c a f e U+0301. */
const NFD = "cafe\u0301";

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

async function captureClient(db: Db) {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
  const sessions = createSessionManager(db);
  await sessions.startSession("test", null);
  const facts = createFactManager(db, sessions, {
    autoLinkEvents: 0,
    intelligence: createHeuristicProvider(),
    serverConfig: { extraction: { enabled: true }, temporal: { mode: "default" }, intelligence: { provider: "heuristic" } } as never,
  });
  facts.registerTools(server);
  const [x, y] = InMemoryTransport.createLinkedPair();
  await server.connect(x);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(y);
  const capture = async (args: Record<string, unknown>) => {
    const r = (await client.callTool({ name: "capture_fact", arguments: args })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(r.isError, r.content.map((c) => c.text).join("")).not.toBe(true);
  };
  return { client, capture };
}

const integrate = (db: Db, config?: unknown) =>
  consolidate(db, createHeuristicProvider() as never, config as never, null, { copy: false, extract: false, integrate: true });

const sorted = (rows: Array<{ v: string }>) => rows.map((r) => r.v).sort();
const factDomains = async (db: Db) =>
  sorted((await db.prepare(`SELECT DISTINCT domain AS v FROM facts`).all()) as Array<{ v: string }>);
const domainRows = async (db: Db) =>
  sorted((await db.prepare(`SELECT name AS v FROM domains`).all()) as Array<{ v: string }>);
const storedHints = async (db: Db) =>
  sorted((await db.prepare(`SELECT domain_hint AS v FROM session_facts`).all()) as Array<{ v: string }>);

describe.each(ENGINES)("one domain whatever the Unicode spelling (%s)", (engine) => {
  it("precondition: the two spellings differ as strings and are equal under NFC", () => {
    expect(NFC).not.toBe(NFD);
    expect(NFD.normalize("NFC")).toBe(NFC);
  });

  it("capture_fact with the decomposed and the precomposed spelling: the stored hints are one spelling", async () => {
    const db = await store(engine);
    const { client, capture } = await captureClient(db);
    try {
      await capture({ content: "Alex meets clients at the corner cafe on Fridays", domain_hint: NFD });
      await capture({ content: "Alex orders a flat white every morning", domain_hint: NFC });
      expect(await storedHints(db)).toEqual([NFC, NFC]);
    } finally {
      await client.close();
    }
  });

  it("integrated, the two captures land in one domain and the store lists it once", async () => {
    const db = await store(engine);
    const { client, capture } = await captureClient(db);
    try {
      await capture({ content: "Alex meets clients at the corner cafe on Fridays", domain_hint: NFD });
      await capture({ content: "Alex orders a flat white every morning", domain_hint: NFC });
    } finally {
      await client.close();
    }
    const result = await integrate(db);
    expect(result.factsIntegrated).toBe(2);
    expect(await factDomains(db)).toEqual([NFC]);
    expect(await domainRows(db)).toEqual([NFC]);
  });

  it("a store an older engine wrote under the decomposed spelling: new facts join that domain, no second one", async () => {
    // Seeded as an older engine left it: a domains row and an integrated fact
    // under the decomposed spelling (that engine stored the spelling it was sent).
    const db = await store(engine);
    await ensureDomain(db, NFD);
    await insertFact(db, { content: "Alex meets clients at the corner cafe on Fridays", domain: NFD, source_type: "test" });
    expect(await factDomains(db), "precondition: the seed holds the decomposed spelling").toEqual([NFD]);
    const { client, capture } = await captureClient(db);
    try {
      await capture({ content: "Alex orders a flat white every morning", domain_hint: NFC });
    } finally {
      await client.close();
    }
    const result = await integrate(db);
    expect(result.factsIntegrated).toBe(1);
    expect(await factDomains(db)).toEqual([NFD]);
    expect(await domainRows(db)).toEqual([NFD]);
  });

  it("the length bound counts the name as stored: a decomposed name within it once composed is kept", async () => {
    // DOMAIN_MAX_CHARS letters, each two code points when decomposed: twice
    // the bound as sent, exactly the bound once composed.
    const composed = "\u00e9".repeat(DOMAIN_MAX_CHARS);
    const decomposed = "e\u0301".repeat(DOMAIN_MAX_CHARS);
    expect([...decomposed].length, "precondition: over the bound as sent").toBeGreaterThan(DOMAIN_MAX_CHARS);
    const db = await store(engine);
    const { client, capture } = await captureClient(db);
    try {
      await capture({ content: "Alex meets clients at the corner cafe on Fridays", domain_hint: decomposed });
      await capture({ content: "Alex orders a flat white every morning", domain_hint: composed });
      expect(await storedHints(db)).toEqual([composed, composed]);
    } finally {
      await client.close();
    }
  });

  it("an older store's decomposed domain keeps its facts' spelling after init seeds the precomposed name", async () => {
    // init seeds config names into `domains` on an existing store (ensureDomain).
    // A row with no facts must not decide where facts are filed: the old facts
    // would drop out of the duplicate and supersession checks.
    const db = await store(engine);
    await ensureDomain(db, NFD);
    await insertFact(db, { content: "Alex meets clients at the corner cafe on Fridays", domain: NFD, source_type: "test" });
    await ensureDomain(db, NFC);
    expect(await domainRows(db), "precondition: both rows exist").toEqual([NFC, NFD].sort());
    const { client, capture } = await captureClient(db);
    try {
      await capture({ content: "Alex orders a flat white every morning", domain_hint: NFC });
    } finally {
      await client.close();
    }
    expect((await integrate(db)).factsIntegrated).toBe(1);
    expect(await factDomains(db)).toEqual([NFD]);
  });

  it("the same fact captured under the other spelling is a duplicate, not a second fact", async () => {
    const db = await store(engine);
    await ensureDomain(db, NFD);
    await insertFact(db, { content: "Alex orders a flat white every morning", domain: NFD, source_type: "test" });
    const { client, capture } = await captureClient(db);
    try {
      await capture({ content: "Alex orders a flat white every morning", domain_hint: NFC });
    } finally {
      await client.close();
    }
    const before = Number(((await db.prepare(`SELECT COUNT(*) AS n FROM session_facts`).get()) as { n: number | string }).n);
    expect(before, "precondition: the capture is waiting").toBe(1);
    expect((await integrate(db)).factsIntegrated).toBe(0);
    expect(Number(((await db.prepare(`SELECT COUNT(*) AS n FROM facts`).get()) as { n: number | string }).n)).toBe(1);
  });

  it("a configured importance applies to a fact filed under the store's decomposed spelling", async () => {
    const db = await store(engine);
    await ensureDomain(db, NFD);
    await insertFact(db, { content: "Alex meets clients at the corner cafe on Fridays", domain: NFD, source_type: "test" });
    const { client, capture } = await captureClient(db);
    try {
      await capture({ content: "Alex orders a flat white every morning", domain_hint: NFC });
    } finally {
      await client.close();
    }
    await integrate(db, { domains: [{ name: NFC, subdomains: [], importance: 0.9 }] });
    const row = (await db
      .prepare(`SELECT domain, importance FROM facts WHERE content = ?`)
      .get("Alex orders a flat white every morning")) as { domain: string; importance: number };
    expect(row.domain).toBe(NFD);
    expect(Number(row.importance)).toBeCloseTo(0.9);
  });

  it("a stored decomposed spelling too long to write again: the fact is filed under the composed name, no error", async () => {
    // Hangul with a final consonant: 3 bytes composed, 9 decomposed. Within the
    // known-name byte bound composed, over it decomposed.
    const composed = "\uac01".repeat(300);
    const decomposed = composed.normalize("NFD");
    expect(Buffer.byteLength(composed, "utf8")).toBeLessThanOrEqual(KNOWN_DOMAIN_MAX_BYTES);
    expect(Buffer.byteLength(decomposed, "utf8"), "precondition: over the bound as stored").toBeGreaterThan(KNOWN_DOMAIN_MAX_BYTES);
    const db = await store(engine);
    await ensureDomain(db, decomposed);
    await insertFact(db, { content: "Alex meets clients at the corner cafe on Fridays", domain: decomposed, source_type: "test" });
    const { client, capture } = await captureClient(db);
    try {
      await capture({ content: "Alex orders a flat white every morning", domain_hint: composed });
    } finally {
      await client.close();
    }
    expect((await integrate(db)).factsIntegrated).toBe(1);
    expect(await factDomains(db)).toEqual([composed, decomposed].sort());
  });

  it("a decomposed spelling whose facts are no longer current still decides the spelling", async () => {
    // Facts are never deleted, so counting every fact ever filed under a
    // spelling only grows; counting current ones flips the spelling when they
    // expire, and a later fact would open a second domain beside them.
    const db = await store(engine);
    await ensureDomain(db, NFD);
    const old = await insertFact(db, { content: "Alex meets clients at the corner cafe on Fridays", domain: NFD, source_type: "test" });
    await db.prepare(`UPDATE facts SET valid_until = ? WHERE id = ?`).run("2000-01-01T00:00:00.000Z", old.id);
    const current = Number(((await db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE valid_until IS NULL`).get()) as { n: number | string }).n);
    expect(current, "precondition: no current fact under the decomposed spelling").toBe(0);
    const { client, capture } = await captureClient(db);
    try {
      await capture({ content: "Alex orders a flat white every morning", domain_hint: NFC });
    } finally {
      await client.close();
    }
    expect((await integrate(db)).factsIntegrated).toBe(1);
    expect(await factDomains(db)).toEqual([NFD]);
  });

  it("a decomposed spelling whose only facts were superseded or rejected still decides the spelling", async () => {
    // Counting only active facts would see none under the decomposed spelling
    // and open a second domain beside it.
    const db = await store(engine);
    await ensureDomain(db, NFD);
    const a = await insertFact(db, { content: "Alex meets clients at the corner cafe on Fridays", domain: NFD, source_type: "test" });
    const b = await insertFact(db, { content: "Alex meets clients at the corner cafe on Mondays", domain: NFD, source_type: "test" });
    await db.prepare(`UPDATE facts SET status = 'superseded', is_latest = 0 WHERE id = ?`).run(a.id);
    await db.prepare(`UPDATE facts SET status = 'rejected', is_latest = 0 WHERE id = ?`).run(b.id);
    const active = Number(((await db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE status = 'active'`).get()) as { n: number | string }).n);
    expect(active, "precondition: no active fact under the decomposed spelling").toBe(0);
    const { client, capture } = await captureClient(db);
    try {
      await capture({ content: "Alex orders a flat white every morning", domain_hint: NFC });
    } finally {
      await client.close();
    }
    expect((await integrate(db)).factsIntegrated).toBe(1);
    expect(await factDomains(db)).toEqual([NFD]);
  });

  it("the pair bound is measured on the spelling written: a subdomain that fits beside the composed name but not the decomposed one is left out", async () => {
    // 288 distinct Hangul syllables with a final consonant: 864 bytes composed,
    // 2592 decomposed (within the known-name bound, so the decomposed spelling
    // is the one written). A 192-byte subdomain fits beside the first, not the second.
    const composed = Array.from({ length: 288 }, (_, k) => String.fromCodePoint(0xac01 + 28 * k)).join("");
    const decomposed = composed.normalize("NFD");
    const sub = "\uac00".repeat(64);
    const bytes = (x: string) => Buffer.byteLength(x, "utf8");
    expect(bytes(decomposed), "precondition: the decomposed spelling can be written").toBeLessThanOrEqual(KNOWN_DOMAIN_MAX_BYTES);
    expect(bytes(composed) + bytes(sub), "precondition: the pair fits composed").toBeLessThanOrEqual(DOMAIN_PAIR_MAX_BYTES);
    expect(bytes(decomposed) + bytes(sub), "precondition: the pair does not fit decomposed").toBeGreaterThan(DOMAIN_PAIR_MAX_BYTES);
    const db = await store(engine);
    await ensureDomain(db, decomposed);
    await insertFact(db, { content: "Alex meets clients at the corner cafe on Fridays", domain: decomposed, source_type: "test" });
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertOlderSessionFact(db, { session_id: session.id, content: "Alex orders a flat white every morning", domain_hint: composed, subdomain_hint: sub });
    expect((await integrate(db)).factsIntegrated).toBe(1);
    const row = (await db
      .prepare(`SELECT domain, subdomain FROM facts WHERE content = ?`)
      .get("Alex orders a flat white every morning")) as { domain: string; subdomain: string | null };
    expect(row.domain).toBe(decomposed);
    expect(row.subdomain).toBeNull();
  });
});
