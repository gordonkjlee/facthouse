/**
 * `facthouse import --from <store>` run twice: the second run finds nothing
 * new, so it must not write a backup, and must not rotate out the older,
 * more valuable copy taken before the target's format upgrade.
 *
 * Synthetic temp stores only: HOME/USERPROFILE at temp, the store env keys
 * stripped, no model calls.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDatabase, openDatabase, pragmaWrite, type Db } from "../../src/db/connection.js";
import { applySchema, MIGRATIONS, SCHEMA_VERSION } from "../../src/db/schema.js";
import { BACKUPS_DIR, BACKUPS_KEPT, prepareStore } from "../../src/db/store-open.js";
import { runMerge, MERGE_PROMPTS } from "../../src/cli/merge.js";
import { DEFAULT_CONFIG } from "../../src/types/config.js";
import type { ServerConfig } from "../../src/types/config.js";

const STORE_ENV = ["FACTHOUSE_DATA", "FACTHOUSE_SUBPROCESS", "FACTHOUSE_STORAGE", "FACTHOUSE_POSTGRES_URL"];
let root: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "fh-merge-backup-"));
  for (const k of [...STORE_ENV, "HOME", "USERPROFILE"]) saved[k] = process.env[k];
  for (const k of STORE_ENV) delete process.env[k];
  process.env.HOME = root;
  process.env.USERPROFILE = root;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

const T = (n: number) => `2026-11-${String(10 + n).padStart(2, "0")}T10:00:00.000Z`;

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

function backups(dir: string): string[] {
  return readdirSync(path.join(dir, BACKUPS_DIR))
    .filter((n) => n.endsWith(".db"))
    .sort();
}

/** A source at this format with one conversation and one fact. */
async function sourceStore(): Promise<string> {
  const dir = path.join(root, "source");
  mkdirSync(dir, { recursive: true });
  const db = openDatabase(path.join(dir, "memory.db"));
  try {
    await applySchema(db);
    await db
      .prepare(`INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at) VALUES ('conv-s', 'claude-code', 'C--dev-app', ?, ?)`)
      .run(T(1), T(1));
    await db
      .prepare(
        `INSERT INTO facts (id, content, domain, confidence, importance, source_type, status, is_latest, created_at, session_id, access_count, source_quality)
         VALUES ('fs1', 'Robin likes tea', 'people', 0.7, 0.5, 'conversation', 'active', 1, ?, 'conv-s', 0, 'explicit')`,
      )
      .run(T(2));
  } finally {
    await closeDatabase(db);
  }
  return dir;
}

/** A target one format behind this engine, so the first open upgrades it (with a backup). */
async function olderTarget(): Promise<string> {
  const dir = path.join(root, "target");
  mkdirSync(dir, { recursive: true });
  const db = openDatabase(path.join(dir, "memory.db"));
  try {
    for (const step of MIGRATIONS) {
      if (step.to > SCHEMA_VERSION - 1) break;
      if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = OFF");
      await db.transaction(async () => {
        await step.apply(db, 0);
        await pragmaWrite(db, `user_version = ${step.to}`);
      });
      if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = ON");
    }
  } finally {
    await closeDatabase(db);
  }
  return dir;
}

describe("import --from <store>: a re-run with nothing new", () => {
  it("takes no backup and keeps the copy from before the upgrade", async () => {
    const from = await sourceStore();
    const dataDir = await olderTarget();
    const base = { from, dataDir, dryRun: false, json: false, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp"), cwd: root };

    // First run: upgrades the target (a pre-upgrade copy) and merges (work to do).
    const first = io();
    expect(await runMerge({ ...base, io: first.io })).toBe(0);
    expect(first.err.join("")).toBe("");
    const afterFirst = backups(dataDir);
    const preUpgrade = afterFirst.filter((n) => n.startsWith(`memory.v${SCHEMA_VERSION - 1}.`));
    expect(preUpgrade).toHaveLength(1);
    expect(afterFirst.length).toBeLessThanOrEqual(BACKUPS_KEPT);

    // Second run: nothing new.
    const second = io();
    expect(await runMerge({ ...base, io: second.io })).toBe(0);
    expect(second.out.join("")).toContain(MERGE_PROMPTS.nothingNew(from));

    // Nothing was merged, so nothing was copied and nothing rotated out.
    expect(backups(dataDir)).toEqual(afterFirst);
    expect(backups(dataDir)).toContain(preUpgrade[0]);
    expect(second.out.join("")).not.toContain("Backup ");
  });
});
