/**
 * fix/nul-ids-labels: a NUL character in an id, a label or a lookup.
 *
 * Postgres refuses a NUL in any text parameter (`invalid byte sequence for
 * encoding "UTF8": 0x00`), reads included; node:sqlite stores it, reads it
 * back cut at the NUL on some releases and whole on others, and its FTS5
 * query parser stops at it ("unterminated string"). fix/nul-fact-text made
 * free text a store writes storable (src/db/stored-text.ts); measured on
 * 9ce395c, what it left:
 *
 * - copy: a transcript line whose own conversation id (`sessionId`) holds a
 *   NUL fails every copy pass on Postgres; a NUL in the `entrypoint` of an
 *   automated conversation (stored as the skip's marker) the same.
 * - session start: an MCP client name (`clientInfo.name`, stored as the
 *   session's source_tool) or a project label holding a NUL fails the start
 *   on Postgres, so every save of that connection fails; `record` with a hook
 *   payload whose session_id holds a NUL fails on Postgres.
 * - lookups: a NUL in an id (`get_events`, `get_session_context`,
 *   `check_fact`, `capture_inference` evidence, `validate_inference`) returns
 *   the raw Postgres message; a NUL in a search, entity or topic returns the
 *   raw message on both engines.
 * - older SQLite rows: a line or an inference an older engine stored with a
 *   NUL is read cut on some releases (and whole, NUL included, on others).
 *
 * Synthetic store, an in-memory MCP client, a synthetic Claude Code home.
 * Alex / Acme / Robin.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, ensureSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertFact } = await import("../../src/db/facts.js");
const { createEntity, linkFactEntity, SUBJECT_OF } = await import("../../src/db/entities.js");
const { recordEvent } = await import("../../src/cli/record.js");
const { prepareStore } = await import("../../src/db/store-open.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { createSessionManager, registerSessionReadTools } = await import("../../src/tools/session-manager.js");
const { createFactManager } = await import("../../src/tools/fact-manager.js");
const { registerInferenceTools } = await import("../../src/tools/inferences.js");
const { registerReadTools } = await import("../../src/tools/read-tools.js");
const { copySources } = await import("../../src/sources/copy.js");
const { insertRecordedEvent } = await import("../../src/db/held-events.js");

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
  const dir = mkdtempSync(path.join(os.tmpdir(), "fh-nul-ids-"));
  scratchDirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const db of open.splice(0)) await closeDatabase(db);
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NUL = "\u0000";
/** What a driver says about a NUL; no answer may carry it. */
const DRIVER_ERROR = /0x00|invalid byte sequence|unterminated string/i;

/** Bytes, so the check holds whatever a plain read of the text returns. */
async function holdsNul(db: Db, table: string, col: string): Promise<boolean> {
  const sql =
    db.dialect === "sqlite"
      ? `SELECT COUNT(*) AS n FROM ${table} WHERE instr(CAST(${col} AS BLOB), x'00') > 0`
      : `SELECT COUNT(*) AS n FROM ${table} WHERE position(E'\\\\x00'::bytea in convert_to(${col}, 'UTF8')) > 0`;
  const row = (await db.prepare(sql).get()) as { n: number | string };
  return Number(row.n) > 0;
}

// ---------------------------------------------------------------------------
// An MCP client over the real tool handlers
// ---------------------------------------------------------------------------

async function mcpClient(db: Db, clientName = "test") {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
  const sessions = createSessionManager(db);
  sessions.registerTools(server);
  registerSessionReadTools(server, sessions, db);
  const facts = createFactManager(db, sessions, {
    autoLinkEvents: 0,
    intelligence: createHeuristicProvider(),
    serverConfig: { extraction: { enabled: true }, temporal: { mode: "default" }, intelligence: { provider: "heuristic" } } as never,
  });
  facts.registerTools(server);
  registerInferenceTools(server, db);
  registerReadTools(server, db);
  const [x, y] = InMemoryTransport.createLinkedPair();
  await server.connect(x);
  const client = new Client({ name: clientName, version: "0" });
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
  return { client, call, sessions };
}

