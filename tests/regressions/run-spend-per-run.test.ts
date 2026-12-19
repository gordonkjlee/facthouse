/**
 * A run's spend is its own: two consolidate runs on one provider object.
 *
 * The server builds one intelligence provider and hands it to every run (the
 * scheduler's moments and the consolidate tool alike). Usage is tallied on
 * that object and drained by whichever run finishes first, so when runs
 * overlap the first to finish records the other's calls as its own, and the
 * other's in-run budget check stops seeing what it has already spent.
 *
 * Overlap today needs no new feature: a run releases the lease before its
 * per-session summaries (model calls), so the next run can take the lease
 * and extract while the first is still summarising.
 *
 * Each test asserts the correct behaviour on a recorded surface (the spend
 * rows, get_stats' intelligence block, the token cap) and fails before the
 * fix. Held promises decide every ordering; no wall clock, no sleeps.
 *
 * Synthetic stores, fake providers, no model calls. Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { listIntelligenceRuns } = await import("../../src/db/intelligence-runs.js");
const { getStats } = await import("../../src/db/stats.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { UsageAccumulator } = await import("../../src/intelligence/usage.js");
const { DEFAULT_CONFIG } = await import("../../src/types/config.js");

let db: Db;

beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
});

afterEach(async () => {
  await closeDatabase(db);
});

/** One macrotask turn: every microtask the run queued has run. */
const quiesce = () => new Promise<void>((r) => setImmediate(r));

/** Turn until `cond` holds; fails loudly instead of hanging. */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let turn = 0; !cond(); turn++) {
    expect(turn, `reached: ${what}`).toBeLessThan(500);
    await quiesce();
  }
}

function held() {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}

const INTEGRATE_ONLY = { copy: false, extract: false, integrate: true };
const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };

function cliConfig(cap?: number) {
  return {
    extraction: { enabled: true, batch_size: 1 } as never,
    intelligence: {
      provider: "cli" as const,
      api_key: null,
      ...(cap == null ? {} : { token_budget: { cli: { week: cap } } }),
    },
  };
}

/**
 * One provider object, as the server has: CLI-billed extract and summarise,
 * metered on the object itself the way every real provider meters.
 * `summariseGate` holds a summarise call after it has been billed;
 * `extractGates[i]` holds the i-th extract call after it has been billed.
 */
function sharedProvider(opts: {
  summariseTokens?: number;
  extractTokens?: number;
  summariseGate?: Promise<void>;
  extractGates?: Array<Promise<void> | undefined>;
}) {
  const acc = new UsageAccumulator({ provider: "cli", model: "haiku" });
  const base = createHeuristicProvider(PERSONAL_VOCABULARY);
  const seen = { summarise: 0, extract: 0 };
  const provider = {
    ...base,
    async extractFactsFromEvents(events: Array<{ content: string | null }>) {
      const n = seen.extract;
      seen.extract += 1;
      acc.record("extract", {
        provider: "cli",
        elapsed_ms: 1,
        input_tokens: opts.extractTokens ?? 1000,
        output_tokens: 0,
      });
      await opts.extractGates?.[n];
      return {
        facts: [
          {
            content: `Alex prefers oat milk (${n + 1}): ${(events[0]?.content ?? "").slice(0, 20)}`,
            domain_hint: "preferences",
          },
        ],
        degraded: false,
        confidence: 0.9,
      };
    },
    async summarise(...args: Parameters<typeof base.summarise>) {
      seen.summarise += 1;
      acc.record("summarise", {
        provider: "cli",
        elapsed_ms: 1,
        input_tokens: opts.summariseTokens ?? 100,
        output_tokens: 0,
      });
      await opts.summariseGate;
      return base.summarise(...args);
    },
    takeUsage: () => acc.take(),
    peekUsage: () => acc.peek(),
  };
  return { provider, seen };
}

async function seedPendingFact(): Promise<void> {
  const session = await createSession(db, { source_tool: "test-client", project: "app" });
  await insertSessionFact(db, {
    session_id: session.id,
    content: "Alex prefers oat milk in coffee",
    domain_hint: "preferences",
  });
}

/** Lines in one conversation, each wide enough to be its own batch. */
async function seedLines(n: number): Promise<void> {
  const width = DEFAULT_CONFIG.extraction.max_content_length;
  for (let i = 0; i < n; i++) {
    await insertEvent(db, {
      client_session_id: "sess-extract",
      event_type: "message",
      role: "user",
      content: `line ${i + 1} about oat milk at Acme `.padEnd(width, "x"),
    });
  }
}

