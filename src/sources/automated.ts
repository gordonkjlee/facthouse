/**
 * Automated runs: transcripts a program wrote, not a person.
 *
 * A one-off `claude -p` or Agent SDK session leaves a JSONL file like any
 * other, but its "user" turns are text a program wrote. Facthouse credits
 * unnamed user-side speech to the store's owner, so copying those runs
 * would store program prompts as things the owner said. Copy skips them
 * by default; `include_automated` on a source copies them anyway.
 *
 * The signal is the log's own `entrypoint`, written on every spoken line:
 * `sdk-cli` (print mode), `sdk-ts` / `sdk-py` (Agent SDK) and
 * `claude-code-github-action` are automated; `cli`, `claude-vscode`,
 * `claude-desktop` and any value not listed here are a person, so an
 * unknown or renamed value is copied as it always was. Older logs with no
 * `entrypoint` fall back to where the session ran: a temp folder is
 * automated. The values are undocumented and can change between Claude
 * Code releases; this file is the one place that knows them.
 *
 * Read-only: at most CLASSIFY_MAX_BYTES of the file head, once per file.
 */

import { closeSync, openSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

/** Bytes read from the start of a file, at most, to decide it. */
export const CLASSIFY_MAX_BYTES = 64 * 1024;
const CLASSIFY_CHUNK_BYTES = 8 * 1024;

/** `entrypoint` values that mean a program started the session. */
export function isAutomatedEntrypoint(value: string): boolean {
  return value.startsWith("sdk-") || value === "claude-code-github-action";
}

export type HeadVerdict =
  | { kind: "automated"; reason: "entrypoint" | "temp-folder"; marker: string | null }
  | { kind: "interactive" }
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

const SPOKEN_TYPES = new Set(["user", "assistant"]);

/** The verdict one line gives, or null when it says nothing either way. */
function lineVerdict(line: string, tmpDirs: string[]): HeadVerdict | null {
  const t = line.trim();
  if (!t.startsWith("{")) return null;
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(t) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof row.entrypoint === "string" && row.entrypoint !== "") {
    return isAutomatedEntrypoint(row.entrypoint)
      ? { kind: "automated", reason: "entrypoint", marker: row.entrypoint }
      : { kind: "interactive" };
  }
  if (typeof row.type === "string" && SPOKEN_TYPES.has(row.type)) {
    const cwd = typeof row.cwd === "string" ? row.cwd : "";
    return cwd !== "" && isTempPath(cwd, tmpDirs)
      ? { kind: "automated", reason: "temp-folder", marker: null }
      : { kind: "interactive" };
  }
  return null;
}

/**
 * Decide one Claude Code transcript from its head. The first line that
 * carries an `entrypoint`, or failing that the first spoken line, decides.
 * A head of metadata only is undecided while the file is short, and a
 * person's (copied as before) once CLASSIFY_MAX_BYTES have been read.
 */
export function classifyClaudeCodeHead(
  file: string,
  opts: { tmpDirs: string[]; maxBytes?: number },
): HeadVerdict {
  const maxBytes = opts.maxBytes ?? CLASSIFY_MAX_BYTES;
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return { kind: "undecided" };
  }
  try {
    let pending = "";
    let offset = 0;
    const buf = Buffer.alloc(CLASSIFY_CHUNK_BYTES);
    // A multi-byte character can straddle two chunks.
    const decoder = new StringDecoder("utf8");
    while (offset < maxBytes) {
      const want = Math.min(buf.length, maxBytes - offset);
      const n = readSync(fd, buf, 0, want, offset);
      if (n <= 0) {
        // The whole file is read: a final line with no newline still counts.
        const last = lineVerdict(pending + decoder.end(), opts.tmpDirs);
        return last ?? { kind: "undecided" };
      }
      offset += n;
      pending += decoder.write(buf.subarray(0, n));
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const verdict = lineVerdict(line, opts.tmpDirs);
        if (verdict) return verdict;
      }
    }
    // A long head with nothing spoken: copy it as before rather than drop it.
    return { kind: "interactive" };
  } catch {
    return { kind: "undecided" };
  } finally {
    closeSync(fd);
  }
}
