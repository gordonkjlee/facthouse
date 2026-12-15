/**
 * What extract reads of each line: the one owner of the text a prompt line
 * carries (`extraction.read`).
 *
 * The invariant: every transform of a line sent to the prompt is a cut of its
 * raw D text — a prefix, a suffix, head + tail, or an ordered selection of
 * disjoint raw segments, with a `…[N chars cut]…` marker in every gap that
 * excerpts mode creates. Nothing is rewritten (no ANSI strip, no whitespace
 * squeeze, no added text), so any contiguous text in a prompt line that does
 * not span a marker is a substring of the raw line, and every matcher that
 * reads raw D (backing, provenance, local-read credit) keeps working.
 *
 * Each prompt line is cut exactly once, from its raw line: cut functions take
 * a `RawLine` and return a `CutLine`; `prepareCandidates` and `shapeContext`
 * accept only raw lines and throw on a cut one at runtime too. In `all` this
 * is byte-identical to the old prefix slice, which is idempotent.
 */

import { createHash } from "node:crypto";
import type { SessionEvent } from "../types/data.js";

/** What extract reads of tool lines. `all` is the shipped behaviour. */
export const READ_SCOPES = ["all", "excerpts", "conversation"] as const;
export type ReadScope = (typeof READ_SCOPES)[number];

/**
 * The default read scope, set from the recorded read-scope eval (local
 * qwen2.5:7b, 5 seeds): `excerpts` lost no gated fact beyond the run-to-run
 * spread of `all` and sent about half the prompt characters; `conversation`
 * lost facts that live only in file reads and edits. The 7B model rarely
 * extracted facts that live only in tool output even under `all`, so the
 * head and tail gates had little power; that the head, tail and edit text is
 * sent is proved by the fixture self-test, not by recall. Facts in the middle
 * of long outputs are lost (measured: 3 found under `all`, 0 under `excerpts`).
 */
export const DEFAULT_READ_SCOPE: ReadScope = "excerpts";

export function isReadScope(value: unknown): value is ReadScope {
  return typeof value === "string" && (READ_SCOPES as readonly string[]).includes(value);
}

/** The configured read scope; an unknown value reads as the default (doctor warns). */
export function readScopeOf(
  config: { extraction?: { read?: unknown } | null } | null | undefined,
): ReadScope {
  const value = config?.extraction?.read;
  return isReadScope(value) ? value : DEFAULT_READ_SCOPE;
}

/**
 * Tool names by kind. One definition: `read ∪ search` is credence's
 * `LOCAL_READ_TOOLS` exactly (a test holds them together); fetch tools stay
 * out of it on purpose (third-party text earns no observation weight).
 */
export const TOOL_KINDS = {
  read: ["Read", "NotebookRead", "read_file"],
  edit: ["Edit", "MultiEdit", "Write", "NotebookEdit", "edit_file", "apply_patch"],
  command: ["Bash", "PowerShell", "run_terminal_cmd"],
  search: [
    "Grep",
    "Glob",
    "LS",
    "grep_search",
    "file_search",
    "list_dir",
    "codebase_search",
  ],
  fetch: ["WebSearch", "WebFetch"],
} as const satisfies Record<string, readonly string[]>;

export type ToolKind = keyof typeof TOOL_KINDS | "unknown";
export type ToolSide = "call" | "result";

const KIND_BY_NAME: ReadonlyMap<string, ToolKind> = new Map(
  (Object.entries(TOOL_KINDS) as Array<[ToolKind, readonly string[]]>).flatMap(
    ([kind, names]) => names.map((name) => [name, kind] as [string, ToolKind]),
  ),
);

export function toolKindOf(name: string | null | undefined): ToolKind {
  if (!name) return "unknown";
  return KIND_BY_NAME.get(name) ?? "unknown";
}

/** The inline marker for a gap of `n` raw characters. */
export const CUT_MARKER = (n: number): string => `…[${n} chars cut]…`;

/** Splits a cut line at its markers (tests and the eval use it). */
export const CUT_MARKER_PATTERN = /…\[\d+ chars cut\]…/;

