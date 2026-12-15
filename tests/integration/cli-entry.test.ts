/**
 * CLI entry-point integration tests.
 *
 * `src/cli/run.ts` runs on import (loaded from `src/cli/index.ts`), so its dispatch, recursion guard,
 * argument precedence, and exit codes are unreachable from unit tests — the
 * only way to exercise them is to spawn the built CLI as a real subprocess.
 * Both bugs found in this area (a silently no-opping `init`, an unparseable
 * MCP snippet) were invisible to unit tests and only appeared when run.
 *
 * Requires a build: CI runs `build` before `test`. Skips when dist is absent
 * rather than failing with a confusing module-not-found.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { INIT_PROMPTS } from "../../src/cli/init-knobs.js";
import {
  claudeMcpAddLines,
  claudeMcpRemoveLines,
  mcpConfigSnippet,
  mcpServerName,
} from "../../src/cli/init.js";
import { packageVersion } from "../../src/package-version.js";
import { CLI_NAME, SERVER_BIN, npmPackageSpec } from "../../src/identity.js";
import { PRODUCT_NAME } from "../../src/identity.js";
import { CLI_STORE_DEFAULT_HELP } from "../../src/paths.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const CLI = path.resolve(
  fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)),
);
const SERVER = path.resolve(
  fileURLToPath(new URL("../../dist/index.js", import.meta.url)),
);


// The CLI must be built to spawn it; sqlite itself is built into Node.
const runnable = existsSync(CLI);

/**
 * Run the built CLI. FACTHOUSE_* vars are stripped from the inherited
 * environment so a developer's own settings can't influence assertions —
 * every test states the environment it means to test.
 */
function run(
  args: string[],
  extraEnv: Record<string, string> = {},
  cwd?: string,
) {
  const env: Record<string, string | undefined> = withoutStoreEnv();
  // Default to the provider that costs nothing to report on. `init` probes for
  // the claude CLI when `cli` is selected, and that probe spawns subprocesses —
  // seconds per run, on a machine that may or may not have the CLI installed.
  // Tests that care about the probe set this themselves; the branches it picks
  // between are unit-tested in tests/cli/init.test.ts.
  env.FACTHOUSE_PROVIDER = "heuristic";
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf-8",
    env: env as NodeJS.ProcessEnv,
    timeout: 30_000,
    cwd,
  });
}

let root: string;

beforeEach(() => {
  if (!runnable) return;
  root = mkdtempSync(path.join(tmpdir(), "om-cli-"));
});

afterEach(() => {
  if (!runnable) return;
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!runnable)("cli entry — dispatch and usage", () => {
  const PUBLIC_VERBS = [
    "init",
    "settings",
    "record",
    "import",
    "notify",
    "consolidate",
    "search",
    "stats",
    "inspect",
    "doctor",
    "prune",
  ];

  it("prints grouped usage on stdout and exits 0 with no subcommand", () => {
    const r = run([]);
    expect(r.status).toBe(0);
    for (const cmd of PUBLIC_VERBS) {
      expect(r.stdout).toMatch(new RegExp(`^  ${cmd}\\b`, "m"));
    }
    for (const group of ["Set up", "Feed", "Consolidate", "Read", "Housekeeping"]) {
      expect(r.stdout).toMatch(new RegExp(`^${group}$`, "m"));
    }
    // Hidden aliases are not advertised.
    expect(r.stdout).not.toMatch(/^  (pull|signal)\b/m);
    expect(r.stdout).not.toMatch(/\b(tick|flush|graduate)\b/);
    // A D row is a "line" in human output, never an "event".
    expect(r.stdout).not.toMatch(/\bevents?\b/i);
    expect(r.stdout).toContain(`--data defaults to ${CLI_STORE_DEFAULT_HELP}.`);
  });

  it.each(["--help", "-h", "help"])("%s prints usage and exits 0", (flag) => {
    const r = run([flag]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^Usage: facthouse/);
  });

  it("exits non-zero on an unknown subcommand and prints usage to stderr", () => {
    const r = run(["bogus-command"]);
    expect(r.status).toBe(1);
    // Node may print an ExperimentalWarning first; the usage block follows.
    expect(r.stderr).toMatch(/^Usage: facthouse/m);
    expect(r.stdout).toBe("");
  });
});

describe.skipIf(!runnable)("cli entry — version and doctor", () => {
  it.each(["--version", "-v"])("%s prints the package version and exits 0", (flag) => {
    const r = run([flag]);
    expect(r.status).toBe(0);
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8"));
    expect(r.stdout.trim()).toBe(pkg.version);
  });

  /**
   * Doctor reads the user's own client config files, so the subprocess gets a
   * synthetic home: every home-derived variable points into the temp root.
   */
  function fakeHomeEnv(home: string): Record<string, string> {
    return {
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      XDG_CONFIG_HOME: path.join(home, ".config"),
      CLAUDE_CONFIG_DIR: "",
      COPILOT_HOME: "",
    };
  }

  it("reports mixed pins on one store and exits 1", () => {
    const home = path.join(root, "home");
    const store = path.join(home, ".facthouse");
    mkdirSync(store, { recursive: true });
    const init = run(["init", "--yes", "--data", store]);
    expect(init.status).toBe(0);
    mkdirSync(path.join(home, ".cursor"), { recursive: true });
    const entry = (v: string) => ({ mcpServers: { facthouse: { command: "npx", args: ["-y", `@facthouse/mcp@${v}`] } } });
    writeFileSync(path.join(home, ".claude.json"), JSON.stringify(entry("0.49.2")));
    writeFileSync(path.join(home, ".cursor", "mcp.json"), JSON.stringify(entry("0.49.0")));
    const r = run(["doctor", "--json", "--data", store], fakeHomeEnv(home), home);
    expect(r.status).toBe(1);
    const report = JSON.parse(r.stdout);
    expect(report.registrations).toHaveLength(2);
    expect(report.findings.some((f: { severity: string; text: string }) => f.severity === "problem" && /different versions/.test(f.text))).toBe(true);
  });

  it("exits 0 with nothing found in an empty home", () => {
    const home = path.join(root, "empty-home");
    mkdirSync(home, { recursive: true });
    const r = run(["doctor", "--data", path.join(home, "no-store")], fakeHomeEnv(home), home);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Facthouse doctor");
    expect(r.stdout).toContain("No tool checked here launches Facthouse.");
  });
});

describe.skipIf(!runnable)("cli entry — init argument precedence", () => {
  it("accepts a positional directory", () => {
    const dir = path.join(root, "positional");
    const r = run(["init", dir]);
    expect(r.status).toBe(0);
    expect(existsSync(path.join(dir, "config.json"))).toBe(true);
  });

  it("accepts --data", () => {
    const dir = path.join(root, "flag");
    const r = run(["init", "--data", dir]);
    expect(r.status).toBe(0);
    expect(existsSync(path.join(dir, "config.json"))).toBe(true);
  });

  it("falls back to FACTHOUSE_DATA when no directory is given", () => {
    const dir = path.join(root, "fromenv");
    const r = run(["init"], { FACTHOUSE_DATA: dir });
    expect(r.status).toBe(0);
    expect(existsSync(path.join(dir, "config.json"))).toBe(true);
  });

  it("prefers the positional directory over --data and the env var", () => {
    const wanted = path.join(root, "wanted");
    const ignored = path.join(root, "ignored");
    const alsoIgnored = path.join(root, "also-ignored");
    const r = run(["init", wanted, "--data", ignored], {
      FACTHOUSE_DATA: alsoIgnored,
    });
    expect(r.status).toBe(0);
    expect(existsSync(path.join(wanted, "config.json"))).toBe(true);
    expect(existsSync(ignored)).toBe(false);
    expect(existsSync(alsoIgnored)).toBe(false);
  });

  it("exits non-zero with a diagnostic when the target can't be created", () => {
    const target = path.join(root, "afile");
    writeFileSync(target, "not a directory", "utf-8");
    const r = run(["init", target]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Failed to initialise/i);
  });

  it("refuses postgres instead of creating a sqlite file", () => {
    const dir = path.join(root, "pg-init");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ storage: { provider: "postgres" } }),
    );
    const r = run(["init", dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(`Failed to initialise ${path.resolve(dir)}:`);
    expect(r.stderr).toMatch(/postgres/);
    expect(r.stderr).toMatch(/SQLite was not opened/);
    expect(existsSync(path.join(dir, "memory.db"))).toBe(false);
  });

  it("refuses FACTHOUSE_STORAGE=postgres even when config says sqlite", () => {
    const dir = path.join(root, "pg-env");
    const init = run(["init", dir]);
    expect(init.status).toBe(0);
    expect(existsSync(path.join(dir, "memory.db"))).toBe(true);
    const r = run(["search", "bookings", "--data", dir], {
      FACTHOUSE_STORAGE: "postgres",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/postgres/);
    expect(r.stderr).toMatch(/SQLite was not opened/);
  });

  it("MCP server refuses postgres before creating memory.db", () => {
    const dir = path.join(root, "pg-server");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ storage: { provider: "postgres" } }),
    );
    const env: Record<string, string | undefined> = withoutStoreEnv();
    env.FACTHOUSE_PROVIDER = "heuristic";
    const r = spawnSync(process.execPath, [SERVER, "--data", dir], {
      encoding: "utf-8",
      env: env as NodeJS.ProcessEnv,
      timeout: 8_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/postgres/);
    expect(r.stderr).toMatch(/SQLite was not opened/);
    expect(existsSync(path.join(dir, "memory.db"))).toBe(false);
  });

  it("MCP server does not create memory.db when the postgres URL is unreachable", () => {
    const dir = path.join(root, "pg-down");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ storage: { provider: "postgres" } }),
    );
    const env: Record<string, string | undefined> = withoutStoreEnv();
    env.FACTHOUSE_PROVIDER = "heuristic";
    env.FACTHOUSE_POSTGRES_URL = "postgres://127.0.0.1:1/facthouse";
    const r = spawnSync(process.execPath, [SERVER, "--data", dir], {
      encoding: "utf-8",
      env: env as NodeJS.ProcessEnv,
      timeout: 15_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Could not connect to Postgres/);
    expect(r.stderr).toMatch(/SQLite was not opened/);
    expect(existsSync(path.join(dir, "memory.db"))).toBe(false);
  });
});

