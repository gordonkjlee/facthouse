/**
 * Extract quarantine: a chunk that always fails cannot stall its conversation.
 *
 * Synthetic fixtures only. The provider fails on any chunk containing a line
 * that starts with POISON (unless that prefix is healed), on every call when
 * `down` is set, or on every call from `downFrom` on (an outage beginning
 * mid-run, including the provider check). Lines starting NOFACT extract to
 * nothing, so they are never linked to I and stay prunable.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import type { SessionEvent } from "../../src/types/data.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { consolidate, PROVIDER_CHECK_LINE } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { conversationExtractThrough } = await import("../../src/db/extract-watermarks.js");
const { prunableEvents, pruneEvents } = await import("../../src/db/prune.js");
const { getStats } = await import("../../src/db/stats.js");
const query = await import("../../src/cli/query.js");
const STORE = "C:/dev/app/.facthouse";
const formatConsolidate = (r: Parameters<typeof query.formatConsolidate>[0]) =>
  query.formatConsolidate(r, STORE);
const formatStats = (s: Parameters<typeof query.formatStats>[0]) => query.formatStats(s, STORE);
const RETRY_QUARANTINE_COMMAND = query.retryQuarantineCommand(STORE);
const { mcpConsolidatePayload } = await import("../../src/tools/fact-manager.js");
const { afterRunLines } = await import("../../src/cli/after-run.js");
const { ALL_STEPS } = await import("../../src/intelligence/steps.js");
const { QUARANTINE_AFTER_RUNS } = await import("../../src/db/extract-quarantine.js");
const { PERSONAL_VOCABULARY } = await import("../fixtures/vocabulary.js");

const POISON = "POISON: this line always breaks the extractor.";
// One line per chunk: chunks are packed by text size (batch_size x
// max_content_length), so a 20-character budget isolates each line.
const CONFIG = { extraction: { enabled: true, batch_size: 1, max_content_length: 20 } } as never;
// Two lines per chunk, for a multi-line poisoned chunk.
const CONFIG_PAIRS = { extraction: { enabled: true, batch_size: 2, max_content_length: 20 } } as never;

let db: Db;

beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
});

afterEach(async () => {
  await closeDatabase(db);
});

interface ProviderState {
  down?: boolean;
  downFrom?: number;
  poisonFails?: boolean;
  healed?: string[];
}

function provider(state: ProviderState = {}) {
  const calls: string[][] = [];
  const p = {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    async extractFactsFromEvents(events: SessionEvent[]) {
      const contents = events.map((e) => e.content ?? "");
      calls.push(contents);
      const healed = state.healed ?? [];
      const poisoned =
        (state.poisonFails ?? true) &&
        contents.some((c) => c.startsWith("POISON") && !healed.some((h) => c.startsWith(h)));
      const outage = state.down || (state.downFrom !== undefined && calls.length >= state.downFrom);
      if (outage || poisoned) {
        return { facts: [], degraded: true, degradedKind: "other" as const };
      }
      return {
        facts: events
          .filter((e) => e.content && !e.content.startsWith("NOFACT"))
          .map((e) => ({ content: e.content as string, domain_hint: "preferences" })),
        degraded: false,
      };
    },
  };
  return { provider: p as never, calls, state };
}

async function line(session: string, content: string): Promise<number> {
  const e = await insertEvent(db, {
    client_session_id: session,
    event_type: "message",
    role: "user",
    content,
  });
  return e.sequence;
}

async function rows() {
  return (await db
    .prepare(`SELECT * FROM extract_quarantine ORDER BY start_sequence`)
    .all()) as Array<{
    conversation_id: string;
    start_sequence: number;
    end_sequence: number;
    consecutive_runs: number;
    quarantined_at: string | null;
  }>;
}

async function sessionFactContents(): Promise<string[]> {
  const r = (await db.prepare(`SELECT content FROM session_facts`).all()) as Array<{
    content: string;
  }>;
  return r.map((x) => x.content);
}

const poisonIn = (calls: string[][]) => calls.some((c) => c.some((x) => x.startsWith("POISON")));
const run = (p: never, caller = {}, config = CONFIG) =>
  consolidate(db, p, config, null, { copy: false, extract: true, integrate: false }, caller);

describe("extract quarantine", () => {
  it("skips a chunk after it fails in two consecutive runs, and the conversation continues", async () => {
    expect(QUARANTINE_AFTER_RUNS).toBe(2);
    await line("sess-aaa", "Alex prefers green tea.");
    const poisonSeq = await line("sess-aaa", POISON);
    await line("sess-bbb", "Robin is allergic to shellfish.");
    await line("sess-aaa", "Alex works at Acme.");
    const f = provider();

    const r1 = await run(f.provider);
    expect(r1.extractionDegraded).toBe(true);
    expect((await rows())[0]).toMatchObject({ start_sequence: poisonSeq, consecutive_runs: 1, quarantined_at: null });

    const before2 = f.calls.length;
    await run(f.provider);
    // The run that reaches the threshold still tries the chunk: no skip in-run.
    expect(poisonIn(f.calls.slice(before2))).toBe(true);
    expect((await rows())[0]).toMatchObject({ consecutive_runs: 2, quarantined_at: null });

    const before3 = f.calls.length;
    const r3 = await run(f.provider);
    expect(poisonIn(f.calls.slice(before3))).toBe(false);
    expect((await rows())[0]?.quarantined_at).not.toBeNull();
    expect(await sessionFactContents()).toContain("Alex works at Acme.");
    expect((await sessionFactContents()).some((c) => c.startsWith("POISON"))).toBe(false);
    expect(r3.quarantine).toEqual({
      newlyQuarantined: 1,
      retried: 0,
      cleared: 0,
      chunks: 1,
      lines: 1,
      retryRequested: false,
    });
    expect(await conversationExtractThrough(db, { kind: "client", id: "sess-aaa" })).toBeGreaterThan(poisonSeq);
  });

  it("a conversation that gets past the chunk ends the streak", async () => {
    await line("sess-aaa", POISON);
    await line("sess-bbb", "Robin is allergic to shellfish.");
    const f = provider();
    await run(f.provider);
    expect(await rows()).toHaveLength(1);
    f.state.poisonFails = false;
    await run(f.provider);
    expect(await rows()).toHaveLength(0);
  });

  it("a failure at a different place starts a new streak of one", async () => {
    const a = await line("sess-aaa", "POISON-A: first bad");
    const b = await line("sess-aaa", "POISON-B: second bad");
    await line("sess-bbb", "Robin is allergic to shellfish.");
    const f = provider();
    await run(f.provider);
    expect((await rows())[0]).toMatchObject({ start_sequence: a, consecutive_runs: 1 });
    f.state.healed = ["POISON-A"];
    await run(f.provider);
    const now = await rows();
    expect(now).toHaveLength(1);
    expect(now[0]).toMatchObject({ start_sequence: b, consecutive_runs: 1 });
  });

  it("an outage counts nothing, even over many runs", async () => {
    await line("sess-aaa", POISON);
    await line("sess-bbb", "Robin is allergic to shellfish.");
    const f = provider({ down: true });
    for (let i = 0; i < 3; i++) await run(f.provider);
    expect(await rows()).toHaveLength(0);
    // Each run made its walk plus exactly one provider check.
    expect(f.calls.filter((c) => c[0] === PROVIDER_CHECK_LINE).length).toBe(3);
  });

  it("an outage that begins mid-run does not count the failures after the last clean call", async () => {
    // Robin's chat is walked first (older lines) and succeeds; the provider
    // then goes down for the rest of the run, including the check.
    await line("sess-bbb", "Robin is allergic to shellfish.");
    await line("sess-aaa", "Alex prefers green tea.");
    const f = provider({ downFrom: 2 });
    await run(f.provider);
    expect(await rows()).toHaveLength(0);
    expect(f.calls.some((c) => c[0] === PROVIDER_CHECK_LINE)).toBe(true);
  });

  it("counts when nothing else succeeded but the provider check does", async () => {
    // Only the poison is pending: no other call can prove the provider works.
    const poisonSeq = await line("sess-aaa", POISON);
    const f = provider();
    await run(f.provider);
    await run(f.provider);
    expect((await rows())[0]).toMatchObject({ start_sequence: poisonSeq, consecutive_runs: 2 });
    const r3 = await run(f.provider);
    expect(r3.quarantine?.newlyQuarantined).toBe(1);
  });

  it("prune keeps quarantined lines", async () => {
    await line("sess-aaa", POISON);
    await line("sess-bbb", "Robin is allergic to shellfish.");
    const f = provider();
    for (let i = 0; i < 3; i++) await run(f.provider);
    expect((await rows())[0]?.quarantined_at).not.toBeNull();

    // Precondition: without the quarantine row the line would be prunable.
    const held = await rows();
    await db.prepare(`UPDATE extract_quarantine SET quarantined_at = NULL`).run();
    const withoutRow = await prunableEvents(db, 0);
    await db.prepare(`UPDATE extract_quarantine SET quarantined_at = ?`).run(held[0]!.quarantined_at);
    const withRow = await prunableEvents(db, 0);
    expect(withoutRow.events).toBe(withRow.events + 1);

    await pruneEvents(db, 0);
    const left = (await db.prepare(`SELECT content FROM session_events`).all()) as Array<{ content: string }>;
    expect(left.map((x) => x.content)).toContain(POISON);
  });

  it("a held interval protects only its own conversation's lines, even when another chat interleaves", async () => {
    // Alex's two lines pack into one chunk spanning a sequence that belongs
    // to Robin's chat. Robin's line extracts to nothing, so only the
    // quarantine guard could keep it from prune.
    const a1 = await line("sess-aaa", POISON);
    const robin = await line("sess-bbb", "NOFACT robin chat");
    const a2 = await line("sess-aaa", "Alex is at Acme.");
    expect(a1 < robin && robin < a2).toBe(true);
    const f = provider();
    for (let i = 0; i < 3; i++) await run(f.provider, {}, CONFIG_PAIRS);
    const held = await rows();
    expect(held[0]).toMatchObject({ start_sequence: a1, end_sequence: a2 });
    expect(held[0]?.quarantined_at).not.toBeNull();

    await pruneEvents(db, 0);
    const left = (await db.prepare(`SELECT sequence FROM session_events`).all()) as Array<{ sequence: number }>;
    const seqs = left.map((x) => Number(x.sequence));
    expect(seqs).toContain(a1);
    expect(seqs).toContain(a2);
    expect(seqs).not.toContain(robin);
  });

  it("--retry-quarantine reads the chunk once it works, and keeps it while it still fails", async () => {
    await line("sess-aaa", POISON);
    await line("sess-bbb", "Robin is allergic to shellfish.");
    const f = provider();
    for (let i = 0; i < 3; i++) await run(f.provider);

    const still = await run(f.provider, { retryQuarantine: true });
    expect(still.quarantine).toMatchObject({ retried: 1, cleared: 0, chunks: 1, retryRequested: true });
    expect((await rows())[0]?.quarantined_at).not.toBeNull();
    const stillText = formatConsolidate(still);
    expect(stillText).toContain("0 read");
    expect(stillText).toContain("1 still failing");
    expect(stillText).not.toContain(RETRY_QUARANTINE_COMMAND);

    f.state.poisonFails = false;
    const fixed = await run(f.provider, { retryQuarantine: true });
    expect(fixed.quarantine).toMatchObject({ retried: 1, cleared: 1, chunks: 0, lines: 0 });
    expect(await rows()).toHaveLength(0);
    expect((await sessionFactContents()).some((c) => c.startsWith("POISON"))).toBe(true);
  });

  it("--retry-quarantine on a store with nothing held says so and calls no model", async () => {
    await line("sess-aaa", "Alex prefers green tea.");
    const f = provider();
    await run(f.provider);
    const before = f.calls.length;
    const r = await run(f.provider, { retryQuarantine: true });
    expect(f.calls.length).toBe(before);
    expect(r.quarantine).toMatchObject({ retried: 0, chunks: 0, retryRequested: true });
    expect(formatConsolidate(r)).toContain("none held — nothing to retry");
  });

  it("reports on stats, the CLI summary and the MCP result, in lines", async () => {
    await line("sess-aaa", POISON);
    await line("sess-bbb", "Robin is allergic to shellfish.");
    const f = provider();
    let last;
    for (let i = 0; i < 3; i++) last = await run(f.provider);

    const stats = await getStats(db);
    expect(stats.extract.quarantined).toEqual({ chunks: 1, lines: 1 });
    const statsText = formatStats(stats);
    expect(statsText).toContain("    quarantined         1 chunk(s), 1 line(s) kept");
    expect(statsText).toContain(`    Re-read them:  ${RETRY_QUARANTINE_COMMAND}`);

    const text = formatConsolidate(last!);
    expect(text).toContain("1 chunk(s), 1 line(s) kept");
    expect(text).not.toMatch(/\bevents?\b/i);
    // The retry command is the after-run owner's line, printed above the card, once.
    expect(text).not.toContain(RETRY_QUARANTINE_COMMAND);
    const after = afterRunLines(last!, { steps: { ...ALL_STEPS }, extractLimit: undefined, choice: "run" }, STORE);
    expect(after.map((l) => l.text)).toContain(`Re-read quarantined chunks: ${RETRY_QUARANTINE_COMMAND}`);

    expect(mcpConsolidatePayload(last!).quarantine).toEqual({
      newly_quarantined: 1,
      retried: 0,
      cleared: 0,
      chunks: 1,
      lines: 1,
    });
  });

  it("nothing held: no stats key and a null MCP quarantine", async () => {
    await line("sess-aaa", "Alex prefers green tea.");
    const r = await run(provider().provider);
    expect((await getStats(db)).extract.quarantined).toBeUndefined();
    expect(r.quarantine).toBeUndefined();
    expect(mcpConsolidatePayload(r).quarantine).toBeNull();
  });
});
