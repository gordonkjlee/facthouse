/**
 * What a fact's `confidence` means, and the one function that computes it.
 *
 * Confidence is an evidence score: how strongly the rows this store holds
 * support the fact as recorded. It is derived, never accumulated, so
 * computing it again from the same rows gives the same number. It is not
 * calibrated: nothing here has been checked against facts later found wrong.
 * The parameters below are stated priors with a defended order, not a fit.
 *
 * The engine ships no trust in any person or channel (those are opt-in
 * `interlocutor` weights, which rank search only). What it does ship is how a
 * claim could be known: someone speaking about themselves, versus a claim
 * relayed about someone or something else; a local read of a file, versus
 * content fetched from elsewhere, which earns nothing because it can carry
 * injected text.
 *
 * The consumer is `assertAs`: state it, hedge it, or ask before relying on it.
 */

import type { Db } from "../db/connection.js";
import { isAboutTheUser } from "./subject.js";
import { DEFAULT_CONFIDENCE } from "../types/config.js";
import type { AssertAs } from "../types/data.js";

export { ASSERT_AS, type AssertAs } from "../types/data.js";

/** Lowest score stated plainly, and lowest score hedged rather than asked. */
export const STATE_AT = 0.8;
export const HEDGE_AT = 0.55;

/** Never certainty. */
export const MAX_SCORE = 0.99;

/**
 * Starting score by how the claim could be known.
 * - `self`: the user about themselves, or a fact the owner validated.
 * - `relayed`: anything else (about another person or thing, or said by the
 *   assistant). The same for every speaker: not a judgement of who said it.
 */
export const ROUTE_PRIOR = { self: 0.85, relayed: 0.7 } as const;
export type ClaimRoute = keyof typeof ROUTE_PRIOR;

/**
 * Log-odds added by each kind of evidence, counted once per kind.
 * Order matters more than the decimals: a local read beats a different
 * person in another conversation, beats a confirmation in the thread, beats
 * the same speaker in another project. Echoes, repetition and paraphrase add
 * nothing (hearing it again is not new evidence).
 */
export const EVIDENCE_WEIGHT = {
  local_observation: 1.5,
  other_person_elsewhere: 1.0,
  user_restates: 0.6,
  other_person_same_thread: 0.4,
  assent: 0.3,
  same_speaker_other_project: 0.25,
} as const;
export type EvidenceKind = keyof typeof EVIDENCE_WEIGHT;

/**
 * Tools whose output is a deterministic local read. Anything else, including
 * an unknown name, a shell and every fetch, earns no observation weight: its
 * output can contain text a third party wrote.
 */
export const LOCAL_READ_TOOLS: ReadonlySet<string> = new Set([
  "Read",
  "Grep",
  "Glob",
  "LS",
  "NotebookRead",
  "read_file",
  "grep_search",
  "file_search",
  "list_dir",
  "codebase_search",
]);

export interface CredenceInput {
  route: ClaimRoute;
  /** A value a caller or extract gave. It can only lower the start. */
  given: number | null;
  evidence: ReadonlySet<EvidenceKind>;
}

const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** The score. Pure: same input, same number. */
export function evidenceScore(input: CredenceInput): number {
  let start: number = ROUTE_PRIOR[input.route];
  if (input.given !== null && Number.isFinite(input.given)) {
    start = Math.min(start, Math.max(0.01, input.given));
  }
  let x = logit(start);
  for (const kind of input.evidence) x += EVIDENCE_WEIGHT[kind];
  const score = Math.min(MAX_SCORE, sigmoid(x));
  return Math.round(score * 1000) / 1000;
}

/** How a client should use a fact with this score. */
export function assertAs(score: number | null | undefined): AssertAs {
  const s = score ?? 0;
  if (s >= STATE_AT) return "state";
  if (s >= HEDGE_AT) return "hedge";
  return "ask";
}

// ---------------------------------------------------------------------------
// Reading the evidence a store holds for one fact
// ---------------------------------------------------------------------------

interface FactRow {
  id: string;
  content: string;
  source_type: string | null;
  speaker_role: string | null;
  speaker: string | null;
  session_id: string | null;
  source_metadata: string | null;
}

interface SessionFactRow {
  id: string;
  session_id: string;
  source_origin: string;
  speaker_role: string | null;
  speaker: string | null;
  confidence: number | null;
  confidence_signal: number | null;
}

interface BackingRow {
  extraction_type: string;
  event_id: string;
  role: string;
  speaker: string | null;
  sequence: number;
  mcp_session_id: string | null;
  client_session_id: string | null;
}

function sessionFactIdOf(metadata: string | null): string | null {
  if (!metadata) return null;
  try {
    const parsed = JSON.parse(metadata) as { session_fact_id?: unknown };
    return typeof parsed.session_fact_id === "string" ? parsed.session_fact_id : null;
  } catch {
    return null;
  }
}

/**
 * A value an explicit capture carried. Captures written before this change
 * stored the shipped default when the caller gave none, so that exact value
 * on an explicit row is read as "not given".
 */
function givenValue(sf: SessionFactRow | null): number | null {
  if (!sf) return null;
  if (sf.confidence !== null && sf.confidence !== undefined) {
    if (sf.source_origin === "explicit" && sf.confidence === DEFAULT_CONFIDENCE) return null;
    return Number(sf.confidence);
  }
  return sf.confidence_signal === null || sf.confidence_signal === undefined
    ? null
    : Number(sf.confidence_signal);
}

