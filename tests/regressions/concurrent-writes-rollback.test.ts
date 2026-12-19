/**
 * One connection, several callers (fix/concurrent-writes-rollback).
 *
 * The server opens one handle and shares it between the MCP tools and
 * background consolidation. `withTransaction` queues transactions against
 * each other, but a plain statement (`prepare().run()`, `exec`) on the same
 * handle does not wait: it runs inside whatever transaction another caller
 * has open, and is lost if that transaction rolls back.
 *
 * Every overlap here is made with held promises (a statement that waits on a
 * test-released gate), never with timing. Synthetic stores only.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db, Statement } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const { openDatabase, closeDatabase, withTransaction } = await import("../../src/db/connection.js");
const { connectPostgres } = await import("../../src/db/pg-backend.js");
const { applySchema } = await import("../../src/db/schema.js");
const sessionMod = await import("../../src/tools/session-manager.js");
const factMod = await import("../../src/tools/fact-manager.js");
const heuristicMod = await import("../../src/intelligence/heuristic.js");

let scratch: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fh-concurrent-writes-"));
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const quiesce = () => new Promise((r) => setImmediate(r));

function gate() {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let reach!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  return { release, released, reach, reached };
}

/**
 * Open a transaction on `db` that does `body`, then waits until the test
 * releases it, then throws (so it rolls back). Resolves `inside` once the
 * transaction is open and `body` has run.
 */
function heldTransactionThatRollsBack(db: Db, body: () => Promise<void>) {
  const g = gate();
  const done = withTransaction(db, async () => {
    await body();
    g.reach();
    await g.released;
    throw new Error("this caller's transaction rolls back");
  }).then(
    () => "committed",
    () => "rolled back",
  );
  return { inside: g.reached, release: g.release, done };
}

async function count(db: Db, table: string): Promise<number> {
  const row = (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()) as { n: number | string };
  return Number(row.n);
}

// ---------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------

