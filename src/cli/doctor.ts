/**
 * `facthouse doctor`: which tools on this machine use Facthouse, which
 * version each pins, which store each uses, and what is out of step; and how
 * each store's extract is doing (model health): the last run, a failing
 * streak, quarantined chunks and lines waiting, and with `--online` whether
 * the local model host answers, has the configured models and what it has
 * loaded where (GPU or CPU).
 *
 * Read-only by construction. It never runs a migration, never writes a file
 * or a store, never spends a model call, and touches the network only with
 * `--online` (and then only reads: it never loads, unloads or runs a model,
 * and never changes the host). Client config files hold other servers' settings and secrets:
 * from those files doctor prints only the matched Facthouse entry's client,
 * scope, pin and resolved store, and never a parser error (which can quote
 * neighbouring text).
 */
import { DEFAULT_READ_SCOPE, READ_SCOPES, isReadScope } from "../intelligence/read-scope.js";
import { displayUrl } from "../redact-url.js";
import { DatabaseSync } from "node:sqlite";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { SCHEMA_VERSION } from "../db/schema-version.js";
import { SQLITE_BUSY_TIMEOUT_MS } from "../db/connection.js";
import { heldEventCounts } from "../db/held-events.js";
import {
  DEFAULT_DATA_DIRNAME,
  NPM_PACKAGE,
  envName,
  storeCommand,
} from "../identity.js";
import { CONFIG_FILENAME, defaultServerConfig, mergeConfig, storeConfigPath } from "../config.js";
import {
  CLI_FALLBACK_SENTENCE,
  EXTRACT_FAILING_RUNS,
  LINES_KEPT_SENTENCE,
  META_EXTRACT_HEALTH,
  BACKLOG_NOT_MEASURED,
  META_EXTRACT_BACKLOG,
  META_EXTRACT_LAST_RUN,
  backlogEstimateHours,
  estimateWords,
  oldestWaitingWords,
  healthDate,
  parseExtractBacklog,
  parseExtractHealth,
  parseExtractLastRun,
  type ExtractLastRun,
} from "../db/extract-health.js";
import { EXTRACT_WATERMARK_JOIN } from "../db/extract-watermarks.js";
import {
  ABOVE_MARK_SQL,
  SKIPPED_BEFORE_SQL,
  SKIPPED_LINES_SQL,
  WAITING_SQL,
} from "../db/extract-skips.js";
import { count } from "./plural.js";
import {
  QUARANTINED_EVENT_SQL,
  SET_ASIDE_CHUNKS_COUNT_SQL,
  SET_ASIDE_LINE_SQL,
} from "../db/extract-quarantine.js";
import {
  hostRoot,
  httpBaseUrlOf,
  httpModelOf,
  ollamaModelKey,
  ollamaProcessor,
  totalCuts,
  WINDOW_SOURCE_WORDS,
  type OllamaRunningRow,
} from "../intelligence/http.js";
import { ollamaHostRead, type OllamaHostRead } from "../intelligence/ollama-check.js";
import { resolveStageProviderType, stageModelLabel } from "../intelligence/stage-router.js";
import { resolveEmbeddingProviderType } from "../embedding/provider.js";
import { DEFAULT_MODEL as OLLAMA_DEFAULT_EMBED_MODEL, ollamaHost } from "../embedding/ollama.js";
import { DEFAULT_MODEL as VOYAGE_DEFAULT_EMBED_MODEL } from "../embedding/voyage.js";
import {
  HTTP_EXTRACT_MIN_WINDOW,
  HTTP_WELL_KNOWN_BASE_URLS,
  type IntelligenceStageName,
  type ServerConfig,
} from "../types/config.js";
import type { ExtractWindowSource } from "../intelligence/types.js";
import { contextFixLine } from "./init-knobs.js";
import { quarantineValue, retryQuarantineCommand } from "./query.js";

// ---------------------------------------------------------------------------
// Store format by release
// ---------------------------------------------------------------------------

/**
 * The first release that wrote each store format (`PRAGMA user_version`),
 * read from the release tags. A pin speaks the format of the newest entry at
 * or below it. Add an entry when a release changes the format; versions after
 * the last entry and below this command line's own version are unknown unless
 * no format change has happened since (see `formatForVersion`).
 */
export const STORE_FORMAT_BY_RELEASE: readonly (readonly [string, number])[] = [
  ["0.0.2", 1],
  ["0.0.7", 2],
  ["0.1.0", 4],
  ["0.2.0", 7],
  ["0.7.0", 8],
  ["0.10.0", 9],
  ["0.11.0", 10],
  ["0.15.0", 11],
  ["0.16.0", 12],
  ["0.17.0", 13],
  ["0.19.0", 17],
  ["0.22.0", 18],
  ["0.23.0", 22],
  ["0.25.0", 23],
  ["0.26.0", 24],
  ["0.34.0", 25],
  ["0.35.1", 26],
  ["0.38.0", 27],
  ["0.40.0", 28],
  ["0.41.0", 29],
  ["0.45.0", 30],
  ["0.46.0", 31],
  ["0.48.0", 33],
  ["0.51.0", 35],
  ["0.52.0", 36],
  ["0.60.0", 37],
];

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** An exact x.y.z version (pre-release allowed). Ranges and tags are not. */
export function parseVersion(v: string): { nums: number[]; pre: string[] } | null {
  const m = VERSION_RE.exec(v.trim());
  if (!m) return null;
  return {
    nums: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split(".") : [],
  };
}

export function isExactVersion(v: string): boolean {
  return parseVersion(v) !== null;
}

/**
 * A total order. Exact versions follow semver precedence (a pre-release sorts
 * below its release; identifiers compare numerically, then as text). Anything
 * that is not an exact version sorts below every exact one, and those compare
 * as text, so a sort never depends on input order.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) {
    if (pa) return 1;
    if (pb) return -1;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i]! < pb.nums[i]! ? -1 : 1;
  }
  if (pa.pre.length === 0 || pb.pre.length === 0) {
    if (pa.pre.length === pb.pre.length) return 0;
    return pa.pre.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (nx !== null) return -1;
    else if (ny !== null) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** The first release known to write at least this format, or null. */
export function firstReleaseForFormat(
  format: number,
  cliVersion: string | null,
  schemaVersion: number = SCHEMA_VERSION,
): string | null {
  for (const [release, f] of STORE_FORMAT_BY_RELEASE) {
    if (f >= format) return release;
  }
  return cliVersion && schemaVersion >= format ? cliVersion : null;
}

/**
 * The store format a release writes, or null when this command line cannot
 * know (a version newer than itself, or between the last table entry and
 * itself after a format change it has not recorded).
 */
export function formatForVersion(
  version: string,
  cliVersion: string | null,
  schemaVersion: number = SCHEMA_VERSION,
): number | null {
  if (!parseVersion(version)) return null;
  if (cliVersion && compareVersions(version, cliVersion) === 0) return schemaVersion;
  if (cliVersion && compareVersions(version, cliVersion) > 0) return null;
  const last = STORE_FORMAT_BY_RELEASE[STORE_FORMAT_BY_RELEASE.length - 1]!;
  if (compareVersions(version, last[0]) > 0) {
    return last[1] === schemaVersion ? schemaVersion : null;
  }
  let found: number | null = null;
  for (const [release, format] of STORE_FORMAT_BY_RELEASE) {
    if (compareVersions(version, release) >= 0) found = format;
    else break;
  }
  return found;
}

// ---------------------------------------------------------------------------
// Context (injectable: tests use synthetic homes, never the real machine)
// ---------------------------------------------------------------------------

export interface StoreProbe {
  provider: "sqlite" | "postgres";
  /** No `memory.db` (or no folder). */
  missing?: boolean;
  /** The database could not be opened or read; the reason is not printed raw. */
  unreadable?: boolean;
  schema?: number;
  minWriteSchema?: number;
  sizeBytes?: number;
  backups?: number;
  /** Lines a hook held in the store's `held` folder, waiting to be added. */
  held?: number;
  /** Held files set aside unread (`.bad` / `.tmp`). */
  heldSetAside?: number;
  /**
   * Node too old to open read-only, and a leftover log was present: closing
   * the probe may have folded the log into the store file.
   */
  logMayFold?: boolean;
  /** Copy sources from config.json, as written. */
  sources?: { kind: string; home: string; cwd?: string }[];
  /** The models this store's config.json names (read from the file; no network). */
  models?: StoreModels;
  /** How extract is doing, read from the store (SQLite only; never a model call). */
  extract?: StoreExtractFacts;
}

/** The models a store's config names, as this shell would resolve them. */
export interface StoreModels {
  /** `provider/model` extract runs on (`http/qwen2.5:7b`, `cli/haiku`). */
  extract: string;
  /**
   * Chat models on an HTTP host (a local model), one entry per host and model,
   * with the steps that use it. `model` null: none pinned (the host's only
   * chat model is used). The URL never carries a user name or password.
   */
  chat: { base_url: string; model: string | null; stages: string[] }[];
  /** The embedding model, when semantic search is on. `host` for Ollama only. */
  embedding?: { provider: string; model: string; host?: string };
  /** `extraction.read` as written, only when it is not a read scope (it reads as the default). */
  extract_read_unknown?: string;
}

/** Extract facts from the store itself. Absent fields: nothing to report, or an older store. */
export interface StoreExtractFacts {
  /** Lines copied and not yet extracted. */
  waiting?: number;
  /** Chunks set aside after failing twice; their lines are kept. */
  quarantined?: { chunks: number; lines: number };
  /** Extract has failed in this many runs in a row (only from `EXTRACT_FAILING_RUNS`). */
  failing?: { since: string; runs: number; kind: string; detail: string; switched_to: "cli" | null };
  /** The last run that made extract calls (display only). */
  last_run?: ExtractLastRun;
  /** Said time of the oldest waiting line, from the backlog cache; null when not measured yet. */
  oldest_waiting_at?: string | null;
  /** When the backlog cache was written; null when never. */
  as_of?: string | null;
  /** Hours to read the waiting lines at the last run's pace; null when there is no basis. */
  estimate_hours?: number | null;
  /** Lines skipped by the person's choice of history window (format 37 on). */
  skipped_by_choice?: { lines: number; before: string };
}

export interface DoctorContext {
  home: string;
  env: Record<string, string | undefined>;
  cwd: string;
  platform: NodeJS.Platform;
  /** This command line's own version. */
  cliVersion: string | null;
  /** The store this command line resolves to (`--data` or its default). */
  cliStore: string;
  readText(p: string): string | null;
  isDir(p: string): boolean;
  listDir(p: string): string[];
  probeStore(dir: string): StoreProbe;
  /** Latest published version, only with `--online`. */
  fetchLatest?: () => Promise<string | null>;
  /** Read-only questions to a local model host (Ollama), only with `--online`. */
  ollama?: OllamaHostRead;
  /** Wait before the one retry of a file that did not parse. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * The globally installed Facthouse this shell would run (`mcp-server-facthouse`,
   * `facthouse` on PATH). Undefined: not resolved; tools that follow the install
   * are then reported without a version.
   */
  installed?: InstalledFacthouse;
}

export interface InstalledFacthouse {
  /** The installed package's version; null when the command is on PATH but its package.json was not found. */
  version: string | null;
  /** The PATH folder the command was found in; null when none was found. */
  binDir: string | null;
  /** The `mcp` command in that folder belongs to Facthouse (only known on Windows, from the npm shim). */
  mcpIsFacthouse: boolean;
}

/**
 * Find the Facthouse this shell would run from PATH: the first folder with a
 * `facthouse` or `mcp-server-facthouse` command, then its package.json in npm's
 * global layout (`<prefix>/node_modules/...` on Windows, `<prefix>/lib/node_modules/...`
 * elsewhere). Reads only those files.
 */
