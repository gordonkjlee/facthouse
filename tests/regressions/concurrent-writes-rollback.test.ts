/**
 * One connection, several callers.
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
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Db, Statement } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const { openDatabase, closeDatabase, withTransaction } = await import("../../src/db/connection.js");
const { connectPostgres } = await import("../../src/db/pg-backend.js");
const { attachPostgres } = await import("../../src/db/index.js");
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
    hold: (fn) => inner.hold(fn),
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
// Transactions the engine ends, and transactions on two handles
// ---------------------------------------------------------------------------

describe("a transaction SQLite has already rolled back", () => {
  // SQLite can end a transaction itself (a full disk, or a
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
  // "Inside a transaction" must be known per handle: a first transaction on
  // handle B started inside one on handle A must not become a savepoint inside
  // whatever B is doing on another stack, where B's rollback would take it.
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
// Session start, savepoints, Postgres commits, queue order
// ---------------------------------------------------------------------------

describe("the session a tool call writes under", () => {
  // The server starts its session after the handshake without waiting for
  // it, so a tool call can arrive before the session row is written. It must
  // wait for that session, not fail with "No active session".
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
  // A SAVEPOINT outside any transaction opens a new one, and RELEASE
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
  // After a caught error Postgres refuses the rest, and COMMIT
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
  // On Postgres a read outside a transaction neither waits for nor joins
  // another caller's open transaction (waiting would cost a round trip per
  // statement of the other commit); a write outside waits its turn and never
  // joins it.
  // Needs two sessions, so a real server (PGlite has one session).
  it("does not see its rows and does not wait for it", async () => {
    const db = await connectPostgres(liveUrl as string);
    const table = `fh_lane_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      await db.exec(`CREATE TABLE ${table} (x INTEGER)`);
      const a = heldTransactionThatRollsBack(db, async () => {
        await db.prepare(`INSERT INTO ${table} VALUES (1)`).run();
      });
      await a.inside;
      // The read is awaited before the other transaction is released: if it
      // waited for that transaction, this test would time out. A write
      // outside waits its turn and is kept after the rollback.
      const write = db.prepare(`INSERT INTO ${table} VALUES (2)`).run();
      const seen = (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()) as { n: number | string };
      a.release();
      expect(await a.done).toBe("rolled back");
      await write;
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

// ---------------------------------------------------------------------------
// Postgres: reads beside waiting writes, and when no second session opens
// ---------------------------------------------------------------------------

const uniq = (stem: string) => `${stem}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

describe.skipIf(!liveUrl)("Postgres (live): a read while a write waits for another caller's commit", () => {
  // An outside write that touches a row the open transaction has
  // locked waits for its commit (the lease heartbeat against integrate's
  // fence). A read made after it must not wait behind it, and must not see
  // the open transaction's rows.
  it("is answered at once and sees only committed rows; the write lands after the commit", async () => {
    const db = await connectPostgres(liveUrl as string);
    const locked = uniq("fh_locked");
    const rows = uniq("fh_rows");
    try {
      await db.exec(`CREATE TABLE ${locked} (id INTEGER PRIMARY KEY, n INTEGER NOT NULL)`);
      await db.exec(`CREATE TABLE ${rows} (x INTEGER)`);
      await db.prepare(`INSERT INTO ${locked} VALUES (1, 0)`).run();
      const a = heldTransactionThatRollsBack(db, async () => {
        await db.prepare(`UPDATE ${locked} SET n = n + 1 WHERE id = 1`).run();
        await db.prepare(`INSERT INTO ${rows} VALUES (1)`).run();
      });
      await a.inside;
      const write = db.prepare(`UPDATE ${locked} SET n = n + 10 WHERE id = 1`).run();
      await quiesce();
      // Awaited before the transaction is released: a read queued behind the
      // waiting write would time this test out.
      const seen = (await db.prepare(`SELECT COUNT(*) AS n FROM ${rows}`).get()) as { n: number | string };
      a.release();
      expect(await a.done).toBe("rolled back");
      await write;
      expect(Number(seen.n)).toBe(0);
      const after = (await db.prepare(`SELECT n FROM ${locked} WHERE id = 1`).get()) as { n: number | string };
      expect(Number(after.n)).toBe(10);
    } finally {
      await db.exec(`DROP TABLE IF EXISTS ${locked}`).catch(() => undefined);
      await db.exec(`DROP TABLE IF EXISTS ${rows}`).catch(() => undefined);
      await closeDatabase(db);
    }
  }, 30_000);
});

describe.skipIf(!liveUrl)("Postgres (live): a role allowed one connection", () => {
  // When a second session cannot be opened, a read outside another
  // caller's transaction waits for it on the one session instead of failing
  // (and still never sees its rows).
  it("a read outside another caller's transaction waits for it and sees only committed rows", async () => {
    const admin = await connectPostgres(liveUrl as string);
    const role = "fh_one_connection";
    const table = uniq("fh_limited");
    let db: Db | undefined;
    try {
      await admin.exec(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} LOGIN PASSWORD 'fh-one' CONNECTION LIMIT 1; END IF; END $$`,
      );
      await admin.exec(`CREATE TABLE ${table} (x INTEGER)`);
      await admin.exec(`GRANT ALL ON ${table} TO ${role}`);
      const url = new URL(liveUrl as string);
      url.username = role;
      url.password = "fh-one";
      db = await connectPostgres(url.toString());
      const one = db;
      const a = heldTransactionThatRollsBack(one, async () => {
        await one.prepare(`INSERT INTO ${table} VALUES (1)`).run();
      });
      await a.inside;
      const read = (one.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as Promise<{ n: number | string }>).then(
        (row) => ({ n: Number(row.n), error: null as string | null }),
        (err: Error) => ({ n: -1, error: err.message }),
      );
      await quiesce();
      a.release();
      expect(await a.done).toBe("rolled back");
      expect(await read).toEqual({ n: 0, error: null });
    } finally {
      if (db) await closeDatabase(db);
      await admin.exec(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
      await closeDatabase(admin);
    }
  }, 30_000);
});

describe("Postgres: a second session that cannot be opened", () => {
  // The same without a server: the backend offers a second session but opening
  // it fails (as at a connection limit). An outside read falls back to
  // waiting on the one session; it neither fails nor sees unfinished rows.
  it("a read outside another caller's transaction waits on the one session instead of failing", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    const db = attachPostgres({
      async query(sql, params) {
        const result = await pg.query(sql, params ?? []);
        return {
          rows: result.rows as Record<string, unknown>[],
          rowCount: result.affectedRows ?? result.rowCount ?? result.rows.length,
        };
      },
      async exec(sql) {
        await pg.exec(sql);
      },
      async close() {
        await pg.close();
      },
      async openSession() {
        throw new Error("sorry, too many clients already");
      },
    });
    try {
      await db.exec("CREATE TABLE t (x INTEGER)");
      const a = heldTransactionThatRollsBack(db, async () => {
        await db.prepare("INSERT INTO t VALUES (1)").run();
      });
      await a.inside;
      const read = (db.prepare("SELECT COUNT(*) AS n FROM t").get() as Promise<{ n: number | string }>).then(
        (row) => ({ n: Number(row.n), error: null as string | null }),
        (err: Error) => ({ n: -1, error: err.message }),
      );
      await quiesce();
      a.release();
      expect(await a.done).toBe("rolled back");
      expect(await read).toEqual({ n: 0, error: null });
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Postgres: a lost or refused second session, and a closed handle
// ---------------------------------------------------------------------------

/** A PGlite-backed handle whose backend offers a second session from `openSession`. */
async function pgliteWithSessions(openSession: () => Promise<{
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
  exec: (sql: string) => Promise<void>;
  close: () => Promise<void>;
}>): Promise<Db> {
  const pg = new PGlite();
  await pg.waitReady;
  return attachPostgres({
    async query(sql, params) {
      const result = await pg.query(sql, params ?? []);
      return {
        rows: result.rows as Record<string, unknown>[],
        rowCount: result.affectedRows ?? result.rowCount ?? result.rows.length,
      };
    },
    async exec(sql) {
      await pg.exec(sql);
    },
    async close() {
      await pg.close();
    },
    openSession,
  });
}

