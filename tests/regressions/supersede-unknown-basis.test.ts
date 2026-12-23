/**
 * fix/supersede-unknown-basis: a supersede reply whose `basis` is not one the
 * engine knows must not retire a true fact.
 *
 * The owner's rule (code.md § Local models): when in doubt a supersede reply
 * is "none" — a wrong supersession retires a true fact from current reads; a
 * missed one leaves a stale fact current beside the new one.
 *
 * Measured on main (ffeeff1), through integrate, on every provider:
 * - a basis outside the list (`"replace"`, `"maybe"`, a number) is read as no
 *   basis, and integrate accepts a replacement with no basis whenever the
 *   pair's project verdict is not `different` (and, when it is, whenever the
 *   new fact contains a negation word) — doubt treated as yes;
 * - bases match case-sensitively: `"Coexists"` and `"Uncertain"` are unknown,
 *   so a model saying "keep both" in capitals retires the old fact, and
 *   `"Change"` retires it with no basis recorded;
 * - a row with no or an unknown basis reaches the first-row fallback, where
 *   the "keeps this pair" check does not apply, so the answer depends on row
 *   order.
 *
 * Synthetic store, a fake OpenAI-compatible host, a fake MCP client, a fake
 * `claude` that never calls a model. Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "../../src/db/connection.js";
import type { HttpFetcher } from "../../src/intelligence/http.js";
import type { IntelligenceConfig } from "../../src/types/config.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { createStageRouter } = await import("../../src/intelligence/stage-router.js");
const { createSamplingProvider } = await import("../../src/intelligence/sampling.js");
const { createCliProvider } = await import("../../src/intelligence/cli.js");
const { openConflictCount } = await import("../../src/db/open-conflicts.js");

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

const ACME_FACT = "Alex works at Acme as a data engineer";
/** Worded so the built-in rules would replace ACME_FACT (negation + overlap). */
const LEFT_FACT = "Alex no longer works at Acme as a data engineer";

/** A second old fact in the same domain, so a reply can name two pairs (Design v4). */
const MENTOR_FACT = "Alex mentors Sam on the platform team";

/** A new fact with no negation word, so integrate's negation rule cannot decide a cross-project pair. */
const MOVED_FACT = "Alex works at Initech as a data engineer";

const INTEGRATE = { copy: false, extract: false, integrate: true } as const;

/**
 * ACME_FACT integrated by the rules, then LEFT_FACT pending. With `projects`,
 * each is recorded in its own session and project (the pair's verdict is then
 * `different` when the projects differ); without, one session, no project
 * (verdict `not_comparable`).
 */
async function seed(
  db: Db,
  projects?: { acme: string; left: string },
  withMentor = false,
  newContent = LEFT_FACT,
): Promise<void> {
  const first = await createSession(db, { source_tool: "test", project: projects?.acme ?? null });
  for (const content of withMentor ? [ACME_FACT, MENTOR_FACT] : [ACME_FACT]) {
    await insertSessionFact(db, {
      session_id: first.id,
      content,
      source_origin: "inferred",
      domain_hint: "work",
      consolidation_id: null,
      source_quality: "http",
    });
  }
  const r = await consolidate(db, createHeuristicProvider(PERSONAL_VOCABULARY) as never, undefined, null, INTEGRATE);
  expect(r.factsIntegrated, "precondition: the old facts are integrated").toBe(withMentor ? 2 : 1);
  const second = projects ? await createSession(db, { source_tool: "test", project: projects.left }) : first;
  await insertSessionFact(db, {
    session_id: second.id,
    content: newContent,
    source_origin: "inferred",
    domain_hint: "work",
    consolidation_id: null,
    source_quality: "http",
  });
}

async function acmeStatus(db: Db): Promise<string> {
  const row = (await db.prepare(`SELECT status FROM facts WHERE content = ?`).get(ACME_FACT)) as { status: string };
  return row.status;
}

/** The basis recorded on the supersedes relation that retired Acme. */
async function supersedesBasis(db: Db): Promise<unknown> {
  const rows = (await db
    .prepare(
      `SELECT r.basis FROM fact_relations r JOIN facts f ON f.id = r.related_fact_id
        WHERE r.kind = 'supersedes' AND f.content = ?`,
    )
    .all(ACME_FACT)) as Array<{ basis: unknown }>;
  expect(rows, "precondition: one supersedes relation names Acme").toHaveLength(1);
  return rows[0]!.basis;
}

