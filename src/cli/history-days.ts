/**
 * The one parser for a history window in days (`30d`): init's history
 * choice, `import --since` and `consolidate --since`. One bound for all three.
 */

/** 100 years: past this a window in days is not a date anyone means. */
export const MAX_HISTORY_DAYS = 36_500;

/**
 * `30d` → 30; more than {@link MAX_HISTORY_DAYS} → `"too-many"`; anything
 * else (including `0d`, `all`, a bare number) → null. Trimmed, any case.
 */
export function parseDays(token: string): number | "too-many" | null {
  const m = /^([1-9]\d*)d$/.exec(token.trim().toLowerCase());
  if (!m) return null;
  const days = Number(m[1]);
  return days > MAX_HISTORY_DAYS ? "too-many" : days;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Why `consolidate --since` refused its value (printed as is, before any intro). */
export const SINCE_PROMPTS = {
  tooMany: (raw: string) =>
    `--since ${raw} is more than 100 years; use a date such as 1990-01-01.`,
  noSuchDate: (raw: string) => `--since ${raw} is no such date.`,
  before1970: (raw: string) => `--since ${raw} is before 1970.`,
  notPast: (raw: string) =>
    `--since ${raw} is today or later: it would skip every line said before it. For recent lines only, use 1d.`,
  invalid: (raw: string) =>
    `--since takes a number of days such as 30d or a past date such as 2026-11-01 (got ${JSON.stringify(raw)}).`,
  needsExtract:
    "--since sets older waiting lines aside before extract runs, so it needs the extract step (drop -c / -i, or add -e).",
  withRetry:
    "--since and --retry-quarantine cannot run together: a retry re-reads set-aside chunks; run them one at a time.",
} as const;

/**
 * `consolidate --since`: `Nd` → the instant N days before `now`;
 * `YYYY-MM-DD` → local midnight that day, which must be a real date, not
 * before 1970, and before today. Anything else, `all` included, is refused
 * with the sentence to print.
 */
export function parseSinceInstant(
  raw: string,
  now: Date = new Date(),
): { ok: true; since: Date } | { ok: false; message: string } {
  const token = raw.trim();
  const days = parseDays(token);
  if (days === "too-many") return { ok: false, message: SINCE_PROMPTS.tooMany(token) };
  if (typeof days === "number") return { ok: true, since: new Date(now.getTime() - days * DAY_MS) };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(token);
  if (!m) return { ok: false, message: SINCE_PROMPTS.invalid(raw) };
  const [y, mo, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // Built year-safely: `new Date(y, …)` reads 0–99 as 1900–1999.
  const d = new Date(0);
  d.setFullYear(y, mo - 1, day);
  d.setHours(0, 0, 0, 0);
  if (d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== day) {
    return { ok: false, message: SINCE_PROMPTS.noSuchDate(token) };
  }
  if (y < 1970) return { ok: false, message: SINCE_PROMPTS.before1970(token) };
  const today = new Date(now.getTime());
  today.setHours(0, 0, 0, 0);
  if (d.getTime() >= today.getTime()) return { ok: false, message: SINCE_PROMPTS.notPast(token) };
  return { ok: true, since: d };
}