describe.skipIf(!runnable)("cli entry — init reports the intelligence it will get", () => {
  // The unit tests cover which message each branch produces. This covers the
  // wiring: that init really probes, and that the warning reaches stdout rather
  // than being composed and dropped.
  it("warns end to end when the configured CLI cannot be run", () => {
    const dir = path.join(root, "no-cli");
    // A path that cannot be spawned. Resolution short-circuits on this env var,
    // so the probe fails immediately instead of hunting the filesystem.
    const r = run(["init", dir], {
      FACTHOUSE_PROVIDER: "cli",
      CLAUDE_CLI_PATH: path.join(root, "definitely-not-installed"),
    });

    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/WARNING/);
    expect(r.stdout).toMatch(/no domain routing/);
  });

  it("says which provider is in play when it is not the CLI one", () => {
    const dir = path.join(root, "heuristic");
    const r = run(["init", dir]);

    expect(r.stdout).toMatch(/Consolidation intelligence: heuristic/);
    expect(r.stdout).not.toMatch(/WARNING/);
  });
});

describe.skipIf(!runnable)("cli entry — init output", () => {
  it("refuses --yes with --web", () => {
    const r = run(["init", path.join(root, "no-web"), "--yes", "--web"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/does not start a local page/);
  });

  it("does not print Node's sqlite ExperimentalWarning", () => {
    const r = run(["init", path.join(root, "no-sqlite-warn"), "--yes"]);
    expect(r.status).toBe(0);
    expect(r.stderr).not.toMatch(/ExperimentalWarning/);
    expect(r.stdout).not.toMatch(/ExperimentalWarning/);
  });

  it("refuses init when config.json is malformed", () => {
    const dir = path.join(root, "malformed-init");
    mkdirSync(dir);
    const configPath = path.join(dir, "config.json");
    const garbage = `{ "storage": { "provider": "sqlite"' }\n`;
    writeFileSync(configPath, garbage);
    const r = run(["init", dir, "--yes"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(INIT_PROMPTS.configMalformed);
    expect(r.stdout).not.toMatch(/initialised/i);
    expect(readFileSync(configPath, "utf-8")).toBe(garbage);
  });

  it("init --yes with forward slashes writes that directory", () => {
    const dir = path.join(root, "slash-fwd");
    const r = run(["init", dir.replace(/\\/g, "/"), "--yes"]);
    expect(r.status).toBe(0);
    expect(existsSync(path.join(dir, "config.json"))).toBe(true);
  });

  it("names the absolute config path to turn semantic search on", () => {
    const dir = path.join(root, "embed-config-path");
    const r = run(["init", dir, "--yes"]);
    expect(r.status).toBe(0);
    const configPath = path.resolve(dir, "config.json");
    expect(r.stdout).toContain(`Config          ${configPath}`);
    expect(r.stdout).toContain(`Set embedding.provider in`);
    expect(r.stdout).toContain(`${configPath} to "ollama"`);
    expect(r.stdout).not.toMatch(/Set embedding\.provider in\s+config\.json/);
  });

  it("honours --yes without printing prompt copy", () => {
    const dir = path.join(root, "yes-flag");
    const r = run(["init", dir, "--yes"]);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain(INIT_PROMPTS.intro);
    expect(r.stdout).not.toContain(INIT_PROMPTS.capture);
    expect(r.stdout).not.toContain(INIT_PROMPTS.embedding);
    expect(r.stdout).not.toContain(INIT_PROMPTS.more);
    expect(r.stdout).not.toContain(INIT_PROMPTS.historicCopy);
  });

  it("prints paste-is-not-CLI after the MCP snippet", () => {
    const dir = path.join(root, "npx-advice");
    const r = run(["init", dir, "--yes"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(INIT_PROMPTS.mcpPaste);
    expect(r.stdout).toContain(INIT_PROMPTS.mcpPasteNoCli);
    const ctaAt = r.stdout.indexOf(INIT_PROMPTS.mcpPaste);
    const snippetAt = r.stdout.indexOf('"mcpServers"');
    const adviceAt = r.stdout.indexOf(INIT_PROMPTS.mcpPasteNoCli);
    expect(ctaAt).toBeGreaterThanOrEqual(0);
    expect(snippetAt).toBeGreaterThan(ctaAt);
    expect(adviceAt).toBeGreaterThan(snippetAt);
    expect(r.stdout).not.toContain(INIT_PROMPTS.mcpVsCli);
    expect(r.stdout).not.toMatch(/Paste this into the client/);
  });

  it("leads the done card with a user-level claude mcp add for this store", () => {
    const dir = path.join(root, "user scope");
    const r = run(["init", dir, "--yes"], { CLAUDE_CONFIG_DIR: "" });
    expect(r.status).toBe(0);
    const spec = npmPackageSpec(packageVersion());
    const name = mcpServerName(path.resolve(dir));
    const add = claudeMcpAddLines(spec, path.resolve(dir), name);
    const remove = claudeMcpRemoveLines(name);
    for (const line of [...add, ...remove]) expect(r.stdout).toContain(`  ${line}`);
    const addAt = r.stdout.indexOf(add[add.length - 1]!);
    const pasteAt = r.stdout.indexOf(INIT_PROMPTS.mcpPaste);
    expect(addAt).toBeGreaterThanOrEqual(0);
    expect(pasteAt).toBeGreaterThan(addAt);
    expect(r.stdout).not.toMatch(/CLAUDE_CONFIG_DIR/);
  });

  it("names the Claude Code profile when CLAUDE_CONFIG_DIR is set", () => {
    const dir = path.join(root, "user-scope-profile");
    const profile = path.join(root, "claude-work");
    const r = run(["init", dir, "--yes"], { CLAUDE_CONFIG_DIR: profile });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      `Claude Code profile at ${profile} (CLAUDE_CONFIG_DIR); register each profile separately.`,
    );
  });

  it("prints the installed form when the server command first on PATH is this package", () => {
    // A global prefix whose server command resolves into this checkout, the
    // way npm lays it out on this platform.
    const prefix = path.join(root, "global prefix");
    const pkgRoot = path.resolve(path.dirname(CLI), "..", "..");
    let binDir: string;
    if (process.platform === "win32") {
      // <prefix>\<bin>.cmd shims beside <prefix>\node_modules\@facthouse\mcp.
      binDir = prefix;
      mkdirSync(path.join(prefix, "node_modules", "@facthouse"), { recursive: true });
      symlinkSync(pkgRoot, path.join(prefix, "node_modules", "@facthouse", "mcp"), "junction");
      writeFileSync(path.join(prefix, `${SERVER_BIN}.cmd`), "@echo off\r\n");
      writeFileSync(path.join(prefix, `${CLI_NAME}.cmd`), "@echo off\r\n");
    } else {
      // <prefix>/bin/<bin> -> ../lib/node_modules/@facthouse/mcp/… (that folder linked to this checkout).
      binDir = path.join(prefix, "bin");
      const globalPkg = path.join(prefix, "lib", "node_modules", "@facthouse", "mcp");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(path.dirname(globalPkg), { recursive: true });
      symlinkSync(pkgRoot, globalPkg, "dir");
      symlinkSync(path.join(globalPkg, "dist", "index.js"), path.join(binDir, SERVER_BIN));
      symlinkSync(path.join(globalPkg, "dist", "cli", "index.js"), path.join(binDir, CLI_NAME));
    }
    // Environment keys keep their spelling (Windows reports PATH / NPM_COMMAND
    // in upper case); override the key the child will actually read.
    const keyOf = (name: string) =>
      Object.keys(process.env).find((k) => k.toUpperCase() === name) ?? name;
    const pathKey = keyOf("PATH");
    const dir = path.join(root, "installed store");
    const r = run(["init", dir, "--yes"], {
      CLAUDE_CONFIG_DIR: "",
      // Not inside npx / npm run: vitest itself runs under one (exec / run-script).
      [keyOf("NPM_COMMAND")]: "",
      [pathKey]: `${binDir}${path.delimiter}${process.env[pathKey] ?? ""}`,
    });
    expect(r.status).toBe(0);
    const spec = npmPackageSpec(packageVersion());
    const name = mcpServerName(path.resolve(dir));
    for (const line of claudeMcpAddLines(spec, path.resolve(dir), name, process.platform, undefined, "installed")) {
      expect(r.stdout).toContain(`  ${line}`);
    }
    expect(r.stdout).toContain(mcpConfigSnippet(spec, path.resolve(dir), 2, name, "installed"));
    expect(r.stdout).toContain(INIT_PROMPTS.mcpPasteInstalledFallback(spec));
    expect(r.stdout).toContain(`"command": "${CLI_NAME} notify compaction --data `);
    expect(r.stdout).not.toMatch(/cmd \/c npx|cmd \/\/c npx|npx -y -p/);
  });

  it("prefixes the command with the profile the store copies when the shell names another", () => {
    const dir = path.join(root, "user-scope-copies");
    const copied = path.join(root, "claude-work");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ sources: [{ kind: "claude-code", home: copied }] }),
    );
    const r = run(["init", dir, "--yes"], { CLAUDE_CONFIG_DIR: path.join(root, "claude-other") });
    expect(r.status).toBe(0);
    const spec = npmPackageSpec(packageVersion());
    const name = mcpServerName(path.resolve(dir));
    for (const line of [
      ...claudeMcpAddLines(spec, path.resolve(dir), name, process.platform, { dir: copied }),
      ...claudeMcpRemoveLines(name, process.platform, { dir: copied }),
    ]) {
      expect(r.stdout).toContain(`  ${line}`);
    }
    expect(r.stdout).toContain("CLAUDE_CONFIG_DIR='");
    expect(r.stdout).toMatch(/Each prefixed command sets CLAUDE_CONFIG_DIR/);
  });

  it("empties CLAUDE_CONFIG_DIR to reach the default profile when the shell names another", () => {
    const home = path.join(root, "home-default");
    mkdirSync(home, { recursive: true });
    const dir = path.join(root, "user-scope-default");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ sources: [{ kind: "claude-code", home: "~/.claude" }] }),
    );
    const r = run(["init", dir, "--yes"], {
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: path.join(root, "claude-other"),
    });
    expect(r.status).toBe(0);
    const spec = npmPackageSpec(packageVersion());
    const name = mcpServerName(path.resolve(dir));
    for (const line of [
      ...claudeMcpAddLines(spec, path.resolve(dir), name, process.platform, "default"),
      ...claudeMcpRemoveLines(name, process.platform, "default"),
    ]) {
      expect(r.stdout).toContain(`  ${line}`);
    }
    expect(r.stdout).toContain("CLAUDE_CONFIG_DIR= claude mcp add");
    expect(r.stdout).not.toContain(`CLAUDE_CONFIG_DIR='${path.join(home, ".claude").replace(/\\/g, "/")}'`);
  });

  it("prints the MCP snippet before the initialised report, and a PreCompact hook after", () => {
    const dir = path.join(root, "paste-early");
    const r = run(["init", dir, "--yes"]);
    expect(r.status).toBe(0);
    const snippetAt = r.stdout.indexOf('"mcpServers"');
    const doneAt = r.stdout.indexOf(`${PRODUCT_NAME} initialised`);
    const hookAt = r.stdout.indexOf("notify compaction");
    expect(snippetAt).toBeGreaterThanOrEqual(0);
    expect(doneAt).toBeGreaterThan(snippetAt);
    expect(hookAt).toBeGreaterThan(doneAt);
    expect(r.stdout).toContain(INIT_PROMPTS.mcpPaste);
    expect(r.stdout).toContain(INIT_PROMPTS.mcpRestart);
    expect(r.stdout).toContain(INIT_PROMPTS.compactionHookLead);
    expect(r.stdout).toContain("--data");
    const abs = path.resolve(dir);
    const escaped = JSON.stringify(abs).slice(1, -1);
    expect(r.stdout.includes(abs) || r.stdout.includes(escaped)).toBe(true);
  });

  it("rejects --pull rather than hanging init on a first backfill", () => {
    const r = run(["init", path.join(root, "no-pull"), "--pull"]);
    expect(r.status).not.toBe(0);
  });

  it("says the store is this directory", () => {
    const dir = path.join(root, "one-store");
    const r = run(["init", dir]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(INIT_PROMPTS.storeDir);
    expect(r.stdout).not.toContain(INIT_PROMPTS.intro);
    expect(r.stdout).not.toContain(INIT_PROMPTS.capture);
  });

  it("tells a tester that copy is off until they name a source", () => {
    const dir = path.join(root, "sources-hint");
    const r = run(["init", dir]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/copy is off/i);
    expect(r.stdout).toMatch(/capture_fact is how facts get in/);
    expect(r.stdout).toContain(INIT_PROMPTS.copyRecipe);
    expect(r.stdout).not.toMatch(/facthouse consolidate/);
    expect(r.stdout).not.toMatch(/facthouse pull/);
  });

  it("prints an MCP snippet that parses as JSON, with the data dir escaped", async () => {
    const dir = path.join(root, "snippet");
    const r = run(["init", dir]);
    expect(r.status).toBe(0);

    // Extract the MCP snippet only — later status lines must not be swallowed
    // into this parse (a second JSON object in the output used to break it).
    const match = r.stdout.match(/\{\s*"mcpServers"[\s\S]*?\n  \}/);
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![0]); // throws if the path wasn't escaped
    const { mcpServerName, mcpSnippetEnvPath } = await import("../../src/cli/init.js");
    const key = mcpServerName(path.resolve(dir));
    const entry = parsed.mcpServers[key];
    expect(entry).toBeDefined();
    expect(entry.command).toBe("npx");
    expect(entry.env.FACTHOUSE_DATA).toBe(mcpSnippetEnvPath(path.resolve(dir)));
    expect(parsed.mcpServers.openmemory).toBeUndefined();
    expect(parsed.mcpServers.facthouse).toBeUndefined();
  });

  it("reports the config as preserved on re-run and reset with --force", () => {
    const dir = path.join(root, "rerun");
    run(["init", dir]);

    const configPath = path.join(dir, "config.json");
    const edited = JSON.parse(readFileSync(configPath, "utf-8"));
    edited.consolidation.threshold = 99;
    writeFileSync(configPath, JSON.stringify(edited, null, 2), "utf-8");

    const second = run(["init", dir]);
    expect(second.status).toBe(0);
    expect(second.stdout).toMatch(/already exists/i);
    expect(second.stdout).toMatch(/facthouse settings/);
    // The user's edit survived.
    expect(JSON.parse(readFileSync(configPath, "utf-8")).consolidation.threshold).toBe(99);

    const forced = run(["init", dir, "--force"]);
    expect(forced.status).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf-8")).consolidation.threshold).toBe(10);

    const editedAgain = JSON.parse(readFileSync(configPath, "utf-8"));
    editedAgain.consolidation.threshold = 99;
    writeFileSync(configPath, JSON.stringify(editedAgain, null, 2), "utf-8");
    const yesForce = run(["init", dir, "--yes", "--force"]);
    expect(yesForce.status).toBe(0);
    expect(yesForce.stdout).not.toContain(INIT_PROMPTS.intro);
    expect(JSON.parse(readFileSync(configPath, "utf-8")).consolidation.threshold).toBe(10);
  });
});

