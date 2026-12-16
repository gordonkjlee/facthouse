/**
 * An interrupted days-window historic extract (init's `7d`) must not leave
 * lines older than the window for a later run to extract.
 *
 * Repro for the durable init history window (local-model PR 3, `consolidate --since`).
 * A2-2 (interrupted) plus B2-2 (a budget skip or a busy lock before the walk
 * drops the window) and decision 3 (skipped lines are kept, recorded as
 * skipped by choice, never counted as read).
 *
 * Moved unchanged from tests/regressions/run-honesty.test.ts (challenge-1
 * finding A2-2): the fix/run-honesty branch does not make the days choice
 * durable. Synthetic store, a fake `claude` script, no model calls. Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "../../src/db/connection.js";
import type { IntelligenceUsage } from "../../src/intelligence/usage.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createCliProvider } = await import("../../src/intelligence/cli.js");
const { ConsolidateAbortError } = await import("../../src/intelligence/abort.js");
const { bindTokenBudget } = await import("../../src/intelligence/token-budget.js");
const { listUnexaminedEventRows } = await import("../../src/db/extract-watermarks.js");
const { lineTimeMs } = await import("../../src/intelligence/line-time.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { insertIntelligenceRun } = await import("../../src/db/intelligence-runs.js");
const { acquireLock, releaseLock } = await import("../../src/db/consolidation-lock.js");
const { pruneEvents } = await import("../../src/db/prune.js");
const { getStats } = await import("../../src/db/stats.js");

const DAY = 24 * 60 * 60 * 1000;

let db: Db;
let scratch: string;
const prevProvider = process.env.FACTHOUSE_PROVIDER;

beforeEach(async () => {
  delete process.env.FACTHOUSE_PROVIDER;
  db = openDatabase(":memory:");
  await applySchema(db);
  scratch = mkdtempSync(path.join(tmpdir(), "fh-init-window-"));
});

afterEach(async () => {
  await closeDatabase(db);
  bindTokenBudget(db, null);
  vi.restoreAllMocks();
  if (prevProvider === undefined) delete process.env.FACTHOUSE_PROVIDER;
  else process.env.FACTHOUSE_PROVIDER = prevProvider;
  rmSync(scratch, { recursive: true, force: true });
});

/** A fake `claude`: a node script given as `intelligence.cli.command`. */
function fakeClaude(name: string, body: string): string[] {
  const file = path.join(scratch, `${name}.cjs`);
  writeFileSync(file, body, "utf-8");
  return [process.execPath, file];
}

describe("A2-2 an interrupted 7-day historic extract keeps the person's skip", () => {
  /**
   * Extract every line with a 7-day window (init's `7d`: extractLimit null,
   * extractSince now - 7 days), stop it the way Ctrl+C does while the first
   * model call is in flight, and return the lines older than the window that
   * are still unexamined (a later `--all` would extract them).
   */
  async function interrupted(conversations: Array<{ id: string; ages: Array<number | "2020"> }>, intelligence: Record<string, unknown>) {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const now = Date.now();
    let n = 0;
    for (const conv of conversations) {
      for (const age of conv.ages) {
        n += 1;
        await insertEvent(db, {
          client_session_id: conv.id,
          event_type: "message",
          role: "user",
          content: `${n} The user prefers oat milk at Acme`,
          occurred_at: age === "2020" ? new Date(Date.UTC(2020, 2, n)).toISOString() : new Date(now - age).toISOString(),
        });
      }
    }
    const marker = path.join(scratch, `a22-started-${conversations.length}`);
    const hang = fakeClaude(
      `a22-hang-${conversations.length}`,
      `const fs = require("fs");\nif (fs.existsSync(${JSON.stringify(marker)})) process.exit(3);\n` +
        `fs.writeFileSync(${JSON.stringify(marker)}, "1");\nsetInterval(() => {}, 1000);\n`,
    );
    const provider = createCliProvider({ command: hang, timeoutMs: 60_000 });
    const stop = new AbortController();
    const since = new Date(now - 7 * DAY);
    const run = consolidate(
      db,
      provider as never,
      {
        extraction: { enabled: true, batch_size: 1 } as never,
        intelligence: { provider: "cli", api_key: null, ...intelligence },
      } as never,
      null,
      { copy: false, extract: true, integrate: false },
      { extractLimit: null, extractSince: since, abort: stop.signal } as never,
    ).catch((e: unknown) => e);
    const deadline = Date.now() + 30_000;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    // Precondition: the first model call was in flight when the person stopped.
    expect(existsSync(marker)).toBe(true);
    stop.abort();
    expect(await run).toBeInstanceOf(ConsolidateAbortError);
    const old = (await listUnexaminedEventRows(db)).filter((e) => lineTimeMs(e) < since.getTime());
    // Precondition: the window really split the lines (recent ones exist and were not skipped).
    expect((await listUnexaminedEventRows(db)).some((e) => lineTimeMs(e) >= since.getTime())).toBe(true);
    return old.map((e) => e.sequence);
  }

  it("capped run (one conversation at a time): a recent conversation, then one of three 2020 lines", async () => {
    const old = await interrupted(
      [
        { id: "conv-alex-recent", ages: [DAY] },
        { id: "conv-alex-2020", ages: ["2020", "2020", "2020"] },
      ],
      { token_budget: { cli: { week: "10M" } } },
    );
    expect(old, "lines older than the window still unexamined").toEqual([]);
  }, 60_000);

  it("uncapped run: the conversation in flight began before the window", async () => {
    const old = await interrupted(
      [{ id: "conv-alex-long", ages: ["2020", "2020", "2020", DAY] }],
      {},
    );
    expect(old, "lines older than the window still unexamined").toEqual([]);
  }, 60_000);
});

