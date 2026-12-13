/**
 * Honest extract runs: a held conversation's unread lines go back to the
 * `--limit` budget, the closing line says what was held (not that the run
 * stopped), provider events are one summary line, and the last run's facts
 * are recorded for display only — never read by the fit.
 *
 * Synthetic fixtures only — Alex / Robin / Acme.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { Db } from "../../src/db/connection.js";
import type { SessionEvent } from "../../src/types/data.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { conversationExtractThrough } = await import("../../src/db/extract-watermarks.js");
const { readExtractLastRun, META_EXTRACT_LAST_RUN } = await import("../../src/db/extract-health.js");
const { INIT_PROMPTS } = await import("../../src/cli/init-knobs.js");
const { extractRunLine, cutRule, extractDebugEnabled } = await import("../../src/intelligence/http.js");
const { newExtractEventCounts } = await import("../../src/intelligence/types.js");

let dbs: Db[] = [];
beforeEach(() => {
  dbs = [];
});
afterEach(async () => {
  for (const db of dbs) await closeDatabase(db);
  vi.restoreAllMocks();
});

/** `conversations[i]` is a list of lines for client conversation `c{i}`, inserted in order. */
async function storeWith(conversations: string[][]): Promise<Db> {
  const db = openDatabase(":memory:");
  await applySchema(db);
  dbs.push(db);
  for (let c = 0; c < conversations.length; c++) {
    for (const line of conversations[c]!) {
      await insertEvent(db, {
        client_session_id: `c${c}`,
        event_type: "message",
        role: "user",
        content: line,
      });
    }
  }
  return db;
}

const lines = (tag: string, n: number, fail?: number): string[] =>
  Array.from({ length: n }, (_, i) =>
    i === fail ? `FAIL ${tag} line ${i + 1}: Robin works at Acme.` : `${tag} line ${i + 1}: Alex prefers oat milk.`,
  );

/** One fact per line; a chunk holding a FAIL line degrades (`other`, a chunk failure). */
function provider(concurrency?: number) {
  return {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    ...(concurrency ? { extractConcurrency: concurrency } : {}),
    async extractFactsFromEvents(events: SessionEvent[]) {
      await new Promise((r) => setTimeout(r, 2));
      if (events.some((e) => (e.content ?? "").startsWith("FAIL"))) {
        return { facts: [], degraded: true, degradedKind: "other" as const };
      }
      return {
        facts: events.map((e) => ({ content: e.content as string, domain_hint: "preferences" })),
        degraded: false,
      };
    },
  };
}

const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
// Two lines per chunk, so a failure leaves planned lines unsent behind it.
const CONFIG = { extraction: { enabled: true, batch_size: 2, max_content_length: 40 } };

async function through(db: Db, id: string): Promise<number> {
  return conversationExtractThrough(db, { kind: "client", id });
}

/** Lines of conversation `id` at or below its mark. */
async function readCount(db: Db, id: string): Promise<number> {
  const mark = await through(db, id);
  const row = (await db
    .prepare(`SELECT COUNT(*) AS n FROM session_events WHERE client_session_id = ? AND sequence <= ?`)
    .get(id, mark)) as { n: number };
  return Number(row.n);
}

describe("the --limit budget when a conversation is held", () => {
  it("one at a time: the lines planned after a failed chunk go to the next conversation", async () => {
    // c0: 10 lines, its 3rd fails (chunk 2 = lines 3–4). c1: 10 clean lines.
    const db = await storeWith([lines("a", 10, 2), lines("b", 10)]);
    const r = await consolidate(db, provider(1) as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: 12,
    });
    expect(r.extractionDegraded).toBe(true);
    // c0 is held after its first clean chunk (lines 1–2).
    expect(await readCount(db, "c0")).toBe(2);
    // Charged: 4 lines of c0 (the clean chunk and the failed one). The 6
    // after the failed chunk return, so c1 gets 12 - 4 = 8, not 12 - 10 = 2.
    expect(await readCount(db, "c1")).toBe(8);
  });

  it("three at a time: the refund lands at the held conversation's commit, in order", async () => {
    const db = await storeWith([lines("a", 10, 2), lines("b", 5), lines("c", 10)]);
    const r = await consolidate(db, provider(3) as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: 15,
    });
    expect(r.extractionDegraded).toBe(true);
    expect(await readCount(db, "c0")).toBe(2);
    expect(await readCount(db, "c1")).toBe(5);
    // c0 charged 4 (6 refunded); c1 took 5; c2 gets the remaining 6.
    expect(await readCount(db, "c2")).toBe(6);
  });
});

describe("what was held", () => {
  it("counts held conversations, by kind, and which failures count toward quarantine", async () => {
    // A failure followed by a clean call was the chunk's, so it counts.
    const db = await storeWith([lines("a", 4, 0), lines("b", 4)]);
    const r = await consolidate(db, provider(1) as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: null,
    });
    expect(r.extractHeld).toEqual({ conversations: 1, counting: 1, kinds: { other: 1 } });
  });

  it("a provider stop holds the conversation without counting it", async () => {
    const db = await storeWith([lines("a", 4), lines("b", 4)]);
    const p = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents() {
        return { facts: [], degraded: true, degradedKind: "unreachable" as const, providerStop: true };
      },
    };
    const r = await consolidate(db, p as never, CONFIG as never, null, EXTRACT_ONLY, { extractLimit: null });
    expect(r.extractHeld?.conversations).toBe(1);
    expect(r.extractHeld?.counting).toBe(0);
  });

  it("a clean run holds nothing", async () => {
    const db = await storeWith([lines("a", 4), lines("b", 4)]);
    const r = await consolidate(db, provider(1) as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: null,
    });
    expect(r.extractHeld).toBeUndefined();
  });
});