describe.skipIf(!runnable)("cli entry — settings", () => {
  it("refuses a missing config.json and does not create a store", () => {
    const dir = path.join(root, "settings-missing");
    const r = run(["settings", "--json", "--data", dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Run facthouse init first/);
    expect(existsSync(dir)).toBe(false);
  });

  it("dumps More knobs with --json and does not write", () => {
    const dir = path.join(root, "settings-json");
    expect(run(["init", "--yes", dir]).status).toBe(0);
    const before = readFileSync(path.join(dir, "config.json"), "utf-8");
    const r = run(["settings", "--json", "--data", dir]);
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.more.httpExtract).toBe(false);
    expect(parsed.more.httpExtractOnFail).toBe("none");
    expect(JSON.stringify(parsed)).not.toMatch(/api_key/);
    expect(readFileSync(path.join(dir, "config.json"), "utf-8")).toBe(before);
  });

  it("rejects --force", () => {
    const dir = path.join(root, "settings-force");
    run(["init", "--yes", dir]);
    const r = run(["settings", "--force", "--data", dir]);
    expect(r.status).not.toBe(0);
  });

  it("rejects --yes (that flag is init-only)", () => {
    const dir = path.join(root, "settings-yes");
    run(["init", "--yes", dir]);
    const r = run(["settings", "--yes", "--data", dir]);
    expect(r.status).not.toBe(0);
  });

  it("first-write init names settings as the later editor", () => {
    const dir = path.join(root, "settings-outro");
    const r = run(["init", "--yes", dir]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Later: facthouse settings --data /);
    expect(r.stdout).toContain(dir);
  });
});