export function resolveInstalled(
  ctx: Pick<DoctorContext, "env" | "platform" | "readText" | "home">,
): InstalledFacthouse {
  const win = ctx.platform === "win32";
  const raw = ctx.env.PATH ?? ctx.env.Path ?? "";
  const dirs = raw.split(win ? ";" : ":").map((d) => d.trim()).filter(Boolean);
  const exts = win ? [".cmd", ".ps1", ".exe", ""] : [""];
  const found = (dir: string, name: string): string | null => {
    for (const e of exts) {
      const f = join(normPath(dir, ctx.home), name + e);
      const text = ctx.readText(f);
      if (text !== null) return text;
    }
    return null;
  };
  for (const d of dirs) {
    const dir = normPath(d, ctx.home);
    if (found(dir, "facthouse") === null && found(dir, "mcp-server-facthouse") === null) continue;
    const pkgPaths = win
      ? [join(dir, "node_modules", "@facthouse", "mcp", "package.json")]
      : [
          join(dir, "..", "lib", "node_modules", "@facthouse", "mcp", "package.json").replace(/\/[^/]+\/\.\.\//, "/"),
          join(dir, "node_modules", "@facthouse", "mcp", "package.json"),
        ];
    let version: string | null = null;
    for (const pp of pkgPaths) {
      const text = ctx.readText(pp);
      if (text === null) continue;
      try {
        const v = (JSON.parse(text.replace(/^\uFEFF/, "")) as { version?: unknown }).version;
        if (typeof v === "string" && isExactVersion(v)) version = v.replace(/^v/, "");
      } catch {
        // Unreadable package.json: version unknown.
      }
      break;
    }
    const mcp = win ? found(dir, "mcp") : null;
    return { version, binDir: dir, mcpIsFacthouse: !!mcp && /@facthouse[\\/]mcp/i.test(mcp) };
  }
  return { version: null, binDir: null, mcpIsFacthouse: false };
}

/** Forward slashes, no trailing slash, `~` expanded. Comparison key adds case folding on Windows. */
export function normPath(p: string, home: string): string {
  let s = p.trim();
  if (s === "~" || s.startsWith("~/") || s.startsWith("~\\")) s = home + s.slice(1);
  s = s.replace(/\\/g, "/");
  const unc = s.startsWith("//");
  s = s.replace(/\/+/g, "/");
  if (unc) s = "/" + s;
  if (s.length > 1 && s.endsWith("/") && !/^[A-Za-z]:\/$/.test(s)) s = s.slice(0, -1);
  return s;
}

function join(...parts: string[]): string {
  return parts.join("/").replace(/\\/g, "/").replace(/\/+/g, "/");
}

function pathKey(p: string, ctx: Pick<DoctorContext, "home" | "platform">): string {
  const n = normPath(p, ctx.home);
  return ctx.platform === "win32" || /^[A-Za-z]:\//.test(n) ? n.toLowerCase() : n;
}

function isUncOrWsl(p: string): boolean {
  const s = p.replace(/\\/g, "/");
  return s.startsWith("//") || /^\/\/wsl/i.test(s) || /wsl\$|wsl\.localhost/i.test(s);
}

// ---------------------------------------------------------------------------
// Registrations
// ---------------------------------------------------------------------------

export type ClientId =
  | "claude-code"
  | "cursor"
  | "claude-desktop"
  | "vscode"
  | "copilot"
  | "windsurf";

const CLIENT_LABEL: Record<ClientId, string> = {
  "claude-code": "Claude Code",
  cursor: "Cursor",
  "claude-desktop": "Claude Desktop",
  vscode: "VS Code",
  copilot: "Copilot",
  windsurf: "Windsurf",
};

/** Named so "not used" is never claimed beyond what was checked. */
export const CLIENTS_NOT_CHECKED =
  "Grok Build's own settings, Codex, Gemini CLI, Zed, Continue and JetBrains";

export type Scope = "user" | "local" | "project" | "plugin" | "app";

/**
 * `pinned`: an exact version. `range`: a range or tag (`^0.51.0`, `next`),
 * which can change without the person choosing. `unpinned`: no version, or
 * `latest`.
 */
export type PinKind = "pinned" | "range" | "unpinned" | "global-install" | "local-build";

/**
 * Where a registration's store comes from. `default` and `inherited` depend
 * on the environment the client starts the server with, which doctor can only
 * approximate with its own.
 */
export type StoreFrom = "entry" | "inherited" | "default" | "nearest" | "cli-default";

export type StoreRef =
  | { kind: "sqlite"; dir: string; from: StoreFrom }
  | { kind: "postgres"; url: string; from: StoreFrom }
  /** A relative `--data` / FACTHOUSE_DATA: it resolves against the server's working folder, which doctor cannot know. */
  | { kind: "relative"; path: string };

export interface Registration {
  client: ClientId;
  scope: Scope;
  /** The config file the entry came from. */
  file: string;
  /** Claude Code local / project scope: the project folder. */
  project?: string;
  /** Server name in that file. */
  name: string;
  /** How it is launched, e.g. `npx`, `cmd /c npx`, `pnpm dlx`. */
  shape: string;
  pinKind: PinKind;
  /** The version or range as written; null when unpinned or not a package. */
  pin: string | null;
  /** An old package or binary name (`@factmem/mcp`, `mcp-server-openmemory`). */
  legacy?: string;
  store: StoreRef;
  /**
   * Set when doctor cannot tell whether the client runs this entry (a plugin
   * whose on/off state it cannot read, a project server not yet approved).
   * Such entries are listed, never counted as a running pin.
   */
  mayBeInactive?: string;
  /** A hook command rather than an MCP server entry. */
  kind?: "server" | "hook";
  /** Claude Code: the profile (config folder) this entry was read through. */
  profile?: string;
}

interface ServerEntry {
  command?: unknown;
  args?: unknown;
  env?: unknown;
}

const PACKAGE_RE = /^(@facthouse\/mcp|@factmem\/mcp|@openmem\/mcp)(?:@(.+))?$/i;
const GLOBAL_BIN_RE = /(?:^|[\\/])(mcp-server-(?:facthouse|factmem|openmemory))(?:\.cmd|\.ps1|\.exe)?$/i;
const LOCAL_BUILD_RE = /(?:facthouse|factmem|openmemory)[^\s]*[\\/]dist[\\/](?:cli[\\/])?index\.js$/i;
/** The globally installed package's entry points (not an npx cache copy). */
const INSTALLED_ENTRY_RE = /node_modules[\\/]@facthouse[\\/]mcp[\\/]dist[\\/](?:cli[\\/])?index\.js$/i;

function baseCommand(cmd: string): string {
  const b = cmd.replace(/\\/g, "/").split("/").pop() ?? cmd;
  return b.replace(/\.(cmd|exe|ps1|bat)$/i, "").toLowerCase();
}

function isAbsoluteish(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\") || p === "~" || /^~[\\/]/.test(p);
}

/**
 * Classify one server entry. Null when it does not launch Facthouse.
 * `inherited` is the environment the server would inherit when the entry sets
 * no store of its own: doctor's own, the nearest it can know.
 */
export function matchEntry(
  entry: ServerEntry,
  home: string,
  inherited: Record<string, string | undefined> = {},
  opts: { hook?: boolean; mcpIsFacthouse?: boolean } = {},
): Omit<Registration, "client" | "scope" | "file" | "name" | "project" | "mayBeInactive" | "kind" | "profile"> | null {
  if (!entry || typeof entry !== "object") return null;
  const command = typeof entry.command === "string" ? entry.command : "";
  const args = Array.isArray(entry.args)
    ? entry.args.filter((a): a is string => typeof a === "string")
    : [];
  const tokens = [command, ...args].map((t) => {
    const bare = t.trim().replace(/^["']|["']$/g, "");
    return bare.startsWith("--package=") ? bare.slice("--package=".length) : bare;
  });
  let pinKind: PinKind | null = null;
  let pin: string | null = null;
  let legacy: string | undefined;
  // The command position: the first token, or the one after `cmd /c`.
  const lead = (() => {
    const b0 = baseCommand(tokens[0] ?? "");
    if (b0 === "cmd" && /^\/{1,2}c$/i.test(tokens[1] ?? "")) return 2;
    return 0;
  })();
  for (const [i, t] of tokens.entries()) {
    const m = PACKAGE_RE.exec(t);
    if (m) {
      const name = m[1]!.toLowerCase();
      if (name !== NPM_PACKAGE) legacy = name;
      const spec = m[2]?.trim();
      if (!spec || spec.toLowerCase() === "latest") pinKind = "unpinned";
      else if (isExactVersion(spec)) {
        pinKind = "pinned";
        pin = spec.replace(/^v/, "");
      } else {
        pinKind = "range";
        pin = spec;
      }
      break;
    }
    const bin = GLOBAL_BIN_RE.exec(t);
    if (bin) {
      pinKind = "global-install";
      if (bin[1]!.toLowerCase() !== "mcp-server-facthouse") legacy = bin[1]!.toLowerCase();
      break;
    }
    if (INSTALLED_ENTRY_RE.test(t) && !/[\\/]_npx[\\/]/i.test(t)) {
      pinKind = "global-install";
      break;
    }
    if (LOCAL_BUILD_RE.test(t)) {
      pinKind = "local-build";
      break;
    }
    if (i === lead) {
      const b = baseCommand(t);
      // A hook runs the installed command line; old installs named it differently.
      if (opts.hook && (b === "facthouse" || b === "factmem" || b === "openmemory")) {
        pinKind = "global-install";
        if (b !== "facthouse") legacy = b;
        break;
      }
      // `mcp` is a generic name: only Facthouse's when the installed shim says so.
      if (b === "mcp" && opts.mcpIsFacthouse) {
        pinKind = "global-install";
        break;
      }
    }
  }
  if (!pinKind) return null;

  const base = baseCommand(command);
  const lowerArgs = args.map((a) => baseCommand(a));
  let shape = base || "unknown";
  if (base === "cmd" && lowerArgs.includes("npx")) shape = "cmd /c npx";
  else if (base === "pnpm" && args.includes("dlx")) shape = "pnpm dlx";
  else if (pinKind === "global-install") shape = base === "cmd" ? "cmd /c (installed command)" : "installed command";
  else if (pinKind === "local-build") shape = "node (local build)";

  const env =
    entry.env && typeof entry.env === "object"
      ? (entry.env as Record<string, unknown>)
      : {};
  const own = (k: string): string | undefined => {
    const v = env[k];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };
  const outer = (k: string): string | undefined => {
    const v = inherited[k];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };
  const dataIdx = args.findIndex((a) => a === "--data");
  const dataArg =
    dataIdx >= 0 && args[dataIdx + 1]
      ? args[dataIdx + 1]
      : args.find((a) => a.startsWith("--data="))?.slice("--data=".length);

  const storageOwn = own(envName("STORAGE"));
  const storage = storageOwn ?? outer(envName("STORAGE"));
  let store: StoreRef;
  if (storage === "postgres") {
    const url = own(envName("POSTGRES_URL")) ?? outer(envName("POSTGRES_URL")) ?? "";
    store = { kind: "postgres", url: redactUrl(url), from: storageOwn ? "entry" : "inherited" };
  } else {
    const chosen: [string, StoreFrom] | undefined = dataArg
      ? [dataArg, "entry"]
      : own(envName("DATA"))
        ? [own(envName("DATA"))!, "entry"]
        : outer(envName("DATA"))
          ? [outer(envName("DATA"))!, "inherited"]
          : undefined;
    if (chosen && !isAbsoluteish(chosen[0])) {
      store = { kind: "relative", path: chosen[0] };
    } else if (chosen) {
      store = { kind: "sqlite", dir: normPath(chosen[0], home), from: chosen[1] };
    } else {
      store = { kind: "sqlite", dir: join(home, DEFAULT_DATA_DIRNAME), from: "default" };
    }
  }
  return { shape, pinKind, pin, ...(legacy ? { legacy } : {}), store };
}

/**
 * A Postgres URL reduced to scheme, host, port and database. User, password
 * and the whole query string (which can carry `password=`, `sslpassword=`,
 * key paths) are dropped. Empty → "(no URL set)".
 */
export function redactUrl(url: string): string {
  if (!url) return "(no URL set)";
  try {
    const u = new URL(url);
    if (!u.hostname) return "(URL not shown)";
    const db = u.pathname.split("/").filter(Boolean)[0];
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}${db ? `/${db}` : ""}`;
  } catch {
    return "(URL not shown)";
  }
}

/**
 * JSON with comments and trailing commas (VS Code and others accept both).
 * Strips `//` and block comments and a comma before `}` or `]`, all outside
 * strings. Returns plain JSON text; never throws.
 */
export function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === "\\" && i + 1 < text.length) {
        out += text[++i];
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      out += " ";
    } else {
      out += c;
    }
  }
  // Trailing commas, now that comments are gone (still string-aware).
  let result = "";
  inString = false;
  for (let i = 0; i < out.length; i++) {
    const c = out[i]!;
    if (inString) {
      result += c;
      if (c === "\\" && i + 1 < out.length) result += out[++i];
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      result += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j]!)) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    result += c;
  }
  return result;
}

