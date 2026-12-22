/**
 * The one definition of a usable classify, reconcile, supersede and
 * summarise reply (src/intelligence/stage-shapes.ts): every export, at its
 * boundaries. The regression behind it is
 * tests/regressions/http-stage-reply-shapes.test.ts.
 */

import { describe, it, expect } from "vitest";
import {
  DOMAIN_MAX_CHARS,
  DOMAIN_PAIR_MAX_BYTES,
  KNOWN_DOMAIN_MAX_BYTES,
  RECONCILE_DECISIONS,
  REPLY_KEYS,
  REPLY_SENTENCE,
  SAMPLING_REPLY_KEYS,
  SAMPLING_REPLY_SENTENCE,
  classificationsById,
  knownDomainNames,
  reconcileDecisionOf,
  samplingSupersessionVerdict,
  supersessionVerdict,
  usableDomain,
  usableSubdomain,
  usableSummary,
} from "../../src/intelligence/stage-shapes.js";
import { carriedSummary, createHeuristicProvider } from "../../src/intelligence/heuristic.js";

const NONE = new Set<string>();

describe("usableDomain", () => {
  it("normalises a usable new name", () => {
    expect(usableDomain(" Work Life ", NONE)).toBe("work_life");
  });

  it.each([null, undefined, 7, ["work"], { name: "work" }, true])("refuses %j", (raw) => {
    expect(usableDomain(raw, NONE)).toBeNull();
  });

  it.each(["", "   ", "wo\u0000rk", "—", "---", "\u200b", "❤️"])("refuses %j", (raw) => {
    expect(usableDomain(raw, NONE)).toBeNull();
  });

  it(`a new name is at most ${DOMAIN_MAX_CHARS} code points`, () => {
    expect(usableDomain("a".repeat(DOMAIN_MAX_CHARS), NONE)).toBe("a".repeat(DOMAIN_MAX_CHARS));
    expect(usableDomain("a".repeat(DOMAIN_MAX_CHARS + 1), NONE)).toBeNull();
    // Code points, not UTF-16 units.
    expect(usableDomain("𝒜".repeat(DOMAIN_MAX_CHARS), NONE)).not.toBeNull();
  });

  it("a name the vocabulary already has is usable at any length up to the byte cap", () => {
    const long = "b".repeat(200);
    const known = knownDomainNames([{ name: long, subdomains: [] }]);
    expect(usableDomain(long, known)).toBe(long);
    expect(usableDomain(long, NONE)).toBeNull();
    const atCap = "c".repeat(KNOWN_DOMAIN_MAX_BYTES);
    const overCap = "c".repeat(KNOWN_DOMAIN_MAX_BYTES + 1);
    const knownBoth = knownDomainNames([
      { name: atCap, subdomains: [] },
      { name: overCap, subdomains: [] },
    ]);
    expect(usableDomain(atCap, knownBoth)).toBe(atCap);
    expect(usableDomain(overCap, knownBoth)).toBeNull();
  });

  it("a known name is matched after normalising, and a blank answer is never the fallback domain", () => {
    const known = knownDomainNames([{ name: "General", subdomains: [] }]);
    expect(usableDomain("GENERAL", known)).toBe("general");
    expect(usableDomain("  ", known)).toBeNull();
  });
});

describe("usableSubdomain", () => {
  it("trims a usable name", () => {
    expect(usableSubdomain(" eng ", "work")).toBe("eng");
  });

  it.each([null, 7, {}, [], "", "  ", "e\u0000ng", "—"])("leaves out %j", (raw) => {
    expect(usableSubdomain(raw, "work")).toBeNull();
  });

  it(`at most ${DOMAIN_MAX_CHARS} code points`, () => {
    expect(usableSubdomain("s".repeat(DOMAIN_MAX_CHARS), "work")).not.toBeNull();
    expect(usableSubdomain("s".repeat(DOMAIN_MAX_CHARS + 1), "work")).toBeNull();
  });

  it(`left out when the pair passes ${DOMAIN_PAIR_MAX_BYTES} bytes`, () => {
    const domain = "d".repeat(DOMAIN_PAIR_MAX_BYTES - 3);
    expect(usableSubdomain("abc", domain)).toBe("abc");
    expect(usableSubdomain("abcd", domain)).toBeNull();
  });
});

