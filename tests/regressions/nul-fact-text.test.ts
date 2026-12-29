/**
 * fix/nul-fact-text: a NUL character in text a client or a model writes.
 *
 * Postgres refuses a NUL in any text parameter (`invalid byte sequence for
 * encoding "UTF8": 0x00`); node:sqlite stores it and reads the text back only
 * up to it ("Alex works\0 at Acme" reads as "Alex works"). So, measured on
 * a7602c5:
 *
 * - extract: a model's fact `content` or `capture_context` with a NUL fails the
 *   conversation's commit on Postgres; the lines stay waiting and are asked
 *   again every run, and nothing after it in the run happens. On SQLite the
 *   fact integrates cut at the NUL.
 * - `capture_fact`: a NUL in `content`, `capture_context` or `source_event_id`
 *   returns the raw Postgres error and the fact is lost; on SQLite the fact is
 *   kept cut at the NUL.
 * - copy: a transcript line with `\u0000` fails every copy pass on Postgres;
 *   `log_event` the same. On SQLite the line is kept cut.
 * - `capture_inference` / `validate_inference` / `check_fact` text: the same.
 * - SQLite rows an older engine stored with a NUL are read cut: a waiting fact
 *   integrates cut, and a hint "wo\0rk_life" files it under "wo".
 *
 * Synthetic store, a fake OpenAI-compatible host (an in-process fetch), an
 * in-memory MCP client, and the built server over stdio. Alex / Acme / Robin.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, createHash } from "node:crypto";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";
import { StdioServers } from "../helpers/stdio-servers.js";
import type { HttpFetcher } from "../../src/intelligence/http.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { insertFact } = await import("../../src/db/facts.js");
const { insertFactRelation } = await import("../../src/db/fact-relations.js");
const { recordFactCheck } = await import("../../src/db/fact-checks.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHttpProvider } = await import("../../src/intelligence/http.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { createSessionManager } = await import("../../src/tools/session-manager.js");
const { createFactManager } = await import("../../src/tools/fact-manager.js");
const { registerInferenceTools } = await import("../../src/tools/inferences.js");
const { copySources } = await import("../../src/sources/copy.js");
const { insertRecordedEvent } = await import("../../src/db/held-events.js");
const { insertSituationRow } = await import("../../src/db/consolidations.js");

type Engine = "sqlite" | "postgres";
const ENGINES: Engine[] = ["sqlite", "postgres"];

const open: Db[] = [];
const scratchDirs: string[] = [];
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
function scratch(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fh-nul-text-"));
  scratchDirs.push(dir);
  return dir;
}
const servers = new StdioServers();
afterEach(async () => {
  await servers.closeAll();
  for (const db of open.splice(0)) await closeDatabase(db);
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NUL = "\u0000";
const FACT = "Alex works at Acme as a data engineer";
const FACT_NUL = "Alex works" + NUL + " at Acme as a data engineer";
const CONTEXT = "talking about jobs";
const CONTEXT_NUL = "talking about" + NUL + " jobs";

async function sessionFacts(db: Db): Promise<Array<{ content: string; capture_context: string | null; source_event_id: string | null }>> {
  return (await db
    .prepare(`SELECT content, capture_context, source_event_id FROM session_facts ORDER BY content`)
    .all()) as Array<{ content: string; capture_context: string | null; source_event_id: string | null }>;
}

// ---------------------------------------------------------------------------
// capture_fact, through an in-memory MCP client
// ---------------------------------------------------------------------------

async function mcpClient(db: Db) {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
  const sessions = createSessionManager(db);
  await sessions.startSession("test", null);
  sessions.registerTools(server);
  const facts = createFactManager(db, sessions, {
    autoLinkEvents: 0,
    intelligence: createHeuristicProvider(),
    serverConfig: { extraction: { enabled: true }, temporal: { mode: "default" }, intelligence: { provider: "heuristic" } } as never,
  });
  facts.registerTools(server);
  registerInferenceTools(server, db);
  const [x, y] = InMemoryTransport.createLinkedPair();
  await server.connect(x);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(y);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    const text = r.content.map((c) => c.text).join("");
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = { text };
    }
    return { isError: r.isError === true, body, text };
  };
  return { client, call };
}

describe.each(ENGINES)("capture_fact with a NUL in its text (%s)", (engine) => {
  it("a NUL in content: the fact is captured whole, without the NUL", async () => {
    const db = await store(engine);
    const { client, call } = await mcpClient(db);
    try {
      const r = await call("capture_fact", { content: FACT_NUL });
      expect(r.isError, r.text).toBe(false);
      expect(typeof r.body.fact_id).toBe("string");
      expect(await sessionFacts(db)).toEqual([{ content: FACT, capture_context: null, source_event_id: null }]);
    } finally {
      await client.close();
    }
  });

  it("a NUL in capture_context: the fact is captured, the context whole without the NUL", async () => {
    const db = await store(engine);
    const { client, call } = await mcpClient(db);
    try {
      const r = await call("capture_fact", { content: FACT, capture_context: CONTEXT_NUL });
      expect(r.isError, r.text).toBe(false);
      expect(await sessionFacts(db)).toEqual([{ content: FACT, capture_context: CONTEXT, source_event_id: null }]);
    } finally {
      await client.close();
    }
  });

  it("a NUL in source_event_id: the fact is captured, and names no line (no stored line id holds a NUL)", async () => {
    const db = await store(engine);
    const { client, call } = await mcpClient(db);
    try {
      const r = await call("capture_fact", { content: FACT, source_event_id: "line" + NUL + "-1" });
      expect(r.isError, r.text).toBe(false);
      expect(await sessionFacts(db)).toEqual([{ content: FACT, capture_context: null, source_event_id: null }]);
      const links = (await db.prepare(`SELECT event_id FROM session_fact_sources`).all()) as unknown[];
      expect(links).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("content that is only NULs is empty: refused with the empty-content message, nothing stored", async () => {
    const db = await store(engine);
    const { client, call } = await mcpClient(db);
    try {
      const r = await call("capture_fact", { content: NUL + NUL });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("must not be empty");
      expect(await sessionFacts(db)).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("the same fact with and without a NUL is one fact: the second capture is a duplicate", async () => {
    const db = await store(engine);
    const { client, call } = await mcpClient(db);
    try {
      expect((await call("capture_fact", { content: FACT })).body.duplicate).toBe(false);
      const second = await call("capture_fact", { content: FACT_NUL });
      expect(second.isError, second.text).toBe(false);
      expect(second.body.duplicate).toBe(true);
      expect(await sessionFacts(db)).toHaveLength(1);
    } finally {
      await client.close();
    }
  });
});

// ---------------------------------------------------------------------------
// log_event and copy: the line is kept, without the NUL
// ---------------------------------------------------------------------------

describe.each(ENGINES)("a line with a NUL (%s)", (engine) => {
  it("log_event: the line is recorded whole, without the NUL, in content, speaker and content_ref", async () => {
    const db = await store(engine);
    const { client, call } = await mcpClient(db);
    try {
      const a = await call("log_event", { event_type: "message", role: "user", content: "I work at" + NUL + " Acme", speaker: "Al" + NUL + "ex" });
      expect(a.isError, a.text).toBe(false);
      const b = await call("log_event", { event_type: "artifact", role: "user", content: null, content_type: "image", content_ref: "file:///tmp/a" + NUL + "b.png" });
      expect(b.isError, b.text).toBe(false);
      const rows = (await db
        .prepare(`SELECT content, speaker, content_ref FROM session_events ORDER BY sequence`)
        .all()) as Array<{ content: string | null; speaker: string | null; content_ref: string | null }>;
      expect(rows).toEqual([
        { content: "I work at Acme", speaker: "Alex", content_ref: null },
        // A reference holding a NUL names nothing: stripping it would name another file.
        { content: null, speaker: null, content_ref: null },
      ]);
    } finally {
      await client.close();
    }
  });

  it("copy: a transcript line holding \\u0000 is copied without it, the next line too, and a second pass copies nothing", async () => {
    const db = await store(engine);
    const home = path.join(scratch(), "claude-home");
    const file = path.join(home, "projects", "C--dev-acme", "sess-alex.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "user", sessionId: "sess-alex", uuid: "u1", message: { role: "user", content: "I work at" + NUL + " Acme as a data engineer" } }),
        JSON.stringify({ type: "user", sessionId: "sess-alex", uuid: "u2", message: { role: "user", content: "Robin leads the design team" } }),
      ].join("\n") + "\n",
    );
    const first = await copySources(db, [{ kind: "claude-code", home }]);
    expect(first.events_inserted).toBe(2);
    const second = await copySources(db, [{ kind: "claude-code", home }]);
    expect(second.events_inserted).toBe(0);
    const rows = (await db.prepare(`SELECT content FROM session_events ORDER BY sequence`).all()) as Array<{ content: string }>;
    expect(rows.map((r) => r.content)).toEqual(["I work at Acme as a data engineer", "Robin leads the design team"]);
  });
});

describe.each(ENGINES)("a recorded line with a NUL (%s)", (engine) => {
  it("record (and a held line added later): the line is kept whole, without the NUL", async () => {
    // The hook path: `facthouse record` and the ingest of held lines share
    // insertRecordedEvent, which writes through the same line write.
    const db = await store(engine);
    await insertRecordedEvent(db, {
      role: "user",
      event_type: "message",
      content: "I work at" + NUL + " Acme",
      content_type: "text",
      session_id: "conv-alex",
      speaker: "Al" + NUL + "ex",
      occurred_at: null,
      project: null,
      label_project: null,
    });
    const rows = (await db.prepare(`SELECT content, speaker FROM session_events`).all()) as Array<{ content: string; speaker: string | null }>;
    expect(rows).toEqual([{ content: "I work at Acme", speaker: "Alex" }]);
  });
});

// ---------------------------------------------------------------------------
// extract, through consolidate with the HTTP provider
// ---------------------------------------------------------------------------

const LINE_1 = "I work at Acme as a data engineer these days";
const LINE_2 = "Robin has just started leading the design studio at Acme";
const FACT_2 = "Robin leads the design studio at Acme";

/** A fake OpenAI-compatible host: each extract call answers with `reply(call)`. */
function fakeHost(reply: (call: number) => unknown[], extra: (call: number) => Record<string, unknown> = () => ({})): { fetch: HttpFetcher; prompts: string[] } {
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
          choices: [{ message: { content: JSON.stringify({ facts: reply(prompts.length), ...extra(prompts.length) }) }, finish_reason: "stop" }],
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
  // One line per chunk (lines are packed to batch_size * max_content_length characters).
  extraction: { enabled: true, batch_size: 1, max_content_length: 60 } as never,
};

