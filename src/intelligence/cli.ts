/**
 * CLI-subprocess intelligence provider.
 *
 * Spawns `claude -p --output-format stream-json --json-schema ...` for each
 * semantic stage of consolidation. Uses the user's existing Claude subscription via
 * OAuth, so no API key is needed — the subprocess inherits the parent's
 * environment and claude's keychain/file-based credentials resolve naturally.
 *
 * Four stages per consolidation (~4 subprocess calls total):
 *   1. Extract-classify-resolve — facts + entities + domain + signals
 *   2. Reconcile — add / noop / enrich against existing domain facts
 *   3. Supersede — detect semantic contradictions against existing active facts
 *   4. Summarise — narrative paragraph + open threads
 *
 * extractEntities and classifyFacts are 0-cost — they reuse stage 1 output
 * stored on session_facts (consolidate() orchestrates this). Heuristic
 * fallback only when the whole subprocess mechanism fails (CLI missing,
 * spawn error, consistent schema validation failure).
 *
 * Recursion prevention (three layers):
 *   1. --setting-sources user     → skip project-level hook settings
 *   2. cwd outside project        → don't auto-discover project settings
 *   3. FACTHOUSE_SUBPROCESS=1 env → our own hook CLI early-exits if set
 *
 * Probes verified the first two layers independently prevent recursion
 * (baseline logged 2 events, each guard alone logged 0). The env var is
 * belt-and-braces insurance for edge cases.
 */

import { PROVIDER_SUPERSESSION_BASES } from "../types/data.js";
import { spawn, spawnSync } from "node:child_process";
import { subprocessGuardEnv } from "../identity.js";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  IntelligenceProvider,
  ExtractedFact,
  Referent,
  SupersessionCandidate,
} from "./types.js";
import { ENTITY_REQUIRED_KEYS, entityListsById, entityRowIds, usableEntities } from "./entity-shape.js";
import {
  SUPERSESSION_BATCH_INSTRUCTION,
  SUPERSESSION_CONTEXT_INSTRUCTION,
  buildSupersessionCandidate,
  noteSupersessionAnswer,
  supersessionBatchPayload,
  supersessionCandidates,
  supersessionPayload,
} from "./supersession.js";
import {
  RunMeter,
  requireRunMeter,
  canonicalStage,
  noteRulesFallback,
  parseEnvelopeUsage,
} from "./usage.js";
import { createHeuristicProvider } from "./heuristic.js";
import { ConsolidateAbortError } from "./abort.js";
import { domainRoutingInstruction } from "../schemas/domains.js";
import {
  REPLY_SENTENCE,
  classificationsById,
  knownDomainNames,
  reconcileDecisionOf,
  supersessionVerdict,
  usableSummary,
} from "./stage-shapes.js";
import {
  CLI_DEFAULT_MODEL,
  CLI_DEFAULT_TIMEOUT_MS,
  CLI_EXTRACT_CONCURRENCY,
  cliEffortForStage,
  type CliEffort,
  type DomainDef,
} from "../types/config.js";
import {
  EXTRACT_CONTEXT_CONTRACT,
  EXTRACT_DURABLE_JOB,
  SUBJECT_MARKING_CONTRACT,
  entityTypeInstruction,
  extractEventPayload,
  extractTodayUtcDate,
  parseExtractedIso,
} from "./extract-prompt.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface CliProviderOpts {
  /** Command + args to invoke the CLI. Default: `['claude']` (resolved via PATH). */
  command?: string[];
  /** Model alias (passed via --model). Default: CLI_DEFAULT_MODEL. */
  model?: string;
  /** Idle silence on the subprocess pipes before kill. Default: CLI_DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Cwd for subprocess. Default: OS tempdir (out of project scope). */
  cwd?: string;
  /** Max existing entities per type to pass to stage 1 as resolution candidates. */
  maxCandidates?: number;
  /** Enable debug logging to stderr. */
  debug?: boolean;
  /** User stop. Not retried, not heuristic. */
  abort?: AbortSignal;
}

// ---------------------------------------------------------------------------
// Tracked children for cleanup on parent death
// ---------------------------------------------------------------------------

const activeChildren = new Set<import("node:child_process").ChildProcess>();

function trackChild(child: import("node:child_process").ChildProcess): void {
  activeChildren.add(child);
  child.once("exit", () => activeChildren.delete(child));
}

// Register once at module load to reap children on process exit.
// Avoids orphaned claude subprocesses if the MCP server crashes.
if (typeof process !== "undefined") {
  const reap = () => {
    for (const child of activeChildren) {
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
  };
  process.once("exit", reap);
  process.once("SIGINT", reap);
  process.once("SIGTERM", reap);
}

/** Kill in-flight `claude -p` children. Historic Ctrl+C must not rely on process.once. */
export function reapCliChildren(): void {
  for (const child of activeChildren) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Subprocess invocation
// ---------------------------------------------------------------------------

/**
 * What an attempt's stdout says about billing, read on every outcome
 * (success, is-error, no structured output, non-zero exit, timeout, abort).
 */
export interface AttemptReach {
  /**
   * stdout carried a line (the stream-json `system` init line, or any later
   * one): the process started a session, so the attempt is a billed call. A
   * spawn error or a wrapper that cannot load prints nothing there.
   */
  started: boolean;
  /** Tokens from the last `type:"result"` line's `usage`; empty when it has none. */
  tokens: { input_tokens?: number; output_tokens?: number };
  /** `claude_code_version` from the `system` / `init` line, when the client sent one. */
  version?: string;
}

/** Read an attempt's stdout for `AttemptReach`. One definition: every outcome goes through here. */
export function readAttemptReach(stdout: string): AttemptReach {
  let started = false;
  let lastResult: Record<string, unknown> | undefined;
  let version: string | undefined;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    started = true;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) continue;
    const rec = obj as Record<string, unknown>;
    if (rec.type === "result") lastResult = rec;
    if (rec.type === "system" && rec.subtype === "init" && typeof rec.claude_code_version === "string") {
      version = rec.claude_code_version;
    }
  }
  return { started, tokens: parseEnvelopeUsage(lastResult), ...(version ? { version } : {}) };
}

