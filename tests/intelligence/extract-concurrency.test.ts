/**
 * Extract runs several conversations at once when the provider says it can,
 * and the store ends up exactly as the one-at-a-time run leaves it: rows,
 * marks and order. A conversation that finishes early waits for the earlier
 * ones before anything is written.
 *
 * No wall-clock ratios and no sleeps decide anything here. Every provider
 * call waits on a promise the test releases, so the test chooses the order
 * in which calls finish. "Quiesce" is one setImmediate turn: the extract path
 * has no timers (its awaits are microtasks over synchronous SQLite), so one
 * macrotask turn drains it. Each quiesce is followed by an assertion on how
 * many calls have arrived, so a future timer in that path fails these tests
 * loudly instead of letting them pass on a state that was never reached.
 *
 * Synthetic fixtures only — Alex / Robin / Acme.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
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
  vi.useRealTimers();
  for (const db of dbs) await closeDatabase(db);
});

/** One macrotask turn: every microtask the extract path queued has run. */
const quiesce = () => new Promise<void>((r) => setImmediate(r));

type Outcome = {
  facts: Array<{ content: string; domain_hint: string }>;
  degraded: boolean;
  degradedKind?: "timeout";
  aborted?: boolean;
};

type Call = {
  content: string;
  events: SessionEvent[];
  extras?: ExtractExtras;
  /** The "topic…" domains the call's prompt was shown, copied when it arrived. */
  topics: string[];
  settled: boolean;
  release: (outcome?: Outcome) => void;
  fail: (err: unknown) => void;
};

/**
 * A provider whose every extract call waits until the test settles it. By
 * default a release returns one fact per line in `domain(content)`.
 * `onCall` may settle a call as it arrives.
 */
function gatedProvider(opts: {
  concurrency?: number;
  domain?: (content: string) => string;
  onCall?: (call: Call) => void;
}) {
  const calls: Call[] = [];
  const stats = { inFlight: 0, maxInFlight: 0, callMs: 0 };
  const provider = {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    extractConcurrency: opts.concurrency,
    async extractFactsFromEvents(
      events: SessionEvent[],
      _w: unknown,
      _s: unknown,
      _l: unknown,
      extras?: ExtractExtras,
    ) {
      stats.inFlight += 1;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      const began = Date.now();
      const content = events.map((e) => e.content ?? "").join(" ");
      try {
        return await new Promise<Outcome>((resolve, reject) => {
          const call: Call = {
            content,
            events,
            extras,
            topics: (extras?.vocabulary ?? [])
              .map((d) => d.name)
              .filter((name) => name.startsWith("topic")),
            settled: false,
            release: (outcome) => {
              if (call.settled) throw new Error(`released twice: ${content}`);
              call.settled = true;
              resolve(
                outcome ?? {
                  facts: events
                    .filter((e) => e.content)
                    .map((e) => ({
                      content: e.content as string,
                      domain_hint: opts.domain?.(e.content as string) ?? "preferences",
                    })),
                  degraded: false,
                },
              );
            },
            fail: (err) => {
              if (call.settled) throw new Error(`settled twice: ${content}`);
              call.settled = true;
              reject(err);
            },
          };
          calls.push(call);
          opts.onCall?.(call);
        });
      } finally {
        stats.inFlight -= 1;
        stats.callMs += Date.now() - began;
      }
    },
  };
  const held = () => calls.filter((c) => !c.settled);
  const callFor = (needle: string): Call => {
    const found = calls.filter((c) => c.content.includes(needle));
    expect(found, `exactly one call for "${needle}"`).toHaveLength(1);
    return found[0]!;
  };
  return { provider, calls, stats, held, callFor };
}

/** Release every held call, turn after turn, until the run settles. */
async function releaseUntilDone<T>(
  gate: ReturnType<typeof gatedProvider>,
  run: Promise<T>,
): Promise<T> {
  let done = false;
  run.then(
    () => (done = true),
    () => (done = true),
  );
  for (let turn = 0; !done; turn++) {
    expect(turn, "the run settles once every call is released").toBeLessThan(500);
    for (const call of gate.held()) call.release();
    await quiesce();
  }
  return run;
}

const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
const CONFIG = { extraction: { enabled: true } };

const start = (db: Db, provider: unknown, extra: Record<string, unknown> = {}, config: unknown = CONFIG) =>
  consolidate(db, provider as never, config as never, null, EXTRACT_ONLY, {
    extractLimit: null,
    ...extra,
  });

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

