/**
 * Optional windowed cap on billed intelligence. Unset = unlimited.
 * Tokens are not bytes — do not import parseDiskBudget.
 */

import type { Db } from "../db/connection.js";
import type { IntelligenceConfig } from "../types/config.js";
import type { StageUsage, StoredIntelligenceRun } from "./usage.js";
import { count } from "../cli/plural.js";

const bound = new WeakMap<object, ParsedTokenBudget>();

export const BILLED_PROVIDERS = ["cli", "sampling", "api"] as const;
export type BilledProvider = (typeof BILLED_PROVIDERS)[number];

export const TOKEN_WINDOWS = ["hour", "day", "week", "month"] as const;
export type TokenWindow = (typeof TOKEN_WINDOWS)[number];

export const TOKEN_WINDOW_MS: Record<TokenWindow, number> = {
  hour: 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  month: 30 * 24 * 60 * 60 * 1000,
};

export const TOKEN_WINDOW_LABEL: Record<TokenWindow, string> = {
  hour: "last hour",
  day: "last 24 hours",
  week: "last 7 days",
  month: "last 30 days",
};

/** Name of the cap itself, not the lookback that fills it. */
export const TOKEN_WINDOW_CAP: Record<TokenWindow, string> = {
  hour: "hourly cap",
  day: "daily cap",
  week: "weekly cap",
  month: "monthly cap",
};

/** Display name for a billed provider. `cli` is the CLI, not the letters c-l-i. */
export function billedProviderName(provider: string): string {
  if (provider === "cli") return "CLI";
  if (provider === "api") return "API";
  return provider;
}

/** "for the CLI" / "for sampling" — remaining-room sentences. */
export function forBilledProvider(provider: string): string {
  if (provider === "cli" || provider === "api") {
    return `for the ${billedProviderName(provider)}`;
  }
  return `for ${provider}`;
}

/** "CLI weekly cap" — remaining is room under this rolling cap. */
export function billedCapName(provider: string, scale: TokenWindow): string {
  return `${billedProviderName(provider)} ${TOKEN_WINDOW_CAP[scale]}`;
}

/** When oldest billed usage in the window ages out (UTC, en-GB). */
export function formatResetAt(iso: string, now = new Date()): string {
  const t = new Date(iso);
  const soon = t.getTime() - now.getTime() < 36 * 60 * 60 * 1000;
  return t.toLocaleString("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    ...(soon
      ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" as const }
      : {}),
  });
}

export function tokenBudgetUsageLead(opts: {
  provider: string;
  scale: TokenWindow;
  used: number;
  remaining: number;
  cap: number;
  resets_at: string | null;
  /** Clock for the 36h "show the time" rule. Tests freeze this. */
  now?: Date;
}): { lead: string; detail: string } {
  const capName = billedCapName(opts.provider, opts.scale);
  const lead =
    `${formatTokenCount(opts.used)} used · ${formatTokenCount(opts.remaining)} remaining`;
  const reset = opts.resets_at
    ? ` · resets ${formatResetAt(opts.resets_at, opts.now)}`
    : "";
  return {
    lead,
    detail: `${formatTokenCount(opts.cap)} ${capName}${reset}`,
  };
}

/**
 * One sentence for a run that stopped because the cap was reached. An
 * extract stop counts the lines still unexamined; an integrate stop between
 * batches (`factsWaiting` set) says integrate stopped part-way and counts the
 * facts still waiting.
 */
export function formatBudgetStopLine(
  stop: {
    provider: string;
    scale: TokenWindow;
    used: number;
    cap: number;
    resetsAt: string | null;
    eventsUnexamined: number;
    factsWaiting?: number;
    unmetered?: boolean;
    legacy?: boolean;
  },
  now = new Date(),
): string {
  const partWay = stop.factsWaiting !== undefined;
  const waiting = partWay
    ? `${count(stop.factsWaiting!, "fact")} still waiting`
    : `${count(stop.eventsUnexamined, "line")} still unexamined`;
  const lead = partWay ? "Integrate stopped part-way at the token budget." : "Stopped at the token budget.";
  if (stop.unmetered && isBilledProvider(stop.provider)) {
    const sentence = tokenBudgetBreachMessage(
      {
        provider: stop.provider,
        scale: stop.scale,
        used: stop.used,
        cap: stop.cap,
        resets_at: stop.resetsAt,
        unmetered: true,
        refusing: stop.used >= stop.cap,
        legacy: stop.legacy === true,
      },
      now,
    );
    // The provider could not be checked: no "at the token budget" claim.
    return partWay ? `Integrate stopped part-way. ${sentence} ${waiting}.` : `${sentence} ${waiting}.`;
  }
  const copy = tokenBudgetUsageLead({
    provider: stop.provider,
    scale: stop.scale,
    used: stop.used,
    remaining: Math.max(0, stop.cap - stop.used),
    cap: stop.cap,
    resets_at: stop.resetsAt,
    now,
  });
  return `${lead} ${copy.lead}. ${copy.detail}. ${waiting}.`;
}

