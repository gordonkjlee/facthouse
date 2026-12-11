import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
} from "../../src/sources/automated.js";
import { copyClaudeCodeFile } from "../../src/sources/claude-code.js";
import { copySources } from "../../src/sources/copy.js";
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

  it("treats cli, the editor and desktop surfaces, and unknown values as a person", () => {
    for (const v of ["cli", "claude-vscode", "claude-desktop", "brand-new-surface"]) {
      const p = file(`${v}.jsonl`, META + spoken("hi", { entrypoint: v }));
      expect(classifyClaudeCodeHead(p, TMP)).toEqual({ kind: "interactive" });
    }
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
    expect(classifyClaudeCodeHead(path.join(root, "nope.jsonl"), TMP)).toEqual({ kind: "undecided" });
  });

  it("reads a last line with no newline", () => {
    const p = file("n.jsonl", META + JSON.stringify({ type: "user", entrypoint: "sdk-ts" }));
    expect(classifyClaudeCodeHead(p, TMP).kind).toBe("automated");
  });

  it("copies a long head of metadata as before rather than drop it", () => {
    const filler = line({ type: "queue-operation", pad: "x".repeat(1000) });
    const p = file("long.jsonl", filler.repeat(Math.ceil(CLASSIFY_MAX_BYTES / filler.length) + 2));
    expect(classifyClaudeCodeHead(p, TMP)).toEqual({ kind: "interactive" });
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
    const skip = await getCopySkip(db, path.resolve(bot));
    expect(skip).toMatchObject({ reason: "entrypoint", marker: "sdk-cli" });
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
    expect(await getCopySkip(db, path.resolve(bot))).toBeNull();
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
    expect(classifyClaudeCodeHead(p, TMP)).toEqual({ kind: "undecided" });
    const r = await copyClaudeCodeFile(db, p, {}, TMP);
    expect(r.inserted).toBe(0);
    expect(await countCopySkips(db)).toBe(0);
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
    expect(text).toContain("Automated runs skipped  2");
    expect(text).toContain('"include_automated": true');
    expect(text).toContain(storeConfigPath(dataDir));
  });
});

describe("schema v34", () => {
  it("adds copy_skips to a v33 store without touching its rows", async () => {
    const legacy = await openDatabase(":memory:");
    await applySchema(legacy);
    await legacy.exec(`DROP TABLE copy_skips`);
    await legacy.exec(`PRAGMA user_version = 33`);
    await applySchema(legacy);
    expect(await getSchemaVersion(legacy)).toBe(34);
    await legacy
      .prepare(`INSERT INTO copy_skips (path, reason, marker, checked_at) VALUES (?, ?, ?, ?)`)
      .run("/x.jsonl", "entrypoint", "sdk-cli", "2026-12-11T00:00:00Z");
    expect(await countCopySkips(legacy)).toBe(1);
    await expect(
      legacy
        .prepare(`INSERT INTO copy_skips (path, reason, marker, checked_at) VALUES (?, ?, ?, ?)`)
        .run("/y.jsonl", "because", null, "2026-12-11T00:00:00Z"),
    ).rejects.toThrow();
    await closeDatabase(legacy);
  });
});
