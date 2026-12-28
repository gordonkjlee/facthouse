/**
 * Shared supersession contract for every provider.
 *
 * The project a fact was recorded in travels with the fact as evidence.
 * It is not a wall: two statements may both be true in their own setting.
 */

import type { ContextVerdict, SourceQuality, SupersessionBasis } from "../types/data.js";
import { SUPERSESSION_BASES } from "../types/data.js";
import type {
  SupersessionBatchItem,
  SupersessionCandidate,
  SupersessionContext,
} from "./types.js";

/**
 * Added to every supersession prompt. The counter-instruction is the
 * named artefact / a state that cannot hold twice: that is an update.
 * A preference, a convention, or a situational trait can coexist.
 */
export const SUPERSESSION_CONTEXT_INSTRUCTION =
  'Each fact carries the project it was recorded in. Two statements may both be true in their own setting (a preference, a convention, a situational trait) whether or not the projects differ. When the new fact replaces the old one for the same specific thing — a named artefact, a state that cannot hold twice — say why: return basis: "correction" when the old statement was wrong all along (a misheard name, a mistaken date), or basis: "change" when it was true and has stopped being true (moved house, changed job). If you cannot tell which, return "change": calling a change a correction marks a true statement as an error. Return basis: "coexists" when both can hold in their own setting. Return basis: "uncertain" when you cannot tell a replacement from a contextual truth. A dated event (moved in March 2024, ran a race in 2023) stays true as history: a later event of the same kind does not replace it. A later event may replace a current state (a later move replaces "lives in Bath"), never the earlier dated event itself.';

/** What a reply's `basis` says: a basis the store knows, none at all, or a value that cannot be read. */
export type BasisReading =
  | { kind: "given"; basis: SupersessionBasis }
  | { kind: "missing" }
  | { kind: "unreadable" };

/**
 * The one reader of a supersede reply's `basis`. A string is trimmed and
 * lower-cased, then must be one of `SUPERSESSION_BASES` ("Coexists" is
 * `coexists`). `update` is read as given although providers are offered only
 * `PROVIDER_SUPERSESSION_BASES`: it is a replacement basis of the store's own
 * ("replaced, cause unknown", what the built-in rules record and what every
 * row written before correction and change were split means). Absent, null
 * or blank is no basis. Anything else (another word, a NUL, a number, a list)
 * cannot be read: it is doubt, never a replacement, and no synonym is guessed.
 */
export function readSupersessionBasis(raw: unknown): BasisReading {
  if (raw === undefined || raw === null) return { kind: "missing" };
  if (typeof raw !== "string") return { kind: "unreadable" };
  if (raw.trim() === "") return { kind: "missing" };
  if (raw.includes("\u0000")) return { kind: "unreadable" };
  const value = raw.trim().toLowerCase();
  return (SUPERSESSION_BASES as readonly string[]).includes(value)
    ? { kind: "given", basis: value as SupersessionBasis }
    : { kind: "unreadable" };
}

/**
 * A reason a reply gave that can be stored, or null: a string with something
 * besides spaces and no NUL (Postgres cannot store a NUL).
 */
export function usableReason(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() !== "" && !raw.includes("\u0000") ? raw : null;
}

/** Remember who actually answered, including a decision not to propose. */
export function noteSupersessionAnswer(
  context: SupersessionContext | undefined,
  by: SourceQuality,
): void {
  if (context) context.answeredBy = by;
}

export function buildSupersessionCandidate(
  existingFactId: string,
  reason: unknown,
  /** Already read by `readSupersessionBasis`; undefined when the reply gave none. */
  basis: SupersessionBasis | undefined,
  sourceQuality: SourceQuality,
): SupersessionCandidate {
  return {
    existingFactId,
    reason: usableReason(reason) ?? "no reason returned",
    basis,
    source_quality: sourceQuality,
  };
}

export interface SupersessionPayloadFact {
  id: string;
  content: string;
  domain: string;
  project: string | null;
}

export interface SupersessionPayloadExisting {
  id: string;
  content: string;
  project: string | null;
  context: ContextVerdict;
}

/**
 * The body every provider sends. `project` is the short key. `context` on
 * an existing fact is the verdict for that pair, not the whole call.
 */
