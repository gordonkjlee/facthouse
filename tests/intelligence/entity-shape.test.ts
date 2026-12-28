/**
 * fix/untyped-entity-crash: the one definition of a usable entity, and the
 * one statement of that shape every model-facing prompt carries.
 *
 * `usableEntities` is the only reader of an entity list a model or a stored
 * row hands the engine. Never throws; counts what it skips.
 *
 * Synthetic names only (Alex, Acme, Initech).
 */

import { describe, it, expect } from "vitest";
import type { HttpFetcher } from "../../src/intelligence/http.js";
import { inRun } from "../helpers/run-meter.js";

const { usableEntities, entityListsById, ENTITY_SHAPE_INSTRUCTION, ENTITY_REQUIRED_KEYS, ENTITY_MAX_CHARS } =
  await import("../../src/intelligence/entity-shape.js");
const { createHttpProvider } = await import("../../src/intelligence/http.js");
const { buildExtractPrompt } = await import("../../src/intelligence/extract-prompt.js");
const { createSamplingProvider } = await import("../../src/intelligence/sampling.js");

const ACME = { name: "Acme", type: "organisation", relationship: "subject_of" };

describe("usableEntities", () => {
  const kept: Array<[string, unknown, unknown]> = [
    ["a well-formed entity", ACME, ACME],
    ["a padded type (trimmed)", { ...ACME, type: " organisation " }, ACME],
    ["subject_of in another case and padded (the subject link)", { ...ACME, relationship: " Subject_Of " }, ACME],
    ["another relationship (kept as sent)", { ...ACME, relationship: " Employer " }, { ...ACME, relationship: " Employer " }],
    ["a name with spaces round it (kept as sent: storage canonicalises names)", { ...ACME, name: " Acme " }, { ...ACME, name: " Acme " }],
    ["a string existing_id", { ...ACME, existing_id: "e1" }, { ...ACME, existing_id: "e1" }],
    ["an object existing_id (ignored, resolves by name)", { ...ACME, existing_id: { id: 1 } }, ACME],
    ["a null existing_id", { ...ACME, existing_id: null }, ACME],
    ["an empty existing_id", { ...ACME, existing_id: "" }, ACME],
    ["an existing_id with NUL (Postgres cannot bind it)", { ...ACME, existing_id: "e\u00001" }, ACME],
    ["unknown keys (stripped)", { ...ACME, confidence: 0.9, note: "x" }, ACME],
    // A name needs one visible character, not a letter (challenge R3-2):
    // storage finds these again by their exact canonical name.
    ["an emoji-only name", { ...ACME, name: "\u2764\ufe0f" }, { ...ACME, name: "\u2764\ufe0f" }],
    ["a punctuation-only name", { ...ACME, name: "!!!" }, { ...ACME, name: "!!!" }],
    ["a symbol-only name", { ...ACME, name: "\u2605" }, { ...ACME, name: "\u2605" }],
  ];
  for (const [label, input, output] of kept) {
    it(`keeps ${label}`, () => {
      expect(usableEntities([input])).toEqual({ entities: [output], dropped: 0 });
    });
  }

  const dropped: Array<[string, unknown]> = [
    ["no type", { name: "Acme", relationship: "subject_of" }],
    ["a null type", { ...ACME, type: null }],
    ["a number type", { ...ACME, type: 7 }],
    ["an array type", { ...ACME, type: ["organisation"] }],
    ["a blank type", { ...ACME, type: "  " }],
    ["no name", { type: "organisation", relationship: "subject_of" }],
    ["an empty name", { ...ACME, name: "" }],
    ["a blank name", { ...ACME, name: "   " }],
    ["a number name", { ...ACME, name: 42 }],
    ["no relationship", { name: "Acme", type: "organisation" }],
    ["an object relationship", { ...ACME, relationship: { role: "x" } }],
    ["a blank relationship", { ...ACME, relationship: " " }],
    // Usable name/type means foldEntityToken(x) !== "" (challenge R2-3).
    ["a zero-width-space name", { ...ACME, name: "\u200b" }],
    ["a dash-only name", { ...ACME, name: "\u2014" }],
    ["a zero-width-space type", { ...ACME, type: "\u200b" }],
    ["a dash-only type", { ...ACME, type: "\u2014" }],
    // Types keep the stricter fold rule: a type is fed back to the model as vocabulary.
    ["an emoji-only type", { ...ACME, type: "\u2764\ufe0f" }],
    ["a punctuation-only type", { ...ACME, type: "!!!" }],
    ["a dash-only name made of hyphens", { ...ACME, name: "---" }],
    ["a name of spaces and a zero-width joiner", { ...ACME, name: " \u200d " }],
    ["NUL in the name", { ...ACME, name: "Ac\u0000me" }],
    ["NUL in the type", { ...ACME, type: "organi\u0000sation" }],
    ["NUL in the relationship", { ...ACME, relationship: "subject_of\u0000" }],
    ["an id only (no name, type or relationship)", { existing_id: "e1" }],
    ["an id and a relationship only", { existing_id: "e1", relationship: "subject_of" }],
    ["a string", "Acme"],
    ["null", null],
    ["an array", ["Acme", "organisation"]],
    ["a number", 3],
  ];
  for (const [label, input] of dropped) {
    it(`drops ${label} and counts it`, () => {
      expect(usableEntities([input, ACME])).toEqual({ entities: [ACME], dropped: 1 });
    });
  }

  // Length bounds (challenge R2-1): Postgres refuses a btree index row over
  // 2704 bytes, and name + type share one index row. Counted in code points.
  for (const field of ["name", "type", "relationship"] as const) {
    const max = ENTITY_MAX_CHARS[field];
    it(`keeps a ${field} of exactly ${max} characters, counted in code points (4-byte characters)`, () => {
      const value = "\u{20021}".repeat(max); // two UTF-16 units each
      const out = usableEntities([{ ...ACME, [field]: value }]);
      expect(out.dropped).toBe(0);
      expect(out.entities).toHaveLength(1);
    });
    it(`drops a ${field} one character over the bound and counts it`, () => {
      expect(usableEntities([{ ...ACME, [field]: "a".repeat(max + 1) }, ACME])).toEqual({
        entities: [ACME],
        dropped: 1,
      });
    });
  }

  it("bounds a padded type after trimming, and a name as sent", () => {
    const type = ` ${"t".repeat(ENTITY_MAX_CHARS.type)} `;
    expect(usableEntities([{ ...ACME, type }]).dropped).toBe(0);
    const name = ` ${"n".repeat(ENTITY_MAX_CHARS.name - 1)} `;
    expect(usableEntities([{ ...ACME, name }]).dropped).toBe(1);
  });

  it("no list (null or absent) is nothing to skip", () => {
    expect(usableEntities(null)).toEqual({ entities: [], dropped: 0 });
    expect(usableEntities(undefined)).toEqual({ entities: [], dropped: 0 });
  });

  it("a value that is not a list is one skipped entity", () => {
    expect(usableEntities("Acme")).toEqual({ entities: [], dropped: 1 });
    expect(usableEntities({ name: "Acme" })).toEqual({ entities: [], dropped: 1 });
    expect(usableEntities(5)).toEqual({ entities: [], dropped: 1 });
  });

  it("an empty list is nothing to skip", () => {
    expect(usableEntities([])).toEqual({ entities: [], dropped: 0 });
  });

  it("returns new objects (the input is not mutated)", () => {
    const input = { ...ACME, type: " organisation " };
    usableEntities([input]);
    expect(input.type).toBe(" organisation ");
  });
});

