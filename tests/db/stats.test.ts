/**
 * getStats — the shared source of truth behind the `get_stats` tool and the
 * `facthouse stats` CLI. Its "currently true" filter is the part that matters:
 * facts are immutable and never deleted, so total and current legitimately
 * diverge, and a filter that drifts would quietly misreport the store.
 */

import { DEFAULT_READ_SCOPE } from "../../src/intelligence/read-scope.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertFact } = await import("../../src/db/facts.js");
const { createSource } = await import("../../src/db/sources.js");
const { ensureDomain } = await import("../../src/db/domains.js");
const { getStats } = await import("../../src/db/stats.js");
const { insertEmbeddings } = await import("../../src/db/embeddings.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");

let db: Db;
let sourceId: string;

beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
  sourceId = (await createSource(db, {
    type: "test",
    tool_id: null,
    raw_content: "x",
    metadata: {},
  })).id;
});

afterEach(async () => {
  await closeDatabase(db);
});

async function fact(content: string, domain = "preferences") {
  await ensureDomain(db, domain);
  return await insertFact(db, {
    content,
    domain,
    subdomain: null,
    confidence: 0.9,
    importance: 0.5,
    source_type: "conversation",
    source_tool: null,
    source_id: sourceId,
    session_id: null,
    capture_context: null,
    source_quality: "explicit",
  });
}

