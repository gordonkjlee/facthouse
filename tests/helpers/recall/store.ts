/**
 * Builds the recall benchmark's store from the synthetic world, and reads
 * back what an agent would be handed from it.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Db } from "../../../src/db/connection.js";
import { insertFact } from "../../../src/db/facts.js";
import { recordFactCheck } from "../../../src/db/fact-checks.js";
import { insertFactRelation } from "../../../src/db/fact-relations.js";
import { insertSessionFact } from "../../../src/db/session-facts.js";
import { createSession } from "../../../src/db/sessions.js";
import { searchWithProvider } from "../../../src/search/index.js";
import { encodeProjectDir } from "../../../src/sources/resolve.js";
import { buildBriefing } from "../../../src/tools/resources.js";
import { PROJECTS, SEEDED_PAIRS, SESSIONS, type Question } from "./world.js";

const MINUTE = 60_000;

/** One transcript file per session, in the shape the copier reads. */
export function writeTranscripts(home: string): number {
  let lines = 0;
  for (const session of SESSIONS) {
    const file = path.join(
      home,
      "projects",
      encodeProjectDir(PROJECTS[session.project]),
      `${session.id}.jsonl`,
    );
    mkdirSync(path.dirname(file), { recursive: true });
    const start = Date.parse(session.startedAt);
    const rows: string[] = [];
    session.said.forEach((text, i) => {
      rows.push(
        JSON.stringify({
          type: "user",
          sessionId: session.id,
          timestamp: new Date(start + 2 * i * MINUTE).toISOString(),
          message: { role: "user", content: text },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: session.id,
          timestamp: new Date(start + (2 * i + 1) * MINUTE).toISOString(),
          message: { role: "assistant", content: [{ type: "text", text: "Understood." }] },
        }),
      );
    });
    writeFileSync(file, rows.join("\n") + "\n");
    lines += rows.length;
  }
  return lines;
}

/** The store's `sources` entries: one per project the transcripts sit under. */
export function transcriptSources(home: string): Array<{ kind: string; home: string; cwd: string }> {
  return Object.values(PROJECTS).map((cwd) => ({ kind: "claude-code", home, cwd }));
}

/**
 * Plant the pairs no transcript can produce reliably: two statements left
 * side by side, and for some of them the user's answer. Uses the store's own
 * writers, so the rows are what the pipeline and `check_fact` would leave.
 */
export async function seedPairs(db: Db): Promise<void> {
  const session = await createSession(db, { source_tool: "recall-benchmark", project: null });
  for (const pair of SEEDED_PAIRS) {
    const fact = (content: string) =>
      insertFact(db, {
        content,
        domain: "profile",
        source_type: "conversation",
        speaker_role: "user",
        session_id: session.id,
      });
    const older = await fact(pair.older);
    const newer = await fact(pair.newer);
    const candidate = await insertSessionFact(db, {
      session_id: session.id,
      content: pair.newer,
      source_origin: "inferred",
      speaker_role: "user",
    });
    if (!candidate) throw new Error(`could not seed the candidate for ${pair.key}`);
    await insertFactRelation(db, {
      consolidationId: "recall-seed",
      factId: newer.id,
      relatedFactId: older.id,
      sessionFactId: candidate.id,
      kind: "kept_alongside",
      contextVerdict: "not_comparable",
      factProject: null,
      candidateProject: null,
      basis: "uncertain",
      reason: "could not tell which is right",
      decidedBy: null,
    });
    if (pair.state !== "unsettled") {
      await recordFactCheck(db, {
        factId: older.id,
        answer: "conditional",
        when: pair.state.olderHoldsWhen,
        sessionId: session.id,
      });
      await recordFactCheck(db, { factId: newer.id, answer: "confirmed", sessionId: session.id });
    }
  }
}

/** Current facts, as sentences. */
export async function currentFacts(db: Db): Promise<string[]> {
  const rows = (await db
    .prepare(`SELECT content FROM facts WHERE status = 'active'`)
    .all()) as Array<{ content: string }>;
  return rows.map((r) => r.content);
}

/**
 * Questions the store cannot answer as it stands: a statement they rely on is
 * not a current fact, or one that should have been replaced still is.
 */
export function questionsMissingState(
  questions: readonly Question[],
  facts: readonly string[],
): string[] {
  const missing: string[] = [];
  for (const q of questions) {
    const holds = q.state.holds.every((r) => facts.some((f) => r.test(f)));
    const retired = (q.state.retired ?? []).every((r) => !facts.some((f) => r.test(f)));
    if (!holds || !retired) missing.push(q.id);
  }
  return missing;
}

/** Words too common to search for. Only what the questions here use. */
const FILLER = new Set([
  "what", "which", "where", "when", "does", "this", "that", "have", "with", "called", "things",
  "from", "work", "take", "keep",
]);

/** The words of a question worth searching for, in order, without repeats. */
export function searchWords(ask: string): string[] {
  const words = ask
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length >= 4 && !FILLER.has(w));
  return [...new Set(words)];
}

/** Most results handed over for one question. */
const HANDED_LIMIT = 15;

/**
 * What the handed arm pastes into the prompt: the briefing, and what the
 * store returns for the question and for each of its words, each row exactly
 * as the search tool would return it.
 *
 * Per word, because the default search matches words: the question as typed
 * often matches nothing, and an agent that searches writes shorter queries.
 * So this is what a careful searcher could have been given, which is the
 * measure of whether the store could have answered.
 */
export async function handedContext(db: Db, question: Question): Promise<string> {
  const briefing = await buildBriefing(db);
  const seen = new Set<string>();
  const rows: unknown[] = [];
  for (const query of [question.ask, ...searchWords(question.ask)]) {
    const found = await searchWithProvider(db, query, null);
    for (const row of found.results) {
      if (seen.has(row.fact.id) || rows.length >= HANDED_LIMIT) continue;
      seen.add(row.fact.id);
      rows.push(row);
    }
  }
  return [
    "Session briefing from the memory store:",
    briefing,
    "",
    `Results of searching the memory store for the question "${question.ask}" and for each of its words:`,
    JSON.stringify({ results: rows }),
  ].join("\n");
}
