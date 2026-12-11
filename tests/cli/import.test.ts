/**
 * `facthouse import` as a user sees it: refusals, the history question, the
 * closing lines, a stop, and that config.json is never written.
 * Synthetic homes only (Alex, Robin, Acme; C:\dev\app).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDatabase, openDatabase, type Db } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { IMPORT_PROMPTS, parseSinceDays, runImport, type ImportIo } from "../../src/cli/import.js";
import { encodeProjectDir } from "../../src/sources/resolve.js";
import { storeCommand } from "../../src/identity.js";

const S1 = "11111111-2222-4333-8444-555555555555";
const S2 = "22222222-2222-4333-8444-555555555555";

function line(session: string, n: number, text: string): string {
  return JSON.stringify({
    type: "user",
    sessionId: session,
    uuid: `${session.slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, "0")}`,
    timestamp: "2026-12-01T10:00:00.000Z",
    message: { role: "user", content: text },
  });
}

function claudeHome(root: string): string {
  const home = path.join(root, ".claude-old");
  const group = path.join(home, "projects", encodeProjectDir("C:\\dev\\app"));
  mkdirSync(group, { recursive: true });
  writeFileSync(path.join(group, `${S1}.jsonl`), line(S1, 1, "Alex works at Acme.") + "\n");
  writeFileSync(path.join(group, `${S2}.jsonl`), line(S2, 1, "Robin drives a Fiat.") + "\n");
  return home;
}

function io(answers: string[] = [], isTTY = false): ImportIo & { out: { chunks: string[] }; err: { chunks: string[] }; prompts: string[] } {
  const out = { chunks: [] as string[], write: (c: string) => void out.chunks.push(c) };
  const err = { chunks: [] as string[], write: (c: string) => void err.chunks.push(c) };
  const prompts: string[] = [];
  let i = 0;
  return {
    isTTY,
    prompts,
    out,
    err,
    async question(prompt: string) {
      prompts.push(prompt);
      if (i >= answers.length) throw new Error(`unexpected question: ${prompt}`);
      return answers[i++]!;
    },
  };
}

let root: string;
let store: string;
let db: Db;
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "fh-import-cli-"));
  store = path.join(root, "store");
  mkdirSync(store);
  writeFileSync(path.join(store, "config.json"), '{"sources":[]}\n');
  db = openDatabase(":memory:");
  await applySchema(db);
});
afterEach(async () => {
  await closeDatabase(db);
  rmSync(root, { recursive: true, force: true });
});

const withDb = <T>(fn: (d: Db) => Promise<T>) => fn(db);

describe("parseSinceDays", () => {
  it("takes the init grammar's day form only", () => {
    expect(parseSinceDays("30d")).toBe(30);
    expect(parseSinceDays("all")).toBeNull();
    expect(parseSinceDays("500")).toBeNull();
    expect(parseSinceDays("soon")).toBeNull();
  });
});

describe("runImport", () => {
  it("copies once, prints what it copied and the next command, and leaves config.json alone", async () => {
    const home = claudeHome(root);
    const t = io();
    const code = await runImport({ from: home, dataDir: store, json: false, io: t, withDb });
    expect(code).toBe(0);
    const text = t.out.chunks.join("");
    expect(text).toContain(IMPORT_PROMPTS.once(store));
    expect(text).toContain(IMPORT_PROMPTS.ownership);
    expect(text).toContain("Copied 2 lines from 2 conversations.");
    expect(text).toContain(storeCommand("consolidate --all", store));
    expect(text).toContain("up to 50 lines per run (on start, threshold and compaction)");
    expect(readFileSync(path.join(store, "config.json"), "utf-8")).toBe('{"sources":[]}\n');
    // Piped: 10% milestones, no escape codes.
    expect(text).not.toMatch(/\x1b\[/);
  });

  it("a second run says nothing was new and does not offer the next command", async () => {
    const home = claudeHome(root);
    await runImport({ from: home, dataDir: store, json: false, io: io(), withDb });
    const t = io();
    await runImport({ from: home, dataDir: store, json: false, io: t, withDb });
    const text = t.out.chunks.join("");
    expect(text).toContain("Nothing new in 2 conversations read.");
    expect(text).not.toContain("consolidate --all");
  });

  it("on a terminal with no --since, asks once with the day grammar", async () => {
    const home = claudeHome(root);
    const now = Date.parse("2026-12-11T12:00:00Z");
    const t = io(["soon", "30d"], true);
    const code = await runImport({
      from: home,
      dataDir: store,
      json: false,
      io: t,
      withDb,
      now: () => now,
      mtimeMs: (f) => (f.includes(S1) ? now : now - 60 * 86_400_000),
    });
    expect(code).toBe(0);
    expect(t.prompts).toEqual([IMPORT_PROMPTS.since, IMPORT_PROMPTS.since]);
    expect(t.out.chunks.join("")).toContain(IMPORT_PROMPTS.sinceInvalid);
    expect(t.out.chunks.join("")).toContain("Copied 1 line from 1 conversation.");
  });

  it("a conversation that cannot be read is named, not counted as nothing new", async () => {
    const home = claudeHome(root);
    await runImport({ from: home, dataDir: store, json: false, io: io(), withDb });
    const now = Date.parse("2026-12-11T12:00:00Z");
    const t = io();
    await runImport({
      from: home,
      dataDir: store,
      since: "400d",
      json: false,
      io: t,
      withDb,
      now: () => now,
      // Gone between listing and reading, as a client may do mid-run.
      mtimeMs: (f) => {
        if (f.includes(S2)) rmSync(f);
        return now;
      },
    });
    expect(t.out.chunks.join("")).toContain(
      "Nothing new in 1 conversation read; 1 could not be read — run it again to retry.",
    );
    expect(IMPORT_PROMPTS.stopped(1, 2, 1)).toContain("(1 could not be read)");
  });

  it("--since ALL is all, in any case", async () => {
    const t = io();
    const code = await runImport({
      from: claudeHome(root),
      dataDir: store,
      since: "ALL",
      json: false,
      io: t,
      withDb,
    });
    expect(code).toBe(0);
    expect(t.out.chunks.join("")).toContain("Copied 2 lines from 2 conversations.");
  });

  it("a window with nothing in it says days in the plural rule", async () => {
    const now = Date.parse("2026-12-11T12:00:00Z");
    for (const [since, word] of [
      ["1d", "1 day."],
      ["30d", "30 days."],
    ] as const) {
      const t = io();
      await runImport({
        from: claudeHome(root),
        dataDir: store,
        since,
        json: false,
        io: t,
        withDb,
        now: () => now,
        mtimeMs: () => now - 400 * 86_400_000,
      });
      expect(t.out.chunks.join("")).toContain(`in the last ${word}`);
    }
  });

  it("a missing store is refused before anything else is printed or asked", async () => {
    const t = io([], true);
    const code = await runImport({
      from: claudeHome(root),
      dataDir: store,
      json: false,
      io: t,
      withDb: () => {
        throw new Error("must not open the store");
      },
      checkStore: () => "No database at the store.",
    });
    expect(code).toBe(1);
    expect(t.err.chunks.join("")).toContain("No database at the store.");
    expect(t.out.chunks).toEqual([]);
    expect(t.prompts).toEqual([]);
  });

  it("a stop from the event loop (Ctrl+C) ends the walk with exit 130 and the stop line", async () => {
    const home = claudeHome(root);
    let stop = false;
    setImmediate(() => {
      stop = true;
    });
    const t = io();
    const code = await runImport({
      from: home,
      dataDir: store,
      json: false,
      io: t,
      withDb,
      stopped: () => stop,
    });
    expect(code).toBe(130);
    expect(t.out.chunks.join("")).toMatch(/Stopped after 0 of 2 conversations\./);
  });

  it("refuses a bad --since before touching anything", async () => {
    const t = io();
    const code = await runImport({
      from: claudeHome(root),
      dataDir: store,
      since: "soon",
      json: false,
      io: t,
      withDb: () => {
        throw new Error("must not open the store");
      },
    });
    expect(code).toBe(1);
    expect(t.err.chunks.join("")).toContain(IMPORT_PROMPTS.sinceFlagInvalid("soon"));
  });

  it.each([
    ["store", { kind: "store" as const }, IMPORT_PROMPTS.store("X")],
    ["same", { kind: "same" as const }, IMPORT_PROMPTS.same("X")],
    ["missing", { kind: "missing" as const }, IMPORT_PROMPTS.missing("X")],
    [
      "ambiguous",
      { kind: "ambiguous" as const, kinds: ["claude-code", "cursor"] as const },
      IMPORT_PROMPTS.ambiguous("X", ["claude-code", "cursor"]),
    ],
  ])("refuses a %s directory with exit 1", async (_name, target, message) => {
    const t = io();
    const code = await runImport({
      from: "X",
      dataDir: store,
      json: false,
      io: t,
      withDb,
      target: () => target as never,
    });
    expect(code).toBe(1);
    expect(t.err.chunks.join("")).toContain(message);
  });

  it("an empty directory that looks like a project folder points at the client directory", async () => {
    const t = io();
    await runImport({
      from: "X",
      dataDir: store,
      json: false,
      io: t,
      withDb,
      target: () => ({ kind: "empty", projectFolderParent: "C:\\Users\\alex\\.claude" }),
    });
    const err = t.err.chunks.join("");
    expect(err).toContain("Claude Code, Cursor or Grok Build");
    expect(err).toContain(IMPORT_PROMPTS.projectFolder("C:\\Users\\alex\\.claude"));
  });

  it("--kind with nothing of that client names only it, and the client the directory does hold", async () => {
    const t = io();
    const code = await runImport({
      from: claudeHome(root),
      dataDir: store,
      kind: "cursor",
      json: false,
      io: t,
      withDb,
    });
    expect(code).toBe(1);
    const err = t.err.chunks.join("");
    expect(err).toContain("No Cursor conversations found");
    expect(err).not.toContain("Claude Code, Cursor or Grok Build");
    expect(err).toContain(IMPORT_PROMPTS.otherKinds(["claude-code"]));
  });

  it("a stop keeps what was copied, says to run it again, and exits 130", async () => {
    const home = claudeHome(root);
    let calls = 0;
    const t = io();
    const code = await runImport({
      from: home,
      dataDir: store,
      json: false,
      io: t,
      withDb,
      stopped: () => calls++ >= 1,
    });
    expect(code).toBe(130);
    expect(t.out.chunks.join("")).toContain(IMPORT_PROMPTS.stopped(1, 2));
  });

  it("--json prints one object and nothing else", async () => {
    const t = io();
    await runImport({ from: claudeHome(root), dataDir: store, json: true, io: t, withDb });
    const parsed = JSON.parse(t.out.chunks.join(""));
    expect(parsed).toMatchObject({
      kind: "claude-code",
      conversations: 2,
      conversations_read: 2,
      conversations_with_new_lines: 2,
      automated_runs_skipped: 0,
      lines_inserted: 2,
      stopped: false,
    });
  });
});
