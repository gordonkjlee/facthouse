/**
 * Local-model PR 3: `consolidate --since` and backlog facts.
 *
 * - `--since` composes with the line budget (today `since` lifts it:
 *   `budget = since ? Infinity : limit`) and is a CLI flag.
 * - stats / get_stats `extract.backlog`: lines waiting (live), the oldest
 *   waiting line's said time as of the last extract run (cached by that run,
 *   never scanned on a read), and an estimate from the store's own last run
 *   (`store_meta.extract_last_run`) only when the lines were read by the
 *   model extract is set to now.
 * - doctor reads the same facts from the store alone.
 * - the briefing names an old backlog only when the oldest waiting line is
 *   more than 14 days old.
 *
 * Synthetic stores, a fake `claude` script, no model calls. Alex / Acme only.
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
const { writeExtractLastRun } = await import("../../src/db/extract-health.js");
const { getStats } = await import("../../src/db/stats.js");
const { buildBriefing } = await import("../../src/tools/resources.js");
const { probeStoreOnDisk } = await import("../../src/cli/doctor.js");

const DAY = 24 * 60 * 60 * 1000;

let db: Db;
let scratch: string;
const prevProvider = process.env.FACTHOUSE_PROVIDER;

beforeEach(async () => {
  delete process.env.FACTHOUSE_PROVIDER;
  db = openDatabase(":memory:");
  await applySchema(db);
  scratch = mkdtempSync(path.join(tmpdir(), "fh-backlog-"));
});

afterEach(async () => {
  await closeDatabase(db).catch(() => undefined);
  bindTokenBudget(db, null);
  vi.restoreAllMocks();
  if (prevProvider === undefined) delete process.env.FACTHOUSE_PROVIDER;
  else process.env.FACTHOUSE_PROVIDER = prevProvider;
  rmSync(scratch, { recursive: true, force: true });
});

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

/** `ages` in ms before now, one conversation each unless `conversation` is given. */
async function seed(target: Db, ages: number[], conversation?: string): Promise<void> {
  const now = Date.now();
  let n = 0;
  for (const age of ages) {
    n += 1;
    await insertEvent(target, {
      client_session_id: conversation ?? `conv-alex-${n}`,
      event_type: "message",
      role: "user",
      content: `line ${n} from Alex at Acme`,
      occurred_at: new Date(now - age).toISOString(),
    });
  }
}

/** 60 lines in 6 minutes: 10 lines a minute. */
const LAST_RUN = {
  model: "http/qwen2.5:7b",
  read_by: "http/qwen2.5:7b",
  window: 8192,
  window_source: "host",
  lines: 60,
  ms: 6 * 60_000,
  calls: 6,
  clean: 6,
  cuts_by_rule: { prompt: 0, answer: 0, shift: 0, half: 0 },
  loops: 0,
  at: "2026-12-13T09:00:00.000Z",
};

describe("consolidate --since composes with the line budget", () => {
  it("a 30-day window with --limit 1 reads one line", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seed(db, [3 * DAY, 2 * DAY, DAY], "conv-alex");
    const seen: string[] = [];
    await consolidate(
      db,
      recordingExtract(seen) as never,
      { extraction: { enabled: true, batch_size: 1 }, intelligence: { provider: "cli", api_key: null } } as never,
      null,
      { copy: false, extract: true, integrate: false },
      { extractLimit: 1, extractSince: new Date(Date.now() - 30 * DAY) } as never,
    );
    expect(seen, "--limit 1 still holds inside the window").toHaveLength(1);
  });
});

const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));

