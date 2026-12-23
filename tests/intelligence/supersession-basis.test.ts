/**
 * fix/supersede-unknown-basis: the one reader of a supersede reply's `basis`
 * (`readSupersessionBasis`, src/intelligence/supersession.ts). Three
 * outcomes: a basis the data model knows (trimmed, lower-cased), no basis,
 * or a value that cannot be read — which is doubt, never a replacement.
 * `update` is read as given: it is a listed replacement basis in the data
 * model ("replaced, cause unknown", what every pre-split row means), though
 * providers are only offered PROVIDER_SUPERSESSION_BASES.
 */

import { describe, it, expect } from "vitest";
import * as supersession from "../../src/intelligence/supersession.js";

type Reader = (raw: unknown) => unknown;

function reader(): Reader {
  const read = (supersession as Record<string, unknown>).readSupersessionBasis;
  expect(read, "readSupersessionBasis is exported").toBeTypeOf("function");
  return read as Reader;
}

describe("readSupersessionBasis", () => {
  it.each([
    ["change", "change"],
    ["correction", "correction"],
    ["coexists", "coexists"],
    ["uncertain", "uncertain"],
    ["update", "update"],
    [" Change\n", "change"],
    ["UPDATE", "update"],
    ["Coexists", "coexists"],
    ["\tUNCERTAIN ", "uncertain"],
  ])("%j is given %j", (raw, basis) => {
    expect(reader()(raw)).toEqual({ kind: "given", basis });
  });

  it.each([undefined, null, "", "   ", "\n"])("%j is missing", (raw) => {
    expect(reader()(raw)).toEqual({ kind: "missing" });
  });

  // Each value wrapped, so it.each does not spread a list into arguments.
  it.each(
    (["replace", "maybe", "yes", "supersedes", "none", "co\u0000exists", "change\u0000", 7, 0, true, false, {}, { kind: "change" }, [], ["change"]] as unknown[]).map(
      (v) => [v],
    ),
  )(
    "%j is unreadable",
    (raw) => {
      expect(reader()(raw)).toEqual({ kind: "unreadable" });
    },
  );
});

describe("usableReason", () => {
  it("keeps a string with something besides spaces and no NUL, as given", async () => {
    const { usableReason } = await import("../../src/intelligence/supersession.js");
    expect(usableReason("Alex left Acme")).toBe("Alex left Acme");
    expect(usableReason("  padded  ")).toBe("  padded  ");
  });

  it.each(([undefined, null, "", "   ", "\n", "a\u0000b", 7, true, {}, ["left"]] as unknown[]).map((v) => [v]))(
    "%j is not a usable reason",
    async (raw) => {
      const { usableReason } = await import("../../src/intelligence/supersession.js");
      expect(usableReason(raw)).toBeNull();
    },
  );
});
