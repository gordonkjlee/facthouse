/**
 * Copy progress belongs to a conversation, not only a file path: a moved
 * home continues where it left off, a second copy of a conversation never
 * inserts a line twice, and an existing store migrates from its paths alone.
 * Synthetic transcripts only (Alex, Robin, Acme; C:\dev\app).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDatabase, openDatabase, pragmaWrite, type Db } from "../../src/db/connection.js";
import { applySchema, getSchemaVersion, SCHEMA_VERSION } from "../../src/db/schema.js";
import {
  claimLine,
  conversationWatermarks,
  getWatermark,
  placeWatermarks,
  upsertWatermark,
  watermarkKeyForPath,
} from "../../src/db/watermarks.js";
import { copySources } from "../../src/sources/copy.js";
import { copyClaudeCodeFile } from "../../src/sources/claude-code.js";
import { copyCursorFile } from "../../src/sources/cursor.js";
import { copyGrokFile } from "../../src/sources/grok.js";
import { lineIdentity } from "../../src/sources/jsonl-copy.js";
import { encodeProjectDir } from "../../src/sources/resolve.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";

const SESSION = "11111111-2222-4333-8444-555555555555";

/** A Claude Code line with its own uuid, as the client writes them. */
function line(n: number, text: string, role: "user" | "assistant" = "user"): string {
  return JSON.stringify({
    type: role,
    sessionId: SESSION,
    uuid: `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`,
    timestamp: `2026-12-01T10:${String(n % 60).padStart(2, "0")}:00.000Z`,
    message: { role, content: text },
  });
}

function writeLines(file: string, lines: string[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.map((l) => l + "\n").join(""), "utf-8");
}

async function eventCount(db: Db): Promise<number> {
  const row = (await db.prepare(`SELECT COUNT(*) AS n FROM session_events`).get()) as {
    n: number;
  };
  return Number(row.n);
}

async function contents(db: Db): Promise<string[]> {
  const rows = (await db
    .prepare(`SELECT content FROM session_events ORDER BY sequence`)
    .all()) as Array<{ content: string }>;
  return rows.map((r) => r.content);
}

let root: string;
let db: Db;

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "fh-copy-conv-"));
  db = openDatabase(":memory:");
  await applySchema(db);
});

afterEach(async () => {
  await closeDatabase(db);
  rmSync(root, { recursive: true, force: true });
});

const GROUP = encodeProjectDir("C:\\dev\\app");
const transcript = (home: string) => path.join(home, "projects", GROUP, `${SESSION}.jsonl`);

describe("a moved home", () => {
  it("continues where it left off and copies nothing twice", async () => {
    const home = path.join(root, "claude-alex");
    writeLines(transcript(home), [line(1, "Alex works at Acme."), line(2, "Noted.", "assistant")]);
    const first = await copySources(db, [{ kind: "claude-code", home }]);
    expect(first.events_inserted).toBe(2);

    const moved = path.join(root, "claude-alex-moved");
    renameSync(home, moved);
    const again = await copySources(db, [{ kind: "claude-code", home: moved }]);
    expect(again.events_inserted).toBe(0);
    expect(await eventCount(db)).toBe(2);

    // The new path has its own row at the progress it borrowed.
    const own = await getWatermark(db, path.resolve(transcript(moved)));
    expect(own).not.toBeNull();
    expect(own!.line_number).toBe(2);
    expect(own!.conversation_key).toBe(SESSION);

    // Growth at the new location is copied once.
    appendFileSync(transcript(moved), line(3, "Robin joined Acme.") + "\n");
    const grown = await copySources(db, [{ kind: "claude-code", home: moved }]);
    expect(grown.events_inserted).toBe(1);
    expect(await contents(db)).toEqual(["Alex works at Acme.", "Noted.", "Robin joined Acme."]);
  });
});

