/**
 * Ctrl+C during `facthouse import --from <store>` (the built CLI). Before the
 * merge writes, it stops: nothing merged, exit 130, and its work folder (a
 * copy of the other store and a snapshot of this one) removed from temp. Once
 * it is writing, it says it will finish first and finishes.
 *
 * Windows cannot send a signal to a child, so a test-only `--import` preload
 * delivers what a console Ctrl+C delivers: the process's SIGINT listeners when
 * it has any (`process.emit`), else the default action — the process ends at
 * once, nothing else runs (SIGKILL, the same on every platform). It presses
 * once, at the first event-loop turn after a file it waits for exists.
 *
 * Synthetic temp stores only: HOME/USERPROFILE/APPDATA/LOCALAPPDATA and the
 * temp folder at a test folder; every FACTHOUSE_* and CLAUDE_* variable
 * stripped; no model calls.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { closeDatabase, openDatabase, pragmaWrite, type Db } from "../../src/db/connection.js";
import { applySchema, MIGRATIONS, SCHEMA_VERSION } from "../../src/db/schema.js";
import { DEFAULT_DOMAIN_MAP_FILE, MERGE_PROMPTS, runMerge } from "../../src/cli/merge.js";
import { BACKUPS_DIR, prepareStore } from "../../src/db/store-open.js";
import { STORE_ENV_KEYS } from "../../src/identity.js";
import { ABORT_SECOND_KEYPRESS_MS } from "../../src/types/config.js";
import { storeDigest } from "../../src/db/store-merge.js";
import { DEFAULT_CONFIG } from "../../src/types/config.js";
import type { ServerConfig } from "../../src/types/config.js";

const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const FACTS = 40;
const T = (n: number) => `2026-11-${String(10 + (n % 15)).padStart(2, "0")}T10:00:00.000Z`;

let root: string;
let tmp: string;
const saved: Record<string, string | undefined> = {};
const HOMES = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "fh-merge-ctrlc-"));
  for (const k of [...STORE_ENV_KEYS, ...HOMES]) saved[k] = process.env[k];
  for (const k of STORE_ENV_KEYS) delete process.env[k];
  for (const k of HOMES) process.env[k] = path.join(root, "home");
  tmp = path.join(root, "tmp");
  mkdirSync(tmp, { recursive: true });
  mkdirSync(path.join(root, "home"), { recursive: true });
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

async function withStore<R>(dir: string, fn: (db: Db) => Promise<R>): Promise<R> {
  const db = openDatabase(path.join(dir, "memory.db"));
  try {
    return await fn(db);
  } finally {
    await closeDatabase(db);
  }
}

async function stores(facts = FACTS): Promise<{ from: string; data: string }> {
  const from = path.join(root, "source");
  const data = path.join(root, "target");
  for (const d of [from, data]) {
    mkdirSync(d, { recursive: true });
    await withStore(d, (db) => applySchema(db));
  }
  await withStore(from, async (db) => {
    await db
      .prepare(`INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at) VALUES ('conv-s', 'claude-code', 'C--dev-app', ?, ?)`)
      .run(T(1), T(1));
    await db.transaction(async () => {
      await db
        .prepare(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
           INSERT INTO facts (id, content, domain, confidence, importance, source_type, status, is_latest, created_at, session_id, access_count, source_quality)
           SELECT 'f' || i, 'Robin likes tea number ' || i, 'people', 0.7, 0.5, 'conversation', 'active', 1,
                  printf('2026-11-%02dT10:00:00.000Z', 10 + (i % 15)), 'conv-s', 0, 'cli' FROM n`,
        )
        .run(facts);
    });
  });
  return { from, data };
}

/**
 * A preload that presses Ctrl+C once, at the first loop turn where `ready`
 * holds. With `holdPastMs`, it presses a second time soon after, during the
 * next write chunk to begin after the first press, and holds that chunk open
 * (the loop blocked inside its transaction, as a long chunk blocks it) until
 * more than `holdPastMs` have passed since the first press was handled. The second press
 * is then handled where a queued Ctrl+C is: in the poll phase of the first
 * turn after the chunk ends (a MessagePort message, like a signal, wakes the
 * loop through libuv), never in the timers phase.
 *
 * With `secondPress: "after-window"` as well, the held chunk carries no
 * press. Instead, the timer of `holdPastMs` set while the first press is
 * handled runs as set (the hold has made it due), and the second press is
 * made in an immediate the preload queues after that timer's callback, so
 * behind anything the callback queued: the window has elapsed and the loop
 * has been free since. It is handled in the poll phase of the next turn,
 * while the merge still has a yield to come back from.
 *
 * With `withholdWindowMs` instead, any timer of that length set while the
 * first press is handled is withheld (a timer that never fires, as if no time
 * passed), and the second press is made at the first free turn after the
 * first and handled at the next: the loop has been free, the window has not
 * elapsed.
 */
