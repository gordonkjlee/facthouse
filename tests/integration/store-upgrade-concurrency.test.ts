/**
 * Two processes open one older store at the same moment: the store is
 * upgraded once, both end able to write, and nothing is lost.
 *
 * Real child processes, not two handles in one process: the lock that
 * matters is SQLite's file lock between processes. A barrier makes both
 * children reach the open before either starts upgrading, and the process
 * applying the last step holds it until the other has read where the store
 * starts: the overlap is a fact of each run, not a matter of timing.
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../../src/db/connection.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase, closeDatabase, pragmaWrite } = await import("../../src/db/connection.js");
const { MIGRATIONS, getSchemaVersion } = await import("../../src/db/schema.js");
const { readStoreMeta, unguardedTables } = await import("../../src/db/store-guard.js");
const { DEFERRED_UPGRADE_START_LINE } = await import("../../src/db/store-open.js");

/** The deferred server's start line is a whole stderr line, and no line promises how tools wait. */
function expectDeferredStartLine(err: string): void {
  const lines = err.split(/\r?\n/);
  expect(DEFERRED_UPGRADE_START_LINE).toBeTypeOf("string");
  expect(lines).toContain(`[facthouse] ${DEFERRED_UPGRADE_START_LINE}`);
  expect(lines.filter((l) => /wait/i.test(l))).toEqual([]);
}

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
const other = me === "a" ? "b" : "a";
// runStep reads a step's foreignKeysOff after applySchema has read where the
// store starts and before the step's transaction begins: say so, once.
let told = false;
for (const step of MIGRATIONS) {
  if (step.to <= 35) continue;
  const value = step.foreignKeysOff;
  Object.defineProperty(step, "foreignKeysOff", {
    get() {
      if (!told) {
        told = true;
        writeFileSync(path.join(dir, "read-" + me), "");
      }
      return value;
    },
  });
}
// Hold the write lock inside the last step until the other process has read
// where the store starts, so it read the old version and is now waiting for
// the lock (or about to ask for it). A process that must copy the store
// first decides so inside a step's lock, then copies outside any lock: so if
// the other process decided to copy, hold until that copy is finished too,
// or this commit could land in the middle of it.
const last = MIGRATIONS[MIGRATIONS.length - 1];
const apply = last.apply;
const has = (name) => existsSync(path.join(dir, name));
last.apply = async (db, from) => {
  const until = Date.now() + 20000;
  while (!has("read-" + other) || (has("copying-" + other) && !has("copied-" + other))) {
    if (readdirSync(dir).some((n) => n.startsWith("failed-"))) { console.error("sibling failed"); process.exit(3); }
    if (Date.now() > until) { console.error("sibling never read the store or finished its copy"); process.exit(2); }
    await new Promise((r) => setTimeout(r, 5));
  }
  writeFileSync(path.join(dir, "held-" + me), "");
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
// A step that hands back for the copy says so while it still holds the lock
// (so the other process, waiting for that lock, sees it before it can
// commit); this process's next transaction starts only after the copy.
const transaction = db.transaction.bind(db);
let copying = false;
db.transaction = (fn) => {
  if (copying) { copying = false; writeFileSync(path.join(dir, "copied-" + me), ""); }
  return transaction(async () => {
    const outcome = await fn();
    if (outcome && outcome.kind === "hook") { copying = true; writeFileSync(path.join(dir, "copying-" + me), ""); }
    return outcome;
  });
};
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
    // The overlap happened: one process held the last step until the other
    // had read where the store starts.
    expect(readdirSync(dir).filter((n) => n.startsWith("held-"))).toHaveLength(1);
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

// Child for the in-lock races below. Each process is told, as JSON:
// - `engine`: the name recorded in the history (the same name = the same release);
// - `last`: the last step it knows (an older release knows fewer);
// - `waitBefore`: a file to wait for before it opens the store;
// - `inStep`: inside these steps' transactions, write `write`, then wait for `waitFor`;
// - `beforeStep`: at a read of the step's `foreignKeysOff` (runStep reads it
//   before the step's transaction, after applySchema has read where the store
//   starts), write `write`, then wait for `waitFor` without yielding. With
//   `afterCopy`, only at the first such read after a finished copy is in
//   backups/ (so the ordering does not depend on how often runStep reads it);
// - `onStart`: when the opener is told an upgrade starts, write `write`, then
//   wait for `waitFor` without yielding (before any copy is made);
// - `done`: a file to write once its store handle is closed;
// - a `waitFor` of "format:N" waits until the store's header reads N or more;
//   an `inStep` with `holdMs` (and no `waitFor`) holds its transaction that long;
// - `engine` "@this" is this build's own version (what the CLI and server record);
// - `expectError`: print the open's error (terminal and tool forms) and exit 0;
// - `holdLockMs` (with `write`): only hold the store's write lock that long,
//   writing `write` once it holds it;
// - `argv`: run the real CLI verb (`--data <store>` appended) in this process
//   instead of prepareStore; `server`: start the real MCP server in this
//   process (the same module graph, so the hooks above apply).
// Files in the store's folder order the processes; no timing decides it.
const IN_LOCK_CHILD = `
import { existsSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
const [dir, distDb, json] = process.argv.slice(2);
const o = JSON.parse(json);
const { openDatabase, closeDatabase } = await import(new URL("connection.js", distDb));
const { prepareStore, mcpStoreMessage } = await import(new URL("store-open.js", distDb));
const { MIGRATIONS } = await import(new URL("schema.js", distDb));
const { packageVersion } = await import(new URL("../package-version.js", distDb));
if (o.engine === "@this") o.engine = packageVersion();
const until = Date.now() + 30000;
function formatAtLeast(n) {
  try {
    const raw = new DatabaseSync(path.join(dir, "memory.db"), { readOnly: true, timeout: 50 });
    try { return raw.prepare("PRAGMA user_version").get().user_version >= n; } finally { raw.close(); }
  } catch { return false; }
}
const has = (name) => name.startsWith("format:") ? formatAtLeast(Number(name.slice(7))) : existsSync(path.join(dir, name));
const copied = () => existsSync(path.join(dir, "backups")) && readdirSync(path.join(dir, "backups")).some((n) => n.endsWith(".db") && !n.includes(".seed-"));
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
function hold(h) {
  // A hook that fires after a copy records which copies existed then.
  const content = h.afterCopy ? readdirSync(path.join(dir, "backups")).filter((n) => n.endsWith(".db")).join("\\n") : "";
  writeFileSync(path.join(dir, h.write), content);
  waitForSync(h.waitFor);
}
MIGRATIONS.splice(MIGRATIONS.findIndex((m) => m.to === o.last) + 1);
for (const h of o.inStep ?? []) {
  const step = MIGRATIONS.find((m) => m.to === h.step);
  const apply = step.apply;
  step.apply = async (db, from) => {
    writeFileSync(path.join(dir, h.write), "");
    if (h.holdMs) {
      const cell = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(cell, 0, 0, h.holdMs);
    } else {
      await waitFor(h.waitFor);
    }
    return apply(db, from);
  };
}
// Several hooks on one step fire in order, one per read: the second at the
// first read after the first fired.
const queues = new Map();
for (const h of o.beforeStep ?? []) {
  if (!queues.has(h.step)) queues.set(h.step, []);
  queues.get(h.step).push(h);
}
for (const [to, queue] of queues) {
  const step = MIGRATIONS.find((m) => m.to === to);
  const original = step.foreignKeysOff;
  Object.defineProperty(step, "foreignKeysOff", {
    get() {
      const h = queue[0];
      if (h && (!h.afterCopy || copied())) {
        queue.shift();
        hold(h);
      }
      return original;
    },
  });
}
if (o.waitBefore) await waitFor(o.waitBefore);
if (o.holdLockMs) {
  // Another app holding the store's write lock, with no step of its own.
  const raw = new DatabaseSync(path.join(dir, "memory.db"), { timeout: 5000 });
  raw.exec("BEGIN IMMEDIATE");
  // A row this app writes while it holds the lock (at the store's format then).
  if (o.insert) {
    // An engine that knows the store's format (the write guard asks it).
    raw.function("update_facthouse_engine_schema_check", () => raw.prepare("PRAGMA user_version").get().user_version);
    raw.prepare("INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at) VALUES (?, 'holder', NULL, 'x', 'x')").run(o.insert);
  }
  writeFileSync(path.join(dir, o.write), "");
  if (o.holdUntil) waitForSync(o.holdUntil);
  else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, o.holdLockMs);
  // Before letting go: no further copy can be made (the copies so far move aside).
  if (o.blockBackups) {
    renameSync(path.join(dir, "backups"), path.join(dir, "backups-away"));
    writeFileSync(path.join(dir, "backups"), "in the way");
  }
  raw.exec("COMMIT");
  raw.close();
  process.exit(0);
}
if (o.argv || o.server) {
  const exit = process.exit;
  process.exit = (code) => { if (code) writeFileSync(path.join(dir, "failed"), ""); exit(code); };
  if (o.server) {
    await import(new URL("../server.js", distDb));
  } else {
    process.argv = [process.argv[0], "facthouse", ...o.argv, "--data", dir];
    await import(new URL("../cli/run.js", distDb));
  }
} else {
  let db;
  let state;
  let started = null;
  try {
    db = openDatabase(path.join(dir, "memory.db"));
    state = await prepareStore(db, dir, {
      purpose: o.purpose ?? "write",
      engine: o.engine,
      backup: o.backup !== false,
      onUpgradeStart: (info) => { started = info; if (o.onStart) hold(o.onStart); },
    });
  } catch (err) {
    if (o.expectError) {
      console.log(JSON.stringify({ error: err.message, mcp: mcpStoreMessage(err), started }));
      await closeDatabase(db);
      process.exit(0);
    }
    writeFileSync(path.join(dir, "failed"), "");
    console.error(err);
    process.exit(1);
  }
  await closeDatabase(db);
  if (o.done) writeFileSync(path.join(dir, o.done), "");
  console.log(JSON.stringify({ mode: state.mode, upgraded: state.upgraded, started }));
}
`;

type Hook = { step: number; write: string; waitFor?: string; afterCopy?: boolean; holdMs?: number };
interface InLockChild {
  engine?: string;
  last: number;
  purpose?: "write" | "record";
  waitBefore?: string;
  inStep?: Hook[];
  beforeStep?: Hook[];
  onStart?: { write: string; waitFor: string };
  done?: string;
  backup?: boolean;
  argv?: string[];
  server?: boolean;
  /** Send MCP initialize (a server upgrades an older store only after the handshake). */
  mcpInit?: boolean;
  expectError?: boolean;
  holdLockMs?: number;
  write?: string;
  /** With `holdLockMs`: hold until this file exists instead of for that long (the other process's busy wait has failed). */
  holdUntil?: string;
  /** With `holdLockMs`: a session row (this id) written while the lock is held. */
  insert?: string;
  /** With `holdLockMs`: before letting go, move backups/ to backups-away/ and put a file in its place. */
  blockBackups?: boolean;
  /** Stop the child this long after the store reached 37 (a server does not exit on its own). */
  stopAfterMs?: number;
  /** With `stopAfterMs`: stop that long after stderr contains this, instead of after the store reached 37. */
  stopOnErr?: string;
  /** The exit code this child must end with (default 0). */
  exitCode?: number;
}

/**
 * Run the children on one store (empty, or at 35 with 200 sessions), raced
 * or, with `inTurn`, one after the other in the order given. Returns each
 * child's output, the store's history and notice, and each copy in backups/
 * with the format its own header says.
 */
async function inLockRace(
  start: 0 | 35,
  children: InLockChild[],
  inTurn = false,
  opts: { format?: number; blockBackups?: boolean; seedCopies?: number } = {},
) {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(path.join(tmpdir(), "fh-upgrade-inlock-"));
  const file = path.join(dir, "memory.db");
  if (start > 0) await storeAt35(file);
  // A file where the backups folder should be: no copy can be made.
  if (opts.blockBackups) writeFileSync(path.join(dir, "backups"), "in the way");
  // Older copies already in the folder, oldest first, each a real store file.
  if (opts.seedCopies) {
    const folder = path.join(dir, "backups");
    mkdirSync(folder);
    const raw = new DatabaseSync(file);
    try {
      for (let i = 0; i < opts.seedCopies; i += 1) {
        const seed = path.join(folder, `memory.v${30 + i}.seed-${i}.db`);
        raw.prepare("VACUUM INTO ?").run(seed);
        const when = new Date(Date.now() - (opts.seedCopies - i) * 86_400_000);
        utimesSync(seed, when, when);
      }
    } finally {
      raw.close();
    }
  }
  const script = path.join(dir, "in-lock-child.mjs");
  writeFileSync(script, IN_LOCK_CHILD);
  const distDb = pathToFileURL(path.dirname(DIST) + path.sep).href;
  const home = path.join(dir, "home");
  mkdirSync(home);
  const env = {
    ...withoutStoreEnv(process.env),
    HOME: home,
    USERPROFILE: home,
    FACTHOUSE_PROVIDER: "heuristic",
    FACTHOUSE_DATA: dir,
  };
  const run = (c: InLockChild) =>
    runChildEnv(
      script,
      [dir!, distDb, JSON.stringify(c)],
      env,
      c.stopAfterMs ? { file, ms: c.stopAfterMs, onErr: c.stopOnErr } : undefined,
      c.mcpInit,
    );
  const outs: Array<{ code: number | null; out: string; err: string }> = [];
  if (inTurn) {
    for (const c of children) outs.push(await run(c));
  } else {
    outs.push(...(await Promise.all(children.map(run))));
  }
  expect(
    outs.map((o, i) => (children[i]!.stopAfterMs ? 0 : o.code)),
    outs.map((o) => o.err).join("\n---\n"),
  ).toEqual(children.map((c) => (c.stopAfterMs ? 0 : (c.exitCode ?? 0))));
  const db = openDatabase(file);
  try {
    expect(await getSchemaVersion(db)).toBe(opts.format ?? 37);
    const meta = await readStoreMeta(db);
    // A holder that blocked further copies moved the earlier ones aside.
    const moved = path.join(dir, "backups-away");
    const folder = existsSync(moved) ? moved : path.join(dir, "backups");
    const backups =
      existsSync(folder) && statSync(folder).isDirectory() && !opts.blockBackups
        ? readdirSync(folder).filter((n) => n.endsWith(".db"))
        : [];
    return {
      outs,
      history: meta.upgradedBy.map(({ engine, from, to }) => ({ engine, from, to })),
      transition: meta.transition,
      backups,
      copies: backups.map((name) => {
        const raw = new DatabaseSync(path.join(folder, name), { readOnly: true });
        try {
          const header = (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
          return { name, header, named: Number(/^memory\.v(\d+)\./.exec(name)?.[1] ?? -1) };
        } finally {
          raw.close();
        }
      }),
    };
  } finally {
    await closeDatabase(db);
  }
}

function runChildEnv(
  script: string,
  args: string[],
  env: Record<string, string | undefined>,
  stop?: { file: string; ms: number; onErr?: string },
  mcpInit = false,
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["pipe", "pipe", "pipe"], env });
    if (mcpInit) {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "race", version: "1" } },
        }) + "\n",
      );
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    }
    let out = "";
    let err = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    let timer: NodeJS.Timeout | undefined;
    if (stop) {
      // A server keeps running: once the store is at 37, give it `ms` to
      // report, then stop it. Polls the store file's header read-only.
      const deadline = Date.now() + 20_000;
      timer = setInterval(() => {
        let at = 0;
        try {
          const raw = new DatabaseSync(stop.file, { readOnly: true });
          try {
            at = (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
          } finally {
            raw.close();
          }
        } catch {
          // Not created yet.
        }
        const reached = stop.onErr ? err.includes(stop.onErr) : at >= 37;
        if (reached || Date.now() > deadline) {
          clearInterval(timer);
          setTimeout(() => child.kill(), stop.ms);
        }
      }, 20);
    }
    child.on("close", (code) => {
      if (timer) clearInterval(timer);
      resolve({ code, out, err });
    });
  });
}

