/**
 * Database handle. SQLite via Node's built-in `node:sqlite` is the default
 * engine; the methods are async so the Postgres adapter can use `pg` without
 * converting callers a second time.
 *
 * Uses the built-in module rather than a native addon by necessity, not
 * preference: npm 12 made dependency lifecycle scripts opt-in, so
 * better-sqlite3's `prebuild-install || node-gyp rebuild` no longer runs and no
 * native binary is produced. The package then installs "successfully" and
 * throws "Could not locate the bindings file" at runtime. An author cannot
 * grant that approval for a user, and requiring everyone to pass
 * `--allow-scripts` would break zero-config install. A built-in module has no
 * install step to block.
 *
 * This module is the ONLY runtime coupling to the SQLite driver — everything
 * else imports `Db` from here.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue, StatementSync } from "node:sqlite";
import { SCHEMA_VERSION } from "./schema-version.js";
import { STORE_GUARD_FUNCTION } from "./store-guard.js";

/**
 * A value bindable to a `?` placeholder. Re-exported so callers building
 * dynamic parameter lists don't have to import the driver directly.
 */
export type SqlParam = SQLInputValue;

/** Result of a mutating statement. `changes` is always a number. */
export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

/**
 * A prepared statement. `prepare` itself is synchronous (it only holds SQL);
 * execution is async so a network engine can sit behind the same shape.
 */
export interface Statement {
  run(...params: SqlParam[]): Promise<RunResult>;
  get(...params: SqlParam[]): Promise<unknown>;
  all(...params: SqlParam[]): Promise<unknown[]>;
}

/** Which engine is behind this handle. */
export type Dialect = "sqlite" | "postgres";

/**
 * The database handle type. Import this rather than the driver directly.
 *
 * `exec` / `prepare` / transactions are the portable surface. PRAGMA helpers
 * stay SQLite-only and live beside this type.
 */
export interface Db {
  readonly dialect: Dialect;
  exec(sql: string): Promise<void>;
  prepare(sql: string): Statement;
  close(): Promise<void>;
  /**
   * Run `fn` inside a transaction: commit on success, roll back on throw.
   * Nested calls are savepoints.
   */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
}

class SqliteStatement implements Statement {
  constructor(private readonly stmt: StatementSync) {}

  async run(...params: SqlParam[]): Promise<RunResult> {
    const result = this.stmt.run(...params);
    return {
      changes: Number(result.changes),
      lastInsertRowid: result.lastInsertRowid,
    };
  }

  async get(...params: SqlParam[]): Promise<unknown> {
    return this.stmt.get(...params);
  }

  async all(...params: SqlParam[]): Promise<unknown[]> {
    return this.stmt.all(...params);
  }
}

class SqliteDb implements Db {
  readonly dialect = "sqlite" as const;
  constructor(private readonly raw: DatabaseSync) {}

  async exec(sql: string): Promise<void> {
    this.raw.exec(sql);
  }

  prepare(sql: string): Statement {
    return new SqliteStatement(this.raw.prepare(sql));
  }

  async close(): Promise<void> {
    await runCloseHooks(this);
    try {
      this.raw.close();
    } catch {
      // Already closed — ignore.
    }
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    return withSqliteTransaction(this, fn);
  }
}

/**
 * Open or create a SQLite database at the given path.
 * Pass ":memory:" for in-memory databases (tests).
 *
 * Opening stays synchronous: `DatabaseSync` construction and the boot
 * PRAGMAs are local. Every statement after that is async.
 */
export function openDatabase(dbPath: string): Db {
  assertSupportedNode();
  // The busy timeout is set by the constructor, before any statement runs:
  // the first statement on a WAL store another process is opening (or
  // recovering) meets SQLITE_BUSY, and with no timeout yet it throws at once.
  const raw = new DatabaseSync(dbPath, { timeout: SQLITE_BUSY_TIMEOUT_MS });
  try {
    raw.exec("PRAGMA journal_mode = WAL");
    raw.exec("PRAGMA foreign_keys = ON");
    // The store's write guard compares this with `store_meta.min_write_schema`
    // inside every write (see store-guard.ts). Registered on every connection:
    // a connection without it cannot write a guarded store at all.
    raw.function(STORE_GUARD_FUNCTION, () => SCHEMA_VERSION);
  } catch (err) {
    // A failed open must not keep holding the file.
    raw.close();
    throw err;
  }

  return new SqliteDb(raw);
}

