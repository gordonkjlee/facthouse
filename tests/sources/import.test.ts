/**
 * `facthouse import`'s engine: what a directory is, and a one-off copy that
 * shares the source walk (so a conversation reached both ways lands once).
 * Synthetic homes only (Alex, Robin, Acme; C:\dev\app).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDatabase, openDatabase, type Db } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { copySources, copyResolvedSources } from "../../src/sources/copy.js";
import {
  importDirectory,
  projectFolderParent,
  resolveImportTarget,
} from "../../src/sources/import.js";
import { encodeProjectDir } from "../../src/sources/resolve.js";

function line(session: string, n: number, text: string, entrypoint = "cli"): string {
  return JSON.stringify({
    type: "user",
    entrypoint,
    sessionId: session,
    uuid: `${session.slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, "0")}`,
    timestamp: `2026-12-01T10:${String(n % 60).padStart(2, "0")}:00.000Z`,
    message: { role: "user", content: text },
  });
}

/** A Claude Code home with conversations under one project. `sdk:` marks an automated run. */
function claudeHome(root: string, name: string, sessions: Record<string, string[]>): string {
  const home = path.join(root, name);
  const group = path.join(home, "projects", encodeProjectDir("C:\\dev\\app"));
  mkdirSync(group, { recursive: true });
  for (const [session, texts] of Object.entries(sessions)) {
    writeFileSync(
      path.join(group, `${session}.jsonl`),
      texts
        .map((t, i) =>
          t.startsWith("sdk:")
            ? line(session, i + 1, t.slice(4), "sdk-cli")
            : line(session, i + 1, t),
        )
        .map((l) => l + "\n")
        .join(""),
      "utf-8",
    );
  }
  return home;
}

const S1 = "11111111-2222-4333-8444-555555555555";
const S2 = "22222222-2222-4333-8444-555555555555";

async function contents(db: Db): Promise<string[]> {
  const rows = (await db
    .prepare(`SELECT content FROM session_events ORDER BY sequence`)
    .all()) as Array<{ content: string }>;
  return rows.map((r) => r.content);
}

let root: string;
let db: Db;
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "fh-import-"));
  db = openDatabase(":memory:");
  await applySchema(db);
});
afterEach(async () => {
  await closeDatabase(db);
  rmSync(root, { recursive: true, force: true });
});

describe("resolveImportTarget", () => {
  it("detects the one client whose adapter finds conversations", () => {
    const home = claudeHome(root, ".claude-old", { [S1]: ["Alex works at Acme."] });
    const target = resolveImportTarget({ dir: home, dataDir: path.join(root, "store") });
    expect(target).toEqual({
      kind: "ok",
      source: { kind: "claude-code", home: path.resolve(home) },
      files: 1,
    });
  });

  it("refuses a directory with no conversations and hints at a project folder", () => {
    const home = claudeHome(root, ".claude-old", { [S1]: ["Alex works at Acme."] });
    const group = path.join(home, "projects", encodeProjectDir("C:\\dev\\app"));
    const target = resolveImportTarget({ dir: group, dataDir: path.join(root, "store") });
    expect(target).toEqual({ kind: "empty", projectFolderParent: path.resolve(home) });
  });

  it("refuses a Facthouse store, and says when --from is the --data directory", () => {
    const store = path.join(root, "store");
    mkdirSync(store);
    writeFileSync(path.join(store, "memory.db"), "");
    expect(resolveImportTarget({ dir: store, dataDir: path.join(root, "other") }).kind).toBe(
      "store",
    );
    expect(resolveImportTarget({ dir: store, dataDir: store }).kind).toBe("same");
    expect(resolveImportTarget({ dir: `${store}${path.sep}`, dataDir: store }).kind).toBe("same");
  });

  it("refuses a missing directory", () => {
    expect(
      resolveImportTarget({ dir: path.join(root, "nope"), dataDir: root }).kind,
    ).toBe("missing");
  });

  it("asks for --kind when more than one client has conversations", () => {
    const dir = path.join(root, "mixed");
    mkdirSync(dir);
    const target = resolveImportTarget({
      dir,
      dataDir: path.join(root, "store"),
      discover: (s) => (s.kind === "grok" ? [] : ["x.jsonl"]),
      isDirectory: () => true,
    });
    expect(target).toEqual({ kind: "ambiguous", kinds: ["claude-code", "cursor"] });
  });

  it("--kind skips detection but still refuses an empty directory, naming the client it does hold", () => {
    const home = claudeHome(root, ".claude-old", { [S1]: ["Alex works at Acme."] });
    expect(
      resolveImportTarget({ dir: home, dataDir: path.join(root, "s"), kind: "cursor" }),
    ).toEqual({
      kind: "empty",
      projectFolderParent: null,
      wanted: "cursor",
      others: ["claude-code"],
    });
    expect(
      resolveImportTarget({ dir: home, dataDir: path.join(root, "s"), kind: "claude-code" })
        .kind,
    ).toBe("ok");
  });

  it("projectFolderParent only recognises projects/<group> and sessions/<group>", () => {
    expect(projectFolderParent(path.join("h", "projects", "g"))).toBe("h");
    expect(projectFolderParent(path.join("h", "sessions", "g"))).toBe("h");
    expect(projectFolderParent(path.join("h", "other", "g"))).toBeNull();
  });
});

