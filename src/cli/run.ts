/**
 * Facthouse CLI entry point.
 *
 * Public verbs: init, settings, record, notify, consolidate, search, stats,
 * inspect, prune. The 0.25 verbs `pull`, `signal`, and `log-event` are gone;
 * they print usage and exit 1. The vocabulary (copy, extract, integrate;
 * consolidate; moments) is defined once in src/intelligence/steps.ts.
 */

import { doctorExitCode, formatDoctor, machineDoctorContext, runDoctor } from "./doctor.js";
import { resolveBriefingTokens } from "../tools/briefing.js";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { recordEvent, extractContentFromHookPayload } from "./record.js";
import {
  assertExistingConfigReadable,
  claudeMcpAddLines,
  claudeMcpRemoveLines,
  claudeProfilesFor,
  initDataDir,
  mcpConfigSnippet,
  mcpServerName,
  mcpSnippetDataDir,
  precompactHookJson,
  providerStatusLines,
  embeddingStatusLines,
  appendCaptureRecipe,
  type ServerLaunch,
} from "./init.js";
import { serverFollowsThisInstall } from "./install-kind.js";
import {
  collectInitAnswers,
  isInteractiveInit,
  bindInitIo,
  silentInitIo,
  defaultInitWizardDeps,
  type InitWizardSeed,
  type InitWizardResult,
} from "./init-wizard.js";
import { INIT_PROMPTS } from "./init-knobs.js";
import {
  offerInitBackfill,
  shouldOfferInitBackfill,
  stdinCanAskHistoric,
} from "./init-backfill.js";
import { runSettings } from "./settings.js";
import { IMPORT_PROMPTS, runImport } from "./import.js";
import { MERGE_PROMPTS, runMerge } from "./merge.js";
import { collectInitWebAnswers } from "./web.js";
import {
  CLI_NAME,
  PRODUCT_NAME,
  cliDataArg,
  envIsSet,
  storeCommand,
  envValue,
  npmPackageSpec,
} from "../identity.js";
import {
  CLI_STORE_DEFAULT_HELP,
  cliStoreDir,
  resolveUserPath,
} from "../paths.js";
import {
  runSearch,
  formatSearch,
  formatStats,
  formatPrune,
  formatPruneSkipped,
  PRUNE_SKIPPED_BUSY,
  formatConsolidate,
  getStats,
} from "./query.js";
import { packageVersion } from "../package-version.js";
import { runInspect } from "./inspect.js";
import {
  prunableEvents,
  pruneEvents,
  pruneSkippedEvents,
  SkippedPruneBusyError,
  skippedPrunable,
  vacuum,
} from "../db/prune.js";
import { skippedLines } from "../db/extract-skips.js";
import { linesAllowed } from "../db/disk-budget.js";
import { closeDatabase, pragmaRead, type Db } from "../db/connection.js";
import { openStore, sqliteMemoryPath } from "../db/store.js";
import {
  afterRunRoom,
  prepareStore,
  upgradeOutcome,
  upgradeStartLine,
  type StoreState,
} from "../db/store-open.js";
import { heldEventCounts, ingestHeldEvents } from "../db/held-events.js";
import { ensureGuards, unguardedTables } from "../db/store-guard.js";
import {
  consolidate,
  type ConsolidationResult,
  type IntegrateProgressStep,
} from "../intelligence/consolidate.js";
import {
  ALL_STEPS,
  NOTIFIABLE_MOMENTS,
  isNotifiableMoment,
  stepsFromFlags,
  resolveIntegrateBatchFacts,
  type ConsolidateSteps,
  type NotifiableMoment,
} from "../intelligence/steps.js";
import { createIntelligenceProvider, resolveProviderType } from "../intelligence/provider.js";
import { createHeuristicProvider } from "../intelligence/heuristic.js";
import { probeHttpModels } from "../intelligence/http.js";
import { ollamaCheck } from "../intelligence/ollama-check.js";
import { loadStoreVocabulary } from "../db/domains.js";
import { createEmbeddingProvider, semanticIntentOf } from "../embedding/provider.js";
import type { IntelligenceProvider } from "../intelligence/types.js";
import type { EmbeddingProvider } from "../embedding/types.js";
import {
  ABORT_SECOND_KEYPRESS_MS,
  CLI_HISTORIC_TIMEOUT_MS,
  DEFAULT_CONFIG,
  isCaptureSourceKind,
  type CaptureSourceKind,
  type ServerConfig,
} from "../types/config.js";
import { reapCliChildren } from "../intelligence/cli.js";
import { ConsolidateAbortError } from "../intelligence/abort.js";
import { measureHistoricSelection } from "../intelligence/historic-selection.js";
import { readScopeOf } from "../intelligence/read-scope.js";
import { stageModelLabel } from "../intelligence/stage-router.js";
import { leaseHeld, type StepBusy } from "../db/consolidation-lock.js";
import { parseSinceInstant, SINCE_PROMPTS } from "./history-days.js";
import type { SkipOrigin } from "../db/extract-skips.js";
import {
  createTtyProgress,
  progressCallbacks,
  progressModels,
} from "./tty-progress.js";
import { afterRunLines, type RunScope } from "./after-run.js";
import type { SessionEvent } from "../types/data.js";
import {
  CONFIG_FILENAME,
  loadConfig,
  loadShippedStoreConfig,
  configuredStorageProvider,
  ensureBitemporalSince,
  systemTimeWarning,
} from "../config.js";
import { parseSystemTime } from "../db/facts.js";
import { notifyServer, isServerListening } from "../ipc/scheduler-ipc.js";
import { copySources } from "../sources/copy.js";
import { unexaminedEventCount } from "../db/extract-watermarks.js";

const SESSION_ROLES = ["user", "assistant", "system", "tool"] as const;
const SESSION_EVENT_TYPES = ["message", "tool_call", "tool_result", "artifact"] as const;
const SESSION_CONTENT_TYPES = ["text", "json", "image", "audio", "binary"] as const;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isSessionRole(value: string): value is SessionEvent["role"] {
  return (SESSION_ROLES as readonly string[]).includes(value);
}

function isSessionEventType(value: string): value is SessionEvent["event_type"] {
  return (SESSION_EVENT_TYPES as readonly string[]).includes(value);
}

function isSessionContentType(value: string): value is SessionEvent["content_type"] {
  return (SESSION_CONTENT_TYPES as readonly string[]).includes(value);
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk) =>
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
    );
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    process.stdin.on("error", reject);

    // Don't hang if stdin is a TTY with no data.
    if (process.stdin.isTTY) {
      resolve("");
    }
  });
}

