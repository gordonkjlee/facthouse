/**
 * Instant used for historic recency windows. One definition for the 7d/30d
 * count and the extract filter.
 *
 * Speech time first. Cursor has no said-at: copy stamps `metadata.source_mtime`
 * (transcript file last written) without writing `occurred_at`. Copy time is
 * last — a first Cursor copy without that stamp still looks like “now”.
 */

export const SOURCE_MTIME_META = "source_mtime";

function parseInstant(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

function sourceMtimeOf(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const value = (metadata as Record<string, unknown>)[SOURCE_MTIME_META];
  return typeof value === "string" ? value : null;
}

/** The parts of a line its said time is read from. */
export interface TimedLine {
  occurred_at?: string | null;
  metadata?: unknown;
}

/**
 * When a line was said, as far as the store knows, or null. Speech time
 * first; else the time its transcript file was last written, which every
 * line in the file was said at or before. Never copy time: a line copied
 * today was not said today.
 */
export function saidTimeMs(event: TimedLine): number | null {
  const said = parseInstant(event.occurred_at);
  if (said != null) return said;
  return parseInstant(sourceMtimeOf(event.metadata));
}

/**
 * When a fact was said: the time of the line it was found in, else the
 * latest said time among the lines it was extracted from (it was said no
 * later than that). Null when no line carries a time. An ISO instant.
 */
export function saidAtFor(
  primary: TimedLine | null | undefined,
  lines: readonly TimedLine[],
): string | null {
  let at = primary ? saidTimeMs(primary) : null;
  if (at == null) {
    for (const line of lines) {
      const t = saidTimeMs(line);
      if (t != null && (at == null || t > at)) at = t;
    }
  }
  return at == null ? null : new Date(at).toISOString();
}

/**
 * A said time as stored: never later than the instant the row is written.
 * A line dated ahead of the clock was not said in the future.
 */
export function saidNoLaterThan(saidAt: string | null | undefined, now: string): string | null {
  if (!saidAt) return null;
  const said = Date.parse(saidAt);
  if (Number.isNaN(said)) return null;
  return said > Date.parse(now) ? now : saidAt;
}

export function lineTimeMs(event: {
  occurred_at?: string | null;
  created_at?: string | null;
  metadata?: unknown;
}): number {
  const said = saidTimeMs(event);
  if (said != null) return said;
  const copied = parseInstant(event.created_at);
  if (copied != null) return copied;
  return Number.POSITIVE_INFINITY;
}
