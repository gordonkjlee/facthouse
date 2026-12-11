import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDatabase, openDatabase, type Db } from "../../src/db/connection.js";
import { applySchema, getSchemaVersion } from "../../src/db/schema.js";
import { countCopySkips, getCopySkip } from "../../src/db/copy-skips.js";
import { getStats } from "../../src/db/stats.js";
import { formatStats } from "../../src/cli/query.js";
import { storeConfigPath } from "../../src/config.js";
import {
  CLASSIFY_MAX_BYTES,
  classifyClaudeCodeHead,
  isAutomatedEntrypoint,
  reportUnrecognisedEntrypoint,
  resetReportedEntrypoints,
} from "../../src/sources/automated.js";
import { copyClaudeCodeFile } from "../../src/sources/claude-code.js";
import { RELIST_EVERY_MS, RELIST_EVERY_PASSES, copySources, createCopyPassCache } from "../../src/sources/copy.js";
import * as fs from "node:fs";
import { encodeProjectDir, resolveSources } from "../../src/sources/resolve.js";

// Synthetic machine: a Windows user "alex"; nothing here is real data.
const ALEX_TEMP = "C:\\Users\\alex\\AppData\\Local\\Temp";
const TMP = { tmpDirs: [ALEX_TEMP] };

const line = (o: Record<string, unknown>) => `${JSON.stringify(o)}\n`;
/** What Claude Code writes before the first spoken line: no entrypoint. */
const META =
  line({ type: "api-request-route", route: "x" }) + line({ type: "queue-operation", op: "enqueue" });
const spoken = (
  text: string,
  extra: Record<string, unknown> = {},
  type: "user" | "assistant" = "user",
) =>
  line({
    type,
    sessionId: "s1",
    cwd: "C:\\dev\\app",
    ...extra,
    message: { role: type, content: text },
  });

/** A queue-operation line as Claude Code writes one: it repeats the prompt. */
const queueOp = (prompt: string) =>
  line({ type: "queue-operation", operation: "enqueue", timestamp: "2026-12-11T00:00:00Z", content: prompt });
/** A user line in the key order Claude Code 2.1.346 writes: the deciding keys after the message. */
const realOrderUserLine = (prompt: string, entrypoint: string) =>
  line({
    parentUuid: null,
    isSidechain: false,
    promptId: "p1",
    type: "user",
    message: { role: "user", content: prompt },
    uuid: "u1",
    timestamp: "2026-12-11T00:00:00Z",
    userType: "external",
    entrypoint,
    cwd: "C:\\dev\\app",
    sessionId: "s1",
  });

let root: string;
const file = (name: string, body: string) => {
  const p = path.join(root, name);
  writeFileSync(p, body);
  return p;
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "facthouse-automated-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("isAutomatedEntrypoint", () => {
  it("knows the program-started values and nothing else", () => {
    for (const v of ["sdk-cli", "sdk-ts", "sdk-py", "claude-code-github-action"]) {
      expect(isAutomatedEntrypoint(v)).toBe(true);
    }
    for (const v of ["cli", "claude-vscode", "claude-desktop", "something-new", ""]) {
      expect(isAutomatedEntrypoint(v)).toBe(false);
    }
  });
});