/**
 * How long one statement waits for another process's lock (or its WAL
 * recovery) before failing with "database is locked". Every SQLite open in
 * the engine passes it to the `DatabaseSync` constructor.
 */
export const SQLITE_BUSY_TIMEOUT_MS = 5000;

/**
 * Another connection held the write lock past the busy timeout ("database is
 * locked"). A refusal for now, not a fault: a caller that can wait keeps its
 * work for the next try.
 */
export function isStoreBusyError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /database is locked|SQLITE_BUSY/i.test(message);
}

/**
 * SQLite refused a write because the disk (or a page limit something else set
 * on this connection) is full: result code SQLITE_FULL (13), extended codes
 * included. Facthouse's own disk budget never sets a page limit, so this
 * means the disk. A refusal for now, not a fault of the line being written.
 */
export function isSqliteFullError(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && (code & 0xff) === 13;
}

/** The oldest Node on the 22 line whose bundled SQLite has what the store needs. */
export const NODE_FLOOR_MESSAGE = "Facthouse needs Node 22.16 or 24+";

let nodeChecked = false;

/**
 * Node's bundled SQLite gained FTS5 (keyword search) in 22.16, and
 * `DatabaseSync.function` (the store's write guard) in 22.13. On an older
 * Node, or a build without FTS5, say so plainly, once, instead of "no such
 * module: fts5" or "raw.function is not a function" from deep inside the
 * first open. The FTS5 probe is one in-memory table, once per process.
 */
function assertSupportedNode(): void {
  if (nodeChecked) return;
  const fail = () => new Error(`${NODE_FLOOR_MESSAGE} (this is ${process.version}).`);
  if (typeof (DatabaseSync.prototype as { function?: unknown }).function !== "function") {
    throw fail();
  }
  const probe = new DatabaseSync(":memory:");
  try {
    probe.exec("CREATE VIRTUAL TABLE fts_probe USING fts5(a)");
  } catch {
    throw fail();
  } finally {
    probe.close();
  }
  nodeChecked = true;
}

/**
 * Write a consistent copy of a SQLite file without ever opening it for
 * writing: a read-only connection runs `VACUUM INTO`. The source file (and
 * its WAL) is left exactly as it was. Used to read another store for a merge.
 */