async function main() {
  const subcommand = process.argv[2];

  // Recursion guard: any subprocess-based intelligence provider that
  // re-invokes an MCP client should set FACTHOUSE_SUBPROCESS=1 (or the
  // FACTHOUSE_SUBPROCESS compat alias) in the child's env. If a surviving
  // hook then re-enters this CLI, we must not log events, signal the
  // scheduler, or consolidate — each would feed back into an extraction loop.
  // Exit silently with success.
  //
  // `init` is exempt: it only creates a directory, database, and config, so it
  // cannot recurse. Skipping it here would make an explicit setup command exit
  // 0 having silently done nothing — a confusing failure with no diagnostic.
  if (envIsSet("SUBPROCESS", "1") && subcommand !== "init") {
    process.exit(0);
  }

  if (
    subcommand === undefined ||
    subcommand === "--help" ||
    subcommand === "-h" ||
    subcommand === "help"
  ) {
    console.log(usageText());
    process.exit(0);
  }

  if (subcommand === "--version" || subcommand === "-v" || subcommand === "version") {
    console.log(packageVersion() ?? "unknown");
    process.exit(0);
  }

  if (subcommand === "init") {
    await runInit();
  } else if (subcommand === "settings") {
    await runSettingsCmd();
  } else if (subcommand === "record") {
    await runRecord();
  } else if (subcommand === "import") {
    await runImportCmd();
  } else if (subcommand === "notify") {
    await runNotify();
  } else if (subcommand === "consolidate") {
    await runConsolidate();
  } else if (subcommand === "search") {
    await runSearchCmd();
  } else if (subcommand === "stats") {
    await runStatsCmd();
  } else if (subcommand === "inspect") {
    await runInspectCmd();
  } else if (subcommand === "doctor") {
    await runDoctorCmd();
  } else if (subcommand === "prune") {
    await runPruneCmd();
  } else if (subcommand === "upgrade") {
    await runUpgradeCmd();
  } else {
    console.error(usageText());
    process.exit(1);
  }
}

/** One usage block, grouped by job. Hidden aliases are not listed. */
function usageText(): string {
  return [
    `Usage: ${CLI_NAME} <command> [--data <dir>]`,
    ``,
    `Set up`,
    `  init [dir]      Create the store (--yes: no prompts; --web: local page)`,
    `  settings        Change extra knobs on an existing store (--json, --web)`,
    ``,
    `Feed`,
    `  record          Record one session line (used by hooks; reads stdin)`,
    `  import <dir>    Copy a client directory once (no model calls; saves`,
    `                  nothing in config.json; --from, --kind, --since 30d)`,
    `                  or merge another store into this one (--from <store>,`,
    `                  --dry-run, --domain-map <file>; no model calls)`,
    `  notify <moment> Tell the running MCP server a moment happened`,
    `                  (${NOTIFIABLE_MOMENTS.join(", ")})`,
    ``,
    `Consolidate`,
    `  consolidate     Copy, extract, and integrate (spends model calls)`,
    `                  -c --copy  -e --extract  -i --integrate   run only these steps`,
    `                  -a --all   extract every remaining line   -l --limit N  oldest N`,
    `                  --retry-quarantine  re-read chunks set aside after failing twice`,
    `                  --since <Nd|YYYY-MM-DD>  skip older lines not yet read (kept)`,
    ``,
    `Read`,
    `  search <q>      Search integrated knowledge (--domain, --limit, --json)`,
    `  stats           Counts, extract backlog, spend, whether a server is up`,
    `  inspect         Sample D / I / K and write a local HTML graph`,
    `  doctor          Tools that launch Facthouse, their versions and stores,`,
    `                  what is out of step, and extract and model health`,
    `                  (read-only; --json, --online)`,
    ``,
    `Housekeeping`,
    `  prune           Reclaim raw lines nothing can reach (dry run by default;`,
    `                  keeps lines skipped by choice; --skipped shows them,`,
    `                  --skipped --apply deletes them)`,
    `  upgrade         Upgrade the store to this version's format, after a backup`,
    `                  (--no-backup: skip the copy, so there is no way back)`,
    ``,
    `--version prints this command line's version.`,
    `--data defaults to ${CLI_STORE_DEFAULT_HELP}.`,
  ].join("\n");
}

/**
 * `import`: copy a client directory once. Ctrl+C stops between files (each
 * file is its own transaction); a second Ctrl+C exits at once.
 */