/** Read a JSON (or JSONC) object; null when missing or unparseable (never the parser's message). */
async function readJson(
  p: string,
  ctx: DoctorContext,
  unreadable: string[],
): Promise<Record<string, unknown> | null> {
  const first = ctx.readText(p);
  if (first === null) return null;
  const parse = (raw: string): Record<string, unknown> | null => {
    const text = raw.replace(/^\uFEFF/, "");
    for (const candidate of [text, stripJsonc(text)]) {
      try {
        const v = JSON.parse(candidate);
        return v && typeof v === "object" && !Array.isArray(v)
          ? (v as Record<string, unknown>)
          : null;
      } catch {
        // Try the next form.
      }
    }
    return null;
  };
  const once = parse(first);
  if (once) return once;
  // A client may be mid-write: one retry.
  await (ctx.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(150);
  const second = ctx.readText(p);
  const twice = second === null ? null : parse(second);
  if (!twice) unreadable.push(p);
  return twice;
}

function serversOf(doc: Record<string, unknown> | null): Record<string, ServerEntry> {
  if (!doc) return {};
  const out: Record<string, ServerEntry> = {};
  for (const key of ["mcpServers", "servers"]) {
    const block = doc[key];
    if (block && typeof block === "object" && !Array.isArray(block)) {
      Object.assign(out, block as Record<string, ServerEntry>);
    }
  }
  return out;
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** Project folders checked for a `.mcp.json`, at most. */
export const MAX_PROJECTS_CHECKED = 50;

export interface Discovery {
  registrations: Registration[];
  /** Config files that exist but did not parse. */
  unreadable: string[];
  /** Project folders listed by Claude Code that were not checked (cap, UNC/WSL, missing). */
  projectsSkipped: number;
  checkedFiles: number;
  /** The Claude Code profiles read, with why each was checked. */
  profiles: ClaudeProfile[];
  /** Hook commands that mention Facthouse but could not be read as one launch. */
  hooksNotUnderstood: number;
}

/** A Claude Code configuration folder and the state file that holds its user and local servers. */
export interface ClaudeProfile {
  dir: string;
  stateFile: string;
  /** Why doctor read it: this shell's CLAUDE_CONFIG_DIR / the default, or a store that copies it. */
  why: string[];
}

/**
 * The profiles to check: this shell's (CLAUDE_CONFIG_DIR, else ~/.claude), plus
 * every Claude Code home a store copies. A person whose sessions run under
 * another profile would otherwise read as "not approved" and "unused".
 */
export function claudeProfilesFor(
  ctx: Pick<DoctorContext, "env" | "home" | "platform">,
  copied: { home: string; store: string }[],
): ClaudeProfile[] {
  const home = normPath(ctx.home, ctx.home);
  const defaultDir = join(home, ".claude");
  // Claude Code keeps the default profile's state in ~/.claude.json, and any
  // profile named by a non-empty CLAUDE_CONFIG_DIR (even ~/.claude) in
  // <dir>/.claude.json. A copied ~/.claude is the default profile.
  const isDefaultDir = (dir: string) => pathKey(dir, ctx) === pathKey(defaultDir, ctx);
  const set = ctx.env.CLAUDE_CONFIG_DIR?.trim();
  const out: ClaudeProfile[] = [
    set
      ? { dir: normPath(set, home), stateFile: join(normPath(set, home), ".claude.json"), why: ["this shell's CLAUDE_CONFIG_DIR"] }
      : { dir: defaultDir, stateFile: join(home, ".claude.json"), why: ["the default profile"] },
  ];
  for (const c of copied) {
    const dir = normPath(c.home, home);
    const stateFile = isDefaultDir(dir) ? join(home, ".claude.json") : join(dir, ".claude.json");
    const why = `copied by ${normPath(c.store, home)}`;
    const hit = out.find((p) => pathKey(p.stateFile, ctx) === pathKey(stateFile, ctx));
    if (hit) {
      if (!hit.why.includes(why)) hit.why.push(why);
    } else out.push({ dir, stateFile, why: [why] });
  }
  return out;
}

/** Hook commands in a Claude Code settings file or Cursor's hooks.json, with their event names. */
function hookCommands(doc: Record<string, unknown> | null): { event: string; command: string }[] {
  const out: { event: string; command: string }[] = [];
  const hooks = doc?.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return out;
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!g || typeof g !== "object") continue;
      const rec = g as Record<string, unknown>;
      // Cursor: { command }. Claude Code: { matcher, hooks: [{ type, command }] }.
      if (typeof rec.command === "string") out.push({ event, command: rec.command });
      if (Array.isArray(rec.hooks)) {
        for (const h of rec.hooks) {
          if (h && typeof h === "object" && typeof (h as Record<string, unknown>).command === "string") {
            out.push({ event, command: (h as Record<string, unknown>).command as string });
          }
        }
      }
    }
  }
  return out;
}

/** Split a shell command line into words, honouring single and double quotes. */
export function shellWords(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let any = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && (line[i + 1] === '"' || line[i + 1] === "\\")) cur += line[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      any = true;
    } else if (/\s/.test(c)) {
      if (cur || any) out.push(cur);
      cur = "";
      any = false;
    } else {
      cur += c;
      any = true;
    }
  }
  if (cur || any) out.push(cur);
  return out;
}

/** A hook command as an entry: leading `NAME=value` words become its environment. */
export function hookAsEntry(command: string): ServerEntry {
  return wordsAsEntry(shellWords(command), {});
}

function wordsAsEntry(input: string[], inheritedEnv: Record<string, string>): ServerEntry {
  const words = [...input];
  const env: Record<string, string> = { ...inheritedEnv };
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) {
    const w = words.shift()!;
    const eq = w.indexOf("=");
    env[w.slice(0, eq)] = w.slice(eq + 1);
  }
  return { command: words[0] ?? "", args: words.slice(1), env };
}

