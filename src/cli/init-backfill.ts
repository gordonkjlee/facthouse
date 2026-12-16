/**
 * After a copy init that can still ask on stdin: offer copy, then extract +
 * integrate. TTY wizard, or `--web` once the page has closed if stdin is a
 * TTY. Not --yes, not record, not a loopback POST. Does not start the MCP
 * server. Copy fills D only (no model). Extract and integrate spend model
 * calls.
 */

import { storeHasNamedSources } from "../tools/capture-fact-description.js";
import { ALL_STEPS, HISTORIC_CONFIRM_LINES } from "../intelligence/steps.js";
import type { HistoricSelection } from "../intelligence/historic-selection.js";
import { INIT_PROMPTS } from "./init-knobs.js";
import { yesNo, type InitIo } from "./init-wizard.js";
import { ConsolidateAbortError, isConsolidateAbort } from "../intelligence/abort.js";
import { afterRunLines, type AfterRunResult, type RunScope } from "./after-run.js";
import { parseDays } from "./history-days.js";

export function shouldOfferInitBackfill(opts: {
  ttyWalk: boolean;
  wroteConfig: boolean;
  sources: unknown;
}): boolean {
  return (
    opts.ttyWalk && opts.wroteConfig && storeHasNamedSources(opts.sources)
  );
}

/** TTY wizard, or `--web` after the page closes if stdin can still ask. */
export function stdinCanAskHistoric(opts: {
  usedTtyWizard: boolean;
  web: boolean;
  stdinIsTTY: boolean;
}): boolean {
  return opts.usedTtyWizard || (opts.web && opts.stdinIsTTY);
}

export type HistoricExtractChoice =
  | { kind: "skip" }
  | { kind: "all" }
  | { kind: "limit"; n: number }
  | { kind: "days"; days: number }
  | { kind: "retry" };

export function parseHistoricExtract(raw: string): HistoricExtractChoice {
  const token = raw.trim().toLowerCase();
  if (token === "" || token === "all") return { kind: "all" };
  if (token === "n" || token === "no") return { kind: "skip" };
  const days = parseDays(token);
  if (days === "too-many") return { kind: "retry" };
  if (days !== null) return { kind: "days", days };
  if (/^[1-9]\d*$/.test(token)) return { kind: "limit", n: Number.parseInt(token, 10) };
  return { kind: "retry" };
}

export function historicChoiceToken(choice: HistoricExtractChoice): string | null {
  if (choice.kind === "all") return "all";
  if (choice.kind === "days") return `${choice.days}d`;
  if (choice.kind === "limit") return String(choice.n);
  return null;
}

export interface InitBackfillConsolidateOpts {
  /** null = every remaining line; a number = oldest n. */
  extractLimit: number | null;
  /**
   * A days choice: lines said before this instant are recorded as skipped by
   * choice before the run starts (kept in the store, never read).
   */
  extractSince?: Date;
  progressTotal?: number;
  abort?: AbortSignal;
}

/** What init reads from a run: the after-run owner's fields plus its own closing line. */
export type InitBackfillConsolidateResult = AfterRunResult & {
  factsIntegrated: number;
  prefixCommitted?: boolean;
  /** Run time, for the closing line. */
  elapsedMs?: number;
  embedding?: { error?: string };
};

/** The scope the person chose at init's extract question. */
export function initRunScope(
  extract: Exclude<HistoricExtractChoice, { kind: "skip" | "retry" }>,
): RunScope {
  if (extract.kind === "all") return { steps: { ...ALL_STEPS }, extractLimit: null, choice: "all-history" };
  if (extract.kind === "limit") {
    return { steps: { ...ALL_STEPS }, extractLimit: extract.n, choice: "scoped", label: `oldest ${extract.n} lines` };
  }
  // A days choice is recorded before the run, so continuing reads every
  // remaining waiting line and nothing older (`--all`).
  return { steps: { ...ALL_STEPS }, extractLimit: null, choice: "all-history" };
}

export interface InitBackfillResult {
  aborted: boolean;
}

export interface InitBackfillDeps {
  copy: (dataDir: string) => Promise<{ events_inserted: number }>;
  unextracted: (dataDir: string) => Promise<number>;
  selection: (
    dataDir: string,
    choice: Exclude<HistoricExtractChoice, { kind: "skip" | "retry" }>,
  ) => Promise<HistoricSelection>;
  consolidate: (
    dataDir: string,
    opts: InitBackfillConsolidateOpts,
  ) => Promise<InitBackfillConsolidateResult | undefined>;
  providerIsHeuristic: boolean;
  hasCursor?: boolean;
  abort?: AbortSignal;
}