/** The kept_alongside relations naming Acme (the model said keep both, or could not tell). */
async function keptRelations(db: Db): Promise<Array<{ basis: unknown; reason: string }>> {
  return (await db
    .prepare(
      `SELECT r.basis, r.reason FROM fact_relations r JOIN facts f ON f.id = r.related_fact_id
        WHERE r.kind = 'kept_alongside' AND f.content = ?`,
    )
    .all(ACME_FACT)) as Array<{ basis: unknown; reason: string }>;
}

/**
 * Acme kept, and what the reply's keep row said recorded: one kept_alongside
 * relation with the normalised basis and that row's reason; `uncertain` opens
 * one conflict for the user, `coexists` none. Null `basis`: no keep row, so
 * nothing is recorded and nothing opened ("none").
 */
async function expectKept(db: Db, basis: "coexists" | "uncertain" | null, reason = KEEP_REASON): Promise<void> {
  expect(await acmeStatus(db)).toBe("active");
  const kept = await keptRelations(db);
  if (basis === null) {
    expect(kept, "'none': no kept_alongside relation").toEqual([]);
    expect(await openConflictCount(db)).toBe(0);
    return;
  }
  expect(kept).toEqual([{ basis, reason }]);
  expect(await openConflictCount(db)).toBe(basis === "uncertain" ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Rows the fakes send. `new` is the asked fact's id in the prompt, `acme` the
// id the prompt gives ACME_FACT (an alias on the CLI batch path).
// ---------------------------------------------------------------------------

type Ids = { new: string; acme: string; mentor?: string };
type RowsOf = (ids: Ids) => unknown[];

const row = (ids: Ids, basis?: unknown): Record<string, unknown> => {
  const r: Record<string, unknown> = { new_id: ids.new, existing_id: ids.acme, reason: "Alex left Acme" };
  if (basis !== undefined) r.basis = basis;
  return r;
};

/** The reason a keep row gives, so the recorded relation can be traced to that row. */
const KEEP_REASON = "both can hold";
const keep = (ids: Ids, basis: unknown, reason = KEEP_REASON): Record<string, unknown> => ({ ...row(ids, basis), reason });
/** The reason an uncertain row gives where a reply also has a coexists row, to show which row was recorded. */
const CANNOT_TELL = "cannot tell";

type Input = { new?: Array<{ id: string }>; existing?: Array<{ id: string; content?: string }> };

function idsOf(input: Input): Ids {
  const asked = input.new?.[0]?.id;
  const acme = (input.existing ?? []).find((e) => (e.content ?? "").startsWith(ACME_FACT))?.id;
  expect(asked, "precondition: the supersede call names its new fact").toBeTypeOf("string");
  expect(acme, "precondition: Acme is a candidate").toBeTypeOf("string");
  const mentor = (input.existing ?? []).find((e) => (e.content ?? "").startsWith(MENTOR_FACT))?.id;
  return { new: asked!, acme: acme!, ...(mentor ? { mentor } : {}) };
}

// ---------------------------------------------------------------------------
// HTTP: the real HTTP provider behind the stage router, a fake fetch
// ---------------------------------------------------------------------------

const ALL_HTTP: IntelligenceConfig = {
  provider: "http",
  api_key: null,
  http: { base_url: "http://127.0.0.1:9/v1", model: "qwen2.5:7b", timeout_ms: 5_000 },
  stages: {
    extract: { provider: "http" },
    summarise: { provider: "http" },
    reconcile: { provider: "http" },
    supersede: { provider: "http" },
  },
} as IntelligenceConfig;

function httpRouter(rows: RowsOf, asked: string[]) {
  const fetch: HttpFetcher = async (url, init) => {
    if (!String(url).endsWith("/chat/completions")) {
      return { ok: false, status: 404, async text() { return "{}"; } };
    }
    const prompt = String(JSON.parse(init.body ?? "{}").messages?.[0]?.content ?? "");
    const at = prompt.indexOf("INPUT:");
    const input = (at >= 0 ? JSON.parse(prompt.slice(at + "INPUT:".length)) : {}) as Record<string, unknown>;
    let content: unknown;
    if (prompt.startsWith("You detect whether a new fact supersedes")) {
      asked.push("supersede");
      content = { supersessions: rows(idsOf(input as Input)) };
    } else if (prompt.startsWith("You identify the named things")) {
      content = { facts: ((input.facts as Array<{ id: string }>) ?? []).map((f) => ({ id: f.id, entities: [] })) };
    } else if (prompt.startsWith("You decide whether a candidate fact")) {
      content = { decisions: ((input.candidates as Array<{ id: string }>) ?? []).map((c) => ({ id: c.id, decision: "add" })) };
    } else if (prompt.startsWith("You route already-extracted facts")) {
      content = { classifications: ((input.facts as Array<{ id: string }>) ?? []).map((f) => ({ id: f.id, domain: "work" })) };
    } else if (prompt.startsWith("You summarise")) {
      content = { summary: "Alex and Acme.", openThreads: [] };
    } else {
      content = { facts: [] };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        });
      },
    };
  };
  return createStageRouter(ALL_HTTP, {
    heuristic: createHeuristicProvider(PERSONAL_VOCABULARY),
    vocabulary: PERSONAL_VOCABULARY,
    fetch,
    sleep: async () => {},
    env: {},
  });
}

