/**
 * Merging one store into another (`facthouse import --from <store>`).
 * Synthetic stores only (Alex, Robin, Acme; C:\dev\app), in temp folders.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDatabase, openDatabase, pragmaWrite, type Db } from "../../src/db/connection.js";
import { applySchema, MIGRATIONS } from "../../src/db/schema.js";
import { latestConversationSituation } from "../../src/db/consolidations.js";
import { acquireLock, releaseLock } from "../../src/db/consolidation-lock.js";
import { releaseStrandedClaims } from "../../src/db/session-facts.js";
import { listUnexaminedEventRows } from "../../src/db/extract-watermarks.js";
import { recomputeAllConfidence } from "../../src/intelligence/credence.js";
import { prepareStore } from "../../src/db/store-open.js";
import {
  attachSource,
  detachSource,
  mergeStore,
  parseDomainMap,
  STALE_PAIR_CAP,
  suggestDomainMap,
  type MergeOptions,
} from "../../src/db/store-merge.js";
import { prepareSourceCopy, runMerge, MERGE_PROMPTS } from "../../src/cli/merge.js";
import { DEFAULT_CONFIG } from "../../src/types/config.js";
import type { ServerConfig } from "../../src/types/config.js";
import { importDirectory } from "../../src/sources/import.js";
import { createHeuristicProvider } from "../../src/intelligence/heuristic.js";
import { consolidate } from "../../src/intelligence/consolidate.js";
import { encodeProjectDir } from "../../src/sources/resolve.js";

let root: string;
const open: Db[] = [];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "fh-merge-"));
});
afterEach(async () => {
  for (const db of open.splice(0)) await closeDatabase(db);
  rmSync(root, { recursive: true, force: true });
});

async function newStore(name: string): Promise<{ dir: string; db: Db }> {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  const db = openDatabase(path.join(dir, "memory.db"));
  open.push(db);
  await applySchema(db);
  return { dir, db };
}

const T = (n: number) => `2026-11-${String(10 + (n % 15)).padStart(2, "0")}T10:00:00.000Z`;

async function session(db: Db, id: string, project: string | null = "C--dev-app") {
  await db
    .prepare(`INSERT INTO sessions (id, source_tool, project, started_at, last_activity_at) VALUES (?, 'claude-code', ?, ?, ?)`)
    .run(id, project, T(1), T(1));
}
async function lineRow(db: Db, id: string, conv: string, seq: number, content = `line ${id}`) {
  await db
    .prepare(
      `INSERT INTO session_events (id, client_session_id, sequence, event_type, role, content_type, content, created_at)
       VALUES (?, ?, ?, 'message', 'user', 'text', ?, ?)`,
    )
    .run(id, conv, seq, content, T(seq));
}
async function through(db: Db, conv: string, seq: number) {
  await db
    .prepare(`INSERT INTO extract_watermarks (kind, conversation_id, last_event_sequence, updated_at) VALUES ('client', ?, ?, ?)`)
    .run(conv, seq, T(1));
}
async function consolidation(db: Db, id: string, conv: string | null, last: number, extra: { nowStart?: number; segments?: unknown; summary?: string; now?: string } = {}) {
  await db
    .prepare(
      `INSERT INTO consolidations (id, session_id, facts_in, facts_integrated, facts_rejected, entities_created,
         entities_linked, supersessions, summary, created_at, last_event_sequence, now, now_start_sequence, segments)
       VALUES (?, ?, 1, 1, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, conv, extra.summary ?? null, T(2), last, extra.now ?? null, extra.nowStart ?? null, extra.segments ? JSON.stringify(extra.segments) : null);
}
async function candidate(db: Db, id: string, conv: string, content: string, consolidationId: string | null, eventId: string | null) {
  await db
    .prepare(
      `INSERT INTO session_facts (id, session_id, content, content_hash, source_origin, source_event_id, source_quality, consolidation_id, created_at)
       VALUES (?, ?, ?, ?, 'inferred', ?, 'cli', ?, ?)`,
    )
    .run(id, conv, content, createHash("sha256").update(content).digest("hex"), eventId, consolidationId, T(3));
  if (eventId) {
    await db
      .prepare(`INSERT INTO session_fact_sources (session_fact_id, event_id, relevance, extraction_type) VALUES (?, ?, 1, 'primary')`)
      .run(id, eventId);
  }
}
async function sourceRow(db: Db, id: string, sfId: string, conv: string) {
  await db
    .prepare(`INSERT INTO sources (id, type, timestamp, metadata) VALUES (?, 'conversation', ?, ?)`)
    .run(id, T(3), JSON.stringify({ session_fact_id: sfId, session_id: conv, source_origin: "inferred" }));
}
interface F {
  id: string;
  content: string;
  domain?: string;
  status?: string;
  latest?: number;
  supersededBy?: string | null;
  conv?: string | null;
  sourceId?: string | null;
  created?: string;
  said?: string | null;
}
async function fact(db: Db, f: F) {
  await db
    .prepare(
      `INSERT INTO facts (id, content, domain, confidence, importance, source_type, source_id, status, superseded_by,
         is_latest, created_at, session_id, access_count, source_quality, said_at)
       VALUES (?, ?, ?, 0.7, 0.5, 'conversation', ?, ?, ?, ?, ?, ?, 0, 'cli', ?)`,
    )
    .run(
      f.id,
      f.content,
      f.domain ?? "work",
      f.sourceId ?? null,
      f.status ?? "active",
      f.supersededBy ?? null,
      f.latest ?? ((f.status ?? "active") === "active" ? 1 : 0),
      f.created ?? T(4),
      f.conv ?? null,
      f.said ?? null,
    );
  await db.prepare(`INSERT OR IGNORE INTO domains (name, subdomains, created_at) VALUES (?, '[]', ?)`).run(f.domain ?? "work", T(1));
}
async function entity(db: Db, id: string, name: string, type: string, self = 0) {
  await db
    .prepare(`INSERT INTO entities (id, type, name, canonical_name, created_at, access_count, is_self) VALUES (?, ?, ?, ?, ?, 0, ?)`)
    .run(id, type, name, name.toLowerCase(), T(1), self);
}
async function count(db: Db, sql: string, ...p: Array<string | number>): Promise<number> {
  return ((await db.prepare(sql).get(...p)) as { n: number }).n;
}

/** Source store A: one conversation, history, a check, an entity graph, a vector. */
async function seedSource(db: Db) {
  await session(db, "conv-a");
  for (let i = 1; i <= 6; i++) await lineRow(db, `la${i}`, "conv-a", i);
  await through(db, "conv-a", 4);
  await consolidation(db, "c-a1", "conv-a", 4, { nowStart: 3, segments: [{ start_sequence: 1, end_sequence: 4, closed_at_sequence: 5, label: "Acme" }], summary: "Alex works on Acme", now: "planning Acme" });
  await candidate(db, "sf1", "conv-a", "Alex works at Acme", "c-a1", "la2");
  await candidate(db, "sf-pending", "conv-a", "Alex flies to Leeds", null, "la5");
  await sourceRow(db, "s1", "sf1", "conv-a");
  await fact(db, { id: "f0", content: "Alex works at Initech", status: "superseded", supersededBy: "f1", conv: "conv-a", created: T(1) });
  await fact(db, { id: "f1", content: "Alex works at Acme", conv: "conv-a", sourceId: "s1", created: T(5) });
  await fact(db, { id: "f2", content: "Robin likes tea", domain: "people", conv: "conv-a", created: T(6) });
  await db.prepare(`INSERT INTO fact_checks (id, fact_id, answer, created_at) VALUES ('fc1', 'f2', 'confirmed', ?)`).run(T(7));
  await entity(db, "ea-self", "user", "person", 1);
  await entity(db, "ea-acme", "Acme", "organisation");
  await db.prepare(`INSERT INTO fact_entities (fact_id, entity_id, relationship) VALUES ('f1', 'ea-acme', 'mentions')`).run();
  await db.prepare(`INSERT INTO entity_edges (from_entity, to_entity, relationship, strength, created_at) VALUES ('ea-self', 'ea-acme', 'co_mentioned', 2, ?)`).run(T(1));
  await db
    .prepare(`INSERT INTO intelligence_runs (id, kind, consolidation_id, created_at, usage) VALUES ('r1', 'consolidate', 'c-a1', ?, '{}')`)
    .run(T(2));
  await db
    .prepare(`INSERT INTO fact_embeddings (fact_id, model, dimensions, vector, created_at) VALUES ('f1', 'm1', 3, ?, ?)`)
    .run(new Uint8Array(12), T(5));
}