interface SubprocessResult {
  /** Parsed result envelope from stream-json (or a single JSON object in tests). */
  envelope: Record<string, unknown>;
  /** The schema-validated structured output, or null if unavailable. */
  structured: unknown;
  elapsedMs: number;
  reach?: AttemptReach;
}

interface SubprocessFailure {
  error: "timeout" | "spawn-error" | "non-zero-exit" | "parse-error" | "no-structured-output" | "is-error" | "aborted";
  detail?: string;
  exitCode?: number | null;
  stderr?: string;
  elapsedMs?: number;
  /** Which watchdog fired. Only set when `error` is `timeout`. */
  watchdog?: "idle" | "hard";
  /** Non-zero exit because this `claude` does not know `--effort` (full stderr, not the slice). */
  effortRejected?: boolean;
  /** Non-zero exit because this `claude` does not know a `CLI_STAGE_TRIM_ARGS` flag. */
  trimRejected?: boolean;
  reach?: AttemptReach;
}

/** Commander's rejection of a flag it does not know. */
const EFFORT_REJECTED = /unknown option ['"]?--effort\b/i;
/** The same rejection of either trim flag. */
const TRIM_REJECTED = /unknown option ['"]?--(?:tools|strict-mcp-config)\b/i;

/**
 * The `claude` binary reads this variable and it beats `--effort`. Forwarded
 * through the guard env, a user's export would still set every background
 * call's effort, so it is removed whenever the flag is passed.
 */
export const CLAUDE_EFFORT_ENV = "CLAUDE_CODE_EFFORT_LEVEL";

/** Transient extract failures that are retried once. Not spawn/parse/is-error. */
export const CLI_EXTRACT_RETRY_KINDS = ["timeout", "non-zero-exit"] as const;
export const CLI_EXTRACT_RETRIES = 1; // exactly one retry; two attempts total
export const CLI_FAILURE_SLICE = 300; // same cap as invokeClaude's stderr slice
/** Max wait after SIGKILL before the timeout result is returned. Join, not backoff. */
export const CLI_TIMEOUT_JOIN_MS = 2_000;
/** Absolute ceiling per stage, even if the stream keeps ticking. Idle is `timeoutMs`. */
export const CLI_HARD_TIMEOUT_MS = 15 * 60 * 1000;
/**
 * New facts judged per replaced-fact call. Every `claude -p` call pays a
 * fixed cost before it reads a byte of ours (the client's own system prompt,
 * about 3.5k input tokens with `CLI_STAGE_TRIM_ARGS`, about 33k without, and
 * a process start), so one call per new fact
 * spends most of a large import on overhead. Several per call amortise it;
 * a handful keeps each judgment a small part of the prompt.
 */
export const CLI_SUPERSEDE_BATCH = 6;

/** The replaced-fact job, shared by the single and the batched call. */
const SUPERSEDE_INSTRUCTION =
  "You detect whether a new fact supersedes (invalidates and replaces) an existing one. " +
  "Supersession applies for negations, updates, or replacements — e.g. " +
  "'I moved to Porto' supersedes 'I live in Lisbon'; " +
  "'I no longer drink coffee' supersedes 'I prefer coffee'. " +
  "Paraphrase or additional detail is NOT supersession. " +
  `${REPLY_SENTENCE.supersede} — ` +
  "omit entries where no supersession applies. " +
  SUPERSESSION_CONTEXT_INSTRUCTION;

/**
 * Parse `claude -p --output-format stream-json` (NDJSON) or a single JSON
 * envelope (`--output-format json`, tests). Prefer the last `type: result`
 * line; otherwise the last object with `structured_output`.
 */
export function parseClaudeCliStdout(stdout: string): Record<string, unknown> {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  let lastResult: Record<string, unknown> | undefined;
  let lastStructured: Record<string, unknown> | undefined;
  for (const line of lines) {
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) continue;
    const rec = obj as Record<string, unknown>;
    if (rec.type === "result") lastResult = rec;
    if (rec.structured_output !== undefined && rec.structured_output !== null) {
      lastStructured = rec;
    }
  }
  if (lastResult) return lastResult;
  if (lastStructured) return lastStructured;
  const whole = JSON.parse(stdout) as unknown;
  if (whole === null || typeof whole !== "object" || Array.isArray(whole)) {
    throw new SyntaxError("claude stdout is not a JSON object");
  }
  return whole as Record<string, unknown>;
}

function formatStageFailure(
  stageName: string,
  result: SubprocessFailure,
  phase: "first" | "retry",
  extra?: { retrying?: boolean; timeoutMs?: number },
): string {
  const bits: string[] = [
    "[facthouse cli-provider]",
    phase === "retry"
      ? `${stageName} retry failed (${result.error})`
      : `${stageName} failed (${result.error})`,
  ];
  if (result.error === "non-zero-exit") {
    bits.push(`exit=${result.exitCode == null ? "null" : String(result.exitCode)}`);
    bits.push(`stderr=${JSON.stringify((result.stderr ?? "").slice(0, CLI_FAILURE_SLICE))}`);
  } else if (result.error === "timeout") {
    if (result.watchdog === "hard") {
      bits.push(`hard=${CLI_HARD_TIMEOUT_MS}ms`);
    } else if (extra?.timeoutMs != null) {
      bits.push(`idle=${extra.timeoutMs}ms`);
    }
    if (typeof result.elapsedMs === "number") {
      bits.push(`elapsed=${result.elapsedMs}ms`);
    }
    if (result.stderr) bits.push(`stderr=${JSON.stringify(result.stderr.slice(0, CLI_FAILURE_SLICE))}`);
  } else if (result.detail) {
    bits.push(`detail=${JSON.stringify(result.detail.slice(0, CLI_FAILURE_SLICE))}`);
  }
  if (extra?.retrying) bits.push("— retrying once");
  return bits.join(" ");
}

/**
 * A `claude` that predates `--effort` rejects it before any model call
 * (Commander: `error: unknown option '--effort'`, exit 1).
 */
export function isEffortFlagRejected(result: SubprocessResult | SubprocessFailure): boolean {
  return "error" in result && result.error === "non-zero-exit" && result.effortRejected === true;
}

/**
 * Every stage call runs with no built-in tools and no MCP servers of the
 * user's: a stage only reads its prompt and answers to its JSON schema, and
 * the client's own prompt otherwise carries every tool's definition (and the
 * user's MCP servers, which `--setting-sources user` loads) into every call.
 * Measured on claude 2.1.358 with synthetic prompts: reconcile 35.9k → 6.6k
 * input tokens, supersede 37.1k → 7.7k, extract 35.7k → 6.3k, replies and
 * decisions unchanged. The two go together: `--tools ""` alone raised a
 * reconcile call to 64.2k.
 */
export const CLI_STAGE_TRIM_ARGS: readonly string[] = ["--tools", "", "--strict-mcp-config"];

/**
 * The first Claude Code release the trim is used with. Its changelog fixed
 * "made-up tool calls and test results when all tools are turned off with
 * `--tools \"\"`"; earlier releases run untrimmed (known from the version the
 * client reports on its first call's init line; unknown keeps the trim).
 */
export const CLI_TRIM_MIN_VERSION = "2.1.353";

/** True when `version` (x.y.z) is older than `CLI_TRIM_MIN_VERSION`; false when it cannot be read. */
export function claudeBelowTrimVersion(version: string | undefined): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim())?.slice(1, 4).map(Number);
  const got = version ? parse(version) : undefined;
  const min = parse(CLI_TRIM_MIN_VERSION)!;
  if (!got) return false;
  for (let i = 0; i < 3; i++) if (got[i] !== min[i]) return got[i]! < min[i]!;
  return false;
}

