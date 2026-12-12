/**
 * Every opener of a store decides here how it may use it: write, read,
 * refused, or (for a store older than this engine) upgrading. One definition,
 * so the server, each CLI verb and `record` cannot drift apart.
 *
 * - A store whose stamps say this engine is too old to change it opens
 *   read-only (`PRAGMA query_only`, on every supported Node, switchable at
 *   runtime); the database's own write guard is the backstop.
 * - A store older than this engine is upgraded: a backup first (`VACUUM INTO`
 *   beside the store, newest two kept), then each step in its own write
 *   transaction (see `applySchema`). If the backup cannot be made, nothing is
 *   changed and the opener is refused with the way out.
 * - Openers that must not upgrade (doctor-style inspection, `record` from a
 *   hook) are told the store needs upgrading and change nothing.
 */

import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { pragmaRead, pragmaWrite, type Db } from "./connection.js";
import { applySchema, getSchemaVersion } from "./schema.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import {
  modeFor,
  readStoreMeta,
  storeTooNewMessage,
  type StoreMeta,
  type StoreMode,
} from "./store-guard.js";
import { ingestHeldEvents } from "./held-events.js";
import { packageVersion } from "../cli/package-version.js";
import { storeCommand } from "../identity.js";

/** Folder of pre-upgrade backups, under the data directory. One definition. */
export const BACKUPS_DIR = "backups";

/** How many pre-upgrade backups are kept. */
export const BACKUPS_KEPT = 2;

/**
 * Who is opening the store, which decides what it may do to it.
 *
 * - `write`: a verb or server that changes the store. Upgrades it, ingests
 *   held events.
 * - `read`: a verb that only reads (search, stats, inspect). Upgrades it (a
 *   newer engine's queries cannot read an older store either), never ingests.
 * - `record`: a hook. Never upgrades an existing store; the caller holds the
 *   event instead. Ingests held events first when it can write.
 * - `inspect`: never upgrades, never writes.
 */
export type StorePurpose = "write" | "read" | "record" | "inspect";

export interface StoreState {
  mode: StoreMode;
  /** Schema the store was at when opened. */
  storeSchema: number;
  meta: StoreMeta;
  /** Set when this open upgraded the store. */
  upgraded: { from: number; to: number; backup: string | null } | null;
  /** The sentence to show when the mode is not `write`; null when it is. */
  message: string | null;
  /** Held events ingested by this open. */
  ingested: number;
}

export interface PrepareStoreOptions {
  purpose: StorePurpose;
  /** False skips the pre-upgrade backup (`facthouse upgrade --no-backup`). */
  backup?: boolean;
  /** Recorded in the upgrade history and named in messages. Defaults to this package. */
  engine?: string | null;
  /** Told just before an upgrade starts (the CLI prints one line). */
  onUpgradeStart?: (info: { from: number; to: number; backupDir: string | null }) => void;
}

/** The schema and stamps of an open store, without changing anything. */
export async function inspectStore(
  db: Db,
): Promise<{ storeSchema: number; meta: StoreMeta; mode: StoreMode; needsUpgrade: boolean }> {
  const storeSchema = await getSchemaVersion(db);
  const meta = await readStoreMeta(db);
  return { storeSchema, meta, ...modeFor(storeSchema, meta) };
}

/** Switch a connection to read-only for the rest of its life. */
export async function setReadOnly(db: Db): Promise<void> {
  if (db.dialect === "sqlite") await pragmaWrite(db, "query_only = ON");
  else await db.exec("SET default_transaction_read_only = on");
}

/** Raised when the pre-upgrade backup cannot be made. Nothing was changed. */
export class StoreBackupError extends Error {}

/**
 * Decide how this opener may use the store, upgrading it first when that is
 * the opener's to do. Never throws for a store this engine cannot use: the
 * mode and message say so. Throws only for an upgrade that failed part-way
 * (the failed step rolled back; the message names the backup).
 */
