/**
 * Surfaces of a history choice (local-model PR 3, design v7).
 *
 * - The init confirm names any days choice as "Last N days", never
 *   "Oldest 14d line(s)".
 * - A stop carries the lines skipped by choice on the stop itself, so a
 *   caller that cannot use the partial result still says what was skipped.
 * - One `count` helper with en-GB grouping ("86,900 lines").
 *
 * Synthetic store, recording provider, no model calls. Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { ConsolidateAbortError } = await import("../../src/intelligence/abort.js");
const { INIT_PROMPTS } = await import("../../src/cli/init-knobs.js");

const DAY = 24 * 60 * 60 * 1000;
let db: Db;
const prevProvider = process.env.FACTHOUSE_PROVIDER;

beforeEach(async () => {
  delete process.env.FACTHOUSE_PROVIDER;
  db = openDatabase(":memory:");
  await applySchema(db);
});

afterEach(async () => {
  await closeDatabase(db).catch(() => undefined);
  vi.restoreAllMocks();
  if (prevProvider === undefined) delete process.env.FACTHOUSE_PROVIDER;
  else process.env.FACTHOUSE_PROVIDER = prevProvider;
});

describe("6a-1 the init confirm names a days window", () => {
  it("14d reads 'Last 14 days', never 'Oldest 14d'", () => {
    const text = INIT_PROMPTS.historicExtractConfirm("14d", 3, 300);
    expect(text.startsWith("Last 14 days")).toBe(true);
    expect(text).not.toMatch(/Oldest 14d/);
  });
});

describe("6a-2 a stop carries the skipped lines on itself", () => {
  it("Ctrl+C during the walk: the error, not only its partial, holds skippedByChoice", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 1; i <= 3; i++) {
      await insertEvent(db, { client_session_id: "conv-alex", event_type: "message", role: "user", content: `old ${i} from Alex at Acme`, occurred_at: new Date(Date.UTC(2020, 2, i)).toISOString() });
    }
    await insertEvent(db, { client_session_id: "conv-alex-new", event_type: "message", role: "user", content: "new 4 from Alex at Acme", occurred_at: new Date(Date.now() - DAY).toISOString() });
    const stop = new AbortController();
    const provider = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents() {
        // The person stops while the first call is in flight.
        stop.abort();
        return { facts: [], degraded: false, aborted: true };
      },
    };
    const err = await consolidate(
      db,
      provider as never,
      { extraction: { enabled: true, batch_size: 1 }, intelligence: { provider: "cli", api_key: null } } as never,
      null,
      { copy: false, extract: true, integrate: false },
      { extractLimit: null, extractSince: new Date(Date.now() - 7 * DAY), abort: stop.signal } as never,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConsolidateAbortError);
    expect((err as { skippedByChoice?: { lines: number } }).skippedByChoice?.lines).toBe(3);
  });
});

describe("6b-3 one count helper", () => {
  it("keeps en-GB grouping and real plurals", async () => {
    const { count } = (await import("../../src/cli/plural.js" as string)) as { count: (n: number, noun: string) => string };
    expect(count(86_900, "line")).toBe("86,900 lines");
    expect(count(1, "line")).toBe("1 line");
  });
});
