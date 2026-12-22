/**
 * Optional disk limit on one store (`retention.disk_budget`), checked by
 * Facthouse itself. Every fact about the limit has its one definition here.
 *
 * Unset = unlimited. On SQLite two limits, both read from **used pages**
 * (`page_count − freelist_count`, in one statement) before work starts and
 * again inside the write that would cross them:
 *
 * - **Lines**: new conversation lines stop at the number set. Lines already
 *   read that no fact cites (beyond each conversation's recent spare) are
 *   removed automatically first (`reclaimForLines`). Integrated knowledge is
 *   unaffected; the raw-line search fallback no longer finds them.
 * - **Facts**: reading waiting lines and saving facts go on until the number
 *   plus a reserve (`diskBudgetReserve`), so the store can always read what it
 *   holds. Work already under way when that is reached finishes.
 *
 * Clean-up and bookkeeping are never checked. SQLite's own `max_page_count`
 * is never set: a "database or disk is full" means the disk. On Postgres the
 * number is the database's whole size; lines stop at it, nothing is removed
 * automatically and facts are not held back.
 *
 * A refusal is one `DiskBudgetError` whose message is one plain sentence,
 * measured after any clean-up (`settle`).
 */

import type { Db, Statement } from "./connection.js";
import { holdConnection } from "./connection.js";
import { deleteUnreachable, prunableEvents, type PruneStats } from "./prune.js";
import { skippedLines } from "./extract-skips.js";
import { unexaminedEventCount } from "./extract-watermarks.js";
import { DEFAULT_CONFIG } from "../types/config.js";
import { count } from "../cli/plural.js";
import type { CopyWalkResult } from "../sources/copy.js";

const MB = 1024 * 1024;
const GB = 1024 * MB;
const TB = 1024 * GB;

const UNIT_BYTES: Record<string, number> = { mb: MB, gb: GB, tb: TB };

// ---------------------------------------------------------------------------
// The limit model
// ---------------------------------------------------------------------------

/** Room under the ceiling that any admitted line still leaves for reading. */
export const WORK_ROOM_BYTES = 1 * MB;
/** Store taken per byte of a line's text (measured 1.0–1.2× at 1 MB and over, 1.56× at 100 KB). */
export const LINE_FOOTPRINT = 2;
/** Store taken by one line row beyond its text: row, indexes, keyword-index entry (measured 231–236 B). */
export const EVENT_ROW_BYTES = 256;
/** Store an extract walk takes per line it reads, while it is planned and not yet committed (measured 3.1 KB). */
export const EXTRACT_BYTES_PER_LINE = 4 * 1024;

/** The room kept above the number set for reading and facts: a tenth of it, at least 4 MiB. */
export function diskBudgetReserve(budgetBytes: number): number {
  return Math.max(budgetBytes / 10, 4 * MB);
}

/** The largest single line a store takes: landed, it still leaves `WORK_ROOM_BYTES` to read. */
export function lineMaxBytes(budgetBytes: number): number {
  return Math.floor((diskBudgetReserve(budgetBytes) - WORK_ROOM_BYTES) / LINE_FOOTPRINT);
}

/**
 * The one definition of a line's size: what the lines a said line maps to
 * store — text, metadata as `insertEvent` serialises it, and a row each.
 */
