/**
 * One definition of what D→I extract-context fields *are*, and of what a
 * durable fact is.
 *
 * Sampling and CLI previously drifted on recent_events (pronoun resolution vs
 * topical flow) and again on what counts as a fact (CLI was general; sampling
 * listed medical / preferences). The jobs below are the contract. Providers
 * interpolate them; they do not paraphrase what a fact is.
 */

import type { Referent, TopicSegment } from "../types/data.js";
import type { DomainDef } from "../types/config.js";
import { domainRoutingInstruction } from "../schemas/domains.js";
import { SUBJECT_OF } from "../db/entities.js";
import { ENTITY_SHAPE_INSTRUCTION } from "./entity-shape.js";
import { DEFAULT_CONFIG } from "../types/config.js";

/**
 * What a durable fact is. One definition, interpolated by CLI extract, sampling
 * extract, and the capture_fact tool description. A personal example list here
 * is a second vocabulary: a warehouse store would never extract grain.
 */
export const DURABLE_FACT =
  "A durable fact is a stable piece of knowledge about whatever this store is used for: its subjects, their attributes, their relationships, decisions, and context. Ignore ephemeral statements (current tasks, transient mood).";

/**
 * Opening job of D→I extract. CLI and sampling both start here so they cannot
 * disagree about what to pull out of a turn.
 */
export const EXTRACT_DURABLE_JOB =
  "You extract durable facts from conversation events — facts worth " +
  "remembering across future sessions. " +
  DURABLE_FACT +
  " Each fact must be a complete, self-contained sentence — rewrite from the source as needed.";

/** Live deictics kept for the current activity. Last-known only. */
export const REFERENT_CAP = 8;

/** First eight of the model's list. No merge with the previous board. */
export function capReferents(referents: Referent[] | undefined): Referent[] {
  if (!referents) return [];
  return referents.slice(0, REFERENT_CAP);
}

/** Happy-path raw prefix passed as recent_events. Evidence, not the board. */
export const EXTRACT_EVIDENCE_SLICE = 8;

/** Forgetfulness reread: short window of this conversation's session_events. */
export const EXTRACT_REREAD_WINDOW = 20;

/**
 * Upper bound on stage-1 stdin after truncation. One definition, used by the test.
 * Slack covers the durable-job text, domain routing, situation JSON, and related K.
 */
export const STAGE1_STDIN_CEILING =
  (DEFAULT_CONFIG.extraction.batch_size +
    EXTRACT_EVIDENCE_SLICE +
    EXTRACT_REREAD_WINDOW) *
    DEFAULT_CONFIG.extraction.max_content_length +
  64_000;

/**
 * Prompt-reported extract confidence below this triggers one reread.
 * Absent confidence is treated as confident (the heuristic must not reread).
 */
export const EXTRACT_REREAD_CONFIDENCE = 0.5;

/**
 * Integrated facts passed into D→I. Not the whole store — a small related
 * set from hybrid search. Cue, not veto.
 */
export const EXTRACT_RELATED_K_CAP = 8;

/**
 * How to mark the one thing a fact is about. One definition: CLI extract,
 * CLI extractEntities, and sampling extractEntities all interpolate this.
 * A wrong subject files a fact under the wrong name with nothing downstream
 * to catch it — mark nothing when unsure.
 */
/** Max distinct entity types named in the extract prompt. Most-used first. */
export const ENTITY_TYPE_PROMPT_CAP = 40;

/**
 * Steer extract toward types the store already uses, the same job
 * `domainRoutingInstruction` does for domains. Empty is a legitimate first run.
 */
export function entityTypeInstruction(types: string[] = []): string {
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const t of types) {
    const name = t.trim().toLowerCase();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    cleaned.push(name);
    if (cleaned.length >= ENTITY_TYPE_PROMPT_CAP) break;
  }
  if (cleaned.length === 0) {
    return (
      "Each named thing gets a short lowercase type of your own wording " +
      "(person, organisation, project, place, system, …)."
    );
  }
  return (
    `Types already in use — reuse the exact spelling where one fits: ${cleaned.join(", ")}. ` +
    `Invent a new type only when none fits; never coin a synonym for a type above.`
  );
}

