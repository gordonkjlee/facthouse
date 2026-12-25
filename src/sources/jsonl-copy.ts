/**
 * Shared JSONL tail: watermark, fingerprint, insert.
 *
 * Adapters discover files and map lines. This module is the one copy
 * path so a crash cannot duplicate a line, regardless of which client
 * wrote the transcript.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { withTransaction } from "../db/connection.js";
import type { Db } from "../db/connection.js";
import { clientSessionId, ensureSession, insertEvent } from "../db/sessions.js";
import {
  conversationKeyOf,
  lineAdmission,
  linesAllowed,
  storedLineBytes,
} from "../db/disk-budget.js";
import { skipCopiedLine, skipWindowOf, type SkipWindow } from "../db/extract-skips.js";
import type { NewSessionEvent } from "../db/sessions.js";
import {
  claimLine,
  conversationWatermarks,
  getWatermark,
  upsertWatermark,
  type SourceWatermark,
} from "../db/watermarks.js";

/** Window hashed at each end of the file. Prefix alone misses a rewrite
 *  (compaction) that keeps the same header. */
const FINGERPRINT_BYTES = 256;

export interface JsonlFileCopy {
  path: string;
  inserted: number;
  skipped: number;
  /** Lines already in the store from another copy of this conversation (or
   *  unchanged by a rewrite), so not inserted again. */
  duplicates: number;
  /**
   * Set when the disk budget stopped the copy: `lines` (the store is at its
   * budget; nothing past the stop was read into the store) or `oversized`
   * (the next line stores more than the store takes in one line). The lines
   * before the stop are kept and the watermark resumes at the stop.
   */
  refused?: { kind: "lines" | "oversized"; lineBytes: number; conversation?: string; line?: number };
  /** Conversations (partition keys, as prune ranks them) this copy inserted a line into. */
  conversations?: string[];
}

export type MapTranscriptLine = (
  raw: string,
  fallbackSessionId: string,
  filePath: string,
  lineNumber: number,
  sourceTool: string,
) => NewSessionEvent[];

export interface JsonlCopyOptions {
  sourceTool: string;
  mapLine: MapTranscriptLine;
  /**
   * The client's conversation id when the file name is not it (Grok names
   * every transcript `chat_history.jsonl` inside `<session-id>/`). Defaults
   * to the file's basename.
   */
  sessionId?: string;
  /** On-disk group when it is not under `projects/`. Defaults to that. */
  project?: string | null;
}

/**
 * Tail one JSONL file into session_events from its watermark. Inserts and the
 * watermark update share a transaction so a crash cannot duplicate a line.
 *
 * On a store with a disk budget the unread remainder is not read while lines
 * are refused, and each transcript line is admitted by what the lines it maps
 * to store, inside the transaction, before it is claimed. A refusal stops the
 * copy there: what was copied is committed with the watermark at the stop.
 * A transcript line that maps to no line is never checked.
 */
