/**
 * Per-file copy watermarks, and the lines copy has already stored.
 *
 * Each source file is tailed from a durable (path, byte offset, fingerprint)
 * so a crash/resume inserts new lines only, and a truncated or replaced file
 * is detected rather than tailed from a stale offset.
 *
 * Progress also belongs to a conversation: each row names the client kind
 * and the conversation the file holds, so a file seen at a new path (a moved
 * home, a backup copy) can continue from where that conversation already got
 * to instead of being read again. `source_line_ids` remembers each copied
 * line, so a line copied since schema 34 is not inserted twice, from this
 * file or another copy of it. A line with its own top-level `uuid` is
 * identified by that uuid and its text; a line without one by its position
 * and text. Copy is idempotent by line identity — the same physical record,
 * never "similar" records — so this is not deduplication of meaning.
 *
 * Neither table is pruned: a line whose events were pruned is never copied
 * back in. `source_line_ids` holds one 64-bit integer per copied line (about
 * ten bytes in SQLite), which counts towards the store's disk budget like
 * every other table.
 */

import path from "node:path";
import { withTransaction } from "./connection.js";
import type { Db } from "./connection.js";

export interface SourceWatermark {
  path: string;
  byte_offset: number;
  line_number: number;
  fingerprint: string;
  updated_at: string;
  /** Client kind (`claude-code`, `cursor`, `grok`). */
  source_kind: string;
  /** The conversation the file holds, as the copier names it. */
  conversation_key: string;
}

const COLUMNS =
  "path, byte_offset, line_number, fingerprint, updated_at, source_kind, conversation_key";

/** Retrieve the watermark for a file, or null if it has never been copied. */
export async function getWatermark(
  db: Db,
  filePath: string,
): Promise<SourceWatermark | null> {
  const row = (await db
    .prepare(`SELECT ${COLUMNS} FROM source_watermarks WHERE path = ?`)
    .get(filePath)) as SourceWatermark | undefined;
  return row ?? null;
}

/**
 * Every file of one conversation the store has copied, furthest first.
 * One indexed lookup; used only when a file has no row of its own.
 */
export async function conversationWatermarks(
  db: Db,
  sourceKind: string,
  conversationKey: string,
): Promise<SourceWatermark[]> {
  return (await db
    .prepare(
      `SELECT ${COLUMNS} FROM source_watermarks
        WHERE source_kind = ? AND conversation_key = ?
        ORDER BY byte_offset DESC, path`,
    )
    .all(sourceKind, conversationKey)) as unknown as SourceWatermark[];
}

/** Insert or replace the watermark for a file. */
export async function upsertWatermark(
  db: Db,
  watermark: Omit<SourceWatermark, "updated_at">,
): Promise<SourceWatermark> {
  const updated_at = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO source_watermarks (${COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         byte_offset = excluded.byte_offset,
         line_number = excluded.line_number,
         fingerprint = excluded.fingerprint,
         updated_at = excluded.updated_at,
         source_kind = excluded.source_kind,
         conversation_key = excluded.conversation_key`,
    )
    .run(
      watermark.path,
      watermark.byte_offset,
      watermark.line_number,
      watermark.fingerprint,
      updated_at,
      watermark.source_kind,
      watermark.conversation_key,
    );
  return { ...watermark, updated_at };
}

/**
 * Record a copied line. True when it is new to the store; false when the
 * same line of the same conversation was already copied (from this file or
 * another copy of it), so its events must not be inserted again. `lineId` is
 * a signed 64-bit integer written in decimal (see `lineIdentity`).
 */
export async function claimLine(db: Db, lineId: string): Promise<boolean> {
  const result = await db
    .prepare(`INSERT INTO source_line_ids (id) VALUES (?) ON CONFLICT DO NOTHING`)
    .run(lineId);
  return Number(result.changes) > 0;
}

/**
 * The client kind and conversation a copied file belongs to, from its path
 * alone (no file is read). The migration uses this to place rows written
 * before conversations were recorded; it must name the same conversation the
 * copier does for each client's layout (tests hold the two together):
 *
 * - Grok: `sessions/<group>/<id>/chat_history.jsonl` — the directory name.
 * - Cursor: `projects/<group>/agent-transcripts/[<id>/]<id>.jsonl` — basename.
 * - Claude Code: `projects/<group>/[sessions/[<x>/]]<id>.jsonl` — basename.
 */
export function watermarkKeyForPath(filePath: string): {
  source_kind: string;
  conversation_key: string;
} {
  const parts = filePath.split(/[\\/]+/).filter(Boolean);
  const base = parts[parts.length - 1] ?? filePath;
  if (base === "chat_history.jsonl" && parts.includes("sessions") && parts.length >= 2) {
    return { source_kind: "grok", conversation_key: parts[parts.length - 2]! };
  }
  const id = path.basename(base, ".jsonl");
  if (parts.includes("agent-transcripts")) {
    return { source_kind: "cursor", conversation_key: id };
  }
  return { source_kind: "claude-code", conversation_key: id };
}

/**
 * Name the kind and conversation of every watermark row that has none (rows
 * written before progress was recorded by conversation). From the path only:
 * no transcript is opened, and nothing is copied again.
 */
export async function placeWatermarks(db: Db): Promise<number> {
  const rows = (await db
    .prepare(`SELECT path FROM source_watermarks WHERE conversation_key = ''`)
    .all()) as Array<{ path: string }>;
  if (rows.length === 0) return 0;
  const update = db.prepare(
    `UPDATE source_watermarks SET source_kind = ?, conversation_key = ? WHERE path = ?`,
  );
  await withTransaction(db, async () => {
    for (const row of rows) {
      const key = watermarkKeyForPath(row.path);
      await update.run(key.source_kind, key.conversation_key, row.path);
    }
  });
  return rows.length;
}