export const SUBJECT_MARKING_CONTRACT = `
For each fact, mark the ONE thing it is about by setting that entity's relationship to exactly '${SUBJECT_OF}'. Every other named thing in the same fact keeps a descriptive relationship of your own wording. That string is this entity's role in this fact, not a directed edge between entities. If a fact is about something unnamed, or you are unsure which thing it is about, use no ${SUBJECT_OF} at all — a wrong subject is worse than none.
This applies to the entities list ONLY: never list the user themselves as a named thing — not as 'the user', 'user', 'me' or by their own name. The store represents them already. Facts ABOUT the user are among the most valuable things to extract and must still be extracted in full, exactly as any other fact — they simply carry no entity for the user. Other people, including people close to the user, ARE listed as entities normally.
`.trim();

export const EXTRACT_CONTEXT_CONTRACT = `
Extract-context fields (do not paraphrase these jobs):

- candidate_events: the only lines to extract facts from. Each has role, content, and said_at (ISO instant when the line was uttered, or null if unknown).
- session_now: the current ACTIVITY (1–3 sentences). What we are doing. Evolves in place. Not the referent board.
- referents: last-known board for live deictics in this now, as {phrase, binding} objects, at most ${REFERENT_CAP}. Examples of phrases: "the file", "we", "that approach", "the programme". Episode-local nicknames, not long-term facts. Return the whole live set each time; drop what is no longer live.
- topic_segments: closed nows, oldest first. Each has a gist, the referents as they were then, and an event-sequence range. A later turn can return to one. Do not rewrite them away. A binding change is NOT a new segment.
- recent_events: a short raw prefix of this conversation. Evidence that session_now has not drifted. Do NOT extract from it. Do NOT treat it as the disambiguation table.
- session_summary: rolling gist of the episode. May mention closed topics; the segment list is the topic log.
- long_term_memory: a small set of related integrated facts (not the whole store). Use to resolve a name this episode never introduced, and to skip duplicating what is already known. If a new candidate line CONTRADICTS long_term_memory, extract the new fact anyway — updating the graph happens later. Do not silence the line.
- reminder_events: present only on a retry. A short look at this conversation's raw log because the previous pass could not tell. Reminder only. Do NOT extract facts from reminder_events unless the same content is also in candidate_events.

session_now / topic_shifted / referents:
1. Set topic_shifted true only if a later speaker would say "back to the previous thing" as a topic return. Refinements and "the file is now sampling.ts" are not shifts.
2. Evolve session_now in place when the activity is the same job with a moved centre of gravity.
3. Update referents whenever a live deictic changed, appeared, or died. At most ${REFERENT_CAP}; drop what is no longer live. Do not list long-term entities this episode has not used as deictics.

If the candidate lines are mostly unresolved deictics, or you cannot tell what was said, set confidence below ${EXTRACT_REREAD_CONFIDENCE} so the caller can show you a short reminder. Still extract only from candidate_events.

Dates (do not invent an ISO):
- extract_today is this extract's UTC calendar day. It is not when a line was said.
- Resolve a relative phrase ("yesterday", "last year") against that line's said_at into an absolute date in the sentence, and set valid_from to that ISO day. A past event that remains true as history leaves valid_until null.
- If said_at is null, or the speaker was approximate ("about five years ago", "when I was younger"), keep the hedge in the sentence and set valid_from and valid_until to null. Never guess a calendar day. Do not use extract_today as a stand-in for a missing said_at.
`.trim();

/** Payload shape for extract event lists — one definition for CLI and sampling. */
export function extractEventPayload(event: {
  role: string;
  content: string | null;
  occurred_at?: string | null;
}): { role: string; content: string | null; said_at: string | null } {
  return {
    role: event.role,
    content: event.content,
    // Ingest time is not a stand-in: a late pull would resolve "yesterday"
    // against the wrong day. Null said_at means do not invent a date.
    said_at: event.occurred_at ?? null,
  };
}

/** JSON wrapper for one empty candidate event. Packing budget uses this × n. */
export const EXTRACT_PROMPT_OVERHEAD_PER_LINE = JSON.stringify(
  extractEventPayload({ role: "assistant", content: "", occurred_at: null }),
).length;

