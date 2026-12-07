/**
 * The user's answer when a client checked a fact with them.
 *
 * A check is a label: it records what the user said about a fact, and it is
 * kept even after the fact is retired. The latest answer for a fact is the
 * one that counts: latest by time, then by id, in every query here. `denied` retires the fact (status `rejected`): it is kept
 * for history and never deleted, and current reads stop returning it.
 */

import { randomUUID } from "node:crypto";
import type { Db } from "./connection.js";
import { withTransaction } from "./connection.js";
import { getFact } from "./facts.js";
import {
  HELD_FOR_DENIAL,
  recomputeConfidence,
  recomputeDeniedRepeats,
} from "../intelligence/credence.js";
import type { ContextVerdict, Fact, SupersessionBasis } from "../types/data.js";
import { isReplacementBasis } from "../types/data.js";
import { insertFactRelation } from "./fact-relations.js";


export const CHECK_ANSWERS = ["confirmed", "denied", "unsure"] as const;
export type CheckAnswer = (typeof CHECK_ANSWERS)[number];

export interface FactCheckResult {
  fact: Fact;
  answer: CheckAnswer;
  /** True when this answer retired the fact. */
  retired: boolean;
}

/** Thrown when the fact does not exist or is no longer current. */
export class FactNotCheckableError extends Error {
  constructor(readonly factId: string, readonly why: "not_found" | "not_active") {
    super(
      why === "not_found"
        ? `No fact with id '${factId}'. Nothing was recorded; use fact.id from a search or context result.`
        : `Fact '${factId}' is no longer current (superseded or already rejected). Nothing was recorded; search again for the current version.`,
    );
    this.name = "FactNotCheckableError";
  }
}

/**
 * Record the user's answer and apply it.
 * - confirmed: evidence; the fact's score is recomputed.
 * - denied: the fact is retired (status rejected, valid_until now).
 * - unsure: recorded only.
 */
