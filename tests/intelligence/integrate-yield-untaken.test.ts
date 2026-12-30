/**
 * An automatic run that is asked to yield integrate at a batch boundary, and
 * finds on giving it back that nobody took it (the person's run withdrew),
 * takes the step back and goes on integrating: the drain does not stop for
 * no one, silently.
 *
 * Synthetic fixtures only — Alex / Robin / Acme.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const yieldOnce = vi.hoisted(() => ({ armed: true }));

vi.mock("../../src/db/consolidation-lock.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/db/consolidation-lock.js")>();
  return {
    ...original,
    // The want is seen at the boundary, then withdrawn before the step is given back.
    slotState: async (...args: Parameters<typeof original.slotState>) => {
      const real = await original.slotState(...args);
      if (args[2] === "integrate" && real === "own" && yieldOnce.armed) {
        yieldOnce.armed = false;
        return "yield" as const;
      }
      return real;
    },
  };
});

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { INTEGRATE_BATCH_FACTS } = await import("../../src/intelligence/steps.js");

const INTEGRATE_ONLY = { copy: false, extract: false, integrate: true } as const;
const WAITING = 130;

describe("a yield nobody takes", () => {
  let db: Db;
  beforeEach(async () => {
    db = await openDatabase(":memory:");
    await applySchema(db);
    yieldOnce.armed = true;
  });
  afterEach(async () => {
    if (db) await closeDatabase(db);
  });

  it("does not end the drain: the automatic run takes integrate back and finishes its scope", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    for (let i = 0; i < WAITING; i++) {
      await insertSessionFact(db, {
        session_id: session.id,
        content: `Alex visited Acme site ${i} with colleague Robin${i}`,
        said_at: new Date(Date.parse("2026-03-01T09:00:00.000Z") + i * 60_000).toISOString(),
      });
    }
    expect(WAITING).toBeGreaterThan(INTEGRATE_BATCH_FACTS);
    const result = await consolidate(
      db,
      createHeuristicProvider(PERSONAL_VOCABULARY),
      undefined,
      null,
      INTEGRATE_ONLY,
      { trigger: "scheduler" },
    );
    expect(yieldOnce.armed).toBe(false);
    expect(result.factsIntegrated).toBe(WAITING);
    expect(result.stepsBusy ?? []).toEqual([]);
  });
});
