/**
 * Lines skipped by choice (local-model PR 3, design v2): no read path sends
 * them to the model unless the person asks, and the person has an exit.
 *
 * - F1: the quarantine retry loads a chunk's whole range, so a skipped line
 *   inside it is sent.
 * - F2: the evidence window before a chunk is loaded below the mark, so
 *   skipped lines reach the prompt as working memory.
 * - (5) `consolidate --since` refuses impossible, future and today's dates
 *   and accepts a past date.
 * - A: recording the choice is one step a stop cannot cut short; a run
 *   stopped at once still records every older line, so continuing with
 *   `--all` reads nothing older.
 * - prune never counts a skipped line as unreachable, even when no mark has
 *   passed it; `prune --skipped` is the explicit, model-free way to delete
 *   them (the exit for a store at its disk budget).
 *
 * Synthetic stores, recording providers, no model calls. Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { bindTokenBudget } = await import("../../src/intelligence/token-budget.js");
const { quarantineCounts } = await import("../../src/db/extract-quarantine.js");
const { ConsolidateAbortError } = await import("../../src/intelligence/abort.js");
const { prunableEvents, pruneEvents } = await import("../../src/db/prune.js");
const { getStats } = await import("../../src/db/stats.js");
const { buildBriefing } = await import("../../src/tools/resources.js");
const { probeStoreOnDisk } = await import("../../src/cli/doctor.js");

const DAY = 24 * 60 * 60 * 1000;
const OLD = (d: number) => new Date(Date.UTC(2020, 2, d)).toISOString();
const RECENT = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

let db: Db;
let scratch: string;
const prevProvider = process.env.FACTHOUSE_PROVIDER;

beforeEach(async () => {
  delete process.env.FACTHOUSE_PROVIDER;
  db = openDatabase(":memory:");
  await applySchema(db);
  scratch = mkdtempSync(path.join(tmpdir(), "fh-skip-read-"));
});

afterEach(async () => {
  await closeDatabase(db).catch(() => undefined);
  bindTokenBudget(db, null);
  vi.restoreAllMocks();
  if (prevProvider === undefined) delete process.env.FACTHOUSE_PROVIDER;
  else process.env.FACTHOUSE_PROVIDER = prevProvider;
  rmSync(scratch, { recursive: true, force: true });
});

type Seen = { sent: string[]; context: string[] };

/**
 * Records every line sent as a candidate and every line given as working
 * memory. A chunk containing `failOn` degrades (the provider answered, the
 * chunk did not read).
 */
function recordingExtract(seen: Seen, failOn?: string) {
  return {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    async extractFactsFromEvents(events: Array<{ content?: unknown }>, workingMemory: Array<{ content?: unknown }> = []) {
      for (const e of events) seen.sent.push(String(e.content));
      for (const e of workingMemory) seen.context.push(String(e.content));
      if (failOn && events.some((e) => String(e.content).includes(failOn))) {
        return { facts: [], degraded: true, degradedKind: "other" };
      }
      return {
        facts: events.map(() => ({ content: "The user prefers oat milk", domain_hint: "preferences" })),
        degraded: false,
      };
    },
  };
}

const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
const config = (batch = 1) =>
  ({
    extraction: { enabled: true, batch_size: batch },
    intelligence: { provider: "cli", api_key: null },
  }) as never;
const sevenDays = () => new Date(Date.now() - 7 * DAY);

async function line(conversation: string, content: string, at: string): Promise<void> {
  await insertEvent(db, { client_session_id: conversation, event_type: "message", role: "user", content, occurred_at: at });
}

const old = (s: string[]) => s.filter((c) => c.startsWith("old"));