/** Extract that reads every line as one fact, bills nothing, and records what it was sent. */
function recordingExtract(seen: string[]) {
  return {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
      for (const e of events) seen.push(String(e.content));
      return {
        facts: events.map(() => ({ content: "The user prefers oat milk", domain_hint: "preferences" })),
        degraded: false,
      };
    },
  };
}

/** One conversation: three 2020 lines ("old") around recent ones ("new"). Content never matches the fact text. */
async function seedMixed(): Promise<void> {
  const now = Date.now();
  const rows: Array<["old" | "new", string]> = [
    ["old", new Date(Date.UTC(2020, 2, 1)).toISOString()],
    ["new", new Date(now - DAY).toISOString()],
    ["old", new Date(Date.UTC(2020, 2, 2)).toISOString()],
    ["old", new Date(Date.UTC(2020, 2, 3)).toISOString()],
    ["new", new Date(now - 2 * 60_000).toISOString()],
  ];
  let n = 0;
  for (const [tag, at] of rows) {
    n += 1;
    await insertEvent(db, {
      client_session_id: "conv-alex-mixed",
      event_type: "message",
      role: "user",
      content: `${tag} line ${n} from Alex at Acme`,
      occurred_at: at,
    });
  }
}

const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
const extractConfig = (intelligence: Record<string, unknown> = {}) =>
  ({
    extraction: { enabled: true, batch_size: 1 },
    intelligence: { provider: "cli", api_key: null, ...intelligence },
  }) as never;

describe("B2-2 a 7-day choice survives a run that never reaches the walk", () => {
  it("budget skip: the run is refused, and the next automatic run reads no line older than the window", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seedMixed();
    await insertIntelligenceRun(db, {
      kind: "consolidate",
      usage: {
        calls: 1,
        elapsed_ms: 10,
        input_tokens: 50_000,
        output_tokens: 0,
        stages: { extract: { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 10, input_tokens: 50_000, output_tokens: 0 } },
      } as IntelligenceUsage,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const seen: string[] = [];
    const refused = await consolidate(
      db,
      recordingExtract(seen) as never,
      extractConfig({ token_budget: { cli: { week: "1K" } } }),
      null,
      EXTRACT_ONLY,
      { extractLimit: null, extractSince: new Date(Date.now() - 7 * DAY) } as never,
    );
    // Precondition: the budget refused the run before any line was sent.
    expect(refused.skipped).toBe(true);
    expect(seen).toEqual([]);

    // The person removes the cap; the next automatic run (no window) reads what is left.
    await consolidate(db, recordingExtract(seen) as never, extractConfig(), null, EXTRACT_ONLY, {} as never);
    expect(seen.length, "the recent lines were read").toBeGreaterThan(0);
    expect(seen.filter((c) => c.startsWith("old")), "lines the person chose to skip").toEqual([]);
  });

  it("busy lock: the run is refused, and the next automatic run reads no line older than the window", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seedMixed();
    expect(await acquireLock(db, "another-process")).toBe(true);
    const seen: string[] = [];
    const busy = await consolidate(
      db,
      recordingExtract(seen) as never,
      extractConfig(),
      null,
      EXTRACT_ONLY,
      { extractLimit: null, extractSince: new Date(Date.now() - 7 * DAY) } as never,
    );
    expect(busy.skipped).toBe(true);
    expect(seen).toEqual([]);
    await releaseLock(db, "another-process");

    await consolidate(db, recordingExtract(seen) as never, extractConfig(), null, EXTRACT_ONLY, {} as never);
    expect(seen.length, "the recent lines were read").toBeGreaterThan(0);
    expect(seen.filter((c) => c.startsWith("old")), "lines the person chose to skip").toEqual([]);
  });
});

describe("decision 3: lines skipped by choice are kept and recorded as skipped, not read", () => {
  it("a finished 7-day run leaves the old lines in the store, counted as skipped by choice", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seedMixed();
    const seen: string[] = [];
    await consolidate(
      db,
      recordingExtract(seen) as never,
      extractConfig(),
      null,
      EXTRACT_ONLY,
      { extractLimit: null, extractSince: new Date(Date.now() - 7 * DAY) } as never,
    );
    // Precondition: the run read the recent lines and none of the old ones.
    expect(seen.map((c) => c.split(" ")[0])).toEqual(["new", "new"]);

    await pruneEvents(db, 0);
    const kept = (await db
      .prepare(`SELECT COUNT(*) AS n FROM session_events WHERE content LIKE 'old %'`)
      .get()) as { n: number };
    expect(kept.n, "prune keeps lines skipped by choice").toBe(3);

    const stats = await getStats(db);
    expect(
      (stats.extract as { skipped_by_choice?: { lines: number } }).skipped_by_choice?.lines,
      "skipped by choice, not read",
    ).toBe(3);
  });
});
