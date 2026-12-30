/**
 * The progress screen for an import or `facthouse consolidate`.
 *
 * Terminal: a header (models, what Ctrl+C does), then a live line — step,
 * bar, count, whole-run clock, time left in this step — and a tip line under
 * it. The clock repaints every second, which is how a long quiet model call
 * shows the run is alive. Piped: the model line and one plain line per 10% of
 * a step. `json`: nothing at all.
 */

import { INIT_PROMPTS } from "./init-knobs.js";
import { ChunkEta, RateEta } from "./eta.js";
import {
  cellWidth,
  createLiveRegion,
  formatClock,
  renderProgressLine,
  type LiveRegion,
} from "./progress-screen.js";
import type { IntegrateProgressStep } from "../intelligence/consolidate.js";
import type { StepBusy } from "../db/consolidation-lock.js";
import { stageModelLabel } from "../intelligence/stage-router.js";
import type { ConsolidateSteps } from "../intelligence/steps.js";
import type { IntelligenceConfig } from "../types/config.js";

const TICK_MS = 1000;
/** A tip stays long enough to read and to stop noticing. */
const TIP_EVERY_MS = 60_000;
const TIP_PREFIX = "Tip: ";
/** Piped output with no milestone for this long prints a still-working line. */
const QUIET_MS = 150_000;

type StepKey =
  | "extract"
  | "prepare"
  | IntegrateProgressStep
  | "embedCheck"
  | "embed"
  | "wait";

export interface ProgressStart {
  /** Model label per step this run uses (`cli/haiku`); omitted steps do not run. */
  models: { extract?: string; integrate?: string };
  /** Store the run works on: tips name it in any command they show. */
  dataDir: string;
  /** Waiting facts per integrate batch, as the store resolves it (`integrate.batch_facts`). */
  batchFacts?: number;
}

export interface TtyProgress {
  start: (info: ProgressStart) => void;
  onExtractProgress: (done: number, total: number) => void;
  onModelChunk: (lines: number, durationMs: number) => void;
  onIntegrateStart: (pendingI: number) => void;
  onIntegrateProgress: (
    done: number,
    total: number,
    step?: IntegrateProgressStep,
  ) => void;
  onEmbedStart: () => void;
  onEmbedProgress: (
    done: number,
    total: number,
    batch?: { durationMs: number; factCount: number },
  ) => void;
  onEmbedEnd: () => void;
  /**
   * The run waits for an automatic run to hand a step over. Terminal: the
   * live line says so until the step starts. Piped or `--json`: one line on
   * stderr per holder (stdout stays the result).
   */
  onStepWait: (holder: StepBusy) => void;
  /** A finished message during the run, printed above the live line. */
  log: (text: string) => void;
  /** Milliseconds since `start`; undefined when the run was never started. */
  elapsedMs: () => number | undefined;
  /** One clock tick: repaint (terminal) or the still-working check (piped). */
  tick: () => void;
  stop: () => void;
}

/**
 * The model each step of this run uses, for the header. Integrate runs three
 * stages; when they differ (an HTTP summarise beside a CLI supersede) each
 * distinct label is shown.
 */
export function progressModels(
  intel: IntelligenceConfig,
  steps: Pick<ConsolidateSteps, "extract" | "integrate">,
  env: NodeJS.ProcessEnv = process.env,
): ProgressStart["models"] {
  // On the CLI there is no MCP client to sample from: sampling runs as the
  // heuristic, so the header names what runs.
  const label = (stage: Parameters<typeof stageModelLabel>[1]) => {
    const shown = stageModelLabel(intel, stage, env);
    return shown === "sampling" ? "heuristic" : shown;
  };
  const integrate = [
    ...new Set((["reconcile", "supersede", "summarise"] as const).map(label)),
  ].join(" + ");
  return {
    extract: steps.extract ? label("extract") : undefined,
    integrate: steps.integrate ? integrate : undefined,
  };
}

/**
 * Everything a consolidate run hands the progress screen, in one place so the
 * init import and `facthouse consolidate` wire it the same way: the step
 * callbacks, the clock for "Took", and `beforeOutput`, which ends the live line
 * before the run prints a summary, an error or a stop line.
 */
export function progressCallbacks(progress: TtyProgress) {
  return {
    elapsedMs: progress.elapsedMs,
    beforeOutput: progress.stop,
    onExtractProgress: progress.onExtractProgress,
    onModelChunk: progress.onModelChunk,
    onIntegrateStart: progress.onIntegrateStart,
    onIntegrateProgress: progress.onIntegrateProgress,
    onEmbedStart: progress.onEmbedStart,
    onEmbedProgress: progress.onEmbedProgress,
    onEmbedEnd: progress.onEmbedEnd,
    onStepWait: progress.onStepWait,
  };
}