describe("F1 the quarantine retry never sends a line skipped by choice", () => {
  it("a skipped line inside a quarantined chunk's range is not re-read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // conv-alex-a: recent, 2020, recent — one chunk of its two recent lines spans the old one.
    await line("conv-alex-a", "new a1 fail-me at Acme", RECENT(2 * DAY));
    await line("conv-alex-a", "old a2 from Alex at Acme", OLD(1));
    await line("conv-alex-a", "new a3 from Alex at Acme", RECENT(DAY));
    const seen: Seen = { sent: [], context: [] };
    // The person's 7-day choice, on a run whose first chunk fails; conv-alex-b gives a clean call.
    let n = 0;
    const cleanLine = async () => line(`conv-alex-b${++n}`, `new b${n} from Alex at Acme`, RECENT(60_000));
    await cleanLine();
    await consolidate(db, recordingExtract(seen, "fail-me") as never, config(10), null, EXTRACT_ONLY, {
      extractLimit: null,
      extractSince: sevenDays(),
    } as never);
    for (let run = 0; run < 4 && (await quarantineCounts(db)).chunks === 0; run++) {
      await cleanLine();
      await consolidate(db, recordingExtract({ sent: [], context: [] }, "fail-me") as never, config(10), null, EXTRACT_ONLY, {} as never);
    }
    // Precondition: the failing chunk is quarantined.
    expect((await quarantineCounts(db)).chunks).toBeGreaterThan(0);

    const retry: Seen = { sent: [], context: [] };
    await consolidate(db, recordingExtract(retry) as never, config(10), null, EXTRACT_ONLY, {
      retryQuarantine: true,
    } as never);
    expect(retry.sent.some((c) => c.startsWith("new a1")), "the retry re-read the chunk").toBe(true);
    expect(old(retry.sent), "skipped by choice, sent by the retry").toEqual([]);
    expect(old(retry.context), "skipped by choice, given as working memory").toEqual([]);
  });
});

describe("3a a 7-day choice made after a chunk was set aside also skips its old lines", () => {
  it("quarantine first, then the choice: the automatic re-read of parked chunks sends no older line", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await line("conv-alex-a", "new a1 fail-me at Acme", RECENT(2 * DAY));
    await line("conv-alex-a", "old a2 from Alex at Acme", OLD(1));
    await line("conv-alex-a", "new a3 from Alex at Acme", RECENT(DAY));
    let n = 0;
    const cleanLine = async () => line(`conv-alex-b${++n}`, `new b${n} from Alex at Acme`, RECENT(60_000));
    // No choice yet: the chunk holding the old line fails until it is set aside.
    for (let run = 0; run < 5 && (await quarantineCounts(db)).chunks === 0; run++) {
      await cleanLine();
      await consolidate(db, recordingExtract({ sent: [], context: [] }, "fail-me") as never, config(10), null, EXTRACT_ONLY, {} as never);
    }
    // Precondition: set aside before the person chose.
    expect((await quarantineCounts(db)).chunks).toBeGreaterThan(0);

    // The person's 7-day choice (a run that only records it: nothing new to read).
    await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(10), null, EXTRACT_ONLY, {
      extractLimit: null,
      extractSince: sevenDays(),
    } as never);

    // An automatic run on a local model re-reads parked chunks once (autoRetryParked).
    const seen: Seen = { sent: [], context: [] };
    await consolidate(
      db,
      { ...recordingExtract(seen), type: "http" } as never,
      { extraction: { enabled: true, batch_size: 10 }, intelligence: { provider: "http", api_key: null, http: { base_url: "http://localhost:11434/v1", model: "qwen2.5:7b" } } } as never,
      null,
      EXTRACT_ONLY,
      {} as never,
    );
    expect(seen.sent.some((c) => c.startsWith("new a1")), "the parked chunk was re-read").toBe(true);
    expect(old(seen.sent), "skipped by choice, sent by the re-read").toEqual([]);
    expect(old(seen.context), "skipped by choice, given as working memory").toEqual([]);
  });
});