export function storedLineBytes(
  lines: ReadonlyArray<{ content: string | null | undefined; metadata?: unknown }>,
): number {
  let bytes = 0;
  for (const line of lines) {
    bytes += Buffer.byteLength(line.content ?? "");
    bytes += Buffer.byteLength(line.metadata == null ? "" : JSON.stringify(line.metadata));
    bytes += EVENT_ROW_BYTES;
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// The setting, bound to a handle
// ---------------------------------------------------------------------------

/** The setting is not a size. Not a refusal for space. */
export class DiskBudgetSettingError extends Error {
  readonly code = "DISK_BUDGET_SETTING";
  constructor(message: string) {
    super(message);
    this.name = "DiskBudgetSettingError";
  }
}

export interface DiskBudgetBinding {
  bytes: number;
  keepPerSession: number;
}

const bound = new WeakMap<object, DiskBudgetBinding>();

export function bindDiskBudget(db: Db, state: DiskBudgetBinding | null): void {
  if (state && state.bytes > 0) bound.set(db, state);
  else bound.delete(db);
  changeCache.delete(db);
}

export function getBoundDiskBudget(db: Db): DiskBudgetBinding | null {
  return bound.get(db) ?? null;
}

export function keepPerSessionOf(db: Db): number {
  return getBoundDiskBudget(db)?.keepPerSession ?? DEFAULT_CONFIG.extraction.working_memory_size;
}

/** Parse `2GB` / `512MB` / `1TB`. Empty or omitted is unlimited. */
export function parseDiskBudget(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value !== "string") {
    throw new DiskBudgetSettingError(diskBudgetInvalidMessage(value));
  }
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const m = trimmed.match(/^(\d+(?:\.\d+)?)\s*(mb|gb|tb)$/i);
  if (!m) throw new DiskBudgetSettingError(diskBudgetInvalidMessage(value));
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) {
    throw new DiskBudgetSettingError(diskBudgetInvalidMessage(value));
  }
  return Math.round(n * UNIT_BYTES[m[2].toLowerCase()]!);
}

export function formatDiskBudget(bytes: number): string {
  if (bytes >= TB && bytes % TB === 0) return `${bytes / TB} TB`;
  if (bytes >= GB) {
    const gb = bytes / GB;
    return Number.isInteger(gb) || gb >= 10 ? `${trimFloat(gb)} GB` : `${gb.toFixed(1)} GB`;
  }
  if (bytes >= MB / 10) {
    const mb = bytes / MB;
    return Number.isInteger(mb) || mb >= 10 ? `${trimFloat(mb)} MB` : `${mb.toFixed(1)} MB`;
  }
  return `${Math.max(0, Math.round(bytes))} B`;
}

function trimFloat(n: number): string {
  return String(Number(n.toFixed(1)));
}

export function diskBudgetInvalidMessage(value: unknown): string {
  return (
    `Invalid retention.disk_budget ${JSON.stringify(value)}. ` +
    `Use a size like "2GB" or "512MB", or omit it for unlimited.`
  );
}

/**
 * Per-connection settings a budget sets on SQLite: the WAL is kept to 4 MiB
 * after a checkpoint. Never `max_page_count`: the limits are Facthouse's own
 * checks, so SQLite never refuses a write (clean-up included) for the budget.
 */
export async function applySqliteDiskBudget(db: Db, _budgetBytes: number): Promise<void> {
  if (db.dialect !== "sqlite") return;
  await db.exec("PRAGMA journal_size_limit = 4194304");
}

// ---------------------------------------------------------------------------
// Size
// ---------------------------------------------------------------------------

let postgresSizeWarned = false;

export function resetPostgresSizeWarning(): void {
  postgresSizeWarned = false;
}

/**
 * Statements read once per line copied or per check, prepared once per
 * handle (preparing costs as much again as running them).
 */
const preparedPages = new WeakMap<object, Statement>();
const preparedToken = new WeakMap<object, Statement>();

function prepared(cache: WeakMap<object, Statement>, db: Db, sql: string): Statement {
  let statement = cache.get(db);
  if (!statement) {
    statement = db.prepare(sql);
    cache.set(db, statement);
  }
  return statement;
}

/** Pages in the file, pages in use, and the page size: one statement, one snapshot. */
const PAGES_SQL = `SELECT p.page_count AS pages, p.page_count - f.freelist_count AS used, s.page_size AS size
       FROM pragma_page_count() p, pragma_freelist_count() f, pragma_page_size() s`;

function pagesOf(row: unknown): { pages: number; used: number; pageSize: number } {
  const r = row as { pages?: number; used?: number; size?: number } | undefined;
  return { pages: Number(r?.pages ?? 0), used: Number(r?.used ?? 0), pageSize: Number(r?.size ?? 0) || 4096 };
}

