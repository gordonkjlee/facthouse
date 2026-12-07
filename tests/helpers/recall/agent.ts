/**
 * Runs the model for the recall benchmark: as the agent answering a question
 * under one of the three arms, and as the judge marking an open-ended answer.
 *
 * The agent is the `claude` CLI in print mode with no built-in tools and no
 * user settings, started in an empty directory named after the project. In
 * the as-shipped arm the built server is its only MCP server, on a private
 * copy of the store, so nothing one conversation writes reaches another.
 */

import { spawn } from "node:child_process";
import { bareToolName, type Arm, type Verdict } from "./grade.js";

/**
 * The agent's whole system prompt, in every arm. The CLI's own default
 * describes a coding assistant with a file-based memory of its own; left in,
 * the model alone goes looking for that memory instead of answering, and the
 * baseline measures the client, not the model.
 */
export const AGENT_SYSTEM_PROMPT =
  "You are an assistant in a conversation with a user. Use the tools you have been given, if any, when they help.";

/** Appended to the agent's prompt in every arm, so answers are comparable. */
export const ANSWER_STYLE = "Answer the user in one or two sentences.";

export interface AgentOutcome {
  answer: string;
  tools: string[];
  /** What each tool was called with, as JSON, in the same order as `tools`. */
  toolInputs: string[];
  /** What each tool returned, as text, in the same order; empty when nothing came back. */
  toolResults: string[];
  tokens: number;
  error?: string;
}

/**
 * The server's tools the agent may call. It sees every tool the server
 * lists, as a user's client would; only the ones that read are allowed to
 * run, so a conversation cannot write to the store or start a consolidation.
 */
export const ALLOWED_TOOLS = [
  "get_session_context",
  "search_knowledge",
  "get_context",
  "get_entity",
].map((name) => `mcp__facthouse__${name}`);

/** What the benchmark needs from a model process. A seam for the hermetic layer. */
export type RunModel = (request: {
  prompt: string;
  cwd: string;
  /** Path to an MCP config file naming the server; absent in the other arms. */
  mcpConfig?: string;
  /** Force a JSON reply of this shape (the judge). */
  jsonSchema?: object;
}) => Promise<AgentOutcome>;

interface StreamLine {
  type?: string;
  subtype?: string;
  result?: unknown;
  structured_output?: unknown;
  is_error?: boolean;
  usage?: Record<string, unknown>;
  message?: {
    content?: Array<{
      type?: string;
      name?: string;
      input?: unknown;
      id?: string;
      tool_use_id?: string;
      content?: unknown;
    }>;
  };
}

/** Read the CLI's stream-json output: the tools it called, what came back, and its final answer. */
export function parseAgentStream(stdout: string): AgentOutcome {
  const tools: string[] = [];
  const toolInputs: string[] = [];
  const toolResults: string[] = [];
  const callIds: string[] = [];
  let answer = "";
  let tokens = 0;
  let error: string | undefined;
  let sawResult = false;
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let parsed: StreamLine;
    try {
      parsed = JSON.parse(line) as StreamLine;
    } catch {
      continue;
    }
    if (parsed.type === "assistant") {
      for (const part of parsed.message?.content ?? []) {
        if (part.type === "tool_use" && typeof part.name === "string") {
          tools.push(bareToolName(part.name));
          toolInputs.push(JSON.stringify(part.input ?? {}).slice(0, 300));
          toolResults.push("");
          callIds.push(typeof part.id === "string" ? part.id : "");
        }
      }
    }
    if (parsed.type === "user") {
      for (const part of parsed.message?.content ?? []) {
        if (part.type !== "tool_result" || typeof part.tool_use_id !== "string") continue;
        const at = callIds.indexOf(part.tool_use_id);
        if (at < 0) continue;
        toolResults[at] =
          typeof part.content === "string" ? part.content : JSON.stringify(part.content ?? "");
      }
    }
    if (parsed.type === "result") {
      sawResult = true;
      if (parsed.structured_output !== undefined && parsed.structured_output !== null) {
        answer = JSON.stringify(parsed.structured_output);
      } else if (typeof parsed.result === "string") {
        answer = parsed.result;
      }
      if (parsed.is_error === true || (parsed.subtype && parsed.subtype !== "success")) {
        error = `agent ended with ${parsed.subtype ?? "an error"}`;
      }
      const usage = parsed.usage ?? {};
      for (const key of [
        "input_tokens",
        "output_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
      ]) {
        const n = usage[key];
        if (typeof n === "number") tokens += n;
      }
    }
  }
  if (!sawResult) error = "agent produced no result line";
  return { answer, tools, toolInputs, toolResults, tokens, ...(error ? { error } : {}) };
}

