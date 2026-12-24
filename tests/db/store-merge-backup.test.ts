/**
 * `facthouse import --from <store>` run twice: the second run finds nothing
 * new, so it must not write a backup, and must not rotate out the older,
 * more valuable copy taken before the target's format upgrade.
 *
 * Synthetic temp stores only: HOME/USERPROFILE at temp, the store env keys
 * stripped, no model calls.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDatabase, openDatabase, pragmaWrite, type Db } from "../../src/db/connection.js";
import { applySchema, MIGRATIONS, SCHEMA_VERSION } from "../../src/db/schema.js";
import { BACKUPS_DIR, BACKUPS_KEPT, prepareStore } from "../../src/db/store-open.js";
import { runMerge, MERGE_PROMPTS } from "../../src/cli/merge.js";
import { storeDigest } from "../../src/db/store-merge.js";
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

describe("import --from <store>: real merges after an upgrade", () => {
  it("keep the newest copy from before the upgrade, however many merges follow", async () => {
    const from = await sourceStore();
    const dataDir = await olderTarget();
    const base = { from, dataDir, dryRun: false, json: false, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp"), cwd: root };

    // First run: upgrades the target (a copy at the older format), then merges (a copy at this one).
    expect(await runMerge({ ...base, io: io().io })).toBe(0);
    const preUpgrade = backups(dataDir).filter((name) => name.startsWith(`memory.v${SCHEMA_VERSION - 1}.`));
    expect(preUpgrade).toHaveLength(1);

    // Three more merges, each with something new, each taking its own copy.
    for (let i = 2; i <= 4; i++) {
      const db = openDatabase(path.join(from, "memory.db"));
      try {
        await db
          .prepare(
            `INSERT INTO facts (id, content, domain, confidence, importance, source_type, status, is_latest, created_at, session_id, access_count, source_quality)
             VALUES (?, ?, 'people', 0.7, 0.5, 'conversation', 'active', 1, ?, 'conv-s', 0, 'explicit')`,
          )
          .run(`fs-new-${i}`, `Robin likes tea, merge ${i}`, T(2 + i));
      } finally {
        await closeDatabase(db);
      }
      const run = io();
      expect(await runMerge({ ...base, io: run.io })).toBe(0);
      // Precondition: a real merge, so it took a copy.
      expect(run.out.join("")).toContain("Backup ");
    }

    const left = backups(dataDir);
    // The way back to the older format is still there, beside the newest merge copies.
    expect(left).toContain(preUpgrade[0]);
    expect(left.filter((name) => name.startsWith(`memory.v${SCHEMA_VERSION}.`))).toHaveLength(BACKUPS_KEPT);
    expect(left).toHaveLength(BACKUPS_KEPT + 1);
  });
});

/**
 * Round-1 challenge (F1): "nothing new" must mean the re-run wrote nothing.
 * Each case merges once, adds one row of one kind to the source, and re-runs.
 */
async function richSource(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const db = openDatabase(path.join(dir, "memory.db"));
  try {
    await applySchema(db);
    await db
      .prepare(`INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at) VALUES ('conv-s', 'claude-code', 'C--dev-app', ?, ?)`)
      .run(T(1), T(1));
    for (let i = 1; i <= 3; i++) {
      await db
        .prepare(
          `INSERT INTO session_events (id, client_session_id, sequence, event_type, role, content_type, content, created_at)
           VALUES (?, 'conv-s', ?, 'message', 'user', 'text', ?, ?)`,
        )
        .run(`ls${i}`, i, `line ${i}`, T(i));
    }
    await db
      .prepare(`INSERT INTO extract_watermarks (kind, conversation_id, last_event_sequence, updated_at) VALUES ('client', 'conv-s', 2, ?)`)
      .run(T(1));
    await db.prepare(`INSERT INTO domains (name, subdomains, created_at) VALUES ('people', '[]', ?)`).run(T(1));
    await db
      .prepare(
        `INSERT INTO facts (id, content, domain, confidence, importance, source_type, status, is_latest, created_at, session_id, access_count, source_quality)
         VALUES ('fs1', 'Robin likes tea', 'people', 0.7, 0.5, 'conversation', 'active', 1, ?, 'conv-s', 0, 'explicit')`,
      )
      .run(T(2));
    for (const [id, name, type, self] of [
      ["es-self", "user", "person", 1],
      ["es-robin", "Robin", "person", 0],
      ["es-acme", "Acme", "organisation", 0],
    ] as const) {
      await db
        .prepare(`INSERT INTO entities (id, type, name, canonical_name, created_at, access_count, is_self) VALUES (?, ?, ?, ?, ?, 0, ?)`)
        .run(id, type, name, name.toLowerCase(), T(1), self);
    }
    await db.prepare(`INSERT INTO fact_entities (fact_id, entity_id, relationship) VALUES ('fs1', 'es-robin', 'mentions')`).run();
  } finally {
    await closeDatabase(db);
  }
}

