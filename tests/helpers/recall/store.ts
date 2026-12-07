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
import { PROJECTS, SEEDED_PAIRS, SESSIONS, fillerFacts, type Question } from "./world.js";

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

/** How many filler facts the live store gets: enough that the briefing cannot hold it all. */
export const FILLER_COUNT = 300;

/**
 * Add facts no question asks about, through the store's own writer, so the
 * store is several times larger than its briefing.
 */
export async function seedFiller(db: Db, count: number = FILLER_COUNT): Promise<void> {
  for (const filler of fillerFacts(count)) {
    await insertFact(db, {
      content: filler.content,
      domain: "work",
      source_type: "conversation",
      importance: filler.importance,
    });
  }
}

/** Whether the briefing by itself states everything a question relies on. */
export function briefingHolds(briefing: string, question: Question): boolean {
  return (
    question.state.holds.length > 0 && question.state.holds.every((r) => r.test(briefing))
  );
}

/** Current facts a question is about: what it relies on, and what should have been replaced. */
async function factsAbout(db: Db, question: Question): Promise<Array<{ id: string; content: string }>> {
  const patterns = [...question.state.holds, ...(question.state.retired ?? [])];
  const rows = (await db
    .prepare(`SELECT id, content FROM facts WHERE status = 'active'`)
    .all()) as Array<{ id: string; content: string }>;
  return rows.filter((row) => patterns.some((r) => r.test(row.content)));
}

/**
 * For each thing a question relies on, the ids of the current facts that
 * state it. A tool result that carries one of those ids returned what the
 * question needed for that thing.
 */
export async function neededFactIds(db: Db, question: Question): Promise<string[][]> {
  const rows = (await db
    .prepare(`SELECT id, content FROM facts WHERE status = 'active'`)
    .all()) as Array<{ id: string; content: string }>;
  return question.state.holds.map((pattern) =>
    rows.filter((row) => pattern.test(row.content)).map((row) => row.id),
  );
}

/** One fact as the search tool returns it, found by searching for its own words. */
async function rowAsSearched(db: Db, fact: { id: string; content: string }): Promise<unknown> {
  const words = fact.content
    .split(/[^A-Za-z0-9_]+/)
    .filter((w) => w.length >= 5)
    .sort((x, y) => y.length - x.length);
  for (const query of [fact.content, ...words]) {
    const found = await searchWithProvider(db, query, null);
    const row = found.results.find((r) => r.fact.id === fact.id);
    if (row) return row;
  }
  // Search never returned it under any of its own words: hand the sentence
  // over bare, and say so, rather than drop it.
  return { fact: { id: fact.id, content: fact.content }, note: "not returned by search" };
}

/**
 * What the handed arm pastes into the prompt: the briefing, and the store's
 * own rows for the facts the question is about, each as the search tool
 * returns it (with how to use it, any conflict, any condition, and where it
 * was recorded).
 *
 * This is retrieval done perfectly: it answers "given the right rows, does
 * the store's output lead to the right answer?". It says nothing about
 * whether a search would have found those rows; the as-shipped arm does.
 */
export async function handedContext(db: Db, question: Question): Promise<string> {
  const briefing = await buildBriefing(db);
  const rows: unknown[] = [];
  for (const fact of await factsAbout(db, question)) rows.push(await rowAsSearched(db, fact));
  return [
    "Session briefing from the memory store:",
    briefing,
    "",
    "Rows the memory store holds on this question, as its search returns them:",
    JSON.stringify({ results: rows }),
  ].join("\n");
}