function ctrlCPreload(
  ready: string,
  opts: { holdPastMs?: number; secondPress?: "in-hold" | "after-window"; withholdWindowMs?: number } = {},
): string {
  const { holdPastMs, withholdWindowMs } = opts;
  const afterWindow = holdPastMs !== undefined && opts.secondPress === "after-window";
  const file = path.join(root, "ctrl-c.mjs");
  writeFileSync(
    file,
    `import { existsSync, readdirSync } from "node:fs";\n` +
      `import path from "node:path";\n` +
      `import { DatabaseSync } from "node:sqlite";\n` +
      `import { performance } from "node:perf_hooks";\n` +
      `import { MessageChannel } from "node:worker_threads";\n` +
      `const ready = () => { ${ready} };\n` +
      `let firstAt = null;\n` +
      // Times on the monotonic clock, the one the loop's timers use.
      `let pressing = false;\n` +
      // The hold is measured from when the first press has been handled
      // (emit returned): any clock the handler reads, and any timer it sets,
      // starts before that, so the hold outlasts the handler's own window.
      `const press = (n) => {\n` +
      `  process.stderr.write("[test] ctrl-c " + n + " at " + performance.now() + "\\n");\n` +
      `  if (process.listenerCount("SIGINT") === 0) process.kill(process.pid, "SIGKILL");\n` +
      `  else { pressing = n === 1; try { process.emit("SIGINT", "SIGINT"); } finally { pressing = false; } }\n` +
      `  if (n === 1) { firstAt = performance.now(); process.stderr.write("[test] ctrl-c 1 handled at " + firstAt + "\\n"); }\n` +
      `};\n` +
      `const { port1, port2 } = new MessageChannel();\n` +
      `port1.on("message", () => press(2));\n` +
      `port1.unref();\n` +
      (withholdWindowMs !== undefined
        ? `const realSetTimeout = globalThis.setTimeout;\n` +
          `globalThis.setTimeout = function (fn, ms, ...rest) {\n` +
          `  if (pressing && ms === ${withholdWindowMs}) {\n` +
          `    process.stderr.write("[test] window timer withheld\\n");\n` +
          `    return realSetTimeout(() => undefined, 2 ** 31 - 1).unref();\n` +
          `  }\n` +
          `  return realSetTimeout(fn, ms, ...rest);\n` +
          `};\n`
        : "") +
      (afterWindow
        ? `const realSetTimeout = globalThis.setTimeout;\n` +
          `globalThis.setTimeout = function (fn, ms, ...rest) {\n` +
          `  if (!pressing || ms !== ${holdPastMs}) return realSetTimeout(fn, ms, ...rest);\n` +
          `  process.stderr.write("[test] window timer set\\n");\n` +
          `  return realSetTimeout(function (...args) {\n` +
          `    fn.apply(this, args);\n` +
          `    setImmediate(() => { process.stderr.write("[test] window passed at " + performance.now() + "\\n"); port2.postMessage("press"); });\n` +
          `  }, ms, ...rest);\n` +
          `};\n`
        : "") +
      (holdPastMs !== undefined
        ? // Every write chunk begins with BEGIN IMMEDIATE (Db.transaction).
          `let held = false;\n` +
            `const exec = DatabaseSync.prototype.exec;\n` +
            `DatabaseSync.prototype.exec = function (sql) {\n` +
            `  const result = exec.call(this, sql);\n` +
            `  if (!held && firstAt !== null && sql === "BEGIN IMMEDIATE") {\n` +
            `    held = true;\n` +
            `    process.stderr.write("[test] chunk held at " + performance.now() + "\\n");\n` +
            (afterWindow ? "" : `    port2.postMessage("press");\n`) +
            `    const cell = new Int32Array(new SharedArrayBuffer(4));\n` +
            `    let left;\n` +
            `    while ((left = firstAt + ${holdPastMs} - performance.now()) >= 0) Atomics.wait(cell, 0, 0, Math.ceil(left) + 1);\n` +
            `    process.stderr.write("[test] chunk released at " + performance.now() + "\\n");\n` +
            `  }\n` +
            `  return result;\n` +
            `};\n`
        : "") +
      `const poll = () => {\n` +
      `  if (!ready()) { setImmediate(poll).unref(); return; }\n` +
      `  press(1);\n` +
      (withholdWindowMs !== undefined
        ? `  setImmediate(() => { process.stderr.write("[test] free turn\\n"); port2.postMessage("press"); });\n`
        : "") +
      `};\n` +
      `setImmediate(poll).unref();\n` +
      `void existsSync; void readdirSync; void path; void DatabaseSync; void performance; void MessageChannel;\n`,
  );
  return pathToFileURL(file).href;
}

