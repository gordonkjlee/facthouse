/**
 * A fact can replace an earlier fact written by the same integrate run.
 *
 * One run over months of conversation (a first import, a backlog) must leave
 * what one run per conversation leaves: the old statement stored, then
 * retired by the newer one. Runs on both storage engines.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openDatabase, closeDatabase } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { createSession } from "../../src/db/sessions.js";
import { insertFact } from "../../src/db/facts.js";
import { openConflictPairs } from "../../src/db/open-conflicts.js";
import { insertSessionFact } from "../../src/db/session-facts.js";
import { consolidate } from "../../src/intelligence/consolidate.js";
import { createHeuristicProvider } from "../../src/intelligence/heuristic.js";
import type { SupersessionBasis } from "../../src/types/data.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const MAY = "2026-05-04T09:00:00.000Z";
const SEPTEMBER = "2026-09-14T18:00:00.000Z";
const OCTOBER = "2026-10-05T10:00:00.000Z";

const BATH = "The user lives in Bath.";
const BRISTOL = "The user lives in Bristol.";
const LEEDS = "The user lives in Leeds.";

type Shown = { id: string; content: string };
type Answer = { id: string; basis: SupersessionBasis } | null;

/**
 * A judge that follows a rule and records what it was shown. Extraction,
 * classification and duplicate detection stay the no-model provider's.
 */
function judge(rule: (content: string, shown: Shown[]) => Answer) {
  const base = createHeuristicProvider();
  const calls: Array<{ content: string; shown: string[] }> = [];
  const provider = {
    ...base,
    async detectSupersession(
      newFact: { content: string },
      existing: Shown[],
    ) {
      calls.push({ content: newFact.content, shown: existing.map((e) => e.content) });
      const answer = rule(newFact.content, existing);
      if (!answer) return null;
      return {
        existingFactId: answer.id,
        reason: "scripted",
        basis: answer.basis,
        source_quality: "heuristic" as const,
      };
    },
  };
  return { provider: provider as never, calls };
}

/** Replaces the latest "lives in" statement it is shown, as a change. */
const homeMoves = (basis: SupersessionBasis = "change") =>
  judge((content, shown) => {
    if (!/lives in/.test(content)) return null;
    const homes = shown.filter((s) => /lives in/.test(s.content));
    const target = homes[homes.length - 1];
    return target ? { id: target.id, basis } : null;
  });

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

