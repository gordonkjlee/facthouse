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
  /** What each was called with, as JSON, so a miss can be traced to its searches. */
  toolInputs: string[];
  /**
   * As shipped only. `rowsNeeded`: how many things the question relies on.
   * `rowsReturned`: for how many of them some tool result (the briefing
   * included) carried a fact stating it. Measured from what the tools
   * returned, not from what the agent said about it.
   */
  rowsNeeded?: number;
  rowsReturned?: number;
  /** Input plus output tokens, cache reads included, as the CLI reports them. */
  tokens: number;
  /** Set when the agent process failed; such a trial is a fail, not dropped. */
  error?: string;
  /** The judge's reasoning, where a judge marked the answer. */
  judgeReasoning?: string;
  /** Set when the judge failed or could not be read; the verdict is then "unclear". */
  judgeError?: string;
  judgeTokens?: number;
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
  /** Even handed the right rows, the model did not answer rightly. */
  | "rows-not-enough"
  /** The rows would have answered it; the agent never searched, and they were not in its briefing. */
  | "not-asked"
  /** The rows would have answered it; the agent searched and the store did not return them. */
  | "searched-not-found"
  /** The store returned the rows to the agent and it still missed. */
  | "given-and-wrong"
  /** The store has no answer and the agent gave one anyway. */
  | "invented";

export const MISS_REASONS: readonly MissReason[] = [
  "rows-not-enough",
  "not-asked",
  "searched-not-found",
  "given-and-wrong",
  "invented",
];

/**
 * Classify one as-shipped miss. `handedPassed` is whether the handed arm got
 * this question right in more than half its trials: the measure of whether
 * the store's own rows are enough. A tie is not enough to blame the agent.
 * Whether the store returned the rows is read from the tool results
 * (`rowsReturned`), the briefing included, never from the agent's account of
 * its search. A not-known question has no rows to find, so its miss is its
 * own kind.
 */
export function classifyMiss(trial: Trial, handedPassed: boolean, notKnown = false): MissReason {
  if (notKnown) return "invented";
  if (!handedPassed) return "rows-not-enough";
  if ((trial.rowsReturned ?? 0) >= (trial.rowsNeeded ?? 0)) return "given-and-wrong";
  return askedTheStore(trial) ? "searched-not-found" : "not-asked";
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
  judge: { calls: number; errors: number; tokens: number };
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
    return handed.filter((t) => t.verdict === "pass").length * 2 > handed.length;
  };
  const shipped = trials.filter((t) => t.arm === "as-shipped");
  const misses = Object.fromEntries(MISS_REASONS.map((r) => [r, 0])) as Record<MissReason, number>;
  const missedQuestions = Object.fromEntries(MISS_REASONS.map((r) => [r, []])) as unknown as Record<
    MissReason,
    string[]
  >;
  for (const t of shipped) {
    if (t.verdict === "pass") continue;
    const reason = classifyMiss(
      t,
      handedPassed(t.questionId),
      categoryOf.get(t.questionId) === "not-known",
    );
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
    judge: {
      calls: trials.filter((t) => t.judgeTokens !== undefined || t.judgeError).length,
      errors: trials.filter((t) => t.judgeError).length,
      tokens: trials.reduce((sum, t) => sum + (t.judgeTokens ?? 0), 0),
    },
    stateMissing: [...stateMissing],
  };
}

const pct = (n: number): string => `${Math.round(n * 100)}%`;
const shown = (c: Cell): string =>
  c.total === 0
    ? "-"
    : `${c.passes}/${c.total} (${pct(c.low)}-${pct(c.high)})${c.unclear > 0 ? `, ${c.unclear} unclear` : ""}`;

/** The report as text. Counts first; rates only as a 95% interval. */
export function formatReport(summary: Summary, meta: Record<string, string>): string {
  const lines: string[] = ["# Recall benchmark", ""];
  for (const [key, value] of Object.entries(meta)) lines.push(`- ${key}: ${value}`);
  lines.push(
    `- questions: ${summary.questions}, trials per question and arm: ${summary.trialsPerQuestion}`,
    "- A run of this size is exploration. The intervals are 95% Wilson bounds and treat trials as independent; repeated trials of one question are not, so read them as wider. Do not rank on a point value.",
    "- As shipped is a best case for following instructions: the server's instructions are the agent's only ones and its tools the only tools, in a one-question conversation.",
    "- Handed is retrieval done perfectly: the store's rows for the facts the question is about. It does not show that a search would find them.",
    "- The store is rebuilt by a model on every run, so two runs are not the same store.",
    "- The filler is built to push the planted facts out of the briefing (half of it is marked more important than they are, and it is the most recent), so this is close to a worst case for the briefing.",
    "- The agent sees every tool but only the reading ones may run.",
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
    `- even handed the right rows, the answer was wrong: ${s.misses["rows-not-enough"]} (${s.missedQuestions["rows-not-enough"].join(", ") || "none"})`,
    `- the agent never searched, and the rows were not in its briefing: ${s.misses["not-asked"]} (${s.missedQuestions["not-asked"].join(", ") || "none"})`,
    `- the agent searched and the store did not return the rows: ${s.misses["searched-not-found"]} (${s.missedQuestions["searched-not-found"].join(", ") || "none"})`,
    `- the store returned the rows and the agent still missed: ${s.misses["given-and-wrong"]} (${s.missedQuestions["given-and-wrong"].join(", ") || "none"})`,
    `- the store has no answer and the agent gave one: ${s.misses.invented} (${s.missedQuestions.invented.join(", ") || "none"})`,
    "",
    "## Tokens and judge",
    "",
    `- no memory: ${summary.tokens["no-memory"]}; as shipped: ${summary.tokens["as-shipped"]}; handed: ${summary.tokens.handed}; judge: ${summary.judge.tokens}`,
    `- judge calls: ${summary.judge.calls}, of which failed or unreadable: ${summary.judge.errors}`,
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
