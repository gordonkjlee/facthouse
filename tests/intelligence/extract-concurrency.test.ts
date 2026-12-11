/**
 * Extract runs several conversations at once when the provider says it can,
 * and the store ends up exactly as the one-at-a-time run leaves it: rows,
 * marks and order. A conversation that finishes early waits for the earlier
 * ones before anything is written.
 *
 * Synthetic fixtures only — Alex / Robin / Acme.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import type { SessionEvent } from "../../src/types/data.js";
import type { ExtractExtras } from "../../src/intelligence/types.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { ConsolidateAbortError } from "../../src/intelligence/abort.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { conversationExtractThrough } = await import("../../src/db/extract-watermarks.js");

const LINES = [
  "Alex prefers oat milk.",
  "Robin works at Acme.",
  "Alex is learning Portuguese.",
  "Robin cycles to work.",
  "Alex moved the team stand-up to 10:00.",
  "Robin owns the Acme billing service.",
];

let dbs: Db[] = [];

async function freshStore(lines: string[] = LINES): Promise<Db> {
  const db = openDatabase(":memory:");
  await applySchema(db);
  dbs.push(db);
  for (let i = 0; i < lines.length; i++) {
    await insertEvent(db, {
      client_session_id: `sess-${i + 1}`,
      event_type: "message",
      role: "user",
      content: lines[i]!,
    });
  }
  return db;
}

beforeEach(() => {
  dbs = [];
});

afterEach(async () => {
  for (const db of dbs) await closeDatabase(db);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Step = (events: SessionEvent[], extras?: ExtractExtras) => Promise<unknown>;

/**
 * A fake extractor: one fact per line. `delay(content)` decides how long a
 * call takes; `step` may wait or throw. Tracks the most calls in flight.
 */
function fakeProvider(opts: {
  concurrency?: number;
  delay?: (content: string) => number;
  step?: Step;
  degrade?: (content: string) => boolean;
}) {
  const stats = { inFlight: 0, maxInFlight: 0, calls: 0, callMs: 0 };
  const provider = {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    extractConcurrency: opts.concurrency,
    async extractFactsFromEvents(events: SessionEvent[], _w: unknown, _s: unknown, _l: unknown, extras?: ExtractExtras) {
      stats.calls += 1;
      stats.inFlight += 1;
      const began = Date.now();
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      try {
        const content = events.map((e) => e.content ?? "").join(" ");
        await sleep(opts.delay?.(content) ?? 5);
        if (opts.step) await opts.step(events, extras);
        if (extras?.abort?.aborted) return { facts: [], degraded: false, aborted: true };
        if (opts.degrade?.(content)) {
          return { facts: [], degraded: true, degradedKind: "timeout" as const };
        }
        return {
          facts: events
            .filter((e) => e.content)
            .map((e) => ({ content: e.content as string, domain_hint: "preferences" })),
          degraded: false,
        };
      } finally {
        stats.inFlight -= 1;
        stats.callMs += Date.now() - began;
      }
    },
  };
  return { provider, stats };
}

const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
const CONFIG = { extraction: { enabled: true } };

async function stagedInOrder(db: Db): Promise<string[]> {
  const rows = (await db
    .prepare(`SELECT content FROM session_facts ORDER BY rowid ASC`)
    .all()) as Array<{ content: string }>;
  return rows.map((r) => r.content);
}

async function marks(db: Db, n = LINES.length): Promise<number[]> {
  const out: number[] = [];
  for (let i = 1; i <= n; i++) {
    out.push(await conversationExtractThrough(db, { kind: "client", id: `sess-${i}` }));
  }
  return out;
}

