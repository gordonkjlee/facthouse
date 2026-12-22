/**
 * The one definition of a usable classify, reconcile, supersede and
 * summarise reply: what a model's answer must hold before it reaches the
 * store, and the key lists every prompt names. Entities have their own
 * module (`entity-shape.ts`); this one follows the same rules.
 *
 * A model's reply is data, not a typed value: a local model in JSON mode (and
 * an MCP client's model) can leave out keys, send `null`, numbers, lists, a
 * NUL character or a value too long for a Postgres index. Anything that fails
 * a rule here is treated as no answer for that item and the provider's
 * existing no-answer branch (the built-in rules) takes it, or, for a
 * supersede reply, as "none". Nothing here throws and nothing invents a value.
 */

import { foldEntityToken } from "../db/entities.js";
import { normaliseDomainName } from "../schemas/domains.js";
import { isReplacementBasis } from "../types/data.js";
import type { DomainDef } from "../types/config.js";
import type { ReconcileDecision, SessionSummary } from "./types.js";
import { supersessionBasis } from "./supersession.js";

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

/** Longest new domain or subdomain name, in code points. */
export const DOMAIN_MAX_CHARS = 64;

/**
 * Longest name already in the routing vocabulary that is still usable, in
 * UTF-8 bytes. Domain text is indexed by `domains_pkey` (the name alone) and
 * `idx_facts_domain` (domain, subdomain). Measured on PGlite: the first
 * accepts up to 2692 bytes, the second (subdomain NULL) up to 2689; 2600
 * leaves 89 bytes under the smaller. SQLite has no such limit.
 */
export const KNOWN_DOMAIN_MAX_BYTES = 2600;

/** Most bytes a domain and its subdomain may take together; above it the subdomain is left out. */
export const DOMAIN_PAIR_MAX_BYTES = 2048;

const codePoints = (s: string): number => [...s].length;
const utf8Bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const hasNul = (s: string): boolean => s.includes("\u0000");

/** The normalised names a vocabulary routes to: the set `usableDomain` reads. */
export function knownDomainNames(vocabulary: readonly DomainDef[]): ReadonlySet<string> {
  return new Set(vocabulary.map((d) => normaliseDomainName(d.name)));
}

/**
 * A usable domain, normalised, or null. A name already in the vocabulary
 * (`known`) is usable at any length up to `KNOWN_DOMAIN_MAX_BYTES`: the store
 * already routes to it. A new name needs no NUL, something left after
 * `foldEntityToken` (a dash, an emoji or a zero-width space alone is not a
 * word a routing prompt can reuse) and at most `DOMAIN_MAX_CHARS` code points.
 */
export function usableDomain(raw: unknown, known: ReadonlySet<string>): string | null {
  // `normaliseDomainName` maps a blank string to the fallback domain; a blank answer is not that.
  if (typeof raw !== "string" || raw.trim() === "" || hasNul(raw)) return null;
  const name = normaliseDomainName(raw);
  if (known.has(name)) return utf8Bytes(name) <= KNOWN_DOMAIN_MAX_BYTES ? name : null;
  if (foldEntityToken(name) === "") return null;
  if (codePoints(name) > DOMAIN_MAX_CHARS) return null;
  return name;
}

