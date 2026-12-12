/**
 * `facthouse doctor`: which tools on this machine use Facthouse, which
 * version each pins, which store each uses, and what is out of step.
 *
 * Read-only by construction. It never runs a migration, never writes a file
 * or a store, never spends a model call, and touches the network only with
 * `--online`. Client config files hold other servers' settings and secrets:
 * from those files doctor prints only the matched Facthouse entry's client,
 * scope, pin and resolved store, and never a parser error (which can quote
 * neighbouring text).
 */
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
import {
  DEFAULT_DATA_DIRNAME,
  NPM_PACKAGE,
  envName,
  storeCommand,
} from "../identity.js";
import { CONFIG_FILENAME } from "../config.js";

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
];

/** Numeric x.y.z; a pre-release sorts just below its release. Null when not a version. */
export function parseVersion(v: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? -1 : 0];
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 4; i++) {
    if (pa[i] !== pb[i]) return pa[i]! < pb[i]! ? -1 : 1;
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
  /** Copy sources from config.json, as written. */
  sources?: { kind: string; home: string; cwd?: string }[];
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
  /** Wait before the one retry of a file that did not parse. */
  sleep?: (ms: number) => Promise<void>;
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

export type PinKind = "pinned" | "unpinned" | "global-install" | "local-build";

export type StoreRef =
  | { kind: "sqlite"; dir: string }
  | { kind: "postgres"; url: string };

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
  /** Version for `pinned`, else null. */
  pin: string | null;
  /** An old package name (`@factmem/mcp`, `@openmem/mcp`). */
  legacy?: string;
  store: StoreRef;
}

interface ServerEntry {
  command?: unknown;
  args?: unknown;
  env?: unknown;
}

const PACKAGE_RE = /^(@facthouse\/mcp|@factmem\/mcp|@openmem\/mcp)(?:@([^\s]+))?$/i;
const GLOBAL_BIN_RE = /(^|[\\/])mcp-server-facthouse(\.cmd|\.ps1|\.exe)?$/i;
const LOCAL_BUILD_RE = /facthouse[^\s]*[\\/]dist[\\/]index\.js$/i;

function baseCommand(cmd: string): string {
  const b = cmd.replace(/\\/g, "/").split("/").pop() ?? cmd;
  return b.replace(/\.(cmd|exe|ps1|bat)$/i, "").toLowerCase();
}