describe("two copies of one conversation", () => {
  for (const order of ["live first", "backup first"] as const) {
    it(`never inserts a line twice (${order})`, async () => {
      const live = path.join(root, "claude-live");
      writeLines(transcript(live), [line(1, "Alex works at Acme."), line(2, "Noted.", "assistant")]);
      const backup = path.join(root, "claude-backup");
      cpSync(live, backup, { recursive: true });
      appendFileSync(transcript(live), line(3, "Robin joined Acme.") + "\n");

      const sources =
        order === "live first"
          ? [{ kind: "claude-code", home: live }, { kind: "claude-code", home: backup }]
          : [{ kind: "claude-code", home: backup }, { kind: "claude-code", home: live }];
      await copySources(db, sources);
      expect(await eventCount(db)).toBe(3);

      appendFileSync(transcript(live), line(4, "Alex moved to Porto.") + "\n");
      const again = await copySources(db, sources);
      expect(again.events_inserted).toBe(1);
      const third = await copySources(db, sources);
      expect(third.events_inserted).toBe(0);
      expect(await contents(db)).toEqual([
        "Alex works at Acme.",
        "Noted.",
        "Robin joined Acme.",
        "Alex moved to Porto.",
      ]);
    });
  }

  it("copies only the new lines of a copy that diverged", async () => {
    const live = path.join(root, "claude-live");
    writeLines(transcript(live), [line(1, "Alex works at Acme."), line(2, "Noted.", "assistant")]);
    await copySources(db, [{ kind: "claude-code", home: live }]);

    // Same first line, then a different second line: not a continuation and
    // not a prefix, so it is read from the start.
    const other = path.join(root, "claude-other");
    writeLines(transcript(other), [line(1, "Alex works at Acme."), line(9, "Alex prefers tea.")]);
    const result = await copySources(db, [{ kind: "claude-code", home: other }]);
    expect(result.events_inserted).toBe(1);
    expect(await contents(db)).toEqual(["Alex works at Acme.", "Noted.", "Alex prefers tea."]);
  });

  it("keeps a repeated message without a uuid when it is a different line", async () => {
    const home = path.join(root, "cursor-alex");
    const file = path.join(home, "projects", "c-dev-app", "agent-transcripts", "conv-1.jsonl");
    const said = JSON.stringify({ role: "user", message: { content: "continue" } });
    writeLines(file, [said, said]);
    const result = await copySources(db, [{ kind: "cursor", home }]);
    expect(result.events_inserted).toBe(2);
  });
});

describe("a store copied before this version", () => {
  /** Make the store look like one written by the previous version. */
  async function forgetConversations(target: Db): Promise<void> {
    await target.exec(`DELETE FROM source_line_ids`);
    await target.exec(`UPDATE source_watermarks SET source_kind = '', conversation_key = ''`);
  }

  it("skips a backup that is an older copy, without line ids to go on", async () => {
    const live = path.join(root, "claude-live");
    writeLines(transcript(live), [line(1, "Alex works at Acme."), line(2, "Noted.", "assistant")]);
    const backup = path.join(root, "claude-backup");
    cpSync(live, backup, { recursive: true });
    appendFileSync(transcript(live), line(3, "Robin joined Acme.") + "\n");
    await copySources(db, [{ kind: "claude-code", home: live }]);
    await forgetConversations(db);
    expect(await placeWatermarks(db)).toBe(1);

    const result = await copySources(db, [{ kind: "claude-code", home: backup }]);
    expect(result.events_inserted).toBe(0);
    expect(await eventCount(db)).toBe(3);
    const own = await getWatermark(db, path.resolve(transcript(backup)));
    expect(own?.line_number).toBe(2);
  });

  it("continues a moved home from the migrated rows", async () => {
    const home = path.join(root, "claude-alex");
    writeLines(transcript(home), [line(1, "Alex works at Acme.")]);
    await copySources(db, [{ kind: "claude-code", home }]);
    await forgetConversations(db);
    await placeWatermarks(db);
    const moved = path.join(root, "claude-moved");
    renameSync(home, moved);
    const result = await copySources(db, [{ kind: "claude-code", home: moved }]);
    expect(result.events_inserted).toBe(0);
  });
});

