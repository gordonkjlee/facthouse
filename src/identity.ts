/**
 * Product identifiers. One definition — CLI, MCP snippets, env, data dir,
 * README tests, and publish smoke import from here. Do not copy these strings
 * into a second file.
 *
 * Facthouse is a hard cut. Previous names (FactMem, OpenMemory) are not
 * read, not published, and not emitted. Existing stores stay where they
 * are until the operator moves them.
 */

export const PRODUCT_NAME = "Facthouse";
export const PRODUCT_SLUG = "facthouse";
export const CLI_NAME = "facthouse";
export const NPM_PACKAGE = "@facthouse/mcp";
/**
 * The server command `npm install -g` puts on PATH (`package.json` `bin`). A
 * client config that runs it with no version follows the installed package:
 * one `npm install -g` updates every tool.
 */
export const SERVER_BIN = "mcp-server-facthouse";
export const DEFAULT_MCP_SERVER_NAME = "facthouse";
export const GITHUB_REPO = "gordonkjlee/facthouse";
export const HOMEPAGE = "https://facthouse.dev";
/** Listings, npm, and server.json. README first prose is longer; do not paste this into the README lede. */
export const LOCKUP =
  "Neuroscience-inspired memory that learns your facts as they evolve, across your AI agents.";
export const DEFAULT_DATA_DIRNAME = ".facthouse";
export const ENV_PREFIX = "FACTHOUSE";
export const LOG_PREFIX = "[facthouse]";
export const INSPECT_TITLE = "Facthouse inspect";
export const BRIEFING_HEADING = "# Facthouse Briefing";
export const WINDOWS_PIPE_PREFIX = "facthouse";

export function envName(suffix: string, prefix: string = ENV_PREFIX): string {
  return `${prefix}_${suffix}`;
}

/** Empty / whitespace is unset. Only the Facthouse prefix is read. */
export function envValue(
  suffix: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const value = env[envName(suffix)]?.trim();
  if (value) return value;
  return undefined;
}

export function envIsSet(
  suffix: string,
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return envValue(suffix, env) === value;
}

/** npm spec for MCP snippets, e.g. `@facthouse/mcp@0.26.0`. */
export function npmPackageSpec(version: string | null | undefined): string {
  return version ? `${NPM_PACKAGE}@${version}` : NPM_PACKAGE;
}

/**
 * Path-free CLI. The MCP paste does not put the bin on PATH. Quote the
 * package so PowerShell does not splat. Pin `spec` in snippets.
 */
export function pathFreeCli(argv: string, spec: string = NPM_PACKAGE): string {
  const rest = argv.trim() ? ` ${argv.trim()}` : "";
  return `npx -y -p "${spec}" -- ${CLI_NAME}${rest}`;
}

/**
 * `--data` value for a terminal: forward slashes, bare when every character
 * is safe in Git Bash and PowerShell, otherwise quoted. Double quotes by
 * default (they also work in cmd.exe); single quotes when the path holds `$`,
 * a backtick or `"`, which both shells would expand or end inside double
 * quotes.
 */
export function cliDataArg(dataDir: string): string {
  const normalised = dataDir.replace(/\\/g, "/");
  if (/^[A-Za-z0-9._/:~+-]+$/.test(normalised)) return normalised;
  if (/[$`"]/.test(normalised) && !normalised.includes("'")) return `'${normalised}'`;
  return `"${normalised}"`;
}

/**
 * A printed command that works on a store names that store. Without `--data`
 * the line resolves its own store (env, then the nearest `.facthouse`, then
 * the home store), so a resume copied from one store runs against another.
 */
export function storeCommand(verbAndFlags: string, dataDir: string): string {
  return `${CLI_NAME} ${verbAndFlags} --data ${cliDataArg(dataDir)}`;
}

/** Env keys that select a store. Tests must strip this prefix. */
export const STORE_ENV_KEYS: readonly string[] = [
  envName("DATA"),
  envName("SUBPROCESS"),
  envName("STORAGE"),
  envName("POSTGRES_URL"),
];

/** Set on the intelligence CLI child so argv0 refuses to recurse. */
export function subprocessGuardEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...env,
    [envName("SUBPROCESS")]: "1",
  };
}