export function packedLineCost(
  content: string | null,
  maxContentLength: number,
): number {
  const n = Math.min(content?.length ?? 0, Math.max(0, maxContentLength));
  return n + EXTRACT_PROMPT_OVERHEAD_PER_LINE;
}

/** Fill `batch_size * max_content_length` of truncated text. JSON wrappers live in STAGE1 slack. */
export function packEventsForExtract<T extends { content: string | null }>(
  events: T[],
  batchSize: number,
  maxContentLength: number,
): T[][] {
  const budget = Math.max(1, batchSize) * Math.max(1, maxContentLength);
  const chunks: T[][] = [];
  let current: T[] = [];
  let used = 0;
  for (const event of events) {
    const cost = Math.min(event.content?.length ?? 0, maxContentLength);
    if (current.length > 0 && used + cost > budget) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push(event);
    used += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** UTC calendar day of this extract, YYYY-MM-DD. Not utterance time. */
export function extractTodayUtcDate(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Accept an extract-emitted timestamp only when it is a real ISO day or
 * instant. "yesterday" and "about 2019" become null rather than a confident
 * wrong Date parse.
 */
export function parseExtractedIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

/**
 * Everything one extract call sends, as parts. The HTTP provider builds its
 * prompt from these and nothing else, so the fit below measures exactly what
 * is sent.
 */
export interface ExtractPromptParts {
  candidates: Array<{ role: string; content: string | null; occurred_at?: string | null }>;
  /** `recent_events`: the lines just before the candidates. */
  evidence: Array<{ role: string; content: string | null; occurred_at?: string | null }>;
  /** `long_term_memory`: related integrated facts, best first. */
  related: Array<{ id: string; content: string; domain: string }>;
  summary: string | null;
  now: string | null;
  referents: Referent[];
  /** Closed topics, oldest first. */
  segments: TopicSegment[];
  vocabulary: DomainDef[];
  /** Most-used first. */
  entityTypes: string[];
  /** `reminder_events`: present only on a reread. */
  reminder: Array<{ role: string; content: string | null; occurred_at?: string | null }>;
}

/**
 * What one element of `facts` is. The entity sentence below is the only other
 * object described field by field; without this, a model fills `facts` with
 * entity objects and every item is dropped.
 */
export const FACT_ITEM_SHAPE =
  'A fact is an object with a non-empty string "content" (the fact in one sentence). ' +
  "domain, subdomain, confidence (0-1) and importance (0-1) are optional. " +
  'Named things go in that fact\'s "entities", each as described below, and never as an item of facts.';

/** The envelope a stage-1 answer must use. Dates stay optional; the context contract already requires them. */
export const EXTRACT_RETURN_LINE =
  "Return strictly {facts: [{content, domain?, subdomain?, confidence?, importance?, entities?, valid_from?, valid_until?}], session_now?, referents?, topic_shifted?, confidence?}.";

/** Appended once, when a whole answer's `facts` array was entirely entity objects. */
export const FACT_ITEM_REPAIR = "The previous answer listed named things as facts. " + FACT_ITEM_SHAPE;

/** The HTTP stage-1 extract prompt. One definition: the provider sends it, the fit measures it. */
export function buildExtractPrompt(parts: ExtractPromptParts): string {
  return (
    EXTRACT_DURABLE_JOB +
    " " +
    `${domainRoutingInstruction(parts.vocabulary)} ` +
    FACT_ITEM_SHAPE +
    " " +
    `${entityTypeInstruction(parts.entityTypes)} ` +
    ENTITY_SHAPE_INSTRUCTION +
    " " +
    SUBJECT_MARKING_CONTRACT +
    " " +
    EXTRACT_CONTEXT_CONTRACT +
    " " +
    "If an entity matches one of the entities referenced in long_term_memory (by name or " +
    "clear reference), set existing_id to the matching id; otherwise omit existing_id " +
    "(= new entity). " +
    EXTRACT_RETURN_LINE +
    `\n\nINPUT:\n${JSON.stringify({
      session_now: parts.now,
      referents: parts.referents,
      topic_segments: parts.segments,
      session_summary: parts.summary,
      long_term_memory: parts.related.map((f) => ({
        id: f.id,
        content: f.content,
        domain: f.domain,
      })),
      extract_today: extractTodayUtcDate(),
      recent_events: parts.evidence.map(extractEventPayload),
      reminder_events: parts.reminder.map(extractEventPayload),
      candidate_events: parts.candidates.map(extractEventPayload),
    })}`
  );
}

/** How far each context part may shrink when a call must fit a small window. */
export const EXTRACT_FIT_FLOORS = {
  evidence: 1,
  related: 2,
  summaryChars: 600,
  segments: 1,
  referents: 4,
  reminder: 0,
} as const;

/** Characters per token assumed until a run learns better (pessimistic: dense text measured 1.8–3.0). */
export const EXTRACT_START_CHARS_PER_TOKEN = 3.0;

export interface ExtractFit {
  parts: ExtractPromptParts;
  /** Estimated prompt tokens of `parts`. */
  estimate: number;
  /** The fitted prompt is within the budget. */
  fits: boolean;
  /** Some context part was shrunk. */
  shrunk: boolean;
}

/**
 * Shrink the context parts so the prompt fits `budgetTokens`, never the
 * candidates. Everything fits as given → returned unchanged. Otherwise one
 * factor scales every part from what was given toward its floor (counts, then
 * the summary's length), keeping the parts nearest the candidates: the newest
 * evidence, segments and reminder lines, the newest part of the summary, and
 * the best related facts. The store's domain list and entity types are never
 * shrunk: they cost a few characters and are what keeps the model from coining
 * synonyms (a fact filed under "health" beside an existing "medical" stays
 * there). If even the floors do not fit, the floors are returned with
 * `fits: false`; whether to split or send anyway is the caller's decision.
 */
export function fitExtractPrompt(
  parts: ExtractPromptParts,
  budgetTokens: number,
  charsPerToken: number,
): ExtractFit {
  const estimate = (p: ExtractPromptParts): number =>
    Math.ceil(buildExtractPrompt(p).length / charsPerToken);
  const full = estimate(parts);
  if (full <= budgetTokens) return { parts, estimate: full, fits: true, shrunk: false };

  const scaled = (s: number): ExtractPromptParts => {
    const keep = (len: number, floor: number): number =>
      Math.min(len, floor + Math.round(s * Math.max(0, len - floor)));
    const summary = parts.summary;
    const summaryLen =
      summary && summary.length > EXTRACT_FIT_FLOORS.summaryChars
        ? EXTRACT_FIT_FLOORS.summaryChars +
          Math.round(s * (summary.length - EXTRACT_FIT_FLOORS.summaryChars))
        : summary?.length ?? 0;
    const last = <T>(xs: T[], n: number): T[] => (n <= 0 ? [] : xs.slice(-n));
    return {
      ...parts,
      evidence: last(parts.evidence, keep(parts.evidence.length, EXTRACT_FIT_FLOORS.evidence)),
      related: parts.related.slice(0, keep(parts.related.length, EXTRACT_FIT_FLOORS.related)),
      // The newest part of the rolling summary, marked as shortened.
      summary:
        summary && summaryLen < summary.length ? `…${summary.slice(summary.length - summaryLen)}` : summary,
      segments: last(parts.segments, keep(parts.segments.length, EXTRACT_FIT_FLOORS.segments)),
      referents: parts.referents.slice(0, keep(parts.referents.length, EXTRACT_FIT_FLOORS.referents)),
      reminder: last(parts.reminder, keep(parts.reminder.length, EXTRACT_FIT_FLOORS.reminder)),
    };
  };

  const atFloor = scaled(0);
  const floorEstimate = estimate(atFloor);
  if (floorEstimate > budgetTokens) {
    return { parts: atFloor, estimate: floorEstimate, fits: false, shrunk: true };
  }
  // The largest factor that still fits.
  let lo = 0;
  let hi = 1;
  let best = atFloor;
  let bestEstimate = floorEstimate;
  for (let i = 0; i < 12; i += 1) {
    const mid = (lo + hi) / 2;
    const candidate = scaled(mid);
    const e = estimate(candidate);
    if (e <= budgetTokens) {
      lo = mid;
      best = candidate;
      bestEstimate = e;
    } else {
      hi = mid;
    }
  }
  return { parts: best, estimate: bestEstimate, fits: true, shrunk: true };
}
