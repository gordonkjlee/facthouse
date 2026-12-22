/**
 * The one definition of a usable entity: what an entity from a model's reply
 * or from a stored `session_facts.entities_json` row must hold before it
 * reaches the graph, how a provider's rows become one answer per fact, and how
 * that shape is described to a model.
 *
 * A model's reply is data, not a typed value: a local model can leave out a
 * key, send `null`, a number or a list, or a value too long for an index.
 * Anything that fails the rule is skipped and counted; its fact still
 * integrates. Nothing here throws.
 */

import { z } from "zod";
import { count } from "../cli/plural.js";
import { SUBJECT_OF, foldEntityToken } from "../db/entities.js";
import type { ExtractedEntity } from "./types.js";

/** The keys every entity must carry. The CLI JSON schemas take their `required` list from here. */
export const ENTITY_REQUIRED_KEYS = ["name", "type", "relationship"] as const;

/**
 * Longest value per field, in code points (not UTF-16 units), so "4 bytes per
 * character" is a true upper bound in UTF-8. Lower-casing for
 * `canonical_name` grows three code points (İ, Ⱥ and Ⱦ, 2 → 3 bytes), and
 * none past 4 bytes, so the bound still holds after it.
 *
 * Why there is a bound: Postgres refuses a btree index row over 2704 bytes,
 * and these values are index keys (`canonical_name` and `type` share one row
 * of `idx_entities_canonical_type`; `type` alone in `idx_entities_type`;
 * `relationship` beside two UUIDs in `fact_entities_pkey`). Measured on
 * PGlite with non-repetitive 4-byte characters: the largest name accepted
 * beside a 64-character type was 608 characters. At these bounds the worst
 * case is 1456 bytes for name + type and 1272 for the relationship row, so at
 * least 1232 bytes of every row stay free. SQLite has no such limit.
 *
 * The one copy of these numbers: tests import it; nothing else restates them.
 */
export const ENTITY_MAX_CHARS = { name: 300, type: 64, relationship: 300 } as const;

/**
 * The shape, in one sentence every model-facing entity prompt carries
 * verbatim (HTTP entity stage, HTTP stage 1, sampling entity stage). It names
 * every key in `ENTITY_REQUIRED_KEYS` (a test holds it to that list). It does
 * not state the length bounds: a model is not asked to count; the check drops
 * the rare over-long value.
 */
export const ENTITY_SHAPE_INSTRUCTION =
  'Each entity is an object with three non-empty strings: "name" (as written in the fact), ' +
  '"type" (a short lowercase noun for what it is) and "relationship" (its role in this fact). ' +
  "An entity without all three is discarded.";

const codePoints = (s: string): number => [...s].length;
const noNul = (s: string): boolean => !s.includes("\u0000");

/**
 * A name is usable when it has one visible character: a letter, a number, a
 * symbol or emoji, or punctuation other than a dash. So "!!!" and "❤️" are
 * names (storage finds them again by their exact canonical name), while a
 * zero-width space, spaces or a dash alone ("—", "---", what a model writes
 * for "no name") are not. A name is not vocabulary, so it does not need a
 * letter; a type does (see `typeSchema`).
 */
const VISIBLE_NAME_CHAR = /(?!\p{Pd})[\p{L}\p{N}\p{S}\p{P}]/u;

/** Kept as sent: storage canonicalises names, and trimming would change the stored display name. */
const nameSchema = z
  .string()
  .refine(noNul)
  .refine((s) => VISIBLE_NAME_CHAR.test(s))
  .refine((s) => codePoints(s) <= ENTITY_MAX_CHARS.name);

/**
 * Trimmed. A type must keep something after `foldEntityToken` (the function
 * that already decides type equality): a type is fed back to every stage-1
 * prompt as vocabulary, so a dash, an emoji or a zero-width space is not one.
 * The bound applies to what is stored, after trimming.
 */
const typeSchema = z
  .string()
  .refine(noNul)
  .refine((s) => foldEntityToken(s) !== "")
  .refine((s) => codePoints(s.trim()) <= ENTITY_MAX_CHARS.type)
  .transform((s) => s.trim());

