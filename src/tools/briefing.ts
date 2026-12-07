/**
 * The session-start briefing: a budgeted, honest bootstrap.
 *
 * Search only retrieves what the conversation's cues evoke: a question about
 * dinner does not evoke a stored shellfish allergy, because recall depends on
 * the cue overlapping how the fact was encoded. The briefing is the
 * cue-independent floor: the facts that should shape replies whatever the
 * cues are — the store's most important facts, unresolved conflicts, the last
 * consolidation, what changed recently. Everything else is for cued search.
 * The limit is capacity: what is loaded at the start costs tokens in every
 * conversation and competes with the work for the context window.
 *
 * So the briefing is:
 * - bounded by one approximate token budget (`briefing.max_tokens`);
 * - filled in order: key facts first, up to 60% of the budget; then open
 *   threads, the last consolidation and recent knowledge, each started only
 *   if its heading and first item fit;
 * - honest about what it left out ("N more facts are stored");
 * - actionable: a fact the assistant should hedge or check says so;
 * - stable: the same store yields the same text, so client prompt caching
 *   works.
 *
 * Tokens are estimated as characters / 4, a Latin-script estimate: CJK and
 * other scripts run at fewer characters per token, so the real count can be
 * higher. Approximate and model-agnostic on purpose: no tokenizer dependency.
 */

import type { Db } from "../db/connection.js";
import type { Fact } from "../types/data.js";
import { currencyClause } from "../db/facts.js";
import { briefingOpenThreads, getLatestSummarised } from "../db/consolidations.js";
import { keyFacts } from "../search/key-facts.js";
import { assertAs } from "../intelligence/credence.js";
import { conditionsFor, withCondition } from "../db/fact-checks.js";
import {
  briefingConflictPairs,
  openConflictsFor,
  type OpenConflictPair,
} from "../db/open-conflicts.js";
import { BRIEFING_HEADING } from "../identity.js";
import { ASSERT_AS_RULE, BRIEFING_CONFLICT_LEGEND } from "./assert-rule.js";

/** Shipped default for `briefing.max_tokens`. */
export const DEFAULT_BRIEFING_TOKENS = 1200;
/** Accepted range when the briefing is on. 0 turns it off. */
export const MIN_BRIEFING_TOKENS = 200;
export const MAX_BRIEFING_TOKENS = 16000;
/** The estimate: characters per token. Approximate on purpose. */
export const CHARS_PER_TOKEN = 4;

/** One fact is never longer than this in the briefing. */
const ITEM_MAX_CHARS = 280;
/** The last consolidation's summary is clipped to this. */
const SUMMARY_MAX_CHARS = 600;
/** Open threads shown at most. */
const THREADS_MAX = 3;
/** Of those, open conflicts at most: they last until settled. */
const CONFLICTS_MAX = 2;
/** Each side of a conflict line, so two sides and two ids fit one item. */
const CONFLICT_SIDE_CHARS = 80;

/** One open conflict: both statements and both ids, for check_fact. */
function conflictLine(pair: OpenConflictPair): string {
  const side = (s: { id: string; content: string }) =>
    `"${clip(s.content, CONFLICT_SIDE_CHARS)}" (id ${s.id})`;
  return `- ${side(pair.older)} vs ${side(pair.newer)}`;
}
/** Recent facts considered (before removing those already shown). */
const RECENT_POOL = 40;
/**
 * Key facts may use at most this share of the briefing budget, so open
 * threads, the last consolidation and recent knowledge still get room. Key
 * facts and recent facts come from the same store; without a share, key
 * facts would fill the budget and the later sections would never appear.
 */
const KEY_FACTS_SHARE = 0.6;
/** The profile resource gets this many times the briefing budget. */
const PROFILE_BUDGET_FACTOR = 2;

const CURRENT = currencyClause().sql;

let invalidBudgetNoticeShown = false;

