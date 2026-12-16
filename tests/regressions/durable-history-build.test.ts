/**
 * Lines skipped by a history window (local-model PR 3): the build list.
 *
 * Each case was made to fail by breaking the code it names, then restored.
 * Synthetic stores, recording providers, no model calls. Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase, closeDatabase, pragmaWrite } = await import("../../src/db/connection.js");
const { applySchema, MIGRATIONS } = await import("../../src/db/schema.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { ConsolidateAbortError } = await import("../../src/intelligence/abort.js");
const { acquireLock, releaseLock } = await import("../../src/db/consolidation-lock.js");
const extractSkips = await import("../../src/db/extract-skips.js");
const { recordSkippedByChoice, skippedByChoice } = extractSkips;
const { setConversationExtractThrough, unexaminedEventCount } = await import("../../src/db/extract-watermarks.js");
const { quarantineCounts } = await import("../../src/db/extract-quarantine.js");
const { readExtractLastRun, writeExtractBacklog, BACKLOG_NOT_MEASURED } = await import("../../src/db/extract-health.js");
const { afterRunLines } = await import("../../src/cli/after-run.js");
const { initRunScope, offerInitBackfill } = await import("../../src/cli/init-backfill.js");
const { parseSinceInstant, SINCE_PROMPTS } = await import("../../src/cli/history-days.js");
const { formatPrune, formatPruneSkipped, formatStats } = await import("../../src/cli/query.js");
const { pruneSkippedEvents } = await import("../../src/db/prune.js");
const { getStats } = await import("../../src/db/stats.js");
const { buildBriefing } = await import("../../src/tools/resources.js");
const { loadSpendDashboard, rollSpendDays } = await import("../../src/cli/spend-dashboard.js");
const { probeStoreOnDisk } = await import("../../src/cli/doctor.js");
const guard = await import("../../src/db/store-guard.js");
const { count } = await import("../../src/cli/plural.js");
const { formatDayTime } = await import("../../src/when.js");
const { measureHistoricSelection } = await import("../../src/intelligence/historic-selection.js");

const DAY = 24 * 60 * 60 * 1000;
const OLD = (d: number) => new Date(Date.UTC(2020, 2, d)).toISOString();
const RECENT = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const sevenDays = () => new Date(Date.now() - 7 * DAY);
const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
const config = (batch = 1) =>
  ({ extraction: { enabled: true, batch_size: batch }, intelligence: { provider: "cli", api_key: null } }) as never;

let db: Db;
let scratch: string;
const prevProvider = process.env.FACTHOUSE_PROVIDER;

beforeEach(async () => {
  delete process.env.FACTHOUSE_PROVIDER;
  db = openDatabase(":memory:");
  await applySchema(db);
  scratch = mkdtempSync(path.join(tmpdir(), "fh-durable-build-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await closeDatabase(db).catch(() => undefined);
  vi.restoreAllMocks();
  if (prevProvider === undefined) delete process.env.FACTHOUSE_PROVIDER;
  else process.env.FACTHOUSE_PROVIDER = prevProvider;
  rmSync(scratch, { recursive: true, force: true });
});

type Seen = { sent: string[]; context: string[] };
function recordingExtract(seen: Seen, failOn?: string) {
  return {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    async extractFactsFromEvents(events: Array<{ content?: unknown }>, workingMemory: Array<{ content?: unknown }> = []) {
      for (const e of events) seen.sent.push(String(e.content));
      for (const e of workingMemory) seen.context.push(String(e.content));
      if (failOn && events.some((e) => String(e.content).includes(failOn))) {
        return { facts: [], degraded: true, degradedKind: "other" };
      }
      return { facts: events.map(() => ({ content: "The user prefers oat milk", domain_hint: "preferences" })), degraded: false };
    },
  };
}

async function line(conversation: string, content: string, at: string, target: Db = db) {
  return insertEvent(target, { client_session_id: conversation, event_type: "message", role: "user", content, occurred_at: at });
}

/** Every read that counts rows rejects once `on.fail` is set (a fault while the stop's partial is built). */
function failingReads(base: Db, on: { fail: boolean }): Db {
  return new Proxy(base, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (prop === "prepare") {
        return (sql: string) => {
          if (on.fail && /^\s*SELECT COUNT\(\*\)/i.test(sql)) throw new Error("injected read failure");
          return (value as (s: string) => unknown).call(target, sql);
        };
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

describe("(u) a stop whose partial cannot be built still carries the choice", () => {
  it("before the lock: still a stop, no partial, skippedByChoice set", async () => {
    for (let i = 1; i <= 3; i++) await line(`conv-alex-${i}`, `old ${i} from Alex at Acme`, OLD(i));
    const on = { fail: false };
    const stop = new AbortController();
    stop.abort();
    const err = await consolidate(failingReads(db, on), recordingExtract({ sent: [], context: [] }) as never, config(), null, EXTRACT_ONLY, {
      extractLimit: null,
      extractSince: sevenDays(),
      abort: stop.signal,
      onRecordingChoice: (recording: boolean) => {
        if (!recording) on.fail = true;
      },
    } as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConsolidateAbortError);
    expect((err as InstanceType<typeof ConsolidateAbortError>).partial).toBeUndefined();
    expect((err as InstanceType<typeof ConsolidateAbortError>).skippedByChoice?.lines).toBe(3);
  });

  it("with the lock held: still a stop, no partial, skippedByChoice set", async () => {
    for (let i = 1; i <= 3; i++) await line(`conv-alex-${i}`, `old ${i} from Alex at Acme`, OLD(i));
    await line("conv-alex-new", "new 4 from Alex at Acme", RECENT(DAY));
    const on = { fail: false };
    const stop = new AbortController();
    const provider = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents() {
        on.fail = true;
        stop.abort();
        return { facts: [], degraded: false, aborted: true };
      },
    };
    const err = await consolidate(failingReads(db, on), provider as never, config(), null, EXTRACT_ONLY, {
      extractLimit: null,
      extractSince: sevenDays(),
      abort: stop.signal,
    } as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConsolidateAbortError);
    expect((err as InstanceType<typeof ConsolidateAbortError>).partial).toBeUndefined();
    expect((err as InstanceType<typeof ConsolidateAbortError>).skippedByChoice?.lines).toBe(3);
  });

  it("init's fallback says what was skipped when the stop has no partial", async () => {
    const stop = new ConsolidateAbortError();
    stop.skippedByChoice = { lines: 3, before: new Date(Date.UTC(2026, 11, 8, 14, 32)).toISOString() };
    const writes: string[] = [];
    let i = 0;
    const answers = ["", "7d"];
    await offerInitBackfill(
      { isTTY: true, async question() { return answers[i++] ?? "n"; }, write: (t: string) => writes.push(t) } as never,
      "/tmp/store",
      {
        providerIsHeuristic: false,
        copy: async () => ({ events_inserted: 4 }),
        unextracted: async () => 4,
        selection: async () => ({ chosenCount: 1, truncatedChars: 10 }),
        consolidate: async () => {
          throw stop;
        },
      } as never,
    );
    expect(writes).toContain(`3 lines skipped by choice (said before ${formatDayTime(Date.parse(stop.skippedByChoice.before))}); kept in the store, not read.`);
  });
});

describe("(v) a tool result whose call was skipped", () => {
  it("never sends the skipped call, as a candidate or as context", async () => {
    await insertEvent(db, {
      client_session_id: "conv-alex",
      event_type: "tool_call",
      role: "assistant",
      content: JSON.stringify({ name: "Bash", input: { command: "echo acme-old-call" } }),
      occurred_at: OLD(1),
      metadata: { tool_use_id: "t1", tool_name: "Bash" },
    } as never);
    await insertEvent(db, {
      client_session_id: "conv-alex",
      event_type: "tool_result",
      role: "user",
      content: "acme result line from Alex",
      occurred_at: RECENT(DAY),
      metadata: { tool_use_id: "t1" },
    } as never);
    const seen: Seen = { sent: [], context: [] };
    await consolidate(
      db,
      recordingExtract(seen) as never,
      { extraction: { enabled: true, batch_size: 1, read: "excerpts" }, intelligence: { provider: "cli", api_key: null } } as never,
      null,
      EXTRACT_ONLY,
      { extractLimit: null, extractSince: sevenDays() } as never,
    );
    expect(seen.sent.some((c) => c.includes("acme result line"))).toBe(true);
    expect([...seen.sent, ...seen.context].some((c) => c.includes("acme-old-call"))).toBe(false);
  });
});

describe("(a) clear first: a line sent by a walk planned before a choice keeps no skip", () => {
  it("is linked as the fact's evidence and has no row", async () => {
    const old = await line("conv-alex", "old 1 from Alex at Acme", OLD(1));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let called!: () => void;
    const inCall = new Promise<void>((r) => (called = r));
    const provider = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
        called();
        await held;
        return { facts: events.map(() => ({ content: "old 1 from Alex at Acme", domain_hint: "preferences" })), degraded: false };
      },
    };
    const run = consolidate(db, provider as never, config(), null, EXTRACT_ONLY, { extractLimit: null } as never);
    await inCall;
    // Another run records a 7-day choice while the walk holds the line.
    expect((await recordSkippedByChoice(db, sevenDays(), "consolidate")).lines).toBe(1);
    release();
    await run;
    expect(await skippedByChoice(db)).toBeNull();
    const linked = (await db.prepare(`SELECT COUNT(*) AS n FROM session_fact_sources WHERE event_id = ?`).get(old.id)) as { n: number };
    expect(Number(linked.n)).toBeGreaterThan(0);
  });
});