/** Non-blank, bounded as sent; `subject_of` apart from case and spaces is the subject link. */
const relationshipSchema = z
  .string()
  .refine(noNul)
  .refine((s) => s.trim() !== "")
  .refine((s) => codePoints(s) <= ENTITY_MAX_CHARS.relationship)
  .transform((s) => (s.trim().toLowerCase() === SUBJECT_OF ? SUBJECT_OF : s));

/**
 * A usable entity. Unknown keys are stripped; the output is a new object. An
 * `existing_id` is kept only when it is a non-empty string with no NUL;
 * otherwise the key is left out and the entity resolves by name, as an id the
 * model made up already does. It is not bounded: it is only a lookup
 * parameter, never an index key written.
 */
export const ExtractedEntitySchema = z
  .object({
    name: nameSchema,
    type: typeSchema,
    relationship: relationshipSchema,
    existing_id: z.unknown().optional(),
  })
  .transform(({ name, type, relationship, existing_id }): ExtractedEntity => {
    const entity: ExtractedEntity = { name, type, relationship };
    if (typeof existing_id === "string" && existing_id !== "" && noNul(existing_id)) {
      entity.existing_id = existing_id;
    }
    return entity;
  });

/**
 * The usable entities in one fact's list, and how many were skipped.
 * `null` or absent: no list, nothing skipped. Any other value that is not a
 * list: one skipped entity (the model answered, unusably). Never throws.
 */
export function usableEntities(raw: unknown): { entities: ExtractedEntity[]; dropped: number } {
  if (raw === null || raw === undefined) return { entities: [], dropped: 0 };
  if (!Array.isArray(raw)) return { entities: [], dropped: 1 };
  const entities: ExtractedEntity[] = [];
  let dropped = 0;
  for (const item of raw) {
    const parsed = ExtractedEntitySchema.safeParse(item);
    if (parsed.success) entities.push(parsed.data);
    else dropped++;
  }
  return { entities, dropped };
}

function hasUsableEntity(list: unknown[]): boolean {
  return list.some((item) => ExtractedEntitySchema.safeParse(item).success);
}

/**
 * One answer per fact from a provider's rows (`[{id, entities}, …]`), handed
 * on as received for `usableEntities` to check at the sink.
 *
 * A row that is not an object with a string `id` is skipped. An empty list,
 * `null` or absent `entities` say nothing. When a model sends more than one
 * row for a fact, the first list with at least one usable entity wins; if no
 * list has one, the first list stays (so its skips are counted). A value that
 * is not a list is kept only until a list for the same fact arrives. A second
 * row is a model error, not more information: rows are not merged.
 */
export function entityListsById(rows: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  if (!Array.isArray(rows)) return map;
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) continue;
    const { id, entities } = row as { id?: unknown; entities?: unknown };
    if (typeof id !== "string") continue;
    if (entities === undefined || entities === null) continue;
    if (Array.isArray(entities) && entities.length === 0) continue;
    if (!map.has(id)) {
      map.set(id, entities);
      continue;
    }
    if (!Array.isArray(entities)) continue;
    const held = map.get(id);
    if (!Array.isArray(held) || (!hasUsableEntity(held) && hasUsableEntity(entities))) {
      map.set(id, entities);
    }
  }
  return map;
}

/**
 * The facts a provider's rows answered at all: every row that is an object
 * with a string `id`, whatever its `entities` holds (an empty list, `null`
 * or an unusable list is still the model's answer for that fact). A fact
 * with no such row was not answered. Same row rule as `entityListsById`.
 */
export function entityRowIds(rows: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(rows)) return ids;
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) continue;
    const { id } = row as { id?: unknown };
    if (typeof id === "string") ids.add(id);
  }
  return ids;
}

/**
 * The run line for skipped entities, said once per integrate run. Counts
 * only, never entity text (it is memory content). The count is taken only
 * for facts the run wrote, so the clause after the semicolon is measured.
 */
export function entitySkipLine(n: number): string {
  return `integrate: skipped ${count(n, "entity", "entities")} without a usable name, type or relationship; their facts were integrated`;
}
