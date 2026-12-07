/**
 * How a caller's text becomes a full-text query. One definition for the
 * three word searches: facts, pending candidates and raw lines.
 *
 * Two forms come from the same words:
 *
 *   - every: each word must be in the row. Precise, and empty as soon as the
 *     caller adds one word the row does not have ("kaleidoscope kept where"
 *     against "keeps a kaleidoscope on the shelf").
 *   - any: at least one word is in the row, ranked. This is what finds a fact
 *     from an ordinary question.
 *
 * Words are matched as written, apart from case. There is no stemming and no
 * list of words to ignore: both are a language's opinion, and the index ships none.
 */

/** Most words an any-word query carries; a longer text uses its first words. */
export const ANY_WORD_CAP = 24;

/**
 * Strip FTS5 operators from a query string so it can be safely passed to MATCH.
 * Wraps each whitespace-delimited term in double quotes to force literal matching.
 * Note: this is per-term matching, not phrase matching. "hiking in mountains"
 * becomes three separate term matches, not a phrase. Every term must match.
 * Returns empty string if input is empty/whitespace-only.
 */
export function sanitiseFtsQuery(query: string): string {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return "";
  return terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" ");
}

/** User text for `plainto_tsquery`. Accepts raw or FTS5-quoted sanitiseFtsQuery output. */
export function ftsQueryText(query: string): string | null {
  const text = query.replace(/"/g, " ").replace(/\s+/g, " ").trim();
  return text === "" ? null : text;
}

export interface KeywordQuery {
  /** The caller's words, quotes removed, in order, without repeats. */
  words: string[];
  /** FTS5 MATCH text requiring every word. Empty when there are no words. */
  every: string;
  /**
   * FTS5 MATCH text accepting any word. Null when there are fewer than two
   * distinct words: one word has only one form.
   */
  any: string | null;
}

/** Both forms of a caller's text. Nothing the caller types reaches the query syntax. */
export function keywordQuery(text: string): KeywordQuery {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const raw of text.trim().split(/\s+/)) {
    const word = raw.replace(/"/g, "");
    const key = word.toLowerCase();
    if (word === "" || seen.has(key)) continue;
    seen.add(key);
    words.push(word);
  }
  const every = sanitiseFtsQuery(text);
  const capped = words.slice(0, ANY_WORD_CAP);
  const any = capped.length >= 2 ? capped.map((w) => `"${w}"`).join(" OR ") : null;
  return { words: capped, every, any };
}

/**
 * Postgres: the SQL for an any-word match over a tsvector column.
 *
 * `tsquery` is the words joined with OR, each parsed by `plainto_tsquery` so
 * a word is data, never syntax. `matched` counts how many of the words a row
 * has. `ts_rank` has no weighting for how rare a word is, so rows are ordered
 * by `matched` first: a row with two of the caller's words comes before a row
 * with one common word many times.
 *
 * Bind `params` once for `matched` and once for `tsquery`, in the order the
 * two fragments appear in the statement.
 */
export function pgAnyWord(column: string, words: readonly string[]): {
  tsquery: string;
  matched: string;
  params: string[];
} {
  const one = "plainto_tsquery('simple', ?)";
  return {
    tsquery: words.map(() => one).join(" || "),
    matched: words.map(() => `(${column} @@ ${one})::int`).join(" + "),
    params: [...words],
  };
}
