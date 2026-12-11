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
  createLiveRegion,
  renderProgressLine,
  type LiveRegion,
} from "./progress-screen.js";
import type { IntegrateProgressStep } from "../intelligence/consolidate.js";
import { stageModelLabel } from "../intelligence/stage-router.js";
import type { ConsolidateSteps } from "../intelligence/steps.js";
import type { IntelligenceConfig } from "../types/config.js";

const TICK_MS = 1000;
const TIP_EVERY_MS = 20_000;
const TIP_PREFIX = "Tip: ";

type StepKey =
  | "extract"
  | "prepare"
  | IntegrateProgressStep
  | "embedCheck"
  | "embed";

export interface ProgressStart {
  /** Model label per step this run uses (`cli/haiku`); omitted steps do not run. */
  models: { extract?: string; integrate?: string };
  /** Store the run works on: tips name it in any command they show. */
  dataDir: string;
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
  /** A finished message during the run, printed above the live line. */
  log: (text: string) => void;
  /** Milliseconds since `start` (0 before it). */
  elapsedMs: () => number;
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
  const integrate = [
    ...new Set(
      (["reconcile", "supersede", "summarise"] as const).map((stage) =>
        stageModelLabel(intel, stage, env),
      ),
    ),
  ].join(" + ");
  return {
    extract: steps.extract ? stageModelLabel(intel, "extract", env) : undefined,
    integrate: steps.integrate ? integrate : undefined,
  };
}

export function createTtyProgress(
  opts: {
    json?: boolean;
    out?: NodeJS.WriteStream;
    now?: () => number;
    /** Repaint interval; tests pass 0 to repaint only on events. */
    tickMs?: number;
  } = {},
): TtyProgress {
  const out = opts.out ?? process.stdout;
  const now = opts.now ?? Date.now;
  const silent = Boolean(opts.json);
  const tty = !silent && Boolean(out.isTTY);
  const tickMs = opts.tickMs ?? TICK_MS;

  let startedAt: number | null = null;
  let tips: string[] = [];
  let region: LiveRegion | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let onResize: (() => void) | undefined;
  let stopped = false;

  let step: StepKey | null = null;
  let label = "";
  let done = 0;
  let total = 0;
  /** Piped output: the last 10% band printed for this step (0 = none yet). */
  let band = 0;
  const chunkEta = new ChunkEta();
  const rateEta = new RateEta();

  const elapsedMs = () => (startedAt === null ? 0 : now() - startedAt);

  const etaText = (): string | null => {
    if (total <= 0 || step === "prepare" || step === "embedCheck") return null;
    const left = total - done;
    if (left <= 0) return null;
    const ms =
      step === "extract" || step === "embed"
        ? chunkEta.etaMs(left)
        : rateEta.etaMs(left, now());
    return ms == null ? INIT_PROMPTS.progressEstimating : INIT_PROMPTS.progressLeft(ms);
  };

  const tipLine = (columns: number): string | null => {
    // Tips with a command must not be cut: a truncated path is worse than none.
    const fits = tips.filter((t) => TIP_PREFIX.length + t.length <= columns - 1);
    if (fits.length === 0) return null;
    const i = Math.floor(elapsedMs() / TIP_EVERY_MS) % fits.length;
    return `${TIP_PREFIX}${fits[i]}`;
  };

  const repaint = () => {
    if (!tty || stopped || step === null) return;
    if (!region) region = createLiveRegion(out);
    const columns = region.columns();
    region.paint(
      renderProgressLine(
        { label, done, total, elapsedMs: elapsedMs(), eta: etaText() },
        columns,
      ),
      tipLine(columns),
    );
  };

  const ensureClock = () => {
    if (startedAt === null) startedAt = now();
    if (!tty || timer || tickMs <= 0) return;
    timer = setInterval(repaint, tickMs);
    timer.unref?.();
    onResize = () => repaint();
    out.on?.("resize", onResize);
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
      if (!tty && !silent && nextTotal === 0 && next !== "extract") {
        out.write(`${nextLabel}…\n`);
      }
    }
  };

  const advance = (nextDone: number) => {
    // A lower count for the same step is a late or repeated report, not news.
    if (nextDone < done) return;
    done = nextDone;
    if (step !== "extract" && step !== "embed") rateEta.note(done, now());
    if (!tty && !silent && total > 0) {
      const nextBand = Math.floor((done / total) * 10);
      if (nextBand > band) {
        band = nextBand;
        out.write(`${INIT_PROMPTS.progressMilestone(label, done, total)}\n`);
      }
    }
    repaint();
  };

  return {
    start(info) {
      if (silent) return;
      startedAt = now();
      tips = INIT_PROMPTS.waitTips(info.dataDir);
      const lines = [INIT_PROMPTS.progressModels(info.models)];
      if (tty) {
        if (info.models.extract && info.models.integrate) {
          lines.push(INIT_PROMPTS.progressPerStep);
        }
        lines.push(INIT_PROMPTS.progressStopHint);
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
      enterStep(which, INIT_PROMPTS.progressStep[which], t);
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
    log(text) {
      if (silent) return;
      if (tty && region && !stopped) region.log(text);
      else out.write(`${text}\n`);
    },
    elapsedMs,
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      if (onResize) out.off?.("resize", onResize);
      region?.finish();
    },
  };
}