describe("(a2) an extract commit is one transaction: a choice from another connection never splits it", () => {
  /**
   * Connection A commits extracted facts; connection B records a 7-day choice
   * the moment A's commit has cleared the skips. B gives up fast instead of
   * waiting out the busy timeout, and retries once A is done.
   */
  async function race(setup: (a: Db) => Promise<{ id: string }>, caller: Record<string, unknown>) {
    const dir = mkdtempSync(path.join(scratch, "race-"));
    const file = path.join(dir, "memory.db");
    const a = openDatabase(file);
    await applySchema(a);
    const b = openDatabase(file);
    await b.exec("PRAGMA busy_timeout = 100");
    try {
      const l = await setup(a);
      let fired = false;
      let bRefused = false;
      const recordB = async () => {
        try {
          await recordSkippedByChoice(b, sevenDays(), "consolidate");
        } catch {
          bRefused = true;
        }
      };
      const raceA = new Proxy(a, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver) as unknown;
          if (prop === "prepare") {
            return (sql: string) => {
              const st = (value as (q: string) => { run: (...p: unknown[]) => Promise<unknown> }).call(target, sql);
              if (fired || !/DELETE FROM extract_skips WHERE event_id IN/.test(sql)) return st;
              return new Proxy(st, {
                get(t, k, r) {
                  const v = Reflect.get(t, k, r) as unknown;
                  if (k !== "run") return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
                  return async (...params: unknown[]) => {
                    const out = await (v as (...x: unknown[]) => Promise<unknown>).apply(t, params);
                    fired = true;
                    await recordB();
                    return out;
                  };
                },
              });
            };
          }
          return typeof value === "function" ? (value as (...x: unknown[]) => unknown).bind(target) : value;
        },
      });
      const provider = {
        ...createHeuristicProvider(PERSONAL_VOCABULARY),
        async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
          return { facts: events.map((e) => ({ content: String(e.content), domain_hint: "preferences" })), degraded: false };
        },
      };
      await consolidate(raceA as Db, provider as never, config(10), null, EXTRACT_ONLY, caller as never);
      expect(fired, "precondition: B ran right after A's clear").toBe(true);
      if (bRefused) await recordB();
      expect(((await a.prepare(`SELECT COUNT(*) AS n FROM extract_skips WHERE event_id = ?`).get(l.id)) as { n: number }).n, "the sent line keeps no skip").toBe(0);
      expect(Number(((await a.prepare(`SELECT COUNT(*) AS n FROM session_fact_sources WHERE event_id = ?`).get(l.id)) as { n: number }).n), "the fact is linked to the line").toBeGreaterThan(0);
      await pruneSkippedEvents(a);
      expect(((await a.prepare(`SELECT COUNT(*) AS n FROM session_events WHERE id = ?`).get(l.id)) as { n: number }).n, "prune --skipped keeps the fact's source").toBe(1);
    } finally {
      await closeDatabase(b);
      await closeDatabase(a);
    }
  }

  it("the walk's commit: the choice waits, then finds the line read", async () => {
    await race((a) => line("conv-alex", "old 1 from Alex at Acme", OLD(1), a), { extractLimit: null });
  });

  it("the quarantine retry's commit: the choice waits, then finds the chunk read", async () => {
    await race(async (a) => {
      const l = await line("conv-alex", "old 1 from Alex at Acme", OLD(1), a);
      await a
        .prepare(
          `INSERT INTO extract_quarantine (kind, conversation_id, start_sequence, end_sequence, consecutive_runs, last_kind, first_failed_at, last_failed_at, quarantined_at)
           VALUES ('client', 'conv-alex', ?, ?, 2, 'other', 'x', 'x', 'x')`,
        )
        .run(l.sequence, l.sequence);
      await setConversationExtractThrough(a, { kind: "client", id: "conv-alex" }, l.sequence);
      return l;
    }, { retryQuarantine: true });
  });
});