describe("the closing line", () => {
  const store = "C:/Users/alex/.facthouse";

  it("says conversations were held and the others read — never that the run stopped", () => {
    const line = INIT_PROMPTS.extractHeld({ conversations: 1, counting: 0 }, true, false, store);
    expect(line).toMatch(/^1 conversation was held at a chunk that failed; the other conversations were read as usual\./);
    expect(line).toContain("Facts from the lines before each failed chunk were kept.");
    expect(line).not.toMatch(/stopped after a failed call|watermark/);
    expect(line).not.toMatch(/quarantined/);
    expect(line).toContain(`facthouse consolidate --data ${store}`);
  });

  it("names quarantine only for failures that count, with the count", () => {
    const line = INIT_PROMPTS.extractHeld({ conversations: 3, counting: 2 }, false, false, store);
    expect(line).toMatch(/^3 conversations were held/);
    expect(line).toContain("set aside (quarantined); 2 of these count.");
    expect(line).not.toContain("were kept");
  });

  it("says when the model stopped and no more conversations were read", () => {
    const line = INIT_PROMPTS.extractHeld({ conversations: 1, counting: 0 }, false, true, store);
    expect(line).toContain("the model then stopped, so no more conversations were read this run");
  });
});

describe("one summary line per run", () => {
  const base = { model: "http/qwen2.5:7b", calls: 40, probes: 1, splits: 0 };

  it("names the window and where it came from", () => {
    const line = extractRunLine({ ...base, window: 8192, windowSource: "host-confirmed", events: newExtractEventCounts() });
    expect(line).toBe("http/qwen2.5:7b: window 8,192 tokens (reported by the host after a call).");
    const unknown = extractRunLine({ ...base, window: null, events: newExtractEventCounts() });
    expect(unknown).toContain("window unknown (the host did not say)");
  });

  it("counts every event instead of one line each, and cuts by how they were detected", () => {
    const events = newExtractEventCounts();
    events.penaltyRereads = 23;
    events.contextFreeRereads = 13;
    events.notJson = 1;
    events.cuts.answer = 20;
    events.cuts.prompt = 3;
    events.cuts.shift = 1;
    const line = extractRunLine({ ...base, splits: 25, window: 8192, windowSource: "host-confirmed", probes: 3, events })!;
    expect(line).toContain("checked 3 times");
    expect(line).toContain("25 chunks were read in smaller parts because the prompt was too long.");
    expect(line).toContain(
      "24 answers were not used because the host did not read the whole prompt, and that chunk was read again in smaller parts " +
        "(20 the answer ran into the window; 3 the host cut the prompt; 1 the host stopped the answer early).",
    );
    expect(line).toContain("Read again: 23 lines with a repetition penalty after the answer looped; 13 lines without the surrounding conversation.");
    expect(line).toContain("Also: 1 answer not JSON.");
    expect(line).not.toMatch(/discarded/);
  });

  it("says nothing for a run with no HTTP call", () => {
    expect(extractRunLine({ ...base, calls: 0, window: null, events: newExtractEventCounts() })).toBeNull();
  });

  it("tells R1 (prompt cut) from an answer that ran into the window", () => {
    expect(cutRule(12_000, 900)).toBe("prompt");
    expect(cutRule(12_000, 3_500)).toBe("answer");
  });

  it("per-event lines only with FACTHOUSE_DEBUG", () => {
    expect(extractDebugEnabled({})).toBe(false);
    expect(extractDebugEnabled({ FACTHOUSE_DEBUG: "0" })).toBe(false);
    expect(extractDebugEnabled({ FACTHOUSE_DEBUG: "1" })).toBe(true);
  });
});

describe("the last run's facts", () => {
  it("are recorded after a run that made extract calls", async () => {
    const db = await storeWith([lines("a", 4), lines("b", 4)]);
    await consolidate(db, provider(1) as never, CONFIG as never, null, EXTRACT_ONLY, { extractLimit: null });
    const last = await readExtractLastRun(db);
    expect(last).not.toBeNull();
    expect(last!.lines).toBe(8);
    expect(last!.calls).toBeGreaterThan(0);
    expect(last!.clean).toBe(last!.calls);
    expect(last!.window).toBeNull();
    expect(Date.parse(last!.at)).toBeGreaterThan(0);
  });

  it("are not written by a run that made no extract call", async () => {
    const db = await storeWith([]);
    await consolidate(db, provider(1) as never, CONFIG as never, null, EXTRACT_ONLY, { extractLimit: null });
    expect(await readExtractLastRun(db)).toBeNull();
  });

  it("are never read by the fit: only consolidate writes the key, nothing in intelligence reads it", () => {
    // K2: the window is the host's own report each run, or learnt from a
    // failure in the run itself — a stored window would be a default.
    const root = path.resolve(__dirname, "../../src/intelligence");
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith(".ts")) files.push(full);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, path.basename(file)).not.toMatch(/readExtractLastRun|extract_last_run|META_EXTRACT_LAST_RUN/);
    }
    expect(META_EXTRACT_LAST_RUN).toBe("extract_last_run");
  });
});
