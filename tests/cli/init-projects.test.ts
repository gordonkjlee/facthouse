import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  PROJECT_CWD_MAX_BYTES,
  PROJECT_LIST_MAX_ROWS,
  formatProjectList,
  isTempPath,
  listClaudeCodeProjects,
  listProjects,
  parseProjectPick,
  projectKey,
  readCwdFromFile,
  type ProjectListing,
} from "../../src/cli/init-projects.js";
import { formatDay } from "../../src/when.js";
import {
  MAX_INIT_QUESTIONS,
  collectInitAnswers,
  type InitIo,
  type InitWizardDeps,
  type InitWizardSeed,
} from "../../src/cli/init-wizard.js";
import { INIT_PROMPTS } from "../../src/cli/init-knobs.js";
import {
  discoverClaudeCodeFiles,
  listClaudeCodeGroupFiles,
} from "../../src/sources/claude-code.js";
import { encodeProjectDir } from "../../src/sources/resolve.js";

// Synthetic machine: a Windows user "alex" whose temp dir is the usual one.
const ALEX_TEMP = "C:\\Users\\alex\\AppData\\Local\\Temp";
const day = (iso: string) => new Date(`${iso}T12:00:00Z`);

let root: string;
let home: string;

function line(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj)}\n`;
}

/** One transcript in `projects/<group>/<file>`, mtime pinned to midday UTC. */
function transcript(group: string, file: string, body: string, when: string): void {
  const dir = path.join(home, "projects", group);
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  const p = path.join(dir, file);
  writeFileSync(p, body);
  utimesSync(p, day(when), day(when));
}

function withCwd(cwd: string, entrypoint?: string): string {
  return (
    line({ type: "summary", summary: "no cwd on this line" }) +
    line({
      type: "user",
      cwd,
      ...(entrypoint ? { entrypoint } : {}),
      message: { role: "user", content: "hello" },
    })
  );
}

/** A spoken line with no cwd: only the folder name can stand in. */
const NO_CWD =
  line({ type: "summary", summary: "x" }) +
  line({ type: "user", message: { role: "user", content: "hello" } });

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "facthouse-projects-"));
  home = path.join(root, ".claude");
  // A real project, logged under both spellings (two log folders).
  transcript(encodeProjectDir("C:\\dev\\app"), "a1.jsonl", withCwd("C:\\dev\\app"), "2026-12-10");
  transcript(encodeProjectDir("C:\\dev\\app"), "a2.jsonl", withCwd("C:\\dev\\app"), "2026-12-01");
  transcript(encodeProjectDir("/c/dev/app"), "b1.jsonl", withCwd("/c/dev/app"), "2026-12-05");
  // Older project, nested sessions layout.
  transcript(encodeProjectDir("C:\\dev\\notes"), "sessions/n1.jsonl", withCwd("C:\\dev\\notes"), "2026-11-14");
  transcript(encodeProjectDir("C:\\dev\\site"), "s1.jsonl", withCwd("C:\\dev\\site"), "2026-12-02");
  // A script run in a real project: automated, not counted, newer than s1.
  transcript(encodeProjectDir("C:\\dev\\site"), "s2.jsonl", withCwd("C:\\dev\\site", "sdk-cli"), "2026-12-09");
  // A folder of nothing but SDK runs: not listed.
  transcript(encodeProjectDir("C:\\dev\\tools"), "k1.jsonl", withCwd("C:\\dev\\tools", "sdk-ts"), "2026-12-11");
  // Temporary: found by name (under the OS temp dir) and by cwd segment.
  transcript(
    encodeProjectDir(`${ALEX_TEMP}\\vitest-1`),
    "t1.jsonl",
    withCwd(`${ALEX_TEMP}\\vitest-1`),
    "2026-12-11",
  );
  transcript(encodeProjectDir("/tmp/run-1"), "t2.jsonl", withCwd("/tmp/run-1"), "2026-12-11");
  // No line names a cwd: the folder name stands in.
  transcript("C--dev-old", "o1.jsonl", NO_CWD, "2026-10-01");
  // A cwd that does not encode to its folder is not trusted.
  transcript("C--dev-weird", "w1.jsonl", withCwd("C:\\dev\\other"), "2026-09-01");
  // A lower-case drive letter logged into an upper-case folder (Windows and
  // macOS file systems ignore case), plus the same folder's Git Bash spelling.
  transcript("C--dev-caps", "c1.jsonl", withCwd("c:\\dev\\caps"), "2026-08-01");
  transcript(encodeProjectDir("/c/dev/caps"), "c2.jsonl", withCwd("/c/dev/caps"), "2026-07-01");
  // A folder name the copy step cannot reach, with no cwd on any line.
  transcript("not a group", "x1.jsonl", NO_CWD, "2026-06-01");
  // Nothing spoken yet: nothing to copy, not a project.
  transcript("C--dev-quiet", "q1.jsonl", line({ type: "summary", summary: "x" }), "2026-12-11");
  // A folder with no transcripts is not a project.
  mkdirSync(path.join(home, "projects", "C--dev-empty"), { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The disk under the test, not the injected platform: Linux CI is case-sensitive. */
const DISK_IGNORES_CASE = process.platform === "win32" || process.platform === "darwin";

const opts = { terminalCwd: "C:\\dev\\app", tmpDirs: [ALEX_TEMP], platform: "win32" as const };

describe("projectKey", () => {
  it("folds drive, separators and Git Bash spellings of one folder", () => {
    expect(projectKey("C:\\dev\\app")).toBe("c:/dev/app");
    expect(projectKey("/c/dev/app/")).toBe("c:/dev/app");
    expect(projectKey("/cygdrive/C/dev/app")).toBe("c:/dev/app");
    expect(projectKey("/home/alex/app")).toBe("/home/alex/app");
  });
});

describe("isTempPath", () => {
  it("matches the temp dir, a whole tmp/temp segment, and macOS var/folders", () => {
    expect(isTempPath(`${ALEX_TEMP}\\x`, [])).toBe(true);
    expect(isTempPath("/tmp/run", [])).toBe(true);
    expect(isTempPath("/var/folders/ab/T/x", [])).toBe(true);
    expect(isTempPath("D:\\work\\x", ["D:\\work"])).toBe(true);
  });

  it("does not match a word that only contains tmp or temp", () => {
    expect(isTempPath("C:\\dev\\templates", [])).toBe(false);
    expect(isTempPath("/home/alex/tmpl", [])).toBe(false);
  });
});

describe("readCwdFromFile", () => {
  it("finds the first cwd past lines without one", () => {
    const p = path.join(root, "probe.jsonl");
    writeFileSync(p, withCwd("C:\\dev\\app"));
    expect(readCwdFromFile(p)).toBe("C:\\dev\\app");
  });

  it("stops at the byte cap", () => {
    const p = path.join(root, "late.jsonl");
    const filler = line({ type: "summary", summary: "x".repeat(1000) });
    writeFileSync(p, filler.repeat(Math.ceil(PROJECT_CWD_MAX_BYTES / filler.length) + 1) + withCwd("C:\\dev\\late"));
    expect(readCwdFromFile(p)).toBeNull();
    expect(readCwdFromFile(p, 10 * PROJECT_CWD_MAX_BYTES)).toBe("C:\\dev\\late");
  });

  it("keeps a multi-byte character that straddles two reads", () => {
    const p = path.join(root, "utf8.jsonl");
    const cwdLine = line({ cwd: "C:\\dev\\café" });
    const before = Buffer.byteLength(cwdLine.slice(0, cwdLine.indexOf("é")));
    // Byte offsets 8190..8192: the 2-byte "é" starts before, across and after the 8 KB read.
    for (const at of [8190, 8191, 8192]) {
      writeFileSync(p, "x".repeat(at - before - 1) + "\n" + cwdLine);
      expect(readCwdFromFile(p)).toBe("C:\\dev\\café");
    }
  });

  it("reads a last line with no newline", () => {
    const p = path.join(root, "nonl.jsonl");
    writeFileSync(p, JSON.stringify({ cwd: "C:\\dev\\x" }));
    expect(readCwdFromFile(p)).toBe("C:\\dev\\x");
  });

  it("returns null for a missing file", () => {
    expect(readCwdFromFile(path.join(root, "nope.jsonl"))).toBeNull();
  });
});

describe("listClaudeCodeProjects", () => {
  it("lists real folders by their logged cwd, this folder first then newest", () => {
    const listing = listClaudeCodeProjects(home, opts);
    expect(listing.rows.map((r) => r.label)).toEqual([
      "C:\\dev\\app",
      "C:\\dev\\site",
      "C:\\dev\\notes",
      "C--dev-old",
      "C--dev-weird",
      "c:\\dev\\caps",
    ]);
    expect(listing.rows[0]!.isTerminal).toBe(true);
    expect(listing.rows.slice(1).every((r) => !r.isTerminal)).toBe(true);
  });

  it("merges two spellings of one folder into one row with both log folders", () => {
    const app = listClaudeCodeProjects(home, opts).rows[0]!;
    expect(app.cwds).toEqual(["/c/dev/app", "C:\\dev\\app"]);
    expect(app.conversations).toBe(3);
    expect(formatDay(app.lastActive)).toBe("10 Dec 2026");
  });

  it("leaves out folders with only automated runs, and counts the runs", () => {
    const listing = listClaudeCodeProjects(home, opts);
    // tools (sdk-ts), and two temp folders whose logs carry no marker.
    expect(listing.hiddenAutomated).toBe(3);
    // Those three, plus the script run inside C:\dev\site.
    expect(listing.automatedRuns).toBe(4);
    expect(listing.rows.some((r) => /vitest|run-1|tools|quiet/.test(r.label))).toBe(false);
  });

  it("counts only a person's conversations in a folder that also has script runs", () => {
    const site = listClaudeCodeProjects(home, opts).rows.find((r) => r.label === "C:\\dev\\site")!;
    expect(site.conversations).toBe(1);
    // The newer script run does not make the folder look newer.
    expect(formatDay(site.lastActive)).toBe("2 Dec 2026");
  });

  it("lists a person's conversation in a temp folder when its log says so", () => {
    const root4 = mkdtempSync(path.join(tmpdir(), "facthouse-scratch-"));
    const h = path.join(root4, ".claude");
    const scratch = `${ALEX_TEMP}\\scratch`;
    const dir = path.join(h, "projects", encodeProjectDir(scratch));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "s.jsonl"), withCwd(scratch, "cli"));
    const listing = listClaudeCodeProjects(h, { ...opts, terminalCwd: "D:\\x" });
    rmSync(root4, { recursive: true, force: true });
    expect(listing.rows.map((r) => r.label)).toEqual([scratch]);
    expect(listing.automatedRuns).toBe(0);
  });

  it("stores only cwds the copy step resolves to the same folder", () => {
    const listing = listClaudeCodeProjects(home, opts);
    for (const row of listing.rows) {
      for (const cwd of row.cwds) {
        // c:\dev\caps sits in C--dev-caps: only a case-blind disk resolves it.
        if (cwd === "c:\\dev\\caps" && !DISK_IGNORES_CASE) continue;
        const files = discoverClaudeCodeFiles({ kind: "claude-code", home, cwd });
        expect(files.length).toBeGreaterThan(0);
      }
    }
    const weird = listing.rows.find((r) => r.label === "C--dev-weird")!;
    expect(weird.cwds).toEqual(["C--dev-weird"]);
  });

  it("matches a drive letter in either case where the file system ignores case", () => {
    const caps = listClaudeCodeProjects(home, opts).rows.find((r) => /caps/i.test(r.label))!;
    expect(caps.cwds).toEqual(["/c/dev/caps", "c:\\dev\\caps"]);
    if (DISK_IGNORES_CASE) {
      for (const cwd of caps.cwds) {
        expect(discoverClaudeCodeFiles({ kind: "claude-code", home, cwd }).length).toBeGreaterThan(0);
      }
    }
    const linux = listClaudeCodeProjects(home, { ...opts, platform: "linux" });
    expect(linux.rows.some((r) => r.cwds.includes("c:\\dev\\caps"))).toBe(false);
    expect(linux.rows.some((r) => r.label === "C--dev-caps")).toBe(true);
  });

  it("marks this folder in either case where the file system ignores case", () => {
    const root3 = mkdtempSync(path.join(tmpdir(), "facthouse-mac-"));
    const h = path.join(root3, ".claude");
    const dir = path.join(h, "projects", encodeProjectDir("/Users/alex/App"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "s.jsonl"), withCwd("/Users/alex/App"));
    const mac = listClaudeCodeProjects(h, {
      terminalCwd: "/Users/alex/app",
      tmpDirs: [],
      platform: "darwin",
    });
    const linux = listClaudeCodeProjects(h, {
      terminalCwd: "/Users/alex/app",
      tmpDirs: [],
      platform: "linux",
    });
    rmSync(root3, { recursive: true, force: true });
    expect(mac.rows[0]!.isTerminal).toBe(true);
    expect(linux.rows[0]!.isTerminal).toBe(false);
  });

  it("skips a folder whose name the copy step cannot reach when no line names a cwd", () => {
    const listing = listClaudeCodeProjects(home, opts);
    expect(listing.rows.some((r) => r.label === "not a group")).toBe(false);
  });

  it("does not list the terminal folder when every run in it is automated", () => {
    const terminal = `${ALEX_TEMP}\\vitest-1`;
    const listing = listClaudeCodeProjects(home, { ...opts, terminalCwd: terminal });
    expect(listing.rows.some((r) => r.isTerminal)).toBe(false);
    expect(listing.hiddenAutomated).toBe(3);
    expect(listing.terminalAutomated).toBe(true);
    expect(listClaudeCodeProjects(home, opts).terminalAutomated).toBeUndefined();
  });

  it("says so when the folder init runs from has only automated runs", async () => {
    const terminal = `${ALEX_TEMP}\\vitest-1`;
    const io = fakeIo(walk(""));
    const result = await collectInitAnswers(io, seed, wizardDeps(terminal));
    expect(io.writes).toContain(INIT_PROMPTS.projectsThisFolderAutomated(terminal, "Claude Code"));
    expect(io.writes).not.toContain(INIT_PROMPTS.projectsThisFolderNoLogs(terminal, "Claude Code"));
    expect(result.overlay.sources).toEqual([{ kind: "claude-code", home, cwd: terminal }]);
  });

  it("skips one unreadable folder and lists the rest", () => {
    const listing = listClaudeCodeProjects(home, {
      ...opts,
      listGroupFiles: (dir) => {
        if (dir.endsWith("C--dev-site")) throw new Error("EACCES");
        return listClaudeCodeGroupFiles(dir);
      },
    });
    expect(listing.rows.some((r) => r.label === "C:\\dev\\site")).toBe(false);
    expect(listing.rows.some((r) => r.label === "C:\\dev\\notes")).toBe(true);
  });

  it("orders equal dates by label with numbers read as numbers", () => {
    const root2 = mkdtempSync(path.join(tmpdir(), "facthouse-tie-"));
    const h = path.join(root2, ".claude");
    for (const n of [10, 2, 1]) {
      const cwd = `C:\\dev\\p${n}`;
      const dir = path.join(h, "projects", encodeProjectDir(cwd));
      mkdirSync(dir, { recursive: true });
      const f = path.join(dir, "s.jsonl");
      writeFileSync(f, withCwd(cwd));
      utimesSync(f, day("2026-12-01"), day("2026-12-01"));
    }
    const labels = listClaudeCodeProjects(h, { ...opts, terminalCwd: "D:\\x" }).rows.map((r) => r.label);
    rmSync(root2, { recursive: true, force: true });
    expect(labels).toEqual(["C:\\dev\\p1", "C:\\dev\\p2", "C:\\dev\\p10"]);
  });

  it("is empty for a home with no projects folder", () => {
    expect(listClaudeCodeProjects(path.join(root, "none"), opts)).toEqual({
      rows: [],
      hiddenAutomated: 0,
      automatedRuns: 0,
    });
  });

  it("lists only Claude Code", () => {
    expect(listProjects("cursor", home, opts)).toBeNull();
    expect(listProjects("grok", home, opts)).toBeNull();
    expect(listProjects("claude-code", home, opts)?.rows.length).toBe(6);
  });
});

describe("parseProjectPick", () => {
  it("reads numbers, ranges, all, skip and blank", () => {
    expect(parseProjectPick("", 5)).toEqual({ kind: "default" });
    expect(parseProjectPick(" 1,3 ", 5)).toEqual({ kind: "rows", rows: [1, 3] });
    expect(parseProjectPick("3-1 5", 5)).toEqual({ kind: "rows", rows: [1, 2, 3, 5] });
    expect(parseProjectPick("2,2", 5)).toEqual({ kind: "rows", rows: [2] });
    expect(parseProjectPick("ALL", 5)).toEqual({ kind: "all" });
    expect(parseProjectPick("-", 5)).toEqual({ kind: "skip" });
    expect(parseProjectPick("skip", 5)).toEqual({ kind: "skip" });
  });

  it("refuses numbers outside the list", () => {
    expect(parseProjectPick("0", 5)).toEqual({ kind: "invalid" });
    expect(parseProjectPick("6", 5)).toEqual({ kind: "invalid" });
    expect(parseProjectPick("1-9", 5)).toEqual({ kind: "invalid" });
    expect(parseProjectPick("1--2", 5)).toEqual({ kind: "invalid" });
  });

  it("treats anything else as a typed folder", () => {
    expect(parseProjectPick("C:/dev/app", 5)).toEqual({ kind: "path", raw: "C:/dev/app" });
    expect(parseProjectPick("./app", 5)).toEqual({ kind: "path", raw: "./app" });
  });
});

describe("formatProjectList", () => {
  it("prints numbered rows, the this-folder mark, counts and dates", () => {
    const text = formatProjectList("Claude Code", "~/.claude", listClaudeCodeProjects(home, opts));
    const lines = text.split("\n");
    expect(lines[0]).toBe("Which projects should Facthouse copy logs from?");
    expect(lines[1]).toMatch(/this folder first, then most recent/);
    expect(lines[2]).toMatch(/^\s+1\s+C:\\dev\\app\s+\(this folder\)\s+3 conversations\s+last 10 Dec 2026$/);
    expect(lines[4]).toMatch(/C:\\dev\\notes\s+1 conversation\s+last 14 Nov 2026$/);
    expect(text).toContain(INIT_PROMPTS.projectsHidden(3));
  });

  it("caps the rows and says how many more", () => {
    const row = (i: number) => ({
      label: `C:\\dev\\p${i}`,
      cwds: [`C:\\dev\\p${i}`],
      conversations: 1,
      lastActive: day("2026-12-01").getTime() - i,
      isTerminal: false,
    });
    const listing: ProjectListing = {
      rows: Array.from({ length: PROJECT_LIST_MAX_ROWS + 7 }, (_, i) => row(i)),
      hiddenAutomated: 0,
      automatedRuns: 0,
    };
    const text = formatProjectList("Claude Code", "~/.claude", { ...listing, hiddenAutomated: 3 });
    expect(text).toContain(INIT_PROMPTS.projectsMore(7));
    expect(text.match(/type a path to pick one/gi)).toHaveLength(1);
    expect(text).not.toContain(`p${PROJECT_LIST_MAX_ROWS}\\`);
    expect(text).toMatch(/most recent first\):/);
    expect(text).not.toContain("(this folder)");
  });
});

// ---------------------------------------------------------------------------
// The wizard with the real lister on the synthetic home.

function fakeIo(answers: string[]): InitIo & { prompts: string[]; writes: string[] } {
  let i = 0;
  const prompts: string[] = [];
  const writes: string[] = [];
  return {
    isTTY: true,
    prompts,
    writes,
    async question(prompt: string) {
      if (prompts.length >= MAX_INIT_QUESTIONS) throw new Error("too many questions");
      prompts.push(prompt);
      if (i >= answers.length) throw new Error(`unexpected question: ${prompt}`);
      return answers[i++]!;
    },
    write(text: string) {
      writes.push(text);
    },
  };
}

const seed: InitWizardSeed = { dataDir: "/tmp/facthouse-try", dataDirLocked: true, force: false };

function wizardDeps(terminal = "C:\\dev\\app"): InitWizardDeps {
  return {
    cwd: () => terminal,
    exists: existsSync,
    platform: () => "win32",
    env: {},
    listProjects: (kind, homeAbs, o) =>
      listProjects(kind, homeAbs, { ...o, tmpDirs: [ALEX_TEMP], platform: "win32" }),
  };
}

/** copy → claude-code → home → pick → <pick> → More N */
const walk = (pick: string) => ["copy", "", home, "pick", pick, "n"];

describe("init whole-home question", () => {
  it("Enter copies every project in the home, now and later", async () => {
    const io = fakeIo(["copy", "", home, "", "n"]);
    const result = await collectInitAnswers(io, seed, wizardDeps());
    expect(io.prompts).toContain(INIT_PROMPTS.wholeHomeAsk);
    expect(result.overlay.sources).toEqual([{ kind: "claude-code", home }]);
    expect(io.writes).toContain(INIT_PROMPTS.wholeHomeChosen(home));
    expect(io.writes).toContain(INIT_PROMPTS.wholeHomeOneStore);
    expect(result.captureSkippedCwd).toBeFalsy();
  });

  it("says what it found: a person's conversations, projects, and automated runs skipped", async () => {
    const io = fakeIo(["copy", "", home, "y", "n"]);
    await collectInitAnswers(io, seed, wizardDeps());
    // app 3 + site 1 + notes 1 + old 1 + weird 1 + caps 2 = 9 in 6 projects; 4 automated.
    expect(io.writes.join("\n")).toContain(INIT_PROMPTS.wholeHomeFound(9, 6, 4));
    expect(INIT_PROMPTS.wholeHomeFound(9, 6, 4)).toBe(
      "Found 9 conversations in 6 projects (4 automated runs will be left out).",
    );
    expect(INIT_PROMPTS.wholeHomeFound(1, 1, 0)).toBe("Found 1 conversation in 1 project.");
    expect(io.writes.join("\n")).toContain(INIT_PROMPTS.wholeHomeMore(3));
  });

  it("n leaves copy off; anything else asks again", async () => {
    const io = fakeIo(["copy", "", home, "maybe", "n", "n"]);
    const result = await collectInitAnswers(io, seed, wizardDeps());
    expect(io.writes).toContain(INIT_PROMPTS.wholeHomeInvalid);
    expect(io.writes).toContain(INIT_PROMPTS.wholeHomeSkip);
    expect(result.overlay.sources).toBeUndefined();
    expect(result.captureSkippedCwd).toBe(true);
  });

  it("pick opens the numbered list", async () => {
    const io = fakeIo(walk("2"));
    const result = await collectInitAnswers(io, seed, wizardDeps());
    expect(io.prompts).toContain(INIT_PROMPTS.projectsPick("1"));
    expect(result.overlay.sources).toEqual([{ kind: "claude-code", home, cwd: "C:\\dev\\site" }]);
  });
});

describe("init project question", () => {
  it("Enter takes this folder's row, both log folders", async () => {
    const io = fakeIo(walk(""));
    const result = await collectInitAnswers(io, seed, wizardDeps());
    expect(io.prompts).toContain(INIT_PROMPTS.projectsPick("1"));
    expect(io.prompts.some((p) => p.startsWith("Which project folder"))).toBe(false);
    expect(result.overlay.sources).toEqual([
      { kind: "claude-code", home, cwd: "/c/dev/app" },
      { kind: "claude-code", home, cwd: "C:\\dev\\app" },
    ]);
    expect(io.writes).toContain(
      INIT_PROMPTS.projectsChosen([`C:\\dev\\app ${INIT_PROMPTS.projectsLogFolders(2)}`]),
    );
  });

  it("1,3 writes one source per log folder of each pick", async () => {
    const result = await collectInitAnswers(fakeIo(walk("2,3")), seed, wizardDeps());
    expect(result.overlay.sources).toEqual([
      { kind: "claude-code", home, cwd: "C:\\dev\\site" },
      { kind: "claude-code", home, cwd: "C:\\dev\\notes" },
    ]);
    expect(result.captureAskedAndEmpty).toBe(false);
  });

  it("all in the list means the whole home, as Y does at the question before", async () => {
    const io = fakeIo(walk("all"));
    const result = await collectInitAnswers(io, seed, wizardDeps());
    expect(result.overlay.sources).toEqual([{ kind: "claude-code", home }]);
    expect(io.writes).toContain(INIT_PROMPTS.wholeHomeChosen(home));
  });

  it("re-asks on a number outside the list", async () => {
    const io = fakeIo(["copy", "", home, "pick", "9", "1", "n"]);
    const result = await collectInitAnswers(io, seed, wizardDeps());
    expect(io.writes).toContain(INIT_PROMPTS.projectsPickInvalid);
    expect(result.overlay.sources).toHaveLength(2);
  });

  it("a typed folder still works, with the typed question's notes", async () => {
    const io = fakeIo(walk("C:/dev/elsewhere"));
    const result = await collectInitAnswers(io, seed, wizardDeps());
    expect(result.overlay.sources).toEqual([{ kind: "claude-code", home, cwd: "C:/dev/elsewhere" }]);
    expect(io.writes.join("\n")).toMatch(/no project group/);
  });

  it("skip leaves copy off", async () => {
    const io = fakeIo(walk("skip"));
    const result = await collectInitAnswers(io, seed, wizardDeps());
    expect(result.overlay.sources).toBeUndefined();
    expect(result.captureSkippedCwd).toBe(true);
  });

  it("says it is reading before the list, then copies from the picks", async () => {
    const io = fakeIo(walk("2"));
    await collectInitAnswers(io, seed, wizardDeps());
    const reading = io.writes.indexOf(INIT_PROMPTS.projectsReading("Claude Code"));
    expect(reading).toBeGreaterThan(-1);
    expect(io.writes.findIndex((w) => w.startsWith("Which projects"))).toBeGreaterThan(reading);
    expect(io.writes).toContain(INIT_PROMPTS.projectsChosen(["C:\\dev\\site"]));
    expect(INIT_PROMPTS.projectsChosen(["a", "b"])).toMatch(/^Copying from 2 projects: a, b$/);
  });

  it("refuses a number past the rows on screen; all is the whole home", async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      label: `C:\\dev\\p${i + 1}`,
      cwds: [`C:\\dev\\p${i + 1}`],
      conversations: 1,
      lastActive: 25 - i,
      isTerminal: i === 0,
    }));
    const many = { ...wizardDeps(), listProjects: () => ({ rows, hiddenAutomated: 0, automatedRuns: 0 }) };
    const io = fakeIo(["copy", "", home, "pick", "21", "20", "n"]);
    const picked = await collectInitAnswers(io, seed, many);
    expect(io.writes).toContain(INIT_PROMPTS.projectsPickInvalid);
    expect(picked.overlay.sources).toEqual([{ kind: "claude-code", home, cwd: "C:\\dev\\p20" }]);
    const all = await collectInitAnswers(fakeIo(["copy", "", home, "pick", "all", "n"]), seed, many);
    expect(all.overlay.sources).toEqual([{ kind: "claude-code", home }]);
  });

  it("Enter is the terminal folder itself when it has no logs, and says so", async () => {
    const io = fakeIo(walk(""));
    const result = await collectInitAnswers(io, seed, wizardDeps("C:\\Users\\alex"));
    expect(io.prompts).toContain(INIT_PROMPTS.projectsPick("C:\\Users\\alex"));
    expect(io.writes).toContain(INIT_PROMPTS.projectsThisFolderNoLogs("C:\\Users\\alex", "Claude Code"));
    expect(result.overlay.sources).toEqual([{ kind: "claude-code", home, cwd: "C:\\Users\\alex" }]);
  });

  it("says a home of only automated runs has nothing to copy, and asks the typed question", async () => {
    const bots = path.join(root, "bots-home");
    for (const n of [1, 2]) {
      const cwd = `C:\\dev\\tool${n}`;
      const dir = path.join(bots, "projects", encodeProjectDir(cwd));
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "r.jsonl"), withCwd(cwd, "sdk-cli"));
    }
    const io = fakeIo(["copy", "", bots, "skip", "n"]);
    const result = await collectInitAnswers(io, seed, wizardDeps());
    const said = io.writes.indexOf(INIT_PROMPTS.projectsOnlyAutomated(2, "Claude Code"));
    expect(said).toBeGreaterThan(-1);
    expect(io.prompts).toContain(INIT_PROMPTS.cwd("C:\\dev\\app"));
    expect(result.captureSkippedCwd).toBe(true);
    expect(INIT_PROMPTS.projectsOnlyAutomated(1, "Claude Code")).toMatch(/^Found 1 automated Claude Code run \(/);
  });

  it("falls back to the typed question when the home has no projects", async () => {
    const empty = path.join(root, "empty-home");
    mkdirSync(empty, { recursive: true });
    const io = fakeIo(["copy", "", empty, "", "n"]);
    const d = wizardDeps();
    const result = await collectInitAnswers(io, seed, d);
    expect(io.prompts).toContain(INIT_PROMPTS.cwd("C:\\dev\\app"));
    expect(result.overlay.sources).toEqual([{ kind: "claude-code", home: empty, cwd: "C:\\dev\\app" }]);
  });

  it("falls back to the typed question when listing throws", async () => {
    const io = fakeIo(walk(""));
    const d = {
      ...wizardDeps(),
      listProjects: () => {
        throw new Error("EACCES");
      },
    };
    await collectInitAnswers(io, seed, d);
    expect(io.prompts).toContain(INIT_PROMPTS.cwd("C:\\dev\\app"));
  });

  it("Cursor keeps the typed question, with no reading line", async () => {
    const io = fakeIo(["copy", "cursor", home, "", "n"]);
    await collectInitAnswers(io, seed, wizardDeps());
    expect(io.prompts).toContain(INIT_PROMPTS.cwd("C:\\dev\\app"));
    expect(io.writes.some((w) => w.startsWith("Reading"))).toBe(false);
  });
});