/** Classify one server entry. Null when it does not launch Facthouse. */
export function matchEntry(
  entry: ServerEntry,
  home: string,
): Omit<Registration, "client" | "scope" | "file" | "name" | "project"> | null {
  if (!entry || typeof entry !== "object") return null;
  const command = typeof entry.command === "string" ? entry.command : "";
  const args = Array.isArray(entry.args)
    ? entry.args.filter((a): a is string => typeof a === "string")
    : [];
  const tokens = [command, ...args].map((t) => t.trim().replace(/^["']|["']$/g, ""));
  let pinKind: PinKind | null = null;
  let pin: string | null = null;
  let legacy: string | undefined;
  for (const t of tokens) {
    const m = PACKAGE_RE.exec(t);
    if (m) {
      const name = m[1]!.toLowerCase();
      if (name !== NPM_PACKAGE) legacy = name;
      if (m[2] && m[2] !== "latest") {
        pinKind = "pinned";
        pin = m[2];
      } else {
        pinKind = "unpinned";
      }
      break;
    }
    if (GLOBAL_BIN_RE.test(t)) {
      pinKind = "global-install";
      break;
    }
    if (LOCAL_BUILD_RE.test(t)) {
      pinKind = "local-build";
      break;
    }
  }
  if (!pinKind) return null;

  const base = baseCommand(command);
  const lowerArgs = args.map((a) => baseCommand(a));
  let shape = base || "unknown";
  if (base === "cmd" && lowerArgs.includes("npx")) shape = "cmd /c npx";
  else if (base === "pnpm" && args.includes("dlx")) shape = "pnpm dlx";
  else if (pinKind === "global-install") shape = "global install";
  else if (pinKind === "local-build") shape = "node (local build)";

  const env =
    entry.env && typeof entry.env === "object"
      ? (entry.env as Record<string, unknown>)
      : {};
  const envStr = (k: string): string | undefined => {
    const v = env[k];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };
  let store: StoreRef;
  const dataIdx = args.findIndex((a) => a === "--data");
  const dataArg =
    dataIdx >= 0 && args[dataIdx + 1]
      ? args[dataIdx + 1]
      : args.find((a) => a.startsWith("--data="))?.slice("--data=".length);
  if (envStr(envName("STORAGE")) === "postgres") {
    store = { kind: "postgres", url: redactUrl(envStr(envName("POSTGRES_URL")) ?? "") };
  } else {
    const dir =
      dataArg ?? envStr(envName("DATA")) ?? join(home, DEFAULT_DATA_DIRNAME);
    store = { kind: "sqlite", dir: normPath(dir, home) };
  }
  return { shape, pinKind, pin, ...(legacy ? { legacy } : {}), store };
}

/** Postgres URL with the user and password removed. Empty → "(no URL set)". */
export function redactUrl(url: string): string {
  if (!url) return "(no URL set)";
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return "(URL not shown)";
  }
}

/** Read a JSON object; null when missing or unparseable (never the parser's message). */
async function readJson(
  p: string,
  ctx: DoctorContext,
  unreadable: string[],
): Promise<Record<string, unknown> | null> {
  const first = ctx.readText(p);
  if (first === null) return null;
  const parse = (text: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(text.replace(/^\uFEFF/, ""));
      return v && typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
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

function collect(
  doc: Record<string, unknown> | null,
  base: Pick<Registration, "client" | "scope" | "file" | "project">,
  home: string,
  into: Registration[],
): void {
  for (const [name, entry] of Object.entries(serversOf(doc))) {
    const m = matchEntry(entry, home);
    if (m) into.push({ ...base, name, ...m });
  }
}

/** Project folders checked for a `.mcp.json`, at most. */
export const MAX_PROJECTS_CHECKED = 50;

/** Plugin folders are walked this deep, at most. */
const PLUGIN_DEPTH = 6;

function findPluginMcpFiles(root: string, ctx: DoctorContext, depth = 0, out: string[] = []): string[] {
  if (depth > PLUGIN_DEPTH || out.length >= 200 || !ctx.isDir(root)) return out;
  for (const name of ctx.listDir(root)) {
    const full = join(root, name);
    if (name === ".mcp.json" || name === "mcp.json") {
      if (!ctx.isDir(full)) out.push(full);
    } else if (!name.startsWith(".") || name === ".claude-plugin" || name === ".cursor-plugin") {
      if (ctx.isDir(full)) findPluginMcpFiles(full, ctx, depth + 1, out);
    }
  }
  return out;
}

export interface Discovery {
  registrations: Registration[];
  /** Config files that exist but did not parse. */
  unreadable: string[];
  /** Project folders listed by Claude Code that were not checked (cap, UNC/WSL, missing). */
  projectsSkipped: number;
  checkedFiles: number;
}

export async function discoverRegistrations(ctx: DoctorContext): Promise<Discovery> {
  const regs: Registration[] = [];
  const unreadable: string[] = [];
  let projectsSkipped = 0;
  let checkedFiles = 0;
  const home = normPath(ctx.home, ctx.home);
  // One file is read once: the cwd can be the home folder, where Cursor's
  // project file is its global file.
  const seenFiles = new Set<string>();
  const read = async (p: string) => {
    const key = pathKey(p, ctx);
    if (seenFiles.has(key)) return null;
    seenFiles.add(key);
    const doc = await readJson(p, ctx, unreadable);
    if (doc) checkedFiles++;
    return doc;
  };

  // Claude Code: user and local scopes live in the profile's state file.
  const claudeDir = ctx.env.CLAUDE_CONFIG_DIR?.trim()
    ? normPath(ctx.env.CLAUDE_CONFIG_DIR, home)
    : join(home, ".claude");
  const stateFile = ctx.env.CLAUDE_CONFIG_DIR?.trim()
    ? join(claudeDir, ".claude.json")
    : join(home, ".claude.json");
  const state = await read(stateFile);
  collect(state, { client: "claude-code", scope: "user", file: stateFile }, home, regs);
  const projectPaths: string[] = [];
  const projects = state?.projects;
  if (projects && typeof projects === "object" && !Array.isArray(projects)) {
    for (const [proj, value] of Object.entries(projects as Record<string, unknown>)) {
      if (value && typeof value === "object") {
        collect(
          value as Record<string, unknown>,
          { client: "claude-code", scope: "local", file: stateFile, project: normPath(proj, home) },
          home,
          regs,
        );
      }
      projectPaths.push(proj);
    }
  }
  const cwd = normPath(ctx.cwd, home);
  const seenProjects = new Set<string>();
  const candidates = [cwd, ...projectPaths.map((p) => normPath(p, home))];
  let checkedProjects = 0;
  for (const proj of candidates) {
    const key = pathKey(proj, ctx);
    if (seenProjects.has(key)) continue;
    seenProjects.add(key);
    if (isUncOrWsl(proj) || checkedProjects >= MAX_PROJECTS_CHECKED || !ctx.isDir(proj)) {
      projectsSkipped++;
      continue;
    }
    checkedProjects++;
    const f = join(proj, ".mcp.json");
    collect(await read(f), { client: "claude-code", scope: "project", file: f, project: proj }, home, regs);
  }
  // The cwd itself is not a "listed project": do not count it as skipped.
  if (!ctx.isDir(cwd) || isUncOrWsl(cwd)) projectsSkipped = Math.max(0, projectsSkipped - 1);
  for (const f of findPluginMcpFiles(join(claudeDir, "plugins"), ctx)) {
    collect(await read(f), { client: "claude-code", scope: "plugin", file: f }, home, regs);
  }

  // Cursor: global, plugins, this folder's project file.
  const cursorDir = join(home, ".cursor");
  const cursorGlobal = join(cursorDir, "mcp.json");
  collect(await read(cursorGlobal), { client: "cursor", scope: "user", file: cursorGlobal }, home, regs);
  for (const f of findPluginMcpFiles(join(cursorDir, "plugins"), ctx)) {
    collect(await read(f), { client: "cursor", scope: "plugin", file: f }, home, regs);
  }
  const cursorProject = join(cwd, ".cursor", "mcp.json");
  collect(await read(cursorProject), { client: "cursor", scope: "project", file: cursorProject, project: cwd }, home, regs);

  // Per-user application config folders.
  const appData = ctx.env.APPDATA?.trim()
    ? normPath(ctx.env.APPDATA, home)
    : join(home, "AppData", "Roaming");
  const appRoot =
    ctx.platform === "win32"
      ? appData
      : ctx.platform === "darwin"
        ? join(home, "Library", "Application Support")
        : ctx.env.XDG_CONFIG_HOME?.trim()
          ? normPath(ctx.env.XDG_CONFIG_HOME, home)
          : join(home, ".config");
  const desktop = join(appRoot, "Claude", "claude_desktop_config.json");
  collect(await read(desktop), { client: "claude-desktop", scope: "app", file: desktop }, home, regs);
  const vscode = join(appRoot, "Code", "User", "mcp.json");
  collect(await read(vscode), { client: "vscode", scope: "user", file: vscode }, home, regs);
  const copilotHome = ctx.env.COPILOT_HOME?.trim()
    ? normPath(ctx.env.COPILOT_HOME, home)
    : join(home, ".copilot");
  const copilot = join(copilotHome, "mcp-config.json");
  collect(await read(copilot), { client: "copilot", scope: "user", file: copilot }, home, regs);
  const windsurf = join(home, ".codeium", "windsurf", "mcp_config.json");
  collect(await read(windsurf), { client: "windsurf", scope: "user", file: windsurf }, home, regs);

  return { registrations: regs, unreadable, projectsSkipped, checkedFiles };
}

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

/** Read-only probe: `query_only`, never a migration, never a write. */
export function probeStoreOnDisk(dir: string): StoreProbe {
  let provider: "sqlite" | "postgres" = "sqlite";
  let sources: StoreProbe["sources"];
  try {
    const doc = JSON.parse(readFileSync(path.join(dir, CONFIG_FILENAME), "utf-8"));
    if (doc?.storage?.provider === "postgres") provider = "postgres";
    if (Array.isArray(doc?.sources)) {
      sources = doc.sources
        .filter((s: unknown) => s && typeof s === "object")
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
  if (provider === "postgres") return { provider, ...(sources ? { sources } : {}) };
  const dbPath = path.join(dir, "memory.db");
  if (!existsSync(dbPath)) return { provider, missing: true, ...(sources ? { sources } : {}) };
  let sizeBytes: number | undefined;
  try {
    sizeBytes = statSync(dbPath).size;
  } catch {
    // Size is informational.
  }
  let backups = 0;
  try {
    backups = readdirSync(path.join(dir, "backups")).filter((n) => n.endsWith(".db")).length;
  } catch {
    // No backups folder.
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath);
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
    return {
      provider,
      schema,
      ...(minWriteSchema !== undefined ? { minWriteSchema } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      backups,
      ...(sources ? { sources } : {}),
    };
  } catch {
    return { provider, unreadable: true, ...(sources ? { sources } : {}) };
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
  /** Registrations (indexes into `registrations`) that use this store. */
  usedBy: number[];
  /** This command line's own store. */
  cli: boolean;
}

export interface DoctorReport {
  engine: { version: string | null; store_format: number; latest?: string | null };
  stores: StoreReport[];
  postgres: { url: string; usedBy: number[] }[];
  registrations: Registration[];
  findings: Finding[];
  unreadable: string[];
  projects_skipped: number;
  not_checked: string;
}

function regLabel(r: Registration): string {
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
  return `${CLIENT_LABEL[r.client]} (${where})`;
}

function pinLabel(r: Registration): string {
  switch (r.pinKind) {
    case "pinned":
      return r.pin!;
    case "unpinned":
      return "unpinned (whatever npx has cached)";
    case "global-install":
      return "the global install";
    case "local-build":
      return "a local build";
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

export async function runDoctor(
  ctx: DoctorContext,
  opts: { online?: boolean } = {},
): Promise<DoctorReport> {
  const home = normPath(ctx.home, ctx.home);
  const disc = await discoverRegistrations(ctx);
  const regs = disc.registrations;
  const findings: Finding[] = [];

  // Stores: this command line's, every store a registration uses, and the home default.
  const storeMap = new Map<string, StoreReport>();
  const addStore = (dir: string, cli = false): StoreReport => {
    const n = normPath(dir, home);
    const key = pathKey(n, ctx);
    let s = storeMap.get(key);
    if (!s) {
      s = { dir: n, usedBy: [], cli, ...ctx.probeStore(n) };
      storeMap.set(key, s);
    }
    if (cli) s.cli = true;
    return s;
  };
  addStore(ctx.cliStore, true);
  const postgres = new Map<string, { url: string; usedBy: number[] }>();
  regs.forEach((r, i) => {
    if (r.store.kind === "sqlite") addStore(r.store.dir).usedBy.push(i);
    else {
      const p = postgres.get(r.store.url) ?? { url: r.store.url, usedBy: [] };
      p.usedBy.push(i);
      postgres.set(r.store.url, p);
    }
  });
  const homeStore = join(home, DEFAULT_DATA_DIRNAME);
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
    findings.push({
      severity: "info",
      text: "No tool checked here launches Facthouse.",
    });
  }

  for (const s of stores) {
    const users = s.usedBy.map((i) => regs[i]!);
    const cmd = (verb: string) => storeCommand(verb, s.dir);
    if (s.missing) {
      if (users.length > 0) {
        findings.push({
          severity: "info",
          text: `${s.dir} has no store yet; ${users.map(regLabel).join(", ")} will create it when it starts.`,
        });
      }
      continue;
    }
    if (s.unreadable) {
      findings.push({
        severity: "warn",
        text: `${s.dir}: the store could not be opened to read its format.`,
      });
    }

    // Versions on this store. A fix names a version that can change it: the
    // newest pin, raised to the first release that writes the store's format.
    const pinned = users.filter((r) => r.pinKind === "pinned");
    const distinct = [...new Set(pinned.map((r) => r.pin!))].sort(compareVersions);
    const floor = s.schema !== undefined ? firstReleaseForFormat(s.schema, ctx.cliVersion) : null;
    const target = (() => {
      const newest = distinct[distinct.length - 1] ?? null;
      if (!floor) return newest;
      if (!newest) return floor;
      return compareVersions(newest, floor) >= 0 ? newest : floor;
    })();
    const towards = target ? `to ${target} or later` : "to one version";
    if (distinct.length > 1) {
      findings.push({
        severity: "problem",
        text: `${s.dir} is used by different versions: ${pinned
          .map((r) => `${regLabel(r)} ${r.pin}`)
          .join("; ")}.`,
        fix: `Move every pin on that store together, ${towards}, in one sitting, then restart those tools.`,
      });
    }
    for (const r of users) {
      if (r.pinKind === "unpinned") {
        findings.push({
          severity: "warn",
          text: `${regLabel(r)} runs Facthouse unpinned on ${s.dir}: it starts whatever version npx has cached, and can upgrade the store without you choosing.`,
          fix: `Pin it (${NPM_PACKAGE}@<version>) to the same version as the other tools on that store.`,
        });
      }
      if (r.legacy) {
        findings.push({
          severity: "problem",
          text: `${regLabel(r)} still launches the old package ${r.legacy}.`,
          fix: `Replace it with ${NPM_PACKAGE}@<version>.`,
        });
      }
    }
    if (s.schema !== undefined) {
      const older = pinned.filter((r) => {
        const speaks = formatForVersion(r.pin!, ctx.cliVersion);
        return speaks !== null && speaks < s.schema!;
      });
      if (older.length > 0) {
        findings.push({
          severity: "problem",
          text: `${older.map((r) => `${regLabel(r)} ${r.pin}`).join("; ")} ${older.length === 1 ? "is" : "are"} older than ${s.dir} (format ${s.schema}) and may change it with older rules.`,
          fix: `Move ${older.length === 1 ? "its pin" : "those pins"} ${towards}.`,
        });
      }
    }
    if (s.minWriteSchema !== undefined) {
      const blocked = pinned.filter((r) => {
        const speaks = formatForVersion(r.pin!, ctx.cliVersion);
        return speaks !== null && speaks < s.minWriteSchema!;
      });
      if (blocked.length > 0) {
        findings.push({
          severity: "problem",
          text: `${blocked.map((r) => `${regLabel(r)} ${r.pin}`).join("; ")} can read ${s.dir} but can no longer save to it.`,
          fix: `Move ${blocked.length === 1 ? "its pin" : "those pins"} ${towards}.`,
        });
      }
    }

    // This command line would upgrade the store past the tools on it.
    if (ctx.cliVersion && s.schema !== undefined && pinned.length > 0) {
      const cliFormat = formatForVersion(ctx.cliVersion, ctx.cliVersion);
      const behind = pinned.filter((r) => {
        const speaks = formatForVersion(r.pin!, ctx.cliVersion);
        return speaks !== null && cliFormat !== null && speaks < cliFormat;
      });
      if (cliFormat !== null && cliFormat > s.schema && behind.length > 0) {
        findings.push({
          severity: "warn",
          text: `This command line is ${ctx.cliVersion} (format ${cliFormat}); ${s.dir} is format ${s.schema}. A command that changes this store, such as ${cmd("consolidate")}, would upgrade it past ${behind.map((r) => `${regLabel(r)} ${r.pin}`).join("; ")}.`,
          fix: `Move those pins to ${ctx.cliVersion} first, or run the command line at their version.`,
        });
      }
    }

    if (users.length === 0 && !s.missing) {
      findings.push({
        severity: "info",
        text: `${s.dir} is not used by any tool checked here.`,
      });
    }
    if (s.schema !== undefined && s.schema > SCHEMA_VERSION) {
      findings.push({
        severity: "warn",
        text: `${s.dir} was written by a newer Facthouse (format ${s.schema}); this command line knows format ${SCHEMA_VERSION}.`,
        fix: `Update the command line before running ${cmd("consolidate")}.`,
      });
    }
  }

  // Claude Code: a project or local entry replaces the all-projects entry of the same name.
  const userNames = new Set(
    regs.filter((r) => r.client === "claude-code" && r.scope === "user").map((r) => r.name),
  );
  for (const r of regs) {
    if (r.client === "claude-code" && (r.scope === "local" || r.scope === "project") && userNames.has(r.name)) {
      findings.push({
        severity: "warn",
        text: `In ${r.project}, Claude Code's ${r.scope} entry "${r.name}" replaces your all-projects entry there, including its version and store.`,
        fix: `Remove the ${r.scope} entry unless that project should use a different store.`,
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
    findings.push({ severity: "warn", text: `${f} exists but is not valid JSON; it was not checked.` });
  }

  if (regs.length > 0 && !findings.some((f) => f.severity === "problem" || f.severity === "warn")) {
    findings.unshift({ severity: "ok", text: "Every tool found is on one version per store." });
  }

  return {
    engine: {
      version: ctx.cliVersion,
      store_format: SCHEMA_VERSION,
      ...(latest !== undefined ? { latest } : {}),
    },
    stores,
    postgres: [...postgres.values()],
    registrations: regs,
    findings,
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
  lines.push("");
  lines.push("  Stores");
  if (report.stores.length === 0 && report.postgres.length === 0) lines.push("    none found");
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
    }
    if (s.cli) bits.push("this command line's store");
    lines.push(`    ${s.dir}`);
    lines.push(`      ${bits.join(" · ")}`);
  }
  for (const p of report.postgres) {
    lines.push(`    Postgres ${p.url}`);
    lines.push(`      not opened`);
  }
  lines.push("");
  lines.push("  Tools that launch Facthouse");
  if (report.registrations.length === 0) lines.push("    none found");
  for (const r of report.registrations) {
    const store = r.store.kind === "sqlite" ? r.store.dir : `Postgres ${r.store.url}`;
    lines.push(`    ${regLabel(r)}: ${pinLabel(r)} → ${store}`);
    lines.push(`      ${r.file} · "${r.name}" · ${r.shape}`);
  }
  lines.push(`    Not checked: ${report.not_checked}.`);
  if (report.projects_skipped > 0) {
    lines.push(
      `    ${report.projects_skipped} project folder${report.projects_skipped === 1 ? "" : "s"} Claude Code lists were not checked (missing, network paths, or over ${MAX_PROJECTS_CHECKED}).`,
    );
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
  };
}