describe.skipIf(!runnable)("cli entry — subprocess recursion guard", () => {
  it("runs init normally under FACTHOUSE_SUBPROCESS=1 (it cannot recurse)", () => {
    // Regression: the guard used to exit before dispatch, so init exited 0
    // having created nothing — an explicit setup command silently no-opping.
    const dir = path.join(root, "guarded-init");
    const r = run(["init", dir], { FACTHOUSE_SUBPROCESS: "1" });
    expect(r.status).toBe(0);
    expect(existsSync(path.join(dir, "config.json"))).toBe(true);
    expect(existsSync(path.join(dir, "memory.db"))).toBe(true);
  });

  it("skips record under FACTHOUSE_SUBPROCESS=1 without writing anything", () => {
    const dir = path.join(root, "guarded-log");
    const r = run(
      ["record", "--role", "user", "--content", "synthetic", "--data", dir],
      { FACTHOUSE_SUBPROCESS: "1" },
    );
    expect(r.status).toBe(0);
    expect(existsSync(path.join(dir, "memory.db"))).toBe(false);
  });

  it("skips settings under FACTHOUSE_SUBPROCESS=1", () => {
    const dir = path.join(root, "guarded-settings");
    run(["init", dir]);
    const r = run(["settings", "--json", "--data", dir], {
      FACTHOUSE_SUBPROCESS: "1",
    });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });

  it("skips consolidate under FACTHOUSE_SUBPROCESS=1", () => {
    const dir = path.join(root, "guarded-consolidate");
    run(["init", dir]);
    const r = run(["consolidate", "--data", dir], { FACTHOUSE_SUBPROCESS: "1" });
    expect(r.status).toBe(0);
    // The guard exits before any consolidation result is printed.
    expect(r.stdout.trim()).toBe("");
  });

  it("logs an event normally when the guard is not set", () => {
    // Control case for the guard tests above: proves they skip because of the
    // env var, not because record is broken.
    const dir = path.join(root, "unguarded");
    run(["init", dir]);

    const r = run([
      "record", "--role", "user", "--event-type", "message",
      "--content", "synthetic event", "--data", dir,
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/event_id/);
    expect(existsSync(path.join(dir, "memory.db"))).toBe(true);
  });

  it("creates the data dir when logging to one that doesn't exist yet", () => {
    // Hooks can fire before the server has ever run for a data dir. Requiring
    // the dir to pre-exist dropped the event, with the error going to a hook's
    // stderr where nobody sees it.
    const dir = path.join(root, "never-initialised");
    const r = run([
      "record", "--role", "user", "--event-type", "message",
      "--content", "synthetic", "--data", dir,
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/event_id/);
    expect(existsSync(path.join(dir, "memory.db"))).toBe(true);
  });
});

describe.skipIf(!runnable)("cli entry — search and stats", () => {
  /** Seed synthetic facts into an initialised data dir. */
  async function seed(dir: string) {
    const init = run(["init", dir]);
    expect(init.status).toBe(0);
    const { openDatabase, closeDatabase } = await import(
      "../../src/db/connection.js"
    );
    const { insertFact } = await import("../../src/db/facts.js");
    const { createSource } = await import("../../src/db/sources.js");
    const { ensureDomain } = await import("../../src/db/domains.js");

    const db = openDatabase(path.join(dir, "memory.db"));
    const source = await createSource(db, {
      type: "test",
      tool_id: null,
      raw_content: "x",
      metadata: {},
    });
    const add = async (content: string, domain: string) => {
      await ensureDomain(db, domain);
      await insertFact(db, {
        content,
        domain,
        subdomain: null,
        confidence: 0.9,
        importance: 0.5,
        source_type: "conversation",
        source_tool: null,
        source_id: source.id,
        session_id: null,
        capture_context: null,
        source_quality: "explicit",
      });
    };
    await add("Prefers dark roast coffee", "preferences");
    await add("Dislikes instant coffee", "preferences");
    await add("Drinks coffee at the Acme office", "work");
    await closeDatabase(db);
  }

  it("stats reports what the store holds", async () => {
    const dir = path.join(root, "stats");
    await seed(dir);

    const r = run(["stats", "--data", dir]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("3 current");
    expect(r.stdout).toContain("preferences");
    expect(r.stdout).toContain("Intelligence");
    expect(r.stdout).toContain("0 calls");
  });

  it("stats --json emits parseable JSON on stdout", async () => {
    const dir = path.join(root, "stats-json");
    await seed(dir);

    const r = run(["stats", "--json", "--data", dir]);
    expect(r.status).toBe(0);
    // Nothing may pollute stdout — the experimental-SQLite warning Node emits
    // on load goes to stderr, and this asserts it stays there.
    const parsed = JSON.parse(r.stdout);
    expect(parsed.facts.active_latest).toBe(3);
    expect(typeof parsed.package_version).toBe("string");
    expect(parsed.package_version.length).toBeGreaterThan(0);
    expect(parsed.intelligence.last_24h.calls).toBe(0);
    expect(parsed.intelligence.recent).toEqual([]);
  });

  it("inspect without --data uses a .facthouse store walking up from cwd", async () => {
    const app = path.join(root, "walk-app");
    const store = path.join(app, ".facthouse");
    const nested = path.join(app, "src");
    const fakeHome = path.join(root, "walk-home");
    mkdirSync(nested, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    await seed(store);
    // The walk-up below must stop at this store; without its config.json it
    // would carry on towards a real home.
    expect(existsSync(path.join(store, "config.json"))).toBe(true);

    // The suite guard's FACTHOUSE_DATA is cleared so the walk-up is what
    // resolves: it stops at the seeded store, two folders up, long before any
    // real home.
    const r = run(
      ["inspect", "--graph"],
      { HOME: fakeHome, USERPROFILE: fakeHome, FACTHOUSE_DATA: "" },
      nested,
    );
    expect(r.status).toBe(0);
    const dest = path.join(store, "inspect.html");
    expect(existsSync(dest)).toBe(true);
    expect(r.stdout).toContain(dest);
    expect(
      existsSync(path.join(fakeHome, ".facthouse", "inspect.html")),
    ).toBe(false);
  });

  it("inspect --graph writes inspect.html under the data dir and does not dump cwd", async () => {
    const dir = path.join(root, "inspect-graph");
    await seed(dir);
    const r = run(["inspect", "--graph", "--data", dir]);
    expect(r.status).toBe(0);
    const dest = path.join(dir, "inspect.html");
    expect(existsSync(dest)).toBe(true);
    expect(r.stdout).toContain(dest);
    const html = readFileSync(dest, "utf8");
    expect(html).toContain("Facthouse inspect");
    expect(html).toContain('id="q"');
    expect(html).toContain("Acme");
    expect(html).toContain('id="viewSpend"');
    expect(html).toContain("spend-board");
  });

  it("inspect --layer k prints currently-true facts", async () => {
    const dir = path.join(root, "inspect-k");
    await seed(dir);
    const r = run(["inspect", "--layer", "k", "--data", dir]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("dark roast");
    expect(existsSync(path.join(dir, "inspect.html"))).toBe(false);
  });

  it("search finds a matching fact", async () => {
    const dir = path.join(root, "search");
    await seed(dir);

    const r = run(["search", "coffee", "--data", dir]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("dark roast");
  });

  it("search --json emits parseable JSON on stdout", async () => {
    const dir = path.join(root, "search-json");
    await seed(dir);

    const r = run(["search", "coffee", "--json", "--data", dir]);
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.results.length).toBeGreaterThan(0);
  });

  it("search --domain ranks that domain first without hiding the rest", async () => {
    // --domain biases ranking; it does not filter. A domain label is chosen by a
    // classifier and is approximate, so filtering on one would hide a fact filed
    // under a near-synonym and show an empty result instead.
    const dir = path.join(root, "search-domain");
    await seed(dir);

    const r = run(["search", "coffee", "--domain", "work", "--json", "--data", dir]);
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout);

    // The work fact matches the query and sits in the named domain, so it
    // reaches the merge by two paths and ranks first.
    expect(parsed.results[0].fact.domain).toBe("work");
    // The preferences facts also match "coffee" and must still be reachable.
    expect(parsed.results.map((x: any) => x.fact.domain)).toContain("preferences");
  });

  it("search --limit caps the result count", async () => {
    const dir = path.join(root, "search-limit");
    await seed(dir);

    const r = run(["search", "coffee", "--limit", "1", "--json", "--data", dir]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).results).toHaveLength(1);
  });

  it("search reports an empty store plainly instead of failing", async () => {
    const dir = path.join(root, "empty");
    run(["init", dir]);

    const r = run(["search", "coffee", "--data", dir]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("No knowledge found");
  });

  it("search without a query exits non-zero", () => {
    const dir = path.join(root, "no-query");
    run(["init", dir]);

    const r = run(["search", "--data", dir]);
    expect(r.status).toBe(1);
  });

  it("search --as-of-system on a simple store exits non-zero", () => {
    const dir = path.join(root, "as-of-simple");
    run(["init", dir]);
    const r = run([
      "search",
      "coffee",
      "--as-of-system",
      "2026-01-01T00:00:00Z",
      "--data",
      dir,
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/bitemporal/);
  });

  it("search --as-of-system on a bitemporal store returns the fact believed then", async () => {
    const dir = path.join(root, "as-of-bi");
    run(["init", dir]);
    const configPath = path.join(dir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    config.temporal = { mode: "bitemporal", bitemporal_since: "2000-01-01T00:00:00.000Z" };
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    const { openDatabase, closeDatabase } = await import(
      "../../src/db/connection.js"
    );
    const { insertFact, supersedeFact } = await import("../../src/db/facts.js");
    const db = openDatabase(path.join(dir, "memory.db"));
    const old = await insertFact(db, {
      content: "Prefers tea",
      domain: "preferences",
      source_type: "conversation",
    });
    while (new Date().toISOString() <= old.created_at) {
      /* millisecond clock */
    }
    await supersedeFact(
      db,
      old.id,
      {
        content: "Prefers coffee",
        domain: "preferences",
        source_type: "conversation",
      },
      { retireSystemTime: true },
    );
    await closeDatabase(db);

    const now = run(["search", "Prefers", "--json", "--data", dir]);
    expect(now.status).toBe(0);
    const nowBody = JSON.parse(now.stdout);
    expect(nowBody.results.map((r: { fact: { content: string } }) => r.fact.content)).toEqual(
      ["Prefers coffee"],
    );

    const then = run([
      "search",
      "Prefers",
      "--as-of-system",
      old.created_at,
      "--json",
      "--data",
      dir,
    ]);
    expect(then.status).toBe(0);
    const thenBody = JSON.parse(then.stdout);
    expect(thenBody.results.map((r: { fact: { content: string } }) => r.fact.content)).toEqual(
      ["Prefers tea"],
    );
  });

  it.each(["search", "stats", "consolidate"])(
    "%s points at init rather than leaking a raw SQLite error when there is no database",
    (cmd) => {
      const dir = path.join(root, "uninitialised");
      const r = run(cmd === "search" ? [cmd, "coffee", "--data", dir] : [cmd, "--data", dir]);

      expect(r.status).toBe(1);
      expect(r.stderr).toContain("No database at");
      expect(r.stderr).toContain("facthouse init");
      expect(r.stderr).not.toMatch(/SQLITE_|unable to open database/i);
    },
  );
});

/** Write a one-line synthetic transcript and point the store's sources at it. */
function nameFixtureSource(dir: string, homeName: string, sessionId: string) {
  const home = path.join(root, homeName);
  const file = path.join(home, "projects", "C--dev-app", `${sessionId}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      type: "user",
      sessionId,
      message: { role: "user", content: "The demo store prefers dark mode." },
    }) + "\n",
    "utf-8",
  );
  const configPath = path.join(dir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf-8"));
  config.sources = [{ kind: "claude-code", home, cwd: "C:\\dev\\app" }];
  writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
}

describe.skipIf(!runnable)("cli entry — consolidate steps", () => {
  it("--retry-quarantine without the extract step is refused before any work", () => {
    const dir = path.join(root, "retry-refused");
    const r = run(["consolidate", "--retry-quarantine", "-i", "--data", dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--retry-quarantine .*needs the extract step/);
    // Refused before the store was opened.
    expect(existsSync(path.join(dir, "memory.db"))).toBe(false);
  });

  it("--copy is a no-op when sources is empty", () => {
    const dir = path.join(root, "copy-empty");
    run(["init", dir]);
    const r = run(["consolidate", "--copy", "--json", "--data", dir]);
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.eventsCopied).toBe(0);
    expect(parsed.eventsRemaining).toBe(0);
    expect(r.stderr).not.toMatch(/deprecated/);
  });

  it("-c copies a fixture transcript, spends nothing, and reports the backlog", () => {
    const dir = path.join(root, "copy-fixture");
    run(["init", dir]);
    nameFixtureSource(dir, "claude-home", "sess-cli");

    const r = run(["consolidate", "-c", "--json", "--data", dir]);
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.eventsCopied).toBe(1);
    expect(parsed.factsIntegrated).toBe(0);
    // Copy-only never extracts, so the line waits and stats can say so.
    expect(parsed.eventsRemaining).toBe(1);
    expect(r.stderr).not.toMatch(/still waiting to be extracted/);

    const again = run(["consolidate", "-c", "--json", "--data", dir]);
    expect(again.status).toBe(0);
    expect(JSON.parse(again.stdout).eventsCopied).toBe(0);
  });

  it("prints a human summary by default and the object with --json", () => {
    const dir = path.join(root, "summary");
    run(["init", dir]);
    const human = run(["consolidate", "--data", dir]);
    expect(human.status).toBe(0);
    expect(human.stdout).toMatch(/Facthouse consolidate/);
    expect(human.stdout).toMatch(/Facts integrated/);
    expect(() => JSON.parse(human.stdout)).toThrow();
    const json = run(["consolidate", "--json", "--data", dir]);
    expect(JSON.parse(json.stdout)).toHaveProperty("factsIntegrated");
  });

  it("names the models first and says how long it took last; a copy-only run times nothing", () => {
    const dir = path.join(root, "summary-timed");
    run(["init", dir]);
    const human = run(["consolidate", "--data", dir]);
    expect(human.status).toBe(0);
    const out = human.stdout;
    expect(out.indexOf("Models: ")).toBeGreaterThanOrEqual(0);
    expect(out.indexOf("Models: ")).toBeLessThan(out.indexOf("Facthouse consolidate"));
    expect(out).toMatch(/ {2}Took {15}\d+s/);
    // Piped: no escape codes and no Ctrl+C line.
    expect(out).not.toMatch(/\x1b|\r/);
    expect(out).not.toContain("Ctrl+C");

    const copyOnly = run(["consolidate", "--copy", "--data", dir]);
    expect(copyOnly.status).toBe(0);
    expect(copyOnly.stdout).not.toContain("Took");
    expect(copyOnly.stdout).not.toContain("Models:");
  });

  it("-i integrates a pending fact without an extract pass", async () => {
    const dir = path.join(root, "integrate-only");
    run(["init", dir]);
    const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
    const { createSession } = await import("../../src/db/sessions.js");
    const { insertSessionFact } = await import("../../src/db/session-facts.js");
    const db = openDatabase(path.join(dir, "memory.db"));
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, {
      session_id: session.id,
      content: "The user prefers oat milk in coffee",
    });
    await closeDatabase(db);

    const before = run(["stats", "--json", "--data", dir]);
    expect(JSON.parse(before.stdout).facts.total).toBe(0);

    const r = run(["consolidate", "-i", "--json", "--data", dir]);
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.factsIntegrated).toBe(1);
    expect(parsed.eventsCopied).toBe(0);

    const after = run(["stats", "--json", "--data", dir]);
    expect(JSON.parse(after.stdout).facts.total).toBe(1);
  });

  it("rejects --limit below 1", () => {
    const dir = path.join(root, "limit-bad");
    run(["init", dir]);
    const r = run(["consolidate", "--limit", "0", "--data", dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--limit must be a whole number/);
  });

  it("exits non-zero on an unknown source kind", () => {
    const dir = path.join(root, "copy-unknown");
    run(["init", dir]);
    const configPath = path.join(dir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    config.sources = [{ kind: "codex", home: path.join(root, "nope") }];
    writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");

    const r = run(["consolidate", "--copy", "--data", dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Unknown source kind "codex"/);
  });

  it("stops mid-run on the token budget, prints one line, and exits 0", async () => {
    const dir = path.join(root, "budget-stop");
    run(["init", dir]);
    const script = path.join(dir, "fake-cli.js");
    writeFileSync(
      script,
      [
        "let raw = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { raw += chunk; });",
        "process.stdin.on('end', () => {",
        "  const envelope = {",
        "    type: 'result',",
        "    is_error: false,",
        "    result: '',",
        "    usage: { input_tokens: 60, output_tokens: 10 },",
        "    structured_output: {",
        "      facts: [{",
        "        content: 'Alex prefers oat milk at Acme',",
        "        domain: 'preferences',",
        "        confidence: 0.9,",
        "        entities: [],",
        "      }],",
        "      confidence: 0.9,",
        "    },",
        "  };",
        "  process.stdout.write(JSON.stringify(envelope) + '\\n');",
        "});",
        "",
      ].join("\n"),
      "utf-8",
    );
    const configPath = path.join(dir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    config.extraction = {
      ...config.extraction,
      enabled: true,
      batch_size: 1,
      max_content_length: 32,
    };
    config.intelligence = {
      ...config.intelligence,
      provider: "cli",
      cli: { ...(config.intelligence?.cli ?? {}), command: [process.execPath, script] },
      token_budget: { cli: { week: 100 } },
    };
    writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");

    const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
    const { insertEvent } = await import("../../src/db/sessions.js");
    const db = openDatabase(path.join(dir, "memory.db"));
    const line = "Alex prefers oat milk at Acme today ".padEnd(80, "x");
    for (let i = 0; i < 3; i++) {
      await insertEvent(db, {
        client_session_id: "sess-cli-budget",
        event_type: "message",
        role: "user",
        content: `${i + 1} ${line}`,
      });
    }
    await closeDatabase(db);

    const stopped = run(["consolidate", "--data", dir], { FACTHOUSE_PROVIDER: "cli" });
    expect(stopped.status).toBe(0);
    // The after-run line on stderr, said once; the card points at it.
    expect(stopped.stderr).toContain("Stopped at the token budget");
    expect(stopped.stderr).toContain("CLI weekly cap");
    expect(stopped.stderr).toContain("1 line still unexamined");
    expect((stopped.stdout + stopped.stderr).split("Stopped at the token budget").length - 1).toBe(1);
    expect(stopped.stdout).toContain("Budget             stopped part-way — see the message above");
    expect(stopped.stderr).not.toContain("still waiting to be extracted");

    const during = run(["stats", "--json", "--data", dir]);
    expect(during.status).toBe(0);
    expect(JSON.parse(during.stdout).extract.unextracted_events).toBe(1);

    config.intelligence.token_budget = { cli: { week: 1_000_000 } };
    writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
    const resumed = run(["consolidate", "--data", dir], { FACTHOUSE_PROVIDER: "cli" });
    expect(resumed.status).toBe(0);
    expect(resumed.stdout).not.toContain("Stopped at the token budget");
    const after = run(["stats", "--json", "--data", dir]);
    expect(JSON.parse(after.stdout).extract.unextracted_events).toBe(0);
  });
});

describe.skipIf(!runnable)("cli entry — notify", () => {
  it("exits 0 and says so when no server is listening", () => {
    const dir = path.join(root, "notify-none");
    run(["init", dir]);
    const r = run(["notify", "compaction", "--data", dir]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ delivered: false, moment: "compaction" });
    expect(r.stderr).toMatch(/No MCP server is listening/);
    expect(r.stderr).toMatch(/To consolidate now: facthouse consolidate --data /);
    expect(r.stderr).not.toMatch(/\bprocess\b/);
  });

  it("rejects a moment the server does not accept", () => {
    const r = run(["notify", "bogus", "--data", root]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Moments: threshold, compaction/);
  });

  it("requires a moment", () => {
    const r = run(["notify", "--data", root]);
    expect(r.status).toBe(1);
  });
});

describe.skipIf(!runnable)("cli entry — the 0.25 verbs are gone", () => {
  it.each([["pull"], ["signal", "flush"], ["log-event", "--content", "x"]])(
    "%s prints usage and exits 1",
    (...args) => {
      const r = run([...args, "--data", root]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/^Usage: facthouse/m);
      expect(r.stderr).not.toMatch(/deprecated/);
    },
  );
});

describe.skipIf(!runnable)("prune", () => {
  /**
   * The safety property, asserted against the real binary: the command that
   * deletes data must not delete data unless asked. A default that applied
   * would be irreversible, and the only place the default lives is argument
   * parsing — which unit tests of the query layer never reach.
   */
  it("is listed as a command", () => {
    const r = run([]);
    expect(r.stdout).toMatch(/^  prune\b/m);
  });

  it("reports without deleting by default", () => {
    run(["init", root]);
    const r = run(["prune", "--data", root, "--json"]);
    expect(r.status).toBe(0);

    const out = JSON.parse(r.stdout);
    expect(out.applied).toBe(false);
    // A fresh store has no consolidations, so the watermark is 0 and nothing
    // has been read yet — the correct answer is zero, and it must be reached
    // by the rule rather than by the command failing.
    expect(out.events).toBe(0);
  });

  it("explains the rule when there is nothing to reclaim", () => {
    // A bare "0 events" reads as broken. On a fresh store the answer is zero
    // because nothing has been extracted yet, and saying so is the difference
    // between a working command and an apparently useless one.
    run(["init", root]);
    const r = run(["prune", "--data", root]);
    expect(r.stdout).toContain("dry run");
    expect(r.stdout).toContain("Nothing to reclaim");
    expect(r.stdout).toContain("provenance");
    // Nothing to apply, so it must not advertise the destructive flag here.
    expect(r.stdout).not.toContain("--apply");
  });

  it("rejects an unknown flag rather than ignoring it", () => {
    // strict parsing: `--force` silently doing nothing on a delete command is
    // exactly the misunderstanding that costs data.
    run(["init", root]);
    const r = run(["prune", "--data", root, "--force"]);
    expect(r.status).not.toBe(0);
  });
});

describe("facthouse import --from <store> (merge)", () => {
  it("routes a store to the merge: dry run changes nothing, the real run merges", async () => {
    const a = path.join(root, "a");
    const b = path.join(root, "b");
    expect(run(["init", a, "--yes"]).status).toBe(0);
    expect(run(["init", b, "--yes"]).status).toBe(0);
    const dry = run(["import", "--from", a, "--data", b, "--dry-run"], {}, root);
    expect(dry.stderr).toBe("");
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("nothing was changed");
    expect(existsSync(path.join(root, "facthouse-domain-map.txt"))).toBe(true);
    // Two empty stores: nothing to add, so no write and no backup.
    const empty = run(["import", "--from", a, "--data", b], {}, root);
    expect(empty.status).toBe(0);
    expect(empty.stdout).toContain("Nothing new to merge");
    expect(empty.stdout).not.toContain("Backup");
    const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
    const src = openDatabase(path.join(a, "memory.db"));
    await src
      .prepare(
        `INSERT INTO facts (id, content, domain, confidence, importance, source_type, status, is_latest, created_at, access_count, source_quality)
         VALUES ('fa1', 'Robin likes tea', 'people', 0.7, 0.5, 'conversation', 'active', 1, '2026-11-10T10:00:00.000Z', 0, 'explicit')`,
      )
      .run();
    await closeDatabase(src);
    const real = run(["import", "--from", a, "--data", b], {}, root);
    expect(real.status).toBe(0);
    expect(real.stdout).toContain("Merged");
    expect(real.stdout).toContain("Backup");
    // Flags for a client directory are refused for a store.
    const wrong = run(["import", "--from", a, "--data", b, "--since", "30d"], {}, root);
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain("a store is merged whole");
  });
});
