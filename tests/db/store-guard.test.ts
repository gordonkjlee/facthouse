/**
 * The store's write guard, the migration list and the store-open modes.
 *
 * Every store opener decides how it may use a store (store-open.ts); the
 * database enforces who may change it (store-guard.ts). These tests make the
 * guard fail first: each one asserts the precondition (the write would have
 * succeeded without the guard) before asserting the refusal.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../../src/db/connection.js";

const { openDatabase, closeDatabase, pragmaWrite, pragmaRead } = await import(
  "../../src/db/connection.js"
);
const { applySchema, getSchemaVersion, MIGRATIONS, stampsAt } = await import(
  "../../src/db/schema.js"
);
const { SCHEMA_VERSION } = await import("../../src/db/schema-version.js");
const guard = await import("../../src/db/store-guard.js");
const { applySqliteDiskBudget, bindDiskBudget } = await import("../../src/db/disk-budget.js");
const {
  prepareStore,
  backupStore,
  StoreBackupError,
  StoreUpgradeError,
  BACKUPS_DIR,
  BACKUPS_KEPT,
  mcpStoreMessage,
  STORE_BUSY_MESSAGE,
  upgradeNeededMessage,
  backupFailedMessage,
  upgradeOutcome,
  backupFormat,
  newUpgradeRecord,
  namedCopy,
  StoreUpgradeBusyError,
  DEFERRED_UPGRADE_START_LINE,
} = await import("../../src/db/store-open.js");
const { isStoreBusyError } = await import("../../src/db/connection.js");
const { CLI_NAME } = await import("../../src/identity.js");
const { UPGRADING_MESSAGE, STOPPING_MESSAGE } = await import("../../src/tools/store-gate.js");
const { openPgliteDatabase } = await import("../helpers/pglite-store.js");

let dir: string;
let dbPath: string;
const open: Db[] = [];

function openAt(file: string): Db {
  const db = openDatabase(file);
  open.push(db);
  return db;
}

/** A store built by the steps up to `version`, as an older engine left it. */
async function storeAt(file: string, version: number): Promise<Db> {
  const db = openAt(file);
  for (const step of MIGRATIONS) {
    if (step.to > version) break;
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = OFF");
    await db.transaction(() => step.apply(db, 0));
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = ON");
    await pragmaWrite(db, `user_version = ${step.to}`);
  }
  return db;
}

async function addSession(db: Db, id: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at)
       VALUES (?, 'test', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(id);
}

async function sessionCount(db: Db): Promise<number> {
  const row = (await db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get()) as { n: number };
  return Number(row.n);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "fh-guard-"));
  dbPath = path.join(dir, "memory.db");
});

afterEach(async () => {
  for (const db of open.splice(0)) await closeDatabase(db).catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
});

describe("MIGRATIONS", () => {
  it("is contiguous from 1 and ends at SCHEMA_VERSION", () => {
    MIGRATIONS.forEach((m, i) => expect(m.to).toBe(i + 1));
    expect(MIGRATIONS.at(-1)?.to).toBe(SCHEMA_VERSION);
  });

  it("says whom every step after the guard breaks, and why a 'none' is safe", () => {
    for (const m of MIGRATIONS.filter((m) => m.to > guard.GUARD_SINCE)) {
      expect(m.breaks, `step ${m.to}`).toBeDefined();
      if (m.breaks === "none") expect(m.why, `step ${m.to}`).toBeTruthy();
    }
  });

  it("stamps the guard at 36, and a later writers step raises it", () => {
    expect(stampsAt(35)).toEqual({ minWrite: 0, minRead: 0 });
    expect(stampsAt(36)).toEqual({ minWrite: 36, minRead: 0 });
    // 37 (lines skipped by choice) breaks writers: an older engine would read them.
    expect(stampsAt(37)).toEqual({ minWrite: 37, minRead: 0 });
  });
});

