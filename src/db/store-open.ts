/**
 * Every opener of a store decides here how it may use it: write, read,
 * refused, or (for a store older than this engine) upgrading. One definition,
 * so the server, each CLI verb and `record` cannot drift apart.
 *
 * - A store whose stamps say this engine is too old to change it opens
 *   read-only (`PRAGMA query_only`, on every supported Node, switchable at
 *   runtime); the database's own write guard is the backstop.
 * - A store older than this engine is upgraded, each step in its own write
 *   transaction (see `applySchema`). When another release may have upgraded
 *   the store before this process's own steps (decided inside the first
 *   step's lock), the opener says the upgrade starts and copies the store
 *   first (`VACUUM INTO` beside it, named by the format the copy holds; older
 *   copies rotate out, newest two kept, only once this open applied a step);
 *   a store only this release made is neither announced nor copied. If the
 *   copy cannot be made, the opener is refused with the way out, and nothing
 *   changes after the steps this open had already made (usually none).
 * - Openers that must not upgrade (doctor-style inspection, `record` from a
 *   hook on an existing store) are told the store needs upgrading and change
 *   nothing. `record` never copies.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isStoreBusyError, pragmaRead, pragmaWrite, SQLITE_BUSY_TIMEOUT_MS, type Db } from "./connection.js";
import { applySchema, getSchemaVersion, type AppliedSteps } from "./schema.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import {
  modeFor,
  readStoreMeta,
  storeTooNewMessage,
  transitionLine,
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

/**
 * What this open did about an upgrade, and only this open: null when it
 * neither said an upgrade starts nor applied a step.
 */
export interface StoreUpgrade {
  /** The schema the upgrade started from: what the start line named, else where this open's first step began. */
  from: number;
  /** The store's schema when the open finished. */
  to: number;
  /** The copy this open took before its steps, or null. */
  backup: string | null;
  /** The schema that copy holds (its own header), or null. */
  backupFormat: number | null;
  /** That copy was taken before this caller applied any step (it is "from before"). */
  beforeSteps: boolean;
  /** This open applied at least one step. */
  applied: boolean;
  /** This open said an upgrade starts (and took its copy, when copying). */
  told: boolean;
}

export interface StoreState {
  mode: StoreMode;
  /** Schema the store was at when opened. */
  storeSchema: number;
  /** Schema the store is at when the open finished. */
  format: number;
  meta: StoreMeta;
  /** See {@link StoreUpgrade}. */
  upgraded: StoreUpgrade | null;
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
  /**
   * What this caller did about an upgrade, kept across its attempts (a caller
   * that retries a busy open passes the same record to every attempt). Without
   * one, the open keeps its own.
   */
  record?: UpgradeRecord;
}

/** One copy an upgrade took, as its caller recorded it. */
interface RecordedCopy {
  file: string;
  /** The schema the copy holds (its own header). */
  format: number;
  /** The connection it was taken on, and that connection's data_version read just before. */
  db: Db;
  dataVersion: number;
  /** Taken before this caller applied any step. */
  beforeSteps: boolean;
}

/** The copy an opener names. */
export interface NamedCopy {
  file: string;
  format: number;
  beforeSteps: boolean;
}

/**
 * What one caller did about an upgrade, across every attempt of one unit of
 * work (the server's busy retries; a single CLI open). Each fact has one
 * writer: the start line (`told`, said once, apart from any copy), each copy
 * (added only once it exists), each step applied (once committed).
 */
export interface UpgradeRecord {
  /** The format the start line named; null until it is said. */
  told: number | null;
  /** Copies taken, oldest first. */
  copies: RecordedCopy[];
  /** Steps applied, as runs of consecutive steps. */
  applied: AppliedSteps[];
}

export function newUpgradeRecord(): UpgradeRecord {
  return { told: null, copies: [], applied: [] };
}

/** Add a step (or Postgres's whole stretch) this caller applied. */
function noteApplied(record: UpgradeRecord, step: AppliedSteps): void {
  const last = record.applied.at(-1);
  if (last && last.to === step.from) last.to = step.to;
  else record.applied.push({ from: step.from, to: step.to });
}

