/**
 * Terminal pieces for the import / consolidate progress screen: pure line
 * formatting plus the one owner of the live region. Nothing here decides what
 * a step is called (INIT_PROMPTS) or when it changes (tty-progress.ts).
 */

/** Below this many columns the bar is dropped so the count survives. */
export const BAR_MIN_COLUMNS = 60;
const BAR_CELLS = 20;
const FALLBACK_COLUMNS = 80;

export interface ProgressLine {
  label: string;
  done: number;
  /** 0 = no per-unit count for this step (no bar, no "n of m"). */
  total: number;
  elapsedMs: number;
  /** "~33m left", "estimating…", or null for nothing. */
  eta: string | null;
}

/** `0:03:12`, `2:20:41`. Whole-run clock; ticks every second on a TTY. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** `45s`, `3m 20s`, `2h 21m`. For "Took …" once the run is over. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const totalMin = Math.floor(total / 60);
  if (totalMin < 60) return `${totalMin}m ${total % 60}s`;
  const h = Math.floor(totalMin / 60);
  return `${h}h ${totalMin % 60}m`;
}

export function terminalColumns(columns: number | undefined): number {
  return columns && columns > 0 ? columns : FALLBACK_COLUMNS;
}

/**
 * Never as wide as the terminal: a line that reaches the last column wraps on
 * some terminals, and `\r` then returns only to the wrapped row.
 */
export function fitLine(line: string, columns: number): string {
  const max = Math.max(10, columns - 1);
  if (line.length <= max) return line;
  return `${line.slice(0, max - 1)}…`;
}

export function progressBar(done: number, total: number): string {
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  const filled = Math.round(ratio * BAR_CELLS);
  return `[${"█".repeat(filled)}${"░".repeat(BAR_CELLS - filled)}]`;
}

/**
 * Label, bar, count, clock, time left. When the terminal is too narrow the
 * time left goes first, then the clock, so the count is the last to be cut.
 */
export function renderProgressLine(p: ProgressLine, columns: number): string {
  const head = [p.label];
  if (p.total > 0) {
    if (columns >= BAR_MIN_COLUMNS) head.push(progressBar(p.done, p.total));
    head.push(`${p.done} of ${p.total}`);
  }
  const clock = formatClock(p.elapsedMs);
  const tries = [
    p.eta ? [...head, clock, p.eta] : [...head, clock],
    [...head, clock],
    head,
  ];
  const max = Math.max(10, columns - 1);
  for (const parts of tries) {
    const line = parts.join("  ");
    if (line.length <= max) return line;
  }
  return fitLine(head.join("  "), columns);
}

export interface LiveRegion {
  /** Repaint both lines in place. `second` null = one-line region. */
  paint(first: string, second: string | null): void;
  /** Print a finished line above the region, then repaint it. */
  log(text: string): void;
  /** Leave the last first line on screen, clear the second, end the line. */
  finish(): void;
  columns(): number;
}

/**
 * The one writer of the live lines. The cursor rests at the start of the first
 * line between paints, so the next paint and `log` both start from a known
 * place. `\x1b[K` clears to the end of the line; `\x1b[1A` moves up one row.
 */
export function createLiveRegion(out: NodeJS.WriteStream): LiveRegion {
  let first = "";
  let second: string | null = null;
  let painted = false;
  let rows = 0;

  const cols = () => terminalColumns(out.columns);

  const draw = () => {
    const c = cols();
    let text = `\r\x1b[K${fitLine(first, c)}`;
    if (second !== null) {
      text += `\n\x1b[K${fitLine(second, c)}\x1b[1A\r`;
      rows = 2;
    } else {
      if (rows === 2) text += `\n\x1b[K\x1b[1A\r`;
      else text += "\r";
      rows = 1;
    }
    out.write(text);
    painted = true;
  };

  const clear = () => {
    if (!painted) return;
    out.write(rows === 2 ? `\r\x1b[K\n\x1b[K\x1b[1A\r` : `\r\x1b[K`);
  };

  return {
    paint(nextFirst, nextSecond) {
      first = nextFirst;
      second = nextSecond;
      draw();
    },
    log(text) {
      clear();
      out.write(`${text}\n`);
      if (painted) draw();
    },
    finish() {
      if (!painted) return;
      let text = `\r\x1b[K${fitLine(first, cols())}`;
      text += rows === 2 ? `\n\x1b[K` : "\n";
      out.write(text);
      painted = false;
      rows = 0;
    },
    columns: cols,
  };
}