/** The tool named by the call just before a tool result, if any. */
async function toolNameBefore(db: Db, row: BackingRow): Promise<string | null> {
  const conv = row.client_session_id ?? row.mcp_session_id;
  if (!conv) return null;
  const column = row.client_session_id ? "client_session_id" : "mcp_session_id";
  const prior = (await db
    .prepare(
      `SELECT role, event_type, content FROM session_events
       WHERE ${column} = ? AND sequence < ?
       ORDER BY sequence DESC LIMIT 4`,
    )
    .all(conv, row.sequence)) as Array<{ role: string; event_type: string; content: string | null }>;
  for (const e of prior) {
    if (e.event_type === "tool_call") {
      const m = (e.content ?? "").match(/"name"\s*:\s*"([^"]+)"/);
      return m ? m[1]! : null;
    }
    if (e.role === "user") break;
  }
  return null;
}

function isHuman(role: string | null): boolean {
  return role === "user";
}

/** Gather the route, given value and evidence kinds for one fact. */
export async function credenceInputFor(db: Db, factId: string): Promise<CredenceInput | null> {
  const fact = (await db
    .prepare(
      `SELECT f.id, f.content, f.source_type, f.speaker_role, f.speaker, f.session_id,
              s.metadata AS source_metadata
       FROM facts f LEFT JOIN sources s ON s.id = f.source_id
       WHERE f.id = ?`,
    )
    .get(factId)) as FactRow | undefined;
  if (!fact) return null;

  const sfId = sessionFactIdOf(fact.source_metadata);
  const sf = sfId
    ? ((await db
        .prepare(
          `SELECT id, session_id, source_origin, speaker_role, speaker, confidence, confidence_signal
           FROM session_facts WHERE id = ?`,
        )
        .get(sfId)) as SessionFactRow | undefined) ?? null
    : null;

  const role = sf?.speaker_role ?? fact.speaker_role;
  const aboutUser = isAboutTheUser(fact.content);
  // Owner-validated inferences are the owner's own word on themselves.
  const route: ClaimRoute =
    fact.source_type === "inference"
      ? "self"
      : aboutUser && (role === "user" || (sf?.source_origin === "explicit" && role !== "assistant"))
        ? "self"
        : "relayed";

  const evidence = new Set<EvidenceKind>();
  if (sf) {
    const backing = (await db
      .prepare(
        `SELECT b.extraction_type, b.event_id, e.role, e.speaker, e.sequence,
                e.mcp_session_id, e.client_session_id
         FROM session_fact_sources b JOIN session_events e ON e.id = b.event_id
         WHERE b.session_fact_id = ?
           AND b.extraction_type IN ('assent', 'observation', 'restatement')`,
      )
      .all(sf.id)) as BackingRow[];
    for (const b of backing) {
      if (b.extraction_type === "assent") evidence.add("assent");
      else if (b.extraction_type === "observation") {
        const name = await toolNameBefore(db, b);
        if (name && LOCAL_READ_TOOLS.has(name)) evidence.add("local_observation");
      } else if (b.extraction_type === "restatement") {
        // The assistant repeating someone is an echo: nothing.
        if (b.role === "assistant" || b.role === "tool") continue;
        if (isHuman(b.role) && !isHuman(role)) evidence.add("user_restates");
        else if (b.speaker && b.speaker !== (sf.speaker ?? fact.speaker)) {
          evidence.add("other_person_same_thread");
        }
      }
    }
  }

  const corroborations = (await db
    .prepare(
      `SELECT r.context_verdict, sf.speaker_role, sf.speaker, sf.session_id
       FROM fact_relations r JOIN session_facts sf ON sf.id = r.session_fact_id
       WHERE r.fact_id = ? AND r.kind = 'corroborated_by'`,
    )
    .all(factId)) as Array<{
    context_verdict: string;
    speaker_role: string | null;
    speaker: string | null;
    session_id: string;
  }>;
  const ownSpeaker = sf?.speaker ?? fact.speaker;
  const ownSession = sf?.session_id ?? fact.session_id;
  for (const c of corroborations) {
    if (c.session_id === ownSession) continue;
    if (c.speaker_role === "assistant" || c.speaker_role === "tool") continue;
    const samePerson =
      (c.speaker ?? null) === (ownSpeaker ?? null) && (c.speaker_role ?? null) === (role ?? null);
    if (!samePerson) evidence.add("other_person_elsewhere");
    else if (c.context_verdict === "different") evidence.add("same_speaker_other_project");
  }

  return { route, given: givenValue(sf), evidence };
}

/** Recompute and store the score for these facts. Idempotent. */
export async function recomputeConfidence(db: Db, factIds: Iterable<string>): Promise<void> {
  const stmt = db.prepare(`UPDATE facts SET confidence = ? WHERE id = ?`);
  for (const id of new Set(factIds)) {
    const input = await credenceInputFor(db, id);
    if (!input) continue;
    await stmt.run(evidenceScore(input), id);
  }
}

/** Recompute every fact in the store. Used once when a store upgrades. */
export async function recomputeAllConfidence(db: Db): Promise<number> {
  const rows = (await db.prepare(`SELECT id FROM facts`).all()) as Array<{ id: string }>;
  await recomputeConfidence(
    db,
    rows.map((r) => r.id),
  );
  return rows.length;
}
