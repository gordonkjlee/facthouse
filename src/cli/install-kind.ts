/**
 * Does this run come from npm's global install, with both commands on PATH?
 *
 * When `facthouse` runs from a global install, `npm install -g` also put
 * `SERVER_BIN` and `CLI_NAME` on PATH, and a client config (or hook) that
 * runs them with no version follows that install: one `npm install -g`
 * updates every tool. Init offers that form only when the first of each on
 * PATH is this very package in npm's global layout — not when init runs
 * through npx or npm run (they put a `node_modules/.bin` first on PATH whose
 * bins point into the running package, but vanish after the run), from a
 * project devDependency, from a checkout, or beside an older global install
 * that would win on PATH.
 *
 * npm's global layout:
 * - POSIX: `<prefix>/bin/<bin>` is a symlink into
 *   `<prefix>/lib/node_modules/@facthouse/mcp` (npm link: that folder is
 *   itself a link to a checkout, which still counts).
 * - Windows: `<prefix>\<bin>.cmd` shims beside
 *   `<prefix>\node_modules\@facthouse\mcp`.
 */
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { CLI_NAME, NPM_PACKAGE, SERVER_BIN } from "../identity.js";
import { packageRoot } from "../package-version.js";

export interface InstallProbe {
  /** PATH entries, in order. */
  pathDirs: readonly string[];
  /** File extensions to try for a bare command name (Windows PATHEXT shims). */
  exts: readonly string[];
  /** Folder of the package running now. */
  packageRoot: string;
  exists(p: string): boolean;
  /** Real path, or null when it cannot be resolved. */
  realpath(p: string): string | null;
  platform: NodeJS.Platform;
  /** The run's environment (`npm_command` marks npx / npm run). */
  env: NodeJS.ProcessEnv;
}

export function machineInstallProbe(env: NodeJS.ProcessEnv = process.env): InstallProbe {
  const platform = process.platform;
  const rawPath = env.PATH ?? env.Path ?? "";
  return {
    pathDirs: rawPath.split(path.delimiter).filter((d) => d.trim().length > 0),
    exts: platform === "win32" ? [".cmd", ".ps1", ".exe", ""] : [""],
    packageRoot: packageRoot(),
    exists: (p) => existsSync(p),
    realpath: (p) => {
      try {
        return realpathSync(p);
      } catch {
        return null;
      }
    },
    platform,
    env,
  };
}

function norm(p: string, platform: NodeJS.Platform): string {
  const r = path.resolve(p).replace(/[\\/]+$/, "");
  return platform === "win32" ? r.toLowerCase() : r;
}

function inside(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const c = norm(child, platform);
  const p = norm(parent, platform);
  return c === p || c.startsWith(p + path.sep) || c.startsWith(p + "/");
}

/** A `…/node_modules/.bin` folder: npx's cache or a project's local bins. */
function isLocalBinDir(dir: string): boolean {
  const parts = path.resolve(dir).split(/[\\/]+/).filter(Boolean);
  return parts.length >= 2 && parts[parts.length - 1] === ".bin" && parts[parts.length - 2] === "node_modules";
}

/**
 * True when the first `name` on PATH (skipping `node_modules/.bin` folders,
 * which only exist for the length of an npx / npm run) is this package in
 * npm's global layout. The first hit is what a client or hook would start,
 * so a different install earlier on PATH means no.
 */
function firstOnPathIsThisGlobal(name: string, probe: InstallProbe, root: string): boolean {
  const pkgParts = NPM_PACKAGE.split("/");
  for (const dir of probe.pathDirs) {
    if (isLocalBinDir(dir)) continue;
    for (const ext of probe.exts) {
      const bin = path.join(dir, name + ext);
      if (!probe.exists(bin)) continue;
      // The global package folder this bin belongs to, by npm's layout.
      const globalPkg =
        probe.platform === "win32"
          ? path.join(dir, "node_modules", ...pkgParts)
          : path.join(dir, "..", "lib", "node_modules", ...pkgParts);
      const pkgReal = probe.exists(globalPkg) ? probe.realpath(globalPkg) : null;
      if (!pkgReal || norm(pkgReal, probe.platform) !== norm(root, probe.platform)) return false;
      if (probe.platform === "win32") return true; // shim beside the package
      // POSIX: the bin must be npm's symlink into that package.
      const target = probe.realpath(bin);
      return target !== null && inside(target, root, probe.platform);
    }
  }
  return false;
}

/**
 * True when init runs from npm's global install and both `SERVER_BIN` (what
 * clients start) and `CLI_NAME` (what hooks run) first on PATH are this
 * package, so configs and hooks that name no version follow one install.
 * Never inside npx / npm exec or npm run.
 */
export function serverFollowsThisInstall(probe: InstallProbe = machineInstallProbe()): boolean {
  const npmCommand = probe.env.npm_command ?? "";
  if (npmCommand === "exec" || npmCommand === "run-script") return false;
  const root = probe.realpath(probe.packageRoot) ?? probe.packageRoot;
  return (
    firstOnPathIsThisGlobal(SERVER_BIN, probe, root) && firstOnPathIsThisGlobal(CLI_NAME, probe, root)
  );
}