describe("Postgres: the second session's retry window", () => {
  // After the second session fails to open, reads go to the main
  // session and no new open is tried until the window has passed, so a role
  // at its connection limit does not pay a refused connect on every read.
  it("tries one open for many reads, and again only after the window", async () => {
    let opens = 0;
    const db = await pgliteWithSessions(async () => {
      opens += 1;
      throw new Error("sorry, too many clients already");
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let i = 0; i < 50; i++) {
        expect(await db.prepare("SELECT 1 AS n").get()).toEqual({ n: 1 });
      }
      expect(opens).toBe(1);
      vi.setSystemTime(Date.now() + 61_000);
      await db.prepare("SELECT 1 AS n").get();
      expect(opens).toBe(2);
    } finally {
      vi.useRealTimers();
      await closeDatabase(db);
    }
  }, 60_000);
});

describe("a closed handle", () => {
  // A statement after close() is refused, and on Postgres it never opens a
  // second session that nobody would close (it would keep the process up).
  const CLOSED = "This store connection is closed.";

  it("refuses a statement after close (SQLite)", async () => {
    const db = openDatabase(path.join(scratch, "closed.db"));
    await db.exec("CREATE TABLE t (x INTEGER)");
    await closeDatabase(db);
    await expect(db.prepare("SELECT COUNT(*) AS n FROM t").get()).rejects.toThrow(CLOSED);
    await expect(db.exec("INSERT INTO t VALUES (1)")).rejects.toThrow(CLOSED);
  });

  it("refuses a statement after close and opens no second session (Postgres)", async () => {
    let opens = 0;
    let shared: Db | undefined;
    const db = await pgliteWithSessions(async () => {
      opens += 1;
      // The test engine has one session: hand back a view of it.
      return {
        query: async (sql, params) => {
          const r = (await shared!.prepare(sql).all(...((params ?? []) as never[]))) as Record<string, unknown>[];
          return { rows: r, rowCount: r.length };
        },
        exec: async (sql) => {
          await shared!.exec(sql);
        },
        close: async () => undefined,
      };
    });
    shared = await openPgliteDatabase();
    try {
      await db.prepare("SELECT 1 AS n").get();
      const before = opens;
      await closeDatabase(db);
      await expect(db.prepare("SELECT 1 AS n").get()).rejects.toThrow(CLOSED);
      expect(opens).toBe(before);
    } finally {
      await closeDatabase(shared);
    }
  }, 60_000);
});

