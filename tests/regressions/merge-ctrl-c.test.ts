/**
 * Ctrl+C during `facthouse import --from <store>` (the built CLI): the merge
 * stops at its next safe point, says what it left, and removes its work
 * folder (a copy of the other store and a snapshot of this one) from temp.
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
import { closeDatabase, openDatabase, type Db } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { MERGE_PROMPTS, runMerge } from "../../src/cli/merge.js";
import { BACKUPS_DIR, prepareStore } from "../../src/db/store-open.js";
import { STORE_ENV_KEYS } from "../../src/identity.js";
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

async function stores(): Promise<{ from: string; data: string }> {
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
    for (let i = 0; i < FACTS; i++) {
      await db
        .prepare(
          `INSERT INTO facts (id, content, domain, confidence, importance, source_type, status, is_latest, created_at, session_id, access_count, source_quality)
           VALUES (?, ?, 'people', 0.7, 0.5, 'conversation', 'active', 1, ?, 'conv-s', 0, 'cli')`,
        )
        .run(`f${i}`, `Robin likes tea number ${i}`, T(i));
    }
  });
  return { from, data };
}

/** A preload that presses Ctrl+C once, at the first loop turn where `ready` holds. */
function ctrlCPreload(ready: string): string {
  const file = path.join(root, "ctrl-c.mjs");
  writeFileSync(
    file,
    `import { existsSync, readdirSync } from "node:fs";\n` +
      `import path from "node:path";\n` +
      `const ready = () => { ${ready} };\n` +
      `const poll = () => {\n` +
      `  if (!ready()) { setImmediate(poll).unref(); return; }\n` +
      `  process.stderr.write("[test] ctrl-c\\n");\n` +
      `  if (process.listenerCount("SIGINT") === 0) process.kill(process.pid, "SIGKILL");\n` +
      `  else process.emit("SIGINT", "SIGINT");\n` +
      `};\n` +
      `setImmediate(poll).unref();\n` +
      `void existsSync; void readdirSync; void path;\n`,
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

  it("while writing: keeps what was merged, releases the lease, leaves no work folder, and a re-run finishes", async () => {
    const { from, data } = await stores();
    const r = cli(["import", "--from", from, "--data", data], ctrlCPreload(WHILE_WRITING(path.join(data, BACKUPS_DIR))));
    expect(r.stderr).toContain("[test] ctrl-c");
    expect(r.status).toBe(130);
    const backup = readdirSync(path.join(data, BACKUPS_DIR)).filter((n) => n.endsWith(".db"));
    expect(backup).toHaveLength(1);
    expect(r.stderr).toContain(MERGE_PROMPTS.stoppedPart(path.join(data, BACKUPS_DIR, backup[0]!)));
    expect(workFolders()).toEqual([]);
    expect(await count(data, `SELECT COUNT(*) AS n FROM consolidation_lock`)).toBe(0);

    const again = cli(["import", "--from", from, "--data", data]);
    expect(again.status).toBe(0);
    expect(await count(data, `SELECT COUNT(*) AS n FROM facts`)).toBe(FACTS);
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

  it("a stop asked after the last chunk lets the finished merge report as finished", async () => {
    const { from, data } = await stores();
    // Count the real run's chunks on a twin target first.
    const twin = path.join(root, "twin");
    mkdirSync(twin, { recursive: true });
    await withStore(twin, (db) => applySchema(db));
    const probe = io();
    expect(await runMerge({ from, dataDir: twin, dryRun: false, json: true, io: probe.io, config: config(), openTarget, isListening: async () => false, tmpRoot: tmp, cwd: root, chunkMs: 0 })).toBe(0);
    const total = (JSON.parse(probe.out.join("")) as { summary: { chunks: number } }).summary.chunks;
    expect(total).toBeGreaterThan(1);

    const stop = new AbortController();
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
        if (n === total) stop.abort();
      },
    });
    expect(stop.signal.aborted).toBe(true);
    expect(code).toBe(0);
    expect(run.err.join("")).toBe("");
    expect((JSON.parse(run.out.join("")) as { changes: boolean }).changes).toBe(true);
    expect(await count(data, `SELECT COUNT(*) AS n FROM facts`)).toBe(FACTS);
  });
});