/** A tool line: a call or a result. Credence's run boundary is the same predicate. */
export function isToolLine(e: { event_type: string }): boolean {
  return e.event_type === "tool_call" || e.event_type === "tool_result";
}

/** D lines read back when pairing a tool result with its calls. */
export const TOOL_RUN_LOOK_BACK = 16;

/** Repeats are skipped only for tool results at least this long. */
export const REPEAT_MIN_CHARS = 200;

/**
 * Per-line upper bound the historic estimate uses for an excerpted tool line:
 * the largest excerpt any kind sends (command head 300 + tail 300 + 3 × 200).
 * Not a sent-whole threshold.
 */
export const EXCERPT_ESTIMATE_BOUND = 1200;

// ---------------------------------------------------------------------------
// Raw and cut lines

declare const rawBrand: unique symbol;
declare const cutBrand: unique symbol;

/** A line as it is in D. Only this may be cut. */
export type RawLine = SessionEvent & { readonly [rawBrand]: true };
/** A line as it is sent: a cut of exactly one raw line. Never cut again. */
export type CutLine = SessionEvent & { readonly [cutBrand]: true };

type NotCut = SessionEvent & { readonly [cutBrand]?: never };

/** Every cut line, with the raw line it was cut from. */
const cutOrigin = new WeakMap<object, RawLine>();

export function isCutLine(e: object): boolean {
  return cutOrigin.has(e);
}

/** The raw line a sent line was cut from. */
export function rawOf(cut: CutLine): RawLine {
  const raw = cutOrigin.get(cut);
  if (!raw) throw new Error("read-scope: not a cut line");
  return raw;
}

function refuseCut(lines: readonly object[], where: string): void {
  for (const e of lines) {
    if (cutOrigin.has(e)) {
      throw new Error(`read-scope: ${where} was handed an already cut line; cut from raw D only`);
    }
  }
}

/** D lines as raw lines. Throws on a cut line: a cut is never cut again. */
export function asRawLines(events: readonly NotCut[]): RawLine[] {
  refuseCut(events, "asRawLines");
  return events as unknown as RawLine[];
}

function makeCut(raw: RawLine, content: string | null): CutLine {
  const cut = { ...raw, content } as SessionEvent;
  cutOrigin.set(cut, raw);
  return cut as CutLine;
}

/** Today's cut: a silent prefix to the cap. Byte-identical to the old truncation. */
function prefixCut(raw: RawLine, cap: number): CutLine {
  const c = raw.content;
  return makeCut(raw, c && c.length > cap ? c.slice(0, cap) : c);
}

// ---------------------------------------------------------------------------
// Segments: ordered, disjoint raw ranges [start, end)

type Seg = [number, number];

