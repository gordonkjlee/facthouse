/**
 * The one-off fill of said times for rows written before the store recorded
 * them. Runs on both storage engines.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openDatabase, closeDatabase } from "../../src/db/connection.js";
import { applySchema, getSchemaVersion } from "../../src/db/schema.js";
import { createSession, insertEvent } from "../../src/db/sessions.js";
import { insertFact, getFact } from "../../src/db/facts.js";
import { insertSessionFact, linkFactSource } from "../../src/db/session-facts.js";
import { createSource } from "../../src/db/sources.js";
import { backfillSaidAt } from "../../src/intelligence/said-at-backfill.js";
import { SOURCE_MTIME_META } from "../../src/intelligence/line-time.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const MARCH = "2026-03-10T09:00:00.000Z";
const JUNE = "2026-06-03T09:00:00.000Z";
const AUGUST = "2026-08-15T09:00:00.000Z";
const OCTOBER = "2026-10-20T09:00:00.000Z";
/** When the import that produced these rows ran. */
const IMPORT = "2026-11-02T12:00:00.000Z";
const AFTER_IMPORT = "2026-11-05T12:00:00.000Z";

const engines: Array<[string, () => Promise<Db>]> = [
  [
    "SQLite",
    async () => {
      const db = openDatabase(":memory:");
      await applySchema(db);
      return db;
    },
  ],
  ["Postgres", openPgliteDatabase],
];