// ---------------------------------------------------------------------------
// Sampling: an MCP client's model, one object or null
// ---------------------------------------------------------------------------

function samplingProvider(reply: (ids: Ids) => unknown, asked: string[]) {
  const client = {
    getClientCapabilities: () => ({ sampling: {} }),
    createMessage: async (req: { systemPrompt: string; messages: Array<{ content: { text: string } }> }) => {
      const sp = req.systemPrompt;
      const text = req.messages[0]?.content.text ?? "";
      let content: unknown;
      if (sp.startsWith("You detect whether")) {
        asked.push("supersede");
        const input = JSON.parse(text) as { new: { id: string }; existing: Array<{ id: string; content: string }> };
        content = reply(idsOf({ new: [input.new], existing: input.existing }));
      } else if (sp.startsWith("You decide whether")) {
        content = { decision: "add" };
      } else if (sp.startsWith("You maintain a rolling summary")) {
        content = { summary: "Alex and Acme.", openThreads: [] };
      } else if (sp.startsWith("You extract the named things")) {
        content = {};
      } else {
        content = [];
      }
      return { content: { type: "text", text: JSON.stringify(content) } };
    },
  };
  return createSamplingProvider(client as never, createHeuristicProvider(PERSONAL_VOCABULARY), PERSONAL_VOCABULARY);
}

// ---------------------------------------------------------------------------
// CLI: a command standing in for `claude` that does not enforce the schema
// (real `claude` does: its stage-3 schema requires `basis` from an enum)
// ---------------------------------------------------------------------------

function fakeClaude(scratch: string, rows: RowsOf): string[] {
  // The rows are built here with placeholder ids; the script substitutes the prompt's.
  const template = path.join(scratch, "rows.json");
  writeFileSync(template, JSON.stringify(rows({ new: "__NEW__", acme: "__ACME__" })));
  const script = path.join(scratch, "claude.cjs");
  writeFileSync(
    script,
    `const fs = require("fs");
const argv = process.argv;
const schema = JSON.parse(argv[argv.indexOf("--json-schema") + 1]);
let stdin = "";
process.stdin.on("data", (d) => (stdin += d));
process.stdin.on("end", () => {
  const at = stdin.indexOf("INPUT:");
  const input = at >= 0 ? JSON.parse(stdin.slice(at + 6)) : {};
  const key = schema.required[0];
  let out;
  if (key === "supersessions") {
    fs.appendFileSync(${JSON.stringify(path.join(scratch, "asked.txt"))}, "supersede\\n");
    const asked = input.new[0].id;
    const acme = input.existing.find((e) => String(e.content).startsWith(${JSON.stringify(ACME_FACT)})).id;
    out = { supersessions: JSON.parse(fs.readFileSync(${JSON.stringify(template)}, "utf-8").split("__NEW__").join(asked).split("__ACME__").join(acme)) };
  } else if (key === "decisions") {
    out = { decisions: (input.candidates || []).map((c) => ({ id: c.id, decision: "add" })) };
  } else if (key === "classifications") {
    out = { classifications: (input.facts || []).map((f) => ({ id: f.id, domain: "work" })) };
  } else if (key === "summary") {
    out = { summary: "Alex and Acme.", openThreads: [] };
  } else {
    out = { facts: (input.facts || []).map((f) => ({ id: f.id, entities: [] })) };
  }
  process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "", structured_output: out }) + "\\n");
  process.exit(0);
});
`,
  );
  return [process.execPath, script];
}

// ---------------------------------------------------------------------------
// The cases
// ---------------------------------------------------------------------------

