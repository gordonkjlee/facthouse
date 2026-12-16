/**
 * Lines skipped by choice on Postgres (PGlite): migration 37's table, the
 * one recording step, the waiting count, prune and `prune --skipped`, the
 * same as SQLite. Synthetic fixtures only.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { closeDatabase } from "../../src/db/connection.js";
import { insertEvent } from "../../src/db/sessions.js";
import { setConversationExtractThrough, unexaminedEventCount } from "../../src/db/extract-watermarks.js";
import { clearSkips, recordSkippedByChoice, skippedByChoice } from "../../src/db/extract-skips.js";
import { prunableEvents, pruneSkippedEvents } from "../../src/db/prune.js";
import { getSchemaVersion } from "../../src/db/schema.js";
import { readStoreMeta } from "../../src/db/store-guard.js";
import { readExtractBacklog } from "../../src/db/extract-health.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const OLD = (d: number) => new Date(Date.UTC(2020, 2, d)).toISOString();

describe("lines skipped by choice (PGlite)", () => {
  let db: Db;

  beforeAll(async () => {
    db = await openPgliteDatabase();
  }, 60_000);

  afterAll(async () => {
    if (db) await closeDatabase(db);
  });

  it("records, counts, keeps from prune, clears and deletes on request", async () => {
    expect(await getSchemaVersion(db)).toBe(37);
    expect((await readStoreMeta(db)).minWrite).toBe(37);
    const old = await insertEvent(db, { client_session_id: "pg-alex", event_type: "message", role: "user", content: "old line from Alex at Acme", occurred_at: OLD(1) });
    const old2 = await insertEvent(db, { client_session_id: "pg-alex", event_type: "message", role: "user", content: "old line two from Alex at Acme", occurred_at: OLD(2) });
    const recent = await insertEvent(db, { client_session_id: "pg-alex", event_type: "message", role: "user", content: "recent line from Alex at Acme", occurred_at: new Date().toISOString() });
    expect(await unexaminedEventCount(db)).toBe(3);

    const r = await recordSkippedByChoice(db, new Date(Date.now() - 7 * 86_400_000), "init");
    expect(r.lines).toBe(2);
    expect(r.oldest.oldestId).toBe(recent.id);
    expect((await readExtractBacklog(db))?.waiting_at_scan).toBe(1);
    expect(await unexaminedEventCount(db)).toBe(1);
    expect((await skippedByChoice(db))?.lines).toBe(2);
    // Recording again records nothing new.
    expect((await recordSkippedByChoice(db, new Date(Date.now() - 7 * 86_400_000), "init")).lines).toBe(0);

    await setConversationExtractThrough(db, { kind: "client", id: "pg-alex" }, recent.sequence);
    expect((await prunableEvents(db, 0)).events).toBe(1);

    await clearSkips(db, [old2.id]);
    expect((await skippedByChoice(db))?.lines).toBe(1);
    expect((await pruneSkippedEvents(db)).events).toBe(1);
    expect(await skippedByChoice(db)).toBeNull();
    const left = (await db.prepare(`SELECT id FROM session_events ORDER BY sequence`).all()) as Array<{ id: string }>;
    expect(left.map((x) => x.id)).not.toContain(old.id);
  });
});