/** A store with two integrated facts, one entity pair and a pending inference. */
async function seeded(db: Db) {
  const alex = await insertFact(db, { content: "Alex works at Acme as a data engineer", domain: "work", source_type: "conversation" });
  await insertFact(db, { content: "Robin leads the design team at Acme", domain: "work", source_type: "conversation" });
  // An entity, so a name or topic lookup reaches the entity path (type filter, walk).
  const entity = await createEntity(db, { type: "person", name: "Alex" });
  await linkFactEntity(db, alex.id, entity.id, SUBJECT_OF);
  return { factId: alex.id, entityId: entity.id };
}

// ---------------------------------------------------------------------------
// (a) copy: client-minted ids and markers in a transcript
// ---------------------------------------------------------------------------

function transcript(home: string, name: string, lines: unknown[]): string {
  const file = path.join(home, "projects", "C--dev-acme", `${name}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

describe.each(ENGINES)("copy: a NUL in a transcript's own ids and markers (%s)", (engine) => {
  it("a line whose sessionId holds a NUL is copied into the file's conversation, and a second pass copies nothing", async () => {
    const db = await store(engine);
    const home = path.join(scratch(), "claude-home");
    transcript(home, "sess-alex", [
      { type: "user", sessionId: "sess" + NUL + "-alex", uuid: "u1", message: { role: "user", content: "I work at Acme as a data engineer" } },
      { type: "user", sessionId: "sess-alex", uuid: "u2", message: { role: "user", content: "Robin leads the design team" } },
    ]);
    const first = await copySources(db, [{ kind: "claude-code", home }]);
    expect(first.events_inserted).toBe(2);
    const second = await copySources(db, [{ kind: "claude-code", home }]);
    expect(second.events_inserted).toBe(0);
    const rows = (await db
      .prepare(`SELECT client_session_id FROM session_events ORDER BY sequence`)
      .all()) as Array<{ client_session_id: string | null }>;
    // An id holding a NUL names nothing: the line keeps the conversation it sits in.
    expect(rows.map((r) => r.client_session_id)).toEqual(["sess-alex", "sess-alex"]);
    expect(await holdsNul(db, "session_events", "client_session_id")).toBe(false);
    expect(await holdsNul(db, "sessions", "id")).toBe(false);
  });

  it("an automated conversation whose entrypoint holds a NUL is skipped, its marker kept without the NUL, every pass", async () => {
    const db = await store(engine);
    const home = path.join(scratch(), "claude-home");
    transcript(home, "sess-bot", [
      { type: "user", sessionId: "sess-bot", entrypoint: "sdk-" + NUL + "ts", uuid: "u1", cwd: "C:/dev/app", message: { role: "user", content: "Summarise the build log" } },
    ]);
    const first = await copySources(db, [{ kind: "claude-code", home }]);
    expect(first.events_inserted).toBe(0);
    const second = await copySources(db, [{ kind: "claude-code", home }]);
    expect(second.events_inserted).toBe(0);
    const skips = (await db.prepare(`SELECT reason, marker FROM copy_skips`).all()) as Array<{ reason: string; marker: string | null }>;
    expect(skips).toEqual([{ reason: "entrypoint", marker: "sdk-ts" }]);
    expect(await holdsNul(db, "copy_skips", "marker")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// (b) session start and record: labels and client ids
// ---------------------------------------------------------------------------

describe.each(ENGINES)("session labels with a NUL (%s)", (engine) => {
  it("an MCP client name holding a NUL: the session starts, its source_tool kept without the NUL, and a capture is saved", async () => {
    const db = await store(engine);
    const { client, call, sessions } = await mcpClient(db);
    try {
      // What the server does after the handshake: the client's own name is the source tool.
      await sessions.startSession("Cur" + NUL + "sor", "acme" + NUL + "-app", "C--dev-acme" + NUL);
      const r = await call("capture_fact", { content: "Alex works at Acme as a data engineer" });
      expect(r.isError, r.text).toBe(false);
      const rows = (await db.prepare(`SELECT source_tool, project FROM sessions`).all()) as Array<{ source_tool: string; project: string | null }>;
      expect(rows).toEqual([{ source_tool: "Cursor", project: "acme-app" }]);
    } finally {
      await client.close();
    }
  });

  it("a client conversation row with a NUL in its labels is written without the NUL", async () => {
    const db = await store(engine);
    await ensureSession(db, { id: "conv-alex", source_tool: "cl" + NUL + "i", project: "acme" + NUL });
    const rows = (await db.prepare(`SELECT id, source_tool, project FROM sessions`).all()) as Array<Record<string, string>>;
    expect(rows).toEqual([{ id: "conv-alex", source_tool: "cli", project: "acme" }]);
  });

  it("record: a hook payload whose session_id holds a NUL keeps the line, in the store's own session", async () => {
    const db = await store(engine);
    const own = await createSession(db, { source_tool: "test", project: null });
    const event = await insertRecordedEvent(db, {
      role: "user",
      event_type: "message",
      content: "I work at Acme",
      content_type: "text",
      session_id: "conv" + NUL + "-alex",
      speaker: null,
      occurred_at: null,
      project: null,
      label_project: null,
    });
    expect(event.client_session_id).toBeNull();
    expect(event.mcp_session_id).toBe(own.id);
    const rows = (await db.prepare(`SELECT content, client_session_id, mcp_session_id FROM session_events`).all()) as Array<Record<string, string | null>>;
    expect(rows).toEqual([{ content: "I work at Acme", client_session_id: null, mcp_session_id: own.id }]);
    expect(await holdsNul(db, "sessions", "id")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// (c) lookups through the MCP tools
// ---------------------------------------------------------------------------

describe.each(ENGINES)("lookups with a NUL (%s)", (engine) => {
  it("every tool, every string argument: a NUL never comes back as a driver error", async () => {
    // A sweep, so a lookup added later is covered: each string (or string
    // list) argument of every tool gets a NUL, the rest a usable value.
    const db = await store(engine);
    const { factId } = await seeded(db);
    const { client, call, sessions } = await mcpClient(db);
    try {
      await sessions.startSession("test", null);
      const inference = await call("capture_inference", { hypothesis: "Alex likes data work", evidence: [factId] });
      expect(inference.isError, inference.text).toBe(false);
      const base: Record<string, Record<string, unknown>> = {
        search_knowledge: { query: "Alex works" },
        get_entity: { name: "Alex", type: "person" },
        get_context: { topic: "Alex" },
        check_fact: { fact_id: factId, answer: "confirmed" },
        capture_inference: { hypothesis: "Alex likes data work", evidence: [factId] },
        validate_inference: { inference_id: inference.body.inference_id, confirmed: false, reason: "no" },
        log_event: { event_type: "message", role: "user", content: "hello" },
        capture_fact: { content: "Robin drinks tea" },
      };
      const tools = (await client.listTools()).tools;
      const swept: string[] = [];
      for (const tool of tools) {
        const props = (tool.inputSchema as {
          properties?: Record<string, { type?: string; enum?: unknown[]; items?: { type?: string }; minItems?: number }>;
        }).properties ?? {};
        for (const [key, p] of Object.entries(props)) {
          // An enum refuses any other value before a handler runs.
          if (p.enum) continue;
          // The domain argument is fix/domain-search-argument's (normalised to the stored spelling).
          if (tool.name === "search_knowledge" && key === "domain") continue;
          let value: unknown;
          if (p.type === "string") value = "Al" + NUL + "ex";
          else if (p.type === "array" && p.items?.type === "string") {
            const given = (base[tool.name]?.[key] as string[] | undefined) ?? [];
            const n = Math.max(p.minItems ?? 1, given.length);
            value = Array.from({ length: n }, (_, i) => (given[i] ?? randomUUID()) + (i === 0 ? NUL : ""));
          } else continue;
          const r = await call(tool.name, { ...(base[tool.name] ?? {}), [key]: value });
          swept.push(`${tool.name}.${key}`);
          expect(r.text, `${tool.name}.${key}`).not.toMatch(DRIVER_ERROR);
          // The tool's own JSON answer (a thrown error comes back as plain text).
          expect(r.body.text, `${tool.name}.${key}: ${r.text}`).toBeUndefined();
        }
      }
      // The sweep reached the lookups this fix is about.
      expect(swept).toEqual(
        expect.arrayContaining([
          "get_events.session_id",
          "get_session_context.session_id",
          "check_fact.fact_id",
          "capture_inference.evidence",
          "capture_inference.entity_ids",
          "validate_inference.inference_id",
          "search_knowledge.query",
          "get_entity.name",
          "get_entity.type",
          "get_context.topic",
        ]),
      );
    } finally {
      await client.close();
    }
  });

  it("an id holding a NUL answers as an unknown id: check_fact, validate_inference, capture_inference evidence", async () => {
    const db = await store(engine);
    const { factId } = await seeded(db);
    const { client, call, sessions } = await mcpClient(db);
    try {
      await sessions.startSession("test", null);
      const check = await call("check_fact", { fact_id: factId + NUL, answer: "confirmed" });
      expect(check.isError).toBe(true);
      expect(check.body.error).toBe(`No fact with id '${factId + NUL}'. Nothing was recorded; use fact.id from a search or context result.`);
      const validate = await call("validate_inference", { inference_id: "inf" + NUL, confirmed: true });
      expect(validate.isError).toBe(true);
      expect(validate.body.error).toBe(`Unknown inference id ${JSON.stringify("inf" + NUL)}.`);
      const evidence = await call("capture_inference", { hypothesis: "Alex likes data work", evidence: [factId + NUL] });
      expect(evidence.isError).toBe(true);
      expect(evidence.body.error).toBe(`Unknown evidence fact id(s): ${factId + NUL}.`);
      expect(Number(((await db.prepare(`SELECT COUNT(*) AS n FROM inferences`).get()) as { n: number | string }).n)).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("a session id holding a NUL names no session: get_events and get_session_context answer empty", async () => {
    const db = await store(engine);
    const { client, call, sessions } = await mcpClient(db);
    try {
      const own = await sessions.startSession("test", null);
      await call("log_event", { event_type: "message", role: "user", content: "hello" });
      const events = await call("get_events", { session_id: own.id + NUL });
      expect(events.isError, events.text).toBe(false);
      expect(events.body).toMatchObject({ total_events: 0, returned: 0, events: [] });
      const context = await call("get_session_context", { session_id: own.id + NUL });
      expect(context.isError, context.text).toBe(false);
      expect(context.body).toMatchObject({ count: 0, facts: [] });
    } finally {
      await client.close();
    }
  });

  it("a search, an entity name and a topic holding a NUL find what the words without it find", async () => {
    const db = await store(engine);
    await seeded(db);
    const { client, call } = await mcpClient(db);
    try {
      const ids = (body: Record<string, unknown>, key: string) =>
        ((body[key] as Array<{ fact?: { id: string }; id?: string }>) ?? []).map((r) => r.fact?.id ?? r.id);
      const plain = await call("search_knowledge", { query: "Alex works" });
      const nul = await call("search_knowledge", { query: "Alex" + NUL + " works" });
      expect(nul.isError, nul.text).toBe(false);
      expect(ids(plain.body, "results").length).toBeGreaterThan(0);
      expect(ids(nul.body, "results")).toEqual(ids(plain.body, "results"));

      for (const type of [undefined, "person"]) {
        const entityPlain = await call("get_entity", { name: "Alex", ...(type ? { type } : {}) });
        const entityNul = await call("get_entity", { name: "Al" + NUL + "ex", ...(type ? { type } : {}) });
        expect(entityNul.isError, entityNul.text).toBe(false);
        // The entity itself is found, not only facts mentioning the words.
        expect(entityPlain.body.found).toBe(true);
        expect(entityNul.body.found).toBe(true);
        expect(ids(entityNul.body, "facts")).toEqual(ids(entityPlain.body, "facts"));
      }

      const topicPlain = await call("get_context", { topic: "Alex" });
      const topicNul = await call("get_context", { topic: "Al" + NUL + "ex" });
      expect(topicNul.isError, topicNul.text).toBe(false);
      expect(JSON.stringify(topicNul.body)).toBe(JSON.stringify(topicPlain.body));
    } finally {
      await client.close();
    }
  });
});

// ---------------------------------------------------------------------------
// (d) older SQLite rows
// ---------------------------------------------------------------------------

describe("older SQLite rows holding a NUL (sqlite)", () => {
  it("a line an older engine stored with a NUL reaches extract whole, without the NUL", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    // Written past the line write, as an older engine left it.
    await db
      .prepare(
        `INSERT INTO session_events (id, mcp_session_id, sequence, event_type, role, content_type, content, created_at, speaker)
         VALUES (?, ?, 1, 'message', 'user', 'text', ?, ?, ?)`,
      )
      .run(randomUUID(), session.id, "I work at" + NUL + " Acme as a data engineer", new Date().toISOString(), "Al" + NUL + "ex");
    // Precondition on the stored bytes (a plain read differs by release).
    expect(await holdsNul(db, "session_events", "content")).toBe(true);
    const seen: Array<{ content: string | null; speaker: string | null }> = [];
    const heuristic = createHeuristicProvider(PERSONAL_VOCABULARY);
    const provider = {
      ...heuristic,
      async extractFactsFromEvents(events: Array<{ content: string | null; speaker: string | null }>) {
        for (const e of events) seen.push({ content: e.content, speaker: e.speaker });
        return { facts: [], degraded: false };
      },
    };
    await consolidate(
      db,
      provider as never,
      { domains: PERSONAL_VOCABULARY, intelligence: { provider: "http", api_key: null }, extraction: { enabled: true, batch_size: 100 } } as never,
      null,
      { copy: false, extract: true, integrate: false },
    );
    expect(seen).toEqual([{ content: "I work at Acme as a data engineer", speaker: "Alex" }]);
  });

  it("an inference an older engine stored with a NUL is listed whole, without the NUL", async () => {
    const db = await store("sqlite");
    const { factId } = await seeded(db);
    const id = randomUUID();
    await db
      .prepare(
        `INSERT INTO inferences (id, hypothesis, status, reason, fact_id, metadata, created_at, validated_at)
         VALUES (?, ?, 'pending', NULL, NULL, NULL, ?, NULL)`,
      )
      .run(id, "Alex likes" + NUL + " data work", new Date().toISOString());
    await db.prepare(`INSERT INTO inference_evidence (inference_id, fact_id) VALUES (?, ?)`).run(id, factId);
    expect(await holdsNul(db, "inferences", "hypothesis")).toBe(true);
    const { client, call } = await mcpClient(db);
    try {
      const listed = await call("list_inferences", { status: "pending" });
      expect(listed.isError, listed.text).toBe(false);
      const items = (listed.body.inferences as Array<{ hypothesis: string }>) ?? [];
      expect(items.map((i) => i.hypothesis)).toEqual(["Alex likes data work"]);
    } finally {
      await client.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Design v2: tests for claims round 1 found untested
// ---------------------------------------------------------------------------

describe.each(ENGINES)("search embeds the words, not the NUL (%s)", (engine) => {
  it("search_knowledge with an embedding provider: the query is embedded without the NUL", async () => {
    const db = await store(engine);
    await seeded(db);
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const embedded: string[][] = [];
    const provider = {
      model: "stub-embed",
      dimensions: 3,
      defaultMinSimilarity: undefined,
      async embed(texts: string[]) {
        embedded.push(texts);
        return { vectors: texts.map(() => new Float32Array([1, 0, 0])), model: "stub-embed", dimensions: 3 };
      },
    };
    const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
    registerReadTools(server, db, provider as never);
    const [x, y] = InMemoryTransport.createLinkedPair();
    await server.connect(x);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(y);
    try {
      const r = (await client.callTool({ name: "search_knowledge", arguments: { query: "Alex" + NUL + " works" } })) as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      expect(r.isError ?? false, r.content[0]?.text).toBe(false);
      expect(embedded).toEqual([["Alex works"]]);
    } finally {
      await client.close();
    }
  });
});

describe("older SQLite rows holding a NUL, read into a write (sqlite)", () => {
  it("validate_inference confirming an older inference with a NUL writes the whole hypothesis, without the NUL", async () => {
    const db = await store("sqlite");
    const { factId } = await seeded(db);
    const id = randomUUID();
    await db
      .prepare(
        `INSERT INTO inferences (id, hypothesis, status, reason, fact_id, metadata, created_at, validated_at)
         VALUES (?, ?, 'pending', NULL, NULL, NULL, ?, NULL)`,
      )
      .run(id, "Alex likes" + NUL + " data work", new Date().toISOString());
    await db.prepare(`INSERT INTO inference_evidence (inference_id, fact_id) VALUES (?, ?)`).run(id, factId);
    expect(await holdsNul(db, "inferences", "hypothesis")).toBe(true);
    const { client, call } = await mcpClient(db);
    try {
      const r = await call("validate_inference", { inference_id: id, confirmed: true });
      expect(r.isError, r.text).toBe(false);
      const fact = (await db.prepare(`SELECT content FROM facts WHERE id = ?`).get(r.body.fact_id as string)) as { content: string };
      expect(fact.content).toBe("Alex likes data work");
      expect(await holdsNul(db, "facts", "content")).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("capture_fact naming an older line whose speaker holds a NUL keeps the whole speaker, without the NUL", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    const lineId = randomUUID();
    await db
      .prepare(
        `INSERT INTO session_events (id, mcp_session_id, sequence, event_type, role, content_type, content, created_at, speaker)
         VALUES (?, ?, 1, 'message', 'user', 'text', ?, ?, ?)`,
      )
      .run(lineId, session.id, "I work at Acme as a data engineer", new Date().toISOString(), "Al" + NUL + "ex");
    expect(await holdsNul(db, "session_events", "speaker")).toBe(true);
    const { client, call, sessions } = await mcpClient(db);
    try {
      await sessions.startSession("test", null);
      const r = await call("capture_fact", { content: "Alex works at Acme as a data engineer", source_event_id: lineId });
      expect(r.isError, r.text).toBe(false);
      const row = (await db.prepare(`SELECT speaker, source_event_id FROM session_facts`).get()) as { speaker: string | null; source_event_id: string };
      expect(row).toEqual({ speaker: "Alex", source_event_id: lineId });
      expect(await holdsNul(db, "session_facts", "speaker")).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("an older id holding a NUL is still found on SQLite: get_events returns its line, ensureSession its row", async () => {
    // A store written before this fix can hold such ids; SQLite binds and
    // matches them exactly. Green on main; must stay green.
    const db = await store("sqlite");
    const key = "sess" + NUL + "-alex";
    await db
      .prepare(`INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at) VALUES (?, 'claude-code', NULL, ?, ?)`)
      .run(key, new Date().toISOString(), new Date().toISOString());
    await db
      .prepare(
        `INSERT INTO session_events (id, client_session_id, sequence, event_type, role, content_type, content, created_at)
         VALUES (?, ?, 1, 'message', 'user', 'text', 'I work at Acme', ?)`,
      )
      .run(randomUUID(), key, new Date().toISOString());
    const { client, call } = await mcpClient(db);
    try {
      const r = await call("get_events", { session_id: key });
      expect(r.isError, r.text).toBe(false);
      expect(r.body).toMatchObject({ total_events: 1, returned: 1 });
    } finally {
      await client.close();
    }
    const again = await ensureSession(db, { id: key, source_tool: "claude-code", project: null });
    expect(again.started_at).toBeTruthy();
    expect(Number(((await db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get()) as { n: number }).n)).toBe(1);
  });
});

describe("record: a held line whose hook session id holds a NUL (sqlite)", () => {
  it("joins the session that was latest when it was held, not the latest when it is added", async () => {
    const dataDir = scratch();
    const file = path.join(dataDir, "memory.db");
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("FACTHOUSE_") || k.startsWith("CLAUDE_")) delete env[k];
    const { DatabaseSync } = await import("node:sqlite");
    const { STORE_GUARD_FUNCTION } = await import("../../src/db/store-guard.js");
    const { SCHEMA_VERSION } = await import("../../src/db/schema-version.js");
    let held: string;
    {
      const db = openDatabase(file);
      await applySchema(db);
      held = (await createSession(db, { source_tool: "test", project: null })).id;
      await closeDatabase(db);
    }
    // Read-only for this Facthouse: record holds the line.
    const setMin = (value: number) => {
      const raw = new DatabaseSync(file);
      raw.function(STORE_GUARD_FUNCTION, () => 999);
      raw.exec(`UPDATE store_meta SET value = '${value}' WHERE key = 'min_write_schema'`);
      raw.close();
    };
    setMin(SCHEMA_VERSION + 1);
    const out = await recordEvent({
      role: "user",
      eventType: "message",
      content: "I work at Acme",
      sessionId: "conv" + NUL + "-alex",
      dataDir,
      env,
    });
    expect(out.kind).toBe("held");
    setMin(SCHEMA_VERSION);
    const db = openDatabase(file);
    try {
      // A later session, created before the held line is added.
      await new Promise((r) => setTimeout(r, 5));
      const later = await createSession(db, { source_tool: "test", project: null });
      expect(later.id).not.toBe(held);
      const state = await prepareStore(db, dataDir, { purpose: "write" });
      expect(state.ingested).toBe(1);
      const rows = (await db.prepare(`SELECT content, client_session_id, mcp_session_id FROM session_events`).all()) as Array<Record<string, string | null>>;
      expect(rows).toEqual([{ content: "I work at Acme", client_session_id: null, mcp_session_id: held }]);
    } finally {
      await closeDatabase(db);
    }
  });
});

// ---------------------------------------------------------------------------
// Design v3: every extract line read, and the fill-null label update
// ---------------------------------------------------------------------------

describe("older SQLite lines in every extract read (sqlite)", () => {
  const CONFIG3 = { domains: PERSONAL_VOCABULARY, intelligence: { provider: "http", api_key: null }, extraction: { enabled: true, batch_size: 100 } };
  const EXTRACT = { copy: false, extract: true, integrate: false };
  const OLDER = "I work at" + NUL + " Acme as a data engineer";
  const WHOLE = "I work at Acme as a data engineer";
  async function olderLine(db: Db, sessionId: string, sequence: number, content: string): Promise<string> {
    const id = randomUUID();
    await db
      .prepare(
        `INSERT INTO session_events (id, mcp_session_id, sequence, event_type, role, content_type, content, created_at)
         VALUES (?, ?, ?, 'message', 'user', 'text', ?, ?)`,
      )
      .run(id, sessionId, sequence, content, new Date().toISOString());
    return id;
  }

  it("the evidence window of a later run holds the older line whole, without the NUL", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    await olderLine(db, session.id, 1, OLDER);
    const windows: Array<Array<string | null>> = [];
    const provider = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents(_events: unknown[], workingMemory: Array<{ content: string | null }>) {
        windows.push(workingMemory.map((e) => e.content));
        return { facts: [], degraded: false };
      },
    };
    await consolidate(db, provider as never, CONFIG3 as never, null, EXTRACT);
    await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content: "Robin leads the design team" });
    await consolidate(db, provider as never, CONFIG3 as never, null, EXTRACT);
    expect(windows.length).toBe(2);
    expect(windows[1]).toContain(WHOLE);
    for (const w of windows) for (const c of w) expect(c ?? "").not.toContain(NUL);
  });

  it("a fact the model takes from an older line is linked to that line", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    const lineId = await olderLine(db, session.id, 1, OLDER);
    const provider = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents() {
        return { facts: [{ content: WHOLE, domain_hint: "work", source_quality: "cli" as const }], degraded: false };
      },
    };
    await consolidate(db, provider as never, CONFIG3 as never, null, EXTRACT);
    const links = (await db
      .prepare(`SELECT event_id, extraction_type FROM session_fact_sources`)
      .all()) as Array<{ event_id: string; extraction_type: string }>;
    expect(links).toContainEqual({ event_id: lineId, extraction_type: "primary" });
  });
});

describe.each(ENGINES)("ensureSession fills a null project without the NUL (%s)", (engine) => {
  it("an existing row with no project is filled with the label, without the NUL", async () => {
    const db = await store(engine);
    await ensureSession(db, { id: "conv-alex", source_tool: "cli", project: null });
    const filled = await ensureSession(db, { id: "conv-alex", source_tool: "cli", project: "acme" + NUL });
    expect(filled.project).toBe("acme");
    const rows = (await db.prepare(`SELECT project FROM sessions`).all()) as Array<{ project: string | null }>;
    expect(rows).toEqual([{ project: "acme" }]);
  });
});

// ---------------------------------------------------------------------------
// Design v4: a client id an older SQLite store already holds is kept
// ---------------------------------------------------------------------------

describe("an older SQLite conversation keyed under a NUL id continues (sqlite)", () => {
  const hex = async (db: Db, sql: string) =>
    ((await db.prepare(sql).all()) as Array<{ h: string | null }>).map((r) => r.h);
  async function olderConversation(db: Db, key: string): Promise<void> {
    const now = new Date().toISOString();
    await db
      .prepare(`INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at) VALUES (?, 'claude-code', NULL, ?, ?)`)
      .run(key, now, now);
    await db
      .prepare(
        `INSERT INTO session_events (id, client_session_id, sequence, event_type, role, content_type, content, created_at)
         VALUES (?, ?, 1, 'message', 'user', 'text', 'I work at Acme', ?)`,
      )
      .run(randomUUID(), key, now);
  }

  it("record: the next line with that hook id stays in its conversation", async () => {
    const db = await store("sqlite");
    const key = "conv" + NUL + "-alex";
    await olderConversation(db, key);
    const event = await insertRecordedEvent(db, {
      role: "user",
      event_type: "message",
      content: "Robin leads the design team",
      content_type: "text",
      session_id: key,
      speaker: null,
      occurred_at: null,
      project: null,
      label_project: null,
    });
    expect(event.mcp_session_id).toBeNull();
    expect(await hex(db, `SELECT hex(client_session_id) AS h FROM session_events ORDER BY sequence`)).toEqual([
      "636F6E76002D616C6578",
      "636F6E76002D616C6578",
    ]);
    expect(await hex(db, `SELECT hex(id) AS h FROM sessions`)).toEqual(["636F6E76002D616C6578"]);
    const { client, call } = await mcpClient(db);
    try {
      const r = await call("get_events", { session_id: key });
      expect(r.body).toMatchObject({ total_events: 2, returned: 2 });
    } finally {
      await client.close();
    }
  });

  it("copy: a transcript whose sessionId already names that conversation continues it, in one conversation", async () => {
    const db = await store("sqlite");
    const key = "sess" + NUL + "-alex";
    await olderConversation(db, key);
    const home = path.join(scratch(), "claude-home");
    transcript(home, "sess-alex", [
      { type: "user", sessionId: key, uuid: "u2", message: { role: "user", content: "Robin leads the design team" } },
    ]);
    const copied = await copySources(db, [{ kind: "claude-code", home }]);
    expect(copied.events_inserted).toBe(1);
    expect(await hex(db, `SELECT hex(client_session_id) AS h FROM session_events ORDER BY sequence`)).toEqual([
      "73657373002D616C6578",
      "73657373002D616C6578",
    ]);
    expect(await hex(db, `SELECT hex(id) AS h FROM sessions`)).toEqual(["73657373002D616C6578"]);
  });
});

describe("older SQLite lines past the first 500 an extract read loads (sqlite)", () => {
  it("a fact equal to the whole text of an older line at position 500 is linked to it", async () => {
    const db = await store("sqlite");
    const session = await createSession(db, { source_tool: "test", project: null });
    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO session_events (id, mcp_session_id, sequence, event_type, role, content_type, content, created_at)
       VALUES (?, ?, ?, 'message', 'user', 'text', ?, ?)`,
    );
    let target = "";
    for (let seq = 1; seq <= 520; seq++) {
      const id = randomUUID();
      // Index 499 of the loaded lines: the last of the first 500.
      const content = seq === 500 ? "I work at" + NUL + " Acme as a data engineer" : `Filler line number ${seq}`;
      if (seq === 500) target = id;
      await insert.run(id, session.id, seq, content, now);
    }
    const provider = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents() {
        return { facts: [{ content: "I work at Acme as a data engineer", domain_hint: "work", source_quality: "cli" as const }], degraded: false };
      },
    };
    await consolidate(
      db,
      provider as never,
      { domains: PERSONAL_VOCABULARY, intelligence: { provider: "http", api_key: null }, extraction: { enabled: true, batch_size: 100 } } as never,
      null,
      { copy: false, extract: true, integrate: false },
    );
    const links = (await db.prepare(`SELECT event_id, extraction_type FROM session_fact_sources`).all()) as Array<{ event_id: string; extraction_type: string }>;
    expect(links).toContainEqual({ event_id: target, extraction_type: "primary" });
  });
});