/**
 * Resolves when a `pg` client in this process first hears that its connection
 * ended (it emits "error", or "end"): the moment the driver itself learns of a
 * server-side kill. Wraps the prototype's `emit` until `restore()`.
 */
function firstClientLoss(): { heard: Promise<void>; restore: () => void } {
  const proto = pg.Client.prototype as unknown as { emit: (event: unknown, ...rest: unknown[]) => boolean };
  const own = Object.prototype.hasOwnProperty.call(proto, "emit");
  const emit = proto.emit;
  let mark!: () => void;
  const heard = new Promise<void>((r) => (mark = r));
  proto.emit = function (this: unknown, event: unknown, ...rest: unknown[]) {
    if (event === "error" || event === "end") mark();
    return emit.call(this, event, ...rest);
  };
  return {
    heard,
    restore: () => {
      if (own) proto.emit = emit;
      else delete (proto as { emit?: unknown }).emit;
    },
  };
}

/** Resolve with the value, or "timeout" after `ms`: a hang fails, it does not stall. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

describe.skipIf(!liveUrl)("Postgres (live): a session the server ends", () => {
  // A pg client with no "error" listener turns a dropped connection into an
  // uncaught exception; a dead second session must not leave reads broken.
  let uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  beforeEach(() => {
    uncaught = [];
    process.on("uncaughtException", onUncaught);
  });
  afterEach(() => {
    process.off("uncaughtException", onUncaught);
  });

  it("after the session that answers reads is killed, the next read and a write succeed and nothing is thrown uncaught", async () => {
    const db = await connectPostgres(liveUrl as string);
    const admin = await connectPostgres(liveUrl as string);
    const table = uniq("fh_killed");
    const loss = firstClientLoss();
    try {
      await db.exec(`CREATE TABLE ${table} (x INTEGER)`);
      const reader = (await db.prepare("SELECT pg_backend_pid() AS pid").get()) as { pid: number };
      await admin.exec(`SELECT pg_terminate_backend(${Number(reader.pid)})`);
      // Wait until the killed session's client has heard of it while idle
      // (the moment a client with no "error" listener throws uncaught), then
      // read: the read meets a session already known to be gone.
      expect(await within(loss.heard, 20_000), "no client heard the kill").not.toBe("timeout");
      const read = (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()) as { n: number | string };
      expect(Number(read.n)).toBe(0);
      await db.prepare(`INSERT INTO ${table} VALUES (1)`).run();
      expect(uncaught).toEqual([]);
    } finally {
      loss.restore();
      await admin.exec(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
      await closeDatabase(admin).catch(() => undefined);
      await closeDatabase(db).catch(() => undefined);
    }
  }, 30_000);

  it("an idle-session timeout on the server's side does not crash the process, and the next statement settles", async () => {
    const admin = await connectPostgres(liveUrl as string);
    const role = "fh_idle_timeout";
    const table = uniq("fh_idle");
    let db: Db | undefined;
    try {
      await admin.exec(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} LOGIN PASSWORD 'fh-idle'; END IF; END $$`,
      );
      await admin.exec(`ALTER ROLE ${role} SET idle_session_timeout = '400ms'`);
      await admin.exec(`CREATE TABLE ${table} (x INTEGER)`);
      await admin.exec(`GRANT ALL ON ${table} TO ${role}`);
      const url = new URL(liveUrl as string);
      url.username = role;
      url.password = "fh-idle";
      db = await connectPostgres(url.toString());
      await db.prepare(`INSERT INTO ${table} VALUES (1)`).run();
      await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
      // Past the server's idle timeout for every session this handle holds.
      await new Promise((r) => setTimeout(r, 1200));
      const settled = await db
        .prepare(`SELECT COUNT(*) AS n FROM ${table}`)
        .get()
        .then(
          () => "answered",
          () => "refused",
        );
      expect(["answered", "refused"]).toContain(settled);
      expect(uncaught).toEqual([]);
    } finally {
      if (db) await closeDatabase(db).catch(() => undefined);
      await admin.exec(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
      await closeDatabase(admin).catch(() => undefined);
    }
  }, 30_000);
});

describe("Postgres: a second session lost under a read", () => {
  // Without a server: the connection drops while a read is on the
  // second session (no "error" event first). That read is answered by the
  // main session, the lost session is closed, and no new one is opened
  // within the retry window.
  it("answers the read on the main session, closes the lost one and does not reopen at once", async () => {
    let opens = 0;
    let closes = 0;
    const db = await pgliteWithSessions(async () => {
      opens += 1;
      return {
        query: async () => {
          throw new Error("Connection terminated unexpectedly");
        },
        exec: async () => undefined,
        close: async () => {
          closes += 1;
        },
      };
    });
    try {
      await db.exec("CREATE TABLE t (x INTEGER)");
      await db.prepare("INSERT INTO t VALUES (1)").run();
      const first = (await db.prepare("SELECT COUNT(*) AS n FROM t").get()) as { n: number | string };
      expect(Number(first.n)).toBe(1);
      expect(opens).toBe(1);
      expect(closes).toBe(1);
      const again = (await db.prepare("SELECT COUNT(*) AS n FROM t").get()) as { n: number | string };
      expect(Number(again.n)).toBe(1);
      expect(opens).toBe(1);
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Guards on the connection, its owners and its sessions
// ---------------------------------------------------------------------------

/** Settles a flag when `p` settles, so a test can see that it has not yet. */
function track<T>(p: Promise<T>) {
  const state = { settled: false };
  const done = p.then(
    (value) => {
      state.settled = true;
      return { value, error: null as string | null };
    },
    (err: Error) => {
      state.settled = true;
      return { value: undefined as T | undefined, error: err.message };
    },
  );
  return { state, done };
}

