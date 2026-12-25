/**
 * `facthouse import --from <store>` with rows an older engine stored holding a
 * NUL (engines before 0.61.3 wrote free text as given). node:sqlite reads such
 * TEXT cut at the NUL on some releases and whole on others, so the merge must
 * not read it through a plain read: the target gets the whole text without the
 * NUL — what this engine stores (src/db/stored-text.ts) — on every runtime.
 *
 * Preconditions are on the stored bytes (`CAST(col AS BLOB)`), never on how
 * the runtime reads the text (code.md: a runtime quirk is not a precondition).
 * Synthetic stores only (Alex, Robin, Acme), in temp folders; HOME/USERPROFILE
 * at temp, the store env keys stripped; no model calls.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDatabase, openDatabase, type Db } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { BACKUPS_DIR, prepareStore } from "../../src/db/store-open.js";
import { runMerge, MERGE_PROMPTS } from "../../src/cli/merge.js";
import { STORE_ENV_KEYS } from "../../src/identity.js";
import { DEFAULT_CONFIG } from "../../src/types/config.js";
import type { ServerConfig } from "../../src/types/config.js";
import { createHeuristicProvider } from "../../src/intelligence/heuristic.js";
import { consolidate } from "../../src/intelligence/consolidate.js";

const N = "\u0000";
const T = "2026-11-10T10:00:00.000Z";
let root: string;
const saved: Record<string, string | undefined> = {};
const ISOLATE = [...STORE_ENV_KEYS, "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "fh-merge-nul-"));
  for (const k of ISOLATE) saved[k] = process.env[k];
  for (const k of STORE_ENV_KEYS) delete process.env[k];
  for (const k of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) process.env[k] = root;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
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

async function withStore<R>(dir: string, fn: (db: Db) => Promise<R>): Promise<R> {
  const db = openDatabase(path.join(dir, "memory.db"));
  try {
    return await fn(db);
  } finally {
    await closeDatabase(db);
  }
}

async function newStore(name: string): Promise<string> {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  await withStore(dir, (db) => applySchema(db));
  return dir;
}

/** The text a column holds, read as bytes (whole, NUL included, on every runtime). */
async function storedText(db: Db, table: string, col: string, id: string): Promise<string | null> {
  const row = (await db.prepare(`SELECT hex(CAST(${col} AS BLOB)) AS h, ${col} IS NULL AS absent FROM ${table} WHERE id = ?`).get(id)) as
    | { h: string; absent: number }
    | undefined;
  expect(row).toBeDefined();
  return row!.absent ? null : Buffer.from(row!.h, "hex").toString("utf8");
}

/** Byte offset (1-based) of the first NUL in a column, 0 when none. */
async function nulAt(db: Db, table: string, col: string, id: string): Promise<number> {
  return ((await db.prepare(`SELECT instr(CAST(${col} AS BLOB), x'00') AS n FROM ${table} WHERE id = ?`).get(id)) as { n: number }).n;
}

/** Every free-text column the merge copies, each holding a NUL as an older engine stored it. */
const OLDER: Array<{ table: string; col: string; id: string; whole: string }> = [
  { table: "session_facts", col: "content", id: "sf1", whole: `Alex works${N} at Acme` },
  { table: "session_facts", col: "capture_context", id: "sf1", whole: `talking${N} about jobs` },
  { table: "session_facts", col: "speaker", id: "sf1", whole: `Al${N}ex` },
  { table: "facts", col: "content", id: "f1", whole: `Robin likes${N} green tea` },
  { table: "facts", col: "capture_context", id: "f1", whole: `over${N} lunch` },
  { table: "facts", col: "speaker", id: "f1", whole: `Rob${N}in` },
  { table: "fact_checks", col: "applies_when", id: "fc1", whole: `at${N} work` },
  { table: "inferences", col: "hypothesis", id: "i1", whole: `Alex likes${N} Robin` },
  { table: "inferences", col: "reason", id: "i1", whole: `seen${N} twice` },
  { table: "fact_relations", col: "reason", id: "r1", whole: `quoted${N} an older fact` },
  { table: "consolidations", col: "now", id: "c1", whole: `planning${N} the move` },
  { table: "consolidations", col: "summary", id: "c1", whole: `Alex talked${N} about Acme` },
  { table: "sources", col: "raw_content", id: "src1", whole: `Robin likes${N} green tea` },
];

