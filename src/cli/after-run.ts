/**
 * What a person is told after a run: the one owner.
 *
 * Every exit of `facthouse consolidate`, init's historic offer and the
 * server's moment runs (normal, stopped, refused, paused, never started)
 * builds its after-run lines here, from the run's own result and the scope
 * the person chose. Callers print the lines; they never decide what remains
 * or what to type.
 *
 * refused = a provider's state under the token budget; paused = a
 * conversation stopped at a failed chunk; stopped = the run ending.
 */

import { storeCommand } from "../identity.js";
import type { ConsolidationResult } from "../intelligence/consolidate.js";
import {
  consolidateFlags,
  EXTRACT_CAP_EVENTS,
  type ConsolidateSteps,
} from "../intelligence/steps.js";
import { budgetSkipLines, formatBudgetStopLine } from "../intelligence/token-budget.js";
import { stepsBusyLines } from "../intelligence/steps-busy.js";
import { INIT_PROMPTS } from "./init-knobs.js";
import { retryQuarantineCommand } from "./query.js";
import { count } from "./plural.js";
import { formatDayTime } from "../when.js";
import { diskBudgetRefusedMessage, diskBudgetStateKey } from "../db/disk-budget.js";

/** What the person asked this run to do. */
export interface RunScope {
  steps: ConsolidateSteps;
  /** undefined = the default cap, null = --all, n = --limit n. */
  extractLimit: number | null | undefined;
  /**
   * `run`: a consolidate run or a server moment. `all-history`: init's `all`
   * or its last N days (a days choice is recorded before the run, so the
   * normal continue command reads nothing older). `scoped`: init's oldest n,
   * which no printed command can repeat, so it is never offered as a command.
   */
  choice: "run" | "all-history" | "scoped";
  /** Scoped only: "oldest 3 lines". */
  label?: string;
}

/** The fields of a run's result the after-run lines are told from. */
export type AfterRunResult = Partial<Pick<ConsolidationResult, "waitingFound">> &
  Pick<
  ConsolidationResult,
  | "aborted"
  | "skipped"
  | "skipReason"
  | "stepsBusy"
  | "eventsRemaining"
  | "eventsExamined"
  | "pendingFacts"
  | "budgetSkipped"
  | "budgetStop"
  | "integrateBudgetStop"
  | "extractionDegraded"
  | "extractPaused"
  | "extractStop"
  | "quarantine"
  | "skippedByChoice"
  | "diskBudget"
  | "rulesFallback"
>;

export interface AfterRunLine {
  kind:
    | "stopped"
    | "busy"
    | "refused"
    | "budget-stop"
    | "paused"
    | "degraded"
    | "next"
    | "waiting"
    | "scoped"
    | "quarantine"
    | "skipped"
    | "disk-budget"
    | "rules-fallback";
  text: string;
  /**
   * A line said once per state, not once per text (the disk budget's numbers
   * move run to run): the moment log writes it only when its key changes.
   */
  key?: string;
  /**
   * Stands for the line's text in the moment log's comparison of the other
   * lines: a line whose counts move run to run is written again only when
   * what it says changes.
   */
  momentKey?: string;
}

/** The owner's wording (British English). Commands come from storeCommand. */
export const AFTER_RUN_PROMPTS = {
  stoppedBeforeRun: "Stopped before the run started.",
  stopped: (lines: number, facts: number): string => {
    const parts = [
      ...(lines > 0 ? [`${lines} line(s) still waiting`] : []),
      ...(facts > 0 ? [`${facts} fact(s) still pending integration`] : []),
    ];
    return parts.length ? `Stopped. ${parts.join(" and ")}.` : "Stopped.";
  },
  /** After integrate lost its step part-way (counts from `countPendingFacts`). */
  pendingAfterLost: (n: number): string => `${count(n, "fact")} still pending integration.`,
  continueWith: (cmd: string) => `Continue: ${cmd}`,
  continueOnceFixed: (cmd: string) => `Once the cause above is fixed, continue: ${cmd}`,
  linesWaiting: (n: number, cmd: string) =>
    `${n} line(s) still waiting to be extracted. Run ${cmd} to take them all now, or --limit N for the oldest N.`,
  scopedUnfinished: (label: string) =>
    `Your choice (${label}) was not finished. Later runs read the oldest waiting lines first, which may go beyond it.`,
  scopedLeft: (n: number) =>
    `${n} line(s) were not read. Later runs read the oldest waiting lines first, ${EXTRACT_CAP_EVENTS} at a time.`,
  retryQuarantine: (cmd: string) => `Re-read quarantined chunks: ${cmd}`,
  /** A statement, never a command: the choice is already recorded. */
  skippedByChoice: (n: number, before: string) =>
    `${count(n, "line")} skipped by choice (said before ${formatDayTime(Date.parse(before))}); kept in the store, not read.`,
  degraded:
    "Extraction could not run — lines were not examined and the watermark was held. A zero factsIntegrated here is not a successful empty extract.",
  /** Counts only, each clause when its count is above 0; the hint only when a local call timed out. */
  rulesFallback: (classify: number, entities: number, timedOut: boolean): string => {
    const clauses = [
      ...(classify > 0 ? [`domains: ${count(classify, "fact")} by the built-in rules`] : []),
      ...(entities > 0 ? [`entities: ${count(entities, "fact")} by the built-in rules, which name none`] : []),
    ];
    const hint = timedOut ? " A slow host can be given longer with intelligence.http.timeout_ms." : "";
    return `Without a model answer — ${clauses.join("; ")}.${hint}`;
  },
} as const;

