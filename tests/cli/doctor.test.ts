/**
 * `facthouse doctor`. Every registration here lives in a synthetic home
 * (C:/Users/alex) held in memory: the real machine's client config files are
 * never read. Store probes are injected, except the on-disk probe tests,
 * which build their own temp stores.
 */
import { describe, it, expect, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  STORE_FORMAT_BY_RELEASE,
  compareVersions,
  doctorExitCode,
  formatDoctor,
  formatForVersion,
  matchEntry,
  probeStoreOnDisk,
  supportsReadOnlyOpen,
  redactUrl,
  runDoctor,
  stripJsonc,
  resolveInstalled,
  shellWords,
  hookAsEntry,
  type DoctorContext,
  type InstalledFacthouse,
  type StoreProbe,
} from "../../src/cli/doctor.js";
import { SCHEMA_VERSION } from "../../src/db/schema-version.js";

const HOME = "C:/Users/alex";
const STORE = `${HOME}/.facthouse`;

interface Fixture {
  files?: Record<string, string>;
  dirs?: string[];
  stores?: Record<string, StoreProbe>;
  env?: Record<string, string | undefined>;
  cwd?: string;
  cliVersion?: string | null;
  cliStore?: string;
  platform?: NodeJS.Platform;
  installed?: InstalledFacthouse;
}

function ctxFor(f: Fixture, reads: string[] = []): DoctorContext {
  const files = f.files ?? {};
  const dirs = new Set<string>((f.dirs ?? []).map((d) => d.toLowerCase()));
  // Every parent of a file is a directory.
  for (const p of Object.keys(files)) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/").toLowerCase());
  }
  for (const s of Object.keys(f.stores ?? {})) dirs.add(s.toLowerCase());
  return {
    home: HOME,
    env: f.env ?? {},
    cwd: f.cwd ?? `${HOME}/Desktop`,
    platform: f.platform ?? "win32",
    cliVersion: f.cliVersion === undefined ? "0.51.0" : f.cliVersion,
    cliStore: f.cliStore ?? STORE,
    readText: (p) => {
      reads.push(p);
      return Object.prototype.hasOwnProperty.call(files, p) ? files[p]! : null;
    },
    isDir: (p) => dirs.has(p.toLowerCase()),
    listDir: (p) => {
      const prefix = p.toLowerCase() + "/";
      const names = new Set<string>();
      for (const key of [...Object.keys(files), ...dirs]) {
        const k = key.toLowerCase();
        if (k.startsWith(prefix)) {
          const rest = key.slice(prefix.length);
          if (rest) names.add(rest.split("/")[0]!);
        }
      }
      return [...names];
    },
    probeStore: (dir) => f.stores?.[dir] ?? { provider: "sqlite", missing: true },
    sleep: async () => {},
    ...(f.installed ? { installed: f.installed } : {}),
  };
}

const npx = (version?: string, env?: Record<string, string>) => ({
  command: "npx",
  args: ["-y", version ? `@facthouse/mcp@${version}` : "@facthouse/mcp"],
  ...(env ? { env } : {}),
});

const json = (v: unknown) => JSON.stringify(v, null, 2);

describe("store format by release", () => {
  it("is ordered by version and by format, and never ahead of this build", () => {
    for (let i = 1; i < STORE_FORMAT_BY_RELEASE.length; i++) {
      const [pv, pf] = STORE_FORMAT_BY_RELEASE[i - 1]!;
      const [v, f] = STORE_FORMAT_BY_RELEASE[i]!;
      expect(compareVersions(pv, v)).toBe(-1);
      expect(f).toBeGreaterThan(pf);
    }
    expect(STORE_FORMAT_BY_RELEASE.at(-1)![1]).toBeLessThanOrEqual(SCHEMA_VERSION);
  });

  it("maps a pin to the newest format at or below it", () => {
    expect(formatForVersion("0.31.0", "0.51.0", 35)).toBe(24);
    expect(formatForVersion("0.49.2", "0.51.0", 35)).toBe(33);
    expect(formatForVersion("0.48.0", "0.51.0", 35)).toBe(33);
    expect(formatForVersion("0.47.9", "0.51.0", 35)).toBe(31);
  });

  it("records 0.60.0 as the first release writing format 37 (lines skipped by choice)", () => {
    expect(formatForVersion("0.59.0", "0.60.0", 37)).toBe(36);
    expect(formatForVersion("0.60.0", "0.61.0", 37)).toBe(37);
    expect(STORE_FORMAT_BY_RELEASE.at(-1)).toEqual(["0.60.0", 37]);
  });

  it("knows its own version, and nothing newer than itself", () => {
    expect(formatForVersion("0.53.0", "0.53.0", 37)).toBe(37);
    expect(formatForVersion("0.54.0", "0.53.0", 37)).toBeNull();
    // Between the last recorded release (0.60.0, format 37) and itself, after an unrecorded change: unknown.
    expect(formatForVersion("0.60.5", "0.61.0", 38)).toBeNull();
    // ... and known when nothing changed since the last recorded release.
    expect(formatForVersion("0.60.5", "0.61.0", 37)).toBe(37);
    // A recorded release is known even below this command line's own version.
    expect(formatForVersion("0.51.5", "0.53.0", 37)).toBe(35);
    expect(formatForVersion("not-a-version", "0.53.0", 37)).toBeNull();
  });
});

