/**
 * The one definition of the text a store can hold.
 *
 * Neither engine can hold a NUL (U+0000) in a text value: Postgres refuses it
 * in any text parameter (`invalid byte sequence for encoding "UTF8": 0x00`),
 * and node:sqlite stores it but reads the text back cut at the NUL on some
 * releases (the rest silently lost) and whole, NUL included, on others. Text a
 * client, a model or a copied transcript sends can hold
 * one, so every write of such text passes through here:
 *
 * - free text (a fact, its context, a line, a speaker, a hypothesis, the
 *   summary the engine stores) has every NUL removed — the words are kept, and a fact is never
 *   lost or a run stopped for a character that carries no meaning in text;
 * - an id or a reference holding a NUL names nothing the store holds, so it
 *   is treated as absent (removing the NUL could name something else) — except
 *   where an older SQLite store already holds that exact id (`lookupId`);
 * - a label (a client's name, a project) is text: every NUL removed;
 * - lookup text (a search, a name, a topic) is matched as it is stored: every
 *   NUL removed;
 * - text with nothing but spaces once NULs are removed is no text.
 *
 * Fields with a shape of their own keep their own rule, which refuses a NUL:
 * domain hints (`usableDomain`, stage-shapes.ts), entity names
 * (entity-shape.ts), model summaries and supersede reasons.
 */

import type { Db } from "./connection.js";

const NUL = "\u0000";

/** A string with every NUL removed; any other value unchanged. */
export function storableText<T>(s: T): T {
  return typeof s === "string" && s.includes(NUL) ? (s.replaceAll(NUL, "") as T) : s;
}

/** Null for null or undefined, else `storableText` of the value. */
export function storableTextOrNull<T>(s: T | null | undefined): T | null {
  return s == null ? null : storableText(s);
}

/** An id or reference as given; null when absent, not a string, or holding a NUL. */
export function storableId(s: unknown): string | null {
  return typeof s === "string" && s !== "" && !s.includes(NUL) ? s : null;
}

/**
 * An id a lookup binds, or null when nothing on this store can match it (no
 * query). Postgres holds no NUL, so an id holding one names nothing there. A
 * SQLite store written before NULs were removed can hold ids with one, and
 * SQLite matches a bound id exactly, so there the id is looked up as given.
 */
export function lookupId(db: Pick<Db, "dialect">, id: unknown): string | null {
  if (typeof id !== "string") return null;
  return db.dialect === "sqlite" ? id : storableId(id);
}

/** A string with something other than spaces once NULs are removed. */
export function hasText(s: unknown): boolean {
  return typeof s === "string" && storableText(s).trim() !== "";
}

/**
 * The whole text of SQLite rows an older engine stored with a NUL, which a
 * plain node:sqlite read returns cut at the NUL on some releases and whole on
 * others; read as bytes, it is whole on every release. For the rows of `from` matching
 * `where` in which any of `cols` holds a NUL, each of `cols` read as bytes and
 * decoded (NUL kept), keyed by `id`. Postgres cannot hold a NUL: empty.
 * `from`, `cols` and `where` are SQL written by the caller, never input.
 */
export async function wholeSqliteText(
  db: Db,
  from: string,
  cols: readonly string[],
  where: string,
  params: ReadonlyArray<string | number | null>,
): Promise<Map<string, Record<string, string | null>>> {
  const out = new Map<string, Record<string, string | null>>();
  if (db.dialect !== "sqlite" || cols.length === 0) return out;
  const holdsNul = cols.map((c) => `instr(CAST(${c} AS BLOB), x'00') > 0`).join(" OR ");
  const rows = (await db
    .prepare(
      `SELECT id, ${cols.map((c) => `CAST(${c} AS BLOB) AS ${c}`).join(", ")}
         FROM ${from} WHERE (${where}) AND (${holdsNul})`,
    )
    .all(...params)) as Array<Record<string, unknown>>;
  const decoder = new TextDecoder("utf-8");
  for (const row of rows) {
    const whole: Record<string, string | null> = {};
    for (const c of cols) {
      const v = row[c];
      whole[c] = v == null ? null : v instanceof Uint8Array ? decoder.decode(v) : String(v);
    }
    out.set(String(row.id), whole);
  }
  return out;
}
