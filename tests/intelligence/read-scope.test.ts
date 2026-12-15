import { describe, it, expect } from "vitest";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import {
  CUT_MARKER,
  CUT_MARKER_PATTERN,
  DEFAULT_READ_SCOPE,
  READ_SCOPES,
  TOOL_KINDS,
  TOOL_RUN_LOOK_BACK,
  asRawLines,
  cutLine,
  historicLineCost,
  isToolLine,
  pairToolNames,
  prepareCandidates,
  rawOf,
  readScopeOf,
  shapeContext,
  toolKindOf,
  toolNamesOf,
  type CutLine,
  type RawLine,
  type ReadScope,
  type ToolKind,
  type ToolSide,
} from "../../src/intelligence/read-scope.js";
import { LOCAL_READ_TOOLS } from "../../src/intelligence/credence.js";
import type { SessionEvent } from "../../src/types/data.js";

// ---------------------------------------------------------------------------
// Helpers

let seq = 0;
function line(
  event_type: SessionEvent["event_type"],
  content: string | null,
  extra: Partial<SessionEvent> = {},
): RawLine {
  seq += 1;
  const e: SessionEvent = {
    id: `e${seq}`,
    mcp_session_id: null,
    client_session_id: "conv-1",
    sequence: seq,
    event_type,
    role:
      event_type === "tool_result" ? "tool" : event_type === "tool_call" ? "assistant" : "user",
    content_type: "text",
    content,
    content_ref: null,
    speaker: null,
    metadata: null,
    created_at: "2026-12-01T00:00:00.000Z",
    occurred_at: null,
  } as SessionEvent;
  return asRawLines([{ ...e, ...extra }])[0]!;
}
const user = (text: string) => line("message", text);
const call = (name: string, input: unknown, id?: string) =>
  line("tool_call", JSON.stringify({ name, input, ...(id ? { id } : {}) }));
const result = (text: string, id?: string) =>
  line("tool_result", text, id ? { metadata: { tool_use_id: id } } : {});

/** Split a cut line at its markers. */
function pieces(text: string): string[] {
  return text.split(new RegExp(CUT_MARKER_PATTERN.source, "g"));
}
function markerTotal(text: string): number {
  let n = 0;
  for (const m of text.matchAll(/…\[(\d+) chars cut\]…/g)) n += Number(m[1]);
  return n;
}
/** Every piece is a substring of raw, in raw order, without overlap. */
function assertCutOf(sent: string, raw: string): number {
  let from = 0;
  let kept = 0;
  for (const piece of pieces(sent)) {
    if (piece === "") continue;
    const at = raw.indexOf(piece, from);
    expect(at, `piece not in raw after ${from}: ${JSON.stringify(piece.slice(0, 40))}`).toBeGreaterThanOrEqual(0);
    from = at + piece.length;
    kept += piece.length;
  }
  return kept;
}

/** The pre-read-scope truncation, kept as the oracle for `all`. */
function truncateForPrompt(events: SessionEvent[], maxContentLength: number): SessionEvent[] {
  return events.map((e) => ({
    ...e,
    content:
      e.content && e.content.length > maxContentLength
        ? e.content.slice(0, maxContentLength)
        : e.content,
  }));
}

