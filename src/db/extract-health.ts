/**
 * Extract health: whether extract has been failing run after run.
 *
 * One `store_meta` entry holds the current streak. A run that made extract
 * calls and read nothing cleanly, or whose provider stopped, extends it; a
 * run that read a real chunk cleanly with no provider stop clears it; a run
 * that made no extract call leaves it alone. Only the streak is kept, not a
 * history: this is a warning light, not a log. Older engines ignore the key,
 * so recording it needs no store format change.
 *
 * Surfaces (stats, get_stats, the session briefing) report it only once
 * `EXTRACT_FAILING_RUNS` runs in a row have failed: one bad run is noise.
 */

import type { Db } from "./connection.js";
import { withoutCredentials } from "../redact-url.js";

/** The `store_meta` key. */
export const META_EXTRACT_HEALTH = "extract_health";

/** Failed runs in a row before extract is reported as failing. */
export const EXTRACT_FAILING_RUNS = 2;

/** The streak as stored. Times are ISO instants. */
export interface ExtractHealth {
  /** When the first failed run of this streak ended. */
  since: string;
  /** Failed runs in a row. */
  runs: number;
  /** Why the latest failed run failed: a provider-stop kind, or `chunks`. */
  kind: string;
  /** One sentence for the person; never content. */
  detail: string;
  /** The latest failed run handed its lines to the CLI (billed). */
  switched_to: "cli" | null;
  /** When the latest failed run ended. */
  updated_at: string;
}

/** What one run's extract did, as the health streak needs it. */
export interface ExtractRunOutcome {
  /** Extract calls made (zero: the run leaves the streak alone). */
  calls: number;
  /** Calls whose answer was a clean read of a real chunk. */
  cleanCalls: number;
  /** The provider stopped for the rest of the run. */
  providerStop?: { kind: string; detail: string; switchedTo: "cli" | null };
  /**
   * The provider answered the check after this run's failures: they were the
   * chunks' (quarantine handles them), so the run leaves the streak alone.
   */
  providerAnswered?: boolean;
  /**
   * The run only re-read parked chunks (nothing new waited). They are the
   * chunks that failed before, so their failing again, without a provider
   * stop, leaves the streak alone.
   */
  onlyReReads?: boolean;
  /** The extract provider this run used (`cli`, `http`, …), for the chunks case. */
  provider?: string;
}

/** The sentence when every chunk a run tried failed without a provider stop. */
export function chunksFailedDetail(provider?: string): string {
  const which = provider ? `the ${providerLabel(provider)} extract provider` : "the extract provider";
  return `Every chunk the run sent to ${which} failed, so nothing new was read; the server log says why.`;
}

/** How a provider id is written in copy (`cli` → CLI). Unknown ids pass through. */
export function providerLabel(provider: string): string {
  const labels: Record<string, string> = {
    cli: "CLI",
    http: "HTTP",
    api: "API",
    sampling: "sampling",
    heuristic: "heuristic",
  };
  return labels[provider] ?? provider;
}

/** When the run handed its lines to the CLI fallback (one wording everywhere). */
export const CLI_FALLBACK_SENTENCE =
  "The CLI fallback read the lines instead: its model calls are billed and count against the CLI token budget.";

/** When nothing took over: the lines wait (one wording everywhere). */
export const LINES_KEPT_SENTENCE = "New conversation is kept and will be read once this is fixed.";

/** Read the streak. A missing or unreadable entry is no streak. */
export async function readExtractHealth(db: Db): Promise<ExtractHealth | null> {
  let raw: string | undefined;
  try {
    const row = (await db
      .prepare(`SELECT value FROM store_meta WHERE key = ?`)
      .get(META_EXTRACT_HEALTH)) as { value?: string } | undefined;
    raw = row?.value;
  } catch {
    // A store from before `store_meta` records no streak.
    return null;
  }
  return parseExtractHealth(raw);
}

/** The streak from its stored text (doctor reads it without a `Db`). Unreadable: null. */
export function parseExtractHealth(raw: string | null | undefined): ExtractHealth | null {
  if (!raw) return null;
  try {
    const h = JSON.parse(raw) as Partial<ExtractHealth>;
    if (typeof h.since !== "string" || typeof h.runs !== "number" || h.runs < 1) return null;
    return {
      since: h.since,
      runs: h.runs,
      kind: typeof h.kind === "string" ? h.kind : "other",
      // Redacted on read: an older Facthouse stored host URLs with part of a
      // password left in (it cut at the first "@", or not at all without a scheme).
      detail:
        typeof h.detail === "string" && h.detail.trim() !== ""
          ? withoutCredentials(h.detail)
          : chunksFailedDetail(),
      switched_to: h.switched_to === "cli" ? "cli" : null,
      updated_at: typeof h.updated_at === "string" ? h.updated_at : h.since,
    };
  } catch {
    // A hand-edited entry is not a reason to fail a read.
    return null;
  }
}

/** The streak, only when it is long enough to report. */
export async function extractFailing(db: Db): Promise<ExtractHealth | null> {
  const h = await readExtractHealth(db);
  return h && h.runs >= EXTRACT_FAILING_RUNS ? h : null;
}

/**
 * Record one run's extract outcome. Call inside the consolidation lease, once
 * per run that walked extract.
 */