describe("(a3) a commit loads each conversation once, however many facts it links", () => {
  it("five facts in one conversation: one load of its lines inside the commit", async () => {
    for (let i = 1; i <= 5; i++) await line("conv-alex", `new ${i} from Alex at Acme`, RECENT(DAY));
    let loads = 0;
    const counting = new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop === "prepare") {
          return (sql: string) => {
            // The backing loader's statement: the whole conversation, skips left out.
            if (/^SELECT \* FROM session_events WHERE client_session_id = \? AND NOT /.test(sql)) loads += 1;
            return (value as (q: string) => unknown).call(target, sql);
          };
        }
        return typeof value === "function" ? (value as (...x: unknown[]) => unknown).bind(target) : value;
      },
    });
    const provider = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
        return { facts: events.map((e) => ({ content: String(e.content), domain_hint: "preferences" })), degraded: false };
      },
    };
    await consolidate(counting as Db, provider as never, config(1), null, EXTRACT_ONLY, { extractLimit: null } as never);
    expect(((await db.prepare(`SELECT COUNT(*) AS n FROM session_facts`).get()) as { n: number }).n, "precondition: five facts").toBe(5);
    expect(loads).toBe(1);
  });
});

describe("(F4) prune --skipped while a walk is in flight", () => {
  it("refuses while the run holds the store; and a line deleted anyway is never named as a fact's source", async () => {
    const dir = mkdtempSync(path.join(scratch, "f4-"));
    const file = path.join(dir, "memory.db");
    const a = openDatabase(file);
    await applySchema(a);
    const b = openDatabase(file);
    try {
      const l = await line("conv-alex", "old 1 from Alex at Acme", OLD(1), a);
      const { SkippedPruneBusyError } = await import("../../src/db/prune.js");
      let refused: unknown = null;
      let deleted = 0;
      const provider = {
        ...createHeuristicProvider(PERSONAL_VOCABULARY),
        async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
          // While the model reads L: another process chooses 7 days and prunes.
          await recordSkippedByChoice(b, sevenDays(), "consolidate");
          refused = await pruneSkippedEvents(b).then(() => null, (e: unknown) => e);
          // Bypass the refusal (an older engine, or a hand delete): the line goes anyway.
          deleted = Number((await b.prepare(`DELETE FROM session_events WHERE id = ?`).run(l.id)).changes);
          return { facts: events.map((e) => ({ content: String(e.content), domain_hint: "preferences" })), degraded: false };
        },
      };
      await consolidate(a, provider as never, config(), null, EXTRACT_ONLY, { extractLimit: null } as never);
      expect(refused, "prune --skipped refuses while the lease is held").toBeInstanceOf(SkippedPruneBusyError);
      void deleted;
      expect(((await a.prepare(`SELECT COUNT(*) AS n FROM session_events WHERE id = ?`).get(l.id)) as { n: number }).n, "precondition: the line was deleted mid-walk").toBe(0);
      const dangling = (await a
        .prepare(`SELECT COUNT(*) AS n FROM session_fact_sources s WHERE NOT EXISTS (SELECT 1 FROM session_events e WHERE e.id = s.event_id)`)
        .get()) as { n: number };
      expect(Number(dangling.n), "no link points at a missing line").toBe(0);
      // The fact the model read is kept, without that source.
      expect(Number(((await a.prepare(`SELECT COUNT(*) AS n FROM session_facts`).get()) as { n: number }).n)).toBe(1);
    } finally {
      await closeDatabase(b);
      await closeDatabase(a);
    }
  });

  it.runIf(existsSync(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url))))(
    "the command line says why and stops, dry run and --apply alike",
    async () => {
      const store = path.join(scratch, "f4-cli");
      const env = { ...withoutStoreEnv(), HOME: scratch, USERPROFILE: scratch } as NodeJS.ProcessEnv;
      const cli = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
      expect(spawnSync(process.execPath, [cli, "init", store, "--yes"], { encoding: "utf-8", env }).status).toBe(0);
      const held = openDatabase(path.join(store, "memory.db"));
      try {
        expect(await acquireLock(held, "a-running-consolidate")).toBe(true);
        for (const args of [["prune", "--skipped"], ["prune", "--skipped", "--apply"]]) {
          const r = spawnSync(process.execPath, [cli, ...args, "--data", store], { encoding: "utf-8", env });
          expect(r.status, args.join(" ")).toBe(1);
          expect(r.stderr.trim().split(/\r?\n/).filter((x) => !/ExperimentalWarning|trace-warnings/.test(x))).toEqual([
            `A consolidate run is using ${store.replace(/\\/g, "/")} now, and it may already have read some of these lines. Run this again once it has finished.`,
          ]);
          expect(r.stdout).toBe("");
        }
      } finally {
        await releaseLock(held, "a-running-consolidate");
        await closeDatabase(held);
      }
    },
    60_000,
  );
});