describe("4a-F1 a set-aside chunk and lines skipped by choice", () => {
  /** Fail the chunk holding `fail-me` until it is set aside (a clean conversation each run). */
  async function quarantineIt(target: Db): Promise<void> {
    let n = 0;
    for (let run = 0; run < 5 && (await quarantineCounts(target)).chunks === 0; run++) {
      n += 1;
      await insertEvent(target, { client_session_id: `conv-alex-b${n}`, event_type: "message", role: "user", content: `new b${n} from Alex at Acme`, occurred_at: RECENT(60_000) });
      await consolidate(target, recordingExtract({ sent: [], context: [] }, "fail-me") as never, config(10), null, EXTRACT_ONLY, {} as never);
    }
    expect((await quarantineCounts(target)).chunks, "precondition: set aside").toBeGreaterThan(0);
  }

  it("set aside first, then a choice skipping every line of it: the chunk is no longer set aside", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await line("conv-alex-a", "old a1 fail-me at Acme", OLD(1));
    await line("conv-alex-a", "old a2 from Alex at Acme", OLD(2));
    await quarantineIt(db);
    await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(10), null, EXTRACT_ONLY, {
      extractLimit: null,
      extractSince: sevenDays(),
    } as never);
    expect((await quarantineCounts(db)).chunks, "a chunk with no line left to read").toBe(0);
    expect((await getStats(db)).extract).not.toHaveProperty("quarantined");
  });

  it("a choice first, then a chunk set aside around a skipped line: only its readable lines count, in stats and doctor", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = path.join(scratch, "q-store");
    mkdirSync(dir, { recursive: true });
    const file = openDatabase(path.join(dir, "memory.db"));
    await applySchema(file);
    await insertEvent(file, { client_session_id: "conv-alex-a", event_type: "message", role: "user", content: "new a1 fail-me at Acme", occurred_at: RECENT(2 * DAY) });
    await insertEvent(file, { client_session_id: "conv-alex-a", event_type: "message", role: "user", content: "old a2 from Alex at Acme", occurred_at: OLD(1) });
    await insertEvent(file, { client_session_id: "conv-alex-a", event_type: "message", role: "user", content: "new a3 fail-me at Acme", occurred_at: RECENT(DAY) });
    await consolidate(file, recordingExtract({ sent: [], context: [] }, "fail-me") as never, config(10), null, EXTRACT_ONLY, {
      extractLimit: null,
      extractSince: sevenDays(),
    } as never);
    let statsLines: number | undefined;
    try {
      await quarantineIt(file);
      statsLines = (await getStats(file)).extract.quarantined?.lines;
      await file.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      await closeDatabase(file);
    }
    expect(statsLines, "stats: the two readable lines").toBe(2);
    const probe = probeStoreOnDisk(dir, {});
    expect((probe.extract as { quarantined?: { lines: number } } | undefined)?.quarantined?.lines, "doctor: the same two").toBe(2);
  });
});

describe("4b-F1 the empty-store briefing after a history choice", () => {
  it("says the lines were skipped by the person's choice, not examined", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await line("conv-alex", "old 1 from Alex at Acme", OLD(1));
    await line("conv-alex", "old 2 from Alex at Acme", OLD(2));
    await line("conv-alex", "old 3 from Alex at Acme", OLD(3));
    await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(), null, EXTRACT_ONLY, {
      extractLimit: null,
      extractSince: sevenDays(),
    } as never);
    const text = await buildBriefing(db);
    expect(text).not.toMatch(/were examined/i);
    expect(text).toMatch(/skipped/i);
    expect(text).not.toMatch(/facthouse |--since|--skipped/);
  });
});

describe("F2 the evidence window never carries a line skipped by choice", () => {
  it("a later run's working memory leaves out the skipped lines before it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await line("conv-alex", "old 1 from Alex at Acme", OLD(1));
    await line("conv-alex", "old 2 from Alex at Acme", OLD(2));
    await line("conv-alex", "new 3 from Alex at Acme", RECENT(DAY));
    const first: Seen = { sent: [], context: [] };
    await consolidate(db, recordingExtract(first) as never, config(), null, EXTRACT_ONLY, {
      extractLimit: null,
      extractSince: sevenDays(),
    } as never);
    // Precondition: the 7-day run read only the recent line.
    expect(first.sent.map((c) => c.split(" ")[0])).toEqual(["new"]);

    await line("conv-alex", "new 4 from Alex at Acme", RECENT(60_000));
    const later: Seen = { sent: [], context: [] };
    await consolidate(db, recordingExtract(later) as never, config(), null, EXTRACT_ONLY, {} as never);
    expect(later.sent.map((c) => c.split(" ")[1])).toEqual(["4"]);
    expect(later.context.some((c) => c.startsWith("new 3")), "the read line is still context").toBe(true);
    expect(old(later.context), "skipped by choice, given as working memory").toEqual([]);
  });
});

