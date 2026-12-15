/**
 * Claude Code transcript adapter.
 *
 * Read-only. Discovers session JSONL files under a configured `home` — the
 * Claude Code config dir — and maps each line onto the existing session_events
 * schema. Never writes, deletes, or rewrites anything under `home`.
 *
 * Layouts observed in the wild (both supported):
 *   home/projects/<encoded-cwd>/<session-id>.jsonl
 *   home/projects/<encoded-cwd>/sessions/<session-id>.jsonl
 *
 * `<session-id>/subagents/*.jsonl` agent transcripts are not walked.
 * Nothing outside `projects/` is walked. Optional `cwd` restricts discovery
 * to that one encoded group.
 */

import { readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "../db/connection.js";
import { speakerNameOf } from "../db/session-facts.js";
import type { NewSessionEvent } from "../db/sessions.js";
import {
  copyJsonlFile,
  isDir,
  listJsonl,
  type JsonlFileCopy,
} from "./jsonl-copy.js";
import { encodeProjectDir, type ResolvedCaptureSource } from "./resolve.js";
import { classifyClaudeCodeHead, reportUnrecognisedEntrypoint } from "./automated.js";
import { clearCopySkip, copySkipKeys, getCopySkip, recordCopySkip } from "../db/copy-skips.js";
import { conversationWatermarks, watermarkKeyForPath } from "../db/watermarks.js";

const SKIP_TYPES = new Set([
  "system",
  "progress",
  "attachment",
  "file-history-snapshot",
  "file-history-delta",
  "queue-operation",
  "summary",
  "custom-title",
  "compact",
  // UI / resume snapshots observed on Claude Code JSONL. Skipped rather
  // than forced into a role they are not. Fallthrough would skip them
  // anyway (no role/message); listing them keeps that honest.
  "last-prompt",
  "mode",
  "permission-mode",
  "ai-title",
  "agent-name",
  "atis-latch",
  // Cursor Agent JSONL (and some Claude Code exports) emit a terminal
  // marker with no role and no speech. Skip rather than fall through.
  "turn_ended",
]);

/**
 * Discover session JSONL files for one configured Claude Code home.
 * Returns absolute paths, sorted, so tests (and watermarks) are stable.
 */
export function discoverClaudeCodeFiles(
  source: ResolvedCaptureSource,
  cache?: GroupListingCache,
): string[] {
  const projectsRoot = path.join(source.home, "projects");
  if (!isDir(projectsRoot)) return [];

  const groups = listProjectGroups(projectsRoot, source.cwd);
  const files: string[] = [];
  for (const group of groups) {
    files.push(...(cache ? cachedGroupFiles(group, cache) : listClaudeCodeGroupFiles(group)));
  }
  return [...new Set(files)].sort();
}

/**
 * A project folder's file list, kept between copy passes of one long-lived
 * process (the MCP server). Valid while the folder's modification time is:
 * adding or removing a file changes it, appending to one does not (growth
 * is the copy step's job). A folder with a `sessions/` layout is listed
 * every time (its nested folders change without touching the parent).
 */
export type GroupListingCache = Map<string, { mtimeMs: number; files: string[] }>;

function cachedGroupFiles(group: string, cache: GroupListingCache): string[] {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(group).mtimeMs;
  } catch {
    cache.delete(group);
    return [];
  }
  const hit = cache.get(group);
  if (hit && hit.mtimeMs === mtimeMs) return hit.files;
  const files = listClaudeCodeGroupFiles(group);
  if (!isDir(path.join(group, "sessions"))) cache.set(group, { mtimeMs, files });
  else cache.delete(group);
  return files;
}

/**
 * Session JSONL files in one project group directory. The one walk copy and
 * the init project list share, so the conversations init counts are the
 * files copy reads.
 */
export function listClaudeCodeGroupFiles(group: string): string[] {
  const files = [...listJsonl(group)];
  const sessionsDir = path.join(group, "sessions");
  if (isDir(sessionsDir)) {
    files.push(...listJsonl(sessionsDir));
    // Some versions nest one more level under sessions/<id>/.
    for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      files.push(...listJsonl(path.join(sessionsDir, entry.name)));
    }
  }
  return files;
}

