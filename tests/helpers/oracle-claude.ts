/**
 * A fake `claude` for integrate measurements: it never reaches a model.
 *
 * It reads the prompt the CLI provider really built (stdin), logs its size
 * per stage, and answers as an oracle from labels: a paraphrase is `enrich`
 * of its labelled fact, and a replacement names its labelled fact, but only
 * when that fact is in what the call showed for it. So "every labelled pair
 * was found" means the pipeline surfaced the pair; a miss is a retrieval miss.
 *
 * Reported input tokens are `CLAUDE_FIXED_TOKENS` (the client's own prompt,
 * deliberately the 30k round figure the cost analysis started from; measured
 * since at about 33k per call untrimmed and about 3.5k trimmed, so it models
 * an untrimmed client) plus the prompt's bytes / 4 (a
 * rough English-and-JSON rate; the bytes are logged too). Output tokens are
 * not modelled. A call item's `compare` list, when present, is read as that
 * item's own list (no stage sends one yet; it anticipates per-item lists).
 */

import { writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";

export const CLAUDE_FIXED_TOKENS = 30_000;

export interface OracleLabel {
  /** What the new fact's true answer names, by content. */
  target: string;
  kind: "enrich" | "supersede";
}

export interface OracleCall {
  stage: string;
  bytes: number;
  /** Existing facts the call listed. */
  existing: number;
  /** New facts the call asked about. */
  asked: number;
}

/** Write the fake and its label file; returns the command and a log reader. */
export function oracleClaude(dir: string, labels: Record<string, OracleLabel>) {
  const labelFile = path.join(dir, "labels.json");
  writeFileSync(labelFile, JSON.stringify(labels), "utf-8");
  const logFile = path.join(dir, "calls.jsonl");
  const file = path.join(dir, "claude.cjs");
  const body = `
const fs = require("fs");
const LABELS = JSON.parse(fs.readFileSync(${JSON.stringify(labelFile)}, "utf8"));
const LOG = ${JSON.stringify(logFile)};
const FIXED = ${CLAUDE_FIXED_TOKENS};
const a = process.argv.slice(2);
const s = a[a.indexOf("--json-schema") + 1] || "";
const stage = s.includes('"session_now"') ? "extract"
  : s.includes('"classifications"') ? "classify"
  : s.includes('"decisions"') ? "reconcile"
  : s.includes('"supersessions"') ? "supersede"
  : s.includes('"openThreads"') ? "summarise"
  : "entities";
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  const bytes = Buffer.byteLength(input, "utf8");
  const at = input.indexOf("\\nINPUT:\\n");
  let body = {};
  try { body = JSON.parse(input.slice(at + 8)); } catch {}
  const existing = Array.isArray(body.existing) ? body.existing : [];
  const byId = new Map(existing.map((e) => [e.id, e.content]));
  // A per-item list, when the call names one; else every listed fact.
  const listFor = (item) => Array.isArray(item.compare) ? item.compare : existing.map((e) => e.id);
  const find = (item, kind) => {
    const label = LABELS[item.content];
    if (!label || label.kind !== kind) return null;
    for (const id of listFor(item)) if (byId.get(id) === label.target) return id;
    return null;
  };
  let out;
  let asked = 0;
  if (stage === "reconcile") {
    const cands = Array.isArray(body.candidates) ? body.candidates : [];
    asked = cands.length;
    out = { decisions: cands.map((c) => {
      const hit = find(c, "enrich");
      return hit ? { id: c.id, decision: "enrich", existingFactId: hit } : { id: c.id, decision: "add" };
    }) };
  } else if (stage === "supersede") {
    const news = Array.isArray(body.new) ? body.new : [];
    asked = news.length;
    const rows = [];
    for (const n of news) {
      const hit = find(n, "supersede");
      if (hit) rows.push({ new_id: n.id, existing_id: hit, reason: "oracle", basis: "change" });
    }
    out = { supersessions: rows };
  } else if (stage === "summarise") {
    out = { summary: "Synthetic run.", openThreads: [] };
  } else if (stage === "classify") {
    out = { classifications: [] };
  } else {
    out = { facts: [] };
  }
  fs.appendFileSync(LOG, JSON.stringify({ stage, bytes, existing: existing.length, asked }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "synthetic" }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "result", is_error: false, result: "",
    usage: { input_tokens: FIXED + Math.ceil(bytes / 4), output_tokens: 0 },
    structured_output: out,
  }) + "\\n");
});
`;
  writeFileSync(file, body, "utf-8");
  return {
    command: [process.execPath, file],
    calls: (): OracleCall[] =>
      existsSync(logFile)
        ? readFileSync(logFile, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as OracleCall)
        : [],
  };
}