describe("classifyClaudeCodeHead", () => {
  it("passes over metadata and decides on the first line with an entrypoint", () => {
    const p = file("a.jsonl", META + spoken("go", { entrypoint: "sdk-cli" }));
    expect(classifyClaudeCodeHead(p, TMP)).toEqual({
      kind: "automated",
      reason: "entrypoint",
      marker: "sdk-cli",
    });
  });

  it("treats cli, the editor and desktop surfaces as a person", () => {
    for (const v of ["cli", "claude-vscode", "claude-desktop"]) {
      const p = file(`${v}.jsonl`, META + spoken("hi", { entrypoint: v }));
      expect(classifyClaudeCodeHead(p, TMP)).toEqual({ kind: "interactive" });
    }
  });

  it("copies an unknown surface as a person's but names it, so drift shows", () => {
    const p = file("new.jsonl", META + spoken("hi", { entrypoint: "brand-new-surface" }));
    expect(classifyClaudeCodeHead(p, TMP)).toEqual({
      kind: "interactive",
      unrecognised: "brand-new-surface",
    });
  });

  it("falls back to where the run happened when no line has an entrypoint", () => {
    const temp = file("t.jsonl", META + spoken("go", { cwd: `${ALEX_TEMP}\\job-7` }));
    expect(classifyClaudeCodeHead(temp, TMP)).toEqual({
      kind: "automated",
      reason: "temp-folder",
      marker: null,
    });
    const real = file("r.jsonl", META + spoken("hi"));
    expect(classifyClaudeCodeHead(real, TMP)).toEqual({ kind: "interactive" });
    const assistant = file("as.jsonl", META + spoken("ok", { cwd: "/tmp/x" }, "assistant"));
    expect(classifyClaudeCodeHead(assistant, TMP).kind).toBe("automated");
  });

  it("an entrypoint wins over a temp folder", () => {
    const p = file("w.jsonl", META + spoken("hi", { entrypoint: "cli", cwd: `${ALEX_TEMP}\\scratch` }));
    expect(classifyClaudeCodeHead(p, TMP)).toEqual({ kind: "interactive" });
  });

  it("is undecided while nothing has been spoken, and for a missing file", () => {
    expect(classifyClaudeCodeHead(file("m.jsonl", META), TMP)).toEqual({ kind: "undecided" });
    expect(classifyClaudeCodeHead(file("e.jsonl", ""), TMP)).toEqual({ kind: "undecided" });
    expect(classifyClaudeCodeHead(path.join(root, "nope.jsonl"), TMP)).toEqual({
      kind: "undecided",
      retry: true,
    });
  });

  it("reads a last line with no newline", () => {
    const p = file("n.jsonl", META + JSON.stringify({ type: "user", entrypoint: "sdk-ts" }));
    expect(classifyClaudeCodeHead(p, TMP).kind).toBe("automated");
  });

  it("copies a long head of metadata as before rather than drop it", () => {
    const filler = line({ type: "queue-operation", pad: "x".repeat(1000) });
    const cap = 64 * 1024;
    const p = file("long.jsonl", filler.repeat(Math.ceil(cap / filler.length) + 2));
    expect(classifyClaudeCodeHead(p, { ...TMP, maxBytes: cap })).toEqual({ kind: "interactive" });
    expect(CLASSIFY_MAX_BYTES).toBeGreaterThan(cap);
  });

  it("decides across an 8 KB read boundary inside a multi-byte character", () => {
    const tail = line({ type: "user", entrypoint: "sdk-cli", note: "café" });
    const before = Buffer.byteLength(tail.slice(0, tail.indexOf("é")));
    for (const at of [8190, 8191, 8192]) {
      const p = file(`b${at}.jsonl`, "x".repeat(at - before - 1) + "\n" + tail);
      expect(classifyClaudeCodeHead(p, TMP).kind).toBe("automated");
    }
  });
});

// ---------------------------------------------------------------------------
// The copy step.

let db: Db;
let home: string;
beforeEach(async () => {
  db = await openDatabase(":memory:");
  await applySchema(db);
  home = path.join(root, ".claude");
});
afterEach(async () => {
  await closeDatabase(db);
});

function transcript(cwd: string, name: string, body: string): string {
  const dir = path.join(home, "projects", encodeProjectDir(cwd));
  mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  writeFileSync(p, body);
  return p;
}

const eventCount = async () =>
  Number(((await db.prepare(`SELECT COUNT(*) AS n FROM session_events`).get()) as { n: number }).n);

