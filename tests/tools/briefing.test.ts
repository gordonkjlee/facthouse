/**
 * The session-start briefing stays inside one token budget, fills sections
 * in priority order, says what it left out, marks facts to hedge or check,
 * repeats nothing, and gives the same text for the same store.
 *
 * Synthetic fixtures only — Alex / Acme / Robin.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertFact } = await import("../../src/db/facts.js");
const { buildBriefing, buildProfile } = await import("../../src/tools/resources.js");
const {
  composeBriefing,
  resolveBriefingTokens,
  estimateTokens,
  factBullet,
  CHARS_PER_TOKEN,
  DEFAULT_BRIEFING_TOKENS,
} = await import("../../src/tools/briefing.js");
const { getStats } = await import("../../src/db/stats.js");
const { ASSERT_AS_RULE } = await import("../../src/tools/assert-rule.js");
const query = await import("../../src/cli/query.js");
const formatStats = (s: Parameters<typeof query.formatStats>[0]) =>
  query.formatStats(s, "C:/dev/app/.facthouse");
const { defaultServerConfig } = await import("../../src/config.js");

let db: Db;
beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
});
afterEach(async () => {
  await closeDatabase(db);
});

const LONG =
  "the payments team at Acme moved the nightly reconciliation job to run after the ledger close, so the morning reports land by nine and Robin signs them off";

async function fact(content: string, importance: number, confidence = 0.85): Promise<void> {
  await insertFact(db, {
    content,
    domain: "work",
    source_type: "conversation",
    importance,
    confidence,
  });
}

async function summary(text: string, threads: string[], at: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO consolidations (id, session_id, facts_in, facts_integrated, facts_rejected,
         entities_created, entities_linked, supersessions, summary, open_threads,
         last_event_sequence, created_at)
       VALUES (?, NULL, 0, 0, 0, 0, 0, 0, ?, ?, 0, ?)`,
    )
    .run(`c-${at}`, text, JSON.stringify(threads), at);
}

async function bigStore(n = 300): Promise<void> {
  for (let i = 0; i < n; i++) await fact(`Note ${i}: ${LONG}`, (i % 10) / 10);
  await summary("Worked on the Acme reconciliation. ".repeat(60), Array.from({ length: 8 }, (_, i) => `Thread ${i}: ${LONG}`), "2026-11-28T09:00:00.000Z");
}

describe("budget", () => {
  it("stays inside the budget at every size, and always shows a fact", async () => {
    await bigStore();
    for (const tokens of [200, 1200, 16000]) {
      const b = await composeBriefing(db, tokens, async () => "");
      expect(b.text.length, String(tokens)).toBeLessThanOrEqual(tokens * CHARS_PER_TOKEN);
      expect(b.keyShown, String(tokens)).toBeGreaterThan(0);
    }
    const small = await composeBriefing(db, 200, async () => "");
    // The first key fact is shown even when it alone is near the budget.
    expect(small.text).toContain("## Key facts");
    const def = await composeBriefing(db, DEFAULT_BRIEFING_TOKENS, async () => "");
    expect(def.text.length).toBeLessThanOrEqual(DEFAULT_BRIEFING_TOKENS * CHARS_PER_TOKEN);
  });

  it("says how many key facts it left for search", async () => {
    await bigStore();
    const b = await composeBriefing(db, DEFAULT_BRIEFING_TOKENS, async () => "");
    const left = b.keyTotal - b.keyShown;
    expect(left).toBeGreaterThan(0);
    expect(b.text).toContain(`${left} more facts are stored; search for them when a topic comes up.`);
  });

  it("clips long facts and the summary, and dates the summary", async () => {
    await fact(`${LONG} ${LONG} ${LONG}`, 0.9);
    await summary("A long day. ".repeat(200), [], "2026-11-28T09:00:00.000Z");
    const md = await buildBriefing(db);
    const line = md.split("\n").find((l) => l.startsWith("- the payments team"))!;
    expect(line.length).toBeLessThanOrEqual(2 + 280);
    expect(line.endsWith("…")).toBe(true);
    expect(md).toContain("## Last consolidation (2026-11-28)");
    const body = md.split("## Last consolidation (2026-11-28)\n\n")[1]!.split("\n")[0]!;
    expect(body.length).toBeLessThanOrEqual(600);
  });

  it("keeps key facts within their share, starts a section only when it fits, and repeats nothing", async () => {
    await bigStore();
    const md = (await composeBriefing(db, 400, async () => "")).text;
    expect(md).toContain("## Key facts");
    expect(md).not.toContain("## Recent knowledge");
    const roomy = (await composeBriefing(db, 4000, async () => "")).text;
    expect(roomy).toContain("## Open threads");
    expect(roomy).toContain("## Recent knowledge");
    const bullets = roomy.split("\n").filter((l) => l.startsWith("- Note "));
    expect(new Set(bullets).size).toBe(bullets.length);
    // At most three open threads, and it says how many more there are.
    expect(roomy.match(/^- Thread /gm)?.length ?? 0).toBeLessThanOrEqual(3);
    expect(roomy).toMatch(/^- \+5 more open threads$/m);
    // Key facts stop at their share of the budget.
    const keyBlock = roomy.split("## Key facts\n\n")[1]!.split("\n\n## ")[0]!;
    expect(keyBlock.length).toBeLessThanOrEqual(0.6 * 4000 * CHARS_PER_TOKEN);
  });

  it("gives the same text for the same store", async () => {
    await bigStore(80);
    expect(await buildBriefing(db)).toBe(await buildBriefing(db));
  });
});

describe("open threads", () => {
  /** A run whose summary failed: its conflicts are stored with no summary. */
  async function conflictsOnly(threads: string[], at: string, seq = 0): Promise<void> {
    await db
      .prepare(
        `INSERT INTO consolidations (id, session_id, facts_in, facts_integrated, facts_rejected,
           entities_created, entities_linked, supersessions, summary, open_threads,
           last_event_sequence, created_at)
         VALUES (?, NULL, 1, 1, 0, 0, 0, 0, NULL, ?, ?, ?)`,
      )
      .run(`r-${at}`, JSON.stringify(threads), seq, at);
  }
  const threadsOf = (md: string): string[] =>
    (md.split("## Open threads\n\n")[1] ?? "").split("\n\n")[0]!.split("\n").filter((l) => l.startsWith("- "));

  it("shows conflicts from a later run whose summary failed, before the summary's threads", async () => {
    await fact("Alex leads the data team", 0.9);
    await summary("Worked on dashboards.", ["Ask Alex about the Q3 targets"], "2026-12-01T09:00:00.000Z");
    await conflictsOnly(["Conflict: stg_orders moved to SQLMesh"], "2026-12-02T09:00:00.000Z");
    await conflictsOnly(["Conflict: Robin owns the ledger close"], "2026-12-03T09:00:00.000Z");
    expect(threadsOf(await buildBriefing(db))).toEqual([
      "- Conflict: Robin owns the ledger close",
      "- Conflict: stg_orders moved to SQLMesh",
      "- Ask Alex about the Q3 targets",
    ]);
  });

  it("drops conflicts from before the latest summary, and repeats nothing", async () => {
    await fact("Alex leads the data team", 0.9);
    await conflictsOnly(["Conflict: an old one"], "2026-12-01T09:00:00.000Z");
    await summary("Worked on dashboards.", ["Conflict: kept", "Ask Alex"], "2026-12-02T09:00:00.000Z");
    await conflictsOnly(["Conflict: kept"], "2026-12-03T09:00:00.000Z");
    expect(threadsOf(await buildBriefing(db))).toEqual(["- Conflict: kept", "- Ask Alex"]);
  });

  it("shows a run that read further even if it is stamped before the latest summary", async () => {
    // Summaries are written after the lock is released: a later run can be
    // stamped before an older run's summary row while having read further.
    await fact("Alex leads the data team", 0.9);
    await summary("Worked on dashboards.", ["Ask Alex"], "2026-12-02T09:00:00.000Z");
    await conflictsOnly(["Conflict: read further"], "2026-12-01T09:00:00.000Z", 5);
    expect(threadsOf(await buildBriefing(db))).toEqual(["- Conflict: read further", "- Ask Alex"]);
  });

  it("shows conflicts when no summary has ever been written", async () => {
    await fact("Alex leads the data team", 0.9);
    await conflictsOnly(["Conflict: stg_orders moved to SQLMesh"], "2026-12-02T09:00:00.000Z");
    expect(threadsOf(await buildBriefing(db))).toEqual(["- Conflict: stg_orders moved to SQLMesh"]);
  });
});

