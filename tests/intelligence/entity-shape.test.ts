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

const { usableEntities, ENTITY_SHAPE_INSTRUCTION, ENTITY_REQUIRED_KEYS } = await import(
  "../../src/intelligence/entity-shape.js"
);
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
  });
});