export function snapshotSqliteFile(sourcePath: string, destPath: string): void {
  assertSupportedNode();
  const raw = new DatabaseSync(sourcePath, { readOnly: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
  try {
    raw.prepare("VACUUM INTO ?").run(destPath);
  } finally {
    raw.close();
  }
  // A read-only connection on a WAL store may leave -wal/-shm files beside it.
  // They are never removed here: a process that opened the store meanwhile
  // owns them, and deleting them under it corrupts the store (POSIX).
}

/** Close the database connection. Safe to call multiple times. */
export async function closeDatabase(db: Db): Promise<void> {
  await db.close();
}

/**
 * Run when this handle closes, before the underlying connection drops.
 * Used so a session advisory lock is released with the store that holds it.
 */
const closeHooks = new WeakMap<object, Array<() => Promise<void>>>();

export function onDatabaseClose(db: object, hook: () => Promise<void>): void {
  const list = closeHooks.get(db);
  if (list) list.push(hook);
  else closeHooks.set(db, [hook]);
}

export async function runCloseHooks(db: object): Promise<void> {
  const list = closeHooks.get(db);
  closeHooks.delete(db);
  if (!list) return;
  for (const hook of list) {
    try {
      await hook();
    } catch {
      // Closing still has to finish. A hook must not strand the connection.
    }
  }
}

// ---------------------------------------------------------------------------
// Pragmas (SQLite-only)
// ---------------------------------------------------------------------------

/**
 * Read a scalar pragma (e.g. `user_version`, `data_version`).
 *
 * Returns 0 when absent or non-numeric so callers get a number without
 * repeating a type guard at every site.
 */
export async function pragmaRead(db: Db, name: string): Promise<number> {
  const row = (await db.prepare(`PRAGMA ${name}`).get()) as
    | Record<string, unknown>
    | undefined;
  const value = row?.[name];
  return typeof value === "number" ? value : 0;
}

/**
 * Write a pragma, e.g. `pragmaWrite(db, "user_version = 4")`.
 *
 * Some pragmas — notably `foreign_keys` — are silently ignored inside a
 * transaction. Schema migrations toggle it around table rebuilds and must
 * therefore stay outside one.
 */
export async function pragmaWrite(db: Db, statement: string): Promise<void> {
  await db.exec(`PRAGMA ${statement}`);
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

/**
 * Per-connection transaction depth, keyed by handle so that multiple open
 * databases (tests routinely open several) can't corrupt each other's nesting.
 */
const txDepth = new WeakMap<object, number>();

/** Serialises top-level transactions per handle. Nested calls are savepoints. */
const txTail = new WeakMap<object, Promise<unknown>>();

/**
 * True while running inside a transaction's `fn` on this async stack.
 * Concurrent callers on the same handle also see `txDepth > 0`, so depth
 * alone cannot tell nest from overlap — two MCP tools share one connection,
 * and an await in the first would otherwise let the second BEGIN (or
 * SAVEPOINT) inside the first's work.
 */
const txContext = new AsyncLocalStorage<true>();

/**
 * Run `fn` inside a transaction: commit on success, roll back on throw, and
 * return whatever `fn` returns.
 *
 * Nested calls on the same async stack are SAVEPOINTs, because SQLite cannot
 * BEGIN a transaction within a transaction. Concurrent callers on the same
 * handle are queued instead — an await inside the first must not let the
 * second BEGIN (or SAVEPOINT) into its work. Two MCP tools share one
 * connection; this is what keeps them from interleaving.
 *
 * A failing inner block rolls back only its own work and rethrows, leaving the
 * outer transaction to decide — the same semantics as before.
 */
export async function withTransaction<T>(
  db: Db,
  fn: () => Promise<T>,
): Promise<T> {
  return db.transaction(fn);
}

async function withSqliteTransaction<T>(
  db: SqliteDb,
  fn: () => Promise<T>,
): Promise<T> {
  if (txContext.getStore()) {
    return runSqliteTransaction(db, fn);
  }
  const prev = txTail.get(db) ?? Promise.resolve();
  const run = prev.then(
    () => txContext.run(true, () => runSqliteTransaction(db, fn)),
    () => txContext.run(true, () => runSqliteTransaction(db, fn)),
  );
  txTail.set(
    db,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

async function runSqliteTransaction<T>(
  db: SqliteDb,
  fn: () => Promise<T>,
): Promise<T> {
  const depth = txDepth.get(db) ?? 0;
  const nested = depth > 0;
  // Name includes the depth so nested savepoints can't collide.
  const savepoint = `om_sp_${depth}`;

  // BEGIN IMMEDIATE, not BEGIN. A deferred transaction starts as a reader and
  // upgrades at the first write — and if another connection wrote in the
  // meantime, SQLite fails that upgrade with SQLITE_BUSY *immediately*, ignoring
  // busy_timeout, because waiting could deadlock two transactions each holding a
  // read lock. IMMEDIATE takes the write lock up front, where busy_timeout does
  // apply, so a concurrent writer waits its turn instead of failing.
  //
  // This matters because two AI tools legitimately share one database. Under
  // BEGIN, a capture could fail with "database is locked" purely because another
  // client's server happened to be writing — returned to the assistant as an
  // error result, not raised, so the fact was simply lost. Every caller of this
  // helper writes, so there is no read-only path to penalise.
  if (nested) await db.exec(`SAVEPOINT ${savepoint}`);
  else await db.exec("BEGIN IMMEDIATE");
  txDepth.set(db, depth + 1);

  try {
    const result = await fn();
    if (nested) await db.exec(`RELEASE ${savepoint}`);
    else await db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      if (nested) {
        // Undo this block's work, then discard the savepoint so the outer
        // transaction isn't left holding a stale entry on the stack.
        await db.exec(`ROLLBACK TO ${savepoint}`);
        await db.exec(`RELEASE ${savepoint}`);
      } else {
        await db.exec("ROLLBACK");
      }
    } catch {
      // The transaction may already have been resolved (e.g. a statement
      // aborted it). Never mask the original error with a rollback failure.
    }
    throw err;
  } finally {
    txDepth.set(db, depth);
  }
}
