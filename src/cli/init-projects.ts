/**
 * Projects a client has logs for, read from the client's own home, for the
 * TTY init question "Which projects should Facthouse copy logs from?".
 *
 * Read-only and bounded: one directory listing, a stat per file, the head of
 * each file once (the copy step's automated-run check, so the list counts
 * what copy will read), and at most PROJECT_CWD_FILES × PROJECT_CWD_MAX_BYTES
 * per project folder to find the real working folder (`cwd`) the client
 * wrote on its lines. Nothing is copied and nothing is written.
 *
 * Only Claude Code is listed. Its folder names are lossy (`C--dev-app` could
 * be `C:\dev\app` or `C:\dev-app`) but every line carries the real cwd.
 * Cursor and Grok Build keep the typed question.
 */

import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";
import { listClaudeCodeGroupFiles } from "../sources/claude-code.js";
import { classifyClaudeCodeHead, type HeadVerdict } from "../sources/automated.js";
import { encodeProjectDir } from "../sources/resolve.js";
import type { CaptureSourceKind } from "../types/config.js";
import { INIT_PROMPTS } from "./init-knobs.js";

/** Newest files per project folder searched for a line that names the cwd. */
export const PROJECT_CWD_FILES = 3;
/** Bytes read from the start of each of those files, at most. */
export const PROJECT_CWD_MAX_BYTES = 64 * 1024;
const PROJECT_CWD_CHUNK_BYTES = 8 * 1024;
/** Rows printed before "…and N more". */
export const PROJECT_LIST_MAX_ROWS = 20;

export interface ProjectRow {
  /** What the user sees: the real folder, or the log folder name when no line names it. */
  label: string;
  /** One source cwd per log folder (a folder logged under two spellings has two). */
  cwds: string[];
  conversations: number;
  /** Newest transcript mtime, ms since epoch. */
  lastActive: number;
  /** The folder init was started from. */
  isTerminal: boolean;
}

export interface ProjectListing {
  rows: ProjectRow[];
  /** Project folders not listed because every run in them is automated. */
  hiddenAutomated: number;
  /** Transcript files that are automated runs, across the whole home (copy skips them). */
  automatedRuns: number;
  /** The terminal folder has logs, but every one is an automated run. */
  terminalAutomated?: boolean;
}

export interface ListProjectsOptions {
  /** The terminal folder: never hidden, marked in the list. */
  terminalCwd: string;
  /** Temporary directories. Defaults to the OS temp dir. */
  tmpDirs?: string[];
  /**
   * Decides whether a logged cwd may differ in case from its folder name
   * (Windows and macOS file systems ignore case). Defaults to this machine.
   */
  platform?: NodeJS.Platform;
  /** The per-folder file walk. Defaults to the copy step's own. Tests inject failures. */
  listGroupFiles?: (groupDir: string) => string[];
  /** The automated-run check. Defaults to the copy step's own. */
  classify?: (file: string) => HeadVerdict;
}

/** Display name of the clients that have a project list. */
export const PROJECT_LIST_CLIENTS: Partial<Record<CaptureSourceKind, string>> = {
  "claude-code": "Claude Code",
};

/**
 * Projects under one client home, or null when that client has no list.
 * Throws only on an unreadable `projects/` directory; the wizard falls back.
 */
export function listProjects(
  kind: CaptureSourceKind,
  homeAbs: string,
  opts: ListProjectsOptions,
): ProjectListing | null {
  if (kind !== "claude-code") return null;
  return listClaudeCodeProjects(homeAbs, opts);
}

/**
 * One folder across spellings, and the temp-folder test: shared with the
 * copy step's automated-run check so the list and copy agree.
 */
export { folderKey as projectKey, isTempPath } from "../sources/automated.js";
import { folderKey as projectKey } from "../sources/automated.js";

/** First string `cwd` on a line within the first `maxBytes` of a JSONL file. */
export function readCwdFromFile(
  file: string,
  maxBytes: number = PROJECT_CWD_MAX_BYTES,
): string | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    let pending = "";
    let offset = 0;
    const buf = Buffer.alloc(PROJECT_CWD_CHUNK_BYTES);
    // A multi-byte character can straddle two chunks.
    const decoder = new StringDecoder("utf8");
    while (offset < maxBytes) {
      const want = Math.min(buf.length, maxBytes - offset);
      const n = readSync(fd, buf, 0, want, offset);
      if (n <= 0) break;
      offset += n;
      pending += decoder.write(buf.subarray(0, n));
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const cwd = cwdOfLine(line);
        if (cwd) return cwd;
      }
    }
    // A final line with no newline counts only if the whole file was read.
    if (offset < maxBytes) return cwdOfLine(pending + decoder.end());
    return null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function cwdOfLine(line: string): string | null {
  const t = line.trim();
  if (!t.startsWith("{")) return null;
  try {
    const row = JSON.parse(t) as Record<string, unknown>;
    return typeof row.cwd === "string" && row.cwd.trim() !== "" ? row.cwd : null;
  } catch {
    return null;
  }
}