describe("copy skips automated runs", () => {
  it("copies a person's conversation and skips a script run, whole home", async () => {
    transcript("C:\\dev\\app", "person.jsonl", META + spoken("I prefer dark mode", { entrypoint: "cli" }));
    const bot = transcript(
      "C:\\dev\\app",
      "script.jsonl",
      META + spoken("Summarise: Alex lives in Lisbon", { entrypoint: "sdk-cli" }),
    );
    const result = await copySources(db, [{ kind: "claude-code", home }]);
    expect(result.events_inserted).toBe(1);
    expect(result.runs_skipped_automated).toBe(1);
    const skip = await getCopySkip(db, "claude-code", "script");
    expect(skip).toMatchObject({ reason: "entrypoint", marker: "sdk-cli", path: path.resolve(bot) });
    const contents = (await db.prepare(`SELECT content FROM session_events`).all()) as Array<{
      content: string;
    }>;
    expect(contents.map((r) => r.content).join(" ")).not.toContain("Lisbon");
    // No watermark: nothing of the skipped file is in the store.
    expect(
      await db.prepare(`SELECT 1 FROM source_watermarks WHERE path = ?`).get(path.resolve(bot)),
    ).toBeUndefined();
  });

  it("does not decide a skipped file again, and does not count it twice", async () => {
    const bot = transcript("C:\\dev\\app", "script.jsonl", META + spoken("go", { entrypoint: "sdk-ts" }));
    await copySources(db, [{ kind: "claude-code", home }]);
    // Rewritten so its head now reads as a person: a re-check would copy it.
    writeFileSync(bot, META + spoken("now a person", { entrypoint: "cli" }));
    const again = await copySources(db, [{ kind: "claude-code", home }]);
    expect(again.runs_skipped_automated).toBe(0);
    expect(again.events_inserted).toBe(0);
    expect(await countCopySkips(db)).toBe(1);
  });

  it("waits for the first spoken line before deciding, then copies a person", async () => {
    const p = transcript("C:\\dev\\app", "new.jsonl", META);
    const first = await copySources(db, [{ kind: "claude-code", home }]);
    expect(first.events_inserted).toBe(0);
    expect(await countCopySkips(db)).toBe(0);
    appendFileSync(p, spoken("hello", { entrypoint: "cli" }));
    const second = await copySources(db, [{ kind: "claude-code", home }]);
    expect(second.events_inserted).toBe(1);
  });

  it("keeps copying a file this store had already started, whatever its head says", async () => {
    const p = transcript("C:\\dev\\app", "old.jsonl", META + spoken("first", { entrypoint: "sdk-cli" }));
    // An earlier version copied it: it has a watermark.
    await copySources(db, [{ kind: "claude-code", home, include_automated: true }]);
    expect(await eventCount()).toBe(1);
    appendFileSync(p, spoken("second", { entrypoint: "sdk-cli" }));
    const r = await copySources(db, [{ kind: "claude-code", home }]);
    expect(r.events_inserted).toBe(1);
    expect(r.runs_skipped_automated).toBe(0);
  });

  it("include_automated copies them, and clears an earlier skip", async () => {
    const bot = transcript("C:\\dev\\app", "script.jsonl", META + spoken("go", { entrypoint: "sdk-py" }));
    await copySources(db, [{ kind: "claude-code", home }]);
    expect(await countCopySkips(db)).toBe(1);
    const r = await copySources(db, [{ kind: "claude-code", home, include_automated: true }]);
    expect(r.events_inserted).toBe(1);
    expect(await getCopySkip(db, "claude-code", path.basename(bot, ".jsonl"))).toBeNull();
  });

  it("applies to a project source as well as a whole home", async () => {
    transcript("C:\\dev\\app", "script.jsonl", META + spoken("go", { entrypoint: "sdk-cli" }));
    const r = await copySources(db, [{ kind: "claude-code", home, cwd: "C:\\dev\\app" }]);
    expect(r.files).toBe(1);
    expect(r.runs_skipped_automated).toBe(1);
    expect(r.events_inserted).toBe(0);
  });

  it("an unreadable file is left for next time, never marked as a script run", async () => {
    // A directory where a file should be: it cannot be read as one.
    const p = path.join(home, "projects", "C--dev-app", "locked.jsonl");
    mkdirSync(p, { recursive: true });
    expect(classifyClaudeCodeHead(p, TMP)).toEqual({ kind: "undecided", retry: true });
    const r = await copyClaudeCodeFile(db, p, {}, TMP);
    expect(r.inserted).toBe(0);
    // Not remembered by a pass cache: it is asked about again next pass.
    expect(r.retry).toBe(true);
    expect(await countCopySkips(db)).toBe(0);
  });
});

