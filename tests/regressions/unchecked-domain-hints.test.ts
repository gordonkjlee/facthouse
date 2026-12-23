/**
 * fix/unchecked-domain-hints: a domain or subdomain hint is stored as it was
 * sent, at two write sites, and an unusable one fails the write.
 *
 * - `capture_fact` (MCP): the assistant's `domain_hint` goes straight into
 *   `session_facts.domain_hint`. A NUL in it makes the insert fail on Postgres
 *   (`invalid byte sequence for encoding "UTF8": 0x00`), so the fact is not
 *   captured and the client gets an error.
 * - extract: a model's `domain` / `subdomain` goes straight into the same
 *   columns through `persistPending`; on Postgres a NUL fails the conversation's
 *   commit, so its facts are lost and its lines stay waiting (asked again next
 *   run, with the same answer). The same unchecked names join the run's
 *   vocabulary (`noteRunDomains`), which later extract prompts are shown.
 *
 * The domain rule is `usableDomain` / `usableSubdomain` (src/intelligence/
 * stage-shapes.ts); integrate already applies it to a stored hint. These
 * tests hold the write sites to the same rule: an unusable hint is dropped,
 * the fact is kept, nothing throws.
 *
 * Synthetic store, a fake OpenAI-compatible host (an in-process fetch), an
 * in-memory MCP client. Alex / Acme / Initech only.
 */

import { describe, it, expect, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";
import type { HttpFetcher } from "../../src/intelligence/http.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHttpProvider } = await import("../../src/intelligence/http.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { createSessionManager } = await import("../../src/tools/session-manager.js");
const { createFactManager } = await import("../../src/tools/fact-manager.js");
const { DOMAIN_MAX_CHARS } = await import("../../src/intelligence/stage-shapes.js");
const { ensureDomain } = await import("../../src/db/domains.js");
const { insertOlderSessionFact } = await import("../helpers/older-session-fact.js");

type Engine = "sqlite" | "postgres";
const ENGINES: Engine[] = ["sqlite", "postgres"];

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

const NUL_DOMAIN = "wo\u0000rk";
/** A new name one code point over the rule's limit. */
const LONG_DOMAIN = "w".repeat(DOMAIN_MAX_CHARS + 1);
/** Nothing left once folded: not a word a routing prompt can reuse. */
const DASH_DOMAIN = "—";

async function hintsOf(db: Db): Promise<Array<{ content: string; domain_hint: string | null; subdomain_hint: string | null }>> {
  return (await db
    .prepare(`SELECT content, domain_hint, subdomain_hint FROM session_facts ORDER BY content`)
    .all()) as Array<{ content: string; domain_hint: string | null; subdomain_hint: string | null }>;
}

// ---------------------------------------------------------------------------
// capture_fact, through an MCP client
// ---------------------------------------------------------------------------

/**
 * The fact manager as server.ts builds it: `serverConfig` carries extraction,
 * temporal and intelligence, never `domains`. A store's own domains are rows
 * in `domains` (init writes them with ensureDomain).
 */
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
    return { isError: r.isError === true, body: JSON.parse(r.content.map((c) => c.text).join("")) as Record<string, unknown> };
  };
  return { client, capture };
}

/**
 * The store handle with every statement that reads the `domains` table
 * counted. The fact manager is given this handle, so its reads are seen.
 */
function countingDomainReads(db: Db): { db: Db; reads: () => number } {
  let n = 0;
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "prepare" && typeof value === "function") {
        return (sql: string, ...rest: unknown[]) => {
          if (/\bfrom\s+domains\b/i.test(sql)) n += 1;
          return (value as (...a: unknown[]) => unknown).call(target, sql, ...rest);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: wrapped as Db, reads: () => n };
}