describe.each(engines)("said-time backfill on %s", (_name, open) => {
  let db: Db;
  let n = 0;

  beforeEach(async () => {
    db = await open();
    n = 0;
  });

  afterEach(async () => {
    await closeDatabase(db);
  });

  /** A copied line: said at one time (or unknown), copied at another. */
  async function line(
    conversation: string,
    saidAt: string | null,
    copiedAt: string,
    opts: { metadata?: Record<string, unknown>; mcp?: boolean } = {},
  ): Promise<string> {
    const event = await insertEvent(db, {
      ...(opts.mcp ? { mcp_session_id: conversation } : { client_session_id: conversation }),
      event_type: "message",
      role: "user",
      content: `line ${(n += 1)}`,
      occurred_at: saidAt,
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
    });
    await db.prepare(`UPDATE session_events SET created_at = ? WHERE id = ?`).run(copiedAt, event.id);
    return event.id;
  }

  /** A candidate as an older version wrote it: no said time. */
  async function candidate(
    conversation: string,
    recordedAt: string,
    opts: { origin?: "explicit" | "inferred"; ownLine?: string } = {},
  ): Promise<string> {
    const row = await insertSessionFact(db, {
      session_id: conversation,
      content: `candidate ${(n += 1)}`,
      source_origin: opts.origin ?? "inferred",
    });
    await db
      .prepare(`UPDATE session_facts SET created_at = ?, said_at = NULL WHERE id = ?`)
      .run(recordedAt, row!.id);
    if (opts.ownLine) {
      await linkFactSource(db, {
        session_fact_id: row!.id,
        event_id: opts.ownLine,
        extraction_type: "primary",
      });
    }
    return row!.id;
  }

  /** A fact integrated from a candidate, as an older version wrote it. */
  async function factFrom(candidateId: string | null, recordedAt: string): Promise<string> {
    const source = candidateId
      ? await createSource(db, { type: "session-fact", metadata: { session_fact_id: candidateId } })
      : null;
    const fact = await insertFact(db, {
      content: `fact ${(n += 1)}`,
      domain: "profile",
      source_type: "conversation",
      source_id: source?.id ?? null,
    });
    await db
      .prepare(`UPDATE facts SET created_at = ?, said_at = NULL WHERE id = ?`)
      .run(recordedAt, fact.id);
    return fact.id;
  }

  const candidateSaid = async (id: string): Promise<string | null> =>
    (
      (await db.prepare(`SELECT said_at FROM session_facts WHERE id = ?`).get(id)) as {
        said_at: string | null;
      }
    ).said_at;
  const factSaid = async (id: string): Promise<string | null> => (await getFact(db, id))!.said_at;

  it("a candidate with its own line takes that line's time, whatever came later", async () => {
    const own = await line("c1", JUNE, IMPORT);
    await line("c1", OCTOBER, IMPORT);
    const c = await candidate("c1", IMPORT, { ownLine: own });
    const f = await factFrom(c, IMPORT);
    expect(await backfillSaidAt(db)).toEqual({ candidates: 1, facts: 1 });
    expect(await candidateSaid(c)).toBe(JUNE);
    expect(await factSaid(f)).toBe(JUNE);
  });

  it("a candidate with no line takes the latest line time in its conversation", async () => {
    await line("c2", JUNE, IMPORT);
    await line("c2", AUGUST, IMPORT);
    await line("c2", MARCH, IMPORT);
    const c = await candidate("c2", IMPORT);
    const f = await factFrom(c, IMPORT);
    await backfillSaidAt(db);
    expect(await candidateSaid(c)).toBe(AUGUST);
    expect(await factSaid(f)).toBe(AUGUST);
  });

  it("lines copied after the candidate was extracted do not date it", async () => {
    await line("c3", JUNE, IMPORT);
    await line("c3", OCTOBER, AFTER_IMPORT);
    const early = await candidate("c3", IMPORT);
    const late = await candidate("c3", AFTER_IMPORT);
    await backfillSaidAt(db);
    expect(await candidateSaid(early)).toBe(JUNE);
    expect(await candidateSaid(late)).toBe(OCTOBER);
  });

  it("another conversation's lines are not used, for either kind of conversation key", async () => {
    await line("c4", JUNE, IMPORT);
    await line("other", OCTOBER, IMPORT);
    const session = await createSession(db, { source_tool: "test", project: null });
    await line(session.id, AUGUST, IMPORT, { mcp: true });
    const byClient = await candidate("c4", IMPORT);
    const byConnection = await candidate(session.id, IMPORT);
    await backfillSaidAt(db);
    expect(await candidateSaid(byClient)).toBe(JUNE);
    expect(await candidateSaid(byConnection)).toBe(AUGUST);
  });

  it("a capture with no line takes its own record time; with a line, the line's", async () => {
    const own = await line("c5", JUNE, AUGUST);
    await line("c5", MARCH, AUGUST);
    const bare = await candidate("c5", AUGUST, { origin: "explicit" });
    const linked = await candidate("c5", AUGUST, { origin: "explicit", ownLine: own });
    await backfillSaidAt(db);
    expect(await candidateSaid(bare)).toBe(AUGUST);
    expect(await candidateSaid(linked)).toBe(JUNE);
  });

  it("a transcript with no line times is dated by when its file was last written", async () => {
    await line("c6", null, IMPORT, { metadata: { [SOURCE_MTIME_META]: AUGUST } });
    const c = await candidate("c6", IMPORT);
    await backfillSaidAt(db);
    expect(await candidateSaid(c)).toBe(AUGUST);
  });

  it("what cannot be told stays unknown, and copy time is never used", async () => {
    await line("c7", null, IMPORT);
    const own = await line("c7", null, IMPORT);
    const noTimes = await candidate("c7", IMPORT);
    const ownUntimed = await candidate("c7", IMPORT, { ownLine: own });
    const noLines = await candidate("c8", IMPORT);
    const f = await factFrom(noTimes, IMPORT);
    const orphan = await factFrom(null, IMPORT);
    expect(await backfillSaidAt(db)).toEqual({ candidates: 0, facts: 0 });
    expect(await candidateSaid(noTimes)).toBeNull();
    expect(await candidateSaid(ownUntimed)).toBeNull();
    expect(await candidateSaid(noLines)).toBeNull();
    expect(await factSaid(f)).toBeNull();
    expect(await factSaid(orphan)).toBeNull();
  });

  it("an own line with no time falls back to the conversation", async () => {
    const own = await line("c9", null, IMPORT);
    await line("c9", JUNE, IMPORT);
    const c = await candidate("c9", IMPORT, { ownLine: own });
    await backfillSaidAt(db);
    expect(await candidateSaid(c)).toBe(JUNE);
  });

  it("only the line a candidate came from is its own; a line that merely backs it is not", async () => {
    const backing = await line("c14", MARCH, IMPORT);
    await line("c14", AUGUST, IMPORT);
    const c = await candidate("c14", IMPORT);
    await linkFactSource(db, {
      session_fact_id: c,
      event_id: backing,
      extraction_type: "contextual",
    });
    await backfillSaidAt(db);
    expect(await candidateSaid(c)).toBe(AUGUST);
  });

  it("a said time is never later than the row's own record", async () => {
    // A line dated after the candidate that came from it: a wrong clock.
    const own = await line("c10", OCTOBER, AUGUST);
    const c = await candidate("c10", AUGUST, { ownLine: own });
    // A fact recorded before its candidate's said time (cannot happen in
    // order; rows edited by hand or clocks that moved).
    const sane = await line("c11", AUGUST, IMPORT);
    const c2 = await candidate("c11", IMPORT, { ownLine: sane });
    const f2 = await factFrom(c2, JUNE);
    await backfillSaidAt(db);
    expect(await candidateSaid(c)).toBe(AUGUST);
    expect(await candidateSaid(c2)).toBe(AUGUST);
    expect(await factSaid(f2)).toBe(JUNE);
  });

  it("a known said time is left alone, and a second run changes nothing", async () => {
    await line("c12", JUNE, IMPORT);
    const known = await candidate("c12", IMPORT);
    await db.prepare(`UPDATE session_facts SET said_at = ? WHERE id = ?`).run(MARCH, known);
    const knownFact = await factFrom(known, IMPORT);
    await db.prepare(`UPDATE facts SET said_at = ? WHERE id = ?`).run(AUGUST, knownFact);
    const fresh = await candidate("c12", IMPORT);
    const freshFact = await factFrom(fresh, IMPORT);
    const takesKnown = await factFrom(known, IMPORT);

    expect(await backfillSaidAt(db)).toEqual({ candidates: 1, facts: 2 });
    expect(await candidateSaid(known)).toBe(MARCH);
    expect(await factSaid(knownFact)).toBe(AUGUST);
    expect(await factSaid(freshFact)).toBe(JUNE);
    // A fact whose candidate already had a time takes it.
    expect(await factSaid(takesKnown)).toBe(MARCH);

    expect(await backfillSaidAt(db)).toEqual({ candidates: 0, facts: 0 });
    expect(await factSaid(freshFact)).toBe(JUNE);
  });

  it("runs once when a store from the schema before is opened", async () => {
    await line("c13", JUNE, IMPORT);
    const c = await candidate("c13", IMPORT);
    const f = await factFrom(c, IMPORT);
    expect(await factSaid(f)).toBeNull();
    if (_name === "SQLite") {
      await db.exec(`PRAGMA user_version = 32`);
    } else {
      await db.exec(`DELETE FROM schema_migrations`);
      await db.prepare(`INSERT INTO schema_migrations (version) VALUES (?)`).run(32);
    }
    expect(await getSchemaVersion(db)).toBe(32);
    await applySchema(db);
    expect(await getSchemaVersion(db)).toBe(34);
    expect(await candidateSaid(c)).toBe(JUNE);
    expect(await factSaid(f)).toBe(JUNE);

    // Opening it again does not run the fill again.
    const later = await candidate("c13", IMPORT);
    await applySchema(db);
    expect(await candidateSaid(later)).toBeNull();
  });
});
