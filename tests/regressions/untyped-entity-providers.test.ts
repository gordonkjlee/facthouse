/**
 * fix/untyped-entity-crash: what the providers hand the engine. These use only
 * modules that exist before the fix, so each fails on its own reason there
 * (the unit rule itself is tests/intelligence/entity-shape.test.ts).
 *
 * Synthetic names only (Alex, Acme, Initech).
 */

import { describe, it, expect } from "vitest";
import { inRun } from "../helpers/run-meter.js";

const { createHttpProvider, normaliseFactItems } = await import("../../src/intelligence/http.js");

const ACME = { name: "Acme", type: "organisation", relationship: "subject_of" };
const fact = (id: string, content: string) => ({ id, content }) as never;

describe("HTTP entity-stage prompt", () => {
  it("names every key the rule requires", async () => {
    const prompts: string[] = [];
    const provider = createHttpProvider({
      model: "qwen2.5:7b",
      fetch: async (_url, init) => {
        prompts.push(String(JSON.parse(init.body ?? "{}").messages?.[0]?.content ?? ""));
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ facts: [] }) }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 4 },
            });
          },
        };
      },
    });
    await inRun(() => provider.extractEntities([fact("f1", "Alex works at Acme")]));
    expect(prompts).toHaveLength(1);
    for (const key of ["name", "type", "relationship"]) expect(prompts[0], key).toContain(`"${key}"`);
  });
});

const INITECH = { name: "Initech", type: "organisation", relationship: "subject_of" };

describe("HTTP entity stage rows", () => {
  it("skips rows that are not objects with a string id, passes each list on as received, and keeps the first list per fact", async () => {
    const provider = createHttpProvider({
      model: "qwen2.5:7b",
      fetch: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    facts: [
                      null,
                      { id: 5, entities: [ACME] },
                      // Duplicate rows for one fact (challenge R2-2): an empty
                      // list says nothing, the first list wins, a later row
                      // never overwrites it.
                      { id: "f2", entities: [] },
                      { id: "f2", entities: [ACME] },
                      { id: "f2", entities: [INITECH] },
                      { id: "f2", entities: null },
                      { id: "f3", entities: "Acme" },
                      // A value that is not a list is kept (so it is counted)
                      // only until a list for the same fact arrives.
                      { id: "f4", entities: "Acme" },
                      { id: "f4", entities: [INITECH] },
                      { id: "f4", entities: [ACME] },
                    ],
                  }),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 4 },
          });
        },
      }),
    });
    const { value: map } = await inRun(() =>
      provider.extractEntities([
        fact("f2", "Alex works at Acme"),
        fact("f3", "Sam works at Initech"),
        fact("f4", "Sam once worked at Acme"),
      ]),
    );
    expect([...map.keys()].sort()).toEqual(["f2", "f3", "f4"]);
    expect(map.get("f2")).toEqual([ACME]);
    expect(map.get("f4")).toEqual([INITECH]);
    // Not a list: handed on so the sink counts it, not discarded uncounted here.
    expect(map.get("f3")).toBe("Acme");
  });
});

describe("normaliseFactItems uses the same rule", () => {
  it("drops a blank type and a NUL name, cleans an object existing_id, trims and folds", () => {
    const { items, dropped } = normaliseFactItems([
      {
        content: "Alex works at Acme.",
        entities: [
          { ...ACME, type: "" },
          { ...ACME, name: "Ac\u0000me" },
          { name: "Initech", type: " organisation ", relationship: " Subject_Of ", existing_id: { id: 1 } },
        ],
      },
    ]);
    expect(dropped).toBe(2);
    expect(items[0]!.entities).toEqual([{ name: "Initech", type: "organisation", relationship: "subject_of" }]);
  });
});
