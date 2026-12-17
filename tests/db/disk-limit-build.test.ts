/**
 * The disk-space limit in the engine: the pieces the regression repros rest on.
 * The regression repros live in tests/regressions/disk-limit-*.test.ts; these
 * pin the pieces they rest on (the size model, the clean-up and its recount,
 * the change-token cache, the copy cache, the wire fields, Postgres).
 *
 * Synthetic stores in a temp folder; no model call (counting providers).
 * Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "../../src/db/connection.js";
import type { SessionEvent } from "../../src/types/data.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase: openStoreFile, closeDatabase, pragmaRead, isSqliteFullError, isStoreBusyError } = await import(
  "../../src/db/connection.js"
);
// Fixtures write thousands of lines one commit at a time; on a slow CI disk
// every commit waits on the disk. Durability is not what these tests check.
const openDatabase = (file: string): Db => {
  const db = openStoreFile(file);
  void db.exec("PRAGMA synchronous = OFF");
  return db;
};
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const budget = await import("../../src/db/disk-budget.js");
const {
  applySqliteDiskBudget,
  bindDiskBudget,
  diskBudgetFacts,
  diskBudgetReserve,
  diskBudgetStateKey,
  DiskBudgetError,
  lineMaxBytes,
  storedLineBytes,
  EVENT_ROW_BYTES,
} = budget;
const { deleteUnreachable, prunableEvents } = await import("../../src/db/prune.js");
const { advanceExtractMarksToCurrentMax } = await import("../../src/db/extract-watermarks.js");
const { holdEvent, ingestHeldEvents, isTransientStoreRefusal } = await import("../../src/db/held-events.js");
const { STORE_GUARD_MESSAGE } = await import("../../src/db/store-guard.js");
const { insertFact } = await import("../../src/db/facts.js");
const { insertInference } = await import("../../src/db/inferences.js");
const { copySources, createCopyPassCache } = await import("../../src/sources/copy.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { getStats } = await import("../../src/db/stats.js");
const { openPgliteDatabase } = await import("../helpers/pglite-store.js");
const { recordSkippedByChoice, skippedLines } = await import("../../src/db/extract-skips.js");
const { probeStoreOnDisk } = await import("../../src/cli/doctor.js");

const MiB = 1024 * 1024;
const BUDGET = 2 * MiB;
const KEEP = 50;
const PAGE = 4096;
const CEILING_PAGES = Math.ceil((BUDGET + 4 * MiB) / PAGE);
const SQLITE_DEFAULT_MAX_PAGES = 4294967294;

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "fh-disk-build-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function prose(seed: number, bytes: number): string {
  let x = seed * 2654435761 + 1;
  let s = "Alex at Acme";
  while (s.length < bytes) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    s += ` w${x % 50_000}`;
  }
  return s.slice(0, bytes);
}

async function budgetStore(bytes = BUDGET, name = "memory.db"): Promise<Db> {
  const db = openDatabase(path.join(scratch, name));
  await applySchema(db);
  await applySqliteDiskBudget(db, bytes);
  bindDiskBudget(db, { bytes, keepPerSession: KEEP });
  return db;
}

async function usedPages(db: Db): Promise<number> {
  return (await pragmaRead(db, "page_count")) - (await pragmaRead(db, "freelist_count"));
}

async function fillTo(db: Db, gapPages: number, perConversation: number, seed: number): Promise<void> {
  const budgetPages = Math.ceil(BUDGET / PAGE);
  let n = 0;
  let session: string | null = null;
  while ((await usedPages(db)) < budgetPages - gapPages) {
    if (!session || n % perConversation === 0) {
      session = (await createSession(db, { source_tool: "test", project: null })).id;
    }
    await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: prose(seed + n, 1000) });
    n += 1;
  }
}

async function fillUntilRefused(db: Db): Promise<Error> {
  const session = (await createSession(db, { source_tool: "test", project: null })).id;
  for (let i = 0; i < 20_000; i++) {
    try {
      await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: `Alex note ${i} ${prose(i, 6000)}` });
    } catch (err) {
      return err as Error;
    }
  }
  throw new Error("the budget never refused a line");
}

async function padTo(db: Db, pages: number): Promise<void> {
  await db.exec("CREATE TABLE IF NOT EXISTS pad(x)");
  for (let i = 0; (await usedPages(db)) < pages; i++) {
    await db.prepare("INSERT INTO pad VALUES (?)").run(`${i} ${"p".repeat(3000)}`);
  }
}

function claudeHome(): string {
  return path.join(scratch, "claude-home");
}

function transcript(name: string, lines: number, raw?: (i: number) => Buffer | null): string {
  const file = path.join(claudeHome(), "projects", "C--dev-acme", `${name}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });
  const parts: Buffer[] = [];
  for (let i = 0; i < lines; i++) {
    const own = raw?.(i);
    parts.push(
      own ??
        Buffer.from(
          JSON.stringify({ type: "user", sessionId: name, uuid: `${name}-${i}`, message: { role: "user", content: prose(70_000 + i, 1000) } }),
        ),
      Buffer.from("\n"),
    );
  }
  writeFileSync(file, Buffer.concat(parts));
  return name;
}

async function linesOf(db: Db, conversation: string): Promise<number> {
  return ((await db
    .prepare("SELECT COUNT(*) AS n FROM session_events WHERE client_session_id = ? OR mcp_session_id = ?")
    .get(conversation, conversation)) as { n: number }).n;
}

describe("the size model", () => {
  it("reserve, line maximum and stored size, at four budgets and three line shapes", () => {
    const table: Array<[number, number, number]> = [
      [1 * MiB, 4 * MiB, 1.5 * MiB],
      [40 * MiB, 4 * MiB, 1.5 * MiB],
      [100 * MiB, 10 * MiB, 4.5 * MiB],
      [2048 * MiB, (2048 * MiB) / 10, Math.floor(((2048 * MiB) / 10 - MiB) / 2)],
    ];
    for (const [b, reserve, max] of table) {
      expect(diskBudgetReserve(b), `reserve at ${b}`).toBe(reserve);
      expect(lineMaxBytes(b), `line maximum at ${b}`).toBe(max);
    }
    // A transcript line that maps to no line stores nothing.
    expect(storedLineBytes([])).toBe(0);
    // One line: its text in UTF-8 bytes, its metadata as JSON, and a row.
    expect(storedLineBytes([{ content: "Alex é" }])).toBe(Buffer.byteLength("Alex é") + EVENT_ROW_BYTES);
    expect(storedLineBytes([{ content: "ok", metadata: { line: 3 } }])).toBe(2 + JSON.stringify({ line: 3 }).length + EVENT_ROW_BYTES);
    expect(storedLineBytes([{ content: null, metadata: null }])).toBe(EVENT_ROW_BYTES);
    // 20,000 one-word results: the per-row term dominates (about 6.7 MB, over 1.5 MiB).
    const many = Array.from({ length: 20_000 }, (_, i) => ({ content: `ok ${i}` }));
    const text = many.reduce((n, l) => n + l.content.length, 0);
    expect(storedLineBytes(many)).toBe(text + 20_000 * EVENT_ROW_BYTES);
    expect(storedLineBytes(many)).toBeGreaterThan(lineMaxBytes(BUDGET));
  });

  it("names one key per state for saying the limit once", () => {
    const base = {
      dialect: "sqlite" as const,
      kind: "lines" as const,
      budgetBytes: BUDGET,
      reserveBytes: 4 * MiB,
      ceilingBytes: 6 * MiB,
      usedBytes: BUDGET,
      roomBytes: 4 * MiB,
      linesAllowed: false,
      factsAllowed: true,
      lineBytes: null,
      lineMaxBytes: 1.5 * MiB,
      reclaimable: { events: 0, bytes: 0 },
      skipped: { events: 0, bytes: 0 },
      waiting: 3,
      totalLines: 9,
      keepPerSession: KEEP,
    };
    expect(diskBudgetStateKey({ ...base, reclaimable: { events: 2, bytes: 10 } })).toBe("sqlite:lines:R");
    expect(diskBudgetStateKey({ ...base, skipped: { events: 2, bytes: 10 } })).toBe("sqlite:lines:S");
    expect(diskBudgetStateKey(base)).toBe("sqlite:lines:N");
    expect(diskBudgetStateKey({ ...base, kind: "ceiling" })).toBe("sqlite:ceiling:N");
    expect(diskBudgetStateKey({ ...base, kind: "oversized", reclaimable: { events: 2, bytes: 10 } })).toBe("sqlite:oversized:-");
    expect(diskBudgetStateKey({ ...base, dialect: "postgres" })).toBe("postgres:lines:-");
  });
});

describe("held lines and refusals for now", () => {
  it("lists the store's refusals for now, and nothing else", () => {
    const full = Object.assign(new Error("database or disk is full"), { errcode: 13 });
    const fullExtended = Object.assign(new Error("disk I/O"), { errcode: 13 | (1 << 8) });
    const cases: Array<[unknown, boolean]> = [
      [new DiskBudgetError("lines", { dialect: "sqlite", budgetBytes: BUDGET }), true],
      [new DiskBudgetError("oversized", { dialect: "sqlite", budgetBytes: BUDGET, lineBytes: 9 }), true],
      [full, true],
      [fullExtended, true],
      [new Error("database is locked"), true],
      [Object.assign(new Error("constraint failed"), { errcode: 19 }), false],
      [new Error("not a held line"), false],
    ];
    cases.push([new Error(`constraint failed: ${STORE_GUARD_MESSAGE}`), true]);
    for (const [err, want] of cases) expect(isTransientStoreRefusal(err), String(err)).toBe(want);
    expect(isSqliteFullError(full)).toBe(true);
    expect(isSqliteFullError(new Error("database or disk is full"))).toBe(false);
    expect(isStoreBusyError(full)).toBe(false);
  });

  it("a held line refused on a full disk stays held as it is", async () => {
    const db = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      holdEvent(scratch, {
        id: "held-full",
        role: "user",
        event_type: "message",
        content: `Alex said the Acme demo moved to Friday. ${prose(9, 20_000)}`,
        content_type: "text",
        session_id: "conv-alex",
        speaker: null,
        occurred_at: null,
        project: null,
        label_project: null,
      });
      // Something else on this connection caps the file: SQLite answers SQLITE_FULL.
      await db.exec(`PRAGMA max_page_count = ${await pragmaRead(db, "page_count")}`);
      const r = await ingestHeldEvents(db, scratch);
      expect(r.failed).toBe(1);
      expect(r.reason).toMatch(/full/i);
      const files = readdirSync(path.join(scratch, "held"));
      expect(files.filter((n) => n.endsWith(".json"))).toHaveLength(1);
      expect(files.filter((n) => n.endsWith(".bad"))).toEqual([]);
    } finally {
      await closeDatabase(db);
    }
  });
});

describe("the change-token cache", () => {
  it("measures again after another connection deletes a line", async () => {
    const db = await budgetStore();
    const other = openDatabase(path.join(scratch, "memory.db"));
    try {
      const first = (await fillUntilRefused(db)) as InstanceType<typeof DiskBudgetError>;
      expect(first).toBeInstanceOf(DiskBudgetError);
      const total = first.facts?.totalLines ?? 0;
      expect(total).toBeGreaterThan(0);
      // Unchanged store: the cached counts.
      expect((await diskBudgetFacts(db, "lines")).totalLines).toBe(total);
      await other.exec("DELETE FROM session_events WHERE rowid = (SELECT MIN(rowid) FROM session_events)");
      expect((await diskBudgetFacts(db, "lines")).totalLines).toBe(total - 1);
    } finally {
      await closeDatabase(other);
      await closeDatabase(db);
    }
  }, 120_000);
});

describe("a refused walk after a clean-up that removed lines", () => {
  it("reads no line rows: one clean-up pass already reached its fixed point", async () => {
    const db = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      // Read conversations of 60 lines (10 removable each) to about half the budget, then
      // unread lines well past it: the clean-up removes some lines and lines stay refused.
      let session: string | null = null;
      for (let n = 0; (await usedPages(db)) < Math.ceil(BUDGET / PAGE / 2); n++) {
        if (n % 60 === 0) session = (await createSession(db, { source_tool: "test", project: null })).id;
        await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: prose(20_000 + n, 1000) });
      }
      await advanceExtractMarksToCurrentMax(db);
      const unread = (await createSession(db, { source_tool: "test", project: null })).id;
      for (let n = 0; (await usedPages(db)) < Math.ceil(BUDGET / PAGE) + 100; n++) {
        await insertEvent(db, { mcp_session_id: unread, event_type: "message", role: "user", content: prose(40_000 + n, 6000) });
      }
      await applySqliteDiskBudget(db, BUDGET);
      bindDiskBudget(db, { bytes: BUDGET, keepPerSession: KEEP });
      expect((await prunableEvents(db, KEEP)).events).toBeGreaterThan(0);
      transcript("sess-alex-after-clean", 5);
      const walk = () =>
        copySources(db, [{ kind: "claude-code", home: claudeHome() }]).then(
          () => null,
          (e: unknown) => e,
        );
      expect(await walk()).toBeInstanceOf(DiskBudgetError);
      // Precondition: that walk's clean-up removed lines, and lines are still refused.
      expect((await prunableEvents(db, KEEP)).events).toBe(0);
      const sql: string[] = [];
      const own = db as unknown as { prepare: (s: string) => unknown };
      const original = own.prepare;
      own.prepare = function (this: unknown, s: string) {
        sql.push(s);
        return original.call(db, s);
      };
      let second: unknown;
      try {
        second = await walk();
      } finally {
        own.prepare = original;
      }
      expect(second).toBeInstanceOf(DiskBudgetError);
      expect(sql.filter((s) => /\bsession_events\b/i.test(s))).toEqual([]);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

describe("new knowledge at the budget plus the reserve", () => {
  it("capture_inference is refused before writing", async () => {
    const db = await budgetStore();
    try {
      const a = await insertFact(db, { content: "The user's Acme team meets on Mondays.", domain: "work", source_type: "conversation" } as never);
      await fillUntilRefused(db);
      await padTo(db, CEILING_PAGES);
      const count = async () => ((await db.prepare("SELECT COUNT(*) AS n FROM inferences").get()) as { n: number }).n;
      const before = await count();
      const err = (await insertInference(db, { hypothesis: "The user's Acme team plans on Mondays.", evidence_fact_ids: [a.id] }).then(
        () => null,
        (e: unknown) => e,
      )) as (Error & { kind?: string }) | null;
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.kind).toBe("ceiling");
      expect(await count()).toBe(before);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

describe("clean-up and its recount", () => {
  async function mixedStore(): Promise<Db> {
    const db = openDatabase(":memory:");
    await applySchema(db);
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < 6; i++) {
        await insertEvent(db, { client_session_id: `conv-alex-${c}`, event_type: "message", role: "user", content: `Alex ${c}.${i}` });
      }
    }
    const mcp = (await createSession(db, { source_tool: "test", project: null })).id;
    for (let i = 0; i < 6; i++) {
      await insertEvent(db, { mcp_session_id: mcp, event_type: "message", role: "user", content: `Acme ${i}` });
    }
    for (let i = 0; i < 4; i++) {
      await insertEvent(db, { event_type: "message", role: "user", content: `unkeyed ${i}` });
    }
    await advanceExtractMarksToCurrentMax(db);
    return db;
  }

  it("the partition recount equals a full count for client, mcp-only and unkeyed lines", async () => {
    const db = await mixedStore();
    try {
      const keys = (await db
        .prepare(
          "SELECT DISTINCT COALESCE(NULLIF(client_session_id, ''), NULLIF(mcp_session_id, ''), id) AS k FROM session_events",
        )
        .all()) as Array<{ k: string }>;
      for (const keep of [0, 2]) {
        const full = await prunableEvents(db, keep);
        expect(full.events, `keep ${keep}`).toBeGreaterThan(0);
        let sum = 0;
        for (const { k } of keys) sum += (await prunableEvents(db, keep, { conversations: new Set([k]) })).events;
        expect(sum, `keep ${keep}`).toBe(full.events);
        expect((await prunableEvents(db, keep, { conversations: new Set(keys.map((r) => r.k)) })).events).toBe(full.events);
      }
      // Unkeyed lines are their own partitions, and counted (keep 0).
      const unkeyed = (await db.prepare("SELECT id FROM session_events WHERE content LIKE 'unkeyed %'").all()) as Array<{ id: string }>;
      expect((await prunableEvents(db, 0, { conversations: new Set(unkeyed.map((r) => r.id)) })).events).toBe(4);
    } finally {
      await closeDatabase(db);
    }
  });

  it("deleteUnreachable removes exactly the set prunableEvents counts", async () => {
    const db = await mixedStore();
    try {
      const before = ((await db.prepare("SELECT COUNT(*) AS n FROM session_events").get()) as { n: number }).n;
      const counted = await prunableEvents(db, 2);
      expect(counted.events).toBeGreaterThan(0);
      expect(await deleteUnreachable(db, 2)).toBe(counted.events);
      const after = ((await db.prepare("SELECT COUNT(*) AS n FROM session_events").get()) as { n: number }).n;
      expect(after).toBe(before - counted.events);
      expect((await prunableEvents(db, 2)).events).toBe(0);
    } finally {
      await closeDatabase(db);
    }
  });
});

describe("the copy cache and a line too big for the store", () => {
  it("remembers an oversized stop for this budget, and reads on after a raise", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 13);
      const name = "sess-alex-big";
      transcript(name, 6, (i) =>
        i === 2
          ? Buffer.from(JSON.stringify({ type: "user", sessionId: name, uuid: "big-2", message: { role: "user", content: prose(1, 2 * MiB) } }))
          : null,
      );
      const cache = createCopyPassCache();
      const sources = [{ kind: "claude-code", home: claudeHome() }];
      const run = () =>
        copySources(db, sources, cache).then(
          () => null,
          (e: unknown) => e,
        );
      const first = (await run()) as (Error & { kind?: string }) | null;
      expect(first).toBeInstanceOf(DiskBudgetError);
      expect(first?.kind).toBe("oversized");
      expect(await linesOf(db, name)).toBe(2);
      // Same file, same budget: not read again, and still reported (from the cache).
      const again = (await run()) as (Error & { kind?: string; stoppedAt?: Array<{ conversation: string }> }) | null;
      expect(again).toBeInstanceOf(DiskBudgetError);
      expect(again?.kind).toBe("oversized");
      expect(again?.stoppedAt?.map((s) => s.conversation)).toEqual([name]);
      expect(await linesOf(db, name)).toBe(2);
      // The person raises the limit: the stamp no longer matches, the rest goes in.
      bindDiskBudget(db, { bytes: 64 * MiB, keepPerSession: KEEP });
      expect(await run()).toBeNull();
      expect(await linesOf(db, name)).toBe(6);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

describe("extract planning and the estimate of work in flight", () => {
  it("at concurrency 3, halts planning while the planned lines would pass the reserve", async () => {
    const db = await budgetStore();
    try {
      const sessions: string[] = [];
      for (let c = 0; c < 8; c++) {
        const s = (await createSession(db, { source_tool: "test", project: null })).id;
        sessions.push(s);
        for (let i = 0; i < 5; i++) {
          await insertEvent(db, { mcp_session_id: s, event_type: "message", role: "user", content: `Alex ${c}.${i} ${prose(c * 100 + i, 300)}` });
        }
      }
      // About 24–32 KiB of room under the budget plus the reserve: two plans of five
      // lines (20 KiB at 4 KiB a line) fit, a third does not.
      await padTo(db, CEILING_PAGES - 8);
      const room = CEILING_PAGES * PAGE - (await usedPages(db)) * PAGE;
      expect(room).toBeGreaterThan(20 * 1024);
      expect(room).toBeLessThanOrEqual(32 * 1024);
      const releases: Array<() => void> = [];
      let open = false;
      let calls = 0;
      const provider = {
        ...createHeuristicProvider(PERSONAL_VOCABULARY),
        extractConcurrency: 3,
        async extractFactsFromEvents(_events: SessionEvent[]) {
          calls++;
          if (!open) await new Promise<void>((r) => releases.push(r));
          return { facts: [], degraded: false };
        },
      };
      const run = consolidate(
        db,
        provider as never,
        { extraction: { enabled: true, batch_size: 100 } as never },
        null,
        { copy: false, extract: true, integrate: false },
        { extractLimit: null },
      );
      for (let i = 0; i < 20_000 && releases.length < 2; i++) await new Promise((r) => setImmediate(r));
      expect(releases.length).toBe(2);
      // Turns for a third worker to plan (it must not).
      for (let i = 0; i < 2_000; i++) await new Promise((r) => setImmediate(r));
      open = true;
      for (const release of releases.splice(0)) release();
      const result = (await run) as { diskBudget?: { kind?: string } };
      expect(calls).toBe(2);
      expect(result.diskBudget?.kind).toBe("ceiling");
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

describe("opening and upgrading a store with a budget", () => {
  it("upgrading leaves SQLite's own page limit at its default", async () => {
    const { openStore } = await import("../../src/db/store.js");
    const { prepareStore } = await import("../../src/db/store-open.js");
    const { DEFAULT_CONFIG } = await import("../../src/types/config.js");
    const dir = path.join(scratch, "store");
    mkdirSync(dir, { recursive: true });
    const config = structuredClone(DEFAULT_CONFIG);
    config.retention = { ...(config.retention ?? {}), disk_budget: "1MB" };
    const db = await openStore(dir, config, {});
    try {
      const state = await prepareStore(db, dir, { purpose: "write", backup: false });
      expect(state.mode).toBe("write");
      expect(await pragmaRead(db, "max_page_count")).toBe(SQLITE_DEFAULT_MAX_PAGES);
    } finally {
      await closeDatabase(db);
    }
  });
});

describe("get_stats and the limit on Postgres", () => {
  it("reports the size and the number, never a reserve, and never refuses facts", async () => {
    const db = await openPgliteDatabase();
    try {
      bindDiskBudget(db, { bytes: 1, keepPerSession: KEEP });
      const limit = ((await getStats(db)) as { store?: { limit?: Record<string, unknown> } }).store?.limit;
      expect(limit).toBeDefined();
      expect(limit?.budget_bytes).toBe(1);
      expect(typeof limit?.used_bytes).toBe("number");
      expect(limit?.reserve_bytes).toBeNull();
      expect(limit?.ceiling_bytes).toBeNull();
      expect(limit?.room_bytes).toBeNull();
      expect(limit?.lines_refused).toBe(true);
      expect(limit?.facts_refused).toBe(false);
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});

describe("doctor and lines skipped by a history window", () => {
  it("counts the same lines get_stats does", async () => {
    const dir = path.join(scratch, "d-store");
    mkdirSync(dir, { recursive: true });
    const db = openDatabase(path.join(dir, "memory.db"));
    let lines: number;
    try {
      await applySchema(db);
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        ids.push(
          (await insertEvent(db, { client_session_id: "conv-alex", event_type: "message", role: "user", content: `Alex old ${i}`, occurred_at: new Date(Date.UTC(2020, 2, 1)).toISOString() })).id,
        );
      }
      await recordSkippedByChoice(db, new Date(Date.UTC(2021, 0, 1)), "consolidate");
      // A choice row whose line is gone: rows and lines now differ.
      await db.prepare("DELETE FROM session_events WHERE id = ?").run(ids[0]);
      lines = (await skippedLines(db)).events;
      expect(lines).toBe(4);
      await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      await closeDatabase(db);
    }
    expect(existsSync(path.join(dir, "memory.db"))).toBe(true);
    const probe = probeStoreOnDisk(dir, {});
    expect((probe.extract as { skipped_by_choice?: { lines: number } } | undefined)?.skipped_by_choice?.lines).toBe(lines);
  });
});

describe("the MCP wire", () => {
  it("consolidate carries disk_budget and get_stats carries store.limit", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { createSessionManager } = await import("../../src/tools/session-manager.js");
    const { createFactManager } = await import("../../src/tools/fact-manager.js");
    const { registerReadTools } = await import("../../src/tools/read-tools.js");
    const db = await budgetStore();
    try {
      await fillUntilRefused(db);
      await padTo(db, CEILING_PAGES);
      const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
      const sessions = createSessionManager(db);
      await sessions.startSession("test", null);
      const facts = createFactManager(db, sessions, {
        autoLinkEvents: 0,
        intelligence: createHeuristicProvider(PERSONAL_VOCABULARY) as never,
        serverConfig: { domains: PERSONAL_VOCABULARY, extraction: { enabled: true } } as never,
      });
      facts.registerTools(server);
      registerReadTools(server, db);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      const client = new Client({ name: "t", version: "0" });
      await client.connect(b);
      const call = async (name: string) => {
        const r = (await client.callTool({ name, arguments: {} })) as { content: Array<{ text: string }> };
        return JSON.parse(r.content.map((c) => c.text).join("")) as Record<string, unknown>;
      };
      const consolidated = await call("consolidate");
      expect(consolidated.disk_budget).toMatch(/^The store has used its disk budget and the 4 MB kept above it/);
      expect(String(consolidated.disk_budget)).not.toMatch(/facthouse |--|\bevents?\b/);
      const stats = (await call("get_stats")) as { store?: { limit?: Record<string, unknown> } };
      expect(stats.store?.limit).toMatchObject({
        budget_bytes: BUDGET,
        reserve_bytes: 4 * MiB,
        ceiling_bytes: 6 * MiB,
        lines_refused: true,
        facts_refused: true,
      });
      await client.close();
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

describe("clean-up on Postgres", () => {
  type PlanNode = { "Relation Name"?: string; "Parent Relationship"?: string; Plans?: PlanNode[] };
  /** Relations read inside a subplan (run once per outer row, or hashed and quadratic past memory). */
  function inSubPlan(node: PlanNode, under = false, out: string[] = []): string[] {
    const sub = under || node["Parent Relationship"] === "SubPlan";
    if (sub && node["Relation Name"]) out.push(node["Relation Name"]);
    for (const child of node.Plans ?? []) inSubPlan(child, sub, out);
    return out;
  }

  it("reads the fact sources as an anti-join, never in a subplan", async () => {
    const db = await openPgliteDatabase();
    try {
      const sql: Array<{ text: string; params: unknown[] }> = [];
      const own = db as unknown as { prepare: (s: string) => { get: (...p: unknown[]) => unknown; all: (...p: unknown[]) => unknown; run: (...p: unknown[]) => unknown } };
      const original = own.prepare.bind(db);
      own.prepare = (text: string) => {
        const st = original(text);
        const note = (params: unknown[]) => {
          if (/\bsession_fact_sources\b/i.test(text) && !/^\s*INSERT\b/i.test(text)) sql.push({ text, params });
        };
        return {
          get: (...p: unknown[]) => (note(p), st.get(...p)),
          all: (...p: unknown[]) => (note(p), st.all(...p)),
          run: (...p: unknown[]) => (note(p), st.run(...p)),
        };
      };
      try {
        await prunableEvents(db, KEEP);
        await deleteUnreachable(db, KEEP);
        const { skippedPrunable } = await import("../../src/db/prune.js");
        await skippedPrunable(db);
      } finally {
        own.prepare = original;
      }
      expect(sql.length).toBeGreaterThanOrEqual(3);
      for (const { text, params } of sql) {
        const rows = (await db.prepare(`EXPLAIN (FORMAT JSON) ${text}`).all(...(params as never[]))) as Array<Record<string, unknown>>;
        const raw = rows[0]!["QUERY PLAN"];
        const plan = (typeof raw === "string" ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
        expect(inSubPlan(plan[0]!.Plan), text).not.toContain("session_fact_sources");
      }
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});
