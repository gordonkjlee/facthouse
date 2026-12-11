/**
 * Terminal pieces for the import / consolidate progress screen: pure line
 * formatting plus the one owner of the live region. Nothing here decides what
 * a step is called (INIT_PROMPTS) or when it changes (tty-progress.ts).
 */

const BAR_CELLS = 20;
const SHORT_BAR_CELLS = 10;
const FALLBACK_COLUMNS = 80;

export interface ProgressLine {
  label: string;
  done: number;
  /** 0 = no per-unit count for this step (no bar, no "n of m"). */
  total: number;
  elapsedMs: number;
  /** "~33m left in this step", "estimating…", or null for nothing. */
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
 * Terminal cells one code point takes. Wide (East Asian Wide / Fullwidth,
 * emoji) is 2. Ambiguous-width punctuation we print (… ·) is also counted as
 * 2: a CJK-locale terminal draws it wide, and over-counting only shortens a
 * line, while under-counting wraps it.
 */
function codePointCells(cp: number): number {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp < 0x7f) return 1;
  if (cp === 0x2026 || cp === 0x00b7) return 2;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function cellWidth(text: string): number {
  let cells = 0;
  for (const ch of text) cells += codePointCells(ch.codePointAt(0)!);
  return cells;
}

/**
 * Never as wide as the terminal: a line that reaches the last column wraps on
 * some terminals, and `\r` then returns only to the wrapped row. Counted in
 * terminal cells, not string length.
 */
export function fitLine(line: string, columns: number): string {
  const max = Math.max(10, columns - 1);
  if (cellWidth(line) <= max) return line;
  const room = max - cellWidth("…");
  let out = "";
  let cells = 0;
  for (const ch of line) {
    const w = codePointCells(ch.codePointAt(0)!);
    if (cells + w > room) break;
    out += ch;
    cells += w;
  }
  return `${out}…`;
}

/** ASCII on purpose: block glyphs are ambiguous-width and draw double in some locales. */
export function progressBar(done: number, total: number, cells = BAR_CELLS): string {
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  const filled = Math.round(ratio * cells);
  return `[${"#".repeat(filled)}${"-".repeat(cells - filled)}]`;
}

/**
 * Label, bar, count, clock, time left. When the terminal is too narrow the
 * pieces go in this order: the full bar shrinks, then the bar goes, then the
 * time left, then the clock. The count is the last thing cut.
 */
export function renderProgressLine(p: ProgressLine, columns: number): string {
  const count = p.total > 0 ? [`${p.done} of ${p.total}`] : [];
  const bar = (cells: number) =>
    p.total > 0 ? [progressBar(p.done, p.total, cells)] : [];
  const clock = formatClock(p.elapsedMs);
  const eta = p.eta ? [p.eta] : [];
  const tries = [
    [p.label, ...bar(BAR_CELLS), ...count, clock, ...eta],
    [p.label, ...bar(SHORT_BAR_CELLS), ...count, clock, ...eta],
    [p.label, ...count, clock, ...eta],
    [p.label, ...count, clock],
    [p.label, ...count],
  ];
  const max = Math.max(10, columns - 1);
  for (const parts of tries) {
    const line = parts.join("  ");
    if (cellWidth(line) <= max) return line;
  }
  return fitLine([p.label, ...count].join("  "), columns);
}

export interface LiveRegion {
  /** Repaint both lines in place. `second` null = one-line region. */
  paint(first: string, second: string | null): void;
  /** Print a finished line above the region, then repaint it. */
  log(text: string): void;
  /**
   * Run a write that does not belong to the region (another module's
   * console.error) with the region cleared first and repainted after, so the
   * text lands on its own rows instead of over the live line.
   */
  around(write: () => void, endsWithNewline: boolean): void;
  /** Leave the last first line on screen, clear the second, end the line. */
  finish(): void;
  columns(): number;
}

/**
 * The one writer of the live lines. The cursor rests at the start of the first
 * line between paints, so the next paint and `log` both start from a known
 * place. `\x1b[K` clears to the end of the line; `\x1b[1A` moves up one row.
 * `raw` is the stream's own write, taken before anyone wraps it.
 */
export function createLiveRegion(
  out: NodeJS.WriteStream,
  raw: (text: string) => void = (text) => {
    out.write(text);
  },
): LiveRegion {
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
    raw(text);
    painted = true;
  };

  const clear = () => {
    if (!painted) return;
    raw(rows === 2 ? `\r\x1b[K\n\x1b[K\x1b[1A\r` : `\r\x1b[K`);
  };

  return {
    paint(nextFirst, nextSecond) {
      first = nextFirst;
      second = nextSecond;
      draw();
    },
    log(text) {
      clear();
      raw(`${text}\n`);
      if (painted) draw();
    },
    around(write, endsWithNewline) {
      clear();
      write();
      if (!endsWithNewline) raw("\n");
      if (painted) draw();
    },
    finish() {
      if (!painted) return;
      let text = `\r\x1b[K${fitLine(first, cols())}`;
      text += rows === 2 ? `\n\x1b[K` : "\n";
      raw(text);
      painted = false;
      rows = 0;
    },
    columns: cols,
  };
}