describe("conversation keys", () => {
  it("the migration names the same conversation the copier does, for every layout", async () => {
    const claudeFlat = transcript(path.join(root, "cc"));
    const claudeNested = path.join(root, "cc2", "projects", GROUP, "sessions", "x", `${SESSION}.jsonl`);
    const cursorFlat = path.join(root, "cu", "projects", "c-dev-app", "agent-transcripts", "conv-1.jsonl");
    const cursorNested = path.join(root, "cu2", "projects", "c-dev-app", "agent-transcripts", "conv-2", "conv-2.jsonl");
    const grok = path.join(root, "gk", "sessions", "C%3A%5Cdev%5Capp", "grok-sess-1", "chat_history.jsonl");
    writeLines(claudeFlat, [line(1, "Alex works at Acme.")]);
    writeLines(claudeNested, [line(2, "Robin joined Acme.")]);
    const cursorLine = JSON.stringify({ role: "user", message: { content: "Alex prefers tea." } });
    writeLines(cursorFlat, [cursorLine]);
    writeLines(cursorNested, [cursorLine]);
    writeLines(grok, [JSON.stringify({ type: "user", content: [{ type: "text", text: "Alex prefers tea." }] })]);

    await copyClaudeCodeFile(db, claudeFlat);
    await copyClaudeCodeFile(db, claudeNested);
    await copyCursorFile(db, cursorFlat);
    await copyCursorFile(db, cursorNested);
    await copyGrokFile(db, grok);

    for (const file of [claudeFlat, claudeNested, cursorFlat, cursorNested, grok]) {
      const row = await getWatermark(db, path.resolve(file));
      expect(row, file).not.toBeNull();
      const derived = watermarkKeyForPath(path.resolve(file));
      expect({ kind: row!.source_kind, key: row!.conversation_key }, file).toEqual({
        kind: derived.source_kind,
        key: derived.conversation_key,
      });
    }
    expect((await conversationWatermarks(db, "grok", "grok-sess-1")).length).toBe(1);
  });

  it("a line with a uuid is the same line wherever it sits; one without depends on its position", () => {
    const withUuid = line(1, "Alex works at Acme.");
    expect(lineIdentity("claude-code", SESSION, withUuid, 1)).toBe(
      lineIdentity("claude-code", SESSION, withUuid, 7),
    );
    const plain = JSON.stringify({ role: "user", message: { content: "continue" } });
    expect(lineIdentity("cursor", "conv-1", plain, 1)).not.toBe(
      lineIdentity("cursor", "conv-1", plain, 2),
    );
    // Scoped to the conversation and the client.
    expect(lineIdentity("claude-code", SESSION, withUuid, 1)).not.toBe(
      lineIdentity("claude-code", "other-session", withUuid, 1),
    );
    // A signed 64-bit integer in decimal.
    const id = lineIdentity("claude-code", SESSION, withUuid, 1);
    expect(id).toMatch(/^-?\d+$/);
    expect(BigInt.asIntN(64, BigInt(id))).toBe(BigInt(id));
  });
});