describe("long lines", () => {
  it("skips a script run whose first prompt is 100 KB long", () => {
    // The entrypoint key comes after the long message, past the head cap's
    // per-line window: only the line's two ends are kept, and the tail has it.
    const p = file(
      "long-prompt.jsonl",
      META + spoken("x".repeat(100 * 1024)) .replace('"message"', '"pad":0,"message"').replace(/}\n$/, ',"entrypoint":"sdk-cli"}\n'),
    );
    expect(classifyClaudeCodeHead(p, TMP)).toMatchObject({ kind: "automated", marker: "sdk-cli" });
  });

  it("skips a script run whose first line is 100 KB of metadata", () => {
    const big = line({ type: "queue-operation", pad: "y".repeat(100 * 1024) });
    const p = file("long-meta.jsonl", big + spoken("go", { entrypoint: "sdk-cli" }));
    expect(classifyClaudeCodeHead(p, TMP)).toMatchObject({ kind: "automated", marker: "sdk-cli" });
  });

  it("does not take a quoted key inside a value for the real one, in a line too long to parse whole", () => {
    // Padded past the whole-line window so the raw scan, not JSON.parse, decides.
    const p = file(
      "quoted.jsonl",
      META + realOrderUserLine('the log said "entrypoint":"sdk-cli" ' + "z".repeat(40 * 1024), "cli"),
    );
    expect(classifyClaudeCodeHead(p, TMP)).toEqual({ kind: "interactive" });
  });

  it("skips a run in the order Claude Code writes it, with a 600 KB prompt repeated before it", () => {
    const prompt = "Summarise this: " + "q".repeat(600 * 1024);
    const p = file("real-order.jsonl", queueOp(prompt) + realOrderUserLine(prompt, "sdk-cli"));
    expect(classifyClaudeCodeHead(p, TMP)).toMatchObject({ kind: "automated", marker: "sdk-cli" });
  });

  it("never takes a verdict from a line cut off by the read ceiling", () => {
    // A temp-named project folder: a location verdict from the cut-off line
    // (its type is seen, its cwd is not) would call this a run.
    const dir = path.join(root, ".claude", "projects", encodeProjectDir(`${ALEX_TEMP}\\job-2`));
    mkdirSync(dir, { recursive: true });
    const p = path.join(dir, "cut.jsonl");
    writeFileSync(p, realOrderUserLine("w".repeat(200 * 1024), "cli"));
    expect(classifyClaudeCodeHead(p, { ...TMP, maxBytes: 64 * 1024 })).toEqual({ kind: "interactive" });
  });

  it("still decides when the repeated prompt alone is longer than a megabyte", () => {
    const prompt = "r".repeat(1100 * 1024);
    const p = file("huge.jsonl", queueOp(prompt) + realOrderUserLine(prompt, "sdk-ts"));
    expect(classifyClaudeCodeHead(p, TMP)).toMatchObject({ kind: "automated", marker: "sdk-ts" });
    const person = file("huge-person.jsonl", queueOp(prompt) + realOrderUserLine(prompt, "cli"));
    expect(classifyClaudeCodeHead(person, TMP)).toEqual({ kind: "interactive" });
  });
});

