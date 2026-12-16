/**
 * `record` runs from hooks and never upgrades a store. When it cannot write
 * (the store is older than this Facthouse, or this Facthouse may only read
 * it), the line is held on disk and the next opener that can write inserts it
 * exactly once, in order, with its original times.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../../src/db/connection.js";

const { openDatabase, closeDatabase, pragmaWrite } = await import("../../src/db/connection.js");
const { applySchema, getSchemaVersion, MIGRATIONS } = await import("../../src/db/schema.js");
const { SCHEMA_VERSION } = await import("../../src/db/schema-version.js");
const { STORE_GUARD_FUNCTION } = await import("../../src/db/store-guard.js");
const { prepareStore } = await import("../../src/db/store-open.js");
const held = await import("../../src/db/held-events.js");
const { recordEvent } = await import("../../src/cli/record.js");

let dataDir: string;
let file: string;

/** No store selected from the developer's own shell. */
function env(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(e)) if (k.startsWith("FACTHOUSE_")) delete e[k];
  delete e.CLAUDE_PROJECT_DIR;
  return e;
}

async function storeAt35(): Promise<void> {
  const db = openDatabase(file);
  for (const step of MIGRATIONS) {
    if (step.to > 35) break;
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = OFF");
    await db.transaction(() => step.apply(db, 0));
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = ON");
    await pragmaWrite(db, `user_version = ${step.to}`);
  }
  await closeDatabase(db);
}

async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const db = openDatabase(file);
  try {
    return await fn(db);
  } finally {
    await closeDatabase(db);
  }
}

async function events(db: Db): Promise<Array<{ id: string; content: string; sequence: number; created_at: string }>> {
  return (await db
    .prepare(`SELECT id, content, sequence, created_at FROM session_events ORDER BY sequence`)
    .all()) as Array<{ id: string; content: string; sequence: number; created_at: string }>;
}

function line(content: string) {
  return { role: "user" as const, eventType: "message" as const, content, dataDir, env: env() };
}

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "fh-held-"));
  file = path.join(dataDir, "memory.db");
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("record on a store it cannot write", () => {
  it("writes straight in on a new store (nothing to upgrade)", async () => {
    const out = await recordEvent(line("first line"));
    expect(out.kind).toBe("inserted");
    expect(await withDb(getSchemaVersion)).toBe(SCHEMA_VERSION);
  });

  it("holds the line on an older store, leaves the store alone, and the next writer adds it", async () => {
    await storeAt35();
    const out = await recordEvent(line("said before the upgrade"));
    expect(out.kind).toBe("held");
    if (out.kind !== "held") return;
    expect(out.reason).toContain("upgrade --data");
    expect(held.heldEventCounts(dataDir).files).toBe(1);
    expect(await withDb(getSchemaVersion)).toBe(35);
    expect(await withDb(events)).toHaveLength(0);

    const state = await withDb((db) => prepareStore(db, dataDir, { purpose: "write" }));
    expect(state.mode).toBe("write");
    expect(state.ingested).toBe(1);
    const rows = await withDb(events);
    expect(rows.map((r) => r.id)).toEqual([out.id]);
    expect(held.heldEventCounts(dataDir).files).toBe(0);
  });

  it("holds the line on a store this Facthouse may only read", async () => {
    await withDb((db) => applySchema(db));
    const raw = new DatabaseSync(file);
    raw.function(STORE_GUARD_FUNCTION, () => 999);
    raw.exec(`UPDATE store_meta SET value = '${SCHEMA_VERSION + 1}' WHERE key = 'min_write_schema'`);
    raw.close();
    const out = await recordEvent(line("while read-only"));
    expect(out.kind).toBe("held");
    if (out.kind === "held") expect(out.reason).toContain("can read it but not change it");
    expect(await withDb(events)).toHaveLength(0);
  });

  it("adds held lines oldest first, before a new one, keeping their own times", async () => {
    await storeAt35();
    const first = await recordEvent(line("one"));
    await new Promise((r) => setTimeout(r, 5));
    const second = await recordEvent(line("two"));
    expect(first.kind).toBe("held");
    expect(second.kind).toBe("held");
    await withDb((db) => prepareStore(db, dataDir, { purpose: "write" }));
    const third = await recordEvent(line("three"));
    expect(third.kind).toBe("inserted");
    const rows = await withDb(events);
    expect(rows.map((r) => r.content)).toEqual(["one", "two", "three"]);
    expect(rows[0].created_at < rows[1].created_at).toBe(true);
  });

  it("inserts a held line once even when it is ingested twice", async () => {
    await withDb((db) => applySchema(db));
    const result = held.holdEvent(dataDir, {
      role: "user",
      event_type: "message",
      content: "twice",
      content_type: "text",
      session_id: "conv-1",
      speaker: null,
      occurred_at: null,
      project: null,
      label_project: null,
    });
    expect(result.held).toBe(true);
    if (!result.held) return;
    // A crash between commit and delete: the file is still there next time.
    const spare = `${result.file}.copy`;
    copyFileSync(result.file, spare);
    await withDb((db) => held.ingestHeldEvents(db, dataDir));
    copyFileSync(spare, result.file);
    rmSync(spare);
    await withDb((db) => held.ingestHeldEvents(db, dataDir));
    const rows = await withDb(events);
    expect(rows.filter((r) => r.content === "twice")).toHaveLength(1);
  });

  it("sets aside a file that is not a held line instead of retrying it for ever", async () => {
    await withDb((db) => applySchema(db));
    const dir = held.heldEventsPath(dataDir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "2026-01-01T00-00-00-000Z-1-aa.json"), "{not json");
    expect((await withDb((db) => held.ingestHeldEvents(db, dataDir))).inserted).toBe(0);
    expect(readdirSync(dir)).toEqual(["2026-01-01T00-00-00-000Z-1-aa.json.bad"]);
  });

  it("stops holding past the cap and says so", async () => {
    await storeAt35();
    const dir = held.heldEventsPath(dataDir);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < held.HELD_EVENTS_MAX_FILES; i += 1) {
      writeFileSync(path.join(dir, `filler-${String(i).padStart(4, "0")}.json`), "{}");
    }
    const out = await recordEvent(line("one too many"));
    expect(out.kind).toBe("dropped");
    if (out.kind === "dropped") {
      expect(out.reason).toContain("The folder of lines waiting for it");
      expect(out.reason).toContain("is full, so this line was not kept.");
      expect(out.reason).not.toMatch(/\bevents?\b/);
    }
    expect(existsSync(dir)).toBe(true);
  });
});