async function merge(sourceDir: string, db: Db, opts: Partial<MergeOptions> = {}) {
  const work = mkdtempSync(path.join(root, "work-"));
  const copy = await prepareSourceCopy(sourceDir, work);
  await attachSource(db, copy);
  try {
    return await mergeStore(db, { sourcePath: sourceDir, lockHolder: null, bitemporal: false, embedding: null, ...opts });
  } finally {
    await detachSource(db);
    rmSync(work, { recursive: true, force: true });
  }
}

function fileHash(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

describe("merge into an empty store", () => {
  it("brings every layer with its ids, history, checks, entities and working memory", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    const s = await merge(a.dir, b.db, { embedding: { model: "m1", dimensions: 3 } });

    expect(s.facts.added).toBe(3);
    const rows = (await b.db.prepare(`SELECT id, status, superseded_by FROM facts ORDER BY id`).all()) as Array<{ id: string; status: string; superseded_by: string | null }>;
    expect(rows).toEqual([
      { id: "f0", status: "superseded", superseded_by: "f1" },
      { id: "f1", status: "active", superseded_by: null },
      { id: "f2", status: "active", superseded_by: null },
    ]);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM session_events`)).toBe(6);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM fact_checks WHERE id = 'fc1' AND fact_id = 'f2'`)).toBe(1);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM fact_entities WHERE fact_id = 'f1'`)).toBe(1);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM entities WHERE is_self = 1`)).toBe(1);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM intelligence_runs WHERE id = 'r1'`)).toBe(1);
    expect(s.embeddings.copied).toBe(1);

    // Extract progress travels per conversation: lines 1–4 done, 5–6 waiting.
    const waiting = await listUnexaminedEventRows(b.db);
    expect(waiting.map((r) => r.content)).toEqual(["line la5", "line la6"]);
    expect(s.lines.unextracted).toBe(2);
    // The claimed candidate keeps its consolidation row, so nothing is released.
    expect(await releaseStrandedClaims(b.db, "next-run")).toBe(0);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`)).toBe(1);
    // The next extract sees the conversation's situation, translated.
    const situation = await latestConversationSituation(b.db, "conv-a");
    expect(situation?.now).toBe("planning Acme");
    const seg = (await b.db.prepare(`SELECT segments, now_start_sequence AS ns FROM consolidations WHERE id = 'c-a1'`).get()) as { segments: string; ns: number };
    const seqOf = async (id: string) => ((await b.db.prepare(`SELECT sequence AS s FROM session_events WHERE id = ?`).get(id)) as { s: number }).s;
    expect(JSON.parse(seg.segments)[0]).toMatchObject({ start_sequence: await seqOf("la1"), end_sequence: await seqOf("la4"), closed_at_sequence: await seqOf("la5") });
    expect(seg.ns).toBe(await seqOf("la3"));
  });

  it("translates sequences when the target already has lines (offset ids)", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    await session(b.db, "conv-b");
    for (let i = 1; i <= 10; i++) await lineRow(b.db, `lb${i}`, "conv-b", i);
    await through(b.db, "conv-b", 10);
    await merge(a.dir, b.db);
    const w = (await b.db.prepare(`SELECT last_event_sequence AS s FROM extract_watermarks WHERE conversation_id = 'conv-a'`).get()) as { s: number };
    const la4 = ((await b.db.prepare(`SELECT sequence AS s FROM session_events WHERE id = 'la4'`).get()) as { s: number }).s;
    expect(la4).toBeGreaterThan(10);
    expect(w.s).toBe(la4);
    expect((await listUnexaminedEventRows(b.db)).map((r) => r.content)).toEqual(["line la5", "line la6"]);
  });

  it("scores imported facts as the upgraded source copy does", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    await merge(a.dir, b.db);
    await recomputeAllConfidence(a.db);
    const src = (await a.db.prepare(`SELECT id, confidence FROM facts ORDER BY id`).all()) as Array<{ id: string; confidence: number }>;
    const tgt = (await b.db.prepare(`SELECT id, confidence FROM facts ORDER BY id`).all()) as Array<{ id: string; confidence: number }>;
    expect(tgt).toEqual(src);
  });
});