describe.each(ENGINES)("capture_fact reads the store's domains only for a hint the plain rule rejects (%s)", (engine) => {
  it("an ordinary, a new short, a blank or a NUL hint: no read of the domains table", async () => {
    // Green-guard: a capture that loads the vocabulary for every hint costs a
    // read that grows with the store's domains, for a hint the rule decides
    // without it.
    const base = await store(engine);
    const { db, reads } = countingDomainReads(base);
    const { client, capture } = await captureClient(db);
    try {
      const hints = ["work", " Work ", "beekeeping", "", "   ", NUL_DOMAIN];
      for (const [i, hint] of hints.entries()) {
        // Whether the NUL capture succeeds is the red tests' business above.
        await capture({ content: `Alex works at Acme, note ${i}`, domain_hint: hint });
      }
      // Precondition: the ordinary captures reached the store.
      expect((await hintsOf(base)).length).toBeGreaterThanOrEqual(hints.length - 1);
      expect(reads()).toBe(0);
      // The counter sees a vocabulary read on this handle, so the 0 above can fail.
      const { loadStoreVocabulary } = await import("../../src/db/domains.js");
      await loadStoreVocabulary(db, []);
      expect(reads()).toBe(1);
    } finally {
      await client.close();
    }
  });

  it("a hint longer than DOMAIN_MAX_CHARS: the domains table is read, so a known one is kept", async () => {
    // The positive control for the count above (it shows the counter sees the
    // read), and the reason for the read: only the store knows this name.
    const known = "alex_" + "k".repeat(DOMAIN_MAX_CHARS);
    const base = await store(engine);
    await ensureDomain(base, known);
    const { db, reads } = countingDomainReads(base);
    const { client, capture } = await captureClient(db);
    try {
      const r = await capture({ content: "Alex works at Acme as a data engineer", domain_hint: known });
      expect(r.isError).toBe(false);
      expect(reads()).toBeGreaterThan(0);
      expect((await hintsOf(base))[0]!.domain_hint).toBe(known);
    } finally {
      await client.close();
    }
  });
});

describe.each(ENGINES)("capture_fact with a hint naming a known no-word domain (%s)", (engine) => {
  it.each(["★", "—", "🐝"])("%s, a row in the store's domains: the hint is kept, and the domains table was read", async (name) => {
    // The plain rule refuses a name with nothing left once folded; the store
    // already routes to this one, so only a read of its domains can keep it.
    // A skip gated on length alone stores null here.
    const base = await store(engine);
    await ensureDomain(base, name);
    const { db, reads } = countingDomainReads(base);
    const { client, capture } = await captureClient(db);
    try {
      const r = await capture({ content: "Alex keeps bees at the allotment", domain_hint: name });
      expect(r.isError).toBe(false);
      expect((await hintsOf(base))[0]!.domain_hint).toBe(name);
      expect(reads()).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });
});

describe.each(ENGINES)("capture_fact with an unusable domain_hint (%s)", (engine) => {
  it.each([
    ["a NUL", NUL_DOMAIN],
    ["a new name over the length limit", LONG_DOMAIN],
    ["a name with no word in it", DASH_DOMAIN],
  ])("%s: the fact is captured and the hint is not stored", async (_name, hint) => {
    const db = await store(engine);
    const { client, capture } = await captureClient(db);
    try {
      const r = await capture({ content: "Alex works at Acme as a data engineer", domain_hint: hint });
      expect(r.isError, JSON.stringify(r.body)).toBe(false);
      expect(typeof r.body.fact_id).toBe("string");
      expect(await hintsOf(db)).toEqual([
        { content: "Alex works at Acme as a data engineer", domain_hint: null, subdomain_hint: null },
      ]);
    } finally {
      await client.close();
    }
  });

  it("a name already in the store's domains is kept, whatever its length", async () => {
    // Green-guard: the rule lets a known name past DOMAIN_MAX_CHARS (the store
    // already routes to it). A capture that checks without the store's domains
    // — or with only the config's, which the server never hands the fact
    // manager — drops it. Seeded as init seeds a store: a `domains` row.
    const known = "alex_" + "k".repeat(DOMAIN_MAX_CHARS);
    const db = await store(engine);
    await ensureDomain(db, known);
    const { client, capture } = await captureClient(db);
    try {
      const r = await capture({ content: "Alex works at Acme as a data engineer", domain_hint: known });
      expect(r.isError).toBe(false);
      expect((await hintsOf(db))[0]!.domain_hint).toBe(known);
    } finally {
      await client.close();
    }
  });

  it("a usable hint is still stored, normalised", async () => {
    const db = await store(engine);
    const { client, capture } = await captureClient(db);
    try {
      const r = await capture({ content: "Alex works at Acme as a data engineer", domain_hint: " Work " });
      expect(r.isError).toBe(false);
      expect((await hintsOf(db))[0]!.domain_hint).toBe("work");
    } finally {
      await client.close();
    }
  });
});

// ---------------------------------------------------------------------------
// extract, through consolidate with the HTTP provider
// ---------------------------------------------------------------------------

const LINE_1 = "I work at Acme as a data engineer these days";
const LINE_2 = "Sam has just started leading the platform team at Initech";
const FACT_1 = "Alex works at Acme as a data engineer";
const FACT_2 = "Sam leads the platform team at Initech";

/**
 * A fake OpenAI-compatible host. Each extract call answers with the facts
 * `reply` gives for its call number (1 for the first); every prompt is kept.
 * A later chunk's prompt carries the earlier lines as context, so the call
 * number, not the prompt text, says which chunk is being read.
 */
function fakeHost(reply: (call: number) => unknown[]): { fetch: HttpFetcher; prompts: string[] } {
  const prompts: string[] = [];
  const fetch: HttpFetcher = async (url, init) => {
    if (!String(url).endsWith("/chat/completions")) {
      return { ok: false, status: 404, async text() { return "not found"; } };
    }
    const prompt = String(JSON.parse(init?.body ?? "{}").messages?.map((m: { content?: string }) => m.content ?? "").join("\n") ?? "");
    prompts.push(prompt);
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ facts: reply(prompts.length) }) }, finish_reason: "stop" }],
          usage: { prompt_tokens: Math.ceil(prompt.length / 4) + 30, completion_tokens: 4 },
        });
      },
    };
  };
  return { fetch, prompts };
}

