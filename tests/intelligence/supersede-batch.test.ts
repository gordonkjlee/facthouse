/**
 * Batched replaced-fact checks decide what one-fact-at-a-time checks decide.
 *
 * A provider that judges several new facts per call is shown, for each fact,
 * exactly the list a one-at-a-time run shows it, and integrate applies the
 * answers in said order. The regression set: moves, job changes, preference
 * reversals, a dated event that must stay, paraphrases that must not replace,
 * chains inside one run, two facts claiming one old fact, a project change,
 * two domains interleaved — all among 300+ unrelated facts of the same
 * domains. The judge is an oracle that answers only when the true
 * predecessor is in what it was shown, so "every expected replacement was
 * made" means the predecessor was always surfaced.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openDatabase, closeDatabase } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { createSession } from "../../src/db/sessions.js";
import { insertFact } from "../../src/db/facts.js";
import { insertSessionFact } from "../../src/db/session-facts.js";
import { consolidate } from "../../src/intelligence/consolidate.js";
import { createHeuristicProvider } from "../../src/intelligence/heuristic.js";
import { createStageRouter } from "../../src/intelligence/stage-router.js";
import { supersessionCandidates } from "../../src/intelligence/supersession.js";
import type {
  ClassifiedFact,
  SupersessionBatchItem,
  SupersessionContext,
} from "../../src/intelligence/types.js";
import type { Fact } from "../../src/types/data.js";

const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n, 9)).toISOString();

// Stored before the run.
const LISBON = "The user lives in Lisbon.";
const ACME = "Alex works at Acme as an analyst.";
const TEA = "The user prefers tea in the morning.";
const MARATHON = "The user ran the Lisbon marathon in October 2025.";
const ROBIN_CAR = "Robin drives a blue Fiat.";
const BUDGET = "The Acme project budget is 40k.";

// Said during the run, in this order (day index).
const SAID: Array<{ content: string; domain: string; day: number; project?: string }> = [
  { content: "The user moved to Porto.", domain: "profile", day: 1 },
  { content: "Alex left Acme and joined Globex.", domain: "work", day: 2 },
  { content: "The user now prefers coffee to tea.", domain: "profile", day: 3 },
  { content: "The user enjoys long walks by the sea.", domain: "profile", day: 4 },
  { content: "Alex moved from Globex to Initech.", domain: "work", day: 5 },
  { content: "The user ran the Porto marathon in October 2026.", domain: "profile", day: 6 },
  { content: "The user lives in Porto now.", domain: "profile", day: 7 },
  { content: "Robin sold the Fiat.", domain: "profile", day: 8 },
  { content: "Robin bought a green Skoda.", domain: "profile", day: 9 },
  { content: "The user likes tea in the morning.", domain: "profile", day: 10 },
  { content: "The Acme project budget is now 55k.", domain: "work", day: 11, project: "C:/dev/other" },
  { content: "The user moved to Braga.", domain: "profile", day: 12 },
];

/**
 * Ground truth: what each new statement replaces, by content. Absent = it
 * replaces nothing (a paraphrase, a new topic, a dated event of history).
 */
const REPLACES: Record<string, string> = {
  "The user moved to Porto.": LISBON,
  "Alex left Acme and joined Globex.": ACME,
  "The user now prefers coffee to tea.": TEA,
  "Alex moved from Globex to Initech.": "Alex left Acme and joined Globex.",
  "Robin sold the Fiat.": ROBIN_CAR,
  "Robin bought a green Skoda.": ROBIN_CAR,
  "The Acme project budget is now 55k.": BUDGET,
  "The user moved to Braga.": "The user moved to Porto.",
};

type Seen = { content: string; shown: string[] };

/** Names the true predecessor when, and only when, it is in the list. */
function oracle(newFact: { content: string }, existing: Fact[]) {
  const target = REPLACES[newFact.content];
  if (!target) return null;
  const hit = existing.find((f) => f.content === target);
  if (!hit) return null;
  return {
    existingFactId: hit.id,
    reason: "oracle",
    basis: "change" as const,
    source_quality: "heuristic" as const,
  };
}