describe("(b) recording re-checks each line inside its transaction", () => {
  it("a line a walk committed between the scan and the insert is not recorded", async () => {
    const l = await line("conv-alex", "old 1 from Alex at Acme", OLD(1));
    await line("conv-alex-2", "old 2 from Alex at Acme", OLD(2));
    let first = true;
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop === "transaction") {
          return async (fn: () => Promise<unknown>) =>
            (value as (f: () => Promise<unknown>) => Promise<unknown>).call(target, async () => {
              if (first) {
                first = false;
                // A walk commits the first line after the scan saw it waiting.
                await setConversationExtractThrough(target, { kind: "client", id: "conv-alex" }, l.sequence);
              }
              return fn();
            });
        }
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const r = await recordSkippedByChoice(racing as Db, sevenDays(), "consolidate");
    expect(r.lines).toBe(1);
    const rows = (await db.prepare(`SELECT event_id FROM extract_skips`).all()) as Array<{ event_id: string }>;
    expect(rows.map((x) => x.event_id)).not.toContain(l.id);
  });
});

describe("(c) every return carries the choice", () => {
  it("busy, budget-refused and finished runs; the stop before the lock prints Stopped, the statement and one command", async () => {
    for (let i = 1; i <= 2; i++) await line(`conv-alex-${i}`, `old ${i} from Alex at Acme`, OLD(i));
    await line("conv-alex-new", "new 3 from Alex at Acme", RECENT(DAY));
    expect(await acquireLock(db, "another")).toBe(true);
    const busy = await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(), null, EXTRACT_ONLY, {
      extractSince: sevenDays(),
    } as never);
    expect(busy.skipped).toBe(true);
    expect(busy.skippedByChoice?.lines).toBe(2);
    await releaseLock(db, "another");

    const finished = await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(), null, EXTRACT_ONLY, {
      extractSince: new Date(Date.now() - DAY / 2),
    } as never);
    expect(finished.skippedByChoice).toEqual({ lines: 1, before: expect.any(String) });

    await line("conv-alex-4", "old 4 from Alex at Acme", OLD(4));
    const stop = new AbortController();
    stop.abort();
    const err = (await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(), null, EXTRACT_ONLY, {
      extractLimit: 10,
      extractSince: sevenDays(),
      abort: stop.signal,
    } as never).catch((e: unknown) => e)) as InstanceType<typeof ConsolidateAbortError>;
    expect(err.partial?.skippedByChoice?.lines).toBe(1);
    const lines = afterRunLines(err.partial!, { steps: EXTRACT_ONLY, extractLimit: 10, choice: "run" }, "C:/dev/app/.facthouse");
    expect(lines[0]!.text).toBe("Stopped.");
    expect(lines.filter((l) => l.kind === "skipped")).toHaveLength(1);
    expect(lines.filter((l) => /consolidate/.test(l.text))).toHaveLength(0);
  });

  it("a budget-refused run carries it", async () => {
    await line("conv-alex", "old 1 from Alex at Acme", OLD(1));
    const { insertIntelligenceRun } = await import("../../src/db/intelligence-runs.js");
    await insertIntelligenceRun(db, {
      kind: "consolidate",
      usage: { calls: 1, elapsed_ms: 1, input_tokens: 50_000, output_tokens: 0, stages: { extract: { provider: "cli", model: "haiku", calls: 1, elapsed_ms: 1, input_tokens: 50_000, output_tokens: 0 } } } as never,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const refused = await consolidate(
      db,
      recordingExtract({ sent: [], context: [] }) as never,
      { extraction: { enabled: true, batch_size: 1 }, intelligence: { provider: "cli", api_key: null, token_budget: { cli: { week: "1K" } } } } as never,
      null,
      EXTRACT_ONLY,
      { extractSince: sevenDays() } as never,
    );
    expect(refused.skipped).toBe(true);
    expect(refused.skippedByChoice?.lines).toBe(1);
  });
});

describe("(d) the continue command after a stopped choice", () => {
  it("--since with --limit 10 keeps the remaining --limit; init's days choice continues with --all", async () => {
    await line("conv-alex-new", "new 1 from Alex at Acme", RECENT(DAY));
    await line("conv-alex-old", "old 2 from Alex at Acme", OLD(2));
    const stop = new AbortController();
    stop.abort();
    const err = (await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(), null, EXTRACT_ONLY, {
      extractLimit: 10,
      extractSince: sevenDays(),
      abort: stop.signal,
    } as never).catch((e: unknown) => e)) as InstanceType<typeof ConsolidateAbortError>;
    const since = afterRunLines(err.partial!, { steps: EXTRACT_ONLY, extractLimit: 10, choice: "run" }, "C:/dev/app/.facthouse");
    const cmd = since.find((l) => l.kind === "next")!.text;
    expect(cmd).toMatch(/consolidate --extract --limit 10 --data C:\/dev\/app\/\.facthouse$/);
    expect(cmd).not.toMatch(/--since/);

    const init = afterRunLines(err.partial!, initRunScope({ kind: "days", days: 7 }), "C:/dev/app/.facthouse");
    expect(init.find((l) => l.kind === "next")!.text).toMatch(/consolidate --all --data/);
  });
});

describe("(e) read_by names who read the lines", () => {
  const httpConfig = () =>
    ({
      extraction: { enabled: true, batch_size: 1 },
      intelligence: { provider: "http", api_key: null, http: { base_url: "http://localhost:11434/v1", model: "qwen2.5:7b" } },
    }) as never;
  function routed(stopPrimaryAfter: number) {
    let primaryCalls = 0;
    return {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      type: "http",
      async extractFactsFromEvents(events: unknown[], _wm: unknown, _s: unknown, _r: unknown, extras: { route?: string }) {
        if (extras?.route !== "fallback") {
          primaryCalls += 1;
          if (primaryCalls > stopPrimaryAfter) {
            return { facts: [], degraded: true, degradedKind: "unreachable", providerStop: true, degradedDetail: "host down" };
          }
        }
        return { facts: events.map(() => ({ content: "The user prefers oat milk", domain_hint: "preferences" })), degraded: false };
      },
    };
  }
  it("the CLI fallback alone", async () => {
    await line("conv-alex-1", "new 1 from Alex at Acme", RECENT(DAY));
    await consolidate(db, routed(0) as never, httpConfig(), null, EXTRACT_ONLY, { extractLimit: null } as never);
    expect((await readExtractLastRun(db))?.read_by).toBe("cli/haiku");
  });
  it("both: mixed", async () => {
    await line("conv-alex-1", "new 1 from Alex at Acme", RECENT(2 * DAY));
    await line("conv-alex-2", "new 2 from Alex at Acme", RECENT(DAY));
    await consolidate(db, routed(1) as never, httpConfig(), null, EXTRACT_ONLY, { extractLimit: null } as never);
    expect((await readExtractLastRun(db))?.read_by).toBe("mixed");
  });
  it("the extract model alone", async () => {
    await line("conv-alex-1", "new 1 from Alex at Acme", RECENT(DAY));
    await consolidate(db, routed(5) as never, httpConfig(), null, EXTRACT_ONLY, { extractLimit: null } as never);
    expect((await readExtractLastRun(db))?.read_by).toBe("http/qwen2.5:7b");
  });
});

