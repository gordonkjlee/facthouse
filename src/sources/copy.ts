/**
 * Copy named capture sources into session_events — the copy step.
 *
 * This is the single entry for client-agnostic capture. `facthouse consolidate`
 * runs it as its first step; the MCP server calls the same function at
 * session start and, on a named-source store, again at the start of a
 * tool or resource read when the files have grown. Empty `sources` is a
 * successful no-op — copy is off, and the heartbeat never walks a client
 * home.
 */

import type { CaptureSourceKind } from "../types/config.js";
import type { Db } from "../db/connection.js";
import {
  DiskBudgetError,
  diskBudgetStateKey,
  getBoundDiskBudget,
  linesAllowed,
  reclaimForLines,
  type OversizedStop,
} from "../db/disk-budget.js";
import { storeHasNamedSources } from "../tools/capture-fact-description.js";
import { statSync } from "node:fs";
import path from "node:path";
import {
  discoverClaudeCodeFiles,
  copyClaudeCodeFile,
  loadClaudeCodePassState,
  type ClaudeCodePassState,
  type GroupListingCache,
} from "./claude-code.js";
import { discoverCursorFiles, copyCursorFile } from "./cursor.js";
import { discoverGrokFiles, copyGrokFile } from "./grok.js";
import type { JsonlFileCopy } from "./jsonl-copy.js";
import { resolveSources, type ResolvedCaptureSource } from "./resolve.js";

export interface CopyResult {
  /** How many configured sources were resolved and walked. */
  sources: number;
  /** Transcript files discovered across those sources. */
  files: number;
  /** New session_events inserted this run. */
  events_inserted: number;
  /** Complete lines that could not be mapped honestly (system/meta/empty). */
  events_skipped: number;
  /**
   * Transcript files newly found to be automated runs (`claude -p`, Agent
   * SDK) this pass and skipped. Earlier skips are not counted again.
   */
  runs_skipped_automated: number;
}

/**
 * What a long-lived process (the MCP server) keeps between copy passes so a
 * whole Claude home is not re-read on every call: each project folder's file
 * list while the folder is unchanged, and each file's size and modification
 * time when it was last handled. A file whose size and time are unchanged
 * has nothing new to copy and is passed over without being opened. Only
 * filled after a file was handled without an error.
 */
export interface CopyPassCache {
  groups: GroupListingCache;
  files: Map<string, string>;
  /** Passes since the folder listings were last dropped. */
  passes: number;
  /** When the folder listings were last dropped (ms). */
  relistedAt: number;
  /** The cache's clock; tests pass a fake one. */
  now: () => number;
  /**
   * Files stopped at a line too big for the store, by path: the stamp they
   * were stopped under and where. A pass that skips such a file unread still
   * reports its stop, so it is never left untold.
   */
  oversized: Map<string, { stamp: string; stop: OversizedStop }>;
}

/**
 * Folder listings are trusted on the folder's modification time, which some
 * file systems (FAT/exFAT, some network and FUSE mounts) keep coarsely or not
 * at all. So they are all dropped and re-read every RELIST_EVERY_PASSES passes
 * or RELIST_EVERY_MS, whichever comes first: a file a stale listing hid is
 * found within minutes, never lost. File stamps (size and modification time)
 * miss only a file replaced by one of the same size in the same instant.
 */
export const RELIST_EVERY_PASSES = 50;
export const RELIST_EVERY_MS = 5 * 60 * 1000;

export function createCopyPassCache(now: () => number = Date.now): CopyPassCache {
  return { groups: new Map(), files: new Map(), passes: 0, relistedAt: now(), now, oversized: new Map() };
}

export interface PassContext {
  cache?: CopyPassCache;
  claudeCode?: ClaudeCodePassState;
}

interface SourceAdapter {
  discover: (source: ResolvedCaptureSource, ctx: PassContext) => string[];
  copy: (
    db: Db,
    filePath: string,
    source: ResolvedCaptureSource,
    ctx: PassContext,
  ) => Promise<
    JsonlFileCopy & {
      skippedAutomated?: boolean;
      skippedAutomatedBefore?: boolean;
      retry?: boolean;
    }
  >;
}

const adapters: Record<CaptureSourceKind, SourceAdapter> = {
  "claude-code": {
    discover: (source, ctx) => discoverClaudeCodeFiles(source, ctx.cache?.groups),
    copy: (db, filePath, source, ctx) =>
      copyClaudeCodeFile(db, filePath, source, { pass: ctx.claudeCode }),
  },
  cursor: {
    discover: discoverCursorFiles,
    copy: copyCursorFile,
  },
  grok: {
    discover: discoverGrokFiles,
    copy: copyGrokFile,
  },
};

