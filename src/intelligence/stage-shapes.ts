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
 * supersede reply, as "none" (a supersede basis that cannot be read retires
 * nothing). Nothing here throws and nothing invents a value.
 */

import { foldEntityToken } from "../db/entities.js";
import { normaliseDomainName } from "../schemas/domains.js";
import { isReplacementBasis, type SupersessionBasis } from "../types/data.js";
import type { DomainDef } from "../types/config.js";
import type { ReconcileDecision, SessionSummary } from "./types.js";
import { readSupersessionBasis, usableReason, type BasisReading } from "./supersession.js";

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

/**
 * A stored domain / subdomain hint pair: each part usable or null. A subdomain
 * is kept only beside a usable domain. The one rule for what a session fact's
 * hint columns may hold, whoever sent the hint (a client or a model).
 */
export function usableHintPair(
  domain: unknown,
  subdomain: unknown,
  known: ReadonlySet<string>,
): { domain: string | null; subdomain: string | null } {
  const usable = usableDomain(domain, known);
  return { domain: usable, subdomain: usable === null ? null : usableSubdomain(subdomain, usable) };
}

/**
 * The spelling a store's facts already use for a domain, by its normalised
 * name, where that differs from the normalised name. An older engine did not
 * put names in Unicode NFC, so a store can hold facts under a decomposed
 * `cafe\u0301`; integrate keeps filing there rather than opening a second,
 * identical-looking domain beside it and leaving those facts out of its
 * duplicate and supersession checks (which compare the exact spelling).
 *
 * `held` is every spelling facts are filed under, with how many facts were
 * ever filed there (`countFactsByDomain`). A spelling qualifies when the old
 * rule could have written it (its NFC form is its normalised name, so raw
 * `domains` rows like `Café` never qualify) and it fits
 * `KNOWN_DOMAIN_MAX_BYTES` as written. The most facts wins; a tie goes to the
 * normalised name if it holds facts, else to the first in code-unit order.
 * Counting every fact ever filed, never only current ones, keeps the choice
 * from flipping as facts expire or are superseded: facts are never deleted
 * and new ones go to the chosen spelling. A store already split (facts under
 * both spellings) stays split: facts under the spelling not chosen stay out
 * of those checks.
 */
export function domainSpellings(
  held: Iterable<{ domain: string; count: number }>,
): Map<string, string> {
  const best = new Map<string, { domain: string; count: number }>();
  for (const { domain, count } of held) {
    const key = normaliseDomainName(domain);
    if (domain.normalize("NFC") !== key || utf8Bytes(domain) > KNOWN_DOMAIN_MAX_BYTES) continue;
    const current = best.get(key);
    const wins =
      current === undefined ||
      count > current.count ||
      (count === current.count &&
        current.domain !== key &&
        (domain === key || domain < current.domain));
    if (wins) best.set(key, { domain, count });
  }
  const spellings = new Map<string, string>();
  for (const [key, { domain }] of best) if (domain !== key) spellings.set(key, domain);
  return spellings;
}

/**
 * Whether `usableDomain` could answer differently with the store's names than
 * without them: only for a non-blank, NUL-free string the empty set refuses
 * (too long for a new name, or no word in it), which the store may already
 * route to. A caller that would otherwise read the vocabulary for every hint
 * reads it only then; the answer is the same.
 */
export function needsKnownDomains(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.trim() === "" || hasNul(raw)) return false;
  return usableDomain(raw, new Set()) === null;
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

/** What a supersede reply says for one new fact: the old fact it names, why, and the basis as read. */
export interface SupersessionHit {
  existingId: string;
  /** The reply's own value; `buildSupersessionCandidate` turns an unusable one into "no reason returned". */
  reason: unknown;
  /** Read once by `readSupersessionBasis`; undefined when the reply gave none. */
  basis: SupersessionBasis | undefined;
}

/**
 * The rows of a parsed supersede reply, in the shapes models send: a
 * top-level list; `supersessions` (or the singular `supersession`) as a list
 * or as one object; or a top-level object that is itself a row (`new_id`).
 * Anything else has no rows.
 */
function supersessionRows(reply: unknown): unknown[] {
  if (Array.isArray(reply)) return reply;
  if (!isObject(reply)) return [];
  for (const key of ["supersessions", "supersession"] as const) {
    if (!(key in reply)) continue;
    const value = reply[key];
    if (Array.isArray(value)) return value;
    return isObject(value) ? [value] : [];
  }
  return "new_id" in reply ? [reply] : [];
}

/**
 * The keep bases, strongest first: a model that cannot tell outranks one that
 * says both hold, so within a pair, and among pairs whose replacement was
 * passed over, a stated "cannot tell" beats "both hold".
 */
const KEEP_ORDER = ["uncertain", "coexists"] as const;

/**
 * The replacement bases, preferred first, for rows about one old fact that
 * disagree on why: `change` before `correction`, the prompt's own rule ("if
 * you cannot tell which, return change": a correction marks a true statement
 * as an error), and `update` (cause unknown) before `correction` too.
 */
const REPLACEMENT_ORDER = ["change", "update", "correction"] as const;

/** One row of a supersede reply about the asked new fact, read once. */
interface ReadRow {
  /** An allowed existing fact, or null. */
  target: string | null;
  reading: BasisReading;
  reason: unknown;
}

const givenBasis = (row: ReadRow): SupersessionBasis | null =>
  row.reading.kind === "given" ? row.reading.basis : null;