describe("(f) consolidate --since refusals", () => {
  const now = new Date(2026, 11, 15, 12, 0);
  it("refuses before 1970, a year below 100, more than 36,500 days, no such date, today and the future", () => {
    expect(parseSinceInstant("1969-12-31", now)).toEqual({ ok: false, message: "--since 1969-12-31 is before 1970." });
    expect(parseSinceInstant("0099-06-01", now)).toEqual({ ok: false, message: "--since 0099-06-01 is before 1970." });
    expect(parseSinceInstant("40000d", now)).toEqual({ ok: false, message: "--since 40000d is more than 100 years; use a date such as 1990-01-01." });
    expect(parseSinceInstant("2026-02-30", now)).toEqual({ ok: false, message: "--since 2026-02-30 is no such date." });
    expect(parseSinceInstant("2026-12-15", now)).toEqual({ ok: false, message: SINCE_PROMPTS.notPast("2026-12-15") });
    expect(SINCE_PROMPTS.notPast("2026-12-15")).toBe(
      "--since 2026-12-15 is today or later: it would skip every line said before it. For recent lines only, use 1d.",
    );
    expect(parseSinceInstant("all", now)).toEqual({
      ok: false,
      message: '--since takes a number of days such as 30d or a past date such as 2026-11-01 (got "all").',
    });
  });
  it("accepts 30d as an instant and a past date as local midnight", () => {
    const d = parseSinceInstant("30d", now);
    expect(d.ok && d.since.getTime()).toBe(now.getTime() - 30 * DAY);
    const p = parseSinceInstant("2026-11-01", now);
    expect(p.ok && p.since.getTime()).toBe(new Date(2026, 10, 1).getTime());
    expect(parseSinceInstant("36500d", now).ok).toBe(true);
  });
});

describe("(g) migration 37", () => {
  it("takes a store from 36 to 37 with the table guarded, and stops a writer at 36", async () => {
    const dir = mkdtempSync(path.join(scratch, "m37-"));
    const file = path.join(dir, "memory.db");
    const old = openDatabase(file);
    for (const step of MIGRATIONS) {
      if (step.to > 36) break;
      if (step.foreignKeysOff) await pragmaWrite(old, "foreign_keys = OFF");
      await old.transaction(() => step.apply(old, 0));
      if (step.foreignKeysOff) await pragmaWrite(old, "foreign_keys = ON");
      await pragmaWrite(old, `user_version = ${step.to}`);
    }
    await applySchema(old);
    expect((await old.prepare("PRAGMA user_version").get()) as { user_version: number }).toEqual({ user_version: 37 });
    expect(await guard.unguardedTables(old)).toEqual([]);
    expect(await guard.guardedTables(old)).toContain("extract_skips");
    expect((await guard.readStoreMeta(old)).minWrite).toBe(37);
    await closeDatabase(old);
    const older = new DatabaseSync(file);
    older.function(guard.STORE_GUARD_FUNCTION, () => 36);
    try {
      expect(() =>
        older.exec(`INSERT INTO extract_skips (event_id, before, chosen_at, origin) VALUES ('x', 'b', 'c', 'init')`),
      ).toThrow(guard.STORE_GUARD_MESSAGE);
    } finally {
      older.close();
    }
  });

  it("doctor reads a format-36 store with its own rules: no skip fields", async () => {
    const dir = mkdtempSync(path.join(scratch, "d36-"));
    const file = path.join(dir, "memory.db");
    const old = openDatabase(file);
    await applySchema(old);
    await line("conv-alex", "new 1 from Alex at Acme", RECENT(DAY), old);
    await old.exec("DROP TABLE extract_skips");
    await pragmaWrite(old, "user_version = 36");
    await old.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    await closeDatabase(old);
    const probe = probeStoreOnDisk(dir, {});
    expect(probe.schema).toBe(36);
    expect(probe.extract).toEqual({ waiting: 1 });
  });
});

describe("(i) prune and lines skipped by choice", () => {
  it("plain prune states what it keeps; its empty branch names the one way to see them", () => {
    const kept = { events: 2, bytes: 2 * 1048576 };
    const removable = formatPrune({ events: 3, bytes: 0 }, false, 50, false, "C:/dev/app/.facthouse", kept);
    expect(removable).toContain("  2 lines skipped by choice are kept (2.0 MB).\n");
    expect(removable).not.toMatch(/prune --skipped/);
    const empty = formatPrune({ events: 0, bytes: 0 }, false, 50, false, "C:/dev/app/.facthouse", { events: 1, bytes: 0 });
    expect(empty).toContain(
      "  1 line skipped by choice is kept (0.0 MB). To see them: facthouse prune --skipped --data C:/dev/app/.facthouse",
    );
  });
  it("prune --skipped: dry run, applied and none", () => {
    const dry = formatPruneSkipped({ events: 2, bytes: 1048576 }, false, "C:/dev/app/.facthouse");
    expect(dry).toContain("Prune lines skipped by choice (dry run)");
    expect(dry).toContain("  Removable  2 lines (1.0 MB of content)");
    expect(dry).toContain("  To delete them: facthouse prune --skipped --apply --data C:/dev/app/.facthouse");
    const applied = formatPruneSkipped({ events: 1, bytes: 0 }, true, "C:/dev/app/.facthouse");
    expect(applied).toContain("  Removed  1 line (0.0 MB of content)");
    expect(applied).not.toMatch(/facthouse /);
    expect(formatPruneSkipped({ events: 0, bytes: 0 }, false, "C:/dev/app/.facthouse")).toContain("  No lines are skipped by choice.");
  });
  it("--apply removes the rows with the lines", async () => {
    await line("conv-alex", "old 1 from Alex at Acme", OLD(1));
    await recordSkippedByChoice(db, sevenDays(), "init");
    expect((await pruneSkippedEvents(db)).events).toBe(1);
    expect(((await db.prepare(`SELECT COUNT(*) AS n FROM extract_skips`).get()) as { n: number }).n).toBe(0);
  });
});

