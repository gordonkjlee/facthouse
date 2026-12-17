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

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { pragmaWrite, type Db } from "./connection.js";
import { applySchema, getSchemaVersion } from "./schema.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import {
  modeFor,
  readStoreMeta,
  storeTooNewMessage,
  type StoreMeta,
  type StoreMode,
} from "./store-guard.js";
import { heldEventCounts, ingestHeldEvents, type IngestResult } from "./held-events.js";
import {
  diskBudgetFacts,
  diskBudgetUsage,
  getBoundDiskBudget,
  linesAllowed,
  reclaimForLines,
  type DiskBudgetFacts,
} from "./disk-budget.js";
import { packageVersion } from "../package-version.js";
import { LOG_PREFIX, storeCommand } from "../identity.js";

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
  /** Held lines added by this open. */
  ingested: number;
  /**
   * Held lines still waiting after this open (adding one failed). A writer
   * that records a new line holds it too, so the order is kept.
   */
  heldWaiting: number;
}

export interface PrepareStoreOptions {
  purpose: StorePurpose;
  /** False skips the pre-upgrade backup (`facthouse upgrade --no-backup`). */
  backup?: boolean;
  /** Recorded in the upgrade history and named in messages. Defaults to this package. */
  engine?: string | null;
  /** Told just before an upgrade starts (the CLI prints one line). */
  onUpgradeStart?: (info: { from: number; to: number; backupDir: string | null }) => void;
  /** Who reads the refusal: a tool's answer (`app`, default) or a terminal (`cli`). */
  audience?: "app" | "cli";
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

/**
 * Raised when the pre-upgrade backup cannot be made. Nothing was changed.
 * `message` is the terminal form (with the command that is the way out);
 * {@link mcpStoreMessage} gives the form a tool may return (no command).
 */
export class StoreBackupError extends Error {
  constructor(
    readonly dataDir: string,
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(backupFailedMessage(dataDir, reason), options);
  }
}

/** Raised when an upgrade step failed. That step rolled back; earlier ones stand. */
export class StoreUpgradeError extends Error {
  constructor(
    readonly reason: string,
    readonly backup: string | null,
    options?: { cause?: unknown },
  ) {
    const where = backup ? ` A copy from before the upgrade is at ${humanPath(backup)}.` : "";
    super(
      `Upgrading this store stopped: ${reason}. Nothing past the last whole step changed.${where}`,
      options,
    );
  }
}

/** SQLite or Postgres said another connection holds the write lock. */
export function isBusyError(err: unknown): boolean {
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

/** The one line a terminal shows when an upgrade starts. */
export function upgradeStartLine(info: { from: number; to: number; backupDir: string | null }): string {
  return info.backupDir
    ? `Upgrading this store (format ${info.from} to ${info.to}); a copy of it goes to ${humanPath(info.backupDir)} first.`
    : `Upgrading this store (format ${info.from} to ${info.to}) without a copy; there is no way back to the old format.`;
}

/** Paths in human output use forward slashes, as the printed commands do. */
export function humanPath(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * The sentence a tool returns when the store cannot be used, from the error
 * the open raised. Tool output names no CLI command (the person runs those,
 * not the assistant): it says what happened and what to tell the person.
 * The terminal form, with the command, goes to stderr.
 */
export function mcpStoreMessage(err: unknown): string {
  if (err instanceof StoreBackupError) {
    const folder = humanPath(path.join(err.dataDir, BACKUPS_DIR));
    const ask = isNoSpace(err.reason)
      ? `to free some disk space beside ${folder}`
      : `about this error (the copy goes to ${folder})`;
    return (
      `Facthouse could not back up this store before upgrading it (${err.reason}), so nothing ` +
      `changed and memory is unavailable here for now. Tell the person ${ask}, then restart this app.`
    );
  }
  if (err instanceof StoreUpgradeError) {
    const where = err.backup ? ` and the copy taken before the upgrade at ${humanPath(err.backup)}` : "";
    return (
      `Facthouse could not finish upgrading this store, so memory is unavailable here. The ` +
      `store's data${where} are safe. Reason: ${err.reason}. Tell the person.`
    );
  }
  if (isBusyError(err)) return STORE_BUSY_MESSAGE;
  const reason = err instanceof Error ? err.message : String(err);
  return `Facthouse cannot use this store right now (${reason}). Tell the person.`;
}

/** What a tool says when another app held the store too long to upgrade it. */
export const STORE_BUSY_MESSAGE =
  "Another app was changing this store, so Facthouse could not upgrade it yet and memory " +
  "is unavailable here for now. Tell the person to try again in a moment, or restart this app.";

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
  const audience = opts.audience ?? "app";
  const base = {
    storeSchema: first.storeSchema,
    meta: first.meta,
    upgraded: null,
    ingested: 0,
    heldWaiting: 0,
  };

  if (first.mode === "refused" || first.mode === "read") {
    if (first.mode === "read") await setReadOnly(db);
    return {
      ...base,
      mode: first.mode,
      message: storeTooNewMessage(first.meta, engine, first.mode, audience),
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
    const held =
      after.mode === "write" && (opts.purpose === "write" || opts.purpose === "record")
        ? ingestQuietly(await ingestHeldEvents(db, dataDir))
        : { ingested: 0, heldWaiting: 0 };
    return {
      storeSchema: first.storeSchema,
      meta: after.meta,
      mode: after.mode,
      upgraded,
      ...held,
      message: after.mode === "write" ? null : storeTooNewMessage(after.meta, engine, "read", audience),
    };
  }

  const held =
    opts.purpose === "write" || opts.purpose === "record"
      ? ingestQuietly(await ingestHeldEvents(db, dataDir))
      : { ingested: 0, heldWaiting: 0 };
  return { ...base, mode: "write", message: null, ...held };
}

/**
 * Held lines are best-effort: a failure leaves the rest for the next opener
 * and never changes how this opener may use the store. Says so once on stderr.
 */
function ingestQuietly(result: IngestResult): { ingested: number; heldWaiting: number } {
  if (result.failed > 0) {
    process.stderr.write(
      `[facthouse] ${result.failed === 1 ? "A held line" : `${result.failed} held lines`} could not ` +
        `be added yet (${result.reason ?? "unknown"}); ${result.waiting === 1 ? "1 line waits" : `${result.waiting} lines wait`} for the next open.\n`,
    );
  }
  return { ingested: result.inserted, heldWaiting: result.waiting };
}

/**
 * Upgrade an existing store: backup, then the migration steps. The disk
 * budget never refuses them: it is checked by Facthouse for new lines and
 * knowledge only, and sets no SQLite page limit.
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
): Promise<{ from: number; to: number; backup: string | null } | null> {
  // Another opener may have upgraded it since this one looked: then there is
  // nothing to back up and nothing to do.
  if ((await getSchemaVersion(db)) >= SCHEMA_VERSION) return null;
  const sqlite = db.dialect === "sqlite";
  const backupDir = sqlite && opts.backup ? path.join(dataDir, BACKUPS_DIR) : null;
  // A new store (format 0) is being created, not upgraded: nothing to say.
  if (from > 0) opts.onUpgradeStart?.({ from, to: SCHEMA_VERSION, backupDir });
  let backup: string | null = null;
  if (backupDir) {
    // One copy per process per starting format: a retry after a busy lock
    // reuses it instead of copying the whole store again.
    const key = `${path.resolve(dataDir)}|${from}`;
    const taken = backupsThisProcess.get(key);
    try {
      backup = taken && existsSync(taken) ? taken : await backupStore(db, backupDir, from);
      backupsThisProcess.set(key, backup);
    } catch (err) {
      throw new StoreBackupError(dataDir, humanPath(err instanceof Error ? err.message : String(err)), {
        cause: err,
      });
    }
  }
  try {
    await applySchema(db, { engine: opts.engine });
  } catch (err) {
    if (isBusyError(err)) throw err;
    throw new StoreUpgradeError(err instanceof Error ? err.message : String(err), backup, {
      cause: err,
    });
  }
  return { from, to: SCHEMA_VERSION, backup };
}

/**
 * Room after a consolidate run (the CLI, init's historic offer, and every run
 * the server makes): when new lines are refused, remove the read lines nothing
 * needs; then, if lines are allowed and held lines wait, add them once; then
 * the run's `diskBudget` is the limit as it stands: re-measured while lines
 * are still refused; kept when it is a line too big for the store (no room
 * made here lets it in, and the person is told once which conversation
 * waits); otherwise removed.
 *
 * Best-effort: the run has already committed, so a failure here (another
 * writer holding the store past the busy timeout) never fails it. The run's
 * own `diskBudget` is kept as it was and the next opener tries again.
 */
export async function afterRunRoom(
  db: Db,
  dataDir: string,
  result: { diskBudget?: DiskBudgetFacts },
): Promise<void> {
  if (!getBoundDiskBudget(db)) return;
  try {
    if (!(await linesAllowed(db))) await reclaimForLines(db);
    if ((await linesAllowed(db)) && heldEventCounts(dataDir).files > 0) {
      await ingestHeldEvents(db, dataDir);
    }
    const usage = await diskBudgetUsage(db);
    // Conversations stopped at a line too big for the store stay told,
    // whatever else the state is.
    const stoppedAt = result.diskBudget?.stoppedAt ?? [];
    if (usage && !usage.linesAllowed) {
      result.diskBudget = await diskBudgetFacts(db, usage.factsAllowed ? "lines" : "ceiling", undefined, {
        stoppedAt,
      });
    } else if (stoppedAt.length > 0) {
      const largest = stoppedAt.reduce((n, s) => Math.max(n, s.lineBytes), 0);
      result.diskBudget = await diskBudgetFacts(db, "oversized", largest, { stoppedAt });
    } else {
      delete result.diskBudget;
    }
  } catch (err) {
    // Best-effort: see above. A busy store is expected and quiet (with
    // FACTHOUSE_DEBUG it is logged); anything else is logged once per
    // message, so a fault here is never silent and never repeated.
    const message = err instanceof Error ? err.message : String(err);
    const expected = isBusyError(err);
    if (expected ? process.env.FACTHOUSE_DEBUG : !roomFaultsLogged.has(message)) {
      roomFaultsLogged.add(message);
      process.stderr.write(`${LOG_PREFIX} Making room after the run did not finish: ${message}\n`);
    }
  }
}

/** afterRunRoom faults already logged in this process, by message. */
const roomFaultsLogged = new Set<string>();

/** The copy this process took of each store before upgrading it from a format. */
const backupsThisProcess = new Map<string, string>();

/**
 * Copy the store before upgrading it: `VACUUM INTO` writes a consistent
 * snapshot of a live database (it cannot run inside a transaction, so it runs
 * before the first step). Keeps the newest {@link BACKUPS_KEPT}; an old copy
 * another process has open is left for next time.
 */
export async function backupStore(db: Db, backupDir: string, from: number): Promise<string> {
  mkdirSync(backupDir, { recursive: true });
  // Unique per call (time, process, random), so two openers upgrading at once
  // never write or remove each other's copy. Written under a temporary name
  // and renamed, so a half-written copy never looks like a backup.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const name = `memory.v${from}.${stamp}-${process.pid}-${randomBytes(3).toString("hex")}.db`;
  const file = path.join(backupDir, name);
  const tmp = `${file}.tmp`;
  try {
    await db.prepare(`VACUUM INTO ?`).run(tmp);
    renameSync(tmp, file);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // A half-written copy that cannot be removed is still not a backup.
    }
    throw err;
  }
  pruneBackups(backupDir);
  return file;
}

/** A `.tmp` copy older than this was left by a process that died mid-copy. */
const STALE_TMP_MS = 10 * 60_000;

/**
 * Keep the newest copies; tolerate one another process holds (Windows EBUSY).
 * Also removes `.tmp` copies a crashed process left, once they are clearly
 * stale (another process may be writing a fresh one right now).
 */
function pruneBackups(backupDir: string): void {
  try {
    for (const n of readdirSync(backupDir)) {
      if (!n.endsWith(".db.tmp")) continue;
      const file = path.join(backupDir, n);
      try {
        if (Date.now() - statSync(file).mtimeMs > STALE_TMP_MS) unlinkSync(file);
      } catch {
        // Finished or removed meanwhile.
      }
    }
  } catch {
    // No folder: nothing to tidy.
  }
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
export function backupFailedMessage(dataDir: string, reason: string): string {
  const folder = humanPath(path.join(dataDir, BACKUPS_DIR));
  const fix = isNoSpace(reason)
    ? `Free some disk space beside ${folder}`
    : `Fix the error above (the copy goes to ${folder})`;
  return (
    `Facthouse could not back up this store before upgrading it (${reason}), so it ` +
    `has not changed it. ${fix}, or upgrade without a backup (there is then no way ` +
    `back to the old format): ${storeCommand("upgrade --no-backup", dataDir)}.`
  );
}

/** Was the copy refused for lack of disk space? */
export function isNoSpace(reason: string): boolean {
  return /ENOSPC|no space left|disk is full|SQLITE_FULL|database or disk is full/i.test(reason);
}

/** For openers that must not upgrade: what to run instead. */
export function upgradeNeededMessage(dataDir: string, storeSchema: number): string {
  return (
    `This store (format ${storeSchema}) needs upgrading to format ${SCHEMA_VERSION} ` +
    `before this Facthouse can change it: ${storeCommand("upgrade", dataDir)}.`
  );
}