export async function prepareStore(
  db: Db,
  dataDir: string,
  opts: PrepareStoreOptions,
): Promise<StoreState> {
  const engine = opts.engine === undefined ? packageVersion() : opts.engine;
  const first = await inspectStore(db);
  const base = { storeSchema: first.storeSchema, meta: first.meta, upgraded: null, ingested: 0 };

  if (first.mode === "refused" || first.mode === "read") {
    if (first.mode === "read") await setReadOnly(db);
    return {
      ...base,
      mode: first.mode,
      message: storeTooNewMessage(first.meta, engine, first.mode),
    };
  }

  if (first.needsUpgrade) {
    const existing = first.storeSchema > 0;
    if (opts.purpose === "inspect" || (opts.purpose === "record" && existing)) {
      return {
        ...base,
        mode: "upgrading",
        message: upgradeNeededMessage(dataDir, first.storeSchema),
      };
    }
    const upgraded = await upgradeStore(db, dataDir, first.storeSchema, {
      backup: opts.backup !== false && existing,
      engine,
      onUpgradeStart: opts.onUpgradeStart,
    });
    const after = await inspectStore(db);
    const ingested =
      after.mode === "write" && (opts.purpose === "write" || opts.purpose === "record")
        ? await ingestHeldEvents(db, dataDir)
        : 0;
    return {
      storeSchema: first.storeSchema,
      meta: after.meta,
      mode: after.mode,
      upgraded,
      ingested,
      message: after.mode === "write" ? null : storeTooNewMessage(after.meta, engine, "read"),
    };
  }

  const ingested =
    opts.purpose === "write" || opts.purpose === "record" ? await ingestHeldEvents(db, dataDir) : 0;
  return { ...base, mode: "write", message: null, ingested };
}

/**
 * Upgrade an existing store: backup, then the migration steps. The disk
 * budget is lifted while the steps run (it is a per-connection page cap, and
 * a store at its cap must not fail its own upgrade and retry for ever), then
 * put back.
 */
async function upgradeStore(
  db: Db,
  dataDir: string,
  from: number,
  opts: {
    backup: boolean;
    engine: string | null;
    onUpgradeStart?: PrepareStoreOptions["onUpgradeStart"];
  },
): Promise<{ from: number; to: number; backup: string | null }> {
  const sqlite = db.dialect === "sqlite";
  const backupDir = sqlite && opts.backup ? path.join(dataDir, BACKUPS_DIR) : null;
  opts.onUpgradeStart?.({ from, to: SCHEMA_VERSION, backupDir });
  let backup: string | null = null;
  if (backupDir) {
    try {
      backup = await backupStore(db, backupDir, from);
    } catch (err) {
      throw new StoreBackupError(backupFailedMessage(dataDir, err), { cause: err });
    }
  }
  const pageCap = sqlite ? await pragmaRead(db, "max_page_count") : 0;
  if (sqlite) await pragmaWrite(db, "max_page_count = 4294967294");
  try {
    await applySchema(db, { engine: opts.engine });
  } catch (err) {
    const where = backup ? ` A copy from before the upgrade is at ${backup}.` : "";
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Upgrading this store stopped: ${message}. Nothing past the last whole step changed.${where}`, {
      cause: err,
    });
  } finally {
    if (sqlite && pageCap > 0) await pragmaWrite(db, `max_page_count = ${pageCap}`);
  }
  return { from, to: SCHEMA_VERSION, backup };
}

/**
 * Copy the store before upgrading it: `VACUUM INTO` writes a consistent
 * snapshot of a live database (it cannot run inside a transaction, so it runs
 * before the first step). Keeps the newest {@link BACKUPS_KEPT}; an old copy
 * another process has open is left for next time.
 */
export async function backupStore(db: Db, backupDir: string, from: number): Promise<string> {
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(backupDir, `memory.v${from}.${stamp}.db`);
  try {
    await db.prepare(`VACUUM INTO ?`).run(file);
  } catch (err) {
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch {
      // A half-written copy that cannot be removed is still not a backup.
    }
    throw err;
  }
  pruneBackups(backupDir);
  return file;
}

/** Keep the newest copies; tolerate one another process holds (Windows EBUSY). */
function pruneBackups(backupDir: string): void {
  let entries: Array<{ file: string; mtime: number }>;
  try {
    entries = readdirSync(backupDir)
      .filter((n) => /^memory\.v\d+\..+\.db$/.test(n))
      .map((n) => {
        const file = path.join(backupDir, n);
        return { file, mtime: statSync(file).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime || b.file.localeCompare(a.file));
  } catch {
    return;
  }
  for (const old of entries.slice(BACKUPS_KEPT)) {
    try {
      unlinkSync(old.file);
    } catch {
      // In use or already gone: next upgrade tries again.
    }
  }
}

/** The way out when the backup could not be made. */
export function backupFailedMessage(dataDir: string, err: unknown): string {
  const reason = err instanceof Error ? err.message : String(err);
  return (
    `Facthouse could not back up this store before upgrading it (${reason}), so it ` +
    `has not changed it. Free some disk space beside ${path.join(dataDir, BACKUPS_DIR)}, ` +
    `or upgrade without a backup: ${storeCommand("upgrade --no-backup", dataDir)}.`
  );
}

/** For openers that must not upgrade: what to run instead. */
export function upgradeNeededMessage(dataDir: string, storeSchema: number): string {
  return (
    `This store (format ${storeSchema}) needs upgrading to format ${SCHEMA_VERSION} ` +
    `before this Facthouse can change it: ${storeCommand("upgrade", dataDir)}.`
  );
}
