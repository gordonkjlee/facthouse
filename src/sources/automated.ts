/**
 * Automated runs: transcripts a program wrote, not a person.
 *
 * A one-off `claude -p` or Agent SDK session leaves a JSONL file like any
 * other, but its "user" turns are text a program wrote. Facthouse credits
 * unnamed user-side speech to the store's owner, and a claim the user makes
 * about themselves starts at the highest score, so copying those runs would
 * store program prompts as things the owner said, and trust them most. Copy
 * skips them by default; `include_automated` on a source copies them anyway.
 *
 * The signal is the log's own `entrypoint`, written on every spoken line:
 * `sdk-cli` (print mode), `sdk-ts` / `sdk-py` (Agent SDK) and
 * `claude-code-github-action` are automated; `cli`, `claude-vscode` and
 * `claude-desktop` are a person. A value in neither set is copied as a
 * person's (fail open: a renamed or new surface is never dropped) and is
 * reported once, so drift shows. Older logs with no `entrypoint` fall back
 * to where the session ran: a spoken line whose `cwd` is a temp folder, or,
 * with no `cwd` at all, a project folder named after the temp folder. The
 * values are undocumented and can change between Claude Code releases; this
 * file is the one place that knows them.
 *
 * Read-only and bounded: at most CLASSIFY_MAX_BYTES of the file head, once
 * per conversation (the verdict is stored by the copy step).
 */

import { closeSync, openSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { encodeProjectDir } from "./resolve.js";

/** Bytes read from the start of a file, at most, to decide it. */
export const CLASSIFY_MAX_BYTES = 1024 * 1024;
/** Characters kept from each end of an over-long line for a raw scan. */
export const CLASSIFY_LINE_KEEP = 16 * 1024;
const CLASSIFY_CHUNK_BYTES = 8 * 1024;

const AUTOMATED_ENTRYPOINTS = new Set(["sdk-cli", "sdk-ts", "sdk-py", "claude-code-github-action"]);
/** Surfaces a person types into. */
export const INTERACTIVE_ENTRYPOINTS: ReadonlySet<string> = new Set([
  "cli",
  "claude-vscode",
  "claude-desktop",
]);

/** `entrypoint` values that mean a program started the session. */
export function isAutomatedEntrypoint(value: string): boolean {
  return AUTOMATED_ENTRYPOINTS.has(value) || value.startsWith("sdk-");
}

export type HeadVerdict =
  | { kind: "automated"; reason: "entrypoint" | "temp-folder"; marker: string | null }
  /** `unrecognised` is an `entrypoint` value in neither list, copied as a person's. */
  | { kind: "interactive"; unrecognised?: string }
  /** Nothing spoken yet (or unreadable): decide on a later pass. */
  | { kind: "undecided" };

/**
 * Comparison key for one folder across spellings: drive letter and
 * separators folded, Git Bash `/c/…` and Cygwin `/cygdrive/c/…` read as
 * `c:/…`, trailing separators dropped. Not a path to open.
 */
export function folderKey(p: string): string {
  let s = p.replace(/\\/g, "/").replace(/\/+$/, "");
  const cyg = /^\/cygdrive\/([a-zA-Z])(\/.*)?$/.exec(s);
  const msys = /^\/([a-zA-Z])(\/.*)?$/.exec(s);
  const m = cyg ?? msys;
  if (m) s = `${m[1]}:${m[2] ?? ""}`;
  if (/^[a-zA-Z]:/.test(s)) return s.toLowerCase();
  return s;
}

/**
 * A temporary folder: under one of `tmpDirs`, under macOS `/var/folders/`,
 * or with a whole path segment `tmp` or `temp` (any case).
 */
export function isTempPath(p: string, tmpDirs: string[]): boolean {
  const key = folderKey(p);
  for (const dir of tmpDirs) {
    const t = folderKey(dir);
    if (t && (key === t || key.startsWith(`${t}/`))) return true;
  }
  if (key.startsWith("/var/folders/") || key.startsWith("/private/var/folders/")) {
    return true;
  }
  return key
    .split("/")
    .some((segment) => /^(tmp|temp)$/i.test(segment));
}

/**
 * The project folder a transcript sits in is named after a temp folder
 * (`…/projects/C--Users-alex-AppData-Local-Temp-job-7/…`). The name is lossy,
 * so only a temp dir's own prefix counts, not a `tmp` segment.
 */
export function isTempProjectFolder(file: string, tmpDirs: string[]): boolean {
  const parts = file.split(/[\\/]+/);
  const at = parts.lastIndexOf("projects");
  const group = at >= 0 ? parts[at + 1] : undefined;
  if (!group) return false;
  return tmpDirs
    .map(encodeProjectDir)
    .filter((p) => p !== "")
    .some((p) => group === p || group.startsWith(`${p}-`));
}

const SPOKEN_TYPES = new Set(["user", "assistant"]);

function entrypointVerdict(value: string): HeadVerdict {
  if (isAutomatedEntrypoint(value)) {
    return { kind: "automated", reason: "entrypoint", marker: value };
  }
  return INTERACTIVE_ENTRYPOINTS.has(value)
    ? { kind: "interactive" }
    : { kind: "interactive", unrecognised: value };
}

function locationVerdict(cwd: string, file: string, tmpDirs: string[]): HeadVerdict {
  const temp = cwd !== "" ? isTempPath(cwd, tmpDirs) : isTempProjectFolder(file, tmpDirs);
  return temp
    ? { kind: "automated", reason: "temp-folder", marker: null }
    : { kind: "interactive" };
}

/** The verdict one whole line gives, or null when it says nothing either way. */
function lineVerdict(line: string, file: string, tmpDirs: string[]): HeadVerdict | null {
  const t = line.trim();
  if (!t.startsWith("{")) return null;
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(t) as Record<string, unknown>;
  } catch {
    return rawVerdict(t, file, tmpDirs);
  }
  if (typeof row.entrypoint === "string" && row.entrypoint !== "") {
    return entrypointVerdict(row.entrypoint);
  }
  if (typeof row.type === "string" && SPOKEN_TYPES.has(row.type)) {
    return locationVerdict(typeof row.cwd === "string" ? row.cwd : "", file, tmpDirs);
  }
  return null;
}