describe("entityListsById: one answer per fact from a provider's rows", () => {
  const INITECH = { name: "Initech", type: "organisation", relationship: "subject_of" };

  it("skips rows that are not objects with a string id", () => {
    const map = entityListsById([null, "f1", 3, [ACME], { id: 5, entities: [ACME] }, { entities: [ACME] }]);
    expect(map.size).toBe(0);
  });

  it("an empty list, null or absent entities say nothing", () => {
    const map = entityListsById([{ id: "f1", entities: [] }, { id: "f2", entities: null }, { id: "f3" }]);
    expect(map.size).toBe(0);
  });

  it("the first list for a fact wins; a later row never overwrites it", () => {
    const map = entityListsById([
      { id: "f1", entities: [] },
      { id: "f1", entities: [ACME] },
      { id: "f1", entities: [INITECH] },
      { id: "f1", entities: "Initech" },
      { id: "f1", entities: null },
    ]);
    expect(map.get("f1")).toEqual([ACME]);
  });

  it("a value that is not a list is handed on raw, until a list for the same fact arrives", () => {
    const map = entityListsById([
      { id: "f1", entities: "Acme" },
      { id: "f2", entities: { name: "Acme" } },
      { id: "f2", entities: [INITECH] },
      { id: "f2", entities: [ACME] },
    ]);
    expect(map.get("f1")).toBe("Acme");
    expect(map.get("f2")).toEqual([INITECH]);
  });

  // Challenge R3-1: the first list with at least one usable entity wins; when
  // no list has one, the first list stays (so the sink counts its drops).
  const TYPELESS = { name: "Acme", relationship: "subject_of" };
  it("a later usable list replaces an earlier list with no usable entity", () => {
    const map = entityListsById([
      { id: "f1", entities: [TYPELESS] },
      { id: "f1", entities: [ACME] },
      { id: "f1", entities: [INITECH] },
    ]);
    expect(map.get("f1")).toEqual([ACME]);
  });

  it("no list has a usable entity: the first list stays", () => {
    const first = [TYPELESS];
    const map = entityListsById([
      { id: "f1", entities: first },
      { id: "f1", entities: [null] },
    ]);
    expect(map.get("f1")).toBe(first);
  });

  it("a non-list, then an unusable list, then a usable list: the usable list", () => {
    const map = entityListsById([
      { id: "f1", entities: "Acme" },
      { id: "f1", entities: [TYPELESS] },
      { id: "f1", entities: [INITECH] },
      { id: "f1", entities: [ACME] },
    ]);
    expect(map.get("f1")).toEqual([INITECH]);
  });

  it("a list is handed on as received (elements are the sink's to check)", () => {
    const raw = [null, "Acme", { name: "Acme" }];
    expect(entityListsById([{ id: "f1", entities: raw }]).get("f1")).toBe(raw);
  });

  it("not a list of rows: an empty map, never a throw", () => {
    for (const rows of [null, undefined, "facts", 3, { id: "f1" }]) expect(entityListsById(rows).size).toBe(0);
  });
});

