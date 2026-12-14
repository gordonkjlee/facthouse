/**
 * Two processes open one older store at the same moment: the store is
 * upgraded once, both end able to write, and nothing is lost.
 *
 * Real child processes, not two handles in one process: the lock that
 * matters is SQLite's file lock between processes. A barrier makes both
 * children reach the open before either starts upgrading.
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../../src/db/connection.js";

const { openDatabase, closeDatabase, pragmaWrite } = await import("../../src/db/connection.js");
const { MIGRATIONS, getSchemaVersion } = await import("../../src/db/schema.js");
const { readStoreMeta, unguardedTables } = await import("../../src/db/store-guard.js");

const DIST = fileURLToPath(new URL("../../dist/db/store-open.js", import.meta.url));
const haveDist = existsSync(DIST);

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

async function storeAt35(file: string): Promise<void> {
  const db: Db = openDatabase(file);
  for (const step of MIGRATIONS) {
    if (step.to > 35) break;
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = OFF");
    await db.transaction(() => step.apply(db, 0));
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = ON");
    await pragmaWrite(db, `user_version = ${step.to}`);
  }
  for (let i = 0; i < 200; i += 1) {
    await db
      .prepare(
        `INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at)
         VALUES (?, 'test', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(`s${i}`);
  }
  await closeDatabase(db);
}

const CHILD = `
import { existsSync, writeFileSync, readdirSync } from "node:fs";
import path from "node:path";
const [dir, distDb, me] = process.argv.slice(2);
const { openDatabase, closeDatabase } = await import(new URL("connection.js", distDb));
const { prepareStore } = await import(new URL("store-open.js", distDb));
const { MIGRATIONS } = await import(new URL("schema.js", distDb));
// Hold the write lock a while inside the last step, so the other process,
// which read the old version at the same moment, is still waiting for it.
const last = MIGRATIONS[MIGRATIONS.length - 1];
const apply = last.apply;
last.apply = async (db, from) => {
  await new Promise((r) => setTimeout(r, 400));
  return apply(db, from);
};
const db = openDatabase(path.join(dir, "memory.db"));
writeFileSync(path.join(dir, "ready-" + me), "");
// Generous: on a loaded CI runner starting a process and importing the built
// modules can take tens of seconds. A sibling that never arrives still ends
// this with a clear message well inside the test's own limit.
const until = Date.now() + 50000;
while (readdirSync(dir).filter((n) => n.startsWith("ready-")).length < 2) {
  if (Date.now() > until) { console.error("barrier timed out"); process.exit(2); }
  await new Promise((r) => setTimeout(r, 5));
}
const state = await prepareStore(db, dir, { purpose: "write", engine: "child-" + me });
await db.prepare("INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at) VALUES (?, 'child', NULL, 'x', 'x')").run("after-" + me);
await closeDatabase(db);
console.log(JSON.stringify({ mode: state.mode, from: state.storeSchema, backup: state.upgraded?.backup ?? null }));
`;

function runChild(script: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

describe.skipIf(!haveDist)("two processes upgrading one store", () => {
  it("upgrade it once, and both can write afterwards", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "fh-upgrade-race-"));
    const file = path.join(dir, "memory.db");
    await storeAt35(file);
    const script = path.join(dir, "child.mjs");
    writeFileSync(script, CHILD);
    const distDb = pathToFileURL(path.dirname(DIST) + path.sep).href;

    const [a, b] = await Promise.all([
      runChild(script, [dir, distDb, "a"]),
      runChild(script, [dir, distDb, "b"]),
    ]);
    expect(a.err + b.err).not.toMatch(/barrier timed out/);
    expect(a.code, a.err).toBe(0);
    expect(b.code, b.err).toBe(0);
    expect(JSON.parse(a.out).mode).toBe("write");
    expect(JSON.parse(b.out).mode).toBe("write");

    // Each copy either process reported is its own, whole, and from before.
    const copies = [JSON.parse(a.out).backup, JSON.parse(b.out).backup].filter(Boolean) as string[];
    expect(copies.length).toBeGreaterThanOrEqual(1);
    expect(new Set(copies).size).toBe(copies.length);
    for (const copy of copies) {
      const raw = new DatabaseSync(copy, { readOnly: true });
      try {
        expect((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(35);
        expect((raw.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n).toBe(200);
      } finally {
        raw.close();
      }
    }

    const db = openDatabase(file);
    try {
      expect(await getSchemaVersion(db)).toBe(36);
      expect(await unguardedTables(db)).toEqual([]);
      const meta = await readStoreMeta(db);
      // One upgrade recorded: the second process found the step already applied.
      expect(meta.upgradedBy).toHaveLength(1);
      expect(meta.upgradedBy[0]).toMatchObject({ from: 35, to: 36 });
      const n = (await db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get()) as { n: number };
      expect(Number(n.n)).toBe(202);
    } finally {
      await closeDatabase(db);
    }
  }, 90_000);
});
