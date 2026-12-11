import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  PROJECT_CWD_MAX_BYTES,
  PROJECT_LIST_MAX_ROWS,
  formatProjectDay,
  formatProjectList,
  isTempPath,
  listClaudeCodeProjects,
  listProjects,
  parseProjectPick,
  projectKey,
  readCwdFromFile,
  type ProjectListing,
} from "../../src/cli/init-projects.js";
import {
  MAX_INIT_QUESTIONS,
  collectInitAnswers,
  type InitIo,
  type InitWizardDeps,
  type InitWizardSeed,
} from "../../src/cli/init-wizard.js";
import { INIT_PROMPTS } from "../../src/cli/init-knobs.js";
import { discoverClaudeCodeFiles } from "../../src/sources/claude-code.js";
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

function withCwd(cwd: string): string {
  return (
    line({ type: "summary", summary: "no cwd on this line" }) +
    line({ type: "user", cwd, message: { role: "user", content: "hello" } })
  );
}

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
  // Temporary: found by name (under the OS temp dir) and by cwd segment.
  transcript(
    encodeProjectDir(`${ALEX_TEMP}\\vitest-1`),
    "t1.jsonl",
    withCwd(`${ALEX_TEMP}\\vitest-1`),
    "2026-12-11",
  );
  transcript(encodeProjectDir("/tmp/run-1"), "t2.jsonl", withCwd("/tmp/run-1"), "2026-12-11");
  // No line names a cwd: the folder name stands in.
  transcript("C--dev-old", "o1.jsonl", line({ type: "summary", summary: "x" }), "2026-10-01");
  // A cwd that does not encode to its folder is not trusted.
  transcript("C--dev-weird", "w1.jsonl", withCwd("C:\\dev\\other"), "2026-09-01");
  // A folder with no transcripts is not a project.
  mkdirSync(path.join(home, "projects", "C--dev-empty"), { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const opts = { terminalCwd: "C:\\dev\\app", tmpDirs: [ALEX_TEMP] };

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
    ]);
    expect(listing.rows[0]!.isTerminal).toBe(true);
    expect(listing.rows.slice(1).every((r) => !r.isTerminal)).toBe(true);
  });

  it("merges two spellings of one folder into one row with both log folders", () => {
    const app = listClaudeCodeProjects(home, opts).rows[0]!;
    expect(app.cwds).toEqual(["/c/dev/app", "C:\\dev\\app"]);
    expect(app.conversations).toBe(3);
    expect(formatProjectDay(app.lastActive)).toBe("10 Dec 2026");
  });

  it("hides temporary folders, by name and by logged cwd, and counts them", () => {
    const listing = listClaudeCodeProjects(home, opts);
    expect(listing.hiddenTemp).toBe(2);
    expect(listing.rows.some((r) => /vitest|run-1/.test(r.label))).toBe(false);
  });

  it("never hides the terminal folder, even inside a temp dir", () => {
    const listing = listClaudeCodeProjects(home, { ...opts, terminalCwd: "/tmp/run-1" });
    expect(listing.rows[0]!.label).toBe("/tmp/run-1");
    expect(listing.rows[0]!.isTerminal).toBe(true);
    expect(listing.hiddenTemp).toBe(1);
  });

  it("stores only cwds the copy step resolves to the same folder", () => {
    const listing = listClaudeCodeProjects(home, opts);
    for (const row of listing.rows) {
      for (const cwd of row.cwds) {
        const files = discoverClaudeCodeFiles({ kind: "claude-code", home, cwd });
        expect(files.length).toBeGreaterThan(0);
      }
    }
    const weird = listing.rows.find((r) => r.label === "C--dev-weird")!;
    expect(weird.cwds).toEqual(["C--dev-weird"]);
  });

  it("is empty for a home with no projects folder", () => {
    expect(listClaudeCodeProjects(path.join(root, "none"), opts)).toEqual({
      rows: [],
      hiddenTemp: 0,
    });
  });

  it("lists only Claude Code", () => {
    expect(listProjects("cursor", home, opts)).toBeNull();
    expect(listProjects("grok", home, opts)).toBeNull();
    expect(listProjects("claude-code", home, opts)?.rows.length).toBe(5);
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
    expect(lines[0]).toBe("Which projects should Facthouse learn from?");
    expect(lines[1]).toMatch(/this folder first, then most recent/);
    expect(lines[2]).toMatch(/^\s+1\s+C:\\dev\\app\s+\(this folder\)\s+3 conversations\s+last 10 Dec 2026$/);
    expect(lines[4]).toMatch(/C:\\dev\\notes\s+1 conversation\s+last 14 Nov 2026$/);
    expect(text).toContain(INIT_PROMPTS.projectsHidden(2));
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
      hiddenTemp: 0,
    };
    const text = formatProjectList("Claude Code", "~/.claude", listing);
    expect(text).toContain(INIT_PROMPTS.projectsMore(7));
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
    listProjects: (kind, homeAbs, o) => listProjects(kind, homeAbs, { ...o, tmpDirs: [ALEX_TEMP] }),
  };
}

/** copy → claude-code → home → <pick> → More N */
const walk = (pick: string) => ["copy", "", home, pick, "n"];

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

  it("all takes every listed project and no temporary one", async () => {
    const result = await collectInitAnswers(fakeIo(walk("all")), seed, wizardDeps());
    const cwds = result.overlay.sources!.map((s) => s.cwd);
    expect(cwds).toHaveLength(6);
    expect(cwds.some((c) => /vitest|run-1/.test(c ?? ""))).toBe(false);
  });

  it("re-asks on a number outside the list", async () => {
    const io = fakeIo(["copy", "", home, "9", "1", "n"]);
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

  it("Enter is the terminal folder itself when it has no logs", async () => {
    const io = fakeIo(walk(""));
    const result = await collectInitAnswers(io, seed, wizardDeps("C:\\Users\\alex"));
    expect(io.prompts).toContain(INIT_PROMPTS.projectsPick("C:\\Users\\alex"));
    expect(result.overlay.sources).toEqual([{ kind: "claude-code", home, cwd: "C:\\Users\\alex" }]);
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

  it("Cursor keeps the typed question", async () => {
    const io = fakeIo(["copy", "cursor", home, "", "n"]);
    await collectInitAnswers(io, seed, wizardDeps());
    expect(io.prompts).toContain(INIT_PROMPTS.cwd("C:\\dev\\app"));
  });
});
