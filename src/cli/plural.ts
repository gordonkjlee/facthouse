/**
 * The one plural helper for counts a person reads: `1 line`, `86,900 lines`.
 * en-GB digit grouping, as doctor's `formatCount`. Pass `many` when the
 * plural is not the noun plus "s" (`count(n, "line was", "lines were")`).
 */
export function count(n: number, noun: string, many: string = `${noun}s`): string {
  return `${n.toLocaleString("en-GB")} ${n === 1 ? noun : many}`;
}