describe.skipIf(!haveDist)("what a racing opener says about an upgrade is decided in the lock", () => {
  it("announces when an older release created the store and a newer one stopped it, raced as in turn", async () => {
    // The older release knows the steps to 36 and holds step 1; the newer one
    // reads an empty store, then finds 36 and applies 37. The older one can
    // now only read the store, as when the same two run one after the other.
    const older: InLockChild = { engine: "old", last: 36, inStep: [{ step: 1, write: "a-holds", waitFor: "b-read" }], done: "a-done" };
    const newer: InLockChild = { engine: "new", last: 37, waitBefore: "a-holds", beforeStep: [{ step: 1, write: "b-read", waitFor: "a-done" }] };
    const raced = await inLockRace(0, [older, newer]);
    expect(raced.history).toEqual([
      { engine: "old", from: 0, to: 36 },
      { engine: "new", from: 36, to: 37 },
    ]);
    const inTurn = await inLockRace(0, [{ engine: "old", last: 36 }, { engine: "new", last: 37 }], true);
    expect(inTurn.transition?.min_write).toBe(37);
    expect(raced.transition?.min_write).toBe(37);
  }, 60_000);

  it("neither announces nor backs up a store the same release was still creating (handover at 36)", async () => {
    // One release, two processes on a new store. The second reads it after
    // the first committed step 1 (format 1), waits while the first takes the
    // steps to 36, then takes 37. Only this release appears in the history.
    const first: InLockChild = {
      engine: "same",
      last: 37,
      inStep: [{ step: 2, write: "a-holds", waitFor: "b-read" }],
      beforeStep: [{ step: 37, write: "a-before-37", waitFor: "b-done" }],
    };
    const second: InLockChild = {
      engine: "same",
      last: 37,
      waitBefore: "a-holds",
      beforeStep: [{ step: 2, write: "b-read", waitFor: "a-before-37" }],
      done: "b-done",
    };
    const raced = await inLockRace(0, [first, second]);
    // The ordering held: the second process took step 37 alone.
    expect(raced.history).toEqual([
      { engine: "same", from: 0, to: 36 },
      { engine: "same", from: 36, to: 37 },
    ]);
    const b = JSON.parse(raced.outs[1]!.out);
    expect(b.mode).toBe("write");
    expect(raced.transition).toBeNull();
    expect(b.started).toBeNull();
    expect(raced.backups).toEqual([]);
  }, 60_000);

  it("stays silent when two openers that both read an empty store hand over below 36", async () => {
    // Guard (silent today): both read format 0; the first takes steps 1–19,
    // the second 20–37. Nothing older wrote the store: no line, no copy, no notice.
    const first: InLockChild = {
      engine: "same",
      last: 37,
      inStep: [{ step: 1, write: "a-holds", waitFor: "b-read" }],
      beforeStep: [{ step: 20, write: "a-before-20", waitFor: "b-done" }],
    };
    const second: InLockChild = {
      engine: "same",
      last: 37,
      waitBefore: "a-holds",
      beforeStep: [{ step: 1, write: "b-read", waitFor: "a-before-20" }],
      done: "b-done",
    };
    const raced = await inLockRace(0, [first, second]);
    // The ordering held: the second process took every guarded step.
    expect(raced.history).toEqual([{ engine: "same", from: 19, to: 37 }]);
    const a = JSON.parse(raced.outs[0]!.out);
    const b = JSON.parse(raced.outs[1]!.out);
    expect(a.started).toBeNull();
    expect(b.started).toBeNull();
    expect(raced.backups).toEqual([]);
    expect(raced.transition).toBeNull();
  }, 60_000);

  it("says and copies before its own steps when an older release took the steps between them", async () => {
    // This release reads an empty store and takes step 1 (nothing to say: it
    // created it). An older release then takes 2–36. This release takes 37:
    // that stretch changes a store the older release wrote, so it says so,
    // copies the store at 36 first, and writes the notice.
    const newer: InLockChild = {
      engine: "new",
      last: 37,
      beforeStep: [{ step: 2, write: "p-at-2", waitFor: "q-done" }],
    };
    // The older release read the store at format 1 (existing) and copies it
    // first, as it does today; only this release's copy is checked here.
    const older: InLockChild = { engine: "old", last: 36, backup: false, waitBefore: "p-at-2", done: "q-done" };
    const raced = await inLockRace(0, [newer, older]);
    expect(raced.history).toEqual([
      { engine: "old", from: 1, to: 36 },
      { engine: "new", from: 36, to: 37 },
    ]);
    const p = JSON.parse(raced.outs[0]!.out);
    expect(p.started?.from).toBe(36);
    expect(raced.copies.map((c) => c.header)).toEqual([36]);
    expect(raced.transition?.min_write).toBe(37);
  }, 60_000);

  it("facthouse upgrade never claims an upgrade another process did, and names the format the store is at", async () => {
    // The store is at 35. Process a (every step, no copy) holds step 36; the
    // command reads 35, then waits until a has taken 36 and 37.
    const a: InLockChild = { engine: "a", last: 37, backup: false, inStep: [{ step: 36, write: "a-holds", waitFor: "b-read" }], done: "a-done" };
    const b: InLockChild = { last: 37, argv: ["upgrade"], waitBefore: "a-holds", beforeStep: [{ step: 36, write: "b-read", waitFor: "a-done" }] };
    const raced = await inLockRace(35, [a, b]);
    expect(raced.history).toEqual([{ engine: "a", from: 35, to: 37 }]);
    const out = raced.outs[1]!.out;
    expect(out).not.toMatch(/^Upgraded this store/m);
    expect(out).not.toContain("already at format 35");
    expect(out).toContain("format 37");
    // Any copy the command took is its own (a took none) and is named.
    for (const copy of raced.backups) expect(out).toContain(copy);
  }, 60_000);

  it("facthouse upgrade that copied and then found the work done names its copy by its format, not as from before", async () => {
    // The store is at 35. The command says it starts and copies the store;
    // only once its copy is finished does process a (every step, no copy)
    // take 36 and 37, so the command applies nothing.
    const a: InLockChild = { engine: "a", last: 37, backup: false, waitBefore: "b-copied", done: "a-done" };
    const b: InLockChild = {
      last: 37,
      argv: ["upgrade"],
      beforeStep: [{ step: 36, write: "b-copied", waitFor: "a-done", afterCopy: true }],
    };
    const raced = await inLockRace(35, [a, b]);
    expect(raced.history).toEqual([{ engine: "a", from: 35, to: 37 }]);
    const out = raced.outs[1]!.out;
    expect(out).toContain("Upgrading this store (format 35 to 37)");
    expect(out).not.toMatch(/^Upgraded this store/m);
    expect(out).not.toContain("The copy from before is at");
    // The copy holds the format the start line named, and is named in the output.
    expect(raced.copies.map((c) => c.header)).toEqual([35]);
    for (const copy of raced.backups) expect(out).toContain(copy);
  }, 60_000);

  it("names a copy by the format its own header holds when the store moved before the copy", async () => {
    // The store is at 35. This opener is told the upgrade starts (format 35)
    // and waits there; an older release takes 36 meanwhile; then the copy is
    // made (it holds 36) and this opener applies 37.
    const b: InLockChild = { engine: "new", last: 37, onStart: { write: "b-told", waitFor: "a-done" } };
    const a: InLockChild = { engine: "old", last: 36, backup: false, waitBefore: "b-told", done: "a-done" };
    const raced = await inLockRace(35, [b, a]);
    expect(raced.history).toEqual([
      { engine: "old", from: 35, to: 36 },
      { engine: "new", from: 36, to: 37 },
    ]);
    expect(raced.copies.length).toBe(1);
    for (const c of raced.copies) expect(c.named).toBe(c.header);
  }, 60_000);

  it("reports from the server's first open when it upgraded a store an older release wrote", async () => {
    // The older release creates a new store up to 36 while the server, which
    // read it empty (so it does not wait for the handshake), takes 37.
    const older: InLockChild = { engine: "old", last: 36, inStep: [{ step: 1, write: "a-holds", waitFor: "b-read" }], done: "a-done" };
    const server: InLockChild = {
      last: 37,
      server: true,
      waitBefore: "a-holds",
      beforeStep: [{ step: 1, write: "b-read", waitFor: "a-done" }],
      stopAfterMs: 1500,
    };
    const raced = await inLockRace(0, [older, server]);
    expect(raced.history.at(-1)?.from).toBe(36);
    const err = raced.outs[1]!.err;
    expect(err).toContain("Store upgraded");
    for (const copy of raced.backups) expect(err).toContain(copy);
  }, 60_000);

  it("record never copies the store, even when it upgrades one an older release wrote", async () => {
    // Guard (no copy today): the same race as above, with a hook's record.
    const older: InLockChild = { engine: "old", last: 36, inStep: [{ step: 1, write: "a-holds", waitFor: "b-read" }], done: "a-done" };
    const hook: InLockChild = {
      last: 37,
      argv: ["record", "--content", "Alex prefers green tea."],
      waitBefore: "a-holds",
      beforeStep: [{ step: 1, write: "b-read", waitFor: "a-done" }],
    };
    const raced = await inLockRace(0, [older, hook]);
    expect(raced.history.at(-1)?.from).toBe(36);
    expect(raced.backups).toEqual([]);
  }, 60_000);
  it("an inline verb that copied and then found the work done says so and names its copy", async () => {
    // As the narrow window above, with `stats` (an inline upgrade) instead of `upgrade`.
    const a: InLockChild = { engine: "a", last: 37, backup: false, waitBefore: "b-copied", done: "a-done" };
    const b: InLockChild = {
      last: 37,
      argv: ["stats"],
      beforeStep: [{ step: 36, write: "b-copied", waitFor: "a-done", afterCopy: true }],
    };
    const raced = await inLockRace(35, [a, b]);
    expect(raced.history).toEqual([{ engine: "a", from: 35, to: 37 }]);
    const err = raced.outs[1]!.err;
    expect(err).toContain("Upgrading this store (format 35 to 37)");
    expect(err).toContain("Another Facthouse finished upgrading this store to format 37 meanwhile.");
    expect(raced.copies.map((c) => c.header)).toEqual([35]);
    for (const copy of raced.backups) expect(err).toContain(copy);
  }, 60_000);

  it("a copy that cannot be made after this process already took steps does not say nothing changed", async () => {
    // As "says and copies before its own steps…" (this release took step 1,
    // an older one 2–36), with no room for the copy before step 37.
    const newer: InLockChild = {
      engine: "new",
      last: 37,
      expectError: true,
      beforeStep: [{ step: 2, write: "p-at-2", waitFor: "q-done" }],
    };
    const older: InLockChild = { engine: "old", last: 36, backup: false, waitBefore: "p-at-2", done: "q-done" };
    const raced = await inLockRace(0, [newer, older], false, { format: 36, blockBackups: true });
    const p = JSON.parse(raced.outs[0]!.out);
    expect(p.error, raced.outs[0]!.out).toBeTruthy();
    expect(p.error).not.toContain("has not changed it");
    // This release created the store up to format 1; the older one took it to 36.
    expect(p.error).toContain(
      "The store it created (up to format 1) stands; it changed nothing after that, and another Facthouse has " +
        "since taken the store to format 36.",
    );
    expect(p.mcp).not.toContain("nothing changed");
  }, 60_000);

  it("a deferred server that upgraded a store only this release wrote still says Store upgraded", async () => {
    // Guard (said today). This release, in another process, makes a new store
    // up to 36 and pauses before 37; the server reads it part-made (so it waits
    // for the handshake), then takes 37 with nothing to copy or announce.
    const maker: InLockChild = {
      engine: "@this",
      last: 37,
      inStep: [{ step: 2, write: "m-holds", waitFor: "s-read" }],
      beforeStep: [{ step: 37, write: "m-before-37", waitFor: "format:37" }],
    };
    const server: InLockChild = {
      last: 37,
      server: true,
      mcpInit: true,
      waitBefore: "m-holds",
      beforeStep: [{ step: 2, write: "s-read", waitFor: "m-before-37" }],
      stopAfterMs: 2000,
    };
    const raced = await inLockRace(0, [maker, server]);
    expect(raced.history.map((h) => [h.from, h.to])).toEqual([[0, 36], [36, 37]]);
    expect(raced.outs[1]!.err).toContain("Store upgraded");
  }, 60_000);
  it("a copy taken by an open that then found the work done rotates no older copy out", async () => {
    // As the narrow window for `upgrade`, with two older copies already kept.
    const a: InLockChild = { engine: "a", last: 37, backup: false, waitBefore: "b-copied", done: "a-done" };
    const b: InLockChild = {
      last: 37,
      argv: ["upgrade"],
      beforeStep: [{ step: 36, write: "b-copied", waitFor: "a-done", afterCopy: true }],
    };
    const raced = await inLockRace(35, [a, b], false, { seedCopies: 2 });
    expect(raced.outs[1]!.out).toContain("Another Facthouse finished upgrading this store to format 37 meanwhile.");
    expect(raced.backups).toContain("memory.v30.seed-0.db");
    expect(raced.backups).toContain("memory.v31.seed-1.db");
    expect(raced.backups).toHaveLength(3);
  }, 60_000);

  it("a deferred server says its own upgrade once, even when a later write meets a busy store", async () => {
    // The store is at 35. The server upgrades it after the handshake; as soon
    // as its step 37 has committed, another app holds the write lock past the
    // busy timeout, so the server's next write (its self entity) fails busy
    // and the server tries again, finding the store already current.
    const server: InLockChild = {
      last: 37,
      server: true,
      mcpInit: true,
      beforeStep: [
        // runStep reads foreignKeysOff before step 37's transaction, inside
        // it (the foreign-key check), and after it committed: the third read
        // lets the holder in.
        { step: 37, write: "s-37-before", waitFor: "s-37-before" },
        { step: 37, write: "s-37-inside", waitFor: "s-37-inside" },
        { step: 37, write: "s-37-committed", waitFor: "peer-holds" },
      ],
      stopAfterMs: 9000,
    };
    const holder: InLockChild = { last: 37, waitBefore: "s-37-committed", holdLockMs: 6000, write: "peer-holds" };
    const raced = await inLockRace(35, [server, holder]);
    expect(existsSync(path.join(dir!, "peer-holds"))).toBe(true);
    const err = raced.outs[0]!.err;
    expect(err.match(/Store upgraded/g) ?? []).toHaveLength(1);
    expect(err).not.toContain("Another Facthouse finished upgrading this store");
    expect(err).not.toContain("Another Facthouse upgraded this store");
    expect(err).not.toContain("Another app upgraded this store");
    for (const copy of raced.backups) expect(err).toContain(copy);
  }, 60_000);
});

