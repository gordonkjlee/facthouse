/**
 * Extract health: the failing streak in store_meta and what reads it.
 * Synthetic data only.
 */
import { formatDay } from "../../src/when.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDatabase, closeDatabase, type Db } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import {
  CLI_FALLBACK_SENTENCE,
  LINES_KEPT_SENTENCE,
  chunksFailedDetail,
  EXTRACT_FAILING_RUNS,
  META_EXTRACT_HEALTH,
  extractFailing,
  extractFailingBriefingLine,
  healthDate,
  noteExtractRun,
  providerLabel,
  readExtractHealth,
} from "../../src/db/extract-health.js";
import { getStats } from "../../src/db/stats.js";
import { formatStats } from "../../src/cli/query.js";
import { buildBriefing } from "../../src/tools/resources.js";

let db: Db;
beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
});
afterEach(async () => {
  await closeDatabase(db);
});

const stop = {
  kind: "context-too-small",
  detail: "qwen-test:7b has a 4,096-token context window; extract needs at least 8,192.",
  switchedTo: null,
} as const;
const day = (d: number) => new Date(Date.UTC(2026, 11, d, 9));
/** Dates are printed in local time with fixed month names (`1 Dec 2026`). */
const D1 = formatDay(day(1).getTime());

describe("noteExtractRun", () => {
  it("reports failing only from the second failed run in a row", async () => {
    expect(EXTRACT_FAILING_RUNS).toBe(2);
    await noteExtractRun(db, { calls: 3, cleanCalls: 0, providerStop: stop }, day(1));
    expect((await readExtractHealth(db))?.runs).toBe(1);
    expect(await extractFailing(db)).toBeNull();

    await noteExtractRun(db, { calls: 1, cleanCalls: 0, providerStop: stop }, day(2));
    const h = await extractFailing(db);
    expect(h).not.toBeNull();
    expect(h!.runs).toBe(2);
    // The streak keeps its start; the latest run names the cause.
    expect(healthDate(h!.since)).toBe(D1);
    expect(D1).toMatch(/^\d{1,2} Dec 2026$/);
    expect(h!.kind).toBe("context-too-small");
    expect(h!.detail).toBe(stop.detail);
  });

  it("clears on one clean run, and a run that made no call leaves it alone", async () => {
    await noteExtractRun(db, { calls: 2, cleanCalls: 0 }, day(1));
    await noteExtractRun(db, { calls: 2, cleanCalls: 0 }, day(2));
    // Nothing to extract: no call, no stop.
    await noteExtractRun(db, { calls: 0, cleanCalls: 0 }, day(3));
    expect((await extractFailing(db))?.runs).toBe(2);
    expect((await extractFailing(db))?.kind).toBe("chunks");
    expect((await extractFailing(db))?.detail).toBe(chunksFailedDetail());

    await noteExtractRun(db, { calls: 4, cleanCalls: 1 }, day(4));
    expect(await readExtractHealth(db)).toBeNull();
    const row = await db.prepare(`SELECT value FROM store_meta WHERE key = ?`).get(META_EXTRACT_HEALTH);
    expect(row).toBeUndefined();
  });

  it("counts a provider stop even when a fallback read the rest cleanly", async () => {
    const fallback = { ...stop, kind: "unreachable", switchedTo: "cli" as const };
    await noteExtractRun(db, { calls: 5, cleanCalls: 4, providerStop: fallback }, day(1));
    await noteExtractRun(db, { calls: 5, cleanCalls: 4, providerStop: fallback }, day(2));
    const h = await extractFailing(db);
    expect(h?.switched_to).toBe("cli");
    expect(extractFailingBriefingLine(h!)).toContain(CLI_FALLBACK_SENTENCE);
    expect(extractFailingBriefingLine(h!)).not.toContain(LINES_KEPT_SENTENCE);
  });

  it("names the provider when every chunk failed, and never stores an empty reason", async () => {
    await noteExtractRun(db, { calls: 2, cleanCalls: 0, provider: "cli" }, day(1));
    expect((await readExtractHealth(db))?.detail).toContain("the CLI extract provider");
    expect(providerLabel("http")).toBe("HTTP");
    expect(providerLabel("some-new-kind")).toBe("some-new-kind");
    await db
      .prepare(`UPDATE store_meta SET value = ? WHERE key = ?`)
      .run(JSON.stringify({ since: day(1).toISOString(), runs: 2, detail: "  " }), META_EXTRACT_HEALTH);
    expect((await readExtractHealth(db))?.detail).toBe(chunksFailedDetail());
  });

  it("leaves the streak alone when the provider answered the check", async () => {
    await noteExtractRun(db, { calls: 1, cleanCalls: 0 }, day(1));
    await noteExtractRun(db, { calls: 1, cleanCalls: 0, providerAnswered: true }, day(2));
    expect((await readExtractHealth(db))?.runs).toBe(1);
  });

  it("leaves the streak alone when a run only re-read parked chunks and they failed again", async () => {
    await noteExtractRun(db, { calls: 1, cleanCalls: 0 }, day(1));
    await noteExtractRun(db, { calls: 2, cleanCalls: 0, onlyReReads: true }, day(2));
    await noteExtractRun(db, { calls: 2, cleanCalls: 0, onlyReReads: true }, day(3));
    expect((await readExtractHealth(db))?.runs).toBe(1);
    // A provider stop still counts, re-reads or not.
    await noteExtractRun(db, { calls: 1, cleanCalls: 0, onlyReReads: true, providerStop: stop }, day(4));
    expect((await readExtractHealth(db))?.runs).toBe(2);
  });

  it("counts a stop found before any call", async () => {
    await noteExtractRun(db, { calls: 0, cleanCalls: 0, providerStop: stop }, day(1));
    expect((await readExtractHealth(db))?.runs).toBe(1);
  });

  it("reads a hand-edited or missing entry as no streak", async () => {
    await db.prepare(`INSERT INTO store_meta (key, value) VALUES (?, ?)`).run(META_EXTRACT_HEALTH, "{not json");
    expect(await readExtractHealth(db)).toBeNull();
    await db.prepare(`UPDATE store_meta SET value = ? WHERE key = ?`).run('{"runs":"two"}', META_EXTRACT_HEALTH);
    expect(await readExtractHealth(db)).toBeNull();
    // A failed run after garbage starts a fresh streak rather than throwing.
    await noteExtractRun(db, { calls: 1, cleanCalls: 0 }, day(5));
    expect((await readExtractHealth(db))?.runs).toBe(1);
  });
});