describe("A a stop cannot cut the recording of a choice short", () => {
  it("a 7-day run stopped before it starts still records every older line; --all then reads none of them", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 1; i <= 6; i++) await line(`conv-alex-${i}`, `old ${i} from Alex at Acme`, OLD(i));
    await line("conv-alex-new", "new 7 from Alex at Acme", RECENT(DAY));
    const stop = new AbortController();
    stop.abort();
    const stopped = await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(), null, EXTRACT_ONLY, {
      extractLimit: null,
      extractSince: sevenDays(),
      abort: stop.signal,
    } as never).catch((e: unknown) => e);
    expect(stopped).toBeInstanceOf(ConsolidateAbortError);
    const partial = (stopped as { partial?: { skippedByChoice?: { lines: number } } }).partial;
    expect(partial?.skippedByChoice?.lines, "the stop carries the whole choice").toBe(6);

    const resumed: Seen = { sent: [], context: [] };
    await consolidate(db, recordingExtract(resumed) as never, config(), null, EXTRACT_ONLY, { extractLimit: null } as never);
    expect(resumed.sent).toEqual(["new 7 from Alex at Acme"]);
  });
});

describe("prune and lines skipped by choice", () => {
  it("never counts a skipped line as unreachable, even with no mark past it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 1; i <= 60; i++) await line("conv-alex-old", `old ${i} from Alex at Acme`, OLD(1 + (i % 28)));
    await line("conv-alex-new", "new 61 from Alex at Acme", RECENT(DAY));
    await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(), null, EXTRACT_ONLY, {
      extractLimit: null,
      extractSince: sevenDays(),
    } as never);
    // Working memory 50: without the skip rule, the 10 oldest of the 60 would go.
    expect((await prunableEvents(db, 50)).events).toBe(0);
  });

  it("prune --skipped deletes them, and only on that explicit request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await line("conv-alex", "old 1 from Alex at Acme", OLD(1));
    await line("conv-alex", "new 2 from Alex at Acme", RECENT(DAY));
    await line("conv-alex", "old 3 from Alex at Acme", OLD(3));
    await consolidate(db, recordingExtract({ sent: [], context: [] }) as never, config(), null, EXTRACT_ONLY, {
      extractLimit: null,
      extractSince: sevenDays(),
    } as never);
    const countOld = async () =>
      ((await db.prepare(`SELECT COUNT(*) AS n FROM session_events WHERE content LIKE 'old %'`).get()) as { n: number }).n;

    await pruneEvents(db, 0);
    expect(await countOld(), "plain prune keeps them").toBe(2);

    const prune = await import("../../src/db/prune.js");
    const pruneSkipped = (prune as unknown as { pruneSkippedEvents?: (d: Db) => Promise<{ events: number }> }).pruneSkippedEvents;
    expect(pruneSkipped, "prune --skipped has its own delete").toBeTypeOf("function");
    const removed = await pruneSkipped!(db);
    expect(removed.events).toBe(2);
    expect(await countOld()).toBe(0);
    expect((await getStats(db)).extract as Record<string, unknown>).not.toHaveProperty("skipped_by_choice");
  });
});

const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));