/**
 * The lines to print after a run, in order. `result` null means the run
 * never started (stopped at a question before it). At most one next step,
 * never a command for a refused step, never an extract command for a scoped
 * choice.
 */
export function afterRunLines(
  result: AfterRunResult | null,
  scope: RunScope,
  dataDir: string,
): AfterRunLine[] {
  if (result === null) return [{ kind: "stopped", text: AFTER_RUN_PROMPTS.stoppedBeforeRun }];
  const lines: AfterRunLine[] = [];
  const skips = result.budgetSkipped ?? [];
  const stop = result.budgetStop;
  const refused = new Set<"extract" | "integrate">(skips.map((s) => s.step));
  if (stop?.step === "extract") refused.add("extract");
  // Integrate stopped between batches at a cap (its own provider's, which
  // may not be extract's): no command for it either.
  const integrateStop = result.integrateBudgetStop;
  if (integrateStop) refused.add("integrate");
  const extractRefused = refused.has("extract");
  const aborted = result.aborted === true;
  const degraded = result.extractionDegraded === true;
  const pendingFacts = result.pendingFacts ?? 0;

  // 0. The store's disk budget refused something: its sentence first. It
  // names no command and adds or removes no next step.
  if (result.diskBudget) {
    lines.push({
      kind: "disk-budget",
      text: diskBudgetRefusedMessage(result.diskBudget),
      key: diskBudgetStateKey(result.diskBudget),
    });
  }

  // 1. The run ended early.
  if (aborted) {
    const waiting = scope.steps.extract && !extractRefused ? result.eventsRemaining : 0;
    const pending = scope.steps.integrate && !refused.has("integrate") ? pendingFacts : 0;
    lines.push({ kind: "stopped", text: AFTER_RUN_PROMPTS.stopped(waiting, pending) });
  }

  // 2. Steps another run is doing, or this run left to the person's run:
  // each state said once, never with a command for those steps. Otherwise a
  // whole skip's reason (a budget skip says its own reason below; the disk
  // budget's is its own line above).
  const busy = result.stepsBusy ?? [];
  const budgetSentence = result.diskBudget ? diskBudgetRefusedMessage(result.diskBudget) : null;
  if (busy.length > 0) {
    // Facts this run's own extract found wait when integrate did not run.
    // Only what still waits: another run's integrate may have taken some of
    // what this run found. Unknown or none: the count-free sentence.
    const found = result.waitingFound ?? 0;
    const counted = stepsBusyLines(busy, found);
    // The moment log compares the wording without the count, so a count that
    // moves run to run is not logged again.
    const plain = stepsBusyLines(busy);
    counted.forEach((text, i) => lines.push({ kind: "busy", text, momentKey: `busy:${plain[i] ?? text}` }));
    // Integrate lost its step part-way: what still waits, measured; no
    // command (another run holds integrate).
    if (busy.some((b) => b.step === "integrate" && b.reason === "lost") && pendingFacts > 0) {
      lines.push({ kind: "waiting", text: AFTER_RUN_PROMPTS.pendingAfterLost(pendingFacts) });
    }
  } else if (result.skipped && skips.length === 0 && result.skipReason && result.skipReason !== budgetSentence) {
    lines.push({ kind: "busy", text: result.skipReason });
  }
  const busySteps = new Set(busy.map((b) => b.step));

  // 2a. Lines this run's history window skipped: kept, not read.
  const chosen = result.skippedByChoice;
  if (chosen && chosen.lines > 0) {
    lines.push({ kind: "skipped", text: AFTER_RUN_PROMPTS.skippedByChoice(chosen.lines, chosen.before) });
  }

  // 3. The token budget: the stop, then each refusal once.
  if (stop?.step === "extract") {
    lines.push({ kind: "budget-stop", text: formatBudgetStopLine(stop) });
  }
  if (integrateStop) {
    lines.push({ kind: "budget-stop", text: formatBudgetStopLine(integrateStop) });
  }
  if (skips.length > 0) {
    const stopProvider = stop?.step === "extract" ? stop.provider : undefined;
    for (const text of budgetSkipLines(skips, stopProvider)) lines.push({ kind: "refused", text });
  }

  // 4. Conversations paused at a failed chunk, or extract that could not run.
  if (degraded) {
    if (result.extractPaused) {
      const p = result.extractPaused;
      const how =
        result.extractStop === undefined ? "none" : result.extractStop.switchedTo === "cli" ? "cli" : "stopped";
      const again = extractRefused
        ? "budget"
        : result.extractStop !== undefined && result.extractStop.switchedTo === null
          ? "fixed"
          : "next";
      lines.push({ kind: "paused", text: INIT_PROMPTS.extractPaused(p, how, again) });
    } else {
      lines.push({ kind: "degraded", text: AFTER_RUN_PROMPTS.degraded });
    }
  }

  // 4a. Facts the built-in rules routed, or gave no entities, because the
  // model gave no answer. A statement: it names no command.
  const fell = result.rulesFallback;
  if (fell && (fell.classify > 0 || fell.entities > 0)) {
    lines.push({
      kind: "rules-fallback",
      text: AFTER_RUN_PROMPTS.rulesFallback(fell.classify, fell.entities, fell.timedOut),
      momentKey:
        "rules-fallback:" + (fell.classify > 0 ? "c" : "") + (fell.entities > 0 ? "e" : "") + (fell.timedOut ? "t" : ""),
    });
  }

  // 5. At most one next step.
  const cmdSteps: ConsolidateSteps = {
    copy: scope.steps.copy,
    extract: scope.steps.extract && !extractRefused && !busySteps.has("extract"),
    integrate: scope.steps.integrate && !refused.has("integrate") && !busySteps.has("integrate"),
  };
  const examined = result.eventsExamined ?? 0;
  const left = typeof scope.extractLimit === "number" ? scope.extractLimit - examined : Number.POSITIVE_INFINITY;
  const extractUnfinished =
    cmdSteps.extract && !result.skipped && (aborted || degraded) && result.eventsRemaining > 0 && left > 0;
  const integrateUnfinished = cmdSteps.integrate && aborted && pendingFacts > 0;
  const extractWaiting =
    cmdSteps.extract && !result.skipped && !aborted && !degraded && !stop && result.eventsRemaining > 0;
  const integrateCommand = () =>
    AFTER_RUN_PROMPTS.continueWith(storeCommand("consolidate --integrate", dataDir));

  if (scope.choice === "scoped") {
    const label = scope.label ?? "your selection";
    if (extractUnfinished || (scope.steps.extract && extractRefused) || stop) {
      lines.push({ kind: "scoped", text: AFTER_RUN_PROMPTS.scopedUnfinished(label) });
    } else if (extractWaiting) {
      lines.push({ kind: "scoped", text: AFTER_RUN_PROMPTS.scopedLeft(result.eventsRemaining) });
    }
    // Finishing integration never widens the history choice.
    if (integrateUnfinished) lines.push({ kind: "next", text: integrateCommand() });
  } else if (extractUnfinished) {
    const limit = typeof scope.extractLimit === "number" ? left : scope.extractLimit;
    const cmd = storeCommand(`consolidate${consolidateFlags(cmdSteps, limit)}`, dataDir);
    const noTakeover =
      degraded &&
      !aborted &&
      (result.extractStop !== undefined ? result.extractStop.switchedTo === null : !result.extractPaused);
    lines.push({
      kind: "next",
      text: noTakeover ? AFTER_RUN_PROMPTS.continueOnceFixed(cmd) : AFTER_RUN_PROMPTS.continueWith(cmd),
    });
  } else if (integrateUnfinished) {
    lines.push({ kind: "next", text: integrateCommand() });
  } else if (extractWaiting) {
    const cmd = storeCommand(`consolidate${consolidateFlags(cmdSteps, null)}`, dataDir);
    lines.push({ kind: "waiting", text: AFTER_RUN_PROMPTS.linesWaiting(result.eventsRemaining, cmd) });
  }

  // 6. Chunks held in quarantine: re-reading them is the person's choice.
  const q = result.quarantine;
  if (q && q.chunks > 0 && !q.retryRequested && scope.steps.extract && !extractRefused) {
    lines.push({ kind: "quarantine", text: AFTER_RUN_PROMPTS.retryQuarantine(retryQuarantineCommand(dataDir)) });
  }
  return lines;
}

