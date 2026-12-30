/**
 * Integrate makes bounded, committed progress. A run claims at most
 * INTEGRATE_BATCH_FACTS waiting session facts at a time (oldest said first),
 * commits them, and claims the next batch; a stop keeps every committed
 * batch and returns only the batch in hand; the next run carries on from
 * there. An automatic run hands integrate to a waiting person's run at the
 * next batch boundary.
 *
 * Synthetic fixtures only — Alex / Robin / Acme.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { ConsolidateAbortError } = await import("../../src/intelligence/abort.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { takeStep, slotState, releaseRun } = await import("../../src/db/consolidation-lock.js");
const stepsModule = await import("../../src/intelligence/steps.js");
const { stepsBusyLines } = await import("../../src/intelligence/steps-busy.js");
const { afterRunLines } = await import("../../src/cli/after-run.js");
const { mcpConsolidatePayload } = await import("../../src/tools/fact-manager.js");
const { lastHeardByFactId } = await import("../../src/db/fact-relations.js");
const { recomputeConfidence } = await import("../../src/intelligence/credence.js");

const INTEGRATE_ONLY = { copy: false, extract: false, integrate: true } as const;
/** The one definition of the batch size; undefined before the fix. */
const CAP = (stepsModule as { INTEGRATE_BATCH_FACTS?: number }).INTEGRATE_BATCH_FACTS as number;
/** More waiting facts than two batches, fewer than three (not derived from CAP, so the test runs before the fix). */
const WAITING = 130;
/** A reconcile call inside the second batch (not derived from CAP, for the same reason). */
const STOP_AT = 60;

type Provider = ReturnType<typeof createHeuristicProvider>;

function heuristic(): Provider {
  return createHeuristicProvider(PERSONAL_VOCABULARY);
}

async function count(db: Db, sql: string, ...params: unknown[]): Promise<number> {
  const row = (await db.prepare(sql).get(...params)) as Record<string, number | string | bigint>;
  return Number(Object.values(row)[0]);
}

/** Session facts a run has claimed and not committed (no consolidations row). */
const IN_FLIGHT = `SELECT COUNT(*) AS n FROM session_facts sf
  WHERE sf.consolidation_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM consolidations c WHERE c.id = sf.consolidation_id)`;
const PENDING = `SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`;
const FACTS = `SELECT COUNT(*) AS n FROM facts`;

async function setCreated(db: Db, content: string, at: string): Promise<void> {
  await db.prepare(`UPDATE session_facts SET created_at = ? WHERE content = ?`).run(at, content);
}

/** `n` distinct facts, 20 per conversation, said one minute apart in creation order. */
async function seed(db: Db, n: number): Promise<void> {
  let sessionId = "";
  const start = Date.parse("2026-03-01T09:00:00.000Z");
  for (let i = 0; i < n; i++) {
    if (i % 20 === 0) sessionId = (await createSession(db, { source_tool: "test", project: null })).id;
    await insertSessionFact(db, {
      session_id: sessionId,
      content: `Alex visited Acme site ${i} with colleague Robin${i}`,
      said_at: new Date(start + i * 60_000).toISOString(),
    });
  }
}

/** A provider whose reconcile reports each call (and may act at a given call). */
function watched(onReconcile: (call: number) => Promise<void> | void): Provider {
  const base = heuristic();
  let calls = 0;
  return {
    ...base,
    reconcile: async (...args: Parameters<Provider["reconcile"]>) => {
      calls += 1;
      await onReconcile(calls);
      return base.reconcile(...args);
    },
  };
}

