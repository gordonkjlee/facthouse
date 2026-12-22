/**
 * init CLI command — prepares a data directory for use.
 *
 * The server creates its data dir and schema on first boot anyway, so init is
 * not required to run Facthouse. What init adds is:
 *   1. A config.json written from the shipped defaults. Without it the defaults
 *      are invisible — users have no way to discover what's tunable (which
 *      intelligence provider runs, consolidation triggers, retention, ...).
 *   2. Explicit, verifiable setup: the database and schema are created now,
 *      surfacing problems (e.g. a missing native SQLite binary) at install time
 *      rather than on the first tool call from an AI client.
 *
 * Idempotent: safe to re-run. An existing config.json is preserved unless
 * `force` is set, so re-running never silently discards a user's settings.
 * Schema migrations are applied on every run.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeDatabase, type Dialect } from "../db/connection.js";
import { getSchemaVersion } from "../db/schema.js";
import { prepareStore, upgradeOutcome, upgradeStartLine } from "../db/store-open.js";
import { openStore, sqliteMemoryPath } from "../db/store.js";
import { ensureDomain } from "../db/domains.js";
import { ensureSelfEntity } from "../db/entities.js";
import {
  ConfigDocumentError,
  defaultServerConfig,
  loadShippedStoreConfig,
  readConfigDocument,
  storeConfigPath,
} from "../config.js";
import { probeCliProvider, type CliProbeResult } from "../intelligence/cli.js";
import { createEmbeddingProvider } from "../embedding/provider.js";
import {
  DEFAULT_MODEL as OLLAMA_DEFAULT_MODEL,
  ollamaHost,
  probeOllama,
} from "../embedding/ollama.js";
import { resolveSources } from "../sources/resolve.js";
import type { IntelligenceProviderType, EmbeddingConfig } from "../types/config.js";
import {
  CLI_NAME,
  DEFAULT_MCP_SERVER_NAME,
  SERVER_BIN,
  cliDataArg,
  envName,
  pathFreeCli,
} from "../identity.js";
import { defaultDataDir } from "../paths.js";
import {
  INIT_PROMPTS,
  applyInitOverlay,
  type InitOverlay,
} from "./init-knobs.js";

/**
 * How a client starts the server. `"npx"`: a pinned `npx -y @facthouse/mcp@x`
 * (no install needed; every config names its version). `"installed"`: the
 * `SERVER_BIN` that `npm install -g` put on PATH, with no version, so every
 * tool follows the installed package (`serverFollowsThisInstall`).
 */
export type ServerLaunch = "npx" | "installed";

/** Windows drive and UNC paths as JSON-friendly forward slashes. */
export function mcpSnippetEnvPath(dataDir: string): string {
  if (/^[A-Za-z]:[\\/]/.test(dataDir) || dataDir.startsWith("\\\\")) {
    return dataDir.replace(/\\/g, "/");
  }
  return dataDir;
}

/**
 * Render a copy-pasteable MCP client config block.
 *
 * Built via JSON.stringify rather than string interpolation: a Windows data dir
 * contains backslashes, which must be escaped to produce valid JSON. Drive and
 * UNC paths are emitted with forward slashes so a terminal wrap does not look
 * unquoted.
 *
 * @param spec     npm package spec, e.g. "@facthouse/mcp@0.3.0"
 * @param dataDir  when set, adds a FACTHOUSE_DATA env override (omit for the
 *                 default location, which needs no env entry)
 * @param indent   spaces to prefix each line with, for console output
 * @param name     MCP server key. A second store needs a second name —
 *                 two entries both called `facthouse` overwrite each other.
 * @param launch   `"installed"` runs `SERVER_BIN` with no version (follows the
 *                 global install); `spec` is then unused.
 */
export function mcpConfigSnippet(
  spec: string,
  dataDir?: string,
  indent = 2,
  name = DEFAULT_MCP_SERVER_NAME,
  launch: ServerLaunch = "npx",
): string {
  const entry: Record<string, unknown> =
    launch === "installed"
      ? { command: SERVER_BIN, args: [] }
      : { command: "npx", args: ["-y", spec] };
  if (dataDir) entry.env = { [envName("DATA")]: mcpSnippetEnvPath(dataDir) };
  const pad = " ".repeat(indent);
  return JSON.stringify({ mcpServers: { [name]: entry } }, null, 2)
    .split("\n")
    .map((l) => `${pad}${l}`)
    .join("\n");
}