function sequentialJudge() {
  const seen: Seen[] = [];
  let calls = 0;
  const provider = {
    ...createHeuristicProvider(),
    async detectSupersession(newFact: ClassifiedFact, existing: Fact[], context?: SupersessionContext) {
      const list = supersessionCandidates(newFact, existing);
      if (list.length === 0) return null;
      calls += 1;
      if (context) context.answeredBy = "heuristic";
      seen.push({ content: newFact.content, shown: list.map((f) => f.content).sort() });
      return oracle(newFact, list);
    },
  };
  return { provider: provider as never, seen, calls: () => calls };
}

type Answer = ReturnType<typeof oracle>;

/**
 * A batching judge. By default each fact is judged on its own (`pick`).
 * `together`, when given, judges the whole batch at once, so facts in one
 * prompt can sway each other. Single-fact calls (a re-ask) use `pick`.
 */
function batchJudge(
  limit = 6,
  pick = oracle,
  together?: (items: SupersessionBatchItem[], lists: Fact[][]) => Answer[],
) {
  const seen: Seen[] = [];
  const sizes: number[] = [];
  const projectsPerBatch: Array<Set<string | null>> = [];
  let singles = 0;
  const alone: string[] = [];
  const provider = {
    ...createHeuristicProvider(),
    async detectSupersession(newFact: ClassifiedFact, existing: Fact[], context?: SupersessionContext) {
      const list = supersessionCandidates(newFact, existing);
      if (list.length === 0) return null;
      singles += 1;
      alone.push(newFact.content);
      if (context) context.answeredBy = "heuristic";
      seen.push({ content: newFact.content, shown: list.map((f) => f.content).sort() });
      return pick(newFact, list);
    },
    supersessionBatchLimit: () => limit,
    async detectSupersessionBatch(items: SupersessionBatchItem[]) {
      const lists = items.map((item) => supersessionCandidates(item.newFact, item.existingFacts));
      if (lists.every((l) => l.length === 0)) return items.map(() => null);
      sizes.push(items.length);
      projectsPerBatch.push(new Set(items.map((item) => item.context.project)));
      const answers = together ? together(items, lists) : null;
      return items.map((item, index) => {
        const list = lists[index]!;
        if (list.length === 0) return null;
        item.context.answeredBy = "heuristic";
        seen.push({ content: item.newFact.content, shown: list.map((f) => f.content).sort() });
        return answers ? answers[index]! : pick(item.newFact, list);
      });
    },
  };
  return { provider: provider as never, seen, sizes, projectsPerBatch, alone, singles: () => singles };
}

/** The last list each statement was judged against. */
const lastSeen = (seen: Seen[]) => {
  const out = new Map<string, string[]>();
  for (const s of seen) out.set(s.content, s.shown);
  return out;
};

async function seed(db: Db) {
  for (const [content, domain] of [
    [LISBON, "profile"],
    [TEA, "profile"],
    [MARATHON, "profile"],
    [ROBIN_CAR, "profile"],
    [ACME, "work"],
    [BUDGET, "work"],
  ] as const) {
    await insertFact(db, { content, domain, source_type: "conversation" });
  }
  // The haystack: unrelated facts in the same two domains.
  for (let i = 0; i < 320; i++) {
    await insertFact(db, {
      content: `The user keeps reference note ${i} about the allotment rota.`,
      domain: "profile",
      source_type: "conversation",
    });
    await insertFact(db, {
      content: `Acme ticket ${i} covers the quarterly report layout.`,
      domain: "work",
      source_type: "conversation",
    });
  }
  const home = (await createSession(db, { source_tool: "test", project: "C:/dev/app" })).id;
  const other = (await createSession(db, { source_tool: "test", project: "C:/dev/other" })).id;
  for (const line of SAID) {
    await insertSessionFact(db, {
      session_id: line.project ? other : home,
      content: line.content,
      domain_hint: line.domain,
      said_at: day(line.day),
    });
  }
}

