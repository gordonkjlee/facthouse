/**
 * Extract quarantine table on Postgres (PGlite): the same streak, quarantine
 * and prune-guard behaviour as SQLite. Synthetic fixtures only.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { closeDatabase } from "../../src/db/connection.js";
import { insertEvent } from "../../src/db/sessions.js";
import { setConversationExtractThrough } from "../../src/db/extract-watermarks.js";
import { prunableEvents } from "../../src/db/prune.js";
import {
  markQuarantined,
  quarantineCounts,
  recordExtractFailure,
  streaksDue,
} from "../../src/db/extract-quarantine.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

describe("extract quarantine (PGlite)", () => {
  let db: Db;

  beforeAll(async () => {
    db = await openPgliteDatabase();
  }, 60_000);

  afterAll(async () => {
    if (db) await closeDatabase(db);
  });

  it("counts a streak, quarantines it, and keeps its lines from prune", async () => {
    const bad = await insertEvent(db, {
      client_session_id: "pg-aaa",
      event_type: "message",
      role: "user",
      content: "POISON on Postgres.",
    });
    expect(await recordExtractFailure(db, { kind: "client", id: "pg-aaa" }, bad.sequence, bad.sequence, "other")).toBe(1);
    expect(await recordExtractFailure(db, { kind: "client", id: "pg-aaa" }, bad.sequence, bad.sequence, "timeout")).toBe(2);
    const due = await streaksDue(db);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ start_sequence: bad.sequence, consecutive_runs: 2, last_kind: "timeout" });

    await setConversationExtractThrough(db, { kind: "client", id: "pg-aaa" }, bad.sequence);
    const before = await prunableEvents(db, 0);
    await markQuarantined(db, due[0]!);
    const after = await prunableEvents(db, 0);
    expect(after.events).toBe(before.events - 1);
    expect(await quarantineCounts(db)).toEqual({ chunks: 1, lines: 1 });
    expect(await streaksDue(db)).toHaveLength(0);
  });

  it("protects only the held conversation's lines when another chat interleaves", async () => {
    const a1 = await insertEvent(db, { client_session_id: "pg-ccc", event_type: "message", role: "user", content: "POISON one." });
    const other = await insertEvent(db, { client_session_id: "pg-ddd", event_type: "message", role: "user", content: "Robin chat." });
    const a2 = await insertEvent(db, { client_session_id: "pg-ccc", event_type: "message", role: "user", content: "Alex at Acme." });
    await setConversationExtractThrough(db, { kind: "client", id: "pg-ddd" }, other.sequence);
    await recordExtractFailure(db, { kind: "client", id: "pg-ccc" }, a1.sequence, a2.sequence, "other");
    await recordExtractFailure(db, { kind: "client", id: "pg-ccc" }, a1.sequence, a2.sequence, "other");
    const row = (await streaksDue(db)).find((r) => r.conversation_id === "pg-ccc")!;
    await setConversationExtractThrough(db, { kind: "client", id: "pg-ccc" }, a2.sequence);
    const before = await prunableEvents(db, 0);
    await markQuarantined(db, row);
    const after = await prunableEvents(db, 0);
    // Only Alex's two lines become protected; Robin's line inside the range stays prunable.
    expect(before.events - after.events).toBe(2);
  });
});