describe("(j) the spend dashboard counts set-aside and skipped lines as their own", () => {
  it("per day and after the roll-up to weeks and months, the four add up to logged", async () => {
    const dir = mkdtempSync(path.join(scratch, "dash-"));
    const file = openDatabase(path.join(dir, "memory.db"));
    await applySchema(file);
    const created = (iso: string) => async (id: string) =>
      file.prepare(`UPDATE session_events SET created_at = ? WHERE id = ?`).run(iso, id);
    const today = new Date();
    const dayIso = (n: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - n, 12)).toISOString();
    // Day 3: only lines skipped by choice. Day 1: read, waiting, set aside.
    for (let i = 1; i <= 2; i++) {
      const e = await line(`conv-alex-old-${i}`, `old ${i} from Alex at Acme`, OLD(i), file);
      await created(dayIso(3))(e.id);
    }
    await recordSkippedByChoice(file, sevenDays(), "init");
    const read = await line("conv-alex-read", "read from Alex at Acme", RECENT(DAY), file);
    await created(dayIso(1))(read.id);
    await setConversationExtractThrough(file, { kind: "client", id: "conv-alex-read" }, read.sequence);
    const waiting = await line("conv-alex-wait", "waiting from Alex at Acme", RECENT(DAY), file);
    await created(dayIso(1))(waiting.id);
    const parked = await line("conv-alex-q", "parked from Alex at Acme", RECENT(DAY), file);
    await created(dayIso(1))(parked.id);
    await file
      .prepare(
        `INSERT INTO extract_quarantine (kind, conversation_id, start_sequence, end_sequence, consecutive_runs, last_kind, first_failed_at, last_failed_at, quarantined_at)
         VALUES ('client', 'conv-alex-q', ?, ?, 2, 'other', 'x', 'x', 'x')`,
      )
      .run(parked.sequence, parked.sequence);
    await setConversationExtractThrough(file, { kind: "client", id: "conv-alex-q" }, parked.sequence);
    const dash = await loadSpendDashboard(file);
    await closeDatabase(file);
    for (const d of dash.days) expect(d.examined + d.unread + d.setAside + d.skipped, d.day).toBe(d.logged);
    const skippedOnly = dash.days.find((d) => d.skipped === 2)!;
    expect(skippedOnly).toMatchObject({ logged: 2, examined: 0, unread: 0, setAside: 0 });
    const mixed = dash.days.find((d) => d.setAside === 1)!;
    expect(mixed).toMatchObject({ logged: 3, examined: 1, unread: 1, skipped: 0 });
    for (const grain of ["week", "month"] as const) {
      const rolled = rollSpendDays(dash.days, grain);
      for (const r of rolled) expect(r.examined + r.unread + r.setAside + r.skipped).toBe(r.logged);
      expect(rolled.reduce((n, r) => n + r.skipped, 0)).toBe(2);
      expect(rolled.reduce((n, r) => n + r.setAside, 0)).toBe(1);
    }
  });
  it("a day with only set-aside or skipped lines draws the zero line", () => {
    const html = readFileSync(fileURLToPath(new URL("../../src/cli/stats-html.ts", import.meta.url)), "utf-8");
    expect(html).toContain("if (d.examined + d.unread === 0) svg +=");
  });
});

/** A measured backlog whose oldest waiting line was said 21 days ago (written by a finished run). */
async function oldBacklog(): Promise<void> {
  await line("conv-alex", "line 1 from Alex at Acme", RECENT(25 * DAY));
  await line("conv-alex", "line 2 from Alex at Acme", RECENT(21 * DAY));
  await line("conv-alex", "line 3 from Alex at Acme", RECENT(DAY));
  await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(), null, EXTRACT_ONLY, { extractLimit: 1 } as never);
}

describe("(j3, p) the briefing's backlog line", () => {
  it("is the one next step: the empty-store part keeps its counts and drops its own", async () => {
    await oldBacklog();
    const text = await buildBriefing(db, undefined, { extractModel: "cli/haiku", extractProvider: "cli" });
    expect(text).toMatch(/2 lines were waiting to be turned into knowledge as of .*; the oldest waiting line was said on /);
    expect(text).toContain("Reading them is billed; the user can choose to skip old history. Tell the user, so they can decide.");
    expect(text).toContain("2 copied lines are waiting to be extracted.");
    expect(text).not.toMatch(/Call the `consolidate` tool/);
  });
  it("is not shown when the cache names a backlog but nothing waits now", async () => {
    await oldBacklog();
    const max = ((await db.prepare(`SELECT MAX(sequence) AS m FROM session_events`).get()) as { m: number }).m;
    await setConversationExtractThrough(db, { kind: "client", id: "conv-alex" }, max);
    expect(await unexaminedEventCount(db)).toBe(0);
    expect(await buildBriefing(db)).not.toMatch(/oldest waiting line was said on/);
  });
});