/** A usable subdomain beside `domain`, trimmed, or null (an optional key left out). */
export function usableSubdomain(raw: unknown, domain: string): string | null {
  if (typeof raw !== "string") return null;
  const sub = raw.trim();
  if (sub === "" || hasNul(sub)) return null;
  if (foldEntityToken(sub) === "") return null;
  if (codePoints(sub) > DOMAIN_MAX_CHARS) return null;
  if (utf8Bytes(domain) + utf8Bytes(sub) > DOMAIN_PAIR_MAX_BYTES) return null;
  return sub;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * One classification per fact from a reply's rows. A row counts only when it
 * is an object with a string `id` and a usable `domain`; the first usable row
 * for an id wins. A fact with no usable row is not answered.
 */
export function classificationsById(
  rows: unknown,
  known: ReadonlySet<string>,
): Map<string, { domain: string; subdomain: string | null }> {
  const out = new Map<string, { domain: string; subdomain: string | null }>();
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (!isObject(row) || typeof row.id !== "string" || out.has(row.id)) continue;
    const domain = usableDomain(row.domain, known);
    if (domain === null) continue;
    out.set(row.id, { domain, subdomain: usableSubdomain(row.subdomain, domain) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reconcile
// ---------------------------------------------------------------------------

export const RECONCILE_DECISIONS = ["add", "noop", "enrich"] as const;

/**
 * The decision in a reply's rows: the first object row whose `decision` is
 * one of `RECONCILE_DECISIONS`. `enrich` needs an `existingFactId` among
 * `existingIds`, else the candidate is added. Null when no row decides: the
 * caller's no-answer branch (the rules) takes it.
 */
export function reconcileDecisionOf(
  rows: unknown,
  existingIds: ReadonlySet<string>,
): ReconcileDecision | null {
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (!isObject(row)) continue;
    const decision = row.decision;
    if (decision === "noop") return { kind: "noop" };
    if (decision === "add") return { kind: "add" };
    if (decision === "enrich") {
      const id = row.existingFactId;
      return typeof id === "string" && existingIds.has(id)
        ? { kind: "enrich", existingFactId: id }
        : { kind: "add" };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Supersede
// ---------------------------------------------------------------------------

/** A replacement a supersede reply names for one new fact. */
export interface SupersessionHit {
  existingId: string;
  reason: unknown;
  basis: unknown;
}

/**
 * What a parsed supersede reply says about one new fact: a replacement, or
 * null for "none". Only a reply that did not parse reaches the rules; this
 * never sees one. When in doubt the answer is "none": a wrong invalidation
 * retires a true fact, a missed one only leaves a duplicate.
 *
 * `rows` is the reply's `supersessions` value; anything that is not a list is
 * "none", and elements that are not objects are ignored. Among object rows
 * whose `new_id` is `newId`, the first one that names an allowed existing fact
 * with a replacement basis wins; otherwise the first row naming the fact
 * decides (an allowed fact with any other or no basis, or "none").
 */
export function supersessionVerdict(
  rows: unknown,
  newId: string,
  allowed: (id: string) => boolean,
): SupersessionHit | null {
  if (!Array.isArray(rows)) return null;
  const mine = rows.filter((row): row is Record<string, unknown> => isObject(row) && row.new_id === newId);
  const hit = (row: Record<string, unknown>): SupersessionHit | null =>
    typeof row.existing_id === "string" && row.existing_id !== "" && allowed(row.existing_id)
      ? { existingId: row.existing_id, reason: row.reason, basis: row.basis }
      : null;
  for (const row of mine) {
    const found = hit(row);
    if (found && isReplacementBasis(supersessionBasis(found.basis))) return found;
  }
  return mine.length > 0 ? hit(mine[0]!) : null;
}

/**
 * The same rule for an MCP client's single-object reply
 * (`{existingFactId, reason, basis}` or null): a replacement only when the
 * object names an allowed fact; every other parsed value is "none".
 */
export function samplingSupersessionVerdict(
  parsed: unknown,
  allowed: (id: string) => boolean,
): SupersessionHit | null {
  if (!isObject(parsed)) return null;
  const id = parsed.existingFactId;
  if (typeof id !== "string" || id === "" || !allowed(id)) return null;
  return { existingId: id, reason: parsed.reason, basis: parsed.basis };
}

// ---------------------------------------------------------------------------
// Summarise
// ---------------------------------------------------------------------------

const VISIBLE = /[\p{L}\p{N}\p{S}\p{P}]/u;
const usableText = (s: unknown): s is string => typeof s === "string" && !hasNul(s) && VISIBLE.test(s);

/**
 * A usable summary reply, or null for the caller's fallback. The summary is a
 * string with a visible character and no NUL; open threads keep only such
 * strings (a value that is not a list gives none).
 */
export function usableSummary(reply: unknown): SessionSummary | null {
  if (!isObject(reply) || !usableText(reply.summary)) return null;
  const threads = Array.isArray(reply.openThreads) ? reply.openThreads.filter(usableText) : [];
  return { summary: reply.summary, openThreads: threads };
}

// ---------------------------------------------------------------------------
// The keys each reply format names, and the sentences that name them
// ---------------------------------------------------------------------------

/** HTTP and CLI (`{classifications: [...]}` etc.); the CLI JSON schemas are separate and unchanged. */
export const REPLY_KEYS = {
  classify: ["id", "domain", "subdomain"],
  reconcile: ["id", "decision", "existingFactId"],
  supersede: ["new_id", "existing_id", "reason", "basis"],
  summarise: ["summary", "openThreads"],
} as const;

/** An MCP client's model (sampling): a bare list, single objects. */
export const SAMPLING_REPLY_KEYS = {
  classify: ["id", "domain", "subdomain"],
  reconcile: ["decision", "existingFactId"],
  supersede: ["existingFactId", "reason", "basis"],
  summarise: ["summary", "openThreads"],
} as const;

const list = (keys: readonly string[]): string => keys.join(", ");

/** The closing sentence of each HTTP/CLI stage prompt, from `REPLY_KEYS`. */
export const REPLY_SENTENCE = {
  classify: `Return strictly {classifications: [{${list(REPLY_KEYS.classify)}}]}.`,
  reconcile: `Return strictly {decisions: [{${list(REPLY_KEYS.reconcile.slice(0, 2))}, ${REPLY_KEYS.reconcile[2]}?}]}.`,
  supersede: `Return strictly {supersessions: [{${list(REPLY_KEYS.supersede)}}]}`,
  summarise: `Return strictly {${list(REPLY_KEYS.summarise)}}.`,
} as const;

const [sDecision, sExisting] = SAMPLING_REPLY_KEYS.reconcile;
const [sSupId, sReason, sBasis] = SAMPLING_REPLY_KEYS.supersede;
const [sSummary, sThreads] = SAMPLING_REPLY_KEYS.summarise;

/** The reply sentence of each sampling prompt, from `SAMPLING_REPLY_KEYS`. */
export const SAMPLING_REPLY_SENTENCE = {
  classify: `Respond with JSON only: an array of {${list(SAMPLING_REPLY_KEYS.classify)}} objects.`,
  reconcile:
    `Respond with JSON only: {${sDecision}: 'add'} | {${sDecision}: 'noop'} | ` +
    `{${sDecision}: 'enrich', ${sExisting}: '...'}. No prose.`,
  supersede: `Respond with JSON only: either {${sSupId}: '...', ${sReason}: '...', ${sBasis}: '...'} or null. No prose.`,
  summarise: `Respond with JSON only: {${sSummary}: string, ${sThreads}: string[]}. No prose.`,
} as const;
