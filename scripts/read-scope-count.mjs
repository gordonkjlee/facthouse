/**
 * Dev-only: what each `extraction.read` scope would send for a store's
 * waiting lines. Counts only — no line content is printed.
 *
 * Run it on a COPY of a store, after `npm run build`:
 *
 *   node scripts/read-scope-count.mjs <copy-of-memory.db> [--all-lines]
 *
 * Opens the file read-only with `PRAGMA query_only`; never migrates or writes.
 * By default it counts lines extract has not examined yet; `--all-lines`
 * counts every line. Eligibility (event types, roles, minimum length) is the
 * shipped default's.
 *
 * Prints, per scope: the characters extract would send (line text only, not
 * the prompt's fixed parts) and the saving against `all`; and the share of
 * `all`'s characters that exact repeats remove when repeats are matched per
 * conversation within a run (what ships) and across the whole store (not
 * shipped; for a later decision).
 */

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

const file = process.argv[2];
const allLines = process.argv.includes("--all-lines");
if (!file || !existsSync(file)) {
  process.stderr.write("usage: node scripts/read-scope-count.mjs <copy-of-memory.db> [--all-lines]\n");
  process.exit(1);
}

const { READ_SCOPES, REPEAT_MIN_CHARS, asRawLines, prepareCandidates } = await import(
  "../dist/intelligence/read-scope.js"
);
const { EXTRACT_WATERMARK_JOIN, UNEXAMINED_EVENT_PREDICATE } = await import("../dist/db/extract-watermarks.js");
const { DEFAULT_CONFIG } = await import("../dist/types/config.js");

const db = new DatabaseSync(file, { readOnly: true });
db.exec("PRAGMA query_only = ON");

const where = allLines ? "1 = 1" : UNEXAMINED_EVENT_PREDICATE;
const rows = db
  .prepare(
    `SELECT e.id, e.mcp_session_id, e.client_session_id, e.sequence, e.event_type, e.role,
            e.content_type, e.content, e.metadata
       FROM session_events e ${EXTRACT_WATERMARK_JOIN}
      WHERE ${where}
      ORDER BY e.sequence ASC`,
  )
  .all();

const cfg = DEFAULT_CONFIG.extraction;
const cap = cfg.max_content_length;
const eligible = (e) =>
  cfg.event_types.includes(e.event_type) &&
  cfg.roles.includes(e.role) &&
  (e.content?.length ?? 0) >= cfg.min_content_length;

/** Lines grouped by conversation, in order. */
const conversations = new Map();
for (const r of rows) {
  const key = r.client_session_id || r.mcp_session_id || "unkeyed";
  let metadata = null;
  try {
    metadata = r.metadata ? JSON.parse(r.metadata) : null;
  } catch {
    metadata = null;
  }
  const line = {
    id: r.id,
    mcp_session_id: r.mcp_session_id,
    client_session_id: r.client_session_id,
    sequence: Number(r.sequence),
    event_type: r.event_type,
    role: r.role,
    content_type: r.content_type,
    content: r.content,
    content_ref: null,
    speaker: null,
    metadata,
    created_at: "",
    occurred_at: null,
  };
  if (!conversations.has(key)) conversations.set(key, []);
  conversations.get(key).push(line);
}

const sent = Object.fromEntries(READ_SCOPES.map((s) => [s, 0]));
const counts = Object.fromEntries(READ_SCOPES.map((s) => [s, { repeats: 0, leftOut: 0, shortened: 0 }]));
for (const lines of conversations.values()) {
  const raw = asRawLines(lines);
  for (const scope of READ_SCOPES) {
    const p = prepareCandidates(raw, [], scope, cap, eligible);
    sent[scope] += p.send.reduce((n, e) => n + (e.content?.length ?? 0), 0);
    counts[scope].repeats += p.repeats;
    counts[scope].leftOut += p.leftOut;
    counts[scope].shortened += p.shortened;
  }
}

// Repeat share of `all`: per conversation (shipped) and across the store (not shipped).
let allChars = 0;
let perConversation = 0;
let perStore = 0;
const storeSeen = new Set();
for (const lines of conversations.values()) {
  const seen = new Set();
  for (const e of lines) {
    if (!eligible(e)) continue;
    const n = Math.min(e.content?.length ?? 0, cap);
    allChars += n;
    if (e.event_type !== "tool_result" || (e.content?.length ?? 0) < REPEAT_MIN_CHARS) continue;
    const key = createHash("sha1").update(e.content).digest("hex");
    if (seen.has(key)) perConversation += n;
    else seen.add(key);
    if (storeSeen.has(key)) perStore += n;
    else storeSeen.add(key);
  }
}

const pct = (n, of) => (of > 0 ? `${((100 * n) / of).toFixed(1)}%` : "n/a");
console.log(`lines counted: ${rows.length} (${allLines ? "every line" : "waiting lines"}), conversations: ${conversations.size}`);
for (const scope of READ_SCOPES) {
  const c = counts[scope];
  console.log(
    `${scope.padEnd(13)} ${String(sent[scope]).padStart(12)} chars  ` +
      `(${pct(sent.all - sent[scope], sent.all)} below all)  ` +
      `repeats ${c.repeats}, left out ${c.leftOut}, shortened ${c.shortened}`,
  );
}
console.log(`repeat share of all: per conversation ${pct(perConversation, allChars)}, across the store ${pct(perStore, allChars)}`);
db.close();