describe("(l) the get_stats description", () => {
  it("states the backlog fields, both nulls and every estimate null branch", async () => {
    const { registerReadTools } = await import("../../src/tools/read-tools.js");
    const descriptions = new Map<string, string>();
    const fake = {
      tool: (name: string, description: string) => descriptions.set(name, description),
      registerTool: (name: string, def: { description?: string }) => descriptions.set(name, def.description ?? ""),
    };
    registerReadTools(fake as never, db);
    const text = descriptions.get("get_stats")!;
    expect(text).toContain(
      "`extract.unextracted_events` is how many transcript lines are waiting for extract; lines the user chose to skip are not counted. ",
    );
    expect(text).toContain(
      "`estimate_hours` is the time to read the waiting lines at the last run's pace, and is null when no extract run that called the model is recorded, when the last one was recorded by an older version, read no lines or took no measurable time, or when it read with a different model from the one extract uses now. ",
    );
    expect(text).toContain(
      "`extract.skipped_by_choice` (lines, before) is present only when the user chose to skip older history: those lines are kept in the store but not read. ",
    );
    expect(text).toContain("`extract.quarantined` (chunks, lines) is present only when extract has set chunks aside");
    expect(text).not.toMatch(/re-reading them is their choice/);
  });

  it("the consolidate tool says waiting and set aside, and names no command-line choice", async () => {
    const { createFactManager } = await import("../../src/tools/fact-manager.js");
    const { createSessionManager } = await import("../../src/tools/session-manager.js");
    const texts: string[] = [];
    const fake = {
      tool: (name: string, description: string, schema?: Record<string, { description?: string }>) => {
        if (name === "consolidate") {
          texts.push(description);
          for (const v of Object.values(schema ?? {})) if (v?.description) texts.push(v.description);
        }
      },
      registerTool: () => undefined,
      registerResource: () => undefined,
    };
    createFactManager(db, createSessionManager(db) as never, { intelligence: createHeuristicProvider(PERSONAL_VOCABULARY) } as never).registerTools(fake as never);
    const all = texts.join("\n");
    expect(all).toContain("of the oldest waiting lines per call");
    expect(all).toContain("Extract at most this many of the oldest waiting lines");
    expect(all).toContain("quarantine is present when extract has set chunks aside");
    expect(all).not.toMatch(/unexamined lines|their choice on the command line|chunks it skipped/);
  });
});

describe("(n) the backlog before anything measured it", () => {
  it("stats says so in one phrase", async () => {
    await line("conv-alex", "new 1 from Alex at Acme", RECENT(DAY));
    const text = formatStats(await getStats(db), "C:/dev/app/.facthouse");
    expect(text).toContain(`backlog             1 line waiting; ${BACKLOG_NOT_MEASURED}`);
    expect(BACKLOG_NOT_MEASURED).toBe(
      "oldest not measured yet (measured when an extract run finishes or a history window is chosen)",
    );
    expect(text).toContain("estimate            no estimate yet");
  });
  it("and names the date once measured", async () => {
    await line("conv-alex", "new 1 from Alex at Acme", RECENT(DAY));
    await writeExtractBacklog(db, { oldest_waiting_at: RECENT(DAY), oldest_waiting_id: "x", waiting_at_scan: 1, at: new Date().toISOString() });
    expect(formatStats(await getStats(db), "C:/dev/app/.facthouse")).toMatch(
      /backlog {13}1 line waiting · oldest waiting line said on \d{1,2} \w{3} \d{4} \(as of \d{1,2} \w{3} \d{4}, \d{2}:\d{2}\)/,
    );
  });
});

describe("(o) a retry of a set-aside chunk with no line left to read", () => {
  it("is counted neither retried nor cleared", async () => {
    const a = await line("conv-alex-a", "new a1 fail-me at Acme", RECENT(DAY));
    await db
      .prepare(
        `INSERT INTO extract_quarantine (kind, conversation_id, start_sequence, end_sequence, consecutive_runs, last_kind, first_failed_at, last_failed_at, quarantined_at)
         VALUES ('client', 'conv-alex-a', ?, ?, 2, 'other', 'x', 'x', 'x')`,
      )
      .run(a.sequence, a.sequence);
    await setConversationExtractThrough(db, { kind: "client", id: "conv-alex-a" }, a.sequence);
    // A row written directly: the line is skipped, its chunk still listed.
    await db.prepare(`INSERT INTO extract_skips (event_id, before, chosen_at, origin) VALUES (?, 'b', 'c', 'consolidate')`).run(a.id);
    const r = await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(), null, EXTRACT_ONLY, {
      retryQuarantine: true,
    } as never);
    expect(r.quarantine).toMatchObject({ retried: 0, cleared: 0 });
    expect(((await db.prepare(`SELECT COUNT(*) AS n FROM extract_quarantine`).get()) as { n: number }).n).toBe(0);
    expect(await quarantineCounts(db)).toEqual({ chunks: 0, lines: 0 });
  });
});

describe("(o2) a choice drops a set-aside chunk with no line left to read", () => {
  async function parked(conv: string, lines: Array<[string, string]>) {
    const ids = [];
    for (const [c, at] of lines) ids.push(await line(conv, c, at));
    await db
      .prepare(
        `INSERT INTO extract_quarantine (kind, conversation_id, start_sequence, end_sequence, consecutive_runs, last_kind, first_failed_at, last_failed_at, quarantined_at)
         VALUES ('client', ?, ?, ?, 2, 'other', 'x', 'x', 'x')`,
      )
      .run(conv, ids[0]!.sequence, ids.at(-1)!.sequence);
    await setConversationExtractThrough(db, { kind: "client", id: conv }, ids.at(-1)!.sequence);
  }
  it("deletes a wholly skipped chunk's row and keeps a partly skipped one", async () => {
    await parked("conv-alex-all", [["old 1 from Alex at Acme", OLD(1)], ["old 2 from Alex at Acme", OLD(2)]]);
    await parked("conv-alex-part", [["old 3 from Alex at Acme", OLD(3)], ["new 4 from Alex at Acme", RECENT(DAY)]]);
    await recordSkippedByChoice(db, sevenDays(), "consolidate");
    const rows = (await db.prepare(`SELECT conversation_id FROM extract_quarantine ORDER BY conversation_id`).all()) as Array<{ conversation_id: string }>;
    expect(rows.map((r) => r.conversation_id)).toEqual(["conv-alex-part"]);
    expect(await quarantineCounts(db)).toEqual({ chunks: 1, lines: 1 });
  });
});