describe.each(engines)("same-run replacement on %s", (_engine, open) => {
  let db: Db;

  beforeEach(async () => {
    db = await open();
  });

  afterEach(async () => {
    await closeDatabase(db);
  });

  const conversation = async () =>
    (await createSession(db, { source_tool: "test", project: null })).id;
  const said = (sessionId: string, content: string, saidAt: string | null) =>
    insertSessionFact(db, {
      session_id: sessionId,
      content,
      domain_hint: "profile",
      said_at: saidAt,
    });

  /** Every fact with what replaced it, and every relation by sentence. */
  async function shape(target: Db) {
    const facts = (await target
      .prepare(
        `SELECT f.content, f.status, f.valid_until IS NOT NULL AS ended, n.content AS replaced_by
         FROM facts f LEFT JOIN facts n ON n.id = f.superseded_by
         ORDER BY f.content`,
      )
      .all()) as Array<{ content: string; status: string; ended: unknown; replaced_by: string | null }>;
    const relations = (await target
      .prepare(
        `SELECT r.kind, r.basis, f.content AS fact, o.content AS related
         FROM fact_relations r JOIN facts f ON f.id = r.fact_id
         LEFT JOIN facts o ON o.id = r.related_fact_id
         ORDER BY f.content, r.kind`,
      )
      .all()) as Array<{ kind: string; basis: string | null; fact: string; related: string | null }>;
    return {
      facts: facts.map((f) => ({ ...f, ended: Boolean(f.ended) })),
      relations,
    };
  }

  it("retires the earlier statement of the same run", async () => {
    await said(await conversation(), BATH, MAY);
    await said(await conversation(), BRISTOL, SEPTEMBER);
    const { provider, calls } = homeMoves();

    const result = await consolidate(db, provider);

    expect(result.factsIntegrated).toBe(2);
    expect(result.supersessions).toBe(1);
    // Bristol's judge was shown Bath although nothing was stored yet.
    expect(calls.find((c) => c.content === BRISTOL)!.shown).toEqual([BATH]);
    expect((await shape(db)).facts).toEqual([
      { content: BATH, status: "superseded", ended: true, replaced_by: BRISTOL },
      { content: BRISTOL, status: "active", ended: false, replaced_by: null },
    ]);
  });

  it("leaves what one run per conversation leaves", async () => {
    await said(await conversation(), BATH, MAY);
    await said(await conversation(), BRISTOL, SEPTEMBER);
    await consolidate(db, homeMoves().provider);
    const oneRun = await shape(db);

    const other = await open();
    try {
      const first = (await createSession(other, { source_tool: "test", project: null })).id;
      await insertSessionFact(other, { session_id: first, content: BATH, domain_hint: "profile", said_at: MAY });
      await consolidate(other, homeMoves().provider);
      const second = (await createSession(other, { source_tool: "test", project: null })).id;
      await insertSessionFact(other, { session_id: second, content: BRISTOL, domain_hint: "profile", said_at: SEPTEMBER });
      await consolidate(other, homeMoves().provider);
      const twoRuns = await shape(other);

      expect(twoRuns.relations).toEqual([
        { kind: "supersedes", basis: "change", fact: BRISTOL, related: BATH },
      ]);
      expect(oneRun).toEqual(twoRuns);
    } finally {
      await closeDatabase(other);
    }
  });

  it("orders the run by when each line was said, not when its row was written", async () => {
    // The later statement is extracted first.
    await said(await conversation(), BRISTOL, SEPTEMBER);
    await said(await conversation(), BATH, MAY);
    const { provider, calls } = homeMoves();

    await consolidate(db, provider);

    expect(calls.map((c) => c.content)).toEqual([BATH, BRISTOL]);
    expect(calls[0]!.shown).toEqual([]);
    const { facts } = await shape(db);
    expect(facts.find((f) => f.content === BATH)!.replaced_by).toBe(BRISTOL);
    expect(facts.find((f) => f.content === BRISTOL)!.status).toBe("active");
  });

  it("judges two lines with no said time in row order", async () => {
    const one = await conversation();
    await said(one, BATH, null);
    await said(one, BRISTOL, null);
    const { provider, calls } = homeMoves();

    await consolidate(db, provider);

    expect(calls.map((c) => c.content)).toEqual([BATH, BRISTOL]);
  });

  it("replaces in turn across a stored fact and two conversations, with nothing to settle", async () => {
    const stored = await insertFact(db, { content: BATH, domain: "profile", source_type: "conversation" });
    await said(await conversation(), BRISTOL, SEPTEMBER);
    await said(await conversation(), LEEDS, OCTOBER);
    const { provider, calls } = homeMoves();

    const result = await consolidate(db, provider);

    expect(result.supersessions).toBe(2);
    // Leeds is shown Bristol in Bath's place: Bath is no longer current.
    expect(calls.find((c) => c.content === LEEDS)!.shown).toEqual([BRISTOL]);
    const { facts, relations } = await shape(db);
    expect(facts).toEqual([
      { content: BATH, status: "superseded", ended: true, replaced_by: BRISTOL },
      { content: BRISTOL, status: "superseded", ended: true, replaced_by: LEEDS },
      { content: LEEDS, status: "active", ended: false, replaced_by: null },
    ]);
    expect(relations.map((r) => r.kind)).toEqual(["supersedes", "supersedes"]);
    expect(await openConflictPairs(db)).toHaveLength(0);
    expect(stored.id).toBeTruthy();
  });

  it("keeps both when the judge says they coexist, and the relation names a stored fact", async () => {
    await said(await conversation(), BATH, MAY);
    await said(await conversation(), BRISTOL, SEPTEMBER);

    const result = await consolidate(db, homeMoves("coexists").provider);

    expect(result.supersessions).toBe(0);
    const { facts, relations } = await shape(db);
    expect(facts.map((f) => f.status)).toEqual(["active", "active"]);
    // `related` is null if the relation still carried the candidate's id.
    expect(relations).toEqual([
      { kind: "kept_alongside", basis: "coexists", fact: BRISTOL, related: BATH },
    ]);
  });

  it("records an unsettled same-run pair as an open conflict between the two facts", async () => {
    await said(await conversation(), BATH, MAY);
    await said(await conversation(), BRISTOL, SEPTEMBER);

    await consolidate(db, homeMoves("uncertain").provider);

    const pairs = await openConflictPairs(db);
    expect(pairs).toHaveLength(1);
    expect([pairs[0]!.older.content, pairs[0]!.newer.content].sort()).toEqual([BATH, BRISTOL]);
  });

  it("never offers a duplicate that will not be written, or a fact of another domain", async () => {
    const one = await conversation();
    await said(one, BATH, MAY);
    await said(await conversation(), BATH, "2026-06-01T09:00:00.000Z");
    await insertSessionFact(db, {
      session_id: one,
      content: "The orders table has one row per order line.",
      domain_hint: "work",
      said_at: "2026-07-01T09:00:00.000Z",
    });
    await said(await conversation(), BRISTOL, SEPTEMBER);
    const { provider, calls } = homeMoves();

    await consolidate(db, provider);

    expect(calls.find((c) => c.content === BRISTOL)!.shown).toEqual([BATH]);
    const { facts } = await shape(db);
    expect(facts.filter((f) => f.content === BATH)).toHaveLength(1);
  });

  it("the no-model provider retires a negated restatement of the same run", async () => {
    const one = await conversation();
    await insertSessionFact(db, {
      session_id: one,
      content: "I prefer dark roast coffee every morning",
      domain_hint: "preferences",
      said_at: MAY,
    });
    await insertSessionFact(db, {
      session_id: one,
      content: "I no longer prefer dark roast coffee every morning",
      domain_hint: "preferences",
      said_at: SEPTEMBER,
    });

    const result = await consolidate(db, createHeuristicProvider());

    expect(result.supersessions).toBe(1);
    const { facts } = await shape(db);
    expect(facts.find((f) => f.content === "I prefer dark roast coffee every morning")).toMatchObject({
      status: "superseded",
      replaced_by: "I no longer prefer dark roast coffee every morning",
    });
  });
});