/** Split at `&&`, `||`, `;` and `|` outside quotes. */
function splitSegments(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === ";" || c === "|" || (c === "&" && line[i + 1] === "&")) {
      if (c !== ";" && line[i + 1] === c) i++;
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/**
 * Every command a hook line runs: each `&&` / `;` segment, and the payload of
 * `bash -c`, `sh -c` or a one-string `cmd /c`, read to a small depth.
 */
export function hookEntries(command: string, depth = 0, env: Record<string, string> = {}): ServerEntry[] {
  const out: ServerEntry[] = [];
  for (const seg of splitSegments(command)) {
    const entry = wordsAsEntry(shellWords(seg), env);
    const words = [entry.command as string, ...((entry.args as string[]) ?? [])];
    const base = baseCommand(words[0] ?? "");
    const ownEnv = (entry.env ?? {}) as Record<string, string>;
    if (depth < 3 && (base === "bash" || base === "sh" || base === "zsh")) {
      const i = words.indexOf("-c");
      if (i >= 0 && words[i + 1]) {
        out.push(...hookEntries(words[i + 1]!, depth + 1, ownEnv));
        continue;
      }
    }
    if (depth < 3 && base === "cmd" && /^\/{1,2}c$/i.test(words[1] ?? "") && words.length === 3 && /\s/.test(words[2]!)) {
      out.push(...hookEntries(words[2]!, depth + 1, ownEnv));
      continue;
    }
    out.push(entry);
  }
  return out;
}

export async function discoverRegistrations(
  ctx: DoctorContext,
  profiles: ClaudeProfile[] = claudeProfilesFor(ctx, []),
): Promise<Discovery> {
  const regs: Registration[] = [];
  const unreadable: string[] = [];
  let projectsSkipped = 0;
  let hooksNotUnderstood = 0;
  let checkedFiles = 0;
  const home = normPath(ctx.home, ctx.home);
  const mcpIsFacthouse = ctx.installed?.mcpIsFacthouse ?? false;
  // A file is read once and its document reused: profiles share project files,
  // and the cwd can be the home folder, where Cursor's project file is its global file.
  const docs = new Map<string, Record<string, unknown> | null>();
  const read = async (p: string) => {
    const key = pathKey(p, ctx);
    if (docs.has(key)) return docs.get(key)!;
    const doc = await readJson(p, ctx, unreadable);
    docs.set(key, doc);
    if (doc) checkedFiles++;
    return doc;
  };
  // One entry is counted once, whichever path found it.
  const seen = new Set<string>();
  const push = (r: Registration) => {
    // One state file holds both all-projects and per-project (local) entries of
    // the same name: those differ by project. Any other file read twice (the
    // cwd's Cursor file can be the global one) is one entry.
    const key = [
      r.client,
      r.kind ?? "server",
      pathKey(r.file, ctx),
      r.name,
      r.profile ? pathKey(r.profile, ctx) : "",
      r.scope === "local" && r.project ? pathKey(r.project, ctx) : "",
    ].join("|");
    if (seen.has(key)) return;
    seen.add(key);
    regs.push(r);
  };
  type Base = Pick<Registration, "client" | "scope" | "file" | "project" | "profile">;
  const collect = (
    doc: Record<string, unknown> | null,
    base: Base,
    opts: { only?: (name: string) => "on" | "off" | string } = {},
  ): void => {
    for (const [name, entry] of Object.entries(serversOf(doc))) {
      const state = opts.only ? opts.only(name) : "on";
      if (state === "off") continue;
      const m = matchEntry(entry, home, ctx.env, { mcpIsFacthouse });
      if (!m) continue;
      push({ ...base, name, ...m, ...(state !== "on" ? { mayBeInactive: state } : {}) });
    }
  };
  // Hooks: only commands that launch Facthouse are kept; nothing else from the file is used.
  // The store a hook's command line resolves to with no store of its own:
  // the CLI's (shell FACTHOUSE_DATA, else the nearest .facthouse with a
  // config.json above the folder it runs in, else the home store).
  const nearestStore = (start: string): string | null => {
    let d = normPath(start, home);
    for (let i = 0; i < 64; i++) {
      const candidate = join(d, DEFAULT_DATA_DIRNAME);
      if (ctx.readText(join(candidate, CONFIG_FILENAME)) !== null) return candidate;
      const parent = d.replace(/\/[^/]*$/, "");
      if (!parent || parent === d || /^[A-Za-z]:$/.test(d)) break;
      d = parent;
    }
    return null;
  };
  const collectHooks = (doc: Record<string, unknown> | null, base: Base): void => {
    for (const { event, command } of hookCommands(doc)) {
      let m: ReturnType<typeof matchEntry> = null;
      for (const entry of hookEntries(command)) {
        m = matchEntry(entry, home, ctx.env, { hook: true, mcpIsFacthouse });
        if (m) break;
      }
      if (!m) {
        // Mentions Facthouse but was not understood: counted, never printed.
        if (/facthouse|factmem|openmemory/i.test(command)) hooksNotUnderstood++;
        continue;
      }
      if (m.store.kind === "sqlite" && m.store.from === "default") {
        if (base.project) {
          const near = nearestStore(base.project);
          if (near) m = { ...m, store: { kind: "sqlite", dir: near, from: "nearest" } };
        } else {
          m = { ...m, store: { ...m.store, from: "cli-default" } };
        }
      }
      push({ ...base, name: `${event} hook`, kind: "hook", ...m });
    }
  };

  const profileSettings = new Map<string, Record<string, unknown> | null>();
  // Claude Code, per profile: user and local scopes live in its state file.
  const projectOwners = new Map<string, { path: string; owners: { profile: ClaudeProfile; ps: Record<string, unknown> }[] }>();
  const cwd = normPath(ctx.cwd, home);
  for (const profile of profiles) {
    const state = await read(profile.stateFile);
    collect(state, { client: "claude-code", scope: "user", file: profile.stateFile, profile: profile.dir });
    const projects = state?.projects;
    if (projects && typeof projects === "object" && !Array.isArray(projects)) {
      for (const [proj, value] of Object.entries(projects as Record<string, unknown>)) {
        const p = normPath(proj, home);
        const ps = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
        if (ps) collect(ps, { client: "claude-code", scope: "local", file: profile.stateFile, project: p, profile: profile.dir });
        const key = pathKey(p, ctx);
        const o = projectOwners.get(key) ?? { path: p, owners: [] };
        o.owners.push({ profile, ps: ps ?? {} });
        projectOwners.set(key, o);
      }
    }
    // Plugins: only installed ones, and only when this profile's settings say
    // they are on. Marketplace copies and old cache versions are never read.
    const installed = await read(join(profile.dir, "plugins", "installed_plugins.json"));
    const settings = await read(join(profile.dir, "settings.json"));
    profileSettings.set(pathKey(profile.dir, ctx), settings);
    collectHooks(settings, { client: "claude-code", scope: "user", file: join(profile.dir, "settings.json"), profile: profile.dir });
    const localSettingsFile = join(profile.dir, "settings.local.json");
    collectHooks(await read(localSettingsFile), { client: "claude-code", scope: "user", file: localSettingsFile, profile: profile.dir });
    const enabled =
      settings?.enabledPlugins && typeof settings.enabledPlugins === "object" && !Array.isArray(settings.enabledPlugins)
        ? (settings.enabledPlugins as Record<string, unknown>)
        : null;
    const plugins = installed?.plugins;
    if (plugins && typeof plugins === "object" && !Array.isArray(plugins)) {
      for (const [key, value] of Object.entries(plugins as Record<string, unknown>)) {
        const on = enabled && key in enabled ? (enabled[key] === true ? "on" : "off") : "unknown";
        if (on === "off") continue;
        const installs = Array.isArray(value) ? value : [value];
        for (const inst of installs) {
          const installPath =
            inst && typeof inst === "object" && typeof (inst as Record<string, unknown>).installPath === "string"
              ? normPath((inst as Record<string, unknown>).installPath as string, home)
              : null;
          if (!installPath) continue;
          const st = on === "on" ? () => "on" : () => `Claude Code plugin not listed as turned on in the profile at ${profile.dir}`;
          const mcp = join(installPath, ".mcp.json");
          collect(await read(mcp), { client: "claude-code", scope: "plugin", file: mcp, profile: profile.dir }, { only: st });
          const manifest = join(installPath, ".claude-plugin", "plugin.json");
          const doc = await read(manifest);
          const inline = doc?.mcpServers;
          if (inline && typeof inline === "object" && !Array.isArray(inline)) {
            collect({ mcpServers: inline }, { client: "claude-code", scope: "plugin", file: manifest, profile: profile.dir }, { only: st });
          }
        }
      }
    }
  }

  // Project folders: this folder, then every one a checked profile lists.
  if (!projectOwners.has(pathKey(cwd, ctx))) projectOwners.set(pathKey(cwd, ctx), { path: cwd, owners: [] });
  const order = [pathKey(cwd, ctx), ...[...projectOwners.keys()].filter((k) => k !== pathKey(cwd, ctx))];
  let checkedProjects = 0;
  for (const key of order) {
    const { path: proj, owners } = projectOwners.get(key)!;
    const listed = owners.length > 0;
    if (isUncOrWsl(proj) || checkedProjects >= MAX_PROJECTS_CHECKED || !ctx.isDir(proj)) {
      if (listed) projectsSkipped++;
      continue;
    }
    checkedProjects++;
    const local = await read(join(proj, ".claude", "settings.local.json"));
    const projSettings = join(proj, ".claude", "settings.json");
    const shared = await read(projSettings);
    const f = join(proj, ".mcp.json");
    const doc = await read(f);
    // A project's servers run only once approved in the profile that opens it:
    // listed as enabled, or all enabled; a disabled one never runs. The folder
    // the command runs in, unlisted anywhere, is judged against the first profile.
    const judges = owners.length > 0 ? owners : [{ profile: profiles[0]!, ps: {} as Record<string, unknown> }];
    for (const { profile, ps } of judges) {
      // Approval can be written in the profile's state, the profile's
      // settings.json, the project's shared or local settings. A disabled
      // server is off wherever it is disabled.
      const sources = [ps, profileSettings.get(pathKey(profile.dir, ctx)) ?? null, shared, local];
      const enabledList = sources.flatMap((d) => stringList(d?.enabledMcpjsonServers));
      const disabledList = sources.flatMap((d) => stringList(d?.disabledMcpjsonServers));
      const all = sources.some((d) => d?.enableAllProjectMcpServers === true);
      collect(doc, { client: "claude-code", scope: "project", file: f, project: proj, profile: profile.dir }, {
        only: (name) =>
          disabledList.includes(name)
            ? "off"
            : all || enabledList.includes(name)
              ? "on"
              : `Claude Code project server not yet approved for this folder in the profile at ${profile.dir}`,
      });
    }
    collectHooks(shared, { client: "claude-code", scope: "project", file: projSettings, project: proj });
    collectHooks(local, {
      client: "claude-code",
      scope: "local",
      file: join(proj, ".claude", "settings.local.json"),
      project: proj,
    });
  }

  // Cursor: global, this folder's project file, hooks, and local plugins.
  // Whether a local plugin is turned on is not recorded where doctor can read it.
  const cursorDir = join(home, ".cursor");
  const cursorGlobal = join(cursorDir, "mcp.json");
  collect(await read(cursorGlobal), { client: "cursor", scope: "user", file: cursorGlobal });
  const cursorProject = join(cwd, ".cursor", "mcp.json");
  collect(await read(cursorProject), { client: "cursor", scope: "project", file: cursorProject, project: cwd });
  const cursorHooks = join(cursorDir, "hooks.json");
  collectHooks(await read(cursorHooks), { client: "cursor", scope: "user", file: cursorHooks });
  const cursorProjectHooks = join(cwd, ".cursor", "hooks.json");
  collectHooks(await read(cursorProjectHooks), { client: "cursor", scope: "project", file: cursorProjectHooks, project: cwd });
  const localPlugins = join(cursorDir, "plugins", "local");
  if (ctx.isDir(localPlugins)) {
    for (const name of ctx.listDir(localPlugins)) {
      for (const file of ["mcp.json", ".mcp.json"]) {
        const f = join(localPlugins, name, file);
        collect(await read(f), { client: "cursor", scope: "plugin", file: f }, {
          only: () => "Cursor plugin; doctor cannot tell whether it is turned on",
        });
      }
    }
  }

  // Per-user application config folders.
  const appRoot =
    ctx.platform === "win32"
      ? ctx.env.APPDATA?.trim()
        ? normPath(ctx.env.APPDATA, home)
        : join(home, "AppData", "Roaming")
      : ctx.platform === "darwin"
        ? join(home, "Library", "Application Support")
        : ctx.env.XDG_CONFIG_HOME?.trim()
          ? normPath(ctx.env.XDG_CONFIG_HOME, home)
          : join(home, ".config");
  const desktop = join(appRoot, "Claude", "claude_desktop_config.json");
  collect(await read(desktop), { client: "claude-desktop", scope: "app", file: desktop });
  const vscode = join(appRoot, "Code", "User", "mcp.json");
  collect(await read(vscode), { client: "vscode", scope: "user", file: vscode });
  const copilotHome = ctx.env.COPILOT_HOME?.trim() ? normPath(ctx.env.COPILOT_HOME, home) : join(home, ".copilot");
  const copilot = join(copilotHome, "mcp-config.json");
  collect(await read(copilot), { client: "copilot", scope: "user", file: copilot });
  const windsurf = join(home, ".codeium", "windsurf", "mcp_config.json");
  collect(await read(windsurf), { client: "windsurf", scope: "user", file: windsurf });

  return { registrations: regs, unreadable, projectsSkipped, checkedFiles, profiles, hooksNotUnderstood };
}

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

/** `DatabaseSync`'s `readOnly` option exists from Node 22.12 (silently ignored before). */
export function supportsReadOnlyOpen(nodeVersion: string = process.versions.node): boolean {
  const [major = 0, minor = 0] = nodeVersion.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 12);
}

const READ_ONLY_OPEN = supportsReadOnlyOpen();

const STAGES: readonly IntelligenceStageName[] = ["extract", "summarise", "reconcile", "supersede"];

/**
 * The models a store's config.json names, resolved as this shell would run
 * them (the environment can switch the provider). Reads the parsed document
 * only: no network, and never a key.
 */
/**
 * The URL a model entry's `--online` GETs go to (`requestUrl`: what the
 * engine's own requests use), held beside the printed entry and never on it,
 * so nothing printed or serialised (`--json`) carries it. The entry itself
 * holds only `displayUrl`.
 */
const REQUEST_URL = new WeakMap<object, string>();

function requestUrlOf(entry: object, shown: string): string {
  return REQUEST_URL.get(entry) ?? shown;
}

export function storeModelsOf(doc: unknown, env: Record<string, string | undefined>): StoreModels {
  const config = mergeConfig<ServerConfig>(
    defaultServerConfig(),
    doc && typeof doc === "object" ? doc : {},
  );
  const intel = config.intelligence;
  const penv = env as NodeJS.ProcessEnv;
  const chat: StoreModels["chat"] = [];
  for (const stage of STAGES) {
    if (resolveStageProviderType(intel, stage, penv) !== "http") continue;
    // Where requests go (`requestUrl`, inside `httpBaseUrlOf`) and how it is shown.
    const request = httpBaseUrlOf(intel.http);
    const base_url = displayUrl(request);
    const model = intel.stages?.[stage]?.model?.trim() || httpModelOf(intel.http);
    const same = chat.find((c) => c.base_url === base_url && c.model === model);
    if (same) same.stages.push(stage);
    else {
      const entry = { base_url, model, stages: [stage] };
      REQUEST_URL.set(entry, request);
      chat.push(entry);
    }
  }
  // The type and model only: building the provider would read an API key from
  // the environment, and doctor reads no secrets.
  const type = resolveEmbeddingProviderType(config.embedding?.provider ?? null, penv);
  let embedding: StoreModels["embedding"];
  if (type) {
    const request = type === "ollama" ? ollamaHost(config.embedding.host ?? undefined) : undefined;
    embedding = {
      provider: type,
      model:
        config.embedding.model ??
        (type === "ollama" ? OLLAMA_DEFAULT_EMBED_MODEL : VOYAGE_DEFAULT_EMBED_MODEL),
      ...(request !== undefined ? { host: displayUrl(request) } : {}),
    };
    if (request !== undefined) REQUEST_URL.set(embedding, request);
  }
  const read = (config.extraction as { read?: unknown } | undefined)?.read;
  return {
    extract: stageModelLabel(intel, "extract", penv),
    chat,
    ...(embedding ? { embedding } : {}),
    ...(read !== undefined && !isReadScope(read) ? { extract_read_unknown: String(read) } : {}),
  };
}