async function twoLines(db: Db): Promise<void> {
  const session = await createSession(db, { source_tool: "test", project: null });
  for (const content of [LINE_1, LINE_2]) {
    await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content });
  }
}
const httpProvider = (fetch: HttpFetcher) =>
  createHttpProvider({ model: "qwen2.5:7b", fetch, sleep: async () => {} }, createHeuristicProvider(), PERSONAL_VOCABULARY);

describe.each(ENGINES)("extract with a NUL in a model's fact text (%s)", (engine) => {
  it("content and capture_context: both chunks' facts are written whole, without the NUL", async () => {
    const db = await store(engine);
    await twoLines(db);
    const { fetch, prompts } = fakeHost((call) =>
      call === 1
        ? [{ content: FACT_NUL, capture_context: CONTEXT_NUL, domain: "work" }]
        : [{ content: FACT_2, domain: "work" }],
    );
    const result = await consolidate(db, httpProvider(fetch), CONFIG as never, null, EXTRACT_ONLY);
    expect(result.skipped ?? false).toBe(false);
    expect(prompts).toHaveLength(2);
    expect(await sessionFacts(db)).toEqual([
      { content: FACT, capture_context: CONTEXT, source_event_id: null },
      { content: FACT_2, capture_context: null, source_event_id: null },
    ]);
  });

  it("the next run does not ask about the same lines again", async () => {
    const db = await store(engine);
    await twoLines(db);
    // The model gives the same answer every time it is asked.
    const { fetch, prompts } = fakeHost(() => [{ content: FACT_NUL, domain: "work" }]);
    const first = await consolidate(db, httpProvider(fetch), CONFIG as never, null, EXTRACT_ONLY).then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    expect(first).toBeNull();
    expect(prompts).toHaveLength(2);
    await consolidate(db, httpProvider(fetch), CONFIG as never, null, EXTRACT_ONLY);
    expect(prompts).toHaveLength(2);
  });

  it("a full run integrates the fact whole, and another conversation's waiting fact too", async () => {
    const db = await store(engine);
    const other = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, { session_id: other.id, content: "Robin runs the Acme design studio", domain_hint: "work" }, new Set());
    await twoLines(db);
    const { fetch } = fakeHost((call) => (call === 1 ? [{ content: FACT_NUL, capture_context: CONTEXT_NUL, domain: "work" }] : []));
    await consolidate(db, httpProvider(fetch), CONFIG as never);
    const facts = (await db.prepare(`SELECT content, capture_context FROM facts ORDER BY content`).all()) as Array<{ content: string; capture_context: string | null }>;
    expect(facts).toEqual([
      { content: FACT, capture_context: CONTEXT },
      { content: "Robin runs the Acme design studio", capture_context: null },
    ]);
  });

  it("a fact whose content is only NULs is not written; the chunk's other fact is, and the run goes on", async () => {
    const db = await store(engine);
    await twoLines(db);
    const { fetch } = fakeHost((call) =>
      call === 1 ? [{ content: NUL + NUL + NUL, domain: "work" }, { content: FACT, domain: "work" }] : [{ content: FACT_2, domain: "work" }],
    );
    await consolidate(db, httpProvider(fetch), CONFIG as never, null, EXTRACT_ONLY);
    expect((await sessionFacts(db)).map((f) => f.content)).toEqual([FACT, FACT_2]);
  });
});