/**
 * The server's moment log: the owner's lines, each set written once. A
 * repeat is not written again; `waiting` and `next` lines are keyed by kind
 * only, and a line with a `momentKey` by that key, so a count that changes
 * run to run is not logged again. A run with no lines resets the key.
 *
 * A line with its own `key` (the disk budget) is outside that comparison: it
 * is written when its key differs from the last one written, and its key is
 * forgotten when a run arrives without it.
 */
export function createMomentLog(write: (text: string) => void): (lines: AfterRunLine[]) => void {
  let last: string | null = null;
  let lastKeyed: string | null = null;
  return (lines) => {
    const keyed = lines.find((l) => l.key !== undefined);
    if (keyed) {
      if (keyed.key !== lastKeyed) {
        lastKeyed = keyed.key!;
        write(keyed.text);
      }
    } else {
      lastKeyed = null;
    }
    const others = lines.filter((l) => l.key === undefined);
    if (others.length === 0) {
      last = null;
      return;
    }
    const key = others
      .map((l) =>
        l.momentKey !== undefined
          ? `\u0000${l.momentKey}`
          : l.kind === "waiting" || l.kind === "next"
            ? `\u0000${l.kind}`
            : l.text,
      )
      .join("\n");
    if (key === last) return;
    last = key;
    for (const line of others) write(line.text);
  };
}
