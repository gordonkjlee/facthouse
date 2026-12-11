/**
 * When a fact was said, carried from the lines it was extracted from onto
 * the candidate and the fact.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openDatabase, closeDatabase } from "../../src/db/connection.js";
import { applySchema, getSchemaVersion } from "../../src/db/schema.js";
import { SCHEMA_VERSION } from "../../src/db/schema-version.js";
import { createSession, insertEvent } from "../../src/db/sessions.js";
import { insertFact, supersedeFact, getFact } from "../../src/db/facts.js";
import { insertSessionFact } from "../../src/db/session-facts.js";
import { consolidate } from "../../src/intelligence/consolidate.js";
import { createHeuristicProvider } from "../../src/intelligence/heuristic.js";
import { SOURCE_MTIME_META, saidAtFor, saidTimeMs } from "../../src/intelligence/line-time.js";
import { createSessionManager } from "../../src/tools/session-manager.js";
import { createFactManager } from "../../src/tools/fact-manager.js";
import { DEFAULT_CONFIG } from "../../src/types/config.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";
import type { SessionEvent } from "../../src/types/data.js";

const JUNE = "2026-06-03T09:00:00.000Z";
const OCTOBER = "2026-10-20T09:00:00.000Z";
const DECEMBER = "2026-12-06T09:00:00.000Z";

const RUNNING_LINE = "I am training for a half marathon these days";
const RUNNING_FACT = "Alex is training for a half marathon";
const SWIM_LINE = "I have started swimming on Tuesdays";
const SWIM_FACT = "Alex swims on Tuesdays";

/** A provider that rewrites: its sentences appear in no line. */
function rewriting() {
  const heuristic = createHeuristicProvider();
  return {
    ...heuristic,
    async extractFactsFromEvents(events: SessionEvent[]) {
      const text = events.map((e) => e.content ?? "").join("\n");
      const facts: Array<{ content: string; domain_hint: string }> = [];
      if (text.includes(RUNNING_LINE)) facts.push({ content: RUNNING_FACT, domain_hint: "profile" });
      if (text.includes(SWIM_LINE)) facts.push({ content: SWIM_FACT, domain_hint: "profile" });
      return { facts, degraded: false };
    },
  };
}

/** A provider that quotes: its sentence is the line itself. */
function quoting(line: string) {
  const heuristic = createHeuristicProvider();
  return {
    ...heuristic,
    async extractFactsFromEvents(events: SessionEvent[]) {
      const hit = events.some((e) => (e.content ?? "").includes(line));
      return { facts: hit ? [{ content: line, domain_hint: "profile" }] : [], degraded: false };
    },
  };
}

describe("saidTimeMs / saidAtFor", () => {
  it("reads speech time first, then the transcript file's last-written time, never copy time", () => {
    expect(saidTimeMs({ occurred_at: JUNE, metadata: { [SOURCE_MTIME_META]: OCTOBER } })).toBe(
      Date.parse(JUNE),
    );
    expect(saidTimeMs({ occurred_at: null, metadata: { [SOURCE_MTIME_META]: OCTOBER } })).toBe(
      Date.parse(OCTOBER),
    );
    const copiedOnly = { occurred_at: null, created_at: DECEMBER, metadata: null };
    expect(saidTimeMs(copiedOnly)).toBeNull();
    expect(saidTimeMs({ occurred_at: "not a date" })).toBeNull();
  });

  it("takes the fact's own line when it has one, whatever else is in the chunk", () => {
    const lines = [{ occurred_at: JUNE }, { occurred_at: DECEMBER }];
    expect(saidAtFor({ occurred_at: OCTOBER }, lines)).toBe(OCTOBER);
  });

  it("takes the latest line time in the chunk when the fact has no line", () => {
    const lines = [{ occurred_at: OCTOBER }, { occurred_at: JUNE }, { occurred_at: null }];
    expect(saidAtFor(null, lines)).toBe(OCTOBER);
  });

  it("falls back to the chunk when the fact's own line has no time", () => {
    expect(saidAtFor({ occurred_at: null }, [{ occurred_at: JUNE }])).toBe(JUNE);
  });

  it("is null when nothing carries a time, and always a full ISO instant otherwise", () => {
    expect(saidAtFor(null, [])).toBeNull();
    expect(saidAtFor(null, [{ occurred_at: null }, {}])).toBeNull();
    expect(saidAtFor({ occurred_at: "2026-06-03T09:00:00Z" }, [])).toBe(JUNE);
  });
});

