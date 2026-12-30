/**
 * The user's answer to a checked fact is a label, and it acts: confirmed is
 * strong evidence, denied retires the fact (kept, never returned), unsure
 * changes nothing. Corrections and changes are told apart on supersession,
 * and an unsettled supersession is an open conflict: it floors how both
 * facts are used and never changes a score.
 *
 * Synthetic fixtures only — Alex / Acme / Robin. Runs on SQLite and PGlite.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact, linkFactSource } = await import("../../src/db/session-facts.js");
const { insertFact, getFact } = await import("../../src/db/facts.js");
const { createSource } = await import("../../src/db/sources.js");
const { insertFactRelation, lastHeardByFactId } = await import("../../src/db/fact-relations.js");
const {
  recordFactCheck,
  checkCounts,
  conditionsFor,
  withCondition,
  FactNotCheckableError,
  FactCheckInputError,
  CONDITION_MAX_CHARS,
} = await import("../../src/db/fact-checks.js");
const { getStats } = await import("../../src/db/stats.js");
const { openConflictsFor, openConflictPairs, briefingConflictPairs, currentHeadOf } = await import(
  "../../src/db/open-conflicts.js"
);
const { buildBriefing } = await import("../../src/tools/resources.js");
const { BRIEFING_CONFLICT_LEGEND, CONFLICT_WITH_RULE, APPLIES_WHEN_RULE } = await import(
  "../../src/tools/assert-rule.js"
);
const { pragmaWrite } = await import("../../src/db/connection.js");
const { supersedeFact } = await import("../../src/db/facts.js");
const { linkFactEntity, createEntity } = await import("../../src/db/entities.js");
const query = await import("../../src/cli/query.js");
const formatStats = (s: Parameters<typeof query.formatStats>[0]) =>
  query.formatStats(s, "C:/dev/app/.facthouse");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { hybridSearch } = await import("../../src/search/index.js");
const { getTopicContext } = await import("../../src/search/entity.js");
const { loadGraphPayload } = await import("../../src/cli/inspect-payload.js");
const { evidenceScore, assertAs, recomputeConfidence, ROUTE_PRIOR, DENIED_REPEAT_CAP, HEDGE_AT } =
  await import("../../src/intelligence/credence.js");
const { CHECK_FACT_DESCRIPTION, checkFactPayload } = await import(
  "../../src/tools/fact-manager.js"
);
const { buildProfile } = await import("../../src/tools/resources.js");
const { SUPERSESSION_BASES, PROVIDER_SUPERSESSION_BASES, isReplacementBasis } = await import(
  "../../src/types/data.js"
);
const { SUPERSESSION_CONTEXT_INSTRUCTION } = await import("../../src/intelligence/supersession.js");
const { openPgliteDatabase } = await import("../helpers/pglite-store.js");

const integrateOnly = { copy: false, extract: false, integrate: true } as const;

describe("supersession bases", () => {
  it("asks providers for correction or change, and keeps update for cause unknown", () => {
    expect(PROVIDER_SUPERSESSION_BASES).toContain("correction");
    expect(PROVIDER_SUPERSESSION_BASES).toContain("change");
    expect(PROVIDER_SUPERSESSION_BASES).not.toContain("update");
    expect(SUPERSESSION_BASES).toContain("update");
    for (const b of ["update", "correction", "change"] as const) expect(isReplacementBasis(b)).toBe(true);
    for (const b of ["coexists", "uncertain"] as const) expect(isReplacementBasis(b)).toBe(false);
  });

  it("tells the judge a dated event is history, replaced by no later event", () => {
    expect(SUPERSESSION_CONTEXT_INSTRUCTION).toMatch(
      /A dated event \([^)]*\) stays true as history: a later event of the same kind does not replace it\./,
    );
    expect(SUPERSESSION_CONTEXT_INSTRUCTION).toMatch(
      /A later event may replace a current state \([^)]*\), never the earlier dated event itself\./,
    );
    // The existing guidance on states is still there.
    expect(SUPERSESSION_CONTEXT_INSTRUCTION).toMatch(/a state that cannot hold twice/);
  });

  it("tells the client when to report a check and what a denial does", () => {
    expect(CHECK_FACT_DESCRIPTION).toMatch(/assert_as ask/);
    expect(CHECK_FACT_DESCRIPTION).toMatch(/denied means the user says it was never right/);
    // A change is not a denial: it goes through capture_fact and supersession.
    expect(CHECK_FACT_DESCRIPTION).toMatch(/has changed[^.]*is not denied/);
    expect(CHECK_FACT_DESCRIPTION).toMatch(/capture_fact/);
  });
});

function suite(name: string, open: () => Promise<Db>) {
  describe(name, () => {
    let db: Db;
    beforeEach(async () => {
      db = await open();
    }, 60_000);
    afterEach(async () => {
      if (db) await closeDatabase(db);
    });

    async function relayedFact(content: string): Promise<string> {
      const f = await insertFact(db, { content, domain: "work", source_type: "conversation" });
      await recomputeConfidence(db, [f.id]);
      return f.id;
    }

    it("makes a confirmed fact firm, once", async () => {
      const id = await relayedFact("Acme's data team uses dbt");
      expect(assertAs((await getFact(db, id))!.confidence)).toBe("hedge");
      const first = await recordFactCheck(db, { factId: id, answer: "confirmed" });
      expect(first.retired).toBe(false);
      expect(first.fact.confidence).toBeCloseTo(
        evidenceScore({ route: "relayed", given: null, evidence: new Set(["user_confirmed"]) }),
      );
      expect(assertAs(first.fact.confidence)).toBe("state");
      const second = await recordFactCheck(db, { factId: id, answer: "confirmed" });
      expect(second.fact.confidence).toBe(first.fact.confidence);
    });

    it("retires a denied fact: kept, no longer returned, counted", async () => {
      const id = await relayedFact("Acme's data team uses Looker");
      expect((await hybridSearch(db, "Looker")).results).toHaveLength(1);
      const result = await recordFactCheck(db, { factId: id, answer: "denied" });
      expect(result.retired).toBe(true);
      const row = await getFact(db, id);
      expect(row).toBeTruthy();
      expect(row!.status).toBe("rejected");
      // Retracted, not ended: a denial says it was never true.
      expect(row!.valid_until).toBeNull();
      expect((await hybridSearch(db, "Looker")).results).toHaveLength(0);
      await expect(recordFactCheck(db, { factId: id, answer: "confirmed" })).rejects.toBeInstanceOf(
        FactNotCheckableError,
      );
      const stats = await getStats(db);
      expect(stats.facts.rejected).toBe(1);
      expect(stats.checks).toEqual({ confirmed: 0, denied: 1, corrections: 0 });
      const text = formatStats(stats);
      expect(text).toContain("1 rejected by you");
      expect(text).toContain("Checked         0 confirmed, 1 denied by you");
      expect(text).not.toContain("Corrected");
    });

    it("settles a fact the client hedged once the user confirms it", async () => {
      const session = await createSession(db, { source_tool: "test", project: null });
      const sf = await insertSessionFact(db, {
        session_id: session.id,
        content: "Acme's office moved to Leeds",
        source_origin: "explicit",
        confidence: 0.3,
      });
      const source = await createSource(db, {
        type: "session-fact",
        metadata: { session_fact_id: sf!.id, session_id: session.id },
      });
      const fact = await insertFact(db, {
        content: "Acme's office moved to Leeds",
        domain: "work",
        source_type: "conversation",
        source_id: source.id,
        session_id: session.id,
      });
      await recomputeConfidence(db, [fact.id]);
      expect(assertAs((await getFact(db, fact.id))!.confidence)).toBe("ask");
      const result = await recordFactCheck(db, { factId: fact.id, answer: "confirmed" });
      // The user's word outranks the client's guess: never asked again.
      expect(assertAs(result.fact.confidence)).toBe("state");
    });

    it("counts one answer per fact even when two land at the same instant", async () => {
      const id = await relayedFact("Acme's standup is at nine");
      const at = "2026-11-30T12:00:00.000Z";
      await db
        .prepare(`INSERT INTO fact_checks (id, fact_id, answer, session_id, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run("a-check", id, "confirmed", null, at);
      await db
        .prepare(`INSERT INTO fact_checks (id, fact_id, answer, session_id, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run("b-check", id, "unsure", null, at);
      const counts = await checkCounts(db);
      expect(counts.confirmed + counts.denied).toBe(0);
    });

    it("changes nothing for unsure, and refuses an unknown fact", async () => {
      const id = await relayedFact("Acme ships on Thursdays");
      const before = (await getFact(db, id))!.confidence;
      const result = await recordFactCheck(db, { factId: id, answer: "unsure" });
      expect(result.fact.confidence).toBe(before);
      expect(result.fact.status).toBe("active");
      await expect(recordFactCheck(db, { factId: "nope", answer: "confirmed" })).rejects.toThrow(
        "No fact with id 'nope'.",
      );
    });

    /** Two current facts joined by an unsettled supersession. */
    async function conflictBetween(older: string, newer: string, at?: string): Promise<void> {
      const session = await createSession(db, { source_tool: "test", project: null });
      const candidate = await insertSessionFact(db, {
        session_id: session.id,
        content: `candidate ${older} ${newer}`,
      });
      const row = await insertFactRelation(db, {
        consolidationId: "run-1",
        factId: newer,
        relatedFactId: older,
        sessionFactId: candidate!.id,
        kind: "kept_alongside",
        contextVerdict: "not_comparable",
        factProject: null,
        candidateProject: null,
        basis: "uncertain",
        reason: "could not tell",
        decidedBy: null,
      });
      if (at) await db.prepare(`UPDATE fact_relations SET created_at = ? WHERE id = ?`).run(at, row.id);
    }
    /** A fact stored at a score in the "state" band, as the user's own statement is. */
    async function firmFact(content: string): Promise<string> {
      const f = await insertFact(db, { content, domain: "profile", source_type: "conversation" });
      await db.prepare(`UPDATE facts SET confidence = 0.85 WHERE id = ?`).run(f.id);
      return f.id;
    }

    it("an open conflict changes no score and floors both sides to hedge", async () => {
      const a = await firmFact("The user lives in Bath");
      const b = await firmFact("The user lives in Bristol");
      expect(assertAs(0.85)).toBe("state");
      await conflictBetween(a, b);
      await recomputeConfidence(db, [a, b]);
      // Recomputed from evidence alone: the conflict is not evidence.
      expect((await getFact(db, a))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
      await db.prepare(`UPDATE facts SET confidence = 0.85`).run();

      const found = await hybridSearch(db, "lives");
      expect(found.results).toHaveLength(2);
      for (const r of found.results) {
        expect(r.fact.confidence).toBeCloseTo(0.85);
        expect(r.assert_as).toBe("hedge");
        expect(r.conflict_with).toHaveLength(1);
      }
      const byId = new Map(found.results.map((r) => [r.fact.id, r]));
      expect(byId.get(a)!.conflict_with![0]!.fact_id).toBe(b);
      expect(byId.get(a)!.conflict_with![0]!.content).toBe("The user lives in Bristol");
      expect(byId.get(b)!.conflict_with![0]!.fact_id).toBe(a);
      expect(byId.get(b)!.conflict_with![0]!.recorded_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it("a confirmed side is no longer floored but still names the other", async () => {
      const a = await firmFact("The user lives in Bath");
      const b = await firmFact("The user lives in Bristol");
      await conflictBetween(a, b);
      await recordFactCheck(db, { factId: a, answer: "confirmed" });
      const open = await openConflictsFor(db, [a, b]);
      expect(open.get(a)).toMatchObject({ floor: false });
      expect(open.get(a)!.with[0]!.fact_id).toBe(b);
      expect(open.get(b)).toMatchObject({ floor: true });
      const found = new Map((await hybridSearch(db, "lives")).results.map((r) => [r.fact.id, r]));
      expect(found.get(a)!.assert_as).toBe("state");
      expect(found.get(b)!.assert_as).toBe("hedge");
    });

    it("closes when the user confirms both, denies one, or one is replaced", async () => {
      const a = await firmFact("The user lives in Bath");
      const b = await firmFact("The user lives in Bristol");
      await conflictBetween(a, b);
      expect(await openConflictPairs(db)).toHaveLength(1);
      await recordFactCheck(db, { factId: a, answer: "confirmed" });
      expect(await openConflictPairs(db)).toHaveLength(1);
      await recordFactCheck(db, { factId: b, answer: "confirmed" });
      expect(await openConflictPairs(db)).toHaveLength(0);
      expect((await openConflictsFor(db, [a, b])).size).toBe(0);
      for (const r of (await hybridSearch(db, "lives")).results) {
        expect(r.conflict_with).toBeUndefined();
      }

      const c = await firmFact("Robin works from Leeds");
      const d = await firmFact("Robin works from York");
      await conflictBetween(c, d);
      expect(await openConflictPairs(db)).toHaveLength(1);
      await recordFactCheck(db, { factId: d, answer: "denied" });
      expect(await openConflictPairs(db)).toHaveLength(0);
      const left = (await hybridSearch(db, "Leeds")).results[0]!;
      expect(left.assert_as).toBe("state");
      expect(left.conflict_with).toBeUndefined();

      const e = await firmFact("Robin's team sits on floor two");
      const f = await firmFact("Robin's team sits on floor three");
      await conflictBetween(e, f);
      expect(await openConflictPairs(db)).toHaveLength(1);
      const g = await supersedeFact(db, f, {
        content: "Robin's team moved to floor four",
        domain: "profile",
        source_type: "conversation",
      });
      expect(await openConflictPairs(db)).toHaveLength(0);
      expect(await currentHeadOf(db, f)).toBe(g.id);
      expect(await currentHeadOf(db, e)).toBe(e);
      expect(await currentHeadOf(db, "nope")).toBeNull();
    });

    it("the result of a check says what is still open", async () => {
      const a = await firmFact("The user lives in Bath");
      const b = await firmFact("The user lives in Bristol");
      await conflictBetween(a, b);
      // One side answered: it is firm, and the result names the side still open.
      const first = await checkFactPayload(
        db,
        await recordFactCheck(db, { factId: a, answer: "confirmed" }),
      );
      expect(first.assert_as).toBe("state");
      expect((first.conflict_with as Array<{ fact_id: string }>)[0]!.fact_id).toBe(b);
      // An unsure answer leaves the side flagged and floored.
      const unsure = await checkFactPayload(
        db,
        await recordFactCheck(db, { factId: b, answer: "unsure" }),
      );
      expect(unsure.assert_as).toBe("hedge");
      expect(unsure.conflict_with).toHaveLength(1);
      // Both answered: nothing is left open.
      const second = await checkFactPayload(
        db,
        await recordFactCheck(db, { factId: b, answer: "confirmed" }),
      );
      expect(second.conflict_with).toBeUndefined();
      // A denied fact is retired: its result carries no conflict.
      const c = await firmFact("Robin works from Leeds");
      const d = await firmFact("Robin works from York");
      await conflictBetween(c, d);
      const denied = await checkFactPayload(
        db,
        await recordFactCheck(db, { factId: d, answer: "denied" }),
      );
      expect(denied.status).toBe("rejected");
      expect(denied.conflict_with).toBeUndefined();
      // The result is tool output: it names no CLI command.
      expect(JSON.stringify([first, unsure, second, denied])).not.toMatch(/facthouse \w/);

      expect(CHECK_FACT_DESCRIPTION).toMatch(/conflict_with/);
      expect(CONFLICT_WITH_RULE).toMatch(/Do not raise it unprompted/);
      expect(CONFLICT_WITH_RULE).toMatch(/a side the user has not confirmed is at most hedge/);
      expect(CONFLICT_WITH_RULE).toMatch(/recorded_on \(the day the store recorded it/);
    });

    it("the later of two answers counts, even in the same millisecond", async () => {
      const id = await relayedFact("Acme ships on Thursdays");
      for (let i = 0; i < 40; i += 1) {
        await recordFactCheck(db, { factId: id, answer: "unsure" });
        const result = await recordFactCheck(db, { factId: id, answer: "confirmed" });
        expect(assertAs(result.fact.confidence)).toBe("state");
        const back = await recordFactCheck(db, { factId: id, answer: "unsure" });
        expect(back.fact.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
      }
      const stamps = (await db
        .prepare(`SELECT created_at FROM fact_checks WHERE fact_id = ? ORDER BY created_at`)
        .all(id)) as Array<{ created_at: string }>;
      expect(new Set(stamps.map((r) => String(r.created_at))).size).toBe(120);
    });

    it("says where each side was recorded and who said it", async () => {
      const session = await createSession(db, { source_tool: "test", project: "C:/dev/payroll" });
      const sf = await insertSessionFact(db, {
        session_id: session.id,
        content: "The user lives in Bath",
        speaker_role: "user",
        speaker: "Alex",
      });
      const source = await createSource(db, {
        type: "session-fact",
        metadata: { session_fact_id: sf!.id },
      });
      const bath = await insertFact(db, {
        content: "The user lives in Bath",
        domain: "profile",
        source_type: "conversation",
        session_id: session.id,
        source_id: source.id,
      });
      const bristol = await firmFact("The user lives in Bristol");
      await conflictBetween(bath.id, bristol);
      const other = (await openConflictsFor(db, [bristol])).get(bristol)!.with[0]!;
      expect(other.fact_id).toBe(bath.id);
      expect(other.said_by).toBe("Alex");
      expect(other.recorded_in).toBe("c-dev-payroll");
      const mine = (await openConflictsFor(db, [bath.id])).get(bath.id)!.with[0]!;
      expect(mine.said_by).toBeNull();
      expect(mine.recorded_in).toBeNull();
    });

    it("leaves today's conflicts out of a read of a past instant", async () => {
      const a = await firmFact("The user lives in Bath");
      const b = await firmFact("The user lives in Bristol");
      await conflictBetween(a, b);
      const now = await hybridSearch(db, "lives");
      expect(now.results[0]!.conflict_with).toHaveLength(1);
      const past = await hybridSearch(db, "lives", {
        asOfSystemTime: new Date(Date.now() + 60_000).toISOString(),
      });
      expect(past.results).toHaveLength(2);
      for (const r of past.results) expect(r.conflict_with).toBeUndefined();
    });

    it("floors a conflicted fact in the key-facts profile and in topic context", async () => {
      const a = await firmFact("Robin works from Leeds");
      const b = await firmFact("Robin works from York");
      const robin = await createEntity(db, { type: "person", name: "Robin" });
      const acme = await createEntity(db, { type: "organisation", name: "Acme" });
      await linkFactEntity(db, a, robin.id, "about");
      await linkFactEntity(db, b, robin.id, "about");
      expect(await buildProfile(db)).not.toMatch(/\(hedge; id /);
      await conflictBetween(a, b);
      const profile = await buildProfile(db);
      expect(profile).toContain(`Robin works from Leeds (hedge; id ${a})`);
      expect(profile).toContain(`Robin works from York (hedge; id ${b})`);

      // Reached through a connected entity, the flag still travels.
      const { upsertEntityEdge } = await import("../../src/db/entities.js");
      await upsertEntityEdge(db, acme.id, robin.id, "employs");
      const anchor = await firmFact("Acme is based in Leeds city centre");
      await linkFactEntity(db, anchor, acme.id, "about");
      const context = await getTopicContext(db, "Acme");
      const connected = context.connected.flatMap((c) => c.facts);
      const viaEdge = connected.find((f) => f.id === a);
      expect(viaEdge).toBeDefined();
      expect(viaEdge!.assert_as).toBe("hedge");
      expect(viaEdge!.conflict_with![0]!.fact_id).toBe(b);
    });

    it("a denied repeat the provider says coexists is not an open conflict", async () => {
      const denied = await relayedFact("Alex lives in Paris");
      await recordFactCheck(db, { factId: denied, answer: "denied" });
      const london = await relayedFact("Alex lives in London");
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertSessionFact(db, {
        session_id: session.id,
        content: "Alex lives in Paris",
        source_origin: "explicit",
      });
      const base = createHeuristicProvider(PERSONAL_VOCABULARY);
      const provider = {
        ...base,
        detectSupersession: async () => ({
          existingFactId: london,
          reason: "two homes",
          basis: "coexists" as const,
          source_quality: "heuristic" as const,
        }),
      };
      await consolidate(db, provider, undefined, null, integrateOnly);
      const repeat = (await db
        .prepare(`SELECT id FROM facts WHERE status = 'active' AND content = 'Alex lives in Paris'`)
        .get()) as { id: string };
      expect(repeat).toBeDefined();
      // The repeat still asks (its wording was denied); London is untouched.
      expect(await openConflictPairs(db)).toHaveLength(0);
      expect((await openConflictsFor(db, [london])).size).toBe(0);
    });

    it("shows what separates the two sides, with counts, as hints", async () => {
      const tax = await createSession(db, { source_tool: "test", project: null });
      const home = await createSession(db, { source_tool: "test", project: null });
      const mk = async (content: string, session: string) => {
        const f = await insertFact(db, {
          content,
          domain: "profile",
          source_type: "conversation",
          session_id: session,
        });
        return f.id;
      };
      const bath = await mk("The user lives in Bath", tax.id);
      const bristol = await mk("The user lives in Bristol", home.id);
      const accountant = await createEntity(db, { type: "person", name: "Sam the accountant" });
      const gym = await createEntity(db, { type: "organisation", name: "Harbour Gym" });
      const user = await createEntity(db, { type: "person", name: "Alex" });
      const invoice = await mk("Sam the accountant filed the return", tax.id);
      const invoice2 = await mk("Sam the accountant asked for receipts", tax.id);
      const membership = await mk("Alex joined Harbour Gym", home.id);
      await linkFactEntity(db, invoice, accountant.id, "mentions");
      await linkFactEntity(db, invoice2, accountant.id, "mentions");
      await linkFactEntity(db, membership, gym.id, "mentions");
      // Mentioned on both sides: separates nothing, so it is left out.
      await linkFactEntity(db, bath, user.id, "about");
      await linkFactEntity(db, bristol, user.id, "about");
      await conflictBetween(bath, bristol);

      const open = await openConflictsFor(db, [bath, bristol]);
      expect(open.get(bristol)!.with[0]!.seen_with).toEqual([
        { name: "Sam the accountant", facts: 2 },
      ]);
      expect(open.get(bath)!.with[0]!.seen_with).toEqual([{ name: "Harbour Gym", facts: 1 }]);

      // Same conversation on both sides: nothing separates them.
      const x = await mk("Robin leads the payments team", tax.id);
      const y = await mk("Robin leads the platform team", tax.id);
      await conflictBetween(x, y);
      expect((await openConflictsFor(db, [x])).get(x)!.with[0]!.seen_with).toEqual([]);
    });

    it("lists at most two conflicts in the briefing, oldest first, with one legend", async () => {
      const pairs: Array<[string, string]> = [];
      for (const [i, city] of ["Bath", "Leeds", "York"].entries()) {
        const a = await firmFact(`The user's office ${i} is in ${city}`);
        const b = await firmFact(`The user's office ${i} is in ${city} North`);
        await conflictBetween(a, b, `2026-01-0${3 - i}T00:00:00.000Z`);
        pairs.push([a, b]);
      }
      const md = await buildBriefing(db);
      const section = md.split("## Open threads\n\n")[1]!.split("\n\n")[0]!;
      const lines = section.split("\n");
      // Oldest first: York (01-01), then Leeds (01-02); Bath waits.
      expect(lines[0]).toContain("York");
      expect(lines[0]).toContain(`(id ${pairs[2]![0]})`);
      expect(lines[0]).toContain(`(id ${pairs[2]![1]})`);
      expect(lines[0]).toMatch(/" \(id [^)]+\) vs "/);
      expect(lines[1]).toContain("Leeds");
      // The legend sits with the lines it explains, before the overflow count.
      expect(lines[2]).toBe(BRIEFING_CONFLICT_LEGEND);
      expect(lines[3]).toBe("- +1 more open thread");
      expect(md.split(BRIEFING_CONFLICT_LEGEND)).toHaveLength(2);
      expect(BRIEFING_CONFLICT_LEGEND).toMatch(/Do not open with it/);
      for (const l of lines.slice(0, 2)) expect(l.length).toBeLessThanOrEqual(280);
      // Both sides of a listed conflict are marked hedge wherever they appear.
      expect(md).toMatch(/office 2 is in York \(hedge; id /);
    });

    it("drops a pair from the briefing after unsure until something new is recorded", async () => {
      const a = await firmFact("The user lives in Bath");
      const b = await firmFact("The user lives in Bristol");
      await conflictBetween(a, b, "2026-01-01T00:00:00.000Z");
      expect(await briefingConflictPairs(db)).toHaveLength(1);
      await recordFactCheck(db, { factId: a, answer: "unsure" });
      expect(await briefingConflictPairs(db)).toHaveLength(0);
      expect(await buildBriefing(db)).not.toContain(BRIEFING_CONFLICT_LEGEND);
      // Still open, and still flagged wherever the facts are read.
      expect(await openConflictPairs(db)).toHaveLength(1);
      expect((await openConflictsFor(db, [a])).get(a)!.floor).toBe(true);
      // A later run records something new about the OTHER side: listed again.
      const c = await firmFact("The user lives in Bristol, near the harbour");
      await conflictBetween(b, c, "2099-01-01T00:00:00.000Z");
      const again = await briefingConflictPairs(db);
      expect(again.map((p) => [p.older.id, p.newer.id].sort())).toContainEqual([a, b].sort());
    });

    it("lists the pair again when something new is recorded about the unsure side", async () => {
      const a = await firmFact("The user lives in Bath");
      const b = await firmFact("The user lives in Bristol");
      await conflictBetween(a, b, "2026-01-01T00:00:00.000Z");
      await recordFactCheck(db, { factId: a, answer: "unsure" });
      expect(await briefingConflictPairs(db)).toHaveLength(0);
      const c = await firmFact("The user lives in Bath, near the station");
      await conflictBetween(a, c, "2099-01-01T00:00:00.000Z");
      const again = await briefingConflictPairs(db);
      expect(again.map((p) => [p.older.id, p.newer.id].sort())).toContainEqual([a, b].sort());
    });

    /** A capture repeating `factId`, as integrate records it (recency only). */
    async function restatedOn(factId: string, at: string): Promise<void> {
      const session = await createSession(db, { source_tool: "test", project: null });
      const sf = await insertSessionFact(db, { session_id: session.id, content: `repeat ${factId} ${at}` });
      const row = await insertFactRelation(db, {
        consolidationId: "run-2",
        factId,
        relatedFactId: null,
        sessionFactId: sf!.id,
        kind: "restated",
        contextVerdict: "not_comparable",
        factProject: null,
        candidateProject: null,
        basis: null,
        reason: "capture_repeat",
        decidedBy: null,
      });
      await db.prepare(`UPDATE fact_relations SET created_at = ? WHERE id = ?`).run(at, row.id);
    }

    it("a capture repeating the unsure side does not list the pair again", async () => {
      const a = await firmFact("The user lives in Leeds");
      const b = await firmFact("The user lives in York");
      await conflictBetween(a, b, "2026-01-01T00:00:00.000Z");
      await recordFactCheck(db, { factId: a, answer: "unsure" });
      expect(await briefingConflictPairs(db)).toHaveLength(0);
      await restatedOn(a, "2099-01-01T00:00:00.000Z");
      await restatedOn(b, "2099-01-01T00:00:00.000Z");
      expect(await briefingConflictPairs(db)).toHaveLength(0);
    });

    it("repeated captures leave a search hit's relations as they were", async () => {
      const a = await firmFact("The user lives in Leeds");
      const before = (await hybridSearch(db, "Leeds")).results.find((r) => r.fact.id === a);
      expect(before).toBeDefined();
      for (let i = 0; i < 40; i += 1) await restatedOn(a, `2026-02-01T00:00:${String(i).padStart(2, "0")}.000Z`);
      const after = (await hybridSearch(db, "Leeds")).results.find((r) => r.fact.id === a);
      expect(after).toBeDefined();
      expect(after!.relations).toEqual(before!.relations);
      expect(JSON.stringify(after)).not.toContain("restated");
    });

    it("repeated captures are left out of inspect's relations and a topic's decisions", async () => {
      const a = await firmFact("Robin works at Acme");
      const b = await firmFact("Robin works at Acme on Mondays");
      await conflictBetween(a, b);
      const acme = await createEntity(db, { type: "organisation", name: "Acme" });
      await linkFactEntity(db, a, acme.id, "about");
      await linkFactEntity(db, b, acme.id, "about");
      for (let i = 0; i < 3; i += 1) await restatedOn(a, `2026-02-01T00:00:0${i}.000Z`);
      const graph = await loadGraphPayload(db, { cap: 100, all: true });
      expect(graph.fact_relations.map((r) => r.kind)).toEqual(["kept_alongside"]);
      const topic = await getTopicContext(db, "Acme");
      expect(JSON.stringify(topic)).not.toContain("restated");
      expect(JSON.stringify(topic)).toContain("kept_alongside");
    });

    it("never shows a conflict line without its legend, at any budget", async () => {
      const a = await firmFact("The user lives in Bath and commutes to the Acme office by train");
      const b = await firmFact("The user lives in Bristol and commutes to the Acme office by bike");
      await conflictBetween(a, b, "2026-01-01T00:00:00.000Z");
      // A second conflict: a later line must not take the legend's room.
      const c = await firmFact("Robin works from the Leeds office on most weekdays of the month");
      const d = await firmFact("Robin works from the York office on most weekdays of the month");
      await conflictBetween(c, d, "2026-01-02T00:00:00.000Z");
      let withConflict = 0;
      let without = 0;
      for (let tokens = 100; tokens <= 700; tokens += 10) {
        const md = await buildBriefing(db, tokens);
        const shown = md.includes('" (id ') && md.includes(") vs ");
        if (shown) {
          withConflict += 1;
          expect(md).toContain(BRIEFING_CONFLICT_LEGEND);
        } else {
          without += 1;
          expect(md).not.toContain(BRIEFING_CONFLICT_LEGEND);
        }
      }
      // The sweep covers both sides of the boundary, or it proves nothing.
      expect(withConflict).toBeGreaterThan(0);
      expect(without).toBeGreaterThan(0);
    });

    it("flags both sides when a named subject is looked up", async () => {
      const a = await firmFact("Robin works from Leeds");
      const b = await firmFact("Robin works from York");
      const robin = await createEntity(db, { type: "person", name: "Robin" });
      await linkFactEntity(db, a, robin.id, "about");
      await linkFactEntity(db, b, robin.id, "about");
      await conflictBetween(a, b);
      const { lookupNamedSubject } = await import("../../src/search/entity.js");
      const found = await lookupNamedSubject(db, "Robin");
      const byId = new Map(found.facts.map((f) => [f.id, f]));
      expect(byId.get(a)!.assert_as).toBe("hedge");
      expect(byId.get(a)!.conflict_with![0]!.fact_id).toBe(b);
      expect(byId.get(b)!.conflict_with![0]!.fact_id).toBe(a);
    });

    describe("recency follows when the store last heard a fact", () => {
      const DAY = 24 * 60 * 60 * 1000;
      const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
      async function recorded(content: string, daysAgo: number, validFrom?: string): Promise<string> {
        const id = await firmFact(content);
        await db
          .prepare(`UPDATE facts SET created_at = ?, valid_from = ? WHERE id = ?`)
          .run(ago(daysAgo), validFrom ?? null, id);
        return id;
      }
      async function saidAgain(
        factId: string,
        at: string,
        by?: "user" | "assistant" | "tool",
      ): Promise<void> {
        const session = await createSession(db, { source_tool: "test", project: null });
        const candidate = await insertSessionFact(db, {
          session_id: session.id,
          content: `again ${factId} ${at} ${by ?? ""}`,
          ...(by ? { speaker_role: by } : {}),
        });
        const row = await insertFactRelation(db, {
          consolidationId: "run-1",
          factId,
          relatedFactId: null,
          sessionFactId: candidate!.id,
          kind: "corroborated_by",
          contextVerdict: "different",
          factProject: null,
          candidateProject: null,
          basis: null,
          reason: "said again",
          decidedBy: null,
        });
        await db.prepare(`UPDATE fact_relations SET created_at = ? WHERE id = ?`).run(at, row.id);
      }
      const order = async (query: string) =>
        (await hybridSearch(db, query)).results.map((r) => r.fact.id);

      it("a long-standing truth learned today is as fresh as anything learned today", async () => {
        // With the clock on valid_from the fresh fact loses in either keyword
        // order: it gets no boost, and the 60-day-old one still gets a little.
        const born = await recorded("Alex was born in Leeds in 1980", 0, "1980-05-03T00:00:00.000Z");
        const older = await recorded("Alex was seen in Leeds", 60);
        expect((await order("Leeds"))[0]).toBe(born);
        const since = await recorded("Robin has worked at Acme since 2019", 0, "2019-01-01T00:00:00.000Z");
        const stale = await recorded("Robin has visited Acme", 60);
        expect((await order("Acme"))[0]).toBe(since);
        expect([older, stale]).toHaveLength(2);
      });

      it("a fact said again recently outranks one not heard since, whichever was stored first", async () => {
        const a1 = await recorded("Alex cycles to the office in York", 90);
        const a2 = await recorded("Alex drives to the office in York", 90);
        await saidAgain(a1, ago(0));
        expect((await order("York"))[0]).toBe(a1);
        const b1 = await recorded("Robin cycles to the depot in Hull", 90);
        const b2 = await recorded("Robin drives to the depot in Hull", 90);
        await saidAgain(b2, ago(0));
        expect((await order("Hull"))[0]).toBe(b2);
        expect([a2, b1]).toHaveLength(2);
      });

      it("a fact the user confirmed recently outranks one not heard since", async () => {
        const c1 = await recorded("Alex keeps a boat in Poole", 90);
        const c2 = await recorded("Alex keeps a bike in Poole", 90);
        await recordFactCheck(db, { factId: c2, answer: "confirmed" });
        expect((await order("Poole"))[0]).toBe(c2);
        const d1 = await recorded("Robin keeps a boat in Deal", 90);
        const d2 = await recorded("Robin keeps a bike in Deal", 90);
        await recordFactCheck(db, { factId: d1, answer: "confirmed" });
        expect((await order("Deal"))[0]).toBe(d1);
        expect([c1, d2]).toHaveLength(2);
      });

      it("reports the latest of saying again and confirming, and nothing for a fact heard once", async () => {
        const once = await recorded("Alex owns a kayak", 30);
        const twice = await recorded("Alex owns a canoe", 30);
        await saidAgain(twice, ago(20));
        await saidAgain(twice, ago(10));
        // Being held alongside a conflicting fact is not hearing it again.
        const rival = await recorded("Alex owns a punt", 30);
        await conflictBetween(rival, once);
        const heard = await lastHeardByFactId(db, [once, twice]);
        expect(heard.has(once)).toBe(false);
        expect(new Date(heard.get(twice)!).getTime()).toBeLessThan(Date.now() - 9 * DAY);
        expect(new Date(heard.get(twice)!).getTime()).toBeGreaterThan(Date.now() - 11 * DAY);

        const checked = await recordFactCheck(db, { factId: twice, answer: "confirmed" });
        expect(checked.retired).toBe(false);
        const after = await lastHeardByFactId(db, [once, twice]);
        expect(new Date(after.get(twice)!).getTime()).toBeGreaterThan(Date.now() - DAY);
        // A denial or an "unsure" is not hearing the fact again.
        await recordFactCheck(db, { factId: once, answer: "unsure" });
        expect((await lastHeardByFactId(db, [once])).has(once)).toBe(false);
      });

      it("the assistant or a tool repeating a fact is not the store hearing it again", async () => {
        const echoed = await recorded("Alex owns a skiff", 90);
        await saidAgain(echoed, ago(0), "assistant");
        await saidAgain(echoed, ago(0), "tool");
        expect((await lastHeardByFactId(db, [echoed])).has(echoed)).toBe(false);
        // The user saying it again does count, and an echo after it changes nothing.
        await saidAgain(echoed, ago(10), "user");
        await saidAgain(echoed, ago(1), "assistant");
        const heard = (await lastHeardByFactId(db, [echoed])).get(echoed)!;
        expect(new Date(heard).getTime()).toBeLessThan(Date.now() - 9 * DAY);
        expect(new Date(heard).getTime()).toBeGreaterThan(Date.now() - 11 * DAY);

        // In ranking: an echoed fact does not overtake one the user repeated.
        const e1 = await recorded("Robin rows a scull in Ely", 90);
        const e2 = await recorded("Robin rows a shell in Ely", 90);
        await saidAgain(e1, ago(0), "assistant");
        await saidAgain(e2, ago(0), "user");
        expect((await order("Ely"))[0]).toBe(e2);
        const f1 = await recorded("Alex rows a scull in Eton", 90);
        const f2 = await recorded("Alex rows a shell in Eton", 90);
        await saidAgain(f1, ago(0), "user");
        await saidAgain(f2, ago(0), "assistant");
        expect((await order("Eton"))[0]).toBe(f1);
      });

      describe("and from when a line was said, where the store knows", () => {
        const saidOn = async (id: string, at: string) =>
          db.prepare(`UPDATE facts SET said_at = ? WHERE id = ?`).run(at, id);
        /** A repeat by the user, processed at one time and said at another. */
        async function repeat(factId: string, processedAt: string, saidAt: string | null) {
          const session = await createSession(db, { source_tool: "test", project: null });
          const candidate = await insertSessionFact(db, {
            session_id: session.id,
            content: `repeat ${factId} ${processedAt} ${saidAt ?? ""}`,
            speaker_role: "user",
            said_at: saidAt,
          });
          const row = await insertFactRelation(db, {
            consolidationId: "run-1",
            factId,
            relatedFactId: null,
            sessionFactId: candidate!.id,
            kind: "corroborated_by",
            contextVerdict: "different",
            factProject: null,
            candidateProject: null,
            basis: null,
            reason: "said again",
            decidedBy: null,
          });
          await db
            .prepare(`UPDATE fact_relations SET created_at = ? WHERE id = ?`)
            .run(processedAt, row.id);
        }
        const near = (iso: string, days: number) =>
          Math.abs(new Date(iso).getTime() - (Date.now() - days * DAY)) < DAY / 2;

        it("of two facts imported today, the one said recently outranks the one said months ago", async () => {
          const g1 = await recorded("Alex rides a tandem in Hove", 0);
          const g2 = await recorded("Alex rides a trike in Hove", 0);
          await saidOn(g1, ago(180));
          await saidOn(g2, ago(1));
          expect((await order("Hove"))[0]).toBe(g2);
          const h1 = await recorded("Robin rides a tandem in Rye", 0);
          const h2 = await recorded("Robin rides a trike in Rye", 0);
          await saidOn(h1, ago(1));
          await saidOn(h2, ago(180));
          expect((await order("Rye"))[0]).toBe(h1);
        });

        it("a fact with no known said time ranks from its record, as before", async () => {
          const k1 = await recorded("Alex paints a fence in Diss", 0);
          const k2 = await recorded("Alex paints a gate in Diss", 0);
          await saidOn(k2, ago(180));
          expect((await getFact(db, k1))!.said_at).toBeNull();
          expect((await order("Diss"))[0]).toBe(k1);
          const m1 = await recorded("Robin paints a fence in Looe", 0);
          const m2 = await recorded("Robin paints a gate in Looe", 0);
          await saidOn(m1, ago(180));
          expect((await order("Looe"))[0]).toBe(m2);
        });

        it("a said time later than the record buys nothing", async () => {
          const n1 = await recorded("Alex mends a clock in Bude", 60);
          const n2 = await recorded("Alex mends a watch in Bude", 20);
          // A transcript written by a machine whose clock ran a year ahead.
          await saidOn(n1, new Date(Date.now() + 365 * DAY).toISOString());
          expect((await order("Bude"))[0]).toBe(n2);
          const p1 = await recorded("Robin mends a clock in Wem", 20);
          const p2 = await recorded("Robin mends a watch in Wem", 60);
          await saidOn(p2, new Date(Date.now() + 365 * DAY).toISOString());
          expect((await order("Wem"))[0]).toBe(p1);
        });

        it("a repeat counts from when it was said, not from when the store processed it", async () => {
          const q = await recorded("Alex owns a punt", 200);
          await repeat(q, ago(0), ago(80));
          expect(near((await lastHeardByFactId(db, [q])).get(q)!, 80)).toBe(true);
          // A repeat with no known said time still counts from its record.
          await repeat(q, ago(40), null);
          expect(near((await lastHeardByFactId(db, [q])).get(q)!, 40)).toBe(true);
          // A later-processed repeat that was said earlier does not pull it back.
          await repeat(q, ago(0), ago(150));
          expect(near((await lastHeardByFactId(db, [q])).get(q)!, 40)).toBe(true);

          // In ranking: both repeats processed today, said at different times.
          const r1 = await recorded("Robin sails a sloop in Fowey", 200);
          const r2 = await recorded("Robin sails a yawl in Fowey", 200);
          await repeat(r1, ago(0), ago(150));
          await repeat(r2, ago(0), ago(2));
          expect((await order("Fowey"))[0]).toBe(r2);
          const s1 = await recorded("Alex sails a sloop in Salcombe", 200);
          const s2 = await recorded("Alex sails a yawl in Salcombe", 200);
          await repeat(s1, ago(0), ago(2));
          await repeat(s2, ago(0), ago(150));
          expect((await order("Salcombe"))[0]).toBe(s1);
        });

        it("a repeat said after it was processed counts from when it was processed", async () => {
          const t = await recorded("Alex owns a coracle", 200);
          await repeat(t, ago(30), new Date(Date.now() + 365 * DAY).toISOString());
          expect(near((await lastHeardByFactId(db, [t])).get(t)!, 30)).toBe(true);
        });

        it("a read of a past instant goes by when the store processed a repeat", async () => {
          const u = await recorded("Alex owns a wherry", 200);
          // Said 90 days ago, processed 5 days ago: not known 10 days ago.
          await repeat(u, ago(5), ago(90));
          expect((await lastHeardByFactId(db, [u], ago(10))).has(u)).toBe(false);
          expect(near((await lastHeardByFactId(db, [u], ago(1))).get(u)!, 90)).toBe(true);
        });

        it("a confirmation today outranks a fact said long ago and imported today", async () => {
          const v1 = await recorded("Robin keeps a kiln in Stroud", 0);
          const v2 = await recorded("Robin keeps a loom in Stroud", 0);
          await saidOn(v1, ago(180));
          await saidOn(v2, ago(180));
          await recordFactCheck(db, { factId: v2, answer: "confirmed" });
          expect((await order("Stroud"))[0]).toBe(v2);
          const w1 = await recorded("Alex keeps a kiln in Tring", 0);
          const w2 = await recorded("Alex keeps a loom in Tring", 0);
          await saidOn(w1, ago(180));
          await saidOn(w2, ago(180));
          await recordFactCheck(db, { factId: w1, answer: "confirmed" });
          expect((await order("Tring"))[0]).toBe(w1);
        });
      });

      it("a read of a past instant ignores what was heard after it", async () => {
        const f = await recorded("Alex owns a dinghy", 30);
        await saidAgain(f, ago(20));
        await saidAgain(f, ago(5));
        const then = await lastHeardByFactId(db, [f], ago(10));
        expect(new Date(then.get(f)!).getTime()).toBeLessThan(Date.now() - 19 * DAY);
        expect((await lastHeardByFactId(db, [f], ago(25))).has(f)).toBe(false);
      });
    });

    describe("a fact that holds only in a stated situation", () => {
      const TAX = "for tax purposes";
      async function bathAndBristol(): Promise<{ bath: string; bristol: string }> {
        const bath = await firmFact("The user lives in Bath");
        const bristol = await firmFact("The user lives in Bristol");
        await conflictBetween(bath, bristol);
        return { bath, bristol };
      }
      async function answers(): Promise<number> {
        const row = (await db.prepare(`SELECT COUNT(*) AS n FROM fact_checks`).get()) as {
          n: number | string;
        };
        return Number(row.n);
      }

      it("keeps the fact as it is, shows the condition on every read, and settles the pair", async () => {
        const { bath, bristol } = await bathAndBristol();
        const before = (await getFact(db, bristol))!.confidence;
        const result = await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
        expect(result.answer).toBe("conditional");
        expect(result.applies_when).toBe(TAX);
        expect(result.retired).toBe(false);

        // The stored fact is untouched: no new fact, nothing replaced.
        const row = (await getFact(db, bath))!;
        expect(row.content).toBe("The user lives in Bath");
        expect(row.status).toBe("active");
        const total = (await db.prepare(`SELECT COUNT(*) AS n FROM facts`).get()) as { n: number };
        expect(Number(total.n)).toBe(2);

        const found = new Map((await hybridSearch(db, "lives")).results.map((r) => [r.fact.id, r]));
        expect(found.get(bath)!.fact.content).toBe("The user lives in Bath (applies: for tax purposes)");
        expect(found.get(bath)!.applies_when).toBe(TAX);
        expect(found.get(bath)!.assert_as).toBe("state");
        expect(found.get(bath)!.conflict_with).toBeUndefined();
        // The other side is no longer in conflict, and gained no confirmation.
        expect(found.get(bristol)!.conflict_with).toBeUndefined();
        expect(found.get(bristol)!.applies_when).toBeUndefined();
        expect(found.get(bristol)!.fact.content).toBe("The user lives in Bristol");
        expect((await getFact(db, bristol))!.confidence).toBeCloseTo(before);
        expect(await openConflictPairs(db)).toHaveLength(0);
        expect((await getStats(db)).open_conflicts).toBeUndefined();

        const payload = await checkFactPayload(db, result);
        expect(payload.applies_when).toBe(TAX);
        expect(payload.content).toBe("The user lives in Bath (applies: for tax purposes)");
        expect(payload.conflict_with).toBeUndefined();
        expect(payload.assert_as).toBe("state");
      });

      it("takes a condition for the other side too, after the pair has closed", async () => {
        const { bath, bristol } = await bathAndBristol();
        await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
        const second = await recordFactCheck(db, {
          factId: bristol,
          answer: "conditional",
          when: "where the user actually lives",
        });
        expect(second.applies_when).toBe("where the user actually lives");
        const conditions = await conditionsFor(db, [bath, bristol]);
        expect(conditions.get(bath)).toBe(TAX);
        expect(conditions.get(bristol)).toBe("where the user actually lives");
      });

      it("hearing the plain wording again changes nothing", async () => {
        const { bath } = await bathAndBristol();
        await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
        const session = await createSession(db, { source_tool: "test", project: null });
        await insertSessionFact(db, {
          session_id: session.id,
          content: "The user lives in Bath",
          source_origin: "explicit",
        });
        await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY), undefined, null, integrateOnly);
        const rows = (await db
          .prepare(`SELECT id, status FROM facts WHERE content = 'The user lives in Bath'`)
          .all()) as Array<{ id: string; status: string }>;
        expect(rows).toEqual([{ id: bath, status: "active" }]);
        expect(await openConflictPairs(db)).toHaveLength(0);
        expect((await conditionsFor(db, [bath])).get(bath)).toBe(TAX);
      });

      it("a condition stays through a later plain answer; only another condition replaces it", async () => {
        const { bath } = await bathAndBristol();
        await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
        await recordFactCheck(db, { factId: bath, answer: "conditional", when: "on official forms" });
        expect((await conditionsFor(db, [bath])).get(bath)).toBe("on official forms");

        // "Yes, that's right" to a fact shown with its situation keeps the situation.
        const yes = await recordFactCheck(db, { factId: bath, answer: "confirmed" });
        expect(yes.applies_when).toBe("on official forms");
        expect((await checkFactPayload(db, yes)).content).toBe(
          "The user lives in Bath (applies: on official forms)",
        );
        const unsure = await recordFactCheck(db, { factId: bath, answer: "unsure" });
        expect(unsure.applies_when).toBe("on official forms");
        const found = (await hybridSearch(db, "Bath")).results.find((r) => r.fact.id === bath)!;
        expect(found.fact.content).toBe("The user lives in Bath (applies: on official forms)");
        // The pair stays settled.
        expect(await openConflictPairs(db)).toHaveLength(0);
      });

      it("reporting the same condition again records nothing new", async () => {
        const { bath } = await bathAndBristol();
        await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
        const again = await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
        expect(again.applies_when).toBe(TAX);
        expect(again.answer).toBe("conditional");
        expect(await answers()).toBe(1);
        await recordFactCheck(db, { factId: bath, answer: "conditional", when: "on official forms" });
        expect(await answers()).toBe(2);
      });

      it("takes a condition after the other side was denied, in either order", async () => {
        const first = await bathAndBristol();
        await recordFactCheck(db, { factId: first.bristol, answer: "denied" });
        const late = await recordFactCheck(db, { factId: first.bath, answer: "conditional", when: TAX });
        expect(late.applies_when).toBe(TAX);

        const c = await firmFact("Robin works from Leeds");
        const d = await firmFact("Robin works from York");
        await conflictBetween(c, d);
        await recordFactCheck(db, { factId: c, answer: "conditional", when: "on site days" });
        const denied = await recordFactCheck(db, { factId: d, answer: "denied" });
        expect(denied.retired).toBe(true);
        expect(denied.applies_when).toBeNull();
        expect((await conditionsFor(db, [c])).get(c)).toBe("on site days");
      });

      it("a later plain yes on a conditioned held repeat still replaces nothing", async () => {
        const { london, repeat } = await heldRepeat({ basis: "change" });
        await recordFactCheck(db, { factId: repeat, answer: "conditional", when: "during the week" });
        const yes = await recordFactCheck(db, { factId: repeat, answer: "confirmed" });
        expect(yes.applies_when).toBe("during the week");
        expect((await getFact(db, london))!.status).toBe("active");
        const found = (await hybridSearch(db, "London")).results.map((r) => r.fact.id);
        expect(found).toContain(london);
      });

      describe("dropping the condition", () => {
        it("the fact reads plainly again and an unanswered other side is asked about", async () => {
          const { bath, bristol } = await bathAndBristol();
          await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
          const facts = async () =>
            Number(((await db.prepare(`SELECT COUNT(*) AS n FROM facts`).get()) as { n: number }).n);
          const before = await facts();
          const cleared = await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          expect(cleared.answer).toBe("unconditional");
          expect(cleared.applies_when).toBeNull();
          expect(cleared.retired).toBe(false);
          expect((await conditionsFor(db, [bath])).has(bath)).toBe(false);
          // Nothing was added, replaced or retired.
          expect(await facts()).toBe(before);
          expect((await getFact(db, bath))!.status).toBe("active");
          expect((await getFact(db, bristol))!.status).toBe("active");

          expect(await openConflictPairs(db)).toHaveLength(1);
          const found = new Map((await hybridSearch(db, "lives")).results.map((r) => [r.fact.id, r]));
          expect(found.get(bath)!.fact.content).toBe("The user lives in Bath");
          expect(found.get(bath)!.applies_when).toBeUndefined();
          expect(found.get(bath)!.assert_as).toBe("state");
          expect(found.get(bath)!.conflict_with![0]!.fact_id).toBe(bristol);
          expect(found.get(bristol)!.assert_as).toBe("hedge");
          expect(found.get(bristol)!.conflict_with![0]!.fact_id).toBe(bath);

          const payload = await checkFactPayload(db, cleared);
          expect(payload.answer).toBe("unconditional");
          expect(payload.content).toBe("The user lives in Bath");
          expect(payload.applies_when).toBeUndefined();
          expect(payload.conflict_with![0]!.fact_id).toBe(bristol);
        });

        it("a confirmation given while the condition stood no longer settles the pair; one given since does", async () => {
          const { bath, bristol } = await bathAndBristol();
          await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
          await recordFactCheck(db, { factId: bristol, answer: "confirmed" });
          expect(await openConflictPairs(db)).toHaveLength(0);
          const one = await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          expect(await openConflictPairs(db)).toHaveLength(1);
          expect((await checkFactPayload(db, one)).conflict_with![0]!.fact_id).toBe(bristol);
          // Both were confirmed by the user, so neither is hedged; the flag asks.
          const found = new Map((await hybridSearch(db, "lives")).results.map((r) => [r.fact.id, r]));
          expect(found.get(bristol)!.assert_as).toBe("state");
          expect(found.get(bristol)!.conflict_with![0]!.fact_id).toBe(bath);

          const both = await recordFactCheck(db, { factId: bristol, answer: "confirmed" });
          expect(await openConflictPairs(db)).toHaveLength(0);
          expect((await checkFactPayload(db, both)).conflict_with).toBeUndefined();
        });

        it("a later condition on the cleared fact settles the pair again", async () => {
          const { bath, bristol } = await bathAndBristol();
          await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
          await recordFactCheck(db, { factId: bristol, answer: "confirmed" });
          await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          await recordFactCheck(db, { factId: bath, answer: "conditional", when: "in winter" });
          expect(await openConflictPairs(db)).toHaveLength(0);
        });

        it("the pair stays settled when the other side has its own condition", async () => {
          const c = await firmFact("Robin works from Leeds");
          const d = await firmFact("Robin works from York");
          await conflictBetween(c, d);
          await recordFactCheck(db, { factId: c, answer: "conditional", when: "on site days" });
          await recordFactCheck(db, { factId: d, answer: "conditional", when: "in winter" });
          await recordFactCheck(db, { factId: c, answer: "unconditional" });
          expect(await openConflictPairs(db)).toHaveLength(0);
          expect((await conditionsFor(db, [c, d])).get(d)).toBe("in winter");
        });

        it("stays dropped through later answers, and a new condition can be given", async () => {
          const { bath } = await bathAndBristol();
          await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
          await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          const yes = await recordFactCheck(db, { factId: bath, answer: "confirmed" });
          expect(yes.applies_when).toBeNull();
          const unsure = await recordFactCheck(db, { factId: bath, answer: "unsure" });
          expect(unsure.applies_when).toBeNull();
          const again = await recordFactCheck(db, { factId: bath, answer: "conditional", when: "in winter" });
          expect(again.applies_when).toBe("in winter");
          expect((await conditionsFor(db, [bath])).get(bath)).toBe("in winter");
        });

        it("after an unsure, dropping it again is a fresh answer and is recorded", async () => {
          const { bath, bristol } = await bathAndBristol();
          await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
          await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          await recordFactCheck(db, { factId: bath, answer: "unsure" });
          const recorded = await answers();
          const again = await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          expect(await answers()).toBe(recorded + 1);
          expect((await getStats(db)).checks).toMatchObject({ confirmed: 1 });
          expect((await checkFactPayload(db, again)).assert_as).toBe("state");
          await recordFactCheck(db, { factId: bristol, answer: "confirmed" });
          expect(await openConflictPairs(db)).toHaveLength(0);
        });

        it("reporting it twice is a second confirmation and changes nothing else", async () => {
          const { bath, bristol } = await bathAndBristol();
          await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
          await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          const recorded = await answers();
          const twice = await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          expect(twice.answer).toBe("unconditional");
          expect(twice.applies_when).toBeNull();
          expect(twice.retired).toBe(false);
          expect(await answers()).toBe(recorded + 1);
          expect((await getStats(db)).checks).toMatchObject({ confirmed: 1 });
          expect((await getFact(db, bristol))!.status).toBe("active");
          expect(await openConflictPairs(db)).toHaveLength(1);
        });

        it("two answers in the same instant still settle a reopened pair", async () => {
          for (let round = 0; round < 40; round++) {
            const a = await firmFact(`Robin works from site ${round}a`);
            const b = await firmFact(`Robin works from site ${round}b`);
            await conflictBetween(a, b);
            await recordFactCheck(db, { factId: a, answer: "conditional", when: TAX });
            await recordFactCheck(db, { factId: b, answer: "confirmed" });
            // Nothing between these two: on a fast store they share a millisecond.
            await recordFactCheck(db, { factId: a, answer: "unconditional" });
            await recordFactCheck(db, { factId: b, answer: "confirmed" });
          }
          expect(await openConflictPairs(db)).toHaveLength(0);
          const stamps = (await db.prepare(`SELECT created_at FROM fact_checks`).all()) as Array<{
            created_at: string;
          }>;
          expect(new Set(stamps.map((s) => String(s.created_at))).size).toBe(stamps.length);
        });

        it("when each side dropped its condition in turn, dropping the first again settles the pair", async () => {
          const { bath, bristol } = await bathAndBristol();
          await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
          await recordFactCheck(db, { factId: bristol, answer: "conditional", when: "in winter" });
          await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          const second = await recordFactCheck(db, { factId: bristol, answer: "unconditional" });
          // Bath was answered while Bristol still had its condition.
          expect((await checkFactPayload(db, second)).conflict_with![0]!.fact_id).toBe(bath);
          const again = await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          expect((await checkFactPayload(db, again)).conflict_with).toBeUndefined();
          expect(await openConflictPairs(db)).toHaveLength(0);
        });

        it("refuses a fact that never had a condition, and refuses when", async () => {
          const { bath, bristol } = await bathAndBristol();
          await expect(recordFactCheck(db, { factId: bath, answer: "unconditional" })).rejects.toThrow(
            /carries no condition/,
          );
          // A confirmed fact with no condition is refused too, not treated as cleared.
          await recordFactCheck(db, { factId: bristol, answer: "confirmed" });
          const recorded = await answers();
          await expect(recordFactCheck(db, { factId: bristol, answer: "unconditional" })).rejects.toThrow(
            FactCheckInputError,
          );
          await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
          await expect(
            recordFactCheck(db, { factId: bath, answer: "unconditional", when: TAX }),
          ).rejects.toThrow(/when is only for answer "conditional"/);
          expect(await answers()).toBe(recorded + 1);
          expect((await conditionsFor(db, [bath])).get(bath)).toBe(TAX);
        });

        it("replaces nothing itself; a later plain confirmation of the held repeat does", async () => {
          const { london, repeat } = await heldRepeat({ basis: "change" });
          await recordFactCheck(db, { factId: london, answer: "conditional", when: TAX });
          await recordFactCheck(db, { factId: repeat, answer: "confirmed" });
          expect((await getFact(db, london))!.status).toBe("active");

          const cleared = await recordFactCheck(db, { factId: london, answer: "unconditional" });
          expect((await getFact(db, london))!.status).toBe("active");
          expect((await getFact(db, repeat))!.status).toBe("active");
          // The two are in question again, so the caller is told to ask.
          expect((await checkFactPayload(db, cleared)).conflict_with![0]!.fact_id).toBe(repeat);

          await recordFactCheck(db, { factId: repeat, answer: "confirmed" });
          const old = (await getFact(db, london))!;
          expect(old.status).toBe("superseded");
          expect(old.superseded_by).toBe(repeat);
        });

        it("dropping it on the held repeat itself replaces nothing", async () => {
          const { london, repeat } = await heldRepeat({ basis: "change" });
          await recordFactCheck(db, { factId: repeat, answer: "conditional", when: TAX });
          await recordFactCheck(db, { factId: repeat, answer: "unconditional" });
          expect((await getFact(db, london))!.status).toBe("active");
          expect((await getFact(db, repeat))!.status).toBe("active");
        });

        it("a read of a past instant shows the condition while it stood", async () => {
          const { bath } = await bathAndBristol();
          await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
          await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          const stated = new Date(Date.now() + 60_000).toISOString();
          const dropped = new Date(Date.now() + 120_000).toISOString();
          await db
            .prepare(`UPDATE fact_checks SET created_at = ? WHERE fact_id = ? AND applies_when IS NOT NULL`)
            .run(stated, bath);
          await db
            .prepare(`UPDATE fact_checks SET created_at = ? WHERE fact_id = ? AND applies_when IS NULL`)
            .run(dropped, bath);
          const at = async (iso: string, ms: number) =>
            (
              await hybridSearch(db, "Bath", {
                asOfSystemTime: new Date(new Date(iso).getTime() + ms).toISOString(),
              })
            ).results.find((r) => r.fact.id === bath)!;
          expect((await at(stated, 1_000)).fact.content).toBe(
            "The user lives in Bath (applies: for tax purposes)",
          );
          const later = await at(dropped, 1_000);
          expect(later.fact.content).toBe("The user lives in Bath");
          expect(later.applies_when).toBeUndefined();
        });

        it("counts as a confirmation in the store's totals", async () => {
          const { bath } = await bathAndBristol();
          await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
          await recordFactCheck(db, { factId: bath, answer: "unconditional" });
          expect((await getStats(db)).checks).toMatchObject({ confirmed: 1 });
        });
      });

      it("confirming a held repeat does not replace a fact the user gave a condition", async () => {
        const { london, repeat } = await heldRepeat({ basis: "change" });
        await recordFactCheck(db, { factId: london, answer: "conditional", when: TAX });
        await recordFactCheck(db, { factId: repeat, answer: "confirmed" });
        const row = (await getFact(db, london))!;
        expect(row.status).toBe("active");
        const found = (await hybridSearch(db, "London")).results.find((r) => r.fact.id === london)!;
        expect(found.fact.content).toBe("Alex lives in London (applies: for tax purposes)");
        expect((await getFact(db, repeat))!.status).toBe("active");
      });

      it("records what the user tells others as their statement, with the plain claim retired", async () => {
        // The plain claim was stored as a fact; the user says it is only what they tell clients.
        const claim = await relayedFact("The user is based in Leeds");
        await recordFactCheck(db, { factId: claim, answer: "denied" });
        const session = await createSession(db, { source_tool: "test", project: null });
        await insertSessionFact(db, {
          session_id: session.id,
          content: "The user tells clients they are based in Leeds",
          source_origin: "explicit",
        });
        await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY), undefined, null, integrateOnly);
        // The statement is a current fact; the plain claim stays retired and is not returned.
        expect((await getFact(db, claim))!.status).toBe("rejected");
        const results = (await hybridSearch(db, "Leeds")).results.map((r) => r.fact.content);
        expect(results).toEqual(["The user tells clients they are based in Leeds"]);
        const plain = (await db
          .prepare(`SELECT COUNT(*) AS n FROM facts WHERE content = 'The user is based in Leeds' AND status = 'active'`)
          .get()) as { n: number | string };
        expect(Number(plain.n)).toBe(0);
        // If the plain claim is heard again, it comes back asking, not stated.
        await insertSessionFact(db, {
          session_id: session.id,
          content: "The user is based in Leeds",
          source_origin: "explicit",
        });
        await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY), undefined, null, integrateOnly);
        const heard = (await hybridSearch(db, "Leeds")).results.find(
          (r) => r.fact.content === "The user is based in Leeds",
        )!;
        expect(heard).toBeDefined();
        expect(heard.assert_as).toBe("ask");
      });

      it("refuses a malformed or misplaced condition and records nothing", async () => {
        const { bath } = await bathAndBristol();
        const alone = await firmFact("Acme ships on Thursdays");
        const cases: Array<[Parameters<typeof recordFactCheck>[1], RegExp]> = [
          [{ factId: bath, answer: "conditional" }, /needs when/],
          [{ factId: bath, answer: "conditional", when: "   " }, /needs when/],
          [{ factId: bath, answer: "confirmed", when: TAX }, /when is only for answer "conditional"/],
          [
            { factId: bath, answer: "conditional", when: "x".repeat(CONDITION_MAX_CHARS + 1) },
            /at most 80/,
          ],
          [{ factId: alone, answer: "conditional", when: TAX }, /not held alongside a conflicting fact/],
        ];
        for (const [input, message] of cases) {
          const call = recordFactCheck(db, input);
          await expect(call).rejects.toBeInstanceOf(FactCheckInputError);
          await expect(recordFactCheck(db, input)).rejects.toThrow(message);
          await expect(recordFactCheck(db, input)).rejects.toThrow(/Nothing was recorded/);
        }
        expect(await answers()).toBe(0);
        // The longest phrase allowed is accepted, and whitespace is tidied.
        const ok = await recordFactCheck(db, {
          factId: bath,
          answer: "conditional",
          when: "  for   tax\n purposes ",
        });
        expect(ok.applies_when).toBe(TAX);
        await recordFactCheck(db, {
          factId: bath,
          answer: "conditional",
          when: "y".repeat(CONDITION_MAX_CHARS),
        });
        expect(await answers()).toBe(2);
      });

      it("shows the condition in entity lookups, topic context, the briefing and the profile, once", async () => {
        const a = await firmFact("Robin works from Leeds");
        const b = await firmFact("Robin works from York");
        const robin = await createEntity(db, { type: "person", name: "Robin" });
        const acme = await createEntity(db, { type: "organisation", name: "Acme" });
        await linkFactEntity(db, a, robin.id, "about");
        await linkFactEntity(db, b, robin.id, "about");
        await conflictBetween(a, b);
        await recordFactCheck(db, { factId: a, answer: "conditional", when: "on site days" });
        const shown = "Robin works from Leeds (applies: on site days)";

        const { lookupNamedSubject } = await import("../../src/search/entity.js");
        const named = (await lookupNamedSubject(db, "Robin")).facts.find((f) => f.id === a)!;
        expect(named.content).toBe(shown);
        expect(named.applies_when).toBe("on site days");

        const { upsertEntityEdge } = await import("../../src/db/entities.js");
        await upsertEntityEdge(db, acme.id, robin.id, "employs");
        const anchor = await firmFact("Acme is based in Leeds city centre");
        await linkFactEntity(db, anchor, acme.id, "about");
        const context = await getTopicContext(db, "Acme");
        const viaEdge = context.connected.flatMap((c) => c.facts).find((f) => f.id === a)!;
        expect(viaEdge.content).toBe(shown);

        // No entity by this name: the lookup falls back to search, whose
        // results are already rendered. The condition must not be added twice.
        const fallback = await lookupNamedSubject(db, "Leeds");
        const viaSearch = fallback.facts.find((f) => f.id === a)!;
        expect(viaSearch.content).toBe(shown);

        expect(await buildBriefing(db)).toContain(`- ${shown}`);
        expect(await buildProfile(db)).toContain(`- ${shown}`);
        expect((await buildBriefing(db)).split("(applies: on site days)")).toHaveLength(2);
        expect(withCondition(shown, "on site days")).toBe(shown);
        expect(withCondition("x", null)).toBe("x");
      });

      it("a read of a past instant shows the condition only if it had been stated by then", async () => {
        const { bath } = await bathAndBristol();
        await recordFactCheck(db, { factId: bath, answer: "conditional", when: TAX });
        // Stated at a known instant, after the fact was recorded.
        const stated = new Date(Date.now() + 60_000).toISOString();
        await db.prepare(`UPDATE fact_checks SET created_at = ? WHERE fact_id = ?`).run(stated, bath);
        const at = async (ms: number) =>
          (
            await hybridSearch(db, "Bath", {
              asOfSystemTime: new Date(new Date(stated).getTime() + ms).toISOString(),
            })
          ).results.find((r) => r.fact.id === bath)!;
        const before = await at(-1_000);
        expect(before.fact.content).toBe("The user lives in Bath");
        expect(before.applies_when).toBeUndefined();
        const after = await at(1_000);
        expect(after.fact.content).toBe("The user lives in Bath (applies: for tax purposes)");
        expect(after.applies_when).toBe(TAX);
      });

      it("shows the condition to the provider that judges a replacement", async () => {
        const bath = await insertFact(db, {
          content: "Alex lives in Bath",
          domain: "general",
          source_type: "conversation",
        });
        const bristol = await insertFact(db, {
          content: "Alex lives in Bristol",
          domain: "general",
          source_type: "conversation",
        });
        await conflictBetween(bath.id, bristol.id);
        await recordFactCheck(db, { factId: bath.id, answer: "conditional", when: TAX });
        const session = await createSession(db, { source_tool: "test", project: null });
        await insertSessionFact(db, {
          session_id: session.id,
          content: "Alex lives in Leeds",
          source_origin: "explicit",
        });
        const base = createHeuristicProvider(PERSONAL_VOCABULARY);
        const seen: string[] = [];
        const provider = {
          ...base,
          detectSupersession: async (
            ...args: Parameters<typeof base.detectSupersession>
          ) => {
            for (const c of args[1]) seen.push(c.content);
            return null;
          },
        };
        await consolidate(db, provider, undefined, null, integrateOnly);
        expect(seen).toContain("Alex lives in Bath (applies: for tax purposes)");
        expect(seen).toContain("Alex lives in Bristol");
        expect(seen).not.toContain("Alex lives in Bath");
        // What the provider was shown is not what is stored.
        expect((await getFact(db, bath.id))!.content).toBe("Alex lives in Bath");
      });

      it("a condition on a held repeat does not replace the other fact", async () => {
        const { london, repeat } = await heldRepeat({ basis: "change" });
        const result = await recordFactCheck(db, {
          factId: repeat,
          answer: "conditional",
          when: "during the week",
        });
        expect(result.applies_when).toBe("during the week");
        // A plain confirmation would have applied the held replacement.
        expect((await getFact(db, london))!.status).toBe("active");
        expect(await openConflictPairs(db)).toHaveLength(0);
      });

      it("tells the client when to use it, and how to record what the user tells others", () => {
        expect(CHECK_FACT_DESCRIPTION).toMatch(/conditional means the user said the fact is right only in a stated situation/);
        expect(CHECK_FACT_DESCRIPTION).toMatch(/do not invent a condition for the other/);
        expect(CHECK_FACT_DESCRIPTION).toMatch(/condition stays through a later confirmed or unsure/);
        expect(CHECK_FACT_DESCRIPTION).not.toMatch(/cannot be removed/);
        expect(CHECK_FACT_DESCRIPTION).toMatch(
          /unconditional means the user said the fact holds whatever the situation, not only in the one they gave: the condition is dropped and no other fact is changed/,
        );
        expect(CHECK_FACT_DESCRIPTION).toMatch(/counts as their confirmation, so do not also send confirmed/);
        expect(CHECK_FACT_DESCRIPTION).toMatch(/not for a change over time: capture the new version/);
        expect(CHECK_FACT_DESCRIPTION).toMatch(/report that fact as denied and capture what the user says/);
        expect(CHECK_FACT_DESCRIPTION).toMatch(/every connected client can read every fact/);
        // The engine records what was said; it does not judge it.
        for (const text of [CHECK_FACT_DESCRIPTION, APPLIES_WHEN_RULE, CONFLICT_WITH_RULE]) {
          expect(text).not.toMatch(/\b(lie|lies|lying|false|private|secret|cover story)\b/i);
          expect(text).not.toMatch(/facthouse \w/);
        }
        expect(APPLIES_WHEN_RULE).toMatch(/\(applies: …\)/);
        expect(CONFLICT_WITH_RULE).toMatch(/whether each holds in its own situation/);
      });
    });

    it("counts open conflicts in stats, and says nothing when there are none", async () => {
      expect((await getStats(db)).open_conflicts).toBeUndefined();
      expect(formatStats(await getStats(db))).not.toContain("Conflicts");
      const a = await firmFact("The user lives in Bath");
      const b = await firmFact("The user lives in Bristol");
      await conflictBetween(a, b);
      const stats = await getStats(db);
      expect(stats.open_conflicts).toBe(1);
      expect(formatStats(stats)).toContain("Conflicts       1 pair of facts awaiting your answer");
    });

    it("records a correction from the provider and counts it", async () => {
      const session = await createSession(db, { source_tool: "test", project: null });
      const old = await insertFact(db, {
        content: "Alex's sister is called Robin",
        domain: "people",
        source_type: "conversation",
      });
      await insertSessionFact(db, {
        session_id: session.id,
        content: "Alex's sister is called Robyn, not Robin",
        source_origin: "explicit",
      });
      const base = createHeuristicProvider(PERSONAL_VOCABULARY);
      const provider = {
        ...base,
        detectSupersession: async () => ({
          existingFactId: old.id,
          reason: "misheard name",
          basis: "correction" as const,
          source_quality: "heuristic" as const,
        }),
      };
      const run = await consolidate(db, provider, undefined, null, integrateOnly);
      expect(run.supersessions).toBe(1);
      const row = (await db
        .prepare(`SELECT basis FROM fact_relations WHERE kind = 'supersedes'`)
        .get()) as { basis: string };
      expect(row.basis).toBe("correction");
      expect((await checkCounts(db)).corrections).toBe(1);
      const text = formatStats(await getStats(db));
      expect(text).toContain("Corrected       1 replacement read as a correction");
      expect(text).not.toContain("Checked");
    });

    it("credits the same known speaker in another project, and nothing when unknown", async () => {
      async function withTwin(role: "user" | null): Promise<number> {
        const own = await createSession(db, { source_tool: "test", project: "C--dev-work" });
        const other = await createSession(db, { source_tool: "test", project: "C--dev-home" });
        const sf = await insertSessionFact(db, {
          session_id: own.id,
          content: `Alex prefers terse replies (${role})`,
          source_origin: "inferred",
          ...(role ? { speaker_role: role } : {}),
        });
        const twin = await insertSessionFact(db, {
          session_id: other.id,
          content: `Alex prefers terse replies (${role})`,
          source_origin: "inferred",
          ...(role ? { speaker_role: role } : {}),
        });
        const source = await createSource(db, {
          type: "session-fact",
          metadata: { session_fact_id: sf!.id, session_id: own.id },
        });
        const fact = await insertFact(db, {
          content: `Alex prefers terse replies (${role})`,
          domain: "preferences",
          source_type: "conversation",
          source_id: source.id,
          session_id: own.id,
        });
        await insertFactRelation(db, {
          consolidationId: "run-1",
          factId: fact.id,
          relatedFactId: null,
          sessionFactId: twin!.id,
          kind: "corroborated_by",
          contextVerdict: "different",
          factProject: "C--dev-work",
          candidateProject: "C--dev-home",
          basis: null,
          reason: "restatement",
          decidedBy: null,
        });
        await recomputeConfidence(db, [fact.id]);
        return (await getFact(db, fact.id))!.confidence;
      }
      expect(await withTwin("user")).toBeCloseTo(
        evidenceScore({ route: "relayed", given: null, evidence: new Set(["same_speaker_other_project"]) }),
      );
      expect(await withTwin(null)).toBeCloseTo(ROUTE_PRIOR.relayed);
    });

    it("gives no local-read credit when the run of calls is longer than the look-back", async () => {
      const session = await createSession(db, { source_tool: "test", project: null });
      const said = await insertEvent(db, {
        mcp_session_id: session.id,
        event_type: "message",
        role: "assistant",
        content: "Acme's warehouse is Postgres",
      });
      await insertEvent(db, {
        mcp_session_id: session.id,
        event_type: "tool_call",
        role: "assistant",
        content: JSON.stringify({ name: "WebFetch", input: {} }),
      });
      for (let i = 0; i < 20; i++) {
        await insertEvent(db, {
          mcp_session_id: session.id,
          event_type: "tool_call",
          role: "assistant",
          content: JSON.stringify({ name: "Read", input: { i } }),
        });
      }
      const result = await insertEvent(db, {
        mcp_session_id: session.id,
        event_type: "tool_result",
        role: "tool",
        content: "Acme's warehouse is Postgres",
      });
      const sf = await insertSessionFact(db, {
        session_id: session.id,
        content: "Acme's warehouse is Postgres",
        source_origin: "inferred",
        speaker_role: "assistant",
      });
      await linkFactSource(db, { session_fact_id: sf!.id, event_id: said.id, extraction_type: "primary" });
      await linkFactSource(db, { session_fact_id: sf!.id, event_id: result.id, extraction_type: "observation" });
      const source = await createSource(db, {
        type: "session-fact",
        metadata: { session_fact_id: sf!.id, session_id: session.id },
      });
      const fact = await insertFact(db, {
        content: "Acme's warehouse is Postgres",
        domain: "work",
        source_type: "conversation",
        source_id: source.id,
        session_id: session.id,
        speaker_role: "assistant",
      });
      await recomputeConfidence(db, [fact.id]);
      expect((await getFact(db, fact.id))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
    });

    it("tells get_context how to use connected facts", async () => {
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertSessionFact(db, {
        session_id: session.id,
        content: "Alex works with Robin at Acme",
        source_origin: "explicit",
      });
      await insertSessionFact(db, {
        session_id: session.id,
        content: "Robin leads the payments team at Acme",
        source_origin: "explicit",
      });
      await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY), undefined, null, integrateOnly);
      const context = await getTopicContext(db, "Alex");
      const connected = context.connected.flatMap((c) => c.facts);
      for (const fact of connected) expect(fact.assert_as).toBe(assertAs(fact.confidence));
      for (const r of context.search.results) expect(r.assert_as).toBe(assertAs(r.fact.confidence));
      expect(context.search.results.length + connected.length).toBeGreaterThan(0);
    });

    it("asks before using a statement the user denied, when it comes back", async () => {
      const denied = await relayedFact("Alex's team uses dbt");
      await recordFactCheck(db, { factId: denied, answer: "denied" });

      const session = await createSession(db, { source_tool: "test", project: null });
      await insertSessionFact(db, {
        session_id: session.id,
        content: "alex's team uses  dbt.",
        source_origin: "explicit",
      });
      // The opposite is not a repeat: same words, different claim.
      await insertSessionFact(db, {
        session_id: session.id,
        content: "Alex's team doesn't use dbt",
        source_origin: "explicit",
      });
      await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY), undefined, null, integrateOnly);

      const rows = (await db
        .prepare(`SELECT id, content FROM facts WHERE status = 'active'`)
        .all()) as Array<{ id: string; content: string }>;
      const repeat = rows.find((r) => /uses\s+dbt/i.test(r.content));
      const opposite = rows.find((r) => /doesn't use dbt/.test(r.content));
      expect(repeat).toBeDefined();
      expect(opposite).toBeDefined();
      expect((await getFact(db, repeat!.id))!.confidence).toBeLessThanOrEqual(DENIED_REPEAT_CAP);
      expect(assertAs((await getFact(db, repeat!.id))!.confidence)).toBe("ask");
      expect(assertAs((await getFact(db, opposite!.id))!.confidence)).not.toBe("ask");

      // The user's confirmation is what lifts it.
      await recordFactCheck(db, { factId: repeat!.id, answer: "confirmed" });
      expect(assertAs((await getFact(db, repeat!.id))!.confidence)).toBe("state");
    });

    it("makes a current twin ask as soon as the user denies the other", async () => {
      const a = await relayedFact("Robin works from Leeds");
      const b = await relayedFact("Robin works from Leeds.");
      expect(assertAs((await getFact(db, b))!.confidence)).toBe("hedge");
      await recordFactCheck(db, { factId: a, answer: "denied" });
      expect(assertAs((await getFact(db, b))!.confidence)).toBe("ask");
    });

    it("catches a repeat stored before this rule at the next consolidation", async () => {
      const a = await relayedFact("Robin works from Leeds");
      await recordFactCheck(db, { factId: a, answer: "denied" });
      // Stored with its old score, as a store from before this rule holds it.
      const old = await insertFact(db, {
        content: "Robin works from Leeds",
        domain: "work",
        source_type: "conversation",
        confidence: 0.7,
      });
      // A quiet store: the run has nothing new to integrate.
      await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY), undefined, null, integrateOnly);
      expect(assertAs((await getFact(db, old.id))!.confidence)).toBe("ask");
    });

    it("does not let a repeat of a denied statement retire another fact", async () => {
      const denied = await relayedFact("Robin works from Leeds");
      await recordFactCheck(db, { factId: denied, answer: "denied" });
      const current = await relayedFact("Robin works from York");
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertSessionFact(db, {
        session_id: session.id,
        content: "Robin works from Leeds",
        source_origin: "explicit",
      });
      const base = createHeuristicProvider(PERSONAL_VOCABULARY);
      const provider = {
        ...base,
        detectSupersession: async () => ({
          existingFactId: current,
          reason: "moved",
          basis: "change" as const,
          source_quality: "heuristic" as const,
        }),
      };
      const run = await consolidate(db, provider, undefined, null, integrateOnly);
      expect(run.supersessions).toBe(0);
      expect((await getFact(db, current))!.status).toBe("active");
      const rel = (await db
        .prepare(`SELECT kind, basis FROM fact_relations WHERE related_fact_id = ?`)
        .get(current)) as { kind: string; basis: string } | undefined;
      expect(rel).toEqual({ kind: "kept_alongside", basis: "uncertain" });
    });

    it("applies a held replacement when the user confirms the repeat", async () => {
      const denied = await relayedFact("Alex lives in Paris");
      await recordFactCheck(db, { factId: denied, answer: "denied" });
      const london = await relayedFact("Alex lives in London");
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertSessionFact(db, {
        session_id: session.id,
        content: "Alex lives in Paris",
        source_origin: "explicit",
      });
      const base = createHeuristicProvider(PERSONAL_VOCABULARY);
      const provider = {
        ...base,
        detectSupersession: async () => ({
          existingFactId: london,
          reason: "moved",
          basis: "change" as const,
          source_quality: "heuristic" as const,
        }),
      };
      await consolidate(db, provider, undefined, null, integrateOnly);
      const repeat = (await db
        .prepare(`SELECT id FROM facts WHERE status = 'active' AND content = 'Alex lives in Paris'`)
        .get()) as { id: string };
      expect((await getFact(db, london))!.status).toBe("active");
      expect(assertAs((await getFact(db, repeat.id))!.confidence)).toBe("ask");

      await recordFactCheck(db, { factId: repeat.id, answer: "confirmed" });
      const old = (await getFact(db, london))!;
      expect(old.status).toBe("superseded");
      expect(old.superseded_by).toBe(repeat.id);
      expect(assertAs((await getFact(db, repeat.id))!.confidence)).toBe("state");
      const rel = (await db
        .prepare(`SELECT basis, decided_by FROM fact_relations WHERE kind = 'supersedes' AND related_fact_id = ?`)
        .get(london)) as { basis: string; decided_by: string };
      expect(rel).toEqual({ basis: "change", decided_by: "user" });
    });

    it("does not retire the other fact when the held proposal was that both stand", async () => {
      const denied = await relayedFact("Alex lives in Paris");
      await recordFactCheck(db, { factId: denied, answer: "denied" });
      const london = await relayedFact("Alex lives in London");
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertSessionFact(db, {
        session_id: session.id,
        content: "Alex lives in Paris",
        source_origin: "explicit",
      });
      const base = createHeuristicProvider(PERSONAL_VOCABULARY);
      const provider = {
        ...base,
        detectSupersession: async () => ({
          existingFactId: london,
          reason: "two homes",
          basis: "coexists" as const,
          source_quality: "heuristic" as const,
        }),
      };
      await consolidate(db, provider, undefined, null, integrateOnly);
      const repeat = (await db
        .prepare(`SELECT id FROM facts WHERE status = 'active' AND content = 'Alex lives in Paris'`)
        .get()) as { id: string };
      await recordFactCheck(db, { factId: repeat.id, answer: "confirmed" });
      expect((await getFact(db, london))!.status).toBe("active");
    });

    async function heldRepeat(opts: {
      basis?: "change" | undefined;
      projects?: [string, string];
    }): Promise<{ london: string; repeat: string }> {
      const denied = await relayedFact("Alex lives in Paris");
      await recordFactCheck(db, { factId: denied, answer: "denied" });
      const oldSession = await createSession(db, {
        source_tool: "test",
        project: opts.projects?.[0] ?? null,
      });
      // The same domain the heuristic files the repeat under, so the
      // existing fact is a supersession candidate with a project verdict.
      const london = await insertFact(db, {
        content: "Alex lives in London",
        domain: "general",
        source_type: "conversation",
        session_id: oldSession.id,
      });
      await recomputeConfidence(db, [london.id]);
      const session = await createSession(db, {
        source_tool: "test",
        project: opts.projects?.[1] ?? null,
      });
      await insertSessionFact(db, {
        session_id: session.id,
        content: "Alex lives in Paris",
        source_origin: "explicit",
      });
      const base = createHeuristicProvider(PERSONAL_VOCABULARY);
      const provider = {
        ...base,
        detectSupersession: async () => ({
          existingFactId: london.id,
          reason: "moved",
          ...(opts.basis ? { basis: opts.basis } : {}),
          source_quality: "heuristic" as const,
        }),
      };
      await consolidate(db, provider, undefined, null, integrateOnly);
      const repeat = (await db
        .prepare(`SELECT id FROM facts WHERE status = 'active' AND content = 'Alex lives in Paris'`)
        .get()) as { id: string };
      return { london: london.id, repeat: repeat.id };
    }

    it("stamps valid time only when a held replacement is applied in a simple store", async () => {
      const simple = await heldRepeat({ basis: "change" });
      await recordFactCheck(db, { factId: simple.repeat, answer: "confirmed" });
      const a = (await getFact(db, simple.london))!;
      expect(a.valid_until).not.toBeNull();
      expect(a.system_retired_at ?? null).toBeNull();
    });

    it("stamps system time too when the store is bitemporal", async () => {
      const held = await heldRepeat({ basis: "change" });
      await recordFactCheck(db, { factId: held.repeat, answer: "confirmed", retireSystemTime: true });
      const a = (await getFact(db, held.london))!;
      expect(a.valid_until).not.toBeNull();
      expect(a.system_retired_at).not.toBeNull();
    });

    it("does nothing more when the repeat is confirmed twice", async () => {
      const held = await heldRepeat({ basis: "change" });
      await recordFactCheck(db, { factId: held.repeat, answer: "confirmed" });
      await recordFactCheck(db, { factId: held.repeat, answer: "confirmed" });
      const n = (await db
        .prepare(`SELECT COUNT(*) AS n FROM fact_relations WHERE kind = 'supersedes' AND related_fact_id = ?`)
        .get(held.london)) as { n: number };
      expect(Number(n.n)).toBe(1);
    });

    it("applies a basis-less proposal only where integrate would have", async () => {
      // Same project (or unknown): integrate replaces without a basis.
      const same = await heldRepeat({});
      await recordFactCheck(db, { factId: same.repeat, answer: "confirmed" });
      expect((await getFact(db, same.london))!.status).toBe("superseded");
      const rel = (await db
        .prepare(`SELECT basis FROM fact_relations WHERE kind = 'supersedes' AND related_fact_id = ?`)
        .get(same.london)) as { basis: string | null };
      expect(rel.basis).toBeNull();
    });

    it("does not apply a basis-less proposal across projects with no negation", async () => {
      const cross = await heldRepeat({ projects: ["acme", "home"] });
      await recordFactCheck(db, { factId: cross.repeat, answer: "confirmed" });
      expect((await getFact(db, cross.london))!.status).toBe("active");
    });

    it("keeps a denied fact's own stored score when it is rescored", async () => {
      const a = await relayedFact("Robin works from Leeds");
      const before = (await getFact(db, a))!.confidence;
      await recordFactCheck(db, { factId: a, answer: "denied" });
      await recomputeConfidence(db, [a]);
      expect((await getFact(db, a))!.confidence).toBe(before);
    });

    it("lets a later denial of the same wording outweigh an earlier confirmation", async () => {
      const a = await relayedFact("Robin works from Leeds");
      const b = await relayedFact("Robin works from Leeds.");
      await recordFactCheck(db, { factId: b, answer: "confirmed" });
      expect(assertAs((await getFact(db, b))!.confidence)).toBe("state");
      await new Promise((r) => setTimeout(r, 5));
      await recordFactCheck(db, { factId: a, answer: "denied" });
      expect(assertAs((await getFact(db, b))!.confidence)).toBe("ask");
      // Confirming it again, after the denial, settles it.
      await new Promise((r) => setTimeout(r, 5));
      await recordFactCheck(db, { factId: b, answer: "confirmed" });
      expect(assertAs((await getFact(db, b))!.confidence)).toBe("state");
    });

    it("does not cap a fact worded like a rejected fact whose latest check is not a denial", async () => {
      const a = await relayedFact("Robin works from Leeds");
      await recordFactCheck(db, { factId: a, answer: "denied" });
      // A later answer on the retired fact is the latest: no longer a denial.
      await db
        .prepare(
          `INSERT INTO fact_checks (id, fact_id, answer, session_id, created_at)
           VALUES ('later', ?, 'unsure', NULL, '2999-01-01T00:00:00.000Z')`,
        )
        .run(a);
      const b = await relayedFact("Robin works from Leeds");
      expect(assertAs((await getFact(db, b))!.confidence)).toBe("hedge");
    });
  });
}