export function createTtyProgress(
  opts: {
    json?: boolean;
    out?: NodeJS.WriteStream;
    /** The other stream on the same terminal; its writes are kept off the live line. */
    err?: NodeJS.WriteStream;
    now?: () => number;
    /** Clock interval; tests pass 0 and call tick() themselves. */
    tickMs?: number;
    quietMs?: number;
  } = {},
): TtyProgress {
  const out = opts.out ?? process.stdout;
  const err = opts.err ?? process.stderr;
  const quietMs = opts.quietMs ?? QUIET_MS;
  // Taken before any wrapping: the region's own bytes must not route back
  // through the wrapper that clears the region.
  const rawOut = out.write.bind(out) as (text: string) => boolean;
  const now = opts.now ?? Date.now;
  const silent = Boolean(opts.json);
  const tty = !silent && Boolean(out.isTTY);
  const tickMs = opts.tickMs ?? TICK_MS;

  let startedAt: number | null = null;
  // Holders a plain (piped or --json) wait line has named: said once each.
  const waitsSaid = new Set<string>();
  let tips: string[] = [];
  // Waiting facts per integrate batch for the "batches" label; the default until start() says.
  let batchFacts: number | undefined;
  let region: LiveRegion | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let onResize: (() => void) | undefined;
  let stopped = false;
  let lastPlainAt = 0;
  const restores: Array<() => void> = [];

  let step: StepKey | null = null;
  let label = "";
  let done = 0;
  let total = 0;
  /** Piped output: the last 10% band printed for this step (0 = none yet). */
  let band = 0;
  const chunkEta = new ChunkEta();
  const rateEta = new RateEta();
  // Integrate batches: from the second report (the first finished batch) on,
  // over the span between reports, so it holds still inside a long batch.
  const batchEta = new RateEta(20, 2, 0, true);

  const elapsedMs = () => (startedAt === null ? undefined : now() - startedAt);
  const elapsedOrZero = () => elapsedMs() ?? 0;

  const plain = (text: string) => {
    out.write(`${text}\n`);
    lastPlainAt = now();
  };

  /**
   * While the live line is on screen it owns the terminal: a write from
   * anywhere else (a provider's console.error, a warning) clears the region,
   * lands on its own rows, and the region repaints under it.
   */
  const guard = (stream: NodeJS.WriteStream) => {
    if (restores.some((r) => (r as { stream?: unknown }).stream === stream)) return;
    const original = stream.write;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      if (!region || stopped) {
        return (original as (...a: unknown[]) => boolean).apply(stream, args);
      }
      const chunk = args[0];
      const text = typeof chunk === "string" ? chunk : String(chunk ?? "");
      let result = true;
      region.around(() => {
        result = (original as (...a: unknown[]) => boolean).apply(stream, args);
      }, text.endsWith("\n"));
      return result;
    };
    stream.write = wrapped as typeof stream.write;
    const restore = Object.assign(
      () => {
        if (stream.write === (wrapped as typeof stream.write)) stream.write = original;
      },
      { stream },
    );
    restores.push(restore);
  };

  const etaText = (): string | null => {
    if (total <= 0 || step === "prepare" || step === "embedCheck") return null;
    const left = total - done;
    if (left <= 0) return null;
    const ms =
      step === "extract" || step === "embed"
        ? chunkEta.etaMs(left)
        : step === "batches"
          ? batchEta.etaMs(left, now())
          : rateEta.etaMs(left, now());
    return ms == null ? INIT_PROMPTS.progressEstimating : INIT_PROMPTS.progressLeft(ms);
  };

  const tipLine = (columns: number): string | null => {
    // Tips with a command must not be cut: a truncated path is worse than none.
    const fits = tips.filter((t) => cellWidth(TIP_PREFIX + t) <= columns - 1);
    if (fits.length === 0) return null;
    const i = Math.floor(elapsedOrZero() / TIP_EVERY_MS) % fits.length;
    return `${TIP_PREFIX}${fits[i]}`;
  };

  const repaint = () => {
    if (!tty || stopped || step === null) return;
    if (!region) {
      region = createLiveRegion(out, (text) => {
        rawOut(text);
      });
      guard(out);
      if (err !== out) guard(err);
    }
    const columns = region.columns();
    region.paint(
      renderProgressLine(
        { label, done, total, elapsedMs: elapsedOrZero(), eta: etaText() },
        columns,
      ),
      tipLine(columns),
    );
  };

  /** Piped: a plain line when a step has been quiet for a while. */
  const quietCheck = () => {
    if (tty || silent || stopped || step === null) return;
    if (now() - lastPlainAt < quietMs) return;
    const clock = formatClock(elapsedOrZero());
    plain(
      step === "wait"
        ? INIT_PROMPTS.progressStillWaiting(label, clock)
        : step === "batches"
          ? INIT_PROMPTS.progressStillWorkingCount(label, done, total, clock)
          : INIT_PROMPTS.progressStillWorking(label, clock),
    );
  };

  const tick = () => {
    if (tty) repaint();
    else quietCheck();
  };

  const ensureClock = () => {
    if (startedAt === null) startedAt = now();
    if (lastPlainAt === 0) lastPlainAt = now();
    if (silent || timer || tickMs <= 0) return;
    timer = setInterval(tick, tty ? tickMs : Math.min(tickMs * 15, quietMs));
    timer.unref?.();
    if (tty) {
      onResize = () => repaint();
      out.on?.("resize", onResize);
    }
  };

  const enterStep = (next: StepKey, nextLabel: string, nextTotal: number) => {
    ensureClock();
    if (step !== next || total !== nextTotal) {
      // A model chunk can be timed before the first extract count arrives;
      // only a move between steps drops the samples.
      if (step !== null && step !== next && next !== "embed") chunkEta.reset();
      step = next;
      label = nextLabel;
      total = nextTotal;
      done = 0;
      band = 0;
      rateEta.reset();
      batchEta.reset();
      // The waiting line is said once on stderr (onStepWait), not again here.
      if (!tty && !silent && nextTotal === 0 && next !== "extract" && next !== "wait") {
        plain(`${nextLabel}…`);
      }
    }
  };

  const advance = (nextDone: number) => {
    // A lower count for the same step is a late or repeated report, not news.
    if (nextDone < done) return;
    done = nextDone;
    if (step === "batches") batchEta.note(done, now());
    else if (step !== "extract" && step !== "embed") rateEta.note(done, now());
    if (!tty && !silent && total > 0) {
      const nextBand = Math.floor((done / total) * 10);
      if (nextBand > band) {
        band = nextBand;
        plain(INIT_PROMPTS.progressMilestone(label, done, total));
      }
    }
    repaint();
  };

  return {
    start(info) {
      batchFacts = info.batchFacts;
      if (silent) return;
      startedAt = now();
      lastPlainAt = startedAt;
      tips = INIT_PROMPTS.waitTips(info.dataDir, {
        integrate: Boolean(info.models.integrate),
      });
      const lines = [INIT_PROMPTS.progressModels(info.models)];
      if (tty) {
        if (info.models.extract && info.models.integrate) {
          lines.push(INIT_PROMPTS.progressPerStep);
        }
        lines.push(INIT_PROMPTS.progressStopHint, INIT_PROMPTS.progressCopyHint);
      }
      out.write(`${lines.join("\n")}\n`);
    },
    onExtractProgress(d, t) {
      enterStep("extract", INIT_PROMPTS.progressStep.extract, t);
      advance(d);
    },
    onModelChunk(lines, durationMs) {
      chunkEta.noteModelChunk(durationMs, lines);
      repaint();
    },
    onIntegrateStart(pendingI) {
      enterStep("prepare", INIT_PROMPTS.progressStep.prepare(pendingI), 0);
      repaint();
    },
    onIntegrateProgress(d, t, which = "reconcile") {
      const label =
        which === "batches" ? INIT_PROMPTS.progressStep.batches(batchFacts) : INIT_PROMPTS.progressStep[which];
      enterStep(which, label, t);
      advance(d);
    },
    onEmbedStart() {
      chunkEta.reset();
      enterStep("embedCheck", INIT_PROMPTS.progressStep.embedCheck, 0);
      repaint();
    },
    onEmbedProgress(d, t, batch) {
      if (batch) chunkEta.noteBatch(batch.durationMs, batch.factCount);
      enterStep("embed", INIT_PROMPTS.progressStep.embed, t);
      advance(d);
    },
    onEmbedEnd() {
      repaint();
    },
    onStepWait(holder) {
      const text = INIT_PROMPTS.progressStepWait(holder);
      // The wait is the step now, on every screen, so a still-working line
      // names it (piped: said once on stderr below, never on stdout).
      enterStep("wait", text, 0);
      if (tty) {
        repaint();
        return;
      }
      const key = `${holder.step}\u0000${holder.by}\u0000${holder.since}`;
      if (waitsSaid.has(key)) return;
      waitsSaid.add(key);
      err.write(`${text}\n`);
    },
    log(text) {
      if (silent) return;
      if (tty && region && !stopped) region.log(text);
      else plain(text);
    },
    elapsedMs,
    tick,
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      if (onResize) out.off?.("resize", onResize);
      for (const restore of restores) restore();
      region?.finish();
    },
  };
}
