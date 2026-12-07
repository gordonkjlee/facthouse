/**
 * Asks every question under every arm and marks the answers.
 */

import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { judgePrompt, parseJudge, promptFor, JUDGE_SCHEMA, type RunModel } from "./agent.js";
import { ARMS, markByPatterns, type Arm, type Trial, type Verdict } from "./grade.js";
import type { Question } from "./world.js";

interface Marked {
  verdict: Verdict;
  judgeReasoning?: string;
  judgeError?: string;
  judgeTokens?: number;
}

export interface BenchmarkOptions {
  /** A built store directory. Not open in this process while the run lasts. */
  storeDir: string;
  /** A temp directory the run may fill with working directories and store copies. */
  workRoot: string;
  /** The built server entry point. */
  serverEntry: string;
  questions: readonly Question[];
  trials: number;
  concurrency: number;
  agent: RunModel;
  judge: RunModel;
  /** Per question id: the context the handed arm pastes in. */
  handed: ReadonlyMap<string, string>;
  /**
   * Per question id: for each thing the question relies on, the ids of the
   * current facts that state it. Used to read, from the tool results, whether
   * the store returned what the question needed.
   */
  needed: ReadonlyMap<string, readonly (readonly string[])[]>;
  onTrial?: (trial: Trial) => void;
}

/**
 * The MCP config for one as-shipped conversation: the built server on a
 * private copy of the store. Forward slashes, as the product's own snippet
 * writes Windows paths.
 */
export function mcpConfigFor(serverEntry: string, storeDir: string): object {
  return {
    mcpServers: {
      facthouse: {
        command: process.execPath,
        args: [serverEntry],
        env: { FACTHOUSE_DATA: storeDir.replace(/\\/g, "/") },
      },
    },
  };
}

async function mark(question: Question, answer: string, judge: RunModel, cwd: string): Promise<Marked> {
  if (answer.trim() === "") return { verdict: "fail" };
  const byPatterns = markByPatterns(question, answer);
  if (byPatterns !== null) return { verdict: byPatterns };
  if (question.marking.by !== "judge") throw new Error(`no marking for ${question.id}`);
  const reply = await judge({
    prompt: judgePrompt(question.ask, question.marking.criterion, answer),
    cwd,
    jsonSchema: JUDGE_SCHEMA,
  });
  if (reply.error) {
    return { verdict: "unclear", judgeError: reply.error, judgeTokens: reply.tokens };
  }
  const read = parseJudge(reply.answer);
  return {
    verdict: read.verdict,
    judgeReasoning: read.reasoning,
    judgeTokens: reply.tokens,
    ...(read.unreadable ? { judgeError: "the judge's reply could not be read" } : {}),
  };
}

/** For how many of the things a question relies on did some tool result carry a fact stating it. */
export function rowsReturned(
  needed: readonly (readonly string[])[],
  toolResults: readonly string[],
): { rowsNeeded: number; rowsReturned: number } {
  const returned = needed.filter((ids) =>
    ids.some((id) => toolResults.some((text) => text.includes(id))),
  ).length;
  return { rowsNeeded: needed.length, rowsReturned: returned };
}

export async function runBenchmark(opts: BenchmarkOptions): Promise<Trial[]> {
  interface Job {
    question: Question;
    arm: Arm;
    trial: number;
  }
  const jobs: Job[] = [];
  for (const question of opts.questions) {
    for (const arm of ARMS) {
      for (let trial = 1; trial <= opts.trials; trial += 1) jobs.push({ question, arm, trial });
    }
  }

  const judgeDir = path.join(opts.workRoot, "judge");
  mkdirSync(judgeDir, { recursive: true });

  const runOne = async ({ question, arm, trial }: Job, index: number): Promise<Trial> => {
    // The directory's name is the only place the project shows: the agent is
    // "working in" app, warehouse or home, as a real client would be.
    const cwd = path.join(opts.workRoot, `c${index}`, question.project);
    mkdirSync(cwd, { recursive: true });
    let mcpConfig: string | undefined;
    if (arm === "as-shipped") {
      const privateStore = path.join(opts.workRoot, `c${index}`, "store");
      cpSync(opts.storeDir, privateStore, { recursive: true });
      mcpConfig = path.join(opts.workRoot, `c${index}`, "mcp.json");
      writeFileSync(mcpConfig, JSON.stringify(mcpConfigFor(opts.serverEntry, privateStore)));
    }
    const outcome = await opts.agent({
      prompt: promptFor(arm, question.ask, opts.handed.get(question.id)),
      cwd,
      ...(mcpConfig ? { mcpConfig } : {}),
    });
    const marked: Marked = outcome.error
      ? { verdict: "fail" }
      : await mark(question, outcome.answer, opts.judge, judgeDir);
    const result: Trial = {
      questionId: question.id,
      arm,
      trial,
      answer: outcome.answer,
      tools: outcome.tools,
      toolInputs: outcome.toolInputs,
      ...(arm === "as-shipped" ? rowsReturned(opts.needed.get(question.id) ?? [], outcome.toolResults) : {}),
      tokens: outcome.tokens,
      ...(outcome.error ? { error: outcome.error } : {}),
      ...marked,
    };
    opts.onTrial?.(result);
    return result;
  };

  const results = new Array<Trial>(jobs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= jobs.length) return;
      results[index] = await runOne(jobs[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));
  return results;
}