describe("matching a server entry", () => {
  it.each([
    [{ command: "npx", args: ["-y", "@facthouse/mcp@0.49.2"] }, "npx", "pinned", "0.49.2"],
    [{ command: "npx.cmd", args: ["-y", "@facthouse/mcp@0.49.2"] }, "npx", "pinned", "0.49.2"],
    [
      { command: "C:\\Program Files\\nodejs\\npx.cmd", args: ["-y", "@facthouse/mcp@0.50.0"] },
      "npx",
      "pinned",
      "0.50.0",
    ],
    [{ command: "cmd", args: ["/c", "npx", "-y", "@facthouse/mcp@0.51.0"] }, "cmd /c npx", "pinned", "0.51.0"],
    [{ command: "pnpm", args: ["dlx", "@facthouse/mcp@0.51.0"] }, "pnpm dlx", "pinned", "0.51.0"],
    [{ command: "bunx", args: ["@facthouse/mcp@0.51.0"] }, "bunx", "pinned", "0.51.0"],
    [{ command: "npx", args: ["-y", "@facthouse/mcp"] }, "npx", "unpinned", null],
    [{ command: "npx", args: ["-y", "@facthouse/mcp@latest"] }, "npx", "unpinned", null],
    [{ command: "mcp-server-facthouse" }, "installed command", "global-install", null],
    [{ command: "node", args: ["C:/dev/facthouse/dist/index.js"] }, "node (local build)", "local-build", null],
  ])("%j", (entry, shape, pinKind, pin) => {
    const m = matchEntry(entry, HOME);
    expect(m).not.toBeNull();
    expect(m!.shape).toBe(shape);
    expect(m!.pinKind).toBe(pinKind);
    expect(m!.pin).toBe(pin);
  });

  it("names an old package", () => {
    expect(matchEntry({ command: "npx", args: ["-y", "@factmem/mcp@0.20.0"] }, HOME)!.legacy).toBe(
      "@factmem/mcp",
    );
  });

  it("ignores other servers, including ones that only mention the name", () => {
    expect(matchEntry({ command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] }, HOME)).toBeNull();
    expect(matchEntry({ command: "python", args: ["notes-about-facthouse.py"] }, HOME)).toBeNull();
    expect(matchEntry({ url: "https://example.com/mcp" } as never, HOME)).toBeNull();
  });

  it("resolves the store: --data, then FACTHOUSE_DATA, then the home default", () => {
    expect(matchEntry(npx("0.51.0"), HOME)!.store).toEqual({ kind: "sqlite", dir: STORE, from: "default" });
    expect(
      matchEntry(npx("0.51.0", { FACTHOUSE_DATA: "C:\\dev\\app\\.facthouse" }), HOME)!.store,
    ).toEqual({ kind: "sqlite", dir: "C:/dev/app/.facthouse", from: "entry" });
    expect(
      matchEntry(
        { command: "npx", args: ["-y", "@facthouse/mcp@0.51.0", "--data", "D:/stores/work"], env: { FACTHOUSE_DATA: "C:/x" } },
        HOME,
      )!.store,
    ).toEqual({ kind: "sqlite", dir: "D:/stores/work", from: "entry" });
  });

  it("falls back to the inherited environment, and never probes a relative path", () => {
    expect(matchEntry(npx("0.51.0"), HOME, { FACTHOUSE_DATA: "E:/shared/store" })!.store).toEqual({
      kind: "sqlite",
      dir: "E:/shared/store",
      from: "inherited",
    });
    // The entry's own setting beats the inherited one.
    expect(
      matchEntry(npx("0.51.0", { FACTHOUSE_DATA: "C:/own" }), HOME, { FACTHOUSE_DATA: "E:/shared" })!.store,
    ).toEqual({ kind: "sqlite", dir: "C:/own", from: "entry" });
    expect(matchEntry(npx("0.51.0", { FACTHOUSE_DATA: ".facthouse" }), HOME)!.store).toEqual({
      kind: "relative",
      path: ".facthouse",
    });
    expect(
      matchEntry({ command: "npx", args: ["-y", "@facthouse/mcp@0.51.0", "--data=./store"] }, HOME)!.store,
    ).toEqual({ kind: "relative", path: "./store" });
    const pg = matchEntry(npx("0.51.0"), HOME, {
      FACTHOUSE_STORAGE: "postgres",
      FACTHOUSE_POSTGRES_URL: "postgres://alex:pw@db.example.com/memory",
    })!.store;
    expect(pg).toEqual({ kind: "postgres", url: "postgres://db.example.com/memory", from: "inherited" });
  });

  it("redacts Postgres credentials", () => {
    const m = matchEntry(
      npx("0.51.0", {
        FACTHOUSE_STORAGE: "postgres",
        FACTHOUSE_POSTGRES_URL: "postgres://alex:hunter2@db.example.com:5432/memory",
      }),
      HOME,
    )!;
    expect(m.store.kind).toBe("postgres");
    const url = (m.store as { url: string }).url;
    expect(url).not.toContain("hunter2");
    expect(url).not.toContain("alex");
    expect(url).toContain("db.example.com");
    expect(redactUrl("not a url with secret")).toBe("(URL not shown)");
    expect(redactUrl("postgres://db.example.com:5432/memory?password=hunter2&sslmode=require")).toBe(
      "postgres://db.example.com:5432/memory",
    );
    expect(redactUrl("postgresql://alex@db.example.com/memory?sslpassword=p4ss&sslkey=/home/alex/k.pem")).toBe(
      "postgresql://db.example.com/memory",
    );
    expect(redactUrl("postgres://alex:pw@db.example.com/memory/extra#frag")).toBe("postgres://db.example.com/memory");
    expect(redactUrl("postgres:///memory?host=/var/run/postgresql&password=x")).toBe("(URL not shown)");
  });
});