const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
const CONFIG = {
  domains: PERSONAL_VOCABULARY,
  intelligence: { provider: "http", api_key: null } as never,
  // One line per chunk, so a second chunk's prompt shows the run's vocabulary.
  // Lines are packed to batch_size * max_content_length characters; 60 keeps each line its own chunk.
  extraction: { enabled: true, batch_size: 1, max_content_length: 60 } as never,
};

async function twoLines(db: Db): Promise<string> {
  const session = await createSession(db, { source_tool: "test", project: null });
  for (const content of [LINE_1, LINE_2]) {
    await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content });
  }
  return session.id;
}

describe.each(ENGINES)("extract with a model's unusable domain hint (%s)", (engine) => {
  it.each([
    ["a NUL domain", { domain: NUL_DOMAIN }],
    ["a new domain over the length limit", { domain: LONG_DOMAIN }],
    ["a domain with no word in it", { domain: DASH_DOMAIN }],
    ["a NUL subdomain beside a usable domain", { domain: "work", subdomain: "da\u0000ta" }],
    ["a subdomain over the length limit", { domain: "work", subdomain: "d".repeat(DOMAIN_MAX_CHARS + 1) }],
  ])("%s: the chunk's facts are written without the unusable hint, and the run goes on", async (_name, hint) => {
    const db = await store(engine);
    await twoLines(db);
    const { fetch, prompts } = fakeHost((call) =>
      call === 1 ? [{ content: FACT_1, ...hint }] : [{ content: FACT_2, domain: "work" }],
    );
    const provider = createHttpProvider({ model: "qwen2.5:7b", fetch, sleep: async () => {} }, createHeuristicProvider(), PERSONAL_VOCABULARY);
    const result = await consolidate(db, provider, CONFIG as never, null, EXTRACT_ONLY);
    expect(result.skipped ?? false).toBe(false);
    // Two chunks, one call each: the bad hint came in the first.
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(LINE_1);
    expect(prompts[0]).not.toContain(LINE_2);
    const rows = await hintsOf(db);
    expect(rows.map((r) => r.content).sort()).toEqual([FACT_1, FACT_2].sort());
    const first = rows.find((r) => r.content === FACT_1)!;
    if ("subdomain" in hint) {
      expect(first).toEqual({ content: FACT_1, domain_hint: "work", subdomain_hint: null });
    } else {
      expect(first).toEqual({ content: FACT_1, domain_hint: null, subdomain_hint: null });
    }
    expect(rows.find((r) => r.content === FACT_2)!.domain_hint).toBe("work");
  });

  it("a NUL domain: the next run does not ask about the same lines again", async () => {
    const db = await store(engine);
    await twoLines(db);
    // The model gives the same answer every time it is asked about the first line.
    const { fetch, prompts } = fakeHost(() => [{ content: FACT_1, domain: NUL_DOMAIN }]);
    const provider = createHttpProvider({ model: "qwen2.5:7b", fetch, sleep: async () => {} }, createHeuristicProvider(), PERSONAL_VOCABULARY);
    const first = await consolidate(db, provider, CONFIG as never, null, EXTRACT_ONLY).then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    expect(first).toBeNull();
    const asked = prompts.length;
    expect(asked).toBe(2);
    await consolidate(db, provider, CONFIG as never, null, EXTRACT_ONLY);
    expect(prompts).toHaveLength(asked);
  });

  it("a NUL domain: a full run still integrates another conversation's waiting fact", async () => {
    const { insertSessionFact } = await import("../../src/db/session-facts.js");
    const db = await store(engine);
    const other = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, { session_id: other.id, content: "Robin runs the Acme design studio", domain_hint: "work" });
    await twoLines(db);
    const { fetch } = fakeHost(() => [{ content: FACT_1, domain: NUL_DOMAIN }]);
    const provider = createHttpProvider({ model: "qwen2.5:7b", fetch, sleep: async () => {} }, createHeuristicProvider(), PERSONAL_VOCABULARY);
    await consolidate(db, provider, CONFIG as never);
    const facts = (await db.prepare(`SELECT content FROM facts ORDER BY content`).all()) as Array<{ content: string }>;
    expect(facts.map((f) => f.content)).toEqual([FACT_1, "Robin runs the Acme design studio"]);
  });

  it("an unusable domain never joins the vocabulary later chunks are shown", async () => {
    const db = await store(engine);
    await twoLines(db);
    const { fetch, prompts } = fakeHost((call) =>
      call === 1
        ? [
            { content: FACT_1, domain: LONG_DOMAIN },
            { content: "Alex keeps bees at the allotment", domain: "beekeeping" },
          ]
        : [{ content: FACT_2, domain: "work" }],
    );
    const provider = createHttpProvider({ model: "qwen2.5:7b", fetch, sleep: async () => {} }, createHeuristicProvider(), PERSONAL_VOCABULARY);
    await consolidate(db, provider, CONFIG as never, null, EXTRACT_ONLY);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(LINE_2);
    // A usable new name from the first chunk does reach the second prompt, so this can fail.
    expect(prompts[0]).not.toContain("beekeeping");
    expect(prompts[1]).toContain("beekeeping");
    expect(prompts[1]).not.toContain(LONG_DOMAIN);
  });
});