/** Seeded PRNG (mulberry32): no new dependency. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomText(r: () => number, max: number): string {
  const n = Math.floor(r() * max);
  const alphabet = [
    () => String.fromCharCode(32 + Math.floor(r() * 95)),
    () => "\x1b[31m",
    () => "\x1b[0m",
    () => "\r\n",
    () => "\n",
    () => "é",
    () => "😀",
    () => "𝔘",
    () => "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=",
    () => "error: exit code 1\n",
    () => "\nFAILED test_db\n",
    () => '"\\"',
  ];
  let s = "";
  while (s.length < n) {
    const pick = r() < 0.7 ? 0 : 1 + Math.floor(r() * (alphabet.length - 1));
    s += alphabet[pick]!();
  }
  return s;
}

function randomToolCall(r: () => number): { name: string; text: string } {
  const names = [...Object.values(TOOL_KINDS).flat(), "mcp__x__y", "Task"];
  const name = names[Math.floor(r() * names.length)]!;
  const path = `C:/dev/app/${randomText(r, 30)}`;
  let input: unknown;
  const shape = r();
  if (name === "MultiEdit") {
    const n = 1 + Math.floor(r() * 4);
    const same = randomText(r, 300);
    input = {
      file_path: path,
      edits: Array.from({ length: n }, () => ({
        old_string: randomText(r, 200),
        new_string: r() < 0.3 ? same : randomText(r, 500),
      })),
    };
  } else if (shape < 0.1) {
    input = randomText(r, 300); // Grok raw-string arguments
  } else {
    input = {
      file_path: path,
      notebook_path: path,
      old_string: randomText(r, 600),
      new_string: randomText(r, 900),
      content: randomText(r, 1500),
      new_source: randomText(r, 1200),
      command: randomText(r, 900),
    };
  }
  return { name, text: JSON.stringify({ name, input, id: `toolu_${Math.floor(r() * 1e6)}` }) };
}

const KINDS: ToolKind[] = ["read", "edit", "command", "search", "fetch", "unknown"];

/** Kept raw characters each kind may send (edit calls: plus their path piece). */
function budget(kind: ToolKind, side: ToolSide): number {
  if (side === "call") {
    return { read: 300, edit: 600 + 200, command: 400, search: 300, fetch: 600, unknown: 600 }[kind];
  }
  return { read: 600, edit: 200, command: 1200, search: 400, fetch: 600, unknown: 600 }[kind];
}

// ---------------------------------------------------------------------------

describe("read scope config", () => {
  it("lists three scopes and reads an unknown value as the default", () => {
    expect(READ_SCOPES).toEqual(["all", "excerpts", "conversation"]);
    expect(readScopeOf({ extraction: { read: "excerpts" } })).toBe("excerpts");
    expect(readScopeOf({ extraction: { read: "conversation" } })).toBe("conversation");
    expect(readScopeOf({ extraction: { read: "everything" } })).toBe(DEFAULT_READ_SCOPE);
    expect(readScopeOf({})).toBe(DEFAULT_READ_SCOPE);
    expect(readScopeOf(undefined)).toBe(DEFAULT_READ_SCOPE);
  });
});

describe("tool kinds", () => {
  it("read ∪ search is credence's LOCAL_READ_TOOLS exactly; fetch stays out", () => {
    const local = new Set<string>([...TOOL_KINDS.read, ...TOOL_KINDS.search]);
    expect([...local].sort()).toEqual([...LOCAL_READ_TOOLS].sort());
    for (const name of TOOL_KINDS.fetch) expect(LOCAL_READ_TOOLS.has(name)).toBe(false);
  });

  it("maps names to kinds; anything else is unknown", () => {
    expect(toolKindOf("Read")).toBe("read");
    expect(toolKindOf("MultiEdit")).toBe("edit");
    expect(toolKindOf("run_terminal_cmd")).toBe("command");
    expect(toolKindOf("list_dir")).toBe("search");
    expect(toolKindOf("WebFetch")).toBe("fetch");
    expect(toolKindOf("mcp__x__y")).toBe("unknown");
    expect(toolKindOf(null)).toBe("unknown");
  });

  it("credence uses the shared tool-line predicate and look-back", () => {
    const src = readFileSync(resolve("src/intelligence/credence.ts"), "utf8");
    expect(src).toMatch(/import \{[^}]*isToolLine[^}]*\} from "\.\/read-scope\.js"/);
    expect(src).toMatch(/TOOL_RUN_LOOK_BACK/);
    expect(src).not.toMatch(/const LOOK_BACK = \d+/);
    expect(isToolLine({ event_type: "tool_call" })).toBe(true);
    expect(isToolLine({ event_type: "tool_result" })).toBe(true);
    expect(isToolLine({ event_type: "message" })).toBe(false);
    expect(TOOL_RUN_LOOK_BACK).toBe(16);
  });
});

