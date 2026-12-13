import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { serverFollowsThisInstall, type InstallProbe } from "../../src/cli/install-kind.js";
import { SERVER_BIN } from "../../src/identity.js";
import { packageRoot } from "../../src/package-version.js";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

/** A synthetic filesystem: `files` exist; `links` map a path to its real path. */
function probe(opts: {
  pathDirs: string[];
  files: string[];
  links?: Record<string, string>;
  root: string;
  platform?: NodeJS.Platform;
}): InstallProbe {
  const platform = opts.platform ?? "linux";
  const key = (p: string) => {
    const r = path.resolve(p);
    return platform === "win32" ? r.toLowerCase() : r;
  };
  const files = new Set(opts.files.map(key));
  const links = new Map(Object.entries(opts.links ?? {}).map(([k, v]) => [key(k), path.resolve(v)]));
  return {
    pathDirs: opts.pathDirs,
    exts: platform === "win32" ? [".cmd", ".ps1", ".exe", ""] : [""],
    packageRoot: opts.root,
    exists: (p) => files.has(key(p)) || links.has(key(p)),
    realpath: (p) => links.get(key(p)) ?? (files.has(key(p)) ? path.resolve(p) : null),
    platform,
  };
}

describe("serverFollowsThisInstall", () => {
  const root = path.resolve("/opt/node/lib/node_modules/@facthouse/mcp");

  it("is true when the first server command on PATH is a symlink into this package", () => {
    const bin = path.resolve("/opt/node/bin", SERVER_BIN);
    expect(
      serverFollowsThisInstall(
        probe({
          pathDirs: [path.resolve("/usr/local/bin"), path.resolve("/opt/node/bin")],
          files: [root],
          links: { [bin]: path.join(root, "dist", "index.js") },
          root,
        }),
      ),
    ).toBe(true);
  });

  it("is true for an npm shim beside node_modules (Windows layout)", () => {
    const prefix = path.resolve("/Users/alex/AppData/Roaming/npm");
    const pkg = path.join(prefix, "node_modules", "@facthouse", "mcp");
    expect(
      serverFollowsThisInstall(
        probe({
          pathDirs: [prefix],
          files: [path.join(prefix, `${SERVER_BIN}.cmd`), pkg],
          root: pkg.toUpperCase(),
          platform: "win32",
        }),
      ),
    ).toBe(true);
  });

  it("is false when a different install comes first on PATH", () => {
    const other = path.resolve("/home/alex/.nvm/bin");
    const mine = path.resolve("/opt/node/bin");
    expect(
      serverFollowsThisInstall(
        probe({
          pathDirs: [other, mine],
          files: [root],
          links: {
            [path.join(other, SERVER_BIN)]: path.resolve("/home/alex/.nvm/lib/node_modules/@facthouse/mcp/dist/index.js"),
            [path.join(mine, SERVER_BIN)]: path.join(root, "dist", "index.js"),
          },
          root,
        }),
      ),
    ).toBe(false);
  });

  it("is false with no server command on PATH (npx run or a checkout)", () => {
    expect(
      serverFollowsThisInstall(probe({ pathDirs: [path.resolve("/usr/bin")], files: [root], root })),
    ).toBe(false);
  });

  it("is false for a shim whose node_modules holds another copy", () => {
    const prefix = path.resolve("/Users/alex/AppData/Roaming/npm");
    expect(
      serverFollowsThisInstall(
        probe({
          pathDirs: [prefix],
          files: [
            path.join(prefix, `${SERVER_BIN}.cmd`),
            path.join(prefix, "node_modules", "@facthouse", "mcp"),
          ],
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
  });

  it("packageRoot is the folder holding package.json", () => {
    expect(path.resolve(packageRoot())).toBe(ROOT);
  });
});