describe("the next consolidate after a merge", () => {
  it("extracts only what the source never extracted, and integrates nothing twice", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    await merge(a.dir, b.db);
    const heuristic = createHeuristicProvider();
    const seen: string[] = [];
    const recording = {
      ...heuristic,
      async extractFactsFromEvents(events: Array<{ content: string | null }>) {
        for (const e of events) seen.push(e.content ?? "");
        return { facts: [], degraded: false };
      },
    };
    await consolidate(b.db, recording as never, { extraction: { enabled: true } as never });
    expect(seen.some((c) => /line la[1-4]$/.test(c))).toBe(false);
    expect(seen.filter((c) => /line la[56]$/.test(c)).length).toBeGreaterThan(0);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM facts WHERE content = 'Alex works at Acme'`)).toBe(1);
  });
});

describe("re-runs and crashes", () => {
  it("a second run changes nothing", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    await merge(a.dir, b.db);
    const snapshot = async () =>
      JSON.stringify([
        await b.db.prepare(`SELECT * FROM facts ORDER BY id`).all(),
        await b.db.prepare(`SELECT id, sequence FROM session_events ORDER BY id`).all(),
        await b.db.prepare(`SELECT * FROM extract_watermarks ORDER BY conversation_id`).all(),
        await b.db.prepare(`SELECT COUNT(*) AS n FROM fact_relations`).get(),
      ]);
    const before = await snapshot();
    const s = await merge(a.dir, b.db);
    expect(s.facts.added).toBe(0);
    expect(s.lines.added).toBe(0);
    expect(await snapshot()).toBe(before);
  });

  it("a merge that stops between chunks is completed by running it again", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const clean = await newStore("clean");
    await merge(a.dir, clean.db, { chunkMs: 0 });
    for (const stopAt of [3, 9, 14, 20]) {
      const b = await newStore(`b${stopAt}`);
      await expect(
        merge(a.dir, b.db, {
          chunkMs: 0,
          afterChunk: (n) => {
            if (n === stopAt) throw new Error("simulated crash");
          },
        }),
      ).rejects.toThrow("simulated crash");
      await merge(a.dir, b.db, { chunkMs: 0 });
      const view = async (db: Db) =>
        JSON.stringify([
          await db.prepare(`SELECT id, status, superseded_by, is_latest FROM facts ORDER BY id`).all(),
          await db.prepare(`SELECT id FROM session_events ORDER BY id`).all(),
          await db.prepare(`SELECT kind, conversation_id FROM extract_watermarks ORDER BY conversation_id`).all(),
          await db.prepare(`SELECT id, fact_id FROM fact_checks ORDER BY id`).all(),
          await db.prepare(`SELECT id, consolidation_id FROM session_facts ORDER BY id`).all(),
          await db.prepare(`SELECT fact_id, entity_id FROM fact_entities ORDER BY fact_id`).all(),
        ]);
      expect(await view(b.db)).toBe(await view(clean.db));
      expect((await listUnexaminedEventRows(b.db)).map((r) => r.content)).toEqual(["line la5", "line la6"]);
    }
  });

  /**
   * A stop (Ctrl+C) asked at any chunk boundary, then the same merge again:
   * every fact ends as a clean merge leaves it, scores included. The stop
   * rescores what its run changed before it stops; a re-run touches only
   * what it changes.
   */
  async function sweepStops(seedA: (db: Db) => Promise<void>, seedB: (db: Db) => Promise<void>, tag: string, cleanCheck?: (db: Db) => Promise<void>) {
    const a = await newStore(`${tag}-a`);
    await seedA(a.db);
    const clean = await newStore(`${tag}-clean`);
    await seedB(clean.db);
    const total = (await merge(a.dir, clean.db, { chunkMs: 0 })).chunks;
    expect(total).toBeGreaterThan(10);
    await cleanCheck?.(clean.db);
    const scores = (db: Db) =>
      db.prepare(`SELECT id, status, superseded_by, is_latest, confidence FROM facts ORDER BY id`).all();
    for (let stopAt = 1; stopAt < total; stopAt++) {
      const b = await newStore(`${tag}-s${stopAt}`);
      await seedB(b.db);
      const stop = new AbortController();
      await expect(
        merge(a.dir, b.db, {
          chunkMs: 0,
          signal: stop.signal,
          afterChunk: (n) => {
            if (n === stopAt) stop.abort();
          },
        } as Partial<MergeOptions>),
      ).rejects.toMatchObject({ name: "MergeStoppedError" });
      await merge(a.dir, b.db, { chunkMs: 0 });
      expect({ stopAt, facts: await scores(b.db) }).toEqual({ stopAt, facts: await scores(clean.db) });
    }
  }

  it("a merge stopped at any chunk is completed by running it again, scores included", async () => {
    await sweepStops(seedSource, async () => undefined, "empty");
  });

  it("the same, when the stop falls in a stale pair the target holds and a denial settles", async () => {
    await sweepStops(
      async (db) => {
        await session(db, "conv-x");
        await fact(db, { id: "x0", content: "Alex lives in Leeds", domain: "profile", status: "superseded", supersededBy: "x1", conv: "conv-x", created: T(5) });
        await fact(db, { id: "x1", content: "Alex lives in York", domain: "profile", conv: "conv-x", created: T(8) });
        await fact(db, { id: "d0", content: "Alex lives in Leeds", domain: "profile", status: "rejected", latest: 0, conv: "conv-x", created: T(5) });
        await db.prepare(`INSERT INTO fact_checks (id, fact_id, answer, created_at) VALUES ('dc0', 'd0', 'denied', ?)`).run(T(6));
        await recomputeAllConfidence(db);
      },
      async (db) => {
        await session(db, "conv-y");
        await fact(db, { id: "y1", content: "Alex lives in Leeds", domain: "profile", conv: "conv-y", created: T(3) });
        await db.prepare(`INSERT INTO fact_checks (id, fact_id, answer, created_at) VALUES ('yc1', 'y1', 'confirmed', ?)`).run(T(4));
        await recomputeAllConfidence(db);
      },
      "stale",
      // The fixture does what it claims: the target's own fact is settled by the
      // other store's later statement, at the score the denial leaves.
      async (db) => {
        const y1 = (await db.prepare(`SELECT status, superseded_by, confidence FROM facts WHERE id = 'y1'`).get()) as {
          status: string;
          superseded_by: string | null;
          confidence: number;
        };
        expect(y1).toMatchObject({ status: "superseded", superseded_by: "x1" });
        expect(y1.confidence).toBeLessThan(0.864);
      },
    );
  });

  it("moves a fact on when the source later superseded it (forward only)", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    await merge(a.dir, b.db);
    await a.db.prepare(`UPDATE facts SET status = 'superseded', is_latest = 0, superseded_by = 'f3' WHERE id = 'f2'`).run();
    await fact(a.db, { id: "f3", content: "Robin likes coffee", domain: "people", conv: "conv-a", created: T(9) });
    const s = await merge(a.dir, b.db);
    expect(s.facts.advanced).toBe(1);
    expect(await b.db.prepare(`SELECT status, superseded_by FROM facts WHERE id = 'f2'`).get()).toMatchObject({ status: "superseded", superseded_by: "f3" });
  });
});

describe("twins and stale pairs across stores", () => {
  it("folds an identical current fact into the one already here, and never brings it back", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    await session(b.db, "conv-b", "C--dev-home");
    await fact(b.db, { id: "g1", content: "Robin likes tea.", domain: "people", conv: "conv-b", created: T(2) });
    const s = await merge(a.dir, b.db);
    expect(s.facts.absorbed).toBe(1);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM facts WHERE id = 'f2'`)).toBe(0);
    // References to the twin move to the fact already here.
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM fact_checks WHERE id = 'fc1' AND fact_id = 'g1'`)).toBe(1);
    // Retire the fact already here, then merge again: the twin stays absorbed.
    await b.db.prepare(`UPDATE facts SET status = 'superseded', is_latest = 0 WHERE id = 'g1'`).run();
    const again = await merge(a.dir, b.db);
    expect(again.facts.added).toBe(0);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM facts WHERE id = 'f2'`)).toBe(0);
  });

  it("supersedes a current fact the other store had already replaced, when time decides it", async () => {
    const a = await newStore("a");
    await session(a.db, "conv-a");
    await fact(a.db, { id: "x0", content: "Alex lives in Leeds", domain: "home", status: "superseded", supersededBy: "x1", created: T(1) });
    await fact(a.db, { id: "x1", content: "Alex lives in York", domain: "home", created: T(8) });
    const b = await newStore("b");
    await fact(b.db, { id: "y1", content: "Alex lives in Leeds", domain: "home", created: T(3) });
    const s = await merge(a.dir, b.db);
    expect(s.stale.superseded).toBe(1);
    expect(await b.db.prepare(`SELECT status, superseded_by FROM facts WHERE id = 'y1'`).get()).toMatchObject({ status: "superseded", superseded_by: "x1" });
  });

  it("flags a time-ambiguous pair as an open conflict, and lists more than the cap without writing", async () => {
    const a = await newStore("a");
    const b = await newStore("b");
    // The current side here was said after the other store's replacement.
    await fact(a.db, { id: "x0", content: "Alex lives in Leeds", domain: "home", status: "superseded", supersededBy: "x1", created: T(1) });
    await fact(a.db, { id: "x1", content: "Alex lives in York", domain: "home", created: T(3) });
    await fact(b.db, { id: "y1", content: "Alex lives in Leeds", domain: "home", created: T(8) });
    const s = await merge(a.dir, b.db);
    expect(s.stale.flagged).toBe(1);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM fact_relations WHERE kind = 'kept_alongside' AND basis = 'uncertain'`)).toBe(1);

    const c = await newStore("c");
    const d = await newStore("d");
    for (let i = 0; i <= STALE_PAIR_CAP; i++) {
      await fact(c.db, { id: `o${i}`, content: `Alex owns item ${i}`, domain: "things", status: "superseded", supersededBy: `n${i}`, created: T(1) });
      await fact(c.db, { id: `n${i}`, content: `Alex sold item ${i}`, domain: "things", created: T(3) });
      await fact(d.db, { id: `h${i}`, content: `Alex owns item ${i}`, domain: "things", created: T(8) });
    }
    const t = await merge(c.dir, d.db);
    expect(t.stale.listed.length).toBe(STALE_PAIR_CAP + 1);
    expect(t.stale.flagged).toBe(0);
    expect(await count(d.db, `SELECT COUNT(*) AS n FROM fact_relations WHERE kind = 'kept_alongside'`)).toBe(0);
  });

  it("a fact denied in the source holds a current twin here", async () => {
    const a = await newStore("a");
    await fact(a.db, { id: "d1", content: "Alex drinks coffee", domain: "prefs", status: "rejected", created: T(2) });
    await a.db.prepare(`INSERT INTO fact_checks (id, fact_id, answer, created_at) VALUES ('fd', 'd1', 'denied', ?)`).run(T(3));
    const b = await newStore("b");
    await fact(b.db, { id: "z1", content: "Alex drinks coffee", domain: "prefs", created: T(4) });
    await merge(a.dir, b.db);
    const c = (await b.db.prepare(`SELECT confidence FROM facts WHERE id = 'z1'`).get()) as { confidence: number };
    expect(c.confidence).toBeLessThanOrEqual(0.5);
  });
});

describe("review fixes", () => {
  it("never closes a supersession cycle: one of two crossing statements stays current", async () => {
    const a = await newStore("a");
    const b = await newStore("b");
    const at = (d: number) => `2026-11-${String(d).padStart(2, "0")}T10:00:00.000Z`;
    // Source: P (1st) -> R1 (10th) -> Q (3rd, current). Target: Q (1st) -> R2 (6th) -> P (5th, current).
    await fact(a.db, { id: "r1", content: "Alex prefers P", domain: "prefs", status: "superseded", supersededBy: "R1", created: at(1) });
    await fact(a.db, { id: "R1", content: "Alex prefers R", domain: "prefs", status: "superseded", supersededBy: "c2", created: at(10) });
    await fact(a.db, { id: "c2", content: "Alex prefers Q", domain: "prefs", created: at(3) });
    await fact(b.db, { id: "r2", content: "Alex prefers Q", domain: "prefs", status: "superseded", supersededBy: "R2", created: at(1) });
    await fact(b.db, { id: "R2", content: "Alex prefers S", domain: "prefs", status: "superseded", supersededBy: "c1", created: at(6) });
    await fact(b.db, { id: "c1", content: "Alex prefers P", domain: "prefs", created: at(5) });
    await merge(a.dir, b.db);
    const active = (await b.db.prepare(`SELECT id FROM facts WHERE id IN ('c1','c2') AND status = 'active' AND is_latest = 1`).all()) as Array<{ id: string }>;
    expect(active.length).toBeGreaterThanOrEqual(1);
    const c1 = (await b.db.prepare(`SELECT superseded_by AS s FROM facts WHERE id = 'c1'`).get()) as { s: string | null };
    const c2 = (await b.db.prepare(`SELECT superseded_by AS s FROM facts WHERE id = 'c2'`).get()) as { s: string | null };
    expect(c1.s === "c2" && c2.s === "c1").toBe(false);
  });

  it("leaves a fact the owner confirmed after the other store's replacement for the owner", async () => {
    const a = await newStore("a");
    await fact(a.db, { id: "x0", content: "Alex lives in Leeds", domain: "home", status: "superseded", supersededBy: "x1", created: T(1) });
    await fact(a.db, { id: "x1", content: "Alex lives in York", domain: "home", created: T(8) });
    const b = await newStore("b");
    await fact(b.db, { id: "y1", content: "Alex lives in Leeds", domain: "home", created: T(3) });
    await b.db.prepare(`INSERT INTO fact_checks (id, fact_id, answer, created_at) VALUES ('cy', 'y1', 'confirmed', ?)`).run(T(12));
    const s = await merge(a.dir, b.db);
    expect(s.stale.superseded).toBe(0);
    expect(s.stale.flagged).toBe(1);
    expect(await b.db.prepare(`SELECT status FROM facts WHERE id = 'y1'`).get()).toMatchObject({ status: "active" });
  });

  it("never reuses a sequence when a line is written between chunks", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    await session(b.db, "conv-h");
    let n = 0;
    await merge(a.dir, b.db, {
      chunkMs: 0,
      afterChunk: async () => {
        const next = ((await b.db.prepare(`SELECT COALESCE(MAX(sequence), 0) + 1 AS s FROM session_events`).get()) as { s: number }).s;
        await lineRow(b.db, `hook-${++n}`, "conv-h", next);
      },
    });
    expect(await count(b.db, `SELECT COUNT(*) - COUNT(DISTINCT sequence) AS n FROM session_events`)).toBe(0);
  });

  it("keeps one fold marker per fact on a sources row several folded facts cite", async () => {
    const a = await newStore("a");
    await session(a.db, "conv-a");
    await candidate(a.db, "sf1", "conv-a", "Alex works at Acme", null, null);
    await sourceRow(a.db, "s1", "sf1", "conv-a");
    await fact(a.db, { id: "t1", content: "Alex works at Acme", sourceId: "s1", created: T(2) });
    await fact(a.db, { id: "t2", content: "Robin likes tea", domain: "people", sourceId: "s1", created: T(3) });
    const b = await newStore("b");
    await sourceRow(b.db, "s1", "sf1", "conv-a");
    await fact(b.db, { id: "i1", content: "Alex works at Acme", sourceId: "s1", created: T(1) });
    await fact(b.db, { id: "i2", content: "Robin likes tea", domain: "people", created: T(1) });
    const s = await merge(a.dir, b.db);
    expect(s.facts.absorbed).toBe(2);
    const meta = JSON.parse(((await b.db.prepare(`SELECT metadata FROM sources WHERE id = 's1'`).get()) as { metadata: string }).metadata);
    expect(meta.imported_from.absorbed_by).toEqual({ t1: "i1", t2: "i2" });
    // Retire both; a re-merge must bring neither back.
    await b.db.prepare(`UPDATE facts SET status = 'superseded', is_latest = 0 WHERE id IN ('i1', 'i2')`).run();
    await merge(a.dir, b.db);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM facts WHERE id IN ('t1', 't2')`)).toBe(0);
  });

  it("follows a head retired earlier in the pass to the current one", async () => {
    const a = await newStore("a");
    const b = await newStore("b");
    const at = (d: number) => `2026-11-${String(d).padStart(2, "0")}T10:00:00.000Z`;
    // Target first (row order decides which pair is settled first): p2 was replaced by p3.
    await fact(b.db, { id: "Y", content: "Alex prefers p2", domain: "prefs", status: "superseded", supersededBy: "H2", created: at(2) });
    await fact(b.db, { id: "H2", content: "Alex prefers p3", domain: "prefs", created: at(9) });
    await fact(b.db, { id: "A", content: "Alex prefers p1", domain: "prefs", created: at(1) });
    // Source: p1 was replaced by p2.
    await fact(a.db, { id: "X", content: "Alex prefers p1", domain: "prefs", status: "superseded", supersededBy: "H1", created: at(1) });
    await fact(a.db, { id: "H1", content: "Alex prefers p2", domain: "prefs", created: at(5) });
    const s = await merge(a.dir, b.db);
    const headOf = async (id: string) => ((await b.db.prepare(`SELECT superseded_by AS s, status FROM facts WHERE id = ?`).get(id)) as { s: string | null; status: string });
    expect((await headOf("H1")).s).toBe("H2");
    expect((await headOf("A")).status).toBe("superseded");
    expect((await headOf("A")).s).toBe("H2");
    expect(s.stale.rerouted).toBe(1);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM facts WHERE domain = 'prefs' AND status = 'active' AND is_latest = 1`)).toBe(1);
  });

  it("reads stores whose folder names hold #, % and a space", async () => {
    const a = await newStore("src #1 50%");
    await seedSource(a.db);
    const b = await newStore("dst #2 10%");
    await closeDatabase(b.db);
    open.splice(open.indexOf(b.db), 1);
    const o = io();
    const code = await runMerge({ from: a.dir, dataDir: b.dir, dryRun: false, json: false, io: o.io, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp #x"), cwd: root });
    expect(o.err.join("")).toBe("");
    expect(code).toBe(0);
    const check = openDatabase(path.join(b.dir, "memory.db"));
    open.push(check);
    expect(await count(check, `SELECT COUNT(*) AS n FROM facts`)).toBe(3);
  });

  it("does not merge two entities that share an id but not a name", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    await entity(b.db, "ea-acme", "Initech", "organisation");
    const s = await merge(a.dir, b.db);
    expect(s.entities.conflicts).toBe(1);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM fact_entities WHERE fact_id = 'f1' AND entity_id = 'ea-acme'`)).toBe(0);
  });

  it("refuses a source newer than this Facthouse and leaves the target untouched", async () => {
    const { SCHEMA_VERSION } = await import("../../src/db/schema-version.js");
    const a = await newStore("a");
    await seedSource(a.db);
    await a.db.prepare(`UPDATE store_meta SET value = ? WHERE key = 'upgraded_by'`).run(JSON.stringify([{ engine: "9.9.9", from: SCHEMA_VERSION, to: SCHEMA_VERSION + 1, at: T(1) }]));
    await pragmaWrite(a.db, `user_version = ${SCHEMA_VERSION + 1}`);
    const b = await newStore("b");
    await closeDatabase(b.db);
    open.splice(open.indexOf(b.db), 1);
    const before = fileHash(path.join(b.dir, "memory.db"));
    const o = io();
    const code = await runMerge({ from: a.dir, dataDir: b.dir, dryRun: false, json: false, io: o.io, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp"), cwd: root });
    expect(code).toBe(1);
    expect(o.err.join("")).toContain(`newer than this Facthouse (format ${SCHEMA_VERSION}); it was upgraded by Facthouse 9.9.9`);
    expect(fileHash(path.join(b.dir, "memory.db"))).toBe(before);
  });

  it("carries lines skipped by choice with their lines, and a re-run writes nothing", async () => {
    const a = await newStore("a");
    await session(a.db, "conv-alex");
    await lineRow(a.db, "l1", "conv-alex", 1);
    await lineRow(a.db, "l2", "conv-alex", 2);
    await a.db
      .prepare(`INSERT INTO extract_skips (event_id, before, chosen_at, origin) VALUES ('l1', ?, ?, 'init')`)
      .run(T(5), T(6));
    const b = await newStore("b");
    await closeDatabase(b.db);
    open.splice(open.indexOf(b.db), 1);
    const base = { from: a.dir, dataDir: b.dir, dryRun: false, json: false, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp"), cwd: root };
    expect(await runMerge({ ...base, io: io().io })).toBe(0);
    const check = openDatabase(path.join(b.dir, "memory.db"));
    open.push(check);
    expect(await check.prepare(`SELECT event_id, origin FROM extract_skips`).all()).toEqual([{ event_id: "l1", origin: "init" }]);
    // The skipped line is not waiting here either.
    expect((await listUnexaminedEventRows(check)).length).toBe(1);
    await closeDatabase(check);
    open.splice(open.indexOf(check), 1);
    const before = fileHash(path.join(b.dir, "memory.db"));
    const o = io();
    expect(await runMerge({ ...base, io: o.io })).toBe(0);
    expect(o.out.join("")).toContain(MERGE_PROMPTS.nothingNew(a.dir));
    expect(fileHash(path.join(b.dir, "memory.db"))).toBe(before);
  });

  it("says when there is nothing new to merge", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    await closeDatabase(b.db);
    open.splice(open.indexOf(b.db), 1);
    const base = { from: a.dir, dataDir: b.dir, dryRun: false, json: false, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp"), cwd: root };
    expect(await runMerge({ ...base, io: io().io })).toBe(0);
    const o = io();
    expect(await runMerge({ ...base, io: o.io })).toBe(0);
    expect(o.out.join("")).toContain(MERGE_PROMPTS.nothingNew(a.dir));
  });
});

describe("entities and domains", () => {
  it("maps self onto self and an entity spelt differently onto the one already here", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    await entity(b.db, "eb-self", "user", "person", 1);
    await entity(b.db, "eb-acme", "ACME", "organisation");
    const s = await merge(a.dir, b.db);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM entities`)).toBe(2);
    expect(s.entities.created).toBe(0);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM fact_entities WHERE fact_id = 'f1' AND entity_id = 'eb-acme'`)).toBe(1);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM entity_edges WHERE from_entity = 'eb-self' AND to_entity = 'eb-acme'`)).toBe(1);
  });

  it("renames domains through the map, and suggests punctuation twins with the existing fold", async () => {
    const a = await newStore("a");
    await fact(a.db, { id: "p1", content: "Acme margins are thin", domain: "garden-plans" });
    await fact(a.db, { id: "p2", content: "Acme pays a dividend", domain: "garden_plans" });
    await fact(a.db, { id: "p3", content: "Acme is in Leeds", domain: "garden_plans" });
    const b = await newStore("b");
    const work = mkdtempSync(path.join(root, "w-"));
    await attachSource(b.db, await prepareSourceCopy(a.dir, work));
    const suggested = await suggestDomainMap(b.db);
    await detachSource(b.db);
    expect(suggested).toEqual([{ from: "garden-plans", to: "garden_plans", facts: 1 }]);
    await merge(a.dir, b.db, { domainMap: parseDomainMap("garden-plans=garden_plans\n") });
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM facts WHERE domain = 'garden_plans'`)).toBe(3);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM domains WHERE name = 'garden-plans'`)).toBe(0);
  });

  it("copies vectors only for the target's model and dimension", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    const s = await merge(a.dir, b.db, { embedding: { model: "other", dimensions: 3 } });
    expect(s.embeddings.copied).toBe(0);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM fact_embeddings`)).toBe(0);
  });
});