async function runImportCmd() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3),
    options: {
      data: { type: "string", default: cliStoreDir() },
      from: { type: "string" },
      kind: { type: "string" },
      since: { type: "string" },
      json: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "domain-map": { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  const fromRaw = (values.from as string | undefined) ?? positionals[0];
  if (!fromRaw) {
    console.error(IMPORT_PROMPTS.usage);
    console.error(MERGE_PROMPTS.usage(CLI_NAME));
    process.exit(1);
  }
  // Another Facthouse store: a merge, not a transcript import.
  if (existsSync(sqliteMemoryPath(resolveUserPath(fromRaw)))) {
    await runMergeCmd(resolveUserPath(fromRaw), values as Record<string, unknown>);
    return;
  }
  if (values["dry-run"] || values["domain-map"] !== undefined) {
    console.error("--dry-run and --domain-map are for merging another store (--from <store>).");
    process.exit(1);
  }
  const kindRaw = values.kind as string | undefined;
  if (kindRaw !== undefined && !isCaptureSourceKind(kindRaw)) {
    console.error(INIT_PROMPTS.unknownKind());
    process.exit(1);
  }
  const dataDir = resolveUserPath(values.data as string);
  // First Ctrl+C: stop between files (each file is its own transaction).
  // A second one exits, but it too is handled at the next file boundary:
  // copying a file is synchronous I/O, so no handler runs inside one. At the
  // history question, Ctrl+C exits at once.
  let stop = false;
  const onSigint = () => {
    if (stop) process.exit(130);
    stop = true;
  };
  process.on("SIGINT", onSigint);
  let rl: ReturnType<typeof createInterface> | undefined;
  try {
    const code = await runImport({
      from: resolveUserPath(fromRaw),
      dataDir,
      kind: kindRaw as CaptureSourceKind | undefined,
      since: values.since as string | undefined,
      json: values.json as boolean,
      io: {
        isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
        question: async (prompt) => {
          if (!rl) {
            rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
            rl.on("SIGINT", () => {
              rl?.close();
              process.exit(130);
            });
          }
          const answer = await rl.question(prompt);
          // Closed before the copy, so the walk's Ctrl+C reaches onSigint.
          rl.close();
          rl = undefined;
          return answer;
        },
        out: process.stdout,
        err: process.stderr,
      },
      checkStore: () => storeMissingMessage(dataDir),
      withDb: (fn) => withDbAsync(dataDir, fn),
      stopped: () => stop,
    });
    process.exitCode = code;
  } finally {
    rl?.close();
    process.off("SIGINT", onSigint);
  }
  process.exit(process.exitCode ?? 0);
}

async function runMergeCmd(from: string, values: Record<string, unknown>) {
  if (values.kind !== undefined || values.since !== undefined) {
    console.error(MERGE_PROMPTS.flagsNotForStore);
    process.exit(1);
  }
  const dataDir = resolveUserPath(values.data as string);
  const missing = storeMissingMessage(dataDir);
  if (missing) {
    console.error(missing);
    process.exit(1);
  }
  const config = loadShippedStoreConfig(dataDir);
  // Ctrl+C: before the merge writes it stops (exit 130, its work folder
  // removed); once it is writing it says it will finish first. A second press
  // quits at once. One press can arrive as two events, so the quit is armed
  // only once the event loop has been free for ABORT_SECOND_KEYPRESS_MS after
  // the first: a write chunk is synchronous (about a second), and a press
  // that arrived during it is handled only when it ends, so the time a press
  // is handled says nothing about when it was made. The timer fires in the
  // timers phase of the first free turn after the window; a press queued
  // meanwhile is handled in that turn's poll phase, before the check phase
  // where the immediate arms the quit.
  const stop = new AbortController();
  let quitArmed = false;
  const onSigint = () => {
    if (!stop.signal.aborted) {
      stop.abort();
      setTimeout(() => {
        setImmediate(() => {
          quitArmed = true;
        }).unref();
      }, ABORT_SECOND_KEYPRESS_MS).unref();
      return;
    }
    if (quitArmed) process.exit(130);
  };
  process.on("SIGINT", onSigint);
  let code: number;
  try {
    code = await runMerge({
      from,
      dataDir,
      dryRun: Boolean(values["dry-run"]),
      domainMapPath: values["domain-map"] as string | undefined,
      json: Boolean(values.json),
      io: { out: process.stdout, err: process.stderr },
      config,
      openTarget: async (dir) => {
        const db = await openStore(dir, config);
        await prepareForCli(db, dir, "write");
        return db;
      },
      isListening: (dir) => isServerListening(dir),
      signal: stop.signal,
    });
  } finally {
    process.off("SIGINT", onSigint);
  }
  process.exit(code);
}

async function runInit() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3),
    options: {
      data: { type: "string" },
      force: { type: "boolean", default: false },
      yes: { type: "boolean", default: false, short: "y" },
      web: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  // Accept `facthouse init ~/.facthouse` (positional) as well as --data, so
  // the documented form and the flag used by every other subcommand both work.
  const target =
    positionals[0] ??
    (values.data as string | undefined) ??
    cliStoreDir();
  // Normalise to an absolute, platform-native path so every path we print (and
  // embed in the MCP snippet) is consistent regardless of how it was typed.
  const dataDir = resolveUserPath(target);
  const dataDirLocked =
    Boolean(positionals[0] ?? values.data) || Boolean(values.force);
  const seed: InitWizardSeed = {
    dataDir,
    dataDirLocked,
    force: values.force as boolean,
  };
  const seedHasConfig = existsSync(path.join(seed.dataDir, CONFIG_FILENAME));
  const ask = isInteractiveInit({
    stdinIsTTY: Boolean(process.stdin.isTTY),
    yes: Boolean(values.yes),
    seed,
    configExists: seedHasConfig,
  });
  const web = Boolean(values.web);
  const yes = Boolean(values.yes);

  let reportDir = seed.dataDir;
  let result;
  let wizard: InitWizardResult;
  let rl: ReturnType<typeof createInterface> | undefined;
  const onSigint = () => {
    rl?.close();
    process.exit(130);
  };
  try {
    // Always — env postgres refuses before prompts, even with no config.json.
    // Malformed config at the seed path must not warn-and-continue first.
    assertExistingConfigReadable(seed.dataDir, Boolean(values.force));
    loadShippedStoreConfig(seed.dataDir);

    if (web && yes) {
      console.error(INIT_PROMPTS.webYesRefuse);
      process.exit(1);
    }

    if (web) {
      wizard = await collectInitWebAnswers(seed, {
        stdout: process.stderr,
        processCwd: process.cwd(),
      });
    } else if (!ask) {
      wizard = await collectInitAnswers(silentInitIo(), seed);
    } else {
      rl = createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: true,
      });
      rl.on("SIGINT", onSigint);
      wizard = await collectInitAnswers(bindInitIo(rl), seed, {
        ...defaultInitWizardDeps,
        probeHttp: (baseUrl) => probeHttpModels(baseUrl),
        ollama: ollamaCheck(),
      });
    }
    reportDir = wizard.dataDir;
    result = await initDataDir({
      dataDir: wizard.dataDir,
      force: values.force as boolean,
      overlay: wizard.overlay,
    });
  } catch (err: unknown) {
    rl?.close();
    console.error(`Failed to initialise ${reportDir}: ${errorMessage(err)}`);
    process.exit(1);
  }

  const version = packageVersion();
  const spec = npmPackageSpec(version);
  // Global install whose server command is first on PATH: every config runs
  // it with no version, so one `npm install -g` updates every tool.
  const launch: ServerLaunch = serverFollowsThisInstall() ? "installed" : "npx";

  const snippetDir = mcpSnippetDataDir(result.dataDir);
  const serverName = mcpServerName(result.dataDir);
  const snippet = mcpConfigSnippet(spec, snippetDir, 2, serverName, launch);
  const shellProfile = process.env.CLAUDE_CONFIG_DIR?.trim() || undefined;

  const written = loadConfig(result.dataDir);
  const profileBlocks = claudeProfilesFor(written.sources).map((p) => ({
    home: p.home,
    prefixed: p.prefix !== undefined,
    add: claudeMcpAddLines(spec, snippetDir, serverName, process.platform, p.prefix, launch),
    remove: claudeMcpRemoveLines(serverName, process.platform, p.prefix),
  }));

  console.log(
    [
      ``,
      INIT_PROMPTS.mcpUserScope(profileBlocks, shellProfile, launch === "installed"),
      ``,
      INIT_PROMPTS.mcpPaste,
      ``,
      snippet,
      ...(launch === "installed" ? [INIT_PROMPTS.mcpPasteInstalledFallback(spec)] : []),
      ``,
      INIT_PROMPTS.mcpPasteNoCli,
      ``,
    ].join("\n"),
  );

  const canAskHistoric = stdinCanAskHistoric({
    usedTtyWizard: Boolean(rl),
    web,
    stdinIsTTY: Boolean(process.stdin.isTTY),
  });
  let historicAborted = false;
  if (
    canAskHistoric &&
    shouldOfferInitBackfill({
      ttyWalk: true,
      wroteConfig: result.wroteConfig,
      sources: written.sources,
    })
  ) {
    const openedForHistoric = !rl;
    if (!rl) {
      rl = createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: true,
      });
    }
    rl.removeListener("SIGINT", onSigint);
    const abort = new AbortController();
    let abortedAt = 0;
    // A days choice is recorded in one step a stop cannot cut short.
    let initRecordingChoice = false;
    const onUserAbort = () => {
      if (!abort.signal.aborted) {
        abortedAt = Date.now();
        abort.abort();
        reapCliChildren();
        if (initRecordingChoice) progress.log(INIT_PROMPTS.progressRecordingChoice);
        return;
      }
      if (Date.now() - abortedAt > ABORT_SECOND_KEYPRESS_MS) {
        // A hard exit must not leave the live line under the shell prompt.
        progress.stop();
        process.exit(130);
      }
    };
    const progress = createTtyProgress();
    rl.on("SIGINT", onUserAbort);
    process.on("SIGINT", onUserAbort);
    try {
      const provider = resolveProviderType(written.intelligence.provider);
      const io = bindInitIo(rl);
      const kinds = new Set(
        (Array.isArray(written.sources) ? written.sources : [])
          .map((s) =>
            s && typeof s === "object" && "kind" in s
              ? String((s as { kind: string }).kind)
              : "",
          )
          .filter(Boolean),
      );
      const backfill = await offerInitBackfill(io, result.dataDir, {
        providerIsHeuristic: provider === "heuristic",
        hasCursor: kinds.has("cursor"),
        abort: abort.signal,
        copy: async (dir) => {
          const cfg = loadConfig(dir);
          return withDb(dir, (db) => copySources(db, cfg.sources));
        },
        unextracted: (dir) => withDb(dir, (db) => unexaminedEventCount(db)),
        selection: (dir, choice) =>
          withDb(dir, (db) =>
            measureHistoricSelection(
              db,
              choice,
              loadConfig(dir).extraction?.max_content_length,
              readScopeOf(loadConfig(dir)),
            ),
          ),
        consolidate: async (dir, opts) => {
          progress.start({
            models: progressModels(loadConfig(dir).intelligence, {
              extract: true,
              integrate: true,
            }),
            dataDir: dir,
            batchFacts: resolveIntegrateBatchFacts(loadConfig(dir).integrate?.batch_facts),
          });
          const r = await consolidateStore(
            dir,
            { copy: false, extract: true, integrate: true },
            {
              print: false,
              fatal: false,
              abort: opts.abort,
              extractLimit: opts.extractLimit,
              extractSince: opts.extractSince,
              skipOrigin: "init",
              onRecordingChoice: (on) => {
                initRecordingChoice = on;
              },
              progressTotal: opts.progressTotal,
              timeoutMs: CLI_HISTORIC_TIMEOUT_MS,
              ...progressCallbacks(progress),
              onExtractTimeout: () => {
                progress.log(
                  INIT_PROMPTS.extractTimedOut(
                    Math.round(CLI_HISTORIC_TIMEOUT_MS / 1000),
                  ),
                );
              },
            },
          );
          const elapsedMs = progress.elapsedMs();
          progress.stop();
          // The whole result: the after-run owner reads what it needs.
          return r ? { ...r, elapsedMs } : undefined;
        },
      });
      historicAborted = backfill.aborted;
    } finally {
      progress.stop();
      rl.removeListener("SIGINT", onUserAbort);
      process.removeListener("SIGINT", onUserAbort);
      if (openedForHistoric) {
        rl.close();
        rl = undefined;
      }
    }
  }

  if (rl) {
    rl.removeListener("SIGINT", onSigint);
    rl.close();
  }

  const captureLines = appendCaptureRecipe(written.sources, {
    captureAskedAndEmpty: wizard.captureAskedAndEmpty,
    captureSkippedCwd: wizard.captureSkippedCwd,
    dataDir: result.dataDir,
    brief: true,
  });
  const embedLines = await embeddingStatusLines(
    written.embedding,
    result.configPath,
  );
  const lines = [
    ``,
    `${PRODUCT_NAME} initialised.`,
    ``,
    `  Data directory  ${result.dataDir}${result.createdDataDir ? " (created)" : ""}`,
    `  Database        ${
      result.dialect === "postgres"
        ? `Postgres (schema v${result.schemaVersion})`
        : `${result.dbPath} (schema v${result.schemaVersion})`
    }`,
    `  Config          ${result.configPath}${
      result.wroteConfig
        ? " (written)"
        : ` (${INIT_PROMPTS.existingConfig(result.dataDir)})`
    }`,
    ``,
    INIT_PROMPTS.mcpRestart,
    ``,
    INIT_PROMPTS.compactionHookLead,
    ``,
    precompactHookJson(spec, path.resolve(result.dataDir), 2, launch),
    ``,
    INIT_PROMPTS.storeDir,
    ``,
    ...providerStatusLines(
      resolveProviderType(written.intelligence.provider),
      result.configPath,
    ),
    ``,
    ...embedLines,
    ``,
    ...captureLines,
    ``,
  ];
  if (result.wroteConfig) {
    lines.push(
      `Later: ${storeCommand("settings", result.dataDir)}  ` +
        `(extra knobs; does not reset this file)`,
      ``,
    );
  }
  console.log(lines.join("\n"));
  if (historicAborted) process.exit(130);
}