describe("integrate in bounded, committed batches", () => {
  let db: Db;
  beforeEach(async () => {
    db = await openDatabase(":memory:");
    await applySchema(db);
  });
  afterEach(async () => {
    if (db) await closeDatabase(db);
  });

  it("claims at most INTEGRATE_BATCH_FACTS waiting facts at a time and integrates them all", async () => {
    await seed(db, WAITING);
    let mostInFlight = 0;
    const provider = watched(async () => {
      mostInFlight = Math.max(mostInFlight, await count(db, IN_FLIGHT));
    });
    const result = await consolidate(db, provider, undefined, null, INTEGRATE_ONLY);

    expect(mostInFlight).toBeGreaterThan(0);
    expect(mostInFlight).toBeLessThan(WAITING);
    expect(mostInFlight).toBeLessThanOrEqual(CAP);
    expect(result.factsIntegrated).toBe(WAITING);
    expect(await count(db, FACTS)).toBe(WAITING);
    expect(await count(db, PENDING)).toBe(0);
    // One committed row per batch.
    expect(await count(db, `SELECT COUNT(*) AS n FROM consolidations WHERE facts_in > 0`)).toBe(
      Math.ceil(WAITING / CAP),
    );
  });

  it("a stop mid-backlog keeps every committed batch and returns only the batch in hand", async () => {
    await seed(db, WAITING);
    const stop = new AbortController();
    const provider = watched((call) => {
      // Inside the second batch.
      if (call === STOP_AT) stop.abort();
    });
    let thrown: unknown;
    try {
      await consolidate(db, provider, undefined, null, INTEGRATE_ONLY, { abort: stop.signal });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConsolidateAbortError);
    expect(await count(db, FACTS)).toBeGreaterThan(0);
    expect(STOP_AT).toBeGreaterThan(CAP);
    expect(await count(db, FACTS)).toBe(CAP);
    expect(await count(db, PENDING)).toBe(WAITING - CAP);
    expect(await count(db, IN_FLIGHT)).toBe(0);
    const partial = (thrown as InstanceType<typeof ConsolidateAbortError>).partial;
    expect(partial?.factsIntegrated).toBe(CAP);
    expect(partial?.pendingFacts).toBe(WAITING - CAP);
  });

  it("the next run carries on from where a stopped run ended", async () => {
    await seed(db, WAITING);
    const stop = new AbortController();
    await expect(
      consolidate(db, watched((call) => { if (call === STOP_AT) stop.abort(); }), undefined, null, INTEGRATE_ONLY, {
        abort: stop.signal,
      }),
    ).rejects.toBeInstanceOf(ConsolidateAbortError);
    expect(await count(db, FACTS)).toBeGreaterThan(0);
    expect(await count(db, FACTS)).toBe(CAP);

    let calls = 0;
    const next = await consolidate(db, watched(() => { calls += 1; }), undefined, null, INTEGRATE_ONLY);
    expect(calls).toBe(WAITING - CAP);
    expect(next.factsIntegrated).toBe(WAITING - CAP);
    expect(await count(db, FACTS)).toBe(WAITING);
    expect(await count(db, `SELECT COUNT(DISTINCT content) AS n FROM facts`)).toBe(WAITING);
  });

  it("recovers a stopped engine's claim on every waiting fact, then takes it in batches", async () => {
    await seed(db, WAITING);
    // An older engine's pass claimed everything and its server stopped: no run row.
    await db.prepare(`UPDATE session_facts SET consolidation_id = 'stopped-older-run'`).run();
    expect(await count(db, PENDING)).toBe(0);
    let mostInFlight = 0;
    const provider = watched(async () => {
      mostInFlight = Math.max(mostInFlight, await count(db, IN_FLIGHT));
    });
    const result = await consolidate(db, provider, undefined, null, INTEGRATE_ONLY);
    expect(mostInFlight).toBeLessThan(WAITING);
    expect(mostInFlight).toBeLessThanOrEqual(CAP);
    expect(result.recoveredClaims).toBe(WAITING);
    expect(await count(db, FACTS)).toBe(WAITING);
  });

  it("takes the oldest said first across batches, so a later replacement still replaces", async () => {
    // Created first, said last.
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, {
      session_id: session.id,
      content: "The user sold the Fiat",
      said_at: "2026-03-10T09:00:00.000Z",
    });
    for (let i = 0; i < CAP - 1; i++) {
      await insertSessionFact(db, {
        session_id: session.id,
        content: `Alex visited Acme site ${i} with colleague Robin${i}`,
        said_at: new Date(Date.parse("2026-02-01T09:00:00.000Z") + i * 60_000).toISOString(),
      });
    }
    // Created last, said first.
    await insertSessionFact(db, {
      session_id: session.id,
      content: "The user drives a Fiat",
      said_at: "2026-01-01T09:00:00.000Z",
    });
    expect(await count(db, PENDING)).toBe(CAP + 1);

    const base = heuristic();
    const provider: Provider = {
      ...base,
      detectSupersessionBatch: undefined,
      supersessionBatchLimit: undefined,
      detectSupersession: async (newFact, existing) => {
        if (!newFact.content.includes("sold the Fiat")) return null;
        const target = existing.find((f) => f.content.includes("drives a Fiat"));
        return target
          ? { existingFactId: target.id, reason: "sold it", basis: "change", source_quality: "heuristic" }
          : null;
      },
    };
    await consolidate(db, provider, undefined, null, INTEGRATE_ONLY);

    const fiat = (await db
      .prepare(`SELECT is_latest, superseded_by FROM facts WHERE content = 'The user drives a Fiat'`)
      .get()) as { is_latest: number; superseded_by: string | null } | undefined;
    expect(fiat).toBeDefined();
    expect(fiat!.superseded_by).not.toBeNull();
    expect(Number(fiat!.is_latest)).toBe(0);
  });

  it("an automatic run hands integrate to a waiting person's run at the next batch boundary", async () => {
    await seed(db, WAITING);
    let posted = false;
    const provider = watched(async () => {
      if (posted) return;
      posted = true;
      // The person's run asks while the server's run integrates its first batch.
      const asked = await takeStep(db, "person-run", "integrate", "cli");
      expect("wait" in asked).toBe(true);
    });
    try {
      const result = await consolidate(db, provider, undefined, null, INTEGRATE_ONLY, { trigger: "scheduler" });
      expect(posted).toBe(true);
      expect(result.factsIntegrated).toBeLessThan(WAITING);
      expect(result.factsIntegrated).toBe(CAP);
      expect(result.stepsBusy).toEqual(
        expect.arrayContaining([expect.objectContaining({ step: "integrate", reason: "handed-over" })]),
      );
      expect(stepsBusyLines(result.stepsBusy ?? [])).toContain(
        "Handed integrate to the consolidate run you started, after the batch in hand.",
      );
      expect(await count(db, FACTS)).toBe(CAP);
      expect(await count(db, PENDING)).toBe(WAITING - CAP);
      expect(await slotState(db, "person-run", "integrate", "cli")).toBe("own");
    } finally {
      await releaseRun(db, "person-run");
    }
  });
  it("integrates only what waited when it started; facts arriving meanwhile wait for the next run", async () => {
    await seed(db, WAITING);
    const arrivals = await createSession(db, { source_tool: "test", project: null });
    let added = 0;
    const provider = watched(async () => {
      // Bounded, so a run that never stops claiming fails here instead of hanging.
      if (added >= 3 * WAITING) return;
      added += 1;
      // As capture_fact, or another server's extract, would while this run integrates.
      await insertSessionFact(db, {
        session_id: arrivals.id,
        content: `Robin booked Acme room ${added} for the review`,
        source_origin: "inferred",
      });
    });
    const result = await consolidate(db, provider, undefined, null, INTEGRATE_ONLY);
    expect(result.factsIntegrated).toBe(WAITING);
    expect(added).toBe(WAITING);
    expect(await count(db, PENDING)).toBe(added);
  });

  it("a stop during a batch's summaries claims no further batch", async () => {
    await seed(db, WAITING);
    const stop = new AbortController();
    const base = heuristic();
    const provider: Provider = {
      ...base,
      summarise: async (...args: Parameters<Provider["summarise"]>) => {
        stop.abort();
        return base.summarise(...args);
      },
    };
    let thrown: unknown;
    try {
      await consolidate(db, provider, undefined, null, INTEGRATE_ONLY, { abort: stop.signal });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConsolidateAbortError);
    expect(await count(db, FACTS)).toBe(CAP);
    expect(await count(db, PENDING)).toBe(WAITING - CAP);
    expect(await count(db, IN_FLIGHT)).toBe(0);
  });

  it("a run that extracts and then integrates several batches writes one row per batch and no second row with its id", async () => {
    await seed(db, WAITING);
    const session = await createSession(db, { source_tool: "test", project: null });
    const { insertEvent } = await import("../../src/db/sessions.js");
    for (let i = 0; i < 3; i++) {
      await insertEvent(db, {
        mcp_session_id: session.id,
        event_type: "message",
        role: "user",
        content: `Alex said the Acme review number ${i} went well`,
      });
    }
    const result = await consolidate(
      db,
      heuristic(),
      { extraction: { enabled: true } } as never,
      null,
      { copy: false, extract: true, integrate: true },
    );
    expect(result.skipped).toBe(false);
    // Extract read the lines, so the run reaches the branch that records an extract-only row.
    expect(result.eventsExamined ?? 0).toBeGreaterThan(0);
    expect(result.factsIntegrated).toBe(WAITING);
    expect(await count(db, `SELECT COUNT(*) AS n FROM consolidations WHERE id = ?`, result.consolidationId)).toBe(1);
  });
  it("ends under inflow even when a waiting row carries a clock a day ahead", async () => {
    await seed(db, WAITING);
    const ahead = await createSession(db, { source_tool: "test", project: null });
    const row = await insertSessionFact(db, { session_id: ahead.id, content: "Robin moved the Acme review to Friday" });
    // As `import --from` copies a row from a store whose clock ran a day ahead.
    await db
      .prepare(`UPDATE session_facts SET created_at = ?, said_at = NULL WHERE id = ?`)
      .run(new Date(Date.now() + 86_400_000).toISOString(), row!.id);
    const arrivals = await createSession(db, { source_tool: "test", project: null });
    let added = 0;
    const provider = watched(async () => {
      // Bounded, so a run that never stops claiming fails here instead of hanging.
      if (added >= 3 * WAITING) return;
      added += 1;
      await insertSessionFact(db, {
        session_id: arrivals.id,
        content: `Robin booked Acme room ${added} for the review`,
        source_origin: "inferred",
      });
    });
    const result = await consolidate(db, provider, undefined, null, INTEGRATE_ONLY);
    // The run integrates as many facts as waited when it started, and ends.
    expect(result.factsIntegrated).toBe(WAITING + 1);
    expect(added).toBe(WAITING + 1);
  });

  it("orders facts said at the same time by when they were created, in one claim or across a cut", async () => {
    const supersedingProvider = (): Provider => {
      const base = heuristic();
      return {
        ...base,
        classifyFacts: async (facts) =>
          facts.map((f) => ({ id: f.id, content: f.content, domain: "general", subdomain: null })),
        detectSupersessionBatch: undefined,
        supersessionBatchLimit: undefined,
        detectSupersession: async (newFact, existing) => {
          if (!newFact.content.includes("sold the Fiat")) return null;
          const target = existing.find((f) => f.content.includes("drives a Fiat"));
          return target
            ? { existingFactId: target.id, reason: "sold it", basis: "change", source_quality: "heuristic" }
            : null;
        },
      };
    };
    const tie = "2026-03-01T09:00:00.000Z";
    const fiatIsCurrent = async (): Promise<number> => {
      const row = (await db
        .prepare(`SELECT is_latest FROM facts WHERE content = 'The user drives a Fiat'`)
        .get()) as { is_latest: number } | undefined;
      expect(row).toBeDefined();
      return Number(row!.is_latest);
    };

    // One claim: "drives" created first, "sold" second and hinted (a hint used
    // to put it first among facts said at the same time).
    const one = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, { session_id: one.id, content: "The user drives a Fiat", said_at: tie });
    await insertSessionFact(db, { session_id: one.id, content: "The user sold the Fiat", domain_hint: "general", said_at: tie });
    // Distinct creation times, whatever the clock's resolution.
    await setCreated(db, "The user drives a Fiat", "2026-03-01T09:00:00.001Z");
    await setCreated(db, "The user sold the Fiat", "2026-03-01T09:00:00.002Z");
    await consolidate(db, supersedingProvider(), undefined, null, INTEGRATE_ONLY);
    expect(await fiatIsCurrent()).toBe(0);
  });

  it("splits a said-time tie larger than a batch (a copied file's lines share one time)", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    // As Cursor lines carry no speech time: every fact has the file's time.
    for (let i = 0; i < WAITING; i++) {
      await insertSessionFact(db, {
        session_id: session.id,
        content: `Alex visited Acme site ${i} with colleague Robin${i}`,
        said_at: "2026-03-01T09:00:00.000Z",
      });
    }
    let mostInFlight = 0;
    const provider = watched(async () => {
      mostInFlight = Math.max(mostInFlight, await count(db, IN_FLIGHT));
    });
    const result = await consolidate(db, provider, undefined, null, INTEGRATE_ONLY);
    expect(mostInFlight).toBeGreaterThan(0);
    expect(mostInFlight).toBeLessThanOrEqual(CAP);
    expect(result.factsIntegrated).toBe(WAITING);
  });

  it("a capture that restates a fact a previous run stored is recorded as a restatement, never as corroboration", async () => {
    // A history import said in 2025, integrated first. Said by the assistant,
    // so a capture of the user's line would count as another person were it
    // ever read as evidence.
    const imported = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, {
      session_id: imported.id,
      content: "Alex is allergic to shellfish",
      source_origin: "inferred",
      speaker_role: "assistant",
      said_at: "2025-06-01T09:00:00.000Z",
    });
    await consolidate(db, heuristic(), undefined, null, INTEGRATE_ONLY);
    const fact = (await db
      .prepare(`SELECT id, confidence FROM facts WHERE content = 'Alex is allergic to shellfish'`)
      .get()) as { id: string; confidence: number };
    // The live capture of the same sentence, said in December, naming the
    // line it came from.
    const live = await createSession(db, { source_tool: "test", project: null });
    const line = await insertEvent(db, {
      mcp_session_id: live.id,
      event_type: "message",
      role: "user",
      content: "I am allergic to shellfish",
    });
    await insertSessionFact(db, {
      session_id: live.id,
      content: "Alex is allergic to shellfish",
      source_origin: "explicit",
      source_event_id: line.id,
      speaker_role: "user",
      importance: 0.95,
      said_at: "2026-12-20T09:00:00.000Z",
    });
    const result = await consolidate(db, heuristic(), undefined, null, INTEGRATE_ONLY);
    expect(await count(db, `SELECT COUNT(*) AS n FROM facts WHERE content = 'Alex is allergic to shellfish'`)).toBe(1);
    expect(await count(db, `SELECT COUNT(*) AS n FROM fact_relations WHERE fact_id = ? AND kind = 'restated'`, fact.id)).toBe(1);
    expect(await count(db, `SELECT COUNT(*) AS n FROM fact_relations WHERE fact_id = ? AND kind = 'corroborated_by'`, fact.id)).toBe(0);
    // A reason that cannot be read as corroboration.
    const reason = (await db.prepare(`SELECT reason FROM fact_relations WHERE kind = 'restated'`).get()) as { reason: string };
    expect(reason.reason).toBe("capture_repeat");
    expect(result.corroborations).toBe(0);
    // Recency only: not a decision a reader lists.
    expect(result.relations.map((r) => r.kind)).not.toContain("restated");
    // Not evidence: the score is what it was, and stays so when it is
    // recomputed from the evidence rows later.
    const after = (await db.prepare(`SELECT confidence FROM facts WHERE id = ?`).get(fact.id)) as { confidence: number };
    expect(Number(after.confidence)).toBeCloseTo(Number(fact.confidence));
    await recomputeConfidence(db, [fact.id]);
    const recomputed = (await db.prepare(`SELECT confidence FROM facts WHERE id = ?`).get(fact.id)) as {
      confidence: number;
    };
    expect(Number(recomputed.confidence)).toBeCloseTo(Number(fact.confidence));
    // Heard again: when it was last heard is the capture's said time.
    const heard = await lastHeardByFactId(db, [fact.id]);
    expect(heard.get(fact.id)).toBe("2026-12-20T09:00:00.000Z");
  });

  it("a capture that names no line and repeats a stored fact writes no row (an echo is not hearing it again)", async () => {
    const imported = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, {
      session_id: imported.id,
      content: "Alex is allergic to shellfish",
      source_origin: "inferred",
      said_at: "2025-06-01T09:00:00.000Z",
    });
    await consolidate(db, heuristic(), undefined, null, INTEGRATE_ONLY);
    const fact = (await db.prepare(`SELECT id FROM facts WHERE content = 'Alex is allergic to shellfish'`).get()) as {
      id: string;
    };
    const echo = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, {
      session_id: echo.id,
      content: "Alex is allergic to shellfish",
      source_origin: "explicit",
      said_at: "2026-12-20T09:00:00.000Z",
    });
    await consolidate(db, heuristic(), undefined, null, INTEGRATE_ONLY);
    expect(await count(db, `SELECT COUNT(*) AS n FROM facts WHERE content = 'Alex is allergic to shellfish'`)).toBe(1);
    expect(await count(db, `SELECT COUNT(*) AS n FROM fact_relations WHERE fact_id = ?`, fact.id)).toBe(0);
    expect((await lastHeardByFactId(db, [fact.id])).has(fact.id)).toBe(false);
  });

  it("a capture counts as naming its line only when the store holds that line and a person said it", async () => {
    const imported = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, {
      session_id: imported.id,
      content: "Alex is allergic to shellfish",
      source_origin: "inferred",
      said_at: "2025-06-01T09:00:00.000Z",
    });
    await consolidate(db, heuristic(), undefined, null, INTEGRATE_ONLY);
    const fact = (await db.prepare(`SELECT id FROM facts WHERE content = 'Alex is allergic to shellfish'`).get()) as {
      id: string;
    };
    const live = await createSession(db, { source_tool: "test", project: null });
    const assistantLine = await insertEvent(db, {
      mcp_session_id: live.id,
      event_type: "message",
      role: "assistant",
      content: "Noted: Alex is allergic to shellfish",
    });
    const capture = async (sourceEventId: string, at: string): Promise<void> => {
      await insertSessionFact(db, {
        session_id: (await createSession(db, { source_tool: "test", project: null })).id,
        content: "Alex is allergic to shellfish",
        source_origin: "explicit",
        source_event_id: sourceEventId,
        said_at: at,
      });
      await consolidate(db, heuristic(), undefined, null, INTEGRATE_ONLY);
    };
    const restated = () =>
      count(db, `SELECT COUNT(*) AS n FROM fact_relations WHERE fact_id = ? AND kind = 'restated'`, fact.id);

    // A line the store does not hold: no row, and the fact is not heard again.
    await capture("no-such-line", "2026-12-20T09:00:00.000Z");
    expect(await restated()).toBe(0);
    expect((await lastHeardByFactId(db, [fact.id])).has(fact.id)).toBe(false);
    // The assistant's own line: no row.
    await capture(assistantLine.id, "2026-12-21T09:00:00.000Z");
    expect(await restated()).toBe(0);
    expect((await lastHeardByFactId(db, [fact.id])).has(fact.id)).toBe(false);
    // A line the user said: one row.
    const userLine = await insertEvent(db, {
      mcp_session_id: live.id,
      event_type: "message",
      role: "user",
      content: "I am allergic to shellfish",
    });
    await capture(userLine.id, "2026-12-22T09:00:00.000Z");
    expect(await restated()).toBe(1);
    expect(await count(db, `SELECT COUNT(*) AS n FROM facts WHERE content = 'Alex is allergic to shellfish'`)).toBe(1);
  });

  it("the same restatement rule holds inside one batch and across a cut", async () => {
    // Inside one claim: the extracted fact was written first and wins; the
    // capture of the same sentence is its restatement.
    const one = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, {
      session_id: one.id,
      content: "Robin works at Acme",
      source_origin: "inferred",
      said_at: "2026-03-01T09:00:00.000Z",
    });
    const two = await createSession(db, { source_tool: "test", project: null });
    const line = await insertEvent(db, {
      mcp_session_id: two.id,
      event_type: "message",
      role: "user",
      content: "Robin works at Acme now",
    });
    await insertSessionFact(db, {
      session_id: two.id,
      content: "Robin works at Acme",
      source_origin: "explicit",
      source_event_id: line.id,
      said_at: "2026-03-01T10:00:00.000Z",
    });
    await consolidate(db, heuristic(), undefined, null, INTEGRATE_ONLY);
    const fact = (await db.prepare(`SELECT id FROM facts WHERE content = 'Robin works at Acme'`).get()) as {
      id: string;
    };
    expect(await count(db, `SELECT COUNT(*) AS n FROM facts WHERE content = 'Robin works at Acme'`)).toBe(1);
    expect(await count(db, `SELECT COUNT(*) AS n FROM fact_relations WHERE fact_id = ? AND kind = 'restated'`, fact.id)).toBe(1);
    expect(await count(db, `SELECT COUNT(*) AS n FROM fact_relations WHERE kind = 'corroborated_by'`)).toBe(0);
  });

  it("an exact-wording duplicate split by a cut stays one current fact", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    // The second copy in a conversation of its own (one conversation holds a wording once).
    const later = await createSession(db, { source_tool: "test", project: null });
    for (let i = 0; i < WAITING; i++) {
      await insertSessionFact(db, {
        session_id: i === 70 ? later.id : session.id,
        content: i === 0 || i === 70 ? "Alex prefers green tea in the morning" : `Alex visited Acme site ${i} with colleague Robin${i}`,
        source_origin: "inferred",
        said_at: new Date(Date.parse("2026-03-01T09:00:00.000Z") + i * 60_000).toISOString(),
      });
    }
    // A model that classifies the second copy elsewhere and answers add:
    // only a wording check across every domain catches it.
    const base = heuristic();
    let seen = 0;
    const provider: Provider = {
      ...base,
      classifyFacts: async (facts) =>
        facts.map((f) => {
          const tea = f.content.includes("green tea");
          if (tea) seen += 1;
          return { id: f.id, content: f.content, domain: tea && seen > 1 ? "health" : "preferences", subdomain: null };
        }),
      reconcile: async () => ({ kind: "add" }),
    };
    await consolidate(db, provider, undefined, null, INTEGRATE_ONLY);
    expect(seen).toBe(2);
    expect(
      await count(db, `SELECT COUNT(*) AS n FROM facts WHERE content = 'Alex prefers green tea in the morning' AND is_latest = 1`),
    ).toBe(1);
  });

  it("chains a conversation's summary from one batch to the next", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    for (let i = 0; i < WAITING; i++) {
      await insertSessionFact(db, {
        session_id: session.id,
        content: `Alex visited Acme site ${i} with colleague Robin${i}`,
        said_at: new Date(Date.parse("2026-02-01T09:00:00.000Z") + i * 60_000).toISOString(),
      });
    }
    const priors: Array<string | null> = [];
    const base = heuristic();
    const provider: Provider = {
      ...base,
      summarise: async (_facts, _integrated, prior) => {
        priors.push(prior);
        return { summary: `Summary ${priors.length}`, openThreads: [] };
      },
    };
    await consolidate(db, provider, undefined, null, INTEGRATE_ONLY);
    expect(priors).toEqual([null, "Summary 1", "Summary 2"]);
  });

  it("a lost step after a committed batch keeps it and says so on every surface", async () => {
    await seed(db, WAITING);
    const base = heuristic();
    let stolen = false;
    const provider: Provider = {
      ...base,
      summarise: async (...args: Parameters<Provider["summarise"]>) => {
        if (!stolen) {
          stolen = true;
          // Another engine takes the whole lease while this run summarises batch 1.
          await db.prepare(`UPDATE consolidation_lock SET holder = ? WHERE id = 1`).run("other-run");
        }
        return base.summarise(...args);
      },
    };
    try {
      const result = await consolidate(db, provider, undefined, null, INTEGRATE_ONLY);
      expect(stolen).toBe(true);
      expect(await count(db, FACTS)).toBe(CAP);
      expect(await count(db, IN_FLIGHT)).toBe(0);
      expect(result.skipped).toBe(false);
      expect(result.factsIntegrated).toBe(CAP);
      expect(result.stepsBusy).toEqual([expect.objectContaining({ step: "integrate", reason: "lost" })]);
      const lines = afterRunLines(
        result,
        { steps: { ...INTEGRATE_ONLY }, extractLimit: undefined, choice: "run" },
        "/home/alex/.facthouse",
      ).map((l) => l.text);
      expect(lines).toContain("Integrate lost its step to another run and stopped; the batches it committed are kept.");
      expect(lines).toContain(`${WAITING - CAP} facts still pending integration.`);
      // An all-steps run with lines left offers no command that integrates.
      const all = afterRunLines(
        { ...result, eventsRemaining: 120 },
        { steps: { copy: true, extract: true, integrate: true }, extractLimit: undefined, choice: "run" },
        "/home/alex/.facthouse",
      ).map((l) => l.text);
      expect(all.some((t) => t.includes("consolidate --copy --extract --all"))).toBe(true);
      expect(all.some((t) => /consolidate --all|--integrate/.test(t))).toBe(false);
      // The assistant reads the same news.
      const payload = mcpConsolidatePayload(result);
      expect(payload.steps_busy).toEqual([expect.objectContaining({ step: "integrate", reason: "lost" })]);
      expect(payload.facts_integrated).toBe(CAP);
    } finally {
      await db.prepare(`DELETE FROM consolidation_lock`).run();
    }
  });

  it("a lost step names the run that took it", async () => {
    await seed(db, WAITING);
    const base = heuristic();
    let stolen = false;
    const provider: Provider = {
      ...base,
      summarise: async (...args: Parameters<Provider["summarise"]>) => {
        if (!stolen) {
          stolen = true;
          // A consolidate run the person started takes integrate's slot.
          const row = (await db.prepare(`SELECT holder FROM consolidation_lock WHERE id = 1`).get()) as { holder: string };
          const doc = JSON.parse(row.holder) as { steps: Record<string, Record<string, unknown>> };
          const now = new Date().toISOString();
          doc.steps.integrate = { ...doc.steps.integrate, id: "person-run", by: "cli", since: now, at: now };
          await db.prepare(`UPDATE consolidation_lock SET holder = ? WHERE id = 1`).run(JSON.stringify(doc));
        }
        return base.summarise(...args);
      },
    };
    try {
      const result = await consolidate(db, provider, undefined, null, INTEGRATE_ONLY, { trigger: "scheduler" });
      expect(stolen).toBe(true);
      expect(result.stepsBusy).toEqual([expect.objectContaining({ step: "integrate", reason: "lost", by: "cli" })]);
      expect(mcpConsolidatePayload(result).steps_busy).toEqual([
        expect.objectContaining({ step: "integrate", reason: "lost", by: "cli" }),
      ]);
    } finally {
      await db.prepare(`DELETE FROM consolidation_lock`).run();
    }
  });

  it("an error in a later batch keeps the committed batches and says how many facts they hold", async () => {
    await seed(db, WAITING);
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      const provider = watched((call) => {
        if (call === STOP_AT) throw new Error("synthetic store failure");
      });
      await expect(consolidate(db, provider, undefined, null, INTEGRATE_ONLY)).rejects.toThrow(
        "synthetic store failure",
      );
    } finally {
      console.error = original;
    }
    expect(await count(db, FACTS)).toBe(CAP);
    expect(await count(db, IN_FLIGHT)).toBe(0);
    expect(errors.some((e) => e.includes(`integrate kept ${CAP} facts from the batches it committed before this error`))).toBe(true);
  });

  it("reports a run of several batches as one run-level count", async () => {
    await seed(db, WAITING);
    const progress: Array<[number, number, string | undefined]> = [];
    let started = 0;
    await consolidate(db, heuristic(), undefined, null, INTEGRATE_ONLY, {
      onIntegrateStart: () => {
        started += 1;
      },
      onIntegrateProgress: (done, total, step) => {
        progress.push([done, total, step]);
      },
    });
    expect(progress.length).toBeGreaterThan(0);
    expect(new Set(progress.map((p) => p[2]))).toEqual(new Set(["batches"]));
    expect(progress[0]).toEqual([0, WAITING, "batches"]);
    expect(progress).toContainEqual([CAP, WAITING, "batches"]);
    expect(progress).toContainEqual([2 * CAP, WAITING, "batches"]);
    expect(progress[progress.length - 1]).toEqual([WAITING, WAITING, "batches"]);
    expect(started).toBe(0);
  });
});