/**
 * Among rows about one old fact, the rows giving the first basis of `order`
 * that any of them gives; of those, the first with a usable reason (else the
 * first). Null when none gives a basis of `order`.
 */
function strongest(rows: ReadRow[], order: readonly SupersessionBasis[]): SupersessionHit | null {
  for (const basis of order) {
    const same = rows.filter((row) => givenBasis(row) === basis);
    if (same.length === 0) continue;
    const row = same.find((r) => usableReason(r.reason) !== null) ?? same[0]!;
    return { existingId: row.target!, reason: row.reason, basis };
  }
  return null;
}

/**
 * What a parsed supersede reply says about one new fact: a replacement, a
 * stated keep (`coexists` / `uncertain`, which integrate records and, for
 * `uncertain`, asks the user about), or null for "none". Only a reply that
 * did not parse reaches the rules; this never sees one. When in doubt the old
 * fact is not retired: a wrong supersession retires a true fact from current
 * reads; a missed one leaves a stale fact current beside the new one.
 *
 * `reply` is the whole parsed reply (`supersessionRows` reads its rows);
 * elements that are not objects are ignored, and so are rows for another new
 * fact. Each row's basis is read once (`readSupersessionBasis`): a basis that
 * cannot be read is no answer and doubts its pair. A pair is doubted when a
 * row about it gives a keep basis or cannot be read.
 *
 * 1. The first row naming an allowed old fact with a replacement basis whose
 *    pair is not doubted wins.
 * 2. Else, when replacement rows were passed over because their pair has a
 *    stated keep, that keep is the answer: the first such pair kept as
 *    `uncertain`, else the first kept as `coexists`. A stated keep about a pair
 *    always beats a replacement of it, whatever the order.
 * 3. Else the first row whose basis can be read decides: its pair's stated
 *    keep if it has one; "none" if its pair is doubted only by an unreadable
 *    row; with no basis at all, that old fact (integrate's project rule
 *    decides), with the first usable reason among its rows that give no
 *    basis; anything else is "none".
 *
 * Within one pair the answer does not depend on row order: `uncertain` beats
 * `coexists`, `change` beats `update` beats `correction`, and the reason is the
 * first usable one among the rows giving the chosen basis. Across pairs with
 * no replacement and no passed-over one, the first readable row decides.
 */
export function supersessionVerdict(
  reply: unknown,
  newId: string,
  allowed: (id: string) => boolean,
): SupersessionHit | null {
  const rows: ReadRow[] = supersessionRows(reply)
    .filter((row): row is Record<string, unknown> => isObject(row) && row.new_id === newId)
    .map((row) => ({
      target:
        typeof row.existing_id === "string" && row.existing_id !== "" && allowed(row.existing_id)
          ? row.existing_id
          : null,
      reading: readSupersessionBasis(row.basis),
      reason: row.reason,
    }));
  const about = (target: string) => rows.filter((row) => row.target === target);
  const keepFor = (target: string) => strongest(about(target), KEEP_ORDER);
  const unreadableAbout = (target: string) => about(target).some((row) => row.reading.kind === "unreadable");
  const doubted = (target: string) => keepFor(target) !== null || unreadableAbout(target);
  const replaces = (row: ReadRow) => {
    const basis = givenBasis(row);
    return row.target !== null && basis !== null && isReplacementBasis(basis);
  };

  // 1. A clear replacement.
  const passedOver: string[] = [];
  for (const row of rows) {
    if (!replaces(row)) continue;
    const target = row.target!;
    if (!doubted(target)) return strongest(about(target), REPLACEMENT_ORDER);
    if (!passedOver.includes(target)) passedOver.push(target);
  }

  // 2. A stated keep beats a replacement of its pair: uncertain first.
  const keeps = passedOver.map(keepFor).filter((keep): keep is SupersessionHit => keep !== null);
  const kept = keeps.find((keep) => keep.basis === "uncertain") ?? keeps[0];
  if (kept) return kept;

  // 3. The first row whose basis can be read decides.
  const first = rows.find((row) => row.reading.kind !== "unreadable");
  if (!first || first.target === null) return null;
  const keep = keepFor(first.target);
  if (keep) return keep;
  if (unreadableAbout(first.target) || first.reading.kind !== "missing") return null;
  // The reason: the first usable one among the rows about this old fact that give no basis.
  const reasonRow =
    about(first.target).find((row) => row.reading.kind === "missing" && usableReason(row.reason) !== null) ?? first;
  return { existingId: first.target, reason: reasonRow.reason, basis: undefined };
}

/**
 * The same rule for an MCP client's single-object reply
 * (`{existingFactId, reason, basis}` or null): an answer only when the object
 * names an allowed fact and its basis is one the store knows or none at all;
 * a basis that cannot be read, and every other parsed value, is "none".
 */
export function samplingSupersessionVerdict(
  parsed: unknown,
  allowed: (id: string) => boolean,
): SupersessionHit | null {
  if (!isObject(parsed)) return null;
  const id = parsed.existingFactId;
  if (typeof id !== "string" || id === "" || !allowed(id)) return null;
  const reading = readSupersessionBasis(parsed.basis);
  if (reading.kind === "unreadable") return null;
  return {
    existingId: id,
    reason: parsed.reason,
    basis: reading.kind === "given" ? reading.basis : undefined,
  };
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