async function runSettingsCmd() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3),
    options: {
      data: { type: "string" },
      json: { type: "boolean", default: false },
      web: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  const target =
    positionals[0] ??
    (values.data as string | undefined) ??
    cliStoreDir();
  const dataDir = resolveUserPath(target);
  const json = Boolean(values.json);
  const web = Boolean(values.web);
  const ask = Boolean(process.stdin.isTTY) && !json && !web;

  try {
    let code: number;
    if (!ask) {
      code = await runSettings({
        dataDir,
        json,
        web,
        stdinIsTTY: Boolean(process.stdin.isTTY),
        probeHttp: (baseUrl) => probeHttpModels(baseUrl),
        ollama: ollamaCheck(),
      });
    } else {
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: true,
      });
      const onSigint = () => {
        rl.close();
        process.exit(130);
      };
      rl.on("SIGINT", onSigint);
      try {
        code = await runSettings({
          dataDir,
          json,
          web: false,
          stdinIsTTY: true,
          io: bindInitIo(rl),
          probeHttp: (baseUrl) => probeHttpModels(baseUrl),
          ollama: ollamaCheck(),
        });
      } finally {
        rl.removeListener("SIGINT", onSigint);
        rl.close();
      }
    }
    process.exit(code);
  } catch (err: unknown) {
    console.error(`Failed to change settings in ${dataDir}: ${errorMessage(err)}`);
    process.exit(1);
  }
}

/**
 * Open the database for a command, run `fn`, close.
 * Exits with a clear message when the data dir was never initialised, rather
 * than surfacing a raw SQLite error. Postgres stores have no memory.db;
 * the URL is the database, checked by loadShippedStoreConfig / openStore.
 */
/** The refusal for a `--data` with no SQLite database yet, or null. */
function storeMissingMessage(dataDir: string): string | null {
  const config = loadShippedStoreConfig(dataDir);
  if (configuredStorageProvider(config) === "sqlite" && !existsSync(sqliteMemoryPath(dataDir))) {
    return (
      `No database at ${dataDir}. Run ${CLI_NAME} init ${cliDataArg(dataDir)} first, ` +
      `or point at another directory with --data.`
    );
  }
  return null;
}

async function withDb<T>(
  dataDir: string,
  fn: (db: Db) => T | Promise<T>,
  purpose: "write" | "read" = "write",
): Promise<T> {
  const missing = storeMissingMessage(dataDir);
  if (missing) {
    console.error(missing);
    process.exit(1);
  }
  const config = loadShippedStoreConfig(dataDir);
  const db = await openStore(dataDir, config);
  try {
    await prepareForCli(db, dataDir, purpose);
    return await fn(db);
  } finally {
    await closeDatabase(db);
  }
}