describe("init's 7d answer on a scripted terminal", () => {
  /** The init offer wired as run.ts wires it (origin `init`), over the in-memory store. */
  function initDeps(provider: unknown, seen: { stop?: AbortController }) {
    return {
      providerIsHeuristic: false,
      abort: seen.stop?.signal,
      copy: async () => ({ events_inserted: 5 }),
      unextracted: () => unexaminedEventCount(db),
      selection: (_dir: string, sel: never) => measureHistoricSelection(db, sel),
      consolidate: (_dir: string, opts: { extractLimit: number | null; extractSince?: Date; progressTotal?: number; abort?: AbortSignal }) =>
        consolidate(db, provider as never, config(10), null, { copy: false, extract: true, integrate: true }, {
          extractLimit: opts.extractLimit,
          extractSince: opts.extractSince,
          skipOrigin: "init",
          progressTotal: opts.progressTotal,
          abort: opts.abort,
        } as never),
    };
  }
  async function seedInit() {
    for (let i = 1; i <= 3; i++) await line(`conv-alex-old-${i}`, `old ${i} from Alex at Acme`, OLD(i));
    await line("conv-alex-new-1", "new 4 from Alex at Acme", RECENT(DAY));
    await line("conv-alex-new-2", "new 5 from Alex at Acme", RECENT(2 * DAY));
  }
  const io = (answers: string[], writes: string[]) => ({
    isTTY: true,
    async question(prompt: string) {
      if (answers.length === 0) throw new Error(`unexpected question: ${prompt}`);
      return answers.shift()!;
    },
    write: (t: string) => writes.push(t),
  });

  it("copy Y, then 7d: the old lines are recorded as init's choice and no later run reads them", async () => {
    await seedInit();
    const writes: string[] = [];
    const seen: Seen = { sent: [], context: [] };
    await offerInitBackfill(io(["", "7d"], writes) as never, "C:/dev/app/.facthouse", initDeps(recordingExtract(seen), {}) as never);
    expect(writes.some((w) => /^3 lines skipped by choice \(said before .*\); kept in the store, not read\.$/.test(w)), writes.join("\n")).toBe(true);
    expect(writes.filter((w) => /consolidate/.test(w)), writes.join("\n")).toEqual([]);
    expect(seen.sent.filter((c) => c.startsWith("old"))).toEqual([]);
    const origins = (await db.prepare(`SELECT DISTINCT origin FROM extract_skips`).all()) as Array<{ origin: string }>;
    expect(origins).toEqual([{ origin: "init" }]);
    const later: Seen = { sent: [], context: [] };
    await line("conv-alex-new-3", "new 6 from Alex at Acme", RECENT(60_000));
    await consolidate(db, recordingExtract(later) as never, config(10), null, EXTRACT_ONLY, { extractLimit: null } as never);
    expect(later.sent).toEqual(["new 6 from Alex at Acme"]);
  });

  it("copy Y, then 7d, then Ctrl+C in the first call: Stopped, the statement, Continue with --all, which reads nothing older", async () => {
    await seedInit();
    const writes: string[] = [];
    const stop = new AbortController();
    const provider = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents() {
        stop.abort();
        return { facts: [], degraded: false, aborted: true };
      },
    };
    const r = await offerInitBackfill(io(["", "7d"], writes) as never, "C:/dev/app/.facthouse", initDeps(provider, { stop }) as never);
    expect(r.aborted).toBe(true);
    const text = writes.join("\n");
    expect(text).toMatch(/^Stopped\./m);
    expect(text).toMatch(/^3 lines skipped by choice/m);
    expect(text).toMatch(/^Continue: facthouse consolidate --all --data C:\/dev\/app\/\.facthouse$/m);
    const resumed: Seen = { sent: [], context: [] };
    await consolidate(db, recordingExtract(resumed) as never, config(10), null, EXTRACT_ONLY, { extractLimit: null } as never);
    expect(resumed.sent.length).toBeGreaterThan(0);
    expect(resumed.sent.filter((c) => c.startsWith("old"))).toEqual([]);
  });
});

describe("(q) plurals", () => {
  it("one line, many lines, en-GB grouping, in the after-run statement too", () => {
    expect(count(1, "line")).toBe("1 line");
    expect(count(0, "line")).toBe("0 lines");
    expect(count(1, "line was", "lines were")).toBe("1 line was");
    const lines = afterRunLines(
      { skipped: false, eventsRemaining: 0, skippedByChoice: { lines: 1, before: new Date().toISOString() } } as never,
      { steps: EXTRACT_ONLY, extractLimit: undefined, choice: "run" },
      "C:/dev/app/.facthouse",
    );
    expect(lines.find((l) => l.kind === "skipped")!.text).toMatch(/^1 line skipped by choice \(said before /);
  });
});

const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));

describe("(s, t) public text", () => {
  it.runIf(existsSync(CLI))("usage names --since and prune --skipped, and says set aside for quarantine", () => {
    const env = { ...withoutStoreEnv(), HOME: scratch, USERPROFILE: scratch } as NodeJS.ProcessEnv;
    const out = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf-8", env }).stdout;
    expect(out).toContain("                  --retry-quarantine  re-read chunks set aside after failing twice");
    expect(out).toContain("                  --since <Nd|YYYY-MM-DD>  skip older lines not yet read (kept)");
    expect(out).toContain(
      "  prune           Reclaim raw lines nothing can reach (dry run by default;\n" +
        "                  keeps lines skipped by choice; --skipped shows them,\n" +
        "                  --skipped --apply deletes them)",
    );
  });
  it("README says skipped lines are kept, how to see and delete them, and set aside for quarantine", () => {
    const readme = readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf-8");
    expect(readme).toContain(
      "`7d` / `30d` keep only recent history: older lines are skipped — kept in the store, not read; `facthouse prune --skipped` shows them and `facthouse prune --skipped --apply` deletes them.",
    );
    expect(readme).toContain("`facthouse consolidate --since 30d` makes the same choice later");
    expect(readme).toContain("facthouse consolidate --since 30d    # skip older lines not yet read (said over 30 days ago)");
    expect(readme).toContain(
      "Lines skipped by choice (`7d`, `30d`, `--since`) are never pruned by plain `prune` or by the disk cap; `prune --skipped` deletes them on request.",
    );
    expect(readme).toContain("is set aside so its conversation carries on");
    expect(readme).not.toMatch(/skipped for good/);
  });
});