describe.each(ENGINES)("extract with a hint that is not a string (%s)", (engine) => {
  it("a provider handing on a number or an object as the hint: the fact is written without it", async () => {
    // The sampling provider passes an MCP client's `domain_hint` on as it
    // arrived (no type check); this stands in for that reply.
    const db = await store(engine);
    await twoLines(db);
    const heuristic = createHeuristicProvider();
    const provider = {
      ...heuristic,
      async extractFactsFromEvents() {
        return {
          facts: [
            { content: FACT_1, domain_hint: 7 as never, source_quality: "sampling" as const },
            { content: FACT_2, domain_hint: { name: "work" } as never, source_quality: "sampling" as const },
          ],
          degraded: false,
        };
      },
    };
    await consolidate(db, provider as never, { ...CONFIG, extraction: { enabled: true, batch_size: 100 } } as never, null, EXTRACT_ONLY);
    const rows = await hintsOf(db);
    expect(rows.map((r) => r.content).sort()).toEqual([FACT_1, FACT_2].sort());
    for (const r of rows) expect(r.domain_hint).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The run's vocabulary across conversations (ownDomains → committedDomains)
// ---------------------------------------------------------------------------

describe.each(ENGINES)("extract across two conversations (%s)", (engine) => {
  it("conversation A's over-long name never reaches B's prompt; A's usable new name does", async () => {
    const db = await store(engine);
    // One line each, A first: HTTP extract walks one conversation at a time,
    // so A has committed before B's prompt is built.
    for (const content of [LINE_1, LINE_2]) {
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content });
    }
    const { fetch, prompts } = fakeHost((call) =>
      call === 1
        ? [
            { content: FACT_1, domain: LONG_DOMAIN },
            { content: "Alex keeps bees at the allotment", domain: "beekeeping" },
          ]
        : [{ content: FACT_2, domain: "work" }],
    );
    const provider = createHttpProvider({ model: "qwen2.5:7b", fetch, sleep: async () => {} }, createHeuristicProvider(), PERSONAL_VOCABULARY);
    await consolidate(db, provider, CONFIG as never, null, EXTRACT_ONLY);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(LINE_1);
    expect(prompts[1]).toContain(LINE_2);
    // B's prompt carries no line of A, so a name in it came from the run's vocabulary.
    expect(prompts[1]).not.toContain(LINE_1);
    expect(prompts[0]).not.toContain("beekeeping");
    expect(prompts[1]).toContain("beekeeping");
    expect(prompts[1]).not.toContain(LONG_DOMAIN);
  });
});

// ---------------------------------------------------------------------------
// The extract write's known set
// ---------------------------------------------------------------------------

describe.each(ENGINES)("extract with a name already in the store's domains (%s)", (engine) => {
  it("a known name longer than DOMAIN_MAX_CHARS is stored as the hint", async () => {
    // Green-guard: an extract write that checks without the store's domains
    // (an empty set) drops it.
    const known = "alex_" + "k".repeat(DOMAIN_MAX_CHARS);
    const db = await store(engine);
    await ensureDomain(db, known);
    await twoLines(db);
    const { fetch } = fakeHost((call) =>
      call === 1 ? [{ content: FACT_1, domain: known }] : [{ content: FACT_2, domain: "work" }],
    );
    const provider = createHttpProvider({ model: "qwen2.5:7b", fetch, sleep: async () => {} }, createHeuristicProvider(), PERSONAL_VOCABULARY);
    await consolidate(db, provider, CONFIG as never, null, EXTRACT_ONLY);
    const rows = await hintsOf(db);
    expect(rows.find((r) => r.content === FACT_1)?.domain_hint).toBe(known);
  });
});

describe.each(ENGINES)("the quarantine retry writes through the same rule (%s)", (engine) => {
  it("a held chunk read again with a NUL domain and a known long name: both facts written, the NUL hint dropped", async () => {
    const known = "alex_" + "k".repeat(DOMAIN_MAX_CHARS);
    const db = await store(engine);
    await ensureDomain(db, known);
    // A held chunk needs a provider that works elsewhere in the run (an outage
    // counts nothing), so a second conversation reads cleanly.
    for (const content of [LINE_1, LINE_2]) {
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content });
    }
    let failing = true;
    const heuristic = createHeuristicProvider(PERSONAL_VOCABULARY);
    const provider = {
      ...heuristic,
      async extractFactsFromEvents(events: Array<{ content?: string | null }>) {
        const first = events.some((e) => e.content === LINE_1);
        if (!first) return { facts: [], degraded: false };
        if (failing) return { facts: [], degraded: true, degradedKind: "other" as const };
        return {
          facts: [
            { content: FACT_1, domain_hint: NUL_DOMAIN, source_quality: "http" as const },
            { content: FACT_2, domain_hint: known, source_quality: "http" as const },
          ],
          degraded: false,
        };
      },
    };
    const config = { ...CONFIG, extraction: { enabled: true, batch_size: 1, max_content_length: 60 } };
    const { QUARANTINE_AFTER_RUNS } = await import("../../src/db/extract-quarantine.js");
    for (let i = 0; i < QUARANTINE_AFTER_RUNS + 1; i++) {
      await consolidate(db, provider as never, config as never, null, EXTRACT_ONLY);
    }
    const held = (await db.prepare(`SELECT quarantined_at FROM extract_quarantine`).all()) as Array<{ quarantined_at: string | null }>;
    expect(held).toHaveLength(1);
    expect(held[0]!.quarantined_at).not.toBeNull();
    failing = false;
    const retried = await consolidate(db, provider as never, config as never, null, EXTRACT_ONLY, { retryQuarantine: true });
    expect(retried.quarantine).toMatchObject({ retried: 1, cleared: 1 });
    const rows = await hintsOf(db);
    expect(rows).toEqual([
      { content: FACT_1, domain_hint: null, subdomain_hint: null },
      { content: FACT_2, domain_hint: known, subdomain_hint: null },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Integrate's read check, for rows an older engine stored
// ---------------------------------------------------------------------------

describe.each(ENGINES)("integrate meets an unusable hint an older engine stored (%s)", (engine) => {
  it("an over-long new name: the fact integrates under a usable domain, never the stored hint", async () => {
    // A NUL cannot be the seed: Postgres refuses it, and node:sqlite reads text
    // only up to a NUL (measured: 'wo\u0000rk' reads back as 'wo'). The 3000-
    // character PGlite rows in http-stage-reply-shapes are seeded the same way.
    const db = await store(engine);
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertOlderSessionFact(db, { session_id: session.id, content: FACT_2, domain_hint: LONG_DOMAIN, subdomain_hint: "d".repeat(DOMAIN_MAX_CHARS + 1) });
    expect((await hintsOf(db))[0]!.domain_hint, "precondition: the row holds the hint").toBe(LONG_DOMAIN);
    const result = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, {
      copy: false,
      extract: false,
      integrate: true,
    });
    expect(result.factsIntegrated).toBe(1);
    const facts = (await db.prepare(`SELECT domain, subdomain FROM facts`).all()) as Array<{ domain: string; subdomain: string | null }>;
    expect(facts).toHaveLength(1);
    expect(facts[0]!.domain).not.toBe(LONG_DOMAIN);
    expect([...facts[0]!.domain].length).toBeLessThanOrEqual(DOMAIN_MAX_CHARS);
    expect(facts[0]!.subdomain).toBeNull();
  });
});