/** Child env for one stage call. With a pinned effort, the user's override variable goes. */
function stageEnv(effort: CliEffort | undefined): NodeJS.ProcessEnv {
  const env = subprocessGuardEnv();
  if (effort) delete env[CLAUDE_EFFORT_ENV];
  return env;
}

async function invokeClaude(
  prompt: string,
  schema: unknown,
  command: string[],
  opts: Required<Omit<CliProviderOpts, "abort">> & { abort?: AbortSignal },
  effort?: CliEffort,
  trim = true,
): Promise<SubprocessResult | SubprocessFailure> {
  const cmd = command[0];
  // Prompt goes on stdin, not argv. Windows CreateProcess caps the command
  // line at 32,767 characters; a stage-1 extract (schema + events + evidence)
  // exceeds that routinely, spawn fails with ENAMETOOLONG, and extract
  // degrades for every run. `claude -p` with no positional prompt reads stdin
  // (`echo "…" | claude -p`). The JSON schema stays on argv — it is small.
  const args = [
    ...command.slice(1),
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    // Documented trio with -p. Does not flush a block-buffered pipe.
    "--include-partial-messages",
    "--json-schema",
    JSON.stringify(schema),
    "--setting-sources",
    "user",
    "--no-session-persistence",
    ...(trim ? CLI_STAGE_TRIM_ARGS : []),
    "--model",
    opts.model,
    // Pinned per step (`cliEffortForStage`). Without it `--setting-sources
    // user` hands every background call the user's interactive effortLevel.
    ...(effort ? ["--effort", effort] : []),
  ];

  return new Promise((resolve) => {
    let resolved = false;
    const started = Date.now();
    let child: import("node:child_process").ChildProcess | undefined;
    let stdout = "";
    let stderr = "";
    let aborted = false;
    let abortJoin: ReturnType<typeof setTimeout> | undefined;
    // Abort, like a timeout, settles only once the child has closed (bounded
    // by the join): a result line already in the pipe is read first, so its
    // usage is recorded rather than lost.
    const onAbort = () => {
      if (resolved || aborted) return;
      aborted = true;
      try {
        child?.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      abortJoin = setTimeout(() => {
        clearWatchdogs();
        finish({ error: "aborted" });
      }, CLI_TIMEOUT_JOIN_MS);
    };
    const finish = (value: SubprocessResult | SubprocessFailure) => {
      if (resolved) return;
      resolved = true;
      if (abortJoin) clearTimeout(abortJoin);
      opts.abort?.removeEventListener("abort", onAbort);
      if (typeof value.elapsedMs !== "number") {
        (value as SubprocessFailure).elapsedMs = Date.now() - started;
      }
      value.reach = readAttemptReach(stdout);
      resolve(value);
    };

    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: false,
        env: stageEnv(effort),
      });
    } catch (err) {
      return finish({ error: "spawn-error", detail: (err as Error).message });
    }
    trackChild(child);
    if (opts.abort?.aborted) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      return finish({ error: "aborted" });
    }
    opts.abort?.addEventListener("abort", onAbort, { once: true });

    let timedOut = false;
    let timeoutWatchdog: "idle" | "hard" | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let joinTimer: ReturnType<typeof setTimeout> | undefined;
    const clearWatchdogs = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (joinTimer) clearTimeout(joinTimer);
    };
    const fireTimeout = (watchdog: "idle" | "hard") => {
      // Kill immediately and wait for close (or the join cap) before
      // resolving. SIGTERM-and-return used to let the retry spawn overlap
      // a live child. Idle and hard share this path; the second must not
      // arm another join.
      if (timedOut || resolved || aborted) return;
      timedOut = true;
      timeoutWatchdog = watchdog;
      if (idleTimer) clearTimeout(idleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      try {
        child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
      joinTimer = setTimeout(() => {
        finish({
          error: "timeout",
          stderr: stderr.slice(0, CLI_FAILURE_SLICE),
          watchdog: timeoutWatchdog,
        });
      }, CLI_TIMEOUT_JOIN_MS);
    };
    const armIdle = () => {
      if (resolved || timedOut) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fireTimeout("idle"), opts.timeoutMs);
    };
    armIdle();
    const hardTimer = setTimeout(
      () => fireTimeout("hard"),
      Math.max(CLI_HARD_TIMEOUT_MS, opts.timeoutMs),
    );

    // Spawn and stdin-end are not silence. Windows CreateProcess plus a
    // large extract prompt used to count against the idle window, so the
    // first chunk died before the first stream-json line.
    child.on("spawn", armIdle);
    child.stdout?.on("data", (d) => {
      stdout += d.toString();
      armIdle();
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
      armIdle();
    });
    child.stdin?.on("error", () => {
      // EPIPE if the child exits before consuming the prompt; close/error
      // handlers below settle the result.
    });
    child.on("error", (err) => {
      clearWatchdogs();
      if (aborted) return finish({ error: "aborted" });
      if (timedOut) {
        return finish({
          error: "timeout",
          stderr: stderr.slice(0, CLI_FAILURE_SLICE),
          watchdog: timeoutWatchdog,
        });
      }
      finish({ error: "spawn-error", detail: err.message });
    });
    child.on("close", (code) => {
      clearWatchdogs();
      if (aborted) return finish({ error: "aborted" });
      if (timedOut) {
        return finish({
          error: "timeout",
          stderr: stderr.slice(0, CLI_FAILURE_SLICE),
          watchdog: timeoutWatchdog,
        });
      }
      if (code !== 0) {
        return finish({
          error: "non-zero-exit",
          exitCode: code,
          stderr: stderr.slice(0, CLI_FAILURE_SLICE),
          ...(effort && EFFORT_REJECTED.test(stderr) ? { effortRejected: true } : {}),
          ...(trim && TRIM_REJECTED.test(stderr) ? { trimRejected: true } : {}),
        });
      }
      let envelope: Record<string, unknown>;
      try {
        envelope = parseClaudeCliStdout(stdout);
      } catch (err) {
        return finish({ error: "parse-error", detail: (err as Error).message });
      }
      if (envelope.is_error === true) {
        return finish({
          error: "is-error",
          detail: String(envelope.result ?? ""),
        });
      }
      const structured = envelope.structured_output;
      if (structured === undefined || structured === null) {
        return finish({
          error: "no-structured-output",
          detail: String(envelope.result ?? "").slice(0, CLI_FAILURE_SLICE),
        });
      }
      finish({
        envelope,
        structured,
        elapsedMs: Date.now() - started,
      });
    });

    try {
      child.stdin?.end(prompt, "utf8", armIdle);
    } catch {
      // Child already closed stdin; close/error handlers settle the result.
    }
  });
}