describe("a last line still being written", () => {
  /** The user line cut off mid-write, before its entrypoint, with no newline. */
  const cutUserLine = (entrypoint: string) => {
    const whole = realOrderUserLine("hello", entrypoint).trimEnd();
    return whole.slice(0, whole.indexOf('"entrypoint"'));
  };

  it("does not decide from the folder: a person's line in a temp-named folder is not skipped", async () => {
    const p = transcript(`${ALEX_TEMP}\\scratch`, "w.jsonl", queueOp("hello") + cutUserLine("cli"));
    expect(classifyClaudeCodeHead(p, TMP)).toEqual({ kind: "undecided" });
    const r = await copyClaudeCodeFile(db, p, {}, TMP);
    expect(r.skippedAutomated).toBeUndefined();
    expect(await countCopySkips(db)).toBe(0);
    // The write finishes: now it decides, as a person.
    appendFileSync(p, realOrderUserLine("hello", "cli").trimEnd().slice(cutUserLine("cli").length) + "\n");
    expect(classifyClaudeCodeHead(p, TMP)).toEqual({ kind: "interactive" });
  });

  it("does not copy a run whose user line is still being written", async () => {
    const p = transcript("C:\\dev\\app", "r.jsonl", queueOp("Summarise: Alex lives in Lisbon") + cutUserLine("sdk-cli"));
    expect(classifyClaudeCodeHead(p, TMP)).toEqual({ kind: "undecided" });
    const r = await copyClaudeCodeFile(db, p, {}, TMP);
    expect(r.inserted).toBe(0);
    expect(await eventCount()).toBe(0);
    expect(
      await db.prepare(`SELECT 1 FROM source_watermarks WHERE path = ?`).get(path.resolve(p)),
    ).toBeUndefined();
  });
});

describe("old logs with no marker", () => {
  it("with no cwd either, a project folder named after the temp folder is a run", () => {
    const dir = path.join(root, ".claude", "projects", encodeProjectDir(`${ALEX_TEMP}\\job-9`));
    mkdirSync(dir, { recursive: true });
    const p = path.join(dir, "j.jsonl");
    writeFileSync(p, META + line({ type: "user", message: { role: "user", content: "go" } }));
    expect(classifyClaudeCodeHead(p, TMP)).toMatchObject({ kind: "automated", reason: "temp-folder" });
    const realDir = path.join(root, ".claude", "projects", encodeProjectDir("C:\\dev\\app"));
    mkdirSync(realDir, { recursive: true });
    const q = path.join(realDir, "a.jsonl");
    writeFileSync(q, META + line({ type: "user", message: { role: "user", content: "hi" } }));
    expect(classifyClaudeCodeHead(q, TMP)).toEqual({ kind: "interactive" });
  });
});