describe("doctor", () => {
  it("calls mixed versions on one store a problem and exits 1", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.49.2") } }),
          [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: npx("0.49.0") } }),
        },
        stores: { [STORE]: { provider: "sqlite", schema: 33, backups: 0 } },
      }),
    );
    expect(report.registrations).toHaveLength(2);
    const mixed = report.findings.find((f) => f.severity === "problem" && /different versions/.test(f.text));
    expect(mixed).toBeDefined();
    expect(mixed!.fix).toMatch(/Move every pin on that store together, to 0\.49\.2 or later/);
    expect(doctorExitCode(report)).toBe(1);
  });

  it("calls a pin older than its store a problem, even when it is the only one", async () => {
    const report = await runDoctor(
      ctxFor({
        files: { [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.49.2") } }) },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    const older = report.findings.find((f) => /is older than/.test(f.text));
    expect(older?.severity).toBe("problem");
    expect(older!.text).toBe(
      "Claude Code (all projects) 0.49.2 is older than C:/Users/alex/.facthouse (format 35) and may change it with older rules.",
    );
    // The fix names a version that writes the store's format, not the stale pin.
    expect(older!.fix).toBe("Move its pin to 0.51.0 or later.");
    expect(doctorExitCode(report)).toBe(1);
  });

  it("is ok, exit 0, when every tool on a store pins one version", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
          [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
        },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    expect(report.findings[0]!.severity).toBe("ok");
    expect(report.findings.some((f) => f.severity === "problem" || f.severity === "warn")).toBe(false);
    expect(doctorExitCode(report)).toBe(0);
  });

  it("separate stores may use separate versions", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
          "C:/dev/app/.mcp.json": json({
            mcpServers: { "facthouse-app": npx("0.31.0", { FACTHOUSE_DATA: "C:/dev/app/.facthouse" }) },
          }),
        },
        dirs: ["C:/dev/app"],
        cwd: "C:/dev/app",
        stores: {
          [STORE]: { provider: "sqlite", schema: 35 },
          "C:/dev/app/.facthouse": { provider: "sqlite", schema: 24 },
        },
      }),
    );
    expect(report.findings.some((f) => /different versions/.test(f.text))).toBe(false);
    expect(doctorExitCode(report)).toBe(0);
  });

  it("names which Claude Code entry wins: local, then project, then all-projects", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({
            mcpServers: { facthouse: npx("0.51.0") },
            projects: {
              "C:\\dev\\app": { enabledMcpjsonServers: ["facthouse"] },
              "C:\\dev\\site": { mcpServers: { facthouse: npx("0.51.0") }, enabledMcpjsonServers: ["facthouse"] },
            },
          }),
          "C:/dev/app/.mcp.json": json({ mcpServers: { facthouse: npx("0.51.0") } }),
          "C:/dev/site/.mcp.json": json({ mcpServers: { facthouse: npx("0.51.0") } }),
        },
        dirs: ["C:/dev/app", "C:/dev/site"],
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    const shadows = report.findings.filter((f) => /Claude Code uses the/.test(f.text)).map((f) => f.text).sort();
    expect(shadows).toEqual([
      'In C:/dev/app, Claude Code uses the project entry "facthouse"; it replaces the all-projects entry there, including version and store.',
      'In C:/dev/site, Claude Code uses the local entry "facthouse"; it replaces the project and all-projects entries there, including version and store.',
    ]);
  });

  it("skips a disabled project server and lists an unapproved one as maybe inactive", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({
            mcpServers: { facthouse: npx("0.51.0") },
            projects: { "C:/dev/app": { disabledMcpjsonServers: ["facthouse"] }, "C:/dev/site": {} },
          }),
          "C:/dev/app/.mcp.json": json({ mcpServers: { facthouse: npx("0.40.0") } }),
          "C:/dev/site/.mcp.json": json({ mcpServers: { facthouse: npx("0.40.0") } }),
        },
        dirs: ["C:/dev/app", "C:/dev/site"],
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    expect(report.registrations.map((r) => `${r.scope}`)).toEqual(["user"]);
    expect(report.may_be_inactive.map((r) => `${r.scope} ${r.project}`)).toEqual(["project C:/dev/site"]);
    expect(report.findings.some((f) => /different versions/.test(f.text))).toBe(false);
    expect(formatDoctor(report)).toContain("Found, may not be active");
  });

  it("approves project servers from the folder's own local settings too", async () => {
    const report = await runDoctor(
      ctxFor({
        cwd: "C:/dev/app",
        files: {
          "C:/dev/app/.claude/settings.local.json": json({ enableAllProjectMcpServers: true }),
          "C:/dev/app/.mcp.json": json({ mcpServers: { facthouse: npx("0.51.0") } }),
        },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    expect(report.registrations.map((r) => r.scope)).toEqual(["project"]);
  });

  it("warns on unpinned and fails on an old package name", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx() } }),
          [`${HOME}/.cursor/mcp.json`]: json({
            mcpServers: { memory: { command: "npx", args: ["-y", "@openmem/mcp@0.20.0"] } },
          }),
        },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    expect(report.findings.find((f) => /unpinned/.test(f.text))?.severity).toBe("warn");
    expect(report.findings.find((f) => /still launches the old @openmem\/mcp/.test(f.text))?.severity).toBe("problem");
  });

  it("warns when two stores copy the same client folder", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
          "C:/dev/app/.mcp.json": json({
            mcpServers: { "facthouse-app": npx("0.51.0", { FACTHOUSE_DATA: "C:/dev/app/.facthouse" }) },
          }),
          "C:/dev/app/.claude/settings.local.json": json({ enabledMcpjsonServers: ["facthouse-app"] }),
        },
        cwd: "C:/dev/app",
        dirs: ["C:/dev/app"],
        stores: {
          [STORE]: {
            provider: "sqlite",
            schema: 35,
            sources: [{ kind: "claude-code", home: "C:\\Users\\alex\\.claude" }],
          },
          "C:/dev/app/.facthouse": {
            provider: "sqlite",
            schema: 35,
            sources: [{ kind: "claude-code", home: "c:/users/alex/.claude/", cwd: "C:\\dev\\app" }],
          },
        },
      }),
    );
    const overlap = report.findings.find((f) => /both copy claude-code conversations/.test(f.text));
    expect(overlap?.severity).toBe("warn");
    expect(overlap!.fix).toMatch(/settings --data C:\/dev\/app\/.facthouse/);
  });

  it("does not call different projects of one home an overlap", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
          "C:/dev/app/.mcp.json": json({
            mcpServers: { "facthouse-app": npx("0.51.0", { FACTHOUSE_DATA: "C:/dev/app/.facthouse" }) },
          }),
          "C:/dev/app/.claude/settings.local.json": json({ enabledMcpjsonServers: ["facthouse-app"] }),
        },
        cwd: "C:/dev/app",
        dirs: ["C:/dev/app"],
        stores: {
          [STORE]: { provider: "sqlite", schema: 35, sources: [{ kind: "claude-code", home: `${HOME}/.claude`, cwd: "C:/dev/site" }] },
          "C:/dev/app/.facthouse": {
            provider: "sqlite",
            schema: 35,
            sources: [{ kind: "claude-code", home: `${HOME}/.claude`, cwd: "C:/dev/app" }],
          },
        },
      }),
    );
    expect(report.findings.some((f) => /both copy/.test(f.text))).toBe(false);
  });

  it("says a store nothing checked uses is unused, and names the clients not checked", async () => {
    const report = await runDoctor(
      ctxFor({ stores: { [STORE]: { provider: "sqlite", schema: 35 } } }),
    );
    expect(report.findings.some((f) => f.severity === "info" && /not used by any tool checked here/.test(f.text))).toBe(true);
    expect(report.findings.some((f) => f.severity === "ok")).toBe(false);
    expect(doctorExitCode(report)).toBe(0);
    expect(formatDoctor(report)).toMatch(/Not checked: .*Codex/);
  });

  it("reads Claude Code's state file from CLAUDE_CONFIG_DIR when set", async () => {
    const reads: string[] = [];
    const report = await runDoctor(
      ctxFor(
        {
          env: { CLAUDE_CONFIG_DIR: "C:\\Users\\alex\\.claude-work" },
          files: {
            [`${HOME}/.claude-work/.claude.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
            [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.40.0") } }),
          },
          stores: { [STORE]: { provider: "sqlite", schema: 35 } },
        },
        reads,
      ),
    );
    expect(report.registrations.map((r) => r.pin)).toEqual(["0.51.0"]);
    expect(reads).not.toContain(`${HOME}/.claude.json`);
  });

  it("checks Desktop, VS Code, Copilot, Windsurf and enabled plugins only", async () => {
    const reads: string[] = [];
    const plugin = `${HOME}/.claude/plugins/cache/market/facthouse/0.51.0`;
    const report = await runDoctor(
      ctxFor(
        {
          files: {
            [`${HOME}/AppData/Roaming/Claude/claude_desktop_config.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
            // VS Code accepts comments and trailing commas.
            [`${HOME}/AppData/Roaming/Code/User/mcp.json`]: `{
  // Facthouse
  "servers": { "facthouse": { "command": "npx", "args": ["-y", "@facthouse/mcp@0.51.0",], }, /* end */ },
}`,
            [`${HOME}/.copilot/mcp-config.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
            [`${HOME}/.codeium/windsurf/mcp_config.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
            [`${HOME}/.claude/plugins/installed_plugins.json`]: json({
              version: 2,
              plugins: {
                "facthouse@market": [{ scope: "user", installPath: plugin, version: "0.51.0" }],
                "off@market": [{ scope: "user", installPath: `${HOME}/.claude/plugins/cache/market/off/1.0.0` }],
              },
            }),
            [`${HOME}/.claude/settings.json`]: json({ enabledPlugins: { "facthouse@market": true, "off@market": false } }),
            [`${plugin}/.mcp.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
            [`${HOME}/.claude/plugins/cache/market/off/1.0.0/.mcp.json`]: json({ mcpServers: { facthouse: npx("0.20.0") } }),
            // An old cached version and a marketplace copy: never read.
            [`${HOME}/.claude/plugins/cache/market/facthouse/0.40.0/.mcp.json`]: json({ mcpServers: { facthouse: npx("0.40.0") } }),
            [`${HOME}/.claude/plugins/marketplaces/market/plugins/facthouse/.mcp.json`]: json({ mcpServers: { facthouse: npx("0.39.0") } }),
            [`${HOME}/.cursor/plugins/local/facthouse/mcp.json`]: json({ mcpServers: { facthouse: npx("0.49.0") } }),
          },
          stores: { [STORE]: { provider: "sqlite", schema: 35 } },
        },
        reads,
      ),
    );
    expect(report.registrations.map((r) => `${r.client}/${r.scope}`).sort()).toEqual([
      "claude-code/plugin",
      "claude-desktop/app",
      "copilot/user",
      "vscode/user",
      "windsurf/user",
    ]);
    expect(reads.some((p) => p.includes("/0.40.0/") || p.includes("/marketplaces/") || p.includes("/off/"))).toBe(false);
    // The Cursor plugin is listed, never counted: no mixed-pin problem from it.
    expect(report.may_be_inactive.map((r) => `${r.client}/${r.scope} ${r.pin}`)).toEqual(["cursor/plugin 0.49.0"]);
    expect(doctorExitCode(report)).toBe(0);
  });

  it("lists a Claude Code plugin the profile does not mention as maybe inactive", async () => {
    const plugin = `${HOME}/.claude/plugins/cache/market/facthouse/0.51.0`;
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude/plugins/installed_plugins.json`]: json({
            plugins: { "facthouse@market": { installPath: plugin, version: "0.51.0" } },
          }),
          [`${plugin}/.claude-plugin/plugin.json`]: json({ name: "facthouse", mcpServers: { facthouse: npx("0.51.0") } }),
        },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    expect(report.registrations).toEqual([]);
    expect(report.may_be_inactive.map((r) => r.file)).toEqual([`${plugin}/.claude-plugin/plugin.json`]);
  });

  it("counts a file once when the current folder is the home folder", async () => {
    const report = await runDoctor(
      ctxFor({
        cwd: HOME,
        files: { [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }) },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    expect(report.registrations.map((r) => `${r.client}/${r.scope}`)).toEqual(["cursor/user"]);
  });

  it("caps the project folders it checks and skips network paths", async () => {
    const projects: Record<string, unknown> = {};
    const dirs: string[] = [];
    for (let i = 0; i < 60; i++) {
      projects[`C:/dev/p${i}`] = {};
      dirs.push(`C:/dev/p${i}`);
    }
    projects["\\\\server\\share\\repo"] = {};
    const reads: string[] = [];
    const report = await runDoctor(
      ctxFor({ files: { [`${HOME}/.claude.json`]: json({ projects }) }, dirs }, reads),
    );
    const projectReads = reads.filter((p) => /^C:\/dev\/p\d+\/\.mcp\.json$/.test(p));
    expect(projectReads.length).toBe(50);
    expect(reads.some((p) => p.includes("server"))).toBe(false);
    expect(report.projects_skipped).toBe(11);
  });

  describe("privacy", () => {
    const secretFiles = {
      [`${HOME}/.claude.json`]: json({
        oauthAccount: { emailAddress: "alex@example.com", accessToken: "oauth-SECRET-1" },
        mcpServers: {
          facthouse: npx("0.51.0"),
          other: { command: "npx", args: ["-y", "some-server"], env: { API_KEY: "sk-SECRET-2" } },
        },
        projects: { "C:/dev/app": { history: ["a private prompt about Robin"] } },
      }),
      [`${HOME}/.cursor/mcp.json`]: '{ "mcpServers": { "x": { "env": { "TOKEN": "tok-SECRET-3" } } ',
    };

    it("prints only the matched entry, never other servers, tokens or a parser error", async () => {
      const report = await runDoctor(
        ctxFor({ files: secretFiles, stores: { [STORE]: { provider: "sqlite", schema: 35 } } }),
      );
      const out = formatDoctor(report) + JSON.stringify(report);
      for (const secret of ["oauth-SECRET-1", "sk-SECRET-2", "tok-SECRET-3", "alex@example.com", "Robin", "some-server", "Unexpected", "JSON at position"]) {
        expect(out).not.toContain(secret);
      }
      expect(report.findings.some((f) => f.text === `${HOME}/.cursor/mcp.json exists but could not be read as JSON; it was not checked.`)).toBe(true);
    });

    it("retries a file that did not parse once, then accepts a good second read", async () => {
      let calls = 0;
      const ctx = ctxFor({ stores: { [STORE]: { provider: "sqlite", schema: 35 } } });
      const base = ctx.readText;
      ctx.readText = (p) => {
        if (p === `${HOME}/.claude.json`) {
          calls++;
          return calls === 1 ? '{"mcpServers": {' : json({ mcpServers: { facthouse: npx("0.51.0") } });
        }
        return base(p);
      };
      const report = await runDoctor(ctx);
      expect(calls).toBe(2);
      expect(report.registrations).toHaveLength(1);
      expect(report.unreadable).toEqual([]);
    });
  });

  it("warns when this command line is newer than the tools on a store", async () => {
    const report = await runDoctor(
      ctxFor({
        cliVersion: "0.52.0",
        files: { [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.48.0") } }) },
        stores: { [STORE]: { provider: "sqlite", schema: 33 } },
      }),
    );
    const f = report.findings.find((x) => /would upgrade it past/.test(x.text));
    expect(f?.severity).toBe("warn");
    // A printed command names its store.
    expect(f!.text).toContain("facthouse consolidate --data C:/Users/alex/.facthouse");
  });

  it("does not warn about upgrading a store the command line already matches", async () => {
    const report = await runDoctor(
      ctxFor({
        cliVersion: "0.60.0",
        files: { [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.49.2") } }) },
        stores: { [STORE]: { provider: "sqlite", schema: 37 } },
      }),
    );
    expect(report.findings.some((x) => /would upgrade it past/.test(x.text))).toBe(false);
  });

  it("raises the mixed-pin fix to a version that writes the store's format", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.49.2") } }),
          [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: npx("0.49.0") } }),
        },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    const mixed = report.findings.find((f) => /different versions/.test(f.text));
    expect(mixed!.fix).toMatch(/together, to 0\.51\.0 or later,/);
    // Older pins on one store are one finding, not one per tool.
    expect(report.findings.filter((f) => /is older than|are older than/.test(f.text))).toHaveLength(1);
  });

  it("reports the latest version only with --online", async () => {
    let asked = 0;
    const ctx = { ...ctxFor({}), fetchLatest: async () => (asked++, "9.9.9") };
    const offline = await runDoctor(ctx);
    expect(asked).toBe(0);
    expect(offline.engine.latest).toBeUndefined();
    const online = await runDoctor(ctx, { online: true });
    expect(asked).toBe(1);
    expect(online.engine.latest).toBe("9.9.9");
    expect(online.findings.some((f) => /9\.9\.9 is published/.test(f.text))).toBe(true);
  });

  it("names a store's write floor when the store records one", async () => {
    const report = await runDoctor(
      ctxFor({
        cliVersion: "0.53.0",
        files: { [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.49.2") } }) },
        stores: { [STORE]: { provider: "sqlite", schema: 37, minWriteSchema: 36 } },
      }),
    );
    expect(report.findings.some((f) => f.severity === "problem" && /can no longer save to it/.test(f.text))).toBe(true);
    expect(formatDoctor(report)).toContain("changes need format 36+");
  });

  it("counts lines a hook held, and files set aside, on the store line", async () => {
    const report = await runDoctor(
      ctxFor({ stores: { [STORE]: { provider: "sqlite", schema: 36, held: 3, heldSetAside: 1 } } }),
    );
    const text = formatDoctor(report);
    expect(text).toContain("3 held lines waiting");
    expect(text).toContain("1 held file set aside");
  });
});

describe("review follow-ups", () => {
  it("orders versions totally: pre-releases, numeric identifiers, and non-versions", () => {
    const shuffled = ["0.51.0", "next", "0.51.0-rc.10", "0.10.0", "0.51.0-rc.2", "^0.51.0", "0.9.0", "0.51.0-beta"];
    const sorted = [...shuffled].sort(compareVersions);
    expect(sorted).toEqual(["^0.51.0", "next", "0.9.0", "0.10.0", "0.51.0-beta", "0.51.0-rc.2", "0.51.0-rc.10", "0.51.0"]);
    expect([...shuffled].reverse().sort(compareVersions)).toEqual(sorted);
  });

  it("reads --package= and -p, and names ranges and tags as ranges", () => {
    expect(matchEntry({ command: "npx", args: ["--package=@facthouse/mcp@0.51.0", "mcp-server-facthouse"] }, HOME)).toMatchObject({
      pinKind: "pinned",
      pin: "0.51.0",
    });
    expect(matchEntry({ command: "npx", args: ["-y", "-p", "@facthouse/mcp@0.50.0", "mcp-server-facthouse"] }, HOME)).toMatchObject({
      pinKind: "pinned",
      pin: "0.50.0",
    });
    for (const spec of ["^0.51.0", "~0.51", "0.51", "next", ">=0.50.0"]) {
      expect(matchEntry({ command: "npx", args: ["-y", `@facthouse/mcp@${spec}`] }, HOME)).toMatchObject({ pinKind: "range", pin: spec });
    }
    expect(matchEntry({ command: "mcp-server-openmemory.cmd" }, HOME)).toMatchObject({
      pinKind: "global-install",
      legacy: "mcp-server-openmemory",
    });
    expect(matchEntry({ command: "node", args: ["C:/dev/openmemory/dist/index.js"] }, HOME)!.pinKind).toBe("local-build");
  });

  it("warns on a range and never counts it as a distinct version", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
          [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: { command: "npx", args: ["-y", "@facthouse/mcp@^0.51.0"] } } }),
        },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    expect(report.findings.find((f) => /a range or tag rather than an exact version/.test(f.text))?.severity).toBe("warn");
    expect(report.findings.some((f) => /different versions/.test(f.text))).toBe(false);
  });

  it("runs pin checks on a store not created yet and on Postgres", async () => {
    const pgEnv = { FACTHOUSE_STORAGE: "postgres", FACTHOUSE_POSTGRES_URL: "postgres://alex:pw@db.example.com/memory" };
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({
            mcpServers: { facthouse: npx("0.51.0"), pg: npx("0.51.0", pgEnv) },
          }),
          [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: npx("0.50.0"), pg: npx("0.49.0", pgEnv) } }),
        },
      }),
    );
    const mixed = report.findings.filter((f) => /different versions/.test(f.text)).map((f) => f.text.split(" is used by")[0]);
    expect(mixed.sort()).toEqual([STORE, "Postgres postgres://db.example.com/memory"]);
    expect(JSON.stringify(report)).not.toContain("pw@");
  });

  it("says a default store depends on the account's environment", async () => {
    const report = await runDoctor(
      ctxFor({
        files: { [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }) },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    expect(formatDoctor(report)).toContain(`→ ${STORE} (unless FACTHOUSE_DATA is set for your account)`);
  });

  it("does not repeat the same pins in a mixed-version and an older-than-store finding", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.49.2") } }),
          [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: npx("0.49.0") } }),
        },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    const problems = report.findings.filter((f) => f.severity === "problem");
    expect(problems).toHaveLength(1);
    expect(problems[0]!.text).toBe(
      `${STORE} is used by different versions: Claude Code (all projects) 0.49.2; Cursor (all projects) 0.49.0. All of them are older than the store (format 35) and may change it with older rules.`,
    );
  });

  it("strips comments and trailing commas outside strings only", () => {
    const text = `{
  // a comment with "quotes"
  "url": "http://x.test/a//b", /* block, ] */
  "list": [1, 2,],
  "s": "keep // this and /* this */ and ,]",
}`;
    expect(JSON.parse(stripJsonc(text))).toEqual({
      url: "http://x.test/a//b",
      list: [1, 2],
      s: "keep // this and /* this */ and ,]",
    });
    expect(JSON.parse(stripJsonc('{"a": "esc \\" // c", "b": 1}'))).toEqual({ a: 'esc " // c', b: 1 });
  });
});