async function currentTarget(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const db = openDatabase(path.join(dir, "memory.db"));
  try {
    await applySchema(db);
  } finally {
    await closeDatabase(db);
  }
}

async function onStore<T>(dir: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const db = openDatabase(path.join(dir, "memory.db"));
  try {
    return await fn(db);
  } finally {
    await closeDatabase(db);
  }
}

const n = async (db: Db, sql: string) => ((await db.prepare(sql).get()) as { n: number }).n;

const NEW_ROW_CASES: Array<{ kind: string; add: string; landed: string }> = [
  {
    kind: "an inference",
    add: `INSERT INTO inferences (id, hypothesis, status, fact_id, created_at) VALUES ('inf1', 'Robin may visit', 'pending', 'fs1', '${T(3)}')`,
    landed: `SELECT COUNT(*) AS n FROM inferences WHERE id = 'inf1'`,
  },
  {
    kind: "a domain",
    add: `INSERT INTO domains (name, subdomains, created_at) VALUES ('health', '[]', '${T(3)}')`,
    landed: `SELECT COUNT(*) AS n FROM domains WHERE name = 'health'`,
  },
  {
    kind: "a subdomain on a domain already here",
    add: `UPDATE domains SET subdomains = '["tea"]' WHERE name = 'people'`,
    landed: `SELECT COUNT(*) AS n FROM domains WHERE name = 'people' AND subdomains LIKE '%tea%'`,
  },
  {
    kind: "an edge between entities already here",
    add: `INSERT INTO entity_edges (from_entity, to_entity, relationship, strength, created_at) VALUES ('es-self', 'es-robin', 'co_mentioned', 1, '${T(3)}')`,
    landed: `SELECT COUNT(*) AS n FROM entity_edges WHERE from_entity = 'es-self' AND to_entity = 'es-robin'`,
  },
  {
    kind: "a link on a fact already here",
    add: `INSERT INTO fact_entities (fact_id, entity_id, relationship) VALUES ('fs1', 'es-acme', 'mentions')`,
    landed: `SELECT COUNT(*) AS n FROM fact_entities WHERE fact_id = 'fs1' AND entity_id = 'es-acme'`,
  },
  {
    kind: "a copy skip",
    add: `INSERT INTO copy_skips (source_kind, conversation_key, path, reason, checked_at) VALUES ('claude-code', 'conv-auto', 'C:/Users/alex/.claude/projects/C--dev-app/conv-auto.jsonl', 'entrypoint', '${T(3)}')`,
    landed: `SELECT COUNT(*) AS n FROM copy_skips WHERE conversation_key = 'conv-auto'`,
  },
  {
    kind: "a copy watermark path",
    add: `INSERT INTO source_watermarks (path, byte_offset, line_number, fingerprint, updated_at, source_kind, conversation_key) VALUES ('C:/Users/alex/.claude/projects/C--dev-app/conv-s.jsonl', 10, 3, 'fp', '${T(3)}', 'claude-code', 'conv-s')`,
    landed: `SELECT COUNT(*) AS n FROM source_watermarks WHERE conversation_key = 'conv-s'`,
  },
  {
    kind: "an extract watermark that moved forward",
    add: `UPDATE extract_watermarks SET last_event_sequence = 3 WHERE conversation_id = 'conv-s'`,
    landed: `SELECT COUNT(*) AS n FROM extract_watermarks w WHERE w.conversation_id = 'conv-s'
               AND w.last_event_sequence = (SELECT sequence FROM session_events WHERE id = 'ls3')`,
  },
];

