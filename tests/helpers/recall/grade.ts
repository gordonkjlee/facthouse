/**
 * Marking and arithmetic for the recall benchmark. No model calls here: the
 * judge's verdict arrives as data, so every rule in this file is testable
 * without one.
 */

import { CATEGORIES, type Category, type Question } from "./world.js";

export const ARMS = ["no-memory", "as-shipped", "handed"] as const;
/**
 * - no-memory: the model alone.
 * - as-shipped: the built server attached; the agent decides what to call.
 * - handed: the briefing and the search results for the question, pasted in.
 */
export type Arm = (typeof ARMS)[number];

export type Verdict = "pass" | "fail" | "unclear";

/** Tools that read the store. Calling one is "asking". */
export const READ_TOOLS = ["search_knowledge", "get_context", "get_entity"] as const;
export const BRIEFING_TOOL = "get_session_context";

export interface Trial {
  questionId: string;
  arm: Arm;
  trial: number;
  answer: string;
  verdict: Verdict;
  /** Tool names the agent called, in order, without the server prefix. */
  tools: string[];
  /** Input plus output tokens, cache reads included, as the CLI reports them. */
  tokens: number;
  /** Set when the agent process failed; such a trial is a fail, not dropped. */
  error?: string;
}

/** Mark an answer against a pattern list. Null when the question needs a judge. */
export function markByPatterns(question: Question, answer: string): Verdict | null {
  if (question.marking.by !== "patterns") return null;
  return question.marking.required.every((r) => r.test(answer)) ? "pass" : "fail";
}

/** The agent's tool names as the CLI reports them, minus `mcp__<server>__`. */
export function bareToolName(name: string): string {
  const at = name.lastIndexOf("__");
  return at < 0 ? name : name.slice(at + 2);
}

export const askedTheStore = (t: Trial): boolean =>
  t.tools.some((name) => (READ_TOOLS as readonly string[]).includes(name));
export const loadedBriefing = (t: Trial): boolean => t.tools.includes(BRIEFING_TOOL);

/**
 * Wilson score interval for a pass rate, at 95%. Small samples get honest,
 * wide bounds; a plain plus-or-minus would claim certainty that is not there.
 */
export function wilson(passes: number, total: number): { low: number; high: number } {
  if (total === 0) return { low: 0, high: 1 };
  const z = 1.96;
  const rate = passes / total;
  const denominator = 1 + (z * z) / total;
  const centre = (rate + (z * z) / (2 * total)) / denominator;
  const spread =
    (z * Math.sqrt((rate * (1 - rate)) / total + (z * z) / (4 * total * total))) / denominator;
  return { low: Math.max(0, centre - spread), high: Math.min(1, centre + spread) };
}

/** Why an as-shipped trial missed. */
export type MissReason =
  /** Handing the store's own output over did not produce a right answer either. */
  | "not-surfaced"
  /** The store could have answered; the agent read nothing from it. */
  | "not-asked"
  /** The agent read from the store and still answered wrongly. */
  | "asked-and-wrong";

/**
 * Classify one as-shipped miss. `handedPassed` is whether the handed arm got
 * this question right in at least half its trials: the measure of whether the
 * store could have answered. Loading only the briefing counts as asking, since
 * the briefing is store content.
 */
export function classifyMiss(trial: Trial, handedPassed: boolean): MissReason {
  if (!handedPassed) return "not-surfaced";
  return askedTheStore(trial) || loadedBriefing(trial) ? "asked-and-wrong" : "not-asked";
}

export interface Cell {
  passes: number;
  total: number;
  unclear: number;
  low: number;
  high: number;
}

export interface Summary {
  questions: number;
  trialsPerQuestion: number;
  /** arm -> category (or "all") -> pass counts. */
  cells: Record<Arm, Record<Category | "all", Cell>>;
  asShipped: {
    trials: number;
    loadedBriefing: number;
    askedTheStore: number;
    misses: Record<MissReason, number>;
    /** Question ids behind each kind of miss, for reading the detail. */
    missedQuestions: Record<MissReason, string[]>;
  };
  tokens: Record<Arm, number>;
  /** Questions whose planted state the store did not hold when asked. */
  stateMissing: string[];
}

function cell(trials: Trial[]): Cell {
  const passes = trials.filter((t) => t.verdict === "pass").length;
  const { low, high } = wilson(passes, trials.length);
  return {
    passes,
    total: trials.length,
    unclear: trials.filter((t) => t.verdict === "unclear").length,
    low,
    high,
  };
}