export async function copyJsonlFile(
  db: Db,
  filePath: string,
  opts: JsonlCopyOptions,
): Promise<JsonlFileCopy> {
  const abs = path.resolve(filePath);
  const fd = openSync(abs, "r");
  try {
    const size = fstatSync(fd).size;
    const current = fileFingerprint(fd, size);
    const sourceKind = opts.sourceTool;
    const sessionId = opts.sessionId ?? sessionIdFromPath(abs);
    const project =
      opts.project !== undefined ? opts.project : encodedProjectGroupFromPath(abs);
    const fingerprint = current.encoded;
    const own = await getWatermark(db, abs);
    let resume: SourceWatermark | null = null;
    if (own) {
      resume =
        own.byte_offset <= size &&
        shouldResumeFromWatermark(fd, own.fingerprint, own.byte_offset, current)
          ? own
          : null;
    } else {
      // First sight of this path. Another file may hold the same
      // conversation: a moved home, or a second copy of it.
      const peers = await conversationWatermarks(db, sourceKind, sessionId);
      resume =
        peers.find(
          (peer) =>
            peer.byte_offset <= size &&
            shouldResumeFromWatermark(fd, peer.fingerprint, peer.byte_offset, current) &&
            sameCopiedBytes(fd, peer),
        ) ?? null;
      if (!resume) {
        const covered = olderCopyOf(fd, size, abs, peers);
        if (covered) {
          // Every byte of this file was already copied from another copy of
          // the conversation: remember where it ends, read nothing into D.
          await upsertWatermark(db, {
            path: abs,
            byte_offset: covered.endOffset,
            line_number: covered.lines,
            fingerprint,
            source_kind: sourceKind,
            conversation_key: sessionId,
          });
          return { path: abs, inserted: 0, skipped: 0, duplicates: 0 };
        }
      }
    }
    const startOffset = resume?.byte_offset ?? 0;
    const startLine = resume?.line_number ?? 0;

    // Nothing is read that the store could not keep.
    if (size > startOffset && !(await linesAllowed(db))) {
      return { path: abs, inserted: 0, skipped: 0, duplicates: 0, refused: { kind: "lines", lineBytes: 0 } };
    }
    const { lines, endOffset } = readCompleteLines(fd, startOffset, size);
    if (lines.length === 0 && resume) {
      // File unchanged, or only an incomplete last line past the watermark.
      // A row of its own stays where it is: a later append that completes the
      // line is detected as growth and resumed from this offset. A path seen
      // for the first time gets a row at the progress it borrowed.
      if (!own) {
        await upsertWatermark(db, {
          path: abs,
          byte_offset: resume.byte_offset,
          line_number: resume.line_number,
          fingerprint,
          source_kind: sourceKind,
          conversation_key: sessionId,
        });
      }
      // Still record the conversation's project so a store that was pulled
      // before sessions.project was written gets provenance on the next pull.
      await ensureSession(db, {
        id: sessionId,
        source_tool: opts.sourceTool,
        project,
      });
      return { path: abs, inserted: 0, skipped: 0, duplicates: 0 };
    }
    let inserted = 0;
    let skipped = 0;
    let duplicates = 0;
    let lineNumber = startLine;
    let handledEnd = startOffset;
    let refused: JsonlFileCopy["refused"];
    const conversations = new Set<string>();

    await withTransaction(db, async () => {
      const seen = new Set<string>();
      // A line's own conversation id as this store keeps it (`clientSessionId`),
      // else the file's conversation: once per distinct id per pass.
      const conversationOf = new Map<string, string>();
      // A history-window choice on a conversation covers its lines copied later.
      const windows = new Map<string, SkipWindow | null>();
      for (const line of lines) {
        const number = lineNumber + 1;
        const mapped = opts.mapLine(line.text, sessionId, abs, number, opts.sourceTool);
        if (mapped.length > 0) {
          const lineBytes = storedLineBytes(mapped);
          const admission = await lineAdmission(db, lineBytes);
          if (admission !== "ok") {
            refused = { kind: admission, lineBytes, conversation: sessionId, line: number };
            break;
          }
        }
        lineNumber = number;
        handledEnd = line.end;
        if (mapped.length === 0) {
          skipped += 1;
          continue;
        }
        if (!(await claimLine(db, lineIdentity(sourceKind, sessionId, line.text, lineNumber)))) {
          duplicates += 1;
          continue;
        }
        for (const given of mapped) {
          const raw = given.client_session_id || sessionId;
          let conversation = conversationOf.get(raw);
          if (conversation === undefined) {
            conversation = (await clientSessionId(db, raw)) ?? sessionId;
            conversationOf.set(raw, conversation);
          }
          const event = given.client_session_id ? { ...given, client_session_id: conversation } : given;
          if (!seen.has(conversation)) {
            seen.add(conversation);
            await ensureSession(db, {
              id: conversation,
              source_tool: opts.sourceTool,
              project,
            });
          }
          const written = await insertEvent(db, event, { lineAdmitted: true });
          inserted += 1;
          conversations.add(conversationKeyOf(written));
          const client = written.client_session_id;
          if (client) {
            if (!windows.has(client)) windows.set(client, await skipWindowOf(db, client));
            const window = windows.get(client);
            if (window) await skipCopiedLine(db, written, window);
          }
        }
      }
      // A stop before any line was handled leaves the watermark where it was.
      if (refused && lineNumber === startLine) return;
      await upsertWatermark(db, {
        path: abs,
        byte_offset: refused ? handledEnd : endOffset,
        line_number: lineNumber,
        fingerprint,
        source_kind: sourceKind,
        conversation_key: sessionId,
      });
    });

    return {
      path: abs,
      inserted,
      skipped,
      duplicates,
      ...(refused ? { refused } : {}),
      ...(conversations.size > 0 ? { conversations: [...conversations] } : {}),
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * The identity of one copied line within its conversation and client.
 *
 * - A JSON object with a top-level `uuid`: that uuid plus the line's text.
 *   The same record is recognised at any position in any copy; a record
 *   that keeps its uuid but changes its text is a new line.
 * - Anything else: its line number plus its text. A repeated short message
 *   at another line is a different line; a line that moves is copied again
 *   rather than lost.
 *
 * 64 bits of SHA-256 as a signed integer in decimal (one integer key in
 * SQLite and Postgres). Collisions: about 3 in 100 million at a million lines.
 */
export function lineIdentity(
  sourceKind: string,
  conversationKey: string,
  raw: string,
  lineNumber: number,
): string {
  let basis: string | null = null;
  if (raw.includes('"uuid"')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const uuid = (parsed as Record<string, unknown>).uuid;
        if (typeof uuid === "string" && uuid) basis = `u\u0000${uuid}\u0000${raw}`;
      }
    } catch {
      // Not JSON: identified by position and text below.
    }
  }
  if (basis === null) basis = `n\u0000${lineNumber}\u0000${raw}`;
  const digest = createHash("sha256")
    .update(`${sourceKind}\u0000${conversationKey}\u0000${basis}`)
    .digest();
  return digest.readBigInt64BE(0).toString();
}

/**
 * When the other copy of this conversation is still on disk and unchanged
 * since it was copied, true only if its copied bytes [0, offset) equal this
 * file's: a borrowed offset must cover exactly what was copied, not just a
 * matching head and tail. When it is gone (a moved home) the head-and-tail
 * test already passed is the evidence there is. Reads each file's prefix once,
 * the first time this path is seen.
 */
function sameCopiedBytes(fd: number, peer: SourceWatermark): boolean {
  if (peer.byte_offset === 0 || !existsSync(peer.path)) return true;
  let peerFd: number;
  try {
    peerFd = openSync(peer.path, "r");
  } catch {
    return true;
  }
  try {
    const peerSize = fstatSync(peerFd).size;
    if (peerSize < peer.byte_offset) return true;
    return hashWindow(fd, 0, peer.byte_offset) === hashWindow(peerFd, 0, peer.byte_offset);
  } finally {
    closeSync(peerFd);
  }
}

/**
 * When this file is a byte-for-byte prefix of another copy of the same
 * conversation that is still on disk, unchanged since it was copied, and was
 * copied at least this far, return where this file's complete lines end.
 * Otherwise null. Reads this file and the same number of bytes of the other.
 */
function olderCopyOf(
  fd: number,
  size: number,
  abs: string,
  peers: SourceWatermark[],
): { endOffset: number; lines: number } | null {
  if (size === 0) return null;
  for (const peer of peers) {
    if (peer.path === abs || peer.byte_offset < size || !existsSync(peer.path)) continue;
    let peerFd: number;
    try {
      peerFd = openSync(peer.path, "r");
    } catch {
      continue;
    }
    try {
      const peerSize = fstatSync(peerFd).size;
      const peerNow = fileFingerprint(peerFd, peerSize);
      const unchanged =
        peer.byte_offset <= peerSize &&
        shouldResumeFromWatermark(peerFd, peer.fingerprint, peer.byte_offset, peerNow);
      if (!unchanged) continue;
      if (hashWindow(fd, 0, size) !== hashWindow(peerFd, 0, size)) continue;
      const buf = Buffer.alloc(size);
      readSync(fd, buf, 0, size, 0);
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl === -1) return null;
      let lines = 0;
      for (let i = 0; i <= lastNl; i++) if (buf[i] === 0x0a) lines += 1;
      return { endOffset: lastNl + 1, lines };
    } finally {
      closeSync(peerFd);
    }
  }
  return null;
}

