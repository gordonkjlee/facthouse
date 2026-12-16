/**
 * The one way this package writes a day and a time for a person to read:
 * local time, fixed English month names (ICU spells September differently by
 * version, so `toLocaleDateString` would change what a test sees and what a
 * person reads across Node releases). Shared by the CLI and the MCP tools.
 * JSON keeps ISO instants; these are for text only.
 */

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** `26 Nov 2026`, local time. */
export function formatDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** `8 Dec 2026, 14:32`, local time, 24-hour. */
export function formatDayTime(ms: number): string {
  const d = new Date(ms);
  return `${formatDay(ms)}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