describe.each(ENGINES)("extract: the rest of a reply with a NUL (%s)", (engine) => {
  it("session_now with a NUL: the run commits, and the situation is kept whole without the NUL", async () => {
    const db = await store(engine);
    await twoLines(db);
    const { fetch, prompts } = fakeHost(
      (call) => (call === 1 ? [{ content: FACT, domain: "work" }] : [{ content: FACT_2, domain: "work" }]),
      (call) => (call === 1 ? { session_now: CONTEXT_NUL } : {}),
    );
    await consolidate(db, httpProvider(fetch), CONFIG as never, null, EXTRACT_ONLY);
    expect(prompts).toHaveLength(2);
    expect((await sessionFacts(db)).map((f) => f.content)).toEqual([FACT, FACT_2]);
    const nows = (await db.prepare(`SELECT now FROM consolidations WHERE now IS NOT NULL`).all()) as Array<{ now: string }>;
    expect(nows.map((r) => r.now)).toContain(CONTEXT);
    for (const r of nows) expect(r.now).not.toContain(NUL);
    await consolidate(db, httpProvider(fetch), CONFIG as never, null, EXTRACT_ONLY);
    expect(prompts).toHaveLength(2);
  });

  it("a fact equal to its line but for a NUL: it keeps the line's speaker and its backing link", async () => {
    const db = await store(engine);
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content: FACT, speaker: "Alex" });
    const { fetch } = fakeHost(() => [{ content: FACT + NUL, domain: "work" }]);
    await consolidate(db, httpProvider(fetch), CONFIG as never, null, EXTRACT_ONLY);
    const rows = (await db
      .prepare(
        `SELECT sf.content, sf.speaker, sf.speaker_role,
                (SELECT COUNT(*) FROM session_fact_sources s WHERE s.session_fact_id = sf.id) AS links
           FROM session_facts sf`,
      )
      .all()) as Array<{ content: string; speaker: string | null; speaker_role: string | null; links: number | string }>;
    expect(rows.map((r) => ({ ...r, links: Number(r.links) }))).toEqual([
      { content: FACT, speaker: "Alex", speaker_role: "user", links: 1 },
    ]);
  });
});

