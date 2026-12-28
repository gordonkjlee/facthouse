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
import { storableText, storableTextOrNull } from "./stored-text.js";


export const CHECK_ANSWERS = [
  "confirmed",
  "denied",
  "conditional",
  "unconditional",
  "unsure",
] as const;
export type CheckAnswer = (typeof CHECK_ANSWERS)[number];

/**
 * What is stored. "conditional" is stored as confirmed with the user's
 * condition beside it: the user said the fact is right, in that situation.
 * "unconditional" is stored as confirmed with no condition: the user said
 * the fact is right without the situation they gave before. So the latest
 * answer for a fact stays one ordered rule, with no second source of truth.
 */
type StoredAnswer = Exclude<CheckAnswer, "conditional" | "unconditional">;

/** Longest condition accepted: a short phrase, not a sentence to store. */
export const CONDITION_MAX_CHARS = 80;

/**
 * A fact as a reader sees it when the user said it holds only in a stated
 * situation. The fact row is never changed; the condition is rendered into
 * the content every read returns, so a reader that only prints the content
 * still sees it. Idempotent.
 */
export function withCondition(content: string, when: string | null | undefined): string {
  if (!when) return content;
  const suffix = ` (applies: ${when})`;
  return content.endsWith(suffix) ? content : `${content}${suffix}`;
}

export interface FactCheckResult {
  fact: Fact;
  answer: CheckAnswer;
  /** True when this answer retired the fact. */
  retired: boolean;
  /** The condition now on the fact, in the user's words; null when none. */
  applies_when: string | null;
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

/** Thrown when a check_fact call is malformed or cannot apply to this fact. */
export class FactCheckInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FactCheckInputError";
  }
}

/** The user's condition as stored: one line, single-spaced, or an error. */
function conditionOf(answer: CheckAnswer, when: string | null | undefined): string | null {
  // As a store can hold it: every NUL removed (stored-text.ts).
  const phrase = storableText(when ?? "").replace(/\s+/g, " ").trim();
  if (answer !== "conditional") {
    if (phrase !== "") {
      throw new FactCheckInputError(
        `when is only for answer "conditional". Nothing was recorded; send it again without when, or as conditional.`,
      );
    }
    return null;
  }
  if (phrase === "") {
    throw new FactCheckInputError(
      `answer "conditional" needs when: the situation in the user's words, for example "for tax purposes". Nothing was recorded.`,
    );
  }
  if (phrase.length > CONDITION_MAX_CHARS) {
    throw new FactCheckInputError(
      `when is ${phrase.length} characters; it takes a short phrase of at most ${CONDITION_MAX_CHARS}. Nothing was recorded. If the fact itself has changed or needs rewording, use capture_fact for the new version instead.`,
    );
  }
  return phrase;
}

/**
 * True when the fact is, or was, held side by side with another fact
 * without the store knowing which applies, whatever became of the other
 * one since (the user may deny one side and give the other a condition, in
 * either order). A condition answers that question; it is not a general way
 * to annotate a fact.
 */
async function hasConflictPartner(db: Db, factId: string): Promise<boolean> {
  const row = (await db
    .prepare(
      `SELECT 1 AS hit
       FROM fact_relations r
       JOIN facts o ON o.id = CASE WHEN r.fact_id = ? THEN r.related_fact_id ELSE r.fact_id END
       WHERE r.kind = 'kept_alongside' AND r.basis = 'uncertain'
         AND (r.fact_id = ? OR r.related_fact_id = ?)
         AND o.id <> ?
       LIMIT 1`,
    )
    .get(factId, factId, factId, factId)) as { hit: number } | undefined;
  return row !== undefined;
}

/**
 * Record the user's answer and apply it.
 * - conditional: confirmed, with the user's condition kept beside the answer.
 * - unconditional: confirmed, and the condition the fact carried is dropped.
 *   Nothing else changes: no other fact is replaced by it.
 * - confirmed: evidence; the fact's score is recomputed.
 * - denied: the fact is retired (status rejected, valid_until now).
 * - unsure: recorded only.
 */