describe("probing a store on disk", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("reads the format of an older store without migrating it", () => {
    dir = mkdtempSync(path.join(tmpdir(), "fh-doctor-"));
    const db = new DatabaseSync(path.join(dir, "memory.db"));
    db.exec("CREATE TABLE facts (id TEXT); PRAGMA user_version = 20;");
    db.close();
    const probe = probeStoreOnDisk(dir);
    expect(probe.schema).toBe(20);
    expect(probe.minWriteSchema).toBeUndefined();
    const after = new DatabaseSync(path.join(dir, "memory.db"));
    expect((after.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(20);
    expect(after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([{ name: "facts" }]);
    after.close();
  });

  it("reads a recorded write floor, sources, backups and size", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "fh-doctor-"));
    const db = new DatabaseSync(path.join(dir, "memory.db"));
    db.exec(
      "CREATE TABLE store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO store_meta VALUES ('min_write_schema', '36'); PRAGMA user_version = 37;",
    );
    db.close();
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(path.join(dir, "backups"));
    writeFileSync(path.join(dir, "backups", "memory.v36.db"), "");
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ sources: [{ kind: "claude-code", home: "C:/Users/alex/.claude" }] }),
    );
    mkdirSync(path.join(dir, "held"));
    writeFileSync(path.join(dir, "held", "2026-01-01T00-00-00-000Z-1-aa.json"), "{}");
    writeFileSync(path.join(dir, "held", "2026-01-01T00-00-00-000Z-2-bb.json"), "{}");
    writeFileSync(path.join(dir, "held", "2026-01-01T00-00-00-000Z-3-cc.json.bad"), "{}");
    const probe = probeStoreOnDisk(dir);
    expect(probe).toMatchObject({ schema: 37, minWriteSchema: 36, backups: 1, held: 2, heldSetAside: 1 });
    expect(probe.sources).toEqual([{ kind: "claude-code", home: "C:/Users/alex/.claude" }]);
    expect(probe.sizeBytes).toBeGreaterThan(0);
  });

  it("leaves a leftover write-ahead log and the store file untouched", async () => {
    const { copyFileSync, readFileSync, statSync, existsSync, utimesSync } = await import("node:fs");
    const live = mkdtempSync(path.join(tmpdir(), "fh-doctor-live-"));
    dir = mkdtempSync(path.join(tmpdir(), "fh-doctor-"));
    try {
      // A writer with checkpoints off: its changes sit in the log only.
      const w = new DatabaseSync(path.join(live, "memory.db"));
      w.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      w.exec("CREATE TABLE facts (id TEXT); INSERT INTO facts VALUES ('a'); PRAGMA user_version = 20;");
      // Copy the files while the writer is open: a store left with a log.
      for (const suffix of ["", "-wal", "-shm"]) {
        copyFileSync(path.join(live, "memory.db" + suffix), path.join(dir, "memory.db" + suffix));
      }
      w.close();
    } finally {
      rmSync(live, { recursive: true, force: true });
    }
    const db = path.join(dir, "memory.db");
    const past = new Date(Date.now() - 60_000);
    utimesSync(db, past, past);
    const before = { bytes: readFileSync(db), mtime: statSync(db).mtimeMs, wal: readFileSync(db + "-wal") };
    expect(before.wal.length).toBeGreaterThan(0);

    const probe = probeStoreOnDisk(dir);
    // The format lives in the log; a reader sees it.
    expect(probe.schema).toBe(20);
    expect(probe.sizeBytes).toBe(before.bytes.length + before.wal.length);
    if (supportsReadOnlyOpen()) {
      expect(readFileSync(db).equals(before.bytes)).toBe(true);
      expect(statSync(db).mtimeMs).toBe(before.mtime);
      expect(existsSync(db + "-wal")).toBe(true);
      expect(readFileSync(db + "-wal").equals(before.wal)).toBe(true);
      expect(probe.logMayFold).toBeUndefined();
    } else {
      expect(probe.logMayFold).toBe(true);
    }
  });

  it("knows which Node versions open read-only", () => {
    expect(supportsReadOnlyOpen("22.5.0")).toBe(false);
    expect(supportsReadOnlyOpen("22.11.9")).toBe(false);
    expect(supportsReadOnlyOpen("22.12.0")).toBe(true);
    expect(supportsReadOnlyOpen("24.0.0")).toBe(true);
  });

  it("does not create a store that is not there", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "fh-doctor-"));
    expect(probeStoreOnDisk(dir).missing).toBe(true);
    const { existsSync } = await import("node:fs");
    expect(existsSync(path.join(dir, "memory.db"))).toBe(false);
  });
});