/**
 * The one copy a caller names: the newest copy from before its own steps
 * that still exists, else the newest that still exists, else none.
 */
export function namedCopy(record: UpgradeRecord): NamedCopy | null {
  const live = record.copies.filter((c) => existsSync(c.file));
  const pick = [...live].reverse().find((c) => c.beforeSteps) ?? live.at(-1);
  return pick ? { file: pick.file, format: pick.format, beforeSteps: pick.beforeSteps } : null;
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
 * Raised when the pre-upgrade backup cannot be made. Nothing was changed
 * after the steps this open had already made (`stepsMade`, usually none).
 * `message` is the terminal form (with the command that is the way out);
 * {@link mcpStoreMessage} gives the form a tool may return (no command).
 */
export class StoreBackupError extends Error {
  readonly stepsMade: AppliedSteps | null;
  /** The store's format when the copy failed (read inside the step's lock), or null. */
  readonly storeFormat: number | null;
  /** A copy this caller had already taken (an earlier attempt), or null. */
  readonly kept: NamedCopy | null;
  constructor(
    readonly dataDir: string,
    readonly reason: string,
    options?: {
      cause?: unknown;
      stepsMade?: AppliedSteps | null;
      storeFormat?: number | null;
      kept?: NamedCopy | null;
    },
  ) {
    super(
      backupFailedMessage(
        dataDir,
        reason,
        options?.stepsMade ?? null,
        options?.storeFormat ?? null,
        options?.kept ?? null,
      ),
      { cause: options?.cause },
    );
    this.stepsMade = options?.stepsMade ?? null;
    this.storeFormat = options?.storeFormat ?? null;
    this.kept = options?.kept ?? null;
  }
}

/**
 * The store stayed busy after this caller had copied it: the busy error, plus
 * where its copy is. Not a {@link StoreUpgradeError}: it is a busy store
 * (`isStoreBusyError` follows `cause`), so a caller that waits still retries
 * and a tool still says the store is busy.
 */
export class StoreUpgradeBusyError extends Error {
  constructor(
    readonly copy: NamedCopy,
    options: { cause: unknown },
  ) {
    const reason = options.cause instanceof Error ? options.cause.message : String(options.cause);
    super(
      `${reason.replace(/\.?\s*$/, ".")} The upgrade did not finish; a copy of the store at format ` +
        `${copy.format} is at ${humanPath(copy.file)}.`,
      options,
    );
  }
}

/**
 * What stands when a copy failed after this open had already made steps, and,
 * when the store is now past them, that another Facthouse took it there (this
 * open made nothing after its own steps). The terminal speaks of the command
 * ("it"); a tool's answer names Facthouse.
 */
function stepsMadeSentence(steps: AppliedSteps, storeFormat: number | null, audience: "cli" | "app"): string {
  const since =
    storeFormat !== null && storeFormat > steps.to
      ? `, and another Facthouse has since taken the store to format ${storeFormat}`
      : "";
  if (steps.from === 0) {
    const [who, changer] = audience === "cli" ? ["it", "it"] : ["Facthouse", "this Facthouse"];
    return `The store ${who} created (up to format ${steps.to}) stands; ${changer} changed nothing after that${since}.`;
  }
  const who = audience === "cli" ? "it" : "this Facthouse";
  return `The steps ${who} already made (format ${steps.from} to ${steps.to}) stand; it changed nothing after them${since}.`;
}

/** Raised when an upgrade step failed. That step rolled back; earlier ones stand. */
export class StoreUpgradeError extends Error {
  /** The copy's format when it is not from before this caller's steps (then named by its format); else null. */
  readonly copyFormat: number | null;
  constructor(
    readonly reason: string,
    readonly backup: string | null,
    options?: { cause?: unknown; copyFormat?: number | null },
  ) {
    const copyFormat = options?.copyFormat ?? null;
    const where = !backup
      ? ""
      : copyFormat === null
        ? ` A copy from before the upgrade is at ${humanPath(backup)}.`
        : ` A copy of the store at format ${copyFormat} is at ${humanPath(backup)}.`;
    super(`Upgrading this store stopped: ${reason}. Nothing past the last whole step changed.${where}`, {
      cause: options?.cause,
    });
    this.copyFormat = copyFormat;
  }
}

/** The one line a terminal shows when an upgrade starts. */
export function upgradeStartLine(info: { from: number; to: number; backupDir: string | null }): string {
  return info.backupDir
    ? `Upgrading this store (format ${info.from} to ${info.to}); a copy of it goes to ${humanPath(info.backupDir)} first.`
    : `Upgrading this store (format ${info.from} to ${info.to}) without a copy; there is no way back to the old format.`;
}

/**
 * The line the deferred server prints when it starts its upgrade loop. It
 * says only that the upgrade starts: the loop can end with the store upgraded,
 * upgraded by another Facthouse meanwhile, refused while another app holds it,
 * or stopped, and a tool waits a bounded while each call. So it promises
 * nothing about how tools wait or how the loop ends.
 */
export const DEFERRED_UPGRADE_START_LINE = "Upgrading this store.";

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
    const kept = err.kept ? ` A copy of the store at format ${err.kept.format} is at ${humanPath(err.kept.file)}.` : "";
    if (err.stepsMade) {
      return (
        `Facthouse could not back up this store before upgrading it further (${err.reason}), so ` +
        `memory is unavailable here for now. ${stepsMadeSentence(err.stepsMade, err.storeFormat, "app")}${kept} ` +
        `Tell the person ${ask}, then restart this app.`
      );
    }
    return (
      `Facthouse could not back up this store before upgrading it (${err.reason}), so nothing ` +
      `changed and memory is unavailable here for now.${kept} Tell the person ${ask}, then restart this app.`
    );
  }
  if (err instanceof StoreUpgradeError) {
    const where = !err.backup
      ? ""
      : err.copyFormat === null
        ? ` and the copy taken before the upgrade at ${humanPath(err.backup)}`
        : ` and the format ${err.copyFormat} copy of it at ${humanPath(err.backup)}`;
    return (
      `Facthouse could not finish upgrading this store, so memory is unavailable here. The ` +
      `store's data${where} are safe. Reason: ${err.reason}. Tell the person.`
    );
  }
  if (isStoreBusyError(err)) return STORE_BUSY_MESSAGE;
  const reason = err instanceof Error ? err.message : String(err);
  return `Facthouse cannot use this store right now (${reason}). Tell the person.`;
}

