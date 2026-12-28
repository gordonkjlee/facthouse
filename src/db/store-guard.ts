/**
 * The store's write guard: which engines may change this store.
 *
 * Several tools can use one store, each pinned to its own Facthouse version.
 * An engine that writes a store it does not understand loses or corrupts
 * knowledge without saying so (a renamed column, a new table the old copy
 * never fills, a rule it does not know). So the store itself says which
 * engines may change it, and the database enforces it:
 *
 * - every engine registers a SQL function, `update_facthouse_engine_schema_check()`,
 *   returning its own schema version, on every connection;
 * - every base table carries BEFORE INSERT / UPDATE / DELETE triggers that
 *   compare that function with `store_meta.min_write_schema` and abort below it.
 *
 * An engine released before the guard existed has no such function, so its
 * writes fail with "no such function: update_facthouse_engine_schema_check"
 * (the name is the message) while its reads still work. An engine whose schema
 * is below the stamp gets {@link STORE_GUARD_MESSAGE}. A running engine is
 * blocked on its next write the moment another raises the stamp: the check is
 * inside the write, so there is nothing to poll and no race.
 *
 * Guards are re-asserted, never assumed: a table rebuild drops its triggers,
 * so {@link ensureGuards} runs at the end of every migration step.
 */

import type { Db } from "./connection.js";
import { SCHEMA_VERSION } from "./schema-version.js";

/** The SQL function every engine from the guard onwards registers. One definition. */
export const STORE_GUARD_FUNCTION = "update_facthouse_engine_schema_check";

/** The Postgres session setting that plays the function's part there. */
export const POSTGRES_ENGINE_SETTING = "facthouse.engine_schema";

/** What a guarded write raises when this engine is too old for the store. */
export const STORE_GUARD_MESSAGE = "This store needs a newer Facthouse to change it";

/** The first schema that carries the guard (and `store_meta`). */
export const GUARD_SINCE = 36;

/** `store_meta` keys. */
export const META_MIN_WRITE = "min_write_schema";
export const META_MIN_READ = "min_read_schema";
export const META_UPGRADED_BY = "upgraded_by";
/**
 * Set when an upgrade raised `min_write_schema` over a store another release
 * may have upgraded before (see {@link otherMayHaveUpgraded}).
 */
export const META_TRANSITION = "min_write_raised";

/** How long the briefing says older tools can no longer save here. */
export const TRANSITION_NOTICE_DAYS = 30;

/** One upgrade of the store, newest last. */
export interface UpgradeRecord {
  /** Facthouse package version that ran the step, or null when unknown. */
  engine: string | null;
  /** Schema this run's own consecutive steps began from. */
  from: number;
  /** Schema the run reached. */
  to: number;
  /** ISO time of the step. */
  at: string;
}

export interface StoreMeta {
  minWrite: number;
  minRead: number;
  upgradedBy: UpgradeRecord[];
  /** The last upgrade that stopped older writers of a store another release had upgraded. */
  transition: { engine: string | null; at: string; min_write: number } | null;
}

/** True when `err` is the guard refusing a write (any dialect). */
export function isStoreGuardError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.includes(STORE_GUARD_MESSAGE) ||
    message.includes(`no such function: ${STORE_GUARD_FUNCTION}`)
  );
}

/** Quote an identifier for DDL. Table names come from the catalogue. */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Trigger names for one table, stable so `IF NOT EXISTS` finds them. */
function guardTriggerName(table: string, op: "insert" | "update" | "delete"): string {
  return `fh_guard_${table}_${op}`;
}

/**
 * Base tables the guard covers: ordinary tables in `main`, never SQLite's own,
 * never FTS virtual tables (triggers cannot be created on them) and never their
 * shadow tables (a guard there would fire on FTS's own writes and the message
 * would be lost behind "constraint failed").
 */
