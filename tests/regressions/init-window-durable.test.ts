/**
 * An interrupted days-window historic extract (init's `7d`) must not leave
 * lines older than the window for a later run to extract.
 *
 * Repro for the durable init history window (local-model PR 3, `consolidate --since`). Unskip when that lands.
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

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createCliProvider } = await import("../../src/intelligence/cli.js");
const { ConsolidateAbortError } = await import("../../src/intelligence/abort.js");
const { bindTokenBudget } = await import("../../src/intelligence/token-budget.js");
const { listUnexaminedEventRows } = await import("../../src/db/extract-watermarks.js");
const { lineTimeMs } = await import("../../src/intelligence/line-time.js");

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

describe.skip("A2-2 an interrupted 7-day historic extract keeps the person's skip", () => {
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