/** Pages now (the checks' read, prepared once per handle). */
export async function sqlitePages(db: Db): Promise<{ pages: number; used: number; pageSize: number }> {
  return pagesOf(await prepared(preparedPages, db, PAGES_SQL).get());
}

/** The file's size in bytes (all pages, free ones included). Not a hot path: its own statement. */
export async function sqliteStoreBytes(db: Db): Promise<number> {
  const p = pagesOf(await db.prepare(PAGES_SQL).get());
  return p.pages * p.pageSize;
}

export async function postgresStoreBytes(db: Db): Promise<number | null> {
  try {
    const row = (await db
      .prepare(`SELECT pg_database_size(current_database()) AS bytes`)
      .get()) as { bytes: number | string } | undefined;
    const n = Number(row?.bytes);
    return Number.isFinite(n) ? n : null;
  } catch (err) {
    if (!postgresSizeWarned) {
      postgresSizeWarned = true;
      console.error(
        "[facthouse] Could not read Postgres database size; disk budget is not enforced.",
        err instanceof Error ? err.message : err,
      );
    }
    return null;
  }
}

export async function storeBytes(db: Db): Promise<number | null> {
  if (db.dialect === "postgres") return postgresStoreBytes(db);
  return sqliteStoreBytes(db);
}

// ---------------------------------------------------------------------------
// The three checks
// ---------------------------------------------------------------------------

/** The limits now, from one page read. */
export interface DiskBudgetUsage {
  dialect: "sqlite" | "postgres";
  budgetBytes: number;
  /** SQLite only; null on Postgres. */
  reserveBytes: number | null;
  ceilingBytes: number | null;
  /** Used pages × page size (SQLite); the database size (Postgres; null when unreadable). */
  usedBytes: number | null;
  roomBytes: number | null;
  linesAllowed: boolean;
  factsAllowed: boolean;
  lineMaxBytes: number | null;
}

/** Measure the limits from one page read. Null when no budget is bound. */
export async function diskBudgetUsage(db: Db, budgetBytes?: number): Promise<DiskBudgetUsage | null> {
  const budget = budgetBytes ?? getBoundDiskBudget(db)?.bytes;
  if (!budget) return null;
  if (db.dialect === "postgres") {
    const used = await postgresStoreBytes(db);
    return {
      dialect: "postgres",
      budgetBytes: budget,
      reserveBytes: null,
      ceilingBytes: null,
      usedBytes: used,
      roomBytes: null,
      // An unreadable size is allowed (warned once).
      linesAllowed: used == null || used < budget,
      factsAllowed: true,
      lineMaxBytes: null,
    };
  }
  const p = await sqlitePages(db);
  const reserve = diskBudgetReserve(budget);
  const ceiling = budget + reserve;
  const used = p.used * p.pageSize;
  return {
    dialect: "sqlite",
    budgetBytes: budget,
    reserveBytes: reserve,
    ceilingBytes: ceiling,
    usedBytes: used,
    roomBytes: Math.max(0, ceiling - used),
    linesAllowed: p.used < Math.ceil(budget / p.pageSize),
    factsAllowed: used < ceiling,
    lineMaxBytes: lineMaxBytes(budget),
  };
}

/** May a new line be saved now? True when no budget is bound. */
export async function linesAllowed(db: Db): Promise<boolean> {
  const usage = await diskBudgetUsage(db);
  return usage ? usage.linesAllowed : true;
}

/**
 * Whether a line of `lineBytes` (its `storedLineBytes`) may be saved now:
 * `oversized` when it is larger than the store takes in one line (clean-up
 * cannot help), `lines` when the store is at the number set. Postgres has no
 * line maximum.
 */