export async function recordFactCheck(
  db: Db,
  input: {
    factId: string;
    answer: CheckAnswer;
    /** With "conditional": the situation, in the user's words. */
    when?: string | null;
    sessionId?: string | null;
    /** Bi-temporal stores also stamp when the system stopped believing it. */
    retireSystemTime?: boolean;
  },
): Promise<FactCheckResult> {
  return withTransaction(db, async () => {
    const current = await getFact(db, input.factId);
    if (!current) throw new FactNotCheckableError(input.factId, "not_found");
    if (current.status !== "active") throw new FactNotCheckableError(input.factId, "not_active");
    const condition = conditionOf(input.answer, input.when);
    if (condition !== null && !(await hasConflictPartner(db, input.factId))) {
      throw new FactCheckInputError(
        `Fact '${input.factId}' is not held alongside a conflicting fact, so there is nothing for a condition to settle. Nothing was recorded. If the user confirmed it, send confirmed; if it needs rewording, use capture_fact.`,
      );
    }
    const stored: StoredAnswer =
      input.answer === "conditional" || input.answer === "unconditional"
        ? "confirmed"
        : input.answer;
    const previousRow = (await db
      .prepare(
        `SELECT answer, applies_when FROM fact_checks WHERE fact_id = ?
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(input.factId)) as { answer: StoredAnswer; applies_when: string | null } | undefined;
    // A condition an older engine stored with a NUL reads back cut at it on
    // some node:sqlite releases and whole on others: read as a write stores it
    // now, so the row this answer writes, the answer itself and the "same
    // condition again" test all use one text.
    const previous = previousRow
      ? { ...previousRow, applies_when: storableTextOrNull(previousRow.applies_when) }
      : undefined;
    // The same condition reported again: nothing new to record.
    if (condition !== null && previous?.answer === "confirmed" && previous.applies_when === condition) {
      return { fact: current, answer: input.answer, retired: false, applies_when: condition };
    }
    const clearing = input.answer === "unconditional";
    if (clearing && !previous?.applies_when) {
      const had = (await db
        .prepare(
          `SELECT 1 AS hit FROM fact_checks
           WHERE fact_id = ? AND applies_when IS NOT NULL LIMIT 1`,
        )
        .get(input.factId)) as { hit: number } | undefined;
      if (!had) {
        throw new FactCheckInputError(
          `Fact '${input.factId}' carries no condition, so there is none to drop. Nothing was recorded. If the user confirmed it, send confirmed.`,
        );
      }
      // Dropped already: said again, it is recorded as the user's answer now
      // (confirmed, no condition). It may be what settles a pair whose other
      // side dropped its own condition since.
    }
    // A condition stays on the fact through a later plain answer: "yes,
    // that's right" to a fact shown with its situation confirms it in that
    // situation. Another condition replaces it; only "unconditional" drops it.
    const kept = clearing
      ? null
      : (condition ?? (stored === "denied" ? null : (previous?.applies_when ?? null)));

    // The latest answer for a fact is the one that counts, and whether an
    // answer came after the other side of a pair dropped its condition
    // compares answers across facts. So a later answer sorts after every
    // earlier one in the store, even when both land in one millisecond.
    const last = (await db.prepare(`SELECT MAX(created_at) AS at FROM fact_checks`).get()) as
      | { at: string | null }
      | undefined;
    const clock = new Date().toISOString();
    const now =
      last?.at && String(last.at) >= clock
        ? new Date(new Date(String(last.at)).getTime() + 1).toISOString()
        : clock;
    await db
      .prepare(
        `INSERT INTO fact_checks (id, fact_id, answer, applies_when, session_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), input.factId, stored, kept, input.sessionId ?? null, now);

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
      // A plain confirmation settles a held replacement. Not when this fact
      // carries a condition, stated now or kept from before: that says both
      // hold, each in its own situation. Nor when the user only dropped a
      // condition: that reopens the question, it does not answer it.
      if (input.answer === "confirmed" && kept === null) {
        await applyHeldSupersessions(db, input.factId, now, input.retireSystemTime === true);
      }
      await recomputeConfidence(db, [input.factId]);
    }

    const fact = (await getFact(db, input.factId)) ?? current;
    return { fact, answer: input.answer, retired, applies_when: retired ? null : kept };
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
  const conditioned = await conditionsFor(
    db,
    held.map((h) => h.related_fact_id),
  );
  for (const h of held) {
    if (!h.reason.startsWith(HELD_FOR_DENIAL)) continue;
    // Only replacements integrate would have made are held; "none" is a
    // provider that gave no basis (recorded as null, as integrate would).
    const given = h.reason.slice(HELD_FOR_DENIAL.length).split(":")[0];
    const proposed: SupersessionBasis | null =
      given === "none" ? null : (given as SupersessionBasis);
    if (proposed !== null && !isReplacementBasis(proposed)) continue;
    // The user said the other fact holds in a stated situation: both hold,
    // so confirming this one replaces nothing.
    if (conditioned.has(h.related_fact_id)) continue;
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

const CONDITION_LOOKUP_CHUNK = 400;

/**
 * The condition on each of these facts, in the user's words: the one the
 * fact's latest answer carries (a plain answer carries the condition
 * forward). With `asOf`, the latest answer recorded at or before that
 * instant. Facts with no condition are absent.
 */
export async function conditionsFor(
  db: Db,
  ids: readonly string[],
  asOf?: string,
): Promise<Map<string, string>> {
  const latest = new Map<string, string | null>();
  for (let i = 0; i < ids.length; i += CONDITION_LOOKUP_CHUNK) {
    const chunk = ids.slice(i, i + CONDITION_LOOKUP_CHUNK);
    const rows = (await db
      .prepare(
        `SELECT fact_id, applies_when FROM fact_checks
         WHERE fact_id IN (${chunk.map(() => "?").join(",")})
           ${asOf === undefined ? "" : "AND created_at <= ?"}
         ORDER BY created_at, id`,
      )
      .all(...chunk, ...(asOf === undefined ? [] : [asOf]))) as Array<{
      fact_id: string;
      applies_when: string | null;
    }>;
    // Oldest first, so the last row seen for a fact is its latest answer.
    for (const r of rows) latest.set(r.fact_id, r.applies_when);
  }
  const out = new Map<string, string>();
  for (const [id, when] of latest) if (when) out.set(id, when);
  return out;
}

/** The latest answer recorded for a fact, if any, as stored. */
export async function latestCheck(db: Db, factId: string): Promise<StoredAnswer | null> {
  const row = (await db
    .prepare(
      `SELECT answer FROM fact_checks WHERE fact_id = ?
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(factId)) as { answer: StoredAnswer } | undefined;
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
    .all()) as Array<{ answer: StoredAnswer; n: number | string }>;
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
