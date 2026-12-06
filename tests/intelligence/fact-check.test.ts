/**
 * The user's answer to a checked fact is a label, and it acts: confirmed is
 * strong evidence, denied retires the fact (kept, never returned), unsure
 * changes nothing. Corrections and changes are told apart on supersession,
 * and an unsettled supersession lowers both facts.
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
const { insertFactRelation } = await import("../../src/db/fact-relations.js");
const { recordFactCheck, checkCounts, FactNotCheckableError } = await import(
  "../../src/db/fact-checks.js"
);
const { getStats } = await import("../../src/db/stats.js");
const { formatStats } = await import("../../src/cli/query.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { hybridSearch } = await import("../../src/search/index.js");
const { getTopicContext } = await import("../../src/search/entity.js");
const { evidenceScore, assertAs, recomputeConfidence, ROUTE_PRIOR, DENIED_REPEAT_CAP, HEDGE_AT } =
  await import("../../src/intelligence/credence.js");
const { CHECK_FACT_DESCRIPTION } = await import("../../src/tools/fact-manager.js");
const { SUPERSESSION_BASES, PROVIDER_SUPERSESSION_BASES, isReplacementBasis } = await import(
  "../../src/types/data.js"
);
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

    it("lowers both facts when a supersession could not be settled", async () => {
      const a = await relayedFact("Robin leads the payments team");
      const b = await relayedFact("Robin leads the platform team");
      const session = await createSession(db, { source_tool: "test", project: null });
      const candidate = await insertSessionFact(db, {
        session_id: session.id,
        content: "Robin leads the platform team",
      });
      await insertFactRelation(db, {
        consolidationId: "run-1",
        factId: b,
        relatedFactId: a,
        sessionFactId: candidate!.id,
        kind: "kept_alongside",
        contextVerdict: "not_comparable",
        factProject: null,
        candidateProject: null,
        basis: "uncertain",
        reason: "could not tell",
        decidedBy: null,
      });
      await recomputeConfidence(db, [a, b]);
      const disputed = evidenceScore({ route: "relayed", given: null, evidence: new Set(["disputed"]) });
      expect(disputed).toBeLessThan(ROUTE_PRIOR.relayed);
      expect((await getFact(db, a))!.confidence).toBeCloseTo(disputed);
      expect((await getFact(db, b))!.confidence).toBeCloseTo(disputed);

      // The user confirms one side: its dispute is settled.
      const confirmed = await recordFactCheck(db, { factId: a, answer: "confirmed" });
      expect(confirmed.fact.confidence).toBeCloseTo(
        evidenceScore({ route: "relayed", given: null, evidence: new Set(["user_confirmed"]) }),
      );
      // The user denies the other side: it is retired, and the dispute ends
      // for the fact that remains.
      await recordFactCheck(db, { factId: b, answer: "denied" });
      expect((await getFact(db, a))!.confidence).toBeCloseTo(confirmed.fact.confidence);
    });

    it("ends a dispute when consolidation supersedes one side", async () => {
      const a = await relayedFact("Robin's team sits on floor two");
      const b = await relayedFact("Robin's team sits on floor three");
      const session = await createSession(db, { source_tool: "test", project: null });
      const candidate = await insertSessionFact(db, {
        session_id: session.id,
        content: "Robin's team sits on floor three",
      });
      await insertFactRelation(db, {
        consolidationId: "run-0",
        factId: b,
        relatedFactId: a,
        sessionFactId: candidate!.id,
        kind: "kept_alongside",
        contextVerdict: "not_comparable",
        factProject: null,
        candidateProject: null,
        basis: "uncertain",
        reason: "could not tell",
        decidedBy: null,
      });
      await recomputeConfidence(db, [a, b]);
      expect((await getFact(db, a))!.confidence).toBeLessThan(ROUTE_PRIOR.relayed);

      // A later run supersedes b: the dispute ends for a, which is rescored.
      await db.prepare(`UPDATE session_facts SET consolidation_id = 'run-0'`).run();
      await insertSessionFact(db, {
        session_id: session.id,
        content: "Robin's team moved to floor four",
        source_origin: "explicit",
      });
      const base = createHeuristicProvider(PERSONAL_VOCABULARY);
      const provider = {
        ...base,
        detectSupersession: async () => ({
          existingFactId: b,
          reason: "moved",
          basis: "change" as const,
          source_quality: "heuristic" as const,
        }),
      };
      const run = await consolidate(db, provider, undefined, null, integrateOnly);
      expect(run.supersessions).toBe(1);
      expect((await getFact(db, b))!.status).toBe("superseded");
      expect((await getFact(db, a))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
    });

    it("ends a dispute when one side is retired, for the side that remains", async () => {
      const a = await relayedFact("Robin works from Leeds");
      const b = await relayedFact("Robin works from York");
      const session = await createSession(db, { source_tool: "test", project: null });
      const candidate = await insertSessionFact(db, { session_id: session.id, content: "Robin works from York" });
      await insertFactRelation(db, {
        consolidationId: "run-1",
        factId: b,
        relatedFactId: a,
        sessionFactId: candidate!.id,
        kind: "kept_alongside",
        contextVerdict: "not_comparable",
        factProject: null,
        candidateProject: null,
        basis: "uncertain",
        reason: "could not tell",
        decidedBy: null,
      });
      await recomputeConfidence(db, [a, b]);
      expect((await getFact(db, a))!.confidence).toBeLessThan(ROUTE_PRIOR.relayed);
      await recordFactCheck(db, { factId: b, answer: "denied" });
      expect((await getFact(db, a))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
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