export async function lineAdmission(db: Db, lineBytes: number): Promise<"ok" | "oversized" | "lines"> {
  const budget = getBoundDiskBudget(db)?.bytes;
  if (!budget) return "ok";
  if (db.dialect === "sqlite" && lineBytes > lineMaxBytes(budget)) return "oversized";
  const usage = await diskBudgetUsage(db, budget);
  return usage && !usage.linesAllowed ? "lines" : "ok";
}

/**
 * May new knowledge be written now: used plus `pendingBytes` (work planned
 * and not yet written) below the number set plus its reserve. Always true on
 * Postgres and when no budget is bound.
 */
export async function factsAllowed(db: Db, opts: { pendingBytes?: number } = {}): Promise<boolean> {
  const budget = getBoundDiskBudget(db)?.bytes;
  if (!budget || db.dialect !== "sqlite") return true;
  const usage = (await diskBudgetUsage(db, budget))!;
  return usage.usedBytes! + (opts.pendingBytes ?? 0) < usage.ceilingBytes!;
}

/** Throw the settled `ceiling` refusal when new knowledge may not be written now. */
export async function requireFactsAllowed(db: Db): Promise<void> {
  if (await factsAllowed(db)) return;
  throw await new DiskBudgetError("ceiling", { dialect: db.dialect, budgetBytes: getBoundDiskBudget(db)!.bytes }).settle(db);
}

// ---------------------------------------------------------------------------
// The refusal
// ---------------------------------------------------------------------------

export type DiskBudgetKind = "lines" | "oversized" | "ceiling";

/** Everything the sentence says, measured after any clean-up. */
export interface DiskBudgetFacts {
  dialect: "sqlite" | "postgres";
  kind: DiskBudgetKind;
  budgetBytes: number;
  reserveBytes: number | null;
  ceilingBytes: number | null;
  usedBytes: number | null;
  roomBytes: number | null;
  linesAllowed: boolean;
  factsAllowed: boolean;
  /** Kind `oversized`: the refused line's `storedLineBytes`. */
  lineBytes: number | null;
  lineMaxBytes: number | null;
  /** SQLite: what plain prune removes now. */
  reclaimable: PruneStats | null;
  /** SQLite: `skippedLines`. */
  skipped: PruneStats | null;
  /** SQLite: lines waiting to be read. */
  waiting: number | null;
  totalLines: number | null;
  keepPerSession: number;
  /**
   * Every conversation the copy stopped at a line too big for the store: the
   * transcript line and what it stores. Their later lines wait there until
   * the number is raised. Carried by a `lines` or `ceiling` refusal of the
   * same pass too, so no stop goes untold. Empty when none.
   */
  stoppedAt: OversizedStop[];
}

/** A conversation the copy stopped at a line too big for the store. */
export interface OversizedStop {
  conversation: string;
  line: number;
  lineBytes: number;
}

/** A line or new knowledge refused by the disk budget. `settle` measures what the sentence says. */
export class DiskBudgetError extends Error {
  readonly code = "DISK_BUDGET";
  /** Null until settled. */
  facts: DiskBudgetFacts | null = null;
  /** Copy only: what the walk did copy before the refusal. */
  partial: CopyWalkResult | null = null;
  readonly dialect: "sqlite" | "postgres";
  readonly budgetBytes: number;
  readonly lineBytes: number | null;
  readonly stoppedAt: OversizedStop[];
  /** `lines` becomes `ceiling` when settling finds new knowledge refused too: one state, one sentence. */
  kind: DiskBudgetKind;

  constructor(
    kind: DiskBudgetKind,
    at: {
      dialect: "sqlite" | "postgres";
      budgetBytes: number;
      lineBytes?: number;
      stoppedAt?: OversizedStop[];
    },
  ) {
    super(unsettledMessage(kind, at.dialect, at.budgetBytes));
    this.name = "DiskBudgetError";
    this.kind = kind;
    this.dialect = at.dialect;
    this.budgetBytes = at.budgetBytes;
    this.lineBytes = at.lineBytes ?? null;
    this.stoppedAt = at.stoppedAt ?? [];
  }