/**
 * The budget a store asked for. 0 is off. A number outside 200–16,000 is
 * clamped to the nearest end (and rounded), so the store gets as close to
 * what it asked as the range allows: asking for 100 gives 200, not the
 * default. Anything that is not a number keeps the default. Either case says
 * so once on stderr.
 */
export function resolveBriefingTokens(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_BRIEFING_TOKENS;
  // A blank string is not 0: it must not turn the briefing off unannounced.
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : NaN;
  if (!Number.isFinite(n) || n < 0) {
    noticeOnce(`is not a number of tokens; using ${DEFAULT_BRIEFING_TOKENS}`);
    return DEFAULT_BRIEFING_TOKENS;
  }
  if (n === 0) return 0;
  const clamped = Math.min(MAX_BRIEFING_TOKENS, Math.max(MIN_BRIEFING_TOKENS, Math.round(n)));
  if (clamped !== n) {
    noticeOnce(`must be 0 (off) or a whole number from ${MIN_BRIEFING_TOKENS} to ${MAX_BRIEFING_TOKENS}; using ${clamped}`);
  }
  return clamped;
}

function noticeOnce(detail: string): void {
  if (invalidBudgetNoticeShown) return;
  invalidBudgetNoticeShown = true;
  console.error(`[facthouse] config.json: briefing.max_tokens ${detail}.`);
}

/** Estimated tokens for a piece of text. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  // By code point, so a character outside the BMP is never split in half.
  const points = Array.from(flat);
  let out = "";
  for (const p of points) {
    if (out.length + p.length > max - 1) break;
    out += p;
  }
  return `${out.trimEnd()}…`;
}

/**
 * A fact as a bullet. A fact that is not "state" carries its assert_as word
 * and its id, so a client can check it and report the answer with
 * check_fact. Firm facts stay bare: the common case costs nothing.
 */
export function factBullet(
  f: Pick<Fact, "id" | "content" | "confidence">,
  openConflict = false,
): string {
  const band = assertAs(f.confidence, openConflict);
  const marker = band === "state" ? "" : ` (${band}; id ${f.id})`;
  return `- ${clip(f.content, ITEM_MAX_CHARS)}${marker}`;
}

/** Shown only when a marked fact is shown. The rule is the one search uses. */
const LEGEND =
  `A fact marked (hedge) or (ask) says how to use it: ${ASSERT_AS_RULE} ` +
  `Use the id shown with the fact.`;

async function countCurrent(db: Db): Promise<number> {
  const row = (await db
    .prepare(`SELECT COUNT(*) AS n FROM facts WHERE ${CURRENT}`)
    .get()) as { n: number | string } | undefined;
  return Number(row?.n ?? 0);
}