/** In-process throttle for MCP-call tails. Not a product timer. */
export const COPY_HEARTBEAT_DEBOUNCE_MS = 2000;

const EMPTY_COPY: CopyResult = {
  sources: 0,
  files: 0,
  events_inserted: 0,
  events_skipped: 0,
  runs_skipped_automated: 0,
};

export interface CopyHeartbeat {
  /** Copy new JSONL lines if files grew. Never extracts. */
  /**
   * Copy new JSONL lines if files grew. Never extracts. `force` skips the
   * debounce (still coalesces an in-flight walk): the copy step of a
   * consolidate must see the newest lines, not the last call's snapshot.
   */
  copyIfGrown(opts?: { force?: boolean }): Promise<CopyResult>;
}

export interface CopyHeartbeatOpts {
  db: Db;
  sources: unknown;
  debounceMs?: number;
  now?: () => number;
  /** Override for tests. Production uses `copySources`. */
  copy?: (db: Db, sources: unknown, cache?: CopyPassCache) => Promise<CopyResult>;
  onCopied?: (result: CopyResult) => void;
  onError?: (err: Error) => void;
}

/**
 * In-process JSONL tail for a live MCP server. Empty `sources` never
 * discovers files (so a record store does not open `~/.claude`). A burst
 * of tool calls in one turn shares one walk.
 */
export function createCopyHeartbeat(opts: CopyHeartbeatOpts): CopyHeartbeat {
  const debounceMs = opts.debounceMs ?? COPY_HEARTBEAT_DEBOUNCE_MS;
  const now = opts.now ?? Date.now;
  const copy = opts.copy ?? copySources;
  // Lives as long as the server: an unchanged home is not re-read each call.
  const cache = createCopyPassCache();
  let lastWalkAt: number | null = null;
  // One walk at a time; every caller that shares it sees the same outcome.
  let inFlight: Promise<{ result: CopyResult; refusal: DiskBudgetError | null }> | null = null;
  // The last disk-budget refusal said, by state.
  let lastRefusalKey: string | null = null;

  return {
    async copyIfGrown(call: { force?: boolean } = {}): Promise<CopyResult> {
      if (!storeHasNamedSources(opts.sources)) {
        return { ...EMPTY_COPY };
      }
      if (!inFlight) {
        const t = now();
        if (!call.force && lastWalkAt !== null && t - lastWalkAt < debounceMs) {
          return { ...EMPTY_COPY };
        }
        inFlight = (async () => {
          try {
            const result = await copy(opts.db, opts.sources, cache);
            lastRefusalKey = null;
            if (result.events_inserted > 0) opts.onCopied?.(result);
            return { result, refusal: null };
          } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            if (error instanceof DiskBudgetError) {
              // Said once per state: a store that stays at its limit is walked
              // on every tool call, and the same sentence each time is noise.
              const key = error.facts ? diskBudgetStateKey(error.facts) : error.message;
              if (key !== lastRefusalKey) opts.onError?.(error);
              lastRefusalKey = key;
            } else {
              opts.onError?.(error);
            }
            if (error instanceof DiskBudgetError) {
              // What the walk did copy before the limit stopped it.
              const partial = error.partial;
              const result: CopyResult = partial
                ? {
                    sources: partial.sources,
                    files: partial.files,
                    events_inserted: partial.events_inserted,
                    events_skipped: partial.events_skipped,
                    runs_skipped_automated: partial.runs_skipped_automated ?? 0,
                  }
                : { ...EMPTY_COPY };
              return { result, refusal: error };
            }
            return { result: { ...EMPTY_COPY }, refusal: null };
          } finally {
            // Stamp after the walk so a slow copy does not expire the
            // debounce before it has finished.
            lastWalkAt = now();
            inFlight = null;
          }
        })();
      }
      const outcome = await inFlight;
      // The consolidate step (the only forced caller) is handed the limit's
      // refusal, with what was copied; a tool call or resource read never throws.
      if (call.force && outcome.refusal) throw outcome.refusal;
      return { ...outcome.result };
    },
  };
}

/**
 * Resolve `config.sources` and copy every new transcript line.
 *
 * Throws on an unknown kind or a malformed source — a typo must not look
 * like "nothing to copy". An empty list returns zeros and inserts nothing.
 */