export function isDir(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function listJsonl(dir: string): string[] {
  if (!isDir(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => path.join(dir, entry.name));
}

export function sessionIdFromPath(filePath: string): string {
  return path.basename(filePath, ".jsonl");
}

/**
 * On-disk group under `home/projects/<group>/`.
 * That encoded name is the provenance we store on `sessions.project` —
 * not a tenant, and not a decoded filesystem path (encoding is lossy).
 */
export function encodedProjectGroupFromPath(filePath: string): string | null {
  const parts = path.normalize(filePath).split(path.sep);
  const i = parts.lastIndexOf("projects");
  if (i < 0 || i + 1 >= parts.length) return null;
  return parts[i + 1] || null;
}

// ---------------------------------------------------------------------------
// Byte-accurate tail
// ---------------------------------------------------------------------------

export interface FileFingerprint {
  prefix: string;
  suffix: string;
  size: number;
  encoded: string;
}

function hashWindow(fd: number, position: number, length: number): string {
  const buf = Buffer.alloc(length);
  if (length > 0) readSync(fd, buf, 0, length, position);
  return createHash("sha256").update(buf).digest("hex");
}

/** Prefix + suffix + size. Compaction that keeps a stable header still
 *  changes the tail or the length, so the watermark resets. */
export function fileFingerprint(fd: number, size: number): FileFingerprint {
  const n = Math.min(FINGERPRINT_BYTES, size);
  const prefix = hashWindow(fd, 0, n);
  const suffix = hashWindow(fd, Math.max(0, size - n), n);
  return { prefix, suffix, size, encoded: `${prefix}:${suffix}:${size}` };
}

export function parseFingerprint(encoded: string): {
  prefix: string;
  suffix: string;
  size: number;
} | null {
  const parts = encoded.split(":");
  if (parts.length !== 3) return null;
  const size = Number(parts[2]);
  if (!Number.isFinite(size)) return null;
  return { prefix: parts[0], suffix: parts[1], size };
}

/**
 * Unchanged file: resume. Append (header still in place, grew, old tail
 * still at the previous end): resume. Anything else — including a compacted
 * body behind the same header — reset.
 *
 * Do not compare `current.prefix` to `prev.prefix` when the file is shorter
 * than the fingerprint window: that hash covers the whole file, so a one-byte
 * append changes the prefix and looks like a rewrite.
 */
export function shouldResumeFromWatermark(
  fd: number,
  stored: string,
  byteOffset: number,
  current: FileFingerprint,
): boolean {
  if (stored === current.encoded && byteOffset <= current.size) return true;
  const prev = parseFingerprint(stored);
  if (!prev) return false;
  if (current.size < prev.size || byteOffset > current.size) return false;
  const prefixLen = Math.min(FINGERPRINT_BYTES, prev.size);
  if (hashWindow(fd, 0, prefixLen) !== prev.prefix) return false;
  if (current.size === prev.size) return prev.suffix === current.suffix;
  // Grew: only treat as an append if the previous tail is still where it was.
  const oldWindow = Math.min(FINGERPRINT_BYTES, prev.size);
  const stillThere = hashWindow(fd, Math.max(0, prev.size - oldWindow), oldWindow);
  return stillThere === prev.suffix;
}

/** One complete line: its decoded text, its length in bytes, and the absolute offset after its `\n`. */
export interface CompleteLine {
  text: string;
  bytes: number;
  end: number;
}

/**
 * Read from `startOffset` to EOF and return only complete lines (those
 * terminated by `\n`), found by scanning the raw bytes, so each line's `end`
 * is exact whatever its text decodes to (an invalid UTF-8 sequence decodes to
 * one replacement character but keeps its bytes). `endOffset` is the byte
 * position after the last complete line, so a file still being written is
 * not consumed past a partial line.
 */
export function readCompleteLines(
  fd: number,
  startOffset: number,
  size: number,
): { lines: CompleteLine[]; endOffset: number } {
  const remaining = size - startOffset;
  if (remaining <= 0) return { lines: [], endOffset: startOffset };

  const buf = Buffer.alloc(remaining);
  const bytesRead = readSync(fd, buf, 0, remaining, startOffset);
  const slice = buf.subarray(0, bytesRead);
  const lines: CompleteLine[] = [];
  let from = 0;
  for (;;) {
    const nl = slice.indexOf(0x0a, from);
    if (nl === -1) break;
    lines.push({
      text: slice.subarray(from, nl).toString("utf8"),
      bytes: nl + 1 - from,
      end: startOffset + nl + 1,
    });
    from = nl + 1;
  }
  return { lines, endOffset: startOffset + from };
}