describe("adding held lines", () => {
  function heldLine(content: string, extra: Partial<Parameters<typeof held.holdEvent>[1]> = {}) {
    return {
      role: "user" as const,
      event_type: "message" as const,
      content,
      content_type: "text" as const,
      session_id: "conv-1",
      speaker: null,
      occurred_at: null,
      project: null,
      label_project: null,
      ...extra,
    };
  }

  it("never turns a healthy store away when a held line will not go in", async () => {
    await withDb((db) => applySchema(db));
    // A line the store rejects (an unknown role fails its CHECK), held first.
    const bad = held.holdEvent(dataDir, heldLine("cannot go in", { role: "nobody" as never }));
    await new Promise((r) => setTimeout(r, 5));
    const good = held.holdEvent(dataDir, heldLine("goes in next time"));
    expect(bad.held && good.held).toBe(true);

    // Precondition: inserting the bad line on its own fails.
    const direct = await withDb((db) => held.ingestHeldEvents(db, dataDir));
    expect(direct.failed).toBe(1);
    expect(direct.waiting).toBe(1);

    // The store stays writable, the bad file is set aside, the next line goes in.
    const state = await withDb((db) => prepareStore(db, dataDir, { purpose: "write" }));
    expect(state.mode).toBe("write");
    expect(state.ingested).toBe(1);
    expect(readdirSync(held.heldEventsPath(dataDir)).filter((n) => n.endsWith(".bad"))).toHaveLength(1);
    expect(held.heldEventCounts(dataDir)).toMatchObject({ files: 0, setAside: 1 });
    // And a new record is not lost because of it.
    const out = await recordEvent(line("still recorded"));
    expect(out.kind).toBe("inserted");
  });

  it("joins the session that was latest when the line was held", async () => {
    await storeAt35();
    const db = openDatabase(file);
    await db
      .prepare(
        `INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at)
         VALUES ('then', 'cli', NULL, '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`,
      )
      .run();
    await closeDatabase(db);
    const out = await recordEvent(line("no conversation id"));
    expect(out.kind).toBe("held");
    // A newer session appears before the line is added.
    await withDb(async (db2) => {
      await prepareStore(db2, dataDir, { purpose: "read" });
      await db2
        .prepare(
          `INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at)
           VALUES ('later', 'cli', NULL, '2026-06-01T00:00:00.000Z', '2100-01-01T00:00:00.000Z')`,
        )
        .run();
    });
    await withDb((db3) => prepareStore(db3, dataDir, { purpose: "write" }));
    const row = (await withDb((db4) =>
      db4.prepare(`SELECT mcp_session_id FROM session_events WHERE content = 'no conversation id'`).get(),
    )) as { mcp_session_id: string };
    expect(row.mcp_session_id).toBe("then");
    // And adding it late did not move that session's last activity backwards.
    const later = (await withDb((db5) =>
      db5.prepare(`SELECT last_activity_at FROM sessions WHERE id = 'then'`).get(),
    )) as { last_activity_at: string };
    expect(later.last_activity_at).toBe("2099-01-01T00:00:00.000Z");
  });

  it("holds a new line behind earlier ones still waiting, so the order is kept", async () => {
    await withDb((db) => applySchema(db));
    held.holdEvent(dataDir, heldLine("cannot go in", { role: "nobody" as never }));
    await new Promise((r) => setTimeout(r, 5));
    held.holdEvent(dataDir, heldLine("said first"));
    await new Promise((r) => setTimeout(r, 5));
    // The bad line is set aside, but "said first" is behind it and still waits.
    const out = await recordEvent({ ...line("said second"), sessionId: "conv-1" });
    expect(out.kind).toBe("held");
    if (out.kind === "held") expect(out.reason).toContain("earlier line");
    await withDb((db) => prepareStore(db, dataDir, { purpose: "write" }));
    const rows = await withDb(events);
    expect(rows.map((r) => r.content)).toEqual(["said first", "said second"]);
  });
});