describe("two runs on one provider: each records its own spend", () => {
  it("the run that finishes first does not record the other run's calls", async () => {
    await seedPendingFact();
    await seedLines(1);
    const gateA = held();
    const { provider, seen } = sharedProvider({
      summariseTokens: 100,
      extractTokens: 1000,
      summariseGate: gateA.promise,
    });

    // A: an automatic moment integrating; held in its summary, lease released.
    const runA = consolidate(db, provider as never, cliConfig(), null, INTEGRATE_ONLY, {
      trigger: "scheduler",
    });
    await until(() => seen.summarise === 1, "A is summarising");

    // B: the consolidate tool, extracting, runs to the end meanwhile.
    const b = await consolidate(db, provider as never, cliConfig(), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    expect(seen.extract).toBe(1);

    gateA.release();
    const a = await runA;
    expect(a.skipped).toBe(false);
    expect(b.skipped).toBe(false);

    // What each run tells its caller.
    expect(b.usage?.stages.extract?.input_tokens).toBe(1000);
    expect(b.usage?.stages.summarise).toBeUndefined();
    expect(a.usage?.stages.summarise?.input_tokens).toBe(100);
    expect(a.usage?.stages.extract).toBeUndefined();

    // The spend rows the budget and stats read.
    const runs = await listIntelligenceRuns(db);
    const rowA = runs.find((r) => r.consolidation_id === a.consolidationId);
    const rowB = runs.find((r) => r.consolidation_id === b.consolidationId);
    expect(rowA, "A's spend row").toBeDefined();
    expect(rowB, "B's spend row").toBeDefined();
    expect(rowA!.trigger).toBe("scheduler");
    expect(rowA!.usage.input_tokens).toBe(100);
    expect(Object.keys(rowA!.usage.stages)).toEqual(["summarise"]);
    expect(rowB!.trigger).toBe("mcp");
    expect(rowB!.usage.input_tokens).toBe(1000);
    expect(Object.keys(rowB!.usage.stages)).toEqual(["extract"]);

    // get_stats' recent runs: one per run, each with its own stages.
    const recent = (await getStats(db)).intelligence.recent;
    const byId = new Map(recent.map((r) => [r.consolidation_id, r]));
    expect(byId.get(a.consolidationId)?.trigger).toBe("scheduler");
    expect(Object.keys(byId.get(a.consolidationId)?.stages ?? {})).toEqual(["summarise"]);
    expect(byId.get(b.consolidationId)?.trigger).toBe("mcp");
    expect(Object.keys(byId.get(b.consolidationId)?.stages ?? {})).toEqual(["extract"]);
  });

  it("control: one run alone stops at the cap after its second call", async () => {
    await seedLines(3);
    const { provider, seen } = sharedProvider({ extractTokens: 1000 });
    const b = await consolidate(db, provider as never, cliConfig(1500), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    expect(seen.extract).toBe(2);
    expect(b.budgetStop).toMatchObject({ stopped: true, step: "extract", used: 2000, cap: 1500 });
  });

  it("the token cap still sees a run's own spend after another run finishes", async () => {
    // Cap 1500 on the CLI; each extract call bills 1000. One run alone
    // makes two calls (1000 < 1500, then 2000) and stops before the third.
    await seedPendingFact();
    await seedLines(3);
    const gateA = held();
    const gateB1 = held();
    const { provider, seen } = sharedProvider({
      summariseTokens: 0,
      extractTokens: 1000,
      summariseGate: gateA.promise,
      extractGates: [gateB1.promise],
    });

    const runA = consolidate(db, provider as never, cliConfig(1500), null, INTEGRATE_ONLY, {
      trigger: "scheduler",
    });
    await until(() => seen.summarise === 1, "A is summarising");

    const runB = consolidate(db, provider as never, cliConfig(1500), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    await until(() => seen.extract === 1, "B's first extract call is billed");

    // A finishes while B's first call is in flight.
    gateA.release();
    await runA;
    gateB1.release();
    const b = await runB;

    expect(seen.extract, "B stops at the cap after its second call").toBe(2);
    expect(b.budgetStop).toMatchObject({ stopped: true, step: "extract", provider: "cli", cap: 1500 });
    expect(b.budgetStop?.used).toBe(2000);
  });
  it("the token cap counts a run that finished while this one was running", async () => {
    // Cap 1500. A bills 600 summarising while B's first extract call (1000)
    // is in flight, then finishes. 1600 is over the cap, so B makes no
    // second call.
    await seedPendingFact();
    await seedLines(3);
    const gateA = held();
    const gateB1 = held();
    const { provider, seen } = sharedProvider({
      summariseTokens: 600,
      extractTokens: 1000,
      summariseGate: gateA.promise,
      extractGates: [gateB1.promise],
    });

    const runA = consolidate(db, provider as never, cliConfig(1500), null, INTEGRATE_ONLY, {
      trigger: "scheduler",
    });
    await until(() => seen.summarise === 1, "A is summarising");
    const runB = consolidate(db, provider as never, cliConfig(1500), null, EXTRACT_ONLY, {
      trigger: "mcp",
      extractLimit: null,
    });
    await until(() => seen.extract === 1, "B's first extract call is billed");
    gateA.release();
    await runA;
    gateB1.release();
    const b = await runB;

    expect(seen.extract, "B stops at the cap after its first call").toBe(1);
    expect(b.budgetStop).toMatchObject({ stopped: true, step: "extract", provider: "cli", cap: 1500 });
    expect(b.budgetStop?.used).toBe(1600);
  });

  it("a run that loses the lease after billing does not leave its calls for the next run", async () => {
    await seedLines(1);
    const gate = held();
    const { provider, seen } = sharedProvider({ extractTokens: 1000, extractGates: [gate.promise] });

    // A: extract bills one call, then loses the lease before it commits.
    const runA = consolidate(db, provider as never, cliConfig(), null, EXTRACT_ONLY, {
      trigger: "scheduler",
      extractLimit: null,
    });
    await until(() => seen.extract === 1, "A's extract call is billed");
    await db.prepare(`DELETE FROM consolidation_lock`).run();
    gate.release();
    const a = await runA;
    expect(a.skipped).toBe(true);

    // B: a later run on the same provider that calls no model.
    const b = await consolidate(db, provider as never, cliConfig(), null, INTEGRATE_ONLY, {
      trigger: "mcp",
    });
    expect(seen.extract).toBe(1);
    expect(seen.summarise).toBe(0);

    const runs = await listIntelligenceRuns(db);
    expect(
      runs.find((r) => r.consolidation_id === b.consolidationId),
      "B made no model call, so it has no spend row",
    ).toBeUndefined();
    const rowA = runs.find((r) => r.consolidation_id === a.consolidationId);
    expect(rowA, "A's billed call is recorded as A's").toBeDefined();
    expect(rowA!.trigger).toBe("scheduler");
    expect(rowA!.usage.input_tokens).toBe(1000);
  });
});