/** One number from a query on a store that may predate the table: undefined when it cannot be read. */
function countOrUndefined(db: DatabaseSync, sql: string): number | undefined {
  try {
    const row = db.prepare(sql).get() as { n?: number | bigint } | undefined;
    const n = Number(row?.n ?? 0);
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract facts from an open read-only store. Every read is optional: an
 * older store has fewer. Table-aware: a store without `extract_skips`
 * (format 36 or below) is read with the rules it was written under.
 */
function readExtractFacts(
  db: DatabaseSync,
  hasMeta: boolean,
  extractLabel?: string,
): StoreExtractFacts {
  const out: StoreExtractFacts = {};
  let hasSkips = false;
  try {
    hasSkips = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'extract_skips'").get(),
    );
  } catch {
    // Unreadable catalogue: the older rules.
  }
  const waiting = countOrUndefined(
    db,
    `SELECT COUNT(*) AS n FROM session_events e ${EXTRACT_WATERMARK_JOIN} WHERE ${hasSkips ? WAITING_SQL("e") : ABOVE_MARK_SQL("e")}`,
  );
  if (waiting !== undefined) out.waiting = waiting;
  const setAside = hasSkips ? SET_ASIDE_LINE_SQL() : QUARANTINED_EVENT_SQL;
  const chunks = countOrUndefined(
    db,
    hasSkips
      ? SET_ASIDE_CHUNKS_COUNT_SQL()
      : `SELECT COUNT(*) AS n FROM extract_quarantine WHERE quarantined_at IS NOT NULL`,
  );
  if (chunks !== undefined && chunks > 0) {
    const lines = countOrUndefined(db, `SELECT COUNT(*) AS n FROM session_events e WHERE ${setAside}`);
    out.quarantined = { chunks, lines: lines ?? 0 };
  }
  if (hasSkips) {
    try {
      // The same lines `get_stats` counts (skippedLines' own SQL).
      const counted = db.prepare(SKIPPED_LINES_SQL()).get() as { events?: number | bigint } | undefined;
      const lines = Number(counted?.events ?? 0);
      const row = lines > 0 ? (db.prepare(SKIPPED_BEFORE_SQL()).get() as { b?: string | null } | undefined) : undefined;
      if (lines > 0 && typeof row?.b === "string") out.skipped_by_choice = { lines, before: row.b };
    } catch {
      // Informational.
    }
  }
  if (hasMeta) {
    const meta = (key: string): string | undefined => {
      try {
        const row = db.prepare("SELECT value FROM store_meta WHERE key = ?").get(key) as
          | { value?: unknown }
          | undefined;
        return typeof row?.value === "string" ? row.value : undefined;
      } catch {
        return undefined;
      }
    };
    const h = parseExtractHealth(meta(META_EXTRACT_HEALTH));
    if (h && h.runs >= EXTRACT_FAILING_RUNS) {
      out.failing = { since: h.since, runs: h.runs, kind: h.kind, detail: h.detail, switched_to: h.switched_to };
    }
    const last = parseExtractLastRun(meta(META_EXTRACT_LAST_RUN));
    if (last) out.last_run = last;
    if (hasSkips && (out.waiting ?? 0) > 0) {
      // Format 37 on: the count is live; the oldest line's date is the cache's.
      const cache = parseExtractBacklog(meta(META_EXTRACT_BACKLOG));
      out.oldest_waiting_at = cache?.oldest_waiting_at ?? null;
      out.as_of = cache?.at ?? null;
      out.estimate_hours = backlogEstimateHours(out.waiting!, last, extractLabel);
    }
  }
  return out;
}

/** Read-only probe: a read-only connection plus `query_only`, never a migration, never a write. */
export function probeStoreOnDisk(
  dir: string,
  env: Record<string, string | undefined> = process.env,
): StoreProbe {
  let provider: "sqlite" | "postgres" = "sqlite";
  let sources: StoreProbe["sources"];
  let models: StoreModels | undefined;
  let doc: Record<string, unknown> | undefined;
  try {
    doc = JSON.parse(readFileSync(path.join(dir, CONFIG_FILENAME), "utf-8"));
  } catch {
    // No config, or one doctor cannot read: defaults.
  }
  try {
    models = storeModelsOf(doc ?? {}, env);
  } catch {
    // A config doctor cannot resolve: models unknown.
  }
  try {
    if (!doc || typeof doc !== "object") throw new Error("no config");
    if ((doc.storage as { provider?: unknown } | undefined)?.provider === "postgres") provider = "postgres";
    if (Array.isArray(doc.sources)) {
      sources = (doc.sources as Record<string, unknown>[])
        .filter((s) => s && typeof s === "object")
        .map((s: Record<string, unknown>) => ({
          kind: String(s.kind ?? ""),
          home: String(s.home ?? ""),
          ...(typeof s.cwd === "string" && s.cwd ? { cwd: s.cwd } : {}),
        }))
        .filter((s: { home: string }) => s.home);
    }
  } catch {
    // No config, or one doctor cannot read: sources stay unknown.
  }
  const cfg = { ...(sources ? { sources } : {}), ...(models ? { models } : {}) };
  if (provider === "postgres") return { provider, ...cfg };
  const dbPath = path.join(dir, "memory.db");
  if (!existsSync(dbPath)) return { provider, missing: true, ...cfg };
  // Size is the file plus any write-ahead log not yet folded into it.
  let sizeBytes: number | undefined;
  let walBytes = 0;
  try {
    sizeBytes = statSync(dbPath).size;
  } catch {
    // Size is informational.
  }
  try {
    walBytes = statSync(dbPath + "-wal").size;
    if (sizeBytes !== undefined) sizeBytes += walBytes;
  } catch {
    // No log.
  }
  let backups = 0;
  try {
    backups = readdirSync(path.join(dir, "backups")).filter((n) => n.endsWith(".db")).length;
  } catch {
    // No backups folder.
  }
  // Counted from file names only: held lines are conversation text.
  const held = heldEventCounts(dir);
  let db: DatabaseSync | undefined;
  try {
    // A read-only connection never checkpoints, so a leftover log stays as it
    // is. Older Node (before 22.12) ignores `readOnly`; there `query_only`
    // still refuses writes, but closing the last connection may fold a
    // leftover log into the store file (same data, different bytes).
    // The timeout is set before any statement: a store another process is
    // opening or recovering would otherwise read as unreadable.
    db = new DatabaseSync(dbPath, {
      ...(READ_ONLY_OPEN ? { readOnly: true } : {}),
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    db.exec("PRAGMA query_only = ON");
    const schema = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    let minWriteSchema: number | undefined;
    const meta = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'store_meta'")
      .get();
    if (meta) {
      const row = db
        .prepare("SELECT value FROM store_meta WHERE key = 'min_write_schema'")
        .get() as { value?: unknown } | undefined;
      const n = Number(row?.value);
      if (Number.isFinite(n)) minWriteSchema = n;
    }
    const extract = readExtractFacts(db, Boolean(meta), models?.extract);
    return {
      provider,
      schema,
      ...(!READ_ONLY_OPEN && walBytes > 0 ? { logMayFold: true } : {}),
      ...(minWriteSchema !== undefined ? { minWriteSchema } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      backups,
      ...(held.files > 0 ? { held: held.files } : {}),
      ...(held.setAside > 0 ? { heldSetAside: held.setAside } : {}),
      ...cfg,
      ...(Object.keys(extract).length > 0 ? { extract } : {}),
    };
  } catch {
    return { provider, unreadable: true, ...cfg };
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export type Severity = "ok" | "info" | "warn" | "problem";

export interface Finding {
  severity: Severity;
  text: string;
  fix?: string;
}

export interface StoreReport extends StoreProbe {
  dir: string;
  /** Running registrations (indexes into `registrations`) that use this store. */
  usedBy: number[];
  /** This command line's own store. */
  cli: boolean;
}

export interface DoctorReport {
  engine: { version: string | null; store_format: number; latest?: string | null };
  stores: StoreReport[];
  /** Postgres stores and relative paths: grouped for pin checks, never opened. */
  other_stores: { label: string; usedBy: number[] }[];
  /** Entries doctor counts as running. */
  registrations: Registration[];
  /** Entries doctor found but cannot tell are running; never counted as a pin. */
  may_be_inactive: Registration[];
  /** Claude Code profiles read, and why. "Not used" and "not approved" speak only for these. */
  claude_profiles: ClaudeProfile[];
  /** Hook commands that mention Facthouse but were not understood (never printed). */
  hooks_not_understood: number;
  /** The installed Facthouse that tools following the install run, when resolved. */
  installed?: InstalledFacthouse;
  findings: Finding[];
  /** Local model hosts the stores' configs name, as they answered (only with `--online`). */
  local_models?: LocalModelHost[];
  unreadable: string[];
  projects_skipped: number;
  not_checked: string;
}

/** One local model host, as it answered doctor's three GETs (`--online`). */
export interface LocalModelHost {
  /** The host root, never with a user name or password. */
  host: string;
  /** Ollama's version; null when the host did not answer like Ollama. */
  ollama: string | null;
  /** Installed model names (GET /api/tags); `"failed"` when unread. Absent when not Ollama. */
  installed?: string[] | "failed";
  /** Loaded now (GET /api/ps), with `ollama ps`'s PROCESSOR; `"failed"` when unread. */
  loaded?: { name: string; context: number | null; processor: string | null }[] | "failed";
  /** The models the configs want here, which steps use each, and whether it is installed. */
  wanted: { model: string | null; uses: string[]; installed?: boolean }[];
}

function regLabel(r: Registration): string {
  // Claude Code entries read through a profile say which one, except
  // all-projects servers, whose state file names it on the next line.
  const prof = r.client === "claude-code" && r.profile && !(r.kind !== "hook" && r.scope === "user")
    ? `, profile ${r.profile}`
    : "";
  if (r.kind === "hook") {
    const where =
      r.scope === "project" || r.scope === "local" ? `project ${r.project}` : "all projects";
    return `${CLIENT_LABEL[r.client]} ${r.name} (${where}${prof})`;
  }
  const where =
    r.scope === "local"
      ? `local to ${r.project}`
      : r.scope === "project"
        ? `project ${r.project}`
        : r.scope === "plugin"
          ? "plugin"
          : r.scope === "app"
            ? "app"
            : "all projects";
  return `${CLIENT_LABEL[r.client]} (${where}${prof})`;
}

function pinLabel(r: Registration): string {
  switch (r.pinKind) {
    case "pinned":
      return r.pin!;
    case "range":
      return `${r.pin} (a range or tag, not an exact version)`;
    case "unpinned":
      return "unpinned (whatever npx has cached)";
    case "global-install":
      return r.legacy
        ? "an old installed command (version unknown)"
        : r.pin
          ? `follows the install (${r.pin})`
          : "follows the install (version unknown)";
    case "local-build":
      return "a local build";
  }
}

function storeLabel(s: StoreRef): string {
  switch (s.kind) {
    case "sqlite":
      return s.from === "default"
        ? `${s.dir} (unless FACTHOUSE_DATA is set for your account)`
        : s.from === "nearest"
          ? `${s.dir} (the nearest store above the project folder)`
        : s.from === "cli-default"
          ? `the nearest .facthouse to the project, else ${s.dir} (unless FACTHOUSE_DATA is set for your account)`
        : s.from === "inherited"
          ? `${s.dir} (from FACTHOUSE_DATA in your environment)`
          : s.dir;
    case "postgres":
      return `Postgres ${s.url}${s.from === "inherited" ? " (from your environment)" : ""}`;
    case "relative":
      return `${s.path} (a relative path: it depends on the folder the client starts the server in)`;
  }
}

function sourceKey(
  s: { kind: string; home: string; cwd?: string },
  ctx: Pick<DoctorContext, "home" | "platform">,
): { kind: string; home: string; cwd?: string } {
  return {
    kind: s.kind,
    home: pathKey(s.home, ctx),
    ...(s.cwd ? { cwd: pathKey(s.cwd, ctx) } : {}),
  };
}

/** Two sources read some of the same conversations. */
function sourcesOverlap(
  a: { kind: string; home: string; cwd?: string },
  b: { kind: string; home: string; cwd?: string },
): boolean {
  if (a.kind !== b.kind || a.home !== b.home) return false;
  if (!a.cwd || !b.cwd) return true;
  return a.cwd === b.cwd;
}

function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const list = (rs: Registration[], withPin = true) =>
  rs.map((r) => (withPin && r.pin ? `${regLabel(r)} ${r.pin}` : regLabel(r))).join("; ");

/** Pin checks for every group of tools on one store, opened or not. */
function pinFindings(
  label: string,
  users: Registration[],
  probe: { schema?: number; minWriteSchema?: number } | null,
  ctx: DoctorContext,
): Finding[] {
  const out: Finding[] = [];
  // A tool that follows the install runs the installed version: it counts like a pin.
  const pinned = users.filter(
    (r) => (r.pinKind === "pinned" || r.pinKind === "global-install") && r.pin !== null,
  );
  const distinct = [...new Set(pinned.map((r) => r.pin!))].sort(compareVersions);
  const schema = probe?.schema;
  // A fix names a version that can change the store: the newest pin, raised
  // to the first release that writes the store's format.
  const floor = schema !== undefined ? firstReleaseForFormat(schema, ctx.cliVersion) : null;
  const newest = distinct[distinct.length - 1] ?? null;
  const target = !floor ? newest : !newest ? floor : compareVersions(newest, floor) >= 0 ? newest : floor;
  const towards = target ? `to ${target} or later` : "to one exact version";
  const older =
    schema === undefined
      ? []
      : pinned.filter((r) => {
          const speaks = formatForVersion(r.pin!, ctx.cliVersion);
          return speaks !== null && speaks < schema;
        });
  const olderSentence = (rs: Registration[], namesOnly: boolean) =>
    `${namesOnly && rs.length === pinned.length ? "All of them are" : `${list(rs, !namesOnly)} ${rs.length === 1 ? "is" : "are"}`} older than the store (format ${schema}) and may change it with older rules.`;

  // One store, one kind of fix. When some tools follow the install, the fix is
  // to point the pinned ones at it (and update the install if it is behind);
  // otherwise it is to move the pins together.
  const followers = users.filter((r) => r.pinKind === "global-install" && r.pin !== null);
  const installedV = followers[0]?.pin ?? null;
  const fixFor = (rs: Registration[], together: boolean): string => {
    if (followers.length === 0) {
      return together
        ? `Move every pin on that store together, ${towards}, in one sitting, then restart those tools.`
        : `Move ${rs.length === 1 ? "its pin" : "those pins"} ${towards}.`;
    }
    const clauses: string[] = [];
    // The install needs updating only when it is behind the version the store needs.
    const installBehind = !!target && !!installedV && compareVersions(installedV, target) < 0;
    if (installBehind && target) clauses.push(`update the install to ${target} or later (npm install -g ${NPM_PACKAGE}@${target})`);
    const pinnedHere = (together ? users : rs).filter((r) => r.pinKind === "pinned");
    if (pinnedHere.length > 0) {
      clauses.push(
        `point ${pinnedHere.length === 1 ? "the pinned one" : "the pinned ones"} at the installed command (mcp-server-facthouse for a server, facthouse for a hook)`,
      );
    }
    const joined = clauses.join(" and ");
    return `${joined.charAt(0).toUpperCase()}${joined.slice(1)}, then restart those tools.`;
  };

  // Tools below the store's write floor can read it but not save to it. Said
  // inside the store's one problem when there is one, so one fix covers all.
  const blocked =
    probe?.minWriteSchema === undefined
      ? []
      : pinned.filter((r) => {
          const speaks = formatForVersion(r.pin!, ctx.cliVersion);
          return speaks !== null && speaks < probe.minWriteSchema!;
        });
  const blockedSentence = (inside: boolean) =>
    `${list(blocked, !inside)} can read ${inside ? "it" : label} but can no longer save to it.`;
  if (distinct.length > 1) {
    out.push({
      severity: "problem",
      text:
        `${label} is used by different versions: ${list(pinned)}.` +
        (older.length > 0 ? ` ${olderSentence(older, true)}` : "") +
        (blocked.length > 0 ? ` ${blockedSentence(true)}` : ""),
      fix: fixFor(pinned, true),
    });
  } else if (older.length > 0) {
    out.push({
      severity: "problem",
      text:
        `${olderSentence(older, false).replace("the store", label)}` +
        (blocked.length > 0 ? ` ${blockedSentence(true)}` : ""),
      fix: fixFor(older, false),
    });
  } else if (blocked.length > 0) {
    out.push({ severity: "problem", text: blockedSentence(false), fix: fixFor(blocked, false) });
  }
  // Pinned beside followers at the same version: nothing is wrong yet, but the
  // next `npm install -g` leaves the pinned ones behind. Said only when no
  // problem above already gives this store its fix, and only when the installed
  // version is known (the not-found warning covers the rest).
  const exact = users.filter((r) => r.pinKind === "pinned");
  if (followers.length > 0 && exact.length > 0 && !out.some((f) => f.severity === "problem")) {
    out.push({
      severity: "warn",
      text:
        `On ${label}, ${list(exact)} ${exact.length === 1 ? "is" : "are"} pinned; the rest follow the installed ` +
        `${installedV}. The next update of the install leaves ${exact.length === 1 ? "it" : "them"} behind.`,
      fix: `Point ${exact.length === 1 ? "it" : "them"} at the installed command (mcp-server-facthouse for a server, facthouse for a hook) so every tool follows one install.`,
    });
  }
  for (const r of users) {
    if (r.pinKind === "unpinned") {
      out.push({
        severity: "warn",
        text: `${regLabel(r)} runs Facthouse unpinned on ${label}: it starts whatever version npx has cached, and can upgrade the store without you choosing.`,
        fix: `Pin it (${NPM_PACKAGE}@<version>) to the same exact version as the other tools on that store.`,
      });
    } else if (r.pinKind === "range") {
      out.push({
        severity: "warn",
        text: `${regLabel(r)} asks for ${r.pin} on ${label}, a range or tag rather than an exact version: what it runs can change, and upgrade the store, without you choosing.`,
        fix: `Pin an exact version (${NPM_PACKAGE}@<x.y.z>), the same as the other tools on that store.`,
      });
    }
    if (r.legacy) {
      out.push({
        severity: "problem",
        text: `${regLabel(r)} still launches the old ${r.legacy}.`,
        fix: `Replace it with ${NPM_PACKAGE}@<version>.`,
      });
    }
  }
  return out;
}

/** `490 lines in 49 min (≈10 lines/min)`. */
function runPace(r: ExtractLastRun): string {
  const min = r.ms / 60_000;
  const took = min < 1 ? `${Math.max(1, Math.round(r.ms / 1000))} s` : `${Math.round(min)} min`;
  const rate = min > 0 && r.lines > 0 ? ` (≈${formatCount(Math.max(1, Math.round(r.lines / min)))} lines/min)` : "";
  return `${formatCount(r.lines)} line${r.lines === 1 ? "" : "s"} in ${took}${rate}`;
}

function formatCount(n: number): string {
  return n.toLocaleString("en-GB");
}

/** Where the last run's window came from, in the run line's words. */
function windowWords(r: ExtractLastRun): string | null {
  if (r.window == null) return null;
  const source =
    r.window_source && r.window_source in WINDOW_SOURCE_WORDS
      ? WINDOW_SOURCE_WORDS[r.window_source as ExtractWindowSource]
      : null;
  return `window ${formatCount(r.window)} tokens${source ? ` (${source})` : ""}`;
}

/** The extract findings for one store, from the store alone (no network). */
function extractFindings(
  s: StoreReport,
  platform: NodeJS.Platform,
): Finding[] {
  const out: Finding[] = [];
  const unknownRead = s.models?.extract_read_unknown;
  if (unknownRead !== undefined) {
    out.push({
      severity: "warn",
      text: `${s.dir}: extraction.read is "${unknownRead}", which is not ${READ_SCOPES.join(", ")}; extract reads ${DEFAULT_READ_SCOPE}.`,
      fix: `Set extraction.read to one of ${READ_SCOPES.join(", ")} in ${storeConfigPath(s.dir)}, or run ${storeCommand("settings", s.dir)}.`,
    });
  }
  const x = s.extract;
  if (!x) return out;
  if (x.failing) {
    out.push({
      severity: "warn",
      text: `${s.dir}: extract has failed in ${x.failing.runs} runs in a row that tried to extract (since ${healthDate(x.failing.since)}). ${x.failing.detail}`,
      fix: `${x.failing.switched_to === "cli" ? CLI_FALLBACK_SENTENCE : LINES_KEPT_SENTENCE} One clean run clears this.`,
    });
  }
  if (x.quarantined) {
    out.push({
      severity: "info",
      text: `${s.dir}: ${quarantineValue(x.quarantined.chunks, x.quarantined.lines)}, set aside after failing twice.`,
      fix: `Re-read them: ${retryQuarantineCommand(s.dir)}`,
    });
  }
  const r = x.last_run;
  if (r && r.window != null && r.window < HTTP_EXTRACT_MIN_WINDOW && r.model.startsWith("http/")) {
    out.push({
      severity: "warn",
      text: `${s.dir}: the last extract run got a ${formatCount(r.window)}-token context from its host; extract needs at least ${formatCount(HTTP_EXTRACT_MIN_WINDOW)}.`,
      fix: contextFixLine(platform),
    });
  }
  return out;
}

/** A well-known host that is not Ollama (doctor has no model check for it). */
function knownOtherHost(baseUrl: string): string | null {
  const key = hostRoot(baseUrl).toLowerCase();
  const hit = HTTP_WELL_KNOWN_BASE_URLS.find(
    (h) => h.host !== "Ollama" && hostRoot(h.base_url).toLowerCase() === key,
  );
  return hit ? hit.host : null;
}

/**
 * `--online`: ask each local model host the stores name what it is, what it
 * has installed and what it has loaded. Three GETs per host; nothing loads,
 * unloads or runs a model, and nothing changes the host.
 */
async function checkLocalModels(
  stores: StoreReport[],
  ollama: OllamaHostRead,
  findings: Finding[],
): Promise<LocalModelHost[]> {
  // Group what the configs want by host root.
  // `host` is printed (`displayUrl`); `request` is where the GETs go (`requestUrl`).
  const hosts = new Map<string, { host: string; request: string; other: string | null; ollamaOnly: boolean; wanted: Map<string, LocalModelHost["wanted"][number]> }>();
  const want = (base: string, request: string, model: string | null, uses: string[], ollamaOnly: boolean) => {
    // Grouped by where the GETs go, never by the printed form: two request
    // hosts can print the same once their user information is hidden.
    const key = hostRoot(request);
    let h = hosts.get(key);
    if (!h) {
      h = { host: hostRoot(base), request: key, other: knownOtherHost(base), ollamaOnly, wanted: new Map() };
      hosts.set(key, h);
    }
    if (ollamaOnly) h.ollamaOnly = true;
    const mk = model == null ? "" : ollamaModelKey(model);
    const w = h.wanted.get(mk) ?? { model, uses: [] };
    for (const u of uses) if (!w.uses.includes(u)) w.uses.push(u);
    h.wanted.set(mk, w);
  };
  for (const s of stores) {
    for (const c of s.models?.chat ?? []) want(c.base_url, requestUrlOf(c, c.base_url), c.model, c.stages, false);
    const e = s.models?.embedding;
    if (e?.provider === "ollama" && e.host) want(e.host, requestUrlOf(e, e.host), e.model, ["embedding"], true);
  }

  const out: LocalModelHost[] = [];
  for (const h of hosts.values()) {
    const wanted = [...h.wanted.values()];
    const version = await ollama.version(h.request);
    if (version == null) {
      if (h.other && !h.ollamaOnly) {
        findings.push({
          severity: "info",
          text: `${h.host} did not answer like Ollama (it looks like ${h.other}); doctor checks models on Ollama only.`,
        });
      } else {
        findings.push({
          severity: "warn",
          text: `${h.host} did not answer like Ollama, so ${wantedList(wanted)} could not be checked: it is not running, or it is another kind of host (doctor checks models on Ollama only).`,
          fix: "If it is Ollama, start it: open the Ollama app, or run ollama serve.",
        });
      }
      out.push({ host: h.host, ollama: null, wanted });
      continue;
    }
    const installed = await ollama.installed(h.request);
    const running = await ollama.running(h.request);
    const loaded =
      running === "failed"
        ? "failed"
        : running.map((r) => ({ name: r.name, context: r.window, processor: ollamaProcessor(r) }));
    if (installed === "failed") {
      findings.push({ severity: "info", text: `Could not read which models ${h.host} has installed, so they were not checked.` });
    } else {
      const keys = new Set(installed.map(ollamaModelKey));
      for (const w of wanted) {
        if (w.model == null) continue;
        w.installed = keys.has(ollamaModelKey(w.model));
        if (!w.installed) {
          const what = w.uses.includes("embedding")
            ? "semantic search cannot embed with it"
            : "extract cannot run on it";
          findings.push({
            severity: "warn",
            text: `${w.model} (${w.uses.join(", ")}) is not installed on ${h.host}, so ${what}.`,
            fix: `Install it: ollama pull ${w.model}`,
          });
        }
      }
    }
    if (running === "failed") {
      findings.push({ severity: "info", text: `Could not read what ${h.host} has loaded.` });
    } else {
      findings.push(...loadedFindings(h.host, wanted, running));
    }
    out.push({ host: h.host, ollama: version, ...(installed !== undefined ? { installed } : {}), loaded, wanted });
  }
  return out;
}

function wantedList(wanted: LocalModelHost["wanted"]): string {
  const named = wanted.filter((w) => w.model != null).map((w) => w.model!);
  return named.length > 0 ? named.join(", ") : "its models";
}

/**
 * What the host has loaded, as it bears on extract: the extract model running
 * partly or wholly on the CPU now, or other models loaded that may push it
 * there when extract next loads it. Facthouse names the fix; it never unloads.
 */
function loadedFindings(host: string, wanted: LocalModelHost["wanted"], running: OllamaRunningRow[]): Finding[] {
  const out: Finding[] = [];
  for (const w of wanted) {
    if (w.model == null || !w.uses.includes("extract")) continue;
    const key = ollamaModelKey(w.model);
    const mine = running.filter((r) => ollamaModelKey(r.name) === key);
    const others = running.filter((r) => ollamaModelKey(r.name) !== key);
    const othersText = others.map((r) => `${r.name} (${ollamaProcessor(r) ?? "processor not reported"})`).join(", ");
    const stop = others.map((r) => `ollama stop ${r.name}`).join("; ");
    const onCpu = mine.find((r) => r.size != null && r.sizeVram != null && r.sizeVram < r.size);
    if (onCpu) {
      out.push({
        severity: "warn",
        text:
          `${w.model} is loaded on ${host} with ${ollamaProcessor(onCpu)} now, so extract is slow while it stays that way.` +
          (others.length > 0 ? ` Also loaded: ${othersText}.` : ""),
        fix:
          others.length > 0
            ? `Unloading the other models frees GPU memory (${stop}); Facthouse does not unload them.`
            : `A smaller model fits better, or a smaller context (not below ${formatCount(HTTP_EXTRACT_MIN_WINDOW)}).`,
      });
    } else if (mine.length === 0 && others.some((r) => (r.sizeVram ?? 0) > 0)) {
      out.push({
        severity: "info",
        text: `${host} has other models loaded now (${othersText}); while they stay loaded, ${w.model} may not fit on the GPU when extract loads it.`,
        fix: `If extract is slow, unload them first (${stop}); Facthouse does not unload them.`,
      });
    }
  }
  return out;
}

export async function runDoctor(
  ctx: DoctorContext,
  opts: { online?: boolean } = {},
): Promise<DoctorReport> {
  const home = normPath(ctx.home, ctx.home);
  const findings: Finding[] = [];

  // Each store folder is probed once.
  const probes = new Map<string, StoreProbe>();
  const probe = (dir: string): StoreProbe => {
    const key = pathKey(dir, ctx);
    if (!probes.has(key)) probes.set(key, ctx.probeStore(dir));
    return probes.get(key)!;
  };
  const homeStore = join(home, DEFAULT_DATA_DIRNAME);
  // Claude Code homes the given stores copy: their profiles are checked too.
  const copiedHomes = (dirs: string[]) =>
    dirs.flatMap((d) =>
      (probe(normPath(d, home)).sources ?? [])
        .filter((src) => src.kind === "claude-code" && typeof src.home === "string" && src.home.trim())
        .map((src) => ({ home: src.home, store: d })),
    );
  const seed = [ctx.cliStore, ...(ctx.isDir(homeStore) ? [homeStore] : [])];
  let profiles = claudeProfilesFor(ctx, copiedHomes(seed));
  let disc = await discoverRegistrations(ctx, profiles);
  // A store found through a registration may copy a profile not read yet: one more round.
  const found = disc.registrations.flatMap((r) => (r.store.kind === "sqlite" ? [r.store.dir] : []));
  const more = claudeProfilesFor(ctx, copiedHomes([...seed, ...found]));
  if (more.length > profiles.length) {
    profiles = more;
    disc = await discoverRegistrations(ctx, profiles);
  }
  // Tools that follow the install run the installed version.
  const installed = ctx.installed;
  for (const r of disc.registrations) {
    // An old command name is a different install whose version doctor cannot read.
    if (r.pinKind === "global-install") r.pin = r.legacy ? null : (installed?.version ?? null);
  }
  const regs = disc.registrations.filter((r) => !r.mayBeInactive);
  const maybe = disc.registrations.filter((r) => r.mayBeInactive);

  // Stores: this command line's, every store a running registration uses, the home default.
  const storeMap = new Map<string, StoreReport>();
  const addStore = (dir: string, cli = false): StoreReport => {
    const n = normPath(dir, home);
    const key = pathKey(n, ctx);
    let s = storeMap.get(key);
    if (!s) {
      s = { dir: n, usedBy: [], cli, ...probe(n) };
      storeMap.set(key, s);
    }
    if (cli) s.cli = true;
    return s;
  };
  addStore(ctx.cliStore, true);
  const others = new Map<string, { label: string; usedBy: number[] }>();
  regs.forEach((r, i) => {
    if (r.store.kind === "sqlite") addStore(r.store.dir).usedBy.push(i);
    else {
      const label = r.store.kind === "postgres" ? `Postgres ${r.store.url}` : r.store.path;
      const o = others.get(label) ?? { label, usedBy: [] };
      o.usedBy.push(i);
      others.set(label, o);
    }
  });
  if (ctx.isDir(homeStore)) addStore(homeStore);
  const stores = [...storeMap.values()].filter((s) => !s.missing || s.usedBy.length > 0 || s.cli);

  let latest: string | null | undefined;
  if (opts.online && ctx.fetchLatest) {
    latest = await ctx.fetchLatest();
    if (latest && ctx.cliVersion && compareVersions(latest, ctx.cliVersion) > 0) {
      findings.push({
        severity: "info",
        text: `Facthouse ${latest} is published; this command line is ${ctx.cliVersion}.`,
      });
    } else if (latest === null) {
      findings.push({ severity: "info", text: "Could not reach npm to check the latest version." });
    }
  }

  if (regs.length === 0) {
    findings.push({ severity: "info", text: "No tool checked here launches Facthouse." });
  }
  if (regs.some((r) => r.pinKind === "global-install" && !r.legacy) && !installed?.version) {
    findings.push({
      severity: "warn",
      text: installed?.binDir
        ? `Some tools run the installed Facthouse: it is installed at ${installed.binDir}, but its version is not readable there, so it is not compared with the others.`
        : "Some tools run the installed Facthouse, but no facthouse or mcp-server-facthouse command was found on this shell's PATH, so their version is unknown here. A desktop app can see a different PATH.",
      fix: installed?.binDir
        ? `Reinstall it: npm install -g ${NPM_PACKAGE}@<version>.`
        : `Install it with npm install -g ${NPM_PACKAGE}@<version>, or check that npm's global folder is on PATH.`,
    });
  }

  for (const s of stores) {
    const users = s.usedBy.map((i) => regs[i]!);
    const cmd = (verb: string) => storeCommand(verb, s.dir);
    const probe = s.missing || s.unreadable || s.provider === "postgres" ? null : s;
    findings.push(...pinFindings(s.dir, users, probe, ctx));
    if (s.missing) {
      if (users.length > 0) {
        findings.push({
          severity: "info",
          text: `${s.dir} has no store yet; ${list(users, false)} will create it when it starts.`,
        });
      }
      continue;
    }
    if (s.logMayFold) {
      findings.push({
        severity: "info",
        text: `${s.dir} had a write-ahead log open; on this Node version (before 22.12) reading it may fold that log into the store file. What the store holds is unchanged.`,
      });
    }
    if (s.unreadable) {
      findings.push({ severity: "warn", text: `${s.dir}: the store could not be opened to read its format.` });
    }

    // This command line would upgrade the store past the tools on it.
    const pinned = users.filter(
      (r) => (r.pinKind === "pinned" || r.pinKind === "global-install") && r.pin !== null,
    );
    if (ctx.cliVersion && s.schema !== undefined && pinned.length > 0) {
      const cliFormat = formatForVersion(ctx.cliVersion, ctx.cliVersion);
      const behind = pinned.filter((r) => {
        const speaks = formatForVersion(r.pin!, ctx.cliVersion);
        return speaks !== null && cliFormat !== null && speaks < cliFormat;
      });
      if (cliFormat !== null && cliFormat > s.schema && behind.length > 0) {
        findings.push({
          severity: "warn",
          text: `This command line is ${ctx.cliVersion} (format ${cliFormat}); ${s.dir} is format ${s.schema}. A command that changes this store, such as ${cmd("consolidate")}, would upgrade it past ${list(behind)}.`,
          fix: `Move those pins to ${ctx.cliVersion} first, or run the command line at their version.`,
        });
      }
    }
    if (users.length === 0) {
      findings.push({ severity: "info", text: `${s.dir} is not used by any tool checked here.` });
    }
    if (s.schema !== undefined && s.schema > SCHEMA_VERSION) {
      findings.push({
        severity: "warn",
        text: `${s.dir} was written by a newer Facthouse (format ${s.schema}); this command line knows format ${SCHEMA_VERSION}.`,
        fix: `Update the command line before running ${cmd("consolidate")}.`,
      });
    }
  }
  for (const o of others.values()) {
    findings.push(...pinFindings(o.label, o.usedBy.map((i) => regs[i]!), null, ctx));
  }

  // Claude Code uses one entry per name: local, else project, else all-projects.
  const byProject = new Map<string, Registration[]>();
  for (const r of regs) {
    if (r.kind !== "hook" && r.client === "claude-code" && (r.scope === "local" || r.scope === "project") && r.project) {
      const k = pathKey(r.project, ctx);
      byProject.set(k, [...(byProject.get(k) ?? []), r]);
    }
  }
  const userEntries = regs.filter((r) => r.kind !== "hook" && r.client === "claude-code" && r.scope === "user");
  for (const entries of byProject.values()) {
    const names = new Set(entries.map((r) => r.name));
    for (const name of names) {
      const local = entries.find((r) => r.scope === "local" && r.name === name);
      const project = entries.find((r) => r.scope === "project" && r.name === name);
      const user = userEntries.find((r) => r.name === name);
      const chain = [local, project, user].filter((r): r is Registration => !!r);
      if (chain.length < 2) continue;
      const [winner, ...losers] = chain;
      const scopeWord = (r: Registration) => (r.scope === "user" ? "all-projects" : r.scope);
      findings.push({
        severity: "warn",
        text: `In ${winner!.project}, Claude Code uses the ${scopeWord(winner!)} entry "${name}"; it replaces the ${losers.map(scopeWord).join(" and ")} ${losers.length === 1 ? "entry" : "entries"} there, including version and store.`,
        fix: `Remove the ${scopeWord(winner!)} entry unless that project should use a different store.`,
      });
    }
  }

  // Two stores reading the same conversations.
  const withSources = stores.filter((s) => s.sources && s.sources.length > 0);
  for (let i = 0; i < withSources.length; i++) {
    for (let j = i + 1; j < withSources.length; j++) {
      const a = withSources[i]!;
      const b = withSources[j]!;
      const hit = a.sources!.find((sa) =>
        b.sources!.some((sb) => sourcesOverlap(sourceKey(sa, ctx), sourceKey(sb, ctx))),
      );
      if (hit) {
        findings.push({
          severity: "warn",
          text: `${a.dir} and ${b.dir} both copy ${hit.kind} conversations from ${normPath(hit.home, home)}: every conversation there lands in both stores, and both spend model calls on it.`,
          fix: `Keep the folder in one store: ${storeCommand("settings", b.dir)}.`,
        });
      }
    }
  }

  for (const f of disc.unreadable) {
    findings.push({ severity: "warn", text: `${f} exists but could not be read as JSON; it was not checked.` });
  }

  if (regs.length > 0 && !findings.some((f) => f.severity === "problem" || f.severity === "warn")) {
    findings.unshift({ severity: "ok", text: "Every tool found is on one exact version per store." });
  }

  // Model health: after the version verdict above, which speaks for pins only.
  for (const s of stores) findings.push(...extractFindings(s, ctx.platform));
  let localModels: LocalModelHost[] | undefined;
  if (opts.online && ctx.ollama) {
    localModels = await checkLocalModels(stores, ctx.ollama, findings);
  }

  return {
    engine: {
      version: ctx.cliVersion,
      store_format: SCHEMA_VERSION,
      ...(latest !== undefined ? { latest } : {}),
    },
    stores,
    other_stores: [...others.values()],
    registrations: regs,
    may_be_inactive: maybe,
    claude_profiles: profiles,
    hooks_not_understood: disc.hooksNotUnderstood,
    ...(installed ? { installed } : {}),
    findings,
    ...(localModels !== undefined ? { local_models: localModels } : {}),
    unreadable: disc.unreadable,
    projects_skipped: disc.projectsSkipped,
    not_checked: CLIENTS_NOT_CHECKED,
  };
}

export function doctorExitCode(report: DoctorReport): number {
  return report.findings.some((f) => f.severity === "problem") ? 1 : 0;
}

const MARK: Record<Severity, string> = {
  ok: "ok     ",
  info: "info   ",
  warn: "warn   ",
  problem: "problem",
};

export function formatDoctor(report: DoctorReport): string {
  const lines: string[] = ["", "Facthouse doctor", ""];
  lines.push(
    `  Engine          ${report.engine.version ?? "unknown"} · store format ${report.engine.store_format}` +
      (report.engine.latest ? ` · latest on npm ${report.engine.latest}` : ""),
  );
  if (report.installed?.binDir) {
    lines.push(
      `  Installed       ${report.installed.version ?? "version unknown"} · ${report.installed.binDir}`,
    );
  }
  lines.push("");
  lines.push("  Stores");
  if (report.stores.length === 0 && report.other_stores.length === 0) lines.push("    none found");
  for (const s of report.stores) {
    const bits: string[] = [];
    if (s.missing) bits.push("not created yet");
    else if (s.provider === "postgres") bits.push("Postgres (settings here; not opened)");
    else if (s.unreadable) bits.push("could not be read");
    else {
      bits.push(`format ${s.schema}`);
      if (s.minWriteSchema !== undefined) bits.push(`changes need format ${s.minWriteSchema}+`);
      if (s.sizeBytes !== undefined) bits.push(formatBytes(s.sizeBytes));
      if (s.backups) bits.push(`${s.backups} backup${s.backups === 1 ? "" : "s"}`);
      if (s.held) bits.push(`${s.held} held line${s.held === 1 ? "" : "s"} waiting`);
      if (s.heldSetAside) bits.push(`${s.heldSetAside} held file${s.heldSetAside === 1 ? "" : "s"} set aside`);
    }
    if (s.cli) bits.push("this command line's store");
    lines.push(`    ${s.dir}`);
    lines.push(`      ${bits.join(" · ")}`);
    lines.push(...modelLines(s));
  }
  for (const o of report.other_stores) {
    lines.push(`    ${o.label}`);
    lines.push(`      not opened`);
  }
  lines.push("");
  lines.push("  Tools that launch Facthouse");
  if (report.registrations.length === 0) lines.push("    none found");
  // The second line: the file, the server's name (a hook's event is already in its label), how it starts.
  const where = (r: Registration) =>
    `      ${r.file} · ${r.kind === "hook" ? "" : `"${r.name}" · `}${r.shape}`;
  for (const r of report.registrations) {
    lines.push(`    ${regLabel(r)}: ${pinLabel(r)} → ${storeLabel(r.store)}`);
    lines.push(where(r));
  }
  if (report.may_be_inactive.length > 0) {
    lines.push("");
    lines.push("  Found, may not be active (not counted above)");
    for (const r of report.may_be_inactive) {
      lines.push(`    ${regLabel(r)}: ${pinLabel(r)} → ${storeLabel(r.store)}`);
      lines.push(`      ${r.file} · "${r.name}" · ${r.mayBeInactive}`);
    }
  }
  lines.push("");
  lines.push("  Claude Code profiles checked");
  for (const p of report.claude_profiles) lines.push(`    ${p.dir} (${p.why.join("; ")})`);
  lines.push(
    `  Not checked: ${report.not_checked}` +
      (report.hooks_not_understood > 0
        ? `; ${report.hooks_not_understood} hook command${report.hooks_not_understood === 1 ? "" : "s"} that mention${report.hooks_not_understood === 1 ? "s" : ""} Facthouse but could not be read`
        : "") +
      ".",
  );
  if (report.projects_skipped > 0) {
    lines.push(
      `  ${report.projects_skipped} project folder${report.projects_skipped === 1 ? "" : "s"} Claude Code lists ${report.projects_skipped === 1 ? "was" : "were"} not checked (missing, network paths, or over ${MAX_PROJECTS_CHECKED}).`,
    );
  }
  if (report.local_models) {
    lines.push("");
    lines.push("  Local models (asked with --online)");
    if (report.local_models.length === 0) lines.push("    no store here uses a local model");
    for (const h of report.local_models) lines.push(...hostLines(h));
  }
  lines.push("");
  lines.push("  Checks");
  for (const f of report.findings) {
    lines.push(`    ${MARK[f.severity]}  ${f.text}`);
    if (f.fix) lines.push(`             ${f.fix}`);
  }
  lines.push("");
  return lines.join("\n");
}

/** A store's models and extract facts, under its line in Stores. */
function modelLines(s: StoreReport): string[] {
  const out: string[] = [];
  const m = s.models;
  if (m && !s.missing) {
    const bits = [`extract ${m.extract}`];
    const local = m.chat.find((c) => c.stages.includes("extract"));
    if (local) bits[0] += ` at ${local.base_url}`;
    if (m.embedding) bits.push(`embedding ${m.embedding.provider}/${m.embedding.model}`);
    out.push(`      models: ${bits.join(" · ")}`);
  }
  const x = s.extract;
  if (x) {
    const bits: string[] = [];
    if (x.waiting !== undefined) {
      let waiting = `${formatCount(x.waiting)} line${x.waiting === 1 ? "" : "s"} waiting`;
      // A store from this format on carries the backlog facts (the count is live, the date cached).
      if (x.waiting > 0 && x.oldest_waiting_at !== undefined) {
        const words = oldestWaitingWords(x.oldest_waiting_at, x.as_of);
        const estimate = x.estimate_hours == null ? "no estimate yet" : `${estimateWords(x.estimate_hours)} at the last run's pace`;
        waiting = words
          ? `${waiting} (${words.said}, ${words.asOf}; ${estimate})`
          : `${waiting}; ${BACKLOG_NOT_MEASURED}`;
      }
      bits.push(waiting);
    }
    if (x.quarantined) bits.push(`quarantined ${quarantineValue(x.quarantined.chunks, x.quarantined.lines)}`);
    if (x.skipped_by_choice) bits.push(`${count(x.skipped_by_choice.lines, "line")} skipped by choice`);
    if (x.failing) bits.push(`failing in ${x.failing.runs} runs in a row`);
    if (bits.length > 0) out.push(`      extract: ${bits.join(" · ")}`);
    const r = x.last_run;
    if (r) {
      const parts = [
        r.at ? `last run ${healthDate(r.at)}` : "last run",
        r.model,
        runPace(r),
        `${formatCount(r.calls)} call${r.calls === 1 ? "" : "s"}, ${formatCount(r.clean)} clean`,
      ];
      const cuts = totalCuts(r.cuts_by_rule);
      if (cuts > 0) parts.push(`${formatCount(cuts)} answer${cuts === 1 ? "" : "s"} not used, chunk${cuts === 1 ? "" : "s"} read again`);
      if (r.loops > 0) parts.push(`${formatCount(r.loops)} line${r.loops === 1 ? "" : "s"} read again after the answer looped`);
      const w = windowWords(r);
      if (w) parts.push(w);
      out.push(`      ${parts.join(" · ")}`);
    }
  }
  return out;
}

/** One local model host under "Local models". */
function hostLines(h: LocalModelHost): string[] {
  const out = [`    ${h.host}`];
  if (h.ollama == null) {
    out.push("      did not answer like Ollama");
    return out;
  }
  out.push(`      Ollama ${h.ollama}`);
  for (const w of h.wanted) {
    const state =
      w.model == null
        ? "no model pinned"
        : w.installed === undefined
          ? "not checked"
          : w.installed
            ? "installed"
            : "not installed";
    out.push(`      ${w.model ?? "chat model"} (${w.uses.join(", ")}): ${state}`);
  }
  if (h.loaded === "failed") out.push("      loaded now: could not be read");
  else if (h.loaded && h.loaded.length === 0) out.push("      loaded now: none");
  else if (h.loaded) {
    out.push("      loaded now:");
    for (const l of h.loaded) {
      const bits = [l.processor ?? "processor not reported"];
      if (l.context != null) bits.unshift(`${formatCount(l.context)}-token context`);
      out.push(`        ${l.name} · ${bits.join(" · ")}`);
    }
  }
  return out;
}

function readTextOrNull(p: string): string | null {
  try {
    return readFileSync(p, "utf-8");
  } catch {
    return null;
  }
}

function isDirOnDisk(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function listDirOnDisk(p: string): string[] {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}

/** Latest published version from the npm registry; null on any failure. */
export async function fetchLatestFromNpm(timeoutMs = 5000): Promise<string | null> {
  try {
    const res = await fetch(
      `https://registry.npmjs.org/${NPM_PACKAGE.replace("/", "%2f")}/latest`,
      { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: unknown };
    return typeof body.version === "string" ? body.version : null;
  } catch {
    return null;
  }
}

/** The real machine. Only the CLI builds this; tests build their own. */
export function machineDoctorContext(opts: {
  cliStore: string;
  cliVersion: string | null;
}): DoctorContext {
  return {
    home: homedir(),
    env: process.env,
    cwd: process.cwd(),
    platform: process.platform,
    cliVersion: opts.cliVersion,
    cliStore: opts.cliStore,
    readText: readTextOrNull,
    isDir: isDirOnDisk,
    listDir: listDirOnDisk,
    probeStore: probeStoreOnDisk,
    fetchLatest: () => fetchLatestFromNpm(),
    ollama: ollamaHostRead(),
    installed: resolveInstalled({
      env: process.env,
      platform: process.platform,
      readText: readTextOrNull,
      home: homedir(),
    }),
  };
}
