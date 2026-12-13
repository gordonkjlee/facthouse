/**
 * Is the server command on PATH this very package?
 *
 * When `facthouse` runs from a global install, `npm install -g` also put
 * `SERVER_BIN` on PATH, and a client config that runs it with no version
 * follows that install: one `npm install -g` updates every tool. Init offers
 * that form only when the first `SERVER_BIN` on PATH resolves into the
 * package that is running now — not when init runs through npx, from a
 * checkout, or beside an older global install that would win on PATH.
 *
 * npm writes the bin two ways: a symlink into the package (POSIX:
 * `<prefix>/bin/<bin> -> ../lib/node_modules/@facthouse/mcp/dist/index.js`)
 * or shim files beside a `node_modules` folder (Windows:
 * `<prefix>\<bin>.cmd` with `<prefix>\node_modules\@facthouse\mcp`).
 */
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { NPM_PACKAGE, SERVER_BIN } from "../identity.js";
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

/**
 * True when the first `SERVER_BIN` on PATH runs this package. The first hit
 * is what a client would start, so a different install earlier on PATH means
 * no (the client would not follow this one).
 */
export function serverFollowsThisInstall(probe: InstallProbe = machineInstallProbe()): boolean {
  const root = probe.realpath(probe.packageRoot) ?? probe.packageRoot;
  const pkgDir = path.join("node_modules", ...NPM_PACKAGE.split("/"));
  for (const dir of probe.pathDirs) {
    for (const ext of probe.exts) {
      const bin = path.join(dir, SERVER_BIN + ext);
      if (!probe.exists(bin)) continue;
      // Symlinked bin (npm on POSIX, or a hand-made link).
      const target = probe.realpath(bin);
      if (target && inside(target, root, probe.platform)) return true;
      // Shim beside node_modules (npm on Windows; also a POSIX prefix layout).
      for (const candidate of [path.join(dir, pkgDir), path.join(dir, "..", "lib", pkgDir)]) {
        const real = probe.exists(candidate) ? probe.realpath(candidate) : null;
        if (real && norm(real, probe.platform) === norm(root, probe.platform)) return true;
      }
      return false;
    }
  }
  return false;
}