  /**
   * Measure the facts and set the sentence. The last store step before the
   * error leaves the code that raised it, always outside any transaction.
   * `writtenSince`: a clean-up ran in this pass, and these conversations were
   * written after it (only they can have lines removable now).
   */
  async settle(db: Db, opts: { writtenSince?: ReadonlySet<string> } = {}): Promise<this> {
    this.facts = await diskBudgetFacts(db, this.kind, this.lineBytes ?? undefined, {
      ...opts,
      budgetBytes: this.budgetBytes,
      stoppedAt: this.stoppedAt,
    });
    this.kind = this.facts.kind;
    this.message = diskBudgetRefusedMessage(this.facts);
    return this;
  }
}

function unsettledMessage(kind: DiskBudgetKind, dialect: "sqlite" | "postgres", budgetBytes: number): string {
  const budget = formatDiskBudget(budgetBytes);
  if (dialect === "postgres") {
    return `The database is at its disk budget of ${budget}, so new lines are not being saved.`;
  }
  if (kind === "ceiling") {
    return `The store has used its disk budget of ${budget} and the room kept above it, so no new lines or facts are being saved.`;
  }
  if (kind === "oversized") {
    return `A line is larger than this store takes in one line under its disk budget of ${budget}, so it was not saved.`;
  }
  return `The store is at its disk budget of ${budget}, so new lines are not being saved.`;
}

/** Which clause follows the head: R (removable), S (skipped), N (none), or none at all. First match wins. */
export function diskBudgetClause(facts: DiskBudgetFacts): "R" | "S" | "N" | null {
  if (facts.dialect !== "sqlite" || facts.kind === "oversized") return null;
  if ((facts.reclaimable?.events ?? 0) > 0) return "R";
  if ((facts.skipped?.events ?? 0) > 0) return "S";
  return "N";
}

/**
 * One key per state a person would be told about, for saying it once. The
 * conversations stopped at a line too big for the store are part of the state.
 */
export function diskBudgetStateKey(facts: DiskBudgetFacts): string {
  const stops = (facts.stoppedAt ?? []).map((s) => `${s.conversation}#${s.line}`).sort().join(",");
  return `${facts.dialect}:${facts.kind}:${diskBudgetClause(facts) ?? "-"}${stops ? `:${stops}` : ""}`;
}

/** How many stopped conversations a sentence names; the rest are counted. */
const STOPS_NAMED = 5;

/**
 * The sentence naming every conversation stopped at a line too big for the
 * store (the first few by name, the rest counted), or null when none.
 */
function stopsSentence(facts: DiskBudgetFacts, standalone: boolean): string | null {
  const stops = facts.stoppedAt ?? [];
  if (stops.length === 0) return null;
  const f = formatDiskBudget;
  const max = f(facts.lineMaxBytes ?? 0);
  const budget = f(facts.budgetBytes);
  if (stops.length === 1) {
    const s = stops[0]!;
    return standalone
      ? `A line of ${f(s.lineBytes)} (line ${s.line} of conversation ${s.conversation}) is larger than the ${max} ` +
          `this store takes in one line under its disk budget of ${budget}, so it was not saved; ` +
          `that conversation's later lines wait until the disk budget is raised.`
      : `Line ${s.line} of conversation ${s.conversation} (${f(s.lineBytes)}) is also larger than the ${max} ` +
          `this store takes in one line, so that conversation's later lines wait until the disk budget is raised.`;
  }
  const named = stops
    .slice(0, STOPS_NAMED)
    .map((s) => `line ${s.line} of conversation ${s.conversation} (${f(s.lineBytes)})`);
  const more = stops.length - named.length;
  const list = more > 0 ? `${named.join(", ")} and ${count(more, "more conversation", "more conversations")}` : named.join(", ");
  return (
    `${count(stops.length, "conversation")} ${standalone ? "stopped" : "also stopped"} at a line larger than the ${max} ` +
    `this store takes in one line under its disk budget of ${budget}, and their later lines wait until the disk budget is raised: ${list}.`
  );
}