async function recentFacts(db: Db): Promise<Fact[]> {
  const rows = (await db
    .prepare(
      `SELECT * FROM facts WHERE ${CURRENT}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .all(RECENT_POOL)) as Array<Omit<Fact, "is_latest"> & { is_latest: number }>;
  return rows.map((row) => ({ ...row, is_latest: row.is_latest === 1 }));
}

/** Text appended under a byte budget. `add` returns false when it would not fit. */
class Budget {
  private parts: string[] = [];
  private used = 0;
  constructor(private readonly limit: number) {}
  fits(text: string): boolean {
    return this.used + text.length + 1 <= this.limit;
  }
  add(text: string): boolean {
    if (!this.fits(text)) return false;
    this.parts.push(text);
    this.used += text.length + 1;
    return true;
  }
  /** Add even when over the limit: used only for the first key fact. */
  force(text: string): void {
    this.parts.push(text);
    this.used += text.length + 1;
  }
  /** Put text right after the first part (the heading); room was reserved. */
  insertAfterHeading(text: string): void {
    this.parts.splice(1, 0, text);
    this.used += text.length + 1;
  }
  get text(): string {
    return this.parts.join("\n") + "\n";
  }
}

export interface ComposedBriefing {
  text: string;
  /** Key facts shown, and current facts in the store. */
  keyShown: number;
  keyTotal: number;
  maxTokens: number;
}

/** The text when the store turned the briefing off. */
export function briefingOffText(): string {
  return (
    `${BRIEFING_HEADING}\n\nThe briefing is off for this store ` +
    `(briefing.max_tokens is 0). Use search_knowledge when a topic comes up.\n`
  );
}

/**
 * Compose the briefing under `maxTokens`. `emptyNextStep` is the text for a
 * store with no integrated facts (it explains how to get some).
 */
export async function composeBriefing(
  db: Db,
  maxTokens: number,
  emptyNextStep: () => Promise<string>,
): Promise<ComposedBriefing> {
  if (maxTokens === 0) {
    return { text: briefingOffText(), keyShown: 0, keyTotal: await countCurrent(db), maxTokens };
  }
  const limit = maxTokens * CHARS_PER_TOKEN;
  const keyTotal = await countCurrent(db);
  if (keyTotal === 0) {
    const text = `${BRIEFING_HEADING}\n\n## Key facts\n\n${await emptyNextStep()}\n`;
    return { text, keyShown: 0, keyTotal, maxTokens };
  }

  // Enough candidates to fill the largest budget with short facts.
  const pool = await keyFacts(db, Math.min(500, Math.ceil(limit / 40) + 1));
  const recent = await recentFacts(db);
  const last = await getLatestSummarised(db);

  // Room for the legend is reserved when any candidate could be marked; the
  // legend itself is printed only if a marked fact is actually shown.
  // A fact in an open conflict the user has not settled is at most hedge.
  const conflicts = await openConflictsFor(
    db,
    [...pool, ...recent].map((f) => f.id),
  );
  const floored = (f: Pick<Fact, "id">): boolean => conflicts.get(f.id)?.floor ?? false;
  const band = (f: Fact) => assertAs(f.confidence, floored(f));
  // A fact the user said holds only in a stated situation is shown with it.
  const conditions = await conditionsFor(
    db,
    [...pool, ...recent].map((f) => f.id),
  );
  const line = (f: Fact): string =>
    factBullet({ ...f, content: withCondition(f.content, conditions.get(f.id)) }, floored(f));
  const mayMark = [...pool, ...recent].some((f) => band(f) !== "state");
  const legendText = `\n${LEGEND}`;
  const footerFor = (n: number) =>
    `\n${n} more ${n === 1 ? "fact is" : "facts are"} stored; search for them when a topic comes up.`;
  // Reserve room for the footer so it always fits.
  const reserve = footerFor(keyTotal).length + 1;

  const out = new Budget(limit - reserve - (mayMark ? legendText.length + 1 : 0));
  out.force(BRIEFING_HEADING);
  let marked = false;
  const bullet = (f: Fact): void => {
    if (band(f) !== "state") marked = true;
  };

  // 1. Key facts, up to their share. The first is always shown.
  const shown = new Set<string>();
  out.add("\n## Key facts\n");
  const keyLimit = Math.floor(limit * KEY_FACTS_SHARE);
  let keyChars = 0;
  for (const fact of pool) {
    const text = line(fact);
    if (shown.size === 0) out.force(text);
    else if (keyChars + text.length + 1 > keyLimit || !out.add(text)) break;
    // Count the mark only once the line is actually shown.
    bullet(fact);
    keyChars += text.length + 1;
    shown.add(fact.id);
  }

  // 2. Open threads: open conflicts first (state, oldest first, so none can
  // starve), then the narrative threads of the latest summary.
  const conflictPairs = await briefingConflictPairs(db);
  const conflictLines = conflictPairs.slice(0, CONFLICTS_MAX).map(conflictLine);
  const narrative = await briefingOpenThreads(db, last);
  const allThreads = conflictPairs.length + narrative.length;
  const narrativeLines = narrative.map((t) => `- ${clip(t, ITEM_MAX_CHARS)}`);
  const threads = [...conflictLines, ...narrativeLines].slice(0, THREADS_MAX);
  if (threads.length) {
    // A conflict line is never shown without its legend: the legend is what
    // says not to open with it. If both do not fit, conflicts are left out.
    const withConflicts =
      conflictLines.length > 0 &&
      out.fits(`\n## Open threads\n\n${threads[0]!}\n${BRIEFING_CONFLICT_LEGEND}`);
    const lines = withConflicts ? threads : narrativeLines.slice(0, THREADS_MAX);
    if (lines.length && out.fits(`\n## Open threads\n\n${lines[0]!}`)) {
      out.add("\n## Open threads\n");
      const legendRoom = withConflicts ? BRIEFING_CONFLICT_LEGEND.length + 1 : 0;
      let n = 0;
      for (const t of lines) {
        if (!out.fits(`${t}${" ".repeat(legendRoom)}`) || !out.add(t)) break;
        n += 1;
      }
      if (withConflicts) out.add(BRIEFING_CONFLICT_LEGEND);
      const more = allThreads - n;
      if (more > 0) out.add(`- +${more} more open ${more === 1 ? "thread" : "threads"}`);
    }
  }

  // 3. The last consolidation, dated.
  if (last?.summary) {
    const heading = `\n## Last consolidation (${last.created_at.slice(0, 10)})\n`;
    const body = clip(last.summary, SUMMARY_MAX_CHARS);
    if (out.fits(`${heading}\n${body}`)) {
      out.add(heading);
      out.add(body);
    }
  }

  // 4. Recent knowledge not already shown.
  const fresh = recent.filter((f) => !shown.has(f.id));
  if (fresh.length) {
    const first = line(fresh[0]!);
    if (out.fits(`\n## Recent knowledge\n\n${first}`)) {
      out.add("\n## Recent knowledge\n");
      for (const fact of fresh) {
        if (!out.add(line(fact))) break;
        bullet(fact);
      }
    }
  }

  if (marked) out.insertAfterHeading(legendText);
  let text = out.text;
  const left = keyTotal - shown.size;
  if (left > 0) text += footerFor(left).slice(1) + "\n";
  return { text, keyShown: shown.size, keyTotal, maxTokens };
}

/**
 * `memory://profile`: key facts only, under a larger budget (a user attaches
 * it on purpose), never the whole store.
 */
export async function composeProfile(
  db: Db,
  maxTokens: number,
  emptyNextStep: () => Promise<string>,
): Promise<string> {
  if (maxTokens === 0) {
    return `# Key facts\n\nThe briefing is off for this store (briefing.max_tokens is 0). Use search_knowledge.\n`;
  }
  const limit = maxTokens * PROFILE_BUDGET_FACTOR * CHARS_PER_TOKEN;
  const total = await countCurrent(db);
  if (total === 0) return `# Key facts\n\n${await emptyNextStep()}\n`;
  const pool = await keyFacts(db, Math.min(1000, Math.ceil(limit / 40) + 1));
  const footer = (n: number) =>
    `\n${n} more ${n === 1 ? "fact is" : "facts are"} stored; search for them when a topic comes up.`;
  const out = new Budget(limit - footer(total).length - 1);
  out.force("# Key facts\n");
  let shown = 0;
  const conflicts = await openConflictsFor(
    db,
    pool.map((f) => f.id),
  );
  const conditions = await conditionsFor(
    db,
    pool.map((f) => f.id),
  );
  for (const fact of pool) {
    const line = factBullet(
      { ...fact, content: withCondition(fact.content, conditions.get(fact.id)) },
      conflicts.get(fact.id)?.floor ?? false,
    );
    if (shown === 0) out.force(line);
    else if (!out.add(line)) break;
    shown += 1;
  }
  let text = out.text;
  if (total - shown > 0) text += footer(total - shown).slice(1) + "\n";
  return text;
}