describe("where a failing streak shows", () => {
  async function failTwice() {
    await noteExtractRun(db, { calls: 1, cleanCalls: 0, providerStop: stop }, day(1));
    await noteExtractRun(db, { calls: 1, cleanCalls: 0, providerStop: stop }, day(2));
  }

  it("stats and get_stats carry extract.failing only while failing", async () => {
    expect((await getStats(db)).extract.failing).toBeUndefined();
    await failTwice();
    const f = (await getStats(db)).extract.failing;
    expect(f).toMatchObject({ runs: 2, kind: "context-too-small", detail: stop.detail, switched_to: null });
    await noteExtractRun(db, { calls: 1, cleanCalls: 1 }, day(3));
    expect((await getStats(db)).extract.failing).toBeUndefined();
  });

  it("facthouse stats prints one Extract row with the reason", async () => {
    expect(formatStats(await getStats(db), "/tmp/store")).not.toMatch(/failing/);
    await failTwice();
    const text = formatStats(await getStats(db), "/tmp/store");
    expect(text).toMatch(new RegExp(`failing\\s+since ${D1}, 2 runs in a row that tried to extract`));
    expect(text).toContain(stop.detail);
  });

  it("the briefing leads with it, even on a tiny budget", async () => {
    expect(await buildBriefing(db, 0)).not.toMatch(/Extract has failed/);
    await failTwice();
    for (const budget of [0, 50, 4000]) {
      const text = await buildBriefing(db, budget);
      expect(text.startsWith(`Extract has failed in 2 runs in a row that tried to extract (since ${D1})`)).toBe(true);
      expect(text).toContain(LINES_KEPT_SENTENCE);
      expect(text).toContain(stop.detail);
      expect(text).toMatch(/Tell the user/);
    }
  });
});

describe("get_stats description", () => {
  it("names both cases: lines kept, or read by the billed CLI fallback", async () => {
    const { registerReadTools } = await import("../../src/tools/read-tools.js");
    const descriptions = new Map<string, string>();
    const fake = {
      tool: (name: string, description: string) => {
        descriptions.set(name, description);
      },
      registerTool: (name: string, def: { description?: string }) => {
        descriptions.set(name, def.description ?? "");
      },
    };
    registerReadTools(fake as never, db);
    const text = descriptions.get("get_stats") ?? "";
    expect(text).toContain("extract.failing");
    expect(text).toContain(`${EXTRACT_FAILING_RUNS} or more runs in a row`);
    expect(text).toMatch(/kept but not turned into knowledge/);
    expect(text).toMatch(/unless `switched_to` is `cli`.*CLI\s+fallback read the lines.*billed/s);
  });
});
