/**
 * The disk-space limit, PR 1 (the engine). Roadmap row "Bug: disk-space limit end
 * to end (2026-12-16)"; the telling half is the row "Disk-space limit PR 2: one
 * owner for telling people".
 *
 * Two limits on a SQLite store with `retention.disk_budget` set: new
 * conversation lines stop at the number the person set (used pages), and
 * everything else (facts, clean-up, consolidate's bookkeeping) may use a
 * reserve above it up to a hard ceiling. A refusal is one structured
 * `DiskBudgetError` with one plain sentence, measured after any clean-up.
 *
 * Every test here fails at 630438d (the 0.60.0 engine plus the earlier
 * repros); each comment says why. Synthetic stores in a temp folder; no model
 * call (counting providers and no `claude`). Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "../../src/db/connection.js";
import type { SessionEvent } from "../../src/types/data.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const conn = await import("../../src/db/connection.js");
const { openDatabase, closeDatabase, pragmaRead, withTransaction } = conn;
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, ensureSession, insertEvent } = await import("../../src/db/sessions.js");
const budget = (await import("../../src/db/disk-budget.js")) as Record<string, unknown> &
  typeof import("../../src/db/disk-budget.js");
const { applySqliteDiskBudget, bindDiskBudget, DiskBudgetError, parseDiskBudget } = budget;
const { pruneEvents, prunableEvents } = await import("../../src/db/prune.js");
const { copySources } = await import("../../src/sources/copy.js");
const { advanceExtractMarksToCurrentMax, EXTRACT_WATERMARK_JOIN } = await import(
  "../../src/db/extract-watermarks.js"
);
const { recordSkippedByChoice, WAITING_SQL, SKIPPED_SQL } = await import("../../src/db/extract-skips.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { getStats } = await import("../../src/db/stats.js");
const { createSessionManager } = await import("../../src/tools/session-manager.js");
const { createFactManager } = await import("../../src/tools/fact-manager.js");
const { afterRunLines, createMomentLog } = await import("../../src/cli/after-run.js");
const { openPgliteDatabase } = await import("../helpers/pglite-store.js");

const MiB = 1024 * 1024;
const BUDGET = 2 * MiB;
/** The reserve the design sets for a 2 MB budget: max(budget / 10, 4 MiB). */
const RESERVE = 4 * MiB;
const KEEP = 50;
const PAGE = 4096;

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "fh-disk-engine-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Varied words, so the keyword index grows the way real text makes it. */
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

/** Unread lines in conversations of `perConversation` until used pages are `gapPages` under the budget. */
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

/** Add lines until the budget refuses one; returns the refusal. */
/** `spread`: 800 words from a 50,000-word vocabulary per line (many keyword-index terms per line). */
async function fillUntilRefused(db: Db, perConversation = 1_000_000, spread = false): Promise<Error> {
  let session: string | null = null;
  for (let i = 0; i < 20_000; i++) {
    if (!session || i % perConversation === 0) {
      session = (await createSession(db, { source_tool: "test", project: null })).id;
    }
    try {
      await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: `Alex note ${i} ${spread ? Array.from({ length: 800 }, (_, k) => `w${(i * 7919 + k * 104729) % 50_000}`).join(" ") : prose(i, 6000)}` });
    } catch (err) {
      return err as Error;
    }
  }
  throw new Error("the budget never refused a line");
}

/** Fill whatever room is left under the hard limit with non-line rows; returns the error that stopped it. */
async function fillToCeiling(db: Db): Promise<unknown> {
  await db.exec("CREATE TABLE IF NOT EXISTS pad(x)").catch(() => undefined);
  for (let i = 0; i < 100_000; i++) {
    try {
      await db.prepare("INSERT INTO pad VALUES (?)").run(`${i} ${"p".repeat(3000)}`);
    } catch (err) {
      return err;
    }
  }
  throw new Error("the hard limit never refused a write");
}

function claudeHome(): string {
  return path.join(scratch, "claude-home");
}

