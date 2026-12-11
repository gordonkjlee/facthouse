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
import { storeHasNamedSources } from "../tools/capture-fact-description.js";
import { statSync } from "node:fs";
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
  return { groups: new Map(), files: new Map(), passes: 0, relistedAt: now(), now };
}

interface PassContext {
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
  ) => Promise<JsonlFileCopy & { skippedAutomated?: boolean; retry?: boolean }>;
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
  let inFlight: Promise<CopyResult> | null = null;

  return {
    async copyIfGrown(call: { force?: boolean } = {}): Promise<CopyResult> {
      if (!storeHasNamedSources(opts.sources)) {
        return { ...EMPTY_COPY };
      }
      if (inFlight) return inFlight;
      const t = now();
      if (!call.force && lastWalkAt !== null && t - lastWalkAt < debounceMs) {
        return { ...EMPTY_COPY };
      }
      inFlight = (async () => {
        try {
          const result = await copy(opts.db, opts.sources, cache);
          if (result.events_inserted > 0) opts.onCopied?.(result);
          return result;
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          opts.onError?.(error);
          return { ...EMPTY_COPY };
        } finally {
          // Stamp after the walk so a slow copy does not expire the
          // debounce before it has finished.
          lastWalkAt = now();
          inFlight = null;
        }
      })();
      return inFlight;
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
  const ctx: PassContext = { cache };
  if (resolved.some((s) => s.kind === "claude-code")) {
    ctx.claudeCode = await loadClaudeCodePassState(db);
  }
  const result: CopyResult = {
    sources: resolved.length,
    files: 0,
    events_inserted: 0,
    events_skipped: 0,
    runs_skipped_automated: 0,
  };

  for (const source of resolved) {
    const adapter = adapters[source.kind];
    const files = adapter.discover(source, ctx);
    result.files += files.length;
    for (const file of files) {
      const stamp = cache ? fileStamp(file) : null;
      if (stamp !== null && cache!.files.get(file) === stamp) continue;
      const fileResult = await adapter.copy(db, file, source, ctx);
      result.events_inserted += fileResult.inserted;
      result.events_skipped += fileResult.skipped;
      if (fileResult.skippedAutomated) result.runs_skipped_automated += 1;
      // A file that could not be read is asked about again, not remembered.
      if (stamp !== null && !fileResult.retry) cache!.files.set(file, stamp);
    }
  }

  return result;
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
