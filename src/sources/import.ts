/**
 * A one-off import: copy a client directory's conversations into D once.
 *
 * Nothing is saved in config.json, so the directory is never walked again
 * unless it is also a source. Lines go through the same copy walk as a
 * source (`copyResolvedSources`), so progress is keyed by conversation and a
 * conversation reached through a source and an import is inserted once.
 * Never calls a model.
 */

import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { Db } from "../db/connection.js";
import { sqliteMemoryPath } from "../db/store.js";
import { CAPTURE_SOURCE_KINDS, type CaptureSourceKind } from "../types/config.js";
import {
  copyResolvedSources,
  discoverSourceFiles,
  type CopyWalkResult,
} from "./copy.js";
import type { ResolvedCaptureSource } from "./resolve.js";

/** What `--from` points at, before anything is copied. */
export type ImportTarget =
  | { kind: "ok"; source: ResolvedCaptureSource; files: number }
  | { kind: "missing" }
  | { kind: "store" }
  /** `--from` is the `--data` directory itself. */
  | { kind: "same" }
  /**
   * Nothing to copy. `wanted` is the `--kind` asked for; `others` the clients
   * detection does find there (so the message can say which).
   */
  | {
      kind: "empty";
      projectFolderParent: string | null;
      wanted?: CaptureSourceKind;
      others?: CaptureSourceKind[];
    }
  | { kind: "ambiguous"; kinds: CaptureSourceKind[] };

export interface ImportTargetOptions {
  /** Absolute directory to import. */
  dir: string;
  /** Absolute store directory (`--data`); importing a store into itself is refused. */
  dataDir: string;
  /** `--kind`; skips detection. */
  kind?: CaptureSourceKind;
  exists?: (p: string) => boolean;
  isDirectory?: (p: string) => boolean;
  discover?: (source: ResolvedCaptureSource) => string[];
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" || process.platform === "darwin"
    ? norm(a).toLowerCase() === norm(b).toLowerCase()
    : norm(a) === norm(b);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Decide what `--from` is. Detection asks each client's own adapter which
 * files it would copy: exactly one client with files wins; none or more
 * than one refuses (more than one asks for `--kind`).
 */
export function resolveImportTarget(opts: ImportTargetOptions): ImportTarget {
  const exists = opts.exists ?? existsSync;
  const isDirectory = opts.isDirectory ?? isDir;
  const discover = opts.discover ?? discoverSourceFiles;
  const dir = path.resolve(opts.dir);

  if (samePath(dir, opts.dataDir)) return { kind: "same" };
  if (!isDirectory(dir)) return { kind: "missing" };
  if (exists(sqliteMemoryPath(dir))) return { kind: "store" };

  const count = (kind: CaptureSourceKind): number => {
    try {
      return discover({ kind, home: dir }).length;
    } catch {
      return 0;
    }
  };

  if (opts.kind) {
    const files = count(opts.kind);
    if (files > 0) return { kind: "ok", source: { kind: opts.kind, home: dir }, files };
    const wanted = opts.kind;
    return {
      kind: "empty",
      projectFolderParent: projectFolderParent(dir),
      wanted,
      others: CAPTURE_SOURCE_KINDS.filter((k) => k !== wanted && count(k) > 0),
    };
  }

  const found = CAPTURE_SOURCE_KINDS.map((kind) => ({ kind, files: count(kind) })).filter(
    (entry) => entry.files > 0,
  );
  if (found.length === 1) {
    const only = found[0]!;
    return { kind: "ok", source: { kind: only.kind, home: dir }, files: only.files };
  }
  if (found.length > 1) return { kind: "ambiguous", kinds: found.map((f) => f.kind) };
  return { kind: "empty", projectFolderParent: projectFolderParent(dir) };
}

/**
 * `<client home>/projects/<group>` or `<client home>/sessions/<group>`: one
 * project's folder. Returns the client home above it, for the hint.
 */
export function projectFolderParent(dir: string): string | null {
  const parent = path.dirname(dir);
  const base = path.basename(parent).toLowerCase();
  if (base === "projects" || base === "sessions") return path.dirname(parent);
  return null;
}

export interface ImportOptions {
  /** Keep conversations whose file changed at or after this instant. */
  since?: Date;
  onFile?: (done: number, total: number, inserted: number) => void;
  stopped?: () => boolean;
  /** File modification time; tests inject it. */
  mtimeMs?: (filePath: string) => number;
}

/** Copy one directory once. Writes D and copy progress; never config.json. */
export async function importDirectory(
  db: Db,
  source: ResolvedCaptureSource,
  opts: ImportOptions = {},
): Promise<CopyWalkResult> {
  const mtimeMs = opts.mtimeMs ?? ((p: string) => statSync(p).mtimeMs);
  const sinceMs = opts.since?.getTime();
  return copyResolvedSources(db, [source], {
    fileFilter:
      sinceMs === undefined
        ? undefined
        : (file) => {
            try {
              return mtimeMs(file) >= sinceMs;
            } catch {
              return false;
            }
          },
    onFile: opts.onFile,
    stopped: opts.stopped,
  });
}