describe.runIf(existsSync(CLI))("(5) consolidate --since dates, and prune --skipped on the command line", () => {
  function store(): { dir: string; env: NodeJS.ProcessEnv; spawns: () => number } {
    const dir = path.join(scratch, "store");
    const env = { ...withoutStoreEnv(), HOME: scratch, USERPROFILE: scratch, FACTHOUSE_PROVIDER: "cli" } as NodeJS.ProcessEnv;
    const init = spawnSync(process.execPath, [CLI, "init", dir, "--yes"], { encoding: "utf-8", env });
    expect(init.status, init.stderr).toBe(0);
    const counter = path.join(scratch, "spawns.txt");
    const claude = path.join(scratch, "claude.cjs");
    writeFileSync(
      claude,
      `require("fs").appendFileSync(${JSON.stringify(counter)}, "x\\n");\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(3));\n`,
    );
    const configPath = path.join(dir, "config.json");
    const doc = JSON.parse(readFileSync(configPath, "utf-8"));
    doc.extraction = { ...doc.extraction, enabled: true, batch_size: 1 };
    doc.intelligence = { ...doc.intelligence, provider: "cli", cli: { ...(doc.intelligence?.cli ?? {}), command: [process.execPath, claude] } };
    doc.sources = [];
    writeFileSync(configPath, JSON.stringify(doc, null, 2));
    return {
      dir,
      env,
      spawns: () => (existsSync(counter) ? readFileSync(counter, "utf-8").trim().split("\n").filter(Boolean).length : 0),
    };
  }
  const run = (s: { dir: string; env: NodeJS.ProcessEnv }, args: string[]) =>
    spawnSync(process.execPath, [CLI, "consolidate", ...args, "--data", s.dir], { encoding: "utf-8", env: s.env, timeout: 60_000 });
  const localDate = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

  it("refuses a date that does not exist, today and the future; accepts a past date", () => {
    const s = store();
    const impossible = run(s, ["--since", "2026-02-30", "-e"]);
    expect(impossible.status).not.toBe(0);
    expect(impossible.stderr).toMatch(/--since.*(no such date|not a date)/i);

    const today = run(s, ["--since", localDate(new Date()), "-e"]);
    expect(today.status).not.toBe(0);
    expect(today.stderr).toMatch(/--since.*(today|future)/i);

    const future = run(s, ["--since", localDate(new Date(Date.now() + 40 * DAY)), "-e"]);
    expect(future.status).not.toBe(0);
    expect(future.stderr).toMatch(/--since.*(today|future)/i);

    const past = run(s, ["--since", "2026-11-01", "-e"]);
    expect(past.status, past.stderr).toBe(0);
    expect(s.spawns(), "an empty store makes no call").toBe(0);
  }, 90_000);

  // Split out of this change (owner, 2026-12-16): the vacuum next step belongs to the
  // disk-space limit fix. Disk-space limit PR 2 (roadmap row "Disk-space limit PR 2: one owner
  // for telling people"): prune's report and its vacuum next step.
  it.skip("4a-F2 after prune --apply, the vacuum command it prints shrinks the file", async () => {
    const s = store();
    const configPath = path.join(s.dir, "config.json");
    const doc = JSON.parse(readFileSync(configPath, "utf-8"));
    doc.retention = { ...(doc.retention ?? {}), prune_keep_per_session: 0 };
    writeFileSync(configPath, JSON.stringify(doc, null, 2));
    const target = openDatabase(path.join(s.dir, "memory.db"));
    for (let i = 1; i <= 400; i++) {
      await insertEvent(target, { client_session_id: "conv-alex", event_type: "message", role: "user", content: `read ${i} ${"x".repeat(4000)}`, occurred_at: RECENT(DAY) });
    }
    const max = ((await target.prepare("SELECT MAX(sequence) AS m FROM session_events").get()) as { m: number }).m;
    await target
      .prepare("INSERT INTO extract_watermarks (kind, conversation_id, last_event_sequence, updated_at) VALUES ('client', 'conv-alex', ?, ?)")
      .run(max, new Date().toISOString());
    await target.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    await closeDatabase(target);

    const applied = spawnSync(process.execPath, [CLI, "prune", "--apply", "--data", s.dir], { encoding: "utf-8", env: s.env });
    expect(applied.status, applied.stderr).toBe(0);
    const printed = /prune --apply --vacuum/.test(applied.stdout);
    // Precondition: lines were removed, and the report tells the person how to shrink the file.
    expect(applied.stdout).toMatch(/Removed/);
    expect(printed).toBe(true);
    const size = () => readFileSync(path.join(s.dir, "memory.db")).length;
    const before = size();
    const vacuum = spawnSync(process.execPath, [CLI, "prune", "--apply", "--vacuum", "--data", s.dir], { encoding: "utf-8", env: s.env });
    expect(vacuum.status, vacuum.stderr).toBe(0);
    expect(size(), "following the printed command shrinks the file").toBeLessThan(before);
  }, 90_000);

  it("refuses --since with --retry-quarantine; prune --skipped is a dry run until --apply", () => {
    const s = store();
    const both = run(s, ["--since", "30d", "--retry-quarantine"]);
    expect(both.status).not.toBe(0);
    expect(both.stderr).toMatch(/--since/);
    expect(both.stderr).toMatch(/--retry-quarantine/);
    expect(both.stderr).not.toMatch(/Unknown option/);

    const prune = spawnSync(process.execPath, [CLI, "prune", "--skipped", "--data", s.dir], { encoding: "utf-8", env: s.env });
    expect(prune.status, prune.stderr).toBe(0);
    expect(prune.stdout).toMatch(/skipped by choice/i);
  }, 90_000);
});