/**
 * Async twin of `withDb`, for commands whose callback is already a Promise.
 */
async function withDbAsync<T>(
  dataDir: string,
  fn: (db: Db) => Promise<T>,
  purpose: "write" | "read" = "write",
): Promise<T> {
  return withDb(dataDir, fn, purpose);
}

/**
 * Every CLI open of a store goes through here (see store-open.ts): upgrade an
 * older store inline with one line on stderr, refuse a store this Facthouse
 * may not use, and let a read verb read a store it may only read. A verb that
 * writes exits 1 with the reason.
 */
export async function prepareForCli(
  db: Db,
  dataDir: string,
  purpose: "write" | "read",
): Promise<StoreState> {
  let state: StoreState;
  try {
    state = await prepareStore(db, dataDir, {
      purpose,
      audience: "cli",
      onUpgradeStart: (info) => console.error(upgradeStartLine(info)),
    });
  } catch (err) {
    console.error(errorMessage(err));
    process.exit(1);
  }
  const said = upgradeOutcome(state, "inline");
  for (const line of said.lines) console.error(line);
  if (said.transition && process.stderr.isTTY) console.error(said.transition);
  if (state.mode === "refused" || (state.mode === "read" && purpose === "write")) {
    console.error(state.message ?? "This Facthouse cannot use this store.");
    process.exit(1);
  }
  if (state.mode === "read" && state.message) console.error(state.message);
  return state;
}

async function runSearchCmd() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3),
    options: {
      data: { type: "string", default: cliStoreDir() },
      domain: { type: "string" },
      limit: { type: "string" },
      "as-of-system": { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  const query = positionals.join(" ").trim();
  if (!query) {
    console.error(
      `Usage: facthouse search <query> [--domain <d>] [--limit <n>] [--as-of-system <t>] [--json]`,
    );
    process.exit(1);
  }

  const limit = values.limit ? Number(values.limit) : undefined;
  if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
    console.error(`Invalid --limit: ${values.limit}. Expected a positive number.`);
    process.exit(1);
  }

  const dataDir = resolveUserPath(values.data as string);
  const config = ensureBitemporalSince(dataDir, loadConfig(dataDir));
  const rawAsOf = values["as-of-system"] as string | undefined;
  if (rawAsOf && config.temporal.mode !== "bitemporal") {
    console.error(
      `as-of system time needs temporal.mode "bitemporal" in config.json. ` +
        `The default simple mode does not record when the system retracted a belief.`,
    );
    process.exit(1);
  }
  let asOfSystemTime: string | undefined;
  if (rawAsOf) {
    try {
      asOfSystemTime = parseSystemTime(rawAsOf);
    } catch (err: unknown) {
      console.error(errorMessage(err));
      process.exit(1);
    }
  }
  // Semantic recall if this store configured it. Reported when configured but
  // unusable, rather than silently searching keyword-only — from the command
  // line there is a person to tell.
  const embedding = createEmbeddingProvider(config.embedding, {
    onUnavailable: (reason) => console.error(`[facthouse] ${reason}`),
  });
  const response = await withDbAsync(dataDir, (db) =>
    runSearch(
      db,
      {
        query,
        domain: values.domain as string | undefined,
        limit,
        asOfSystemTime,
      },
      embedding,
      {
        minSimilarityRatio: config.embedding?.min_similarity_ratio,
        minSimilarity: config.embedding?.min_similarity ?? undefined,
        ann: config.embedding?.ann,
        annMaxBytes: config.embedding?.ann_max_bytes,
      },
      config.interlocutor,
    ),
    "read",
  );
  if (asOfSystemTime) {
    response.system_time_warning = systemTimeWarning(
      asOfSystemTime,
      config.temporal.bitemporal_since,
    );
  }

  console.log(
    values.json ? JSON.stringify(response, null, 2) : formatSearch(response, query),
  );
}

async function runStatsCmd() {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      data: { type: "string", default: cliStoreDir() },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  const dataDir = resolveUserPath(values.data as string);
  const config = loadConfig(dataDir);
  const stats = await withDb(dataDir, (db) =>
    getStats(
      db,
      semanticIntentOf(config.embedding),
      resolveBriefingTokens(config.briefing?.max_tokens),
      {
        readScope: readScopeOf(config),
        extractModel: stageModelLabel(config.intelligence, "extract"),
        integrateBatchFacts: resolveIntegrateBatchFacts(config.integrate?.batch_facts),
      },
    ),
    "read",
  );
  stats.listener = await isServerListening(dataDir);
  const held = heldEventCounts(dataDir);
  if (held.files > 0 || held.setAside > 0) stats.held_events = held;
  const payload = { ...stats, package_version: packageVersion() };

  console.log(values.json ? JSON.stringify(payload, null, 2) : formatStats(stats, dataDir));
}

/**
 * `doctor`: read-only. It opens stores with query_only and never migrates,
 * so it must not go through withDb (which applies the schema).
 */
async function runDoctorCmd() {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      data: { type: "string", default: cliStoreDir() },
      json: { type: "boolean", default: false },
      online: { type: "boolean", default: false },
    },
    strict: true,
  });
  const ctx = machineDoctorContext({
    cliStore: resolveUserPath(values.data as string),
    cliVersion: packageVersion(),
  });
  const report = await runDoctor(ctx, { online: Boolean(values.online) });
  console.log(values.json ? JSON.stringify(report, null, 2) : formatDoctor(report));
  // exitCode, not exit(): let stdout drain (a large --json report piped to a file).
  process.exitCode = doctorExitCode(report);
}

async function runInspectCmd() {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      data: { type: "string", default: cliStoreDir() },
      layer: { type: "string" },
      limit: { type: "string" },
      json: { type: "boolean", default: false },
      graph: { type: "boolean", default: false },
      entity: { type: "string" },
      output: { type: "string" },
      all: { type: "boolean", default: false },
    },
    strict: true,
  });
  const dataDir = resolveUserPath(values.data as string);
  const limitRaw = values.limit ? Number(values.limit) : undefined;
  if (limitRaw !== undefined && (!Number.isFinite(limitRaw) || limitRaw < 1)) {
    console.error("inspect --limit must be a positive number.");
    process.exit(1);
  }
  try {
    await withDb(dataDir, async (db) => {
      const result = await runInspect(db, {
        dataDir,
        layer: values.layer as string | undefined,
        limit: limitRaw,
        json: Boolean(values.json),
        graph: Boolean(values.graph),
        entity: values.entity as string | undefined,
        output: values.output as string | undefined,
        all: Boolean(values.all),
        packageVersion: packageVersion(),
      });
      if (result.stdout) console.log(result.stdout);
      if (result.path) console.log(result.path);
    }, "read");
  } catch (err: unknown) {
    console.error(errorMessage(err));
    process.exit(1);
  }
}

/**
 * `upgrade`: bring a store to this Facthouse's format now, rather than on the
 * next open. A copy goes to the store's backups folder first unless
 * --no-backup. Also re-creates any guard a hand edit removed. The other
 * openers do the same upgrade inline; this is the explicit form their
 * messages name.
 */