describe("classificationsById", () => {
  it("keeps usable rows, skips the rest, first usable row per id wins", () => {
    const map = classificationsById(
      [
        null,
        7,
        "work",
        { domain: "work" },
        { id: 1, domain: "work" },
        { id: "a", domain: 7 },
        { id: "a", domain: "work", subdomain: { x: 1 } },
        { id: "a", domain: "home" },
        { id: "b", domain: "studio", subdomain: "design" },
      ],
      NONE,
    );
    expect([...map.entries()]).toEqual([
      ["a", { domain: "work", subdomain: null }],
      ["b", { domain: "studio", subdomain: "design" }],
    ]);
  });

  it.each([null, {}, "rows", 7])("a value that is not a list answers nothing: %j", (rows) => {
    expect(classificationsById(rows, NONE).size).toBe(0);
  });
});

describe("reconcileDecisionOf", () => {
  const ids = new Set(["f1"]);
  it("the first object row with a known decision decides", () => {
    expect(reconcileDecisionOf([null, { decision: "maybe" }, { decision: "noop" }, { decision: "add" }], ids)).toEqual({
      kind: "noop",
    });
    expect(reconcileDecisionOf([{ decision: "add" }], ids)).toEqual({ kind: "add" });
  });

  it("enrich needs an existing id it was shown, else add", () => {
    expect(reconcileDecisionOf([{ decision: "enrich", existingFactId: "f1" }], ids)).toEqual({
      kind: "enrich",
      existingFactId: "f1",
    });
    expect(reconcileDecisionOf([{ decision: "enrich", existingFactId: "made-up" }], ids)).toEqual({ kind: "add" });
    expect(reconcileDecisionOf([{ decision: "enrich" }], ids)).toEqual({ kind: "add" });
  });

  it.each([null, [], [null], ["add"], [{ decision: 7 }], [{ decision: "maybe" }], {}])("no decision: %j", (rows) => {
    expect(reconcileDecisionOf(rows, ids)).toBeNull();
  });

  it("names the same decisions the CLI schema allows", () => {
    expect(RECONCILE_DECISIONS).toEqual(["add", "noop", "enrich"]);
  });
});

describe("supersessionVerdict", () => {
  const allowed = (id: string) => id === "e1" || id === "e2";
  const hit = (existing_id: unknown, basis?: unknown) => ({ new_id: "n1", existing_id, reason: "r", basis });

  it.each([undefined, null, "none", {}, 7, [], [null], ["none"], [false], [0], [[]]])("'none' for %j", (rows) => {
    expect(supersessionVerdict(rows, "n1", allowed)).toBeNull();
  });

  it("a row naming the fact with no usable target is 'none'", () => {
    for (const target of [null, undefined, "", 7, "made-up"]) {
      expect(supersessionVerdict([hit(target)], "n1", allowed)).toBeNull();
    }
  });

  it("rows naming other facts, or naming it under another key, are 'none'", () => {
    expect(supersessionVerdict([{ new_id: "n2", existing_id: "e1" }], "n1", allowed)).toBeNull();
    expect(supersessionVerdict([{ id: "n1", existing_id: "e1" }], "n1", allowed)).toBeNull();
    expect(supersessionVerdict([{ newId: "n1", existingId: "e1" }], "n1", allowed)).toBeNull();
  });

  it("an allowed replacement wins over a 'none' or coexists row, in either order", () => {
    for (const rows of [
      [hit(null), hit("e1", "change")],
      [hit("e1", "change"), hit(null)],
      [hit("e2", "coexists"), hit("e1", "correction")],
    ]) {
      expect(supersessionVerdict(rows, "n1", allowed)?.existingId).toBe("e1");
    }
  });

  it("without a replacement basis, the first row naming the fact decides (today's rule)", () => {
    expect(supersessionVerdict([hit("e2", "coexists"), hit("e1")], "n1", allowed)).toEqual({
      existingId: "e2",
      reason: "r",
      basis: "coexists",
    });
    expect(supersessionVerdict([hit(null), hit("e1")], "n1", allowed)).toBeNull();
    expect(supersessionVerdict([hit("e1"), hit(null)], "n1", allowed)?.existingId).toBe("e1");
  });

  it("reads the whole reply: a list, `supersessions` or `supersession` as a list or one object, or a top-level row", () => {
    const row = hit("e1", "change");
    for (const reply of [
      [row],
      { supersessions: [row] },
      { supersessions: row },
      { supersession: [row] },
      { supersession: row },
      row,
    ]) {
      expect(supersessionVerdict(reply, "n1", allowed)?.existingId, JSON.stringify(reply)).toBe("e1");
    }
  });

  it.each([{}, { supersessions: null }, { supersessions: "none" }, { supersession: 7 }, { reason: "none" }, { new_id: "n2", existing_id: "e1" }])(
    "a reply with no row for the fact is 'none': %j",
    (reply) => {
      expect(supersessionVerdict(reply, "n1", allowed)).toBeNull();
    },
  );

  it("a reply that both replaces and keeps the same pair is 'none', either order", () => {
    for (const keep of ["coexists", "uncertain"]) {
      expect(supersessionVerdict([hit("e1", keep), hit("e1", "change")], "n1", allowed)).toBeNull();
      expect(supersessionVerdict([hit("e1", "change"), hit("e1", keep)], "n1", allowed)).toBeNull();
    }
  });

  it("a contradiction about one pair does not cancel a clean replacement of another", () => {
    expect(
      supersessionVerdict([hit("e1", "coexists"), hit("e1", "change"), hit("e2", "correction")], "n1", allowed)?.existingId,
    ).toBe("e2");
  });
});