describe.each(ENGINES)("extract: provenance of a fact with a NUL, among several lines (%s)", (engine) => {
  it("it keeps its own line's said time and speaker, not a later line's", async () => {
    const db = await store(engine);
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content: FACT, speaker: "Alex", occurred_at: "2026-01-01T09:00:00.000Z" });
    await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content: "Robin has just started leading the design studio", speaker: "Robin", occurred_at: "2026-06-01T09:00:00.000Z" });
    const { fetch, prompts } = fakeHost(() => [{ content: FACT + NUL, domain: "work" }]);
    // Both lines in one chunk: a said time read on the raw text falls back to the latest line.
    await consolidate(db, httpProvider(fetch), { ...CONFIG, extraction: { enabled: true, batch_size: 100 } } as never, null, EXTRACT_ONLY);
    expect(prompts).toHaveLength(1);
    const rows = (await db.prepare(`SELECT content, speaker, said_at FROM session_facts`).all()) as Array<{ content: string; speaker: string | null; said_at: unknown }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.content).toBe(FACT);
    expect(rows[0]!.speaker).toBe("Alex");
    expect(new Date(rows[0]!.said_at as string).toISOString()).toBe("2026-01-01T09:00:00.000Z");
  });
});

describe.each(ENGINES)("open threads carried over from an older summary holding a NUL (%s)", (engine) => {
  it("a conversation that integrates nothing carries its threads over whole, without the NUL, stored and returned", async () => {
    const db = await store(engine);
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertFact(db, { content: FACT, domain: "work", source_type: "conversation" });
    // An older summary row: its open_threads JSON holds the NUL escaped, which reads back as a NUL.
    await db
      .prepare(
        `INSERT INTO consolidations
           (id, session_id, facts_in, facts_integrated, facts_rejected, entities_created, entities_linked,
            supersessions, summary, open_threads, last_event_sequence, created_at)
         VALUES (?, ?, 0, 0, 0, 0, 0, 0, ?, ?, 0, ?)`,
      )
      .run(randomUUID(), session.id, "Alex works at Acme.", JSON.stringify(["follow up" + NUL + " with Robin"]), "2026-01-01T00:00:00.000Z");
    // The same fact again: integrate writes nothing for this conversation, so its summary is carried over.
    await insertSessionFact(db, { session_id: session.id, content: FACT, domain_hint: "work" }, new Set());
    const result = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, { copy: false, extract: false, integrate: true });
    expect(result.factsIntegrated).toBe(0);
    expect(result.openThreads).toEqual(["follow up with Robin"]);
    const rows = (await db
      .prepare(`SELECT open_threads FROM consolidations WHERE session_id = ? AND summary IS NOT NULL ORDER BY created_at DESC`)
      .all(session.id)) as Array<{ open_threads: string }>;
    expect(rows.length).toBe(2);
    expect(JSON.parse(rows[0]!.open_threads)).toEqual(["follow up with Robin"]);
  });
});

describe.each(ENGINES)("a conversation summary built from a closed topic an older engine stored with a NUL (%s)", (engine) => {
  it("the stored summary and the run's summary are one value: the whole topic, without the NUL", async () => {
    const db = await store(engine);
    const session = await createSession(db, { source_tool: "test", project: null });
    // An older situation row: its segments JSON holds the NUL escaped, which reads back as a NUL.
    await insertSituationRow(db, randomUUID(), session.id, {
      now: null,
      now_start_sequence: null,
      referents: [],
      segments: [{ start_sequence: 1, end_sequence: 1, gist: CONTEXT_NUL, referents: [], closed_at_sequence: 2 }],
    } as never, 1);
    await insertSessionFact(db, { session_id: session.id, content: FACT, domain_hint: "work" }, new Set());
    const result = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, { copy: false, extract: false, integrate: true });
    expect(result.factsIntegrated).toBe(1);
    const rows = (await db.prepare(`SELECT summary FROM consolidations WHERE summary IS NOT NULL`).all()) as Array<{ summary: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.summary).toContain(CONTEXT);
    expect(rows[0]!.summary).not.toContain(NUL);
    expect(result.summary).toBe(rows[0]!.summary);
  });
});

describe.each(ENGINES)("extract through any provider: the sinks own the rule (%s)", (engine) => {
  it("a provider's reply with a NUL in content, capture_context and now: all kept whole, and the next run asks nothing", async () => {
    // Not the HTTP provider: a fix placed only in one provider's reply
    // normaliser leaves the CLI and sampling replies stalling the store.
    const db = await store(engine);
    await twoLines(db);
    let calls = 0;
    const heuristic = createHeuristicProvider(PERSONAL_VOCABULARY);
    const provider = {
      ...heuristic,
      async extractFactsFromEvents() {
        calls += 1;
        return {
          facts: [{ content: FACT_NUL, capture_context: CONTEXT_NUL, domain_hint: "work", source_quality: "cli" as const }],
          degraded: false,
          now: CONTEXT_NUL,
        };
      },
    };
    const config = { ...CONFIG, extraction: { enabled: true, batch_size: 100 } };
    await consolidate(db, provider as never, config as never, null, EXTRACT_ONLY);
    expect(calls).toBe(1);
    expect(await sessionFacts(db)).toEqual([{ content: FACT, capture_context: CONTEXT, source_event_id: null }]);
    const nows = (await db.prepare(`SELECT now FROM consolidations WHERE now IS NOT NULL`).all()) as Array<{ now: string }>;
    expect(nows.map((r) => r.now)).toEqual([CONTEXT]);
    await consolidate(db, provider as never, config as never, null, EXTRACT_ONLY);
    expect(calls).toBe(1);
  });

  it("a NUL now, then a topic shift: the closed topic reaches the conversation summary whole, without the NUL", async () => {
    const db = await store(engine);
    await twoLines(db);
    const { fetch } = fakeHost(
      (call) => (call === 1 ? [{ content: FACT, domain: "work" }] : [{ content: FACT_2, domain: "work" }]),
      (call) => (call === 1 ? { session_now: CONTEXT_NUL } : { topic_shifted: true, session_now: "the design studio" }),
    );
    await consolidate(db, httpProvider(fetch), CONFIG as never);
    const summaries = (await db.prepare(`SELECT summary FROM consolidations WHERE summary IS NOT NULL`).all()) as Array<{ summary: string }>;
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries.some((r) => r.summary.includes(CONTEXT))).toBe(true);
    for (const r of summaries) expect(r.summary).not.toContain(NUL);
  });
});