/** Whether a copy in the store's folder (backups/, or backups-away/ once moved) holds this session row. */
function copyHolds(name: string, session: string): boolean {
  const moved = path.join(dir!, "backups-away");
  const folder = existsSync(moved) ? moved : path.join(dir!, "backups");
  const raw = new DatabaseSync(path.join(folder, name), { readOnly: true });
  try {
    return raw.prepare("SELECT 1 FROM sessions WHERE id = ?").get(session) !== undefined;
  } finally {
    raw.close();
  }
}

// The busy retry (roadmap: "Store upgrade: name the copy after a busy retry").
// An opener says the upgrade starts and copies the store; its next step then
// meets another app holding the write lock past the busy timeout. The
// server's deferred upgrade tries again; a CLI verb exits.
describe.skipIf(!haveDist)("an upgrade that copied the store and then met a busy store", () => {
  it("a deferred server whose retry finds the upgrade done by another names its copy", async () => {
    // Process a (every step, no copy) takes step 36's lock once the server's
    // copy is finished, and holds it past the server's busy wait; the server's
    // retry waits until a has taken 36 and 37, then finds the store current.
    const a: InLockChild = {
      engine: "a",
      last: 37,
      backup: false,
      waitBefore: "s-copied",
      inStep: [{ step: 36, write: "a-holds", waitFor: "s-busy" }],
      done: "a-done",
    };
    const server: InLockChild = {
      last: 37,
      server: true,
      mcpInit: true,
      beforeStep: [
        // The first read after the copy is the re-run of step 36 (before its
        // lock); the next is that re-run's end, after the busy wait failed.
        { step: 36, write: "s-copied", waitFor: "a-holds", afterCopy: true },
        { step: 36, write: "s-busy", waitFor: "a-done" },
      ],
      // Stopped once it has said how the upgrade ended (no time margin).
      stopAfterMs: 500,
      stopOnErr: "Another Facthouse finished upgrading",
    };
    const raced = await inLockRace(35, [server, a]);
    expect(raced.history).toEqual([{ engine: "a", from: 35, to: 37 }]);
    expect(existsSync(path.join(dir!, "s-busy"))).toBe(true);
    const err = raced.outs[0]!.err;
    expectDeferredStartLine(err);
    expect(raced.copies.map((c) => c.header)).toEqual([35]);
    expect(err).toContain("Another Facthouse finished upgrading this store to format 37 meanwhile");
    for (const copy of raced.backups) expect(err).toContain(copy);
    expect(err).not.toContain("Store upgraded");
  }, 60_000);

  it("a deferred server's retry copies the store again when another app wrote to it meanwhile", async () => {
    // The holder writes a row at format 35 while it holds the lock. The copy
    // the server names must hold it: a copy from before the server's steps.
    const server: InLockChild = {
      last: 37,
      server: true,
      mcpInit: true,
      beforeStep: [
        { step: 36, write: "s-copied", waitFor: "p-holds", afterCopy: true },
        // The re-run's end: its busy wait failed (the holder lets go only now).
        { step: 36, write: "s-busy", waitFor: "s-busy" },
      ],
      // Stopped once it has said how the upgrade ended (no time margin).
      stopAfterMs: 500,
      stopOnErr: "Store upgraded",
    };
    const holder: InLockChild = { last: 37, waitBefore: "s-copied", holdLockMs: 1, holdUntil: "s-busy", write: "p-holds", insert: "held-row" };
    const raced = await inLockRace(35, [server, holder]);
    expect(existsSync(path.join(dir!, "s-busy"))).toBe(true);
    const err = raced.outs[0]!.err;
    expect(err).toContain("Store upgraded; a copy from before is at");
    // One copy at 35 (the one taken before the row was written is replaced),
    // named, and holding the row.
    expect(raced.copies.map((c) => c.header)).toEqual([35]);
    const [copy] = raced.backups;
    expect(err).toContain(copy!);
    expect(copyHolds(copy!, "held-row")).toBe(true);
  }, 60_000);

  it("a deferred server's retry reuses its copy when nobody wrote to the store meanwhile", async () => {
    // Guard (reused today): the holder writes nothing.
    const server: InLockChild = {
      last: 37,
      server: true,
      mcpInit: true,
      beforeStep: [
        { step: 36, write: "s-copied", waitFor: "p-holds", afterCopy: true },
        // The re-run's end: its busy wait failed (the holder lets go only now).
        { step: 36, write: "s-busy", waitFor: "s-busy" },
      ],
      // Stopped once it has said how the upgrade ended (no time margin).
      stopAfterMs: 500,
      stopOnErr: "Store upgraded",
    };
    const holder: InLockChild = { last: 37, waitBefore: "s-copied", holdLockMs: 1, holdUntil: "s-busy", write: "p-holds" };
    const raced = await inLockRace(35, [server, holder]);
    expect(existsSync(path.join(dir!, "s-busy"))).toBe(true);
    const err = raced.outs[0]!.err;
    // The copy the first attempt took (listed when it finished) is the one kept and named.
    const first = readFileSync(path.join(dir!, "s-copied"), "utf8").split("\n").filter(Boolean);
    expect(first).toHaveLength(1);
    expect(raced.backups).toEqual(first);
    expect(err).toContain(`Store upgraded; a copy from before is at`);
    expect(err).toContain(first[0]!);
  }, 60_000);

  it("a CLI verb that copied and then met a busy store names its copy as it exits", async () => {
    const verb: InLockChild = {
      last: 37,
      argv: ["stats"],
      beforeStep: [
        { step: 36, write: "b-copied", waitFor: "p-holds", afterCopy: true },
        { step: 36, write: "b-busy", waitFor: "b-busy" },
      ],
      exitCode: 1,
    };
    const holder: InLockChild = { last: 37, waitBefore: "b-copied", holdLockMs: 1, holdUntil: "b-busy", write: "p-holds" };
    const raced = await inLockRace(35, [verb, holder], false, { format: 35 });
    expect(existsSync(path.join(dir!, "b-busy"))).toBe(true);
    const err = raced.outs[0]!.err;
    expect(err).toContain("Upgrading this store (format 35 to 37)");
    expect(err).toMatch(/database is locked/i);
    expect(raced.copies.map((c) => c.header)).toEqual([35]);
    expect(err).toContain(raced.backups[0]!);
  }, 60_000);

  it("a deferred server that finds the upgrade already done by another says so", async () => {
    // The server reads the store at 35 (so it waits for the handshake); process
    // a, which holds step 36, then takes 36 and 37 before the server's first
    // attempt takes its lock. The server applied nothing and copied nothing.
    const a: InLockChild = {
      engine: "a",
      last: 37,
      backup: false,
      inStep: [{ step: 36, write: "a-holds", waitFor: "s-at-36" }],
      done: "a-done",
    };
    const server: InLockChild = {
      last: 37,
      server: true,
      mcpInit: true,
      waitBefore: "a-holds",
      beforeStep: [{ step: 36, write: "s-at-36", waitFor: "a-done" }],
      // Stopped once it has said how the upgrade ended (no time margin).
      stopAfterMs: 500,
      stopOnErr: "Another Facthouse finished upgrading",
    };
    const raced = await inLockRace(35, [a, server]);
    expect(raced.history).toEqual([{ engine: "a", from: 35, to: 37 }]);
    const err = raced.outs[1]!.err;
    expectDeferredStartLine(err);
    expect(err).toContain("Another Facthouse finished upgrading this store to format 37 meanwhile.");
    expect(err).not.toContain("Store upgraded");
    expect(raced.backups).toEqual([]);
  }, 60_000);

  it("a retry that copies again at a later format still names the copy from before the upgrade", async () => {
    // Attempt 1 copies the store at 35 and applies 36; step 37 meets the
    // holder, which writes a row at 36. Attempt 2 takes a fresh copy at 36
    // (the row is not in the first) and finishes. The copy from before this
    // upgrade began is the one at 35.
    const server: InLockChild = {
      last: 37,
      server: true,
      mcpInit: true,
      beforeStep: [
        { step: 37, write: "s-at-37", waitFor: "p-holds" },
        { step: 37, write: "s-busy", waitFor: "s-busy" },
      ],
      // Stopped once it has said how the upgrade ended (no time margin).
      stopAfterMs: 500,
      stopOnErr: "Store upgraded",
    };
    const holder: InLockChild = { last: 37, waitBefore: "s-at-37", holdLockMs: 1, holdUntil: "s-busy", write: "p-holds", insert: "held-row" };
    const raced = await inLockRace(35, [server, holder]);
    expect(existsSync(path.join(dir!, "s-busy"))).toBe(true);
    const err = raced.outs[0]!.err;
    // Precondition: the retry did copy again, at 36.
    expect(raced.copies.map((c) => c.header).sort()).toEqual([35, 36]);
    const before = raced.copies.find((c) => c.header === 35)!.name;
    expect(err).toContain(`Store upgraded; a copy from before is at`);
    expect(err).toMatch(new RegExp(`a copy from before is at [^\\n]*${before.replace(/\./g, "\\.")}`));
  }, 60_000);

  it("a retry that crosses a format reuses its copy when nobody wrote to the store meanwhile", async () => {
    // Attempt 1 copies the store at 35 and applies 36; step 37 meets a holder
    // that writes nothing. Attempt 2 (at 36) needs no new copy: the store
    // differs from the first only by this server's own step.
    const server: InLockChild = {
      last: 37,
      server: true,
      mcpInit: true,
      beforeStep: [
        { step: 37, write: "s-at-37", waitFor: "p-holds" },
        { step: 37, write: "s-busy", waitFor: "s-busy" },
      ],
      stopAfterMs: 500,
      stopOnErr: "Store upgraded",
    };
    const holder: InLockChild = { last: 37, waitBefore: "s-at-37", holdLockMs: 1, holdUntil: "s-busy", write: "p-holds" };
    const raced = await inLockRace(35, [server, holder]);
    expect(existsSync(path.join(dir!, "s-busy"))).toBe(true);
    const err = raced.outs[0]!.err;
    expect(raced.copies.map((c) => c.header)).toEqual([35]);
    expect(err).toContain(`Store upgraded; a copy from before is at`);
    expect(err).toContain(raced.backups[0]!);
  }, 60_000);

  it("a retry whose copy cannot be made says the steps an earlier attempt made stand", async () => {
    // Attempt 1 copies the store at 35 and applies 36; step 37 meets the
    // holder, which writes a row at 36 and, before letting go, leaves no room
    // for another copy. Attempt 2 needs a fresh copy (the row is not in the
    // first) and cannot make one.
    const server: InLockChild = {
      last: 37,
      server: true,
      mcpInit: true,
      beforeStep: [
        { step: 37, write: "s-at-37", waitFor: "p-holds" },
        { step: 37, write: "s-busy", waitFor: "s-busy" },
      ],
      stopAfterMs: 500,
      stopOnErr: "could not back up",
    };
    const holder: InLockChild = {
      last: 37,
      waitBefore: "s-at-37",
      holdLockMs: 1,
      holdUntil: "s-busy",
      write: "p-holds",
      insert: "held-row",
      blockBackups: true,
    };
    const raced = await inLockRace(35, [server, holder], false, { format: 36 });
    expect(existsSync(path.join(dir!, "s-busy"))).toBe(true);
    const err = raced.outs[0]!.err;
    expect(err).toContain("could not back up this store");
    expect(err).not.toContain("has not changed it");
    expect(err).toContain("The steps it already made (format 35 to 36) stand");
  }, 60_000);
});