export async function copySources(
  db: Db,
  sources: unknown,
  cache?: CopyPassCache,
): Promise<CopyResult> {
  const resolved = resolveSources(sources);
  if (cache) {
    cache.passes += 1;
    const now = cache.now();
    if (cache.passes >= RELIST_EVERY_PASSES || now - cache.relistedAt >= RELIST_EVERY_MS) {
      cache.groups.clear();
      cache.passes = 0;
      cache.relistedAt = now;
    }
  }
  const walk = await copyResolvedSources(db, resolved, { cache });
  return {
    sources: walk.sources,
    files: walk.files,
    events_inserted: walk.events_inserted,
    events_skipped: walk.events_skipped,
    runs_skipped_automated: walk.runs_skipped_automated,
  };
}

/** The transcript files a source's own adapter would copy. Reads no file. */
export function discoverSourceFiles(
  source: ResolvedCaptureSource,
  ctx: PassContext = {},
): string[] {
  return adapters[source.kind].discover(source, ctx);
}

export interface CopyWalkOptions {
  /**
   * The MCP server's between-pass cache (`copySources` only). A one-off
   * import never passes one: it reads its directory once, and its files must
   * not be remembered as handled for the server's own sources.
   */
  cache?: CopyPassCache;
  /** Keep only these files (an import's history window). */
  fileFilter?: (filePath: string) => boolean;
  /** After each file: files done, files to copy, that file's new lines. */
  onFile?: (done: number, total: number, inserted: number) => void;
  /**
   * Checked between files, after yielding to the event loop so a Ctrl+C
   * handler can run (copy itself is synchronous I/O). Each file is its own
   * transaction, so a stop keeps whole files.
   */
  stopped?: () => boolean;
}

export interface CopyWalkResult extends CopyResult {
  /** Files handled before a stop (all of them when not stopped). */
  files_done: number;
  /** Files handled that gave no new line and were not skipped as automated. */
  files_unchanged: number;
  /**
   * Automated runs among the files handled, skipped now or on an earlier pass.
   * (`runs_skipped_automated` counts only the new ones, as stats does.)
   */
  automated_runs: number;
  /** Files that could not be read this pass (locked, gone mid-run); tried again next time. */
  files_unread: number;
  stopped: boolean;
}

/**
 * The one copy walk: discover each source's files with its own adapter, then
 * copy them one at a time. `copySources` (config sources) and `facthouse
 * import` (a directory read once, never saved) both run it, so a conversation
 * reached through both is keyed, deduplicated and skipped (automated runs)
 * the same way.
 */