// ---------------------------------------------------------------------------
// Inferences and fact checks
// ---------------------------------------------------------------------------

describe.each(ENGINES)("inference and check text with a NUL (%s)", (engine) => {
  it("capture_inference and validate_inference: the hypothesis and the reason are kept whole, and so is the confirmed fact", async () => {
    const db = await store(engine);
    const tea = await insertFact(db, { content: "Alex drinks tea every morning", domain: "preferences", source_type: "conversation" });
    const { client, call } = await mcpClient(db);
    try {
      const captured = await call("capture_inference", { hypothesis: "Alex likes" + NUL + " hot drinks", evidence: [tea.id] });
      expect(captured.isError, captured.text).toBe(false);
      const validated = await call("validate_inference", {
        inference_id: captured.body.inference_id,
        confirmed: true,
        reason: "Alex said" + NUL + " so",
      });
      expect(validated.isError, validated.text).toBe(false);
      const row = (await db.prepare(`SELECT hypothesis, reason FROM inferences`).get()) as { hypothesis: string; reason: string | null };
      expect(row).toEqual({ hypothesis: "Alex likes hot drinks", reason: "Alex said so" });
      const fact = (await db.prepare(`SELECT content FROM facts WHERE id = ?`).get(validated.body.fact_id)) as { content: string };
      expect(fact.content).toBe("Alex likes hot drinks");
    } finally {
      await client.close();
    }
  });

  it("check_fact conditional: the situation is kept whole, without the NUL", async () => {
    const db = await store(engine);
    const bath = await insertFact(db, { content: "The user lives in Bath", domain: "profile", source_type: "conversation" });
    const bristol = await insertFact(db, { content: "The user lives in Bristol", domain: "profile", source_type: "conversation" });
    const session = await createSession(db, { source_tool: "test", project: null });
    const candidate = await insertSessionFact(db, { session_id: session.id, content: "candidate Bath Bristol" }, new Set());
    await insertFactRelation(db, {
      consolidationId: "run-1",
      factId: bristol.id,
      relatedFactId: bath.id,
      sessionFactId: candidate!.id,
      kind: "kept_alongside",
      contextVerdict: "not_comparable",
      factProject: null,
      candidateProject: null,
      basis: "uncertain",
      reason: "could not tell",
      decidedBy: null,
    } as never);
    const result = await recordFactCheck(db, { factId: bath.id, answer: "conditional", when: "for tax" + NUL + " purposes" });
    expect(result.applies_when).toBe("for tax purposes");
    const row = (await db.prepare(`SELECT applies_when FROM fact_checks`).get()) as { applies_when: string };
    expect(row.applies_when).toBe("for tax purposes");
  });
});

// ---------------------------------------------------------------------------
// SQLite rows an older engine stored with a NUL
// ---------------------------------------------------------------------------

/** Byte position (1-based) of the first NUL in the one session fact's column, read as stored bytes. */
async function nulByteAt(db: Db, col: "content" | "domain_hint"): Promise<number> {
  const row = (await db.prepare(`SELECT instr(CAST(${col} AS BLOB), x'00') AS at FROM session_facts`).get()) as { at: number | bigint };
  return Number(row.at);
}

