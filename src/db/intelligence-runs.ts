/**
 * Persisted billed-intelligence runs. One row per consolidate (or a future
 * capture path that actually invokes a model). Stats aggregates from this
 * table — do not also copy the blob onto `consolidations`.
 */

import { randomUUID } from "node:crypto";
import type { Db } from "./connection.js";
import {
  type IntelligenceRunKind,
  type IntelligenceUsage,
  type StoredIntelligenceRun,
  parseStoredUsage,
} from "../intelligence/usage.js";

function asIso(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  return String(value ?? "");
}

export type IntelligenceRunTrigger = "mcp" | "cli" | "scheduler";

export async function insertIntelligenceRun(
  db: Db,
  opts: {
    kind: IntelligenceRunKind;
    consolidationId?: string | null;
    usage: IntelligenceUsage;
    createdAt?: string;
    trigger?: IntelligenceRunTrigger | null;
    sourceTool?: string | null;
    project?: string | null;
  },
): Promise<string> {
  const id = randomUUID();
  await db
    .prepare(
      `INSERT INTO intelligence_runs
         (id, kind, consolidation_id, created_at, usage, trigger, source_tool, project)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      opts.kind,
      opts.consolidationId ?? null,
      opts.createdAt ?? new Date().toISOString(),
      JSON.stringify(opts.usage),
      opts.trigger ?? null,
      opts.sourceTool ?? null,
      opts.project ?? null,
    );
  return id;
}

/**
 * A running consolidate's own spend row: one id for the whole run, written
 * after every call it makes and once at its end. One plain statement, so it
 * is atomic on its own and never waits for, or rides in, a transaction; a
 * retry rewrites the same row and can never add one. `created_at` is the
 * time of the run's latest call, so its spend sits in the windows it was
 * billed in (a long run's early spend may also count in later windows:
 * fail-closed).
 */
export async function upsertRunSpend(
  db: Db,
  row: {
    id: string;
    consolidationId: string;
    usage: IntelligenceUsage;
    at: Date;
    trigger?: IntelligenceRunTrigger | null;
    sourceTool?: string | null;
    project?: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO intelligence_runs
         (id, kind, consolidation_id, created_at, usage, trigger, source_tool, project)
       VALUES (?, 'consolidate', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET usage = excluded.usage, created_at = excluded.created_at`,
    )
    .run(
      row.id,
      row.consolidationId,
      row.at.toISOString(),
      JSON.stringify(row.usage),
      row.trigger ?? null,
      row.sourceTool ?? null,
      row.project ?? null,
    );
}

type RunRow = {
  id: string;
  kind: string;
  consolidation_id: string | null;
  created_at: unknown;
  usage: string;
  trigger?: string | null;
  source_tool?: string | null;
  project?: string | null;
};

function mapRunRows(rows: RunRow[]): StoredIntelligenceRun[] {
  const out: StoredIntelligenceRun[] = [];
  for (const row of rows) {
    if (row.kind !== "consolidate" && row.kind !== "capture") continue;
    const usage = parseStoredUsage(row.usage);
    if (!usage) continue;
    out.push({
      id: row.id,
      kind: row.kind as StoredIntelligenceRun["kind"],
      consolidation_id: row.consolidation_id,
      created_at: asIso(row.created_at),
      usage,
      trigger: row.trigger ?? null,
      source_tool: row.source_tool ?? null,
      project: row.project ?? null,
    });
  }
  return out;
}

export async function listIntelligenceRuns(db: Db): Promise<StoredIntelligenceRun[]> {
  const rows = (await db
    .prepare(
      `SELECT id, kind, consolidation_id, created_at, usage, trigger, source_tool, project
         FROM intelligence_runs`,
    )
    .all()) as RunRow[];
  return mapRunRows(rows);
}

export async function listIntelligenceRunsSince(
  db: Db,
  sinceIso: string,
): Promise<StoredIntelligenceRun[]> {
  const rows = (await db
    .prepare(
      `SELECT id, kind, consolidation_id, created_at, usage, trigger, source_tool, project
         FROM intelligence_runs
        WHERE created_at >= ?`,
    )
    .all(sinceIso)) as RunRow[];
  return mapRunRows(rows);
}
