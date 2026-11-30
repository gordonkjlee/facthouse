/**
 * Confidence is an evidence score derived from the rows a store holds.
 * Starting score by how the claim could be known, evidence in a fixed order,
 * a caller's value can only lower, rerunning never inflates, and fetched
 * content earns nothing.
 *
 * Synthetic fixtures only — Alex / Acme / Robin. Runs on SQLite and PGlite.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase, pragmaWrite } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact, linkFactSource } = await import("../../src/db/session-facts.js");
const { insertFact, getFact } = await import("../../src/db/facts.js");
const { createSource } = await import("../../src/db/sources.js");
const { insertInference, validateInference } = await import("../../src/db/inferences.js");
const { insertFactRelation } = await import("../../src/db/fact-relations.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { hybridSearch } = await import("../../src/search/index.js");
const { lookupNamedSubject } = await import("../../src/search/entity.js");
const { isAssentLine } = await import("../../src/intelligence/backing.js");
const {
  evidenceScore,
  assertAs,
  recomputeConfidence,
  ROUTE_PRIOR,
  EVIDENCE_WEIGHT,
  STATE_AT,
  HEDGE_AT,
  MAX_SCORE,
} = await import("../../src/intelligence/credence.js");
const { openPgliteDatabase } = await import("../helpers/pglite-store.js");

const integrateOnly = { copy: false, extract: false, integrate: true } as const;

describe("evidence score (pure)", () => {
  const one = (kind: keyof typeof EVIDENCE_WEIGHT) =>
    evidenceScore({ route: "relayed", given: null, evidence: new Set([kind]) });

  it("orders the evidence: local read > other person elsewhere > user restates > same thread > other project > assent", () => {
    const order = [
      one("local_observation"),
      one("other_person_elsewhere"),
      one("user_restates"),
      one("other_person_same_thread"),
      one("same_speaker_other_project"),
      one("assent"),
      evidenceScore({ route: "relayed", given: null, evidence: new Set() }),
    ];
    for (let i = 1; i < order.length; i++) expect(order[i - 1]).toBeGreaterThan(order[i]!);
  });

  it("starts the user about themselves above a relayed claim, in different bands", () => {
    const self = evidenceScore({ route: "self", given: null, evidence: new Set() });
    const relayed = evidenceScore({ route: "relayed", given: null, evidence: new Set() });
    expect(self).toBeCloseTo(ROUTE_PRIOR.self);
    expect(relayed).toBeCloseTo(ROUTE_PRIOR.relayed);
    expect(assertAs(self)).toBe("state");
    expect(assertAs(relayed)).toBe("hedge");
  });

  it("lets a given value lower the start and never raise it", () => {
    expect(evidenceScore({ route: "relayed", given: 0.4, evidence: new Set() })).toBeCloseTo(0.4);
    expect(evidenceScore({ route: "relayed", given: 0.99, evidence: new Set() })).toBeCloseTo(
      ROUTE_PRIOR.relayed,
    );
    expect(assertAs(0.4)).toBe("ask");
  });

  it("never reaches certainty", () => {
    const all = new Set(Object.keys(EVIDENCE_WEIGHT) as Array<keyof typeof EVIDENCE_WEIGHT>);
    expect(evidenceScore({ route: "self", given: null, evidence: all })).toBeLessThanOrEqual(MAX_SCORE);
  });

  it("bands at the stated thresholds", () => {
    expect(assertAs(STATE_AT)).toBe("state");
    expect(assertAs(STATE_AT - 0.001)).toBe("hedge");
    expect(assertAs(HEDGE_AT)).toBe("hedge");
    expect(assertAs(HEDGE_AT - 0.001)).toBe("ask");
    expect(assertAs(null)).toBe("ask");
  });

  it("does not count an acknowledgement as agreement", () => {
    expect(isAssentLine("yes")).toBe(true);
    expect(isAssentLine("ok")).toBe(false);
    expect(isAssentLine("Okay.")).toBe(false);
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

    async function capture(content: string, confidence?: number) {
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertSessionFact(db, {
        session_id: session.id,
        content,
        source_origin: "explicit",
        ...(confidence !== undefined ? { confidence } : {}),
      });
    }

    async function scoreOf(content: string): Promise<number> {
      const row = (await db
        .prepare(`SELECT confidence FROM facts WHERE content = ?`)
        .get(content)) as { confidence: number } | undefined;
      expect(row).toBeTruthy();
      return Number(row!.confidence);
    }

    /**
     * A fact first said by `role`, then a backing line of `kind` in the same
     * conversation. Built from rows, as extract would leave them.
     */
    async function backed(opts: {
      content: string;
      role: "user" | "assistant";
      backing?: {
        kind: "assent" | "observation" | "restatement";
        role: "user" | "assistant" | "tool";
        /** Calls listed before the result, in order (parallel tool use lists several). */
        tools?: string[];
        speaker?: string;
      };
    }): Promise<string> {
      const session = await createSession(db, { source_tool: "test", project: null });
      const said = await insertEvent(db, {
        mcp_session_id: session.id,
        event_type: "message",
        role: opts.role,
        content: opts.content,
      });
      const sf = await insertSessionFact(db, {
        session_id: session.id,
        content: opts.content,
        source_origin: "inferred",
        speaker_role: opts.role,
      });
      await linkFactSource(db, { session_fact_id: sf!.id, event_id: said.id, extraction_type: "primary" });
      if (opts.backing) {
        for (const tool of opts.backing.tools ?? []) {
          await insertEvent(db, {
            mcp_session_id: session.id,
            event_type: "tool_call",
            role: "assistant",
            content: JSON.stringify({ name: tool, input: {} }),
          });
        }
        const line = await insertEvent(db, {
          mcp_session_id: session.id,
          event_type: opts.backing.role === "tool" ? "tool_result" : "message",
          role: opts.backing.role,
          content: opts.backing.kind === "assent" ? "yes" : opts.content,
          ...(opts.backing.speaker ? { speaker: opts.backing.speaker } : {}),
        });
        await linkFactSource(db, {
          session_fact_id: sf!.id,
          event_id: line.id,
          extraction_type: opts.backing.kind,
        });
      }
      const source = await createSource(db, {
        type: "session-fact",
        metadata: { session_fact_id: sf!.id, session_id: session.id },
      });
      const fact = await insertFact(db, {
        content: opts.content,
        domain: "work",
        source_type: "conversation",
        source_id: source.id,
        session_id: session.id,
        speaker_role: opts.role,
      });
      await recomputeConfidence(db, [fact.id]);
      return fact.id;
    }

    it("states the user's own fact and hedges what the assistant said", async () => {
      await capture("The user is allergic to shellfish");
      const result = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY), undefined, null, integrateOnly);
      expect(result.factsIntegrated).toBe(1);
      expect(await scoreOf("The user is allergic to shellfish")).toBeCloseTo(ROUTE_PRIOR.self);

      const id = await backed({ content: "Acme's data team uses dbt", role: "assistant" });
      expect((await getFact(db, id))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);

      const search = await hybridSearch(db, "shellfish");
      expect(search.results[0]?.assert_as).toBe("state");
      const dbt = await hybridSearch(db, "dbt");
      expect(dbt.results[0]?.assert_as).toBe("hedge");
    });

    it("tells a named-subject read how to use each fact", async () => {
      await capture("Alex's sister Robin lives in Leeds");
      await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY), undefined, null, integrateOnly);
      const lookup = await lookupNamedSubject(db, "Robin");
      expect(lookup.facts.length).toBeGreaterThan(0);
      for (const fact of lookup.facts) expect(fact.assert_as).toBe(assertAs(fact.confidence));
      expect(lookup.facts.some((f) => f.content.includes("Robin"))).toBe(true);
    });

    it("asks about a fact the caller hedged", async () => {
      await capture("The user might be vegetarian", 0.4);
      await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY), undefined, null, integrateOnly);
      expect(await scoreOf("The user might be vegetarian")).toBeCloseTo(0.4);
      const search = await hybridSearch(db, "vegetarian");
      expect(search.results[0]?.assert_as).toBe("ask");
    });

    it("counts a local file read and not fetched content", async () => {
      const local = await backed({
        content: "Acme's warehouse is Snowflake",
        role: "assistant",
        backing: { kind: "observation", role: "tool", tools: ["Read"] },
      });
      const fetched = await backed({
        content: "Acme's warehouse is BigQuery",
        role: "assistant",
        backing: { kind: "observation", role: "tool", tools: ["WebFetch"] },
      });
      expect((await getFact(db, local))!.confidence).toBeCloseTo(
        evidenceScore({ route: "relayed", given: null, evidence: new Set(["local_observation"]) }),
      );
      expect((await getFact(db, fetched))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
    });

    it("gives no local-read credit when a fetch ran alongside the read", async () => {
      // Parallel calls: fetch, read, then the fetch's result. The nearest call
      // is the read, but this result is the fetch's.
      const id = await backed({
        content: "Acme's warehouse is Redshift",
        role: "assistant",
        backing: { kind: "observation", role: "tool", tools: ["WebFetch", "Read"] },
      });
      expect((await getFact(db, id))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
    });

    it("does not count one remark captured by a client and by extract as a second person", async () => {
      // The client captured it with no source line; extract later read the
      // same remark from the transcript, with the speaker known.
      const mcp = await createSession(db, { source_tool: "test", project: null });
      const client = await createSession(db, { source_tool: "test", project: null });
      const captured = await insertSessionFact(db, {
        session_id: mcp.id,
        content: "Alex's sister is Robin",
        source_origin: "explicit",
      });
      const extracted = await insertSessionFact(db, {
        session_id: client.id,
        content: "Alex's sister is Robin",
        source_origin: "inferred",
        speaker_role: "user",
      });
      const source = await createSource(db, {
        type: "session-fact",
        metadata: { session_fact_id: captured!.id, session_id: mcp.id },
      });
      const fact = await insertFact(db, {
        content: "Alex's sister is Robin",
        domain: "people",
        source_type: "conversation",
        source_id: source.id,
        session_id: mcp.id,
      });
      await insertFactRelation(db, {
        consolidationId: "run-1",
        factId: fact.id,
        relatedFactId: null,
        sessionFactId: extracted!.id,
        kind: "corroborated_by",
        contextVerdict: "not_comparable",
        factProject: null,
        candidateProject: null,
        basis: null,
        reason: "restatement",
        decidedBy: null,
      });
      await recomputeConfidence(db, [fact.id]);
      expect((await getFact(db, fact.id))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
    });

    it("counts the user confirming and not the assistant echoing", async () => {
      const confirmed = await backed({
        content: "Acme ships on Thursdays",
        role: "assistant",
        backing: { kind: "restatement", role: "user" },
      });
      const echoed = await backed({
        content: "Robin leads the payments team",
        role: "user",
        // A named assistant line is still an echo, not another person.
        backing: { kind: "restatement", role: "assistant", speaker: "Helper" },
      });
      expect((await getFact(db, confirmed))!.confidence).toBeCloseTo(
        evidenceScore({ route: "relayed", given: null, evidence: new Set(["user_restates"]) }),
      );
      expect((await getFact(db, echoed))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
    });

    it("gives the same score however often it is recomputed", async () => {
      const id = await backed({
        content: "Acme's on-call rota is weekly",
        role: "assistant",
        backing: { kind: "assent", role: "user" },
      });
      const first = (await getFact(db, id))!.confidence;
      await recomputeConfidence(db, [id, id]);
      await recomputeConfidence(db, [id]);
      expect((await getFact(db, id))!.confidence).toBe(first);
    });

    it("scores an owner-confirmed inference as the owner's own word", async () => {
      const evidence = await insertFact(db, {
        content: "The user replies tersely at work",
        domain: "preferences",
        source_type: "conversation",
      });
      const inference = await insertInference(db, {
        hypothesis: "The user prefers terse replies at work",
        evidence_fact_ids: [evidence.id],
      });
      const { fact } = await validateInference(db, { id: inference.id, confirmed: true });
      expect(fact!.confidence).toBeCloseTo(ROUTE_PRIOR.self);
    });
  });
}

suite("evidence score in a store (SQLite)", async () => {
  const db = openDatabase(":memory:");
  await applySchema(db);
  return db;
});

suite("evidence score in a store (PGlite)", () => openPgliteDatabase());

describe("upgrading a store", () => {
  let db: Db;
  afterEach(async () => {
    if (db) await closeDatabase(db);
  });

  it("clears the old capture default so it is not read as a hedge", async () => {
    db = openDatabase(":memory:");
    await applySchema(db);
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, {
      session_id: session.id,
      content: "The user is allergic to shellfish",
      source_origin: "explicit",
      confidence: 0.7,
    });
    await pragmaWrite(db, "user_version = 27");
    await applySchema(db);
    const row = (await db.prepare(`SELECT confidence FROM session_facts`).get()) as {
      confidence: number | null;
    };
    expect(row.confidence).toBeNull();
  });

  it("rescores on Postgres too", async () => {
    db = await openPgliteDatabase();
    const inflated = await insertFact(db, {
      content: "Alex prefers terse replies",
      domain: "preferences",
      source_type: "conversation",
      confidence: 1.0,
    });
    // A store last opened at schema 27.
    await db.prepare(`DELETE FROM schema_migrations`).run();
    await db.prepare(`INSERT INTO schema_migrations (version) VALUES (27)`).run();
    await applySchema(db);
    expect((await getFact(db, inflated.id))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
  }, 60_000);

  it("rescores facts the old +0.1 had inflated, with no model calls", async () => {
    db = openDatabase(":memory:");
    await applySchema(db);
    const inflated = await insertFact(db, {
      content: "Alex prefers terse replies",
      domain: "preferences",
      source_type: "conversation",
      confidence: 1.0,
    });
    await pragmaWrite(db, "user_version = 27");
    await applySchema(db);
    expect((await getFact(db, inflated.id))!.confidence).toBeCloseTo(ROUTE_PRIOR.relayed);
  });
});