describe("a fact carries when it was said", () => {
  let db: Db;

  beforeEach(async () => {
    db = openDatabase(":memory:");
    await applySchema(db);
  });

  afterEach(async () => {
    await closeDatabase(db);
  });

  async function line(
    sessionId: string,
    content: string,
    occurredAt: string | null,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await insertEvent(db, {
      mcp_session_id: sessionId,
      event_type: "message",
      role: "user",
      content,
      occurred_at: occurredAt,
      ...(metadata ? { metadata } : {}),
    });
  }

  async function saidAtOf(table: "facts" | "session_facts", content: string): Promise<string | null> {
    const rows = (await db
      .prepare(`SELECT said_at FROM ${table} WHERE content = ?`)
      .all(content)) as Array<{ said_at: string | null }>;
    expect(rows).toHaveLength(1);
    return rows[0].said_at;
  }

  // A chunk holds batch_size x max_content_length characters of lines.
  const extraction = (batchSize: number, maxContentLength = 2000) => ({
    extraction: {
      ...DEFAULT_CONFIG.extraction,
      enabled: true,
      batch_size: batchSize,
      max_content_length: maxContentLength,
    } as never,
  });

  it("a quoted fact takes its own line's time, on the candidate and on the fact", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    await line(session.id, RUNNING_LINE, JUNE);
    await line(session.id, "Something else entirely was said later on", DECEMBER);
    await consolidate(db, quoting(RUNNING_LINE) as never, extraction(50));
    expect(await saidAtOf("session_facts", RUNNING_LINE)).toBe(JUNE);
    expect(await saidAtOf("facts", RUNNING_LINE)).toBe(JUNE);
  });

  it("a rewritten fact takes the latest line time in the lines it was read from", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    await line(session.id, RUNNING_LINE, JUNE);
    await line(session.id, "Robin asked about the route for the race", OCTOBER);
    await consolidate(db, rewriting() as never, extraction(50));
    expect(await saidAtOf("session_facts", RUNNING_FACT)).toBe(OCTOBER);
    expect(await saidAtOf("facts", RUNNING_FACT)).toBe(OCTOBER);
  });

  it("two chunks of one conversation keep their own times", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    await line(session.id, RUNNING_LINE, JUNE);
    await line(session.id, SWIM_LINE, DECEMBER);
    // Sixty characters a chunk, so each line is its own: the June fact must
    // not take the December line's time.
    expect(RUNNING_LINE.length).toBeLessThan(60);
    expect(RUNNING_LINE.length + SWIM_LINE.length).toBeGreaterThan(60);
    await consolidate(db, rewriting() as never, extraction(1, 60));
    expect(await saidAtOf("facts", RUNNING_FACT)).toBe(JUNE);
    expect(await saidAtOf("facts", SWIM_FACT)).toBe(DECEMBER);
  });

  it("a sentence quoted from a later chunk does not take an earlier chunk's line", async () => {
    const BEES = "Alex keeps bees at the allotment";
    const session = await createSession(db, { source_tool: "test", project: null });
    await line(session.id, `${BEES}, I think`, JUNE);
    await line(session.id, `Yes: ${BEES}`, DECEMBER);
    const heuristic = createHeuristicProvider();
    const fromTheLaterChunk = {
      ...heuristic,
      async extractFactsFromEvents(events: SessionEvent[]) {
        const hit = events.some((e) => (e.content ?? "").startsWith("Yes:"));
        return { facts: hit ? [{ content: BEES, domain_hint: "profile" }] : [], degraded: false };
      },
    };
    await consolidate(db, fromTheLaterChunk as never, extraction(1, 60));
    expect(await saidAtOf("facts", BEES)).toBe(DECEMBER);
  });

  it("a rewritten fact does not take a later chunk's line that happens to contain it", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    await line(session.id, RUNNING_LINE, JUNE);
    await line(session.id, `Recap: ${RUNNING_FACT}`, DECEMBER);
    await consolidate(db, rewriting() as never, extraction(1, 60));
    expect(await saidAtOf("facts", RUNNING_FACT)).toBe(JUNE);
  });

  it("a said time ahead of the clock is stored as the instant of writing; an unreadable one as unknown", async () => {
    const ahead = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    const session = await createSession(db, { source_tool: "test", project: null });
    const before = Date.now();
    const candidate = await insertSessionFact(db, {
      session_id: session.id,
      content: SWIM_FACT,
      said_at: ahead,
    });
    expect(candidate!.said_at).toBe(candidate!.created_at);
    expect(await saidAtOf("session_facts", SWIM_FACT)).toBe(candidate!.created_at);
    const fact = await insertFact(db, {
      content: SWIM_FACT,
      domain: "profile",
      source_type: "conversation",
      said_at: ahead,
    });
    expect(fact.said_at).toBe(fact.created_at);
    expect(Date.parse(fact.said_at!)).toBeGreaterThanOrEqual(before);
    const next = await supersedeFact(db, fact.id, {
      content: "Alex swims on Thursdays",
      domain: "profile",
      source_type: "conversation",
      said_at: ahead,
    });
    expect(next.said_at).toBe(next.created_at);
    const garbled = await insertFact(db, {
      content: "Alex swims in the sea",
      domain: "profile",
      source_type: "conversation",
      said_at: "not a date",
    });
    expect(garbled.said_at).toBeNull();
    expect((await getFact(db, garbled.id))!.said_at).toBeNull();
  });

  it("lines with no time leave it unknown; copy time is not used", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    await line(session.id, RUNNING_LINE, null);
    await consolidate(db, rewriting() as never, extraction(50));
    expect(await saidAtOf("session_facts", RUNNING_FACT)).toBeNull();
    expect(await saidAtOf("facts", RUNNING_FACT)).toBeNull();
  });

  it("a transcript with no line times uses when its file was last written", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    await line(session.id, RUNNING_LINE, null, { [SOURCE_MTIME_META]: OCTOBER });
    await consolidate(db, rewriting() as never, extraction(50));
    expect(await saidAtOf("facts", RUNNING_FACT)).toBe(OCTOBER);
  });

  it("capture_fact takes the named line's time, and the call instant with no line", async () => {
    const sessionManager = createSessionManager(db);
    await sessionManager.startSession("test-client", null);
    const factManager = createFactManager(db, sessionManager);
    const session = sessionManager.getActiveSession()!;
    const event = await insertEvent(db, {
      mcp_session_id: session.id,
      event_type: "message",
      role: "user",
      content: "I prefer tea",
      occurred_at: JUNE,
    });
    const fromLine = await factManager.captureFact({
      content: "The user prefers tea",
      source_event_id: event.id,
    });
    expect(fromLine!.said_at).toBe(JUNE);

    const before = Date.now();
    const live = await factManager.captureFact({ content: "The user prefers oolong" });
    const at = Date.parse(live!.said_at!);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  it("a candidate with no known time integrates to a fact with none", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, {
      session_id: session.id,
      content: RUNNING_FACT,
      source_origin: "inferred",
    });
    await consolidate(db, createHeuristicProvider(), { extraction: { enabled: false } as never });
    expect(await saidAtOf("facts", RUNNING_FACT)).toBeNull();
  });

  it("a replacement carries its own time; the fact it replaces keeps its own", async () => {
    const old = await insertFact(db, {
      content: "Alex lives in Bath",
      domain: "profile",
      source_type: "conversation",
      said_at: JUNE,
    });
    expect(old.said_at).toBe(JUNE);
    const next = await supersedeFact(db, old.id, {
      content: "Alex lives in Bristol",
      domain: "profile",
      source_type: "conversation",
      said_at: DECEMBER,
    });
    expect(next.said_at).toBe(DECEMBER);
    expect((await getFact(db, next.id))!.said_at).toBe(DECEMBER);
    expect((await getFact(db, old.id))!.said_at).toBe(JUNE);

    const unknown = await supersedeFact(db, next.id, {
      content: "Alex lives in Bude",
      domain: "profile",
      source_type: "conversation",
    });
    expect(unknown.said_at).toBeNull();
    expect((await getFact(db, unknown.id))!.said_at).toBeNull();
  });

  it("a store from the schema before gains both columns", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    await db.exec(`ALTER TABLE facts DROP COLUMN said_at`);
    await db.exec(`ALTER TABLE session_facts DROP COLUMN said_at`);
    await db.exec(`PRAGMA user_version = 31`);
    await db
      .prepare(
        `INSERT INTO facts (id, content, domain, source_type, created_at)
         VALUES ('old-1', 'Alex keeps bees', 'profile', 'conversation', ?)`,
      )
      .run(JUNE);
    await db
      .prepare(
        `INSERT INTO session_facts (id, session_id, content, content_hash, created_at)
         VALUES ('old-c', ?, 'Alex keeps bees', 'h', ?)`,
      )
      .run(session.id, JUNE);

    await applySchema(db);
    expect(SCHEMA_VERSION).toBe(35);
    expect(await getSchemaVersion(db)).toBe(35);
    // The fact has no recorded origin, so nothing can date it. The candidate
    // is a capture with no line: its own record time is when it was said.
    expect(await saidAtOf("facts", "Alex keeps bees")).toBeNull();
    expect(await saidAtOf("session_facts", "Alex keeps bees")).toBe(JUNE);
    // Applying again changes nothing and does not fail on the existing columns.
    await applySchema(db);
    const written = await insertFact(db, {
      content: "Alex keeps hens",
      domain: "profile",
      source_type: "conversation",
      said_at: OCTOBER,
    });
    expect((await getFact(db, written.id))!.said_at).toBe(OCTOBER);
  });
});