describe("line identity and borrowed progress", () => {
  it("a line that keeps its uuid but changes its text is copied", async () => {
    const home = path.join(root, "claude-alex");
    const file = transcript(home);
    writeLines(file, [line(1, "Alex works at Acme.")]);
    await copySources(db, [{ kind: "claude-code", home }]);
    // Rewritten in place: same uuid, new text.
    writeLines(file, [line(1, "Alex works at Globex.")]);
    const again = await copySources(db, [{ kind: "claude-code", home }]);
    expect(again.events_inserted).toBe(1);
    expect(await contents(db)).toEqual(["Alex works at Acme.", "Alex works at Globex."]);
  });

  it("copies an edit in the middle of a second copy, even when head and tail match", async () => {
    const live = path.join(root, "claude-live");
    const pad = "x".repeat(300);
    writeLines(transcript(live), [
      line(1, `Alex works at Acme. ${pad}`),
      line(2, "Robin likes tea."),
      line(3, `Noted. ${pad}`, "assistant"),
    ]);
    await copySources(db, [{ kind: "claude-code", home: live }]);
    // Same length, same first and last 256 bytes, one line changed between.
    const other = path.join(root, "claude-other");
    writeLines(transcript(other), [
      line(1, `Alex works at Acme. ${pad}`),
      line(2, "Robin likes ale."),
      line(3, `Noted. ${pad}`, "assistant"),
    ]);
    const result = await copySources(db, [{ kind: "claude-code", home: other }]);
    expect(result.events_inserted).toBe(1);
    expect(await contents(db)).toContain("Robin likes ale.");
  });

  it("two equal copies of a conversation without uuids grow once", async () => {
    const said = (text: string) => JSON.stringify({ role: "user", message: { content: text } });
    const fileIn = (home: string) =>
      path.join(home, "projects", "c-dev-app", "agent-transcripts", "conv-1.jsonl");
    const a = path.join(root, "cursor-a");
    const b = path.join(root, "cursor-b");
    writeLines(fileIn(a), [said("Alex prefers tea."), said("continue")]);
    writeLines(fileIn(b), [said("Alex prefers tea."), said("continue")]);
    const sources = [{ kind: "cursor", home: a }, { kind: "cursor", home: b }];
    expect((await copySources(db, sources)).events_inserted).toBe(2);
    appendFileSync(fileIn(a), said("continue") + "\n");
    appendFileSync(fileIn(b), said("continue") + "\n");
    expect((await copySources(db, sources)).events_inserted).toBe(1);
    expect((await copySources(db, sources)).events_inserted).toBe(0);
    expect(await eventCount(db)).toBe(3);
  });

  it("a moved Grok home continues end to end", async () => {
    const fileIn = (home: string) =>
      path.join(home, "sessions", "C%3A%5Cdev%5Capp", "grok-sess-1", "chat_history.jsonl");
    const said = (text: string) => JSON.stringify({ type: "user", content: [{ type: "text", text }] });
    const home = path.join(root, "grok-alex");
    writeLines(fileIn(home), [said("Alex prefers tea."), said("Robin likes ale.")]);
    expect((await copySources(db, [{ kind: "grok", home }])).events_inserted).toBe(2);
    const moved = path.join(root, "grok-moved");
    renameSync(home, moved);
    expect((await copySources(db, [{ kind: "grok", home: moved }])).events_inserted).toBe(0);
    appendFileSync(fileIn(moved), said("Alex moved to Porto.") + "\n");
    expect((await copySources(db, [{ kind: "grok", home: moved }])).events_inserted).toBe(1);
  });

  it("claimLine is true once per id", async () => {
    expect(await claimLine(db, "42")).toBe(true);
    expect(await claimLine(db, "42")).toBe(false);
    expect(await claimLine(db, "-42")).toBe(true);
  });

  it("conversationWatermarks lists one conversation's files, furthest first", async () => {
    const row = (p: string, offset: number, key: string) =>
      upsertWatermark(db, {
        path: p,
        byte_offset: offset,
        line_number: 1,
        fingerprint: "a:b:1",
        source_kind: "claude-code",
        conversation_key: key,
      });
    await row("/alex/a.jsonl", 10, "conv-1");
    await row("/alex/b.jsonl", 30, "conv-1");
    await row("/alex/c.jsonl", 20, "conv-2");
    const rows = await conversationWatermarks(db, "claude-code", "conv-1");
    expect(rows.map((r) => r.path)).toEqual(["/alex/b.jsonl", "/alex/a.jsonl"]);
    expect(await conversationWatermarks(db, "cursor", "conv-1")).toEqual([]);
  });
});