// A raw match on `"key":"value"` is a real key: a quote inside a JSON string
// is written `\"`, so an unescaped `"entrypoint"` cannot sit inside a value.
const RAW_ENTRYPOINT = /(?<!\\)"entrypoint"\s*:\s*"((?:[^"\\]|\\.)*)"/;
const RAW_TYPE = /(?<!\\)"type"\s*:\s*"(user|assistant)"/;
const RAW_CWD = /(?<!\\)"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/;

function unescapeJson(s: string): string {
  try {
    return JSON.parse(`"${s}"`) as string;
  } catch {
    return s;
  }
}

/**
 * The verdict from raw text when a line is too long to keep whole (only its
 * ends are kept) or does not parse. Null when the kept text says nothing.
 */
function rawVerdict(text: string, file: string, tmpDirs: string[]): HeadVerdict | null {
  const ep = RAW_ENTRYPOINT.exec(text);
  if (ep && ep[1]) return entrypointVerdict(unescapeJson(ep[1]));
  if (RAW_TYPE.test(text)) {
    const cwd = RAW_CWD.exec(text);
    return locationVerdict(cwd ? unescapeJson(cwd[1] ?? "") : "", file, tmpDirs);
  }
  return null;
}

/**
 * Decide one Claude Code transcript from its head. The first line that
 * carries an `entrypoint`, or failing that the first spoken line, decides.
 * A line longer than CLASSIFY_LINE_KEEP keeps only its two ends, scanned raw
 * (the `entrypoint` key can sit after a long message). A head of metadata
 * only is undecided while the file is short, and a person's (copied as
 * before) once CLASSIFY_MAX_BYTES have been read.
 */
export function classifyClaudeCodeHead(
  file: string,
  opts: { tmpDirs: string[]; maxBytes?: number },
): HeadVerdict {
  const maxBytes = opts.maxBytes ?? CLASSIFY_MAX_BYTES;
  const tmpDirs = opts.tmpDirs;
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return { kind: "undecided" };
  }
  try {
    // The current line: whole while short; once long, its start and a
    // rolling tail, so a key at either end is still seen.
    let head = "";
    let tail = "";
    let long = false;
    const take = (piece: string) => {
      if (!long) {
        head += piece;
        if (head.length > CLASSIFY_LINE_KEEP * 2) {
          tail = head.slice(-CLASSIFY_LINE_KEEP);
          head = head.slice(0, CLASSIFY_LINE_KEEP);
          long = true;
        }
      } else {
        tail = (tail + piece).slice(-CLASSIFY_LINE_KEEP);
      }
    };
    const finishLine = (): HeadVerdict | null => {
      const verdict = long
        ? rawVerdict(`${head}\n${tail}`, file, tmpDirs)
        : lineVerdict(head, file, tmpDirs);
      head = "";
      tail = "";
      long = false;
      return verdict;
    };

    let offset = 0;
    const buf = Buffer.alloc(CLASSIFY_CHUNK_BYTES);
    // A multi-byte character can straddle two chunks.
    const decoder = new StringDecoder("utf8");
    while (offset < maxBytes) {
      const want = Math.min(buf.length, maxBytes - offset);
      const n = readSync(fd, buf, 0, want, offset);
      if (n <= 0) {
        // The whole file is read: a final line with no newline still counts.
        take(decoder.end());
        return finishLine() ?? { kind: "undecided" };
      }
      offset += n;
      const text = decoder.write(buf.subarray(0, n));
      let from = 0;
      for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", from)) {
        take(text.slice(from, nl));
        from = nl + 1;
        const verdict = finishLine();
        if (verdict) return verdict;
      }
      take(text.slice(from));
    }
    // The cap fell inside a line: what was kept of it may still decide.
    const partial = rawVerdict(long ? `${head}\n${tail}` : head, file, tmpDirs);
    // A long head with nothing spoken: copy it as before rather than drop it.
    return partial ?? { kind: "interactive" };
  } catch {
    return { kind: "undecided" };
  } finally {
    closeSync(fd);
  }
}

const reported = new Set<string>();

/**
 * Say once per process that an `entrypoint` value is in neither list, so a
 * new Claude Code surface shows up instead of being guessed at silently.
 */
export function reportUnrecognisedEntrypoint(
  value: string,
  log: (line: string) => void = (line) => console.error(line),
): void {
  if (reported.has(value)) return;
  reported.add(value);
  log(
    `[facthouse copy] Claude Code entrypoint "${value}" is not a known surface: its conversations are copied as a person's.`,
  );
}

/** Tests only. */
export function resetReportedEntrypoints(): void {
  reported.clear();
}
