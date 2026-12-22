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

// Child for the ordered races. "a" knows the steps only up to `aLast` and,
// inside step `hold`'s transaction, waits until "b" has read where the store
// starts; then it applies the rest of its steps and says it is done. "b" knows
// every step: it reads the store's schema while a holds step `hold`, then
// waits (before its own first transaction) until a is done, so b finds a's
// steps applied and applies only the rest. Files in the store's folder order
// the two processes; no timing decides the interleaving. With `hold` 0 neither
// waits: the test runs a, then b, one after the other.
const ORDERED_CHILD = `
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
const [dir, distDb, me, holdArg, aLastArg] = process.argv.slice(2);
const hold = Number(holdArg);
const aLast = Number(aLastArg);
const { openDatabase, closeDatabase } = await import(new URL("connection.js", distDb));
const { prepareStore } = await import(new URL("store-open.js", distDb));
const { MIGRATIONS } = await import(new URL("schema.js", distDb));
const until = Date.now() + 20000;
const has = (name) => existsSync(path.join(dir, name));
function check(name) {
  if (has("failed")) { console.error("sibling failed"); process.exit(3); }
  if (Date.now() > until) { console.error("timed out waiting for " + name); process.exit(2); }
}
async function waitFor(name) {
  while (!has(name)) { check(name); await new Promise((r) => setTimeout(r, 5)); }
}
function waitForSync(name) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while (!has(name)) { check(name); Atomics.wait(cell, 0, 0, 5); }
}
const step = MIGRATIONS.find((m) => m.to === hold);
if (me === "a") MIGRATIONS.splice(MIGRATIONS.findIndex((m) => m.to === aLast) + 1);
if (hold === 0) {
  // One after the other: no ordering files.
} else if (me === "a") {
  const apply = step.apply;
  step.apply = async (db, from) => {
    writeFileSync(path.join(dir, "a-holds"), "");
    await waitFor("b-read-start");
    return apply(db, from);
  };
} else {
  // runStep reads foreignKeysOff first: after applySchema has read where the
  // store starts, before the step's transaction begins.
  let told = false;
  Object.defineProperty(step, "foreignKeysOff", {
    get() {
      if (!told) {
        told = true;
        writeFileSync(path.join(dir, "b-read-start"), "");
        waitForSync("a-done");
      }
      return undefined;
    },
  });
  await waitFor("a-holds");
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
if (me === "a") writeFileSync(path.join(dir, "a-done"), "");
`;

/**
 * Run child a (steps up to `aLast`) and child b (every step) on one store:
 * raced, with b reading the store while a holds step `hold`, or, with `hold`
 * 0, one after the other.
 */
async function orderedRace(hold: number, start: number, aLast = 36) {
  // A test may run more than one: each leaves the previous store behind.
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(path.join(tmpdir(), "fh-upgrade-order-"));
  const file = path.join(dir, "memory.db");
  if (start > 0) await storeAt35(file);
  const script = path.join(dir, "ordered-child.mjs");
  writeFileSync(script, ORDERED_CHILD);
  const distDb = pathToFileURL(path.dirname(DIST) + path.sep).href;
  const args = (me: string) => [dir!, distDb, me, String(hold), String(aLast)];
  if (hold === 0) {
    const a = await runChild(script, args("a"));
    expect(a.code, `a: ${a.err}`).toBe(0);
    const b = await runChild(script, args("b"));
    expect(b.code, `b: ${b.err}`).toBe(0);
  } else {
    const [a, b] = await Promise.all([runChild(script, args("a")), runChild(script, args("b"))]);
    expect([a.code, b.code], `a: ${a.err}\nb: ${b.err}`).toEqual([0, 0]);
    // The ordering held: b read the store while a was inside step `hold`.
    expect(existsSync(path.join(dir, "b-read-start"))).toBe(true);
  }
  const db = openDatabase(file);
  try {
    expect(await getSchemaVersion(db)).toBe(37);
    expect(await unguardedTables(db)).toEqual([]);
    const meta = await readStoreMeta(db);
    return {
      history: meta.upgradedBy.map(({ engine, from, to }) => ({ engine, from, to })),
      transition: meta.transition,
    };
  } finally {
    await closeDatabase(db);
  }
}

describe.skipIf(!haveDist)("two processes upgrading one store, one step each", () => {
  it("records each step under the process that applied it, from the schema it found", async () => {
    const { history, transition } = await orderedRace(36, 35);
    expect(history).toEqual([
      { engine: "child-a", from: 35, to: 36 },
      { engine: "child-b", from: 36, to: 37 },
    ]);
    // An existing store: older writers were stopped, and the briefing says so.
    expect(transition?.min_write).toBe(37);
  }, 60_000);

  it("on a new store, records the same", async () => {
    // Both read an empty store (0); a creates it up to 36, b applies 37.
    const { history } = await orderedRace(1, 0);
    expect(history).toEqual([
      { engine: "child-a", from: 0, to: 36 },
      { engine: "child-b", from: 36, to: 37 },
    ]);
    // Whether this race announces the transition is not pinned here: the
    // notice is still decided from the version each process read before the
    // lock (b read an empty store), a known gap fixed separately.
  }, 60_000);

  it("records from the version it found when the other process took only steps before the history", async () => {
    // a knows the steps up to 20 (none of them records history); b reads an
    // empty store while a holds step 1, then finds 20 and applies 21 to 37.
    const raced = await orderedRace(1, 0, 20);
    expect(raced.history).toEqual([{ engine: "child-b", from: 20, to: 37 }]);
    // The same two engines one after the other give the same history.
    const inTurn = await orderedRace(0, 0, 20);
    expect(inTurn.history).toEqual(raced.history);
  }, 60_000);
});
