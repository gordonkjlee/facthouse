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
let db;
try {
  db = openDatabase(path.join(dir, "memory.db"));
} catch (err) {
  // Say so at once, so the sibling stops waiting and the test reports this
  // error rather than the barrier's.
  writeFileSync(path.join(dir, "failed-" + me), "");
  console.error(err);
  process.exit(1);
}
writeFileSync(path.join(dir, "ready-" + me), "");
const until = Date.now() + 20000;
for (;;) {
  const names = readdirSync(dir);
  if (names.filter((n) => n.startsWith("ready-")).length >= 2) break;
  if (names.some((n) => n.startsWith("failed-"))) { console.error("sibling failed to open"); process.exit(3); }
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
    // Exit codes first, with each child's own stderr: a child that could not
    // open says why here, before its sibling's barrier message.
    expect([a.code, b.code], `a: ${a.err}\nb: ${b.err}`).toEqual([0, 0]);
    expect(a.err + b.err).not.toMatch(/barrier timed out/);
    expect(JSON.parse(a.out).mode).toBe("write");
    expect(JSON.parse(b.out).mode).toBe("write");

    // Each copy either process reported is its own, whole, and from before.
    const copies = [JSON.parse(a.out).backup, JSON.parse(b.out).backup].filter(Boolean) as string[];
    expect(copies.length).toBeGreaterThanOrEqual(1);
    expect(new Set(copies).size).toBe(copies.length);
    for (const copy of copies) {
      const raw = new DatabaseSync(copy, { readOnly: true });
      try {
        // From before that process's own step: 35, or 36 when it arrived
        // between the two steps (each step is its own transaction).
        expect([35, 36]).toContain((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
        expect((raw.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n).toBe(200);
      } finally {
        raw.close();
      }
    }

    const db = openDatabase(file);
    try {
      expect(await getSchemaVersion(db)).toBe(37);
      expect(await unguardedTables(db)).toEqual([]);
      const meta = await readStoreMeta(db);
      // Each step recorded once, contiguous from 35 to 37: one process may
      // apply both steps, or each process one (the other found it applied).
      const steps = meta.upgradedBy.flatMap((u) =>
        Array.from({ length: u.to - u.from }, (_, i) => u.from + i + 1),
      );
      expect(meta.upgradedBy[0]!.from).toBe(35);
      expect(steps).toEqual([36, 37]);
      const n = (await db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get()) as { n: number };
      expect(Number(n.n)).toBe(202);
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});

// Child for the ordered race: "a" knows the steps only up to 36 and holds the
// write lock inside step 36 until "b" has read the store's schema (35) and is
// about to begin step 36; "b" knows every step. So b finds 36 already applied
// and applies only 37. Files in the store's folder order the two processes;
// no timing decides the interleaving.
const ORDERED_CHILD = `
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
const [dir, distDb, me] = process.argv.slice(2);
const { openDatabase, closeDatabase } = await import(new URL("connection.js", distDb));
const { prepareStore } = await import(new URL("store-open.js", distDb));
const { MIGRATIONS } = await import(new URL("schema.js", distDb));
const until = Date.now() + 20000;
async function waitFor(name) {
  while (!existsSync(path.join(dir, name))) {
    if (existsSync(path.join(dir, "failed"))) { console.error("sibling failed"); process.exit(3); }
    if (Date.now() > until) { console.error("timed out waiting for " + name); process.exit(2); }
    await new Promise((r) => setTimeout(r, 5));
  }
}
const step36 = MIGRATIONS.find((m) => m.to === 36);
if (me === "a") {
  MIGRATIONS.splice(MIGRATIONS.indexOf(step36) + 1);
  const apply = step36.apply;
  step36.apply = async (db, from) => {
    writeFileSync(path.join(dir, "a-holds-36"), "");
    await waitFor("b-read-start");
    return apply(db, from);
  };
} else {
  // runStep reads foreignKeysOff first, after applySchema has read where the
  // store starts and before it begins the step's transaction.
  let told = false;
  Object.defineProperty(step36, "foreignKeysOff", {
    get() {
      if (!told) { told = true; writeFileSync(path.join(dir, "b-read-start"), ""); }
      return undefined;
    },
  });
  await waitFor("a-holds-36");
}
let db;
try {
  db = openDatabase(path.join(dir, "memory.db"));
  await prepareStore(db, dir, { purpose: "write", engine: "child-" + me });
} catch (err) {
  writeFileSync(path.join(dir, "failed"), "");
  console.error(err);
  process.exit(1);
}
await closeDatabase(db);
`;

describe.skipIf(!haveDist)("two processes upgrading one store, one step each", () => {
  it("records each step under the process that applied it, from the schema it found", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "fh-upgrade-order-"));
    const file = path.join(dir, "memory.db");
    await storeAt35(file);
    const script = path.join(dir, "ordered-child.mjs");
    writeFileSync(script, ORDERED_CHILD);
    const distDb = pathToFileURL(path.dirname(DIST) + path.sep).href;

    const [a, b] = await Promise.all([
      runChild(script, [dir, distDb, "a"]),
      runChild(script, [dir, distDb, "b"]),
    ]);
    expect([a.code, b.code], `a: ${a.err}\nb: ${b.err}`).toEqual([0, 0]);
    // The ordering held: b read the store while a was inside step 36.
    expect(existsSync(path.join(dir, "b-read-start"))).toBe(true);

    const db = openDatabase(file);
    try {
      expect(await getSchemaVersion(db)).toBe(37);
      const meta = await readStoreMeta(db);
      expect(meta.upgradedBy.map(({ engine, from, to }) => ({ engine, from, to }))).toEqual([
        { engine: "child-a", from: 35, to: 36 },
        { engine: "child-b", from: 36, to: 37 },
      ]);
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});