async function seedOlderRows(db: Db): Promise<void> {
  const v = (table: string, col: string) => OLDER.find((o) => o.table === table && o.col === col)!.whole;
  await db.prepare(`INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at) VALUES ('conv-s', 'claude-code', 'C--dev-app', ?, ?)`).run(T, T);
  await db
    .prepare(
      `INSERT INTO consolidations (id, session_id, facts_in, facts_integrated, facts_rejected, entities_created, entities_linked,
         supersessions, summary, created_at, last_event_sequence, now)
       VALUES ('c1', 'conv-s', 1, 1, 0, 0, 0, 0, ?, ?, 0, ?)`,
    )
    .run(v("consolidations", "summary"), T, v("consolidations", "now"));
  // A waiting candidate (no consolidation yet): integrate reads it after the merge.
  await db
    .prepare(
      `INSERT INTO session_facts (id, session_id, content, content_hash, source_origin, source_quality, consolidation_id,
         created_at, domain_hint, subdomain_hint, capture_context, speaker)
       VALUES ('sf1', 'conv-s', ?, ?, 'explicit', 'cli', NULL, ?, ?, 'data', ?, ?)`,
    )
    .run(
      v("session_facts", "content"),
      createHash("sha256").update(v("session_facts", "content")).digest("hex"),
      T,
      `wo${N}rk_life`,
      v("session_facts", "capture_context"),
      v("session_facts", "speaker"),
    );
  await db
    .prepare(
      `INSERT INTO session_facts (id, session_id, content, content_hash, source_origin, source_quality, consolidation_id,
         created_at, domain_hint, subdomain_hint)
       VALUES ('sf2', 'conv-s', 'Robin moved to Leeds', 'h-sf2', 'explicit', 'cli', 'c1', ?, 'work_life', ?)`,
    )
    .run(T, `da${N}ta`);
  await db
    .prepare(`INSERT INTO sources (id, type, timestamp, raw_content, metadata) VALUES ('src1', 'conversation', ?, ?, ?)`)
    .run(T, v("sources", "raw_content"), JSON.stringify({ session_fact_id: "sf0", session_id: "conv-s" }));
  await db
    .prepare(
      `INSERT INTO facts (id, content, domain, confidence, importance, source_type, source_id, status, is_latest, created_at,
         session_id, access_count, source_quality, capture_context, speaker)
       VALUES ('f1', ?, 'people', 0.7, 0.5, 'conversation', 'src1', 'active', 1, ?, 'conv-s', 0, 'cli', ?, ?)`,
    )
    .run(v("facts", "content"), T, v("facts", "capture_context"), v("facts", "speaker"));
  await db.prepare(`INSERT OR IGNORE INTO domains (name, subdomains, created_at) VALUES ('people', '[]', ?)`).run(T);
  await db
    .prepare(`INSERT INTO fact_checks (id, fact_id, answer, session_id, created_at, applies_when) VALUES ('fc1', 'f1', 'confirmed', 'conv-s', ?, ?)`)
    .run(T, v("fact_checks", "applies_when"));
  await db
    .prepare(`INSERT INTO inferences (id, hypothesis, status, reason, fact_id, created_at) VALUES ('i1', ?, 'pending', ?, NULL, ?)`)
    .run(v("inferences", "hypothesis"), v("inferences", "reason"), T);
  await db
    .prepare(
      `INSERT INTO fact_relations (id, consolidation_id, fact_id, related_fact_id, session_fact_id, kind, context_verdict, reason, created_at)
       VALUES ('r1', 'c1', 'f1', NULL, 'sf2', 'corroborated_by', 'same', ?, ?)`,
    )
    .run(v("fact_relations", "reason"), T);
}

async function sourceStore(): Promise<string> {
  const dir = await newStore("source");
  await withStore(dir, async (db) => {
    await seedOlderRows(db);
    // Precondition: every one is on disk whole, NUL included.
    for (const o of OLDER) expect(await nulAt(db, o.table, o.col, o.id)).toBe(Buffer.byteLength(o.whole.split(N)[0]!) + 1);
    expect(await nulAt(db, "session_facts", "domain_hint", "sf1")).toBe(3);
    expect(await nulAt(db, "session_facts", "subdomain_hint", "sf2")).toBe(3);
  });
  return dir;
}

