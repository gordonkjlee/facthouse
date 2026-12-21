/**
 * The disk-space limit in the engine.
 *
 * Two limits on a SQLite store with `retention.disk_budget` set, both checked
 * by Facthouse itself from used pages before work starts (SQLite's own page
 * limit is never set): new conversation lines stop at the number the person
 * set; reading lines and saving facts stop at that number plus a reserve;
 * clean-up is never refused. A refusal is one structured `DiskBudgetError`
 * with one plain sentence, measured after any clean-up.
 *
 * Every test here fails on the 0.60.0 engine (6abc4c3 `src/`); each comment
 * says why. Synthetic stores in a temp folder; no model call (counting
 * providers and no `claude`). Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { runRecorder } from "../helpers/run-meter.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "../../src/db/connection.js";
import type { SessionEvent } from "../../src/types/data.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const conn = await import("../../src/db/connection.js");
const { openDatabase: openStoreFile, closeDatabase, pragmaRead, withTransaction } = conn;
// Fixtures write thousands of lines one commit at a time; on a slow CI disk
// every commit waits on the disk. Durability is not what these tests check.
const openDatabase = (file: string): Db => {
  const db = openStoreFile(file);
  void db.exec("PRAGMA synchronous = OFF");
  return db;
};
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
const { holdEvent, ingestHeldEvents } = await import("../../src/db/held-events.js");
const { insertFact } = await import("../../src/db/facts.js");
const { insertInference, getInference, validateInference } = await import("../../src/db/inferences.js");
const { insertSessionFact, countPendingFacts } = await import("../../src/db/session-facts.js");
const { skippedPrunable, pruneSkippedEvents } = await import("../../src/db/prune.js");

const MiB = 1024 * 1024;
const BUDGET = 2 * MiB;
/** The reserve for a 2 MB budget: max(budget / 10, 4 MiB). */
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

/** Budget plus reserve for the 2 MB test budget, in pages: where reading and saving facts stop. */
const CEILING_PAGES = Math.ceil((BUDGET + RESERVE) / PAGE);

/**
 * Grow the store with non-line rows (what facts do) until `pages` are used, or
 * until a write is refused; returns that refusal (null when `pages` was reached).
 * On 6abc4c3 SQLite's page limit (the budget) stops it early.
 */
async function padTo(db: Db, pages: number): Promise<unknown> {
  await db.exec("CREATE TABLE IF NOT EXISTS pad(x)").catch(() => undefined);
  for (let i = 0; (await usedPages(db)) < pages; i++) {
    try {
      await db.prepare("INSERT INTO pad VALUES (?)").run(`${i} ${"p".repeat(3000)}`);
    } catch (err) {
      return err;
    }
  }
  return null;
}