export function supersessionPayload(
  newFact: { id: string; content: string; domain: string },
  existing: Array<{ id: string; content: string }>,
  context: SupersessionContext | undefined,
): { incoming: SupersessionPayloadFact; existing: SupersessionPayloadExisting[] } {
  return {
    incoming: {
      id: newFact.id,
      content: newFact.content,
      domain: newFact.domain,
      project: context?.project ?? null,
    },
    existing: existing.map((fact) => ({
      id: fact.id,
      content: fact.content,
      project: context?.projects.get(fact.id) ?? null,
      context: context?.verdicts.get(fact.id) ?? "not_comparable",
    })),
  };
}

/** The facts a new fact may be judged against: same domain, active, latest. */
export function supersessionCandidates<
  T extends { domain: string; status: string; is_latest: boolean },
>(newFact: { domain: string }, existing: T[]): T[] {
  return existing.filter(
    (f) => f.domain === newFact.domain && f.status === "active" && f.is_latest,
  );
}

/**
 * Added to the supersession prompt when several new facts share one call.
 * The ids in the body are short aliases; the provider maps them back.
 */
export const SUPERSESSION_BATCH_INSTRUCTION =
  "Several new facts are listed in new, in the order they were said. Judge each one on its own. " +
  "A new fact may replace a fact in existing, or a new fact listed before it (use that new fact's id as existing_id), " +
  "never one listed after it. Name an earlier new fact only when this one replaces it on its own terms, " +
  "as you would an existing fact: being listed in new is no reason to replace. " +
  "Return at most one entry per new fact. " +
  "Several new facts may name the same existing fact: judge each new fact as if the new facts after it were not listed.";

export interface SupersessionBatchPayload {
  /** The body sent: each existing fact once, the new facts in said order. */
  body: {
    new: SupersessionPayloadFact[];
    existing: SupersessionPayloadExisting[];
  };
  /** Alias in the body → the real id. */
  ids: Map<string, string>;
  /** Per item: its own alias in `new`. */
  newAlias: string[];
  /** Per item: the aliases it may name (its own candidates, earlier new facts). */
  allowed: Array<Set<string>>;
}

/**
 * One body for several new facts of one domain and one project. Each
 * existing fact appears once, under a short alias (`e1`, `e2`, …), with the
 * same `project` and `context` a single call would send; new facts are
 * `n1`, `n2`, … in said order. Item k may name an existing fact in its own
 * list, or a new fact before it that its list carries; nothing else.
 */
export function supersessionBatchPayload(
  items: SupersessionBatchItem[],
): SupersessionBatchPayload {
  const ids = new Map<string, string>();
  const newAlias: string[] = [];
  const aliasOfNew = new Map<string, { alias: string; index: number }>();
  items.forEach((item, index) => {
    const alias = `n${index + 1}`;
    newAlias.push(alias);
    ids.set(alias, item.newFact.id);
    aliasOfNew.set(item.newFact.id, { alias, index });
  });
  const aliasOfExisting = new Map<string, string>();
  const existing: SupersessionPayloadExisting[] = [];
  const allowed = items.map((item, index) => {
    const mine = new Set<string>();
    for (const fact of supersessionCandidates(item.newFact, item.existingFacts)) {
      const asNew = aliasOfNew.get(fact.id);
      if (asNew) {
        if (asNew.index < index) mine.add(asNew.alias);
        continue;
      }
      let alias = aliasOfExisting.get(fact.id);
      if (!alias) {
        alias = `e${existing.length + 1}`;
        aliasOfExisting.set(fact.id, alias);
        ids.set(alias, fact.id);
        existing.push({
          id: alias,
          content: fact.content,
          project: item.context.projects.get(fact.id) ?? null,
          context: item.context.verdicts.get(fact.id) ?? "not_comparable",
        });
      }
      mine.add(alias);
    }
    return mine;
  });
  return {
    body: {
      new: items.map((item, index) => ({
        id: newAlias[index]!,
        content: item.newFact.content,
        domain: item.newFact.domain,
        project: item.context.project ?? null,
      })),
      existing,
    },
    ids,
    newAlias,
    allowed,
  };
}