/** A waiting session fact as 0.61.2 stored it: a plain INSERT, text as given. */
async function insertOlderRow(
  db: Db,
  row: { session_id: string; content: string; capture_context?: string | null; domain_hint?: string | null; subdomain_hint?: string | null; speaker?: string | null },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO session_facts
         (id, session_id, content, content_hash, source_origin, domain_hint, subdomain_hint,
          capture_context, speaker, source_quality, consolidation_id, created_at)
       VALUES (?, ?, ?, ?, 'inferred', ?, ?, ?, ?, 'http', NULL, ?)`,
    )
    .run(
      randomUUID(),
      row.session_id,
      row.content,
      createHash("sha256").update(row.content).digest("hex"),
      row.domain_hint ?? null,
      row.subdomain_hint ?? null,
      row.capture_context ?? null,
      row.speaker ?? null,
      new Date().toISOString(),
    );
}

describe("other rows an older engine stored with a NUL, read back on any node:sqlite release (sqlite)", () => {
  // A plain read returns such text cut at the NUL on some releases and whole,
  // NUL included, on others. Whatever the release, nothing read from them may
  // carry a NUL on into what the engine writes or returns.
  it("a pending inference: confirming it writes a fact with no NUL, and listing it returns none", async () => {
    const db = await store("sqlite");
    const tea = await insertFact(db, { content: "Alex drinks tea every morning", domain: "preferences", source_type: "conversation" });
    const id = randomUUID();
    await db
      .prepare(`INSERT INTO inferences (id, hypothesis, status, reason, fact_id, metadata, created_at, validated_at) VALUES (?, ?, 'pending', NULL, NULL, NULL, ?, NULL)`)
      .run(id, "Alex likes" + NUL + " hot drinks", new Date().toISOString());
    await db.prepare(`INSERT INTO inference_evidence (inference_id, fact_id) VALUES (?, ?)`).run(id, tea.id);
    const { client, call } = await mcpClient(db);
    try {
      const listed = await call("list_inferences", {});
      expect(listed.isError, listed.text).toBe(false);
      expect(listed.text).toContain("Alex likes");
      expect(listed.text).not.toContain("\\u0000");
      const validated = await call("validate_inference", { inference_id: id, confirmed: true });
      expect(validated.isError, validated.text).toBe(false);
      const fact = (await db
        .prepare(`SELECT content, instr(CAST(content AS BLOB), x'00') AS at FROM facts WHERE id = ?`)
        .get(validated.body.fact_id)) as { content: string; at: number | bigint };
      expect(fact.content.startsWith("Alex likes")).toBe(true);
      expect(Number(fact.at)).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("a condition on a fact check: a later plain answer keeps it without the NUL, in the new row and the answer", async () => {
    const db = await store("sqlite");
    const bath = await insertFact(db, { content: "The user lives in Bath", domain: "profile", source_type: "conversation" });
    await db
      .prepare(`INSERT INTO fact_checks (id, fact_id, answer, applies_when, session_id, created_at) VALUES (?, ?, 'confirmed', ?, NULL, ?)`)
      .run(randomUUID(), bath.id, "for tax" + NUL + " purposes", "2026-01-01T00:00:00.000Z");
    const result = await recordFactCheck(db, { factId: bath.id, answer: "confirmed" });
    // The condition stays on the fact through a plain answer.
    expect(result.applies_when?.startsWith("for tax")).toBe(true);
    expect(result.applies_when).not.toContain(NUL);
    const newest = (await db
      .prepare(
        `SELECT applies_when, instr(CAST(applies_when AS BLOB), x'00') AS at FROM fact_checks
          WHERE fact_id = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(bath.id)) as { applies_when: string | null; at: number | bigint };
    expect(newest.applies_when?.startsWith("for tax")).toBe(true);
    expect(Number(newest.at)).toBe(0);
  });

  it("a fact two conversations would replace: the clash reason quoting it stores and returns no NUL", async () => {
    const db = await store("sqlite");
    const a = await createSession(db, { source_tool: "test", project: null });
    const b = await createSession(db, { source_tool: "test", project: null });
    const older = await insertFact(db, { content: "I prefer dark roast" + NUL + " coffee", domain: "preferences", source_type: "conversation" });
    await insertSessionFact(db, { session_id: a.id, content: "I no longer prefer dark roast coffee I prefer tea", domain_hint: "preferences" }, new Set());
    await insertSessionFact(db, { session_id: b.id, content: "I stopped drinking dark roast coffee entirely", domain_hint: "preferences" }, new Set());
    const heuristic = createHeuristicProvider(PERSONAL_VOCABULARY);
    const alwaysReplacing = {
      ...heuristic,
      async detectSupersession() {
        return { existingFactId: older.id, reason: "scripted", basis: "update" as const, source_quality: "heuristic" as const };
      },
    };
    const result = await consolidate(db, alwaysReplacing as never, undefined, null, { copy: false, extract: false, integrate: true });
    const clash = result.relations.filter((r) => r.kind === "kept_alongside");
    expect(clash).toHaveLength(1);
    expect(clash[0]!.reason).toContain("I prefer dark roast");
    expect(clash[0]!.reason).not.toContain(NUL);
    const row = (await db
      .prepare(`SELECT reason, instr(CAST(reason AS BLOB), x'00') AS at FROM fact_relations WHERE kind = 'kept_alongside'`)
      .get()) as { reason: string; at: number | bigint };
    expect(row.reason).toContain("I prefer dark roast");
    expect(Number(row.at)).toBe(0);
  });

  it("a conversation's situation: the summary row that copies its now forward stores no NUL", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    await db
      .prepare(
        `INSERT INTO consolidations
           (id, session_id, facts_in, facts_integrated, facts_rejected, entities_created, entities_linked,
            supersessions, summary, open_threads, last_event_sequence, created_at, now, now_start_sequence, now_referents, segments)
         VALUES (?, ?, 0, 0, 0, 0, 0, 0, NULL, NULL, 0, ?, ?, 1, '[]', '[]')`,
      )
      .run(randomUUID(), session.id, "2026-01-01T00:00:00.000Z", CONTEXT_NUL);
    await insertSessionFact(db, { session_id: session.id, content: FACT, domain_hint: "work" }, new Set());
    const result = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, { copy: false, extract: false, integrate: true });
    expect(result.factsIntegrated).toBe(1);
    const row = (await db
      .prepare(
        `SELECT now, instr(CAST(now AS BLOB), x'00') AS at FROM consolidations
          WHERE session_id = ? AND summary IS NOT NULL`,
      )
      .get(session.id)) as { now: string | null; at: number | bigint };
    // The summary row carries the conversation's situation forward.
    expect(row.now?.startsWith("talking about")).toBe(true);
    expect(Number(row.at)).toBe(0);
  });
});

