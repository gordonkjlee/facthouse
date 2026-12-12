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
  redactUrl,
  runDoctor,
  type DoctorContext,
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

  it("knows its own version, and nothing newer than itself", () => {
    expect(formatForVersion("0.52.0", "0.52.0", 36)).toBe(36);
    expect(formatForVersion("0.53.0", "0.52.0", 36)).toBeNull();
    // Between the last recorded release and itself, after an unrecorded change: unknown.
    expect(formatForVersion("0.51.5", "0.52.0", 36)).toBeNull();
    // ... and known when nothing changed since the last recorded release.
    expect(formatForVersion("0.51.5", "0.52.0", 35)).toBe(35);
    expect(formatForVersion("not-a-version", "0.52.0", 36)).toBeNull();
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
    [{ command: "mcp-server-facthouse" }, "global install", "global-install", null],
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
    expect(matchEntry(npx("0.51.0"), HOME)!.store).toEqual({ kind: "sqlite", dir: STORE });
    expect(
      matchEntry(npx("0.51.0", { FACTHOUSE_DATA: "C:\\dev\\app\\.facthouse" }), HOME)!.store,
    ).toEqual({ kind: "sqlite", dir: "C:/dev/app/.facthouse" });
    expect(
      matchEntry(
        { command: "npx", args: ["-y", "@facthouse/mcp@0.51.0", "--data", "D:/stores/work"], env: { FACTHOUSE_DATA: "C:/x" } },
        HOME,
      )!.store,
    ).toEqual({ kind: "sqlite", dir: "D:/stores/work" });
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

  it("warns when a project or local entry replaces the all-projects entry", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({
            mcpServers: { facthouse: npx("0.51.0") },
            projects: {
              "C:\\dev\\app": { mcpServers: {} },
              "C:\\dev\\site": { mcpServers: { facthouse: npx("0.51.0") } },
            },
          }),
          "C:/dev/app/.mcp.json": json({ mcpServers: { facthouse: npx("0.51.0") } }),
        },
        dirs: ["C:/dev/app", "C:/dev/site"],
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    const shadows = report.findings.filter((f) => /replaces your all-projects entry/.test(f.text));
    expect(shadows.map((f) => f.text).sort()).toEqual([
      expect.stringContaining("In C:/dev/app, Claude Code's project entry"),
      expect.stringContaining("In C:/dev/site, Claude Code's local entry"),
    ]);
    expect(shadows.every((f) => f.severity === "warn")).toBe(true);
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
    expect(report.findings.find((f) => /old package @openmem\/mcp/.test(f.text))?.severity).toBe("problem");
  });

  it("warns when two stores copy the same client folder", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
          "C:/dev/app/.mcp.json": json({
            mcpServers: { "facthouse-app": npx("0.51.0", { FACTHOUSE_DATA: "C:/dev/app/.facthouse" }) },
          }),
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

  it("checks Desktop, VS Code, Copilot, Windsurf and plugins", async () => {
    const report = await runDoctor(
      ctxFor({
        files: {
          [`${HOME}/AppData/Roaming/Claude/claude_desktop_config.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
          [`${HOME}/AppData/Roaming/Code/User/mcp.json`]: json({ servers: { facthouse: npx("0.51.0") } }),
          [`${HOME}/.copilot/mcp-config.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
          [`${HOME}/.codeium/windsurf/mcp_config.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
          [`${HOME}/.claude/plugins/cache/market/facthouse/0.51.0/.mcp.json`]: json({ mcpServers: { facthouse: npx("0.51.0") } }),
          [`${HOME}/.cursor/plugins/local/facthouse/mcp.json`]: json({ mcpServers: { facthouse: npx("0.49.0") } }),
        },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
      }),
    );
    expect(report.registrations.map((r) => `${r.client}/${r.scope}`).sort()).toEqual([
      "claude-code/plugin",
      "claude-desktop/app",
      "copilot/user",
      "cursor/plugin",
      "vscode/user",
      "windsurf/user",
    ]);
    // The Cursor plugin pins older: a problem on the shared store.
    expect(doctorExitCode(report)).toBe(1);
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
      expect(report.findings.some((f) => f.text === `${HOME}/.cursor/mcp.json exists but is not valid JSON; it was not checked.`)).toBe(true);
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
        cliVersion: "0.51.0",
        files: { [`${HOME}/.claude.json`]: json({ mcpServers: { facthouse: npx("0.49.2") } }) },
        stores: { [STORE]: { provider: "sqlite", schema: 35 } },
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
    const probe = probeStoreOnDisk(dir);
    expect(probe).toMatchObject({ schema: 37, minWriteSchema: 36, backups: 1 });
    expect(probe.sources).toEqual([{ kind: "claude-code", home: "C:/Users/alex/.claude" }]);
    expect(probe.sizeBytes).toBeGreaterThan(0);
  });

  it("does not create a store that is not there", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "fh-doctor-"));
    expect(probeStoreOnDisk(dir).missing).toBe(true);
    const { existsSync } = await import("node:fs");
    expect(existsSync(path.join(dir, "memory.db"))).toBe(false);
  });
});
