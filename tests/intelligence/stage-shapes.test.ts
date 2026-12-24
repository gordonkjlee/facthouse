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
  domainSpellings,
  knownDomainNames,
  reconcileDecisionOf,
  samplingSupersessionVerdict,
  supersessionVerdict,
  usableDomain,
  usableSubdomain,
  usableSummary,
} from "../../src/intelligence/stage-shapes.js";
import { carriedSummary, createHeuristicProvider } from "../../src/intelligence/heuristic.js";
import * as shapes from "../../src/intelligence/stage-shapes.js";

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

describe("usableHintPair", () => {
  const pair = (d: unknown, s: unknown, known: ReadonlySet<string> = NONE) => shapes.usableHintPair(d, s, known);

  it("keeps a usable pair, normalising the domain and trimming the subdomain", () => {
    expect(pair(" Work Life ", " Reviews ")).toEqual({ domain: "work_life", subdomain: "Reviews" });
  });

  it("an unusable domain drops the subdomain with it", () => {
    expect(pair("wo\u0000rk", "reviews")).toEqual({ domain: null, subdomain: null });
    expect(pair("w".repeat(DOMAIN_MAX_CHARS + 1), "reviews")).toEqual({ domain: null, subdomain: null });
    expect(pair(null, "reviews")).toEqual({ domain: null, subdomain: null });
  });

  it("a usable domain keeps itself when the subdomain is unusable", () => {
    expect(pair("work", "re\u0000views")).toEqual({ domain: "work", subdomain: null });
    expect(pair("work", "r".repeat(DOMAIN_MAX_CHARS + 1))).toEqual({ domain: "work", subdomain: null });
    expect(pair("work", 7)).toEqual({ domain: "work", subdomain: null });
  });

  it("a known name past the new-name limit is kept; the same name unknown is not", () => {
    const long = "alex_" + "k".repeat(DOMAIN_MAX_CHARS);
    expect(pair(long, null, new Set([long]))).toEqual({ domain: long, subdomain: null });
    expect(pair(long, null)).toEqual({ domain: null, subdomain: null });
  });

  it.each([7, ["work"], { name: "work" }, true, undefined])("a non-string domain %j gives a null pair", (raw) => {
    expect(pair(raw, "reviews")).toEqual({ domain: null, subdomain: null });
  });
});