async function shape(db: Db) {
  const facts = (await db
    .prepare(
      `SELECT f.content, f.status, n.content AS replaced_by
       FROM facts f LEFT JOIN facts n ON n.id = f.superseded_by
       WHERE f.content NOT LIKE '%reference note%' AND f.content NOT LIKE '%ticket%'
       ORDER BY f.content`,
    )
    .all()) as Array<{ content: string; status: string; replaced_by: string | null }>;
  const relations = (await db
    .prepare(
      `SELECT r.kind, r.basis, r.decided_by, f.content AS fact, o.content AS related
       FROM fact_relations r JOIN facts f ON f.id = r.fact_id
       LEFT JOIN facts o ON o.id = r.related_fact_id
       ORDER BY f.content, r.kind, o.content`,
    )
    .all()) as Array<Record<string, unknown>>;
  return { facts, relations };
}

describe("batched replaced-fact checks", () => {
  let one: Db;
  let many: Db;

  beforeEach(async () => {
    one = openDatabase(":memory:");
    await applySchema(one);
    many = openDatabase(":memory:");
    await applySchema(many);
    await seed(one);
    await seed(many);
  });

  afterEach(async () => {
    await closeDatabase(one);
    await closeDatabase(many);
  });

  it("decides what a one-at-a-time run decides, from the same lists", async () => {
    const sequential = sequentialJudge();
    const batched = batchJudge();

    await consolidate(one, sequential.provider);
    await consolidate(many, batched.provider);

    // Every statement was judged against the very list a one-at-a-time run
    // showed it — the haystack included, nothing dropped, nothing stale.
    expect(lastSeen(batched.seen)).toEqual(lastSeen(sequential.seen));
    expect(await shape(many)).toEqual(await shape(one));

    // Fewer calls: twelve statements, at most six per call.
    expect(sequential.calls()).toBe(SAID.length);
    expect(batched.sizes.length).toBeLessThan(sequential.calls());
    expect(Math.max(...batched.sizes)).toBeLessThanOrEqual(6);
  });

  it("makes every expected replacement: the predecessor is always shown", async () => {
    const batched = batchJudge();
    await consolidate(many, batched.provider);

    const { facts } = await shape(many);
    const replacedBy = new Map(facts.map((f) => [f.content, f.replaced_by]));
    // Each old fact is retired by the first statement that replaces it.
    expect(replacedBy.get(LISBON)).toBe("The user moved to Porto.");
    expect(replacedBy.get("The user moved to Porto.")).toBe("The user moved to Braga.");
    expect(replacedBy.get(ACME)).toBe("Alex left Acme and joined Globex.");
    expect(replacedBy.get("Alex left Acme and joined Globex.")).toBe("Alex moved from Globex to Initech.");
    expect(replacedBy.get(TEA)).toBe("The user now prefers coffee to tea.");
    expect(replacedBy.get(ROBIN_CAR)).toBe("Robin sold the Fiat.");
    expect(replacedBy.get(BUDGET)).toBe("The Acme project budget is now 55k.");
    // History and paraphrase stay current.
    expect(replacedBy.get(MARATHON)).toBeNull();
    expect(facts.find((f) => f.content === MARATHON)!.status).toBe("active");
    expect(facts.find((f) => f.content === "The user likes tea in the morning.")!.status).toBe("active");
  });

  it("asks again when an earlier fact of the batch replaced something", async () => {
    // A judge that names the OLDEST matching fact it is shown. One-at-a-time,
    // Initech is never shown Acme (Globex retired it first), so it names
    // Globex. A batch judged against the opening list would show it Acme too.
    const oldest = (newFact: { content: string }, existing: Fact[]) => {
      if (!/Initech|Globex/.test(newFact.content)) return oracle(newFact, existing);
      const work = existing.filter((f) => /Acme as an analyst|Globex/.test(f.content));
      const target = work[0];
      return target
        ? { existingFactId: target.id, reason: "oldest", basis: "change" as const, source_quality: "heuristic" as const }
        : null;
    };
    const batched = batchJudge(6, oldest);
    await consolidate(many, batched.provider);

    const { facts } = await shape(many);
    const replacedBy = new Map(facts.map((f) => [f.content, f.replaced_by]));
    expect(replacedBy.get(ACME)).toBe("Alex left Acme and joined Globex.");
    expect(replacedBy.get("Alex left Acme and joined Globex.")).toBe("Alex moved from Globex to Initech.");
    expect(lastSeen(batched.seen).get("Alex moved from Globex to Initech.")).not.toContain(ACME);
  });

  it("breaks a batch where the project changes", async () => {
    const batched = batchJudge();
    await consolidate(many, batched.provider);
    // No batch ever mixes facts recorded in two projects.
    expect(batched.projectsPerBatch.length).toBeGreaterThan(0);
    for (const projects of batched.projectsPerBatch) expect(projects.size).toBe(1);
    // The 55k budget line is from another project: never in a batch with the
    // work lines of this project.
    const budget = batched.seen.filter((s) => s.content.includes("55k"));
    expect(budget).toHaveLength(1);
    expect(batched.sizes.length).toBeGreaterThan(Math.ceil(SAID.length / 6));
  });

  it("a provider that batches one at a time is never asked in batches", async () => {
    const single = batchJudge(1);
    await consolidate(many, single.provider);
    expect(single.sizes).toEqual([]);
    expect(single.singles()).toBe(SAID.length);
  });

  /** Both Fiat lines want the Fiat; the judge gives it to the later one only. */
  const fiatToLater = (basis: string, alone = false) =>
    (items: SupersessionBatchItem[], lists: Fact[][]): Answer[] =>
      items.map((item, index) => {
        if (alone) item.context.judgedAlone = true;
        const answer = oracle(item.newFact, lists[index]!);
        if (!answer) return null;
        if (item.newFact.content === "Robin sold the Fiat.") return null;
        if (item.newFact.content === "Robin bought a green Skoda.") return { ...answer, basis } as Answer;
        return answer;
      });

  it("does not re-ask when the later claim says the two coexist or it cannot tell", async () => {
    for (const basis of ["coexists", "uncertain"]) {
      const db = openDatabase(":memory:");
      await applySchema(db);
      await seed(db);
      const batched = batchJudge(6, oracle, fiatToLater(basis));
      await consolidate(db, batched.provider);
      expect(batched.alone).not.toContain("Robin sold the Fiat.");
      await closeDatabase(db);
    }
  });

  it("does not re-ask a fact that was already judged on its own", async () => {
    const batched = batchJudge(6, oracle, fiatToLater("change", true));
    await consolidate(many, batched.provider);
    expect(batched.alone).toEqual([]);
  });

  it("does not re-ask when the later claim names a new fact of the same batch", async () => {
    const db = openDatabase(":memory:");
    await applySchema(db);
    try {
      for (let i = 0; i < 30; i++) {
        await insertFact(db, { content: `Acme ticket ${i} covers the report layout.`, domain: "work", source_type: "conversation" });
      }
      const session = (await createSession(db, { source_tool: "test", project: "C:/dev/app" })).id;
      const joined = "Alex joined Globex.";
      const office = "Alex likes the new office plants.";
      const moved = "Alex moved from Globex to Initech.";
      for (const [n, content] of [joined, office, moved].entries()) {
        await insertSessionFact(db, { session_id: session, content, domain_hint: "work", said_at: day(n) });
      }
      const pick = (newFact: { content: string }, existing: Fact[]) => {
        if (newFact.content !== moved) return null;
        const hit = existing.find((f) => f.content === joined);
        return hit
          ? { existingFactId: hit.id, reason: "moved", basis: "change" as const, source_quality: "heuristic" as const }
          : null;
      };
      const batched = batchJudge(6, pick);
      await consolidate(db, batched.provider);
      // "moved" claims "joined", a fact of the same batch that is on the
      // office line's list too. Nothing was taken from the office line, so
      // it is not asked again.
      expect(batched.singles()).toBe(0);
      expect(batched.sizes).toEqual([3]);
      const row = (await db
        .prepare(`SELECT n.content AS by FROM facts f JOIN facts n ON n.id = f.superseded_by WHERE f.content = ?`)
        .get(joined)) as { by: string } | undefined;
      expect(row?.by).toBe(moved);
    } finally {
      await closeDatabase(db);
    }
  });

  it("re-asks a fact alone when a later fact of its batch took what it would have taken", async () => {
    // A judge that is not independent: it gives each old fact to at most one
    // new fact of the batch, the last that wants it. "Robin sold the Fiat."
    // and "Robin bought a green Skoda." both want the Fiat; one at a time the
    // earlier takes it.
    const lastWins = (items: SupersessionBatchItem[], lists: Fact[][]): Answer[] => {
      const wanted = items.map((item, index) => oracle(item.newFact, lists[index]!));
      return wanted.map((answer, index) => {
        if (!answer) return null;
        const later = wanted.slice(index + 1).some((w) => w?.existingFactId === answer.existingFactId);
        return later ? null : answer;
      });
    };
    const sequential = sequentialJudge();
    const batched = batchJudge(6, oracle, lastWins);

    await consolidate(one, sequential.provider);
    await consolidate(many, batched.provider);

    expect(await shape(many)).toEqual(await shape(one));
    const { facts } = await shape(many);
    expect(facts.find((f) => f.content === ROBIN_CAR)!.replaced_by).toBe("Robin sold the Fiat.");
    expect(batched.alone).toContain("Robin sold the Fiat.");
    // Bounded: only facts left with nothing while a later one claimed from
    // their list were asked again.
    expect(batched.singles()).toBeGreaterThan(0);
    expect(batched.singles()).toBeLessThanOrEqual(SAID.length);
  });
});

