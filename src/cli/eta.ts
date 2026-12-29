/**
 * TTY remaining-time from recent model-chunk samples. Skips do not sample.
 */

const WINDOW = 8;
const MIN_SAMPLES = 3;

export class ChunkEta {
  private readonly durations: number[] = [];
  private readonly lines: number[] = [];

  noteModelChunk(durationMs: number, lineCount: number): void {
    if (!(durationMs > 0) || !(lineCount > 0)) return;
    this.durations.push(durationMs);
    this.lines.push(lineCount);
    if (this.durations.length > WINDOW) {
      this.durations.shift();
      this.lines.shift();
    }
  }

  /** Same estimator; units are facts in an embed batch, not extract lines. */
  noteBatch(durationMs: number, factCount: number): void {
    this.noteModelChunk(durationMs, factCount);
  }

  reset(): void {
    this.durations.length = 0;
    this.lines.length = 0;
  }

  /** Remaining milliseconds, or null until MIN_SAMPLES model chunks. */
  etaMs(linesLeft: number): number | null {
    if (this.durations.length < MIN_SAMPLES || linesLeft <= 0) return null;
    const meanMs =
      this.durations.reduce((a, b) => a + b, 0) / this.durations.length;
    const meanLines =
      this.lines.reduce((a, b) => a + b, 0) / this.lines.length;
    if (!(meanLines > 0)) return null;
    return Math.round((linesLeft / meanLines) * meanMs);
  }
}

/**
 * Remaining time for a step whose units are not model chunks (integrate
 * sub-steps): the rate over the last few progress events. Silent until the
 * step has both enough events and enough time behind it, so one quick fact
 * never produces a confident number.
 */
export class RateEta {
  private readonly window: Array<{ at: number; done: number }> = [];
  private startedAt: number | null = null;

  constructor(
    private readonly size = 20,
    private readonly minEvents = 5,
    private readonly minMs = 20_000,
    /**
     * Measure the rate up to the last event, not up to now: for units that
     * land rarely and in a lump (an integrate batch), so the estimate holds
     * still between them instead of climbing until the next one.
     */
    private readonly untilLastEvent = false,
  ) {}

  note(done: number, at: number = Date.now()): void {
    if (this.startedAt === null) this.startedAt = at;
    this.window.push({ at, done });
    if (this.window.length > this.size) this.window.shift();
  }

  reset(): void {
    this.window.length = 0;
    this.startedAt = null;
  }

  etaMs(left: number, now: number = Date.now()): number | null {
    if (left <= 0 || this.startedAt === null) return null;
    if (this.window.length < this.minEvents) return null;
    if (now - this.startedAt < this.minMs) return null;
    const first = this.window[0];
    const last = this.window[this.window.length - 1];
    const units = last.done - first.done;
    const span = (this.untilLastEvent ? last.at : now) - first.at;
    if (!(units > 0) || !(span > 0)) return null;
    return Math.round((left * span) / units);
  }
}

/** `45s`, `12m`, `2h 20m`. Minutes are rounded; hours keep their minutes. */
export function formatEta(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}