export async function copyResolvedSources(
  db: Db,
  resolved: readonly ResolvedCaptureSource[],
  opts: CopyWalkOptions = {},
): Promise<CopyWalkResult> {
  const { cache } = opts;
  const ctx: PassContext = { cache };
  if (resolved.some((s) => s.kind === "claude-code")) {
    ctx.claudeCode = await loadClaudeCodePassState(db);
  }
  const result: CopyWalkResult = {
    sources: resolved.length,
    files: 0,
    events_inserted: 0,
    events_skipped: 0,
    runs_skipped_automated: 0,
    files_done: 0,
    files_unchanged: 0,
    automated_runs: 0,
    files_unread: 0,
    stopped: false,
  };

  const work: Array<{ adapter: SourceAdapter; source: ResolvedCaptureSource; file: string }> =
    [];
  for (const source of resolved) {
    const adapter = adapters[source.kind];
    for (const file of adapter.discover(source, ctx)) {
      if (opts.fileFilter && !opts.fileFilter(file)) continue;
      work.push({ adapter, source, file });
    }
  }
  result.files = work.length;

  // The disk budget: lines refused store-wide stop the pass before the next
  // file is opened (after one clean-up per pass); a line too big for the store
  // stops only its own file.
  const budget = getBoundDiskBudget(db);
  let cleaned = false;
  const writtenSince = new Set<string>();
  let linesRefused = false;
  // Every conversation this pass found (or the server's cache remembers)
  // stopped at a line too big for the store, by file.
  const stops = new Map<string, OversizedStop>();
  /** The automatic clean-up, at most once per pass. Returns how many lines it removed. */
  const cleanUp = async (): Promise<number> => {
    cleaned = true;
    return reclaimForLines(db);
  };

  for (const { adapter, source, file } of work) {
    if (opts.stopped) {
      // Copy is synchronous I/O; without a turn of the event loop a Ctrl+C
      // handler never runs and the walk cannot be stopped.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (opts.stopped()) {
        result.stopped = true;
        break;
      }
    }
    const stamp = cache ? fileStamp(file) : null;
    const remembered = stamp !== null ? cache!.files.get(file) : undefined;
    if (
      stamp !== null &&
      (remembered === stamp || (budget && remembered === oversizedStamp(stamp, budget.bytes)))
    ) {
      result.files_done += 1;
      result.files_unchanged += 1;
      opts.onFile?.(result.files_done, work.length, 0);
      continue;
    }
    // Checked before the file is opened: a store whose lines are refused reads nothing.
    if (budget && !(await linesAllowed(db))) {
      if (!cleaned) await cleanUp();
      if (!(await linesAllowed(db))) {
        linesRefused = true;
        break;
      }
    }
    let fileResult = await copyOne(adapter, db, file, source, ctx);
    tally(result, fileResult, cleaned ? writtenSince : null);
    let fileInserted = fileResult.inserted;
    if (fileResult.refused?.kind === "lines" && !cleaned) {
      // Retry the file once from its new watermark if the clean-up made room.
      const removed = await cleanUp();
      if (removed > 0 && (await linesAllowed(db))) {
        fileResult = await copyOne(adapter, db, file, source, ctx);
        tally(result, fileResult, writtenSince);
        fileInserted += fileResult.inserted;
      }
    }
    if (fileResult.skippedAutomated || fileResult.skippedAutomatedBefore) {
      result.automated_runs += 1;
    } else if (fileResult.retry) {
      // Could not be read this pass: not "nothing new".
      result.files_unread += 1;
    } else if (fileInserted === 0 && !fileResult.refused) {
      result.files_unchanged += 1;
    }
    // A file that could not be read, or stopped because lines are refused, is
    // asked about again. One stopped at a line too big for the store waits
    // until the limit changes.
    const over = fileResult.refused?.kind === "oversized" ? fileResult.refused : null;
    const stop: OversizedStop | null = over
      ? { conversation: over.conversation ?? path.basename(file), line: over.line ?? 0, lineBytes: over.lineBytes }
      : null;
    if (stamp !== null && !fileResult.retry) {
      if (!fileResult.refused) {
        cache!.files.set(file, stamp);
        cache!.oversized.delete(file);
      } else if (stop) {
        cache!.files.set(file, oversizedStamp(stamp, budget!.bytes));
        cache!.oversized.set(file, { stamp: oversizedStamp(stamp, budget!.bytes), stop });
      }
    }
    result.files_done += 1;
    opts.onFile?.(result.files_done, work.length, fileInserted);
    if (stop) stops.set(file, stop);
    else if (fileResult.refused?.kind === "lines") {
      linesRefused = true;
      break;
    }
  }

  // Stops the server's cache remembers for files this pass did not read
  // (passed over as unchanged, or not reached after lines were refused).
  if (cache && budget) {
    for (const { file } of work) {
      const remembered = cache.oversized.get(file);
      const stamp = remembered ? fileStamp(file) : null;
      if (remembered && stamp !== null && remembered.stamp === oversizedStamp(stamp, budget.bytes) && !stops.has(file)) {
        stops.set(file, remembered.stop);
      }
    }
  }

  if (linesRefused || stops.size > 0) {
    // A lines refusal of the same pass carries every stop with it.
    const stoppedAt = [...stops.values()];
    const refused = new DiskBudgetError(linesRefused ? "lines" : "oversized", {
      dialect: db.dialect,
      budgetBytes: budget!.bytes,
      lineBytes: stoppedAt.reduce((n, s) => Math.max(n, s.lineBytes), 0) || undefined,
      stoppedAt,
    });
    refused.partial = result;
    throw await refused.settle(db, cleaned ? { writtenSince } : {});
  }
  return result;
}

type FileCopy = Awaited<ReturnType<SourceAdapter["copy"]>>;

async function copyOne(
  adapter: SourceAdapter,
  db: Db,
  file: string,
  source: ResolvedCaptureSource,
  ctx: PassContext,
): Promise<FileCopy> {
  try {
    return await adapter.copy(db, file, source, ctx);
  } catch (err) {
    // Gone between listing and reading (a client rotated or deleted it):
    // unread this pass, tried again on the next. Anything else is an error.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return { path: file, inserted: 0, skipped: 0, duplicates: 0, retry: true };
  }
}

/** Add one file's counts to the walk; after a clean-up, note the conversations it wrote. */
function tally(result: CopyWalkResult, file: FileCopy, writtenSince: Set<string> | null): void {
  result.events_inserted += file.inserted;
  result.events_skipped += file.skipped;
  if (file.skippedAutomated) result.runs_skipped_automated += 1;
  if (writtenSince) for (const key of file.conversations ?? []) writtenSince.add(key);
}

/** A file stopped at a line too big for this budget: unchanged while the file and the budget are. */
function oversizedStamp(stamp: string, budgetBytes: number): string {
  return `${stamp}:oversized:${budgetBytes}`;
}

/** Size and modification time, or null when the file cannot be read. */
function fileStamp(file: string): string | null {
  try {
    const st = statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}