describe("tool calls that arrive while the session is starting", () => {
  async function starting() {
    const inner = openDatabase(path.join(scratch, "starting.db"));
    await applySchema(inner);
    const { db, arm } = holdable(inner);
    const sessionManager = sessionMod.createSessionManager(db);
    const factManager = factMod.createFactManager(db, sessionManager);
    const hold = arm(/INSERT INTO sessions\b/);
    const started = sessionManager.startSession("test-client", null);
    await hold.reached;
    return { inner, sessionManager, factManager, hold, started };
  }

  it("log_event waits for the session and writes under it", async () => {
    const { inner, sessionManager, hold, started } = await starting();
    try {
      const call = track(
        sessionManager.logEvent({ event_type: "message", role: "user", content: "Alex prefers tea" }),
      );
      await quiesce();
      expect(call.state.settled).toBe(false);
      hold.release();
      await started;
      const outcome = await call.done;
      expect(outcome.error).toBeNull();
      expect(outcome.value?.mcp_session_id).toBe(sessionManager.getActiveSession()?.id);
    } finally {
      await closeDatabase(inner);
    }
  });

  it("get_session_context waits for the session instead of answering for none", async () => {
    const { inner, factManager, hold, started } = await starting();
    try {
      const call = track(factManager.getSessionContext());
      await quiesce();
      expect(call.state.settled).toBe(false);
      hold.release();
      await started;
      expect((await call.done).error).toBeNull();
    } finally {
      await closeDatabase(inner);
    }
  });
});

