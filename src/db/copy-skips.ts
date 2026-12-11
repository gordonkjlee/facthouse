/**
 * Transcript files the copy step decided not to copy (automated runs).
 *
 * One row per file, written before any line of it is copied, so a skipped
 * file is never half in the store. Read on every copy pass in place of the
 * file itself; counted by stats.
 */

import type { Db } from "./connection.js";

export type CopySkipReason = "entrypoint" | "temp-folder";

export interface CopySkip {
  path: string;
  reason: CopySkipReason;
  /** The `entrypoint` value that decided it, or null for the temp-folder fallback. */
  marker: string | null;
  checked_at: string;
}

export async function getCopySkip(db: Db, filePath: string): Promise<CopySkip | null> {
  const row = (await db
    .prepare(`SELECT path, reason, marker, checked_at FROM copy_skips WHERE path = ?`)
    .get(filePath)) as CopySkip | undefined;
  return row ?? null;
}

export async function recordCopySkip(
  db: Db,
  skip: Omit<CopySkip, "checked_at">,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO copy_skips (path, reason, marker, checked_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET reason = excluded.reason,
         marker = excluded.marker, checked_at = excluded.checked_at`,
    )
    .run(skip.path, skip.reason, skip.marker, new Date().toISOString());
}

export async function clearCopySkip(db: Db, filePath: string): Promise<void> {
  await db.prepare(`DELETE FROM copy_skips WHERE path = ?`).run(filePath);
}

export async function countCopySkips(db: Db): Promise<number> {
  const row = (await db.prepare(`SELECT COUNT(*) AS n FROM copy_skips`).get()) as
    | { n: number | string }
    | undefined;
  return Number(row?.n ?? 0);
}