/** What one Claude Code file did on this pass. */
export interface ClaudeCodeFileCopy extends JsonlFileCopy {
  /** Newly found to be an automated run this pass, and recorded as skipped. */
  skippedAutomated?: boolean;
  /** Skipped as an automated run on an earlier pass (not counted again in stats). */
  skippedAutomatedBefore?: boolean;
  /** Could not be read this pass (locked, gone): ask again next pass. */
  retry?: boolean;
}

/**
 * What a copy pass already knows about Claude Code conversations, loaded
 * once per pass (two queries) instead of two lookups per file: which have
 * copy progress (any file of them), and which were skipped as automated.
 */
export interface ClaudeCodePassState {
  started: Set<string>;
  skipped: Set<string>;
}

export async function loadClaudeCodePassState(db: Db): Promise<ClaudeCodePassState> {
  const rows = (await db
    .prepare(`SELECT DISTINCT conversation_key FROM source_watermarks WHERE source_kind = ?`)
    .all("claude-code")) as Array<{ conversation_key: string }>;
  return {
    started: new Set(rows.map((r) => r.conversation_key)),
    skipped: await copySkipKeys(db, "claude-code"),
  };
}

/**
 * Tail one Claude Code JSONL file into session_events, unless it is an
 * automated run (see automated.ts). A conversation this store already
 * started copying (from this file or another copy of it, such as a moved
 * home) carries on as before; a new one is decided once from its head,
 * before any line is inserted, and a skip is recorded against the
 * conversation so no copy of it is read or counted again.
 * `includeAutomated` on the source copies automated runs too.
 */
export async function copyClaudeCodeFile(
  db: Db,
  filePath: string,
  source?: Pick<ResolvedCaptureSource, "includeAutomated">,
  opts: {
    tmpDirs?: string[];
    /** Loaded once per pass by copySources; looked up per call when absent. */
    pass?: ClaudeCodePassState;
    onUnrecognised?: (value: string) => void;
  } = {},
): Promise<ClaudeCodeFileCopy> {
  const abs = path.resolve(filePath);
  const nothing: ClaudeCodeFileCopy = { path: abs, inserted: 0, skipped: 0, duplicates: 0 };
  const { source_kind: kind, conversation_key: key } = watermarkKeyForPath(abs);
  const started = opts.pass
    ? opts.pass.started.has(key)
    : (await conversationWatermarks(db, kind, key)).length > 0;
  if (!started) {
    if (source?.includeAutomated) {
      if (opts.pass ? opts.pass.skipped.has(key) : true) await clearCopySkip(db, kind, key);
      opts.pass?.skipped.delete(key);
    } else {
      const skipped = opts.pass
        ? opts.pass.skipped.has(key)
        : (await getCopySkip(db, kind, key)) !== null;
      if (skipped) return { ...nothing, skippedAutomatedBefore: true };
      const verdict = classifyClaudeCodeHead(abs, { tmpDirs: opts.tmpDirs ?? [tmpdir()] });
      if (verdict.kind === "undecided") return verdict.retry ? { ...nothing, retry: true } : nothing;
      if (verdict.kind === "automated") {
        await recordCopySkip(db, {
          source_kind: kind,
          conversation_key: key,
          path: abs,
          reason: verdict.reason,
          marker: verdict.marker,
        });
        opts.pass?.skipped.add(key);
        return { ...nothing, skippedAutomated: true };
      }
      if (verdict.unrecognised) (opts.onUnrecognised ?? reportUnrecognisedEntrypoint)(verdict.unrecognised);
    }
  }
  const copied = await copyJsonlFile(db, filePath, {
    sourceTool: "claude-code",
    mapLine: mapTranscriptLine,
  });
  opts.pass?.started.add(key);
  return copied;
}

/**
 * Map one JSONL line onto zero or more session_events.
 *
 * Faithful where the line format is honest: user / assistant text, tool_use,
 * tool_result. System and other meta records are skipped rather than forced
 * into a role they are not.
 */