export async function recordFactCheck(
  db: Db,
  input: {
    factId: string;
    answer: CheckAnswer;
    sessionId?: string | null;
    /** Bi-temporal stores also stamp when the system stopped believing it. */
    retireSystemTime?: boolean;
  },
): Promise<FactCheckResult> {
  return withTransaction(db, async () => {
    const current = await getFact(db, input.factId);
    if (!current) throw new FactNotCheckableError(input.factId, "not_found");
    if (current.status !== "active") throw new FactNotCheckableError(input.factId, "not_active");

    // The latest answer for a fact is the one that counts, so a later answer
    // must sort after an earlier one even when both land in one millisecond.
    const last = (await db
      .prepare(`SELECT MAX(created_at) AS at FROM fact_checks WHERE fact_id = ?`)
      .get(input.factId)) as { at: string | null } | undefined;
    const clock = new Date().toISOString();
    const now =
      last?.at && String(last.at) >= clock
        ? new Date(new Date(String(last.at)).getTime() + 1).toISOString()
        : clock;
    await db
      .prepare(
        `INSERT INTO fact_checks (id, fact_id, answer, session_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), input.factId, input.answer, input.sessionId ?? null, now);

    let retired = false;
    if (input.answer === "denied") {
      // Retracted in system time, not valid time: a denial says it was never
      // true, not that it stopped being true now (that is a change, and goes
      // through supersession). valid_until is left alone.
      const result = input.retireSystemTime
        ? await db
            .prepare(
              `UPDATE facts SET status = 'rejected', is_latest = 0, system_retired_at = ?
               WHERE id = ? AND status = 'active'`,
            )
            .run(now, input.factId)
        : await db
            .prepare(
              `UPDATE facts SET status = 'rejected', is_latest = 0
               WHERE id = ? AND status = 'active'`,
            )
            .run(input.factId);
      retired = Number(result.changes) > 0;
      if (retired) {
        // A current fact with the same wording now asks before it is used.
        await recomputeDeniedRepeats(db);
      }
    } else {
      if (input.answer === "confirmed") {
        await applyHeldSupersessions(db, input.factId, now, input.retireSystemTime === true);
      }
      await recomputeConfidence(db, [input.factId]);
    }

    const fact = (await getFact(db, input.factId)) ?? current;
    return { fact, answer: input.answer, retired };
  });
}

/**
 * A repeat of a denied statement is not allowed to replace another fact when
 * it is integrated: the replacement is held (kept alongside, uncertain, the
 * provider's proposed basis in the reason). The user confirming the repeat
 * settles that, so a held replacement is applied now: the other fact is
 * superseded by this one, as integrate would have done.
 */
async function applyHeldSupersessions(
  db: Db,
  factId: string,
  now: string,
  retireSystemTime: boolean,
): Promise<void> {
  const held = (await db
    .prepare(
      `SELECT r.consolidation_id, r.related_fact_id, r.session_fact_id, r.context_verdict,
              r.fact_project, r.candidate_project, r.reason
       FROM fact_relations r JOIN facts o ON o.id = r.related_fact_id
       WHERE r.fact_id = ? AND r.kind = 'kept_alongside' AND r.basis = 'uncertain'
         AND o.status = 'active'
       ORDER BY r.created_at, r.id`,
    )
    .all(factId)) as Array<{
    consolidation_id: string;
    related_fact_id: string;
    session_fact_id: string;
    context_verdict: string;
    fact_project: string | null;
    candidate_project: string | null;
    reason: string;
  }>;
  for (const h of held) {
    if (!h.reason.startsWith(HELD_FOR_DENIAL)) continue;
    // Only replacements integrate would have made are held; "none" is a
    // provider that gave no basis (recorded as null, as integrate would).
    const given = h.reason.slice(HELD_FOR_DENIAL.length).split(":")[0];
    const proposed: SupersessionBasis | null =
      given === "none" ? null : (given as SupersessionBasis);
    if (proposed !== null && !isReplacementBasis(proposed)) continue;
    const result = retireSystemTime
      ? await db
          .prepare(
            `UPDATE facts SET status = 'superseded', superseded_by = ?, is_latest = 0,
               valid_until = ?, system_retired_at = ?
             WHERE id = ? AND status = 'active'`,
          )
          .run(factId, now, now, h.related_fact_id)
      : await db
          .prepare(
            `UPDATE facts SET status = 'superseded', superseded_by = ?, is_latest = 0,
               valid_until = ?
             WHERE id = ? AND status = 'active'`,
          )
          .run(factId, now, h.related_fact_id);
    if (Number(result.changes) === 0) continue;
    await insertFactRelation(db, {
      consolidationId: h.consolidation_id,
      factId,
      relatedFactId: h.related_fact_id,
      sessionFactId: h.session_fact_id,
      kind: "supersedes",
      contextVerdict: h.context_verdict as ContextVerdict,
      factProject: h.fact_project,
      candidateProject: h.candidate_project,
      basis: proposed,
      reason: "the user confirmed the repeat, settling a held replacement",
      decidedBy: "user",
    });
  }
}

/** The latest answer recorded for a fact, if any. */
export async function latestCheck(db: Db, factId: string): Promise<CheckAnswer | null> {
  const row = (await db
    .prepare(
      `SELECT answer FROM fact_checks WHERE fact_id = ?
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(factId)) as { answer: CheckAnswer } | undefined;
  return row?.answer ?? null;
}

/**
 * How many facts the user confirmed or denied (latest answer per fact), and
 * how many supersessions the provider recorded as corrections. Corrections
 * are the provider's reading of a replacement, not the user's answer.
 */
export async function checkCounts(
  db: Db,
): Promise<{ confirmed: number; denied: number; corrections: number }> {
  const rows = (await db
    .prepare(
      `SELECT c.answer, COUNT(*) AS n FROM fact_checks c
       WHERE c.id = (
         SELECT l.id FROM fact_checks l WHERE l.fact_id = c.fact_id
         ORDER BY l.created_at DESC, l.id DESC LIMIT 1
       )
       GROUP BY c.answer`,
    )
    .all()) as Array<{ answer: CheckAnswer; n: number | string }>;
  const by = new Map(rows.map((r) => [r.answer, Number(r.n)]));
  const corrections = (await db
    .prepare(
      `SELECT COUNT(*) AS n FROM fact_relations
       WHERE kind = 'supersedes' AND basis = 'correction'`,
    )
    .get()) as { n: number | string } | undefined;
  return {
    confirmed: by.get("confirmed") ?? 0,
    denied: by.get("denied") ?? 0,
    corrections: Number(corrections?.n ?? 0),
  };
}
