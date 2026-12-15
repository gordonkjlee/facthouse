/**
 * Opening a store another process is holding waits for it instead of
 * failing with "database is locked".
 *
 * A child process takes the store with `locking_mode = EXCLUSIVE` and a
 * write, says so through a file, and lets go about half a second later. This
 * process then opens the same store. Real processes: the lock that matters is
 * SQLite's file lock between processes. The child is plain node:sqlite, so
 * the test needs no build.
 */

import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDatabase, closeDatabase, snapshotSqliteFile } from "../../src/db/connection.js";
import { probeStoreOnDisk } from "../../src/cli/doctor.js";

const HOLD_MS = 500;

const HOLDER = `
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const [file, flag, holdMs] = process.argv.slice(2);
const db = new DatabaseSync(file);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA locking_mode = EXCLUSIVE");
db.exec("INSERT INTO t (v) VALUES ('held')");
writeFileSync(flag, "");
setTimeout(() => { db.close(); process.exit(0); }, Number(holdMs));
`;

let dir: string | undefined;
const holders: Promise<unknown>[] = [];
afterEach(async () => {
  // A failed assertion leaves the holder running; let it go before cleaning up.
  await Promise.all(holders.splice(0));
  // An open that throws today leaves its connection to the garbage collector,
  // so Windows may still refuse to delete the file: a temp folder, left.
  try {
    if (dir) rmSync(dir, { recursive: true, force: true });
  } catch {
    // Left in the temp folder.
  }
  dir = undefined;
});

const STORE_ENV = ["FACTHOUSE_DATA", "FACTHOUSE_SUBPROCESS", "FACTHOUSE_STORAGE", "FACTHOUSE_POSTGRES_URL"];

function childEnv(home: string): NodeJS.ProcessEnv {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const k of STORE_ENV) delete env[k];
  return env;
}

/** A WAL store with one table, closed (so the next opener runs recovery). */
function makeStore(): { file: string; script: string; home: string } {
  dir = mkdtempSync(path.join(tmpdir(), "fh-open-busy-"));
  const home = path.join(dir, "home");
  mkdirSync(home);
  const store = path.join(dir, "store");
  mkdirSync(store);
  const file = path.join(store, "memory.db");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE t (v TEXT)");
  db.exec("INSERT INTO t (v) VALUES ('seed')");
  db.close();
  const script = path.join(dir, "holder.mjs");
  writeFileSync(script, HOLDER);
  return { file, script, home };
}

/** Start the holder; resolve once it holds the store. `done` settles when it exits. */
async function hold(file: string, script: string, home: string): Promise<{ done: Promise<{ code: number | null; err: string }> }> {
  const flag = path.join(dir!, `held-${Date.now()}`);
  const child = spawn(process.execPath, [script, file, flag, String(HOLD_MS)], {
    stdio: ["ignore", "ignore", "pipe"],
    env: childEnv(home),
  });
  let err = "";
  child.stderr.on("data", (b) => (err += b));
  const done = new Promise<{ code: number | null; err: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, err })),
  );
  holders.push(done);
  const until = Date.now() + 30_000;
  while (!existsSync(flag)) {
    if (Date.now() > until) throw new Error(`holder never took the store: ${err}`);
    await new Promise((r) => setTimeout(r, 2));
  }
  // Precondition: the store really is held right now. Without this the test
  // could pass because the holder had already let go.
  const probe = new DatabaseSync(file);
  try {
    expect(() => probe.prepare("SELECT COUNT(*) FROM t").get()).toThrow(/database is locked/);
  } finally {
    probe.close();
  }
  return { done };
}

describe("opening a store another process holds", () => {
  it("openDatabase waits for the lock and opens", async () => {
    const { file, script, home } = makeStore();
    const { done } = await hold(file, script, home);
    const db = openDatabase(file);
    try {
      const row = (await db.prepare("SELECT COUNT(*) AS n FROM t").get()) as { n: number };
      expect(Number(row.n)).toBe(2);
    } finally {
      await closeDatabase(db);
    }
    expect((await done).code).toBe(0);
  }, 60_000);

  it("snapshotSqliteFile (read-only open for merge) waits for the lock", async () => {
    const { file, script, home } = makeStore();
    const { done } = await hold(file, script, home);
    const copy = path.join(dir!, "copy.db");
    snapshotSqliteFile(file, copy);
    const raw = new DatabaseSync(copy, { readOnly: true });
    try {
      expect((raw.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n).toBe(2);
    } finally {
      raw.close();
    }
    expect((await done).code).toBe(0);
  }, 60_000);

  it("doctor's read-only probe waits for the lock instead of calling the store unreadable", async () => {
    const { file, script, home } = makeStore();
    const { done } = await hold(file, script, home);
    const probe = probeStoreOnDisk(path.dirname(file));
    expect(probe.unreadable).toBeUndefined();
    expect(probe.schema).toBe(0);
    expect((await done).code).toBe(0);
  }, 60_000);
});