describe("owners inside owners", () => {
  it("holdConnection inside a transaction runs inline, as part of that transaction", async () => {
    const { holdConnection } = await import("../../src/db/connection.js");
    const db = openDatabase(path.join(scratch, "hold-inside.db"));
    try {
      await db.exec("CREATE TABLE t (x TEXT)");
      const outcome = await withTransaction(db, async () => {
        await holdConnection(db, async () => {
          await db.prepare("INSERT INTO t VALUES ('held')").run();
        });
        throw new Error("the transaction rolls back");
      }).then(
        () => "committed",
        () => "rolled back",
      );
      expect(outcome).toBe("rolled back");
      expect(await count(db, "t")).toBe(0);
    } finally {
      await closeDatabase(db);
    }
  }, 10_000);

  it("inside a transaction on one handle, a transaction on another still owns the first handle's statements", async () => {
    const a = openDatabase(path.join(scratch, "nest-a.db"));
    const b = openDatabase(path.join(scratch, "nest-b.db"));
    try {
      await a.exec("CREATE TABLE t (x TEXT)");
      await b.exec("CREATE TABLE t (x TEXT)");
      const outcome = await withTransaction(a, async () => {
        await a.prepare("INSERT INTO t VALUES ('a1')").run();
        await withTransaction(b, async () => {
          await b.prepare("INSERT INTO t VALUES ('b1')").run();
          // Still this stack's transaction on handle a: runs now, inside it.
          await a.prepare("INSERT INTO t VALUES ('a2')").run();
        });
        throw new Error("a rolls back");
      }).then(
        () => "committed",
        () => "rolled back",
      );
      expect(outcome).toBe("rolled back");
      expect(await count(a, "t")).toBe(0);
      expect(await count(b, "t")).toBe(1);
    } finally {
      await closeDatabase(a);
      await closeDatabase(b);
    }
  }, 10_000);
});

/**
 * A fake second session: answers reads with one row and records the session
 * settings (`SET …`) it was given. The engine's own per-session prelude is
 * not a setting the handle recorded, so it is not listed.
 */
function fakeSide(opts: { failExec?: boolean } = {}) {
  const ran: string[] = [];
  let closes = 0;
  const session = {
    query: async () => ({ rows: [{ n: 1 }], rowCount: 1 }),
    exec: async (sql: string) => {
      if (!/^\s*SET\b/i.test(sql)) return;
      ran.push(sql);
      if (opts.failExec) throw new Error("permission denied to set parameter");
    },
    close: async () => {
      closes += 1;
    },
  };
  return { session, ran, closes: () => closes };
}