describe("a busy store holds the line", () => {
  it("another process holding the write lock past the busy timeout: held in pending/, not lost", async () => {
    await withDb(async (db) => {
      await applySchema(db);
    });
    const writer = new DatabaseSync(file);
    writer.function(STORE_GUARD_FUNCTION, () => SCHEMA_VERSION);
    writer.exec("BEGIN IMMEDIATE");
    let out: Awaited<ReturnType<typeof recordEvent>>;
    try {
      out = await recordEvent({ ...line("said while busy"), sessionId: "conv-1" });
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
    expect(out.kind).toBe("held");
    expect(held.heldEventCounts(dataDir).files).toBe(1);
    // The next opener that can write adds it.
    await withDb(async (db) => {
      await prepareStore(db, dataDir, { purpose: "write" });
      expect((await events(db)).map((e) => e.content)).toEqual(["said while busy"]);
    });
  }, 30_000);
});

describe("what record says when the store is busy", () => {
  const CLI = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../../dist/cli/index.js");
  /** Run `facthouse record` while another connection holds the write lock. */
  async function recordWhileBusy(): Promise<{ status: number | null; stderr: string; stdout: string }> {
    const { spawnSync } = await import("node:child_process");
    const { withoutStoreEnv } = await import("../helpers/cli-env.js");
    const writer = new DatabaseSync(file);
    writer.function(STORE_GUARD_FUNCTION, () => SCHEMA_VERSION);
    writer.exec("BEGIN IMMEDIATE");
    try {
      return spawnSync(process.execPath, [CLI, "record", "--data", dataDir, "--content", "Alex prefers green tea."], {
        env: { ...withoutStoreEnv(process.env), HOME: dataDir, USERPROFILE: dataDir, FACTHOUSE_PROVIDER: "heuristic" },
        encoding: "utf-8",
        timeout: 30_000,
      });
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
  }

  it.runIf(existsSync(CLI))("held: the cause once, then held until then (no second 'held')", async () => {
    await withDb((db) => applySchema(db));
    const r = await recordWhileBusy();
    expect(r.status, r.stderr).toBe(0);
    const said = r.stderr.split(/\r?\n/).filter((l) => /busy/.test(l));
    expect(said).toEqual([
      "The store was busy (another process was writing to it); the next Facthouse run that can write to it adds the lines waiting for it. This line is held until then.",
    ]);
    expect(JSON.parse(r.stdout)).toMatchObject({ held: true });
  }, 60_000);

  it.runIf(existsSync(CLI))("held folder full: the cause, then not kept (never 'held')", async () => {
    await withDb((db) => applySchema(db));
    const dir = held.heldEventsPath(dataDir);
    mkdirSync(dir, { recursive: true });
    // Set-aside files fill the folder without being lines waiting ahead of this one.
    for (let i = 0; i < held.HELD_EVENTS_MAX_FILES; i += 1) {
      writeFileSync(path.join(dir, `filler-${String(i).padStart(4, "0")}.json.bad`), "{}");
    }
    const r = await recordWhileBusy();
    expect(r.status, r.stderr).toBe(0);
    const said = r.stderr.split(/\r?\n/).filter((l) => /busy/.test(l));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^The store was busy \(another process was writing to it\); .* is full, so this line was not kept\.$/);
    // The folder is named "held"; the sentence around it never says the line is held.
    expect(said[0]!.replace(/\([^)]*\)/g, "")).not.toMatch(/\bheld\b/);
    expect(JSON.parse(r.stdout)).toMatchObject({ held: false });
  }, 60_000);
});