describe("doctor: Claude Code profiles a store copies", () => {
  const WORK = `${HOME}/.claude-work`;
  const app = "C:/dev/app";
  const files = () => ({
    // The shell's default profile lists the folder but never approved its server.
    [`${HOME}/.claude.json`]: json({ projects: { [app]: {} } }),
    // The profile the store copies approved it.
    [`${WORK}/.claude.json`]: json({ projects: { [app]: { enabledMcpjsonServers: ["facthouse"] } } }),
    [`${app}/.mcp.json`]: json({
      mcpServers: { facthouse: { command: "npx", args: ["-y", "@facthouse/mcp@0.52.0"], env: { FACTHOUSE_DATA: STORE } } },
    }),
  });
  const stores = { [STORE]: { provider: "sqlite" as const, schema: 36, sources: [{ kind: "claude-code", home: WORK }] } };

  it("reads approval from the profile the store copies, not only this shell's", async () => {
    const report = await runDoctor(ctxFor({ files: files(), dirs: [app], stores, cliVersion: "0.52.0" }));
    expect(report.claude_profiles.map((p) => p.dir)).toEqual([`${HOME}/.claude`, WORK]);
    const active = report.registrations.filter((r) => r.scope === "project");
    expect(active).toHaveLength(1);
    expect(active[0]!.profile).toBe(WORK);
    // The default profile's view is still shown, and says which profile it speaks for.
    expect(report.may_be_inactive.map((r) => r.mayBeInactive)).toEqual([
      `Claude Code project server not yet approved for this folder in the profile at ${HOME}/.claude`,
    ]);
    expect(report.findings.some((f) => /is not used by any tool/.test(f.text))).toBe(false);
    const out = formatDoctor(report);
    expect(out).toContain("Claude Code profiles checked");
    expect(out).toContain(`${WORK} (copied by ${STORE})`);
    expect(out).toContain(`Claude Code (project ${app}, profile ${WORK})`);
  });

  it("without the store's sources it reads only this shell's profile (the false negative it fixes)", async () => {
    const report = await runDoctor(
      ctxFor({ files: files(), dirs: [app], stores: { [STORE]: { provider: "sqlite", schema: 36 } }, cliVersion: "0.52.0" }),
    );
    expect(report.claude_profiles.map((p) => p.dir)).toEqual([`${HOME}/.claude`]);
    expect(report.registrations.filter((r) => r.scope === "project")).toHaveLength(0);
    expect(report.findings.some((f) => /is not used by any tool/.test(f.text))).toBe(true);
  });

  it("names CLAUDE_CONFIG_DIR as the shell's profile and merges a store copying the same one", async () => {
    const report = await runDoctor(
      ctxFor({ files: files(), dirs: [app], stores, env: { CLAUDE_CONFIG_DIR: WORK }, cliVersion: "0.52.0" }),
    );
    expect(report.claude_profiles).toEqual([
      { dir: WORK, stateFile: `${WORK}/.claude.json`, why: ["this shell's CLAUDE_CONFIG_DIR", `copied by ${STORE}`] },
    ]);
  });
});

