/**
 * Integrate is safe to repeat. A run that died after claiming does not strand
 * its session facts, a run that lost the lock writes nothing to K, and a
 * supersede never forks a chain whose target another run already replaced.
 *
 * Synthetic fixtures only — Alex / Acme. Runs on SQLite and PGlite.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession } = await import("../../src/db/sessions.js");
const {
  claimForConsolidation,
  getUnconsolidatedFacts,
  insertSessionFact,
} = await import("../../src/db/session-facts.js");
const { insertFact, supersedeFact, FactNotActiveError } = await import("../../src/db/facts.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { LOCK_LOST_REASON } = await import("../../src/db/consolidation-lock.js");
const { formatConsolidate } = await import("../../src/cli/query.js");
const { mcpConsolidatePayload } = await import("../../src/tools/fact-manager.js");
const { pruneEvents } = await import("../../src/db/prune.js");
const { openPgliteDatabase } = await import("../helpers/pglite-store.js");

const steps = { copy: false, extract: false, integrate: true } as const;
const heuristic = () => createHeuristicProvider(PERSONAL_VOCABULARY);

async function factContents(db: Db): Promise<string[]> {
  const rows = (await db
    .prepare(`SELECT content FROM facts ORDER BY content`)
    .all()) as Array<{ content: string }>;
  return rows.map((r) => r.content);
}

async function capture(db: Db, content: string): Promise<void> {
  const session = await createSession(db, { source_tool: "test", project: null });
  await insertSessionFact(db, { session_id: session.id, content });
}

function suite(name: string, open: () => Promise<Db>) {
  describe(name, () => {
    let db: Db;
    beforeEach(async () => {
      db = await open();
    }, 60_000);
    afterEach(async () => {
      if (db) await closeDatabase(db);
    });

    it("releases claims from a run that never committed, and integrates them once", async () => {
      await capture(db, "The user is allergic to shellfish");
      // A run claimed and then died: no consolidations row was ever written.
      expect(await claimForConsolidation(db, "dead-run", null)).toBe(1);
      expect(await getUnconsolidatedFacts(db)).toHaveLength(0);

      const result = await consolidate(db, heuristic(), undefined, null, steps);
      expect(result.skipped).toBe(false);
      expect(result.recoveredClaims).toBe(1);
      expect(result.factsIntegrated).toBe(1);
      expect(await factContents(db)).toEqual(["The user is allergic to shellfish"]);
      expect(formatConsolidate(result)).toContain(
        "Recovered          1 fact(s) from an interrupted run",
      );
      expect(mcpConsolidatePayload(result).facts_recovered).toBe(1);

      const again = await consolidate(db, heuristic(), undefined, null, steps);
      expect(again.recoveredClaims).toBeUndefined();
      expect(await factContents(db)).toHaveLength(1);
    });

    it("keeps every run row that claimed facts through a prune", async () => {
      await capture(db, "The user works at Acme");
      const first = await consolidate(db, heuristic(), undefined, null, steps);
      expect(first.factsIntegrated).toBe(1);
      await pruneEvents(db, 0);
      // A missing row would make the next run re-integrate these facts.
      const orphaned = (await db
        .prepare(
          `SELECT COUNT(*) AS n FROM session_facts sf WHERE sf.consolidation_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM consolidations c WHERE c.id = sf.consolidation_id)`,
        )
        .get()) as { n: number | string };
      expect(Number(orphaned.n)).toBe(0);
      const again = await consolidate(db, heuristic(), undefined, null, steps);
      expect(again.recoveredClaims).toBeUndefined();
      expect(await factContents(db)).toHaveLength(1);
    });

    it("never releases the claims of a run that committed", async () => {
      await capture(db, "The user works at Acme");
      const first = await consolidate(db, heuristic(), undefined, null, steps);
      expect(first.factsIntegrated).toBe(1);
      await capture(db, "The user lives in Leeds");
      const second = await consolidate(db, heuristic(), undefined, null, steps);
      expect(second.recoveredClaims).toBeUndefined();
      expect(second.factsIn).toBe(1);
      expect(await factContents(db)).toEqual([
        "The user lives in Leeds",
        "The user works at Acme",
      ]);
      expect(mcpConsolidatePayload(second).facts_recovered).toBe(0);
      expect(formatConsolidate(second)).not.toContain("Recovered");
    });

    it("writes nothing when the lock is lost before commit, then integrates once", async () => {
      await capture(db, "The user prefers tea");
      // A crashed run's claim: recovered by this run, then pending again.
      expect(await claimForConsolidation(db, "dead-run", null)).toBe(1);
      const base = heuristic();
      const provider = {
        ...base,
        reconcile: async (...args: Parameters<typeof base.reconcile>) => {
          // Another run steals the stale lease while this one is deciding.
          await db
            .prepare(`UPDATE consolidation_lock SET holder = ? WHERE id = 1`)
            .run("other-run");
          return base.reconcile(...args);
        },
      };
      const lost = await consolidate(db, provider, undefined, null, steps);
      expect(lost.skipped).toBe(true);
      expect(lost.skipReason).toBe(LOCK_LOST_REASON);
      // Skipped: nothing was integrated, so nothing is reported recovered.
      expect(lost.recoveredClaims).toBeUndefined();
      expect(mcpConsolidatePayload(lost).facts_recovered).toBe(0);
      expect(await factContents(db)).toEqual([]);
      const runs = (await db
        .prepare(`SELECT COUNT(*) AS n FROM consolidations`)
        .get()) as { n: number | string };
      expect(Number(runs.n)).toBe(0);
      expect(await getUnconsolidatedFacts(db)).toHaveLength(1);

      await db.prepare(`DELETE FROM consolidation_lock`).run();
      const next = await consolidate(db, heuristic(), undefined, null, steps);
      expect(next.factsIntegrated).toBe(1);
      expect(await factContents(db)).toEqual(["The user prefers tea"]);
    });

    it("writes nothing when its claims were taken by another run", async () => {
      await capture(db, "The user drives a blue car");
      const base = heuristic();
      const provider = {
        ...base,
        reconcile: async (...args: Parameters<typeof base.reconcile>) => {
          // A recovering run released and re-claimed these facts.
          await db
            .prepare(`UPDATE session_facts SET consolidation_id = ?`)
            .run("other-run");
          return base.reconcile(...args);
        },
      };
      const lost = await consolidate(db, provider, undefined, null, steps);
      expect(lost.skipped).toBe(true);
      expect(lost.skipReason).toBe(LOCK_LOST_REASON);
      expect(await factContents(db)).toEqual([]);
      // Its claims belong to the other run; this run must not release them.
      const row = (await db
        .prepare(`SELECT consolidation_id FROM session_facts`)
        .get()) as { consolidation_id: string };
      expect(row.consolidation_id).toBe("other-run");
    });

    it("keeps a candidate independent when its supersede target was already replaced", async () => {
      const old = await insertFact(db, {
        content: "The user lives in York",
        domain: "profile",
        source_type: "conversation",
      });
      await capture(db, "The user moved to Bath");
      const base = heuristic();
      let replacedBy = "";
      const provider = {
        ...base,
        detectSupersession: async (
          ...args: Parameters<typeof base.detectSupersession>
        ) => {
          // Between this run's read and its write, another change replaced it.
          const other = await supersedeFact(db, old.id, {
            content: "The user lives in Leeds",
            domain: "profile",
            source_type: "conversation",
          });
          replacedBy = other.id;
          void args;
          return {
            existingFactId: old.id,
            reason: "moved",
            basis: "update" as const,
            source_quality: "heuristic" as const,
          };
        },
      };
      const result = await consolidate(db, provider, undefined, null, steps);
      expect(result.skipped).toBe(false);
      expect(result.supersessions).toBe(0);
      expect(result.relations.some((r) => r.kind === "supersedes")).toBe(false);
      // The provider never compared Bath with Leeds: an open conflict, not a note.
      expect(result.openThreads.join("\n")).not.toMatch(/conflict/i);
      const clash = result.relations.filter((r) => r.kind === "kept_alongside");
      expect(clash).toHaveLength(1);
      expect(clash[0]!.related_fact_id).toBe(replacedBy);
      expect(clash[0]!.reason).toContain("it had already been replaced when this run wrote");

      const oldRow = (await db
        .prepare(`SELECT status, superseded_by FROM facts WHERE id = ?`)
        .get(old.id)) as { status: string; superseded_by: string };
      expect(oldRow).toEqual({ status: "superseded", superseded_by: replacedBy });
      const bath = (await db
        .prepare(`SELECT status FROM facts WHERE content = ?`)
        .get("The user moved to Bath")) as { status: string };
      expect(bath.status).toBe("active");
    });

    it("refuses to supersede a fact that is no longer active", async () => {
      const old = await insertFact(db, {
        content: "The user's team is Ops",
        domain: "work",
        source_type: "conversation",
      });
      const next = await supersedeFact(db, old.id, {
        content: "The user's team is Data",
        domain: "work",
        source_type: "conversation",
      });
      await expect(
        supersedeFact(db, old.id, {
          content: "The user's team is Finance",
          domain: "work",
          source_type: "conversation",
        }),
      ).rejects.toBeInstanceOf(FactNotActiveError);
      const row = (await db
        .prepare(`SELECT superseded_by FROM facts WHERE id = ?`)
        .get(old.id)) as { superseded_by: string };
      expect(row.superseded_by).toBe(next.id);
      await expect(
        supersedeFact(db, "nonexistent-id", {
          content: "x",
          domain: "work",
          source_type: "conversation",
        }),
      ).rejects.toThrow("Cannot supersede fact 'nonexistent-id': not found");
    });
  });
}

suite("idempotent integrate (SQLite)", async () => {
  const db = openDatabase(":memory:");
  await applySchema(db);
  return db;
});

suite("idempotent integrate (PGlite)", () => openPgliteDatabase());
