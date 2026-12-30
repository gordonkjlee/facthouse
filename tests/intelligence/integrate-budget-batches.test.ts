/**
 * The token budget is checked before every integrate batch, not only the
 * first: a drain of many batches stops at the batch that reaches the cap.
 * Committed batches stay; the rest wait; the run says integrate stopped
 * part-way. Before this (0.62.2) one check ran before the first claim and
 * a drain of any size ran to its end whatever the cap.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "../../src/db/connection.js";
import { openDatabase, closeDatabase } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { insertFact } from "../../src/db/facts.js";
import { createSession } from "../../src/db/sessions.js";
import { insertSessionFact } from "../../src/db/session-facts.js";
import { consolidate } from "../../src/intelligence/consolidate.js";
import { createCliProvider } from "../../src/intelligence/cli.js";
import { createHeuristicProvider } from "../../src/intelligence/heuristic.js";
import { INTEGRATE_BATCH_FACTS } from "../../src/intelligence/steps.js";
import { afterRunLines } from "../../src/cli/after-run.js";
import { oracleClaude } from "../helpers/oracle-claude.js";

let db: Db;
let scratch: string;

beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
  scratch = mkdtempSync(path.join(tmpdir(), "fh-integrate-budget-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDatabase(db);
  rmSync(scratch, { recursive: true, force: true });
});

const pendingCount = async () =>
  Number(
    ((await db.prepare(`SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`).get()) as { n: number }).n,
  );

describe("token budget before every integrate batch", () => {
  it("a drain of several batches stops at the batch that reached the cap", async () => {
    // One stored fact, so every waiting fact has something to be compared with.
    await insertFact(db, { content: "Alex prefers oat milk in coffee.", domain: "preferences", source_type: "conversation" });
    const session = await createSession(db, { source_tool: "test-client", project: "app" });
    const waiting = INTEGRATE_BATCH_FACTS + 10;
    for (let i = 0; i < waiting; i++) {
      await insertSessionFact(
        db,
        {
          session_id: session.id,
          content: `Alex mentioned detail number ${i} about the Acme project plan.`,
          domain_hint: "preferences",
          said_at: new Date(Date.UTC(2026, 0, 1, 9, i)).toISOString(),
        } as never,
        new Set(["preferences"]),
      );
    }
    expect(await pendingCount()).toBe(waiting);
    // Every fake call reports at least 30k input tokens: one batch is far
    // over a 40k weekly cap, and the start gate (nothing spent yet) passes.
    const claude = oracleClaude(mkdtempSync(path.join(scratch, "claude-")), {});
    const provider = createCliProvider({ command: claude.command, timeoutMs: 120_000 }, createHeuristicProvider());
    const config = {
      extraction: { enabled: true, batch_size: 1 },
      intelligence: { provider: "cli", api_key: null, token_budget: { cli: { week: 40_000 } } },
    } as never;
    const result = await consolidate(db, provider as never, config, null, { copy: false, extract: false, integrate: true }, {
      trigger: "manual",
    } as never);

    // The first batch committed; the rest wait.
    expect(await pendingCount()).toBe(waiting - INTEGRATE_BATCH_FACTS);
    expect(result.budgetStop?.step).toBe("integrate");
    // Said as a part-way stop, never as a step that did not run.
    const lines = afterRunLines(result as never, { steps: { copy: false, extract: false, integrate: true }, extractLimit: undefined, choice: "run" }, scratch);
    const text = lines.map((l) => l.text).join("\n");
    expect(text).toMatch(/Integrate stopped part-way at the token budget/);
    expect(text).toMatch(/10 facts still waiting/);
    expect(text).not.toMatch(/did not run/i);
    // No command for a step the budget refuses.
    expect(text).not.toMatch(/consolidate --integrate/);
    expect(result.budgetStop?.factsWaiting).toBe(10);
  }, 300_000);
});