export async function noteExtractRun(
  db: Db,
  run: ExtractRunOutcome,
  now: Date = new Date(),
): Promise<void> {
  const stopped = run.providerStop !== undefined;
  // No call and no stop: nothing was tried, so nothing is learnt. A run whose
  // provider answered the check failed on its chunks, not on the provider.
  if (run.calls === 0 && !stopped) return;
  if (!stopped && run.cleanCalls === 0 && (run.providerAnswered || run.onlyReReads)) return;
  if (!stopped && run.cleanCalls > 0) {
    await db.prepare(`DELETE FROM store_meta WHERE key = ?`).run(META_EXTRACT_HEALTH);
    return;
  }
  const at = now.toISOString();
  const prior = await readExtractHealth(db);
  const next: ExtractHealth = {
    since: prior?.since ?? at,
    runs: (prior?.runs ?? 0) + 1,
    kind: run.providerStop?.kind ?? "chunks",
    detail: run.providerStop?.detail ?? chunksFailedDetail(run.provider),
    switched_to: run.providerStop?.switchedTo ?? null,
    updated_at: at,
  };
  await db
    .prepare(`INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, '')`)
    .run(META_EXTRACT_HEALTH);
  await db
    .prepare(`UPDATE store_meta SET value = ? WHERE key = ?`)
    .run(JSON.stringify(next), META_EXTRACT_HEALTH);
}

/** `2026-12-13` from an ISO instant (UTC date). */
export function healthDate(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * The briefing's line while extract is failing. Read by an assistant at the
 * start of a session: it says what is wrong, that nothing is lost, and that
 * the user should be told.
 */
export function extractFailingBriefingLine(h: ExtractHealth): string {
  const after = h.switched_to === "cli" ? CLI_FALLBACK_SENTENCE : LINES_KEPT_SENTENCE;
  return (
    `Extract has failed in ${h.runs} runs in a row that tried to extract (since ${healthDate(h.since)}): ${h.detail} ` +
    `${after} Tell the user, so they can fix it.`
  );
}

/** The `store_meta` key for the last extract run's facts. */
export const META_EXTRACT_LAST_RUN = "extract_last_run";

/**
 * What the last run that made extract calls did, as facts: for display,
 * estimates and doctor only. Never an input to the fit: the window is the
 * host's own report or learnt from a failure in the run itself (a stored
 * window would be a default, and the host's setting may have changed since).
 */
export interface ExtractLastRun {
  /** `provider/model`, as stats prints it (`http/qwen2.5:7b`). */
  model: string;
  /** Tokens the host served; null when the host did not say. */
  window: number | null;
  /** Where `window` came from; null when unknown. */
  window_source: string | null;
  /** Lines the run examined. */
  lines: number;
  /** Wall time the extract step took. */
  ms: number;
  calls: number;
  clean: number;
  cuts_by_rule: { prompt: number; answer: number; shift: number; half: number };
  /** Lines read again after their answer looped. */
  loops: number;
  /** When the run ended (ISO). */
  at: string;
  /** The read scope the run used (`extraction.read`); display only. */
  read?: string;
  /** Tool results not sent because the same output was already sent. */
  repeats?: number;
  /** Tool lines not sent (`conversation`). */
  left_out?: number;
  /** Tool lines sent as an excerpt. */
  shortened?: number;
}

/** Record the last extract run. Call inside the consolidation lease. */
export async function writeExtractLastRun(db: Db, run: ExtractLastRun): Promise<void> {
  await db
    .prepare(`INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, '')`)
    .run(META_EXTRACT_LAST_RUN);
  await db
    .prepare(`UPDATE store_meta SET value = ? WHERE key = ?`)
    .run(JSON.stringify(run), META_EXTRACT_LAST_RUN);
}

/** Read the last extract run. Missing or unreadable: null. Display only. */
export async function readExtractLastRun(db: Db): Promise<ExtractLastRun | null> {
  try {
    const row = (await db
      .prepare(`SELECT value FROM store_meta WHERE key = ?`)
      .get(META_EXTRACT_LAST_RUN)) as { value?: string } | undefined;
    return parseExtractLastRun(row?.value);
  } catch {
    return null;
  }
}

/** The last extract run from its stored text (doctor reads it without a `Db`). Unreadable: null. */
export function parseExtractLastRun(raw: string | null | undefined): ExtractLastRun | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as Partial<ExtractLastRun>;
    if (r == null || typeof r !== "object") return null;
    if (typeof r.model !== "string" || typeof r.lines !== "number" || typeof r.ms !== "number") return null;
    return {
      model: r.model,
      window: typeof r.window === "number" ? r.window : null,
      window_source: typeof r.window_source === "string" ? r.window_source : null,
      lines: r.lines,
      ms: r.ms,
      calls: typeof r.calls === "number" ? r.calls : 0,
      clean: typeof r.clean === "number" ? r.clean : 0,
      cuts_by_rule: {
        prompt: r.cuts_by_rule?.prompt ?? 0,
        answer: r.cuts_by_rule?.answer ?? 0,
        shift: r.cuts_by_rule?.shift ?? 0,
        half: r.cuts_by_rule?.half ?? 0,
      },
      loops: typeof r.loops === "number" ? r.loops : 0,
      ...(typeof r.read === "string" ? { read: r.read } : {}),
      ...(typeof r.repeats === "number" ? { repeats: r.repeats } : {}),
      ...(typeof r.left_out === "number" ? { left_out: r.left_out } : {}),
      ...(typeof r.shortened === "number" ? { shortened: r.shortened } : {}),
      at: typeof r.at === "string" ? r.at : "",
    };
  } catch {
    return null;
  }
}
