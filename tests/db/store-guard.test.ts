/**
 * The store's write guard, the migration list and the store-open modes.
 *
 * Every store opener decides how it may use a store (store-open.ts); the
 * database enforces who may change it (store-guard.ts). These tests make the
 * guard fail first: each one asserts the precondition (the write would have
 * succeeded without the guard) before asserting the refusal.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
} = await import("../../src/db/store-open.js");
const { CLI_NAME } = await import("../../src/identity.js");
const { UPGRADING_MESSAGE } = await import("../../src/tools/store-gate.js");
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

  it("lifts the disk cap while upgrading and puts it back", async () => {
    // Precondition: a store at its cap cannot take the upgrade's own pages.
    const capped = await storeAt(path.join(dir, "capped.db"), 35);
    await pragmaWrite(capped, `max_page_count = ${await pragmaRead(capped, "page_count")}`);
    await expect(applySchema(capped)).rejects.toThrow(/full/);

    const old = await storeAt(dbPath, 35);
    const pages = await pragmaRead(old, "page_count");
    await pragmaWrite(old, `max_page_count = ${pages}`);
    const state = await prepareStore(old, dir, { purpose: "write", backup: false });
    expect(state.mode).toBe("write");
    // Put back: SQLite never sets a cap below the file's current size.
    const cap = await pragmaRead(old, "max_page_count");
    expect(cap).toBe(await pragmaRead(old, "page_count"));
    expect(cap).toBeLessThan(4294967294);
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
      guard.storeTooNewMessage(meta, "0.52.0", "read"),
      guard.storeTooNewMessage(meta, "0.52.0", "refused"),
      guard.transitionLine("0.52.0"),
    ];
    for (const text of texts) expect(text, text).not.toContain(`${CLI_NAME} `);
    // The terminal forms do carry the command: the check above can fail.
    expect(backupFailedMessage(dir, "no space left")).toContain(`${CLI_NAME} upgrade`);
    expect(upgradeNeededMessage(dir, 35)).toContain(`${CLI_NAME} upgrade`);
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
      await expect(prepareStore(old, dir, { purpose: "write" })).rejects.toThrow(/database is locked/);
      const first = readdirSync(path.join(dir, BACKUPS_DIR));
      expect(first).toHaveLength(1);
      const state = await prepareStore(old, dir, { purpose: "write" });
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