describe("doctor: hooks that launch Facthouse", () => {
  const app = "C:/dev/app";
  const fixture = (extra: Record<string, string> = {}) => ({
    files: {
      [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.52.0") }, projects: { [app]: {} } }),
      [`${HOME}/.claude/settings.json`]: json({
        hooks: {
          PreCompact: [
            { hooks: [{ type: "command", command: 'npx -y -p "@facthouse/mcp@0.31.0" -- facthouse notify compaction' }] },
          ],
          Stop: [{ hooks: [{ type: "command", command: "curl -s https://example.test/ping?token=SECRET123" }] }],
        },
      }),
      [`${app}/.claude/settings.json`]: json({
        hooks: { PreCompact: [{ hooks: [{ type: "command", command: `facthouse notify compaction --data ${STORE}` }] }] },
      }),
      [`${HOME}/.cursor/hooks.json`]: json({
        version: 1,
        hooks: { preCompact: [{ command: `npx -y -p "@facthouse/mcp@0.52.0" -- facthouse notify compaction --data ~/.facthouse` }] },
      }),
      ...extra,
    },
    dirs: [app],
    stores: { [STORE]: { provider: "sqlite" as const, schema: 36 } },
    cliVersion: "0.52.0",
    installed: { version: "0.52.0", binDir: `${HOME}/AppData/Roaming/npm`, mcpIsFacthouse: true },
  });

  it("finds Claude Code user and project hooks and Cursor's, with their versions", async () => {
    const report = await runDoctor(ctxFor(fixture()));
    const hooks = report.registrations.filter((r) => r.kind === "hook");
    expect(hooks.map((r) => `${r.client}|${r.scope}|${r.name}|${r.pinKind}|${r.pin}`).sort()).toEqual([
      "claude-code|project|PreCompact hook|global-install|0.52.0",
      "claude-code|user|PreCompact hook|pinned|0.31.0",
      "cursor|user|preCompact hook|pinned|0.52.0",
    ]);
    for (const h of hooks) expect(h.store).toMatchObject({ kind: "sqlite", dir: STORE });
  });

  it("counts a hook towards mixed versions and older-than-store", async () => {
    const report = await runDoctor(ctxFor(fixture()));
    const mixed = report.findings.find((f) => /used by different versions/.test(f.text));
    expect(mixed?.severity).toBe("problem");
    expect(mixed!.text).toContain(`Claude Code PreCompact hook (all projects, profile ${HOME}/.claude) 0.31.0`);
    expect(doctorExitCode(report)).toBe(1);
  });

  it("prints nothing from a hook that does not launch Facthouse", async () => {
    const out = formatDoctor(await runDoctor(ctxFor(fixture())));
    expect(out).not.toContain("SECRET123");
    expect(out).not.toContain("example.test");
  });

  it("never treats a hook as a server that replaces another entry", async () => {
    const report = await runDoctor(ctxFor(fixture()));
    expect(report.findings.some((f) => /Claude Code uses the/.test(f.text))).toBe(false);
  });

  it("flags an old command name in a hook", async () => {
    const report = await runDoctor(
      ctxFor(
        fixture({
          [`${HOME}/.cursor/hooks.json`]: json({ version: 1, hooks: { preCompact: [{ command: "factmem notify compaction" }] } }),
        }),
      ),
    );
    expect(report.findings.some((f) => f.severity === "problem" && /old factmem/.test(f.text))).toBe(true);
  });
});

describe("doctor: tools that follow the install", () => {
  const server = { command: "mcp-server-facthouse", args: [] as string[] };
  const files = (pinned: string) => ({
    [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: server } }),
    [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: npx(pinned) } }),
  });
  const installed = { version: "0.52.0", binDir: `${HOME}/AppData/Roaming/npm`, mcpIsFacthouse: false };
  const stores = { [STORE]: { provider: "sqlite" as const, schema: 36 } };

  it("reports a follower at the installed version", async () => {
    const report = await runDoctor(ctxFor({ files: files("0.52.0"), stores, installed, cliVersion: "0.52.0" }));
    const r = report.registrations.find((x) => x.client === "claude-code")!;
    expect(r.pinKind).toBe("global-install");
    expect(r.pin).toBe("0.52.0");
    const out = formatDoctor(report);
    expect(out).toContain("follows the install (0.52.0)");
    expect(out).toContain(`Installed       0.52.0 · ${HOME}/AppData/Roaming/npm`);
  });

  it("warns about a pin beside followers even at the same version, without calling it mixed", async () => {
    const report = await runDoctor(ctxFor({ files: files("0.52.0"), stores, installed, cliVersion: "0.52.0" }));
    const w = report.findings.find((f) => /pinned; the rest follow the installed 0\.52\.0/.test(f.text));
    expect(w?.severity).toBe("warn");
    expect(report.findings.some((f) => /used by different versions/.test(f.text))).toBe(false);
  });

  it("is mixed when the pin differs from the installed version", async () => {
    const report = await runDoctor(ctxFor({ files: files("0.51.0"), stores, installed, cliVersion: "0.52.0" }));
    expect(report.findings.find((f) => /used by different versions/.test(f.text))?.severity).toBe("problem");
  });

  it("says when the installed version cannot be found", async () => {
    const report = await runDoctor(ctxFor({ files: files("0.52.0"), stores, cliVersion: "0.52.0" }));
    expect(report.registrations.find((x) => x.client === "claude-code")!.pin).toBeNull();
    const w = report.findings.find((f) => /no facthouse or mcp-server-facthouse command was found/.test(f.text));
    expect(w?.severity).toBe("warn");
    expect(formatDoctor(report)).toContain("follows the install (version unknown)");
  });

  it("matches the generic mcp command only when the installed shim is Facthouse's", () => {
    expect(matchEntry({ command: "mcp" }, HOME)).toBeNull();
    expect(matchEntry({ command: "mcp" }, HOME, {}, { mcpIsFacthouse: true })?.pinKind).toBe("global-install");
    expect(matchEntry({ command: "cmd", args: ["/c", "mcp-server-facthouse"] }, HOME)?.pinKind).toBe("global-install");
    expect(
      matchEntry({ command: "C:/Users/alex/AppData/Roaming/npm/mcp-server-facthouse.cmd" }, HOME)?.pinKind,
    ).toBe("global-install");
    // A server entry named facthouse is not the CLI: only hooks run the CLI.
    expect(matchEntry({ command: "facthouse" }, HOME)).toBeNull();
    expect(matchEntry({ command: "facthouse", args: ["notify"] }, HOME, {}, { hook: true })?.pinKind).toBe("global-install");
  });
});

