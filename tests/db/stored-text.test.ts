/**
 * The one definition of text a store can hold (src/db/stored-text.ts).
 */

import { describe, it, expect, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession } = await import("../../src/db/sessions.js");
const { storableText, storableTextOrNull, storableId, hasText, wholeSqliteText } = await import(
  "../../src/db/stored-text.js"
);

const NUL = "\u0000";

describe("storableText", () => {
  it("removes every NUL and keeps every other character", () => {
    expect(storableText("Alex works" + NUL + " at Acme")).toBe("Alex works at Acme");
    expect(storableText(NUL + "Zoë" + NUL + NUL + " 😀 Köln" + NUL)).toBe("Zoë 😀 Köln");
    expect(storableText("no nul here")).toBe("no nul here");
    expect(storableText("")).toBe("");
  });

  it("leaves a value that is not a string as it is", () => {
    expect(storableText(7 as unknown)).toBe(7);
    const obj = { a: 1 };
    expect(storableText(obj as unknown)).toBe(obj);
    expect(storableText(null as unknown)).toBeNull();
  });
});

describe("storableTextOrNull", () => {
  it("is null for null or undefined, else the storable text", () => {
    expect(storableTextOrNull(null)).toBeNull();
    expect(storableTextOrNull(undefined)).toBeNull();
    expect(storableTextOrNull("ta" + NUL + "lk")).toBe("talk");
  });
});

describe("storableId", () => {
  it("keeps an id without a NUL as given, and names nothing for one with a NUL", () => {
    expect(storableId("line-1")).toBe("line-1");
    expect(storableId("line" + NUL + "-1")).toBeNull();
    expect(storableId(NUL)).toBeNull();
    expect(storableId("")).toBeNull();
    expect(storableId(undefined)).toBeNull();
    expect(storableId(7)).toBeNull();
  });
});

describe("hasText", () => {
  it("is false for text with nothing but spaces once NULs are removed", () => {
    expect(hasText("Alex")).toBe(true);
    expect(hasText(NUL + "A")).toBe(true);
    expect(hasText(NUL + NUL)).toBe(false);
    expect(hasText(NUL + " " + NUL)).toBe(false);
    expect(hasText("   ")).toBe(false);
    expect(hasText("")).toBe(false);
    expect(hasText(null)).toBe(false);
    expect(hasText(5)).toBe(false);
  });
});

const open: Db[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await closeDatabase(db);
});

async function rawRow(db: Db, sessionId: string, id: string, content: string, captureContext: string | null): Promise<void> {
  await db
    .prepare(
      `INSERT INTO session_facts (id, session_id, content, content_hash, source_origin, capture_context, source_quality, consolidation_id, created_at)
       VALUES (?, ?, ?, ?, 'inferred', ?, 'http', 'run-1', ?)`,
    )
    .run(id, sessionId, content, id, captureContext, new Date().toISOString());
}

describe("wholeSqliteText", () => {
  it("SQLite: reads the whole text of the rows holding a NUL (multibyte kept), and only those", async () => {
    const db = openDatabase(":memory:");
    open.push(db);
    await applySchema(db);
    const session = await createSession(db, { source_tool: "test", project: null });
    await rawRow(db, session.id, "a", "Zoë works" + NUL + " at the Café in Köln 😀", null);
    await rawRow(db, session.id, "b", "Alex works at Acme", "über" + NUL + " jobs");
    await rawRow(db, session.id, "c", "Robin leads design", null);
    await rawRow(db, session.id, "d", NUL + "starts with one", NUL);
    // Precondition, on every runtime: the stored bytes hold the NUL (a plain
    // read returns it cut on some node:sqlite releases and whole on others).
    const at = (await db.prepare(`SELECT instr(CAST(content AS BLOB), x'00') AS at FROM session_facts WHERE id = 'a'`).get()) as { at: number | bigint };
    expect(Number(at.at)).toBe(Buffer.byteLength("Zoë works") + 1);

    const whole = await wholeSqliteText(db, "session_facts", ["content", "capture_context"], "consolidation_id = ?", ["run-1"]);
    expect([...whole.keys()].sort()).toEqual(["a", "b", "d"]);
    expect(whole.get("a")).toEqual({ content: "Zoë works" + NUL + " at the Café in Köln 😀", capture_context: null });
    expect(whole.get("b")).toEqual({ content: "Alex works at Acme", capture_context: "über" + NUL + " jobs" });
    expect(whole.get("d")).toEqual({ content: NUL + "starts with one", capture_context: NUL });
  });

  it("SQLite: the where clause limits the rows", async () => {
    const db = openDatabase(":memory:");
    open.push(db);
    await applySchema(db);
    const session = await createSession(db, { source_tool: "test", project: null });
    await rawRow(db, session.id, "a", "Alex" + NUL + " works", null);
    const none = await wholeSqliteText(db, "session_facts", ["content"], "consolidation_id = ?", ["run-2"]);
    expect(none.size).toBe(0);
  });

  it("Postgres: cannot hold a NUL, so there is nothing to read whole", async () => {
    const db = await openPgliteDatabase();
    open.push(db);
    const session = await createSession(db, { source_tool: "test", project: null });
    await rawRow(db, session.id, "a", "Alex works", null);
    const whole = await wholeSqliteText(db, "session_facts", ["content"], "consolidation_id = ?", ["run-1"]);
    expect(whole.size).toBe(0);
  });
});

describe("olderSessionFactText", () => {
  it("gives text as a write stores it now and hands hints on whole, so the domain rule refuses a NUL", async () => {
    const { olderSessionFactText } = await import("../../src/db/session-facts.js");
    const { usableHintPair } = await import("../../src/intelligence/stage-shapes.js");
    const row = { id: "a", content: "Zoë", capture_context: "über", speaker: "Rö", domain_hint: "wo", subdomain_hint: null } as never;
    const out = olderSessionFactText(row, {
      content: "Zoë" + NUL + " works",
      capture_context: "über" + NUL + " jobs",
      speaker: "Rö" + NUL + "bin",
      domain_hint: "wo" + NUL + "rk_life",
      subdomain_hint: null,
    });
    expect(out).toMatchObject({ content: "Zoë works", capture_context: "über jobs", speaker: "Röbin" });
    expect(usableHintPair(out.domain_hint, out.subdomain_hint, new Set())).toEqual({ domain: null, subdomain: null });
    const sub = olderSessionFactText(row, { content: "Zoë", capture_context: null, speaker: null, domain_hint: "work", subdomain_hint: "da" + NUL + "ta" });
    expect(usableHintPair(sub.domain_hint, sub.subdomain_hint, new Set())).toEqual({ domain: "work", subdomain: null });
  });
});