/** Ready while the merge tries itself on a copy of this store (the dry pass). */
const DURING_DRY_PASS = (t: string) =>
  `return readdirSync(${JSON.stringify(t)}).some((n) => n.startsWith("facthouse-merge-") && existsSync(path.join(${JSON.stringify(t)}, n, "target.db")));`;
/** Ready once the real run has taken its backup (it writes next). */
const WHILE_WRITING = (backups: string) =>
  `return existsSync(${JSON.stringify(backups)}) && readdirSync(${JSON.stringify(backups)}).some((n) => n.endsWith(".db"));`;

function cli(args: string[], preload?: string) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("FACTHOUSE_") || k.startsWith("CLAUDE_")) delete env[k];
  const home = path.join(root, "home");
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: tmp, TEMP: tmp, TMPDIR: tmp });
  const r = spawnSync(process.execPath, [...(preload ? ["--import", preload] : []), CLI, ...args], {
    env,
    encoding: "utf8",
    cwd: root,
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const workFolders = () => readdirSync(tmp).filter((n) => n.startsWith("facthouse-merge-"));
const fileHash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
async function count(dir: string, sql: string): Promise<number> {
  return withStore(dir, async (db) => ((await db.prepare(sql).get()) as { n: number }).n);
}

describe("import --from <store>: Ctrl+C", () => {
  it("while the merge checks what is new: stops, changes nothing and leaves no work folder", async () => {
    const { from, data } = await stores();
    const before = fileHash(path.join(data, "memory.db"));
    const r = cli(["import", "--from", from, "--data", data], ctrlCPreload(DURING_DRY_PASS(tmp)));
    expect(r.stderr).toContain("[test] ctrl-c");
    expect(r.status).toBe(130);
    expect(r.stderr).toContain(MERGE_PROMPTS.stoppedBefore);
    expect(workFolders()).toEqual([]);
    expect(fileHash(path.join(data, "memory.db"))).toBe(before);
    expect(existsSync(path.join(data, BACKUPS_DIR))).toBe(false);
    expect(r.stdout).not.toContain("Merged ");
    expect(r.stdout).not.toContain("Nothing new");
  });

  it("while writing: says the merge will finish first, finishes it, and leaves no work folder", async () => {
    const { from, data } = await stores();
    const r = cli(["import", "--from", from, "--data", data], ctrlCPreload(WHILE_WRITING(path.join(data, BACKUPS_DIR))));
    expect(r.stderr).toContain("[test] ctrl-c");
    expect(r.status).toBe(0);
    // Said once, after the press.
    expect(r.stderr.split(MERGE_PROMPTS.finishing).length - 1).toBe(1);
    expect(r.stderr.indexOf(MERGE_PROMPTS.finishing)).toBeGreaterThan(r.stderr.indexOf("[test] ctrl-c"));
    expect(r.stdout).toContain("Merged ");
    expect(await count(data, `SELECT COUNT(*) AS n FROM facts`)).toBe(FACTS);
    expect(readdirSync(path.join(data, BACKUPS_DIR)).filter((n) => n.endsWith(".db"))).toHaveLength(1);
    expect(await count(data, `SELECT COUNT(*) AS n FROM consolidation_lock`)).toBe(0);
    expect(workFolders()).toEqual([]);
  });

  it("while writing: a second press made soon after the first, handled late behind a write chunk, does not quit", async () => {
    // The second press is made inside the next write chunk after the first,
    // and that chunk is held open past the same-press window: the press is
    // handled late, behind the chunk, whatever the runner's speed.
    const { from, data } = await stores();
    const r = cli(
      ["import", "--from", from, "--data", data],
      ctrlCPreload(WHILE_WRITING(path.join(data, BACKUPS_DIR)), { holdPastMs: ABORT_SECOND_KEYPRESS_MS }),
    );
    const at = (what: string) => Number(new RegExp(`\\[test\\] ${what} at ([\\d.]+)`).exec(r.stderr)?.[1]);
    // Precondition: a write chunk was held (the hold itself lasts past the
    // window from the first press), and the second press, made during it,
    // was handled only once it ended.
    expect(at("ctrl-c 1")).toBeGreaterThan(0);
    expect(at("chunk held")).toBeGreaterThan(0);
    expect(at("ctrl-c 2")).toBeGreaterThanOrEqual(at("chunk released"));
    expect(at("ctrl-c 2") - at("ctrl-c 1 handled")).toBeGreaterThan(ABORT_SECOND_KEYPRESS_MS);
    expect(r.status).toBe(0);
    expect(r.stderr.split(MERGE_PROMPTS.finishing).length - 1).toBe(1);
    expect(r.stdout).toContain("Merged ");
    expect(await count(data, `SELECT COUNT(*) AS n FROM facts`)).toBe(FACTS);
    expect(await count(data, `SELECT COUNT(*) AS n FROM consolidation_lock`)).toBe(0);
    expect(workFolders()).toEqual([]);
  });

  it("while writing: a second press after the same-press window, once the loop has been free, quits at once", async () => {
    // The first write chunk after the first press is held past the window, so
    // the window has really elapsed; its timer then runs, the loop is free for
    // the rest of that turn, and the second press is made then and handled at
    // the next turn, while the merge is still writing.
    const { from, data } = await stores();
    const r = cli(
      ["import", "--from", from, "--data", data],
      ctrlCPreload(WHILE_WRITING(path.join(data, BACKUPS_DIR)), {
        holdPastMs: ABORT_SECOND_KEYPRESS_MS,
        secondPress: "after-window",
      }),
    );
    const at = (what: string) => Number(new RegExp(`\\[test\\] ${what} at ([\\d.]+)`).exec(r.stderr)?.[1]);
    // Precondition: one window timer set by the first press; a chunk held past
    // the window; the second press made after the hold and the window timer,
    // and handled after that.
    expect(r.stderr.split("[test] window timer set").length - 1, r.stderr).toBe(1);
    expect(at("ctrl-c 1 handled"), r.stderr).toBeGreaterThan(0);
    expect(at("chunk released") - at("ctrl-c 1 handled"), r.stderr).toBeGreaterThan(ABORT_SECOND_KEYPRESS_MS);
    expect(at("window passed"), r.stderr).toBeGreaterThanOrEqual(at("chunk released"));
    expect(at("ctrl-c 2"), r.stderr).toBeGreaterThanOrEqual(at("window passed"));
    expect(r.status, r.stderr).toBe(130);
    expect(r.stderr.split(MERGE_PROMPTS.finishing).length - 1).toBe(1);
    // Quit at once: the merge never reached its report or its last write.
    expect(r.stdout).not.toContain("Merged ");
    expect(await count(data, `SELECT COUNT(*) AS n FROM facts`)).toBeLessThan(FACTS);
  });

  it("while writing: a second press after the loop has been free, but inside the same-press window, does not quit", async () => {
    // The window is held open (its timer withheld, as if no time passed), and
    // the second press is made at the first free turn after the first, so it
    // is handled after the loop has been free and before the window ends.
    const { from, data } = await stores();
    const r = cli(
      ["import", "--from", from, "--data", data],
      ctrlCPreload(WHILE_WRITING(path.join(data, BACKUPS_DIR)), { withholdWindowMs: ABORT_SECOND_KEYPRESS_MS }),
    );
    // Precondition: exactly one window timer was withheld, and the second
    // press came after a free turn and was handled while the merge listened.
    expect(r.stderr.split("[test] window timer withheld").length - 1).toBe(1);
    expect(r.stderr.indexOf("[test] free turn")).toBeGreaterThan(r.stderr.indexOf("[test] ctrl-c 1"));
    expect(r.stderr.indexOf("[test] ctrl-c 2")).toBeGreaterThan(r.stderr.indexOf("[test] free turn"));
    expect(r.status).toBe(0);
    expect(r.stderr.split(MERGE_PROMPTS.finishing).length - 1).toBe(1);
    expect(r.stdout).toContain("Merged ");
    expect(await count(data, `SELECT COUNT(*) AS n FROM facts`)).toBe(FACTS);
    expect(await count(data, `SELECT COUNT(*) AS n FROM consolidation_lock`)).toBe(0);
    expect(workFolders()).toEqual([]);
  });

  it("during a dry run: stops and leaves no work folder", async () => {
    const { from, data } = await stores();
    const r = cli(["import", "--from", from, "--data", data, "--dry-run"], ctrlCPreload(DURING_DRY_PASS(tmp)));
    expect(r.stderr).toContain("[test] ctrl-c");
    expect(r.status).toBe(130);
    expect(r.stderr).toContain(MERGE_PROMPTS.stoppedBefore);
    // Stopped inside the pass: it never reached its report.
    expect(r.stdout).not.toContain("Dry run:");
    expect(workFolders()).toEqual([]);
  });
});

function config(): ServerConfig {
  return {
    ...(DEFAULT_CONFIG as ServerConfig),
    storage: { provider: "sqlite" },
    temporal: { mode: "simple", bitemporal_since: null },
  } as ServerConfig;
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: { write: (c: string) => void out.push(c) }, err: { write: (c: string) => void err.push(c) } }, out, err };
}