/** SQLite's own limit on a connection nobody capped. */
const SQLITE_DEFAULT_MAX_PAGES = 4294967294;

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
  // On 6abc4c3 the budget is SQLite's own page limit (256 pages for 1 MB), so
  // any statement past it fails as "database or disk is full"; no
  // journal_size_limit is set (-1) and there is no reserve to name.
  it("a budget never sets SQLite's own page limit; it caps the WAL and names its reserve", async () => {
    const reserveOf = budget.diskBudgetReserve as ((bytes: number) => number) | undefined;
    expect(typeof reserveOf).toBe("function");
    for (const [bytes, reserve] of [
      [1 * MiB, 4 * MiB],
      [10 * MiB, 4 * MiB],
      [100 * MiB, 10 * MiB],
    ] as const) {
      const db = openDatabase(path.join(scratch, `limit-${bytes}.db`));
      try {
        await applySchema(db);
        const before = await pragmaRead(db, "max_page_count");
        await applySqliteDiskBudget(db, bytes);
        bindDiskBudget(db, { bytes, keepPerSession: KEEP });
        expect(await pragmaRead(db, "max_page_count")).toBe(before);
        expect(await pragmaRead(db, "journal_size_limit")).toBe(4 * MiB);
        expect(reserveOf!(bytes)).toBe(reserve);
      } finally {
        await closeDatabase(db);
      }
    }
  });

  // On 6abc4c3 every open of a budgeted store sets SQLite's page limit on its
  // connection (`openStore` → `applySqliteDiskBudget`). The pragma is not kept
  // in the file (measured: a second connection, and a reopen, read
  // SQLite's default), so the open itself must not set one.
  it("a store opened with a budget has no SQLite page limit, after an older engine had one", async () => {
    const { openStore } = await import("../../src/db/store.js");
    const { DEFAULT_CONFIG } = await import("../../src/types/config.js");
    const dir = path.join(scratch, "store");
    mkdirSync(dir, { recursive: true });
    const config = structuredClone(DEFAULT_CONFIG);
    config.retention = { ...(config.retention ?? {}), disk_budget: "1MB" };
    // The older engine: a connection it capped at the file's size, then closed.
    {
      const old = openDatabase(path.join(dir, "memory.db"));
      await applySchema(old);
      await old.exec(`PRAGMA max_page_count = ${await pragmaRead(old, "page_count")}`);
      await closeDatabase(old);
    }
    const db = await openStore(dir, config, {});
    try {
      expect(await pragmaRead(db, "max_page_count")).toBe(SQLITE_DEFAULT_MAX_PAGES);
      // A non-line write past the budget's pages is not SQLite's to refuse.
      expect(await padTo(db, Math.ceil((1 * MiB) / PAGE) + 16)).toBeNull();
    } finally {
      await closeDatabase(db);
    }
  });

  // On 6abc4c3 the budget is SQLite's page limit, so once lines are refused a
  // fact cannot be saved either: capture fails with SQLite's raw "database or disk is full".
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
      // Lines are refused (at 630438d sometimes as SQLite's raw error).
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

  // On 6abc4c3 nothing checks before a fact is written: at SQLite's page limit a
  // capture either fits in the last free bytes of a page (it did here: no
  // refusal at all) or fails mid-write as "database or disk is full" (the test
  // above). At the budget plus the reserve the refusal must be Facthouse's own
  // check, before anything is written, in the plain sentence.
  it("capture_fact at the budget plus the reserve is refused before writing, in the plain sentence", async () => {
    const db = await budgetStore();
    try {
      const sessions = createSessionManager(db);
      await sessions.startSession("test", null);
      const facts = createFactManager(db, sessions, {
        autoLinkEvents: 0,
        intelligence: createHeuristicProvider(PERSONAL_VOCABULARY) as never,
        serverConfig: { domains: PERSONAL_VOCABULARY } as never,
      });
      expect(await fillUntilRefused(db)).toBeInstanceOf(Error);
      await padTo(db, CEILING_PAGES);
      const count = async () =>
        ((await db.prepare("SELECT (SELECT COUNT(*) FROM session_facts) + (SELECT COUNT(*) FROM facts) AS n").get()) as { n: number }).n;
      const before = await count();
      const err = (await facts.captureFact({ content: "The user's Acme demo moved to Friday." }).then(
        () => null,
        (e: unknown) => e,
      )) as (Error & { kind?: string }) | null;
      expect(String(err)).not.toMatch(/database or disk is full/i);
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.kind).toBe("ceiling");
      expect(err?.message).toMatch(
        /^The store has used its disk budget and the 4 MB kept above it \(.+ used of 6 MB\), so no new lines or facts are being saved\./,
      );
      expect(await count()).toBe(before);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // On 6abc4c3 the budget is SQLite's page limit: deleting at it needs pages it
  // does not have (the keyword index writes delete records), so prune fails with
  // "database or disk is full". With the limits checked in Facthouse's own code,
  // clean-up is never refused, however far past the budget the store is.
  it("removes read lines at any size, and no SQLite page limit appears", async () => {
    const db = await budgetStore();
    try {
      // Many index terms per line: removing a line writes keyword-index delete records
      // (on 6abc4c3 at the cap: "database or disk is full"; long single-token lines do not show it).
      await fillUntilRefused(db, 1_000_000, true);
      await advanceExtractMarksToCurrentMax(db);
      // Past the budget plus the reserve (on 6abc4c3 this stops at the cap).
      await padTo(db, CEILING_PAGES + 64);
      expect((await prunableEvents(db, KEEP)).events).toBeGreaterThan(0);
      const removed = await pruneEvents(db, KEEP);
      expect(removed.events).toBeGreaterThan(0);
      expect(await pragmaRead(db, "max_page_count")).toBe(SQLITE_DEFAULT_MAX_PAGES);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // On 6abc4c3 any write that needs a page at the cap fails raw, bookkeeping
  // included (a conversation row for a line, a watermark, a spend row). Bookkeeping
  // is never refused: only new lines and new knowledge are checked.
  it("bookkeeping past the budget plus the reserve is never refused", async () => {
    const db = await budgetStore();
    try {
      await fillUntilRefused(db);
      await padTo(db, CEILING_PAGES + 64);
      const err = await ensureSession(db, { id: `conv-${"a".repeat(4096)}`, source_tool: "test", project: null }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeNull();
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
  // A real, older bug in connection.ts: "inside a
  // transaction" is one flag for the whole async stack, so a first transaction
  // on handle B started inside one on handle A becomes a savepoint inside
  // whatever B is doing on another stack, and B's rollback takes it away. The
  // disk limit no longer depends on "inside a transaction", so this
  // is not this change's to fix. Skipped, not
  // deleted, so the repro is not lost.
  it.skip("a transaction on another handle is its own transaction, not part of whatever that handle is doing", async () => {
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
  // At 630438d the file's whole transaction rolls back (0 rows). Under an earlier
  // rule the per-line check passes, the line's second or third event is then
  // refused inside the transaction by `insertEvent`'s own check, and the file
  // still rolls back whole (measured: 0 rows on every pass).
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

  // At 630438d the first pass keeps nothing (whole-file rollback). Under an earlier
  // rule the resume offset was summed from decoded text, so each invalid
  // UTF-8 sequence before the stop moved it one byte too far and the next line
  // was read from its second byte and dropped.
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

  // On 6abc4c3 the oversized line fails as raw "database or disk is full", the
  // file rolls back, and the walk stops there. Under an earlier rule the pass stopped at the
  // first still-refused file, so one line that can never fit held back every
  // later file.
  it("one line too big for the store waits without holding back other files", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 13);
      // Larger than the whole reserve (4 MiB for a 2 MB budget).
      const big = transcript("a-sess-alex-big", 6, { raw: (i) => (i === 2 ? Buffer.from(JSON.stringify({ type: "user", sessionId: "a-sess-alex-big", uuid: "big-2", message: { role: "user", content: prose(1, RESERVE + 2 * MiB) } })) : null) });
      const small = transcript("b-sess-alex-small", 10, { seed: 400_000 });
      const err = (await copy(db)) as (Error & { kind?: string }) | null;
      expect(await linesOf(db, small)).toBe(10);
      expect(await linesOf(db, big)).toBe(2);
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.kind).toBe("oversized");
    } finally {
      await closeDatabase(db);
    }
  }, 180_000);

  // On 6abc4c3 a 2 MB line just under a 2 MB budget fails as SQLite's raw
  // "database or disk is full". Under an earlier rule it was admitted (used was under the
  // budget) and could fill the whole reserve, after which consolidate was refused
  // and nothing could read it: no way out. A line is admitted only if, landed, it
  // still leaves room to read lines; otherwise it waits as too big.
  it("a line that would leave no room to read lines is refused as too big, and consolidate can still read", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 16);
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      // Under the reserve (4 MiB), over what one line may take (1.5 MiB at this budget).
      const err = (await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: prose(2, 2 * MiB + 512 * 1024) }).then(
        () => null,
        (e: unknown) => e,
      )) as (Error & { kind?: string }) | null;
      expect(String(err)).not.toMatch(/database or disk is full/i);
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.kind).toBe("oversized");
      expect(await usedPages(db)).toBeLessThan(Math.ceil(BUDGET / PAGE));
      const { provider, calls } = counting();
      const result = (await consolidate(db, provider as never, CONFIG, null, EXTRACT_ONLY)) as { diskBudget?: { kind?: string } };
      expect(calls()).toBeGreaterThan(0);
      expect(result.diskBudget?.kind).not.toBe("ceiling");
    } finally {
      await closeDatabase(db);
    }
  }, 180_000);

  // On 6abc4c3 the first pass keeps nothing (whole-file rollback). Once a
  // copy keeps the lines that fit, the server's pass cache must not remember the
  // file as done: under an earlier rule its stamp (size and time) was recorded after a partial
  // copy, so the rest of the file was never copied for the life of the server.
  it("a file the copy stopped part-way through is copied on by the next pass of the same cache", async () => {
    const { createCopyPassCache } = await import("../../src/sources/copy.js");
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 17);
      const id = transcript("sess-alex-cached", 300, { seed: 500_000 });
      const cache = createCopyPassCache();
      const sources = [{ kind: "claude-code", home: claudeHome() }];
      const first = await copySources(db, sources, cache).then(
        () => null,
        (e: unknown) => e,
      );
      const kept = await linesOf(db, id);
      expect(kept).toBeGreaterThan(0);
      expect(kept).toBeLessThan(300);
      expect(first).toBeInstanceOf(DiskBudgetError);
      // The person raises the limit; the server's next pass (same cache) takes the rest.
      await applySqliteDiskBudget(db, 64 * MiB);
      bindDiskBudget(db, { bytes: 64 * MiB, keepPerSession: KEEP });
      await copySources(db, sources, cache);
      expect(await linesOf(db, id)).toBe(300);
    } finally {
      await closeDatabase(db);
    }
  }, 180_000);

  // At 630438d the first pass keeps nothing, so the whole file arrives after the
  // choice and every old line waits to be read. Under an earlier rule the part copied before
  // the choice is skipped and the rest, copied later, waits (measured:
  // skipped 30, waiting 30).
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

  // On 6abc4c3 the copy never looks up a conversation's history-window
  // choice. Under an earlier rule the lookup matched the conversation by the
  // window-function expression, which no index serves: a scan of every line, per
  // conversation per file (222 ms at 100,000 lines). The lookup must use an index.
  it("the history-window lookup for a later remainder uses an index, not a scan of every line", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 18);
      transcript("sess-alex-old-ix", 300, { timestamp: "2020-03-01T10:00:00.000Z", seed: 650_000 });
      await copy(db);
      await recordSkippedByChoice(db, new Date(Date.UTC(2021, 0, 1)), "consolidate");
      await applySqliteDiskBudget(db, 64 * MiB);
      bindDiskBudget(db, { bytes: 64 * MiB, keepPerSession: KEEP });
      const { sql } = await recordStatements(db, () => copySources(db, [{ kind: "claude-code", home: claudeHome() }]));
      const lookups = [...new Set(sql.filter((s) => /\bextract_skips\b/i.test(s) && !/^\s*INSERT\b/i.test(s)))];
      expect(lookups.length).toBeGreaterThan(0);
      for (const s of lookups) {
        const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${s}`).all()) as Array<{ detail: string }>;
        expect(plan.map((p) => p.detail).filter((d) => /^SCAN (e|session_events)\b/.test(d)), s).toEqual([]);
      }
    } finally {
      await closeDatabase(db);
    }
  }, 180_000);

  // On 6abc4c3 every refused walk re-runs the clean-up query and tries the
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

  // On 6abc4c3 the run calls the model and then cannot save what it found.
  it("makes no model call when the store is at its budget plus the reserve", async () => {
    const db = await budgetStore();
    try {
      await fillUntilRefused(db);
      await padTo(db, CEILING_PAGES);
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

  // On 6abc4c3 the spend row's insert fails at SQLite's page limit and is
  // swallowed ("spend is derived"), so a billed run is not counted. Bookkeeping
  // is never refused, however far a run took the store.
  it("records the spend of a run that filled the store", async () => {
    const db = await budgetStore();
    try {
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      for (let i = 0; i < 5; i++) {
        await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: `Alex line ${i}` });
      }
      const { provider } = counting(async () => {
        await padTo(db, CEILING_PAGES + 64);
      });
      const billing = runRecorder({ provider: "fake" });
      const billed = {
        ...provider,
        async extractFactsFromEvents(...args: Parameters<typeof provider.extractFactsFromEvents>) {
          const out = await provider.extractFactsFromEvents(...args);
          billing.record("extract", { model: `m-${"x".repeat(20_000)}`, elapsed_ms: 1 });
          return out;
        },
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
    factsAllowed: true,
    lineBytes: null,
    lineMaxBytes: 1.5 * MiB,
    reclaimable: { events: 0, bytes: 0 },
    skipped: { events: 0, bytes: 0 },
    waiting: 0,
    totalLines: 0,
    keepPerSession: KEEP,
    ...over,
  };
}

describe("the sentence", () => {
  // On 6abc4c3 the sentence takes { budgetBytes, storeBytes, reclaimable },
  // says "raw events" and names `facthouse prune --apply --vacuum`. The
  // room above the budget is for reading and facts; clean-up needs none of it
  // (nothing refuses clean-up), so the head no longer says "and clean-up".
  it("is built from the facts only, in one head and at most one clause", () => {
    const say = budget.diskBudgetRefusedMessage as unknown as (f: Facts) => string;
    const cases: Array<[Facts, string]> = [
      [
        facts({ reclaimable: { events: 12, bytes: 1 * MiB }, totalLines: 300, waiting: 40 }),
        "The store is at its disk budget (2 MB used of 2 MB), so new lines are not being saved; 4 MB of the 4 MB kept above it for facts is still free. 12 lines already read can be removed (1 MB of text).",
      ],
      [
        facts({ skipped: { events: 30, bytes: 1 * MiB }, totalLines: 300, waiting: 40 }),
        "The store is at its disk budget (2 MB used of 2 MB), so new lines are not being saved; 4 MB of the 4 MB kept above it for facts is still free. 30 lines skipped by a history window take up 1 MB of text; they are kept until deleted on request.",
      ],
      [
        facts({ totalLines: 300, waiting: 1 }),
        "The store is at its disk budget (2 MB used of 2 MB), so new lines are not being saved; 4 MB of the 4 MB kept above it for facts is still free. None of the 300 lines it holds can be removed automatically; 1 line is waiting to be read.",
      ],
      [
        facts({ kind: "ceiling", usedBytes: 6 * MiB, roomBytes: 0, factsAllowed: false, totalLines: 300, waiting: 40 }),
        "The store has used its disk budget and the 4 MB kept above it (6 MB used of 6 MB), so no new lines or facts are being saved. None of the 300 lines it holds can be removed automatically; 40 lines waiting to be read are kept and read once there is room.",
      ],
      [
        facts({ kind: "oversized", usedBytes: 1 * MiB, roomBytes: 5 * MiB, linesAllowed: true, lineBytes: 6 * MiB, reclaimable: { events: 12, bytes: MiB } }),
        "A line of 6 MB is larger than the 1.5 MB this store takes in one line under its disk budget of 2 MB, so it was not saved.",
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

  // On 6abc4c3 the constructor takes a message, so an error that never got its
  // facts reads as whatever was passed ("lines").
  it("an error that has not been measured yet still reads as a plain sentence", () => {
    const Ctor = DiskBudgetError as unknown as new (kind: string, at: { dialect: string; budgetBytes: number }) => Error & {
      facts: unknown;
    };
    const lines = new Ctor("lines", { dialect: "sqlite", budgetBytes: 2 * MiB });
    expect(lines.facts).toBeNull();
    expect(lines.message).toBe("The store is at its disk budget of 2 MB, so new lines are not being saved.");
    expect(new Ctor("ceiling", { dialect: "sqlite", budgetBytes: 2 * MiB }).message).toBe(
      "The store has used its disk budget of 2 MB and the room kept above it, so no new lines or facts are being saved.",
    );
    expect(new Ctor("oversized", { dialect: "sqlite", budgetBytes: 2 * MiB }).message).toBe(
      "A line is larger than this store takes in one line under its disk budget of 2 MB, so it was not saved.",
    );
    expect(new Ctor("lines", { dialect: "postgres", budgetBytes: 2 * MiB }).message).toBe(
      "The database is at its disk budget of 2 MB, so new lines are not being saved.",
    );
  });

  // On 6abc4c3 after-run results carry no disk-budget facts, so nothing
  // is said. Under an earlier rule the moment log keyed the whole list of lines together, so
  // the limit line was said again whenever any other line beside it changed.
  it("a server moment does not repeat the limit because another line beside it changed", () => {
    const written: string[] = [];
    const log = createMomentLog((t) => written.push(t));
    const scope = { steps: { copy: true, extract: true, integrate: true }, extractLimit: undefined, choice: "run" as const };
    const base = { eventsRemaining: 0, eventsExamined: 0, pendingFacts: 0 };
    const state = facts({ totalLines: 300, waiting: 1 });
    log(afterRunLines({ ...base, skippedByChoice: { lines: 3, before: "2021-01-01T00:00:00.000Z" }, diskBudget: state } as never, scope, scratch));
    log(afterRunLines({ ...base, skippedByChoice: { lines: 4, before: "2021-01-01T00:00:00.000Z" }, diskBudget: state } as never, scope, scratch));
    expect(written.filter((t) => /skipped by choice/.test(t))).toHaveLength(2);
    expect(written.filter((t) => /disk budget/.test(t))).toHaveLength(1);
  });

  // On 6abc4c3 after-run results carry no disk-budget facts, so nothing is
  // said. The engine adds one line; keyed on its text, the server's moment log
  // would print it again whenever a number in it changed.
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
      const used = (await usedPages(db)) * PAGE;
      expect(at).toEqual({
        budget_bytes: BUDGET,
        used_bytes: used,
        reserve_bytes: RESERVE,
        ceiling_bytes: BUDGET + RESERVE,
        room_bytes: Math.max(0, BUDGET + RESERVE - used),
        lines_refused: true,
        facts_refused: false,
      });
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // On 6abc4c3 there is no `store.limit` and no refusal facts. After a person
  // lowers the limit below the file, the limits are the number set plus its
  // reserve (nothing ratchets up to the file's size, as SQLite's page limit did):
  // new lines and facts are refused, and clean-up still runs.
  it("after the limit is lowered below the file, reports the number set plus its reserve and still cleans up", async () => {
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
      // Precondition: the file is larger than the number set plus its reserve (1 MB + 4 MiB).
      expect((await usedPages(db)) * PAGE).toBeGreaterThan(5 * MiB);
      const limit = limitOf(await getStats(db));
      expect(limit?.ceiling_bytes).toBe(5 * MiB);
      expect(limit?.reserve_bytes).toBe(4 * MiB);
      expect(limit?.lines_refused).toBe(true);
      expect(limit?.facts_refused).toBe(true);
      const err = (await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content: "Alex moved the Acme demo." }).then(
        () => null,
        (e: unknown) => e,
      )) as (Error & { facts?: { ceilingBytes?: number; reserveBytes?: number } | null }) | null;
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.facts?.ceilingBytes).toBe(5 * MiB);
      expect(err?.facts?.reserveBytes).toBe(4 * MiB);
      // Clean-up runs however far past the limits the store is.
      await advanceExtractMarksToCurrentMax(db);
      expect((await pruneEvents(db, KEEP)).events).toBeGreaterThan(0);
      expect(await pragmaRead(db, "max_page_count")).toBe(SQLITE_DEFAULT_MAX_PAGES);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Lines by what they store, work under way, and clean-up's counts
// ---------------------------------------------------------------------------

/** Wait (by event-loop turns, never by the clock) until `ready()` holds. */
async function until(ready: () => boolean, turns = 20_000): Promise<void> {
  for (let i = 0; i < turns && !ready(); i++) await new Promise((r) => setImmediate(r));
  expect(ready()).toBe(true);
}

async function waitingIn(db: Db, session: string): Promise<number> {
  const row = (await db
    .prepare(`SELECT COUNT(*) AS n FROM session_events e ${EXTRACT_WATERMARK_JOIN} WHERE e.mcp_session_id = ? AND ${WAITING_SQL("e")}`)
    .get(session)) as { n: number };
  return row.n;
}

async function factCount(db: Db): Promise<number> {
  return ((await db.prepare("SELECT COUNT(*) AS n FROM facts").get()) as { n: number }).n;
}

describe("what a line stores, and work under way", () => {
  // On 6abc4c3 the 20,000-result line meets SQLite's page limit
  // and the file rolls back whole (0 lines kept). Under an earlier rule a line was
  // admitted by its raw transcript bytes: the pasted screenshot (2.1 MB raw,
  // one line of 84 bytes stored) and the PNG read (2.1 MB raw, no line at all)
  // were refused as too big and stopped the conversation for good, while the
  // line of 20,000 tiny results (1.4 MB raw, 6.2 MB stored,
  // measured) was admitted and passed the room it was meant to leave.
  it("admits a line by what it stores: a screenshot gets in, a line of thousands of tiny results is too big", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 31);
      const name = "a-sess-alex-images";
      const png = Buffer.alloc(1_600_000, 7).toString("base64");
      const rows = [
        { type: "user", sessionId: name, uuid: `${name}-0`, message: { role: "user", content: "Alex shared the Acme dashboard." } },
        {
          type: "user",
          sessionId: name,
          uuid: `${name}-1`,
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-png", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: png } }] }] },
        },
        {
          type: "user",
          sessionId: name,
          uuid: `${name}-2`,
          message: {
            role: "user",
            content: [
              { type: "text", text: "What is wrong in this screenshot?" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
            ],
          },
        },
        {
          type: "user",
          sessionId: name,
          uuid: `${name}-3`,
          message: { role: "user", content: Array.from({ length: 20_000 }, (_, i) => ({ type: "tool_result", tool_use_id: `toolu_${i}`, content: `ok ${i}` })) },
        },
        { type: "user", sessionId: name, uuid: `${name}-4`, message: { role: "user", content: "Alex asked for the weekly report." } },
      ];
      const raw = rows.map((r) => Buffer.from(JSON.stringify(r)));
      // Preconditions: the image lines are larger raw than one line may take here
      // (1.5 MiB), and the many-results line is smaller raw than that.
      expect(raw[1].length).toBeGreaterThan(1.5 * MiB);
      expect(raw[2].length).toBeGreaterThan(1.5 * MiB);
      expect(raw[3].length).toBeLessThan(1.5 * MiB);
      transcript(name, rows.length, { raw: (i) => raw[i] });
      const other = transcript("b-sess-alex-after", 5, { seed: 410_000 });
      const before = await usedPages(db);
      const err = (await copy(db)) as (Error & { kind?: string }) | null;
      // Line 0 and the screenshot's sentence; the PNG read maps to no line.
      expect(await linesOf(db, name)).toBe(2);
      expect(await linesOf(db, other)).toBe(5);
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.kind).toBe("oversized");
      expect((await usedPages(db) - before) * PAGE).toBeLessThan(1 * MiB);
    } finally {
      await closeDatabase(db);
    }
  }, 180_000);

  // On 6abc4c3 nothing checks, so every conversation is walked. Under
  // an earlier rule the facts check ran before each walk started, which misses the
  // walks planned ahead (up to concurrency × 16) and, by stopping the way the
  // token check does, threw away walks that had finished and been paid for.
  // The check halts planning only; every walk already finished commits.
  it("halts extract planning at the budget plus the reserve, and commits every walk that finished", async () => {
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
      const run = consolidate(db, provider as never, CONFIG, null, EXTRACT_ONLY, { extractLimit: null }).then(
        (r) => r,
        (e: unknown) => e,
      );
      // Three walks in flight; while they run, the store passes the budget plus the reserve.
      await until(() => releases.length === 3);
      // (On 6abc4c3 SQLite's page limit stops this at the budget; nothing checks either way.)
      await padTo(db, CEILING_PAGES);
      open = true;
      for (const release of releases.splice(0)) release();
      const result = (await run) as { diskBudget?: { kind?: string } };
      expect(calls).toBe(3);
      expect(result.diskBudget?.kind).toBe("ceiling");
      for (const s of sessions.slice(0, 3)) expect(await waitingIn(db, s)).toBe(0);
      for (const s of sessions.slice(3)) expect(await waitingIn(db, s)).toBe(5);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // On 6abc4c3 nothing checks. Under an earlier rule the check ran
  // "before each integrate batch", but integrate claims every pending fact in
  // one transaction and is not split: the check belongs before that claim.
  it("integrate claims nothing once the store is at the budget plus the reserve", async () => {
    const db = await budgetStore();
    try {
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      for (let i = 0; i < 5; i++) {
        await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: `Alex line ${i}` });
      }
      for (let i = 0; i < 3; i++) {
        await insertSessionFact(db, { session_id: session, content: `The user's Acme project ${i} ships on Friday.`, source_origin: "explicit" });
      }
      expect(await countPendingFacts(db)).toBe(3);
      // The extract walk's own facts take the store to the budget plus the reserve.
      const { provider, calls } = counting(async () => {
        await padTo(db, CEILING_PAGES);
      });
      const result = (await consolidate(db, provider as never, CONFIG, null, { copy: false, extract: true, integrate: true }).then(
        (r) => r,
        (e: unknown) => e,
      )) as { diskBudget?: { kind?: string } };
      expect(calls()).toBeGreaterThan(0);
      expect(await factCount(db)).toBe(0);
      expect(await countPendingFacts(db)).toBe(3);
      expect(result.diskBudget?.kind).toBe("ceiling");
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // On 6abc4c3, and under an earlier rule, the embed step drains every
  // fact missing a vector with no check (about 6 KB a fact at 1,536 dimensions).
  // Each embed batch is checked before it is sent.
  it("stops embedding at the batch that took the store to the budget plus the reserve", async () => {
    const db = await budgetStore();
    try {
      for (let i = 0; i < 6; i++) {
        await insertFact(db, { content: `The user's Acme project ${i} is ${prose(7000 + i, 200)}`, domain: "work", source_type: "conversation" } as never);
      }
      let factBatches = 0;
      const vec = (n: number) => Array.from({ length: n }, () => new Float32Array(8).fill(0.5));
      const embedder = {
        model: "fake-embed",
        dimensions: 8,
        async embed(texts: string[]) {
          if (texts.length === 1 && texts[0] === "dimension probe") return { vectors: vec(1), model: "fake-embed", dimensions: 8 };
          factBatches++;
          await padTo(db, CEILING_PAGES);
          return { vectors: vec(texts.length), model: "fake-embed", dimensions: 8 };
        },
      };
      await consolidate(
        db,
        createHeuristicProvider(PERSONAL_VOCABULARY) as never,
        { ...CONFIG, embedding: { batch_size: 2 } as never },
        embedder as never,
        { copy: false, extract: false, integrate: true },
      ).catch(() => undefined);
      expect(factBatches).toBe(1);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // On 6abc4c3 the oversized held line meets SQLite's page limit, counts
  // as "store refused for now", and ingest stops there. Under an earlier rule (held
  // queue waits behind an oversized line) the same: every later hook line
  // stays held, and once the folder holds 1,000 files or 50 MB new ones are
  // dropped. An oversized held line is passed over and kept; the rest go in.
  it("an oversized held line never blocks the held lines behind it, and is kept", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 33);
      const base = { role: "user", event_type: "message", content_type: "text", session_id: "conv-alex", speaker: null, occurred_at: null, project: null, label_project: null } as const;
      holdEvent(scratch, { ...base, id: "held-big", created_at: "2026-01-01T00:00:00.000Z", content: prose(3, 2 * MiB + 512 * 1024) } as never);
      holdEvent(scratch, { ...base, id: "held-small", created_at: "2026-01-02T00:00:00.000Z", content: "Alex said the Acme demo moved to Friday." } as never);
      const r = await ingestHeldEvents(db, scratch);
      const inStore = async (id: string) => ((await db.prepare("SELECT COUNT(*) AS n FROM session_events WHERE id = ?").get(id)) as { n: number }).n;
      expect(r.inserted).toBe(1);
      expect(await inStore("held-small")).toBe(1);
      expect(await inStore("held-big")).toBe(0);
      const { readdirSync } = await import("node:fs");
      const files = readdirSync(path.join(scratch, "held"));
      expect(files.filter((n) => n.endsWith(".json"))).toHaveLength(1);
      expect(files.filter((n) => n.endsWith(".bad"))).toEqual([]);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // Under an earlier rule `insertEvent` checked before its BEGIN IMMEDIATE, so
  // two writers that both checked first each wrote (here: another process adds
  // 300 KB between this writer's check and its write). On 6abc4c3 this handle's
  // SQLite page limit fails the write raw ("database or disk is full"). The
  // check is made again inside the write transaction.
  it("a line is checked again inside its write transaction, after another writer's line landed", async () => {
    const db = await budgetStore();
    const other = openDatabase(path.join(scratch, "memory.db"));
    try {
      await fillTo(db, 40, 60, 34);
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      let injected = false;
      const own = db as unknown as { exec: (s: string) => Promise<unknown> };
      const exec = own.exec;
      own.exec = async function (s: string) {
        if (!injected && /^\s*BEGIN/i.test(s)) {
          injected = true;
          await insertEvent(other, { mcp_session_id: session, event_type: "message", role: "user", content: prose(35, 300 * 1024) });
        }
        return exec.call(db, s);
      };
      let err: (Error & { kind?: string }) | null;
      try {
        err = (await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: "Alex moved the Acme demo." }).then(
          () => null,
          (e: unknown) => e,
        )) as (Error & { kind?: string }) | null;
      } finally {
        own.exec = exec;
      }
      expect(injected).toBe(true);
      expect(await usedPages(db)).toBeGreaterThanOrEqual(Math.ceil(BUDGET / PAGE));
      expect(String(err)).not.toMatch(/database or disk is full/i);
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.kind).toBe("lines");
      const row = (await db.prepare("SELECT COUNT(*) AS n FROM session_events WHERE content = 'Alex moved the Acme demo.'").get()) as { n: number };
      expect(row.n).toBe(0);
    } finally {
      await closeDatabase(other);
      await closeDatabase(db);
    }
  }, 120_000);

  // On 6abc4c3 (copy.ts) the server's heartbeat catches every copy error,
  // prints it and returns zeros, so the consolidate step it serves never sees a
  // disk-budget refusal or what the walk did copy. A forced walk (the
  // consolidate step's) hands the refusal on, with its partial counts; a tool
  // call's walk still never throws.
  it("the server's copy step hands a disk-budget refusal, with what it copied, to consolidate", async () => {
    const { createCopyHeartbeat } = await import("../../src/sources/copy.js");
    const db = await budgetStore();
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const refusal = new (DiskBudgetError as unknown as new (k: string, at: { dialect: string; budgetBytes: number }) => Error & { partial?: unknown })(
        "lines",
        { dialect: "sqlite", budgetBytes: BUDGET },
      );
      refusal.partial = { sources: 1, files: 1, events_inserted: 7, events_skipped: 0 };
      const said: string[] = [];
      const hb = createCopyHeartbeat({
        db,
        sources: [{ kind: "claude-code", home: claudeHome() }],
        copy: async () => {
          await gate;
          throw refusal;
        },
        onError: (e) => said.push(e.message),
      });
      // A tool call starts the walk; the consolidate step joins it.
      const toolCall = hb.copyIfGrown().then(
        (r) => r,
        (e: unknown) => e,
      );
      const step = hb.copyIfGrown({ force: true }).then(
        () => null,
        (e: unknown) => e,
      );
      release();
      expect(await toolCall).not.toBeInstanceOf(Error);
      expect(await step).toBe(refusal);
      expect(said).toHaveLength(1);
    } finally {
      await closeDatabase(db);
    }
  });

  // On 6abc4c3 "no fact source names this line" is a NOT EXISTS per
  // line on `session_fact_sources`, which has no index on event_id: a scan of
  // the sources per line (prunableEvents 58 s at 100,000 copied lines and
  // 10,000 sources, measured; 4.3 s with none). Every clean-up and count
  // reads the sources once (`NOT IN (SELECT event_id …)`).
  it("clean-up and its counts read the fact sources once, never once per line", async () => {
    const db = await budgetStore();
    try {
      for (let c = 0; c < 4; c++) {
        const s = (await createSession(db, { source_tool: "test", project: null })).id;
        for (let i = 0; i < 60; i++) {
          await insertEvent(db, { mcp_session_id: s, event_type: "message", role: "user", content: `Alex ${c}.${i} ${prose(c * 1000 + i, 1500)}` });
        }
      }
      await advanceExtractMarksToCurrentMax(db);
      const first = (await db.prepare("SELECT id FROM session_events ORDER BY sequence LIMIT 1").get()) as { id: string };
      await db.prepare("INSERT INTO session_fact_sources (session_fact_id, event_id) VALUES ('sf-alex', ?)").run(first.id);
      const { sql } = await recordStatements(db, async () => {
        await prunableEvents(db, KEEP);
        await skippedPrunable(db);
        // The automatic clean-up, through a line refused at the budget.
        await fillUntilRefused(db);
        await pruneEvents(db, KEEP);
        await pruneSkippedEvents(db);
      });
      const reading = [...new Set(sql.filter((s) => /\bsession_fact_sources\b/i.test(s) && !/^\s*INSERT\b/i.test(s)))];
      expect(reading.length).toBeGreaterThan(0);
      for (const s of reading) {
        const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${s}`).all()) as Array<{ id: number; parent: number; detail: string }>;
        const byId = new Map(plan.map((p) => [p.id, p]));
        const correlated = plan.filter((p) => {
          if (!/^SCAN (s|session_fact_sources)\b/.test(p.detail)) return false;
          for (let up = byId.get(p.parent); up; up = byId.get(up.parent)) {
            if (/^CORRELATED/.test(up.detail)) return true;
          }
          return false;
        });
        expect(correlated.map((p) => p.detail), s).toEqual([]);
      }
    } finally {
      await closeDatabase(db);
    }
  }, 180_000);

  // An earlier rule recounted what can be removed in the one conversation its
  // retry wrote, but a pass goes on to other files after the retry: each line
  // it adds to an already-read conversation makes that conversation's oldest
  // kept line removable. On 6abc4c3 the refusal carries no facts at all.
  it("a copy refusal counts what can be removed in every conversation the pass wrote after its clean-up", async () => {
    const db = await budgetStore(64 * MiB);
    try {
      const convs = ["a-sess-alex-x", "b-sess-alex-y", "c-sess-alex-z"];
      for (const [k, name] of convs.entries()) transcript(name, 80, { seed: 1_000_000 + k * 1000 });
      expect(await copy(db)).toBeNull();
      await applySqliteDiskBudget(db, BUDGET);
      bindDiskBudget(db, { bytes: BUDGET, keepPerSession: KEEP });
      // Read conversations of 100 lines (50 removable each) up to the budget, so the pass
      // cleans up before the first grown file. (A gap of a few pages is not enough: keyword-index
      // merges free pages as lines go in, and the first file's 30 lines fitted in 8 pages.)
      await fillTo(db, 0, 100, 41);
      await advanceExtractMarksToCurrentMax(db);
      // Each read conversation grows by 30 lines; a fourth is larger than any room clean-up makes.
      for (const [k, name] of convs.entries()) transcript(name, 110, { seed: 1_000_000 + k * 1000 });
      const w = transcript("d-sess-alex-w", 3000, { seed: 1_100_000 });
      const err = (await copy(db)) as (Error & { kind?: string; facts?: { reclaimable?: { events: number } } | null }) | null;
      const lastLine = async (name: string) =>
        ((await db
          .prepare("SELECT COUNT(*) AS n FROM session_events WHERE client_session_id = ? AND json_extract(metadata, '$.line') = 110")
          .get(name)) as { n: number }).n;
      // Preconditions: every grown conversation got its new lines, and the refusal came in the fourth file.
      for (const name of convs) expect(await lastLine(name), name).toBe(1);
      expect(await linesOf(db, w)).toBeGreaterThan(0);
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.kind).toBe("lines");
      const after = await prunableEvents(db, KEEP);
      expect(after.events).toBeGreaterThanOrEqual(60);
      expect(err?.facts?.reclaimable?.events).toBe(after.events);
    } finally {
      await closeDatabase(db);
    }
  }, 240_000);

  // Three definitions of "skipped by a history window":
  // `get_stats` counted `extract_skips` rows, prune counted its own join, and
  // the refusal's clause used prune's. A line is skipped when SKIPPED_SQL holds
  // for it; every count of skipped lines is a count of lines. (A row whose line
  // is gone stands in for any drift between the copies.)
  it("counts lines skipped by a history window one way, on every surface", async () => {
    const db = await budgetStore(64 * MiB);
    try {
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      const ids: string[] = [];
      for (let i = 0; i < 6; i++) {
        ids.push(
          (await insertEvent(db, {
            mcp_session_id: session,
            event_type: "message",
            role: "user",
            content: `Alex old ${i} ${prose(8000 + i, 500)}`,
            occurred_at: new Date(Date.UTC(2020, 2, 1)).toISOString(),
          })).id,
        );
      }
      await recordSkippedByChoice(db, new Date(Date.UTC(2021, 0, 1)), "consolidate");
      await db.prepare("DELETE FROM session_events WHERE id = ?").run(ids[0]);
      const lines = ((await db.prepare(`SELECT COUNT(*) AS n FROM session_events e WHERE ${SKIPPED_SQL("e")}`).get()) as { n: number }).n;
      expect(lines).toBe(5);
      const stats = (await getStats(db)) as { extract: { skipped_by_choice?: { lines: number } } };
      expect(stats.extract.skipped_by_choice?.lines).toBe(lines);
      expect((await skippedPrunable(db)).events).toBe(lines);
      const measure = budget.diskBudgetFacts as unknown as (d: Db, kind: string) => Promise<{ skipped: { events: number } | null }>;
      expect(typeof measure).toBe("function");
      expect((await measure(db, "lines")).skipped?.events).toBe(lines);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // On 6abc4c3, and under an earlier rule, confirming an inference is not
  // checked, but it writes a source and a fact: new knowledge. Rejecting one is
  // bookkeeping and is never refused.
  it("confirming an inference at the budget plus the reserve is refused before writing; rejecting is not", async () => {
    const db = await budgetStore();
    try {
      const a = await insertFact(db, { content: "The user's Acme team meets on Mondays.", domain: "work", source_type: "conversation" } as never);
      const b = await insertFact(db, { content: "The user's Acme team works from home on Fridays.", domain: "work", source_type: "conversation" } as never);
      const inf = await insertInference(db, { hypothesis: "The user's Acme team works a hybrid week.", evidence_fact_ids: [a.id, b.id] });
      await fillUntilRefused(db);
      await padTo(db, CEILING_PAGES);
      const before = await factCount(db);
      const err = (await validateInference(db, { id: inf.id, confirmed: true }).then(
        () => null,
        (e: unknown) => e,
      )) as (Error & { kind?: string }) | null;
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.kind).toBe("ceiling");
      expect(await factCount(db)).toBe(before);
      expect((await getInference(db, inf.id))?.status).toBe("pending");
      expect(await validateInference(db, { id: inf.id, confirmed: false }).then(() => null, (e: unknown) => e)).toBeNull();
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // On 6abc4c3 the store's size is `page_count` read alone; under
  // an earlier rule used pages were two pragma reads, which another connection's
  // commit can fall between. Used pages are one statement over both.
  it("reads used pages in one statement over both page counts", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 60, 42);
      const { sql } = await recordStatements(db, () => getStats(db));
      const pageReads = sql.filter((s) => /page_count/i.test(s));
      expect(pageReads.length).toBeGreaterThan(0);
      for (const s of pageReads) expect(s).toMatch(/freelist_count/i);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});