/** A Claude Code transcript; each line maps to `blocks` events when blocks > 1. */
function transcript(
  name: string,
  lines: number,
  opts: { blocks?: number; bytes?: number; timestamp?: string; seed?: number; raw?: (i: number) => Buffer | null } = {},
): string {
  const file = path.join(claudeHome(), "projects", "C--dev-acme", `${name}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });
  const parts: Buffer[] = [];
  for (let i = 0; i < lines; i++) {
    const raw = opts.raw?.(i);
    if (raw) {
      parts.push(raw, Buffer.from("\n"));
      continue;
    }
    const bytes = opts.bytes ?? 1000;
    const content =
      (opts.blocks ?? 1) > 1
        ? [
            { type: "text", text: `Alex follow-up ${i} ${prose((opts.seed ?? 900_000) + i, 200)}` },
            ...Array.from({ length: (opts.blocks ?? 1) - 1 }, (_, b) => ({
              type: "tool_result",
              tool_use_id: `t-${i}-${b}`,
              content: prose((opts.seed ?? 900_000) + i * 7 + b, bytes),
            })),
          ]
        : prose((opts.seed ?? 900_000) + i, bytes);
    parts.push(
      Buffer.from(
        JSON.stringify({
          type: "user",
          sessionId: name,
          uuid: `${name}-${i}`,
          ...(opts.timestamp ? { timestamp: opts.timestamp } : {}),
          message: { role: "user", content },
        }) + "\n",
      ),
    );
  }
  writeFileSync(file, Buffer.concat(parts));
  return name;
}

async function copy(db: Db): Promise<unknown> {
  return copySources(db, [{ kind: "claude-code", home: claudeHome() }]).then(
    () => null,
    (e: unknown) => e,
  );
}

async function linesOf(db: Db, conversation: string): Promise<number> {
  const row = (await db
    .prepare("SELECT COUNT(*) AS n FROM session_events WHERE client_session_id = ? OR mcp_session_id = ?")
    .get(conversation, conversation)) as { n: number };
  return row.n;
}

/** A provider that counts extract calls and returns nothing. */
function counting(onExtract?: () => Promise<void>) {
  let calls = 0;
  const provider = {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    async extractFactsFromEvents(_events: SessionEvent[]) {
      calls++;
      await onExtract?.();
      return { facts: [], degraded: false };
    },
  };
  return { provider, calls: () => calls };
}

const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
const CONFIG = { extraction: { enabled: true, batch_size: 100 } as never };

/** Statements a function prepares on `db`, recorded by SQL text. */
async function recordStatements<T>(db: Db, fn: () => Promise<T>): Promise<{ sql: string[]; value: T | unknown }> {
  const sql: string[] = [];
  const own = db as unknown as { prepare: (s: string) => unknown };
  const original = own.prepare;
  own.prepare = function (this: unknown, s: string) {
    sql.push(s);
    return original.call(db, s);
  };
  try {
    const value = await fn().then(
      (v) => v,
      (e: unknown) => e,
    );
    return { sql, value };
  } finally {
    own.prepare = original;
  }
}

// ---------------------------------------------------------------------------
// The two limits
// ---------------------------------------------------------------------------

describe("the two limits", () => {
  // At 630438d the hard limit is the budget itself (256 pages for 1 MB) and no
  // journal_size_limit is set (-1).
  it("sets the hard limit to the budget plus the reserve, and caps the WAL", async () => {
    for (const [bytes, reserve] of [
      [1 * MiB, 4 * MiB],
      [10 * MiB, 4 * MiB],
      [100 * MiB, 10 * MiB],
    ] as const) {
      const db = openDatabase(path.join(scratch, `limit-${bytes}.db`));
      try {
        await applySchema(db);
        await applySqliteDiskBudget(db, bytes);
        expect(await pragmaRead(db, "max_page_count")).toBe(Math.ceil((bytes + reserve) / PAGE));
        expect(await pragmaRead(db, "journal_size_limit")).toBe(4 * MiB);
      } finally {
        await closeDatabase(db);
      }
    }
  });

  // At 630438d the budget is the hard limit, so once lines are refused a fact
  // cannot be saved either: capture fails with SQLite's raw "database or disk is full".
  it("saves facts after new lines are refused", async () => {
    const db = await budgetStore();
    try {
      const sessions = createSessionManager(db);
      await sessions.startSession("test", null);
      const facts = createFactManager(db, sessions, {
        autoLinkEvents: 0,
        intelligence: createHeuristicProvider(PERSONAL_VOCABULARY) as never,
        serverConfig: { domains: PERSONAL_VOCABULARY } as never,
      });
      // Lines are refused (at 630438d sometimes as SQLite's raw error: the N-1 repro).
      expect(await fillUntilRefused(db)).toBeInstanceOf(Error);
      // About 300 KB of facts: far more than the few pages SQLite's raw stop can leave free,
      // far less than the 4 MiB reserve.
      for (let i = 0; i < 300; i++) {
        await facts.captureFact({ content: `The user's Acme project ${i} is ${prose(5000 + i, 1000)}` });
      }
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // At 630438d clean-up at the hard limit needs pages it does not have (the
  // keyword index writes delete records), so it fails with "database or disk is full".
  it("removes read lines while the store is at its hard limit, and puts the limit back", async () => {
    const db = await budgetStore();
    try {
      // Many index terms per line: removing a line writes keyword-index delete records,
      // which need pages (at 630438d: "database or disk is full"; long single-token lines do not show it).
      await fillUntilRefused(db, 1_000_000, true);
      await advanceExtractMarksToCurrentMax(db);
      await fillToCeiling(db);
      const ceiling = await pragmaRead(db, "max_page_count");
      // Preconditions: at the hard limit, nothing free, and read lines to remove.
      expect(await pragmaRead(db, "page_count")).toBe(ceiling);
      expect(await pragmaRead(db, "freelist_count")).toBe(0);
      expect((await prunableEvents(db, KEEP)).events).toBeGreaterThan(0);
      const removed = await pruneEvents(db, KEEP);
      expect(removed.events).toBeGreaterThan(0);
      expect(await pragmaRead(db, "max_page_count")).toBe(ceiling);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // At 630438d `withCleanupRoom` does not exist. The design's first form (raise,
  // then restore in finally with no count) restores the limit under a second
  // user that is still inside (probe c3a/room.mjs: "database or disk is full").
  it("clean-up room that overlaps on one handle stays until the last user leaves", async () => {
    const withCleanupRoom = budget.withCleanupRoom as
      | (<T>(db: Db, fn: () => Promise<T>) => Promise<T>)
      | undefined;
    expect(typeof withCleanupRoom).toBe("function");
    const db = await budgetStore();
    try {
      await fillToCeiling(db);
      const ceiling = await pragmaRead(db, "max_page_count");
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const second = withCleanupRoom!(db, async () => {
        await gate;
        for (let i = 0; i < 3; i++) {
          await db.prepare("INSERT INTO pad VALUES (?)").run(`late ${i} ${"q".repeat(3500)}`);
        }
      });
      // A first user enters and leaves while the second is still inside.
      await withCleanupRoom!(db, async () => undefined);
      release();
      await second;
      expect(await pragmaRead(db, "max_page_count")).toBe(Math.max(ceiling, await pragmaRead(db, "page_count")));
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // At 630438d a write that needs a page at the hard limit fails as SQLite's raw
  // "database or disk is full"; only `insertEvent`'s own pre-check names the budget.
  it("any write refused at the hard limit is the disk-budget refusal, with its facts", async () => {
    const db = await budgetStore();
    try {
      await fillToCeiling(db);
      const err = (await ensureSession(db, { id: `conv-${"a".repeat(4096)}`, source_tool: "test", project: null }).then(
        () => null,
        (e: unknown) => e,
      )) as (Error & { kind?: string; facts?: { ceilingBytes?: number } | null }) | null;
      expect(String(err)).not.toMatch(/database or disk is full/i);
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.kind).toBe("ceiling");
      expect(err?.facts?.ceilingBytes).toBe((await pragmaRead(db, "max_page_count")) * PAGE);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // At 630438d the setting error is a DiskBudgetError, so "refused for space"
  // cannot be told from "the setting is wrong".
  it("an invalid setting is its own error, not a refusal for space", () => {
    let err: unknown = null;
    try {
      parseDiskBudget("large");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(DiskBudgetError);
    expect((err as { code?: string }).code).toBe("DISK_BUDGET_SETTING");
    expect((err as Error).message).toMatch(/Invalid retention.disk_budget/);
  });
});

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

describe("transactions on two handles", () => {
  // At 630438d "inside a transaction" is one flag for the whole async stack: a
  // first transaction on handle B started inside one on handle A is treated as
  // nested, so it becomes a savepoint inside whatever B is doing on another
  // stack, and B's rollback takes it away.
  it("a transaction on another handle is its own transaction, not part of whatever that handle is doing", async () => {
    const a = openDatabase(path.join(scratch, "a.db"));
    const b = openDatabase(path.join(scratch, "b.db"));
    try {
      await a.exec("CREATE TABLE t(x)");
      await b.exec("CREATE TABLE t(x)");
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let entered!: () => void;
      const inside = new Promise<void>((r) => (entered = r));
      const other = withTransaction(b, async () => {
        await b.prepare("INSERT INTO t VALUES ('other stack')").run();
        entered();
        await gate;
        throw new Error("the other stack rolls back");
      }).catch(() => undefined);
      await inside;
      const mine = withTransaction(a, async () => {
        await a.prepare("INSERT INTO t VALUES ('a')").run();
        await withTransaction(b, async () => {
          await b.prepare("INSERT INTO t VALUES ('mine')").run();
        });
      });
      await new Promise((r) => setImmediate(r));
      release();
      await Promise.all([other, mine]);
      const rows = (await b.prepare("SELECT x FROM t").all()) as Array<{ x: string }>;
      expect(rows.map((r) => r.x)).toEqual(["mine"]);
    } finally {
      await closeDatabase(a);
      await closeDatabase(b);
    }
  });
});

// ---------------------------------------------------------------------------
// Copy at the budget
// ---------------------------------------------------------------------------

describe("copy at the budget", () => {
  // At 630438d the file's whole transaction rolls back (0 rows). Under the v3
  // design the per-line check passes, the line's second or third event is then
  // refused inside the transaction by `insertEvent`'s own check, and the file
  // still rolls back whole (probe c3a/multievent.mjs: 0 rows on every pass).
  it("a transcript whose lines map to several events keeps whole lines up to the budget", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 11);
      const id = transcript("sess-alex-blocks", 120, { blocks: 3, bytes: 1500 });
      const err = await copy(db);
      const rows = await linesOf(db, id);
      expect(rows).toBeGreaterThan(0);
      expect(rows % 3).toBe(0);
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(await usedPages(db)).toBeGreaterThanOrEqual(Math.ceil(BUDGET / PAGE));
    } finally {
      await closeDatabase(db);
    }
  }, 180_000);

  // At 630438d the first pass keeps nothing (whole-file rollback). Under the v3
  // design the resume offset was summed from decoded text, so each invalid
  // UTF-8 sequence before the stop moved it one byte too far and the next line
  // was read from its second byte and dropped (probe c3a/offset.mjs).
  it("a copy stopped at the budget resumes at the exact next line, even after invalid UTF-8", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 12);
      const name = "sess-alex-bytes";
      const id = transcript(name, 300, {
        raw: (i) =>
          i % 5 === 0
            ? Buffer.concat([
                Buffer.from(`{"type":"user","sessionId":"${name}","uuid":"${name}-${i}","message":{"role":"user","content":"Alex cut `),
                Buffer.from([0xe2, 0x82]),
                Buffer.from(` ${prose(700_000 + i, 1000)}"}}`),
              ])
            : null,
      });
      const first = await copy(db);
      const kept = await linesOf(db, id);
      expect(kept).toBeGreaterThan(0);
      expect(kept).toBeLessThan(300);
      expect(first).toBeInstanceOf(DiskBudgetError);
      // The person raises the limit; the next pass takes the rest.
      await applySqliteDiskBudget(db, 64 * MiB);
      bindDiskBudget(db, { bytes: 64 * MiB, keepPerSession: KEEP });
      expect(await copy(db)).toBeNull();
      const uuids = (await db
        .prepare("SELECT metadata FROM session_events WHERE client_session_id = ?")
        .all(id)) as Array<{ metadata: string | null }>;
      expect(uuids).toHaveLength(300);
    } finally {
      await closeDatabase(db);
    }
  }, 180_000);

  // At 630438d the oversized line fails as raw "database or disk is full", the
  // file rolls back, and the walk stops there. Under v3 the pass stopped at the
  // first still-refused file, so one line that can never fit held back every
  // later file (3a-F6).
  it("one line too big for the room under the hard limit waits without holding back other files", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 13);
      // Larger than everything under the hard limit (budget + 4 MiB reserve).
      const big = transcript("a-sess-alex-big", 6, { raw: (i) => (i === 2 ? Buffer.from(JSON.stringify({ type: "user", sessionId: "a-sess-alex-big", uuid: "big-2", message: { role: "user", content: prose(1, RESERVE + 2 * MiB) } })) : null) });
      const small = transcript("b-sess-alex-small", 10, { seed: 400_000 });
      const err = (await copy(db)) as (Error & { kind?: string }) | null;
      expect(await linesOf(db, small)).toBe(10);
      expect(await linesOf(db, big)).toBe(2);
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.kind).toBe("ceiling");
    } finally {
      await closeDatabase(db);
    }
  }, 180_000);

  // At 630438d the first pass keeps nothing, so the whole file arrives after the
  // choice and every old line waits to be read. Under v3 the part copied before
  // the choice is skipped and the rest, copied later, waits (probe
  // c3a/skiplate.mjs: skipped 30, waiting 30).
  it("lines of a conversation copied after a history-window choice are skipped like the rest of it", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 14);
      const id = transcript("sess-alex-old", 300, { timestamp: "2020-03-01T10:00:00.000Z", seed: 600_000 });
      await copy(db);
      await recordSkippedByChoice(db, new Date(Date.UTC(2021, 0, 1)), "consolidate");
      await applySqliteDiskBudget(db, 64 * MiB);
      bindDiskBudget(db, { bytes: 64 * MiB, keepPerSession: KEEP });
      expect(await copy(db)).toBeNull();
      expect(await linesOf(db, id)).toBe(300);
      const q = async (where: string) =>
        ((await db
          .prepare(`SELECT COUNT(*) AS n FROM session_events e ${EXTRACT_WATERMARK_JOIN} WHERE e.client_session_id = ? AND ${where}`)
          .get(id)) as { n: number }).n;
      expect(await q(WAITING_SQL("e"))).toBe(0);
      expect(await q(SKIPPED_SQL("e"))).toBe(300);
    } finally {
      await closeDatabase(db);
    }
  }, 180_000);

  // At 630438d every refused walk re-runs the clean-up query and tries the
  // inserts again (and then fails on the checkpoint). A walk that finds the
  // store exactly as the last refusal left it must not scan the lines again:
  // at 100,000 lines one such scan costs seconds, and the server walks on
  // every tool call.
  it("a second refused walk with nothing changed reads no line rows", async () => {
    const db = await budgetStore();
    try {
      expect(await fillUntilRefused(db)).toBeInstanceOf(Error);
      transcript("sess-alex-wait", 20, { seed: 300_000 });
      const first = await copy(db);
      expect(first).toBeInstanceOf(Error);
      const { sql, value } = await recordStatements(db, () => copySources(db, [{ kind: "claude-code", home: claudeHome() }]));
      expect(sql.filter((s) => /\bsession_events\b/i.test(s))).toEqual([]);
      expect(value).toBeInstanceOf(DiskBudgetError);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Consolidate at the limit
// ---------------------------------------------------------------------------

describe("consolidate at the limit", () => {
  // At 630438d the copy step's refusal (a raw SQLite error) ends the run before
  // anything is read, although reading is how room is made.
  it("goes on to read after its copy step was refused, and reports the refusal", async () => {
    const db = await budgetStore();
    try {
      await fillUntilRefused(db);
      transcript("sess-alex-more", 20, { seed: 200_000 });
      const { provider, calls } = counting();
      const result = (await consolidate(
        db,
        provider as never,
        CONFIG,
        null,
        { copy: true, extract: true, integrate: false },
        { copy: () => copySources(db, [{ kind: "claude-code", home: claudeHome() }]) },
      ).then(
        (r) => r,
        (e: unknown) => e,
      )) as { diskBudget?: { kind?: string } } | Error;
      expect(result).not.toBeInstanceOf(Error);
      expect(calls()).toBeGreaterThan(0);
      expect((result as { diskBudget?: { kind?: string } }).diskBudget?.kind).toBe("lines");
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // At 630438d the run calls the model and then cannot save what it found.
  it("makes no model call when the room under the hard limit is too small to save anything", async () => {
    const db = await budgetStore();
    try {
      await fillUntilRefused(db);
      await fillToCeiling(db);
      const { provider, calls } = counting();
      const result = (await consolidate(db, provider as never, CONFIG, null, EXTRACT_ONLY).then(
        (r) => r,
        (e: unknown) => e,
      )) as { diskBudget?: { kind?: string } } | Error;
      expect(calls()).toBe(0);
      expect((result as { diskBudget?: { kind?: string } }).diskBudget?.kind).toBe("ceiling");
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // At 630438d the spend row's insert fails at the limit and is swallowed
  // ("spend is derived"), so a billed run is not counted.
  it("records the spend of a run that filled the store", async () => {
    const db = await budgetStore();
    try {
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      for (let i = 0; i < 5; i++) {
        await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: `Alex line ${i}` });
      }
      const { provider } = counting(async () => {
        await fillToCeiling(db);
      });
      const billed = {
        ...provider,
        takeUsage: () => ({
          calls: 1,
          elapsed_ms: 1,
          stages: { extract: { provider: "fake", model: `m-${"x".repeat(20_000)}`, calls: 1, elapsed_ms: 1 } },
        }),
      };
      await consolidate(db, billed as never, CONFIG, null, EXTRACT_ONLY).catch(() => undefined);
      const row = (await db.prepare("SELECT COUNT(*) AS n FROM intelligence_runs").get()) as { n: number };
      expect(row.n).toBe(1);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Postgres
// ---------------------------------------------------------------------------

describe("the limit on Postgres", () => {
  // At 630438d the Postgres guard deletes read lines and then refuses anyway:
  // deleting rows does not lower pg_database_size.
  it("refuses new lines without deleting any, and says only that the database is at its budget", async () => {
    const db = await openPgliteDatabase();
    try {
      const session = await createSession(db, { source_tool: "test", project: null });
      for (let i = 0; i < 120; i++) {
        await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content: `Alex ${i} ${prose(i, 300)}` });
      }
      await advanceExtractMarksToCurrentMax(db);
      expect((await prunableEvents(db, KEEP)).events).toBeGreaterThan(0);
      const before = await linesOf(db, session.id);
      bindDiskBudget(db, { bytes: 1, keepPerSession: KEEP });
      const err = (await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content: "Alex moved the Acme demo." }).then(
        () => null,
        (e: unknown) => e,
      )) as Error | null;
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(await linesOf(db, session.id)).toBe(before);
      expect(err?.message).toMatch(/^The database is at its disk budget \(.+ of 1 B\), so new lines are not being saved\.$/);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// The facts and the sentence
// ---------------------------------------------------------------------------

type Facts = Record<string, unknown>;

function facts(over: Facts = {}): Facts {
  return {
    dialect: "sqlite",
    kind: "lines",
    budgetBytes: 2 * MiB,
    reserveBytes: 4 * MiB,
    ceilingBytes: 6 * MiB,
    usedBytes: 2 * MiB,
    roomBytes: 4 * MiB,
    linesAllowed: false,
    reclaimable: { events: 0, bytes: 0 },
    skipped: { events: 0, bytes: 0 },
    waiting: 0,
    totalLines: 0,
    keepPerSession: KEEP,
    ...over,
  };
}

describe("the sentence", () => {
  // At 630438d the sentence takes { budgetBytes, storeBytes, reclaimable },
  // says "raw events" and names `facthouse prune --apply --vacuum`.
  it("is built from the facts only, in one head and at most one clause", () => {
    const say = budget.diskBudgetRefusedMessage as unknown as (f: Facts) => string;
    const cases: Array<[Facts, string]> = [
      [
        facts({ reclaimable: { events: 12, bytes: 1 * MiB }, totalLines: 300, waiting: 40 }),
        "The store is at its disk budget (2 MB used of 2 MB), so new lines are not being saved; 4 MB of the 4 MB kept above it for facts and clean-up is still free. 12 lines already read can be removed (1 MB of text).",
      ],
      [
        facts({ skipped: { events: 30, bytes: 1 * MiB }, totalLines: 300, waiting: 40 }),
        "The store is at its disk budget (2 MB used of 2 MB), so new lines are not being saved; 4 MB of the 4 MB kept above it for facts and clean-up is still free. 30 lines skipped by a history window take up 1 MB of text; they are kept until deleted on request.",
      ],
      [
        facts({ totalLines: 300, waiting: 1 }),
        "The store is at its disk budget (2 MB used of 2 MB), so new lines are not being saved; 4 MB of the 4 MB kept above it for facts and clean-up is still free. None of the 300 lines it holds can be removed automatically; 1 line is waiting to be read.",
      ],
      [
        facts({ kind: "ceiling", usedBytes: 1 * MiB, roomBytes: 5 * MiB, linesAllowed: true, totalLines: 300, waiting: 40 }),
        "A write needed more room than is left under the store's hard limit (1 MB used of 6 MB: the disk budget of 2 MB plus 4 MB kept for facts and clean-up), so it was not saved. None of the 300 lines it holds can be removed automatically; 40 lines are waiting to be read.",
      ],
      [
        facts({ dialect: "postgres", reserveBytes: null, ceilingBytes: null, roomBytes: null, usedBytes: 3 * MiB, reclaimable: { events: 12, bytes: MiB } }),
        "The database is at its disk budget (3 MB of 2 MB), so new lines are not being saved.",
      ],
    ];
    for (const [f, want] of cases) {
      const text = say(f);
      expect(text).toBe(want);
      expect(text).not.toMatch(/\bevents?\b|facthouse |--/);
    }
  });

  // At 630438d the constructor takes a message, so an error that never got its
  // facts reads as whatever was passed ("lines").
  it("an error that has not been measured yet still reads as a plain sentence", () => {
    const Ctor = DiskBudgetError as unknown as new (kind: string, at: { dialect: string; budgetBytes: number }) => Error & {
      facts: unknown;
    };
    const lines = new Ctor("lines", { dialect: "sqlite", budgetBytes: 2 * MiB });
    expect(lines.facts).toBeNull();
    expect(lines.message).toBe("The store is at its disk budget of 2 MB, so new lines are not being saved.");
    expect(new Ctor("ceiling", { dialect: "sqlite", budgetBytes: 2 * MiB }).message).toBe(
      "A write needed more room than is left under the store's hard limit, so it was not saved.",
    );
    expect(new Ctor("lines", { dialect: "postgres", budgetBytes: 2 * MiB }).message).toBe(
      "The database is at its disk budget of 2 MB, so new lines are not being saved.",
    );
  });

  // At 630438d after-run results carry no disk-budget facts, so nothing is
  // said. The design adds one line; keyed on its text, the server's moment log
  // would print it again whenever a number in it changed (3b-F6).
  it("a server moment says the limit once while it stays in the same state", () => {
    const written: string[] = [];
    const log = createMomentLog((t) => written.push(t));
    const scope = { steps: { copy: true, extract: true, integrate: true }, extractLimit: undefined, choice: "run" as const };
    const base = { eventsRemaining: 0, eventsExamined: 0, pendingFacts: 0 };
    log(afterRunLines({ ...base, diskBudget: facts({ usedBytes: 2 * MiB, totalLines: 300, waiting: 1 }) } as never, scope, scratch));
    log(afterRunLines({ ...base, diskBudget: facts({ usedBytes: 2.1 * MiB, roomBytes: 3.9 * MiB, totalLines: 310, waiting: 2 }) } as never, scope, scratch));
    expect(written.filter((t) => /disk budget/.test(t))).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// get_stats
// ---------------------------------------------------------------------------

describe("get_stats and the limit", () => {
  const limitOf = (s: unknown) => (s as { store?: { limit?: Record<string, unknown> } }).store?.limit;

  // At 630438d get_stats has no `store.limit`, so a person who only has the MCP
  // tools cannot see that new lines are refused. The counts it needs are the
  // ones get_stats already measures (one clean-up count, one waiting count), so
  // the limit adds page reads only.
  it("reports the limit from the pages, and adds no line scan of its own", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 21);
      const below = await recordStatements(db, () => getStats(db));
      const ranked = (sql: string[]) => sql.filter((s) => /ROW_NUMBER\(\)/i.test(s)).length;
      expect(ranked(below.sql)).toBeLessThanOrEqual(1);
      const l1 = limitOf(below.value);
      expect(l1).toBeDefined();
      expect(l1?.lines_refused).toBe(false);
      await fillUntilRefused(db);
      const at = limitOf(await getStats(db));
      const maxPages = await pragmaRead(db, "max_page_count");
      expect(at).toEqual({
        budget_bytes: BUDGET,
        used_bytes: (await usedPages(db)) * PAGE,
        reserve_bytes: maxPages * PAGE - BUDGET,
        ceiling_bytes: maxPages * PAGE,
        room_bytes: (maxPages - (await usedPages(db))) * PAGE,
        lines_refused: true,
      });
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // At 630438d there is no `store.limit` and no refusal facts. After a person
  // lowers the limit below the file, SQLite keeps the hard limit at the file's
  // size: the facts must be that enforced limit, not budget + reserve (3b-F3,
  // probe c3b/lowered.mjs).
  it("after the limit is lowered below the file, reports the hard limit that is enforced", async () => {
    const db = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      const session = await createSession(db, { source_tool: "test", project: null });
      await withTransaction(db, async () => {
        for (let i = 0; i < 1500; i++) {
          await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content: `Alex ${i} ${"z".repeat(6000)}` });
        }
      });
      await applySqliteDiskBudget(db, 1 * MiB);
      bindDiskBudget(db, { bytes: 1 * MiB, keepPerSession: KEEP });
      const maxPages = await pragmaRead(db, "max_page_count");
      // Precondition: the file is larger than budget + reserve, so SQLite kept its size as the limit.
      expect(maxPages * PAGE).toBeGreaterThan(5 * MiB);
      const limit = limitOf(await getStats(db));
      expect(limit?.ceiling_bytes).toBe(maxPages * PAGE);
      expect(limit?.reserve_bytes).toBe(maxPages * PAGE - 1 * MiB);
      expect(limit?.lines_refused).toBe(true);
      const err = (await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content: "Alex moved the Acme demo." }).then(
        () => null,
        (e: unknown) => e,
      )) as (Error & { facts?: { ceilingBytes?: number; reserveBytes?: number } | null }) | null;
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.facts?.ceilingBytes).toBe(maxPages * PAGE);
      expect(err?.facts?.reserveBytes).toBe(maxPages * PAGE - 1 * MiB);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});