async function openTarget(dir: string): Promise<Db> {
  const db = openDatabase(path.join(dir, "memory.db"));
  await prepareStore(db, dir, { purpose: "write" });
  return db;
}

describe("runMerge: where a stop is honoured", () => {
  it("a stop asked after the target is opened and before the backup merges nothing and takes no backup", async () => {
    const { from, data } = await stores();
    // Rows, not file bytes: taking and giving back the lease rewrites the file.
    const before = storeDigest(path.join(data, "memory.db"));
    const stop = new AbortController();
    let probes = 0;
    const run = io();
    const code = await runMerge({
      from,
      dataDir: data,
      dryRun: false,
      json: false,
      io: run.io,
      config: config(),
      openTarget,
      // The second probe is the re-check after the lease: real I/O, where a Ctrl+C can be handled.
      isListening: async () => {
        if (++probes === 2) stop.abort();
        return false;
      },
      tmpRoot: tmp,
      cwd: root,
      signal: stop.signal,
    });
    expect(probes).toBe(2);
    expect(code).toBe(130);
    expect(run.err.join("")).toContain(MERGE_PROMPTS.stoppedBefore);
    expect(existsSync(path.join(data, BACKUPS_DIR)) ? readdirSync(path.join(data, BACKUPS_DIR)) : []).toEqual([]);
    expect(storeDigest(path.join(data, "memory.db"))).toBe(before);
    expect(await count(data, `SELECT COUNT(*) AS n FROM consolidation_lock`)).toBe(0);
    expect(workFolders()).toEqual([]);
  });

  it("a stop asked while writing lets the merge finish and report, and says so once", async () => {
    const { from, data } = await stores();
    const stop = new AbortController();
    let chunks = 0;
    const run = io();
    const code = await runMerge({
      from,
      dataDir: data,
      dryRun: false,
      json: true,
      io: run.io,
      config: config(),
      openTarget,
      isListening: async () => false,
      tmpRoot: tmp,
      cwd: root,
      chunkMs: 0,
      signal: stop.signal,
      afterChunk: (n) => {
        chunks = n;
        if (n === 2) stop.abort();
      },
    });
    expect(stop.signal.aborted).toBe(true);
    // Writing went on after the stop was asked.
    expect(chunks).toBeGreaterThan(2);
    expect(code).toBe(0);
    expect(run.err.join("")).toBe(`${MERGE_PROMPTS.finishing}\n`);
    expect((JSON.parse(run.out.join("")) as { changes: boolean }).changes).toBe(true);
    expect(await count(data, `SELECT COUNT(*) AS n FROM facts`)).toBe(FACTS);
    expect(workFolders()).toEqual([]);
  });

  /** The arguments every in-process run shares; a stop asked as the pass on a copy ends. */
  function stopAtPassEnd(from: string, data: string, extra: Partial<Parameters<typeof runMerge>[0]> = {}) {
    const stop = new AbortController();
    const run = io();
    const args = {
      from,
      dataDir: data,
      dryRun: false,
      json: false,
      io: run.io,
      config: config(),
      openTarget,
      isListening: async () => false,
      tmpRoot: tmp,
      cwd: root,
      signal: stop.signal,
      afterPass: () => stop.abort(),
      ...extra,
    };
    return { run, args, stop };
  }

  it("a stop asked as the pass on a copy ends never opens an older store: no upgrade, no backup", async () => {
    const { from } = await stores();
    const data = path.join(root, "older");
    mkdirSync(data, { recursive: true });
    await withStore(data, async (db) => {
      for (const step of MIGRATIONS) {
        if (step.to > SCHEMA_VERSION - 1) break;
        if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = OFF");
        await db.transaction(async () => {
          await step.apply(db, 0);
          await pragmaWrite(db, `user_version = ${step.to}`);
        });
        if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = ON");
      }
    });
    const before = fileHash(path.join(data, "memory.db"));
    const { run, args } = stopAtPassEnd(from, data);
    expect(await runMerge(args)).toBe(130);
    expect(run.err.join("")).toContain(MERGE_PROMPTS.stoppedBefore);
    expect(existsSync(path.join(data, BACKUPS_DIR))).toBe(false);
    expect(fileHash(path.join(data, "memory.db"))).toBe(before);
    expect(await withStore(data, async (db) => ((await db.prepare(`PRAGMA user_version`).get()) as { user_version: number }).user_version)).toBe(SCHEMA_VERSION - 1);
    expect(workFolders()).toEqual([]);
  });

  it("a stop asked as a dry run's pass ends stops before its report and writes no domain map", async () => {
    const { from, data } = await stores();
    const { run, args } = stopAtPassEnd(from, data, { dryRun: true });
    expect(await runMerge(args)).toBe(130);
    expect(run.err.join("")).toContain(MERGE_PROMPTS.stoppedBefore);
    expect(run.out.join("")).not.toContain("Dry run:");
    expect(existsSync(path.join(root, DEFAULT_DOMAIN_MAP_FILE))).toBe(false);
    expect(workFolders()).toEqual([]);
  });

  it("a stop asked as the pass ends on a run with nothing new stops before its report", async () => {
    const { from, data } = await stores();
    const first = io();
    expect(await runMerge({ ...stopAtPassEnd(from, data).args, io: first.io, signal: undefined, afterPass: undefined })).toBe(0);
    const { run, args } = stopAtPassEnd(from, data);
    expect(await runMerge(args)).toBe(130);
    expect(run.err.join("")).toContain(MERGE_PROMPTS.stoppedBefore);
    expect(run.out.join("")).not.toContain("Nothing new");
    expect(workFolders()).toEqual([]);
  });
});
