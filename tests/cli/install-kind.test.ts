import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { serverFollowsThisInstall, type InstallProbe } from "../../src/cli/install-kind.js";
import { CLI_NAME, SERVER_BIN } from "../../src/identity.js";
import { packageRoot } from "../../src/package-version.js";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

/** A synthetic filesystem: `files` exist; `links` map a path to its real path. */
function probe(opts: {
  pathDirs: string[];
  files?: string[];
  links?: Record<string, string>;
  root: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}): InstallProbe {
  const platform = opts.platform ?? "linux";
  const key = (p: string) => {
    const r = path.resolve(p);
    return platform === "win32" ? r.toLowerCase() : r;
  };
  const files = new Set((opts.files ?? []).map(key));
  const links = new Map(Object.entries(opts.links ?? {}).map(([k, v]) => [key(k), path.resolve(v)]));
  return {
    pathDirs: opts.pathDirs,
    exts: platform === "win32" ? [".cmd", ".ps1", ".exe", ""] : [""],
    packageRoot: opts.root,
    exists: (p) => files.has(key(p)) || links.has(key(p)),
    realpath: (p) => links.get(key(p)) ?? (files.has(key(p)) ? path.resolve(p) : null),
    platform,
    env: opts.env ?? {},
  };
}

/** npm's global layout on POSIX: `<prefix>/bin/<bin>` -> `../lib/node_modules/@facthouse/mcp/…`. */
function posixGlobal(prefix: string, root = path.join(prefix, "lib", "node_modules", "@facthouse", "mcp")) {
  const bin = path.join(prefix, "bin");
  return {
    bin,
    root,
    files: [path.join(prefix, "lib", "node_modules", "@facthouse", "mcp")],
    links: {
      [path.join(bin, SERVER_BIN)]: path.join(root, "dist", "index.js"),
      [path.join(bin, CLI_NAME)]: path.join(root, "dist", "cli", "index.js"),
      // npm link: the global package folder is itself a link to a checkout.
      ...(root !== path.join(prefix, "lib", "node_modules", "@facthouse", "mcp")
        ? { [path.join(prefix, "lib", "node_modules", "@facthouse", "mcp")]: root }
        : {}),
    },
  };
}

/** npm's global layout on Windows: `<prefix>\\<bin>.cmd` beside `<prefix>\\node_modules\\@facthouse\\mcp`. */
function winGlobal(prefix: string) {
  const root = path.join(prefix, "node_modules", "@facthouse", "mcp");
  return {
    root,
    files: [path.join(prefix, `${SERVER_BIN}.cmd`), path.join(prefix, `${CLI_NAME}.cmd`), root],
  };
}

