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

/** What `exec` reports: Postgres's command tag for the last statement (COMMIT answers ROLLBACK when it did not commit). */
export interface ExecResult {
  command?: string;
}

/**
 * The database handle type. Import this rather than the driver directly.
 *
 * `exec` / `prepare` / transactions are the portable surface. PRAGMA helpers
 * stay SQLite-only and live beside this type.
 */
export interface Db {
  readonly dialect: Dialect;
  exec(sql: string): Promise<ExecResult | void>;
  prepare(sql: string): Statement;
  close(): Promise<void>;
  /**
   * Run `fn` inside a transaction: commit on success, roll back on throw.
   * Nested calls are savepoints.
   */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** Own the connection for `fn` without a transaction (`holdConnection`). */
  hold<T>(fn: () => Promise<T>): Promise<T>;
}

class SqliteStatement implements Statement {
  constructor(
    private readonly stmt: StatementSync,
    private readonly gate: ConnectionGate,
  ) {}

  async run(...params: SqlParam[]): Promise<RunResult> {
    return this.gate.statement(() => {
      const result = this.stmt.run(...params);
      return {
        changes: Number(result.changes),
        lastInsertRowid: result.lastInsertRowid,
      };
    });
  }

  async get(...params: SqlParam[]): Promise<unknown> {
    return this.gate.statement(() => this.stmt.get(...params));
  }

  async all(...params: SqlParam[]): Promise<unknown[]> {
    return this.gate.statement(() => this.stmt.all(...params));
  }
}

/** A statement prepared on a closed handle: every call is refused. */
const CLOSED_STATEMENT: Statement = {
  run: () => Promise.reject(new StoreClosedError()),
  get: () => Promise.reject(new StoreClosedError()),
  all: () => Promise.reject(new StoreClosedError()),
};

class SqliteDb implements Db {
  readonly dialect = "sqlite" as const;
  private readonly gate: ConnectionGate;

  constructor(private readonly raw: DatabaseSync) {
    this.gate = new ConnectionGate(this, () => raw.isTransaction, "sqlite");
  }

  async exec(sql: string): Promise<void> {
    await this.gate.statement(() => {
      this.raw.exec(sql);
    });
  }

  prepare(sql: string): Statement {
    if (this.gate.closed) return CLOSED_STATEMENT;
    return new SqliteStatement(this.raw.prepare(sql), this.gate);
  }

  async close(): Promise<void> {
    if (this.gate.closed) return;
    await runCloseHooks(this);
    this.gate.close();
    try {
      this.raw.close();
    } catch {
      // Already closed — ignore.
    }
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    // BEGIN IMMEDIATE, not BEGIN. A deferred transaction starts as a reader
    // and upgrades at the first write — and if another connection wrote in
    // the meantime, SQLite fails that upgrade with SQLITE_BUSY *immediately*,
    // ignoring busy_timeout, because waiting could deadlock two transactions
    // each holding a read lock. IMMEDIATE takes the write lock up front, where
    // busy_timeout does apply, so a concurrent writer waits its turn instead
    // of failing.
    //
    // This matters because two AI tools legitimately share one database.
    // Under BEGIN, a capture could fail with "database is locked" purely
    // because another client's server happened to be writing — returned to
    // the assistant as an error result, not raised, so the fact was simply
    // lost. Every caller of this helper writes, so there is no read-only path
    // to penalise.
    return this.gate.transaction(fn, (db = this) => db.exec("BEGIN IMMEDIATE"));
  }

  async hold<T>(fn: () => Promise<T>): Promise<T> {
    return this.gate.hold(fn);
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
 * Another connection held the lock too long: SQLite past its busy timeout
 * ("database is locked", SQLITE_BUSY), Postgres past a `lock_timeout` or a
 * NOWAIT ("lock timeout", "could not obtain lock"). The error or any error in
 * its cause chain counts (a transaction a lock timeout ended is busy too). A
 * refusal for now, not a fault: a caller that can wait keeps its work for the
 * next try.
 */
export function isStoreBusyError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let e: unknown = err;
  while (e && !seen.has(e)) {
    seen.add(e);
    const message = e instanceof Error ? e.message : String(e);
    if (/database is locked|SQLITE_BUSY|lock timeout|could not obtain lock/i.test(message)) return true;
    e = e instanceof Error ? (e as Error & { cause?: unknown }).cause : undefined;
  }
  return false;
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

/** The engine ended the transaction a statement belongs to (a full disk, a trigger, an aborted Postgres transaction). */
export class TransactionEndedError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("The store ended this transaction before it finished; nothing in it was kept.", options);
    this.name = "TransactionEndedError";
  }
}