function mtimeOf(file: string): number | null {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** Claude Code: one row per real folder under `home/projects/`. */
export function listClaudeCodeProjects(
  homeAbs: string,
  opts: ListProjectsOptions,
): ProjectListing {
  const projectsRoot = path.join(homeAbs, "projects");
  let entries;
  try {
    entries = readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return { rows: [], hiddenAutomated: 0, automatedRuns: 0 };
  }
  const tmpDirs = opts.tmpDirs ?? [tmpdir()];
  const platform = opts.platform ?? process.platform;
  const caseless = platform === "win32" || platform === "darwin";
  const sameName = (a: string, b: string) =>
    caseless ? a.toLowerCase() === b.toLowerCase() : a === b;
  const listGroupFiles = opts.listGroupFiles ?? listClaudeCodeGroupFiles;
  // One case rule for folder names, row keys and "this folder".
  const keyOf = (p: string) => (caseless ? projectKey(p).toLowerCase() : projectKey(p));
  const terminalKey = keyOf(opts.terminalCwd);
  const terminalGroup = encodeProjectDir(opts.terminalCwd);
  // The copy step's own check, so the list counts what copy will read.
  const classify =
    opts.classify ?? ((file: string) => classifyClaudeCodeHead(file, { tmpDirs }));

  const byKey = new Map<string, ProjectRow>();
  let hiddenAutomated = 0;
  let automatedRuns = 0;
  let terminalAutomated = false;

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    const group = path.join(projectsRoot, name);
    let files: string[];
    try {
      files = listGroupFiles(group);
    } catch {
      // One unreadable folder is not a reason to drop the list.
      continue;
    }
    if (files.length === 0) continue;

    // A person's conversations only: automated runs are what copy skips,
    // and a file with nothing spoken yet has nothing to copy.
    let automatedHere = 0;
    const spoken: string[] = [];
    for (const file of files) {
      const verdict = classify(file);
      if (verdict.kind === "automated") automatedHere += 1;
      else if (verdict.kind === "interactive") spoken.push(file);
    }
    automatedRuns += automatedHere;
    if (spoken.length === 0) {
      if (automatedHere > 0) {
        hiddenAutomated += 1;
        if (sameName(name, terminalGroup)) terminalAutomated = true;
      }
      continue;
    }

    const timed = spoken
      .map((file) => ({ file, mtime: mtimeOf(file) }))
      .filter((f): f is { file: string; mtime: number } => f.mtime !== null);
    if (timed.length === 0) continue;

    timed.sort((a, b) => b.mtime - a.mtime);
    let cwd: string | null = null;
    for (const { file } of timed.slice(0, PROJECT_CWD_FILES)) {
      const found = readCwdFromFile(file);
      // Only a cwd that names this folder can be stored as its source.
      if (found && sameName(encodeProjectDir(found), name)) {
        cwd = found;
        break;
      }
    }

    const key = cwd ? keyOf(cwd) : `name:${caseless ? name.toLowerCase() : name}`;
    const isTerminal = cwd ? key === terminalKey : sameName(name, terminalGroup);

    // With no usable cwd the folder name stands in, which only works when
    // the copy step's encoding maps the name back onto itself.
    if (!cwd && encodeProjectDir(name) !== name) continue;
    const stored = cwd ?? name;
    const row = byKey.get(key);
    if (row) {
      row.cwds.push(stored);
      row.conversations += timed.length;
      row.lastActive = Math.max(row.lastActive, timed[0]!.mtime);
      // Prefer the drive spelling Windows users recognise.
      if (!/^[a-zA-Z]:/.test(row.label) && /^[a-zA-Z]:/.test(stored)) row.label = stored;
    } else {
      byKey.set(key, {
        label: stored,
        cwds: [stored],
        conversations: timed.length,
        lastActive: timed[0]!.mtime,
        isTerminal,
      });
    }
  }

  for (const row of byKey.values()) row.cwds.sort();
  // The terminal folder leads so the default is always row 1 and on screen.
  const rows = [...byKey.values()].sort(
    (a, b) =>
      Number(b.isTerminal) - Number(a.isTerminal) ||
      b.lastActive - a.lastActive ||
      a.label.localeCompare(b.label, undefined, { numeric: true }),
  );
  return { rows, hiddenAutomated, automatedRuns, ...(terminalAutomated ? { terminalAutomated } : {}) };
}

export type ProjectPick =
  | { kind: "default" }
  | { kind: "rows"; rows: number[] }
  | { kind: "all" }
  | { kind: "skip" }
  | { kind: "path"; raw: string }
  | { kind: "invalid" };