describe("serverFollowsThisInstall", () => {
  it("is true for npm's global layout on POSIX (both commands)", () => {
    const g = posixGlobal(path.resolve("/opt/node"));
    expect(
      serverFollowsThisInstall(
        probe({ pathDirs: [path.resolve("/usr/local/bin"), g.bin], files: g.files, links: g.links, root: g.root }),
      ),
    ).toBe(true);
  });

  it("is true for npm link (the global package folder links to a checkout)", () => {
    const checkout = path.resolve("/home/alex/dev/facthouse");
    const g = posixGlobal(path.resolve("/opt/node"), checkout);
    expect(
      serverFollowsThisInstall(probe({ pathDirs: [g.bin], files: [...g.files, checkout], links: g.links, root: checkout })),
    ).toBe(true);
  });

  it("is true for npm's global shims on Windows (case-insensitive)", () => {
    const prefix = path.resolve("/Users/alex/AppData/Roaming/npm");
    const g = winGlobal(prefix);
    expect(
      serverFollowsThisInstall(
        probe({ pathDirs: [prefix], files: g.files, root: g.root.toUpperCase(), platform: "win32" }),
      ),
    ).toBe(true);
  });

  it("is false for an npx run on POSIX: npx puts the cache's node_modules/.bin first", () => {
    const pkgs = path.resolve("/home/alex/.npm/_npx/a1b2c3/node_modules");
    const root = path.join(pkgs, "@facthouse", "mcp");
    const dotBin = path.join(pkgs, ".bin");
    expect(
      serverFollowsThisInstall(
        probe({
          pathDirs: [dotBin, path.resolve("/usr/bin")],
          files: [root],
          links: {
            [path.join(dotBin, SERVER_BIN)]: path.join(root, "dist", "index.js"),
            [path.join(dotBin, CLI_NAME)]: path.join(root, "dist", "cli", "index.js"),
          },
          root,
          env: { npm_command: "exec" },
        }),
      ),
    ).toBe(false);
  });

  it("is false for an npx run on Windows (cache .bin shims)", () => {
    const pkgs = path.resolve("/Users/alex/AppData/Local/npm-cache/_npx/a1b2c3/node_modules");
    const root = path.join(pkgs, "@facthouse", "mcp");
    const dotBin = path.join(pkgs, ".bin");
    expect(
      serverFollowsThisInstall(
        probe({
          pathDirs: [dotBin],
          files: [path.join(dotBin, `${SERVER_BIN}.cmd`), path.join(dotBin, `${CLI_NAME}.cmd`), root],
          root,
          platform: "win32",
          env: { npm_command: "exec" },
        }),
      ),
    ).toBe(false);
  });

  it("is false for a project devDependency run through npm run (project node_modules/.bin)", () => {
    const pkgs = path.resolve("/home/alex/dev/app/node_modules");
    const root = path.join(pkgs, "@facthouse", "mcp");
    const dotBin = path.join(pkgs, ".bin");
    expect(
      serverFollowsThisInstall(
        probe({
          pathDirs: [dotBin, path.resolve("/usr/bin")],
          files: [root],
          links: {
            [path.join(dotBin, SERVER_BIN)]: path.join(root, "dist", "index.js"),
            [path.join(dotBin, CLI_NAME)]: path.join(root, "dist", "cli", "index.js"),
          },
          root,
        }),
      ),
    ).toBe(false);
  });

  it("is false inside npm exec or npm run even with a global install on PATH", () => {
    const g = posixGlobal(path.resolve("/opt/node"));
    for (const npm_command of ["exec", "run-script"]) {
      expect(
        serverFollowsThisInstall(
          probe({ pathDirs: [g.bin], files: g.files, links: g.links, root: g.root, env: { npm_command } }),
        ),
      ).toBe(false);
    }
  });

  it("is false when a different install comes first on PATH", () => {
    const other = posixGlobal(path.resolve("/home/alex/.nvm"));
    const mine = posixGlobal(path.resolve("/opt/node"));
    expect(
      serverFollowsThisInstall(
        probe({
          pathDirs: [other.bin, mine.bin],
          files: [...other.files, ...mine.files],
          links: { ...other.links, ...mine.links },
          root: mine.root,
        }),
      ),
    ).toBe(false);
  });

  it("is false when the facthouse command resolves elsewhere (hook and server must follow one install)", () => {
    const mine = posixGlobal(path.resolve("/opt/node"));
    const other = posixGlobal(path.resolve("/home/alex/.nvm"));
    expect(
      serverFollowsThisInstall(
        probe({
          pathDirs: [path.resolve("/opt/cli-first"), mine.bin],
          files: [...mine.files, ...other.files],
          links: {
            ...mine.links,
            [path.join(path.resolve("/opt/cli-first"), CLI_NAME)]: path.join(other.root, "dist", "cli", "index.js"),
          },
          root: mine.root,
        }),
      ),
    ).toBe(false);
  });

  it("is false for a shim whose node_modules copy is another package", () => {
    const prefix = path.resolve("/Users/alex/AppData/Roaming/npm");
    const g = winGlobal(prefix);
    expect(
      serverFollowsThisInstall(
        probe({
          pathDirs: [prefix],
          files: g.files,
          root: path.resolve("/dev/app/node_modules/@facthouse/mcp"),
          platform: "win32",
        }),
      ),
    ).toBe(false);
  });
});

describe("SERVER_BIN", () => {
  it("is a package.json bin that starts the server", () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf-8"));
    expect(pkg.bin[SERVER_BIN]).toBe("dist/index.js");
    expect(pkg.bin[CLI_NAME]).toBe("dist/cli/index.js");
  });

  it("packageRoot is the folder holding package.json", () => {
    expect(path.resolve(packageRoot())).toBe(ROOT);
  });
});