describe("Postgres: the second session's life", () => {
  it("closing the handle while the second session is opening closes that session", async () => {
    const side = fakeSide();
    let letOpen!: () => void;
    const opened = new Promise<void>((r) => (letOpen = r));
    let asked!: () => void;
    const askedToOpen = new Promise<void>((r) => (asked = r));
    const db = await pgliteWithSessions(async () => {
      asked();
      await opened;
      return side.session;
    });
    const read = track(db.prepare("SELECT 1 AS n").get());
    await askedToOpen;
    const closing = closeDatabase(db);
    await quiesce();
    letOpen();
    await closing;
    const outcome = await read.done;
    expect(side.closes()).toBe(1);
    expect(outcome.error).toBe("This store connection is closed.");
  }, 60_000);

  it("a second session whose settings cannot be replayed is closed, and the read goes to the main session", async () => {
    const side = fakeSide({ failExec: true });
    let opens = 0;
    const db = await pgliteWithSessions(async () => {
      opens += 1;
      return side.session;
    });
    try {
      await db.exec("SET application_name = 'facthouse-test'");
      const row = (await db.prepare("SELECT 2 AS n").get()) as { n: number };
      expect(row.n).toBe(2);
      expect(opens).toBe(1);
      expect(side.ran).toEqual(["SET application_name = 'facthouse-test'"]);
      expect(side.closes()).toBe(1);
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);

  it("a session setting made after the second session opened is run on it too", async () => {
    const side = fakeSide();
    const db = await pgliteWithSessions(async () => side.session);
    try {
      expect(await db.prepare("SELECT 1 AS n").get()).toEqual({ n: 1 });
      expect(side.ran).toEqual([]);
      await db.exec("SET application_name = 'facthouse-test'");
      expect(side.ran).toEqual(["SET application_name = 'facthouse-test'"]);
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});

describe.skipIf(!liveUrl)("Postgres (live): losing the consolidation lock's session", () => {
  it("says the lock's session was lost, not the store's connection", async () => {
    const { acquireLock, releaseLock } = await import("../../src/db/consolidation-lock.js");
    const admin = await connectPostgres(liveUrl as string);
    const schema = uniq("fh_lock");
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    let db: Db | undefined;
    try {
      await admin.exec(`CREATE SCHEMA ${schema}`);
      db = await connectPostgres(liveUrl as string);
      await db.exec(`SET search_path TO ${schema}`);
      await applySchema(db);
      expect(await acquireLock(db, "holder-a")).toBe(true);
      const row = (await admin
        .prepare(
          "SELECT pid FROM pg_stat_activity WHERE query ILIKE '%pg_try_advisory_lock%' AND pid <> pg_backend_pid() ORDER BY backend_start DESC LIMIT 1",
        )
        .get()) as { pid: number } | undefined;
      expect(row).toBeDefined();
      await admin.exec(`SELECT pg_terminate_backend(${Number(row!.pid)})`);
      // The client learns of the closed connection from the server, and says
      // so: wait for that line, with a ceiling.
      const deadline = Date.now() + 20_000;
      while (!errors.some((e) => /consolidation lock/.test(e)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(errors.some((e) => /consolidation lock/.test(e))).toBe(true);
      expect(errors.filter((e) => /Lost the Postgres connection/.test(e))).toEqual([]);
      await releaseLock(db, "holder-a").catch(() => undefined);
    } finally {
      spy.mockRestore();
      if (db) await closeDatabase(db).catch(() => undefined);
      await admin.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      await closeDatabase(admin).catch(() => undefined);
    }
  }, 30_000);
});

describe("Postgres: a session setting the main session refused", () => {
  // A setting is the handle's only once the main session has taken it: one
  // that failed there must not be replayed on a second session opened later.
  it("is not replayed on the second session", async () => {
    const side = fakeSide();
    const db = await pgliteWithSessions(async () => side.session);
    try {
      await expect(db.exec("SET facthouse_no_such_setting TO 1")).rejects.toThrow();
      await db.exec("SET application_name = 'facthouse-test'");
      expect(await db.prepare("SELECT 1 AS n").get()).toEqual({ n: 1 });
      expect(side.ran).toEqual(["SET application_name = 'facthouse-test'"]);
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});

describe.skipIf(!liveUrl)("Postgres (live): a role allowed two connections", () => {
  // The store's connection plus the session that answers reads is already
  // two. Taking the consolidation lock needs one more; at the limit, the
  // reads' session gives way so the lock can be taken, as it could before
  // there was a second session.
  it("still takes the consolidation lock after a read opened the reads' session", async () => {
    const { acquireLock, releaseLock, getLockState } = await import("../../src/db/consolidation-lock.js");
    const admin = await connectPostgres(liveUrl as string);
    const role = "fh_two_connections";
    const schema = uniq("fh_two");
    let db: Db | undefined;
    try {
      await admin.exec(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} LOGIN PASSWORD 'fh-two' CONNECTION LIMIT 2; END IF; END $$`,
      );
      await admin.exec(`CREATE SCHEMA ${schema} AUTHORIZATION ${role}`);
      const url = new URL(liveUrl as string);
      url.username = role;
      url.password = "fh-two";
      db = await connectPostgres(url.toString());
      await db.exec(`SET search_path TO ${schema}`);
      await applySchema(db);
      // A plain read opens the reads' session: two connections now.
      await db.prepare("SELECT COUNT(*) AS n FROM facts").get();
      const outcome = await acquireLock(db, "holder-a").then(
        (taken) => ({ taken, error: null as string | null }),
        (err: Error) => ({ taken: false, error: err.message }),
      );
      expect(outcome).toEqual({ taken: true, error: null });
      expect((await getLockState(db))?.holder).toBe("holder-a");
      // Reads still work while the lock's session holds the second connection.
      expect(await db.prepare("SELECT 1 AS n").get()).toEqual({ n: 1 });
      await releaseLock(db, "holder-a");
    } finally {
      if (db) await closeDatabase(db).catch(() => undefined);
      await admin.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      await closeDatabase(admin).catch(() => undefined);
    }
  }, 30_000);
});

describe("read tools that arrive while the session is starting", () => {
  /** A stand-in MCP server that keeps each tool's handler. */
  function toolServer() {
    const handlers: Record<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>> = {};
    const server = {
      tool: (name: string, ...rest: unknown[]) => {
        handlers[name] = rest[rest.length - 1] as never;
      },
      registerTool: () => undefined,
      registerResource: () => undefined,
      resource: () => undefined,
    };
    return { server, handlers };
  }

  it("get_events waits for the session instead of saying there is none", async () => {
    const inner = openDatabase(path.join(scratch, "events-start.db"));
    try {
      await applySchema(inner);
      const { db, arm } = holdable(inner);
      const sessionManager = sessionMod.createSessionManager(db);
      const { server, handlers } = toolServer();
      sessionMod.registerSessionReadTools(server as never, sessionManager, db);
      const hold = arm(/INSERT INTO sessions\b/);
      const started = sessionManager.startSession("test-client", null);
      await hold.reached;
      const call = track(handlers["get_events"]!({ limit: 50 }));
      await quiesce();
      expect(call.state.settled).toBe(false);
      hold.release();
      await started;
      const outcome = await call.done;
      expect(outcome.error).toBeNull();
      expect(outcome.value?.isError).not.toBe(true);
    } finally {
      await closeDatabase(inner);
    }
  });

  it("check_fact records the answer under the session that was starting", async () => {
    const { insertFact } = await import("../../src/db/facts.js");
    const inner = openDatabase(path.join(scratch, "check-start.db"));
    try {
      await applySchema(inner);
      const fact = await insertFact(inner, { content: "Alex prefers tea", domain: "preferences", source_type: "conversation" } as never);
      const { db, arm } = holdable(inner);
      const sessionManager = sessionMod.createSessionManager(db);
      const factManager = factMod.createFactManager(db, sessionManager);
      const { server, handlers } = toolServer();
      factManager.registerTools(server as never);
      const hold = arm(/INSERT INTO sessions\b/);
      const started = sessionManager.startSession("test-client", null);
      await hold.reached;
      const call = track(handlers["check_fact"]!({ fact_id: fact.id, answer: "confirmed" }));
      await quiesce();
      hold.release();
      await started;
      expect((await call.done).error).toBeNull();
      const row = (await inner.prepare("SELECT session_id FROM fact_checks WHERE fact_id = ?").get(fact.id)) as
        | { session_id: string | null }
        | undefined;
      expect(row).toBeDefined();
      expect(row!.session_id).toBe(sessionManager.getActiveSession()?.id);
    } finally {
      await closeDatabase(inner);
    }
  });
});

describe.skipIf(!liveUrl)("Postgres (live): the consolidation lock at two connections, with a read running", () => {
  // Closing a session whose query is still running drops the socket, but
  // Postgres keeps that connection counted until the query ends. The lock
  // must wait for the reads' session's running reads before closing it, and
  // allow the server a moment to free the slot.
  it.each([0.5, 1.5])("takes the lock while a %s s read is running on the reads' session", async (seconds) => {
    const { acquireLock, releaseLock } = await import("../../src/db/consolidation-lock.js");
    const admin = await connectPostgres(liveUrl as string);
    const role = "fh_two_connections";
    const schema = uniq("fh_busy");
    let db: Db | undefined;
    try {
      await admin.exec(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} LOGIN PASSWORD 'fh-two' CONNECTION LIMIT 2; END IF; END $$`,
      );
      await admin.exec(`CREATE SCHEMA ${schema} AUTHORIZATION ${role}`);
      const url = new URL(liveUrl as string);
      url.username = role;
      url.password = "fh-two";
      db = await connectPostgres(url.toString());
      await db.exec(`SET search_path TO ${schema}`);
      await applySchema(db);
      await db.prepare("SELECT COUNT(*) AS n FROM facts").get();
      const running = track(db.prepare(`SELECT pg_sleep(${seconds}) IS NULL AS slept`).get());
      await quiesce();
      const outcome = await acquireLock(db, "holder-a").then(
        (taken) => ({ taken, error: null as string | null }),
        (err: Error) => ({ taken: false, error: err.message }),
      );
      expect(outcome).toEqual({ taken: true, error: null });
      // The running read still gets its answer.
      expect((await running.done).error).toBeNull();
      await releaseLock(db, "holder-a");
    } finally {
      if (db) await closeDatabase(db).catch(() => undefined);
      await admin.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      await closeDatabase(admin).catch(() => undefined);
    }
  }, 30_000);
});

describe("Postgres: giving up the reads' session while a read is stuck on it", () => {
  // A read can wait indefinitely on the reads' session (behind another
  // caller's DDL lock). Giving the session up waits for running reads only
  // for a bounded time, then closes it; the cut-off read is answered on the
  // main session.
  it("does not wait for the stuck read for ever, and the read is still answered", async () => {
    const { releaseReadSession } = await import("../../src/db/postgres.js");
    let cut!: (err: Error) => void;
    const stuck = new Promise<never>((_, reject) => (cut = reject));
    let reached!: () => void;
    const onSide = new Promise<void>((r) => (reached = r));
    let opens = 0;
    const db = await pgliteWithSessions(async () => {
      opens += 1;
      return {
        query: async (sql: string) => {
          if (/pg_sleep|stuck/i.test(sql)) {
            reached();
            return stuck;
          }
          return { rows: [{ n: 1 }], rowCount: 1 };
        },
        exec: async () => undefined,
        close: async () => cut(new Error("Connection terminated")),
      };
    });
    try {
      expect(await db.prepare("SELECT 1 AS n").get()).toEqual({ n: 1 });
      const read = track(db.prepare("SELECT 'stuck' AS s").get());
      await onSide;
      expect(await releaseReadSession(db)).toBe(true);
      const outcome = await read.done;
      expect(outcome.error).toBeNull();
      expect(outcome.value).toEqual({ s: "stuck" });
      expect(opens).toBe(1);
    } finally {
      await closeDatabase(db);
    }
  }, 20_000);
});

describe("Postgres: the lock's session while the server frees a slot", () => {
  // After the reads' session is given up, Postgres can still count its
  // connection for a moment. The lock's open is retried for a short, bounded
  // while on a connection-limit refusal.
  it("is opened on a later try when the first retry is still refused", async () => {
    const { acquireLock, releaseLock } = await import("../../src/db/consolidation-lock.js");
    const answers = { query: async () => ({ rows: [{ n: 0, locked: true }], rowCount: 1 }), exec: async () => undefined, close: async () => undefined };
    const limit = () => Object.assign(new Error('too many connections for role "fh"'), { code: "53300" });
    let opens = 0;
    const db = await pgliteWithSessions(async () => {
      opens += 1;
      if (opens === 2 || opens === 3) throw limit();
      return answers;
    });
    try {
      await applySchema(db);
      await db.prepare("SELECT 1 AS n").get();
      expect(opens).toBe(1);
      expect(await acquireLock(db, "holder-a")).toBe(true);
      expect(opens).toBe(4);
      await releaseLock(db, "holder-a");
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});