async function runUpgradeCmd() {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      data: { type: "string", default: cliStoreDir() },
      "no-backup": { type: "boolean", default: false },
    },
    strict: true,
  });
  const dataDir = resolveUserPath(values.data as string);
  const missing = storeMissingMessage(dataDir);
  if (missing) {
    console.error(missing);
    process.exit(1);
  }
  const db = await openStore(dataDir, loadShippedStoreConfig(dataDir));
  try {
    let state: StoreState;
    try {
      state = await prepareStore(db, dataDir, {
        purpose: "write",
        backup: !(values["no-backup"] as boolean),
        audience: "cli",
        onUpgradeStart: (info) => console.log(upgradeStartLine(info)),
      });
    } catch (err) {
      console.error(errorMessage(err));
      process.exit(1);
    }
    if (state.mode !== "write") {
      console.error(state.message ?? "This Facthouse cannot change this store.");
      process.exit(1);
    }
    const repaired = await unguardedTables(db);
    if (repaired.length > 0) await ensureGuards(db);
    const said = upgradeOutcome(state, "upgrade");
    for (const line of said.lines) console.log(line);
    if (said.transition) console.log(said.transition);
    if (repaired.length > 0) {
      console.log(
        `Put back the write guard on ${repaired.length === 1 ? "1 table" : `${repaired.length} tables`}.`,
      );
    }
    if (state.ingested > 0) {
      console.log(
        `Added ${state.ingested === 1 ? "1 held line" : `${state.ingested} held lines`} that hooks ` +
          `recorded while the store could not be changed.`,
      );
    }
  } finally {
    await closeDatabase(db);
  }
}

/**
 * Reclaim raw events that nothing can reach.
 *
 * Reports by default and deletes only when asked. Pruning is irreversible and
 * this is a memory product: the difference between "here is what would go" and
 * "it has gone" must be a deliberate keystroke, not a default.
 */
async function runPruneCmd() {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      data: { type: "string", default: cliStoreDir() },
      apply: { type: "boolean", default: false },
      vacuum: { type: "boolean", default: false },
      skipped: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  const dataDir = resolveUserPath(values.data as string);
  const config = loadConfig(dataDir);
  if (values.skipped) {
    await runPruneSkipped(dataDir, values.apply as boolean, values.vacuum as boolean, values.json as boolean);
    return;
  }
  // Defers to the setting it protects rather than repeating its default, unless
  // a store has deliberately overridden it.
  const keep =
    config.retention?.prune_keep_per_session ??
    config.extraction?.working_memory_size ??
    DEFAULT_CONFIG.extraction.working_memory_size;
  const apply = values.apply as boolean;

  const result = await withDb(dataDir, async (db) => {
    const stats = apply ? await pruneEvents(db, keep) : await prunableEvents(db, keep);
    const kept = await skippedLines(db);
    if (apply) {
      if ((values.vacuum as boolean) && (await vacuumWorthIt(db, stats.events))) await vacuum(db);
      await ingestHeldAfterPrune(db, dataDir);
    }
    return { stats, kept };
  }, apply ? "write" : "read");

  if (values.json) {
    console.log(JSON.stringify({ ...result.stats, applied: apply }, null, 2));
    return;
  }
  console.log(formatPrune(result.stats, apply, keep, values.vacuum as boolean, dataDir, result.kept));
}

/**
 * `prune --skipped`: only lines skipped by a history window, never the
 * ordinary unreachable set. Dry run unless `--apply`; `--vacuum` with
 * `--apply` behaves as for plain prune. No model call.
 */
async function runPruneSkipped(dataDir: string, apply: boolean, vacuumToo: boolean, json: boolean) {
  const stats = await withDb(dataDir, async (db) => {
    // While a run holds the store, a line it already sent may be skipped since:
    // say so and stop (dry run too: its count would not be what --apply deletes).
    if (await leaseHeld(db)) return null;
    let s;
    try {
      s = apply ? await pruneSkippedEvents(db) : await skippedPrunable(db);
    } catch (err) {
      if (err instanceof SkippedPruneBusyError) return null;
      throw err;
    }
    if (apply) {
      if (vacuumToo && (await vacuumWorthIt(db, s.events))) await vacuum(db);
      await ingestHeldAfterPrune(db, dataDir);
    }
    return s;
  }, apply ? "write" : "read");
  if (stats === null) {
    console.error(PRUNE_SKIPPED_BUSY(dataDir));
    process.exit(1);
  }
  if (json) {
    console.log(JSON.stringify({ ...stats, applied: apply, skipped: true }, null, 2));
    return;
  }
  console.log(formatPruneSkipped(stats, apply, dataDir));
}

/**
 * `--vacuum` compacts only when it gives something back: SQLite when this
 * prune removed lines or the file has free pages (the automatic clean-up may
 * already have removed them); Postgres after a delete.
 */
async function vacuumWorthIt(db: Db, removed: number): Promise<boolean> {
  if (removed > 0) return true;
  return db.dialect === "sqlite" && (await pragmaRead(db, "freelist_count")) > 0;
}

/** Lines held for later go in once prune has made room for them. */
async function ingestHeldAfterPrune(db: Db, dataDir: string): Promise<void> {
  if (heldEventCounts(dataDir).files > 0 && (await linesAllowed(db))) {
    await ingestHeldEvents(db, dataDir);
  }
}

// ---------------------------------------------------------------------------
// consolidate — the one verb that spends model calls
// ---------------------------------------------------------------------------