describe("import --from <store>: a re-run with one new row is not 'nothing new'", () => {
  it.each(NEW_ROW_CASES)("$kind", async ({ add, landed }) => {
    const from = path.join(root, "source");
    const dataDir = path.join(root, "target");
    await richSource(from);
    await currentTarget(dataDir);
    const base = { from, dataDir, dryRun: false, json: false, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp"), cwd: root };

    expect(await runMerge({ ...base, io: io().io })).toBe(0);
    // Precondition: the row is not in the target yet.
    expect(await onStore(dataDir, (db) => n(db, landed))).toBe(0);

    await onStore(from, async (db) => {
      await db.exec(add);
    });
    const again = io();
    expect(await runMerge({ ...base, io: again.io })).toBe(0);
    expect(again.err.join("")).toBe("");
    // The row lands ...
    expect(await onStore(dataDir, (db) => n(db, landed))).toBe(1);
    // ... so the run did not find "nothing new".
    expect(again.out.join("")).not.toContain(MERGE_PROMPTS.nothingNew(from));
  });
});

const fileHash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const TWO_53 = 2n ** 53n;
/** Signed 64-bit line ids, as copy writes them: a JS number cannot hold these. */
const LINE_IDS = [2n ** 63n - 1n, -(2n ** 63n), TWO_53 + 1n, -(TWO_53 + 1n), 42n];

/** The rich source plus copied-line state: 64-bit line ids, a copy watermark and a copy skip. */
async function copiedSource(dir: string): Promise<void> {
  await richSource(dir);
  await onStore(dir, async (db) => {
    for (const id of LINE_IDS) await db.exec(`INSERT INTO source_line_ids (id) VALUES (${id})`);
    await db.exec(
      `INSERT INTO source_watermarks (path, byte_offset, line_number, fingerprint, updated_at, source_kind, conversation_key) VALUES ('C:/Users/alex/.claude/projects/C--dev-app/conv-s.jsonl', 10, 3, 'fp', '${T(3)}', 'claude-code', 'conv-s')`,
    );
    await db.exec(
      `INSERT INTO copy_skips (source_kind, conversation_key, path, reason, checked_at) VALUES ('claude-code', 'conv-auto', 'C:/Users/alex/.claude/projects/C--dev-app/conv-auto.jsonl', 'entrypoint', '${T(3)}')`,
    );
  });
}

describe("storeDigest", () => {
  it("changes with any row of any base table, and not with an equal-value write", async () => {
    const dir = path.join(root, "digest");
    await copiedSource(dir);
    const file = path.join(dir, "memory.db");
    // A table the merge has never heard of: the digest must still see it.
    await onStore(dir, (db) => db.exec(`CREATE TABLE zz_future (k TEXT PRIMARY KEY, v)`).then(() => undefined));
    const start = storeDigest(file);
    expect(start).toMatch(/^[0-9a-f]{64}$/);
    expect(storeDigest(file)).toBe(start);

    // Equal-value UPDATEs report a change to SQLite but change no row.
    await onStore(dir, async (db) => {
      await db.exec(`UPDATE domains SET subdomains = subdomains`);
      await db.exec(`UPDATE extract_watermarks SET last_event_sequence = MAX(last_event_sequence, 1)`);
    });
    expect(storeDigest(file)).toBe(start);

    await onStore(dir, (db) => db.exec(`INSERT INTO zz_future (k, v) VALUES ('a', 1)`).then(() => undefined));
    const withRow = storeDigest(file);
    expect(withRow).not.toBe(start);
    // Same value, different storage type: a change.
    await onStore(dir, (db) => db.exec(`UPDATE zz_future SET v = 1.0`).then(() => undefined));
    expect(storeDigest(file)).not.toBe(withRow);
  });

  it("reads 64-bit line ids exactly, beyond 2^53 and negative", async () => {
    const dir = path.join(root, "digest64");
    await currentTarget(dir);
    const file = path.join(dir, "memory.db");
    await onStore(dir, (db) => db.exec(`INSERT INTO source_line_ids (id) VALUES (${TWO_53 + 1n}), (${-(2n ** 63n)})`).then(() => undefined));
    const a = storeDigest(file);
    // 2^53 + 1 and 2^53 + 2 are the same JS number; the digest must tell them apart.
    await onStore(dir, (db) => db.exec(`UPDATE source_line_ids SET id = ${TWO_53 + 2n} WHERE id = ${TWO_53 + 1n}`).then(() => undefined));
    expect(storeDigest(file)).not.toBe(a);
  });
});

describe("import --from <store>: the no-op path end to end", () => {
  const base = (from: string, dataDir: string) => ({
    from,
    dataDir,
    dryRun: false,
    json: false,
    config: config(),
    openTarget,
    isListening: async () => false,
    tmpRoot: path.join(root, "tmp"),
    cwd: root,
  });

  it("a re-run with copied lines says nothing new, leaves the file and backups alone, and is never silent", async () => {
    const from = path.join(root, "source");
    const dataDir = path.join(root, "target");
    await copiedSource(from);
    await currentTarget(dataDir);
    const first = io();
    expect(await runMerge({ ...base(from, dataDir), io: first.io })).toBe(0);
    expect(first.out.join("")).not.toContain(MERGE_PROMPTS.nothingNew(from));
    expect(await onStore(dataDir, (db) => n(db, `SELECT COUNT(*) AS n FROM source_line_ids`))).toBe(LINE_IDS.length);
    const file = path.join(dataDir, "memory.db");
    const hash = fileHash(file);
    const kept = backups(dataDir);

    for (let i = 0; i < 2; i++) {
      const again = io();
      expect(await runMerge({ ...base(from, dataDir), io: again.io })).toBe(0);
      expect(again.err.join("")).toBe("");
      expect(again.out.join("")).toContain(MERGE_PROMPTS.checking);
      expect(again.out.join("")).toContain(MERGE_PROMPTS.nothingNew(from));
      expect(again.out.join("")).not.toContain("Backup ");
      expect(fileHash(file)).toBe(hash);
      expect(backups(dataDir)).toEqual(kept);
    }

    // A target with no backups folder gets none from a no-op; --json says backup null.
    rmSync(path.join(dataDir, BACKUPS_DIR), { recursive: true, force: true });
    const json = io();
    expect(await runMerge({ ...base(from, dataDir), json: true, io: json.io })).toBe(0);
    const out = JSON.parse(json.out.join("")) as { dry_run: boolean; changes: boolean; backup: unknown };
    expect(out).toMatchObject({ dry_run: false, changes: false, backup: null });
    expect(existsSync(path.join(dataDir, BACKUPS_DIR))).toBe(false);
    expect(fileHash(file)).toBe(hash);

    // The dry run says the same, and still says nothing was changed.
    const dry = io();
    expect(await runMerge({ ...base(from, dataDir), dryRun: true, io: dry.io })).toBe(0);
    expect(dry.out.join("")).toContain("nothing was changed");
    expect(dry.out.join("")).toContain(MERGE_PROMPTS.nothingNew(from));
    expect(fileHash(file)).toBe(hash);
  });

  it("a no-op merge into an older target does not upgrade it", async () => {
    const dataDir = await olderTarget();
    // An empty source: the merge has nothing to add.
    const from = path.join(root, "empty");
    await currentTarget(from);
    const file = path.join(dataDir, "memory.db");
    const hash = fileHash(file);
    const o = io();
    expect(await runMerge({ ...base(from, dataDir), io: o.io })).toBe(0);
    expect(o.err.join("")).toBe("");
    expect(o.out.join("")).toContain(MERGE_PROMPTS.nothingNew(from));
    expect(fileHash(file)).toBe(hash);
    expect(await onStore(dataDir, async (db) => ((await db.prepare(`PRAGMA user_version`).get()) as { user_version: number }).user_version)).toBe(SCHEMA_VERSION - 1);
    expect(existsSync(path.join(dataDir, BACKUPS_DIR))).toBe(false);
  });

  it("a run with work backs up before its first chunk is written", async () => {
    const from = path.join(root, "source");
    const dataDir = path.join(root, "target");
    await copiedSource(from);
    await currentTarget(dataDir);
    expect(existsSync(path.join(dataDir, BACKUPS_DIR))).toBe(false);
    const seen: string[][] = [];
    await expect(
      runMerge({
        ...base(from, dataDir),
        io: io().io,
        chunkMs: 0,
        afterChunk: (c) => {
          if (c !== 1) return;
          seen.push(existsSync(path.join(dataDir, BACKUPS_DIR)) ? backups(dataDir) : []);
          throw new Error("crash after chunk 1");
        },
      }),
    ).rejects.toThrow("crash after chunk 1");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.filter((f) => f.startsWith(`memory.v${SCHEMA_VERSION}.`))).toHaveLength(1);
  });
});