describe.each([
  ["SQLite", async () => openDatabase(path.join(scratch, "store.db"))],
  ["Postgres (PGlite)", async () => openPgliteDatabase()],
] as const)("one connection, two callers (%s)", (_name, open) => {
  let db: Db;

  beforeEach(async () => {
    db = await open();
    await db.exec("CREATE TABLE lane_a (x INTEGER)");
    await db.exec("CREATE TABLE lane_b (x INTEGER)");
  }, 60_000);

  afterEach(async () => {
    await closeDatabase(db);
  });

  it("a plain write made while another caller's transaction is open survives that transaction's rollback", async () => {
    const a = heldTransactionThatRollsBack(db, async () => {
      await db.prepare("INSERT INTO lane_a VALUES (1)").run();
    });
    await a.inside;
    const b = db.prepare("INSERT INTO lane_b VALUES (1)").run();
    await quiesce();
    a.release();
    expect(await a.done).toBe("rolled back");
    await b;
    expect(await count(db, "lane_a")).toBe(0);
    expect(await count(db, "lane_b")).toBe(1);
  });

  it("an exec made while another caller's transaction is open survives that transaction's rollback", async () => {
    const a = heldTransactionThatRollsBack(db, async () => {
      await db.exec("INSERT INTO lane_a VALUES (1)");
    });
    await a.inside;
    const b = db.exec("INSERT INTO lane_b VALUES (1)");
    await quiesce();
    a.release();
    expect(await a.done).toBe("rolled back");
    await b;
    expect(await count(db, "lane_b")).toBe(1);
  });

  it("a plain read while another caller's transaction is open does not see that transaction's unfinished rows", async () => {
    const a = heldTransactionThatRollsBack(db, async () => {
      await db.prepare("INSERT INTO lane_a VALUES (1)").run();
    });
    await a.inside;
    const read = db.prepare("SELECT COUNT(*) AS n FROM lane_a").get() as Promise<{ n: number | string }>;
    await quiesce();
    a.release();
    await a.done;
    expect(Number((await read).n)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The server: MCP tools and consolidation on one handle
// ---------------------------------------------------------------------------

type Hook = { match: RegExp; gate: ReturnType<typeof gate>; thenThrow: boolean; used: boolean };

/**
 * The same handle, with statements that can be held: an armed hook makes the
 * first statement whose SQL matches wait for the test (and optionally throw,
 * as a full disk or a lost fence would) before it runs.
 */
function holdable(inner: Db) {
  const hooks: Hook[] = [];
  const wrap = (sql: string, st: Statement): Statement => {
    const before = async () => {
      const hook = hooks.find((h) => !h.used && h.match.test(sql));
      if (!hook) return;
      hook.used = true;
      hook.gate.reach();
      await hook.gate.released;
      if (hook.thenThrow) throw new Error("database or disk is full");
    };
    return {
      run: async (...p) => (await before(), st.run(...p)),
      get: async (...p) => (await before(), st.get(...p)),
      all: async (...p) => (await before(), st.all(...p)),
    };
  };
  const db: Db = {
    dialect: inner.dialect,
    exec: (sql) => inner.exec(sql),
    prepare: (sql) => wrap(sql, inner.prepare(sql)),
    close: () => inner.close(),
    transaction: (fn) => inner.transaction(fn),
  };
  const arm = (match: RegExp, thenThrow = false) => {
    const g = gate();
    hooks.push({ match, gate: g, thenThrow, used: false });
    return g;
  };
  return { db, arm };
}

describe("the server's one handle", () => {
  it("capture_fact's source links survive a consolidate commit that rolls back while they are written", async () => {
    const inner = openDatabase(path.join(scratch, "server.db"));
    try {
      await applySchema(inner);
      const { db, arm } = holdable(inner);
      const sessionManager = sessionMod.createSessionManager(db);
      await sessionManager.startSession("test-client", null);
      const factManager = factMod.createFactManager(db, sessionManager, {
        intelligence: heuristicMod.createHeuristicProvider(PERSONAL_VOCABULARY),
      });
      // Something already waiting for integrate, and a line to cite.
      await factManager.captureFact({ content: "The user lives in Leeds", domain_hint: "profile" });
      const line = await sessionManager.logEvent({
        event_type: "message",
        role: "user",
        content: "I prefer tea to coffee",
      });

      // 1. capture_fact has saved its fact and is about to link its source.
      const linking = arm(/INSERT OR IGNORE INTO session_fact_sources/);
      const capture = factManager.captureFact({
        content: "The user prefers tea",
        source_event_id: line.id,
      });
      await linking.reached;

      // 2. Consolidate is inside its integrate commit, which will roll back.
      const committing = arm(/INSERT INTO facts\b/, true);
      const consolidate = factManager.runConsolidate().then(
        () => "finished",
        () => "failed",
      );
      await committing.reached;

      // 3. capture_fact links its source while that commit is open.
      linking.release();
      await quiesce();
      committing.release();
      await consolidate;
      const captured = await capture;
      expect(captured).not.toBeNull();
      // Precondition: the integrate commit really rolled back (no fact kept).
      expect(await count(inner, "facts")).toBe(0);

      const links = (await inner
        .prepare("SELECT event_id FROM session_fact_sources WHERE session_fact_id = ?")
        .all(captured!.id)) as Array<{ event_id: string }>;
      expect(links.map((l) => l.event_id)).toContain(line.id);
    } finally {
      await closeDatabase(inner);
    }
  });
});

// ---------------------------------------------------------------------------
// Related, from the disk-limit reviews (roadmap: transaction edge cases)
// ---------------------------------------------------------------------------

describe("a transaction SQLite has already rolled back", () => {
  // Issue (2): SQLite can end a transaction itself (a full disk, or a
  // RAISE(ROLLBACK)). A caller that catches that error and writes again is
  // then in autocommit: the write after the catch is kept, the one before it
  // is lost, and the caller is told the transaction failed.
  it("a write after SQLite rolled the transaction back is not kept on its own", async () => {
    const db = openDatabase(path.join(scratch, "rolled.db"));
    try {
      await db.exec("CREATE TABLE t (x TEXT)");
      await db.exec("CREATE TABLE boom (x TEXT)");
      await db.exec(
        "CREATE TRIGGER boom_ends_tx BEFORE INSERT ON boom BEGIN SELECT RAISE(ROLLBACK, 'the engine ended the transaction'); END",
      );
      const outcome = await withTransaction(db, async () => {
        await db.prepare("INSERT INTO t VALUES ('before')").run();
        try {
          await db.prepare("INSERT INTO boom VALUES ('x')").run();
        } catch {
          // A caller that carries on after a failed statement.
        }
        await db.prepare("INSERT INTO t VALUES ('after')").run();
      }).then(
        () => "committed",
        () => "failed",
      );
      const rows = (await db.prepare("SELECT x FROM t ORDER BY rowid").all()) as Array<{ x: string }>;
      // The engine ended the transaction, so the caller is told it failed and
      // none of its body is kept: never only the tail.
      expect(outcome).toBe("failed");
      expect(rows.map((r) => r.x)).toEqual([]);
    } finally {
      await closeDatabase(db);
    }
  });
});

describe("transactions on two handles", () => {
  // Issue (1): "inside a transaction" is one flag for every handle, so a
  // first transaction on handle B started inside one on handle A becomes a
  // savepoint inside whatever B is doing on another stack, and B's rollback
  // takes it away. (Moved from disk-limit-engine.test.ts, where it was skipped.)
  it("a transaction on another handle is its own transaction, not part of whatever that handle is doing", async () => {
    const a = openDatabase(path.join(scratch, "a.db"));
    const b = openDatabase(path.join(scratch, "b.db"));
    try {
      await a.exec("CREATE TABLE t(x)");
      await b.exec("CREATE TABLE t(x)");
      const other = heldTransactionThatRollsBack(b, async () => {
        await b.prepare("INSERT INTO t VALUES ('other stack')").run();
      });
      await other.inside;
      const mine = withTransaction(a, async () => {
        await a.prepare("INSERT INTO t VALUES ('a')").run();
        await withTransaction(b, async () => {
          await b.prepare("INSERT INTO t VALUES ('mine')").run();
        });
      });
      await quiesce();
      other.release();
      await Promise.all([other.done, mine]);
      const rows = (await b.prepare("SELECT x FROM t").all()) as Array<{ x: string }>;
      expect(rows.map((r) => r.x)).toEqual(["mine"]);
    } finally {
      await closeDatabase(a);
      await closeDatabase(b);
    }
  });
});

// ---------------------------------------------------------------------------
// Challenge round 1 (design v2)
// ---------------------------------------------------------------------------

describe("the session a tool call writes under", () => {
  // 1a-F1 / 1b-F1: the server starts its session after the handshake without
  // waiting for it (server.ts), and a tool call that arrives first finds no
  // session. It only worked because every statement used to finish at once.
  it("a tool call made while the session is starting waits for it instead of failing", async () => {
    const inner = openDatabase(path.join(scratch, "start.db"));
    try {
      await applySchema(inner);
      const { db, arm } = holdable(inner);
      const sessionManager = sessionMod.createSessionManager(db);
      const factManager = factMod.createFactManager(db, sessionManager);
      const starting = arm(/INSERT INTO sessions\b/);
      const started = sessionManager.startSession("test-client", null);
      await starting.reached;
      const capture = factManager.captureFact({ content: "The user prefers tea" }).then(
        (fact) => ({ fact, error: null as string | null }),
        (err: Error) => ({ fact: null, error: err.message }),
      );
      await quiesce();
      starting.release();
      await started;
      const outcome = await capture;
      expect(outcome.error).toBeNull();
      expect(outcome.fact?.session_id).toBe(sessionManager.getActiveSession()?.id);
    } finally {
      await closeDatabase(inner);
    }
  });
});

describe("a savepoint after the engine ended the transaction", () => {
  // 1a-F2: a SAVEPOINT outside any transaction opens a new one, and RELEASE
  // commits it: a nested block after an engine rollback is kept on its own.
  it("a nested block after SQLite rolled the transaction back is not kept", async () => {
    const db = openDatabase(path.join(scratch, "savepoint.db"));
    try {
      await db.exec("CREATE TABLE t (x TEXT)");
      await db.exec("CREATE TABLE boom (x TEXT)");
      await db.exec(
        "CREATE TRIGGER boom_ends_tx BEFORE INSERT ON boom BEGIN SELECT RAISE(ROLLBACK, 'the engine ended the transaction'); END",
      );
      const outcome = await withTransaction(db, async () => {
        await db.prepare("INSERT INTO t VALUES ('before')").run();
        try {
          await db.prepare("INSERT INTO boom VALUES ('x')").run();
        } catch {
          // A caller that carries on after a failed statement.
        }
        try {
          await withTransaction(db, async () => {
            await db.prepare("INSERT INTO t VALUES ('nested')").run();
          });
        } catch {
          // Its own block failing is the caller's to absorb.
        }
      }).then(
        () => "committed",
        () => "failed",
      );
      const rows = (await db.prepare("SELECT x FROM t ORDER BY rowid").all()) as Array<{ x: string }>;
      expect(outcome).toBe("failed");
      expect(rows.map((r) => r.x)).toEqual([]);
    } finally {
      await closeDatabase(db);
    }
  });
});

describe("Postgres: a transaction Postgres aborted", () => {
  // 1a-F4 / 1b-F4: after a caught error Postgres refuses the rest, and COMMIT
  // of the aborted transaction answers ROLLBACK without an error, so the
  // caller is told it committed while nothing was kept.
  it("is reported as failed, not committed", async () => {
    const db = await openPgliteDatabase();
    try {
      await db.exec("CREATE TABLE t (x TEXT)");
      const outcome = await withTransaction(db, async () => {
        await db.prepare("INSERT INTO t VALUES ('before')").run();
        try {
          await db.prepare("SELECT 1 / 0").get();
        } catch {
          // A caller that carries on after a failed statement.
        }
      }).then(
        () => "committed",
        () => "failed",
      );
      expect(await count(db, "t")).toBe(0);
      expect(outcome).toBe("failed");
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);

  // Guard (passes before and after): a nested block that fails is rolled
  // back to its savepoint and the outer transaction still commits.
  it("a failed nested block still leaves the outer transaction to commit", async () => {
    const db = await openPgliteDatabase();
    try {
      await db.exec("CREATE TABLE t (x TEXT)");
      await withTransaction(db, async () => {
        await db.prepare("INSERT INTO t VALUES ('outer')").run();
        await withTransaction(db, async () => {
          await db.prepare("SELECT 1 / 0").get();
        }).catch(() => undefined);
        await db.prepare("INSERT INTO t VALUES ('after')").run();
      });
      expect(await count(db, "t")).toBe(2);
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});

const liveUrl = process.env.FACTHOUSE_TEST_POSTGRES_URL?.trim();

describe.skipIf(!liveUrl)("Postgres (live): a statement outside another caller's transaction", () => {
  // Decision revision 2026-12-19: on Postgres a statement outside a
  // transaction neither waits for nor joins another caller's open
  // transaction. Waiting would cost a round trip per statement of the other
  // commit (1b-F3); joining is the bug. Needs two sessions, so a real server
  // (PGlite has one session).
  it("does not see its rows and does not wait for it", async () => {
    const db = await connectPostgres(liveUrl as string);
    const table = `fh_lane_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      await db.exec(`CREATE TABLE ${table} (x INTEGER)`);
      const a = heldTransactionThatRollsBack(db, async () => {
        await db.prepare(`INSERT INTO ${table} VALUES (1)`).run();
      });
      await a.inside;
      // Awaited before the other transaction is released: if it waited for
      // that transaction, this test would time out.
      const seen = (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()) as { n: number | string };
      await db.prepare(`INSERT INTO ${table} VALUES (2)`).run();
      a.release();
      expect(await a.done).toBe("rolled back");
      expect(Number(seen.n)).toBe(0);
      const kept = (await db.prepare(`SELECT x FROM ${table}`).all()) as Array<{ x: number }>;
      expect(kept.map((r) => Number(r.x))).toEqual([2]);
    } finally {
      await db.exec(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
      await closeDatabase(db);
    }
  }, 30_000);
});

describe("the queue on one handle", () => {
  // A plain statement waiting while transactions run back to back is not
  // starved: it runs after the one in progress and before the next it was
  // called ahead of. Before the fix it runs inside the first and is lost.
  it("a plain write called between two queued transactions runs between them, and is kept", async () => {
    const db = openDatabase(path.join(scratch, "fifo.db"));
    try {
      await db.exec("CREATE TABLE lane_b (x INTEGER)");
      const first = heldTransactionThatRollsBack(db, async () => undefined);
      await first.inside;
      const seenBy: Record<string, number> = {};
      const second = withTransaction(db, async () => {
        seenBy.second = await count(db, "lane_b");
      });
      const plain = db.prepare("INSERT INTO lane_b VALUES (1)").run();
      const third = withTransaction(db, async () => {
        seenBy.third = await count(db, "lane_b");
      });
      await quiesce();
      first.release();
      await Promise.all([first.done, second, plain, third]);
      expect(seenBy).toEqual({ second: 0, third: 1 });
      expect(await count(db, "lane_b")).toBe(1);
    } finally {
      await closeDatabase(db);
    }
  });

  // A timer started inside a transaction keeps that transaction's async
  // context after it ends. Its later transaction is its own, not a savepoint
  // in whatever another caller has open then.
  it("a timer started inside a finished transaction writes outside it, and its write is kept", async () => {
    const db = openDatabase(path.join(scratch, "stale.db"));
    try {
      await db.exec("CREATE TABLE timer_rows (x INTEGER)");
      let fire!: () => void;
      const fired = new Promise<void>((r) => (fire = r));
      let timerWrite!: Promise<unknown>;
      await withTransaction(db, async () => {
        // The timer's callback inherits this transaction's async context.
        setTimeout(() => {
          timerWrite = withTransaction(db, async () => {
            await db.prepare("INSERT INTO timer_rows VALUES (1)").run();
          }).then(
            () => "committed",
            () => "failed",
          );
          fire();
        }, 0);
      });
      const other = heldTransactionThatRollsBack(db, async () => undefined);
      await other.inside;
      await fired;
      await quiesce();
      other.release();
      await other.done;
      expect(await timerWrite).toBe("committed");
      expect(await count(db, "timer_rows")).toBe(1);
    } finally {
      await closeDatabase(db);
    }
  });
});
