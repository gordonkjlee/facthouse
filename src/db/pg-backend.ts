/**
 * Production Postgres backend: the `pg` driver over TCP.
 *
 * Loaded only when a store asks for postgres. PGlite stays a test engine and
 * never goes through this file. `pg` is JavaScript talking to a server, not a
 * native addon — the same reason the SQLite path uses Node's built-in module.
 */

import { Client } from "pg";
import { attachPostgres, type PostgresBackend } from "./postgres.js";
import type { Db, ExecResult } from "./connection.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import { POSTGRES_ENGINE_SETTING } from "./store-guard.js";

/**
 * Startup option naming this engine's schema, read by the store's write guard.
 * `attachPostgres` also sets it on first use; this makes it true before any
 * statement on a production connection.
 */
const ENGINE_OPTION = `-c ${POSTGRES_ENGINE_SETTING}=${SCHEMA_VERSION}`;

/** Handshake wait so a down server dies instead of hanging the MCP process. */
const CONNECT_TIMEOUT_MS = 10_000;

class PgClientBackend implements PostgresBackend {
  private readonly lostListeners: Array<(err: unknown) => void> = [];
  private lost = false;

  constructor(
    private readonly client: Client,
    private readonly url: string,
    /** The store's own connection (not a session opened beside it). */
    private readonly primary: boolean,
  ) {
    // A connection the server or network ends while the client is idle
    // (an idle-session timeout, a killed backend) is an "error" event; with no
    // listener it would be an uncaught exception that ends the process. Later
    // statements on this client reject instead. Only the store's own
    // connection says so here; whoever opened another session says what
    // losing it means.
    client.on("error", (err: unknown) => {
      if (this.lost) return;
      this.lost = true;
      if (this.primary) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[facthouse] Lost the Postgres connection: ${message}`);
      }
      for (const listener of this.lostListeners) listener(err);
    });
  }

  onLost(listener: (err: unknown) => void): void {
    this.lostListeners.push(listener);
  }

  /**
   * A new TCP session. Advisory locks are per session; a pooled or shared
   * client would drop them at the next checkout.
   */
  async openSession(): Promise<PostgresBackend> {
    const client = new Client({
      connectionString: this.url,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      options: ENGINE_OPTION,
    });
    try {
      await client.connect();
    } catch (err) {
      await client.end().catch(() => undefined);
      throw err;
    }
    return new PgClientBackend(client, this.url, false);
  }

  async query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    // No parameters → simple query protocol, which can run the multi-statement
    // DDL `applyPostgresSchema` sends. Parameterised queries are one statement.
    const result =
      params !== undefined && params.length > 0
        ? await this.client.query(sql, params)
        : await this.client.query(sql);
    return {
      rows: result.rows as Record<string, unknown>[],
      rowCount: result.rowCount ?? result.rows.length,
    };
  }

  async exec(sql: string): Promise<ExecResult> {
    // Several statements in one string answer with one result each.
    const result = (await this.client.query(sql)) as unknown;
    const last = Array.isArray(result) ? result[result.length - 1] : result;
    return { command: (last as { command?: string } | undefined)?.command };
  }

  async close(): Promise<void> {
    await this.client.end();
  }
}

/**
 * Connect a single `pg` client and wrap it as `Db`. Caller applies schema.
 * On handshake failure the client is closed before the error is rethrown.
 */
export async function connectPostgres(url: string): Promise<Db> {
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    options: ENGINE_OPTION,
  });
  try {
    await client.connect();
  } catch (err) {
    await client.end().catch(() => undefined);
    throw err;
  }
  return attachPostgres(new PgClientBackend(client, url, true));
}