describe("unrecognised surfaces", () => {
  it("are reported once per value", () => {
    resetReportedEntrypoints();
    const lines: string[] = [];
    reportUnrecognisedEntrypoint("brand-new", (l) => lines.push(l));
    reportUnrecognisedEntrypoint("brand-new", (l) => lines.push(l));
    reportUnrecognisedEntrypoint("other-new", (l) => lines.push(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/"brand-new" is not a known surface/);
  });

  it("copy reports one and still copies it", async () => {
    transcript("C:\\dev\\app", "n.jsonl", META + spoken("hello", { entrypoint: "brand-new" }));
    const seen: string[] = [];
    const r = await copyClaudeCodeFile(
      db,
      path.join(home, "projects", encodeProjectDir("C:\\dev\\app"), "n.jsonl"),
      {},
      { tmpDirs: [ALEX_TEMP], onUnrecognised: (v) => seen.push(v) },
    );
    expect(r.inserted).toBe(1);
    expect(seen).toEqual(["brand-new"]);
  });
});

describe("moved and duplicated homes", () => {
  it("a moved home carries on with a conversation it had started, without re-deciding it", async () => {
    // Started before automated runs were skipped (include_automated stands in).
    const p = transcript("C:\\dev\\app", "conv-1.jsonl", META + spoken("first", { entrypoint: "sdk-cli" }));
    await copySources(db, [{ kind: "claude-code", home, include_automated: true }]);
    expect(await eventCount()).toBe(1);
    const moved = path.join(root, "moved", ".claude");
    cpSync(home, moved, { recursive: true });
    appendFileSync(
      path.join(moved, "projects", path.basename(path.dirname(p)), "conv-1.jsonl"),
      spoken("second", { entrypoint: "sdk-cli" }),
    );
    const r = await copySources(db, [{ kind: "claude-code", home: moved }]);
    expect(r.runs_skipped_automated).toBe(0);
    expect(r.events_inserted).toBe(1);
    expect(await countCopySkips(db)).toBe(0);
  });

  it("a duplicated home counts each skipped run once and does not decide it again", async () => {
    transcript("C:\\dev\\app", "run-1.jsonl", META + spoken("go", { entrypoint: "sdk-cli" }));
    transcript("C:\\dev\\app", "run-2.jsonl", META + spoken("go", { entrypoint: "sdk-ts" }));
    const backup = path.join(root, "backup", ".claude");
    cpSync(home, backup, { recursive: true });
    const r = await copySources(db, [
      { kind: "claude-code", home },
      { kind: "claude-code", home: backup },
    ]);
    expect(r.files).toBe(4);
    expect(r.runs_skipped_automated).toBe(2);
    expect(await countCopySkips(db)).toBe(2);
    expect((await getStats(db)).copy).toEqual({ automated_runs_skipped: 2 });
  });
});

describe("the copy pass cache", () => {
  it("drops folder listings after five minutes, whatever the pass count", async () => {
    transcript("C:\\dev\\app", "a.jsonl", META + spoken("hello", { entrypoint: "cli" }));
    let clock = 1_000_000;
    const cache = createCopyPassCache(() => clock);
    await copySources(db, [{ kind: "claude-code", home }], cache);
    const group = path.join(home, "projects", encodeProjectDir("C:\\dev\\app"));
    const hit = cache.groups.get(group)!;
    transcript("C:\\dev\\app", "hidden.jsonl", META + spoken("new", { entrypoint: "cli" }));
    cache.groups.set(group, { mtimeMs: fs.statSync(group).mtimeMs, files: hit.files });
    clock += RELIST_EVERY_MS - 1;
    expect((await copySources(db, [{ kind: "claude-code", home }], cache)).events_inserted).toBe(0);
    clock += 1;
    expect((await copySources(db, [{ kind: "claude-code", home }], cache)).events_inserted).toBe(1);
  });

  it("drops folder listings now and then, so a stale one cannot hide a file for long", async () => {
    transcript("C:\\dev\\app", "a.jsonl", META + spoken("hello", { entrypoint: "cli" }));
    const cache = createCopyPassCache();
    await copySources(db, [{ kind: "claude-code", home }], cache);
    const group = path.join(home, "projects", encodeProjectDir("C:\\dev\\app"));
    const hit = cache.groups.get(group)!;
    expect(hit).toBeDefined();
    // A listing that went stale while the folder's time did not move.
    transcript("C:\\dev\\app", "hidden.jsonl", META + spoken("new", { entrypoint: "cli" }));
    cache.groups.set(group, { mtimeMs: fs.statSync(group).mtimeMs, files: hit.files });
    expect((await copySources(db, [{ kind: "claude-code", home }], cache)).events_inserted).toBe(0);
    cache.passes = RELIST_EVERY_PASSES - 1;
    expect((await copySources(db, [{ kind: "claude-code", home }], cache)).events_inserted).toBe(1);
  });

  it("passes over an unchanged file without handling it, and sees a new one", async () => {
    const p = transcript("C:\\dev\\app", "a.jsonl", META + spoken("hello", { entrypoint: "cli" }));
    const cache = createCopyPassCache();
    expect((await copySources(db, [{ kind: "claude-code", home }], cache)).events_inserted).toBe(1);
    // Forget the copy in the store: handling the file again would re-insert it.
    await db.exec(`DELETE FROM session_events; DELETE FROM source_watermarks; DELETE FROM source_line_ids;`);
    expect((await copySources(db, [{ kind: "claude-code", home }], cache)).events_inserted).toBe(0);
    // Without the cache it is handled again.
    expect((await copySources(db, [{ kind: "claude-code", home }])).events_inserted).toBe(1);
    // Growth is seen; so is a new file in the folder.
    appendFileSync(p, spoken("more", { entrypoint: "cli" }));
    transcript("C:\\dev\\app", "b.jsonl", META + spoken("new one", { entrypoint: "cli" }));
    const later = await copySources(db, [{ kind: "claude-code", home }], cache);
    expect(later.events_inserted).toBe(2);
  });
});

describe("include_automated in config", () => {
  it("must be true or false", () => {
    expect(() => resolveSources([{ kind: "claude-code", home: "~/.claude", include_automated: "yes" }])).toThrow(
      /include_automated must be true or false/,
    );
    expect(resolveSources([{ kind: "claude-code", home: "~/.claude", include_automated: true }])[0]).toMatchObject({
      includeAutomated: true,
    });
    expect(resolveSources([{ kind: "claude-code", home: "~/.claude" }])[0]!.includeAutomated).toBeUndefined();
    // Only Claude Code logs carry the mark: elsewhere the switch would do nothing.
    for (const kind of ["cursor", "grok"]) {
      expect(() => resolveSources([{ kind, home: "~/.x", include_automated: true }])).toThrow(
        /include_automated applies to claude-code sources only/,
      );
    }
  });
});

describe("stats", () => {
  it("counts skipped automated runs and says how to include them, only when there are any", async () => {
    const dataDir = path.join(root, "store");
    const quiet = await getStats(db);
    expect(quiet.copy).toBeUndefined();
    expect(formatStats(quiet, dataDir)).not.toContain("Automated runs skipped");

    transcript("C:\\dev\\app", "a.jsonl", META + spoken("go", { entrypoint: "sdk-cli" }));
    transcript("C:\\dev\\app", "b.jsonl", META + spoken("go", { entrypoint: "claude-code-github-action" }));
    await copySources(db, [{ kind: "claude-code", home }]);
    const stats = await getStats(db);
    expect(stats.copy).toEqual({ automated_runs_skipped: 2 });
    const text = formatStats(stats, dataDir);
    expect(text).toMatch(/Automated runs skipped {2}2\n {6}claude -p, Agent SDK and GitHub action runs/);
    expect(text).toContain('"include_automated": true');
    expect(text).toContain(storeConfigPath(dataDir));
  });
});

describe("schema v35", () => {
  it("adds copy_skips, keyed by conversation, to a v34 store", async () => {
    const legacy = await openDatabase(":memory:");
    await applySchema(legacy);
    await legacy.exec(`DROP TABLE copy_skips`);
    await legacy.exec(`PRAGMA user_version = 34`);
    await applySchema(legacy);
    expect(await getSchemaVersion(legacy)).toBe(35);
    const insert = `INSERT INTO copy_skips (source_kind, conversation_key, path, reason, marker, checked_at)
                    VALUES (?, ?, ?, ?, ?, ?)`;
    await legacy.prepare(insert).run("claude-code", "c1", "/a/c1.jsonl", "entrypoint", "sdk-cli", "2026-12-11T00:00:00Z");
    expect(await countCopySkips(legacy)).toBe(1);
    // One row per conversation, whatever path it was seen at.
    await expect(
      legacy.prepare(insert).run("claude-code", "c1", "/b/c1.jsonl", "entrypoint", "sdk-cli", "2026-12-11T00:00:00Z"),
    ).rejects.toThrow();
    await expect(
      legacy.prepare(insert).run("claude-code", "c2", "/a/c2.jsonl", "because", null, "2026-12-11T00:00:00Z"),
    ).rejects.toThrow();
    await closeDatabase(legacy);
  });
});