async function runConsolidate() {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      data: { type: "string", default: cliStoreDir() },
      copy: { type: "boolean", default: false, short: "c" },
      extract: { type: "boolean", default: false, short: "e" },
      integrate: { type: "boolean", default: false, short: "i" },
      all: { type: "boolean", default: false, short: "a" },
      limit: { type: "string", short: "l" },
      "retry-quarantine": { type: "boolean", default: false },
      since: { type: "string" },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });
  const dataDir = resolveUserPath(values.data as string);
  const retryQuarantine = Boolean(values["retry-quarantine"]);
  const steps = stepsFromFlags(values);
  if (retryQuarantine && !steps.extract) {
    console.error("--retry-quarantine re-extracts held lines, so it needs the extract step (drop -c / -i, or add -e).");
    process.exit(1);
  }
  // A history window: refused before anything else is printed.
  let extractSince: Date | undefined;
  if (values.since !== undefined) {
    if (retryQuarantine) {
      console.error(SINCE_PROMPTS.withRetry);
      process.exit(1);
    }
    const parsed = parseSinceInstant(values.since as string);
    if (!parsed.ok) {
      console.error(parsed.message);
      process.exit(1);
    }
    if (!steps.extract) {
      console.error(SINCE_PROMPTS.needsExtract);
      process.exit(1);
    }
    extractSince = parsed.since;
  }

  // undefined → the default cap; null → no cap; a number → that many.
  let extractLimit: number | null | undefined = undefined;
  if (values.all) extractLimit = null;
  if (values.limit !== undefined) {
    const n = Number(values.limit);
    if (!Number.isInteger(n) || n < 1) {
      console.error("--limit must be a whole number of at least 1");
      process.exit(1);
    }
    extractLimit = n;
  }

  const json = Boolean(values.json);
  const abort = new AbortController();
  let abortedAt = 0;
  // A history choice is recorded in one step a stop cannot cut short.
  let recordingChoice = false;
  const onUserAbort = () => {
    if (!abort.signal.aborted) {
      abortedAt = Date.now();
      abort.abort();
      reapCliChildren();
      if (recordingChoice) progress.log(INIT_PROMPTS.progressRecordingChoice);
      return;
    }
    if (Date.now() - abortedAt > ABORT_SECOND_KEYPRESS_MS) {
      // A hard exit must not leave the live line under the shell prompt.
      progress.stop();
      process.exit(130);
    }
  };
  const progress = createTtyProgress({ json });
  process.on("SIGINT", onUserAbort);
  try {
    if (steps.extract || steps.integrate) {
      progress.start({
        models: progressModels(loadConfig(dataDir).intelligence, steps),
        dataDir,
        batchFacts: resolveIntegrateBatchFacts(loadConfig(dataDir).integrate?.batch_facts),
      });
    }
    const result = await consolidateStore(dataDir, steps, {
      extractLimit,
      extractSince,
      skipOrigin: "consolidate",
      onRecordingChoice: (on) => {
        recordingChoice = on;
      },
      retryQuarantine,
      json,
      abort: abort.signal,
      fatal: false,
      ...progressCallbacks(progress),
    });
    // consolidateInProcess has printed the after-run lines on both exits.
    if (result?.aborted || abort.signal.aborted) {
      progress.stop();
      process.exit(130);
    }
  } finally {
    progress.stop();
    process.removeListener("SIGINT", onUserAbort);
  }
}

interface ConsolidateStoreOpts {
  /** undefined: default cap; null: no cap; number: that many oldest lines. */
  extractLimit?: number | null;
  /** A history window. See ConsolidateCaller.extractSince. */
  extractSince?: Date;
  /** Who chose the window. See ConsolidateCaller.skipOrigin. */
  skipOrigin?: SkipOrigin;
  /** Recording the window started (true) or ended (false). */
  onRecordingChoice?: (recording: boolean) => void;
  /** Re-extract quarantined chunks first. See ConsolidateCaller.retryQuarantine. */
  retryQuarantine?: boolean;
  progressTotal?: number;
  abort?: AbortSignal;
  /** Print the result object instead of the human summary. */
  json?: boolean;
  /** Print nothing on success (the init offer prints its own lines). */
  print?: boolean;
  /** When false, abort returns instead of process.exit. */
  fatal?: boolean;
  /** Override `intelligence.cli.timeout_ms` for this run only. */
  timeoutMs?: number;
  onExtractProgress?: (examined: number, total: number) => void;
  onModelChunk?: (lines: number, durationMs: number) => void;
  onIntegrateStart?: (pendingI: number) => void;
  onIntegrateProgress?: (
    done: number,
    total: number,
    step?: IntegrateProgressStep,
  ) => void;
  onExtractTimeout?: () => void;
  onEmbedStart?: () => void;
  onEmbedProgress?: (
    done: number,
    total: number,
    batch?: { durationMs: number; factCount: number },
  ) => void;
  onEmbedEnd?: () => void;
  /** Waiting for an automatic run to hand a step over. See ConsolidateCaller.onStepWait. */
  onStepWait?: (holder: StepBusy) => void;
  /** Run time so far, for the closing summary's "Took" row. */
  elapsedMs?: () => number | undefined;
  /** Called once before anything is printed after the run (ends a live line). */
  beforeOutput?: () => void;
}

/**
 * Consolidate a store in this process with its configured provider. This is
 * the manual path: no MCP server is involved. A `sampling` selection has no
 * server to sample from and degrades to heuristic; `cli` spawns `claude -p`
 * directly. The FACTHOUSE_SUBPROCESS guard at the top of main() prevents
 * recursion when this runs inside a provider subprocess.
 */
async function consolidateStore(
  dataDir: string,
  steps: ConsolidateSteps,
  opts: ConsolidateStoreOpts = {},
): Promise<ConsolidationResult | undefined> {
  const config = ensureBitemporalSince(dataDir, loadConfig(dataDir));
  if (!steps.extract && !steps.integrate) {
    // Copy only: no model, no embeddings, no vocabulary. The heuristic
    // provider is a placeholder consolidate() never calls on this path.
    return consolidateInProcess(
      dataDir,
      createHeuristicProvider(),
      config,
      null,
      steps,
      opts,
    );
  }
  if (
    steps.extract &&
    resolveProviderType(config.intelligence.provider) === "heuristic"
  ) {
    console.error(
      "[facthouse] intelligence.provider is heuristic — it does not extract " +
        "facts from transcripts. capture_fact still works.",
    );
  }
  const vocabulary = await withDb(dataDir, (db) =>
    loadStoreVocabulary(db, config.domains ?? []),
  );
  const intelligence = { ...config.intelligence };
  if (opts.timeoutMs != null) {
    intelligence.cli = { ...intelligence.cli, timeout_ms: opts.timeoutMs };
  }
  const provider = createIntelligenceProvider(intelligence, {
    vocabulary,
    abort: opts.abort,
  });
  // Embeddings are written here too, not only by the server. `facthouse
  // consolidate` is the documented way to process a store by hand, and a store
  // consolidated that way would otherwise never gain a vector.
  const embedding = createEmbeddingProvider(config.embedding, {
    onUnavailable: (reason) => console.error(`[facthouse] ${reason}`),
  });
  return consolidateInProcess(dataDir, provider, config, embedding, steps, opts);
}

/** The after-run owner's lines on stderr, each prefixed. */
function printAfterRun(result: ConsolidationResult, scope: RunScope, dataDir: string): void {
  for (const line of afterRunLines(result, scope, dataDir)) console.error(`[facthouse] ${line.text}`);
}

/**
 * A stop whose partial result could not be built: only what can be counted
 * now. Nothing examined is claimed, so a resume limit is never cut short. The
 * choice the run recorded is read from the stop itself.
 */
function abortFallback(eventsRemaining: number, err?: ConsolidateAbortError): ConsolidationResult {
  return {
    ...(err?.skippedByChoice ? { skippedByChoice: err.skippedByChoice } : {}),
    consolidationId: "",
    factsIn: 0,
    factsIntegrated: 0,
    factsRejected: 0,
    entitiesCreated: 0,
    entitiesLinked: 0,
    entitiesSkipped: 0,
    supersessions: 0,
    keptAlongside: 0,
    corroborations: 0,
    relations: [],
    eventsCopied: 0,
    eventsRemaining,
    eventsExamined: 0,
    summary: null,
    openThreads: [],
    skipped: false,
    examinedThrough: 0,
    aborted: true,
  };
}