describe("how to use each fact", () => {
  it("marks facts to hedge or check, explains the marks once, and leaves firm facts bare", async () => {
    await fact("The user is allergic to shellfish", 0.95, 0.85);
    await fact("Acme's data team uses dbt", 0.7, 0.7);
    await fact("The user might be vegetarian", 0.6, 0.4);
    const md = await buildBriefing(db);
    expect(md).toContain("- The user is allergic to shellfish\n");
    expect(md).toMatch(/- Acme's data team uses dbt \(hedge; id [0-9a-f-]{36}\)/);
    expect(md).toMatch(/- The user might be vegetarian \(ask; id [0-9a-f-]{36}\)/);
    // One legend, and it is the same rule search uses.
    expect(md.match(/marked \(hedge\) or \(ask\)/g)).toHaveLength(1);
    expect(md).toContain(ASSERT_AS_RULE);
    expect(factBullet({ id: "f1", content: "x", confidence: 0.9 })).toBe("- x");
  });

  it("adds no legend when every fact is firm", async () => {
    await fact("The user is allergic to shellfish", 0.95, 0.85);
    expect(await buildBriefing(db)).not.toContain("marked (hedge) or (ask)");
  });
});

describe("clipping", () => {
  it("never splits a character outside the basic plane", async () => {
    const emoji = "🙂".repeat(400);
    await fact(emoji, 0.9);
    const md = await buildBriefing(db);
    const line = md.split("\n").find((l) => l.startsWith("- 🙂"))!;
    expect(line.endsWith("…")).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(line)).toBe(false);
  });
});

