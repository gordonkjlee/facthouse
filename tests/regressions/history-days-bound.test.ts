/**
 * One days parser with one bound (local-model PR 3, design v4): init's
 * history choice, `import --since` and `consolidate --since` accept 1 to
 * 36,500 days (100 years). Init re-asks an out-of-range answer instead of
 * measuring a window that is not a date.
 *
 * No store, no model calls.
 */

import { describe, it, expect } from "vitest";
import type { InitIo } from "../../src/cli/init-wizard.js";

const { offerInitBackfill, parseHistoricExtract } = await import("../../src/cli/init-backfill.js");
const { parseSinceDays } = await import("../../src/cli/import.js");

function fakeIo(answers: string[]): InitIo & { prompts: string[] } {
  let i = 0;
  const prompts: string[] = [];
  return {
    isTTY: true,
    prompts,
    async question(prompt: string) {
      prompts.push(prompt);
      if (i >= answers.length) throw new Error(`unexpected question: ${prompt}`);
      return answers[i++]!;
    },
    write() {},
  } as InitIo & { prompts: string[] };
}

describe("the days bound", () => {
  it("36500d is accepted; 36501d and 40000d are not, in init and import alike", () => {
    expect(parseHistoricExtract("36500d")).toEqual({ kind: "days", days: 36500 });
    expect(parseHistoricExtract("36501d")).toEqual({ kind: "retry" });
    expect(parseHistoricExtract("40000d")).toEqual({ kind: "retry" });
    expect(parseSinceDays("36500d")).toBe(36500);
    expect(parseSinceDays("40000d")).toBeNull();
  });

  it("init re-asks 40000d and never measures it", async () => {
    const io = fakeIo(["", "40000d", "n"]);
    const measured: unknown[] = [];
    await offerInitBackfill(io, "/tmp/store", {
      providerIsHeuristic: false,
      copy: async () => ({ events_inserted: 3 }),
      unextracted: async () => 3,
      selection: async (_dir, choice) => {
        measured.push(choice);
        return { chosenCount: 3, truncatedChars: 30 };
      },
      consolidate: async () => ({ factsIntegrated: 0, eventsRemaining: 3 }),
    } as never);
    expect(measured, "an out-of-range window is never measured").toEqual([]);
    expect(io.prompts.length, "copy, the window question, then the same question again").toBe(3);
  });
});