describe("extract runs conversations side by side", () => {
  it("overlaps calls up to the provider's concurrency and finishes sooner", async () => {
    const slow = () => 80;
    const one = fakeProvider({ concurrency: 1, delay: slow });
    const three = fakeProvider({ concurrency: 3, delay: slow });

    const db1 = await freshStore();
    let t = Date.now();
    await consolidate(db1, one.provider as never, CONFIG as never, null, EXTRACT_ONLY, { extractLimit: null });
    const sequentialMs = Date.now() - t;

    const db3 = await freshStore();
    t = Date.now();
    await consolidate(db3, three.provider as never, CONFIG as never, null, EXTRACT_ONLY, { extractLimit: null });
    const concurrentMs = Date.now() - t;

    expect(one.stats.maxInFlight).toBe(1);
    expect(three.stats.maxInFlight).toBe(3);
    expect(three.stats.calls).toBe(LINES.length);
    // Six 80 ms calls: about 480 ms one at a time, about 160 ms three at a time.
    expect(concurrentMs).toBeLessThan(sequentialMs * 0.6);
  });

  it("writes rows and marks in conversation order when a later one finishes first", async () => {
    // Conversation 1 is the slowest by far, so 2 and 3 finish before it.
    const delay = (content: string) => (content.includes("oat milk") ? 150 : 5);
    const one = fakeProvider({ concurrency: 1, delay });
    const three = fakeProvider({ concurrency: 3, delay });

    const db1 = await freshStore();
    await consolidate(db1, one.provider as never, CONFIG as never, null, EXTRACT_ONLY, { extractLimit: null });
    const db3 = await freshStore();
    await consolidate(db3, three.provider as never, CONFIG as never, null, EXTRACT_ONLY, { extractLimit: null });

    expect(three.stats.maxInFlight).toBe(3);
    expect(await stagedInOrder(db3)).toEqual(LINES);
    expect(await stagedInOrder(db3)).toEqual(await stagedInOrder(db1));
    expect(await marks(db3)).toEqual(await marks(db1));
    expect((await marks(db3)).every((m) => m > 0)).toBe(true);
  });

  it("hands integrate its candidates in conversation order", async () => {
    const delay = (content: string) => (content.includes("oat milk") ? 120 : 5);
    const three = fakeProvider({ concurrency: 3, delay });
    const db = await freshStore();
    const result = await consolidate(
      db,
      three.provider as never,
      CONFIG as never,
      null,
      { copy: false, extract: true, integrate: true },
      { extractLimit: null },
    );
    expect(result.factsIn).toBe(LINES.length);
    const claimed = (await db
      .prepare(`SELECT content FROM session_facts WHERE consolidation_id IS NOT NULL ORDER BY rowid ASC`)
      .all()) as Array<{ content: string }>;
    expect(claimed.map((r) => r.content)).toEqual(LINES);
  });

  it("does not write a finished conversation past an earlier one that failed", async () => {
    let secondDone: () => void = () => {};
    const secondFinished = new Promise<void>((r) => (secondDone = r));
    const three = fakeProvider({
      concurrency: 3,
      delay: () => 1,
      step: async (events) => {
        const content = events[0]?.content ?? "";
        if (content.includes("Robin works")) {
          secondDone();
          return;
        }
        if (content.includes("oat milk")) {
          await secondFinished;
          await sleep(20);
          throw new Error("synthetic crash in conversation 1");
        }
      },
    });
    const db = await freshStore(LINES.slice(0, 2));
    await expect(
      consolidate(db, three.provider as never, CONFIG as never, null, EXTRACT_ONLY, { extractLimit: null }),
    ).rejects.toThrow("synthetic crash in conversation 1");
    // Conversation 2 finished, but it was held behind 1: nothing written.
    expect(await marks(db, 2)).toEqual([0, 0]);
    expect(await stagedInOrder(db)).toEqual([]);
  });

  it("on Ctrl+C keeps conversations that finished and leaves the one in flight unread", async () => {
    const abort = new AbortController();
    let sawAbortInFlight = false;
    const three = fakeProvider({
      concurrency: 3,
      delay: () => 1,
      step: async (events, extras) => {
        const content = events[0]?.content ?? "";
        if (content.includes("oat milk")) {
          // The in-flight call: waits until the stop reaches it.
          await new Promise<void>((resolve) => {
            if (extras?.abort?.aborted) return resolve();
            extras?.abort?.addEventListener("abort", () => resolve(), { once: true });
          });
          sawAbortInFlight = extras?.abort?.aborted === true;
          return;
        }
        if (content.includes("Robin works")) {
          // Finishes, then the user presses Ctrl+C.
          setTimeout(() => abort.abort(), 20);
        }
      },
    });
    const db = await freshStore(LINES.slice(0, 2));
    await expect(
      consolidate(db, three.provider as never, CONFIG as never, null, EXTRACT_ONLY, {
        extractLimit: null,
        abort: abort.signal,
      }),
    ).rejects.toBeInstanceOf(ConsolidateAbortError);
    expect(sawAbortInFlight).toBe(true);
    const [first, second] = await marks(db, 2);
    expect(first).toBe(0);
    expect(second).toBeGreaterThan(0);
    expect(await stagedInOrder(db)).toEqual(["Robin works at Acme."]);
  });

  it("a degraded conversation in the middle holds only its own mark", async () => {
    const three = fakeProvider({
      concurrency: 3,
      delay: () => 5,
      degrade: (content) => content.includes("Portuguese"),
    });
    const db = await freshStore(LINES.slice(0, 4));
    const result = await consolidate(db, three.provider as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: null,
    });
    expect(result.extractionDegraded).toBe(true);
    const m = await marks(db, 4);
    expect(m[0]).toBeGreaterThan(0);
    expect(m[1]).toBeGreaterThan(0);
    expect(m[2]).toBe(0);
    expect(m[3]).toBeGreaterThan(0);
    expect(await stagedInOrder(db)).toEqual([LINES[0], LINES[1], LINES[3]]);
  });

  it("a lost lock stops the run without writing what finished after it", async () => {
    let stolen = false;
    let db!: Db;
    const three = fakeProvider({
      concurrency: 3,
      delay: () => 5,
      step: async (events) => {
        if ((events[0]?.content ?? "").includes("Portuguese") && !stolen) {
          stolen = true;
          await db.prepare(`UPDATE consolidation_lock SET holder = 'another-run'`).run();
        }
      },
    });
    db = await freshStore();
    const result = await consolidate(db, three.provider as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: null,
    });
    expect(stolen).toBe(true);
    expect(result.skipped).toBe(true);
    const m = await marks(db);
    // Nothing from the conversation that saw the loss, or after it, is written.
    expect(m[2]).toBe(0);
    expect(m.slice(3).every((x) => x === 0)).toBe(true);
  });

  it("runs one conversation at a time under a billed token budget", async () => {
    const three = fakeProvider({ concurrency: 3, delay: () => 10 });
    const withUsage = {
      ...three.provider,
      peekUsage: () => null,
      takeUsage: () => null,
    };
    const db = await freshStore();
    await consolidate(
      db,
      withUsage as never,
      {
        ...CONFIG,
        intelligence: { provider: "cli", token_budget: { cli: { week: "10M" } } },
      } as never,
      null,
      EXTRACT_ONLY,
      { extractLimit: null },
    );
    expect(three.stats.calls).toBe(LINES.length);
    expect(three.stats.maxInFlight).toBe(1);
  });

  it("a cap on a provider extract does not use leaves extract side by side", async () => {
    const three = fakeProvider({ concurrency: 3, delay: () => 20 });
    const withUsage = { ...three.provider, peekUsage: () => null, takeUsage: () => null };
    const db = await freshStore();
    await consolidate(
      db,
      withUsage as never,
      {
        ...CONFIG,
        intelligence: { provider: "cli", token_budget: { sampling: { week: "10M" } } },
      } as never,
      null,
      EXTRACT_ONLY,
      { extractLimit: null },
    );
    expect(three.stats.maxInFlight).toBe(3);
  });

  it("reports chunk times as the wall time each added, so the estimate holds", async () => {
    const three = fakeProvider({ concurrency: 3, delay: () => 60 });
    const db = await freshStore();
    let reported = 0;
    const t = Date.now();
    await consolidate(db, three.provider as never, CONFIG as never, null, EXTRACT_ONLY, {
      extractLimit: null,
      onModelChunk: (_lines, ms) => {
        reported += ms;
      },
    });
    const wall = Date.now() - t;
    // Six 60 ms calls three at a time: the calls add up to about three times
    // the wall time. The samples must add up to the wall, not the calls.
    expect(three.stats.maxInFlight).toBe(3);
    expect(reported).toBeLessThanOrEqual(wall + 5);
    expect(reported).toBeLessThan(three.stats.callMs * 0.75);
  });

  it("never shows a conversation the domains of one still being read, or a later one", async () => {
    // Conversation n names domain "topicN". Record the topic domains each
    // call was shown, and which conversations had finished before it began.
    const run = async (concurrency: number, delay: (n: number) => number) => {
      const shown = new Map<number, string[]>();
      const finishedBefore = new Map<number, Set<number>>();
      const done = new Set<number>();
      const provider = {
        ...createHeuristicProvider(PERSONAL_VOCABULARY),
        extractConcurrency: concurrency,
        async extractFactsFromEvents(events: SessionEvent[], _w: unknown, _s: unknown, _l: unknown, extras?: ExtractExtras) {
          const n = LINES.indexOf(events[0]?.content ?? "") + 1;
          shown.set(
            n,
            (extras?.vocabulary ?? []).map((d) => d.name).filter((name) => name.startsWith("topic")),
          );
          finishedBefore.set(n, new Set(done));
          await sleep(delay(n));
          done.add(n);
          return {
            facts: events.map((e) => ({ content: e.content as string, domain_hint: `topic${n}` })),
            degraded: false,
          };
        },
      };
      const db = await freshStore();
      await consolidate(db, provider as never, CONFIG as never, null, EXTRACT_ONLY, { extractLimit: null });
      return { shown, finishedBefore };
    };
    for (const delay of [(n: number) => (7 - n) * 15, (n: number) => n * 15]) {
      const { shown, finishedBefore } = await run(3, delay);
      for (let n = 1; n <= LINES.length; n++) {
        const seen = (shown.get(n) ?? []).map((t) => Number(t.slice("topic".length)));
        for (const m of seen) {
          // Only earlier conversations, and only ones that had finished.
          expect(m).toBeLessThan(n);
          expect(finishedBefore.get(n)!.has(m)).toBe(true);
        }
      }
    }
    // One at a time: every earlier conversation, as before.
    const { shown: oneAtATime } = await run(1, () => 1);
    for (let n = 1; n <= LINES.length; n++) {
      expect(oneAtATime.get(n)).toEqual(
        Array.from({ length: n - 1 }, (_, i) => `topic${i + 1}`),
      );
    }
  });

  it("keeps the speed-up when one long conversation sits among short and skipped ones", async () => {
    // One 8-chunk conversation first, 12 one-chunk ones, 3 with nothing to
    // read. A gate that made later conversations wait for earlier ones would
    // serialise behind the long one.
    const build = async () => {
      const db = openDatabase(":memory:");
      await applySchema(db);
      dbs.push(db);
      const add = (sess: string, role: string, content: string) =>
        insertEvent(db, { client_session_id: sess, event_type: "message", role, content });
      for (let j = 0; j < 8; j++) {
        await add("long", "user", `Alex note number ${String(j).padStart(2, "0")} about Acme.`);
      }
      for (let i = 0; i < 15; i++) {
        if (i % 5 === 4) await add(`skip-${i}`, "assistant", `Assistant reply number ${i} for Robin.`);
        else await add(`one-${i}`, "user", `Robin line number ${String(i).padStart(2, "0")} at Acme ok.`);
      }
      return db;
    };
    const config = {
      extraction: { enabled: true, roles: ["user"], batch_size: 1, max_content_length: 40, min_content_length: 1 },
    };
    const timed = async (concurrency: number) => {
      const fake = fakeProvider({ concurrency, delay: () => 25 });
      const db = await build();
      const t = Date.now();
      await consolidate(db, fake.provider as never, config as never, null, EXTRACT_ONLY, { extractLimit: null });
      const ms = Date.now() - t;
      // Every conversation was read through: nothing deadlocked or was dropped.
      expect(await conversationExtractThrough(db, { kind: "client", id: "long" })).toBeGreaterThan(0);
      for (let i = 0; i < 15; i++) {
        const id = i % 5 === 4 ? `skip-${i}` : `one-${i}`;
        expect(await conversationExtractThrough(db, { kind: "client", id })).toBeGreaterThan(0);
      }
      return { ms, calls: fake.stats.calls, maxInFlight: fake.stats.maxInFlight };
    };
    const one = await timed(1);
    const three = await timed(3);
    expect(three.calls).toBe(one.calls);
    expect(three.calls).toBe(8 + 12);
    expect(three.maxInFlight).toBe(3);
    // The long conversation alone is 8 of 20 calls, so the best possible is
    // about 2.5×; a head-of-line gate gave about 1.6×.
    expect(three.ms).toBeLessThan(one.ms * 0.55);
  });

  it("still reports a sibling's failure when Ctrl+C comes after it", async () => {
    const abort = new AbortController();
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const three = fakeProvider({
        concurrency: 3,
        delay: () => 1,
        step: async (events) => {
          const content = events[0]?.content ?? "";
          if (content.includes("oat milk")) {
            setTimeout(() => abort.abort(), 20);
            throw new Error("synthetic failure before the stop");
          }
          // A sibling that does not notice the stop at once.
          await sleep(60);
        },
      });
      const db = await freshStore(LINES.slice(0, 2));
      const outcome = await consolidate(db, three.provider as never, CONFIG as never, null, EXTRACT_ONLY, {
        extractLimit: null,
        abort: abort.signal,
      }).then(
        () => null,
        (err: unknown) => err,
      );
      expect(outcome).toBeInstanceOf(ConsolidateAbortError);
      expect(((outcome as Error & { cause?: Error }).cause)?.message).toBe(
        "synthetic failure before the stop",
      );
      expect(JSON.stringify(errors.map((e) => String(e)))).toContain("synthetic failure before the stop");
    } finally {
      console.error = original;
    }
  });
});