export async function guardedTables(db: Db): Promise<string[]> {
  if (db.dialect === "postgres") {
    const rows = (await db
      .prepare(
        `SELECT table_name AS name FROM information_schema.tables
          WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
          ORDER BY table_name`,
      )
      .all()) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }
  const rows = (await db.prepare(`PRAGMA table_list`).all()) as Array<{
    schema: string;
    name: string;
    type: string;
  }>;
  return rows
    .filter((r) => r.schema === "main" && r.type === "table" && !r.name.startsWith("sqlite_"))
    .map((r) => r.name)
    .sort();
}

/**
 * Create any missing guard trigger. Idempotent; DDL is not itself guarded, so
 * an engine can always repair its own store's guards. Requires `store_meta`.
 */
export async function ensureGuards(db: Db): Promise<void> {
  if (db.dialect === "postgres") {
    await ensurePostgresGuards(db);
    return;
  }
  const message = STORE_GUARD_MESSAGE.replace(/'/g, "''");
  const condition =
    `${STORE_GUARD_FUNCTION}() < ` +
    `(SELECT CAST(value AS INTEGER) FROM store_meta WHERE key = '${META_MIN_WRITE}')`;
  for (const table of await guardedTables(db)) {
    for (const op of ["insert", "update", "delete"] as const) {
      await db.exec(
        `CREATE TRIGGER IF NOT EXISTS ${quoteIdent(guardTriggerName(table, op))} ` +
          `BEFORE ${op.toUpperCase()} ON ${quoteIdent(table)} ` +
          `WHEN ${condition} ` +
          `BEGIN SELECT RAISE(ABORT, '${message}'); END`,
      );
    }
  }
}

/**
 * Postgres: one statement-level trigger per table calling one function. The
 * engine's schema comes from a session setting every connection sets; an engine
 * that never set it reads as -1 (a bare `current_setting` is NULL, and `IF NULL`
 * would let the write through; after RESET it is '', which would not cast).
 */
async function ensurePostgresGuards(db: Db): Promise<void> {
  await db.exec(`
    CREATE OR REPLACE FUNCTION facthouse_store_guard() RETURNS trigger AS $guard$
    DECLARE
      needed INTEGER;
    BEGIN
      SELECT CAST(value AS INTEGER) INTO needed FROM store_meta WHERE key = '${META_MIN_WRITE}';
      IF needed IS NOT NULL AND
         coalesce(nullif(current_setting('${POSTGRES_ENGINE_SETTING}', true), ''), '-1')::int < needed THEN
        RAISE EXCEPTION '${STORE_GUARD_MESSAGE.replace(/'/g, "''")}';
      END IF;
      RETURN NULL;
    END
    $guard$ LANGUAGE plpgsql;
  `);
  const existing = new Set(
    (
      (await db
        .prepare(`SELECT tgname AS name FROM pg_trigger WHERE NOT tgisinternal`)
        .all()) as Array<{ name: string }>
    ).map((r) => r.name),
  );
  for (const table of await guardedTables(db)) {
    const name = `fh_guard_${table}`;
    if (existing.has(name)) continue;
    await db.exec(
      `CREATE TRIGGER ${quoteIdent(name)} BEFORE INSERT OR UPDATE OR DELETE ON ${quoteIdent(table)} ` +
        `FOR EACH STATEMENT EXECUTE FUNCTION facthouse_store_guard()`,
    );
  }
}

/**
 * Tables that should carry a guard but do not. Empty on a healthy store.
 * The invariant test and `facthouse upgrade` read this.
 */
export async function unguardedTables(db: Db): Promise<string[]> {
  const tables = await guardedTables(db);
  if (db.dialect === "postgres") {
    const rows = (await db
      .prepare(`SELECT tgname AS name FROM pg_trigger WHERE NOT tgisinternal`)
      .all()) as Array<{ name: string }>;
    const names = new Set(rows.map((r) => r.name));
    return tables.filter((t) => !names.has(`fh_guard_${t}`));
  }
  const rows = (await db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
    .all()) as Array<{ name: string }>;
  const names = new Set(rows.map((r) => r.name));
  return tables.filter((t) =>
    (["insert", "update", "delete"] as const).some((op) => !names.has(guardTriggerName(t, op))),
  );
}

/** Does this store have `store_meta` yet? */
async function hasStoreMeta(db: Db): Promise<boolean> {
  if (db.dialect === "postgres") {
    const row = (await db
      .prepare(
        `SELECT 1 AS present FROM information_schema.tables
          WHERE table_schema = current_schema() AND table_name = 'store_meta'`,
      )
      .get()) as { present: number } | undefined;
    return row !== undefined;
  }
  const row = await db
    .prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'store_meta'`)
    .get();
  return row !== undefined;
}

/** Read the stamps. A store from before the guard reads as no requirement. */
export async function readStoreMeta(db: Db): Promise<StoreMeta> {
  const empty: StoreMeta = { minWrite: 0, minRead: 0, upgradedBy: [], transition: null };
  if (!(await hasStoreMeta(db))) return empty;
  const rows = (await db.prepare(`SELECT key, value FROM store_meta`).all()) as Array<{
    key: string;
    value: string;
  }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));
  let upgradedBy: UpgradeRecord[] = [];
  try {
    const parsed = JSON.parse(map.get(META_UPGRADED_BY) ?? "[]");
    if (Array.isArray(parsed)) upgradedBy = parsed as UpgradeRecord[];
  } catch {
    // A hand-edited history is not a reason to refuse the store.
  }
  let transition: StoreMeta["transition"] = null;
  try {
    const raw = map.get(META_TRANSITION);
    if (raw) transition = JSON.parse(raw) as StoreMeta["transition"];
  } catch {
    // Same: an unreadable notice is no notice.
  }
  return {
    minWrite: Number(map.get(META_MIN_WRITE) ?? 0) || 0,
    minRead: Number(map.get(META_MIN_READ) ?? 0) || 0,
    upgradedBy,
    transition,
  };
}

/**
 * Raise a stamp, never lower it. Run inside the migration step's transaction.
 */
export async function raiseStamp(db: Db, key: string, value: number): Promise<void> {
  await db
    .prepare(`INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, ?)`)
    .run(key, String(value));
  await db
    .prepare(
      `UPDATE store_meta SET value = ? WHERE key = ? AND CAST(value AS INTEGER) < ?`,
    )
    .run(String(value), key, value);
}

/**
 * Append (or extend) the upgrade history. Consecutive steps of one run by one
 * engine extend the same record, so a run that takes every step reads as one
 * upgrade; racing runs each record the steps they took.
 */
export async function recordUpgrade(
  db: Db,
  engine: string | null,
  from: number,
  to: number,
): Promise<void> {
  const meta = await readStoreMeta(db);
  const history = [...meta.upgradedBy];
  const last = history.at(-1);
  const at = new Date().toISOString();
  if (last && last.engine === engine && last.from === from && last.to === to - 1) {
    history[history.length - 1] = { ...last, to, at };
  } else {
    history.push({ engine, from, to, at });
  }
  await db
    .prepare(`INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, '[]')`)
    .run(META_UPGRADED_BY);
  await db
    .prepare(`UPDATE store_meta SET value = ? WHERE key = ?`)
    .run(JSON.stringify(history), META_UPGRADED_BY);
}

/** How this engine may use a store. */
export type StoreMode = "write" | "read" | "refused" | "upgrading";

/** Mode from the store's schema and stamps, before any migration. */
export function modeFor(
  storeSchema: number,
  meta: StoreMeta,
  engineSchema: number = SCHEMA_VERSION,
): { mode: StoreMode; needsUpgrade: boolean } {
  if (engineSchema < meta.minRead) return { mode: "refused", needsUpgrade: false };
  if (engineSchema < meta.minWrite) return { mode: "read", needsUpgrade: false };
  if (storeSchema > engineSchema) {
    // Newer store, but nothing it did stops this engine writing it.
    return { mode: "write", needsUpgrade: false };
  }
  return { mode: storeSchema < engineSchema ? "upgrading" : "write", needsUpgrade: storeSchema < engineSchema };
}

/**
 * Where one process's own run of consecutive migration steps stands: the
 * schema it read before taking any lock (`start`, 0 = it found an empty
 * store) and the schema the run of steps it is about to apply begins from
 * (`from`, read inside the step's lock).
 */
export interface OwnStretch {
  start: number;
  from: number;
}

/**
 * True when the upgrade history up to `run.from` names only `engine`: every
 * record is that release's, the records are contiguous and end at
 * `run.from`, and the steps below the first record were made on an empty
 * store (from 0) or one this process itself read empty. The history names
 * the releases that upgraded the store, not every release that wrote to it.
 */
export function upgradedOnlyBy(meta: StoreMeta, engine: string | null, run: OwnStretch): boolean {
  const history = meta.upgradedBy;
  if (engine === null || history.length === 0) return false;
  for (let i = 0; i < history.length; i += 1) {
    if (history[i]!.engine !== engine) return false;
    if (i > 0 && history[i]!.from !== history[i - 1]!.to) return false;
  }
  if (history.at(-1)!.to !== run.from) return false;
  return history[0]!.from === 0 || run.start === 0;
}

/**
 * Whether a release other than this one may have upgraded the store before
 * this process's own run of steps, which decides whether that run announces
 * the stamp it raises and copies the store first. Below the guard nothing
 * names who made a step: a store this process read as existing counts, one
 * it read empty was being made beside it. From the guard on, the history
 * says.
 */
export function otherMayHaveUpgraded(meta: StoreMeta, engine: string | null, run: OwnStretch): boolean {
  if (run.from === 0) return false;
  if (run.from < GUARD_SINCE) return run.start > 0;
  return !upgradedOnlyBy(meta, engine, run);
}

/**
 * The Facthouse release that first moved the store to the schema it needs,
 * from the upgrade history. Null when the history does not say.
 */
export function neededEngine(meta: StoreMeta, needed: number): string | null {
  const first = meta.upgradedBy.find((r) => r.to >= needed && r.engine);
  return first?.engine ?? null;
}

/**
 * The sentence a tool or the CLI shows when this engine may read but not
 * change the store (or may not open it at all). Names versions, never only
 * schema numbers, when the history allows.
 */
export function storeTooNewMessage(
  meta: StoreMeta,
  thisEngine: string | null,
  mode: "read" | "refused",
  audience: "app" | "cli" = "app",
): string {
  const needed = mode === "refused" ? meta.minRead : meta.minWrite;
  const by = neededEngine(meta, needed);
  const upgraded = by
    ? `This store was upgraded by Facthouse ${by}.`
    : `This store was upgraded by a newer Facthouse (store format ${needed}).`;
  // A tool's answer speaks of the app running it; a terminal line speaks of
  // the facthouse command the person just ran.
  const who = audience === "cli" ? "This facthouse command" : "The app using it";
  const whose = audience === "cli" ? "this facthouse command" : "that app's Facthouse";
  const runs = thisEngine ? `${who} runs Facthouse ${thisEngine}` : `${who} runs an older Facthouse`;
  const can =
    mode === "read"
      ? `${runs}, which can read it but not change it.`
      : `${runs}, which cannot read it.`;
  const fix = by ? `Update ${whose} to ${by} or later.` : `Update ${whose} to the newest release.`;
  return `${upgraded} ${can} ${fix}`;
}

/**
 * The briefing's transition line, while it is recent: for
 * {@link TRANSITION_NOTICE_DAYS} after an upgrade raised `min_write_schema`
 * over a store another release may have upgraded before (see
 * {@link otherMayHaveUpgraded}). Null otherwise.
 */
export function transitionNotice(meta: StoreMeta, now: Date = new Date()): string | null {
  const t = meta.transition;
  if (!t) return null;
  const at = Date.parse(t.at);
  if (!Number.isFinite(at)) return null;
  if (now.getTime() - at > TRANSITION_NOTICE_DAYS * 86_400_000) return null;
  return transitionLine(t.engine);
}

/** The line the briefing carries after an upgrade raised the stamp. */
export function transitionLine(engine: string | null): string {
  const named = engine ? `Facthouse ${engine}` : "a newer Facthouse";
  return (
    `This store was upgraded to ${named}. Tools using an older Facthouse can still ` +
    `read it but can no longer save to it; update their pinned version.`
  );
}