describe("legend", () => {
  it("is left out when a marked fact exists but is not shown", async () => {
    for (let i = 0; i < 200; i++) {
      await fact(`Firm note ${i}: the Acme ledger closes at six and Robin signs it`, 0.9, 0.9);
    }
    await fact("The user might be vegetarian", 0.01, 0.4);
    const md = (await composeBriefing(db, 200, async () => "")).text;
    expect(md).not.toContain("vegetarian");
    expect(md).not.toContain("marked (hedge) or (ask)");
  });
});

describe("legend when the marked fact is the one that did not fit", () => {
  it("leaves the legend out", async () => {
    // The marked fact is next by importance after four firm ones, too long
    // to fit, and the oldest, so it is not recent knowledge either.
    await fact(
      "The user might be vegetarian " + "and avoids most meat at Acme dinners with Robin ".repeat(6),
      0.85,
      0.4,
    );
    for (let i = 0; i < 4; i++) {
      await fact(`Firm note ${i}: the Acme ledger closes at six`, 0.9, 0.9);
    }
    const md = (await composeBriefing(db, 200, async () => "")).text;
    expect(md).toContain("Firm note 0");
    expect(md).not.toContain("vegetarian");
    expect(md).not.toContain("marked (hedge) or (ask)");
  });
});

describe("off and settings", () => {
  it("is off at 0: a plain note, no facts", async () => {
    await fact("The user is allergic to shellfish", 0.95);
    const md = await buildBriefing(db, 0);
    expect(md).toContain("The briefing is off for this store");
    expect(md).not.toContain("shellfish");
    expect(await buildProfile(db, 0)).not.toContain("shellfish");
  });

  it("accepts 0 or 200 to 16,000, and falls back to the default otherwise", () => {
    expect(resolveBriefingTokens(undefined)).toBe(DEFAULT_BRIEFING_TOKENS);
    expect(resolveBriefingTokens(0)).toBe(0);
    expect(resolveBriefingTokens(200)).toBe(200);
    expect(resolveBriefingTokens(16000)).toBe(16000);
    // Out of range is clamped to the nearest end, so a store asking for less
    // never gets more than it asked for by more than the floor.
    expect(resolveBriefingTokens(100)).toBe(200);
    expect(resolveBriefingTokens(16001)).toBe(16000);
    expect(resolveBriefingTokens(1500.4)).toBe(1500);
    expect(resolveBriefingTokens("800")).toBe(800);
    for (const bad of [-1, "lots", Number.NaN, "", "  "]) {
      expect(resolveBriefingTokens(bad)).toBe(DEFAULT_BRIEFING_TOKENS);
    }
  });

  it("ships the default in config, one value", () => {
    expect(defaultServerConfig().briefing.max_tokens).toBe(DEFAULT_BRIEFING_TOKENS);
  });

  it("caps the profile at twice the budget, never the whole store", async () => {
    await bigStore();
    const md = await buildProfile(db);
    expect(md.length).toBeLessThanOrEqual(2 * DEFAULT_BRIEFING_TOKENS * CHARS_PER_TOKEN);
    expect(md).toMatch(/more facts are stored/);
  });

  it("reports the briefing's size against the budget in stats", async () => {
    await bigStore(80);
    const stats = await getStats(db, null, 800);
    expect(stats.briefing!.max_tokens).toBe(800);
    expect(stats.briefing!.tokens_estimate).toBeGreaterThan(0);
    expect(stats.briefing!.tokens_estimate).toBeLessThanOrEqual(800);
    expect(stats.briefing!.facts_total).toBe(80);
    expect(formatStats(stats)).toMatch(/Briefing        ~\d+ of 800 tokens \(\d+ of 80 facts\)/);
    const off = await getStats(db, null, 0);
    expect(formatStats(off)).toContain("Briefing        off");
    expect(estimateTokens("abcd")).toBe(1);
  });
});

describe("README", () => {
  it("does not promise that a resource loads by itself", async () => {
    const { readFileSync } = await import("node:fs");
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf-8");
    expect(readme).not.toMatch(/loads automatically from the `memory:\/\/profile`/);
    expect(readme).not.toMatch(/`memory:\/\/profile` \(automatic\)/);
    expect(readme).toContain("briefing.max_tokens");
  });
});