describe("resolveInstalled", () => {
  const ctx = (files: Record<string, string>, env: Record<string, string>, platform: NodeJS.Platform) => ({
    env,
    platform,
    home: HOME,
    readText: (p: string) => (Object.prototype.hasOwnProperty.call(files, p) ? files[p]! : null),
  });

  it("finds the first PATH folder with the command and reads its package version (Windows layout)", () => {
    const npm = `${HOME}/AppData/Roaming/npm`;
    const r = resolveInstalled(
      ctx(
        {
          [`${npm}/facthouse.cmd`]: "@ECHO off",
          [`${npm}/mcp.cmd`]: '"%dp0%\\node_modules\\@facthouse\\mcp\\dist\\index.js" %*',
          [`${npm}/node_modules/@facthouse/mcp/package.json`]: json({ version: "0.52.0" }),
        },
        { PATH: `C:\\Windows;${npm.replace(/\//g, "\\")}` },
        "win32",
      ),
    );
    expect(r).toEqual({ version: "0.52.0", binDir: npm, mcpIsFacthouse: true });
  });

  it("reads the POSIX global layout (prefix/bin and prefix/lib/node_modules)", () => {
    const r = resolveInstalled(
      ctx(
        {
          "/usr/local/bin/mcp-server-facthouse": "#!/usr/bin/env node",
          "/usr/local/lib/node_modules/@facthouse/mcp/package.json": json({ version: "0.51.0" }),
        },
        { PATH: "/usr/bin:/usr/local/bin" },
        "linux",
      ),
    );
    expect(r).toEqual({ version: "0.51.0", binDir: "/usr/local/bin", mcpIsFacthouse: false });
  });

  it("reports nothing found rather than guessing", () => {
    expect(resolveInstalled(ctx({}, { PATH: "/usr/bin" }, "linux"))).toEqual({
      version: null,
      binDir: null,
      mcpIsFacthouse: false,
    });
  });
});

describe("hook command parsing", () => {
  it("splits words with quotes and keeps leading NAME=value as environment", () => {
    expect(shellWords('npx -y -p "@facthouse/mcp@0.52.0" -- facthouse notify')).toEqual([
      "npx", "-y", "-p", "@facthouse/mcp@0.52.0", "--", "facthouse", "notify",
    ]);
    expect(hookAsEntry("FACTHOUSE_DATA='C:/my store' facthouse notify compaction")).toEqual({
      command: "facthouse",
      args: ["notify", "compaction"],
      env: { FACTHOUSE_DATA: "C:/my store" },
    });
    const m = matchEntry(hookAsEntry("FACTHOUSE_DATA='C:/my store' facthouse notify compaction"), HOME, {}, { hook: true });
    expect(m?.store).toEqual({ kind: "sqlite", dir: "C:/my store", from: "entry" });
  });
});

