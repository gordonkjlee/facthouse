/**
 * Postgres adapter for `Db`.
 *
 * SQLite remains the default engine. This adapter runs the same data-access
 * functions against a real Postgres — PGlite in tests, `pg` in production
 * when a store asks for it. It is not a fail-open to SQLite: if this handle
 * is in use, statements go to Postgres.
 *
 * SQL written for SQLite is rewritten at prepare/exec time: `?` becomes `$n`,
 * `INSERT OR IGNORE` becomes `ON CONFLICT DO NOTHING`, `json(?)` becomes
 * `$n::jsonb`. FTS5 MATCH is not rewritten here — keyword search picks a
 * `tsvector` query when `db.dialect === "postgres"`.
 */

import { ConnectionGate, StoreClosedError, runCloseHooks } from "./connection.js";
import type { Db, Dialect, ExecResult, RunResult, SqlParam, Statement } from "./connection.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import { POSTGRES_ENGINE_SETTING } from "./store-guard.js";

/** Minimal backend: PGlite in tests, `pg` in production. */
export interface PostgresBackend {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
  /** Runs `sql`; reports the last statement's command tag when the driver gives one. */
  exec(sql: string): Promise<ExecResult | void>;
  close(): Promise<void>;
  /**
   * A second session on the same server. Session advisory locks die with
   * the connection that took them, so they cannot live on a shared client.
   * Absent on the in-process test engine, which has only one session.
   */
  openSession?(): Promise<PostgresBackend>;
  /** Called once if the session's connection is lost while nothing was running on it. */
  onLost?(listener: (err: unknown) => void): void;
}

const sessionOpeners = new WeakMap<object, () => Promise<PostgresBackend>>();

export function attachPostgres(rawBackend: PostgresBackend): Db {
  const backend = withEngineSetting(rawBackend);
  const open = backend.openSession?.bind(backend);
  const db = new PostgresDb(backend, open);
  if (open) sessionOpeners.set(db, () => open());
  return db;
}

/**
 * How long a handle waits before trying again to open its second session
 * after one failed to open or was lost. Meanwhile plain reads wait their turn
 * on the main session (a role at its connection limit would otherwise pay a
 * refused connect on every read).
 */
export const SIDE_SESSION_RETRY_MS = 60_000;

/**
 * How long giving up the reads' session waits for the reads still running on
 * it. Bounded: a read stuck behind another caller's DDL lock must not hold
 * up whoever needs the connection.
 */
export const SIDE_RELEASE_WAIT_MS = 5_000;

/**
 * A plain read: sent with `get`/`all` and starting with SELECT or WITH. Outside
 * a transaction these go to the second session. Nothing in the engine writes
 * through `get`/`all`; side-effect SELECTs (`pg_advisory_xact_lock`) are sent
 * with `exec` inside transactions.
 */
const PLAIN_READ = /^\s*(SELECT|WITH)\b/i;

/**
 * A setting for the rest of the session: `SET` (not `SET LOCAL`), `RESET`, or
 * `set_config(…, false)`. Made outside any owner, it belongs to the handle:
 * recorded and run on every session it holds. Made inside a transaction or a
 * `holdConnection`, it runs on the main session only and is not recorded
 * (inside a transaction Postgres keeps it after COMMIT and undoes it on
 * ROLLBACK). Nothing in the engine does that today.
 */
const SESSION_SETTING = /^\s*(SET\s+(?!LOCAL\b)|RESET\b)|set_config\s*\([^)]*,\s*false\s*\)/i;

/** The error says the session's connection is gone, not that the statement was wrong. */
function isLostConnection(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^(57P0[1-5]|08\d{3})$/.test(code)) return true;
  if (typeof code === "string" && /^(ECONNRESET|EPIPE|ECONNREFUSED|ETIMEDOUT)$/.test(code)) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /Connection terminated|not queryable|Client was closed|connection.*(closed|lost)|ECONNRESET|EPIPE/i.test(message);
}

/**
 * Every session says which engine schema it runs, before its first statement,
 * so the store's write guard (see store-guard.ts) can compare it with
 * `store_meta.min_write_schema`. A session that never set it reads as -1 and
 * cannot write a guarded store. Production clients also pass it as a startup
 * option; this covers every backend, including the in-process test engine.
 */
function withEngineSetting(inner: PostgresBackend): PostgresBackend {
  let ready: Promise<void> | null = null;
  const prelude = (): Promise<void> => {
    // A failed first try (a dropped connection) must not poison every later
    // statement: forget it and try again next time.
    ready ??= inner
      .exec(`SELECT set_config('${POSTGRES_ENGINE_SETTING}', '${SCHEMA_VERSION}', false)`)
      .then(
        () => undefined,
        (err: unknown) => {
          ready = null;
          throw err;
        },
      );
    return ready;
  };
  const wrapped: PostgresBackend = {
    async query(sql, params) {
      await prelude();
      return inner.query(sql, params);
    },
    async exec(sql) {
      await prelude();
      return inner.exec(sql);
    },
    close: () => inner.close(),
  };
  if (inner.onLost) wrapped.onLost = inner.onLost.bind(inner);
  if (inner.openSession) {
    const open = inner.openSession.bind(inner);
    wrapped.openSession = async () => withEngineSetting(await open());
  }
  return wrapped;
}