/**
 * The one sentence for a refusal, built from its facts only. Tool-safe: no
 * command, no flag; "line", never "event".
 */
export function diskBudgetRefusedMessage(facts: DiskBudgetFacts): string {
  const f = formatDiskBudget;
  const budget = f(facts.budgetBytes);
  const used = facts.usedBytes != null ? f(facts.usedBytes) : "unknown size";
  if (facts.dialect === "postgres") {
    return `The database is at its disk budget (${used} of ${budget}), so new lines are not being saved.`;
  }
  if (facts.kind === "oversized") {
    return (
      stopsSentence(facts, true) ??
      `A line of ${f(facts.lineBytes ?? 0)} is larger than the ${f(facts.lineMaxBytes ?? 0)} ` +
        `this store takes in one line under its disk budget of ${budget}, so it was not saved.`
    );
  }
  const reserve = f(facts.reserveBytes ?? 0);
  const head =
    facts.kind === "ceiling"
      ? `The store has used its disk budget and the ${reserve} kept above it (${used} used of ${f(facts.ceilingBytes ?? 0)}), so no new lines or facts are being saved.`
      : `The store is at its disk budget (${used} used of ${budget}), so new lines are not being saved; ${f(facts.roomBytes ?? 0)} of the ${reserve} kept above it for facts is still free.`;
  const clause = diskBudgetClause(facts);
  let text = head;
  if (clause === "R") {
    const r = facts.reclaimable!;
    text = `${head} ${count(r.events, "line")} already read can be removed (${f(r.bytes)} of text).`;
  } else if (clause === "S") {
    const sk = facts.skipped!;
    text = `${head} ${count(sk.events, "line")} skipped by a history window take up ${f(sk.bytes)} of text; they are kept until deleted on request.`;
  } else if (clause === "N") {
    // At the ceiling nothing is read either: the waiting lines are kept, not
    // in progress, so the sentence never invites a run that will be refused.
    const waiting =
      facts.kind === "ceiling"
        ? `${count(facts.waiting ?? 0, "line waiting to be read is", "lines waiting to be read are")} kept and read once there is room.`
        : `${count(facts.waiting ?? 0, "line is", "lines are")} waiting to be read.`;
    text = `${head} None of the ${count(facts.totalLines ?? 0, "line")} it holds can be removed automatically; ${waiting}`;
  }
  const stops = stopsSentence(facts, false);
  return stops ? `${text} ${stops}` : text;
}

// ---------------------------------------------------------------------------
// The measurer, and the change-token cache for its counts
// ---------------------------------------------------------------------------

/**
 * Row-derived counts, cached per handle against a change token (`data_version`
 * + `total_changes()`): any row written by anyone changes it. Page facts are
 * never cached.
 */
interface CountCache {
  token: string;
  reclaimable?: PruneStats;
  skipped?: PruneStats;
  waiting?: number;
  totalLines?: number;
  /** A clean-up ran at this token: running it again would remove nothing. */
  reclaimedToNothing: boolean;
}

const changeCache = new WeakMap<object, CountCache>();

async function changeToken(db: Db): Promise<string> {
  const row = (await prepared(
    preparedToken,
    db,
    `SELECT d.data_version AS dv, total_changes() AS tc FROM pragma_data_version() d`,
  ).get()) as { dv: number; tc: number } | undefined;
  return `${row?.dv ?? 0}:${row?.tc ?? 0}`;
}

/** The cache entry for this token, or a fresh one. SQLite only. */
async function cacheAt(db: Db): Promise<CountCache> {
  const token = await changeToken(db);
  const cached = changeCache.get(db);
  if (cached && cached.token === token) return cached;
  const fresh: CountCache = { token, reclaimedToNothing: false };
  changeCache.set(db, fresh);
  return fresh;
}