const SUFFIX: Record<string, number> = { k: 1_000, m: 1_000_000, g: 1_000_000_000 };

export class TokenBudgetError extends Error {
  readonly code = "TOKEN_BUDGET";
  constructor(message: string) {
    super(message);
    this.name = "TokenBudgetError";
  }
}

export type ParsedProviderWindows = Partial<Record<TokenWindow, number>>;
export type ParsedTokenBudget = Partial<Record<BilledProvider, ParsedProviderWindows>>;

export interface TokenWindowUse {
  scale: TokenWindow;
  used: number;
  cap: number;
  remaining: number;
  /**
   * When this window, at its cap, is under it again: the oldest rows carrying
   * this provider's tokens leave it one by one until the rest are below the
   * cap. Null while the window has room.
   */
  resets_at: string | null;
}

export interface ProviderBudgetReport {
  windows: TokenWindowUse[];
  /**
   * A row inside this provider's longest configured window has a stage of
   * this provider that reported no token count.
   */
  unmetered: boolean;
  /** When the newest such row leaves the longest window. Null when not unmetered. */
  unmetered_until: string | null;
}

export interface TokenBudgetReport {
  providers: Partial<Record<BilledProvider, ProviderBudgetReport>>;
  how_to: string;
  tightest: TokenWindowUse & { provider: BilledProvider } | null;
}

export interface TokenBudgetVerdict {
  skip: boolean;
  reason?: string;
  report: TokenBudgetReport;
}

/**
 * Why a provider is refused, and until when. `scale`/`used`/`cap` are the
 * governing window's: the refusing window whose reset is latest, else (only
 * unmetered) the longest configured window. `resets_at` is the later of every
 * refusing window's reset and `unmetered_until`.
 */
export interface TokenBudgetBreach {
  provider: BilledProvider;
  scale: TokenWindow;
  used: number;
  cap: number;
  resets_at: string | null;
  /** A billed call in the longest window did not report tokens. */
  unmetered: boolean;
  /** At least one window is at its cap. */
  refusing: boolean;
  /**
   * The newest unmetered row has this provider's stage without an
   * `uncounted` key (an older engine's row, or sampling).
   */
  legacy: boolean;
}

export const TOKEN_BUDGET_HOW_TO =
  "To cap billed calls (extract, integrate and the CLI fallback), add to config.json in this store's data directory:\n" +
  '"intelligence": { "token_budget": { "cli": { "week": "10M" } } }\n' +
  "hour, day, week, and month are rolling. Omit a scale to leave it unlimited. " +
  "Then run consolidate as usual.";

export const TOKEN_BUDGET_HOW_TO_SET =
  "Edit token_budget in this store's config.json.";

export function isBilledProvider(value: string): value is BilledProvider {
  return (BILLED_PROVIDERS as readonly string[]).includes(value);
}

export function parseTokenCount(value: unknown): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
      throw new TokenBudgetError(tokenBudgetInvalidMessage(value));
    }
    return value;
  }
  if (typeof value !== "string") {
    throw new TokenBudgetError(tokenBudgetInvalidMessage(value));
  }
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?\s*(b|kb|mb|gb|tb)$/i.test(trimmed)) {
    throw new TokenBudgetError(
      `Invalid intelligence.token_budget ${JSON.stringify(value)}. ` +
        `Token caps use k/M/G (thousands of tokens), not disk units.`,
    );
  }
  const m = trimmed.match(/^(\d+(?:\.\d+)?)\s*([kmg])?$/i);
  if (!m) throw new TokenBudgetError(tokenBudgetInvalidMessage(value));
  const n = Number(m[1]);
  const mul = m[2] ? SUFFIX[m[2].toLowerCase()]! : 1;
  const tokens = Math.round(n * mul);
  if (!Number.isFinite(tokens) || tokens <= 0) {
    throw new TokenBudgetError(tokenBudgetInvalidMessage(value));
  }
  return tokens;
}

export function tokenBudgetInvalidMessage(value: unknown): string {
  return (
    `Invalid intelligence.token_budget ${JSON.stringify(value)}. ` +
    `Use an object like { "cli": { "week": "10M" } }, or omit it for unlimited.`
  );
}