// ---------------------------------------------------------------------------
// CLI path resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the claude CLI invocation. Returns a spawn-friendly argv prefix.
 *
 * Strategy (first match wins):
 *   1. Explicit opts.command
 *   2. CLAUDE_CLI_PATH env var — either a direct binary or a .cjs path
 *   3. Global npm install's cli-wrapper.cjs invoked via `node` — works
 *      universally including Windows where `.cmd` shims can't be spawned
 *      directly due to Node's CVE-2024-27980 mitigation
 *   4. Plain `claude` in PATH — works on Unix systems with functioning shims
 *
 * Result is cached; caller invokes resolve() once at provider construction.
 */
function resolveCommand(opts: CliProviderOpts): string[] {
  if (opts.command && opts.command.length > 0) return opts.command;
  if (process.env.CLAUDE_CLI_PATH) {
    const p = process.env.CLAUDE_CLI_PATH;
    return p.endsWith(".cjs") || p.endsWith(".js")
      ? [process.execPath, p]
      : [p];
  }

  // Probe for cli-wrapper.cjs via `npm root -g`. Works on every platform
  // because we spawn node directly — no .cmd/.exe/.sh shim resolution needed.
  const wrapperFromNpmRoot = findWrapperViaNpmRoot();
  if (wrapperFromNpmRoot) return [process.execPath, wrapperFromNpmRoot];

  // Fallback: resolve `claude` via where/which and derive wrapper path from
  // the npm bin directory (its parent contains node_modules/@anthropic-ai/).
  const wrapperFromShim = findWrapperViaShimPath();
  if (wrapperFromShim) return [process.execPath, wrapperFromShim];

  // Last resort — plain `claude` command. Works on Unix systems with a
  // functioning symlink shim; on Windows Node ≥22 with a .cmd shim this will
  // EINVAL and we'll fall through to heuristic.
  return ["claude"];
}

function findWrapperViaNpmRoot(): string | null {
  try {
    // One command string rather than (command, args) — with `shell: true` an
    // args array triggers Node's DEP0190 deprecation warning, which lands in
    // the user's terminal during `facthouse init`. The shell is needed on
    // Windows, where `npm` is a `.cmd` shim that cannot be spawned directly.
    const r = spawnSync("npm root -g", {
      encoding: "utf-8",
      shell: true,
    });
    if (r.status !== 0 || !r.stdout) return null;
    const candidate = path.join(
      r.stdout.trim(),
      "@anthropic-ai",
      "claude-code",
      "cli-wrapper.cjs",
    );
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function findWrapperViaShimPath(): string | null {
  try {
    const r = spawnSync(
      process.platform === "win32" ? "where" : "which",
      ["claude"],
      { encoding: "utf-8" },
    );
    if (r.status !== 0 || !r.stdout) return null;
    const shimPath = r.stdout.split("\n")[0].trim();
    if (!shimPath) return null;
    const binDir = path.dirname(shimPath);
    const candidate = path.join(
      binDir,
      "node_modules",
      "@anthropic-ai",
      "claude-code",
      "cli-wrapper.cjs",
    );
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Availability probe
// ---------------------------------------------------------------------------

/** How the runner reports back. Only the exit status matters. */
export interface ProbeRun {
  status: number | null;
}

export interface CliProbeResult {
  /** The argv prefix the provider would spawn. */
  command: string[];
  /** The command answered `--version`, so the provider will really work. */
  available: boolean;
}

/**
 * Ask whether the CLI provider can actually run, rather than whether a path
 * could be constructed for it.
 *
 * `resolveCommand` always returns *something* — its last resort is a bare
 * `claude`, on the chance a working shim is on PATH. So a resolved command is
 * not evidence of an installed CLI, and the difference is invisible until
 * consolidation silently degrades: every stage falls back to the heuristic
 * provider, which extracts no entities and does no routing. The store fills
 * with flat facts and nothing says why.
 *
 * Spawning `--version` is the only answer that settles it. It costs one fast
 * subprocess, needs no model call, and catches the case a file-existence check
 * cannot — a Windows `.cmd` shim that is present but cannot be spawned
 * directly (Node's CVE-2024-27980 mitigation), which is exactly how this fails
 * on the platform most likely to hit it.
 *
 * @param opts provider options, as passed to `createCliProvider`
 * @param run  injection seam for tests; defaults to a real subprocess
 */
export function probeCliProvider(
  opts: CliProviderOpts = {},
  run: (cmd: string, args: string[]) => ProbeRun = defaultProbeRun,
): CliProbeResult {
  const command = resolveCommand(opts);
  const result = run(command[0], [...command.slice(1), "--version"]);
  return { command, available: result.status === 0 };
}

function defaultProbeRun(cmd: string, args: string[]): ProbeRun {
  try {
    const r = spawnSync(cmd, args, {
      encoding: "utf-8",
      timeout: 10_000,
      windowsHide: true,
      env: subprocessGuardEnv(),
    });
    return { status: r.status };
  } catch {
    // A spawn that throws (ENOENT, EINVAL) is the same answer as a non-zero
    // exit: this command cannot be run.
    return { status: null };
  }
}

// ---------------------------------------------------------------------------
// Stage schemas (JSON Schema draft-07)
// ---------------------------------------------------------------------------

const STAGE_1_SCHEMA = {
  type: "object",
  properties: {
    facts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          content: { type: "string" },
          domain: { type: "string" },
          subdomain: { type: ["string", "null"] },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          importance: { type: "number", minimum: 0, maximum: 1 },
          capture_context: { type: ["string", "null"] },
          valid_from: { type: ["string", "null"] },
          valid_until: { type: ["string", "null"] },
          entities: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                type: { type: "string" },
                relationship: {
                  type: "string",
                  description:
                    "How this fact relates to this thing. Use exactly " +
                    "'subject_of' for the ONE thing the fact is about; describe " +
                    "the connection in your own words for everything else it " +
                    "merely mentions.",
                },
                existing_id: { type: ["string", "null"] },
              },
              required: [...ENTITY_REQUIRED_KEYS],
            },
          },
        },
        required: ["content", "domain", "entities"],
      },
    },
    session_now: { type: ["string", "null"] },
    referents: {
      type: "array",
      items: {
        type: "object",
        properties: {
          phrase: { type: "string" },
          binding: { type: "string" },
        },
        required: ["phrase", "binding"],
      },
    },
    topic_shifted: { type: "boolean" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
  },
  required: ["facts"],
};