/** The store one conversation at a time leaves: the reference every other run must match. */
async function oneAtATime(lines: string[] = LINES) {
  const gate = gatedProvider({ concurrency: 1 });
  const db = await freshStore(lines);
  await releaseUntilDone(gate, start(db, gate.provider));
  expect(gate.stats.maxInFlight).toBe(1);
  return { rows: await stagedInOrder(db), marks: await marks(db, lines.length) };
}

describe("extract runs conversations side by side", () => {
  it("overlaps calls up to the provider's concurrency", async () => {
    const one = gatedProvider({ concurrency: 1 });
    const db1 = await freshStore();
    const run1 = start(db1, one.provider);
    await quiesce();
    expect(one.calls).toHaveLength(1);
    one.calls[0]!.release();
    await quiesce();
    expect(one.calls).toHaveLength(2);
    await releaseUntilDone(one, run1);

    const three = gatedProvider({ concurrency: 3 });
    const db3 = await freshStore();
    const run3 = start(db3, three.provider);
    await quiesce();
    // Every call is held: exactly three in flight, no more.
    expect(three.calls).toHaveLength(3);
    expect(three.stats.inFlight).toBe(3);
    three.calls[0]!.release();
    await quiesce();
    // One finished, so one more started.
    expect(three.calls).toHaveLength(4);
    expect(three.stats.inFlight).toBe(3);
    await releaseUntilDone(three, run3);

    expect(one.stats.maxInFlight).toBe(1);
    expect(three.stats.maxInFlight).toBe(3);
    expect(three.calls).toHaveLength(LINES.length);
  });

  it("writes rows and marks in conversation order when a later one finishes first", async () => {
    const reference = await oneAtATime();
    // Conversation 1 is held; every other call finishes the moment it arrives.
    const three = gatedProvider({
      concurrency: 3,
      onCall: (call) => {
        if (!call.content.includes("oat milk")) call.release();
      },
    });
    const db = await freshStore();
    const run = start(db, three.provider);
    await quiesce();
    // Conversations 2–6 were all read while 1 is still held ...
    expect(three.calls).toHaveLength(LINES.length);
    expect(three.held().map((c) => c.content)).toEqual(["Alex prefers oat milk."]);
    // ... and none of them was written past it.
    expect(await stagedInOrder(db)).toEqual([]);
    expect(await marks(db)).toEqual([0, 0, 0, 0, 0, 0]);

    three.callFor("oat milk").release();
    await run;
    // Never more than the provider allows (overlap itself is the 5 reads above).
    expect(three.stats.maxInFlight).toBeLessThanOrEqual(3);
    expect(await stagedInOrder(db)).toEqual(LINES);
    expect(await stagedInOrder(db)).toEqual(reference.rows);
    expect(await marks(db)).toEqual(reference.marks);
    expect((await marks(db)).every((m) => m > 0)).toBe(true);
  });

  it("hands integrate its candidates in conversation order", async () => {
    const three = gatedProvider({
      concurrency: 3,
      onCall: (call) => {
        if (!call.content.includes("oat milk")) call.release();
      },
    });
    const db = await freshStore();
    const run = consolidate(
      db,
      three.provider as never,
      CONFIG as never,
      null,
      { copy: false, extract: true, integrate: true },
      { extractLimit: null },
    );
    await quiesce();
    // Precondition: conversation 1 really finishes last.
    expect(three.calls).toHaveLength(LINES.length);
    expect(three.held()).toHaveLength(1);
    three.callFor("oat milk").release();
    const result = await run;
    expect(result.factsIn).toBe(LINES.length);
    const claimed = (await db
      .prepare(`SELECT content FROM session_facts WHERE consolidation_id IS NOT NULL ORDER BY rowid ASC`)
      .all()) as Array<{ content: string }>;
    expect(claimed.map((r) => r.content)).toEqual(LINES);
  });

  it("does not write a finished conversation past an earlier one that failed", async () => {
    const three = gatedProvider({ concurrency: 3 });
    const db = await freshStore(LINES.slice(0, 2));
    const run = start(db, three.provider);
    await quiesce();
    expect(three.calls).toHaveLength(2);
    // Conversation 2 finishes first ...
    three.callFor("Robin works").release();
    await quiesce();
    expect(three.held()).toHaveLength(1);
    expect(await stagedInOrder(db)).toEqual([]);
    // ... then conversation 1 fails.
    three.callFor("oat milk").fail(new Error("synthetic crash in conversation 1"));
    await expect(run).rejects.toThrow("synthetic crash in conversation 1");
    // Conversation 2 finished, but it was held behind 1: nothing written.
    expect(await marks(db, 2)).toEqual([0, 0]);
    expect(await stagedInOrder(db)).toEqual([]);
  });

  it("on Ctrl+C keeps conversations that finished and leaves the one in flight unread", async () => {
    const abort = new AbortController();
    const three = gatedProvider({ concurrency: 3 });
    const db = await freshStore(LINES.slice(0, 2));
    const run = start(db, three.provider, { abort: abort.signal });
    await quiesce();
    expect(three.calls).toHaveLength(2);
    // Conversation 2 finishes; it waits behind 1, unwritten.
    three.callFor("Robin works").release();
    await quiesce();
    expect(await stagedInOrder(db)).toEqual([]);
    // The user presses Ctrl+C while conversation 1 is in flight.
    const inFlight = three.callFor("oat milk");
    expect(inFlight.extras?.abort?.aborted).toBe(false);
    abort.abort();
    // The stop reached the call still being read.
    expect(inFlight.extras?.abort?.aborted).toBe(true);
    inFlight.release({ facts: [], degraded: false, aborted: true });
    await expect(run).rejects.toBeInstanceOf(ConsolidateAbortError);
    const [first, second] = await marks(db, 2);
    expect(first).toBe(0);
    expect(second).toBeGreaterThan(0);
    expect(await stagedInOrder(db)).toEqual(["Robin works at Acme."]);
  });

  it("a degraded conversation in the middle holds only its own mark", async () => {
    const three = gatedProvider({
      concurrency: 3,
      onCall: (call) =>
        call.release(
          call.content.includes("Portuguese")
            ? { facts: [], degraded: true, degradedKind: "timeout" }
            : undefined,
        ),
    });
    const db = await freshStore(LINES.slice(0, 4));
    const result = await start(db, three.provider);
    expect(three.calls).toHaveLength(4);
    expect(result.extractionDegraded).toBe(true);
    const m = await marks(db, 4);
    expect(m[0]).toBeGreaterThan(0);
    expect(m[1]).toBeGreaterThan(0);
    expect(m[2]).toBe(0);
    expect(m[3]).toBeGreaterThan(0);
    expect(await stagedInOrder(db)).toEqual([LINES[0], LINES[1], LINES[3]]);
  });

  it("a lost lock stops the run without writing what finished after it", async () => {
    const three = gatedProvider({ concurrency: 3 });
    const db = await freshStore();
    const run = start(db, three.provider);
    await quiesce();
    expect(three.calls).toHaveLength(3);
    // Conversations 1 and 2 finish and are written.
    three.callFor("oat milk").release();
    three.callFor("Robin works").release();
    await quiesce();
    expect(three.calls).toHaveLength(5);
    expect(await stagedInOrder(db)).toEqual(LINES.slice(0, 2));
    // Another run takes the lock while 3, 4 and 5 are being read.
    await db.prepare(`UPDATE consolidation_lock SET holder = 'another-run'`).run();
    const result = await releaseUntilDone(three, run);
    expect(result.skipped).toBe(true);
    const m = await marks(db);
    expect(m[0]).toBeGreaterThan(0);
    expect(m[1]).toBeGreaterThan(0);
    // Nothing from the conversations that saw the loss, or after them, is written.
    expect(m.slice(2)).toEqual([0, 0, 0, 0]);
    expect(await stagedInOrder(db)).toEqual(LINES.slice(0, 2));
  });

  it("runs one conversation at a time under a billed token budget", async () => {
    const three = gatedProvider({ concurrency: 3 });
    const withUsage = { ...three.provider, peekUsage: () => null, takeUsage: () => null };
    const db = await freshStore();
    const run = start(db, withUsage, {}, {
      ...CONFIG,
      intelligence: { provider: "cli", token_budget: { cli: { week: "10M" } } },
    });
    await quiesce();
    expect(three.calls).toHaveLength(1);
    await releaseUntilDone(three, run);
    expect(three.calls).toHaveLength(LINES.length);
    expect(three.stats.maxInFlight).toBe(1);
  });

  it("a cap on a provider extract does not use leaves extract side by side", async () => {
    const three = gatedProvider({ concurrency: 3 });
    const withUsage = { ...three.provider, peekUsage: () => null, takeUsage: () => null };
    const db = await freshStore();
    const run = start(db, withUsage, {}, {
      ...CONFIG,
      intelligence: { provider: "cli", token_budget: { sampling: { week: "10M" } } },
    });
    await quiesce();
    expect(three.calls).toHaveLength(3);
    await releaseUntilDone(three, run);
    expect(three.stats.maxInFlight).toBe(3);
  });

  it("reports chunk times as the wall time each added, so the estimate holds", async () => {
    const three = gatedProvider({ concurrency: 3 });
    const db = await freshStore();
    // The clock is faked only now, so the stored lines keep real times.
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    let reported = 0;
    const run = start(db, three.provider, {
      onModelChunk: (_lines: number, ms: number) => {
        reported += ms;
      },
    });
    await quiesce();
    expect(three.calls).toHaveLength(3);
    vi.setSystemTime(t0 + 60);
    for (const call of three.held()) call.release();
    await quiesce();
    expect(three.calls).toHaveLength(6);
    expect(three.held()).toHaveLength(3);
    vi.setSystemTime(t0 + 120);
    for (const call of three.held()) call.release();
    await run;
    const wall = Date.now() - t0;
    expect(wall).toBe(120);
    // Six 60 ms calls three at a time: the calls add up to three times the
    // wall. The samples must add up to the wall, not the calls.
    expect(three.stats.callMs).toBe(360);
    expect(reported).toBe(wall);
    expect((await marks(db)).every((m) => m > 0)).toBe(true);
  });

  it("never shows a conversation the domains of one still being read, or a later one", async () => {
    // Conversation n names domain "topicN".
    const topicOf = (content: string) => `topic${LINES.indexOf(content) + 1}`;
    const conversationOf = (call: Call) => LINES.indexOf(call.content) + 1;

    // Release in the order given (one call per turn); record, for each call,
    // which conversations had been released before it arrived.
    const run = async (order: "forward" | "reverse") => {
      const gate = gatedProvider({ concurrency: 3, domain: topicOf });
      const releasedBefore = new Map<number, Set<number>>();
      const released = new Set<number>();
      const db = await freshStore();
      const consolidation = start(db, gate.provider);
      let done = false;
      consolidation.then(() => (done = true), () => (done = true));
      for (let turn = 0; !done; turn++) {
        expect(turn).toBeLessThan(50);
        await quiesce();
        for (const call of gate.calls) {
          const n = conversationOf(call);
          if (!releasedBefore.has(n)) releasedBefore.set(n, new Set(released));
        }
        const waiting = gate.held().sort((a, b) =>
          order === "forward"
            ? conversationOf(a) - conversationOf(b)
            : conversationOf(b) - conversationOf(a),
        );
        if (waiting.length === 0) continue;
        released.add(conversationOf(waiting[0]!));
        waiting[0]!.release();
      }
      await consolidation;
      expect(gate.calls).toHaveLength(LINES.length);
      const shown = new Map(gate.calls.map((c) => [conversationOf(c), c.topics]));
      let checked = 0;
      for (let n = 1; n <= LINES.length; n++) {
        const seen = shown.get(n)!.map((t) => Number(t.slice("topic".length)));
        for (const m of seen) {
          // Only earlier conversations, and only ones that had finished.
          expect(m).toBeLessThan(n);
          expect(releasedBefore.get(n)!.has(m)).toBe(true);
          checked += 1;
        }
      }
      return { shown, checked };
    };

    // Forward: 1 commits before 4 starts, so 4 is shown topic1.
    const forward = await run("forward");
    expect(forward.checked).toBeGreaterThan(0);
    expect(forward.shown.get(4)).toContain("topic1");
    // Reverse: 3 finishes first, but it waits behind 1 and 2 uncommitted, so
    // the conversation that starts next (4) is shown nothing from it.
    const reverse = await run("reverse");
    expect(reverse.shown.get(4)).toEqual([]);

    // One at a time: every earlier conversation, as before.
    const one = gatedProvider({ concurrency: 1, domain: topicOf });
    const db = await freshStore();
    await releaseUntilDone(one, start(db, one.provider));
    expect(one.calls).toHaveLength(LINES.length);
    for (const call of one.calls) {
      const n = conversationOf(call);
      expect(call.topics).toEqual(Array.from({ length: n - 1 }, (_, i) => `topic${i + 1}`));
    }
  });

  it("a later chunk of a walk is shown conversations committed while it ran", async () => {
    // a and b are one chunk each; c is two (one line per chunk). All three
    // start together, so c's first chunk sees neither a nor b; by its second
    // chunk both have committed, and it must be shown them.
    const lines: Record<string, string[]> = {
      a: ["Robin works at Acme."],
      b: ["Alex prefers oat milk."],
      c: ["Alex is learning Portuguese now.", "Alex cycles to Acme daily."],
    };
    const conversationOf = (content: string) =>
      Object.keys(lines).find((k) => lines[k]!.includes(content))!;
    const db = openDatabase(":memory:");
    await applySchema(db);
    dbs.push(db);
    for (const [sess, contents] of Object.entries(lines)) {
      for (const content of contents) {
        await insertEvent(db, { client_session_id: sess, event_type: "message", role: "user", content });
      }
    }
    const gate = gatedProvider({
      concurrency: 3,
      domain: (content) => `topic${conversationOf(content)}`,
    });
    const run = start(db, gate.provider, {}, {
      extraction: { enabled: true, roles: ["user"], batch_size: 1, max_content_length: 35, min_content_length: 1 },
    });
    await quiesce();
    expect(gate.calls.map((c) => c.content)).toEqual([lines.a![0], lines.b![0], lines.c![0]]);
    gate.callFor(lines.a![0]!).release();
    await quiesce();
    gate.callFor(lines.b![0]!).release();
    await quiesce();
    expect(gate.calls).toHaveLength(3);
    const firstChunk = gate.callFor(lines.c![0]!);
    expect(firstChunk.topics).toEqual([]);
    firstChunk.release();
    await quiesce();
    expect(gate.calls).toHaveLength(4);
    const secondChunk = gate.callFor(lines.c![1]!);
    expect(secondChunk.topics).toEqual(expect.arrayContaining(["topica", "topicb"]));
    secondChunk.release();
    await run;
    for (const id of Object.keys(lines)) {
      expect(await conversationExtractThrough(db, { kind: "client", id })).toBeGreaterThan(0);
    }
  });

  it("keeps the speed-up when one long conversation sits among short and skipped ones", async () => {
    // One 8-chunk conversation first, 12 one-chunk ones, 3 with nothing to
    // read. A gate that made later conversations wait for earlier ones would
    // serialise behind the long one.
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
    const config = {
      extraction: { enabled: true, roles: ["user"], batch_size: 1, max_content_length: 40, min_content_length: 1 },
    };
    const isLong = (call: Call) => call.content.startsWith("Alex note");
    // Every short call finishes the moment it arrives; the long one is held.
    const three = gatedProvider({
      concurrency: 3,
      onCall: (call) => {
        if (!isLong(call)) call.release();
      },
    });
    const run = start(db, three.provider, {}, config);
    await quiesce();
    // While the long conversation's first chunk is held, every short one was read.
    expect(three.calls.filter(isLong)).toHaveLength(1);
    expect(three.calls.filter((c) => !isLong(c) && c.settled)).toHaveLength(12);
    expect(three.held()).toHaveLength(1);
    await releaseUntilDone(three, run);
    expect(three.calls).toHaveLength(8 + 12);
    expect(three.stats.maxInFlight).toBeLessThanOrEqual(3);
    // Every conversation was read through: nothing deadlocked or was dropped.
    expect(await conversationExtractThrough(db, { kind: "client", id: "long" })).toBeGreaterThan(0);
    for (let i = 0; i < 15; i++) {
      const id = i % 5 === 4 ? `skip-${i}` : `one-${i}`;
      expect(await conversationExtractThrough(db, { kind: "client", id })).toBeGreaterThan(0);
    }
  });

  it("still reports a sibling's failure when Ctrl+C comes after it", async () => {
    const abort = new AbortController();
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const three = gatedProvider({ concurrency: 3 });
      const db = await freshStore(LINES.slice(0, 2));
      const outcome = start(db, three.provider, { abort: abort.signal }).then(
        () => null,
        (err: unknown) => err,
      );
      await quiesce();
      expect(three.calls).toHaveLength(2);
      // Conversation 1 fails; then the user presses Ctrl+C; then the sibling,
      // which had not noticed the stop, returns.
      three.callFor("oat milk").fail(new Error("synthetic failure before the stop"));
      await quiesce();
      abort.abort();
      await quiesce();
      expect(three.held()).toHaveLength(1);
      three.callFor("Robin works").release();
      const err = await outcome;
      expect(err).toBeInstanceOf(ConsolidateAbortError);
      expect(((err as Error & { cause?: Error }).cause)?.message).toBe(
        "synthetic failure before the stop",
      );
      expect(JSON.stringify(errors.map((e) => String(e)))).toContain("synthetic failure before the stop");
    } finally {
      console.error = original;
    }
  });
});