function fileHash(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

function base(from: string, dataDir: string) {
  return { from, dataDir, dryRun: false, json: false, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp"), cwd: root };
}

describe("import --from: an older store's rows holding a NUL", () => {
  it("arrive whole without the NUL, in every free-text column the merge copies", async () => {
    const from = await sourceStore();
    const dataDir = await newStore("target");
    const run = io();
    expect(await runMerge({ ...base(from, dataDir), io: run.io })).toBe(0);
    expect(run.err.join("")).toBe("");
    await withStore(dataDir, async (db) => {
      for (const o of OLDER) {
        expect({ at: `${o.table}.${o.col}`, text: await storedText(db, o.table, o.col, o.id) }).toEqual({
          at: `${o.table}.${o.col}`,
          text: o.whole.replaceAll(N, ""),
        });
      }
    });
  });

  it("refuses a hint holding a NUL, as integrate's domain rule does", async () => {
    const from = await sourceStore();
    const dataDir = await newStore("target");
    expect(await runMerge({ ...base(from, dataDir), io: io().io })).toBe(0);
    await withStore(dataDir, async (db) => {
      // An unusable domain hint takes its subdomain with it.
      expect(await storedText(db, "session_facts", "domain_hint", "sf1")).toBeNull();
      expect(await storedText(db, "session_facts", "subdomain_hint", "sf1")).toBeNull();
      expect(await storedText(db, "session_facts", "domain_hint", "sf2")).toBe("work_life");
      expect(await storedText(db, "session_facts", "subdomain_hint", "sf2")).toBeNull();
    });
  });

  it("never changes the other store's file", async () => {
    const from = await sourceStore();
    const dataDir = await newStore("target");
    const before = fileHash(path.join(from, "memory.db"));
    expect(await runMerge({ ...base(from, dataDir), io: io().io })).toBe(0);
    expect(fileHash(path.join(from, "memory.db"))).toBe(before);
  });

  it("counts a fact both stores hold with the same NUL bytes as already here", async () => {
    const from = await sourceStore();
    const dataDir = await newStore("target");
    await withStore(dataDir, async (db) => {
      await db.prepare(`INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at) VALUES ('conv-s', 'claude-code', 'C--dev-app', ?, ?)`).run(T, T);
      await db
        .prepare(
          `INSERT INTO facts (id, content, domain, confidence, importance, source_type, status, is_latest, created_at,
             session_id, access_count, source_quality)
           VALUES ('f1', ?, 'people', 0.7, 0.5, 'conversation', 'active', 1, ?, 'conv-s', 0, 'cli')`,
        )
        .run(`Robin likes${N} green tea`, T);
      expect(await nulAt(db, "facts", "content", "f1")).toBe(12);
    });
    const run = io();
    expect(await runMerge({ ...base(from, dataDir), json: true, io: run.io })).toBe(0);
    const summary = JSON.parse(run.out.join("")).summary as { facts: { present: number; conflicts: number; added: number } };
    expect(summary.facts).toMatchObject({ present: 1, conflicts: 0, added: 0 });
  });

  it("folds a fact the target holds under another id with the same NUL bytes into it", async () => {
    const from = await sourceStore();
    const dataDir = await newStore("target");
    await withStore(dataDir, async (db) => {
      await db.prepare(`INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at) VALUES ('conv-t', 'claude-code', 'C--dev-app', ?, ?)`).run(T, T);
      await db
        .prepare(
          `INSERT INTO facts (id, content, domain, confidence, importance, source_type, status, is_latest, created_at,
             session_id, access_count, source_quality)
           VALUES ('t1', ?, 'people', 0.7, 0.5, 'conversation', 'active', 1, ?, 'conv-t', 0, 'cli')`,
        )
        .run(`Robin likes${N} green tea`, T);
      expect(await nulAt(db, "facts", "content", "t1")).toBe(12);
    });
    const run = io();
    expect(await runMerge({ ...base(from, dataDir), json: true, io: run.io })).toBe(0);
    const summary = JSON.parse(run.out.join("")).summary as { facts: { absorbed: number; added: number } };
    expect(summary.facts).toMatchObject({ absorbed: 1, added: 0 });
    await withStore(dataDir, async (db) => {
      expect(await count(db, `SELECT COUNT(*) AS n FROM facts WHERE status = 'active' AND is_latest = 1`)).toBe(1);
    });
  });

  it("stores a speaker by the one speaker rule: no NUL, trimmed, blank is none", async () => {
    const from = await sourceStore();
    await withStore(from, async (db) => {
      await db.prepare(`UPDATE facts SET speaker = ? WHERE id = 'f1'`).run(`Rob${N}in `);
      await db.prepare(`UPDATE session_facts SET speaker = ? WHERE id = 'sf1'`).run(N);
      expect(await nulAt(db, "facts", "speaker", "f1")).toBe(4);
      expect(await nulAt(db, "session_facts", "speaker", "sf1")).toBe(1);
    });
    const dataDir = await newStore("target");
    expect(await runMerge({ ...base(from, dataDir), io: io().io })).toBe(0);
    await withStore(dataDir, async (db) => {
      expect(await storedText(db, "facts", "speaker", "f1")).toBe("Robin");
      expect(await storedText(db, "session_facts", "speaker", "sf1")).toBeNull();
    });
  });

  it("leaves a fact an earlier merge already stored cut, and says the source's whole one differs", async () => {
    const from = await sourceStore();
    const dataDir = await newStore("target");
    expect(await runMerge({ ...base(from, dataDir), io: io().io })).toBe(0);
    const backupDir = path.join(dataDir, BACKUPS_DIR);
    const backupsBefore = readdirSync(backupDir).sort();
    // What a merge before this fix left on a runtime that reads text cut at the NUL.
    await withStore(dataDir, async (db) => {
      await db.prepare(`UPDATE facts SET content = 'Robin likes' WHERE id = 'f1'`).run();
    });
    const again = io();
    expect(await runMerge({ ...base(from, dataDir), json: true, io: again.io })).toBe(0);
    const result = JSON.parse(again.out.join("")) as { changes: boolean; backup: string | null; summary: { facts: { conflicts: number; added: number } } };
    expect(result.summary.facts).toMatchObject({ conflicts: 1, added: 0 });
    // Nothing new: no write, so no backup.
    expect(result.changes).toBe(false);
    expect(result.backup).toBeNull();
    await withStore(dataDir, async (db) => {
      expect(await storedText(db, "facts", "content", "f1")).toBe("Robin likes");
    });
    expect(readdirSync(backupDir).sort()).toEqual(backupsBefore);
  });

  // Guard (green before the fix too): a repair must give the same rows on every run.
  it("a second run finds nothing new and takes no backup", async () => {
    const from = await sourceStore();
    const dataDir = await newStore("target");
    expect(await runMerge({ ...base(from, dataDir), io: io().io })).toBe(0);
    const backupDir = path.join(dataDir, BACKUPS_DIR);
    const backupsAfterFirst = existsSync(backupDir) ? readdirSync(backupDir).sort() : [];
    const second = io();
    expect(await runMerge({ ...base(from, dataDir), io: second.io })).toBe(0);
    expect(second.out.join("")).toContain(MERGE_PROMPTS.nothingNew(from));
    expect(existsSync(backupDir) ? readdirSync(backupDir).sort() : []).toEqual(backupsAfterFirst);
  });

  it("integrate then files the merged waiting fact whole, not under a domain cut from its hint", async () => {
    const from = await sourceStore();
    const dataDir = await newStore("target");
    expect(await runMerge({ ...base(from, dataDir), io: io().io })).toBe(0);
    await withStore(dataDir, async (db) => {
      await consolidate(db, createHeuristicProvider(), { extraction: { enabled: false } } as never);
      const facts = (await db.prepare(`SELECT content, domain FROM facts WHERE id <> 'f1'`).all()) as Array<{ content: string; domain: string }>;
      expect(facts.map((f) => f.content)).toContain("Alex works at Acme");
      expect(facts.map((f) => f.domain)).not.toContain("wo");
      expect(await count(db, `SELECT COUNT(*) AS n FROM domains WHERE name = 'wo'`)).toBe(0);
    });
  });
});

async function count(db: Db, sql: string): Promise<number> {
  return ((await db.prepare(sql).get()) as { n: number }).n;
}