/**
 * Open the DB at dataDir, run consolidate() with the given provider and steps,
 * report, then close. The copy step reads `config.sources` through the same
 * copySources the server's heartbeat uses — one copy path.
 */
export async function consolidateInProcess(
  dataDir: string,
  provider: IntelligenceProvider,
  config: Partial<ServerConfig> = DEFAULT_CONFIG,
  embedding: EmbeddingProvider | null = null,
  steps: ConsolidateSteps = ALL_STEPS,
  opts: ConsolidateStoreOpts = {},
): Promise<ConsolidationResult | undefined> {
  const storeConfig = loadShippedStoreConfig(dataDir);
  const db = await openStore(dataDir, storeConfig);
  const scope: RunScope = { steps, extractLimit: opts.extractLimit, choice: "run" };

  try {
    await prepareForCli(db, dataDir, "write");
    const result = await consolidate(db, provider, config, embedding, steps, {
      trigger: "cli",
      project: envValue("PROJECT") ?? null,
      copy: () => copySources(db, config.sources),
      extractLimit: opts.extractLimit,
      extractSince: opts.extractSince,
      skipOrigin: opts.skipOrigin,
      onRecordingChoice: opts.onRecordingChoice,
      retryQuarantine: opts.retryQuarantine,
      abort: opts.abort,
      progressTotal: opts.progressTotal,
      onExtractProgress: opts.onExtractProgress,
      onModelChunk: opts.onModelChunk,
      onIntegrateStart: opts.onIntegrateStart,
      onIntegrateProgress: opts.onIntegrateProgress,
      onExtractTimeout: opts.onExtractTimeout,
      onEmbedStart: opts.onEmbedStart,
      onEmbedProgress: opts.onEmbedProgress,
      onEmbedEnd: opts.onEmbedEnd,
      onStepWait: opts.onStepWait,
    });
    // Room after the run: clean-up, held lines, and the limit as it now stands.
    await afterRunRoom(db, dataDir, result);
    opts.beforeOutput?.();
    // One rule for both exits: the owner's lines on stderr whenever printing
    // (with or without --json), then the card or the JSON on stdout.
    if (opts.print !== false) {
      printAfterRun(result, scope, dataDir);
      console.log(
        opts.json
          ? JSON.stringify(result)
          : formatConsolidate(result, dataDir, opts.elapsedMs?.()),
      );
    }
    return result;
  } catch (err: unknown) {
    opts.beforeOutput?.();
    if (err instanceof ConsolidateAbortError) {
      // What the run did, from the run; else only what can be counted. Never
      // null here: null means the run never started.
      const stopped: ConsolidationResult =
        err.partial ?? abortFallback(await unexaminedEventCount(db).catch(() => 0), err);
      if (opts.print !== false) {
        printAfterRun(stopped, scope, dataDir);
        if (opts.json) console.log(JSON.stringify(stopped));
      }
      if (opts.fatal !== false) process.exit(130);
      return stopped;
    }
    console.error(errorMessage(err));
    process.exit(1);
  } finally {
    await closeDatabase(db);
  }
}

// ---------------------------------------------------------------------------
// notify — tell the running server a moment happened
// ---------------------------------------------------------------------------

/**
 * The server decides what to run for a moment (the policy lives with the
 * engine); this process only relays and exits, so a hook returns at once.
 * No server listening is not an error: the next session start covers it.
 */
async function runNotify() {
  const momentArg = process.argv[3];
  const { values } = parseArgs({
    args: process.argv.slice(4),
    options: {
      data: { type: "string", default: cliStoreDir() },
    },
    strict: true,
  });
  if (!momentArg || !isNotifiableMoment(momentArg)) {
    console.error(
      `Usage: ${CLI_NAME} notify <moment> [--data <dir>]\n` +
        `Moments: ${NOTIFIABLE_MOMENTS.join(", ")}`,
    );
    process.exit(1);
  }
  const dataDir = resolveUserPath(values.data as string);
  await notifyMoment(dataDir, momentArg);
}

async function notifyMoment(
  dataDir: string,
  moment: NotifiableMoment,
): Promise<void> {
  const delivered = await notifyServer(dataDir, moment);
  if (!delivered) {
    console.error(
      `[facthouse] No MCP server is listening for this store, so there is nothing ` +
        `to notify. To consolidate now: ${storeCommand("consolidate", dataDir)}`,
    );
  }
  console.log(JSON.stringify({ delivered, moment }));
}

async function runRecord() {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      role: { type: "string", default: "user" },
      "event-type": { type: "string", default: "message" },
      "content-type": { type: "string", default: "text" },
      content: { type: "string" },
      "session-id": { type: "string" },
      speaker: { type: "string" },
      data: { type: "string", default: cliStoreDir() },
    },
    strict: true,
  });

  const role = values.role as string;
  const eventType = values["event-type"] as string;
  const contentType = values["content-type"] as string;

  if (!isSessionRole(role)) {
    console.error(`Invalid --role: ${role}. Must be one of: ${SESSION_ROLES.join(", ")}`);
    process.exit(1);
  }

  if (!isSessionEventType(eventType)) {
    console.error(
      `Invalid --event-type: ${eventType}. Must be one of: ${SESSION_EVENT_TYPES.join(", ")}`,
    );
    process.exit(1);
  }

  if (!isSessionContentType(contentType)) {
    console.error(
      `Invalid --content-type: ${contentType}. Must be one of: ${SESSION_CONTENT_TYPES.join(", ")}`,
    );
    process.exit(1);
  }

  // Content from --content flag or stdin (for hooks).
  let content = values.content as string | undefined;
  let sessionId = values["session-id"] as string | undefined;

  if (!content) {
    const stdin = await readStdin();
    if (stdin.trim()) {
      const extracted = extractContentFromHookPayload(stdin.trim());
      content = extracted.content;
      sessionId = sessionId ?? extracted.sessionId;
    }
  }

  if (!content) {
    console.error("No content provided. Use --content or pipe via stdin.");
    process.exit(1);
  }

  try {
    const outcome = await recordEvent({
      role,
      eventType,
      content,
      contentType,
      sessionId,
      speaker: (values.speaker as string | undefined) ?? null,
      dataDir: resolveUserPath(values.data as string),
    });

    if (outcome.kind === "inserted") {
      console.log(
        JSON.stringify({ event_id: outcome.event.id, sequence: outcome.event.sequence }),
      );
    } else if (outcome.kind === "held") {
      // Exit 0: a failing hook can block the client. The line is saved; it
      // reaches the store when a Facthouse that can change it next opens it.
      console.error(
        outcome.until === "limit-raised"
          ? `${outcome.reason} It is held on disk and added once the disk budget is raised.`
          : `${outcome.reason} This line is held until then.`,
      );
      console.log(JSON.stringify({ event_id: outcome.id, held: true }));
    } else {
      console.error(outcome.reason);
      console.log(JSON.stringify({ event_id: null, held: false }));
    }
  } catch (err: unknown) {
    console.error(errorMessage(err));
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error(errorMessage(err));
  process.exit(1);
});