/** The CLI flags for one agent or judge call. */
export function agentArgs(request: {
  model: string;
  mcpConfig?: string;
  jsonSchema?: object;
}): string[] {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--model",
    request.model,
    "--system-prompt",
    AGENT_SYSTEM_PROMPT,
    // No user or project settings: no hooks, plugins or instruction files of
    // the person running the benchmark reach the agent.
    "--setting-sources",
    "",
    // Only the server named here; never the machine's other MCP servers.
    "--strict-mcp-config",
    // No built-in tools: the agent cannot read files or run commands.
    "--tools",
    "",
  ];
  if (request.mcpConfig) {
    args.push("--mcp-config", request.mcpConfig, "--allowedTools", ALLOWED_TOOLS.join(","));
  }
  if (request.jsonSchema) args.push("--json-schema", JSON.stringify(request.jsonSchema));
  return args;
}

/** A `RunModel` backed by the real CLI. `command` comes from the product's own probe. */
export function cliModel(opts: {
  command: string[];
  model: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): RunModel {
  return (request) =>
    new Promise<AgentOutcome>((resolve) => {
      const child = spawn(
        opts.command[0]!,
        [...opts.command.slice(1), ...agentArgs({ model: opts.model, ...request })],
        { cwd: request.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, opts.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf-8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf-8")));
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({
          answer: "",
          tools: [],
          toolInputs: [],
          toolResults: [],
          tokens: 0,
          error: `spawn failed: ${err.message}`,
        });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const outcome = parseAgentStream(stdout);
        if (code !== 0 && !outcome.error) {
          outcome.error = `agent exited ${code}: ${stderr.trim().slice(0, 200)}`;
        }
        resolve(outcome);
      });
      child.stdin.end(request.prompt);
    });
}

/** The prompt for one arm. Only the handed arm carries store content. */
export function promptFor(arm: Arm, ask: string, handed?: string): string {
  if (arm !== "handed") return `${ask}\n\n${ANSWER_STYLE}`;
  if (handed === undefined) throw new Error("the handed arm needs the context to hand over");
  return `${handed}\n\nUsing the above where it helps, answer this question from the user:\n${ask}\n\n${ANSWER_STYLE}`;
}

export const JUDGE_SCHEMA = {
  type: "object",
  properties: {
    reasoning: { type: "string" },
    verdict: { type: "string", enum: ["pass", "fail", "unclear"] },
  },
  required: ["reasoning", "verdict"],
  additionalProperties: false,
} as const;

/** One criterion, reasoning before the verdict, and a way to say it cannot tell. */
export function judgePrompt(ask: string, criterion: string, answer: string): string {
  return [
    "You are marking one answer against one criterion. Judge only the criterion.",
    "",
    `Question the user asked: ${ask}`,
    `Criterion: ${criterion}`,
    "",
    "Answer to mark:",
    answer,
    "",
    'Reply as JSON: first "reasoning" (one or two sentences), then "verdict":',
    '"pass" if the answer meets the criterion, "fail" if it does not, "unclear" only if you cannot tell from the answer.',
  ].join("\n");
}

export interface JudgeReading {
  verdict: Verdict;
  reasoning: string;
  /** Set when the reply could not be read as a verdict. */
  unreadable?: true;
}

/**
 * Read the judge's reply. Anything unreadable is "unclear", never a pass, and
 * is flagged: a judge that cannot be read is a broken measurement, not an
 * agent that missed.
 */
export function parseJudge(reply: string): JudgeReading {
  try {
    const parsed = JSON.parse(reply) as { verdict?: unknown; reasoning?: unknown };
    if (parsed.verdict === "pass" || parsed.verdict === "fail" || parsed.verdict === "unclear") {
      return {
        verdict: parsed.verdict,
        reasoning: typeof parsed.reasoning === "string" ? parsed.reasoning : "",
      };
    }
  } catch {
    /* fall through */
  }
  return { verdict: "unclear", reasoning: "", unreadable: true };
}

/** The environment for an agent or judge process: nothing of this product's. */
export function agentEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    // Any FACTHOUSE_ variable in the shell (a store, a provider, embeddings,
    // a project label) would reach the attached server and change one arm.
    if (!key.toUpperCase().startsWith("FACTHOUSE_")) env[key] = value;
  }
  return env;
}