describe("doctor: review fixes (#408)", () => {
  const installed = { version: "0.52.0", binDir: `${HOME}/AppData/Roaming/npm`, mcpIsFacthouse: false };
  const server = { command: "mcp-server-facthouse", args: [] as string[] };
  const stores36 = { [STORE]: { provider: "sqlite" as const, schema: 36 } };

  it("gives a store with followers and a differing pin one problem with one fix, and no separate warning", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: server } }),
          [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
        },
        stores: stores36,
        installed,
        cliVersion: "0.52.0",
      }),
    );
    const onStore = report.findings.filter((f) => f.text.includes(STORE) && f.severity !== "info");
    expect(onStore.filter((f) => /pinned; the rest follow/.test(f.text))).toHaveLength(0);
    const mixed = onStore.find((f) => /used by different versions/.test(f.text))!;
    expect(mixed.fix).toBe(
      "Point the pinned one at the installed command (mcp-server-facthouse for a server, facthouse for a hook), then restart those tools.",
    );
    // Every problem on this store gives the same kind of fix.
    for (const f of onStore.filter((x) => x.severity === "problem")) expect(f.fix).not.toMatch(/^Move /);
  });

  it("folds the write floor into the store's one problem", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: server } }),
          [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
        },
        stores: { [STORE]: { provider: "sqlite", schema: 36, minWriteSchema: 36 } },
        installed,
        cliVersion: "0.52.0",
      }),
    );
    const problems = report.findings.filter((f) => f.severity === "problem");
    expect(problems).toHaveLength(1);
    expect(problems[0]!.text).toMatch(/different versions.*can read it but can no longer save to it\./);
  });

  it("tells you to update the install when the followers are the old ones", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: server } }),
          [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: npx("0.52.0") } }),
        },
        stores: stores36,
        installed: { ...installed, version: "0.51.0" },
        cliVersion: "0.52.0",
      }),
    );
    const mixed = report.findings.find((f) => /used by different versions/.test(f.text))!;
    expect(mixed.fix).toBe(
      "Update the install to 0.52.0 or later (npm install -g @facthouse/mcp@0.52.0) and point the pinned one at the installed command (mcp-server-facthouse for a server, facthouse for a hook), then restart those tools.",
    );
  });

  it("does not say 'pinned; the rest follow' when the installed version is unknown", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: server } }),
          [`${HOME}/.cursor/mcp.json`]: json({ mcpServers: { facthouse: npx("0.52.0") } }),
        },
        stores: stores36,
        installed: { version: null, binDir: `${HOME}/AppData/Roaming/npm`, mcpIsFacthouse: false },
        cliVersion: "0.52.0",
      }),
    );
    expect(report.findings.some((f) => /pinned; the rest follow/.test(f.text))).toBe(false);
    const w = report.findings.find((f) => /installed at .*version is not readable/.test(f.text));
    expect(w?.text).toContain(`installed at ${HOME}/AppData/Roaming/npm`);
    expect(report.findings.some((f) => /no facthouse or mcp-server-facthouse command was found/.test(f.text))).toBe(false);
  });

  it("reads approval from the profile's settings.json and the project's shared settings; disabled wins", async () => {
    const app = "C:/dev/app";
    const base = {
      [`${HOME}/.claude.json`]: json({ projects: { [app]: {} } }),
      [`${app}/.mcp.json`]: json({ mcpServers: { facthouse: npx("0.52.0"), other: npx("0.52.0") } }),
    };
    const fromProfile = await runDoctor(
      ctxFor({
        files: { ...base, [`${HOME}/.claude/settings.json`]: json({ enabledMcpjsonServers: ["facthouse"] }) },
        dirs: [app],
        stores: stores36,
        cliVersion: "0.52.0",
      }),
    );
    expect(fromProfile.registrations.filter((r) => r.scope === "project").map((r) => r.name)).toEqual(["facthouse"]);
    const sharedAll = await runDoctor(
      ctxFor({
        files: {
          ...base,
          [`${app}/.claude/settings.json`]: json({ enableAllProjectMcpServers: true }),
          [`${app}/.claude/settings.local.json`]: json({ disabledMcpjsonServers: ["other"] }),
        },
        dirs: [app],
        stores: stores36,
        cliVersion: "0.52.0",
      }),
    );
    expect(sharedAll.registrations.filter((r) => r.scope === "project").map((r) => r.name)).toEqual(["facthouse"]);
    expect(sharedAll.may_be_inactive.map((r) => r.name)).toEqual([]);
  });

  it("resolves a project hook with no store of its own to the nearest store above the project, like the CLI", async () => {
    const app = "C:/dev/app";
    const own = `${app}/.facthouse`;
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${app}/.claude/settings.json`]: json({
            hooks: { PreCompact: [{ hooks: [{ type: "command", command: "facthouse notify compaction" }] }] },
          }),
          [`${own}/config.json`]: "{}",
          [`${HOME}/.claude/settings.json`]: json({
            hooks: { PreCompact: [{ hooks: [{ type: "command", command: "facthouse notify compaction" }] }] },
          }),
        },
        dirs: [app],
        stores: { ...stores36, [own]: { provider: "sqlite", schema: 36 } },
        installed,
        cliVersion: "0.52.0",
        cwd: app,
      }),
    );
    const hooks = report.registrations.filter((r) => r.kind === "hook");
    const proj = hooks.find((r) => r.scope === "project")!;
    expect(proj.store).toEqual({ kind: "sqlite", dir: own, from: "nearest" });
    const user = hooks.find((r) => r.scope === "user")!;
    expect(user.store).toMatchObject({ dir: STORE, from: "cli-default" });
    const out = formatDoctor(report);
    expect(out).toContain(`${own} (the nearest store above the project folder)`);
    expect(out).toContain(`the nearest .facthouse to the project, else ${STORE}`);
  });

  it("keeps an old installed command out of version comparisons", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.52.0"), old: { command: "mcp-server-factmem" } } }),
        },
        stores: stores36,
        installed,
        cliVersion: "0.52.0",
      }),
    );
    const old = report.registrations.find((r) => r.name === "old")!;
    expect(old.pin).toBeNull();
    expect(report.findings.some((f) => /used by different versions/.test(f.text))).toBe(false);
    expect(formatDoctor(report)).toContain("an old installed command (version unknown)");
  });

  it("uses <dir>/.claude.json for any CLAUDE_CONFIG_DIR, even ~/.claude, and ~/.claude.json only for the default", async () => {
    const { claudeProfilesFor } = await import("../../src/cli/doctor.js");
    const ctx = { home: HOME, platform: "win32" as const };
    expect(claudeProfilesFor({ ...ctx, env: { CLAUDE_CONFIG_DIR: `${HOME}/.claude` } }, [])[0]!.stateFile).toBe(
      `${HOME}/.claude/.claude.json`,
    );
    expect(claudeProfilesFor({ ...ctx, env: { CLAUDE_CONFIG_DIR: "" } }, [])[0]!.stateFile).toBe(`${HOME}/.claude.json`);
    // A store copying ~/.claude reaches the default profile's state, a separate file from the set one.
    const both = claudeProfilesFor({ ...ctx, env: { CLAUDE_CONFIG_DIR: `${HOME}/.claude` } }, [{ home: "~/.claude", store: STORE }]);
    expect(both.map((p) => p.stateFile)).toEqual([`${HOME}/.claude/.claude.json`, `${HOME}/.claude.json`]);
  });

  it("reads every segment, shell payloads and full paths in a hook; names what it could not read", async () => {
    const { hookEntries } = await import("../../src/cli/doctor.js");
    const m = (line: string) =>
      hookEntries(line)
        .map((e) => matchEntry(e, HOME, {}, { hook: true }))
        .find((x) => x !== null) ?? null;
    expect(m("cd C:/dev/app && facthouse notify compaction")?.pinKind).toBe("global-install");
    expect(m('bash -c "echo hi; npx -y -p @facthouse/mcp@0.52.0 -- facthouse notify compaction"')?.pin).toBe("0.52.0");
    expect(m('cmd /c "facthouse notify compaction --data C:/x"')?.store).toMatchObject({ dir: "C:/x" });
    expect(
      m("node C:/Users/alex/AppData/Roaming/npm/node_modules/@facthouse/mcp/dist/cli/index.js notify compaction")?.pinKind,
    ).toBe("global-install");
    expect(m("node C:/src/facthouse/dist/cli/index.js notify compaction")?.pinKind).toBe("local-build");

    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.cursor/hooks.json`]: json({ version: 1, hooks: { preCompact: [{ command: "run-facthouse-thing --x" }] } }),
          [`${HOME}/Desktop/.cursor/hooks.json`]: json({ version: 1, hooks: { preCompact: [{ command: "facthouse notify compaction" }] } }),
        },
        stores: stores36,
        installed,
        cliVersion: "0.52.0",
      }),
    );
    expect(report.registrations.map((r) => `${r.client}|${r.scope}|${r.kind}`)).toEqual(["cursor|project|hook"]);
    expect(report.hooks_not_understood).toBe(1);
    const out = formatDoctor(report);
    expect(out).toContain("1 hook command that mentions Facthouse but could not be read");
    expect(out).not.toContain("run-facthouse-thing");
  });

  it("puts the profile in a user hook's label and drops the repeated hook name on its file line", async () => {
    const out = formatDoctor(
      await runDoctor(
        ctxFor({
          files: {
            [`${HOME}/.claude/settings.json`]: json({
              hooks: { PreCompact: [{ hooks: [{ type: "command", command: "facthouse notify compaction" }] }] },
            }),
          },
          stores: stores36,
          installed,
          cliVersion: "0.52.0",
        }),
      ),
    );
    expect(out).toContain(`Claude Code PreCompact hook (all projects, profile ${HOME}/.claude): follows the install (0.52.0)`);
    expect(out).toContain(`      ${HOME}/.claude/settings.json · installed command`);
  });
});