/** A statement on a handle after `close()`. */
export class StoreClosedError extends Error {
  constructor() {
    super("This store connection is closed.");
    this.name = "StoreClosedError";
  }
}

/** Which owner of which handle this async stack belongs to (handle → token). */
const ownerContext = new AsyncLocalStorage<ReadonlyMap<object, symbol>>();

/** Set while the gate itself issues BEGIN, SAVEPOINT, RELEASE, COMMIT or ROLLBACK. */
const controlContext = new AsyncLocalStorage<object>();

interface GateTransaction {
  depth: number;
  phase: "open" | "closing";
  ended: boolean;
  endedBy?: unknown;
}

interface GateOwner {
  token: symbol;
  tx: GateTransaction | null;
}

/**
 * Who may use one connection right now. One per handle, for both engines.
 *
 * A connection has one transaction. Callers share a handle (MCP tools and
 * background consolidation share the server's), and a transaction's body
 * awaits between statements, so without an owner another caller's statement
 * would run inside it: committed or rolled back with someone else's work,
 * and reading its unfinished rows.
 *
 * - An owner is a transaction (`withTransaction`) or a hold with none
 *   (`holdConnection`). Owners take turns in arrival order.
 * - A statement on the owner's async stack runs at once; any other statement
 *   waits its turn in the same queue (on Postgres a plain read goes to a
 *   second session instead; see postgres.ts).
 * - The owner is recognised by a token per handle, so a context that outlives
 *   its owner (a timer started inside a transaction) queues like anyone else,
 *   and a first transaction on another handle is never a savepoint here.
 * - Inside a transaction every statement first checks the transaction is
 *   still open: the engine can end it on its own (a full disk, a trigger's
 *   RAISE(ROLLBACK)), and a statement after that would run in autocommit.
 */
export class ConnectionGate {
  private tail: Promise<void> = Promise.resolve();
  private owner: GateOwner | null = null;
  private closedFlag = false;

  constructor(
    private readonly handle: { exec(sql: string): Promise<ExecResult | void> },
    /** SQLite: whether the connection is inside a transaction. Null: not knowable. */
    private readonly isOpen: (() => boolean) | null,
    private readonly dialect: Dialect,
  ) {}

  get closed(): boolean {
    return this.closedFlag;
  }

  /** Mark the handle closed: every later statement is refused. */
  close(): void {
    this.closedFlag = true;
  }

  /** True when this async stack owns the connection now. */
  inside(): boolean {
    const token = ownerContext.getStore()?.get(this.handle);
    const owner = this.owner;
    if (token === undefined || owner === null || owner.token !== token) return false;
    return owner.tx === null || owner.tx.phase === "open";
  }

  /**
   * Run one statement. `elsewhere` (Postgres plain reads) runs it without
   * waiting for the owner; without it the statement waits its turn.
   */
  async statement<T>(run: () => T | Promise<T>, elsewhere?: () => Promise<T>): Promise<T> {
    if (controlContext.getStore() === this.handle) return await run();
    if (this.closedFlag) throw new StoreClosedError();
    if (this.inside()) {
      const tx = this.owner!.tx;
      if (tx) this.checkOpen(tx);
      try {
        return await run();
      } catch (err) {
        if (tx && tx.endedBy === undefined) tx.endedBy = err;
        throw err;
      }
    }
    if (elsewhere) return elsewhere();
    return this.enqueue(async () => {
      if (this.closedFlag) throw new StoreClosedError();
      return await run();
    });
  }

  /** `withTransaction` for this handle. `begin` issues the engine's BEGIN. */
  async transaction<T>(fn: () => Promise<T>, begin: () => Promise<ExecResult | void>): Promise<T> {
    if (this.closedFlag) throw new StoreClosedError();
    if (this.inside()) {
      const owner = this.owner!;
      if (owner.tx) return this.savepoint(owner.tx, fn);
      return this.topLevel(owner, fn, begin);
    }
    return this.enqueue(() => this.asOwner((owner) => this.topLevel(owner, fn, begin)));
  }