/** Which shell a printed `claude mcp …` line is for. */
export type McpAddShell = "posix" | "gitbash" | "powershell";

/** Characters every shell reads literally, unquoted. */
const SHELL_SAFE = /^[A-Za-z0-9_./:=@+,-]+$/;

/**
 * Quote one argument for the shell that will read it. Allowlisted text stays
 * bare. Otherwise single quotes, which are literal in both families (no `$`,
 * backtick, `!`, glob or brace expansion): bash writes an embedded `'` as
 * `'\''`, PowerShell as `''`.
 */
export function shellQuote(value: string, shell: McpAddShell): string {
  if (SHELL_SAFE.test(value)) return value;
  if (shell === "powershell") return `'${value.replace(/'/g, "''")}'`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Which Claude Code profile a printed command must reach when the shell's own
 * profile is a different one: `{ dir }` sets `CLAUDE_CONFIG_DIR` to that
 * folder; `"default"` empties `CLAUDE_CONFIG_DIR` for that one command, which
 * Claude Code reads as the default profile (`~/.claude.json`). Setting it to
 * `~/.claude` instead would be a different profile: Claude Code would read and
 * write `~/.claude/.claude.json`, which the default profile never reads.
 */
export type ClaudeProfileTarget = { dir: string } | "default";

/**
 * Wrap one command so it runs against `profile`, for that command only.
 * POSIX / Git Bash: an assignment before the command; `CLAUDE_CONFIG_DIR=`
 * (empty) for the default profile. PowerShell has no per-command assignment:
 * save the variable in `$facthouseCfg`, set it (or set it to `$null`, which
 * removes it and is silent when it is already unset), run, and restore it.
 * Values are always single-quoted: PowerShell reads an unquoted right-hand
 * side as a command.
 */
function withProfile(
  command: string,
  profile: ClaudeProfileTarget | undefined,
  shell: McpAddShell,
): string {
  if (!profile) return command;
  if (shell === "powershell") {
    const change =
      profile === "default"
        ? "$env:CLAUDE_CONFIG_DIR=$null"
        : `$env:CLAUDE_CONFIG_DIR='${mcpSnippetEnvPath(profile.dir).replace(/'/g, "''")}'`;
    return `$facthouseCfg=$env:CLAUDE_CONFIG_DIR; ${change}; ${command}; $env:CLAUDE_CONFIG_DIR=$facthouseCfg`;
  }
  if (profile === "default") return `CLAUDE_CONFIG_DIR= ${command}`;
  return `CLAUDE_CONFIG_DIR='${mcpSnippetEnvPath(profile.dir).replace(/'/g, `'\\''`)}' ${command}`;
}

/**
 * The client's own first-party writer for a user-level registration:
 * `claude mcp add --scope user <name> [--env FACTHOUSE_DATA=…] -- npx -y "<spec>"`.
 * Printed by init, never run (Facthouse does not edit another tool's config).
 *
 * - The name comes before `--env` (the client's own example order): `--env`
 *   takes several values, so a name after it would be read as one.
 * - The package is quoted: PowerShell reads a bare `@facthouse` as a splat.
 * - Native Windows starts npx through `cmd /c`; Git Bash rewrites a bare `/c`
 *   into a drive path, so its line is `cmd //c`.
 * - `--env` only for a store other than the home default (same rule as the
 *   JSON snippet), with forward slashes, quoted per shell (`shellQuote`).
 * - `profile`: run against that Claude Code profile (`withProfile`,
 *   `claudeProfilesFor`).
 * - `launch: "installed"`: `-- mcp-server-facthouse` with no version, the
 *   same on every shell. No `cmd /c`: Claude Code 2.1.346 on Windows starts
 *   the npm `.cmd` shim bare and with `cmd /c` alike (both "Connected" in
 *   `claude mcp list`, scratch profile, 2026-12-13).
 */
export function claudeMcpAddCommand(
  spec: string,
  dataDir: string | undefined,
  name: string,
  shell: McpAddShell,
  profile?: ClaudeProfileTarget,
  launch: ServerLaunch = "npx",
): string {
  const env = dataDir
    ? ` --env ${shellQuote(`${envName("DATA")}=${mcpSnippetEnvPath(dataDir)}`, shell)}`
    : "";
  if (launch === "installed") {
    return withProfile(`claude mcp add --scope user ${name}${env} -- ${SERVER_BIN}`, profile, shell);
  }
  const launcher =
    shell === "gitbash" ? "cmd //c npx" : shell === "powershell" ? "cmd /c npx" : "npx";
  return withProfile(
    `claude mcp add --scope user ${name}${env} -- ${launcher} -y "${spec}"`,
    profile,
    shell,
  );
}

/** Undo or re-pin: `claude mcp add` refuses a name that already exists. */
export function claudeMcpRemoveCommand(
  name: string,
  shell: McpAddShell,
  profile?: ClaudeProfileTarget,
): string {
  return withProfile(`claude mcp remove --scope user ${name}`, profile, shell);
}

/**
 * Lines to print for one command per shell. Off Windows: the one line. On
 * Windows: a label on its own line and the command indented under it (so a
 * triple-click copies only the command), Git Bash then PowerShell; one
 * unlabelled line when both shells would get the same text.
 */
function shellLines(
  build: (shell: McpAddShell) => string,
  platform: NodeJS.Platform,
): string[] {
  if (platform !== "win32") return [build("posix")];
  const gitbash = build("gitbash");
  const powershell = build("powershell");
  if (gitbash === powershell) return [gitbash];
  return ["Git Bash:", `  ${gitbash}`, "PowerShell:", `  ${powershell}`];
}

export function claudeMcpAddLines(
  spec: string,
  dataDir: string | undefined,
  name: string,
  platform: NodeJS.Platform = process.platform,
  profile?: ClaudeProfileTarget,
  launch: ServerLaunch = "npx",
): string[] {
  return shellLines(
    (sh) => claudeMcpAddCommand(spec, dataDir, name, sh, profile, launch),
    platform,
  );
}

export function claudeMcpRemoveLines(
  name: string,
  platform: NodeJS.Platform = process.platform,
  profile?: ClaudeProfileTarget,
): string[] {
  return shellLines((sh) => claudeMcpRemoveCommand(name, sh, profile), platform);
}

function samePath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * The Claude Code profiles the done card registers in: each distinct
 * claude-code source home. `prefix` is set when the shell's own profile
 * (`CLAUDE_CONFIG_DIR`, else `~/.claude`) is a different folder, so the
 * printed command lands where the store copies from: `"default"` (empty the
 * variable for that command) for `~/.claude`, else `{ dir: home }`. No claude-code source
 * (record, Cursor, Grok): one entry with no prefix — the shell's profile.
 */
export function claudeProfilesFor(
  sources: readonly { kind: string; home?: string }[],
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
): Array<{ home?: string; prefix?: ClaudeProfileTarget }> {
  const expand = (p: string) =>
    path.resolve(p === "~" ? homedir : /^~[\\/]/.test(p) ? path.join(homedir, p.slice(2)) : p);
  const defaultProfile = path.join(homedir, ".claude");
  const fromEnv = env.CLAUDE_CONFIG_DIR?.trim();
  const shellProfile = fromEnv ? expand(fromEnv) : defaultProfile;
  const homes: string[] = [];
  for (const s of sources) {
    if (s.kind !== "claude-code" || !s.home) continue;
    const home = expand(s.home);
    if (!homes.some((h) => samePath(h, home))) homes.push(home);
  }
  if (homes.length === 0) return [{}];
  return homes.map((home) => {
    if (samePath(home, shellProfile)) return { home };
    return { home, prefix: samePath(home, defaultProfile) ? "default" : { dir: home } };
  });
}

/**
 * PreCompact command. Always `--data`: hooks do not see mcp.json env.
 * `pathFreeCli` quotes the package; `cliDataArg` uses forward slashes
 * and quotes spaces. JSON.stringify then escapes the command for the document.
 * `launch: "installed"`: the `facthouse` on PATH, no version, so the hook
 * follows the global install with everything else (and skips npx's ~1 s).
 */
export function precompactHookJson(
  spec: string,
  dataDir: string,
  indent = 2,
  launch: ServerLaunch = "npx",
): string {
  const argv = `notify compaction --data ${cliDataArg(dataDir)}`;
  const command = launch === "installed" ? `${CLI_NAME} ${argv}` : pathFreeCli(argv, spec);
  const pad = " ".repeat(indent);
  return JSON.stringify(
    {
      hooks: {
        PreCompact: [{ hooks: [{ type: "command", command }] }],
      },
    },
    null,
    2,
  )
    .split("\n")
    .map((l) => `${pad}${l}`)
    .join("\n");
}

export { DEFAULT_MCP_SERVER_NAME };

/**
 * MCP server key for a data directory. The default store is `facthouse`.
 * Any other directory gets a derived name so two snippets can share one
 * mcp.json. A non-default folder whose basename is `facthouse` is
 * `facthouse-store` so it cannot paste over the default key.
 */
export function mcpServerName(
  dataDir: string,
  defaultDir: string = defaultDataDir(),
): string {
  const resolved = path.resolve(dataDir);
  if (resolved === path.resolve(defaultDir)) return DEFAULT_MCP_SERVER_NAME;

  const base = path.basename(resolved).replace(/^\.+/, "");
  const sanitized =
    base.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase()
    || "store";

  if (sanitized === DEFAULT_MCP_SERVER_NAME) {
    return `${DEFAULT_MCP_SERVER_NAME}-store`;
  }
  if (sanitized.startsWith(`${DEFAULT_MCP_SERVER_NAME}-`)) return sanitized;
  return `${DEFAULT_MCP_SERVER_NAME}-${sanitized}`;
}

/**
 * Env is omitted only for the home default (`~/.facthouse`), never because
 * the name equals "facthouse". CLI walk-up is not this comparison — MCP
 * does not walk, so a project `.facthouse` must still set FACTHOUSE_DATA.
 */
export function mcpSnippetDataDir(
  dataDir: string,
  defaultDir: string = defaultDataDir(),
): string | undefined {
  return path.resolve(dataDir) === path.resolve(defaultDir) ? undefined : dataDir;
}

/**
 * Report what consolidation intelligence this store will actually get.
 *
 * The `cli` provider is the default, and when the CLI it shells out to is
 * missing every stage degrades to the heuristic provider. That provider stores
 * facts but extracts no entities and does no domain routing — deliberately, on
 * an engine that ships no vocabulary — so the server still boots, the tools
 * still answer, and the store quietly fills with flat facts. Nothing in the
 * product said which of the two you were getting.
 *
 * `init` is the right place to say it: it is the one moment the user is
 * watching setup output, and it is before any knowledge has been captured
 * against the wrong provider.
 *
 * @param provider the effective provider, after the env kill-switch is applied
 * @param probe    deferred so no subprocess runs unless `cli` is in play
 */
export function providerStatusLines(
  provider: IntelligenceProviderType,
  configPath: string,
  probe: () => CliProbeResult = () => probeCliProvider(),
): string[] {
  const file = path.resolve(configPath);
  if (provider !== "cli") {
    return [
      `Consolidation intelligence: ${provider}. Change it via intelligence.provider`,
      `in ${file}.`,
    ];
  }

  if (probe().available) {
    return [
      `Consolidation intelligence: the claude CLI (no API key needed) — found and`,
      `working. Set ${envName("PROVIDER")}=heuristic to turn the subprocess off.`,
    ];
  }

  return [
    `WARNING: the claude CLI was not found, so consolidation falls back to the`,
    `built-in heuristic. It stores facts, but extracts no entities and does`,
    `no domain routing — your knowledge graph will be flat.`,
    ``,
    `  To fix:  install the Claude Code CLI, or set intelligence.cli.command in`,
    `           ${file}, or point CLAUDE_CLI_PATH at the binary.`,
    `  To keep: set ${envName("PROVIDER")}=heuristic and this notice goes away.`,
  ];
}

/**
 * Report what semantic search this store will get.
 *
 * Same reasoning as `providerStatusLines`: the difference between "deliberately
 * keyword-only" and "configured but not working" is invisible from the outside,
 * and a store that thinks it has semantic search and does not will simply
 * return fewer results for ever without saying why.
 *
 * Off is a first-class answer here, not a warning. Keyword-only is the shipped
 * default and a legitimate choice — the failure worth shouting about is the
 * configured-but-unusable one.
 */
export async function embeddingStatusLines(
  config: EmbeddingConfig | undefined,
  configPath: string,
  env: NodeJS.ProcessEnv = process.env,
  probe: typeof probeOllama = probeOllama,
): Promise<string[]> {
  const file = path.resolve(configPath);
  const reasons: string[] = [];
  const provider = createEmbeddingProvider(config, {
    env,
    onUnavailable: (r) => reasons.push(r),
  });

  if (reasons.length > 0) {
    return [
      `WARNING: ${reasons[0]}.`,
      `Semantic search is off; search will match words rather than meanings.`,
      `Set the variable, or set embedding.provider to null in ${file} to`,
      `choose keyword-only deliberately.`,
    ];
  }

  if (!provider) {
    return [
      `Semantic search: off. Search matches words, not meanings — "shellfish"`,
      `finds a shellfish fact, "food" does not. Set embedding.provider in`,
      `${file} to "ollama" (local, no API key) or "voyage" (hosted) to`,
      `turn it on.`,
    ];
  }

  if (config?.provider === "ollama") {
    const probed = await probe(ollamaHost(config.host));
    const model = config.model ?? OLLAMA_DEFAULT_MODEL;
    const modelPresent = probed.models.some(
      (n) => n === model || n.startsWith(`${model}:`),
    );
    if (!probed.ok) {
      return [
        `WARNING: Ollama at ${probed.host} did not answer GET /api/tags (liveness only — this is not an embed).`,
        `Semantic search is off until it is running. embedding.provider is still "ollama" in ${file}.`,
      ];
    }
    if (!modelPresent) {
      return [
        `WARNING: Ollama at ${probed.host} is running, but ${model} is not in GET /api/tags.`,
        `Semantic search is off until you run: ollama pull ${model}`,
        `embedding.provider is still "ollama" in ${file}.`,
      ];
    }
  }

  return [
    `Semantic search: on, via ${config?.provider} (${provider.model}). Facts are`,
    `embedded at consolidation, so an existing store fills in on the next run.`,
  ];
}

export function appendCaptureRecipe(
  sources: unknown,
  opts: {
    captureAskedAndEmpty?: boolean;
    captureSkippedCwd?: boolean;
    dataDir: string;
    /** First-run done card: next command only, no mix/record warnings. */
    brief?: boolean;
  },
): string[] {
  if (opts.captureSkippedCwd) {
    return [INIT_PROMPTS.cwdSkipped(opts.dataDir)];
  }
  if (opts.captureAskedAndEmpty) {
    return [INIT_PROMPTS.captureDeclined];
  }
  const status = sourcesStatusLines(sources, opts.dataDir, opts.brief);
  if (opts.brief) return status;
  try {
    if (resolveSources(sources).length > 0) {
      return [...status, INIT_PROMPTS.mixCopyRecord];
    }
  } catch {
    return status;
  }
  return status;
}

/**
 * Report whether this store will copy Claude Code transcripts.
 *
 * Empty `sources` is the shipped default and means copy is off. Init writes
 * that empty list so the knob is visible. Facts still get in via
 * `capture_fact` until a source is named — that is the sentence a silent
 * `--yes` run must print, or it reads like copy is required.
 */
export function sourcesStatusLines(
  sources: unknown,
  dataDir: string,
  brief?: boolean,
): string[] {
  let n: number;
  try {
    n = resolveSources(sources).length;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [`Capture: config.sources is invalid — ${message}`];
  }
  if (n === 0) {
    return [
      `Capture: copy is off. capture_fact is how facts get in.`,
      `Transcripts: ${INIT_PROMPTS.copyRecipe}`,
    ];
  }
  const next = `Capture: ${n} source${n === 1 ? "" : "s"}. ${INIT_PROMPTS.copyNext(dataDir)}`;
  if (brief) return [next];
  return [next, INIT_PROMPTS.copyStorewide];
}

export interface InitArgs {
  /** Absolute path to the data directory (tilde already resolved). */
  dataDir: string;
  /** Overwrite an existing config.json with defaults. Default false. */
  force?: boolean;
  /** Narrow overlay applied when writing config.json. Preserve ignores it. */
  overlay?: InitOverlay;
  /** Process environment. Tests pass a clean object so a developer's store env cannot leak. */
  env?: NodeJS.ProcessEnv;
}

export interface InitResult {
  dataDir: string;
  dbPath: string;
  configPath: string;
  /** sqlite or postgres. Postgres does not create `memory.db`. */
  dialect: Dialect;
  /** The data directory did not exist and was created. */
  createdDataDir: boolean;
  /** config.json was written (false when it existed and force wasn't set). */
  wroteConfig: boolean;
  /** config.json already existed and was left untouched. */
  configPreserved: boolean;
  /** Schema version after migrations. */
  schemaVersion: number;
}

/**
 * Create (or update) a data directory: database + schema + default config.
 */
/** Existing `config.json` must parse, or init is lying. `--force` may replace. */
export function assertExistingConfigReadable(dataDir: string, force: boolean): void {
  if (force) return;
  const configPath = storeConfigPath(dataDir);
  if (!existsSync(configPath)) return;
  try {
    readConfigDocument(dataDir);
  } catch (err) {
    if (err instanceof ConfigDocumentError) {
      throw new ConfigDocumentError(err.code, INIT_PROMPTS.configMalformed);
    }
    throw err;
  }
}

export async function initDataDir(args: InitArgs): Promise<InitResult> {
  const { dataDir, force = false, overlay, env = process.env } = args;

  // A file that does not parse is not "settings to preserve". Swallowing it
  // prints a success card while the process runs shipped defaults. --force
  // replaces; otherwise refuse, same as `facthouse settings`.
  assertExistingConfigReadable(dataDir, force);
  const configPath = storeConfigPath(dataDir);

  // Refuse an unknown engine or postgres without a URL *before* mkdir/open —
  // otherwise a postgres config still creates memory.db and we have failed open.
  const effective = loadShippedStoreConfig(dataDir, env);

  const createdDataDir = !existsSync(dataDir);
  mkdirSync(dataDir, { recursive: true });

  // Resolve the vocabulary to seed from the effective config — an existing
  // config.json (a user may have added their own domains) or the shipped
  // defaults. Read before the config is written so a first run seeds exactly
  // what it is about to write.
  const seedDomains = effective.domains ?? [];

  // Create or upgrade the database through the one store-open path: an
  // existing older store is backed up and upgraded; one this Facthouse may not
  // change is refused (init writes to it).
  // Postgres: tables live at FACTHOUSE_POSTGRES_URL; memory.db is not created.
  const dbPath = sqliteMemoryPath(dataDir);
  const db = await openStore(dataDir, effective, env);
  let schemaVersion: number;
  try {
    const state = await prepareStore(db, dataDir, {
      purpose: "write",
      audience: "cli",
      onUpgradeStart: (info) => process.stderr.write(`${upgradeStartLine(info)}\n`),
    });
    // Another process may have finished the upgrade this open started.
    for (const line of upgradeOutcome(state, "inline").lines) process.stderr.write(`${line}\n`);
    if (state.mode !== "write") {
      throw new Error(state.message ?? "This Facthouse cannot change this store.");
    }
    schemaVersion = await getSchemaVersion(db);
    // Seed the domain vocabulary the config declares. The table previously
    // started empty and stayed empty until the first fact integrated, so the
    // earliest facts had no existing vocabulary to be routed against — the
    // point at which consistent routing matters most. ensureDomain is
    // idempotent, so re-running init is safe.
    for (const domain of seedDomains) {
      await ensureDomain(db, domain.name, domain.subdomains);
    }
    // The user's own entity, nameless until a fact says otherwise. Created here
    // rather than on first use so that the very first fact captured can already
    // be marked as being about them — there is no window in which facts arrive
    // with nowhere to anchor. Idempotent, so re-running init is safe.
    await ensureSelfEntity(db);
  } finally {
    await closeDatabase(db);
  }

  // Write defaults only when absent (or forced) — never clobber user settings.
  const configExisted = existsSync(configPath);
  const wroteConfig = !configExisted || force;
  if (wroteConfig) {
    const toWrite = applyInitOverlay(defaultServerConfig(), overlay ?? {});
    writeFileSync(
      configPath,
      JSON.stringify(toWrite, null, 2) + "\n",
      "utf-8",
    );
  }

  return {
    dataDir,
    dbPath,
    configPath,
    dialect: db.dialect,
    createdDataDir,
    wroteConfig,
    configPreserved: configExisted && !force,
    schemaVersion,
  };
}