/**
 * What a tool says when another app held the store for longer than the
 * server waits. The server shows it only once it has settled its gate
 * refused, which lasts until the app restarts: when an upgrade stayed busy
 * past its retry window, when the upgrade finished and a later write stayed
 * busy, and when a new store was busy at start. So it promises no retry and
 * claims nothing about an upgrade; while a retry is still running, tools get
 * the store gate's upgrading message instead.
 */
export const STORE_BUSY_MESSAGE =
  "Another app was changing this store for longer than Facthouse waits, so memory is unavailable " +
  "here until this app restarts. Tell the person to restart this app once the other app has " +
  "finished with the store.";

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
  const record = opts.record ?? newUpgradeRecord();
  const first = await inspectStore(db);
  const audience = opts.audience ?? "app";
  const base = {
    storeSchema: first.storeSchema,
    format: first.storeSchema,
    meta: first.meta,
    // What this caller did on earlier attempts, if any: reported where it finishes.
    upgraded: storeUpgrade(record, first.storeSchema),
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
    // Whether to say an upgrade starts and to copy the store first is decided
    // inside the step's lock (see upgradeStore). A hook's `record` never
    // copies: a copy does not fit in a hook.
    await upgradeStore(db, dataDir, {
      backup: opts.backup !== false && opts.purpose !== "record",
      engine,
      onUpgradeStart: opts.onUpgradeStart,
      record,
    });
    const after = await inspectStore(db);
    const held =
      after.mode === "write" && (opts.purpose === "write" || opts.purpose === "record")
        ? ingestQuietly(await ingestHeldEvents(db, dataDir))
        : { ingested: 0, heldWaiting: 0 };
    return {
      storeSchema: first.storeSchema,
      format: after.storeSchema,
      meta: after.meta,
      mode: after.mode,
      upgraded: storeUpgrade(record, after.storeSchema),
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

/** This caller's {@link StoreUpgrade}, or null when it neither said an upgrade starts nor applied a step. */
function storeUpgrade(record: UpgradeRecord, formatNow: number): StoreUpgrade | null {
  if (record.told === null && record.applied.length === 0) return null;
  const copy = namedCopy(record);
  return {
    from: record.told ?? record.applied[0]!.from,
    to: formatNow,
    backup: copy?.file ?? null,
    backupFormat: copy?.format ?? null,
    beforeSteps: copy?.beforeSteps ?? false,
    applied: record.applied.length > 0,
    told: record.told !== null,
  };
}

/**
 * Upgrade a store older than this engine. Whether to say an upgrade starts
 * and to copy the store first is decided inside the first step's lock, from
 * whether another release may have upgraded the store before this process's
 * own steps (`otherMayHaveUpgraded`): a store only this release made gets
 * neither. What it says, copies and applies goes on the caller's record, so
 * a caller that retries after a busy store keeps it. The disk budget never
 * refuses the steps: it is checked by Facthouse for new lines and knowledge
 * only, and sets no SQLite page limit.
 */
async function upgradeStore(
  db: Db,
  dataDir: string,
  opts: {
    backup: boolean;
    engine: string | null;
    onUpgradeStart?: PrepareStoreOptions["onUpgradeStart"];
    record: UpgradeRecord;
  },
): Promise<void> {
  // Another opener may have upgraded it since this one looked: then there is
  // nothing to say and nothing to do.
  if ((await getSchemaVersion(db)) >= SCHEMA_VERSION) return;
  const record = opts.record;
  const sqlite = db.dialect === "sqlite";
  const backupDir = sqlite && opts.backup ? path.join(dataDir, BACKUPS_DIR) : null;
  const onUpgradeStart = opts.onUpgradeStart;
  const beforeOwnUpgrade =
    backupDir || onUpgradeStart
      ? async ({ found }: { found: number }) => {
          // The start line is said once per caller, whatever happens to the copy.
          if (record.told === null) {
            onUpgradeStart?.({ from: found, to: SCHEMA_VERSION, backupDir });
            record.told = found;
          }
          if (backupDir) await copyForUpgrade(db, dataDir, backupDir, record, found);
        }
      : undefined;
  let applied: AppliedSteps | null;
  try {
    ({ applied } = await applySchema(db, {
      engine: opts.engine,
      beforeOwnUpgrade,
      onApplied: (step) => noteApplied(record, step),
    }));
  } catch (err) {
    if (err instanceof StoreBackupError) throw err;
    const copy = namedCopy(record);
    if (isStoreBusyError(err)) {
      if (copy) throw new StoreUpgradeBusyError(copy, { cause: err });
      throw err;
    }
    throw new StoreUpgradeError(err instanceof Error ? err.message : String(err), copy?.file ?? null, {
      cause: err,
      copyFormat: copy && !copy.beforeSteps ? copy.format : null,
    });
  }
  // Postgres applies every step in one transaction and reports them only here.
  if (applied && !sqlite) noteApplied(record, applied);
  // Older copies rotate out only once this process changed the store: a
  // copy that turned out unneeded (another process did the work) is kept
  // beside them.
  if (applied && backupDir) pruneBackups(backupDir);
}

/**
 * The copy before this caller's own steps. A copy this caller took on the
 * same connection is reused only while no other connection has committed
 * since (`data_version`, read just before that copy began, is unchanged):
 * then the store differs from it only by this caller's own steps. Otherwise a
 * fresh copy; it replaces this caller's last copy when that holds the same
 * format (possible only with no own step between, so it is still from before
 * them), and is added beside a copy of another format. A copy is recorded only
 * once it exists, so a failed copy is never counted as taken.
 */
async function copyForUpgrade(
  db: Db,
  dataDir: string,
  backupDir: string,
  record: UpgradeRecord,
  found: number,
): Promise<void> {
  const dataVersion = await pragmaRead(db, "data_version");
  const last = record.copies.at(-1);
  if (last && last.db === db && last.dataVersion === dataVersion && existsSync(last.file)) return;
  let file: string;
  try {
    file = await backupStore(db, backupDir, undefined, { prune: false });
  } catch (err) {
    throw new StoreBackupError(dataDir, humanPath(err instanceof Error ? err.message : String(err)), {
      cause: err,
      stepsMade: record.applied.at(-1) ?? null,
      storeFormat: found,
      kept: namedCopy(record),
    });
  }
  const format = backupFormat(file) ?? found;
  let beforeSteps = record.applied.length === 0;
  if (last && last.db === db && last.format === format) {
    record.copies.pop();
    beforeSteps = last.beforeSteps;
    try {
      unlinkSync(last.file);
    } catch {
      // Gone already, or held open: it is only an older copy of the same format.
    }
  }
  record.copies.push({ file, format, db, dataVersion, beforeSteps });
}

/**
 * What an opener says after an upgrade, from what this open did. One owner
 * of these sentences for every caller:
 * - `upgrade`: the `facthouse upgrade` verb (stdout);
 * - `inline`: a CLI verb or init that upgraded on its way (stderr; its start
 *   line already said where the copy goes);
 * - `server`: the MCP server's first open (stderr);
 * - `server-deferred`: the server's open after the handshake (stderr). Its
 *   attempts share one record, so when nothing is recorded another process
 *   did the whole upgrade, and it says so (its start line is answered).
 * A copy is "from before" only when it was taken before this caller's own
 * steps; otherwise it is named by its format.
 * `transition` is the line for older tools, when this open raised the stamp
 * over a store another release upgraded (a notice above where this open's
 * upgrade started; an older one is not this open's to repeat); the caller
 * decides where it goes.
 */
export function upgradeOutcome(
  state: Pick<StoreState, "upgraded" | "format" | "meta">,
  voice: "upgrade" | "inline" | "server" | "server-deferred",
): { lines: string[]; transition: string | null } {
  const u = state.upgraded;
  const notice = state.meta.transition;
  const transition =
    u?.applied && u.told && notice && notice.min_write > u.from ? transitionLine(notice.engine) : null;
  if (!u) {
    const lines =
      voice === "upgrade"
        ? [`This store is already at format ${state.format}; nothing to upgrade.`]
        : voice === "server-deferred"
          ? [`${LOG_PREFIX} Another Facthouse finished upgrading this store to format ${state.format} meanwhile.`]
          : [];
    return { lines, transition: null };
  }
  const copy = u.backup ? humanPath(u.backup) : null;
  const server = voice === "server" || voice === "server-deferred";
  if (!u.applied) {
    // This open said an upgrade starts, then another process did the work.
    if (server) {
      return {
        lines: [
          `${LOG_PREFIX} Another Facthouse finished upgrading this store to format ${u.to} meanwhile` +
            (copy ? `; a copy of it at format ${u.backupFormat} is at ${copy}.` : "."),
        ],
        transition,
      };
    }
    const lines = [`Another Facthouse finished upgrading this store to format ${u.to} meanwhile.`];
    if (copy) lines.push(`A copy of it at format ${u.backupFormat} is at ${copy}.`);
    return { lines, transition };
  }
  // A copy taken after this caller's own first steps is not "from before".
  const which = u.beforeSteps ? "from before" : `of it at format ${u.backupFormat}`;
  if (voice === "upgrade") {
    const lines = [`Upgraded this store to format ${u.to}.`];
    if (copy) lines.push(u.beforeSteps ? `The copy from before is at ${copy}.` : `A copy ${which} is at ${copy}.`);
    return { lines, transition };
  }
  if (voice === "server-deferred" || (voice === "server" && u.told)) {
    return {
      lines: [`${LOG_PREFIX} Store upgraded` + (copy ? `; a copy ${which} is at ${copy}.` : ".")],
      transition,
    };
  }
  return { lines: [], transition };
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
    const expected = isStoreBusyError(err);
    if (expected ? process.env.FACTHOUSE_DEBUG : !roomFaultsLogged.has(message)) {
      roomFaultsLogged.add(message);
      process.stderr.write(`${LOG_PREFIX} Making room after the run did not finish: ${message}\n`);
    }
  }
}

/** afterRunRoom faults already logged in this process, by message. */
const roomFaultsLogged = new Set<string>();

/**
 * Copy the store before upgrading it: `VACUUM INTO` writes a consistent
 * snapshot of a live database (it cannot run inside a transaction, so it runs
 * before the first step). Keeps the newest {@link BACKUPS_KEPT}; an old copy
 * another process has open is left for next time.
 */
export async function backupStore(
  db: Db,
  backupDir: string,
  from?: number,
  opts: { prune?: boolean } = {},
): Promise<string> {
  mkdirSync(backupDir, { recursive: true });
  // Unique per call (time, process, random), so two openers upgrading at once
  // never write or remove each other's copy. Written under a temporary name
  // and renamed, so a half-written copy never looks like a backup.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const unique = `${stamp}-${process.pid}-${randomBytes(3).toString("hex")}`;
  const tmp = path.join(backupDir, `memory.copy.${unique}.db.tmp`);
  let file: string;
  try {
    await db.prepare(`VACUUM INTO ?`).run(tmp);
    // Named by the format the copy holds: without `from`, read from its own
    // header (the store may have moved between deciding to copy and copying).
    file = path.join(backupDir, `memory.v${from ?? copyFormat(tmp)}.${unique}.db`);
    renameSync(tmp, file);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // A half-written copy that cannot be removed is still not a backup.
    }
    throw err;
  }
  if (opts.prune !== false) pruneBackups(backupDir);
  return file;
}