describe("said time on Postgres", () => {
  it("a store from the schema before gains both columns, and they round-trip", async () => {
    const pg = await openPgliteDatabase();
    try {
      await pg.exec(`ALTER TABLE facts DROP COLUMN said_at`);
      await pg.exec(`ALTER TABLE session_facts DROP COLUMN said_at`);
      await pg.exec(`DELETE FROM schema_migrations`);
      await pg.prepare(`INSERT INTO schema_migrations (version) VALUES (?)`).run(31);
      expect(await getSchemaVersion(pg)).toBe(31);
      await applySchema(pg);
      expect(await getSchemaVersion(pg)).toBe(35);

      const session = await createSession(pg, { source_tool: "test", project: null });
      const candidate = await insertSessionFact(pg, {
        session_id: session.id,
        content: RUNNING_FACT,
        said_at: JUNE,
      });
      const staged = (await pg
        .prepare(`SELECT said_at FROM session_facts WHERE id = ?`)
        .get(candidate!.id)) as { said_at: string | null };
      expect(staged.said_at).toBe(JUNE);
      const fact = await insertFact(pg, {
        content: RUNNING_FACT,
        domain: "profile",
        source_type: "conversation",
        said_at: JUNE,
      });
      expect((await getFact(pg, fact.id))!.said_at).toBe(JUNE);
      const unknown = await insertFact(pg, {
        content: SWIM_FACT,
        domain: "profile",
        source_type: "conversation",
      });
      expect((await getFact(pg, unknown.id))!.said_at).toBeNull();
    } finally {
      await closeDatabase(pg);
    }
  });
});