  /** `holdConnection` for this handle. */
  async hold<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closedFlag) throw new StoreClosedError();
    if (this.inside()) return fn();
    return this.enqueue(() => this.asOwner(() => fn()));
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => (release = resolve));
    return (async () => {
      try {
        await prev;
        return await fn();
      } finally {
        release();
      }
    })();
  }

  private async asOwner<T>(body: (owner: GateOwner) => Promise<T>): Promise<T> {
    if (this.closedFlag) throw new StoreClosedError();
    const owner: GateOwner = { token: Symbol("owner"), tx: null };
    this.owner = owner;
    const map = new Map(ownerContext.getStore() ?? []);
    map.set(this.handle, owner.token);
    try {
      return await ownerContext.run(map, () => body(owner));
    } finally {
      this.owner = null;
    }
  }

  /** The gate's own statements go through the handle's `exec`, marked as control. */
  private control(issue: () => Promise<ExecResult | void>): Promise<ExecResult | void> {
    return controlContext.run(this.handle, issue);
  }

  private checkOpen(tx: GateTransaction): void {
    if (tx.ended) throw new TransactionEndedError({ cause: tx.endedBy });
    if (this.isOpen && !this.isOpen()) {
      tx.ended = true;
      throw new TransactionEndedError({ cause: tx.endedBy });
    }
  }

  private async topLevel<T>(
    owner: GateOwner,
    fn: () => Promise<T>,
    begin: () => Promise<ExecResult | void>,
  ): Promise<T> {
    await this.control(begin);
    const tx: GateTransaction = { depth: 1, phase: "open", ended: false };
    owner.tx = tx;
    try {
      const result = await fn();
      this.checkOpen(tx);
      tx.phase = "closing";
      const done = await this.control(() => this.handle.exec("COMMIT"));
      // Postgres answers COMMIT of an aborted transaction with ROLLBACK, not an error.
      if (this.dialect === "postgres" && done && done.command === "ROLLBACK") {
        tx.ended = true;
        throw new TransactionEndedError({ cause: tx.endedBy });
      }
      return result;
    } catch (err) {
      tx.phase = "closing";
      if (!tx.ended) {
        try {
          await this.control(() => this.handle.exec("ROLLBACK"));
        } catch {
          // Never mask the original error with a rollback failure.
        }
      }
      throw err;
    } finally {
      owner.tx = null;
    }
  }

  private async savepoint<T>(tx: GateTransaction, fn: () => Promise<T>): Promise<T> {
    // In autocommit a SAVEPOINT opens a new transaction and RELEASE commits it.
    this.checkOpen(tx);
    // Named by depth so nested savepoints cannot collide.
    const name = `om_sp_${tx.depth}`;
    await this.control(() => this.handle.exec(`SAVEPOINT ${name}`));
    tx.depth += 1;
    try {
      const result = await fn();
      this.checkOpen(tx);
      await this.control(() => this.handle.exec(`RELEASE SAVEPOINT ${name}`));
      return result;
    } catch (err) {
      if (!tx.ended) {
        try {
          // Undo this block's work only; the outer transaction decides.
          await this.control(() => this.handle.exec(`ROLLBACK TO SAVEPOINT ${name}`));
          await this.control(() => this.handle.exec(`RELEASE SAVEPOINT ${name}`));
          // A block that recovered did not end the transaction.
          if (tx.endedBy === err) tx.endedBy = undefined;
        } catch {
          // Never mask the original error with a rollback failure.
        }
      }
      throw err;
    } finally {
      tx.depth -= 1;
    }
  }
}

/**
 * Run `fn` inside a transaction: commit on success, roll back on throw, and
 * return whatever `fn` returns.
 *
 * Nested calls on the same async stack are SAVEPOINTs. Other callers on the
 * same handle wait their turn, statements included (see `ConnectionGate`).
 * A failing inner block rolls back only its own work and rethrows, leaving
 * the outer transaction to decide.
 */
export async function withTransaction<T>(
  db: Db,
  fn: () => Promise<T>,
): Promise<T> {
  return db.transaction(fn);
}

/**
 * Own the connection for `fn` without a transaction: no other caller's
 * statement runs between `fn`'s statements. A `withTransaction` inside is a
 * real transaction (BEGIN, not a savepoint), so `fn` can read what its
 * commit left before anyone else writes.
 */
export async function holdConnection<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  return db.hold(fn);
}