describe("integrate meets a waiting fact an older engine stored with a NUL (sqlite)", () => {
  const integrateOnly = { copy: false, extract: false, integrate: true };

  it("content and capture_context: the fact integrates whole, without the NUL", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertOlderRow(db, { session_id: session.id, content: FACT_NUL, capture_context: CONTEXT_NUL, domain_hint: "work" });
    // Precondition, on every runtime: the stored bytes hold the NUL. (How a
    // plain read returns it differs by node:sqlite release: cut at the NUL on
    // some, whole on others. The outcome below must hold on both.)
    expect(await nulByteAt(db, "content")).toBe(Buffer.byteLength("Alex works") + 1);
    const result = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, integrateOnly);
    expect(result.factsIntegrated).toBe(1);
    const facts = (await db.prepare(`SELECT content, capture_context, domain FROM facts`).all()) as Array<{ content: string; capture_context: string | null; domain: string }>;
    expect(facts).toEqual([{ content: FACT, capture_context: CONTEXT, domain: "work" }]);
  });

  it("a domain hint holding a NUL is unusable: the fact is classified, never filed under the part before the NUL", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertOlderRow(db, { session_id: session.id, content: FACT, domain_hint: "wo" + NUL + "rk_life" });
    // Precondition, on every runtime: the stored hint's bytes hold the NUL.
    expect(await nulByteAt(db, "domain_hint")).toBe(3);
    await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, integrateOnly);
    const facts = (await db.prepare(`SELECT content, domain FROM facts`).all()) as Array<{ content: string; domain: string }>;
    expect(facts).toHaveLength(1);
    expect(facts[0]!.content).toBe(FACT);
    expect(facts[0]!.domain).not.toBe("wo");
    // Refused, not stripped: the hint with its NUL removed is not used either.
    expect(facts[0]!.domain).not.toBe("work_life");
    expect(facts[0]!.domain).not.toContain(NUL);
  });

  it("a subdomain hint holding a NUL beside a usable domain: the domain is kept, the subdomain is not", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertOlderRow(db, { session_id: session.id, content: FACT, domain_hint: "work", subdomain_hint: "da" + NUL + "ta" });
    await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, integrateOnly);
    const facts = (await db.prepare(`SELECT domain, subdomain FROM facts`).all()) as Array<{ domain: string; subdomain: string | null }>;
    expect(facts).toEqual([{ domain: "work", subdomain: null }]);
  });

  it("a speaker holding a NUL: the fact keeps the whole name, without the NUL", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertOlderRow(db, { session_id: session.id, content: "Robin leads the data team at Acme", domain_hint: "work", speaker: "Ro" + NUL + "bin" });
    await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, integrateOnly);
    const facts = (await db.prepare(`SELECT content, speaker FROM facts`).all()) as unknown[];
    expect(facts).toEqual([{ content: "Robin leads the data team at Acme", speaker: "Robin" }]);
  });

  it("content that is only NULs: no fact is integrated, the run goes on, and the row is no longer waiting", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertOlderRow(db, { session_id: session.id, content: NUL + NUL + NUL, domain_hint: "work" });
    await insertOlderRow(db, { session_id: session.id, content: FACT, domain_hint: "work" });
    const result = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, integrateOnly);
    expect(result.skipped ?? false).toBe(false);
    expect(result.factsIntegrated).toBe(1);
    const facts = (await db.prepare(`SELECT content FROM facts`).all()) as Array<{ content: string }>;
    expect(facts.map((f) => f.content)).toEqual([FACT]);
    const waiting = (await db.prepare(`SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`).get()) as { n: number | string };
    expect(Number(waiting.n)).toBe(0);
  });

  it("a blank row beside a real fact: no model stage is given the blank row, and it is counted as rejected", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertOlderRow(db, { session_id: session.id, content: NUL + NUL, domain_hint: null });
    await insertOlderRow(db, { session_id: session.id, content: FACT, domain_hint: null });
    const heuristic = createHeuristicProvider(PERSONAL_VOCABULARY);
    const seen: Record<string, string[]> = { classify: [], entities: [], reconcile: [], summarise: [] };
    const provider = {
      ...heuristic,
      async classifyFacts(facts: Array<{ content: string }>, ctx?: string) {
        seen.classify!.push(...facts.map((f) => f.content));
        return heuristic.classifyFacts(facts as never, ctx);
      },
      async extractEntities(facts: Array<{ content: string }>) {
        seen.entities!.push(...facts.map((f) => f.content));
        return heuristic.extractEntities(facts as never);
      },
      async reconcile(candidate: { content: string }, existing: unknown[]) {
        seen.reconcile!.push(candidate.content);
        return heuristic.reconcile(candidate as never, existing as never);
      },
      async summarise(facts: Array<{ content: string }>, integrated: unknown[], prior?: string | null, closed?: string[]) {
        seen.summarise!.push(...facts.map((f) => f.content));
        return heuristic.summarise(facts as never, integrated as never, prior, closed);
      },
    };
    const result = await consolidate(db, provider as never, undefined, null, integrateOnly);
    expect(result.factsIntegrated).toBe(1);
    // Each stage was asked (so an empty list below can fail), never with the blank row.
    for (const stage of ["classify", "entities", "reconcile", "summarise"]) {
      expect(seen[stage], stage).toContain(FACT);
      expect(seen[stage]!.filter((c) => c.trim() === ""), stage).toEqual([]);
    }
    expect(result.factsRejected).toBe(1);
    const row = (await db.prepare(`SELECT facts_in, facts_rejected FROM consolidations WHERE facts_in > 0`).get()) as { facts_in: number; facts_rejected: number };
    expect({ in: Number(row.facts_in), rejected: Number(row.facts_rejected) }).toEqual({ in: 2, rejected: 1 });
  });

  /** The heuristic provider with every summarise call's facts recorded. */
  function recordingSummarise() {
    const heuristic = createHeuristicProvider(PERSONAL_VOCABULARY);
    const summarised: string[] = [];
    const provider = {
      ...heuristic,
      async summarise(facts: Array<{ content: string }>, integrated: unknown[], prior?: string | null, closed?: string[]) {
        summarised.push(...facts.map((f) => f.content));
        return heuristic.summarise(facts as never, integrated as never, prior, closed);
      },
    };
    return { provider, summarised };
  }

  it("two conversations, one with a blank row: each conversation's summary is never given the blank row", async () => {
    const db = await store("sqlite");
    const a = await createSession(db, { source_tool: "test", project: null });
    const b = await createSession(db, { source_tool: "test", project: null });
    await insertOlderRow(db, { session_id: a.id, content: FACT, domain_hint: "work" });
    await insertOlderRow(db, { session_id: b.id, content: "Robin leads the data team at Acme", domain_hint: "work" });
    await insertOlderRow(db, { session_id: b.id, content: NUL + NUL, domain_hint: "work" });
    const { provider, summarised } = recordingSummarise();
    const result = await consolidate(db, provider as never, undefined, null, integrateOnly);
    expect(result.factsIntegrated).toBe(2);
    // Both conversations were summarised (so the empty list below can fail).
    expect(summarised).toContain(FACT);
    expect(summarised).toContain("Robin leads the data team at Acme");
    expect(summarised.filter((c) => c.trim() === "")).toEqual([]);
  });

  it("a conversation with only a blank row does not make the run a two-conversation run", async () => {
    const db = await store("sqlite");
    const a = await createSession(db, { source_tool: "test", project: null });
    const c = await createSession(db, { source_tool: "test", project: null });
    await insertOlderRow(db, { session_id: a.id, content: FACT, domain_hint: "work" });
    await insertOlderRow(db, { session_id: c.id, content: NUL + NUL, domain_hint: "work" });
    const { provider } = recordingSummarise();
    const result = await consolidate(db, provider as never, undefined, null, integrateOnly);
    expect(result.factsIntegrated).toBe(1);
    // The run's own row is the one conversation with text, and it carries its summary.
    expect(result.summary).not.toBeNull();
    const runRow = (await db.prepare(`SELECT session_id FROM consolidations WHERE facts_in > 0`).get()) as { session_id: string | null };
    expect(runRow.session_id).toBe(a.id);
    const forC = (await db.prepare(`SELECT COUNT(*) AS n FROM consolidations WHERE session_id = ? AND summary IS NOT NULL`).get(c.id)) as { n: number | string };
    expect(Number(forC.n)).toBe(0);
  });

  it("multibyte text around a NUL: content, context and speaker integrate whole", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertOlderRow(db, {
      session_id: session.id,
      content: "Zoë works" + NUL + " at the Café in Köln 😀",
      capture_context: "über" + NUL + " jobs",
      domain_hint: "work",
      speaker: "Rö" + NUL + "bin",
    });
    await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, integrateOnly);
    const facts = (await db.prepare(`SELECT content, capture_context, speaker FROM facts`).all()) as unknown[];
    expect(facts).toEqual([{ content: "Zoë works at the Café in Köln 😀", capture_context: "über jobs", speaker: "Röbin" }]);
  });

  it("content that is only NULs, alone: the claim is settled — a later run recovers nothing and nothing waits", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertOlderRow(db, { session_id: session.id, content: NUL + NUL, domain_hint: "work" });
    const first = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, integrateOnly);
    expect(first.skipped ?? false).toBe(false);
    expect(first.factsIntegrated).toBe(0);
    const second = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, integrateOnly);
    expect(second.skipped ?? false).toBe(false);
    expect(second.recoveredClaims ?? 0).toBe(0);
    const facts = (await db.prepare(`SELECT COUNT(*) AS n FROM facts`).get()) as { n: number | string };
    expect(Number(facts.n)).toBe(0);
    const waiting = (await db.prepare(`SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`).get()) as { n: number | string };
    expect(Number(waiting.n)).toBe(0);
  });

  it("a row with no NUL integrates as before (goes red if the repair changes any value of a row without a NUL)", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertOlderRow(db, { session_id: session.id, content: FACT, capture_context: CONTEXT, domain_hint: "work", subdomain_hint: "data" });
    await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, integrateOnly);
    const facts = (await db.prepare(`SELECT content, capture_context, domain, subdomain FROM facts`).all()) as unknown[];
    expect(facts).toEqual([{ content: FACT, capture_context: CONTEXT, domain: "work", subdomain: "data" }]);
  });
});

