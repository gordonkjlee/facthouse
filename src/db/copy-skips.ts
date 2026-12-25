/**
 * Conversations the copy step decided not to copy (automated runs).
 *
 * Keyed like copy progress: client kind + conversation (see
 * `watermarkKeyForPath`), with the path it was decided from kept as a hint.
 * A moved home, or a second copy of the same conversation, is therefore
 * neither read again nor counted twice. One row is written before any line
 * of the conversation is copied, so a skipped run is never half in the store.
 */

import type { Db } from "./connection.js";
import { storableTextOrNull } from "./stored-text.js";

export type CopySkipReason = "entrypoint" | "temp-folder";

export interface CopySkip {
  source_kind: string;
  conversation_key: string;
  /** The file the verdict was read from (a hint; another copy may live elsewhere). */
  path: string;
  reason: CopySkipReason;
  /** The `entrypoint` value that decided it, or null for the temp-folder fallback. */
  marker: string | null;
  checked_at: string;
}

const COLUMNS = "source_kind, conversation_key, path, reason, marker, checked_at";

export async function getCopySkip(
  db: Db,
  sourceKind: string,
  conversationKey: string,
): Promise<CopySkip | null> {
  const row = (await db
    .prepare(`SELECT ${COLUMNS} FROM copy_skips WHERE source_kind = ? AND conversation_key = ?`)
    .get(sourceKind, conversationKey)) as CopySkip | undefined;
  return row ?? null;
}

/** Every skipped conversation of one client kind, for one in-memory set per copy pass. */
export async function copySkipKeys(db: Db, sourceKind: string): Promise<Set<string>> {
  const rows = (await db
    .prepare(`SELECT conversation_key FROM copy_skips WHERE source_kind = ?`)
    .all(sourceKind)) as Array<{ conversation_key: string }>;
  return new Set(rows.map((r) => r.conversation_key));
}

export async function recordCopySkip(
  db: Db,
  skip: Omit<CopySkip, "checked_at">,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO copy_skips (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_kind, conversation_key) DO NOTHING`,
    )
    .run(
      skip.source_kind,
      skip.conversation_key,
      skip.path,
      skip.reason,
      // A label read from the transcript (its entrypoint), as a store can hold it.
      storableTextOrNull(skip.marker),
      new Date().toISOString(),
    );
}

export async function clearCopySkip(
  db: Db,
  sourceKind: string,
  conversationKey: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM copy_skips WHERE source_kind = ? AND conversation_key = ?`)
    .run(sourceKind, conversationKey);
}

export async function countCopySkips(db: Db): Promise<number> {
  const row = (await db.prepare(`SELECT COUNT(*) AS n FROM copy_skips`).get()) as
    | { n: number | string }
    | undefined;
  return Number(row?.n ?? 0);
}