describe("the bounds hold on Postgres with worst-case characters (PGlite)", () => {
  /** Non-repetitive 4-byte characters (CJK Extension B), so nothing compresses. */
  function astral(n: number, seed: number): string {
    let s = seed >>> 0;
    let out = "";
    for (let i = 0; i < n; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      out += String.fromCodePoint(0x20000 + (s % 0xa6df));
    }
    return out;
  }

  it("an entity with every field at its bound integrates and links", async () => {
    const { openPgliteDatabase } = await import("../helpers/pglite-store.js");
    const { closeDatabase } = await import("../../src/db/connection.js");
    const { createSession } = await import("../../src/db/sessions.js");
    const { insertSessionFact } = await import("../../src/db/session-facts.js");
    const { consolidate } = await import("../../src/intelligence/consolidate.js");
    const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
    const { PERSONAL_VOCABULARY } = await import("../fixtures/vocabulary.js");
    const entity = {
      name: astral(ENTITY_MAX_CHARS.name, 1),
      type: astral(ENTITY_MAX_CHARS.type, 2),
      relationship: astral(ENTITY_MAX_CHARS.relationship, 3),
    };
    // Precondition: the worst case really is 4 bytes per character.
    expect(Buffer.byteLength(entity.name, "utf8")).toBe(4 * ENTITY_MAX_CHARS.name);
    const db = await openPgliteDatabase();
    try {
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertSessionFact(db, {
        session_id: session.id,
        content: "Alex works at Acme as a data engineer",
        source_origin: "inferred",
        consolidation_id: null,
        source_quality: "http",
        entities_json: JSON.stringify([entity]),
      });
      const provider = {
        ...createHeuristicProvider(PERSONAL_VOCABULARY),
        async extractEntities() {
          throw new Error("a stored usable list is not asked again");
        },
      };
      const result = await consolidate(db, provider as never, undefined, null, {
        copy: false,
        extract: false,
        integrate: true,
      });
      expect(result.factsIntegrated).toBe(1);
      expect(result.entitiesSkipped).toBe(0);
      expect(result.entitiesLinked).toBe(1);
      const row = (await db
        .prepare(`SELECT name, type FROM entities WHERE is_self = 0`)
        .get()) as { name: string; type: string };
      expect(row).toEqual({ name: entity.name, type: entity.type });
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});

describe("the shape every model-facing prompt states", () => {
  it("names every required key", () => {
    expect([...ENTITY_REQUIRED_KEYS]).toEqual(["name", "type", "relationship"]);
    for (const key of ENTITY_REQUIRED_KEYS) expect(ENTITY_SHAPE_INSTRUCTION).toContain(`"${key}"`);
  });

  function capturing(payload: unknown): { fetch: HttpFetcher; prompts: string[] } {
    const prompts: string[] = [];
    return {
      prompts,
      fetch: async (_url, init) => {
        prompts.push(String(JSON.parse(init.body ?? "{}").messages?.[0]?.content ?? ""));
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              choices: [{ message: { content: JSON.stringify(payload) }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 4 },
            });
          },
        };
      },
    };
  }

  const fact = (id: string, content: string) => ({ id, content }) as never;

  it("HTTP entity stage: the prompt carries the shape and names every key", async () => {
    const host = capturing({ facts: [] });
    const provider = createHttpProvider({ model: "qwen2.5:7b", fetch: host.fetch });
    await inRun(() => provider.extractEntities([fact("f1", "Alex works at Acme")]));
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0]).toContain(ENTITY_SHAPE_INSTRUCTION);
    for (const key of ["name", "type", "relationship"]) expect(host.prompts[0]).toContain(`"${key}"`);
  });

  it("HTTP stage 1: the extract prompt carries the shape", () => {
    const prompt = buildExtractPrompt({
      candidates: [{ role: "user", content: "Alex works at Acme." }],
      evidence: [],
      related: [],
      summary: null,
      now: null,
      referents: [],
      segments: [],
      vocabulary: [],
      entityTypes: [],
      reminder: [],
    } as never);
    expect(prompt).toContain(ENTITY_SHAPE_INSTRUCTION);
    // The fact item is named before the entity sentence, so a facts element
    // cannot be read as an entity. Red until FACT_ITEM_SHAPE is in the prompt.
    const factAt = prompt.indexOf('A fact is an object with a non-empty string "content"');
    expect(factAt).toBeGreaterThan(-1);
    expect(factAt).toBeLessThan(prompt.indexOf(ENTITY_SHAPE_INSTRUCTION));
    const returnAt = prompt.indexOf(
      "Return strictly {facts: [{content, domain?, subdomain?, confidence?, importance?, entities?, valid_from?, valid_until?}], session_now?, referents?, topic_shifted?, confidence?}.",
    );
    const existingAt = prompt.indexOf("set existing_id to the matching id");
    expect(returnAt).toBeGreaterThan(-1);
    expect(existingAt).toBeGreaterThan(-1);
    expect(existingAt).toBeLessThan(returnAt);
  });

  it("sampling entity stage: the system prompt carries the shape", async () => {
    const systemPrompts: string[] = [];
    const server = {
      getClientCapabilities: () => ({ sampling: {} }),
      createMessage: async (params: { systemPrompt?: string }) => {
        systemPrompts.push(params.systemPrompt ?? "");
        return { content: { type: "text", text: "{}" } };
      },
    };
    const provider = createSamplingProvider(server as never);
    await inRun(() => provider.extractEntities([fact("f1", "Alex works at Acme")]));
    expect(systemPrompts).toHaveLength(1);
    expect(systemPrompts[0]).toContain(ENTITY_SHAPE_INSTRUCTION);
    // Appended, not replacing: the prompt's only type examples stay.
    expect(systemPrompts[0]).toContain("person, organisation, project, place, system");
  });
});