describe("schema v34", () => {
  const OLD_ROWS = [
    "C:/Users/alex/.claude/projects/C--dev-app/11111111-2222-4333-8444-555555555555.jsonl",
    "C:/Users/alex/.claude/projects/C--dev-app/sessions/x/conv-a.jsonl",
    "C:/Users/alex/.cursor/projects/c-dev-app/agent-transcripts/conv-b.jsonl",
    "C:/Users/alex/.grok/sessions/C%3A%5Cdev%5Capp/grok-c/chat_history.jsonl",
  ];
  const EXPECTED = [
    ["claude-code", "11111111-2222-4333-8444-555555555555"],
    ["claude-code", "conv-a"],
    ["cursor", "conv-b"],
    ["grok", "grok-c"],
  ];

  it("names every existing row from its path alone, on SQLite", async () => {
    const old = openDatabase(":memory:");
    try {
      await applySchema(old);
      expect(SCHEMA_VERSION).toBe(34);
      await old.exec(`DROP INDEX idx_source_watermarks_conversation`);
      await old.exec(`ALTER TABLE source_watermarks DROP COLUMN source_kind`);
      await old.exec(`ALTER TABLE source_watermarks DROP COLUMN conversation_key`);
      await old.exec(`DROP TABLE source_line_ids`);
      await pragmaWrite(old, "user_version = 33");
      for (const p of OLD_ROWS) {
        await old
          .prepare(
            `INSERT INTO source_watermarks (path, byte_offset, line_number, fingerprint, updated_at)
             VALUES (?, 10, 1, 'a:b:10', '2026-12-01T00:00:00.000Z')`,
          )
          .run(p);
      }
      // The paths do not exist: the migration must not need them.
      await applySchema(old);
      expect(await getSchemaVersion(old)).toBe(34);
      const rows = (await old
        .prepare(`SELECT path, source_kind, conversation_key, byte_offset FROM source_watermarks ORDER BY path`)
        .all()) as Array<{ path: string; source_kind: string; conversation_key: string; byte_offset: number }>;
      const byPath = new Map(rows.map((r) => [r.path, r]));
      OLD_ROWS.forEach((p, i) => {
        expect([byPath.get(p)!.source_kind, byPath.get(p)!.conversation_key]).toEqual(EXPECTED[i]);
        expect(byPath.get(p)!.byte_offset).toBe(10);
      });
      await old.prepare(`INSERT INTO source_line_ids (id) VALUES (?)`).run("-9223372036854775808");
    } finally {
      await closeDatabase(old);
    }
  });

  it("names every existing row from its path alone, on Postgres", async () => {
    const pg = await openPgliteDatabase();
    try {
      await pg.exec(`DROP INDEX idx_source_watermarks_conversation`);
      await pg.exec(`ALTER TABLE source_watermarks DROP COLUMN source_kind`);
      await pg.exec(`ALTER TABLE source_watermarks DROP COLUMN conversation_key`);
      await pg.exec(`DROP TABLE source_line_ids`);
      await pg.exec(`DELETE FROM schema_migrations`);
      await pg.prepare(`INSERT INTO schema_migrations (version) VALUES (?)`).run(33);
      for (const p of OLD_ROWS) {
        await pg
          .prepare(
            `INSERT INTO source_watermarks (path, byte_offset, line_number, fingerprint, updated_at)
             VALUES (?, 10, 1, 'a:b:10', '2026-12-01T00:00:00.000Z')`,
          )
          .run(p);
      }
      await applySchema(pg);
      expect(await getSchemaVersion(pg)).toBe(34);
      for (const [i, p] of OLD_ROWS.entries()) {
        const row = (await pg
          .prepare(`SELECT source_kind, conversation_key FROM source_watermarks WHERE path = ?`)
          .get(p)) as { source_kind: string; conversation_key: string };
        expect([row.source_kind, row.conversation_key]).toEqual(EXPECTED[i]);
      }
      // The line table exists and refuses a second copy of a line.
      const first = await pg.prepare(`INSERT INTO source_line_ids (id) VALUES (?) ON CONFLICT DO NOTHING`).run("9223372036854775807");
      const second = await pg.prepare(`INSERT INTO source_line_ids (id) VALUES (?) ON CONFLICT DO NOTHING`).run("9223372036854775807");
      expect(Number(first.changes)).toBe(1);
      expect(Number(second.changes)).toBe(0);
    } finally {
      await closeDatabase(pg);
    }
  });

  it("copies on Postgres without inserting a moved conversation twice", async () => {
    const pg = await openPgliteDatabase();
    try {
      const home = path.join(root, "claude-pg");
      writeLines(transcript(home), [line(1, "Alex works at Acme.")]);
      await copySources(pg, [{ kind: "claude-code", home }]);
      const moved = path.join(root, "claude-pg-moved");
      renameSync(home, moved);
      const again = await copySources(pg, [{ kind: "claude-code", home: moved }]);
      expect(again.events_inserted).toBe(0);
      expect(readFileSync(transcript(moved), "utf-8")).toContain("Alex works at Acme.");
    } finally {
      await closeDatabase(pg);
    }
  });
});