describe("needsKnownDomains", () => {
  const LONG_KNOWN = "alex_" + "k".repeat(DOMAIN_MAX_CHARS);
  const CORPUS: unknown[] = [
    "work", " Work ", "Work Life", "beekeeping", "w".repeat(DOMAIN_MAX_CHARS), "w".repeat(DOMAIN_MAX_CHARS + 1),
    LONG_KNOWN, "健".repeat(DOMAIN_MAX_CHARS), "健".repeat(DOMAIN_MAX_CHARS + 1),
    "★", " ★ ", "—", "---", "🐝", "\u200b", "❤️", "★ work",
    "", "   ", "wo\u0000rk", "\u0000", "x".repeat(KNOWN_DOMAIN_MAX_BYTES + 1),
    null, undefined, 7, ["work"], { name: "work" }, true,
  ];
  const KNOWN_SETS: ReadonlySet<string>[] = [
    NONE,
    knownDomainNames([
      { name: "work", subdomains: [] },
      { name: "★", subdomains: [] },
      { name: "—", subdomains: [] },
      { name: "🐝", subdomains: [] },
      { name: "\u200b", subdomains: [] },
      { name: LONG_KNOWN, subdomains: [] },
      { name: "x".repeat(KNOWN_DOMAIN_MAX_BYTES + 1), subdomains: [] },
    ]),
  ];

  /** What a capture stores when it reads the store's domains only if `gate` says so. */
  const gated = (gate: (raw: unknown) => boolean, raw: unknown, known: ReadonlySet<string>) =>
    usableDomain(raw, gate(raw) ? known : NONE);

  function differences(gate: (raw: unknown) => boolean): string[] {
    const out: string[] = [];
    for (const known of KNOWN_SETS) {
      for (const raw of CORPUS) {
        const always = usableDomain(raw, known);
        const skipped = gated(gate, raw, known);
        if (always !== skipped) out.push(`${JSON.stringify(raw)}: ${JSON.stringify(always)} vs ${JSON.stringify(skipped)}`);
      }
    }
    return out;
  }

  it("gives the same answer as always reading, over the corpus and both vocabularies", () => {
    expect(differences((raw) => shapes.needsKnownDomains(raw))).toEqual([]);
  });

  it("the comparison can fail: a length-only gate misfiles a known no-word domain", () => {
    const lengthOnly = (raw: unknown) =>
      typeof raw === "string" && [...raw.trim()].length > DOMAIN_MAX_CHARS;
    const misfiled = differences(lengthOnly);
    expect(misfiled.some((d) => d.startsWith('"★"'))).toBe(true);
  });

  it("needs no read for a non-string, a blank, a NUL or a name the empty set accepts", () => {
    for (const raw of [null, undefined, 7, ["work"], "", "   ", "wo\u0000rk", "work", "Work Life", "w".repeat(DOMAIN_MAX_CHARS)]) {
      expect(shapes.needsKnownDomains(raw), JSON.stringify(raw)).toBe(false);
    }
    for (const raw of ["★", "—", "w".repeat(DOMAIN_MAX_CHARS + 1), LONG_KNOWN]) {
      expect(shapes.needsKnownDomains(raw), JSON.stringify(raw)).toBe(true);
    }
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

  // fix/supersede-unknown-basis Design v2 (CB-1): a given keep row about a
  // pair means that pair is never retired, and the verdict is the keep row
  // (normalised basis, its reason) so integrate records it — in every order,
  // whatever the competing row is. Replaces #460's "keeps and replaces = none".
  const keepRow = (existing_id: string, basis: string) => ({ new_id: "n1", existing_id, reason: "both hold", basis });
  const kept = (basis: string) => ({ existingId: "e1", reason: "both hold", basis });

  it("a reply that both replaces and keeps the same pair is the keep, either order", () => {
    for (const keep of ["coexists", "uncertain"]) {
      expect(supersessionVerdict([keepRow("e1", keep), hit("e1", "change")], "n1", allowed)).toEqual(kept(keep));
      expect(supersessionVerdict([hit("e1", "change"), keepRow("e1", keep)], "n1", allowed)).toEqual(kept(keep));
    }
  });

  it("a keep row beside a no-basis or an unreadable row about the same pair is the keep, either order", () => {
    for (const other of [hit("e1"), hit("e1", "replace"), hit("e1", 7)]) {
      expect(supersessionVerdict([other, keepRow("e1", "uncertain")], "n1", allowed)).toEqual(kept("uncertain"));
      expect(supersessionVerdict([keepRow("e1", "uncertain"), other], "n1", allowed)).toEqual(kept("uncertain"));
      expect(supersessionVerdict([other, keepRow("e1", "coexists")], "n1", allowed)).toEqual(kept("coexists"));
    }
  });

  it("uncertain beats coexists for one pair, in every order and beside any other row (Design v3, C2-M2)", () => {
    const unsure = { new_id: "n1", existing_id: "e1", reason: "cannot tell", basis: "uncertain" };
    const both = keepRow("e1", "coexists");
    const want = { existingId: "e1", reason: "cannot tell", basis: "uncertain" };
    for (const rows of [
      [both, unsure],
      [unsure, both],
      [hit("e1", "change"), both, unsure],
      [hit("e1", "change"), unsure, both],
      [hit("e1"), both, unsure],
      [hit("e1"), unsure, both],
      [hit("e1", "maybe"), both, unsure],
      [unsure, hit("e1", "maybe"), both],
    ]) {
      expect(supersessionVerdict(rows, "n1", allowed), JSON.stringify(rows)).toEqual(want);
    }
  });

  // Design v4 (final).
  const row4 = (existing_id: string, basis: unknown, reason: unknown = "r") => ({ new_id: "n1", existing_id, reason, basis });

  it("C3-M1: a stated keep beats a replacement of its pair when the first readable row is about another pair (pass 2)", () => {
    expect(supersessionVerdict([hit("e2"), row4("e1", "change"), row4("e1", "uncertain", "cannot tell")], "n1", allowed)).toEqual({
      existingId: "e1",
      reason: "cannot tell",
      basis: "uncertain",
    });
    expect(supersessionVerdict([hit("e2"), row4("e1", "change"), row4("e1", "coexists", "both")], "n1", allowed)).toEqual({
      existingId: "e1",
      reason: "both",
      basis: "coexists",
    });
  });

  it("C3-M2: among doubted replacements with a keep, the uncertain keep is chosen, either order", () => {
    const want = { existingId: "e2", reason: "cannot tell", basis: "uncertain" };
    const a = [row4("e1", "change"), row4("e1", "coexists", "both")];
    const m = [row4("e2", "change"), row4("e2", "uncertain", "cannot tell")];
    expect(supersessionVerdict([...a, ...m], "n1", allowed)).toEqual(want);
    expect(supersessionVerdict([...m, ...a], "n1", allowed)).toEqual(want);
    // With no uncertain keep, the first doubted target's coexists keep.
    expect(supersessionVerdict([row4("e2", "change"), row4("e1", "change"), row4("e1", "coexists", "b1"), row4("e2", "coexists", "b2")], "n1", allowed)).toEqual({
      existingId: "e2",
      reason: "b2",
      basis: "coexists",
    });
  });

  it("C3-m3: for the winning pair, change beats correction (the prompt's tie rule), and update beats correction, either order", () => {
    for (const rows of [
      [row4("e1", "change", "left"), row4("e1", "correction", "wrong")],
      [row4("e1", "correction", "wrong"), row4("e1", "change", "left")],
      [row4("e1", "Correction", "wrong"), row4("e1", " CHANGE ", "left")],
    ]) {
      expect(supersessionVerdict(rows, "n1", allowed)).toEqual({ existingId: "e1", reason: "left", basis: "change" });
    }
    for (const rows of [
      [row4("e1", "update", "u"), row4("e1", "correction", "wrong")],
      [row4("e1", "correction", "wrong"), row4("e1", "update", "u")],
    ]) {
      expect(supersessionVerdict(rows, "n1", allowed)).toEqual({ existingId: "e1", reason: "u", basis: "update" });
    }
    for (const rows of [
      [row4("e1", "update", "u"), row4("e1", "change", "left")],
      [row4("e1", "change", "left"), row4("e1", "update", "u")],
    ]) {
      expect(supersessionVerdict(rows, "n1", allowed)).toEqual({ existingId: "e1", reason: "left", basis: "change" });
    }
  });

  it("Addendum 2: a row with no basis records the first usable reason among the no-basis rows about its pair, either order", () => {
    for (const bad of ["", "  ", 7, null, "a\u0000b"]) {
      for (const rows of [
        [hit("e1"), row4("e1", undefined, bad), row4("e1", undefined, "left")],
        [row4("e1", undefined, bad), row4("e1", undefined, "left")],
        [row4("e1", undefined, "left"), row4("e1", undefined, bad)],
      ]) {
        const reply = rows.map((r) => ({ ...r, reason: r.reason === "r" ? bad : r.reason }));
        expect(supersessionVerdict(reply, "n1", allowed), JSON.stringify(reply)).toEqual({ existingId: "e1", reason: "left", basis: undefined });
      }
    }
    // None usable: the first row's.
    expect(supersessionVerdict([row4("e1", undefined, ""), row4("e1", undefined, 7)], "n1", allowed)?.reason).toBe("");
  });

  it("Addendum 2: a no-basis row never takes its reason from a row about another old fact", () => {
    expect(supersessionVerdict([row4("e1", undefined, ""), row4("e2", undefined, "OTHER")], "n1", allowed)).toEqual({
      existingId: "e1",
      reason: "",
      basis: undefined,
    });
  });

  it("C3-m4: the reason is the first row of the chosen basis with a usable reason, either order", () => {
    for (const bad of ["", "   ", 7, null, "a\u0000b"]) {
      for (const rows of [
        [row4("e1", "change", bad), row4("e1", "change", "left")],
        [row4("e1", "change", "left"), row4("e1", "change", bad)],
        [row4("e1", "uncertain", bad), row4("e1", "change", "x"), row4("e1", "uncertain", "left")],
      ]) {
        expect(supersessionVerdict(rows, "n1", allowed)?.reason, JSON.stringify(rows)).toBe("left");
      }
    }
    // No usable reason among the chosen basis's rows: the first such row's (the candidate then says "no reason returned").
    expect(supersessionVerdict([row4("e1", "change", ""), row4("e1", "change", 7)], "n1", allowed)?.reason).toBe("");
  });

  it("a keep in another case or with spaces is that keep, normalised", () => {
    expect(supersessionVerdict([keepRow("e1", "Coexists")], "n1", allowed)).toEqual(kept("coexists"));
    expect(supersessionVerdict([hit("e1", "change"), keepRow("e1", " UNCERTAIN\n")], "n1", allowed)).toEqual(kept("uncertain"));
  });

  it("a replacement basis in another case is that basis, normalised", () => {
    expect(supersessionVerdict([hit("e1", "Change")], "n1", allowed)).toEqual({ existingId: "e1", reason: "r", basis: "change" });
    expect(supersessionVerdict([hit("e1", " UPDATE ")], "n1", allowed)?.basis).toBe("update");
  });

  it("an unreadable basis is 'none'; doubt from an unreadable row alone (no keep row) is 'none', either order", () => {
    for (const basis of ["replace", "maybe", "yes", 7, true, {}, ["change"], "co\u0000exists"]) {
      expect(supersessionVerdict([hit("e1", basis)], "n1", allowed), JSON.stringify(basis)).toBeNull();
    }
    expect(supersessionVerdict([hit("e1", "maybe"), hit("e1", "change")], "n1", allowed)).toBeNull();
    expect(supersessionVerdict([hit("e1", "change"), hit("e1", "maybe")], "n1", allowed)).toBeNull();
    expect(supersessionVerdict([hit("e1", "maybe"), hit("e1")], "n1", allowed)).toBeNull();
  });

  it("an unreadable row about one pair does not block a clean replacement of another", () => {
    expect(supersessionVerdict([hit("e1", "maybe"), hit("e2", "change")], "n1", allowed)).toEqual({
      existingId: "e2",
      reason: "r",
      basis: "change",
    });
  });

  // CA-2, accepted (main's behaviour, outside this fix's same-pair scope):
  // rows about DIFFERENT old facts still decide by order when none gives a
  // replacement basis — the first readable row decides. Pinned so a change is
  // deliberate.
  it("rows about different old facts: the first readable row decides (accepted order dependence)", () => {
    expect(supersessionVerdict([keepRow("e1", "coexists"), hit("e2")], "n1", allowed)).toEqual(kept("coexists"));
    expect(supersessionVerdict([hit("e2"), keepRow("e1", "coexists")], "n1", allowed)).toEqual({
      existingId: "e2",
      reason: "r",
      basis: undefined,
    });
  });

  // C2-m3, accepted (cross-pair, like CA-2): a replacement of e1 that an
  // unreadable row doubts is no answer, and the first readable row decides —
  // so an uncertain row about e2 is recorded only when it comes first. Main
  // retired e1 in both orders. Pinned so a change is deliberate.
  it("a doubted replacement of e1 beside an uncertain row about e2: the first readable row decides (accepted)", () => {
    const unsureE2 = { new_id: "n1", existing_id: "e2", reason: "cannot tell", basis: "uncertain" };
    expect(supersessionVerdict([hit("e1", "change"), hit("e1", "maybe"), unsureE2], "n1", allowed)).toBeNull();
    expect(supersessionVerdict([unsureE2, hit("e1", "change"), hit("e1", "maybe")], "n1", allowed)).toEqual({
      existingId: "e2",
      reason: "cannot tell",
      basis: "uncertain",
    });
  });

  it("rows about different old facts: an unreadable row is skipped (no answer), a keep row is an answer", () => {
    expect(supersessionVerdict([hit("e1", "maybe"), hit("e2")], "n1", allowed)?.existingId).toBe("e2");
    expect(supersessionVerdict([hit("e2"), hit("e1", "maybe")], "n1", allowed)?.existingId).toBe("e2");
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

  it("reads the basis with the same reader: normalised, unreadable is 'none', missing is kept as missing", () => {
    expect(samplingSupersessionVerdict({ existingFactId: "e1", reason: "moved", basis: "Change" }, allowed)?.basis).toBe("change");
    expect(samplingSupersessionVerdict({ existingFactId: "e1", reason: "both", basis: " UNCERTAIN " }, allowed)?.basis).toBe(
      "uncertain",
    );
    for (const basis of ["maybe", "replace", 7, true, {}]) {
      expect(samplingSupersessionVerdict({ existingFactId: "e1", reason: "x", basis }, allowed), JSON.stringify(basis)).toBeNull();
    }
    expect(samplingSupersessionVerdict({ existingFactId: "e1", reason: "moved" }, allowed)).toEqual({
      existingId: "e1",
      reason: "moved",
      basis: undefined,
    });
  });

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

describe("domainSpellings", () => {
  const NFC = "caf\u00e9";
  const NFD = "cafe\u0301";
  const map = (rows: Array<[string, number]>) =>
    Object.fromEntries(domainSpellings(rows.map(([domain, count]) => ({ domain, count }))));

  it("maps the normalised name to an older store's non-NFC spelling", () => {
    expect(map([[NFD, 1]])).toEqual({ [NFC]: NFD });
  });

  it("maps nothing when the store already uses the normalised name", () => {
    expect(map([[NFC, 2]])).toEqual({});
    expect(map([["work", 5]])).toEqual({});
  });

  it("the spelling with more facts ever filed wins; a tie goes to the normalised name", () => {
    expect(map([[NFD, 3], [NFC, 2]])).toEqual({ [NFC]: NFD });
    expect(map([[NFC, 3], [NFD, 2]])).toEqual({});
    expect(map([[NFD, 2], [NFC, 2]])).toEqual({});
    expect(map([[NFC, 2], [NFD, 2]])).toEqual({});
  });

  it("between two non-NFC spellings: more facts, then code-unit order", () => {
    // Two spellings of one name, neither NFC: the marks in either order.
    const a = "e\u0301\u0323".normalize("NFD"); // canonical order: dot below first
    const b = "e\u0301\u0323"; // as typed, not in canonical order
    const key = a.normalize("NFC");
    expect(a).not.toBe(b);
    expect(b.normalize("NFC")).toBe(key);
    expect(map([[a, 1], [b, 2]])).toEqual({ [key]: b });
    const first = a < b ? a : b;
    expect(map([[a, 1], [b, 1]])).toEqual({ [key]: first });
    expect(map([[b, 1], [a, 1]])).toEqual({ [key]: first });
  });

  it("a raw spelling the old rule could not have written never qualifies", () => {
    // Capitals and spaces: `init` stores config names raw; facts were never filed there.
    expect(map([["Cafe\u0301", 9]])).toEqual({});
    expect(map([["garden plans", 9]])).toEqual({});
  });

  it("a spelling over the known-name byte bound as written does not qualify", () => {
    const composed = "\uac01".repeat(300);
    const decomposed = composed.normalize("NFD");
    expect(Buffer.byteLength(decomposed, "utf8")).toBeGreaterThan(KNOWN_DOMAIN_MAX_BYTES);
    expect(map([[decomposed, 1]])).toEqual({});
  });
});