export function mapTranscriptLine(
  raw: string,
  fallbackSessionId: string,
  filePath: string,
  lineNumber: number,
  sourceTool: string = "claude-code",
): NewSessionEvent[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }

  const row = parsed as Record<string, unknown>;
  const type = typeof row.type === "string" ? row.type : undefined;
  if (type && SKIP_TYPES.has(type)) return [];
  // Claude Code marks hook output, caveats, and system-reminders with
  // isMeta. Those are not user turns — copying them as role:user is
  // the same class of error as labelling a tool_result a user message.
  if (row.isMeta === true) return [];

  const sessionId =
    (typeof row.sessionId === "string" && row.sessionId) ||
    (typeof row.session_id === "string" && row.session_id) ||
    fallbackSessionId;

  const message =
    row.message !== null && typeof row.message === "object" && !Array.isArray(row.message)
      ? (row.message as Record<string, unknown>)
      : null;

  const provenance: Record<string, unknown> = {
    source: sourceTool,
    path: filePath,
    line: lineNumber,
  };
  // Transcript clock, not copy time. Null when the line has no usable
  // timestamp — copying created_at would pretend we know when it was said.
  const occurredAt = parseJsonlTimestamp(row.timestamp);
  // Named participant only when the line has `speaker`. Do not guess
  // userName / author — those are not this field.
  const speaker = speakerNameOf(row.speaker);

  if (type === "user" || type === "human") {
    return mapUserOrToolResult(
      message ?? row,
      sessionId,
      provenance,
      occurredAt,
      speaker,
    );
  }
  if (type === "assistant") {
    return mapAssistant(message ?? row, sessionId, provenance, occurredAt, speaker);
  }
  if (type === "tool_result") {
    const content = extractToolResultContent(row);
    if (content === null) return [];
    return [
      event({
        sessionId,
        event_type: "tool_result",
        role: "tool",
        content,
        content_type: looksLikeJson(content) ? "json" : "text",
        metadata: withResultId(provenance, row.tool_use_id),
        occurred_at: occurredAt,
        speaker,
      }),
    ];
  }
  if (type === "tool_use") {
    const content = formatToolUse(row);
    if (content === null) return [];
    return [
      event({
        sessionId,
        event_type: "tool_call",
        role: "assistant",
        content,
        content_type: "json",
        metadata: provenance,
        occurred_at: occurredAt,
        speaker,
      }),
    ];
  }

  // Bare role/content records (Cursor Agent JSONL, and some Claude Code
  // exports, drop `type`). Content lives on `message` the same way typed
  // lines do — mapping `row` here missed every Cursor user/assistant turn.
  const role = typeof row.role === "string" ? row.role : undefined;
  if (role === "user" || role === "human") {
    return mapUserOrToolResult(
      message ?? row,
      sessionId,
      provenance,
      occurredAt,
      speaker,
    );
  }
  if (role === "assistant") {
    return mapAssistant(message ?? row, sessionId, provenance, occurredAt, speaker);
  }

  return [];
}

// ---------------------------------------------------------------------------
// Discovery helpers
// ---------------------------------------------------------------------------

function listProjectGroups(projectsRoot: string, cwd?: string): string[] {
  if (cwd) {
    const encoded = encodeProjectDir(cwd);
    const candidate = path.join(projectsRoot, encoded);
    return isDir(candidate) ? [candidate] : [];
  }
  return readdirSync(projectsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(projectsRoot, entry.name));
}

// ---------------------------------------------------------------------------
// Line mapping
// ---------------------------------------------------------------------------

function mapUserOrToolResult(
  message: Record<string, unknown>,
  sessionId: string,
  provenance: Record<string, unknown>,
  occurredAt: string | null,
  speaker: string | null,
): NewSessionEvent[] {
  const content = message.content;
  if (typeof content === "string") {
    const text = spokenUserText(content);
    if (!text) return [];
    return [
      event({
        sessionId,
        event_type: "message",
        role: "user",
        content: text,
        metadata: provenance,
        occurred_at: occurredAt,
        speaker,
      }),
    ];
  }
  if (!Array.isArray(content)) return [];

  const out: NewSessionEvent[] = [];
  const texts: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item.type === "tool_result") {
      const result = extractToolResultContent(item);
      if (result === null) continue;
      out.push(
        event({
          sessionId,
          event_type: "tool_result",
          role: "tool",
          content: result,
          content_type: looksLikeJson(result) ? "json" : "text",
          // Its own copy: results of one message must not share an id.
          metadata: withResultId(provenance, item.tool_use_id),
          occurred_at: occurredAt,
          speaker,
        }),
      );
      continue;
    }
    const text = spokenUserText(blockText(item) ?? "");
    if (text) texts.push(text);
  }
  if (texts.length > 0) {
    out.unshift(
      event({
        sessionId,
        event_type: "message",
        role: "user",
        content: texts.join("\n"),
        metadata: provenance,
        occurred_at: occurredAt,
        speaker,
      }),
    );
  }
  return out;
}