describe("stage router and batching", () => {
  const base = { provider: "cli" as const, api_key: null, http: { model: "local-model" } };
  const fetch = async () => {
    throw new Error("ECONNREFUSED");
  };

  it("batches when the replaced-fact stage runs on a batching provider", async () => {
    const cli = batchJudge(4);
    const router = createStageRouter(base, { cli: cli.provider, fetch } as never);
    expect(router.supersessionBatchLimit!()).toBe(4);
    const results = await router.detectSupersessionBatch!([
      {
        newFact: { id: "s1", content: "The user moved to Porto.", domain: "profile", subdomain: null },
        existingFacts: [
          { id: "f1", content: LISBON, domain: "profile", status: "active", is_latest: true } as Fact,
        ],
        context: { project: null, verdicts: new Map(), projects: new Map() },
      },
    ]);
    expect(results[0]?.existingFactId).toBe("f1");
    expect(cli.sizes).toEqual([1]);
  });

  it("asks one fact at a time when that stage runs on the no-model provider", async () => {
    const cli = batchJudge(4);
    const router = createStageRouter(
      { ...base, stages: { supersede: { provider: "heuristic" } } } as never,
      { cli: cli.provider, fetch } as never,
    );
    expect(router.supersessionBatchLimit!()).toBe(1);
    // Asked for a batch anyway, it answers each fact with that provider's
    // single-fact check.
    const lisbon = { id: "f1", content: LISBON, domain: "profile", status: "active", is_latest: true } as Fact;
    const results = await router.detectSupersessionBatch!([
      {
        newFact: { id: "s1", content: "The user no longer lives in Lisbon.", domain: "profile", subdomain: null },
        existingFacts: [lisbon],
        context: { project: null, verdicts: new Map(), projects: new Map() },
      },
      {
        newFact: { id: "s2", content: "The user enjoys long walks.", domain: "profile", subdomain: null },
        existingFacts: [lisbon],
        context: { project: null, verdicts: new Map(), projects: new Map() },
      },
    ]);
    expect(results.map((r) => r?.existingFactId ?? null)).toEqual(["f1", null]);
    expect(cli.sizes).toEqual([]);
  });
});