describe("samplingSupersessionVerdict", () => {
  const allowed = (id: string) => id === "e1";
  it.each([null, false, 0, "none", "null", [], [{ existingFactId: "e1" }], {}, { existingFactId: null }, { existingFactId: "x" }])(
    "'none' for %j",
    (parsed) => {
      expect(samplingSupersessionVerdict(parsed, allowed)).toBeNull();
    },
  );

  it("an object naming an allowed fact is a replacement", () => {
    expect(samplingSupersessionVerdict({ existingFactId: "e1", reason: "moved", basis: "change" }, allowed)).toEqual({
      existingId: "e1",
      reason: "moved",
      basis: "change",
    });
  });
});

describe("usableSummary", () => {
  it("keeps a summary and its string threads", () => {
    expect(usableSummary({ summary: "Alex moved.", openThreads: [null, 7, "", " ", "a\u0000b", "Ask Sam"] })).toEqual({
      summary: "Alex moved.",
      openThreads: ["Ask Sam"],
    });
    expect(usableSummary({ summary: "Alex moved.", openThreads: "Ask Sam" })).toEqual({
      summary: "Alex moved.",
      openThreads: [],
    });
  });

  it.each([null, [], "text", {}, { summary: 7 }, { summary: "   " }, { summary: "a\u0000b" }])("no summary: %j", (reply) => {
    expect(usableSummary(reply)).toBeNull();
  });
});

describe("prompt sentences name their own envelope's keys", () => {
  for (const stage of ["classify", "reconcile", "supersede", "summarise"] as const) {
    it(`HTTP/CLI ${stage}`, () => {
      for (const key of REPLY_KEYS[stage]) expect(REPLY_SENTENCE[stage]).toContain(key);
    });
    it(`sampling ${stage}`, () => {
      for (const key of SAMPLING_REPLY_KEYS[stage]) expect(SAMPLING_REPLY_SENTENCE[stage]).toContain(key);
    });
  }

  it("the wording is the same as before the keys came from one list", () => {
    expect(REPLY_SENTENCE.classify).toBe("Return strictly {classifications: [{id, domain, subdomain}]}.");
    expect(REPLY_SENTENCE.reconcile).toBe("Return strictly {decisions: [{id, decision, existingFactId?}]}.");
    expect(REPLY_SENTENCE.supersede).toBe("Return strictly {supersessions: [{new_id, existing_id, reason, basis}]}");
    expect(REPLY_SENTENCE.summarise).toBe("Return strictly {summary, openThreads}.");
    expect(SAMPLING_REPLY_SENTENCE.supersede).toBe(
      "Respond with JSON only: either {existingFactId: '...', reason: '...', basis: '...'} or null. No prose.",
    );
    expect(SAMPLING_REPLY_SENTENCE.reconcile).toBe(
      "Respond with JSON only: {decision: 'add'} | {decision: 'noop'} | {decision: 'enrich', existingFactId: '...'}. No prose.",
    );
    expect(SAMPLING_REPLY_SENTENCE.summarise).toBe("Respond with JSON only: {summary: string, openThreads: string[]}. No prose.");
  });
});

describe("the rules' summary carries closed topics", () => {
  it("carriedSummary: the prior, or 'No facts integrated.', plus the gists", () => {
    expect(carriedSummary("Alex works at Acme.", ["Planning the move", " "])).toBe(
      "Alex works at Acme. Closed topics: Planning the move.",
    );
    expect(carriedSummary(null)).toBe("No facts integrated.");
    expect(carriedSummary(undefined, ["A", "B"])).toBe("No facts integrated. Closed topics: A; B.");
  });

  it("the heuristic summarise folds the gists on both branches", async () => {
    const rules = createHeuristicProvider();
    const empty = await rules.summarise([], [], "Prior.", ["Gist one"]);
    expect(empty.summary).toBe("Prior. Closed topics: Gist one.");
    const fact = { content: "Alex left Acme", domain: "work", subdomain: null } as never;
    const full = await rules.summarise([], [fact], "Prior.", ["Gist two"]);
    expect(full.summary).toContain("Prior.");
    expect(full.summary).toContain("Closed topics: Gist two.");
  });
});