const STAGE_CLASSIFY_SCHEMA = {
  type: "object",
  properties: {
    classifications: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          domain: { type: "string" },
          subdomain: { type: ["string", "null"] },
        },
        required: ["id", "domain"],
      },
    },
  },
  required: ["classifications"],
};

const STAGE_ENTITIES_SCHEMA = {
  type: "object",
  properties: {
    facts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          entities: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                type: { type: "string" },
                relationship: {
                  type: "string",
                  description:
                    "How this fact relates to this thing. Use exactly " +
                    "'subject_of' for the ONE thing the fact is about; describe " +
                    "the connection in your own words for everything else it " +
                    "merely mentions.",
                },
              },
              required: [...ENTITY_REQUIRED_KEYS],
            },
          },
        },
        required: ["id", "entities"],
      },
    },
  },
  required: ["facts"],
};

const STAGE_2_SCHEMA = {
  type: "object",
  properties: {
    decisions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          decision: { type: "string", enum: ["add", "noop", "enrich"] },
          existingFactId: { type: ["string", "null"] },
        },
        required: ["id", "decision"],
      },
    },
  },
  required: ["decisions"],
};

const STAGE_3_SCHEMA = {
  type: "object",
  properties: {
    supersessions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          new_id: { type: "string" },
          existing_id: { type: "string" },
          reason: { type: "string" },
          basis: { type: "string", enum: [...PROVIDER_SUPERSESSION_BASES] },
        },
        required: ["new_id", "existing_id", "reason", "basis"],
      },
    },
  },
  required: ["supersessions"],
};