describe.runIf(existsSync(CLI))("consolidate --since on the command line", () => {
  it("accepts --since 30d, sends no line older than 30 days, and says how many it skipped", async () => {
    const home = scratch;
    const dir = path.join(scratch, "store");
    const env = { ...withoutStoreEnv(), HOME: home, USERPROFILE: home, FACTHOUSE_PROVIDER: "cli" } as NodeJS.ProcessEnv;
    const init = spawnSync(process.execPath, [CLI, "init", dir, "--yes"], { encoding: "utf-8", env });
    expect(init.status, init.stderr).toBe(0);
    const counter = path.join(scratch, "spawns.txt");
    const claude = path.join(scratch, "claude.cjs");
    writeFileSync(
      claude,
      `require("fs").appendFileSync(${JSON.stringify(counter)}, "x\\n");\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(3));\n`,
    );
    const configPath = path.join(dir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    config.extraction = { ...config.extraction, enabled: true, batch_size: 1 };
    config.intelligence = { ...config.intelligence, provider: "cli", cli: { ...(config.intelligence?.cli ?? {}), command: [process.execPath, claude] } };
    config.sources = [];
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    const store = openDatabase(path.join(dir, "memory.db"));
    await seed(store, [400 * DAY, 300 * DAY], "conv-alex-old");
    await closeDatabase(store);

    const run = spawnSync(process.execPath, [CLI, "consolidate", "--since", "30d", "--all", "-e", "--data", dir], {
      encoding: "utf-8",
      env,
      timeout: 60_000,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(counter) ? readFileSync(counter, "utf-8").trim().split("\n").length : 0, "model calls").toBe(0);
    expect(`${run.stdout}\n${run.stderr}`).toMatch(/2 lines? skipped by choice/);

    const bad = spawnSync(process.execPath, [CLI, "consolidate", "--since", "soon", "--data", dir], { encoding: "utf-8", env });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toMatch(/--since/);
  }, 90_000);
});

/**
 * One conversation with lines of the given ages; an extract run reads the
 * oldest one (so the run records the backlog), then the last run is
 * replaced by LAST_RUN so the pace is known: 10 lines a minute.
 */
async function measuredBacklog(target: Db, ages: number[]): Promise<void> {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await seed(target, ages, "conv-alex");
  const seen: string[] = [];
  await consolidate(
    target,
    recordingExtract(seen) as never,
    { extraction: { enabled: true, batch_size: 1 }, intelligence: { provider: "cli", api_key: null } } as never,
    null,
    { copy: false, extract: true, integrate: false },
    { extractLimit: 1 } as never,
  );
  // Precondition: the run read exactly the oldest line.
  expect(seen).toEqual(["line 1 from Alex at Acme"]);
  await writeExtractLastRun(target, LAST_RUN as never);
}

type Backlog = { waiting: number; oldest_waiting_at: string | null; as_of: string | null; estimate_hours: number | null; basis: string };
const backlogOf = async (target: Db, extractModel?: string) =>
  (((await (getStats as (...a: unknown[]) => Promise<{ extract: { backlog?: Backlog } }>)(target, undefined, undefined, { extractModel }))
    .extract.backlog));

describe("backlog facts in stats / get_stats", () => {
  it("waiting lines, the oldest waiting line as of the last run, and an estimate from that run", async () => {
    await measuredBacklog(db, [25 * DAY, 20 * DAY, 2 * DAY, DAY]);
    const backlog = await backlogOf(db, "http/qwen2.5:7b");
    expect(backlog).toBeDefined();
    expect(backlog!.waiting).toBe(3);
    expect(Date.parse(String(backlog!.oldest_waiting_at))).toBeCloseTo(Date.now() - 20 * DAY, -5);
    expect(backlog!.as_of).toEqual(expect.any(String));
    // 3 lines at 10 lines/min = 0.3 min = 0.005 h.
    expect(backlog!.estimate_hours as number).toBeCloseTo(0.005, 4);
    expect(backlog!.basis).toBe("last run");
  });

  it("no estimate when the last run's lines were read by another model", async () => {
    await measuredBacklog(db, [25 * DAY, 20 * DAY, DAY]);
    const backlog = await backlogOf(db, "cli/haiku");
    expect(backlog!.waiting).toBe(2);
    expect(backlog!.estimate_hours).toBeNull();
  });

  it("nothing measured before an extract run: the count, no age, no estimate", async () => {
    await seed(db, [DAY]);
    const backlog = await backlogOf(db, "http/qwen2.5:7b");
    expect(backlog).toBeDefined();
    expect(backlog!.waiting).toBe(1);
    expect(backlog!.oldest_waiting_at).toBeNull();
    expect(backlog!.estimate_hours).toBeNull();
  });
});

describe("backlog facts in doctor (read-only)", () => {
  it("the probe carries the oldest waiting line and the estimate", async () => {
    const dir = path.join(scratch, "doctor-store");
    mkdirSync(dir, { recursive: true });
    const file = openDatabase(path.join(dir, "memory.db"));
    await applySchema(file);
    await measuredBacklog(file, [25 * DAY, 20 * DAY, DAY]);
    await file.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    await closeDatabase(file);
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ intelligence: { http: { base_url: "http://localhost:11434/v1", model: "qwen2.5:7b" } } }),
    );
    const probe = probeStoreOnDisk(dir, {});
    const x = probe.extract as Record<string, unknown> | undefined;
    expect(x?.waiting).toBe(2);
    expect(Date.parse(String(x?.oldest_waiting_at))).toBeCloseTo(Date.now() - 20 * DAY, -5);
    expect(x?.estimate_hours as number).toBeCloseTo(2 / 10 / 60, 4);
  });
});

