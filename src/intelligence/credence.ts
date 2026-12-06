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
import { normaliseForDedup } from "./heuristic.js";
import { withTransaction } from "../db/connection.js";
import type { AssertAs } from "../types/data.js";

export { ASSERT_AS, type AssertAs } from "../types/data.js";

/** Lowest score stated plainly, and lowest score hedged rather than asked. */
export const STATE_AT = 0.8;
export const HEDGE_AT = 0.55;

/** Never certainty. */
export const MAX_SCORE = 0.99;

/**
 * Ceiling for a fact worded like one the user denied (same wording after
 * normaliseForDedup). Below HEDGE_AT, so the client asks before relying on
 * it, however much other evidence it has. Only the user confirming this fact
 * lifts it.
 */
export const DENIED_REPEAT_CAP = 0.5;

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
 * Order matters more than the decimals: a local read, then the user
 * confirming it when checked (check_fact) or a different person in another
 * conversation, then the user restating a claim someone else made, then a
 * different person in the same thread, then the same speaker in another
 * project, then a bare "yes". Echoes, repetition and paraphrase add nothing
 * (hearing it again is not new evidence). An unsettled supersession
 * (disputed) subtracts while both facts are current and the user has not
 * confirmed this one.
 */
export const EVIDENCE_WEIGHT = {
  local_observation: 1.5,
  /** The user said "yes, that's right" when a client checked it (check_fact). */
  user_confirmed: 1.0,
  other_person_elsewhere: 1.0,
  user_restates: 0.6,
  other_person_same_thread: 0.4,
  same_speaker_other_project: 0.25,
  assent: 0.2,
  /** A supersession was proposed and the provider could not settle it. */
  disputed: -0.3,
} as const;
export type EvidenceKind = keyof typeof EVIDENCE_WEIGHT;

/**
 * Tools whose output is a deterministic local read. Anything else, including
 * an unknown name, a shell and every fetch, earns no observation weight: its
 * output can contain text a third party wrote. A local read is not proof of
 * first-party content either (a downloaded file can be read locally); it is
 * the strongest evidence the store can see, not a guarantee.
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
  /** The user denied a fact with the same wording. */
  deniedBefore?: boolean;
}

const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** The score. Pure: same input, same number. */
export function evidenceScore(input: CredenceInput): number {
  let start: number = ROUTE_PRIOR[input.route];
  // A hedge lowers the start, unless the user has since confirmed the fact:
  // their word outranks a client's or extract's guess.
  if (
    input.given !== null &&
    Number.isFinite(input.given) &&
    !input.evidence.has("user_confirmed")
  ) {
    start = Math.min(start, Math.max(0.01, input.given));
  }
  let x = logit(start);
  for (const kind of input.evidence) x += EVIDENCE_WEIGHT[kind];
  let score = Math.min(MAX_SCORE, sigmoid(x));
  if (input.deniedBefore && !input.evidence.has("user_confirmed")) {
    score = Math.min(score, DENIED_REPEAT_CAP);
  }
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
 * A value a caller or extract gave. (Explicit captures written before schema
 * 28 stored the shipped default when the caller gave none; that upgrade
 * clears those, so a value here was given.)
 */
function givenValue(sf: SessionFactRow | null): number | null {
  if (!sf) return null;
  if (sf.confidence !== null && sf.confidence !== undefined) {
    return Number(sf.confidence);
  }
  return sf.confidence_signal === null || sf.confidence_signal === undefined
    ? null
    : Number(sf.confidence_signal);
}

/**
 * True only when the tool result is known to come from a local read.
 *
 * A transcript can list several calls before their results (parallel tool
 * use), so the nearest call is not necessarily this result's. Fail safe:
 * every call in the run of calls and results before this result must be a
 * local read, and there must be at least one.
 */
async function isLocalReadResult(db: Db, row: BackingRow): Promise<boolean> {
  const conv = row.client_session_id ?? row.mcp_session_id;
  if (!conv) return false;
  const column = row.client_session_id ? "client_session_id" : "mcp_session_id";
  const prior = (await db
    .prepare(
      `SELECT role, event_type, content FROM session_events
       WHERE ${column} = ? AND sequence < ?
       ORDER BY sequence DESC LIMIT ${LOOK_BACK}`,
    )
    .all(conv, row.sequence)) as Array<{ role: string; event_type: string; content: string | null }>;
  let calls = 0;
  let ended = prior.length < LOOK_BACK;
  for (const e of prior) {
    if (e.event_type === "tool_result") continue;
    if (e.event_type !== "tool_call") {
      ended = true;
      break;
    }
    const m = (e.content ?? "").match(/"name"\s*:\s*"([^"]+)"/);
    if (!m || !LOCAL_READ_TOOLS.has(m[1]!)) return false;
    calls += 1;
  }
  // A run longer than the window may hide this result's own call: no credit.
  return ended && calls > 0;
}

