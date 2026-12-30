/**
 * `integrate.batch_facts`: the waiting facts claimed and committed per
 * integrate batch. A shipped default (`INTEGRATE_BATCH_FACTS`) a store can
 * override in config.json: omitted or null is the default; anything but a
 * whole number from 1 to 1,000 keeps the default and says so once. The run,
 * the progress label, `facthouse settings --json` and `get_stats` all read
 * the one resolved value.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openDatabase, closeDatabase } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { createSession } from "../../src/db/sessions.js";
import { insertSessionFact } from "../../src/db/session-facts.js";
import { getStats } from "../../src/db/stats.js";
import { consolidate } from "../../src/intelligence/consolidate.js";
import { createHeuristicProvider } from "../../src/intelligence/heuristic.js";
import {
  INTEGRATE_BATCH_FACTS,
  resolveIntegrateBatchFacts,
  resetIntegrateBatchNotice,
} from "../../src/intelligence/steps.js";
import { runSettings } from "../../src/cli/settings.js";
import { INIT_PROMPTS } from "../../src/cli/init-knobs.js";

let db: Db;

beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDatabase(db);
});

describe("resolveIntegrateBatchFacts", () => {
  beforeEach(() => resetIntegrateBatchNotice());

  it("an omitted block or value, or null, is the shipped default; a whole number in range is kept", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(INTEGRATE_BATCH_FACTS).toBe(50);
    expect(resolveIntegrateBatchFacts(undefined)).toBe(50);
    expect(resolveIntegrateBatchFacts(null)).toBe(50);
    expect(resolveIntegrateBatchFacts({})).toBe(50);
    expect(resolveIntegrateBatchFacts({ batch_facts: null })).toBe(50);
    expect(resolveIntegrateBatchFacts({ batch_facts: 1 })).toBe(1);
    expect(resolveIntegrateBatchFacts({ batch_facts: 20 })).toBe(20);
    expect(resolveIntegrateBatchFacts({ batch_facts: 1000 })).toBe(1000);
    // Nothing invalid was given: nothing said.
    expect(err).not.toHaveBeenCalled();
  });

  for (const bad of [0, -5, 2.5, "20", 1001, Number.NaN, {}]) {
    it(`batch_facts ${JSON.stringify(bad)} keeps the default and says so once`, () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(resolveIntegrateBatchFacts({ batch_facts: bad })).toBe(50);
      expect(resolveIntegrateBatchFacts({ batch_facts: bad })).toBe(50);
      const said = err.mock.calls.map((c) => String(c[0]));
      expect(said).toEqual([
        "[facthouse] config.json: integrate.batch_facts must be a whole number from 1 to 1,000; using 50.",
      ]);
    });
  }

  for (const bad of [7, "x", [20], true]) {
    it(`an integrate block that is not an object (${JSON.stringify(bad)}) keeps the default and says so once`, () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(resolveIntegrateBatchFacts(bad)).toBe(50);
      expect(resolveIntegrateBatchFacts(bad)).toBe(50);
      expect(err.mock.calls.map((c) => String(c[0]))).toEqual([
        "[facthouse] config.json: integrate must be an object; using 50.",
      ]);
    });
  }
});

describe("integrate.batch_facts in a run", () => {
  it("a store's batch size sets how many facts each batch claims and commits", async () => {
    const session = await createSession(db, { source_tool: "test-client", project: "app" });
    for (let i = 0; i < 12; i++) {
      await insertSessionFact(
        db,
        {
          session_id: session.id,
          content: `Robin noted item ${i} for the Acme launch checklist.`,
          domain_hint: "work",
          said_at: new Date(Date.UTC(2026, 0, 1, 9, i)).toISOString(),
        } as never,
        new Set(["work"]),
      );
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
    const progress: Array<[number, number, string | undefined]> = [];
    await consolidate(
      db,
      createHeuristicProvider(),
      { integrate: { batch_facts: 5 } } as never,
      null,
      { copy: false, extract: false, integrate: true },
      { trigger: "manual", onIntegrateProgress: (d, t, s) => progress.push([d, t, s]) } as never,
    );
    // Three committed batches (5, 5, 2), each with its own run row.
    const rows = (await db
      .prepare(`SELECT facts_in FROM consolidations ORDER BY created_at, rowid`)
      .all()) as Array<{ facts_in: number }>;
    expect(rows.map((r) => Number(r.facts_in))).toEqual([5, 5, 2]);
    // One run-level count across batches.
    expect(progress.filter((p) => p[2] === "batches").map((p) => p[0])).toEqual([0, 5, 10, 12]);
  });
});

describe("integrate.batch_facts where config is shown", () => {
  it("settings --json shows the value in force, the default when omitted or invalid", async () => {
    const dump = async (doc: Record<string, unknown>) => {
      const out: string[] = [];
      const code = await runSettings({
        dataDir: "C:/dev/app/.facthouse",
        json: true,
        stdinIsTTY: false,
        stdout: { write: (c: string) => void out.push(c) },
        stderr: { write: () => {} },
        readDocument: () => doc,
      } as never);
      expect(code).toBe(0);
      return JSON.parse(out.join("")) as { integrate: { batch_facts: number } };
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await dump({})).integrate.batch_facts).toBe(50);
    expect((await dump({ integrate: { batch_facts: 20 } })).integrate.batch_facts).toBe(20);
    expect((await dump({ integrate: { batch_facts: 0 } })).integrate.batch_facts).toBe(50);
  });

  it("get_stats reports the batch size in force", async () => {
    expect((await getStats(db)).integrate).toEqual({ batch_facts: 50 });
    expect((await getStats(db, null, undefined, { integrateBatchFacts: 20 })).integrate).toEqual({ batch_facts: 20 });
  });

  it("the progress label says the store's batch size", () => {
    expect(INIT_PROMPTS.progressStep.batches(20)).toBe("Integrating facts, 20 at a time");
    expect(INIT_PROMPTS.progressStep.batches()).toBe(`Integrating facts, ${INTEGRATE_BATCH_FACTS} at a time`);
  });
});