describe("a repeat of a denied statement", () => {
  it("caps the score below hedge unless the user confirmed it", () => {
    expect(DENIED_REPEAT_CAP).toBeLessThan(HEDGE_AT);
    const strong = new Set(["local_observation", "other_person_elsewhere"] as const);
    expect(evidenceScore({ route: "self", given: null, evidence: strong })).toBeGreaterThan(0.9);
    expect(
      evidenceScore({ route: "self", given: null, evidence: strong, deniedBefore: true }),
    ).toBe(DENIED_REPEAT_CAP);
    const confirmed = new Set(["user_confirmed"] as const);
    expect(
      assertAs(evidenceScore({ route: "relayed", given: null, evidence: confirmed, deniedBefore: true })),
    ).toBe("state");
  });
});

suite("fact checks (SQLite)", async () => {
  const db = openDatabase(":memory:");
  await applySchema(db);
  return db;
});

suite("fact checks (PGlite)", () => openPgliteDatabase());

describe("schema 30: an open conflict no longer lowers a score", () => {
  /** A fact a caller saved with a deliberate hedge of exactly 0.7. */
  async function hedgedCapture(db: Db): Promise<{ factId: string; sessionFactId: string }> {
    const session = await createSession(db, { source_tool: "test", project: null });
    const sf = await insertSessionFact(db, {
      session_id: session.id,
      content: "The user might be vegetarian",
      source_origin: "explicit",
      confidence: 0.7,
    });
    const source = await createSource(db, {
      type: "session-fact",
      metadata: { session_fact_id: sf!.id },
    });
    const f = await insertFact(db, {
      content: "The user might be vegetarian",
      domain: "preferences",
      source_type: "conversation",
      session_id: session.id,
      source_id: source.id,
    });
    await recomputeConfidence(db, [f.id]);
    return { factId: f.id, sessionFactId: sf!.id };
  }
  async function given(db: Db, sessionFactId: string): Promise<number | null> {
    const row = (await db
      .prepare(`SELECT confidence FROM session_facts WHERE id = ?`)
      .get(sessionFactId)) as { confidence: number | null };
    return row.confidence === null ? null : Number(row.confidence);
  }

  it("rescores a fact the old weight had lowered, with no model calls", async () => {
    const db = openDatabase(":memory:");
    await applySchema(db);
    const f = await insertFact(db, {
      content: "Robin leads the payments team",
      domain: "work",
      source_type: "conversation",
      confidence: 0.634,
    });
    await pragmaWrite(db, "user_version = 29");
    await applySchema(db);
    expect((await getFact(db, f.id))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
    await closeDatabase(db);
  });

  it("keeps a hedge a caller gave on purpose (SQLite)", async () => {
    const db = openDatabase(":memory:");
    await applySchema(db);
    const { factId, sessionFactId } = await hedgedCapture(db);
    const before = (await getFact(db, factId))!.confidence;
    expect(before).toBeLessThanOrEqual(0.7);
    await pragmaWrite(db, "user_version = 29");
    await applySchema(db);
    expect(await given(db, sessionFactId)).toBe(0.7);
    expect((await getFact(db, factId))!.confidence).toBeCloseTo(before);
    await closeDatabase(db);
  });

  it("keeps a hedge a caller gave on purpose (Postgres)", async () => {
    const db = await openPgliteDatabase();
    const { factId, sessionFactId } = await hedgedCapture(db);
    const before = (await getFact(db, factId))!.confidence;
    await db.prepare(`DELETE FROM schema_migrations`).run();
    await db.prepare(`INSERT INTO schema_migrations (version) VALUES (29)`).run();
    await applySchema(db);
    expect(await given(db, sessionFactId)).toBe(0.7);
    expect((await getFact(db, factId))!.confidence).toBeCloseTo(before);
    await closeDatabase(db);
  }, 60_000);

  it("upgrades a store older than 28 that holds facts", async () => {
    const db = openDatabase(":memory:");
    await applySchema(db);
    const { factId, sessionFactId } = await hedgedCapture(db);
    const inflated = await insertFact(db, {
      content: "Alex prefers terse replies",
      domain: "preferences",
      source_type: "conversation",
      confidence: 1.0,
    });
    // As a store last opened before the user's answers existed.
    await db.exec(`DROP TABLE fact_checks`);
    await pragmaWrite(db, "user_version = 27");
    await applySchema(db);
    // Before 28 a stored 0.7 was the shipped default, not a hedge.
    expect(await given(db, sessionFactId)).toBeNull();
    expect((await getFact(db, factId))!.confidence).toBeGreaterThan(0.7);
    expect((await getFact(db, inflated.id))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
    await closeDatabase(db);
  });

  it("rescores on Postgres too", async () => {
    const db = await openPgliteDatabase();
    const f = await insertFact(db, {
      content: "Robin leads the payments team",
      domain: "work",
      source_type: "conversation",
      confidence: 0.634,
    });
    await db.prepare(`DELETE FROM schema_migrations`).run();
    await db.prepare(`INSERT INTO schema_migrations (version) VALUES (29)`).run();
    await applySchema(db);
    expect((await getFact(db, f.id))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
    await closeDatabase(db);
  }, 60_000);
});

describe("schema 31: the user's condition beside an answer", () => {
  it("adds the column to a store at 30 and keeps its answers (SQLite)", async () => {
    const db = openDatabase(":memory:");
    await applySchema(db);
    const f = await insertFact(db, {
      content: "Acme ships on Thursdays",
      domain: "work",
      source_type: "conversation",
    });
    await recordFactCheck(db, { factId: f.id, answer: "confirmed" });
    await db.exec(`ALTER TABLE fact_checks DROP COLUMN applies_when`);
    await pragmaWrite(db, "user_version = 30");
    await applySchema(db);
    const rows = (await db.prepare(`SELECT answer, applies_when FROM fact_checks`).all()) as Array<{
      answer: string;
      applies_when: string | null;
    }>;
    expect(rows).toEqual([{ answer: "confirmed", applies_when: null }]);
    // Applying again is harmless.
    await pragmaWrite(db, "user_version = 30");
    await applySchema(db);
    await closeDatabase(db);
  });

  it("adds the column to a store at 30 (Postgres)", async () => {
    const db = await openPgliteDatabase();
    await db.exec(`ALTER TABLE fact_checks DROP COLUMN applies_when`);
    await db.prepare(`DELETE FROM schema_migrations`).run();
    await db.prepare(`INSERT INTO schema_migrations (version) VALUES (30)`).run();
    await applySchema(db);
    const f = await insertFact(db, {
      content: "Acme ships on Thursdays",
      domain: "work",
      source_type: "conversation",
    });
    await recordFactCheck(db, { factId: f.id, answer: "confirmed" });
    const row = (await db.prepare(`SELECT applies_when FROM fact_checks`).get()) as {
      applies_when: string | null;
    };
    expect(row.applies_when).toBeNull();
    await closeDatabase(db);
  }, 60_000);
});