describe("importDirectory", () => {
  it("copies every conversation once; running it again inserts nothing", async () => {
    const home = claudeHome(root, ".claude-old", {
      [S1]: ["Alex works at Acme."],
      [S2]: ["Robin drives a Fiat.", "Robin lives in Lisbon."],
    });
    const first = await importDirectory(db, { kind: "claude-code", home });
    expect(first.files).toBe(2);
    expect(first.events_inserted).toBe(3);
    const again = await importDirectory(db, { kind: "claude-code", home });
    expect(again.events_inserted).toBe(0);
    expect(again.files_unchanged).toBe(2);
    expect((await contents(db)).length).toBe(3);
  });

  it("a conversation reached by a source and an import is inserted once", async () => {
    const home = claudeHome(root, ".claude", { [S1]: ["Alex works at Acme."] });
    await copySources(db, [{ kind: "claude-code", home }]);
    const imported = await importDirectory(db, { kind: "claude-code", home });
    expect(imported.events_inserted).toBe(0);
    expect(await contents(db)).toEqual(["Alex works at Acme."]);
  });

  it("--since keeps conversations whose file changed in the window", async () => {
    const home = claudeHome(root, ".claude-old", {
      [S1]: ["Alex works at Acme."],
      [S2]: ["Robin drives a Fiat."],
    });
    const now = Date.parse("2026-12-11T12:00:00Z");
    const result = await importDirectory(
      db,
      { kind: "claude-code", home },
      {
        since: new Date(now - 30 * 86_400_000),
        mtimeMs: (file) =>
          file.includes(S1) ? now - 2 * 86_400_000 : now - 90 * 86_400_000,
      },
    );
    expect(result.files).toBe(1);
    expect(await contents(db)).toEqual(["Alex works at Acme."]);
  });

  it("a stop between files keeps whole files copied and reports the stop", async () => {
    const home = claudeHome(root, ".claude-old", {
      [S1]: ["Alex works at Acme."],
      [S2]: ["Robin drives a Fiat."],
    });
    let done = 0;
    const result = await importDirectory(
      db,
      { kind: "claude-code", home },
      { onFile: () => (done += 1), stopped: () => done >= 1 },
    );
    expect(result.stopped).toBe(true);
    expect(result.files_done).toBe(1);
    expect((await contents(db)).length).toBe(1);
    // Running it again continues: the second conversation comes in, nothing twice.
    const resumed = await importDirectory(db, { kind: "claude-code", home });
    expect(resumed.events_inserted).toBe(1);
    expect((await contents(db)).length).toBe(2);
  });
});

describe("automated runs", () => {
  it("import skips automated runs and counts them, now and on a re-run", async () => {
    const home = claudeHome(root, ".claude-old", {
      [S1]: ["Alex works at Acme."],
      [S2]: ["sdk:Summarise the user's notes."],
    });
    const first = await importDirectory(db, { kind: "claude-code", home });
    expect(first.events_inserted).toBe(1);
    expect(first.runs_skipped_automated).toBe(1);
    expect(first.automated_runs).toBe(1);
    expect(first.files_unchanged).toBe(0);
    const again = await importDirectory(db, { kind: "claude-code", home });
    // Not counted again for stats, but still named as automated, not "nothing new".
    expect(again.runs_skipped_automated).toBe(0);
    expect(again.automated_runs).toBe(1);
    expect(again.files_unchanged).toBe(1);
    expect(await contents(db)).toEqual(["Alex works at Acme."]);
  });

  it("copySources reports new automated skips, and include_automated still copies them", async () => {
    const home = claudeHome(root, ".claude", { [S2]: ["sdk:Summarise the user's notes."] });
    const skipped = await copySources(db, [{ kind: "claude-code", home }]);
    expect(skipped.runs_skipped_automated).toBe(1);
    expect(await contents(db)).toEqual([]);
    const included = await copySources(db, [
      { kind: "claude-code", home, include_automated: true },
    ]);
    expect(included.events_inserted).toBe(1);
    expect(await contents(db)).toEqual(["Summarise the user's notes."]);
  });
});

describe("stopping", () => {
  it("a stop set by a later turn of the event loop (a Ctrl+C handler) is seen between files", async () => {
    const sessions: Record<string, string[]> = {};
    for (let i = 0; i < 6; i++) {
      sessions[`${String(i).padStart(8, "0")}-2222-4333-8444-555555555555`] = [`Robin note ${i}.`];
    }
    const home = claudeHome(root, ".claude-old", sessions);
    let stop = false;
    setImmediate(() => {
      stop = true;
    });
    const result = await importDirectory(db, { kind: "claude-code", home }, { stopped: () => stop });
    expect(result.stopped).toBe(true);
    expect(result.files_done).toBeLessThan(6);
  });
});

describe("unreadable files", () => {
  it("a file gone before it is read counts as unread, not as nothing new", async () => {
    const home = claudeHome(root, ".claude-old", {
      [S1]: ["Alex works at Acme."],
      [S2]: ["Robin drives a Fiat."],
    });
    const result = await copyResolvedSources(db, [{ kind: "claude-code", home }], {
      fileFilter: (file) => {
        // Removed between discovery and copy, as a client may do mid-run.
        if (file.includes(S2)) rmSync(file);
        return true;
      },
    });
    expect(result.files_unread).toBe(1);
    expect(result.files_unchanged).toBe(0);
    expect(result.events_inserted).toBe(1);
  });
});

describe("copyResolvedSources", () => {
  it("reports progress per file and counts files with nothing new", async () => {
    const home = claudeHome(root, ".claude", {
      [S1]: ["Alex works at Acme."],
      [S2]: ["Robin drives a Fiat."],
    });
    const seen: Array<[number, number]> = [];
    const result = await copyResolvedSources(db, [{ kind: "claude-code", home }], {
      onFile: (done, total) => seen.push([done, total]),
    });
    expect(seen).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(result.files_unchanged).toBe(0);
    expect(result.stopped).toBe(false);
  });
});