/** Bases a model can send that the engine does not know. Each is doubt, never a yes. */
const UNKNOWN_BASES: unknown[] = ["replace", "maybe", "yes", "supersedes", 7, true, { kind: "change" }, ["change"]];
/** Keep-both bases in another case or with spaces: the model said keep both. */
const KEEP_VARIANTS = ["Coexists", "UNCERTAIN", " coexists ", "Uncertain\n"];

describe("supersede: an unknown basis is not a replacement (HTTP, through integrate)", () => {
  let db: Db;
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db = openDatabase(":memory:");
    await applySchema(db);
  });
  afterEach(async () => {
    await closeDatabase(db);
    vi.restoreAllMocks();
  });

  async function runWith(rows: RowsOf, projects?: { acme: string; left: string }) {
    await seed(db, projects);
    const asked: string[] = [];
    const result = await consolidate(db, httpRouter(rows, asked) as never, undefined, null, INTEGRATE);
    expect(asked, "precondition: supersede was asked").toContain("supersede");
    expect(result.factsIntegrated).toBe(1);
    return result;
  }

  // Guards (green on main): today's correct replacements still retire Acme.
  for (const basis of ["change", "correction", "update"]) {
    it(`guard: basis ${JSON.stringify(basis)} replaces Acme and records that basis`, async () => {
      const result = await runWith((ids) => [row(ids, basis)]);
      expect(result.supersessions).toBe(1);
      expect(await acmeStatus(db)).not.toBe("active");
      expect(await supersedesBasis(db)).toBe(basis);
    });
  }
  it("guard: basis \"change\" replaces Acme across different projects", async () => {
    const result = await runWith((ids) => [row(ids, "change")], { acme: "c-dev-work", left: "c-dev-home" });
    expect(result.supersessions).toBe(1);
    expect(await acmeStatus(db)).not.toBe("active");
    const v = (await db.prepare(`SELECT context_verdict FROM fact_relations WHERE kind = 'supersedes'`).get()) as {
      context_verdict: string;
    };
    expect(v.context_verdict, "precondition: these projects give the pair a 'different' verdict").toBe("different");
  });
  for (const basis of ["coexists", "uncertain"] as const) {
    it(`guard: basis ${JSON.stringify(basis)} keeps Acme and records the keep`, async () => {
      const result = await runWith((ids) => [keep(ids, basis)]);
      expect(result.supersessions).toBe(0);
      await expectKept(db, basis);
    });
  }

  // Guards (green on main): a row with NO basis keeps its designed meaning —
  // the pair's project verdict decides (supersession-context.test.ts). These
  // change only if the owner chooses "a missing basis is none".
  it("guard: no basis, no project on either fact: Acme is replaced, no basis recorded", async () => {
    const result = await runWith((ids) => [row(ids)]);
    expect(result.supersessions).toBe(1);
    expect(await supersedesBasis(db)).toBeNull();
  });
  it("guard: no basis, different projects, a negation word: Acme is replaced", async () => {
    const result = await runWith((ids) => [row(ids)], { acme: "c-dev-work", left: "c-dev-home" });
    expect(result.supersessions).toBe(1);
  });
  for (const blank of [null, ""]) {
    it(`guard: basis ${JSON.stringify(blank)} is no basis: Acme is replaced`, async () => {
      const result = await runWith((ids) => [row(ids, blank)]);
      expect(result.supersessions).toBe(1);
    });
  }
  it("guard: a no-basis row, then a change row, same pair: the change row wins and its basis is recorded", async () => {
    const result = await runWith((ids) => [row(ids), row(ids, "change")]);
    expect(result.supersessions).toBe(1);
    expect(await supersedesBasis(db)).toBe("change");
  });

  // (a) red on main: an unknown basis is accepted as a replacement.
  for (const basis of UNKNOWN_BASES) {
    it(`basis ${JSON.stringify(basis)}: 'none', Acme stays current`, async () => {
      const result = await runWith((ids) => [row(ids, basis)]);
      expect(result.supersessions).toBe(0);
      await expectKept(db, null);
    });
  }
  it("basis \"maybe\" across different projects (negation word in the new fact): 'none'", async () => {
    const result = await runWith((ids) => [row(ids, "maybe")], { acme: "c-dev-work", left: "c-dev-home" });
    expect(result.supersessions).toBe(0);
    expect(await acmeStatus(db)).toBe("active");
  });

  // (b) red on main: case and spaces. A miscased keep is read as that keep:
  // kept_alongside with the normalised basis, and a miscased `uncertain` opens
  // a conflict for the user (main retired Acme instead).
  for (const basis of KEEP_VARIANTS) {
    const stored = basis.trim().toLowerCase() as "coexists" | "uncertain";
    it(`basis ${JSON.stringify(basis)} is ${JSON.stringify(stored)}: Acme kept, the keep recorded`, async () => {
      const result = await runWith((ids) => [keep(ids, basis)]);
      expect(result.supersessions).toBe(0);
      await expectKept(db, stored);
    });
  }
  for (const [basis, stored] of [["Change", "change"], [" CORRECTION ", "correction"]] as const) {
    it(`basis ${JSON.stringify(basis)} is ${JSON.stringify(stored)}: Acme is replaced and the basis recorded`, async () => {
      const result = await runWith((ids) => [row(ids, basis)]);
      expect(result.supersessions).toBe(1);
      expect(await supersedesBasis(db)).toBe(stored);
    });
  }

  // (c) red on main in one order. A given keep row (coexists/uncertain, any
  // case) about a pair means that pair is never retired, and the keep is what
  // is recorded — in every order, whether the competing row is a replacement,
  // has no basis, or has an unreadable one (Design v2, CB-1). This replaces
  // #460's "both keeps and replaces one pair = none" with "record the keep".
  const M = (ids: Ids) => row(ids);
  const X = (ids: Ids) => row(ids, "replace");
  const C = (ids: Ids) => row(ids, "change");
  const U = (ids: Ids) => keep(ids, "uncertain");
  const K = (ids: Ids) => keep(ids, "coexists");
  for (const [name, rows, kept] of [
    ["[unreadable, coexists]", (ids: Ids) => [X(ids), K(ids)], "coexists"],
    ["[coexists, unreadable]", (ids: Ids) => [K(ids), X(ids)], "coexists"],
    ["[no basis, coexists]", (ids: Ids) => [M(ids), K(ids)], "coexists"],
    ["[coexists, no basis]", (ids: Ids) => [K(ids), M(ids)], "coexists"],
    ["[no basis, uncertain]", (ids: Ids) => [M(ids), U(ids)], "uncertain"],
    ["[uncertain, no basis]", (ids: Ids) => [U(ids), M(ids)], "uncertain"],
    ["[unreadable, uncertain]", (ids: Ids) => [X(ids), U(ids)], "uncertain"],
    ["[uncertain, unreadable]", (ids: Ids) => [U(ids), X(ids)], "uncertain"],
    ["[change, uncertain]", (ids: Ids) => [C(ids), U(ids)], "uncertain"],
    ["[uncertain, change]", (ids: Ids) => [U(ids), C(ids)], "uncertain"],
    ["[change, coexists]", (ids: Ids) => [C(ids), K(ids)], "coexists"],
    ["[coexists, change]", (ids: Ids) => [K(ids), C(ids)], "coexists"],
    ["[change, Coexists]", (ids: Ids) => [C(ids), keep(ids, "Coexists")], "coexists"],
    ["[UNCERTAIN, change]", (ids: Ids) => [keep(ids, "UNCERTAIN"), C(ids)], "uncertain"],
    // Doubt from an unreadable row alone (no keep row): "none", nothing recorded.
    ["[maybe, change]", (ids: Ids) => [row(ids, "maybe"), C(ids)], null],
    ["[change, maybe]", (ids: Ids) => [C(ids), row(ids, "maybe")], null],
  ] as const) {
    it(`${name} about the same pair: Acme kept, ${kept ? `the ${kept} row recorded` : "nothing recorded"}`, async () => {
      const result = await runWith(rows);
      expect(result.supersessions).toBe(0);
      await expectKept(db, kept);
    });
  }

  // Design v3 (C2-M2): the keep for a pair does not depend on row order. When
  // rows about one pair include both uncertain and coexists, uncertain wins
  // (a stated "cannot tell" reaches the user) with that row's reason.
  for (const [name, rows] of [
    ["[coexists, uncertain]", (ids: Ids) => [keep(ids, "coexists"), keep(ids, "uncertain", CANNOT_TELL)]],
    ["[uncertain, coexists]", (ids: Ids) => [keep(ids, "uncertain", CANNOT_TELL), keep(ids, "coexists")]],
    ["[change, coexists, uncertain]", (ids: Ids) => [row(ids, "change"), keep(ids, "coexists"), keep(ids, "uncertain", CANNOT_TELL)]],
    ["[change, uncertain, coexists]", (ids: Ids) => [row(ids, "change"), keep(ids, "uncertain", CANNOT_TELL), keep(ids, "coexists")]],
    ["[no basis, coexists, uncertain]", (ids: Ids) => [row(ids), keep(ids, "coexists"), keep(ids, "uncertain", CANNOT_TELL)]],
    ["[no basis, uncertain, coexists]", (ids: Ids) => [row(ids), keep(ids, "uncertain", CANNOT_TELL), keep(ids, "coexists")]],
    ["[Coexists, UNCERTAIN]", (ids: Ids) => [keep(ids, "Coexists"), keep(ids, "UNCERTAIN", CANNOT_TELL)]],
  ] as const) {
    it(`${name} about the same pair: Acme kept, the uncertain row recorded, one conflict`, async () => {
      const result = await runWith(rows);
      expect(result.supersessions).toBe(0);
      await expectKept(db, "uncertain", CANNOT_TELL);
    });
  }
});