/** Lines read back when pairing a tool result with its calls. */
const LOOK_BACK = 16;

function isHuman(role: string | null): boolean {
  return role === "user";
}

/**
 * Reason prefix on a kept-alongside relation written because the candidate
 * repeats a denied statement. The provider's proposed basis follows it, so
 * the user confirming the repeat can apply the held supersession.
 */
export const HELD_FOR_DENIAL = "held, repeats a denied statement; proposed ";

/** Normalised wording → when the user last denied a fact worded so. */
export type DeniedWordings = Map<string, string>;

/** Gather the route, given value and evidence kinds for one fact. */
export async function credenceInputFor(
  db: Db,
  factId: string,
  denied?: DeniedWordings,
): Promise<CredenceInput | null> {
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
  // An inference the owner confirmed (as the client reports it) starts where
  // the owner's own statements do. An explicit capture about the user with no
  // source line also starts there: capture_fact is how a client records what
  // the user said, and requiring a source line would hedge every fact an
  // MCP-only store holds.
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
        if (await isLocalReadResult(db, b)) evidence.add("local_observation");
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
    // A different person only when both sides say who spoke and they differ.
    // Unknown is not "someone else": the same remark captured once by a
    // client and once by extract would otherwise count as a second witness.
    const differentPerson =
      (c.speaker != null && ownSpeaker != null && c.speaker !== ownSpeaker) ||
      (c.speaker_role != null && role != null && c.speaker_role !== role);
    if (differentPerson) evidence.add("other_person_elsewhere");
    // The same person, known on both sides, saying it in another project.
    // Unknown on either side earns nothing: it may be one remark captured twice.
    else if (
      c.context_verdict === "different" &&
      c.speaker_role != null &&
      role != null
    ) {
      evidence.add("same_speaker_other_project");
    }
  }

  const checked = (await db
    .prepare(
      `SELECT answer, created_at FROM fact_checks WHERE fact_id = ?
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(factId)) as { answer: string; created_at: string } | undefined;
  // The user's latest word on this wording counts: a denial of a same-worded
  // fact after this one was confirmed outweighs the confirmation.
  const wording = normaliseForDedup(fact.content);
  const deniedAt = (denied ?? (await deniedWordings(db, factId))).get(wording);
  const deniedBefore = deniedAt !== undefined;
  if (
    checked?.answer === "confirmed" &&
    !(deniedAt !== undefined && new Date(deniedAt).getTime() > new Date(checked.created_at).getTime())
  ) {
    evidence.add("user_confirmed");
  }

  // Open only while both facts are still current, and settled by the user
  // confirming this one.
  if (!evidence.has("user_confirmed") && (await disputePartners(db, [factId])).length > 0) {
    evidence.add("disputed");
  }

  return { route, given: givenValue(sf), evidence, deniedBefore };
}

/** Ids of facts the user denied (the only way a fact becomes rejected). */
async function deniedFactIds(db: Db): Promise<Set<string>> {
  const rows = (await db
    .prepare(`SELECT id FROM facts WHERE status = 'rejected'`)
    .all()) as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

/**
 * Wordings of facts the user denied (retired facts whose latest check is
 * `denied`), each with its latest denial time. `exceptId` leaves one fact out
 * (a fact is not a repeat of itself). A denial cannot be withdrawn through
 * check_fact (it refuses retired facts); if a way is ever added, it must
 * rescore the facts that matched the wording.
 */
export async function deniedWordings(db: Db, exceptId?: string): Promise<DeniedWordings> {
  const rows = (await db
    .prepare(
      `SELECT f.id, f.content,
              (SELECT c.created_at FROM fact_checks c WHERE c.fact_id = f.id
               ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS checked_at
       FROM facts f
       WHERE f.status = 'rejected'
         AND (SELECT c.answer FROM fact_checks c WHERE c.fact_id = f.id
              ORDER BY c.created_at DESC, c.id DESC LIMIT 1) = 'denied'`,
    )
    .all()) as Array<{ id: string; content: string; checked_at: string | Date }>;
  const out: DeniedWordings = new Map();
  for (const r of rows) {
    if (r.id === exceptId) continue;
    const at = r.checked_at instanceof Date ? r.checked_at.toISOString() : String(r.checked_at);
    const key = normaliseForDedup(r.content);
    const prev = out.get(key);
    if (!prev || new Date(at).getTime() > new Date(prev).getTime()) out.set(key, at);
  }
  return out;
}

/**
 * Rescore current facts worded like a denied one. Idempotent; returns early
 * when the store has no denials. A denial calls it so a current twin starts
 * asking at once; integrate calls it so repeats stored before this rule (or
 * before the denial) are caught.
 */
export async function recomputeDeniedRepeats(db: Db): Promise<void> {
  const denied = await deniedWordings(db);
  if (denied.size === 0) return;
  const rows = (await db
    .prepare(`SELECT id, content FROM facts WHERE status = 'active'`)
    .all()) as Array<{ id: string; content: string }>;
  await recomputeConfidence(
    db,
    rows.filter((r) => denied.has(normaliseForDedup(r.content))).map((r) => r.id),
  );
}

/**
 * Current facts that share an unsettled supersession (kept alongside,
 * basis uncertain) with any of these, both sides still current. When one
 * side is retired or superseded, the other's dispute ends: recompute these.
 */
export async function disputePartners(db: Db, factIds: string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const id of factIds) {
    const rows = (await db
      .prepare(
        `SELECT CASE WHEN r.fact_id = ? THEN r.related_fact_id ELSE r.fact_id END AS other
         FROM fact_relations r
         JOIN facts a ON a.id = r.fact_id
         JOIN facts b ON b.id = r.related_fact_id
         WHERE r.kind = 'kept_alongside' AND r.basis = 'uncertain'
           AND (r.fact_id = ? OR r.related_fact_id = ?)
           AND a.status = 'active' AND a.is_latest = 1
           AND b.status = 'active' AND b.is_latest = 1`,
      )
      .all(id, id, id)) as Array<{ other: string }>;
    for (const r of rows) out.add(r.other);
  }
  return [...out];
}

/** Every fact an unsettled supersession ever paired with these (current or not). */
async function anyDisputePartners(db: Db, factIds: string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const id of factIds) {
    const rows = (await db
      .prepare(
        `SELECT CASE WHEN fact_id = ? THEN related_fact_id ELSE fact_id END AS other
         FROM fact_relations
         WHERE kind = 'kept_alongside' AND basis = 'uncertain'
           AND (fact_id = ? OR related_fact_id = ?)`,
      )
      .all(id, id, id)) as Array<{ other: string | null }>;
    for (const r of rows) if (r.other) out.add(r.other);
  }
  return [...out];
}

/**
 * After facts are retired or superseded: rescore the facts they were in an
 * unsettled dispute with, whose dispute has now ended.
 */
export async function recomputeAfterRetire(db: Db, retiredIds: string[]): Promise<void> {
  if (retiredIds.length === 0) return;
  await recomputeConfidence(db, await anyDisputePartners(db, retiredIds));
}

/** Recompute and store the score for these facts. Idempotent. */
export async function recomputeConfidence(db: Db, factIds: Iterable<string>): Promise<void> {
  const stmt = db.prepare(`UPDATE facts SET confidence = ? WHERE id = ?`);
  const ids = new Set(factIds);
  if (ids.size === 0) return;
  // Loaded once per batch. A denied fact is left out of its own wording, so
  // a bitemporal as_of read of it keeps the score it was believed at.
  const denied = await deniedWordings(db);
  const deniedIds = await deniedFactIds(db);
  for (const id of ids) {
    const input = deniedIds.has(id)
      ? await credenceInputFor(db, id)
      : await credenceInputFor(db, id, denied);
    if (!input) continue;
    await stmt.run(evidenceScore(input), id);
  }
}

/** What capture stored before schema 28 when the caller gave no value. */
const LEGACY_CAPTURE_DEFAULT = 0.7;

/**
 * Recompute every fact in the store, in one transaction. Used once when a
 * store upgrades. Explicit captures from before this rule stored the shipped
 * default when the caller gave none; those are cleared first so they are not
 * read as a hedge.
 */
export async function recomputeAllConfidence(db: Db): Promise<number> {
  return withTransaction(db, async () => {
    await db
      .prepare(
        `UPDATE session_facts SET confidence = NULL
         WHERE source_origin = 'explicit' AND confidence = ?`,
      )
      .run(LEGACY_CAPTURE_DEFAULT);
    const rows = (await db.prepare(`SELECT id FROM facts`).all()) as Array<{ id: string }>;
    await recomputeConfidence(
      db,
      rows.map((r) => r.id),
    );
    return rows.length;
  });
}