function consolidateOpts(
  extract: Exclude<HistoricExtractChoice, { kind: "skip" | "retry" }>,
  chosenCount: number,
  abort?: AbortSignal,
): InitBackfillConsolidateOpts {
  const base = { progressTotal: chosenCount, abort };
  if (extract.kind === "all") return { ...base, extractLimit: null };
  if (extract.kind === "limit") return { ...base, extractLimit: extract.n };
  return {
    ...base,
    extractLimit: null,
    extractSince: new Date(Date.now() - extract.days * 24 * 60 * 60 * 1000),
  };
}

export async function offerInitBackfill(
  io: InitIo,
  dataDir: string,
  deps: InitBackfillDeps,
): Promise<InitBackfillResult> {
  const ask = (prompt: string) => io.question(prompt, { signal: deps.abort });
  const tell = (result: AfterRunResult | null, scope: RunScope) => {
    for (const line of afterRunLines(result, scope, dataDir)) io.write(line.text);
  };
  // Hoisted: a stop at any point knows what the person chose.
  let extract: HistoricExtractChoice = { kind: "skip" };
  try {
    let copyNow = yesNo(await ask(INIT_PROMPTS.historicCopy), "yes");
    while (copyNow === "retry") {
      copyNow = yesNo(await ask(INIT_PROMPTS.historicCopy), "yes");
    }
    if (copyNow !== "yes") return { aborted: false };

    io.write(INIT_PROMPTS.copyingNow);
    let inserted: number;
    try {
      inserted = (await deps.copy(dataDir)).events_inserted;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      io.write(message);
      return { aborted: false };
    }
    io.write(INIT_PROMPTS.copiedLines(inserted));
    if (inserted === 0) return { aborted: false };

    const pending = await deps.unextracted(dataDir);
    if (pending <= 0) return { aborted: false };
    if (deps.providerIsHeuristic) {
      io.write(INIT_PROMPTS.extractSkippedHeuristic);
      return { aborted: false };
    }

    const prompt = INIT_PROMPTS.historicExtract(pending, dataDir, {
      hasCursor: deps.hasCursor,
    });
    const askWindow = async (): Promise<HistoricExtractChoice> => {
      const raw = await ask(prompt);
      if (parseDays(raw) === "too-many") io.write(INIT_PROMPTS.daysTooMany);
      return parseHistoricExtract(raw);
    };
    extract = await askWindow();
    while (extract.kind === "retry") {
      extract = await askWindow();
    }
    if (extract.kind === "skip") return { aborted: false };

    let selection = await deps.selection(dataDir, extract);
    while (selection.chosenCount >= HISTORIC_CONFIRM_LINES) {
      const token = historicChoiceToken(extract)!;
      const raw = await ask(
        INIT_PROMPTS.historicExtractConfirm(
          token,
          selection.chosenCount,
          selection.truncatedChars,
        ),
      );
      if (raw.trim() === "") continue;
      if (parseDays(raw) === "too-many") io.write(INIT_PROMPTS.daysTooMany);
      const next = parseHistoricExtract(raw);
      if (next.kind === "retry") continue;
      if (next.kind === "skip") return { aborted: false };
      const nextToken = historicChoiceToken(next);
      if (nextToken === token) break;
      extract = next;
      selection = await deps.selection(dataDir, extract);
    }

    const chosen = extract;
    const scope = initRunScope(chosen);
    io.write(INIT_PROMPTS.extractingNow(selection.chosenCount));
    try {
      const result = await deps.consolidate(
        dataDir,
        consolidateOpts(chosen, selection.chosenCount, deps.abort),
      );
      if (!result) return { aborted: false };
      tell(result, scope);
      if (result.aborted) return { aborted: true };
      if (!result.skipped && (!result.extractionDegraded || result.prefixCommitted)) {
        io.write(INIT_PROMPTS.integrated(result.factsIntegrated, result.elapsedMs));
        if (result.embedding?.error) {
          io.write(INIT_PROMPTS.embedFailed(result.embedding.error));
        }
      }
    } catch (err: unknown) {
      if (isConsolidateAbort(err)) {
        // The run's own partial result; else only what can be counted (never
        // null: null means the run never started).
        const stop = err instanceof ConsolidateAbortError ? err : undefined;
        tell(
          stop?.partial ?? {
            aborted: true,
            skipped: false,
            eventsRemaining: await deps.unextracted(dataDir).catch(() => 0),
            eventsExamined: 0,
            // The stop carries the recorded choice even when its partial is gone.
            ...(stop?.skippedByChoice ? { skippedByChoice: stop.skippedByChoice } : {}),
          },
          scope,
        );
        return { aborted: true };
      }
      const message = err instanceof Error ? err.message : String(err);
      io.write(message);
    }
    return { aborted: false };
  } catch (err: unknown) {
    if (isConsolidateAbort(err) || (err instanceof Error && err.name === "AbortError")) {
      // Stopped at a question: the run never started.
      tell(null, extract.kind === "skip" || extract.kind === "retry"
        ? { steps: { ...ALL_STEPS }, extractLimit: undefined, choice: "run" }
        : initRunScope(extract));
      return { aborted: true };
    }
    throw err;
  }
}