export function parseTokenBudget(value: unknown): ParsedTokenBudget | null {
  if (value == null || value === "") return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TokenBudgetError(tokenBudgetInvalidMessage(value));
  }
  const raw = value as Record<string, unknown>;
  const out: ParsedTokenBudget = {};
  for (const [key, body] of Object.entries(raw)) {
    if (key === "http") continue;
    if (!isBilledProvider(key)) {
      throw new TokenBudgetError(tokenBudgetInvalidMessage(value));
    }
    if (body == null || body === "") continue;
    if (typeof body !== "object" || Array.isArray(body)) {
      throw new TokenBudgetError(tokenBudgetInvalidMessage(value));
    }
    const windows: ParsedProviderWindows = {};
    for (const [scale, count] of Object.entries(body as Record<string, unknown>)) {
      if (!(TOKEN_WINDOWS as readonly string[]).includes(scale)) {
        throw new TokenBudgetError(tokenBudgetInvalidMessage(value));
      }
      if (count == null || count === "") continue;
      windows[scale as TokenWindow] = parseTokenCount(count);
    }
    if (Object.keys(windows).length > 0) out[key] = windows;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000_000 && n % 1_000_000_000 === 0) return `${n / 1_000_000_000}G`;
  if (n >= 1_000_000 && n % 1_000_000 === 0) return `${n / 1_000_000}M`;
  if (n >= 10_000_000) return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 0 : 1)}M`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

/**
 * A stage that reported no token count. With the `uncounted` key (written
 * only on CLI stages, only from 1) the key decides. Without it — judged per
 * stage — the legacy rule: calls but no token field at all. That is how rows
 * older engines wrote, and sampling (which never reports tokens), stay
 * fail-closed.
 */
export function stageIsUnmetered(stage: StageUsage): boolean {
  if (stage.uncounted !== undefined) return stage.uncounted >= 1;
  return stage.calls >= 1 && stage.input_tokens == null && stage.output_tokens == null;
}

/** One stored row as one provider sees it: only that provider's stages count. */
interface ProviderRowPart {
  atMs: number;
  created_at: string;
  tokens: number;
  billed: boolean;
  unmetered: boolean;
  /** An unmetered stage of this provider has no `uncounted` key. */
  legacy: boolean;
}

function partOfProvider(run: StoredIntelligenceRun, provider: BilledProvider): ProviderRowPart {
  let tokens = 0;
  let billed = false;
  let unmetered = false;
  let legacy = false;
  for (const stage of Object.values(run.usage.stages)) {
    if (stage.provider !== provider) continue;
    billed = true;
    if (stageIsUnmetered(stage)) {
      unmetered = true;
      if (stage.uncounted === undefined) legacy = true;
    }
    tokens += (stage.input_tokens ?? 0) + (stage.output_tokens ?? 0);
  }
  const t = Date.parse(run.created_at);
  return { atMs: Number.isFinite(t) ? t : 0, created_at: run.created_at, tokens, billed, unmetered, legacy };
}

/** Whether the newest unmetered row of a provider report is a legacy one. Not on the wire. */
const legacyUnmetered = new WeakMap<ProviderBudgetReport, boolean>();

export function longestWindowMs(windows: ParsedProviderWindows): number {
  let max = 0;
  for (const scale of TOKEN_WINDOWS) {
    if (windows[scale] != null) max = Math.max(max, TOKEN_WINDOW_MS[scale]);
  }
  return max;
}

export function evaluateTokenBudget(
  runs: StoredIntelligenceRun[],
  budget: ParsedTokenBudget | null,
  now = new Date(),
): TokenBudgetReport {
  const providers: TokenBudgetReport["providers"] = {};
  let tightest: TokenBudgetReport["tightest"] = null;
  let tightestRatio = Number.POSITIVE_INFINITY;
  if (budget) {
    const nowMs = now.getTime();
    for (const provider of BILLED_PROVIDERS) {
      const windows = budget[provider];
      if (!windows) continue;
      // Everything below is this provider's: its stages, its tokens, its
      // configured windows. A row may hold stages of several providers.
      const parts = runs
        .map((run) => partOfProvider(run, provider))
        .filter((p) => p.billed)
        .sort((a, b) => a.atMs - b.atMs);
      const longest = longestWindowMs(windows);
      let newestUnmetered: ProviderRowPart | null = null;
      for (const part of parts) {
        if (part.atMs < nowMs - longest || !part.unmetered) continue;
        if (!newestUnmetered || part.atMs >= newestUnmetered.atMs) newestUnmetered = part;
      }
      const unmetered = newestUnmetered !== null;
      const unmetered_until = newestUnmetered
        ? new Date(newestUnmetered.atMs + longest).toISOString()
        : null;
      const uses: TokenWindowUse[] = [];
      for (const scale of TOKEN_WINDOWS) {
        const cap = windows[scale];
        if (cap == null) continue;
        const span = TOKEN_WINDOW_MS[scale];
        const inside = parts.filter((p) => p.atMs >= nowMs - span);
        const used = inside.reduce((n, p) => n + p.tokens, 0);
        const remaining = Math.max(0, cap - used);
        // At the cap: the oldest rows carrying tokens leave first; the window
        // is under its cap again once the rest are below it.
        let resets_at: string | null = null;
        if (used >= cap) {
          let left = used;
          for (const p of inside) {
            if (p.tokens <= 0) continue;
            left -= p.tokens;
            if (left < cap) {
              resets_at = new Date(p.atMs + span).toISOString();
              break;
            }
          }
        }
        const row: TokenWindowUse = { scale, used, cap, remaining, resets_at };
        uses.push(row);
        const ratio = cap > 0 ? remaining / cap : 0;
        if (ratio < tightestRatio) {
          tightestRatio = ratio;
          tightest = { ...row, provider };
        }
      }
      if (uses.length) {
        const slice: ProviderBudgetReport = { windows: uses, unmetered, unmetered_until };
        legacyUnmetered.set(slice, newestUnmetered?.legacy === true);
        providers[provider] = slice;
      }
    }
  }
  const anyCap = Object.keys(providers).length > 0;
  return {
    providers,
    how_to: anyCap ? TOKEN_BUDGET_HOW_TO_SET : TOKEN_BUDGET_HOW_TO,
    tightest,
  };
}

/**
 * Whether this provider is refused, and until when. The one owner of the
 * refusal rule: the start gate, the in-run check, stats and the stop line all
 * read it. Null when no window is at its cap and the provider is metered.
 */
export function breachForProvider(
  report: TokenBudgetReport,
  provider: string,
): TokenBudgetBreach | null {
  if (!isBilledProvider(provider)) return null;
  const slice = report.providers[provider];
  if (!slice || slice.windows.length === 0) return null;
  const refusing = slice.windows.filter((w) => w.used >= w.cap);
  if (refusing.length === 0 && !slice.unmetered) return null;
  // Governing window: the refusing one that clears last (ties go to the
  // longer, listed later); if none refuses, the longest configured window.
  let governing = refusing[0] ?? slice.windows[0]!;
  if (refusing.length > 0) {
    for (const w of refusing) {
      if ((w.resets_at ?? "") >= (governing.resets_at ?? "")) governing = w;
    }
  } else {
    for (const w of slice.windows) {
      if (TOKEN_WINDOW_MS[w.scale] >= TOKEN_WINDOW_MS[governing.scale]) governing = w;
    }
  }
  let resets: string | null = null;
  const later = (t: string | null) => {
    if (t && (!resets || Date.parse(t) > Date.parse(resets))) resets = t;
  };
  for (const w of refusing) later(w.resets_at);
  if (slice.unmetered) later(slice.unmetered_until);
  return {
    provider,
    scale: governing.scale,
    used: governing.used,
    cap: governing.cap,
    resets_at: resets,
    unmetered: slice.unmetered,
    refusing: refusing.length > 0,
    legacy: slice.unmetered && legacyUnmetered.get(slice) === true,
  };
}

export function verdictForProvider(
  report: TokenBudgetReport,
  provider: string,
): TokenBudgetVerdict {
  const breach = breachForProvider(report, provider);
  if (!breach) return { skip: false, report };
  return { skip: true, reason: tokenBudgetBreachMessage(breach), report };
}

/**
 * The provider sentence for a refusal: why billed calls of this provider are
 * refused, until when, and the way out. Names no step (the caller says which
 * step did not run) and no command.
 */
export function tokenBudgetBreachMessage(
  breach: Pick<TokenBudgetBreach, "provider" | "scale" | "used" | "cap" | "resets_at" | "unmetered" | "refusing" | "legacy">,
  now = new Date(),
): string {
  const name = billedProviderName(breach.provider);
  const key = `intelligence.token_budget.${breach.provider}`;
  const when = breach.resets_at ? formatResetAt(breach.resets_at, now) : "the window has room again";
  const figures =
    `${formatTokenCount(breach.used)} of ${formatTokenCount(breach.cap)} in the ` +
    TOKEN_WINDOW_LABEL[breach.scale];
  if (!breach.unmetered) {
    return (
      `Billed ${name} calls are at the token budget (${figures}) until ${when}. ` +
      `Raise or remove ${key} to go on sooner.`
    );
  }
  const who = breach.legacy
    ? `Facthouse recorded a billed ${name} call without a token count`
    : `Facthouse made a billed ${name} call that reported no token count`;
  if (!breach.refusing) {
    return (
      `${who}, so the ${name} token budget cannot be checked. Billed ${name} ` +
      `calls are refused until ${when}, when that call leaves the ` +
      `${TOKEN_WINDOW_LABEL[breach.scale]}, or until you remove ${key}.`
    );
  }
  return (
    `${who}, and billed ${name} calls are also at the token budget (${figures}). ` +
    `They are refused until ${when}, or until you remove ${key}.`
  );
}

/** A step the token budget refused in a run: which, for which provider, why, and until when. */
export interface BudgetStepSkip {
  step: "extract" | "integrate";
  provider: BilledProvider;
  /** The provider sentence (`tokenBudgetBreachMessage`). */
  reason: string;
  resetsAt: string | null;
}

/** What did not happen when these steps were refused (no reason, no command). */
function refusedStepsClause(steps: ReadonlyArray<BudgetStepSkip["step"]>): string {
  const extract = steps.includes("extract");
  const integrate = steps.includes("integrate");
  if (extract && integrate) {
    return "Extract and integrate did not run, so no lines were examined, the watermark was held and extracted facts stay pending.";
  }
  return extract
    ? "Extract did not run, so no lines were examined and the watermark was held."
    : "Integrate did not run, so extracted facts stay pending.";
}

/** The summary line for a refused step: what did not happen, then the provider sentence. */
export function budgetSkipLine(skip: BudgetStepSkip): string {
  return `${refusedStepsClause([skip.step])} ${skip.reason}`;
}

/**
 * The lines for every step the budget refused in a run, each refusal said
 * once: steps refused for the same reason share one line, and a step refused
 * on the provider a budget stop already named (`stopProvider`) gets the
 * clause only — the stop line carries that provider's sentence.
 */
export function budgetSkipLines(
  skips: ReadonlyArray<BudgetStepSkip>,
  stopProvider?: string,
): string[] {
  const groups: Array<{ steps: Array<BudgetStepSkip["step"]>; reason: string | null }> = [];
  for (const skip of skips) {
    const reason = stopProvider !== undefined && skip.provider === stopProvider ? null : skip.reason;
    const group = groups.find((g) => g.reason === reason);
    if (!group) groups.push({ steps: [skip.step], reason });
    else if (!group.steps.includes(skip.step)) group.steps.push(skip.step);
  }
  return groups.map((g) => (g.reason === null ? refusedStepsClause(g.steps) : `${refusedStepsClause(g.steps)} ${g.reason}`));
}

/**
 * Of several providers a step needs, the refused one that clears last (its
 * breach `resets_at` is latest), so "refused again until resets_at" holds.
 * Every provider is evaluated; null when none is refused.
 */
export function latestClearingRefusal(
  breaches: Array<TokenBudgetBreach | null>,
): TokenBudgetBreach | null {
  let pick: TokenBudgetBreach | null = null;
  for (const b of breaches) {
    if (!b) continue;
    if (!pick || Date.parse(b.resets_at ?? "") > Date.parse(pick.resets_at ?? "")) pick = b;
  }
  return pick;
}

/** The skip a refused step records, from the provider that clears last. */
export function budgetStepSkip(step: BudgetStepSkip["step"], breach: TokenBudgetBreach): BudgetStepSkip {
  return {
    step,
    provider: breach.provider,
    reason: tokenBudgetBreachMessage(breach),
    resetsAt: breach.resets_at,
  };
}

export function parseIntelligenceTokenBudget(
  intelligence: IntelligenceConfig | undefined,
): ParsedTokenBudget | null {
  return parseTokenBudget(intelligence?.token_budget);
}

export function bindTokenBudget(db: Db, budget: ParsedTokenBudget | null): void {
  if (budget) bound.set(db, budget);
  else bound.delete(db);
}

export function getBoundTokenBudget(db: Db): ParsedTokenBudget | null {
  return bound.get(db) ?? null;
}

export async function loadRunsForBudget(
  listSince: (sinceIso: string) => Promise<StoredIntelligenceRun[]>,
  budget: ParsedTokenBudget | null,
  now = new Date(),
): Promise<StoredIntelligenceRun[]> {
  if (!budget) return [];
  let maxMs = 0;
  for (const windows of Object.values(budget)) {
    if (!windows) continue;
    maxMs = Math.max(maxMs, longestWindowMs(windows));
  }
  if (maxMs === 0) return [];
  const since = new Date(now.getTime() - maxMs).toISOString();
  return listSince(since);
}