describe("guard triggers", () => {
  it("cover every base table on a fresh store and never a virtual or shadow table", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    expect(await guard.unguardedTables(db)).toEqual([]);
    const tables = await guard.guardedTables(db);
    expect(tables).toContain("facts");
    expect(tables).toContain("store_meta");
    expect(tables).not.toContain("facts_fts");
    expect(tables.some((t) => t.startsWith("facts_fts_"))).toBe(false);
  });

  it("cover every base table on a store upgraded from 35, with its rows kept", async () => {
    const old = await storeAt(dbPath, 35);
    await addSession(old, "kept");
    expect(await getSchemaVersion(old)).toBe(35);
    await applySchema(old);
    expect(await getSchemaVersion(old)).toBe(SCHEMA_VERSION);
    expect(await guard.unguardedTables(old)).toEqual([]);
    expect(await sessionCount(old)).toBe(1);
    const meta = await guard.readStoreMeta(old);
    expect(meta.minWrite).toBe(SCHEMA_VERSION);
    expect(meta.upgradedBy.at(-1)).toMatchObject({ from: 35, to: SCHEMA_VERSION });
    // An existing store stopped older writers: the briefing has a line to say.
    expect(meta.transition?.min_write).toBe(SCHEMA_VERSION);
    expect(guard.transitionNotice(meta)).toContain("can no longer save");
  });

  it("are not announced on a new store", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    const meta = await guard.readStoreMeta(db);
    expect(meta.transition).toBeNull();
    expect(meta.upgradedBy).toHaveLength(1);
    expect(meta.upgradedBy[0]).toMatchObject({ from: 0, to: SCHEMA_VERSION });
  });

  it("come back after a step that rebuilt a table (the rebuild drops them)", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    // A rebuild: create, copy, drop, rename — the old table's triggers go with it.
    await db.exec(`
      CREATE TABLE copy_skips_new AS SELECT * FROM copy_skips;
      DROP TABLE copy_skips;
      ALTER TABLE copy_skips_new RENAME TO copy_skips;
    `);
    expect(await guard.unguardedTables(db)).toEqual(["copy_skips"]);
    // Re-running the last step (as a later migration step would) puts them back.
    await pragmaWrite(db, "user_version = 35");
    await applySchema(db);
    expect(await guard.unguardedTables(db)).toEqual([]);
  });

  it("stop an engine released before the guard from writing, and let it read", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    await addSession(db, "a");
    // A connection that never registered the function: every release up to 0.51.
    const released = new DatabaseSync(dbPath);
    try {
      expect((released.prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number }).n).toBe(1);
      for (const sql of [
        `INSERT INTO sessions (id, started_at, last_activity_at) VALUES ('b', 'x', 'x')`,
        `INSERT OR IGNORE INTO sessions (id, started_at, last_activity_at) VALUES ('a', 'x', 'x')`,
        `UPDATE sessions SET project = 'p'`,
        `DELETE FROM sessions`,
      ]) {
        expect(() => released.exec(sql), sql).toThrow(/no such function: update_facthouse_engine_schema_check/);
      }
    } finally {
      released.close();
    }
    expect(await sessionCount(db)).toBe(1);
  });

  it("stop an engine below the stamp with the guard's own message", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    const older = new DatabaseSync(dbPath);
    older.function(guard.STORE_GUARD_FUNCTION, () => 35);
    const same = new DatabaseSync(dbPath);
    same.function(guard.STORE_GUARD_FUNCTION, () => SCHEMA_VERSION);
    try {
      // Precondition: an engine at the stamp can write.
      same.exec(`INSERT INTO sessions (id, started_at, last_activity_at) VALUES ('ok', 'x', 'x')`);
      let thrown: unknown;
      try {
        older.exec(`INSERT INTO sessions (id, started_at, last_activity_at) VALUES ('no', 'x', 'x')`);
      } catch (err) {
        thrown = err;
      }
      expect(guard.isStoreGuardError(thrown)).toBe(true);
      expect(String(thrown)).toContain(guard.STORE_GUARD_MESSAGE);
    } finally {
      older.close();
      same.close();
    }
    expect(await sessionCount(db)).toBe(1);
  });

  it("block a running engine on its next write once another raises the stamp", async () => {
    const running = openAt(dbPath);
    await applySchema(running);
    await addSession(running, "before");
    const newer = new DatabaseSync(dbPath);
    newer.function(guard.STORE_GUARD_FUNCTION, () => SCHEMA_VERSION + 1);
    try {
      newer.exec(`UPDATE store_meta SET value = '${SCHEMA_VERSION + 1}' WHERE key = 'min_write_schema'`);
    } finally {
      newer.close();
    }
    await expect(addSession(running, "after")).rejects.toThrow(guard.STORE_GUARD_MESSAGE);
    expect(await sessionCount(running)).toBe(1);
  });

  it("cannot be lowered by an engine below it", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    const older = new DatabaseSync(dbPath);
    older.function(guard.STORE_GUARD_FUNCTION, () => 35);
    try {
      expect(() =>
        older.exec(`UPDATE store_meta SET value = '0' WHERE key = 'min_write_schema'`),
      ).toThrow(guard.STORE_GUARD_MESSAGE);
    } finally {
      older.close();
    }
    expect((await guard.readStoreMeta(db)).minWrite).toBe(SCHEMA_VERSION);
  });
});