function isHigh(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLow(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Shrink a segment so neither edge splits a surrogate pair. */
function surrogateSafe(text: string, [s, e]: Seg): Seg {
  let start = s;
  let end = e;
  if (start > 0 && start < text.length && isLow(text.charCodeAt(start)) && isHigh(text.charCodeAt(start - 1))) {
    start += 1;
  }
  if (end > 0 && end < text.length && isLow(text.charCodeAt(end)) && isHigh(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return [start, Math.max(start, end)];
}

/** Keep at most `cap` raw characters, from the front of the segment list. */
function capSegments(segs: Seg[], cap: number): Seg[] {
  const out: Seg[] = [];
  let left = Math.max(0, cap);
  for (const [s, e] of segs) {
    if (left <= 0) break;
    const take = Math.min(e - s, left);
    out.push([s, s + take]);
    left -= take;
  }
  return out;
}

/** Raw pieces in order with a marker in every gap, including the ends. */
function renderSegments(text: string, segs: Seg[]): string {
  const safe = segs
    .map((seg) => surrogateSafe(text, seg))
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  let out = "";
  let at = 0;
  for (const [s, e] of safe) {
    const start = Math.max(s, at);
    if (start >= e) continue;
    if (start > at) out += CUT_MARKER(start - at);
    out += text.slice(start, e);
    at = e;
  }
  if (at < text.length) out += CUT_MARKER(text.length - at);
  return out;
}

function headTail(len: number, head: number, tail: number): Seg[] {
  if (len <= head + tail) return [[0, len]];
  return tail > 0 ? [[0, head], [len - tail, len]] : [[0, head]];
}

// ---------------------------------------------------------------------------
// Command results

const COMMAND_HEAD = 300;
const COMMAND_TAIL = 300;
const COMMAND_WHOLE = COMMAND_HEAD + COMMAND_TAIL;
const MIDDLE_LINE_MAX = 200;
const MIDDLE_LINES = 3;
const MIDDLE_PATTERN = /exit code\s*-?\d+|^error|failed/i;
const DIFF_BUDGET = 600;

/** Raw lines of `text` as [start, end) without the newline. */
function rawLineRanges(text: string): Seg[] {
  const out: Seg[] = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) {
      out.push([start, text.length]);
      return out;
    }
    out.push([start, nl]);
    start = nl + 1;
  }
}

function diffSegments(text: string): Seg[] | null {
  const lines = rawLineRanges(text);
  let hunk = false;
  let change = false;
  const keep: Seg[] = [];
  for (const [s, e] of lines) {
    const line = text.slice(s, e);
    if (line.startsWith("@@ ")) {
      hunk = true;
      keep.push([s, e]);
    } else if (line.startsWith("+") || line.startsWith("-")) {
      change = true;
      keep.push([s, e]);
    }
  }
  if (!hunk || !change) return null;
  return capSegments(keep.filter(([s, e]) => e > s), DIFF_BUDGET);
}

function commandResultSegments(text: string): Seg[] {
  const len = text.length;
  if (len <= COMMAND_WHOLE) return [[0, len]];
  const diff = diffSegments(text);
  if (diff) return diff;
  const head = COMMAND_HEAD;
  const tailStart = len - COMMAND_TAIL;
  const middle: Seg[] = [];
  for (const [s, e] of rawLineRanges(text)) {
    if (middle.length >= MIDDLE_LINES) break;
    if (s < head || e > tailStart || e <= s) continue;
    if (!MIDDLE_PATTERN.test(text.slice(s, e))) continue;
    middle.push([s, Math.min(e, s + MIDDLE_LINE_MAX)]);
  }
  return [[0, head], ...middle, [tailStart, len]];
}

// ---------------------------------------------------------------------------
// Edit calls: a position-tracking JSON scan

type JNode =
  | { t: "obj"; entries: Array<{ key: string; keyStart: number; value: JNode }> }
  | { t: "arr"; items: JNode[] }
  /** start/end: the raw characters between the quotes, escapes as in raw. */
  | { t: "str"; start: number; end: number }
  | { t: "other" };

class ScanError extends Error {}

/** Parse JSON from raw text, recording each string value's raw offsets. */
function scanJson(text: string): JNode {
  let i = 0;
  const ws = (): void => {
    while (i < text.length && (text[i] === " " || text[i] === "\n" || text[i] === "\r" || text[i] === "\t")) i++;
  };
  const str = (): { start: number; end: number } => {
    if (text[i] !== '"') throw new ScanError("string");
    const start = ++i;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\") i++;
      i++;
    }
    if (i >= text.length) throw new ScanError("unterminated");
    const end = i++;
    return { start, end };
  };
  const value = (): JNode => {
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const entries: Array<{ key: string; keyStart: number; value: JNode }> = [];
      ws();
      if (text[i] === "}") {
        i++;
        return { t: "obj", entries };
      }
      for (;;) {
        ws();
        const keyStart = i;
        const k = str();
        const key = JSON.parse(text.slice(k.start - 1, k.end + 1)) as string;
        ws();
        if (text[i] !== ":") throw new ScanError("colon");
        i++;
        entries.push({ key, keyStart, value: value() });
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return { t: "obj", entries };
        }
        throw new ScanError("object");
      }
    }
    if (c === "[") {
      i++;
      const items: JNode[] = [];
      ws();
      if (text[i] === "]") {
        i++;
        return { t: "arr", items };
      }
      for (;;) {
        items.push(value());
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return { t: "arr", items };
        }
        throw new ScanError("array");
      }
    }
    if (c === '"') {
      const s = str();
      return { t: "str", start: s.start, end: s.end };
    }
    const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 64));
    if (!m) throw new ScanError("value");
    i += m[0].length;
    return { t: "other" };
  };
  const root = value();
  ws();
  if (i !== text.length) throw new ScanError("trailing");
  return root;
}

