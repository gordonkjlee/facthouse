/**
 * A waiting session fact written the way an older engine (or `import --from`)
 * leaves it: a plain INSERT, hints exactly as given. `insertSessionFact`
 * checks hints on write, so a test of what integrate does with an unusable
 * stored hint must seed the row past it, or the read check it guards can be
 * removed with the test still green.
 */

import { randomUUID, createHash } from "node:crypto";
import type { Db } from "../../src/db/connection.js";

export async function insertOlderSessionFact(
  db: Db,
  row: {
    session_id: string;
    content: string;
    domain_hint: string | null;
    subdomain_hint?: string | null;
    source_origin?: "explicit" | "inferred";
    source_quality?: string;
  },
): Promise<string> {
  const id = randomUUID();
  await db
    .prepare(
      `INSERT INTO session_facts
         (id, session_id, content, content_hash, source_origin, domain_hint, subdomain_hint,
          source_quality, consolidation_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      id,
      row.session_id,
      row.content,
      createHash("sha256").update(row.content).digest("hex"),
      row.source_origin ?? "inferred",
      row.domain_hint,
      row.subdomain_hint ?? null,
      row.source_quality ?? "http",
      new Date().toISOString(),
    );
  return id;
}