// ---------------------------------------------------------------------------
// The surface a person sees: the built server over stdio (SQLite store)
// ---------------------------------------------------------------------------

const SERVER = path.resolve(fileURLToPath(new URL("../../dist/index.js", import.meta.url)));

describe.runIf(existsSync(SERVER))("capture_fact over stdio, the built server (sqlite)", () => {
  it("a NUL in content and capture_context: what search finds after consolidate is the whole fact, without the NUL", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const root = scratch();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || k.startsWith("FACTHOUSE_") || k.startsWith("CLAUDE_")) continue;
      env[k] = v;
    }
    for (const k of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) env[k] = root;
    env.FACTHOUSE_DATA = path.join(root, "store");
    env.FACTHOUSE_PROVIDER = "heuristic";
    const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "ignore" });
    const client = new Client({ name: "nul-test", version: "1.0.0" }, { capabilities: {} });
    await servers.connect(client, transport);
    try {
      const r = (await client.callTool({ name: "capture_fact", arguments: { content: FACT_NUL, capture_context: CONTEXT_NUL } })) as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      expect(r.isError ?? false, r.content[0]?.text).toBe(false);
      // The server integrates the capture; search shows what it remembers.
      await client.callTool({ name: "consolidate", arguments: {} });
      const found = (await client.callTool({ name: "search_knowledge", arguments: { query: "Alex" } })) as { content: Array<{ text: string }> };
      const body = JSON.parse(found.content[0]!.text) as {
        results: Array<{ fact: { content: string; capture_context: string | null } }>;
        pending: unknown[];
      };
      expect(body.pending).toEqual([]);
      expect(body.results.map((r) => ({ content: r.fact.content, capture_context: r.fact.capture_context }))).toEqual([
        { content: FACT, capture_context: CONTEXT },
      ]);
    } finally {
      await client.close();
    }
  }, 60_000);
});
