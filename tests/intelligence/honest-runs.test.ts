/**
 * Honest extract runs: a paused conversation's unread lines go back to the
 * `--limit` budget, the closing line says what was paused (not that the run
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
const { extractRunLines, wrapRunLines, cutRule, extractDebugEnabled } = await import("../../src/intelligence/http.js");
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

describe("the --limit budget when a conversation is paused", () => {
  it("one at a time: the lines planned after a failed chunk go to the next conversation", async () => {
    // c0: 10 lines, its 3rd fails (chunk 2 = lines 3–4). c1: 10 clean lines.
    const db = await storeWith([lines("a", 10, 2), lines("b", 10)]);
    const r = await consolidate(db, provider(1) as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: 12,
    });
    expect(r.extractionDegraded).toBe(true);
    // c0 is paused after its first clean chunk (lines 1–2).
    expect(await readCount(db, "c0")).toBe(2);
    // Charged: 4 lines of c0 (the clean chunk and the failed one). The 6
    // after the failed chunk return, so c1 gets 12 - 4 = 8, not 12 - 10 = 2.
    expect(await readCount(db, "c1")).toBe(8);
  });

  it("three at a time: the refund lands at the paused conversation's commit, in order", async () => {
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

describe("what was paused", () => {
  it("counts paused conversations, kept prefixes, others read, and the quarantine stage", async () => {
    // c0 fails on its first chunk (nothing kept); a clean call follows, so it counts.
    const db = await storeWith([lines("a", 4, 0), lines("b", 4), lines("c", 4)]);
    const r = await consolidate(db, provider(1) as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: null,
    });
    expect(r.extractPaused).toEqual({ conversations: 1, kept: 0, others: 2, atRisk: 1, parking: 0, kinds: { other: 1 } });
    // The same chunk fails again: it has now failed in two runs in a row.
    const again = await consolidate(db, provider(1) as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: null,
    });
    expect(again.extractPaused?.parking).toBe(1);
    expect(again.extractPaused?.atRisk).toBe(0);
  });

  it("keeps the prefix per paused conversation", async () => {
    // c0 fails on its second chunk (first kept); c1 fails on its first (none kept).
    const db = await storeWith([lines("a", 4, 2), lines("b", 4, 0), lines("c", 2)]);
    const r = await consolidate(db, provider(1) as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: null,
    });
    expect(r.extractPaused?.conversations).toBe(2);
    expect(r.extractPaused?.kept).toBe(1);
    expect(r.extractPaused?.others).toBe(1);
  });

  it("a provider stop pauses the conversation without counting it toward quarantine", async () => {
    const db = await storeWith([lines("a", 4), lines("b", 4)]);
    const p = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents() {
        return { facts: [], degraded: true, degradedKind: "unreachable" as const, providerStop: true };
      },
    };
    const r = await consolidate(db, p as never, CONFIG as never, null, EXTRACT_ONLY, { extractLimit: null });
    expect(r.extractPaused?.conversations).toBe(1);
    expect(r.extractPaused?.atRisk).toBe(0);
    expect(r.extractPaused?.parking).toBe(0);
  });

  it("a clean run pauses nothing", async () => {
    const db = await storeWith([lines("a", 4), lines("b", 4)]);
    const r = await consolidate(db, provider(1) as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: null,
    });
    expect(r.extractPaused).toBeUndefined();
  });
});

describe("the closing line", () => {
  const one = { conversations: 1, kept: 1, others: 3, atRisk: 0, parking: 0 };

  it("says one conversation paused and the others were read — never that the run stopped", () => {
    const line = INIT_PROMPTS.extractPaused(one, "none", "next");
    expect(line).toMatch(/^1 conversation was paused at a chunk that failed; the other 3 were read as usual\./);
    expect(line).toContain("Facts from the lines before the failed chunk were kept.");
    expect(line).toContain("Its remaining lines are read again next run.");
    expect(line).not.toMatch(/stopped after a failed call|watermark|held|quarantined/);
    // No command: the after-run owner prints at most one next step.
    expect(line).not.toMatch(/consolidate|Continue:/);
  });

  it("names no other conversations when it was the only one", () => {
    const line = INIT_PROMPTS.extractPaused({ ...one, others: 0, kept: 0 }, "none", "next");
    expect(line).toMatch(/^1 conversation was paused at a chunk that failed\. Its remaining lines/);
    expect(line).not.toContain("were kept");
  });

  it("plurals, a partial kept count, and both quarantine stages", () => {
    const line = INIT_PROMPTS.extractPaused(
      { conversations: 3, kept: 2, others: 1, atRisk: 2, parking: 1 },
      "none",
      "next",
    );
    expect(line).toMatch(/^3 conversations were each paused at a chunk that failed; the other 1 was read as usual\./);
    expect(line).toContain("In 2 of them, facts from the lines before the failed chunk were kept.");
    expect(line).toContain("2 of these chunks will be set aside (quarantined) if they fail again the next time they are read.");
    expect(line).toContain("1 of these chunks has failed in 2 runs in a row and will be set aside (quarantined) the next time it is read.");
  });

  it("says when the model stopped, and keeps 'once the cause above is fixed'", () => {
    const line = INIT_PROMPTS.extractPaused({ ...one, atRisk: 1 }, "stopped", "fixed");
    expect(line).toContain("the model then stopped, so no more conversations were read this run");
    expect(line).toContain("Its remaining lines are read again once the cause above is fixed.");
    expect(line).toContain("1 of these chunks will be set aside (quarantined) if it fails again the next time it is read.");
  });

  it("a budget-refused extract says the lines wait for the budget, with the date above", () => {
    expect(INIT_PROMPTS.extractPaused(one, "none", "budget")).toContain(
      "Its remaining lines are read again once the token budget allows (see the date above).",
    );
  });

  it("says when the rest went to the CLI", () => {
    expect(INIT_PROMPTS.extractPaused(one, "cli", "next")).toContain("; the rest went to the CLI.");
  });
});

describe("the per-run summary", () => {
  const base = { model: "http/qwen2.5:7b", calls: 40, probes: 1, splits: 0 };

  it("a short first line: the window and where it came from", () => {
    const lines = extractRunLines({ ...base, window: 8192, windowSource: "host-confirmed", events: newExtractEventCounts() });
    expect(lines).toEqual(["http/qwen2.5:7b: window 8,192 tokens (reported by the host after a call)."]);
    const unknown = extractRunLines({ ...base, window: null, probes: 3, events: newExtractEventCounts() });
    expect(unknown).toEqual(["http/qwen2.5:7b: window unknown (the host did not say).", "Window checked 3 times."]);
  });

  it("one line per part, cuts by how they were detected, singular for one", () => {
    const events = newExtractEventCounts();
    events.penaltyRereads = 23;
    events.contextFreeRereads = 13;
    events.notJson = 1;
    events.cuts.answer = 20;
    events.cuts.prompt = 3;
    events.cuts.shift = 1;
    const prior = process.env.FACTHOUSE_DEBUG;
    delete process.env.FACTHOUSE_DEBUG;
    try {
      const lines = extractRunLines({ ...base, splits: 25, window: 8192, windowSource: "host-confirmed", probes: 3, events });
      expect(lines[0]).toBe("http/qwen2.5:7b: window 8,192 tokens (reported by the host after a call).");
      expect(lines[1]).toBe("Window checked 3 times.");
      expect(lines[0].length + "[facthouse] ".length).toBeLessThan(100);
      expect(lines).toContain("25 chunks were read in smaller parts because the prompt was too long.");
      expect(lines).toContain(
        "24 answers were not used and their chunks were read again (split or with less context): " +
          "20 ran into the window, 3 had their prompt cut by the host, 1 was stopped early by the host.",
      );
      expect(lines).toContain("Read again: 23 lines with a repetition penalty after the answer looped; 13 lines without the surrounding conversation.");
      expect(lines).toContain("Also: 1 answer not JSON.");
      expect(lines.at(-1)).toBe("Set FACTHOUSE_DEBUG=1 to see each one as it happens.");
      const single = newExtractEventCounts();
      single.cuts.half = 1;
      expect(extractRunLines({ ...base, window: 8192, windowSource: "host-confirmed", events: single })).toContain(
        "1 answer was not used and its chunk was read again (split or with less context): 1 got only half the window from the host.",
      );
    } finally {
      if (prior !== undefined) process.env.FACTHOUSE_DEBUG = prior;
    }
  });

  it("keeps the first line inside 100 columns for every window source, at any window size", () => {
    for (const windowSource of ["host-provisional", "host-confirmed", "refusal"] as const) {
      const [first] = extractRunLines({ ...base, window: 262_144, windowSource, probes: 3, events: newExtractEventCounts() });
      expect(("[facthouse] " + first).length, windowSource).toBeLessThan(100);
    }
  });

  it("nothing for a run with no HTTP call", () => {
    expect(extractRunLines({ ...base, calls: 0, window: null, events: newExtractEventCounts() })).toEqual([]);
  });

  it("indents the parts under the first line and wraps below the terminal width", () => {
    const lines = ["first line.", "a ".repeat(60).trim() + "."];
    const out = wrapRunLines(lines, 80);
    expect(out[0]).toBe("first line.");
    for (const line of out) expect(line.length).toBeLessThanOrEqual(80 - 1 - 12);
    expect(out.slice(1).every((l) => l.startsWith("  "))).toBe(true);
    expect(wrapRunLines(lines, undefined)).toEqual(["first line.", "  " + lines[1]]);
  });

  it("packs whole clauses, and word-wraps an over-long clause with each number kept on its word", () => {
    const lines = ["first line.", "Cut: 12 had their prompt cut by the host, 3 got only half the window; done."];
    // max = 60 - 1 - 12 = 47: the second line does not fit, its clauses do.
    expect(wrapRunLines(lines, 60)).toEqual([
      "first line.",
      "  Cut: 12 had their prompt cut by the host,",
      "    3 got only half the window; done.",
    ]);
    // A clause longer than the line (max 30 at the floor): words wrap, "7 lines" stays together.
    const long = ["x", "aaaa bbbb cccc dddd eeee 7 lines gggg"];
    const out = wrapRunLines(long, 20);
    expect(out.some((l) => l.includes("7 lines")), out.join("\n")).toBe(true);
    for (const l of out) expect(l.length).toBeLessThanOrEqual(30);
  });

  it("tells R1 (prompt cut) from an answer that ran into the window", () => {
    expect(cutRule(12_000, 900)).toBe("prompt");
    expect(cutRule(12_000, 3_500)).toBe("answer");
  });

  it("per-event lines only with FACTHOUSE_DEBUG", () => {
    expect(extractDebugEnabled({})).toBe(false);
    expect(extractDebugEnabled({ FACTHOUSE_DEBUG: "0" })).toBe(false);
    expect(extractDebugEnabled({ FACTHOUSE_DEBUG: " " })).toBe(false);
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
      // The backlog cache is display only too: written under the lease, never read by the pipeline.
      expect(text, path.basename(file)).not.toMatch(/readExtractBacklog|parseExtractBacklog|extract_backlog|META_EXTRACT_BACKLOG/);
    }
    expect(META_EXTRACT_LAST_RUN).toBe("extract_last_run");
  });
});