/**
 * Close a Postgres handle's reads' session, if it has one open, so its
 * connection is free. False for any other handle.
 */
export async function releaseReadSession(db: object): Promise<boolean> {
  return db instanceof PostgresDb ? db.releaseReadSession() : false;
}

/** Postgres refused a new connection: the role's or the server's limit (53300). */
export function isConnectionLimitError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "53300") return true;
  const message = err instanceof Error ? err.message : String(err);
  return /too many (connections|clients)/i.test(message);
}

/** Dedicated session factory, when this handle can open one. */
export function postgresSessionOpener(
  db: object,
): (() => Promise<PostgresBackend>) | undefined {
  return sessionOpeners.get(db);
}

/**
 * Rewrite one SQLite statement into Postgres.
 * Exported so the rewrite has tests of its own, independent of an engine.
 */
export function rewriteToPostgres(sql: string): string {
  let out = sql;

  const orReplace = /INSERT\s+OR\s+REPLACE\s+INTO\s+fact_embeddings/i.test(out);
  const orIgnore = /INSERT\s+OR\s+IGNORE\s+INTO/i.test(out);

  out = out.replace(/INSERT\s+OR\s+IGNORE\s+INTO/gi, "INSERT INTO");
  out = out.replace(/INSERT\s+OR\s+REPLACE\s+INTO/gi, "INSERT INTO");
  out = out.replace(/BEGIN\s+IMMEDIATE/gi, "BEGIN");
  out = out.replace(/datetime\s*\(\s*'now'\s*\)/gi, "now()");
  // Postgres has no scalar MIN. The confidence cap is the two-argument form.
  out = out.replace(/\bMIN\s*\(\s*1\.0\s*,/gi, "LEAST(1.0,");

  let n = 0;
  out = out.replace(/'[^']*'|\$[0-9]+|\?/g, (m) => {
    if (m === "?") {
      n += 1;
      return `$${n}`;
    }
    return m;
  });

  // json($1) → $1::jsonb
  out = out.replace(/json\s*\(\s*(\$\d+)\s*\)/gi, "$1::jsonb");

  if (orIgnore) {
    out = out.trimEnd().replace(/;?\s*$/, "") + " ON CONFLICT DO NOTHING";
  }
  if (orReplace) {
    out =
      out.trimEnd().replace(/;?\s*$/, "") +
      " ON CONFLICT (fact_id) DO UPDATE SET" +
      " model = EXCLUDED.model," +
      " dimensions = EXCLUDED.dimensions," +
      " vector = EXCLUDED.vector," +
      " created_at = EXCLUDED.created_at";
  }

  return out;
}

class PostgresStatement implements Statement {
  constructor(
    private readonly db: PostgresDb,
    private readonly sql: string,
  ) {}

  async run(...params: SqlParam[]): Promise<RunResult> {
    const result = await this.db.query(this.sql, params as unknown[]);
    return { changes: result.rowCount, lastInsertRowid: 0 };
  }

  async get(...params: SqlParam[]): Promise<unknown> {
    const result = await this.db.read(this.sql, params as unknown[]);
    const row = result.rows[0];
    return row === undefined ? undefined : coerceRow(row);
  }

  async all(...params: SqlParam[]): Promise<unknown[]> {
    const result = await this.db.read(this.sql, params as unknown[]);
    return result.rows.map(coerceRow);
  }
}

type QueryResult = { rows: Record<string, unknown>[]; rowCount: number };

/**
 * A Postgres handle: one main session behind a `ConnectionGate` (transactions
 * and every write), plus a second session, opened when first needed, for
 * plain reads made outside a transaction. Under READ COMMITTED a read there
 * sees only committed rows and never waits for another caller's transaction
 * or for a write queued behind it. The exception is a table another caller's
 * open transaction has changed by DDL (DROP/CREATE/ALTER/TRUNCATE, as the
 * vector-index sidecar rebuild does): Postgres makes every reader of it wait
 * for that transaction's lock, and because the second session runs one read
 * at a time, every other plain read waits behind that one until the
 * transaction ends (as every read did before there was a second session).
 * A write that is started but not awaited can be overtaken by a plain read
 * started after it: they run on different sessions. Await a write before
 * reading what it wrote.
 */
class PostgresDb implements Db {
  readonly dialect: Dialect = "postgres";
  private readonly gate: ConnectionGate;
  private side: PostgresBackend | null = null;
  private opening: Promise<PostgresBackend | null> | null = null;
  private retryAfter = 0;
  private readonly settings: string[] = [];
  /** Reads running on the second session now. */
  private readonly sideRunning = new Set<Promise<QueryResult>>();

