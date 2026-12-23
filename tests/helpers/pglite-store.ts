/**
 * In-process Postgres for dialect tests. PGlite is a WASM Postgres — a real
 * engine, not a SQLite stand-in. Dev-only; the shipped package does not
 * depend on it.
 */

import { PGlite } from "@electric-sql/pglite";
import { attachPostgres, type Db } from "../../src/db/index.js";
import { applySchema } from "../../src/db/schema.js";

export interface PgliteOpts {
  /** Every statement the engine refused, with its error (a test can assert there were none). */
  onError?: (sql: string, err: unknown) => void;
}

export async function openPgliteDatabase(opts: PgliteOpts = {}): Promise<Db> {
  const pg = new PGlite();
  await pg.waitReady;
  const db = attachPostgres({
    async query(sql, params) {
      let result;
      try {
        result = await pg.query(sql, params ?? []);
      } catch (err) {
        opts.onError?.(sql, err);
        throw err;
      }
      return {
        rows: result.rows as Record<string, unknown>[],
        rowCount: result.affectedRows ?? result.rowCount ?? result.rows.length,
      };
    },
    async exec(sql) {
      // The command tag tells a COMMIT that did not commit (ROLLBACK).
      let results;
      try {
        results = await pg.exec(sql);
      } catch (err) {
        opts.onError?.(sql, err);
        throw err;
      }
      return { command: results.at(-1)?.command };
    },
    async close() {
      await pg.close();
    },
  });
  await applySchema(db);
  return db;
}
