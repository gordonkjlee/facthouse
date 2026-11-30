/**
 * The session-start briefing: a budgeted, honest bootstrap.
 *
 * A conversation starts with no cue, so search (which is cue-driven) cannot
 * help with the first reply. The briefing is the cue-less floor: what the
 * assistant must know before it answers — the store's most important facts,
 * unresolved conflicts, the last consolidation, what changed recently. All
 * else is for retrieval, cued by the conversation. Loading more at the start
 * costs tokens in every conversation and crowds the window the work needs.
 *
 * So the briefing is:
 * - bounded by one approximate token budget (`briefing.max_tokens`);
 * - filled in a fixed priority order, lower sections dropped before higher
 *   ones are cut;
 * - honest about what it left out ("N more key facts are stored");
 * - actionable: a fact the assistant should hedge or check says so;
 * - stable: the same store yields the same text, so client prompt caching
 *   works.
 *
 * Tokens are estimated as characters / 4. That is approximate and
 * model-agnostic on purpose: no tokenizer dependency.
 */

import type { Db } from "../db/connection.js";
import type { Fact } from "../types/data.js";
import { currencyClause } from "../db/facts.js";
import { getLatestSummarised } from "../db/consolidations.js";
import { keyFacts } from "../search/key-facts.js";
import { assertAs } from "../intelligence/credence.js";
import { BRIEFING_HEADING } from "../identity.js";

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
 * The budget a store asked for. 0 is off; an integer from MIN to MAX is the
 * budget; anything else falls back to the default with a one-time notice,
 * the same way a malformed config file falls back.
 */
export function resolveBriefingTokens(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_BRIEFING_TOKENS;
  const ok =
    typeof value === "number" &&
    Number.isInteger(value) &&
    (value === 0 || (value >= MIN_BRIEFING_TOKENS && value <= MAX_BRIEFING_TOKENS));
  if (ok) return value as number;
  if (!invalidBudgetNoticeShown) {
    invalidBudgetNoticeShown = true;
    console.error(
      `[facthouse] config.json: briefing.max_tokens must be 0 (off) or a whole ` +
        `number from ${MIN_BRIEFING_TOKENS} to ${MAX_BRIEFING_TOKENS}. Using ` +
        `${DEFAULT_BRIEFING_TOKENS}.`,
    );
  }
  return DEFAULT_BRIEFING_TOKENS;
}

/** Estimated tokens for a piece of text. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** A fact as a bullet, with how to use it when that is not "state". */
export function factBullet(f: Pick<Fact, "content" | "confidence">): string {
  const band = assertAs(f.confidence);
  const marker = band === "hedge" ? " (hedge)" : band === "ask" ? " (ask first)" : "";
  return `- ${clip(f.content, ITEM_MAX_CHARS)}${marker}`;
}

const LEGEND =
  "(hedge) means present it as something you were told; (ask first) means " +
  "check with the user before relying on it.";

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

  const anyMarker = [...pool, ...recent].some((f) => assertAs(f.confidence) !== "state");
  const footerFor = (n: number) =>
    `\n${n} more key ${n === 1 ? "fact is" : "facts are"} stored; search for them when a topic comes up.`;
  // Reserve room for the footer so it always fits.
  const reserve = footerFor(keyTotal).length + 1;

  const out = new Budget(limit - reserve);
  out.force(BRIEFING_HEADING);
  if (anyMarker) out.add(`\n${LEGEND}`);

  // 1. Key facts, up to their share. The first is always shown.
  const shown = new Set<string>();
  out.add("\n## Key facts\n");
  const keyLimit = Math.floor(limit * KEY_FACTS_SHARE);
  let keyChars = 0;
  for (const fact of pool) {
    const line = factBullet(fact);
    if (shown.size === 0) out.force(line);
    else if (keyChars + line.length + 1 > keyLimit || !out.add(line)) break;
    keyChars += line.length + 1;
    shown.add(fact.id);
  }

  // 2. Open threads.
  const threads = (last?.open_threads ?? []).slice(0, THREADS_MAX);
  if (threads.length) {
    const first = `- ${clip(threads[0]!, ITEM_MAX_CHARS)}`;
    if (out.fits(`\n## Open threads\n\n${first}`)) {
      out.add("\n## Open threads\n");
      for (const t of threads) if (!out.add(`- ${clip(t, ITEM_MAX_CHARS)}`)) break;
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
    const first = factBullet(fresh[0]!);
    if (out.fits(`\n## Recent knowledge\n\n${first}`)) {
      out.add("\n## Recent knowledge\n");
      for (const fact of fresh) {
        if (!out.add(factBullet(fact))) break;
      }
    }
  }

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
    `\n${n} more key ${n === 1 ? "fact is" : "facts are"} stored; search for them when a topic comes up.`;
  const out = new Budget(limit - footer(total).length - 1);
  out.force("# Key facts\n");
  let shown = 0;
  for (const fact of pool) {
    const line = factBullet(fact);
    if (shown === 0) out.force(line);
    else if (!out.add(line)) break;
    shown += 1;
  }
  let text = out.text;
  if (total - shown > 0) text += footer(total - shown).slice(1) + "\n";
  return text;
}