  constructor(
    private readonly backend: PostgresBackend,
    private readonly openSession?: () => Promise<PostgresBackend>,
  ) {
    this.gate = new ConnectionGate(this, null, "postgres");
  }

  /** A write, or anything that is not a plain read: the main session, in turn. */
  query(sql: string, params: unknown[]): Promise<QueryResult> {
    return this.gate.statement(() => this.backend.query(sql, params));
  }

  /** A `get`/`all`: outside an owner, a plain read goes to the second session. */
  read(sql: string, params: unknown[]): Promise<QueryResult> {
    const onMain = () => this.backend.query(sql, params);
    if (!this.openSession || !PLAIN_READ.test(sql)) return this.gate.statement(onMain);
    return this.gate.statement(onMain, async () => {
      const side = await this.sideSession();
      if (!side) return this.gate.statement(onMain);
      const running = side.query(sql, params);
      this.sideRunning.add(running);
      try {
        return await running;
      } catch (err) {
        if (this.side === side && !isLostConnection(err)) throw err;
        // The session is gone: this read goes to the main session.
        this.dropSide(side);
        return this.gate.statement(onMain);
      } finally {
        this.sideRunning.delete(running);
      }
    });
  }

  async exec(sql: string): Promise<ExecResult | void> {
    const q = rewriteToPostgres(sql);
    if (this.openSession && SESSION_SETTING.test(q) && !this.gate.inside()) {
      const result = await this.gate.statement(() => this.backend.exec(q));
      // The handle's only once the main session took it: a refused setting
      // is never replayed on a second session.
      this.settings.push(q);
      const side = this.side;
      if (side) await side.exec(q).catch(() => this.dropSide(side));
      return result;
    }
    return this.gate.statement(() => this.backend.exec(q));
  }

  prepare(sql: string): Statement {
    return new PostgresStatement(this, rewriteToPostgres(sql));
  }

  async close(): Promise<void> {
    if (this.gate.closed) return;
    await runCloseHooks(this);
    this.gate.close();
    const pending = this.opening;
    if (pending) await pending.catch(() => null);
    const side = this.side;
    this.side = null;
    if (side) await side.close().catch(() => undefined);
    await this.backend.close();
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.gate.transaction(fn, () => this.exec("BEGIN"));
  }

  async hold<T>(fn: () => Promise<T>): Promise<T> {
    return this.gate.hold(fn);
  }

  /** The second session, opened once; null while it cannot be had (closed, failed, lost). */
  private sideSession(): Promise<PostgresBackend | null> {
    if (this.side) return Promise.resolve(this.side);
    if (this.opening) return this.opening;
    if (this.gate.closed || !this.openSession || Date.now() < this.retryAfter) {
      return Promise.resolve(null);
    }
    const open = this.openSession;
    this.opening = (async () => {
      let session: PostgresBackend | null = null;
      try {
        session = await open();
        for (const setting of this.settings) await session.exec(setting);
        if (this.gate.closed) throw new StoreClosedError();
        const opened = session;
        opened.onLost?.(() => this.dropSide(opened));
        this.side = opened;
        return opened;
      } catch {
        // Could not open it (a connection limit, a failed replay): reads wait
        // their turn on the main session until the window passes.
        if (session) await session.close().catch(() => undefined);
        this.retryAfter = Date.now() + SIDE_SESSION_RETRY_MS;
        return null;
      } finally {
        this.opening = null;
      }
    })();
    return this.opening;
  }

  /**
   * Give up the reads' session so its connection can be used for something
   * else (the consolidation lock at a connection limit). New reads wait their
   * turn on the main session until the retry window passes. Reads already
   * running there are given up to `SIDE_RELEASE_WAIT_MS` to finish, because
   * Postgres keeps a connection counted until its running query ends; one
   * still running then (behind another caller's DDL lock) is cut off and
   * retried on the main session. True if one was open.
   */
  async releaseReadSession(): Promise<boolean> {
    if (this.opening) await this.opening.catch(() => null);
    const side = this.side;
    if (!side) return false;
    this.side = null;
    this.retryAfter = Date.now() + SIDE_SESSION_RETRY_MS;
    if (this.sideRunning.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SIDE_RELEASE_WAIT_MS);
        timer.unref?.();
      });
      await Promise.race([Promise.allSettled([...this.sideRunning]), bound]);
      clearTimeout(timer);
    }
    await side.close().catch(() => undefined);
    return true;
  }

  /** Forget a lost second session and close it quietly; try again after the window. */
  private dropSide(session: PostgresBackend): void {
    if (this.side !== session) return;
    this.side = null;
    this.retryAfter = Date.now() + SIDE_SESSION_RETRY_MS;
    void session.close().catch(() => undefined);
  }
}

function coerceRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) {
      out[key] = value.toISOString();
    } else {
      out[key] = value;
    }
  }
  return out;
}