describe("re-copying the same transcripts after a merge", () => {
  it("adds nothing: the copy progress travelled", async () => {
    const home = path.join(root, "home");
    const group = path.join(home, "projects", encodeProjectDir("C:\\dev\\app"));
    mkdirSync(group, { recursive: true });
    const conv = "11111111-2222-4333-8444-555555555555";
    writeFileSync(
      path.join(group, `${conv}.jsonl`),
      [1, 2, 3]
        .map((n) =>
          JSON.stringify({
            type: "user",
            entrypoint: "cli",
            sessionId: conv,
            uuid: `11111111-0000-4000-8000-${String(n).padStart(12, "0")}`,
            timestamp: `2026-12-01T10:0${n}:00.000Z`,
            message: { role: "user", content: `Alex said ${n}` },
          }),
        )
        .map((l) => l + "\n")
        .join(""),
    );
    const a = await newStore("a");
    const first = await importDirectory(a.db, { kind: "claude-code", home });
    expect(first.events_inserted).toBe(3);
    const b = await newStore("b");
    await merge(a.dir, b.db);
    const again = await importDirectory(b.db, { kind: "claude-code", home });
    expect(again.events_inserted).toBe(0);
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM session_events`)).toBe(3);
  });
});

function config(over: Partial<ServerConfig> = {}): ServerConfig {
  return {
    ...(DEFAULT_CONFIG as ServerConfig),
    storage: { provider: "sqlite" },
    temporal: { mode: "simple", bitemporal_since: null },
    ...over,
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

describe("runMerge: refusals, dry run, the lease, an old source", () => {
  it("refuses the same store, a running server, shared history, too little disk and a full budget", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    const base = { from: a.dir, dataDir: b.dir, dryRun: false, json: false, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp"), cwd: root };

    let o = io();
    expect(await runMerge({ ...base, from: b.dir, io: o.io })).toBe(1);
    expect(o.err.join("")).toContain("same store");

    o = io();
    expect(await runMerge({ ...base, io: o.io, isListening: async () => true })).toBe(1);
    expect(o.err.join("")).toBe(MERGE_PROMPTS.listening(b.dir) + "\n");

    o = io();
    expect(await runMerge({ ...base, io: o.io, freeBytes: () => 10 })).toBe(1);
    expect(o.err.join("")).toContain("Not enough disk space");

    // A source large enough that the result passes a 1 MB budget.
    await lineRow(a.db, "la-big", "conv-a", 7, "Acme ".repeat(300_000));
    o = io();
    expect(await runMerge({ ...base, io: o.io, config: config({ retention: { ...(DEFAULT_CONFIG as ServerConfig).retention, disk_budget: "1MB" } } as Partial<ServerConfig>) })).toBe(1);
    expect(o.err.join("")).toContain("disk budget");
    expect(o.err.join("")).toContain(`facthouse prune --data ${b.dir.replace(/\\/g, "/")}`);

    // The target holds a line of conv-a the source lacks: shared history.
    await session(b.db, "conv-a");
    await lineRow(b.db, "lb-own", "conv-a", 1);
    o = io();
    expect(await runMerge({ ...base, io: o.io })).toBe(1);
    expect(o.err.join("")).toContain("cannot be merged line by line");
    expect(o.err.join("")).toContain("1 conversation has lines in both stores, and they differ");
    expect(await count(b.db, `SELECT COUNT(*) AS n FROM facts`)).toBe(0);
  });

  it("a dry run leaves the target byte-identical and writes a suggested domain map", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    await fact(a.db, { id: "p1", content: "Acme margins are thin", domain: "garden-plans" });
    await fact(a.db, { id: "p2", content: "Acme pays a dividend", domain: "garden_plans" });
    const b = await newStore("b");
    await closeDatabase(b.db);
    open.splice(open.indexOf(b.db), 1);
    const before = fileHash(path.join(b.dir, "memory.db"));
    const o = io();
    const code = await runMerge({ from: a.dir, dataDir: b.dir, dryRun: true, json: false, io: o.io, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp"), cwd: root });
    expect(code).toBe(0);
    expect(fileHash(path.join(b.dir, "memory.db"))).toBe(before);
    expect(o.out.join("")).toContain("nothing was changed");
    const map = readFileSync(path.join(root, "facthouse-domain-map.txt"), "utf8");
    expect(map).toContain("garden-plans=garden_plans");
  });

  it("keeps the lease across chunks, and stops if it ever loses it", async () => {
    const a = await newStore("a");
    await seedSource(a.db);
    const b = await newStore("b");
    await closeDatabase(b.db);
    open.splice(open.indexOf(b.db), 1);
    const competitor = openDatabase(path.join(b.dir, "memory.db"));
    open.push(competitor);
    const base = { from: a.dir, dataDir: b.dir, dryRun: false, json: false, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp"), cwd: root, chunkMs: 0 };

    // Between every chunk the lease is fresh and held: a competitor is refused.
    const tries: boolean[] = [];
    const fresh: boolean[] = [];
    expect(
      await runMerge({
        ...base,
        io: io().io,
        afterChunk: async () => {
          const row = (await competitor.prepare(`SELECT heartbeat_at AS h FROM consolidation_lock WHERE id = 1`).get()) as { h: string };
          fresh.push(Date.now() - Date.parse(row.h) < 5_000);
          tries.push(await acquireLock(competitor, "competitor"));
        },
      }),
    ).toBe(0);
    expect(tries.length).toBeGreaterThan(10);
    expect(tries.every((t) => t === false)).toBe(true);
    expect(fresh.every(Boolean)).toBe(true);

    // If the lease is ever taken (as after minutes without a refresh), the merge stops.
    const c = await newStore("c");
    await closeDatabase(c.db);
    open.splice(open.indexOf(c.db), 1);
    const thief = openDatabase(path.join(c.dir, "memory.db"));
    open.push(thief);
    await expect(
      runMerge({
        ...base,
        dataDir: c.dir,
        io: io().io,
        afterChunk: async (n) => {
          if (n !== 3) return;
          await thief.prepare(`UPDATE consolidation_lock SET heartbeat_at = '2000-01-01T00:00:00.000Z'`).run();
          expect(await acquireLock(thief, "thief")).toBe(true);
        },
      }),
    ).rejects.toThrow("Lost the consolidation lock");
  });

  it("merges an old (format 24) source without changing its file", async () => {
    const dir = path.join(root, "old");
    mkdirSync(dir, { recursive: true });
    const old = openDatabase(path.join(dir, "memory.db"));
    for (const step of MIGRATIONS) {
      if (step.to > 24) break;
      if (step.foreignKeysOff) await pragmaWrite(old, "foreign_keys = OFF");
      await old.transaction(async () => {
        await step.apply(old, 0);
        await pragmaWrite(old, `user_version = ${step.to}`);
      });
      if (step.foreignKeysOff) await pragmaWrite(old, "foreign_keys = ON");
    }
    await session(old, "conv-o");
    await lineRow(old, "lo1", "conv-o", 1, "Alex works at Acme");
    await old
      .prepare(
        `INSERT INTO facts (id, content, domain, confidence, importance, source_type, status, is_latest, created_at, session_id, access_count, source_quality)
         VALUES ('of1', 'Alex works at Acme', 'work', 0.7, 0.5, 'conversation', 'active', 1, ?, 'conv-o', 0, 'explicit')`,
      )
      .run(T(2));
    await closeDatabase(old);
    const before = fileHash(path.join(dir, "memory.db"));
    const b = await newStore("b");
    await closeDatabase(b.db);
    open.splice(open.indexOf(b.db), 1);
    const o = io();
    const code = await runMerge({ from: dir, dataDir: b.dir, dryRun: false, json: false, io: o.io, config: config(), openTarget, isListening: async () => false, tmpRoot: path.join(root, "tmp"), cwd: root });
    expect(o.err.join("")).toBe("");
    expect(code).toBe(0);
    expect(fileHash(path.join(dir, "memory.db"))).toBe(before);
    const check = openDatabase(path.join(b.dir, "memory.db"));
    open.push(check);
    expect(await count(check, `SELECT COUNT(*) AS n FROM facts WHERE id = 'of1' AND source_quality = 'explicit'`)).toBe(1);
    expect(o.out.join("")).toContain("Backup");
  });
});