function mapAssistant(
  message: Record<string, unknown>,
  sessionId: string,
  provenance: Record<string, unknown>,
  occurredAt: string | null,
  speaker: string | null,
): NewSessionEvent[] {
  const content = message.content;
  if (typeof content === "string") {
    const text = content.trim();
    if (!text) return [];
    return [
      event({
        sessionId,
        event_type: "message",
        role: "assistant",
        content: text,
        metadata: provenance,
        occurred_at: occurredAt,
        speaker,
      }),
    ];
  }
  if (!Array.isArray(content)) return [];

  const out: NewSessionEvent[] = [];
  const texts: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item.type === "tool_use") {
      const formatted = formatToolUse(item);
      if (formatted === null) continue;
      out.push(
        event({
          sessionId,
          event_type: "tool_call",
          role: "assistant",
          content: formatted,
          content_type: "json",
          metadata: provenance,
          occurred_at: occurredAt,
          speaker,
        }),
      );
      continue;
    }
    if (item.type === "thinking") continue;
    const text = blockText(item);
    if (text) texts.push(text);
  }
  if (texts.length > 0) {
    out.unshift(
      event({
        sessionId,
        event_type: "message",
        role: "assistant",
        content: texts.join("\n"),
        metadata: provenance,
        occurred_at: occurredAt,
        speaker,
      }),
    );
  }
  return out;
}

/**
 * Cursor wraps the uttered prompt in `<user_query>`. When that tag is
 * present, the rest of the line is environment chrome (timestamp, open
 * files), not speech — keep the inner text only. Claude Code lines without
 * the tag are unchanged.
 */
function spokenUserText(text: string): string {
  const matches = [...text.matchAll(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/gi)]
    .map((m) => (m[1] ?? "").trim())
    .filter(Boolean);
  if (matches.length > 0) return matches.join("\n");
  return text.trim();
}

function blockText(item: Record<string, unknown>): string | null {
  if (typeof item.text === "string" && item.text.trim()) return item.text;
  if (item.type === "text" && typeof item.text === "string" && item.text.trim()) {
    return item.text;
  }
  return null;
}

/**
 * The line's metadata plus the call id it answers, when the transcript names
 * one (extract pairs a result with its call by it). Metadata only: the copy
 * identity hashes the raw line, so storing it re-copies nothing.
 */
function withResultId(
  provenance: Record<string, unknown>,
  id: unknown,
): Record<string, unknown> {
  return typeof id === "string" && id ? { ...provenance, tool_use_id: id } : provenance;
}

function formatToolUse(item: Record<string, unknown>): string | null {
  const name = typeof item.name === "string" ? item.name : null;
  if (!name) return null;
  return JSON.stringify({
    name,
    input: item.input ?? {},
    ...(typeof item.id === "string" ? { id: item.id } : {}),
  });
}

function extractToolResultContent(item: Record<string, unknown>): string | null {
  const content = item.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object" && "text" in block) {
          const text = (block as { text?: unknown }).text;
          return typeof text === "string" ? text : null;
        }
        return null;
      })
      .filter((p): p is string => p !== null && p !== "");
    if (parts.length === 0) return null;
    return parts.join("\n");
  }
  if (content !== null && content !== undefined) {
    try {
      return JSON.stringify(content);
    } catch {
      return null;
    }
  }
  return null;
}

function looksLikeJson(text: string): boolean {
  const t = text.trim();
  return (
    (t.startsWith("{") && t.endsWith("}")) ||
    (t.startsWith("[") && t.endsWith("]"))
  );
}

function parseJsonlTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function event(opts: {
  sessionId: string;
  event_type: NewSessionEvent["event_type"];
  role: NewSessionEvent["role"];
  content: string;
  content_type?: NewSessionEvent["content_type"];
  metadata: Record<string, unknown>;
  occurred_at?: string | null;
  speaker?: string | null;
}): NewSessionEvent {
  return {
    client_session_id: opts.sessionId,
    event_type: opts.event_type,
    role: opts.role,
    content: opts.content,
    content_type: opts.content_type ?? "text",
    metadata: opts.metadata,
    occurred_at: opts.occurred_at ?? null,
    speaker: opts.speaker ?? null,
  };
}