describe("prepareStore", () => {
  async function stampTo(db: Db, key: string, value: number, history?: string): Promise<void> {
    const raw = new DatabaseSync(dbPath);
    raw.function(guard.STORE_GUARD_FUNCTION, () => 999);
    try {
      raw.prepare(`UPDATE store_meta SET value = ? WHERE key = ?`).run(String(value), key);
      if (history) {
        raw.prepare(`UPDATE store_meta SET value = ? WHERE key = 'upgraded_by'`).run(history);
      }
    } finally {
      raw.close();
    }
    void db;
  }

  it("opens a store it may only read read-only, naming the version it needs", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    await stampTo(
      db,
      guard.META_MIN_WRITE,
      SCHEMA_VERSION + 1,
      JSON.stringify([{ engine: "9.9.0", from: 36, to: SCHEMA_VERSION + 1, at: "2026-12-12T00:00:00Z" }]),
    );
    const state = await prepareStore(db, dir, { purpose: "write", engine: "0.52.0" });
    expect(state.mode).toBe("read");
    expect(state.message).toContain("upgraded by Facthouse 9.9.0");
    expect(state.message).toContain("runs Facthouse 0.52.0, which can read it but not change it");
    expect(await pragmaRead(db, "query_only")).toBe(1);
    await expect(addSession(db, "x")).rejects.toThrow(/readonly/);
    expect(await sessionCount(db)).toBe(0);
  });

  it("refuses a store this engine may not read", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    await stampTo(db, guard.META_MIN_READ, SCHEMA_VERSION + 2);
    const state = await prepareStore(db, dir, { purpose: "read" });
    expect(state.mode).toBe("refused");
    expect(state.message).toContain("cannot read it");
  });

  it("upgrades an older store after a backup holding its rows", async () => {
    const old = await storeAt(dbPath, 35);
    await addSession(old, "kept");
    const state = await prepareStore(old, dir, { purpose: "write" });
    expect(state.mode).toBe("write");
    expect(state.upgraded?.from).toBe(35);
    const backup = state.upgraded?.backup;
    expect(backup).toBeTruthy();
    const copy = new DatabaseSync(backup!);
    try {
      expect((copy.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version).toBe(35);
      expect((copy.prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number }).n).toBe(1);
    } finally {
      copy.close();
    }
  });

  it("does not back up a new store", async () => {
    const db = openAt(dbPath);
    const state = await prepareStore(db, dir, { purpose: "write" });
    expect(state.upgraded?.backup).toBeNull();
    expect(readdirSync(dir)).not.toContain(BACKUPS_DIR);
  });

  it("changes nothing when the backup cannot be made", async () => {
    const old = await storeAt(dbPath, 35);
    await addSession(old, "kept");
    // A file where the backups folder should be: the copy cannot be written.
    writeFileSync(path.join(dir, BACKUPS_DIR), "in the way");
    await expect(prepareStore(old, dir, { purpose: "write" })).rejects.toBeInstanceOf(StoreBackupError);
    await expect(prepareStore(old, dir, { purpose: "write" })).rejects.toThrow(/upgrade --no-backup/);
    expect(await getSchemaVersion(old)).toBe(35);
    // The way out works.
    const state = await prepareStore(old, dir, { purpose: "write", backup: false });
    expect(state.mode).toBe("write");
    expect(await getSchemaVersion(old)).toBe(SCHEMA_VERSION);
  });

  it("keeps the newest backups only", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    const backups = path.join(dir, BACKUPS_DIR);
    for (let i = 0; i < BACKUPS_KEPT + 2; i += 1) {
      await backupStore(db, backups, 30 + i);
      await new Promise((r) => setTimeout(r, 15));
    }
    const left = readdirSync(backups).sort();
    expect(left).toHaveLength(BACKUPS_KEPT);
    expect(left.some((n) => n.startsWith("memory.v33."))).toBe(true);
    expect(left.some((n) => n.startsWith("memory.v30."))).toBe(false);
  });

  it("leaves the store at the last whole step when a step fails", async () => {
    const old = await storeAt(dbPath, 35);
    await addSession(old, "kept");
    const step = MIGRATIONS.find((m) => m.to === guard.GUARD_SINCE) as { apply: (db: Db, from: number) => Promise<void> };
    const original = step.apply;
    step.apply = async (db) => {
      await db.exec(`CREATE TABLE store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      await db.exec(`DELETE FROM sessions`);
      throw new Error("injected failure");
    };
    try {
      await expect(prepareStore(old, dir, { purpose: "write" })).rejects.toThrow(/injected failure/);
    } finally {
      step.apply = original;
    }
    expect(await getSchemaVersion(old)).toBe(35);
    expect(await sessionCount(old)).toBe(1);
    const tables = (await old.prepare(`SELECT name FROM sqlite_master WHERE name = 'store_meta'`).all()) as unknown[];
    expect(tables).toHaveLength(0);
    expect(readdirSync(path.join(dir, BACKUPS_DIR))).toHaveLength(1);
  });

  it("never upgrades an existing store for an inspector or a hook", async () => {
    const old = await storeAt(dbPath, 35);
    for (const purpose of ["inspect", "record"] as const) {
      const state = await prepareStore(old, dir, { purpose });
      expect(state.mode).toBe("upgrading");
      expect(state.message).toContain("upgrade --data");
    }
    expect(await getSchemaVersion(old)).toBe(35);
  });

  it("upgrades a store with a disk budget and sets no SQLite page limit", async () => {
    // The disk budget is Facthouse's own check on new lines and knowledge; it
    // never sets SQLite's page limit, so an upgrade has none to lift or put back.
    const old = await storeAt(dbPath, 35);
    await applySqliteDiskBudget(old, 1024 * 1024);
    bindDiskBudget(old, { bytes: 1024 * 1024, keepPerSession: 50 });
    const state = await prepareStore(old, dir, { purpose: "write", backup: false });
    expect(state.mode).toBe("write");
    expect(state.upgraded?.from).toBe(35);
    expect(await pragmaRead(old, "max_page_count")).toBe(4294967294);
  });
});

describe("postgres guard", () => {
  it("lets this engine write and stops a session that never said its schema", async () => {
    const pg = await openPgliteDatabase();
    try {
      await applySchema(pg);
      expect(await guard.unguardedTables(pg)).toEqual([]);
      expect((await guard.readStoreMeta(pg)).minWrite).toBe(SCHEMA_VERSION);
      await addSession(pg, "ok");
      expect(await sessionCount(pg)).toBe(1);
      // An old engine never set the setting; a RESET leaves it empty.
      await pg.exec(`RESET ${guard.POSTGRES_ENGINE_SETTING}`);
      await expect(addSession(pg, "old")).rejects.toThrow(guard.STORE_GUARD_MESSAGE);
      await pg.exec(`SELECT set_config('${guard.POSTGRES_ENGINE_SETTING}', '35', false)`);
      await expect(addSession(pg, "older")).rejects.toThrow(guard.STORE_GUARD_MESSAGE);
      await pg.exec(`SELECT set_config('${guard.POSTGRES_ENGINE_SETTING}', '${SCHEMA_VERSION}', false)`);
      await addSession(pg, "again");
      expect(await sessionCount(pg)).toBe(2);
    } finally {
      await closeDatabase(pg);
    }
  });
});

void mkdirSync;

describe("backups and later steps", () => {
  it("never collide: two copies in the same moment get their own names", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    const backups = path.join(dir, BACKUPS_DIR);
    const [a, b] = await Promise.all([backupStore(db, backups, 35), backupStore(db, backups, 35)]);
    expect(a).not.toBe(b);
    const left = readdirSync(backups);
    expect(left).toContain(path.basename(a));
    expect(left).toContain(path.basename(b));
    expect(left.some((n) => n.endsWith(".tmp"))).toBe(false);
  });

  it("does not back up a store another opener already upgraded", async () => {
    const old = await storeAt(dbPath, 35);
    const other = openAt(dbPath);
    await applySchema(other);
    const state = await prepareStore(old, dir, { purpose: "write" });
    expect(state.mode).toBe("write");
    expect(state.upgraded).toBeNull();
    expect(existsSyncSafe(path.join(dir, BACKUPS_DIR))).toBe(false);
  });

  it("refuses a later foreign-keys-off step that leaves a broken reference", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    const list = MIGRATIONS as unknown as Array<{ to: number; apply: (db: Db, from: number) => Promise<void>; foreignKeysOff?: boolean; breaks?: string }>;
    list.push({
      to: SCHEMA_VERSION + 1,
      foreignKeysOff: true,
      breaks: "writers",
      apply: async (d) => {
        await d.exec(`
          CREATE TABLE parent_t (id TEXT PRIMARY KEY);
          CREATE TABLE child_t (id TEXT PRIMARY KEY, parent TEXT REFERENCES parent_t(id));
          INSERT INTO child_t VALUES ('c', 'missing');
        `);
      },
    });
    try {
      await expect(applySchema(db)).rejects.toThrow(/broken foreign key/);
    } finally {
      list.pop();
    }
    expect(await getSchemaVersion(db)).toBe(SCHEMA_VERSION);
  });
});

describe("what a tool may say", () => {
  it("never names a command (the person runs those, not the assistant)", () => {
    const meta = { minWrite: 40, minRead: 41, upgradedBy: [], transition: null };
    const texts = [
      mcpStoreMessage(new StoreBackupError(dir, "no space left")),
      mcpStoreMessage(new StoreUpgradeError("step 37 failed", path.join(dir, "backups", "memory.v36.x.db"))),
      mcpStoreMessage(new Error("database is locked")),
      mcpStoreMessage(new Error("something else")),
      STORE_BUSY_MESSAGE,
      UPGRADING_MESSAGE,
      STOPPING_MESSAGE,
      guard.storeTooNewMessage(meta, "0.52.0", "read"),
      guard.storeTooNewMessage(meta, "0.52.0", "refused"),
      guard.transitionLine("0.52.0"),
    ];
    for (const text of texts) expect(text, text).not.toContain(`${CLI_NAME} `);
    // The terminal forms do carry the command: the check above can fail.
    expect(backupFailedMessage(dir, "no space left")).toContain(`${CLI_NAME} upgrade`);
    expect(upgradeNeededMessage(dir, 35)).toContain(`${CLI_NAME} upgrade`);
  });

  it("the deferred server's start line says the upgrade starts and promises nothing about tools", () => {
    // The loop it starts can end refused, and a tool's wait is bounded: a
    // promise about waiting to the end would be false in those runs.
    expect(DEFERRED_UPGRADE_START_LINE).toBe("Upgrading this store.");
    expect(DEFERRED_UPGRADE_START_LINE).not.toMatch(/wait|tool/i);
  });

  it("says busy, not broken, when another app held the lock", () => {
    expect(mcpStoreMessage(new Error("database is locked"))).toBe(STORE_BUSY_MESSAGE);
    expect(STORE_BUSY_MESSAGE).toContain("Another app was changing this store");
  });
});

function existsSyncSafe(p: string): boolean {
  try {
    readdirSync(p);
    return true;
  } catch {
    return false;
  }
}

describe("polish: one copy per process, stale copies, wording", () => {
  it("reuses this process's copy when an upgrade is retried after a busy lock", async () => {
    const old = await storeAt(dbPath, 35);
    const step = MIGRATIONS.find((m) => m.to === guard.GUARD_SINCE) as { apply: (db: Db, from: number) => Promise<void> };
    const original = step.apply;
    let calls = 0;
    step.apply = async (db, from) => {
      calls += 1;
      if (calls === 1) throw new Error("database is locked");
      return original(db, from);
    };
    try {
      // One record across the attempts, as a caller that retries passes it.
      const record = newUpgradeRecord();
      await expect(prepareStore(old, dir, { purpose: "write", record })).rejects.toThrow(/database is locked/);
      const first = readdirSync(path.join(dir, BACKUPS_DIR));
      expect(first).toHaveLength(1);
      const state = await prepareStore(old, dir, { purpose: "write", record });
      expect(state.mode).toBe("write");
      expect(readdirSync(path.join(dir, BACKUPS_DIR))).toEqual(first);
      expect(path.basename(state.upgraded?.backup ?? "")).toBe(first[0]);
    } finally {
      step.apply = original;
    }
  });

  it("removes a copy a crashed process left half-written, but not a fresh one", async () => {
    const db = openAt(dbPath);
    await applySchema(db);
    const backups = path.join(dir, BACKUPS_DIR);
    mkdirSync(backups, { recursive: true });
    const stale = path.join(backups, "memory.v35.old-1-aa.db.tmp");
    const fresh = path.join(backups, "memory.v35.now-2-bb.db.tmp");
    writeFileSync(stale, "half");
    writeFileSync(fresh, "half");
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(stale, hourAgo, hourAgo);
    await backupStore(db, backups, 36);
    const left = readdirSync(backups);
    expect(left).not.toContain(path.basename(stale));
    expect(left).toContain(path.basename(fresh));
  });

  it("asks for disk space only when space ran out", () => {
    expect(backupFailedMessage(dir, "ENOSPC: no space left on device")).toContain("Free some disk space");
    const other = backupFailedMessage(dir, "EACCES: permission denied");
    expect(other).not.toContain("disk space");
    expect(other).toContain("Fix the error above");
    expect(mcpStoreMessage(new StoreBackupError(dir, "EACCES: permission denied"))).not.toContain("disk space");
    expect(mcpStoreMessage(new StoreBackupError(dir, "ENOSPC: no space left"))).toContain("disk space");
  });

  it("speaks of the facthouse command on a terminal and of the app in a tool", () => {
    const meta = { minWrite: 40, minRead: 0, upgradedBy: [{ engine: "0.53.0", from: 36, to: 40, at: "x" }], transition: null };
    expect(guard.storeTooNewMessage(meta, "0.52.0", "read", "cli")).toBe(
      "This store was upgraded by Facthouse 0.53.0. This facthouse command runs Facthouse 0.52.0, which can read it but not change it. Update this facthouse command to 0.53.0 or later.",
    );
    expect(guard.storeTooNewMessage(meta, "0.52.0", "read")).toContain("The app using it runs Facthouse 0.52.0");
  });
});

describe("who may have upgraded the store before this process's own steps", () => {
  const rec = (engine: string | null, from: number, to: number) => ({ engine, from, to, at: "2026-01-01T00:00:00.000Z" });
  const meta = (upgradedBy: ReturnType<typeof rec>[]) => ({ minWrite: 0, minRead: 0, upgradedBy, transition: null });

  it("nobody, when this process's steps began on an empty store", () => {
    expect(guard.otherMayHaveUpgraded(meta([]), "1.0.0", { start: 0, from: 0 })).toBe(false);
  });

  it("below the guard, whoever made a store this process read as existing, and nobody when it read it empty", () => {
    expect(guard.otherMayHaveUpgraded(meta([]), "1.0.0", { start: 35, from: 35 })).toBe(true);
    expect(guard.otherMayHaveUpgraded(meta([]), "1.0.0", { start: 1, from: 19 })).toBe(true);
    expect(guard.otherMayHaveUpgraded(meta([]), "1.0.0", { start: 0, from: 19 })).toBe(false);
  });

  it("from the guard on, anyone the history names but this release", () => {
    expect(guard.otherMayHaveUpgraded(meta([rec("1.0.0", 0, 36)]), "1.0.0", { start: 1, from: 36 })).toBe(false);
    expect(guard.otherMayHaveUpgraded(meta([rec("0.9.0", 0, 36)]), "1.0.0", { start: 0, from: 36 })).toBe(true);
    expect(guard.otherMayHaveUpgraded(meta([rec(null, 0, 36)]), null, { start: 0, from: 36 })).toBe(true);
  });

  it("counts steps below the first record as this release's only when the store began empty or this process read it empty", () => {
    const h = meta([rec("1.0.0", 19, 36)]);
    expect(guard.upgradedOnlyBy(h, "1.0.0", { start: 0, from: 36 })).toBe(true);
    expect(guard.upgradedOnlyBy(h, "1.0.0", { start: 1, from: 36 })).toBe(false);
    expect(guard.upgradedOnlyBy(meta([rec("1.0.0", 35, 36)]), "1.0.0", { start: 35, from: 36 })).toBe(false);
  });

  it("needs the history to be contiguous, this release's throughout, and to end where the stretch begins", () => {
    expect(guard.upgradedOnlyBy(meta([rec("1.0.0", 0, 36), rec("1.0.0", 36, 37)]), "1.0.0", { start: 1, from: 37 })).toBe(true);
    expect(guard.upgradedOnlyBy(meta([rec("1.0.0", 0, 36), rec("0.9.0", 36, 37)]), "1.0.0", { start: 1, from: 37 })).toBe(false);
    expect(guard.upgradedOnlyBy(meta([rec("1.0.0", 0, 36), rec("1.0.0", 37, 38)]), "1.0.0", { start: 1, from: 38 })).toBe(false);
    expect(guard.upgradedOnlyBy(meta([rec("1.0.0", 0, 36)]), "1.0.0", { start: 1, from: 37 })).toBe(false);
    expect(guard.upgradedOnlyBy(meta([]), "1.0.0", { start: 0, from: 36 })).toBe(false);
    expect(guard.upgradedOnlyBy(meta([rec(null, 0, 36)]), null, { start: 0, from: 36 })).toBe(false);
  });
});

describe("what an opener says after an upgrade", () => {
  const transition = { engine: "1.0.0", at: "2026-01-01T00:00:00.000Z", min_write: 37 };
  const state = (
    upgraded: Partial<import("../../src/db/store-open.js").StoreUpgrade> | null,
    withTransition = false,
  ) => ({
    format: 37,
    meta: { minWrite: 37, minRead: 0, upgradedBy: [], transition: withTransition ? transition : null },
    upgraded: upgraded
      ? { from: 35, to: 37, backup: null, backupFormat: null, beforeSteps: true, applied: true, told: true, ...upgraded }
      : null,
  });
  const copy = "/tmp/store/backups/memory.v35.x.db";

  it("names the format the store is at when this open did nothing", () => {
    expect(upgradeOutcome(state(null), "upgrade").lines).toEqual(["This store is already at format 37; nothing to upgrade."]);
    expect(upgradeOutcome(state(null), "inline").lines).toEqual([]);
    expect(upgradeOutcome(state(null), "server").lines).toEqual([]);
    // The deferred server's attempts share one record: nothing recorded means
    // another process did the whole upgrade, and its start line is answered.
    expect(upgradeOutcome(state(null), "server-deferred").lines).toEqual([
      "[facthouse] Another Facthouse finished upgrading this store to format 37 meanwhile.",
    ]);
  });

  it("says another process finished an upgrade this open started, and names its copy by the format it holds", () => {
    const s = state({ applied: false, backup: copy, backupFormat: 35 }, true);
    const finished = "Another Facthouse finished upgrading this store to format 37 meanwhile.";
    const kept = `A copy of it at format 35 is at ${copy}.`;
    expect(upgradeOutcome(s, "upgrade")).toEqual({ lines: [finished, kept], transition: null });
    expect(upgradeOutcome(s, "inline").lines).toEqual([finished, kept]);
    expect(upgradeOutcome(s, "server").lines).toEqual([
      `[facthouse] Another Facthouse finished upgrading this store to format 37 meanwhile; a copy of it at format 35 is at ${copy}.`,
    ]);
    expect(upgradeOutcome(state({ applied: false }), "server-deferred").lines).toEqual([
      "[facthouse] Another Facthouse finished upgrading this store to format 37 meanwhile.",
    ]);
    for (const voice of ["upgrade", "inline", "server", "server-deferred"] as const) {
      expect(upgradeOutcome(s, voice).lines.join(" ")).not.toContain("from before");
    }
  });

  it("reports an upgrade this open made, with the copy from before it", () => {
    const s = state({ backup: copy, backupFormat: 35 }, true);
    const told = upgradeOutcome(s, "upgrade");
    expect(told.lines).toEqual(["Upgraded this store to format 37.", `The copy from before is at ${copy}.`]);
    expect(told.transition).toContain("can no longer save");
    expect(upgradeOutcome(s, "inline")).toEqual({ lines: [], transition: told.transition });
    expect(upgradeOutcome(s, "server").lines).toEqual([`[facthouse] Store upgraded; a copy from before is at ${copy}.`]);
  });

  it("repeats no notice this open could not have written", () => {
    // Another release's earlier upgrade left a notice at 36; this open went
    // from 36 to 37 and raised nothing older tools had not already been told.
    const stale = {
      ...state({ from: 36 }),
      meta: { minWrite: 37, minRead: 0, upgradedBy: [], transition: { ...transition, min_write: 36 } },
    };
    expect(upgradeOutcome(stale, "upgrade").transition).toBeNull();
    expect(upgradeOutcome(stale, "inline").transition).toBeNull();
    // The notice this open raised (37 over a start at 36) is still said.
    expect(upgradeOutcome({ ...stale, meta: { ...stale.meta, transition } }, "upgrade").transition).toContain(
      "can no longer save",
    );
  });

  it("keeps a store this open made quiet, except for the deferred server and the upgrade verb", () => {
    const s = state({ told: false, from: 0 }, true);
    expect(upgradeOutcome(s, "server").lines).toEqual([]);
    expect(upgradeOutcome(s, "inline")).toEqual({ lines: [], transition: null });
    expect(upgradeOutcome(s, "server-deferred").lines).toEqual(["[facthouse] Store upgraded."]);
    expect(upgradeOutcome(s, "upgrade")).toEqual({ lines: ["Upgraded this store to format 37."], transition: null });
  });
});

describe("a copy that cannot be made after this open already made steps", () => {
  it("says what stands instead of that nothing changed", () => {
    // This open created the store up to format 1; another release then took
    // it to 36, where the copy failed.
    const created = new StoreBackupError(dir, "EACCES: permission denied", {
      stepsMade: { from: 0, to: 1 },
      storeFormat: 36,
    });
    expect(created.message).toContain(
      "The store it created (up to format 1) stands; it changed nothing after that, and another Facthouse has " +
        "since taken the store to format 36.",
    );
    expect(created.message).not.toContain("has not changed it");
    expect(created.message).toContain(`${CLI_NAME} upgrade --no-backup`);
    expect(mcpStoreMessage(created)).toContain(
      "so memory is unavailable here for now. The store Facthouse created (up to format 1) stands; this Facthouse " +
        "changed nothing after that, and another Facthouse has since taken the store to format 36. Tell the person",
    );
    expect(mcpStoreMessage(created)).not.toContain("nothing changed");
    // This open made 35 to 36; another release then took the store to 37.
    const made = new StoreBackupError(dir, "EACCES: permission denied", {
      stepsMade: { from: 35, to: 36 },
      storeFormat: 37,
    });
    expect(made.message).toContain(
      "The steps it already made (format 35 to 36) stand; it changed nothing after them, and another Facthouse " +
        "has since taken the store to format 37.",
    );
    expect(mcpStoreMessage(made)).toContain(
      "for now. The steps this Facthouse already made (format 35 to 36) stand; it changed nothing after them, and " +
        "another Facthouse has since taken the store to format 37. Tell the person",
    );
    expect(made.stepsMade).toEqual({ from: 35, to: 36 });
    // Nobody moved the store past this open's last step (or the format is unknown): no clause about another Facthouse.
    for (const storeFormat of [36, null]) {
      const still = new StoreBackupError(dir, "EACCES: permission denied", { stepsMade: { from: 35, to: 36 }, storeFormat });
      expect(still.message).toContain("The steps it already made (format 35 to 36) stand; it changed nothing after them.");
      expect(mcpStoreMessage(still)).toContain(
        "The steps this Facthouse already made (format 35 to 36) stand; it changed nothing after them. Tell the person",
      );
      expect(still.message + mcpStoreMessage(still)).not.toContain("another Facthouse");
    }
    const alone = new StoreBackupError(dir, "EACCES: permission denied", { stepsMade: { from: 0, to: 1 } });
    expect(alone.message).toContain("The store it created (up to format 1) stands; it changed nothing after that.");
    expect(mcpStoreMessage(alone)).toContain(
      "The store Facthouse created (up to format 1) stands; this Facthouse changed nothing after that. Tell the person",
    );
    // Without steps, the message is as before.
    expect(new StoreBackupError(dir, "EACCES").message).toContain("so it has not changed it");
  });
});

describe("the hook before this process's own steps", () => {
  it("runs once, with the format found in the lock, and the steps then go on", async () => {
    const old = await storeAt(dbPath, 35);
    const calls: Array<{ found: number; appliedSoFar: unknown }> = [];
    const result = await applySchema(old, {
      beforeOwnUpgrade: async (info) => {
        calls.push(info);
      },
    });
    expect(calls).toEqual([{ found: 35, appliedSoFar: null }]);
    expect(result.applied).toEqual({ from: 35, to: SCHEMA_VERSION });
    expect(await getSchemaVersion(old)).toBe(SCHEMA_VERSION);
  });
});

describe("copies named by the format they hold", () => {
  it("reads the format back from a copy's name, and nothing from a half-written one", () => {
    expect(backupFormat(path.join(dir, BACKUPS_DIR, "memory.v36.2026-01-01-1-abc.db"))).toBe(36);
    expect(backupFormat(path.join(dir, BACKUPS_DIR, "memory.copy.2026-01-01-1-abc.db.tmp"))).toBeNull();
  });

  it("names a copy taken without a stated format from its own header", async () => {
    const db = await storeAt(dbPath, 20);
    const file = await backupStore(db, path.join(dir, BACKUPS_DIR));
    expect(path.basename(file)).toMatch(/^memory\.v20\./);
    expect(backupFormat(file)).toBe(20);
  });

  it("a retry after another release took a step copies the store as that step left it", async () => {
    const old = await storeAt(dbPath, 35);
    await addSession(old, "before");
    const step = MIGRATIONS.find((m) => m.to === guard.GUARD_SINCE) as { apply: (db: Db, from: number) => Promise<void> };
    const original = step.apply;
    let fail = true;
    step.apply = async (db, from) => {
      if (fail) {
        fail = false;
        throw new Error("database is locked");
      }
      return original(db, from);
    };
    const list = MIGRATIONS as unknown as Array<(typeof MIGRATIONS)[number]>;
    try {
      await expect(prepareStore(old, dir, { purpose: "write" })).rejects.toThrow(/database is locked/);
      const backups = path.join(dir, BACKUPS_DIR);
      expect(readdirSync(backups).filter((n) => n.startsWith("memory.v35."))).toHaveLength(1);
      // Another release, knowing the steps to 36, takes 36 and writes.
      const other = openAt(dbPath);
      const later = list.splice(list.findIndex((m) => m.to === guard.GUARD_SINCE) + 1);
      try {
        await applySchema(other, { engine: "0.59.0" });
      } finally {
        list.push(...later);
      }
      await addSession(other, "at-36");
      const state = await prepareStore(old, dir, { purpose: "write" });
      expect(state.upgraded?.applied).toBe(true);
      expect(state.upgraded?.backupFormat).toBe(36);
      const copy = new DatabaseSync(state.upgraded!.backup!, { readOnly: true });
      try {
        expect((copy.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version).toBe(36);
        expect((copy.prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number }).n).toBe(2);
      } finally {
        copy.close();
      }
      expect(readdirSync(backups).filter((n) => n.endsWith(".db"))).toHaveLength(2);
    } finally {
      step.apply = original;
    }
  });
});

describe("one record across a caller's attempts (busy retry)", () => {
  it("reuses the copy while nobody else wrote, and copies again (replacing it) once someone did", async () => {
    const old = await storeAt(dbPath, 35);
    const other = openAt(dbPath);
    const step = MIGRATIONS.find((m) => m.to === guard.GUARD_SINCE) as { apply: (db: Db, from: number) => Promise<void> };
    const original = step.apply;
    let calls = 0;
    step.apply = async (db, from) => {
      calls += 1;
      if (calls <= 2) throw new Error("database is locked");
      return original(db, from);
    };
    try {
      const record = newUpgradeRecord();
      await expect(prepareStore(old, dir, { purpose: "write", record })).rejects.toThrow(/database is locked/);
      const first = readdirSync(path.join(dir, BACKUPS_DIR));
      expect(first).toHaveLength(1);
      // Nobody wrote: the same copy.
      await expect(prepareStore(old, dir, { purpose: "write", record })).rejects.toThrow(/database is locked/);
      expect(readdirSync(path.join(dir, BACKUPS_DIR))).toEqual(first);
      // Another connection writes: a fresh copy replaces the first.
      await addSession(other, "written-between");
      const state = await prepareStore(old, dir, { purpose: "write", record });
      const after = readdirSync(path.join(dir, BACKUPS_DIR));
      expect(after).toHaveLength(1);
      expect(after).not.toEqual(first);
      expect(path.basename(state.upgraded?.backup ?? "")).toBe(after[0]);
      expect(state.upgraded?.beforeSteps).toBe(true);
    } finally {
      step.apply = original;
    }
  });

  it("a copy that is gone is not reused: the next attempt copies again and names the new copy", async () => {
    const old = await storeAt(dbPath, 35);
    const step = MIGRATIONS.find((m) => m.to === guard.GUARD_SINCE) as { apply: (db: Db, from: number) => Promise<void> };
    const original = step.apply;
    let calls = 0;
    step.apply = async (db, from) => {
      calls += 1;
      if (calls === 1) throw new Error("database is locked");
      return original(db, from);
    };
    try {
      const record = newUpgradeRecord();
      await expect(prepareStore(old, dir, { purpose: "write", record })).rejects.toThrow(/database is locked/);
      const [first] = readdirSync(path.join(dir, BACKUPS_DIR));
      expect(first).toBeDefined();
      // Nobody wrote, but the copy is gone (deleted by hand, or rotated out).
      unlinkSync(path.join(dir, BACKUPS_DIR, first!));
      const state = await prepareStore(old, dir, { purpose: "write", record });
      const after = readdirSync(path.join(dir, BACKUPS_DIR));
      expect(after).toHaveLength(1);
      expect(after[0]).not.toBe(first);
      expect(path.basename(state.upgraded?.backup ?? "")).toBe(after[0]);
    } finally {
      step.apply = original;
    }
  });

  it("a copy that cannot be made names the copy an earlier attempt took, which is still there", async () => {
    const old = await storeAt(dbPath, 35);
    const other = openAt(dbPath);
    const step = MIGRATIONS.find((m) => m.to === guard.GUARD_SINCE) as { apply: (db: Db, from: number) => Promise<void> };
    const original = step.apply;
    step.apply = async () => {
      throw new Error("database is locked");
    };
    try {
      const record = newUpgradeRecord();
      await expect(prepareStore(old, dir, { purpose: "write", record })).rejects.toThrow(/database is locked/);
      const [first] = readdirSync(path.join(dir, BACKUPS_DIR));
      // The earlier copy is kept elsewhere; no further copy can be made in backups/.
      const keptDir = path.join(dir, "kept");
      mkdirSync(keptDir);
      const kept = path.join(keptDir, first!);
      renameSync(path.join(dir, BACKUPS_DIR, first!), kept);
      record.copies[0]!.file = kept;
      rmSync(path.join(dir, BACKUPS_DIR), { recursive: true });
      writeFileSync(path.join(dir, BACKUPS_DIR), "in the way");
      // Another app writes, so the kept copy is no longer current: a fresh one is needed.
      await addSession(other, "written-between");
      const err = await prepareStore(old, dir, { purpose: "write", record }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StoreBackupError);
      expect((err as Error).message).toContain(
        `A copy of the store at format 35, taken earlier, is at ${kept.replace(/\\/g, "/")}.`,
      );
    } finally {
      step.apply = original;
    }
  });

  it("on Postgres, a deferred open reports the upgrade it made itself (steps come from the return value)", async () => {
    const pg = await openPgliteDatabase();
    try {
      await applySchema(pg);
      // Back to the format before this engine's last step.
      await pg.exec(`DELETE FROM schema_migrations WHERE version = ${SCHEMA_VERSION}`);
      await pg.exec(`INSERT INTO schema_migrations (version) VALUES (${SCHEMA_VERSION - 1}) ON CONFLICT DO NOTHING`);
      expect(await getSchemaVersion(pg)).toBe(SCHEMA_VERSION - 1);
      const record = newUpgradeRecord();
      const state = await prepareStore(pg, dir, { purpose: "write", record });
      expect(await getSchemaVersion(pg)).toBe(SCHEMA_VERSION);
      expect(state.upgraded?.applied).toBe(true);
      expect(upgradeOutcome(state, "server-deferred").lines).toEqual(["[facthouse] Store upgraded."]);
    } finally {
      await closeDatabase(pg);
    }
  });

  it("names the newest copy from before this caller's steps that still exists", () => {
    const db = {} as Db;
    const record = newUpgradeRecord();
    expect(namedCopy(record)).toBeNull();
    const a = path.join(dir, "a.db");
    const b = path.join(dir, "b.db");
    const c = path.join(dir, "c.db");
    for (const f of [a, b, c]) writeFileSync(f, "");
    record.copies.push(
      { file: a, format: 35, db, dataVersion: 1, beforeSteps: true },
      { file: b, format: 36, db, dataVersion: 2, beforeSteps: true },
      { file: c, format: 37, db, dataVersion: 3, beforeSteps: false },
    );
    expect(namedCopy(record)).toEqual({ file: b, format: 36, beforeSteps: true });
    unlinkSync(b);
    expect(namedCopy(record)?.file).toBe(a);
    unlinkSync(a);
    expect(namedCopy(record)).toEqual({ file: c, format: 37, beforeSteps: false });
    unlinkSync(c);
    expect(namedCopy(record)).toBeNull();
  });

  it("a busy store after a copy names the copy and is still a busy store", () => {
    const copy = { file: path.join(dir, "memory.v35.x.db"), format: 35, beforeSteps: true };
    const err = new StoreUpgradeBusyError(copy, { cause: new Error("database is locked") });
    expect(isStoreBusyError(err)).toBe(true);
    expect(mcpStoreMessage(err)).toBe(STORE_BUSY_MESSAGE);
    expect(err).not.toBeInstanceOf(StoreUpgradeError);
    expect(err.message).toBe(
      `database is locked. The upgrade did not finish; a copy of the store at format 35 is at ${copy.file.replace(/\\/g, "/")}.`,
    );
  });

  it("names a copy by its format, not as from before, when it was taken after this caller's own steps", () => {
    const later = path.join(dir, "memory.v36.x.db");
    const e = new StoreUpgradeError("step 37 failed", later, { copyFormat: 36 });
    expect(e.message).toContain("A copy of the store at format 36 is at");
    expect(e.message).not.toContain("from before");
    expect(mcpStoreMessage(e)).toContain(
      `the format 36 copy of it at ${later.replace(/\\/g, "/")} are safe`,
    );
    expect(mcpStoreMessage(e)).not.toMatch(/at format \d+ at /);
    expect(new StoreUpgradeError("step 37 failed", later).message).toContain("A copy from before the upgrade is at");
  });

  it("a copy that cannot be made names the copy an earlier attempt took", () => {
    const kept = { file: path.join(dir, "memory.v35.x.db"), format: 35, beforeSteps: true };
    const named = `A copy of the store at format 35, taken earlier, is at ${kept.file.replace(/\\/g, "/")}.`;
    expect(new StoreBackupError(dir, "EACCES", { kept }).message).toContain(named);
    expect(new StoreBackupError(dir, "EACCES", { kept, stepsMade: { from: 35, to: 36 }, storeFormat: 36 }).message).toContain(named);
    expect(mcpStoreMessage(new StoreBackupError(dir, "EACCES", { kept }))).toContain("A copy of the store at format 35 is at");
    expect(new StoreBackupError(dir, "EACCES").message).not.toContain("taken earlier");
  });

  it("says a copy taken after this caller's own steps by its format after an upgrade", () => {
    const s = {
      format: 37,
      meta: { minWrite: 37, minRead: 0, upgradedBy: [], transition: null },
      upgraded: { from: 35, to: 37, backup: "/s/backups/memory.v36.x.db", backupFormat: 36, beforeSteps: false, applied: true, told: true },
    };
    expect(upgradeOutcome(s, "upgrade").lines).toEqual([
      "Upgraded this store to format 37.",
      "A copy of it at format 36 is at /s/backups/memory.v36.x.db.",
    ]);
    expect(upgradeOutcome(s, "server-deferred").lines).toEqual([
      "[facthouse] Store upgraded; a copy of it at format 36 is at /s/backups/memory.v36.x.db.",
    ]);
  });
});