describe("briefing line for an old backlog (spec decision 4)", () => {
  it("says so when the oldest waiting line is over 14 days old", async () => {
    await measuredBacklog(db, [25 * DAY, 20 * DAY, DAY]);
    const text = await buildBriefing(db);
    expect(text).toMatch(/2 lines? (are |were )?waiting/i);
    expect(text).toMatch(/oldest waiting line was said on/i);
    // Tool text names no CLI command.
    expect(text).not.toMatch(/facthouse consolidate|--since|--all|--skipped/);
  });

  it("4b-F2 counts the lines waiting as of the last run, not a live count", async () => {
    await measuredBacklog(db, [25 * DAY, 20 * DAY, DAY]);
    await seed(db, [DAY, DAY, DAY, DAY, DAY], "conv-alex-later");
    const text = await buildBriefing(db);
    expect(text).toMatch(/\b2 lines? (are |were )?waiting/i);
    expect(text).toMatch(/as of/i);
  });

  it("9 the threshold is the oldest line's own time against now: a cache from 20 days ago still shows it", async () => {
    await measuredBacklog(db, [25 * DAY, 21 * DAY, DAY]);
    // The cache was written 20 days ago; the oldest waiting line was then 1 day old.
    const row = (await db.prepare(`SELECT value FROM store_meta WHERE key = 'extract_backlog'`).get()) as { value: string } | undefined;
    expect(row, "precondition: the run wrote the backlog cache").toBeDefined();
    const cache = JSON.parse(row!.value) as Record<string, unknown>;
    cache.at = new Date(Date.now() - 20 * DAY).toISOString();
    await db.prepare(`UPDATE store_meta SET value = ? WHERE key = 'extract_backlog'`).run(JSON.stringify(cache));
    const text = await buildBriefing(db);
    expect(text).toMatch(/oldest waiting line was said on/i);
    expect(text).not.toMatch(/\d+ days old/);
  });

  it("9 the line is not shown once the cached oldest line has been read", async () => {
    await measuredBacklog(db, [25 * DAY, 20 * DAY, DAY]);
    // Precondition: the line shows while the oldest waiting line waits.
    expect(await buildBriefing(db)).toMatch(/oldest waiting line was said on/i);
    // Another process reads only that line (its mark passes it) without rewriting the cache;
    // the newer line still waits, so a live "anything waiting?" gate would still show the line.
    const seqs = ((await db.prepare(`SELECT sequence FROM session_events WHERE client_session_id = 'conv-alex' ORDER BY sequence`).all()) as Array<{ sequence: number }>).map((r) => r.sequence);
    expect(seqs).toHaveLength(3);
    await db.prepare(`UPDATE extract_watermarks SET last_event_sequence = ? WHERE conversation_id = 'conv-alex'`).run(seqs[1]);
    const waiting = ((await db.prepare(`SELECT COUNT(*) AS n FROM session_events WHERE client_session_id = 'conv-alex' AND sequence > ?`).get(seqs[1])) as { n: number }).n;
    expect(waiting, "precondition: one line still waits").toBe(1);
    expect(await buildBriefing(db)).not.toMatch(/oldest waiting line was said on/i);
  });

  it("stays quiet when the oldest waiting line is newer than 14 days", async () => {
    await measuredBacklog(db, [15 * DAY, 13 * DAY, DAY]);
    const text = await buildBriefing(db);
    // The empty-store next step may still say lines are waiting; the old-backlog line names a date.
    expect(text).not.toMatch(/oldest waiting line was said on/i);
  });
});
