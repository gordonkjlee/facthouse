/**
 * `facthouse import --from <store>` — merge another Facthouse store into this
 * one. No model calls. The other store is never opened for writing: the merge
 * reads an upgraded copy of it. See src/db/store-merge.ts for what travels.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Db } from "../db/connection.js";
import { closeDatabase, openDatabase, pragmaWrite, snapshotSqliteFile } from "../db/connection.js";
import { applySchema, getSchemaVersion, SCHEMA_VERSION } from "../db/schema.js";
import { readStoreMeta } from "../db/store-guard.js";
import { sqliteMemoryPath } from "../db/store.js";
import { BACKUPS_DIR, backupStore, humanPath } from "../db/store-open.js";
import { acquireLock, releaseLock } from "../db/consolidation-lock.js";
import { parseDiskBudget } from "../db/disk-budget.js";
import { configuredStorageProvider } from "../config.js";
import { semanticIntentOf } from "../embedding/provider.js";
import { storeCommand } from "../identity.js";
import { count } from "./plural.js";
import type { ServerConfig } from "../types/config.js";
import {
  attachSource,
  detachSource,
  formatDomainMap,
  mergeStore,
  MergeStoppedError,
  parseDomainMap,
  readOnlyUri,
  sharedHistory,
  STALE_PAIR_CAP,
  storeDigest,
  suggestDomainMap,
  type MergeOptions,
  type MergeSummary,
} from "../db/store-merge.js";

/** Where the dry run writes its suggested domain map when none is named. */
export const DEFAULT_DOMAIN_MAP_FILE = "facthouse-domain-map.txt";

/** Every string the merge prints. One definition; tests read these. */
export const MERGE_PROMPTS = {
  usage: (cli: string) =>
    `Usage: ${cli} import --from <store> [--dry-run] [--domain-map <file>] [--json] [--data <store>]`,
  flagsNotForStore:
    "--kind and --since are for a client directory; a store is merged whole.",
  same: (dir: string) => `--from and --data are the same store (${humanPath(dir)}). Nothing to merge.`,
  postgres: "Merging is for SQLite stores; this store uses Postgres.",
  listening: (dir: string) =>
    `An app is using ${humanPath(dir)} (its Facthouse server is running). Close the apps that use this store, then run the merge again.`,
  shared: (conversations: number, paths: number) =>
    `${count(conversations, "conversation has", "conversations have")} lines in both stores, and they differ` +
    (paths > 0 ? ` (and ${count(paths, "copied file has", "copied files have")} different copy progress)` : "") +
    ". That cannot be merged line by line; nothing was changed.",
  noSpace: (needed: number, free: number) =>
    `Not enough disk space: the merge needs about ${mb(needed)} free (a copy, a backup and the result); ${mb(free)} is free.`,
  budget: (after: number, budget: number, data: string) =>
    `After the merge this store would be about ${mb(after)}, over its disk budget of ${mb(budget)}. ` +
    `Raise retention.disk_budget, or free space first: ${storeCommand("prune", data)}`,
  tooNew: (from: string, format: number, engine: string | null) =>
    `${humanPath(from)} is store format ${format}, newer than this Facthouse (format ${SCHEMA_VERSION})` +
    (engine ? `; it was upgraded by Facthouse ${engine}` : "") +
    ". Update this facthouse command, then merge. Nothing was changed.",
  tempSpace: (needed: number, free: number, dir: string) =>
    `Not enough disk space in ${humanPath(dir)} for the temporary copies of the other store and of this one (to check what the merge would add): about ${mb(needed)} needed, ${mb(free)} free.`,
  nothingNew: (from: string) => `Nothing new to merge: everything in ${humanPath(from)} is already here.`,
  locked:
    "Another process is consolidating this store. Wait for it to finish, then run the merge again.",
  badMap: (file: string, reason: string) => `Could not read the domain map ${humanPath(file)}: ${reason}`,
  copying: (from: string) => `Reading ${humanPath(from)} through a copy (that store is not changed).`,
  checking: "Checking what is new, on a copy of this store\u2026",
  dryRunHead: (from: string, data: string) =>
    `Dry run: merging ${humanPath(from)} into ${humanPath(data)} would do this (nothing was changed):`,
  doneHead: (from: string, data: string) => `Merged ${humanPath(from)} into ${humanPath(data)}.`,
  mapWritten: (file: string, entries: number) =>
    `Suggested domain map (${count(entries, "rename", "renames")}) written to ${humanPath(file)}. Edit it, then pass it with --domain-map.`,
  mapKept: (file: string) => `${humanPath(file)} already exists; it was used as the domain map and not overwritten.`,
  wouldRefuse: (reason: string) => `The real merge would refuse now: ${reason}`,
  next: (lines: number, data: string) =>
    `${count(lines, "line was", "lines were")} never turned into knowledge in the other store. ` +
    `To do that now (spends model calls): ${storeCommand("consolidate --all", data)}`,
  stoppedBefore: "Stopped before merging anything.",
  finishing: "The merge has started writing and will finish first. Press Ctrl+C again to quit now without finishing.",
  stalePairsListed: (pairs: number) =>
    `${count(pairs, "pair", "pairs")} where one store still holds what the other replaced could not be settled by date. ` +
    `More than ${STALE_PAIR_CAP}, so none were flagged; their fact ids are listed below.`,
} as const;