/**
 * The one measurer of a refusal's facts: the limits (fresh, one page read),
 * then on SQLite what can be removed, what is skipped, what waits and how
 * many lines there are (from the cache when nothing changed).
 */
export async function diskBudgetFacts(
  db: Db,
  kind: DiskBudgetKind,
  lineBytes?: number,
  opts: {
    writtenSince?: ReadonlySet<string>;
    budgetBytes?: number;
    stoppedAt?: OversizedStop[];
  } = {},
): Promise<DiskBudgetFacts> {
  const budget = opts.budgetBytes ?? getBoundDiskBudget(db)?.bytes ?? 0;
  const keep = keepPerSessionOf(db);
  const usage = (await diskBudgetUsage(db, budget))!;
  // Lines refused while new knowledge is refused too is the ceiling state.
  const stateKind: DiskBudgetKind = kind === "lines" && !usage.factsAllowed ? "ceiling" : kind;
  const base: DiskBudgetFacts = {
    ...usage,
    kind: stateKind,
    stoppedAt: opts.stoppedAt ?? [],
    lineBytes: stateKind === "oversized" ? (lineBytes ?? null) : null,
    reclaimable: null,
    skipped: null,
    waiting: null,
    totalLines: null,
    keepPerSession: keep,
  };
  // An oversized refusal's sentence uses no row counts: none are measured.
  if (db.dialect !== "sqlite" || stateKind === "oversized") return base;

  const cache = await cacheAt(db);
  if (!cache.reclaimable) {
    // After a clean-up in this pass, only the conversations written since can
    // have lines removable; otherwise every conversation is counted.
    cache.reclaimable = opts.writtenSince
      ? opts.writtenSince.size > 0
        ? await prunableEvents(db, keep, { conversations: opts.writtenSince })
        : { events: 0, bytes: 0 }
      : await prunableEvents(db, keep);
  }
  cache.skipped ??= await skippedLines(db);
  cache.waiting ??= await unexaminedEventCount(db);
  if (cache.totalLines === undefined) {
    const row = (await db.prepare(`SELECT COUNT(*) AS n FROM session_events`).get()) as
      | { n: number | string }
      | undefined;
    cache.totalLines = Number(row?.n ?? 0);
  }
  return {
    ...base,
    reclaimable: cache.reclaimable,
    skipped: cache.skipped,
    waiting: cache.waiting,
    totalLines: cache.totalLines,
  };
}

/**
 * The automatic clean-up when lines are refused (SQLite only): delete the
 * lines already read that no fact cites, in their own transaction. No VACUUM and no
 * checkpoint. Returns how many went; 0 without a query when this unchanged
 * store was already cleaned. Call only outside any transaction.
 *
 * One delete reaches its fixed point: it removes only lines ranked past the
 * newest `keepPerSession` of their conversation, so every line left keeps
 * its place on either side of that line, nothing it removes was waiting or
 * skipped, and the extract mark can only fall. Run again on the same store it
 * removes nothing, so the store is recorded as cleaned whatever it removed.
 */
export async function reclaimForLines(db: Db): Promise<number> {
  const binding = getBoundDiskBudget(db);
  if (!binding || db.dialect !== "sqlite") return 0;
  // Held from the first read to the last: no other caller's write may land
  // between the delete's commit and the change token read after it.
  return holdConnection(db, async () => {
    const before = await cacheAt(db);
    if (before.reclaimedToNothing) return 0;
    const removed = await deleteUnreachable(db, binding.keepPerSession);
    // Read after the commit, not inside the transaction: the keyword index
    // writes its pending segments at commit, which moves total_changes().
    const after = await cacheAt(db);
    after.reclaimedToNothing = true;
    after.reclaimable = { events: 0, bytes: 0 };
    return removed;
  });
}

/** The partition key of a line, in `conversationRef`'s order (what prune ranks by). */
export function conversationKeyOf(line: {
  id: string;
  client_session_id?: string | null;
  mcp_session_id?: string | null;
}): string {
  return line.client_session_id || line.mcp_session_id || line.id;
}