describe("supersede: the same rule for an MCP client's model (sampling, through integrate)", () => {
  let db: Db;
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db = openDatabase(":memory:");
    await applySchema(db);
  });
  afterEach(async () => {
    await closeDatabase(db);
    vi.restoreAllMocks();
  });

  async function runWith(reply: (ids: Ids) => unknown) {
    await seed(db);
    const asked: string[] = [];
    const result = await consolidate(db, samplingProvider(reply, asked) as never, undefined, null, INTEGRATE);
    expect(asked, "precondition: supersede was asked").toContain("supersede");
    expect(result.factsIntegrated).toBe(1);
    return result;
  }
  const one = (ids: Ids, basis?: unknown) => {
    const r: Record<string, unknown> = { existingFactId: ids.acme, reason: "Alex left Acme" };
    if (basis !== undefined) r.basis = basis;
    return r;
  };

  it("guard: basis \"change\" replaces Acme", async () => {
    const result = await runWith((ids) => one(ids, "change"));
    expect(result.supersessions).toBe(1);
    expect(await supersedesBasis(db)).toBe("change");
  });
  for (const basis of ["maybe", "replace", 7]) {
    it(`basis ${JSON.stringify(basis)}: 'none', Acme stays current, nothing recorded`, async () => {
      const result = await runWith((ids) => one(ids, basis));
      expect(result.supersessions).toBe(0);
      await expectKept(db, null);
    });
  }
  for (const basis of KEEP_VARIANTS) {
    const stored = basis.trim().toLowerCase() as "coexists" | "uncertain";
    it(`basis ${JSON.stringify(basis)} is ${JSON.stringify(stored)}: Acme kept, the keep recorded`, async () => {
      const result = await runWith((ids) => ({ ...one(ids, basis), reason: KEEP_REASON }));
      expect(result.supersessions).toBe(0);
      await expectKept(db, stored);
    });
  }
  it("basis \"Change\": Acme is replaced, recorded as \"change\"", async () => {
    const result = await runWith((ids) => one(ids, "Change"));
    expect(result.supersessions).toBe(1);
    expect(await supersedesBasis(db)).toBe("change");
  });
});