function entryOf(node: JNode | undefined, key: string) {
  if (!node || node.t !== "obj") return undefined;
  return node.entries.find((e) => e.key === key);
}

function strOf(node: JNode | undefined, key: string): { start: number; end: number } | null {
  const v = entryOf(node, key)?.value;
  return v && v.t === "str" ? v : null;
}

/** The raw `"<key>":"<value>"` text, when the key holds a string. */
function pathPiece(input: JNode, key: string): Seg | null {
  const entry = entryOf(input, key);
  if (!entry || entry.value.t !== "str") return null;
  return [entry.keyStart, entry.value.end + 1];
}

const EDIT_TOTAL = 600;
const WRITE_HEAD = 400;
const NOTEBOOK_HEAD = 600;

/** Segments of an edit call, or null for the unknown cut. */
function editCallSegments(text: string, name: string | null): Seg[] | null {
  let root: JNode;
  try {
    root = scanJson(text);
  } catch {
    return null;
  }
  const input = entryOf(root, "input")?.value;
  if (!input || input.t !== "obj") return null;
  const prefix = (span: { start: number; end: number }, n: number): Seg => [
    span.start,
    Math.min(span.end, span.start + Math.max(0, n)),
  ];
  const len = (seg: Seg | null): number => (seg ? seg[1] - seg[0] : 0);
  switch (name) {
    case "Edit": {
      const ns = strOf(input, "new_string");
      if (!ns) return null;
      const path = pathPiece(input, "file_path");
      const segs: Seg[] = path ? [path] : [];
      segs.push(prefix(ns, Math.max(1, EDIT_TOTAL - len(path))));
      return segs;
    }
    case "MultiEdit": {
      const edits = entryOf(input, "edits")?.value;
      if (!edits || edits.t !== "arr" || edits.items.length === 0) return null;
      const spans: Array<{ start: number; end: number }> = [];
      for (const item of edits.items) {
        const ns = strOf(item, "new_string");
        if (!ns) return null;
        spans.push(ns);
      }
      const path = pathPiece(input, "file_path");
      const each = Math.max(1, Math.floor((EDIT_TOTAL - len(path)) / spans.length));
      const segs: Seg[] = path ? [path] : [];
      for (const span of spans) segs.push(prefix(span, each));
      return segs;
    }
    case "Write": {
      const content = strOf(input, "content");
      if (!content) return null;
      const path = pathPiece(input, "file_path");
      return [...(path ? [path] : []), prefix(content, WRITE_HEAD)];
    }
    case "NotebookEdit": {
      const source = strOf(input, "new_source");
      if (!source) return null;
      const path = pathPiece(input, "notebook_path");
      return [...(path ? [path] : []), prefix(source, NOTEBOOK_HEAD)];
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Per-kind cuts

const UNKNOWN_HEAD = 400;
const UNKNOWN_TAIL = 200;

function segmentsFor(text: string, kind: ToolKind, side: ToolSide, name: string | null): Seg[] {
  const len = text.length;
  if (side === "call") {
    switch (kind) {
      case "read":
        return headTail(len, 300, 0);
      case "command":
        return headTail(len, 400, 0);
      case "search":
        return headTail(len, 300, 0);
      case "edit": {
        const segs = editCallSegments(text, name);
        if (segs) return segs;
        return headTail(len, UNKNOWN_HEAD, UNKNOWN_TAIL);
      }
      case "fetch":
      case "unknown":
        return headTail(len, UNKNOWN_HEAD, UNKNOWN_TAIL);
    }
  }
  switch (kind) {
    case "read":
      return headTail(len, 600, 0);
    case "edit": {
      // The first line only, at most 200 characters, even when the result is short.
      const nl = text.indexOf("\n");
      const firstLine = nl === -1 ? len : nl;
      return [[0, Math.min(firstLine, 200)]];
    }
    case "command":
      return commandResultSegments(text);
    case "search":
      return headTail(len, 400, 0);
    case "fetch":
    case "unknown":
      return headTail(len, UNKNOWN_HEAD, UNKNOWN_TAIL);
  }
}

/** A tool call's name and id from its raw JSON. */
export function toolCallInfo(content: string | null): { name: string | null; id: string | null } {
  if (!content) return { name: null, id: null };
  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const row = parsed as Record<string, unknown>;
      return {
        name: typeof row.name === "string" ? row.name : null,
        id: typeof row.id === "string" ? row.id : null,
      };
    }
  } catch {
    // Not JSON: no name.
  }
  return { name: null, id: null };
}

/** The call id a tool result names in its metadata (new copies only). */
export function resultIdOf(e: SessionEvent): string | null {
  const meta = e.metadata;
  if (!meta) return null;
  const id = meta.tool_use_id ?? meta.tool_call_id;
  return typeof id === "string" && id ? id : null;
}

/**
 * Cut one tool line of the given kind (excerpts). `name` is the tool's name
 * (the edit-call scan needs it); a call line's own name is read when omitted.
 */
export function cutLine(
  raw: RawLine,
  kind: ToolKind,
  side: ToolSide,
  cap: number,
  name?: string | null,
): CutLine {
  refuseCut([raw], "cutLine");
  const text = raw.content;
  if (!text) return makeCut(raw, text);
  const toolName = name ?? (side === "call" ? toolCallInfo(text).name : null);
  const segs = capSegments(segmentsFor(text, kind, side, toolName), cap);
  const whole = segs.length === 1 && segs[0]![0] === 0 && segs[0]![1] === text.length;
  return makeCut(raw, whole ? text : renderSegments(text, segs));
}

// ---------------------------------------------------------------------------
// Pairing a tool result with its call

/**
 * The tool name of each line in `lines`: a call's own name, a result's paired
 * call's name, null for other lines and for results that cannot be paired.
 * By id when the result carries one; otherwise positional FIFO within a run
 * of tool lines, live only once the run's start is known.
 */
export function pairToolNames(
  before: readonly SessionEvent[],
  lines: readonly SessionEvent[],
): Array<string | null> {
  const all = [...before, ...lines];
  const byId = new Map<string, string | null>();
  for (const e of all) {
    if (e.event_type !== "tool_call") continue;
    const { name, id } = toolCallInfo(e.content);
    if (id && !byId.has(id)) byId.set(id, name);
  }
  let fifo: Array<{ name: string | null; id: string | null }> = [];
  let runStartKnown = before.length < TOOL_RUN_LOOK_BACK;
  const out: Array<string | null> = [];
  all.forEach((e, index) => {
    let name: string | null = null;
    if (!isToolLine(e)) {
      fifo = [];
      runStartKnown = true;
    } else if (e.event_type === "tool_call") {
      const info = toolCallInfo(e.content);
      fifo.push(info);
      name = info.name;
    } else {
      const id = resultIdOf(e);
      if (id) {
        name = byId.has(id) ? byId.get(id)! : null;
        const at = fifo.findIndex((c) => c.id === id);
        if (at !== -1) fifo.splice(at, 1);
      } else if (runStartKnown) {
        name = fifo.shift()?.name ?? null;
      }
    }
    if (index >= before.length) out.push(name);
  });
  return out;
}

/** Each line's tool name by line id, paired once. */
export type ToolNames = ReadonlyMap<string, string | null>;

/**
 * Pair once over contiguous D lines (`before` is up to `TOOL_RUN_LOOK_BACK`
 * lines preceding `lines`) and key the names by line id, so candidates and
 * every evidence or reminder window shape the same raw line as the same kind.
 * A window that holds only some of these lines still reads its names here.
 */
export function toolNamesOf(before: readonly SessionEvent[], lines: readonly SessionEvent[]): ToolNames {
  const names = pairToolNames(before, lines);
  return new Map(lines.map((e, i) => [e.id, names[i] ?? null]));
}

function sideOf(e: SessionEvent): ToolSide {
  return e.event_type === "tool_call" ? "call" : "result";
}

// ---------------------------------------------------------------------------
// The two entry points

export interface PreparedCandidates {
  /** The lines sent, each a cut of its raw line (`rawOf`). */
  send: CutLine[];
  /** Tool results not sent because this plan already sent the same raw text. */
  repeats: number;
  /** Tool lines not sent in `conversation` (still examined). */
  leftOut: number;
  /** Tool lines sent as an excerpt rather than whole. */
  shortened: number;
}

/**
 * Candidates for one plan (one conversation, one run). `lines` is every loaded
 * D line in order, so pairing sees each run's boundaries; `isCandidate` is the
 * eligibility already applied today (window, event types, roles, minimum
 * length), and it is applied to the raw line first. `before` is up to
 * `TOOL_RUN_LOOK_BACK` D lines preceding `lines`. `pairing`, when given, is
 * the conversation's one pairing (`toolNamesOf`), shared with its windows.
 */
export function prepareCandidates(
  lines: readonly RawLine[],
  before: readonly RawLine[],
  scope: ReadScope,
  cap: number,
  isCandidate: (e: RawLine) => boolean = () => true,
  pairing?: ToolNames,
): PreparedCandidates {
  refuseCut(lines, "prepareCandidates");
  refuseCut(before, "prepareCandidates");
  const names = scope === "excerpts" ? (pairing ?? toolNamesOf(before, lines)) : null;
  const seen = new Set<string>();
  const send: CutLine[] = [];
  let repeats = 0;
  let leftOut = 0;
  let shortened = 0;
  lines.forEach((raw) => {
    if (!isCandidate(raw)) return;
    const tool = isToolLine(raw);
    if (tool && scope === "conversation") {
      leftOut += 1;
      return;
    }
    let key: string | null = null;
    if (raw.event_type === "tool_result" && (raw.content?.length ?? 0) >= REPEAT_MIN_CHARS) {
      key = createHash("sha1").update(raw.content!).digest("hex");
      if (seen.has(key)) {
        repeats += 1;
        return;
      }
    }
    let cut: CutLine;
    if (tool && names) {
      const name = names.get(raw.id) ?? null;
      cut = cutLine(raw, toolKindOf(name), sideOf(raw), cap, name);
      if (cut.content !== raw.content) shortened += 1;
    } else {
      cut = prefixCut(raw, cap);
    }
    if (key) seen.add(key);
    send.push(cut);
  });
  return { send, repeats, leftOut, shortened };
}

/**
 * An evidence or reminder window, shaped once from raw lines with the same
 * per-mode shaping as candidates and no repeat skip. In `conversation` its
 * tool lines are left out, so a window may hold fewer than its limit.
 * A window is not contiguous D (lines not sent are missing from it), so in a
 * run pass the conversation's `pairing`; without it the window is paired over
 * `before` and itself.
 */
export function shapeContext(
  lines: readonly RawLine[],
  before: readonly RawLine[],
  scope: ReadScope,
  cap: number,
  pairing?: ToolNames,
): CutLine[] {
  refuseCut(lines, "shapeContext");
  refuseCut(before, "shapeContext");
  if (scope === "conversation") {
    return lines.filter((e) => !isToolLine(e)).map((e) => prefixCut(e, cap));
  }
  if (scope === "all") return lines.map((e) => prefixCut(e, cap));
  const names = pairing ?? toolNamesOf(before, lines);
  return lines.map((raw) => {
    if (!isToolLine(raw)) return prefixCut(raw, cap);
    const name = names.get(raw.id) ?? null;
    return cutLine(raw, toolKindOf(name), sideOf(raw), cap, name);
  });
}

/** The historic estimate's per-line cost (an upper bound: repeats are ignored). */
export function historicLineCost(
  e: { event_type: string; content: string | null },
  scope: ReadScope,
  cap: number,
): number {
  const len = e.content?.length ?? 0;
  if (!isToolLine(e) || scope === "all") return Math.min(len, cap);
  if (scope === "conversation") return 0;
  return Math.min(len, cap, EXCERPT_ESTIMATE_BOUND);
}