/** The schema a finished copy holds, from its own header. */
function copyFormat(file: string): number {
  const raw = new DatabaseSync(file, { readOnly: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
  try {
    return Number((raw.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version);
  } finally {
    raw.close();
  }
}

/** Pre-upgrade copies: `memory.v<format>.<unique>.db`. One definition of the name. */
const BACKUP_NAME = /^memory\.v(\d+)\..+\.db$/;

/** The format a copy's name says it holds. */
export function backupFormat(file: string): number | null {
  const match = BACKUP_NAME.exec(path.basename(file));
  return match ? Number(match[1]) : null;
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
      .filter((n) => BACKUP_NAME.test(n))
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
export function backupFailedMessage(
  dataDir: string,
  reason: string,
  stepsMade: AppliedSteps | null = null,
  storeFormat: number | null = null,
  kept: NamedCopy | null = null,
): string {
  const folder = humanPath(path.join(dataDir, BACKUPS_DIR));
  const fix = isNoSpace(reason)
    ? `Free some disk space beside ${folder}`
    : `Fix the error above (the copy goes to ${folder})`;
  // A copy an earlier attempt of this caller took is still there.
  const held = kept ? ` A copy of the store at format ${kept.format}, taken earlier, is at ${humanPath(kept.file)}.` : "";
  if (stepsMade) {
    return (
      `Facthouse could not back up this store before upgrading it further (${reason}). ` +
      `${stepsMadeSentence(stepsMade, storeFormat, "cli")}${held} ${fix}, or upgrade without a backup (there is then no way ` +
      `back to the old format): ${storeCommand("upgrade --no-backup", dataDir)}.`
    );
  }
  return (
    `Facthouse could not back up this store before upgrading it (${reason}), so it ` +
    `has not changed it.${held} ${fix}, or upgrade without a backup (there is then no way ` +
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