/**
 * One answer to the project question. Numbers and ranges are 1-based rows
 * (`1,3`, `1-3`, `2 4`); anything that is not numbers, `all`, `skip` or `-`
 * is a typed folder path, checked by the caller.
 */
export function parseProjectPick(raw: string, rowCount: number): ProjectPick {
  const t = raw.trim();
  if (t === "") return { kind: "default" };
  const lower = t.toLowerCase();
  if (lower === "all") return { kind: "all" };
  if (t === "-" || lower === "skip") return { kind: "skip" };
  if (!/^[\d\s,-]+$/.test(t) || !/\d/.test(t)) return { kind: "path", raw: t };

  const picked = new Set<number>();
  for (const token of t.split(/[\s,]+/).filter((s) => s !== "")) {
    const range = /^(\d+)-(\d+)$/.exec(token);
    const single = /^(\d+)$/.exec(token);
    let lo: number;
    let hi: number;
    if (range) {
      lo = Number(range[1]);
      hi = Number(range[2]);
      if (lo > hi) [lo, hi] = [hi, lo];
    } else if (single) {
      lo = hi = Number(single[1]);
    } else {
      return { kind: "invalid" };
    }
    if (lo < 1 || hi > rowCount) return { kind: "invalid" };
    for (let i = lo; i <= hi; i++) picked.add(i);
  }
  return { kind: "rows", rows: [...picked].sort((a, b) => a - b) };
}

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/** `10 Dec 2026`, local time. Fixed month names: ICU spells September differently by version. */
export function formatProjectDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** The label a picked row is echoed with. */
export function projectChosenLabel(row: ProjectRow): string {
  return row.cwds.length > 1
    ? `${row.label} ${INIT_PROMPTS.projectsLogFolders(row.cwds.length)}`
    : row.label;
}

/** Rows previewed before the whole-home question; the full list is `pick`. */
export const PROJECT_PREVIEW_ROWS = 3;

/**
 * The whole-home summary: what was found, the newest few projects, how many
 * more. Unnumbered: numbers belong to the picker.
 */
export function formatProjectPreview(listing: ProjectListing): string {
  const conversations = listing.rows.reduce((n, r) => n + r.conversations, 0);
  const lines = [
    INIT_PROMPTS.wholeHomeFound(conversations, listing.rows.length, listing.automatedRuns),
  ];
  const shown = listing.rows.slice(0, PROJECT_PREVIEW_ROWS);
  const labelWidth = Math.min(48, Math.max(...shown.map((r) => r.label.length)));
  const convWidth = Math.max(
    ...shown.map((r) => INIT_PROMPTS.projectsConversations(r.conversations).length),
  );
  for (const row of shown) {
    const parts = [
      `  ${row.label.padEnd(labelWidth)}`,
      INIT_PROMPTS.projectsConversations(row.conversations).padEnd(convWidth),
      INIT_PROMPTS.projectsLast(formatProjectDay(row.lastActive)),
    ];
    if (row.isTerminal) parts.push(INIT_PROMPTS.projectsThisFolder);
    lines.push(parts.join("  "));
  }
  const more = listing.rows.length - shown.length;
  if (more > 0) lines.push(INIT_PROMPTS.wholeHomeMore(more));
  return lines.join("\n");
}

/** The list block printed above the question. */
export function formatProjectList(
  client: string,
  home: string,
  listing: ProjectListing,
): string {
  const shown = listing.rows.slice(0, PROJECT_LIST_MAX_ROWS);
  const numWidth = String(shown.length).length;
  const labelWidth = Math.min(
    48,
    Math.max(...shown.map((r) => r.label.length)),
  );
  const marker = INIT_PROMPTS.projectsThisFolder;
  const anyTerminal = shown.some((r) => r.isTerminal);
  const convWidth = Math.max(
    ...shown.map((r) => INIT_PROMPTS.projectsConversations(r.conversations).length),
  );
  const lines = [INIT_PROMPTS.projectsIntro(client, home, anyTerminal)];
  shown.forEach((row, i) => {
    const parts = [
      `  ${String(i + 1).padStart(numWidth + 1)}`,
      row.label.padEnd(labelWidth),
    ];
    if (anyTerminal) parts.push((row.isTerminal ? marker : "").padEnd(marker.length));
    parts.push(INIT_PROMPTS.projectsConversations(row.conversations).padEnd(convWidth));
    parts.push(INIT_PROMPTS.projectsLast(formatProjectDay(row.lastActive)));
    lines.push(parts.join("  "));
  });
  const more = listing.rows.length - shown.length;
  if (more > 0) lines.push(INIT_PROMPTS.projectsMore(more));
  // "Type a path to pick one" once: the more line already says it.
  if (listing.hiddenAutomated > 0) {
    lines.push(INIT_PROMPTS.projectsHidden(listing.hiddenAutomated, more === 0));
  }
  return lines.join("\n");
}