describe("cut once: raw and cut lines", () => {
  it("prepareCandidates, shapeContext, cutLine and asRawLines throw on a cut line", () => {
    const raw = result("x".repeat(3000));
    const cut = cutLine(raw, "read", "result", 2000);
    expect(rawOf(cut)).toBe(raw);
    const asRaw = cut as unknown as RawLine;
    expect(() => prepareCandidates([asRaw], [], "all", 2000)).toThrow(/already cut/);
    expect(() => prepareCandidates([], [asRaw], "excerpts", 2000)).toThrow(/already cut/);
    expect(() => shapeContext([asRaw], [], "all", 2000)).toThrow(/already cut/);
    expect(() => cutLine(asRaw, "read", "result", 2000)).toThrow(/already cut/);
    expect(() => asRawLines([cut as unknown as SessionEvent])).toThrow(/already cut/);
  });

  it("a CutLine cannot be passed where a RawLine is required (type test)", () => {
    const dir = mkdtempSync(join(tmpdir(), "read-scope-types-"));
    try {
      const mod = resolve("src/intelligence/read-scope.ts").replace(/\\/g, "/").replace(/\.ts$/, ".js");
      const body = (directive: string) =>
        `import { cutLine, shapeContext, type CutLine, type RawLine } from "${mod}";\n` +
        `declare const cut: CutLine;\n` +
        `declare const raw: RawLine;\n` +
        `cutLine(raw, "read", "result", 10);\n` +
        `${directive}\ncutLine(cut, "read", "result", 10);\n` +
        `${directive}\nshapeContext([cut], [], "all", 10);\n`;
      const diagnostics = (text: string): string[] => {
        const file = join(dir, `t${Math.random().toString(36).slice(2)}.mts`);
        writeFileSync(file, text);
        const program = ts.createProgram([file], {
          strict: true,
          noEmit: true,
          module: ts.ModuleKind.Node16,
          moduleResolution: ts.ModuleResolutionKind.Node16,
          target: ts.ScriptTarget.ES2022,
          types: ["node"],
          skipLibCheck: true,
        });
        return ts
          .getPreEmitDiagnostics(program)
          .filter((d) => d.file?.fileName.replace(/\\/g, "/") === file.replace(/\\/g, "/"))
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
      };
      // With the directive: compiles (an unused @ts-expect-error would be an error).
      expect(diagnostics(body("// @ts-expect-error a cut line is not raw"))).toEqual([]);
      // Without it: both calls are type errors.
      expect(diagnostics(body("")).length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("cutLine: per-kind shape and size", () => {
  it("read result: head 600; sent whole at 600, cut at 601", () => {
    const whole = result("r".repeat(600));
    expect(cutLine(whole, "read", "result", 2000).content).toBe("r".repeat(600));
    const cut = cutLine(result("r".repeat(601)), "read", "result", 2000).content!;
    expect(cut).toBe("r".repeat(600) + CUT_MARKER(1));
  });

  it("command result: sent whole at 600, head + tail at 601; middle lines only above 600", () => {
    const at600 = "a".repeat(300) + "\nerror: boom\n" + "b".repeat(287);
    expect(at600.length).toBe(600);
    expect(cutLine(result(at600), "command", "result", 2000).content).toBe(at600);
    const at601 = "h".repeat(300) + "m" + "t".repeat(300);
    expect(cutLine(result(at601), "command", "result", 2000).content).toBe(
      "h".repeat(300) + CUT_MARKER(1) + "t".repeat(300),
    );
    const err = "error: db port 5433 refused";
    const long = "h".repeat(400) + "\n" + err + "\n" + "z".repeat(400);
    const sent = cutLine(result(long), "command", "result", 2000).content!;
    expect(sent).toContain(err);
    expect(pieces(sent)).toEqual(["h".repeat(300), err, "z".repeat(300)]);
  });

  it("command middle lines: wholly inside the middle, ≤ 200-char prefix, at most 3, raw order", () => {
    // A line straddling the head (251–598) is not selected, not even its part past the head.
    const straddle = "x".repeat(250) + "\nerror: migration 0042 failed " + "q".repeat(318) + "\n";
    const text1 = straddle + "y".repeat(800);
    const sent1 = cutLine(result(text1), "command", "result", 2000).content!;
    expect(pieces(sent1)).toEqual([text1.slice(0, 300), text1.slice(-300)]);
    // A 230-char error line in the middle is sent as a 200-char prefix.
    const longErr = "error: " + "e".repeat(223);
    expect(longErr.length).toBe(230);
    const text2 = "a".repeat(400) + "\n" + longErr + "\n" + "b".repeat(400);
    const sent2 = pieces(cutLine(result(text2), "command", "result", 2000).content!);
    expect(sent2[1]).toBe(longErr.slice(0, 200));
    // At most 3, the first 3 in raw order.
    const errs = ["error: one", "two failed", "exit code 2 here", "error: four"];
    const text3 = "a".repeat(400) + "\n" + errs.join("\n") + "\n" + "b".repeat(400);
    const sent3 = pieces(cutLine(result(text3), "command", "result", 2000).content!);
    expect(sent3.slice(1, 4)).toEqual(errs.slice(0, 3));
    expect(sent3.length).toBe(5);
    // A line touching the tail is not selected.
    const text4 = "a".repeat(400) + "\n" + "b".repeat(200) + "\nerror: at the tail";
    expect(pieces(cutLine(result(text4), "command", "result", 2000).content!).length).toBe(2);
  });

  it("command result that is a unified diff keeps @@ and +/- lines, 600 total", () => {
    const ctx = " unchanged context line that is long enough to matter".repeat(3);
    const diff = [
      "diff --git a/x b/x",
      "@@ -1,3 +1,3 @@",
      ctx,
      "-const port = 5432;",
      "+const port = 5433;",
      ctx,
      ctx,
      ctx,
      ctx,
    ].join("\n");
    expect(diff.length).toBeGreaterThan(600);
    const sent = cutLine(result(diff), "command", "result", 2000).content!;
    expect(pieces(sent).filter(Boolean)).toEqual([
      "@@ -1,3 +1,3 @@",
      "-const port = 5432;",
      "+const port = 5433;",
    ]);
  });

  it("search result head 400; fetch and unknown head 400 + tail 200", () => {
    const text = "s".repeat(500) + "T".repeat(300);
    expect(pieces(cutLine(result(text), "search", "result", 2000).content!)).toEqual(["s".repeat(400), ""]);
    for (const kind of ["fetch", "unknown"] as const) {
      expect(pieces(cutLine(result(text), kind, "result", 2000).content!)).toEqual([
        "s".repeat(400),
        "T".repeat(200),
      ]);
    }
  });

  it("edit result: the first line only, at most 200, even when the whole result is short", () => {
    const short = result("Applied 2 edits\nline two\nline three");
    expect(cutLine(short, "edit", "result", 2000).content).toBe(
      "Applied 2 edits" + CUT_MARKER("\nline two\nline three".length),
    );
    const one = result("The file C:/dev/app/x.ts has been updated.");
    expect(cutLine(one, "edit", "result", 2000).content).toBe("The file C:/dev/app/x.ts has been updated.");
    const long = result("u".repeat(250));
    expect(cutLine(long, "edit", "result", 2000).content).toBe("u".repeat(200) + CUT_MARKER(50));
  });

  it("calls: read 300, command 400, search 300, fetch/unknown head 400 + tail 200", () => {
    const c = (name: string) => call(name, { x: "q".repeat(1500) });
    const kept = (kind: ToolKind, name: string) =>
      pieces(cutLine(c(name), kind, "call", 2000).content!).join("").length;
    expect(kept("read", "Read")).toBe(300);
    expect(kept("command", "Bash")).toBe(400);
    expect(kept("search", "Grep")).toBe(300);
    expect(kept("fetch", "WebFetch")).toBe(600);
    expect(kept("unknown", "Task")).toBe(600);
  });

  it("a cap smaller than the budget keeps a prefix of the excerpt, with a marker", () => {
    const text = "h".repeat(400) + "\nerror: x\n" + "t".repeat(400);
    const sent = cutLine(result(text), "command", "result", 250).content!;
    expect(sent).toBe("h".repeat(250) + CUT_MARKER(text.length - 250));
    const r = cutLine(result("r".repeat(601)), "read", "result", 100).content!;
    expect(r).toBe("r".repeat(100) + CUT_MARKER(501));
  });
});

describe("edit calls: the value-span scan", () => {
  const sent = (raw: RawLine) => cutLine(raw, "edit", "call", 2000).content!;

  it("Edit: path piece then a prefix of new_string; old_string never sent", () => {
    const raw = call("Edit", {
      file_path: "C:/dev/app/db.ts",
      old_string: "const port = 5432;",
      new_string: "const port = 5433;",
    });
    const p = pieces(sent(raw)).filter(Boolean);
    expect(p).toEqual(['"file_path":"C:/dev/app/db.ts"', "const port = 5433;"]);
    expect(sent(raw)).not.toContain("5432");
  });

  it("Edit: new_string within 600 total", () => {
    const path = '"file_path":"C:/dev/app/a.ts"';
    const raw = call("Edit", { file_path: "C:/dev/app/a.ts", old_string: "o", new_string: "n".repeat(900) });
    const p = pieces(sent(raw)).filter(Boolean);
    expect(p[0]).toBe(path);
    expect(p[1]).toBe("n".repeat(600 - path.length));
  });

  it("MultiEdit: two identical new_strings map to two disjoint spans; every edit is sent", () => {
    const raw = call("MultiEdit", {
      file_path: "C:/dev/app/a.ts",
      edits: [
        { old_string: "a", new_string: "SAME" },
        { old_string: "b", new_string: "other" },
        { old_string: "c", new_string: "SAME" },
      ],
    });
    const p = pieces(sent(raw)).filter(Boolean);
    expect(p).toEqual(['"file_path":"C:/dev/app/a.ts"', "SAME", "other", "SAME"]);
    assertCutOf(sent(raw), raw.content!);
  });

  it("MultiEdit splits the remaining 600 equally", () => {
    const path = '"file_path":"C:/dev/app/a.ts"';
    const raw = call("MultiEdit", {
      file_path: "C:/dev/app/a.ts",
      edits: [
        { old_string: "a", new_string: "x".repeat(500) },
        { old_string: "b", new_string: "y".repeat(500) },
      ],
    });
    const each = Math.floor((600 - path.length) / 2);
    expect(pieces(sent(raw)).filter(Boolean)).toEqual([path, "x".repeat(each), "y".repeat(each)]);
  });

  it("Write: path + head 400 of content; NotebookEdit: notebook_path + head 600 of new_source", () => {
    const w = call("Write", { file_path: "C:/dev/app/w.ts", content: "c".repeat(1000) });
    expect(pieces(sent(w)).filter(Boolean)).toEqual(['"file_path":"C:/dev/app/w.ts"', "c".repeat(400)]);
    const nb = call("NotebookEdit", { notebook_path: "C:/dev/app/n.ipynb", new_source: "s".repeat(900) });
    expect(pieces(sent(nb)).filter(Boolean)).toEqual(['"notebook_path":"C:/dev/app/n.ipynb"', "s".repeat(600)]);
  });

  it("escaped quotes and backslashes stay as they are in raw", () => {
    const raw = call("Edit", {
      file_path: "C:\\dev\\app\\q.ts",
      old_string: "x",
      new_string: 'say "hi" \\ there',
    });
    const p = pieces(sent(raw)).filter(Boolean);
    expect(p[1]).toBe('say \\"hi\\" \\\\ there');
    assertCutOf(sent(raw), raw.content!);
  });

  it("a missing key, a non-string value or a non-object input falls to the unknown cut", () => {
    const unknownOf = (raw: RawLine) => cutLine(raw, "unknown", "call", 2000).content;
    const cases = [
      call("Edit", { file_path: "C:/dev/app/a.ts", old_string: "x".repeat(700) }),
      call("Edit", { file_path: "C:/dev/app/a.ts", new_string: 42, pad: "p".repeat(700) }),
      call("Write", "raw string arguments ".repeat(40)),
      call("MultiEdit", { file_path: "C:/dev/app/a.ts", edits: [{ new_string: "a" }, { old_string: "b".repeat(700) }] }),
      call("apply_patch", { patch: "*** Begin Patch\n" + "p".repeat(900) }),
    ];
    for (const raw of cases) expect(sent(raw)).toBe(unknownOf(raw));
  });
});

describe("substring invariant (seeded property test)", () => {
  it("every piece of every cut is a substring of raw, in order, within budget and cap", () => {
    const r = rng(20261215);
    let checked = 0;
    for (let i = 0; i < 1200; i++) {
      const isCall = r() < 0.4;
      const text = isCall ? randomToolCall(r).text : randomText(r, 4000);
      const raw = isCall ? line("tool_call", text) : line("tool_result", text);
      for (const kind of KINDS) {
        const side: ToolSide = isCall ? "call" : "result";
        const cap = [50, 150, 310, 500, 1200, 2000][Math.floor(r() * 6)]!;
        const out = cutLine(raw, kind, side, cap).content!;
        const kept = assertCutOf(out, text);
        expect(kept).toBeLessThanOrEqual(cap);
        expect(kept).toBeLessThanOrEqual(budget(kind, side));
        // Kept characters plus every marker's count is the raw length.
        expect(kept + markerTotal(out)).toBe(text.length);
        // No cut splits a surrogate pair.
        for (const piece of pieces(out)) {
          if (!piece) continue;
          const first = piece.charCodeAt(0);
          const last = piece.charCodeAt(piece.length - 1);
          expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
          expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
        }
        checked += 1;
      }
    }
    expect(checked).toBe(1200 * KINDS.length);
  });

  it("windows included: a simulated walk cuts every candidate and window line once, from raw", () => {
    const r = rng(42);
    for (let conv = 0; conv < 150; conv++) {
      const d: RawLine[] = [];
      const n = 20 + Math.floor(r() * 60);
      for (let i = 0; i < n; i++) {
        const p = r();
        if (p < 0.3) d.push(user(randomText(r, 2500)));
        else if (p < 0.6) {
          const c = randomToolCall(r);
          d.push(line("tool_call", c.text));
        } else d.push(result(randomText(r, 4000)));
      }
      // A few exact repeats.
      d.push(result(d.find((e) => e.event_type === "tool_result")?.content ?? "x".repeat(300)));
      const cap = [310, 500, 2000][Math.floor(r() * 3)]!;
      const scope = READ_SCOPES[Math.floor(r() * 3)]!;
      const split = Math.floor(n / 3);
      const dbBefore = d.slice(0, split);
      const loaded = d.slice(split);
      const { send } = prepareCandidates(loaded, dbBefore.slice(-TOOL_RUN_LOOK_BACK), scope, cap);
      const dbEvidenceRaw = dbBefore.slice(-8);
      const earlierThisRun: RawLine[] = [];
      const check = (sentLines: CutLine[]) => {
        for (const s of sentLines) {
          const raw = rawOf(s);
          expect(d).toContain(raw);
          if (s.content) assertCutOf(s.content, raw.content!);
        }
      };
      check(send);
      for (let at = 0; at < send.length; at += 5) {
        const chunk = send.slice(at, at + 5);
        const window = shapeContext(
          [...dbEvidenceRaw, ...earlierThisRun].slice(-8),
          dbBefore.slice(-8 - TOOL_RUN_LOOK_BACK, -8),
          scope,
          cap,
        );
        check(window);
        const reminder = shapeContext([...dbBefore.slice(-4), ...earlierThisRun].slice(-12), [], scope, cap);
        check(reminder);
        earlierThisRun.push(...chunk.map(rawOf));
      }
    }
  });
});

describe("all: byte-identical to the old truncation, minus repeats", () => {
  it("prepared candidates equal truncateForPrompt for random lines", () => {
    const r = rng(7);
    for (let i = 0; i < 200; i++) {
      const lines: RawLine[] = [];
      const n = 1 + Math.floor(r() * 30);
      for (let j = 0; j < n; j++) {
        const p = r();
        const text = randomText(r, 3000);
        lines.push(
          p < 0.4 ? user(text) : p < 0.7 ? line("tool_call", randomToolCall(r).text) : result(text),
        );
      }
      const cap = [10, 500, 2000][Math.floor(r() * 3)]!;
      const { send, repeats } = prepareCandidates(lines, [], "all", cap);
      expect(repeats).toBe(0);
      expect(JSON.stringify(send)).toBe(JSON.stringify(truncateForPrompt(lines, cap)));
      expect(JSON.stringify(shapeContext(lines, [], "all", cap))).toBe(
        JSON.stringify(truncateForPrompt(lines, cap)),
      );
    }
  });

  it("an exact repeat of a tool result is not sent; the rest is still the old output", () => {
    const out = "o".repeat(300);
    const lines = [user("run the tests please"), result(out), user("again"), result(out)];
    const { send, repeats } = prepareCandidates(lines, [], "all", 2000);
    expect(repeats).toBe(1);
    expect(JSON.stringify(send)).toBe(JSON.stringify(truncateForPrompt(lines.slice(0, 3), 2000)));
  });
});

describe("repeats", () => {
  it("only tool results of ≥ 200 raw characters, keyed on raw text; the first is sent", () => {
    const short = "s".repeat(199);
    const long = "l".repeat(200);
    const lines = [result(short), result(short), result(long), result(long), user(long), user(long)];
    const { send, repeats } = prepareCandidates(lines, [], "excerpts", 2000);
    expect(repeats).toBe(1);
    expect(send.map((s) => rawOf(s))).toEqual([lines[0], lines[1], lines[2], lines[4], lines[5]]);
  });

  it("the key is the raw text: same first 2000 characters but different raw is not a repeat", () => {
    const a = "x".repeat(2500) + "A";
    const b = "x".repeat(2500) + "B";
    const { repeats } = prepareCandidates([result(a), result(b)], [], "all", 2000);
    expect(repeats).toBe(0);
  });

  it("nothing from D before through, and not across conversations (one plan each)", () => {
    const out = "o".repeat(400);
    const earlier = [result(out)];
    const now = [result(out)];
    expect(prepareCandidates(now, earlier, "excerpts", 2000).repeats).toBe(0);
    // A second plan (another conversation) has its own seen set.
    expect(prepareCandidates([result(out)], [], "all", 2000).repeats).toBe(0);
  });

  it("not from left-out or ineligible lines", () => {
    const out = "o".repeat(400);
    const first = result(out);
    const second = result(out);
    const { send, repeats } = prepareCandidates([first, second], [], "excerpts", 2000, (e) => e !== first);
    expect(repeats).toBe(0);
    expect(send.map(rawOf)).toEqual([second]);
    const conv = prepareCandidates([first, second], [], "conversation", 2000);
    expect(conv.leftOut).toBe(2);
    expect(conv.repeats).toBe(0);
    expect(conv.send).toEqual([]);
  });
});

describe("conversation scope", () => {
  it("tool lines are left out of candidates and windows; messages as today", () => {
    const lines = [user("u".repeat(2500)), call("Read", { file_path: "C:/dev/app/a.ts" }), result("r".repeat(800))];
    const { send, leftOut } = prepareCandidates(lines, [], "conversation", 2000);
    expect(leftOut).toBe(2);
    expect(send.map((s) => s.content)).toEqual(["u".repeat(2000)]);
    expect(shapeContext(lines, [], "conversation", 2000).map(rawOf)).toEqual([lines[0]]);
  });
});

describe("excerpts counts", () => {
  it("counts tool lines sent shortened", () => {
    const lines = [result("short"), result("r".repeat(800)), user("m".repeat(2500))];
    const { shortened, send } = prepareCandidates(lines, [], "excerpts", 2000);
    expect(shortened).toBe(1);
    expect(send[2]!.content).toBe("m".repeat(2000));
  });
});

describe("pairing a tool result with its call", () => {
  it("by id, wherever the call is in view; the matched call leaves the FIFO", () => {
    const lines = [
      user("look at these"),
      call("Read", { file_path: "a" }, "t1"),
      call("Bash", { command: "ls" }, "t2"),
      result("bash out", "t2"),
      result("read out", "t1"),
    ];
    expect(pairToolNames([], lines)).toEqual([null, "Read", "Bash", "Bash", "Read"]);
  });

  it("an id with no call in view is unknown (no positional guess)", () => {
    const lines = [user("x"), call("Read", { file_path: "a" }), result("out", "missing")];
    expect(pairToolNames([], lines)[2]).toBeNull();
  });

  it("FIFO within a run; a dropped image-only result shifts pairings only to the run's end", () => {
    // No ids. Read, Bash calls; (Read's image result dropped); Bash result;
    // Grep call/result; Bash call/result. Then a message, then a new run.
    const lines = [
      user("check it"),
      call("Read", { file_path: "img.png" }),
      call("Bash", { command: "npm test" }),
      result("bash result"),
      call("Grep", { pattern: "x" }),
      result("grep result"),
      call("Bash", { command: "ls" }),
      result("ls result"),
      user("thanks"),
      call("Read", { file_path: "a.ts" }),
      result("read result"),
    ];
    const names = pairToolNames([], lines);
    expect(names[3]).toBe("Read");
    expect(names[5]).toBe("Bash");
    expect(names[7]).toBe("Grep");
    // Reset at the non-tool line: the next run pairs correctly.
    expect(names[10]).toBe("Read");
  });

  it("unknown until the run's start is known; live at conversation start", () => {
    const toolRun = Array.from({ length: TOOL_RUN_LOOK_BACK }, (_, i) =>
      i % 2 === 0 ? call("Read", { file_path: `f${i}` }) : result(`r${i}`),
    );
    const lines = [call("Bash", { command: "ls" }), result("ls out")];
    // A full look-back of tool lines: the run's start is unknown.
    expect(pairToolNames(toolRun, lines)).toEqual(["Bash", null]);
    // A shorter look-back is the conversation start.
    expect(pairToolNames(toolRun.slice(0, 4), lines)).toEqual(["Bash", "Bash"]);
    // A non-tool line in the look-back marks the start.
    expect(pairToolNames([...toolRun.slice(1), user("go")], lines)).toEqual(["Bash", "Bash"]);
  });

  it("excerpts shape a paired result by its call's kind", () => {
    const text = "h".repeat(400) + "M".repeat(300) + "t".repeat(400);
    const lines = [user("run"), call("Bash", { command: "npm test" }), result(text)];
    const { send } = prepareCandidates(lines, [], "excerpts", 2000);
    expect(pieces(send[2]!.content!)).toEqual(["h".repeat(300), "t".repeat(300)]);
    const asRead = prepareCandidates([user("r"), call("Read", { file_path: "a" }), result(text)], [], "excerpts", 2000);
    expect(pieces(asRead.send[2]!.content!)).toEqual([text.slice(0, 600), ""]);
  });
});

describe("one pairing for candidates and windows", () => {
  it("toolNamesOf keys pairToolNames by line id", () => {
    const lines = [user("go"), call("Read", { file_path: "a" }), result("read out"), call("Bash", { command: "ls" }, "b1"), result("ls out", "b1")];
    const names = toolNamesOf([], lines);
    expect(lines.map((e) => names.get(e.id))).toEqual(pairToolNames([], lines));
  });

  it("a window with lines missing reads its kinds from the pairing, not from its own gaps", () => {
    const text = "h".repeat(400) + "M".repeat(400) + "t".repeat(400);
    const d = [user("go on"), call("Grep", { pattern: "x" }), user("ok"), call("Bash", { command: "npm test" }), result(text)];
    const pairing = toolNamesOf([], d);
    // The window lacks "ok", so paired over itself the result would take Grep.
    const window = [d[0]!, d[1]!, d[3]!, d[4]!];
    const own = shapeContext(window, [], "excerpts", 2000).at(-1)!.content!;
    const shared = shapeContext(window, [], "excerpts", 2000, pairing).at(-1)!.content!;
    expect(own.split(CUT_MARKER_PATTERN)).toEqual(["h".repeat(400), ""]);
    expect(shared.split(CUT_MARKER_PATTERN)).toEqual(["h".repeat(300), "t".repeat(300)]);
    const candidate = prepareCandidates(d, [], "excerpts", 2000, () => true, pairing).send.at(-1)!.content;
    expect(shared).toBe(candidate);
  });
});

describe("historic cost per scope", () => {
  it("all as today; excerpts tool lines bounded by 1200; conversation tool lines 0", () => {
    const tool = { event_type: "tool_result", content: "x".repeat(5000) };
    const msg = { event_type: "message", content: "x".repeat(5000) };
    const costs = (scope: ReadScope) => [historicLineCost(tool, scope, 2000), historicLineCost(msg, scope, 2000)];
    expect(costs("all")).toEqual([2000, 2000]);
    expect(costs("excerpts")).toEqual([1200, 2000]);
    expect(costs("conversation")).toEqual([0, 2000]);
    expect(historicLineCost({ event_type: "tool_call", content: "x".repeat(500) }, "excerpts", 2000)).toBe(500);
  });
});