function mb(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.ceil(bytes / 1024)).toLocaleString("en-GB")} KB`;
  return `${Math.round(bytes / (1024 * 1024)).toLocaleString("en-GB")} MB`;
}

export function formatMergeSummary(s: MergeSummary, opts: { backup: string | null }): string[] {
  const out: string[] = [];
  const facts = [
    `${count(s.facts.added, "added", "added")}`,
    `${s.facts.present.toLocaleString("en-GB")} already here`,
    `${count(s.facts.absorbed, "folded into an identical fact already here", "folded into identical facts already here")}`,
  ];
  if (s.facts.advanced > 0) facts.push(`${s.facts.advanced.toLocaleString("en-GB")} moved on to their later state`);
  if (s.facts.conflicts > 0) facts.push(`${count(s.facts.conflicts, "skipped: same id, different content", "skipped: same id, different content")}`);
  out.push(`  Facts        ${facts.join(", ")}`);
  const stale: string[] = [];
  if (s.stale.superseded > 0) stale.push(`${count(s.stale.superseded, "replaced by the other store's later statement", "replaced by the other store's later statements")}`);
  if (s.stale.flagged > 0) stale.push(`${count(s.stale.flagged, "left for you to settle (open conflict)", "left for you to settle (open conflicts)")}`);
  if (s.stale.listed.length > STALE_PAIR_CAP) stale.push(`${s.stale.listed.length.toLocaleString("en-GB")} listed, not flagged`);
  if (s.stale.rerouted > 0) stale.push(`${s.stale.rerouted.toLocaleString("en-GB")} re-checked against a later replacement`);
  if (s.stale.fromAbsorption > 0) stale.push(`${s.stale.fromAbsorption.toLocaleString("en-GB")} of them between two facts already here`);
  if (stale.length > 0) out.push(`  Out of date  ${stale.join("; ")}`);
  out.push(
    `  Entities     ${s.entities.matched.toLocaleString("en-GB")} matched` +
      (s.entities.respelled > 0 ? ` (${s.entities.respelled.toLocaleString("en-GB")} by a different spelling)` : "") +
      `, ${s.entities.created.toLocaleString("en-GB")} new` +
      (s.entities.conflicts > 0 ? `, ${count(s.entities.conflicts, "skipped: same id, a different entity", "skipped: same id, a different entity")}` : ""),
  );
  if (s.domains.mapped.length > 0) out.push(`  Domains      ${count(s.domains.mapped.length, "renamed by the map", "renamed by the map")}`);
  out.push(
    `  Lines        ${count(s.lines.added, "added", "added")}` +
      (s.lines.present > 0 ? `, ${s.lines.present.toLocaleString("en-GB")} already here` : "") +
      (s.lines.unextracted > 0 ? ` (${s.lines.unextracted.toLocaleString("en-GB")} not yet turned into knowledge)` : ""),
  );
  out.push(
    `  History      ${count(s.consolidations, "conversation summary", "conversation summaries")}, ` +
      `${count(s.spendRows, "spend record", "spend records")}, ${count(s.checks, "check", "checks")}, ` +
      `${count(s.relations, "decision", "decisions")}`,
  );
  if (s.embeddings.copied > 0 || s.embeddings.toEmbed > 0) {
    out.push(`  Vectors      ${s.embeddings.copied.toLocaleString("en-GB")} copied, ${s.embeddings.toEmbed.toLocaleString("en-GB")} to embed`);
  }
  if (opts.backup) out.push(`  Backup       ${humanPath(opts.backup)}`);
  return out;
}

export interface MergeIo {
  out: { write(chunk: string): void };
  err: { write(chunk: string): void };
}

export interface RunMergeOpts {
  from: string;
  dataDir: string;
  dryRun: boolean;
  domainMapPath?: string;
  json: boolean;
  io: MergeIo;
  config: ServerConfig;
  /** Open and prepare (upgrade, with backup) the target for writing. */
  openTarget: (dataDir: string) => Promise<Db>;
  isListening: (dataDir: string) => Promise<boolean>;
  cwd?: string;
  tmpRoot?: string;
  freeBytes?: (dir: string) => number;
  chunkMs?: number;
  now?: () => Date;
  afterChunk?: (n: number) => void | Promise<void>;
  /** Tests: called when the pass on a copy has ended (a Ctrl+C handled at its last yield). */
  afterPass?: () => void | Promise<void>;
  /**
   * Ctrl+C. Before the merge writes to this store it stops (exit 130, nothing
   * merged); once it is writing, it says it will finish first and finishes.
   */
  signal?: AbortSignal;
}

/** Exit code for a merge stopped before it wrote (128 + SIGINT, as a shell reports Ctrl+C). */
const STOPPED_EXIT = 130;

function line(stream: { write(chunk: string): void }, text: string): void {
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

function sameStore(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const x = real(a).replace(/[\\/]+$/, "");
  const y = real(b).replace(/[\\/]+$/, "");
  return process.platform === "win32" || process.platform === "darwin" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function fileSize(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

function defaultFreeBytes(dir: string): number {
  try {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** The source was written by a newer Facthouse: this one cannot read it faithfully. */
export class SourceTooNewError extends Error {
  constructor(
    readonly format: number,
    readonly engine: string | null,
  ) {
    super(`source store format ${format} is newer than ${SCHEMA_VERSION}`);
  }
}

/** Copy the source read-only and upgrade the copy. Returns its path. */
export async function prepareSourceCopy(sourceDir: string, workDir: string): Promise<string> {
  const copy = path.join(workDir, "source.db");
  snapshotSqliteFile(sqliteMemoryPath(sourceDir), copy);
  const db = openDatabase(copy);
  try {
    const format = await getSchemaVersion(db);
    if (format > SCHEMA_VERSION) {
      const meta = await readStoreMeta(db);
      throw new SourceTooNewError(format, meta.upgradedBy.at(-1)?.engine ?? null);
    }
    if (format < SCHEMA_VERSION) await applySchema(db);
    // Attached read-only next: a rollback journal needs no -shm beside it.
    await pragmaWrite(db, "journal_mode = DELETE");
  } finally {
    await closeDatabase(db);
  }
  return copy;
}

/** Exit code: 0 done, 1 refused. */
export async function runMerge(o: RunMergeOpts): Promise<number> {
  const { io } = o;
  const refuse = (msg: string) => {
    line(io.err, msg);
    return 1;
  };
  if (sameStore(o.from, o.dataDir)) return refuse(MERGE_PROMPTS.same(o.dataDir));
  if (configuredStorageProvider(o.config) !== "sqlite") return refuse(MERGE_PROMPTS.postgres);
  const listening = await o.isListening(o.dataDir);
  if (listening && !o.dryRun) return refuse(MERGE_PROMPTS.listening(o.dataDir));

  const cwd = o.cwd ?? process.cwd();
  let domainMap: Map<string, string> | undefined;
  let mapFileToWrite: string | null = null;
  const mapPath = o.domainMapPath ? path.resolve(cwd, o.domainMapPath) : null;
  if (mapPath && existsSync(mapPath)) {
    try {
      domainMap = parseDomainMap(readFileSync(mapPath, "utf8"));
    } catch (err) {
      return refuse(MERGE_PROMPTS.badMap(mapPath, err instanceof Error ? err.message : String(err)));
    }
  } else if (mapPath && !o.dryRun) {
    return refuse(MERGE_PROMPTS.badMap(mapPath, "no such file"));
  } else if (o.dryRun) {
    mapFileToWrite = mapPath ?? path.join(cwd, DEFAULT_DOMAIN_MAP_FILE);
    if (existsSync(mapFileToWrite)) {
      try {
        domainMap = parseDomainMap(readFileSync(mapFileToWrite, "utf8"));
      } catch (err) {
        return refuse(MERGE_PROMPTS.badMap(mapFileToWrite, err instanceof Error ? err.message : String(err)));
      }
      if (!o.json) line(io.out, MERGE_PROMPTS.mapKept(mapFileToWrite));
      mapFileToWrite = null;
    }
  }

  const tmpRoot = o.tmpRoot ?? os.tmpdir();
  mkdirSync(tmpRoot, { recursive: true });
  const work = mkdtempSync(path.join(tmpRoot, "facthouse-merge-"));
  const bitemporal = o.config.temporal?.mode === "bitemporal";
  const intent = semanticIntentOf(o.config.embedding);
  const embedding = intent ? { model: intent.model, ...(intent.dimensions != null ? { dimensions: intent.dimensions } : {}) } : null;
  try {
    const targetFile = sqliteMemoryPath(o.dataDir);
    // Both copies live in the temp folder: the other store's, and this one's,
    // on which the merge is tried first to see whether it would add anything.
    const tmpNeeded = fileSize(sqliteMemoryPath(o.from)) * 2 + fileSize(targetFile);
    const tmpFree = (o.freeBytes ?? defaultFreeBytes)(tmpRoot);
    if (tmpFree < tmpNeeded) return refuse(MERGE_PROMPTS.tempSpace(tmpNeeded, tmpFree, tmpRoot));
    if (!o.json) line(io.out, MERGE_PROMPTS.copying(o.from));
    let sourceCopy: string;
    try {
      sourceCopy = await prepareSourceCopy(o.from, work);
    } catch (err) {
      if (err instanceof SourceTooNewError) return refuse(MERGE_PROMPTS.tooNew(o.from, err.format, err.engine));
      throw err;
    }
    const free = (o.freeBytes ?? defaultFreeBytes)(o.dataDir);
    const needed = fileSize(targetFile) * 2 + fileSize(sourceCopy);
    const budget = parseDiskBudget(o.config.retention?.disk_budget);
    const after = fileSize(targetFile) + fileSize(sourceCopy);
    const mergeOpts = { sourcePath: o.from, domainMap, bitemporal, embedding, chunkMs: o.chunkMs, now: o.now };

    // The pass on a copy stops at its next write chunk when asked; it has
    // written only its own snapshot in the work folder. A stop asked after
    // its last chunk (handled at its final yield) is seen as it returns: null
    // here stops the dry run before its report, a run with nothing new before
    // its report, and the real run before it opens this store (which may
    // upgrade it and take a backup). Nothing awaits between this and those.
    const stoppedBefore = () => {
      line(io.err, MERGE_PROMPTS.stoppedBefore);
      return STOPPED_EXIT;
    };
    const tryPlan = async (suggestMap: boolean): Promise<MergePlan | null> => {
      let plan: MergePlan;
      try {
        plan = await planMerge(targetFile, sourceCopy, work, { ...mergeOpts, suggestMap, signal: o.signal });
      } catch (err) {
        if (err instanceof MergeStoppedError) return null;
        throw err;
      }
      await o.afterPass?.();
      return o.signal?.aborted ? null : plan;
    };

    if (o.dryRun) {
      if (!o.json) line(io.out, MERGE_PROMPTS.checking);
      const plan = await tryPlan(mapFileToWrite !== null);
      if (!plan) return stoppedBefore();
      const notes: string[] = [];
      if (listening) notes.push(MERGE_PROMPTS.listening(o.dataDir));
      if (plan.shared.conversations.length > 0 || plan.shared.paths.length > 0) {
        notes.push(MERGE_PROMPTS.shared(plan.shared.conversations.length, plan.shared.paths.length));
      }
      if (free < needed) notes.push(MERGE_PROMPTS.noSpace(needed, free));
      if (budget && after > budget) notes.push(MERGE_PROMPTS.budget(after, budget, o.dataDir));
      if (mapFileToWrite) writeFileSync(mapFileToWrite, formatDomainMap(plan.suggested));
      if (o.json) {
        line(
          io.out,
          JSON.stringify(
            { dry_run: true, changes: plan.changes, refusals: notes, summary: plan.summary, suggested_map: mapFileToWrite },
            null,
            2,
          ),
        );
      } else {
        line(io.out, MERGE_PROMPTS.dryRunHead(o.from, o.dataDir));
        if (!plan.changes) line(io.out, MERGE_PROMPTS.nothingNew(o.from));
        for (const l of formatMergeSummary(plan.summary, { backup: null })) line(io.out, l);
        listPairs(io, plan.summary);
        for (const note of notes) line(io.out, MERGE_PROMPTS.wouldRefuse(note));
        if (mapFileToWrite) line(io.out, MERGE_PROMPTS.mapWritten(mapFileToWrite, plan.suggested.length));
      }
      return 0;
    }

    if (free < needed) return refuse(MERGE_PROMPTS.noSpace(needed, free));
    if (budget && after > budget) return refuse(MERGE_PROMPTS.budget(after, budget, o.dataDir));

    // Shared history is checked on the target read-only, before it is opened
    // for writing (which may upgrade it): a refusal never follows a change.
    let checkedEarly = false;
    {
      const probe = openDatabase(":memory:");
      try {
        await probe.prepare(`ATTACH DATABASE ? AS tgt`).run(readOnlyUri(targetFile));
        await attachSource(probe, sourceCopy);
        const shared = await sharedHistory(probe, "tgt");
        checkedEarly = true;
        if (shared.conversations.length > 0 || shared.paths.length > 0) {
          return refuse(MERGE_PROMPTS.shared(shared.conversations.length, shared.paths.length));
        }
      } catch {
        // A target too old for this query: checked again on the upgraded copy below.
      } finally {
        await closeDatabase(probe);
      }
    }

    // Try the merge on a copy of this store first. Only a merge that changes
    // something opens the store for writing (upgrade, lease, backup): a re-run
    // with nothing new must not take a backup and rotate an older one out.
    if (!o.json) line(io.out, MERGE_PROMPTS.checking);
    const plan = await tryPlan(false);
    if (!plan) return stoppedBefore();
    if (plan.shared.conversations.length > 0 || plan.shared.paths.length > 0) {
      return refuse(MERGE_PROMPTS.shared(plan.shared.conversations.length, plan.shared.paths.length));
    }
    if (!plan.changes) {
      if (o.json) {
        line(io.out, JSON.stringify({ dry_run: false, changes: false, summary: plan.summary, backup: null }, null, 2));
      } else {
        line(io.out, MERGE_PROMPTS.nothingNew(o.from));
        for (const l of formatMergeSummary(plan.summary, { backup: null })) line(io.out, l);
        listPairs(io, plan.summary);
        if (plan.summary.lines.unextracted > 0) line(io.out, MERGE_PROMPTS.next(plan.summary.lines.unextracted, o.dataDir));
      }
      return 0;
    }

    const db = await o.openTarget(o.dataDir);
    const holder = `merge-${process.pid}-${randomUUID()}`;
    let locked = false;
    const finishing = () => line(io.err, MERGE_PROMPTS.finishing);
    try {
      if (!checkedEarly) {
        await attachSource(db, sourceCopy);
        const shared = await sharedHistory(db);
        await detachSource(db);
        if (shared.conversations.length > 0 || shared.paths.length > 0) {
          return refuse(MERGE_PROMPTS.shared(shared.conversations.length, shared.paths.length));
        }
      }
      locked = await acquireLock(db, holder);
      if (!locked) return refuse(MERGE_PROMPTS.locked);
      // A server that started after the first check would now be blocked from
      // consolidating by the lease, but would still write lines: refuse.
      if (await o.isListening(o.dataDir)) return refuse(MERGE_PROMPTS.listening(o.dataDir));
      // The last point where a stop leaves nothing merged: the backup is next
      // (and prunes older ones), then the writes.
      if (o.signal?.aborted) return stoppedBefore();
      // From here the merge finishes: a stop part-way would leave facts scored
      // on part of the other store's evidence. Say so when Ctrl+C comes.
      o.signal?.addEventListener("abort", finishing, { once: true });
      const backup = await backupStore(db, path.join(o.dataDir, BACKUPS_DIR), await getSchemaVersion(db));
      await attachSource(db, sourceCopy);
      // No signal: the real write never stops part-way.
      const summary = await mergeStore(db, { ...mergeOpts, lockHolder: holder, afterChunk: o.afterChunk });
      await detachSource(db);
      if (o.json) {
        line(io.out, JSON.stringify({ dry_run: false, changes: true, summary, backup }, null, 2));
      } else {
        line(io.out, MERGE_PROMPTS.doneHead(o.from, o.dataDir));
        for (const l of formatMergeSummary(summary, { backup })) line(io.out, l);
        listPairs(io, summary);
        if (summary.lines.unextracted > 0) line(io.out, MERGE_PROMPTS.next(summary.lines.unextracted, o.dataDir));
      }
      return 0;
    } finally {
      o.signal?.removeEventListener("abort", finishing);
      await detachSource(db);
      if (locked) await releaseLock(db, holder);
      await closeDatabase(db);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

interface MergePlan {
  summary: MergeSummary;
  /** Whether the merge changed any row of the copy: the one "is there anything new" verdict. */
  changes: boolean;
  shared: { conversations: string[]; paths: string[] };
  suggested: Array<{ from: string; to: string; facts: number }>;
}

/**
 * The merge, tried on a copy of the target in the work folder (upgraded if
 * older): the dry run's whole answer, and the real run's pre-pass. The target
 * itself is only read. `changes` compares a digest of every row of the copy
 * before and after, so a write the summary does not count still counts.
 */
async function planMerge(
  targetFile: string,
  sourceCopy: string,
  work: string,
  opts: Omit<MergeOptions, "lockHolder" | "afterChunk"> & { suggestMap?: boolean },
): Promise<MergePlan> {
  const { suggestMap, ...mergeOpts } = opts;
  const snap = path.join(work, "target.db");
  snapshotSqliteFile(targetFile, snap);
  const db = openDatabase(snap);
  try {
    if ((await getSchemaVersion(db)) < SCHEMA_VERSION) await applySchema(db);
    const before = storeDigest(snap);
    await attachSource(db, sourceCopy);
    const shared = await sharedHistory(db);
    const suggested = suggestMap ? await suggestDomainMap(db) : [];
    const summary = await mergeStore(db, { ...mergeOpts, lockHolder: null });
    await detachSource(db);
    const after = storeDigest(snap);
    return { summary, changes: before !== after, shared, suggested };
  } finally {
    await closeDatabase(db);
  }
}

function listPairs(io: MergeIo, s: MergeSummary): void {
  if (s.stale.listed.length <= STALE_PAIR_CAP) return;
  line(io.out, MERGE_PROMPTS.stalePairsListed(s.stale.listed.length));
  for (const p of s.stale.listed) line(io.out, `    ${p.current}  ~  ${p.head}`);
}