const STAGE_4_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    openThreads: { type: "array", items: { type: "string" } },
  },
  required: ["summary", "openThreads"],
};

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export function createCliProvider(
  userOpts: CliProviderOpts = {},
  fallback: IntelligenceProvider = createHeuristicProvider(),
  /**
   * The store's configured vocabulary, named in the routing prompt so the model
   * reuses "medical" rather than coining "health". Empty means the model is
   * choosing this store's vocabulary from scratch, which is a legitimate state:
   * the engine ships none.
   */
  vocabulary: DomainDef[] = [],
): IntelligenceProvider {
  const opts: Required<Omit<CliProviderOpts, "abort">> & { abort?: AbortSignal } = {
    // Resolved lazily below — kept here only to satisfy the Required shape.
    command: [],
    model: userOpts.model ?? CLI_DEFAULT_MODEL,
    // Idle silence, not wall-clock. A live stream-json child can run for
    // minutes; CLI_HARD_TIMEOUT_MS is the ceiling. 45s with no spawn, no
    // stdin-end, and no pipe bytes still means hung.
    timeoutMs: userOpts.timeoutMs ?? CLI_DEFAULT_TIMEOUT_MS,
    cwd: userOpts.cwd ?? tmpdir(),
    maxCandidates: userOpts.maxCandidates ?? 50,
    debug: userOpts.debug ?? false,
    abort: userOpts.abort,
  };
  // The names this store already routes to (stage-shapes.ts `usableDomain`).
  const known = knownDomainNames(vocabulary);

  // Resolve the claude invocation lazily and cache it. Deferring resolution
  // until the first stage call keeps provider construction cheap and
  // side-effect-free: an idle server that never consolidates never shells out
  // to `npm root -g` for wrapper discovery (which on Windows also emits a
  // shell-spawn deprecation warning). Matters because `cli` is the default
  // provider — every boot constructs it, but most boots never invoke it.
  let resolvedCommand: string[] | null =
    userOpts.command && userOpts.command.length > 0 ? userOpts.command : null;
  const getCommand = (): string[] => {
    if (!resolvedCommand) resolvedCommand = resolveCommand(userOpts);
    return resolvedCommand;
  };

  const log = (...args: unknown[]) => {
    if (opts.debug) console.error("[facthouse cli-provider]", ...args);
  };

  function recordAttempt(
    meter: RunMeter,
    stageName: string,
    result: SubprocessResult | SubprocessFailure,
    effort: CliEffort | undefined,
  ): void {
    // A process that never started a session (spawn error, a wrapper that
    // cannot load) reached no model: not a billed call.
    const reach = result.reach;
    if (!reach?.started) return;
    const tokens = reach.tokens;
    const counted = tokens.input_tokens != null || tokens.output_tokens != null;
    meter.record(stageName, {
      ...tokens,
      // No result line, an unparsable one, or one without usage: billed, uncounted.
      ...(counted ? {} : { uncounted: true }),
      elapsed_ms: result.elapsedMs ?? 0,
      provider: "cli",
      model: opts.model,
      ...(effort ? { effort } : {}),
    });
  }

  // Per provider, not per module: the router builds one CLI provider per model.
  let effortUnsupported = false;
  let trimUnsupported = false;

  /**
   * One stage call at that stage's pinned effort, trimmed (`CLI_STAGE_TRIM_ARGS`).
   * An old `claude` that rejects `--effort` or a trim flag is retried at once
   * without that flag (each said once per provider); a rejected spawn made no
   * model call, so it is not recorded and does not spend the stage's
   * transient retry. A client that reports a version older than
   * `CLI_TRIM_MIN_VERSION` runs untrimmed from its next call.
   */
  async function attemptStage(
    stageName: string,
    prompt: string,
    schema: unknown,
    callOpts: Parameters<typeof invokeClaude>[3],
  ): Promise<SubprocessResult | SubprocessFailure> {
    // The run that owns this call, taken before anything is spent: no run, no call.
    const meter = requireRunMeter();
    // At most three spawns: each rejection turns one flag off for good.
    for (;;) {
      const effort = effortUnsupported ? undefined : cliEffortForStage(canonicalStage(stageName));
      const trim = !trimUnsupported;
      const result = await invokeClaude(prompt, schema, getCommand(), callOpts, effort, trim);
      const rejectedTrim = trim && "error" in result && result.error === "non-zero-exit" && result.trimRejected === true;
      const rejectedEffort = effort !== undefined && isEffortFlagRejected(result);
      if (!rejectedTrim && !rejectedEffort) {
        recordAttempt(meter, stageName, result, effort);
        if (trim && !trimUnsupported && claudeBelowTrimVersion(result.reach?.version)) {
          trimUnsupported = true;
          console.error(
            `[facthouse cli-provider] this claude (${result.reach?.version}) is older than ` +
              `${CLI_TRIM_MIN_VERSION}; later calls run with its own tools and your MCP servers loaded. ` +
              `Update Claude Code to trim them.`,
          );
        }
        return result;
      }
      // Log on the transition only: calls already in flight when the first
      // rejection lands are rejected too, and must not repeat the line.
      if (rejectedTrim && !trimUnsupported) {
        trimUnsupported = true;
        console.error(
          "[facthouse cli-provider] this claude does not accept --tools or --strict-mcp-config; " +
            "running with its own tools and your MCP servers loaded. Update Claude Code to trim them.",
        );
      }
      if (rejectedEffort && !effortUnsupported) {
        effortUnsupported = true;
        console.error(
          "[facthouse cli-provider] this claude does not accept --effort; " +
            "running at its own effort level. Update Claude Code to pin it.",
        );
      }
    }
  }

  /**
   * Standardised stage runner. Returns null on failure so callers can fall back.
   * `failed`, when given, receives this call's failure kind. It is per call, not
   * a closure variable: extract calls run side by side, and a shared "last
   * error" could be overwritten by a sibling between the failure and the read.
   * `callAbort` is merged with the provider's own signal for this call only.
   */
  async function runStage<T>(
    stageName: string,
    systemPrompt: string,
    userPayload: unknown,
    schema: unknown,
    retryTransient = false,
    failed?: { kind: SubprocessFailure["error"] | null },
    callAbort?: AbortSignal,
  ): Promise<T | null> {
    // Claude's --json-schema flag expects a user prompt; we pass the system
    // prompt prepended to the user content, separated by a marker. We don't
    // use --system-prompt because the help docs note it interacts with
    // --exclude-dynamic-system-prompt-sections and other flags; this keeps
    // behaviour predictable.
    const prompt = `${systemPrompt}\n\nINPUT:\n${JSON.stringify(userPayload)}`;
    const signals = [opts.abort, callAbort].filter(
      (s): s is AbortSignal => s !== undefined,
    );
    const callOpts =
      callAbort === undefined || callAbort === opts.abort
        ? opts
        : { ...opts, abort: signals.length === 1 ? signals[0] : AbortSignal.any(signals) };
    const attempt = () => attemptStage(stageName, prompt, schema, callOpts);

    if (failed) failed.kind = null;
    if (callOpts.abort?.aborted) throw new ConsolidateAbortError();
    let result = await attempt();
    if ("error" in result) {
      if (failed) failed.kind = result.error;
      if (result.error === "aborted") throw new ConsolidateAbortError();
      const retryable =
        retryTransient &&
        (CLI_EXTRACT_RETRY_KINDS as readonly string[]).includes(result.error);
      console.error(formatStageFailure(stageName, result, "first", {
        retrying: retryable,
        timeoutMs: result.error === "timeout" ? opts.timeoutMs : undefined,
      }));
      if (retryable) {
        result = await attempt();
        if ("error" in result) {
          if (failed) failed.kind = result.error;
          console.error(formatStageFailure(stageName, result, "retry", {
            timeoutMs: result.error === "timeout" ? opts.timeoutMs : undefined,
          }));
          return null;
        }
        if (failed) failed.kind = null;
        log(`${stageName} retry ok in ${result.elapsedMs}ms`);
        return result.structured as T;
      }
      return null;
    }
    log(`${stageName} ok in ${result.elapsedMs}ms`);
    return result.structured as T;
  }

  const provider: IntelligenceProvider = {
    extractConcurrency: CLI_EXTRACT_CONCURRENCY,
    async extractFactsFromEvents(events, workingMemory, sessionSummary, longTermMemory, extras) {
      // Nothing to examine is not a failure — there is no watermark to hold back.
      if (events.length === 0) return { facts: [], degraded: false };
      if (extras?.abort?.aborted || opts.abort?.aborted) {
        return { facts: [], degraded: false, aborted: true };
      }
      const failed: { kind: SubprocessFailure["error"] | null } = { kind: null };
      const result = await runStage<{
        facts: Array<{
          content: string;
          domain: string;
          subdomain?: string | null;
          confidence?: number;
          importance?: number;
          capture_context?: string | null;
          valid_from?: string | null;
          valid_until?: string | null;
          entities: Array<{
            name: string;
            type: string;
            relationship: string;
            existing_id?: string | null;
          }>;
        }>;
        session_now?: string | null;
        referents?: Referent[];
        topic_shifted?: boolean;
        confidence?: number;
      }>(
        "stage-1-extract",
        EXTRACT_DURABLE_JOB +
          " " +
          `${domainRoutingInstruction(extras?.vocabulary ?? vocabulary)} ` +
          "optional subdomain, confidence 0-1, importance 0-1, and any named " +
          "things mentioned (people, organisations, places, projects, products, " +
          "systems, concepts — whatever the fact concerns), each with a short lowercase type. " +
          `${entityTypeInstruction(extras?.entityTypes ?? [])} ` +
          SUBJECT_MARKING_CONTRACT + " " +
          EXTRACT_CONTEXT_CONTRACT + " " +
          "If an entity matches one of the entities referenced in long_term_memory (by name or " +
          "clear reference), set existing_id to the matching id; otherwise omit existing_id " +
          "(= new entity). " +
          "Return strictly {facts: [...], session_now?, referents?, topic_shifted?, confidence?}.",
        {
          session_now: extras?.now ?? null,
          referents: extras?.referents ?? [],
          topic_segments: extras?.segments ?? [],
          session_summary: sessionSummary ?? null,
          long_term_memory: (longTermMemory ?? []).map((f) => ({
            id: f.id,
            content: f.content,
            domain: f.domain,
          })),
          extract_today: extractTodayUtcDate(),
          recent_events: workingMemory.map(extractEventPayload),
          reminder_events: (extras?.reminderEvents ?? []).map(extractEventPayload),
          candidate_events: events.map(extractEventPayload),
        },
        STAGE_1_SCHEMA,
        true,
        failed,
        extras?.abort,
      );

      if (!result || !Array.isArray(result.facts)) {
        // The subprocess failed, timed out, or returned something unusable.
        // Falling back keeps consolidation moving, but the caller must know the
        // configured extractor never ran: these events have NOT been examined,
        // and advancing past them would discard them permanently.
        const fell = await fallback.extractFactsFromEvents(
          events,
          workingMemory,
          sessionSummary,
          longTermMemory,
          extras,
        );
        return {
          facts: fell.facts,
          degraded: true,
          degradedKind:
            failed.kind === "timeout"
              ? "timeout"
              : failed.kind === "non-zero-exit"
                ? "overflow"
                : "other",
        };
      }

      const extracted: ExtractedFact[] = result.facts.map((f) => ({
        content: f.content,
        domain_hint: f.domain,
        subdomain_hint: f.subdomain ?? null,
        confidence_signal: typeof f.confidence === "number" ? f.confidence : null,
        importance_signal: typeof f.importance === "number" ? f.importance : null,
        capture_context: f.capture_context ?? null,
        valid_from: parseExtractedIso(f.valid_from),
        valid_until: parseExtractedIso(f.valid_until),
        // The host enforces the schema's keys; the shape rule still decides
        // what is usable (blank, NUL, over-long). Drops here are not counted.
        entities: usableEntities(f.entities).entities,
        source_quality: "cli",
      }));
      return {
        facts: extracted,
        degraded: false,
        now: result.session_now,
        referents: Array.isArray(result.referents) ? result.referents : undefined,
        topic_shifted: result.topic_shifted,
        confidence: typeof result.confidence === "number" ? result.confidence : undefined,
      };
    },

    async classifyFacts(facts, sessionContext) {
      // Facts inferred from events are routed during stage 1 and arrive with a
      // domain_hint, so consolidation never asks about them. What reaches here
      // is the explicit capture path — capture_fact — which is the path every
      // tool description tells an assistant to use.
      //
      // This used to delegate straight to the heuristic. That was defensible
      // while the heuristic carried a keyword vocabulary; once the engine
      // stopped shipping one, the delegation quietly meant "route everything to
      // the fallback domain". Measured on the same sentence: arriving as an
      // event it was routed to a real domain; arriving through capture_fact it
      // landed in the default one.
      if (facts.length === 0) return [];

      // A reply is data, not a typed value: --json-schema makes `claude` keep
      // the shape, but the rows still pass the one usability check.
      const result = await runStage<{ classifications?: unknown }>(
        "stage-classify",
        "You route already-extracted facts into domains. " +
          `${domainRoutingInstruction(vocabulary)} ` +
          "Also give an optional short lowercase subdomain where one is " +
          "genuinely useful, or null. " +
          "Return a classification for EVERY fact you are given, keyed by its " +
          `id. ${REPLY_SENTENCE.classify}`,
        {
          session_context: sessionContext ?? null,
          facts: facts.map((f) => ({
            id: f.id,
            content: f.content,
            domain_hint: f.domain_hint ?? null,
          })),
        },
        STAGE_CLASSIFY_SCHEMA,
      );

      if (!result || !Array.isArray(result.classifications)) {
        noteRulesFallback("classify", facts.length, false);
        return fallback.classifyFacts(facts, sessionContext);
      }

      // Index the model's usable answers and reconcile against the input. A
      // fact the model skipped, or answered unusably, still has to come back
      // classified, or consolidation would silently drop it — so it falls
      // through to the heuristic rather than being invented here.
      const byId = classificationsById(result.classifications, known);
      const missing = facts.filter((f) => !byId.has(f.id));
      noteRulesFallback("classify", missing.length, false);
      const heuristicForMissing = missing.length
        ? await fallback.classifyFacts(missing, sessionContext)
        : [];
      const heuristicById = new Map(heuristicForMissing.map((c) => [c.id, c]));

      return facts.map((f) => {
        const c = byId.get(f.id);
        if (!c) return heuristicById.get(f.id)!;
        return { id: f.id, content: f.content, domain: c.domain, subdomain: c.subdomain };
      });
    },

    async extractEntities(facts) {
      // Same story as classifyFacts. Facts inferred from events carry entities
      // extracted during stage 1; what arrives here came through capture_fact,
      // and the heuristic this used to delegate to extracts nothing at all by
      // design. So the primary capture path built no graph whatsoever.
      if (facts.length === 0) return new Map();

      const result = await runStage<{
        facts: Array<{
          id: string;
          entities: Array<{ name: string; type: string; relationship: string }>;
        }>;
      }>(
        "stage-entities",
        "You identify the named things each fact concerns — people, " +
          "organisations, places, projects, products, systems, concepts — " +
          "whatever the fact is about, each with a short lowercase type. " +
          SUBJECT_MARKING_CONTRACT + " " +
          "Return an entry for every fact, with an empty list where a fact " +
          "names nothing. Return strictly {facts: [{id, entities}]}.",
        { facts: facts.map((f) => ({ id: f.id, content: f.content })) },
        STAGE_ENTITIES_SCHEMA,
      );

      if (!result || !Array.isArray(result.facts)) {
        noteRulesFallback("entities", facts.length, false);
        return fallback.extractEntities(facts);
      }
      // Raw lists, one per fact (consolidate checks each: a malformed entity
      // is a counted skip, not a rules fallback).
      const map = entityListsById(result.facts);
      // The prompt asks for an entry for every fact: a fact with no row at all
      // was not answered, so the rules take it, counted (any row, even an
      // empty list, is an answer).
      const answered = entityRowIds(result.facts);
      const missing = facts.filter((f) => !answered.has(f.id));
      if (missing.length > 0) {
        noteRulesFallback("entities", missing.length, false);
        for (const [id, entities] of await fallback.extractEntities(missing)) map.set(id, entities);
      }
      return map;
    },

    async reconcile(candidate, existingFacts) {
      if (existingFacts.length === 0) return { kind: "add" };
      const result = await runStage<{ decisions?: unknown }>(
        "stage-2-reconcile",
        "You decide whether a candidate fact is already covered by an existing fact. " +
          "'noop' = the EXACT same information exists. " +
          "'enrich' = a paraphrase or corroboration of a specific existing fact — " +
          "set existingFactId to that fact's id. " +
          "'add' = the candidate adds something new or stands alone. " +
          "Supersession (contradictions) is handled separately — treat contradictions as 'add'. " +
          REPLY_SENTENCE.reconcile,
        {
          candidates: [{ id: candidate.id, content: candidate.content }],
          existing: existingFacts.map((f) => ({ id: f.id, content: f.content })),
        },
        STAGE_2_SCHEMA,
      );

      // No usable decision is no answer: the rules decide, as when the call fails.
      return (
        reconcileDecisionOf(result?.decisions, new Set(existingFacts.map((f) => f.id))) ??
        fallback.reconcile(candidate, existingFacts)
      );
    },

    async detectSupersession(newFact, existingFacts, context) {
      const candidates = supersessionCandidates(newFact, existingFacts);
      if (candidates.length === 0) return null;

      const payload = supersessionPayload(newFact, candidates, context);
      const result = await runStage<unknown>(
        "stage-3-supersede",
        SUPERSEDE_INSTRUCTION,
        {
          new: [payload.incoming],
          existing: payload.existing,
        },
        STAGE_3_SCHEMA,
      );

      // Only a failed call (no parsed reply) goes to the rules.
      if (!result) {
        return fallback.detectSupersession(newFact, existingFacts, context);
      }

      // Any parsed reply is the model's answer: a usable replacement, or "none".
      noteSupersessionAnswer(context, "cli");
      const hit = supersessionVerdict(result, newFact.id, (id) => candidates.some((f) => f.id === id));
      return hit ? buildSupersessionCandidate(hit.existingId, hit.reason, hit.basis, "cli") : null;
    },

    supersessionBatchLimit() {
      return CLI_SUPERSEDE_BATCH;
    },

    async detectSupersessionBatch(items) {
      const results: Array<SupersessionCandidate | null> = items.map(() => null);
      const built = supersessionBatchPayload(items);
      if (built.allowed.every((mine) => mine.size === 0)) return results;
      const result = await runStage<unknown>(
        "stage-3-supersede",
        `${SUPERSEDE_INSTRUCTION} ${SUPERSESSION_BATCH_INSTRUCTION}`,
        built.body,
        STAGE_3_SCHEMA,
      );
      for (let index = 0; index < items.length; index++) {
        const item = items[index]!;
        const mine = built.allowed[index]!;
        // Nothing to compare against: no call would have been made for it.
        if (mine.size === 0) continue;
        if (!result) {
          // One failed call must not hand six decisions to the no-model
          // check: each fact is asked on its own, and only a fact whose own
          // call fails too falls back.
          item.context.judgedAlone = true;
          results[index] = await provider.detectSupersession(
            item.newFact,
            item.existingFacts,
            item.context,
          );
          continue;
        }
        // A parsed reply answers every item: the same rule as the single call.
        noteSupersessionAnswer(item.context, "cli");
        const hit = supersessionVerdict(result, built.newAlias[index]!, (id) => mine.has(id));
        if (!hit) continue; // none, or not in its list
        results[index] = buildSupersessionCandidate(
          built.ids.get(hit.existingId)!,
          hit.reason,
          hit.basis,
          "cli",
        );
      }
      return results;
    },

    async summarise(sessionFacts, integratedFacts, priorSummary, closedTopics) {
      // Nothing integrated: the rules carry the prior summary and the closed topics.
      if (integratedFacts.length === 0) {
        return fallback.summarise(sessionFacts, integratedFacts, priorSummary, closedTopics);
      }
      const result = await runStage<unknown>(
        "stage-4-summarise",
        "You summarise a consolidation run. " +
          "prior_summary is the rolling summary of this session so far (may be null for the " +
          "first consolidation). closed_topics are activity gists closed this run (may be empty). " +
          "Produce a CUMULATIVE summary that folds what was just learned " +
          "(integrated) into prior_summary — one natural paragraph, not a diff — " +
          "and mentions closed topics without treating the paragraph as the topic log. " +
          "List up to 5 open threads — questions or follow-ups the user might want revisited. " +
          REPLY_SENTENCE.summarise,
        {
          prior_summary: priorSummary ?? null,
          closed_topics: closedTopics ?? [],
          integrated: integratedFacts.map((f) => ({
            content: f.content,
            domain: f.domain,
            subdomain: f.subdomain,
          })),
        },
        STAGE_4_SCHEMA,
      );

      return (
        usableSummary(result) ??
        fallback.summarise(sessionFacts, integratedFacts, priorSummary, closedTopics)
      );
    },

  };
  return provider;
}