describe("getStats", () => {
  it("reports zeros on an empty store rather than throwing", async () => {
    const s = await getStats(db);
    expect(s.facts).toEqual({ active_latest: 0, total: 0 });
    expect(s.entities).toBe(0);
    expect(s.consolidations).toBe(0);
    expect(s.domain_distribution).toEqual([]);
    expect(s.events.reclaimable).toEqual({ events: 0, bytes: 0 });
    expect(s.extract).toEqual({ watermark: 0, unextracted_events: 0, read: DEFAULT_READ_SCOPE });
    expect(s.intelligence.recent).toEqual([]);
    expect(s.intelligence.all_time.calls).toBe(0);
  });

  it("reports the engine version and the store format", async () => {
    const { SCHEMA_VERSION } = await import("../../src/db/schema-version.js");
    const { packageVersion } = await import("../../src/package-version.js");
    const s = await getStats(db);
    expect(s.engine).toEqual({
      version: packageVersion(),
      store_schema: SCHEMA_VERSION,
      // Every store from format 36 records its write floor (the store guard);
      // 37 (lines skipped by choice) raised it.
      min_write_schema: 37,
    });
    expect(s.engine!.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("reports the write floor the store records", async () => {
    expect((await getStats(db)).engine!.min_write_schema).toBe(37);
    const { formatStats } = await import("../../src/cli/query.js");
    expect(formatStats(await getStats(db), "C:/Users/alex/.facthouse")).toMatch(
      /Engine {10}\d+\.\d+\.\d+.* · store format \d+ · changes need format 37\+ \(older versions can only read\)/,
    );
    // One line carries the floor: no second "Store guard" line.
    expect(formatStats(await getStats(db), "C:/Users/alex/.facthouse")).not.toContain("Store guard");
  });

  it("omits the write floor when the store records none", async () => {
    await db.prepare(`DELETE FROM store_meta WHERE key = 'min_write_schema'`).run();
    const s = await getStats(db);
    expect(s.engine).toBeDefined();
    expect(s.engine!.min_write_schema).toBeUndefined();
    expect("min_write_schema" in s).toBe(false);
    const { formatStats } = await import("../../src/cli/query.js");
    expect(formatStats(s, "C:/Users/alex/.facthouse")).not.toContain("changes need");
  });

  it("counts a captured fact as both current and total", async () => {
    await fact("Prefers dark roast coffee");
    const s = await getStats(db);
    expect(s.facts.active_latest).toBe(1);
    expect(s.facts.total).toBe(1);
  });

  it("keeps a superseded fact in total but drops it from current", async () => {
    const old = await fact("Prefers instant coffee");
    await fact("Prefers dark roast coffee");
    await db.prepare(
      `UPDATE facts SET status = 'superseded', is_latest = 0 WHERE id = ?`,
    ).run(old.id);

    const s = await getStats(db);
    expect(s.facts.active_latest).toBe(1); // history is not "currently true"
    expect(s.facts.total).toBe(2); // but it is never deleted
  });

  it("excludes a fact whose validity window has closed", async () => {
    const expired = await fact("Lives in Springfield");
    await db.prepare(`UPDATE facts SET valid_until = '2000-01-01T00:00:00Z' WHERE id = ?`).run(
      expired.id,
    );

    const s = await getStats(db);
    expect(s.facts.active_latest).toBe(0);
    expect(s.facts.total).toBe(1);
  });

  it("keeps a fact whose validity window is still open", async () => {
    const live = await fact("Lives in Springfield");
    await db.prepare(`UPDATE facts SET valid_until = '2999-01-01T00:00:00Z' WHERE id = ?`).run(
      live.id,
    );
    expect((await getStats(db)).facts.active_latest).toBe(1);
  });

  it("counts only current facts in the domain distribution", async () => {
    const old = await fact("Prefers instant coffee", "preferences");
    await fact("Prefers dark roast coffee", "preferences");
    await fact("Works at Acme", "work");
    await db.prepare(
      `UPDATE facts SET status = 'superseded', is_latest = 0 WHERE id = ?`,
    ).run(old.id);

    const s = await getStats(db);
    // Sorted by name here only to make the assertion order-independent: both
    // buckets are 1, so the query's ORDER BY count DESC is a tie and SQLite may
    // return either first. Ordering is asserted separately, on distinct counts.
    expect([...s.domain_distribution].sort((a, b) => a.domain.localeCompare(b.domain)))
      .toEqual([
        { domain: "preferences", count: 1 }, // the superseded fact must not inflate this
        { domain: "work", count: 1 },
      ]);
  });

  it("orders the domain distribution by count, largest first", async () => {
    await fact("a", "work");
    await fact("b", "work");
    await fact("c", "preferences");

    expect((await getStats(db)).domain_distribution[0]).toEqual({ domain: "work", count: 2 });
  });

  it("reports zero unextracted events on an empty store", async () => {
    const s = await getStats(db);
    expect(s.extract).toEqual({ watermark: 0, unextracted_events: 0, read: DEFAULT_READ_SCOPE });
    expect(s.pending_facts).toBe(0);
  });

  it("counts events above the extract watermark as unextracted", async () => {
    await insertEvent(db, {
      event_type: "message",
      role: "user",
      content: "Bookings are the grain of the orders mart at Acme.",
    });
    await insertEvent(db, {
      event_type: "message",
      role: "user",
      content: "stg_orders is missing booked_at.",
    });
    const s = await getStats(db);
    expect(s.events.count).toBe(2);
    expect(s.extract.watermark).toBe(0);
    expect(s.extract.unextracted_events).toBe(2);
  });

  it("counts unclaimed session_facts as pending I", async () => {
    await insertSessionFact(db, {
      session_id: "sess-1",
      content: "Bookings are the grain of the orders mart at Acme.",
      consolidation_id: null,
    });
    await insertSessionFact(db, {
      session_id: "sess-1",
      content: "Alex prefers oat milk.",
      consolidation_id: "run-already-integrated",
    });
    const s = await getStats(db);
    expect(s.pending_facts).toBe(1);
  });

  it("counts registered domains, not just those holding facts", async () => {
    await ensureDomain(db, "medical");
    await fact("Works at Acme", "work");

    const s = await getStats(db);
    expect(s.domains).toBe(2);
    expect(s.domain_distribution).toEqual([{ domain: "work", count: 1 }]);
  });
});

describe("getStats semantic coverage", () => {
  const vec = (...xs: number[]) => Float32Array.from(xs);

  it("is empty on a store that has never embedded anything", async () => {
    await insertFact(db, { content: "a fact", domain: "general", source_type: "explicit" });
    // Not `[{count: 0}]` — keyword-only is the default, and a zero row would
    // report a configured-and-failing provider on a store with no provider.
    expect((await getStats(db)).embeddings).toEqual([]);
  });

  it("reports each model and dimension separately", async () => {
    // The state a single number hides: search reads one pair, so a store with
    // 3 vectors under the configured model and 3 under an abandoned one has
    // half the coverage a total of 6 would suggest.
    const a = await insertFact(db, { content: "a", domain: "general", source_type: "explicit" });
    const b = await insertFact(db, { content: "b", domain: "general", source_type: "explicit" });
    await insertEmbeddings(db, [{ fact_id: a.id, vector: vec(1, 0) }], "model-a", 2);
    await insertEmbeddings(db, [{ fact_id: b.id, vector: vec(1, 0, 0) }], "model-b", 3);

    expect((await getStats(db)).embeddings).toEqual([
      { model: "model-a", dimensions: 2, count: 1 },
      { model: "model-b", dimensions: 3, count: 1 },
    ]);
  });

  it("counts only currently-true facts, so coverage compares like with like", async () => {
    // An embedding outlives its fact's currency: the row stays when the fact is
    // superseded. Counting it would let coverage exceed the fact count and read
    // as over 100% — the ratio is only meaningful against the same population.
    const live = await insertFact(db, { content: "live", domain: "general", source_type: "explicit" });
    const old = await insertFact(db, { content: "old", domain: "general", source_type: "explicit" });
    await insertEmbeddings(
      db,
      [
        { fact_id: live.id, vector: vec(1, 0) },
        { fact_id: old.id, vector: vec(0, 1) },
      ],
      "m",
      2,
    );
    await db.prepare(`UPDATE facts SET status = 'superseded', is_latest = 0 WHERE id = ?`).run(old.id);

    const stats = await getStats(db);
    expect(stats.facts.active_latest).toBe(1);
    expect(stats.embeddings).toEqual([{ model: "m", dimensions: 2, count: 1 }]);
  });

  it("omits semantic when no intent is passed", async () => {
    await insertFact(db, { content: "a fact", domain: "general", source_type: "explicit" });
    expect((await getStats(db)).semantic).toBeUndefined();
  });

  it("reports stored: 0 with empty embeddings when intent is on and nothing is embedded", async () => {
    await insertFact(db, { content: "a fact", domain: "general", source_type: "explicit" });
    const stats = await getStats(db, {
      provider: "ollama",
      model: "nomic-embed-text",
    });
    expect(stats.embeddings).toEqual([]);
    expect(stats.semantic).toEqual({
      provider: "ollama",
      model: "nomic-embed-text",
      stored: 0,
    });
  });

  it("joins stored as a fact count, not a group count", async () => {
    const a = await insertFact(db, { content: "a", domain: "general", source_type: "explicit" });
    const b = await insertFact(db, { content: "b", domain: "general", source_type: "explicit" });
    await insertEmbeddings(db, [{ fact_id: a.id, vector: vec(1, 0) }], "nomic-embed-text", 2);
    await insertEmbeddings(db, [{ fact_id: b.id, vector: vec(0, 1, 0) }], "other", 3);
    const stats = await getStats(db, {
      provider: "ollama",
      model: "nomic-embed-text",
    });
    expect(stats.semantic?.stored).toBe(1);
    expect(stats.embeddings).toHaveLength(2);
  });

  it("filters stored on dimensions when intent names them", async () => {
    const a = await insertFact(db, { content: "a", domain: "general", source_type: "explicit" });
    await insertEmbeddings(db, [{ fact_id: a.id, vector: vec(1, 0) }], "nomic-embed-text", 2);
    const stats = await getStats(db, {
      provider: "ollama",
      model: "nomic-embed-text",
      dimensions: 256,
    });
    expect(stats.semantic?.stored).toBe(0);
    expect(stats.semantic?.dimensions).toBe(256);
  });
});