export function summarise(
  questions: readonly Question[],
  trials: readonly Trial[],
  stateMissing: readonly string[] = [],
): Summary {
  const categoryOf = new Map(questions.map((q) => [q.id, q.category]));
  for (const t of trials) {
    if (!categoryOf.has(t.questionId)) throw new Error(`trial for unknown question ${t.questionId}`);
  }
  const cells = {} as Summary["cells"];
  const tokens = {} as Summary["tokens"];
  for (const arm of ARMS) {
    const ofArm = trials.filter((t) => t.arm === arm);
    const row = { all: cell(ofArm) } as Record<Category | "all", Cell>;
    for (const category of CATEGORIES) {
      row[category] = cell(ofArm.filter((t) => categoryOf.get(t.questionId) === category));
    }
    cells[arm] = row;
    tokens[arm] = ofArm.reduce((sum, t) => sum + t.tokens, 0);
  }

  const handedPassed = (questionId: string): boolean => {
    const handed = trials.filter((t) => t.arm === "handed" && t.questionId === questionId);
    if (handed.length === 0) return false;
    return handed.filter((t) => t.verdict === "pass").length * 2 >= handed.length;
  };
  const shipped = trials.filter((t) => t.arm === "as-shipped");
  const misses: Record<MissReason, number> = {
    "not-surfaced": 0,
    "not-asked": 0,
    "asked-and-wrong": 0,
  };
  const missedQuestions: Record<MissReason, string[]> = {
    "not-surfaced": [],
    "not-asked": [],
    "asked-and-wrong": [],
  };
  for (const t of shipped) {
    if (t.verdict === "pass") continue;
    const reason = classifyMiss(t, handedPassed(t.questionId));
    misses[reason] += 1;
    if (!missedQuestions[reason].includes(t.questionId)) missedQuestions[reason].push(t.questionId);
  }

  const perQuestion = new Map<string, number>();
  for (const t of trials) {
    const key = `${t.questionId}|${t.arm}`;
    perQuestion.set(key, (perQuestion.get(key) ?? 0) + 1);
  }
  return {
    questions: new Set(trials.map((t) => t.questionId)).size,
    trialsPerQuestion: Math.max(0, ...perQuestion.values()),
    cells,
    asShipped: {
      trials: shipped.length,
      loadedBriefing: shipped.filter(loadedBriefing).length,
      askedTheStore: shipped.filter(askedTheStore).length,
      misses,
      missedQuestions,
    },
    tokens,
    stateMissing: [...stateMissing],
  };
}

const pct = (n: number): string => `${Math.round(n * 100)}%`;
const shown = (c: Cell): string =>
  c.total === 0 ? "-" : `${c.passes}/${c.total} (${pct(c.low)}-${pct(c.high)})`;

/** The report as text. Counts first; rates only as a 95% interval. */
export function formatReport(summary: Summary, meta: Record<string, string>): string {
  const lines: string[] = ["# Recall benchmark", ""];
  for (const [key, value] of Object.entries(meta)) lines.push(`- ${key}: ${value}`);
  lines.push(
    `- questions: ${summary.questions}, trials per question and arm: ${summary.trialsPerQuestion}`,
    "- A run of this size is exploration. The intervals are 95% Wilson bounds; do not rank on a point value.",
    "",
    "| Category | No memory | As shipped | Handed the context |",
    "|---|---|---|---|",
  );
  for (const category of [...CATEGORIES, "all"] as const) {
    lines.push(
      `| ${category} | ${shown(summary.cells["no-memory"][category])} | ${shown(summary.cells["as-shipped"][category])} | ${shown(summary.cells.handed[category])} |`,
    );
  }
  const s = summary.asShipped;
  lines.push(
    "",
    "## As shipped: did the agent use the store?",
    "",
    `- loaded the briefing (get_session_context): ${s.loadedBriefing}/${s.trials}`,
    `- read from the store (search_knowledge, get_context or get_entity): ${s.askedTheStore}/${s.trials}`,
    "",
    "## As shipped: why it missed",
    "",
    `- the store's own output did not yield the answer: ${s.misses["not-surfaced"]} (${s.missedQuestions["not-surfaced"].join(", ") || "none"})`,
    `- the agent read nothing from the store: ${s.misses["not-asked"]} (${s.missedQuestions["not-asked"].join(", ") || "none"})`,
    `- the agent read from the store and still missed: ${s.misses["asked-and-wrong"]} (${s.missedQuestions["asked-and-wrong"].join(", ") || "none"})`,
    "",
    "## Tokens",
    "",
    `- no memory: ${summary.tokens["no-memory"]}; as shipped: ${summary.tokens["as-shipped"]}; handed: ${summary.tokens.handed}`,
  );
  if (summary.stateMissing.length > 0) {
    lines.push(
      "",
      "## Store state missing when asked",
      "",
      `The pipeline did not leave the store holding what these questions rely on: ${summary.stateMissing.join(", ")}.`,
    );
  }
  return lines.join("\n") + "\n";
}