describe("supersede: the same rule on the CLI batch path (a command that skips the schema, through integrate)", () => {
  let db: Db;
  let scratch: string;
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    scratch = mkdtempSync(path.join(tmpdir(), "fh-basis-"));
    db = openDatabase(":memory:");
    await applySchema(db);
  });
  afterEach(async () => {
    await closeDatabase(db);
    vi.restoreAllMocks();
    rmSync(scratch, { recursive: true, force: true });
  });

  async function runWith(rows: RowsOf) {
    await seed(db);
    const provider = createCliProvider(
      { command: fakeClaude(scratch, rows), timeoutMs: 30_000 },
      createHeuristicProvider(PERSONAL_VOCABULARY),
    );
    const result = await consolidate(db, provider as never, undefined, null, INTEGRATE);
    const askedPath = path.join(scratch, "asked.txt");
    expect(existsSync(askedPath) ? readFileSync(askedPath, "utf-8") : "", "precondition: supersede was asked").toContain(
      "supersede",
    );
    expect(result.factsIntegrated).toBe(1);
    return result;
  }

  it("guard: basis \"change\" replaces Acme", async () => {
    const result = await runWith((ids) => [row(ids, "change")]);
    expect(result.supersessions).toBe(1);
    expect(await supersedesBasis(db)).toBe("change");
  }, 60_000);
  it("basis \"maybe\": 'none', Acme stays current, nothing recorded", async () => {
    const result = await runWith((ids) => [row(ids, "maybe")]);
    expect(result.supersessions).toBe(0);
    await expectKept(db, null);
  }, 60_000);
  it("basis \"Coexists\" is \"coexists\": Acme kept, the keep recorded", async () => {
    const result = await runWith((ids) => [keep(ids, "Coexists")]);
    expect(result.supersessions).toBe(0);
    await expectKept(db, "coexists");
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Design v4 (final): several pairs in one reply, and ties within one pair
// ---------------------------------------------------------------------------

/** Relations of one kind naming the old fact with this content: basis and reason. */
async function relationsFor(db: Db, kind: string, content: string): Promise<Array<{ basis: unknown; reason: string }>> {
  return (await db
    .prepare(
      `SELECT r.basis, r.reason FROM fact_relations r JOIN facts f ON f.id = r.related_fact_id
        WHERE r.kind = ? AND f.content = ?`,
    )
    .all(kind, content)) as Array<{ basis: unknown; reason: string }>;
}

async function statusOf(db: Db, content: string): Promise<string> {
  const r = (await db.prepare(`SELECT status FROM facts WHERE content = ?`).get(content)) as { status: string };
  return r.status;
}

describe("supersede v4: several pairs in one reply, ties within a pair (HTTP, through integrate)", () => {
  let db: Db;
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db = openDatabase(":memory:");
    await applySchema(db);
  });
  afterEach(async () => {
    await closeDatabase(db);
    vi.restoreAllMocks();
  });

  async function runWith(rows: RowsOf, withMentor = true) {
    await seed(db, undefined, withMentor);
    const asked: string[] = [];
    const result = await consolidate(db, httpRouter(rows, asked) as never, undefined, null, INTEGRATE);
    expect(asked, "precondition: supersede was asked").toContain("supersede");
    expect(result.factsIntegrated).toBe(1);
    return result;
  }
  const on = (ids: Ids, target: "acme" | "mentor", basis?: unknown, reason = "r") => {
    const id = target === "acme" ? ids.acme : ids.mentor;
    expect(id, `precondition: ${target} is a candidate`).toBeTypeOf("string");
    const r: Record<string, unknown> = { new_id: ids.new, existing_id: id, reason };
    if (basis !== undefined) r.basis = basis;
    return r;
  };

  // C3-M1: a stated keep beats a replacement of the same pair even when the
  // first readable row is about another pair (pass 2). Without pass 2 the
  // no-basis Mentor row would decide and retire Mentor.
  it("[no basis Mentor, change Acme, uncertain Acme]: the Acme uncertain keep is recorded, Mentor is not retired", async () => {
    const result = await runWith((ids) => [on(ids, "mentor"), on(ids, "acme", "change"), on(ids, "acme", "uncertain", CANNOT_TELL)]);
    expect(result.supersessions).toBe(0);
    expect(await statusOf(db, MENTOR_FACT)).toBe("active");
    expect(await statusOf(db, ACME_FACT)).toBe("active");
    expect(await relationsFor(db, "kept_alongside", ACME_FACT)).toEqual([{ basis: "uncertain", reason: CANNOT_TELL }]);
    expect(await openConflictCount(db)).toBe(1);
  });

  // C3-M2: among doubted replacements with a stated keep, uncertain is chosen first, in either order.
  for (const [name, rows] of [
    [
      "[change Acme, coexists Acme, change Mentor, uncertain Mentor]",
      (ids: Ids) => [on(ids, "acme", "change"), on(ids, "acme", "coexists", KEEP_REASON), on(ids, "mentor", "change"), on(ids, "mentor", "uncertain", CANNOT_TELL)],
    ],
    [
      "[change Mentor, uncertain Mentor, change Acme, coexists Acme]",
      (ids: Ids) => [on(ids, "mentor", "change"), on(ids, "mentor", "uncertain", CANNOT_TELL), on(ids, "acme", "change"), on(ids, "acme", "coexists", KEEP_REASON)],
    ],
  ] as const) {
    it(`${name}: both kept, the Mentor uncertain keep recorded, one conflict`, async () => {
      const result = await runWith(rows);
      expect(result.supersessions).toBe(0);
      expect(await statusOf(db, MENTOR_FACT)).toBe("active");
      expect(await statusOf(db, ACME_FACT)).toBe("active");
      expect(await relationsFor(db, "kept_alongside", MENTOR_FACT)).toEqual([{ basis: "uncertain", reason: CANNOT_TELL }]);
      expect(await relationsFor(db, "kept_alongside", ACME_FACT)).toEqual([]);
      expect(await openConflictCount(db)).toBe(1);
    });
  }

  // C3-m3: change beats correction for the winning pair (the prompt's own tie rule), either order.
  for (const [name, rows] of [
    ["[change, correction]", (ids: Ids) => [on(ids, "acme", "change", "left"), on(ids, "acme", "correction", "was wrong")]],
    ["[correction, change]", (ids: Ids) => [on(ids, "acme", "correction", "was wrong"), on(ids, "acme", "change", "left")]],
  ] as const) {
    it(`${name} about Acme: replaced as a change, with the change row's reason`, async () => {
      const result = await runWith(rows, false);
      expect(result.supersessions).toBe(1);
      expect(await relationsFor(db, "supersedes", ACME_FACT)).toEqual([{ basis: "change", reason: "left" }]);
    });
  }

  // C3-m4: the recorded reason is the first row of the chosen basis with a usable reason, either order.
  for (const [name, rows] of [
    ["[change, no reason; change, 'left Acme']", (ids: Ids) => [on(ids, "acme", "change", "  "), on(ids, "acme", "change", "left Acme")]],
    ["[change, 'left Acme'; change, no reason]", (ids: Ids) => [on(ids, "acme", "change", "left Acme"), on(ids, "acme", "change", "  ")]],
  ] as const) {
    it(`${name}: the usable reason is recorded`, async () => {
      const result = await runWith(rows, false);
      expect(result.supersessions).toBe(1);
      expect(await relationsFor(db, "supersedes", ACME_FACT)).toEqual([{ basis: "change", reason: "left Acme" }]);
    });
  }
  for (const [name, rows] of [
    ["[uncertain, no reason; uncertain, 'cannot tell']", (ids: Ids) => [on(ids, "acme", "uncertain", ""), on(ids, "acme", "uncertain", CANNOT_TELL)]],
    ["[uncertain, 'cannot tell'; uncertain, no reason]", (ids: Ids) => [on(ids, "acme", "uncertain", CANNOT_TELL), on(ids, "acme", "uncertain", "")]],
  ] as const) {
    it(`${name}: the keep is recorded with the usable reason`, async () => {
      const result = await runWith(rows, false);
      expect(result.supersessions).toBe(0);
      expect(await relationsFor(db, "kept_alongside", ACME_FACT)).toEqual([{ basis: "uncertain", reason: CANNOT_TELL }]);
    });
  }

  // Addendum 2: a row with no basis records the first usable reason among the
  // no-basis rows about its pair, in either order.
  for (const [name, rows] of [
    ["[no basis, no reason; no basis, 'left Acme']", (ids: Ids) => [on(ids, "acme", undefined, " "), on(ids, "acme", undefined, "left Acme")]],
    ["[no basis, 'left Acme'; no basis, no reason]", (ids: Ids) => [on(ids, "acme", undefined, "left Acme"), on(ids, "acme", undefined, " ")]],
  ] as const) {
    it(`${name}: Acme replaced (project rule), the usable reason recorded`, async () => {
      const result = await runWith(rows, false);
      expect(result.supersessions).toBe(1);
      expect(await relationsFor(db, "supersedes", ACME_FACT)).toEqual([{ basis: null, reason: "left Acme" }]);
    });
  }

  // Addendum 3: across different projects with no negation word in the new
  // fact, a miscased "Change" is read as change and replaces (main read it as
  // no basis, and the project rule kept both).
  it("cross-project, no negation word, basis \"Change\": Acme replaced, recorded as change", async () => {
    await seed(db, { acme: "c-dev-work", left: "c-dev-home" }, false, MOVED_FACT);
    const asked: string[] = [];
    const result = await consolidate(
      db,
      httpRouter((ids) => [on(ids, "acme", "Change", "moved to Initech")], asked) as never,
      undefined,
      null,
      INTEGRATE,
    );
    expect(asked, "precondition: supersede was asked").toContain("supersede");
    expect(result.factsIntegrated).toBe(1);
    expect(result.supersessions).toBe(1);
    expect(await statusOf(db, ACME_FACT)).not.toBe("active");
    const rel = (await db
      .prepare(
        `SELECT r.basis, r.reason, r.context_verdict FROM fact_relations r JOIN facts f ON f.id = r.related_fact_id
          WHERE r.kind = 'supersedes' AND f.content = ?`,
      )
      .all(ACME_FACT)) as Array<{ basis: unknown; reason: string; context_verdict: string }>;
    expect(rel).toEqual([{ basis: "change", reason: "moved to Initech", context_verdict: "different" }]);
  });
});

