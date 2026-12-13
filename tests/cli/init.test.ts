import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";


const {
  claudeMcpAddCommand,
  claudeMcpAddLines,
  claudeMcpRemoveCommand,
  claudeMcpRemoveLines,
  claudeProfilesFor,
  shellQuote,
  initDataDir,
  mcpConfigSnippet,
  mcpServerName,
  mcpSnippetDataDir,
  mcpSnippetEnvPath,
  precompactHookJson,
  providerStatusLines,
  sourcesStatusLines,
  appendCaptureRecipe,
  embeddingStatusLines,
} = await import("../../src/cli/init.js");
const { CONFIG_FILENAME, loadConfig, defaultServerConfig } = await import("../../src/config.js");
const { defaultDataDir } = await import("../../src/paths.js");
const { INIT_PROMPTS } = await import("../../src/cli/init-knobs.js");
const { cliDataArg } = await import("../../src/identity.js");

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "om-init-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("initDataDir", () => {
  it("creates the data dir, database with schema, and default config", async () => {
    const dataDir = path.join(root, "fresh");
    const result = await initDataDir({ dataDir });

    expect(result.createdDataDir).toBe(true);
    expect(result.wroteConfig).toBe(true);
    expect(result.configPreserved).toBe(false);
    expect(existsSync(result.dbPath)).toBe(true);
    expect(existsSync(result.configPath)).toBe(true);
    expect(result.dialect).toBe("sqlite");
    // Schema actually applied, not just an empty file.
    expect(result.schemaVersion).toBeGreaterThan(0);
  });

  it("writes a config.json that round-trips to the shipped defaults", async () => {
    const dataDir = path.join(root, "cfg");
    await initDataDir({ dataDir });

    const written = JSON.parse(
      readFileSync(path.join(dataDir, CONFIG_FILENAME), "utf-8"),
    );
    expect(written).toEqual(defaultServerConfig());
    // Loading it back yields the same effective config as the defaults.
    expect(loadConfig(dataDir)).toEqual(defaultServerConfig());
  });

  it("surfaces the tunable knobs users otherwise can't discover", async () => {
    const dataDir = path.join(root, "knobs");
    await initDataDir({ dataDir });
    const written = JSON.parse(
      readFileSync(path.join(dataDir, CONFIG_FILENAME), "utf-8"),
    );
    expect(written.intelligence.provider).toBe("cli");
    // Deliberately absent. It used to be written as "heuristic" and read by
    // nothing — the terminal fallback is not configurable, because it is the
    // only provider that cannot itself fail. A knob that does nothing is worse
    // than no knob, so this asserts it stays gone.
    expect(written.intelligence).not.toHaveProperty("fallback");
    // Ranking priors are a store opinion. Init must not write an empty object
    // that looks like a shipped default.
    expect(written).not.toHaveProperty("interlocutor");
    expect(written.retention).not.toHaveProperty("disk_budget");
    expect(written.intelligence).not.toHaveProperty("token_budget");
    expect(written.consolidation.triggers).toBeInstanceOf(Array);
    expect(written.extraction).toHaveProperty("enabled");
    expect(written.retention).toHaveProperty("prune_keep_per_session");
    // Pull is off until the user names a source. The empty list must be
    // written so the knob is discoverable rather than invisible.
    expect(written.sources).toEqual([]);
    expect(written.storage.provider).toBe("sqlite");
    expect(written.embedding.ann).toBeNull();
    expect(written.embedding.ann_max_bytes).toBe(
      defaultServerConfig().embedding.ann_max_bytes,
    );
  });

  it("refuses postgres before creating memory.db when the URL is missing", async () => {
    const { postgresMissingUrlMessage } = await import("../../src/config.js");
    const dataDir = path.join(root, "pg");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      path.join(dataDir, CONFIG_FILENAME),
      JSON.stringify({ storage: { provider: "postgres" } }),
    );
    await expect(initDataDir({ dataDir, env: {} })).rejects.toThrow(
      postgresMissingUrlMessage(),
    );
    expect(existsSync(path.join(dataDir, "memory.db"))).toBe(false);
  });

  it("refuses a malformed existing config rather than preserving garbage", async () => {
    const dataDir = path.join(root, "bad-json");
    mkdirSync(dataDir, { recursive: true });
    const configPath = path.join(dataDir, CONFIG_FILENAME);
    const garbage = `{ "storage": { "provider": "sqlite"' }\n`;
    writeFileSync(configPath, garbage, "utf-8");
    await expect(initDataDir({ dataDir })).rejects.toThrow(INIT_PROMPTS.configMalformed);
    expect(readFileSync(configPath, "utf-8")).toBe(garbage);
  });

  it("--force replaces a malformed config", async () => {
    const dataDir = path.join(root, "bad-json-force");
    mkdirSync(dataDir, { recursive: true });
    const configPath = path.join(dataDir, CONFIG_FILENAME);
    writeFileSync(configPath, "{ not json", "utf-8");
    const forced = await initDataDir({ dataDir, force: true });
    expect(forced.wroteConfig).toBe(true);
    expect(JSON.parse(readFileSync(configPath, "utf-8"))).toEqual(defaultServerConfig());
  });

  it("is idempotent — a second run preserves an edited config", async () => {
    const dataDir = path.join(root, "again");
    await initDataDir({ dataDir });

    // Simulate the user tuning their config.
    const configPath = path.join(dataDir, CONFIG_FILENAME);
    const edited = { ...defaultServerConfig(), consolidation: { triggers: ["manual"], threshold: 99, auto_link_events: 1 } };
    writeFileSync(configPath, JSON.stringify(edited, null, 2), "utf-8");

    const second = await initDataDir({ dataDir });
    expect(second.createdDataDir).toBe(false);
    expect(second.wroteConfig).toBe(false);
    expect(second.configPreserved).toBe(true);

    // The user's edit survived.
    const after = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(after.consolidation.threshold).toBe(99);
  });

  it("writes an overlay when creating config.json", async () => {
    const dataDir = path.join(root, "overlay");
    await initDataDir({
      dataDir,
      overlay: { embeddingProvider: "ollama" },
    });
    const written = JSON.parse(
      readFileSync(path.join(dataDir, CONFIG_FILENAME), "utf-8"),
    );
    expect(written.embedding.provider).toBe("ollama");
    expect(written.embedding.api_key_env).toBe(
      defaultServerConfig().embedding.api_key_env,
    );
    expect(written.storage.provider).toBe("sqlite");
  });

  it("writes cli model overlay without swapping provider", async () => {
    const dataDir = path.join(root, "overlay-cli");
    await initDataDir({
      dataDir,
      overlay: { cliModel: "sonnet", cliTimeoutMs: 180000 },
    });
    const written = JSON.parse(
      readFileSync(path.join(dataDir, CONFIG_FILENAME), "utf-8"),
    );
    expect(written.intelligence.provider).toBe("cli");
    expect(written.intelligence.cli.model).toBe("sonnet");
    expect(written.intelligence.cli.timeout_ms).toBe(180000);
  });

  it("ignores overlay when preserving an existing config", async () => {
    const dataDir = path.join(root, "preserve-overlay");
    await initDataDir({ dataDir });
    await initDataDir({
      dataDir,
      overlay: { embeddingProvider: "voyage" },
    });
    const written = JSON.parse(
      readFileSync(path.join(dataDir, CONFIG_FILENAME), "utf-8"),
    );
    expect(written.embedding.provider).toBeNull();
  });

  it("--force resets an existing config back to defaults", async () => {
    const dataDir = path.join(root, "forced");
    await initDataDir({ dataDir });
    const configPath = path.join(dataDir, CONFIG_FILENAME);
    writeFileSync(configPath, JSON.stringify({ intelligence: { provider: "heuristic" } }), "utf-8");

    const forced = await initDataDir({ dataDir, force: true });
    expect(forced.wroteConfig).toBe(true);
    expect(forced.configPreserved).toBe(false);
    expect(JSON.parse(readFileSync(configPath, "utf-8"))).toEqual(defaultServerConfig());
  });

  it("re-running preserves existing data (does not recreate the database)", async () => {
    const dataDir = path.join(root, "data");
    await initDataDir({ dataDir });

    const m: any = await import("../../src/db/index.js");
    const dbPath = path.join(dataDir, "memory.db");

    const db = m.openDatabase(dbPath);
    await m.createSession(db, { source_tool: "test", project: null });
    await m.closeDatabase(db);

    const second = await initDataDir({ dataDir });
    expect(second.createdDataDir).toBe(false);

    const db2 = m.openDatabase(dbPath);
    const count = (await db2.prepare("SELECT COUNT(*) AS n FROM sessions").get()) as { n: number };
    await m.closeDatabase(db2);
    expect(count.n).toBe(1);
  });

  it("creates nested data directories that don't exist yet", async () => {
    const dataDir = path.join(root, "deeply", "nested", "dir");
    const result = await initDataDir({ dataDir });
    expect(result.createdDataDir).toBe(true);
    expect(existsSync(result.dbPath)).toBe(true);
  });
});

describe("mcpConfigSnippet", () => {
  it("emits valid JSON with no env entry for the default location", () => {
    const parsed = JSON.parse(mcpConfigSnippet("@facthouse/mcp@1.2.3"));
    const entry = parsed.mcpServers.facthouse;
    expect(entry.command).toBe("npx");
    expect(entry.args).toEqual(["-y", "@facthouse/mcp@1.2.3"]);
    expect(entry.env).toBeUndefined();
  });

  it("escapes a Windows data dir so the snippet stays valid JSON", () => {
    // Raw interpolation of this path would emit unescaped backslashes and
    // produce a snippet that fails to parse when pasted into a client config.
    const winPath = "C:\\Users\\someone\\AppData\\Local\\facthouse";
    const snippet = mcpConfigSnippet("@facthouse/mcp@1.2.3", winPath);

    const parsed = JSON.parse(snippet); // would throw on unescaped backslashes
    expect(parsed.mcpServers.facthouse.env.FACTHOUSE_DATA).toBe(
      "C:/Users/someone/AppData/Local/facthouse",
    );
  });

  describe("claude mcp add (user level, printed only)", () => {
    const spec = "@facthouse/mcp@1.2.3";

    it("registers the home store at user scope with a quoted package", () => {
      expect(claudeMcpAddCommand(spec, undefined, "facthouse", "posix")).toBe(
        'claude mcp add --scope user facthouse -- npx -y "@facthouse/mcp@1.2.3"',
      );
    });

    it("names another store with --env after the name (it takes several values), forward slashes", () => {
      expect(
        claudeMcpAddCommand(spec, "C:\\Users\\alex\\.facthouse-work", "facthouse-work", "powershell"),
      ).toBe(
        'claude mcp add --scope user facthouse-work --env FACTHOUSE_DATA=C:/Users/alex/.facthouse-work -- cmd /c npx -y "@facthouse/mcp@1.2.3"',
      );
    });

    it("Git Bash gets cmd //c so /c is not rewritten into a path", () => {
      const line = claudeMcpAddCommand(spec, undefined, "facthouse", "gitbash");
      expect(line).toContain(" -- cmd //c npx -y ");
      expect(line).not.toContain(" cmd /c ");
    });

    it("leaves allowlisted text bare and quotes everything else per shell", () => {
      expect(shellQuote("FACTHOUSE_DATA=C:/Users/alex/.facthouse-work", "posix")).toBe(
        "FACTHOUSE_DATA=C:/Users/alex/.facthouse-work",
      );
      const cases: Array<[string, string, string]> = [
        ["/home/alex/my store", "'/home/alex/my store'", "'/home/alex/my store'"],
        ["/home/alex/{a,b}", "'/home/alex/{a,b}'", "'/home/alex/{a,b}'"],
        ["/home/alex/hi!", "'/home/alex/hi!'", "'/home/alex/hi!'"],
        ["/home/alex/*", "'/home/alex/*'", "'/home/alex/*'"],
        ["/home/alex/al's $HOME", "'/home/alex/al'\\''s $HOME'", "'/home/alex/al''s $HOME'"],
      ];
      for (const [raw, bash, ps] of cases) {
        expect(shellQuote(raw, "posix")).toBe(bash);
        expect(shellQuote(raw, "gitbash")).toBe(bash);
        expect(shellQuote(raw, "powershell")).toBe(ps);
      }
    });

    it("quotes the --env pair with the shell's own rules", () => {
      expect(claudeMcpAddCommand(spec, "/home/alex/al's store", "facthouse-x", "posix")).toContain(
        "--env 'FACTHOUSE_DATA=/home/alex/al'\\''s store' --",
      );
      expect(claudeMcpAddCommand(spec, "C:/Users/al's store", "facthouse-x", "powershell")).toContain(
        "--env 'FACTHOUSE_DATA=C:/Users/al''s store' --",
      );
    });

    it("sets CLAUDE_CONFIG_DIR for that command only, per shell, and the remove line matches", () => {
      const profile = { dir: "C:\\Users\\alex\\.claude-work" };
      expect(claudeMcpAddCommand(spec, undefined, "facthouse", "gitbash", profile)).toBe(
        `CLAUDE_CONFIG_DIR='C:/Users/alex/.claude-work' claude mcp add --scope user facthouse -- cmd //c npx -y "@facthouse/mcp@1.2.3"`,
      );
      // PowerShell has no per-command assignment: save, set, run, restore.
      expect(claudeMcpAddCommand(spec, undefined, "facthouse", "powershell", profile)).toBe(
        `$facthouseCfg=$env:CLAUDE_CONFIG_DIR; $env:CLAUDE_CONFIG_DIR='C:/Users/alex/.claude-work'; claude mcp add --scope user facthouse -- cmd /c npx -y "@facthouse/mcp@1.2.3"; $env:CLAUDE_CONFIG_DIR=$facthouseCfg`,
      );
      expect(claudeMcpRemoveCommand("facthouse", "posix")).toBe(
        "claude mcp remove --scope user facthouse",
      );
      expect(claudeMcpRemoveCommand("facthouse", "posix", { dir: "/home/alex/.claude-work" })).toBe(
        "CLAUDE_CONFIG_DIR='/home/alex/.claude-work' claude mcp remove --scope user facthouse",
      );
      expect(claudeMcpRemoveCommand("facthouse", "powershell", profile)).toBe(
        "$facthouseCfg=$env:CLAUDE_CONFIG_DIR; $env:CLAUDE_CONFIG_DIR='C:/Users/alex/.claude-work'; claude mcp remove --scope user facthouse; $env:CLAUDE_CONFIG_DIR=$facthouseCfg",
      );
    });

    it("reaches the default profile by emptying CLAUDE_CONFIG_DIR for that command, never by setting it to ~/.claude", () => {
      expect(claudeMcpAddCommand(spec, undefined, "facthouse", "gitbash", "default")).toBe(
        `CLAUDE_CONFIG_DIR= claude mcp add --scope user facthouse -- cmd //c npx -y "@facthouse/mcp@1.2.3"`,
      );
      expect(claudeMcpRemoveCommand("facthouse", "posix", "default")).toBe(
        "CLAUDE_CONFIG_DIR= claude mcp remove --scope user facthouse",
      );
      expect(claudeMcpRemoveCommand("facthouse", "powershell", "default")).toBe(
        "$facthouseCfg=$env:CLAUDE_CONFIG_DIR; $env:CLAUDE_CONFIG_DIR=$null; claude mcp remove --scope user facthouse; $env:CLAUDE_CONFIG_DIR=$facthouseCfg",
      );
      for (const sh of ["posix", "gitbash", "powershell"] as const) {
        expect(claudeMcpAddCommand(spec, undefined, "facthouse", sh, "default")).not.toMatch(/\.claude/);
      }
    });

    it("prints one line off Windows; on Windows a label line then the indented command", () => {
      expect(claudeMcpAddLines(spec, undefined, "facthouse", "linux")).toEqual([
        'claude mcp add --scope user facthouse -- npx -y "@facthouse/mcp@1.2.3"',
      ]);
      const win = claudeMcpAddLines(spec, undefined, "facthouse", "win32");
      expect(win).toEqual([
        "Git Bash:",
        '  claude mcp add --scope user facthouse -- cmd //c npx -y "@facthouse/mcp@1.2.3"',
        "PowerShell:",
        '  claude mcp add --scope user facthouse -- cmd /c npx -y "@facthouse/mcp@1.2.3"',
      ]);
      // Same text in both shells: one unlabelled line.
      expect(claudeMcpRemoveLines("facthouse", "win32")).toEqual([
        "claude mcp remove --scope user facthouse",
      ]);
      expect(
        claudeMcpRemoveLines("facthouse", "win32", { dir: "C:/Users/alex/.claude-work" }),
      ).toHaveLength(4);
    });

    it("names a profile only when the store copies a Claude home other than the shell's", () => {
      const home = path.resolve("/home/alex");
      const def = path.join(home, ".claude");
      const work = path.join(home, ".claude-work");
      // No claude-code source: the shell's own profile, no prefix.
      expect(claudeProfilesFor([], {}, home)).toEqual([{}]);
      expect(claudeProfilesFor([{ kind: "cursor", home: "~/.cursor" }], {}, home)).toEqual([{}]);
      // The default home, shell unset: no prefix.
      expect(claudeProfilesFor([{ kind: "claude-code", home: "~/.claude" }], {}, home)).toEqual([
        { home: def },
      ]);
      // Another home, shell unset: prefix it.
      expect(claudeProfilesFor([{ kind: "claude-code", home: work }], {}, home)).toEqual([
        { home: work, prefix: { dir: work } },
      ]);
      // Shell already names that profile: no prefix.
      expect(
        claudeProfilesFor([{ kind: "claude-code", home: work }], { CLAUDE_CONFIG_DIR: work }, home),
      ).toEqual([{ home: work }]);
      // Default home while the shell names another profile: unset the variable.
      expect(
        claudeProfilesFor([{ kind: "claude-code", home: "~/.claude" }], { CLAUDE_CONFIG_DIR: work }, home),
      ).toEqual([{ home: def, prefix: "default" }]);
      // Two entries in one home collapse; two homes give two blocks.
      expect(
        claudeProfilesFor(
          [
            { kind: "claude-code", home: work },
            { kind: "claude-code", home: work },
            { kind: "claude-code", home: "~/.claude" },
          ],
          {},
          home,
        ),
      ).toEqual([{ home: work, prefix: { dir: work } }, { home: def }]);
    });
  });

  it("leaves a POSIX path with a backslash in the name unchanged", () => {
    expect(mcpSnippetEnvPath('/tmp/we"ird/pa\\th')).toBe('/tmp/we"ird/pa\\th');
  });

  it("turns a Windows UNC path into forward slashes", () => {
    expect(mcpSnippetEnvPath("\\\\server\\share\\store")).toBe("//server/share/store");
  });

  it("survives quotes in the path without breaking the JSON", () => {
    const nasty = '/tmp/we"ird/pa\\th';
    const parsed = JSON.parse(mcpConfigSnippet("@facthouse/mcp", nasty));
    expect(parsed.mcpServers.facthouse.env.FACTHOUSE_DATA).toBe(nasty);
  });

  it("indents every line for console output", () => {
    const snippet = mcpConfigSnippet("@facthouse/mcp", undefined, 4);
    for (const line of snippet.split("\n")) {
      expect(line.startsWith("    ")).toBe(true);
    }
  });

  it("uses a distinct server name so two brains can share one mcp.json", () => {
    const personal = JSON.parse(
      mcpConfigSnippet("@facthouse/mcp", "/tmp/facthouse-personal", 0, "facthouse-personal"),
    );
    const work = JSON.parse(
      mcpConfigSnippet("@facthouse/mcp", "/tmp/facthouse-work", 0, "facthouse-work"),
    );
    expect(Object.keys(personal.mcpServers)).toEqual(["facthouse-personal"]);
    expect(Object.keys(work.mcpServers)).toEqual(["facthouse-work"]);
    expect(personal.mcpServers["facthouse-personal"].env.FACTHOUSE_DATA).toBe(
      "/tmp/facthouse-personal",
    );
    expect(work.mcpServers["facthouse-work"].env.FACTHOUSE_DATA).toBe(
      "/tmp/facthouse-work",
    );
  });
});

describe("precompactHookJson", () => {
  it("always passes --data and stays valid JSON with a Windows path", () => {
    const winPath = "C:\\Users\\alex\\.facthouse";
    const parsed = JSON.parse(
      precompactHookJson("@facthouse/mcp@1.2.3", winPath),
    );
    const command = parsed.hooks.PreCompact[0].hooks[0].command as string;
    expect(command).toContain("notify compaction");
    expect(command).toContain("--data");
    expect(command).toContain(cliDataArg(winPath));
    expect(command).not.toMatch(/C:\\Users/);
    expect(command).toMatch(
      /npx -y -p "@facthouse\/mcp@1\.2\.3" -- facthouse /,
    );
  });

  it("quotes a data dir that contains spaces", () => {
    const spaced = "C:\\Users\\alex\\My Dir\\.facthouse";
    const parsed = JSON.parse(
      precompactHookJson("@facthouse/mcp@1.2.3", spaced),
    );
    const command = parsed.hooks.PreCompact[0].hooks[0].command as string;
    expect(command).toContain(cliDataArg(spaced));
    expect(cliDataArg(spaced).startsWith('"')).toBe(true);
  });
});

describe("mcpServerName / mcpSnippetDataDir", () => {
  it("omits env and uses facthouse for the default directory", () => {
    expect(mcpServerName(defaultDataDir())).toBe("facthouse");
    expect(mcpSnippetDataDir(defaultDataDir())).toBeUndefined();
  });

  it("derives names for two-brain folders and sets env", () => {
    const personal = path.join(root, ".facthouse-personal");
    const work = path.join(root, ".facthouse-work");
    expect(mcpServerName(personal)).toBe("facthouse-personal");
    expect(mcpSnippetDataDir(personal)).toBe(personal);
    expect(mcpServerName(work)).toBe("facthouse-work");
    expect(mcpSnippetDataDir(work)).toBe(work);
  });

  it("prefixes a custom basename", () => {
    const dir = path.join(root, "my-memory");
    expect(mcpServerName(dir)).toBe("facthouse-my-memory");
    expect(mcpSnippetDataDir(dir)).toBe(dir);
  });

  it("does not key a non-default facthouse folder as the default store", () => {
    const dir = path.join(tmpdir(), "facthouse");
    expect(mcpServerName(dir)).toBe("facthouse-store");
    expect(mcpSnippetDataDir(dir)).toBe(dir);
  });

  it("keeps FACTHOUSE_DATA on a project .facthouse (MCP does not walk)", () => {
    const dir = path.join(root, ".facthouse");
    expect(mcpSnippetDataDir(dir)).toBe(dir);
    expect(mcpServerName(dir)).toBe("facthouse-store");
  });

  it("strips a leading dot so ~/.facthouse-work is facthouse-work", () => {
    expect(mcpServerName("/tmp/.facthouse-work")).toBe("facthouse-work");
  });
});

describe("providerStatusLines", () => {
  // The failure being guarded: `cli` is the default provider, and when the CLI
  // it shells out to is absent every stage silently degrades to the heuristic
  // — which extracts no entities and does no routing. The server boots, the
  // tools answer, and the store fills with flat facts. init is where the user
  // finds out which of the two they actually got.
  const found = () => ({ command: ["claude"], available: true });
  const missing = () => ({ command: ["claude"], available: false });
  const configPath = path.resolve("/tmp/facthouse-walk/config.json");

  it("warns, and names the consequence, when the CLI is missing", () => {
    const text = providerStatusLines("cli", configPath, missing).join("\n");

    expect(text).toMatch(/WARNING/);
    // Naming the consequence is the point. "not found" alone tells a user
    // nothing about why they should care.
    expect(text).toMatch(/no entities/i);
    expect(text).toMatch(/no domain routing/i);
    // And both ways out.
    expect(text).toMatch(/CLAUDE_CLI_PATH/);
    expect(text).toMatch(/FACTHOUSE_PROVIDER=heuristic/);
    expect(text).toContain(configPath);
    expect(text).not.toMatch(/in config\.json/);
  });

  it("confirms rather than warns when the CLI answers", () => {
    const text = providerStatusLines("cli", configPath, found).join("\n");

    expect(text).not.toMatch(/WARNING/);
    expect(text).toMatch(/claude CLI/);
  });

  it("does not probe at all when another provider is configured", () => {
    // A user who chose heuristic deliberately has nothing to be warned about,
    // and paying for a subprocess to tell them so would be worse than useless.
    let probed = false;
    const spy = () => {
      probed = true;
      return { command: ["claude"], available: false };
    };

    const text = providerStatusLines("heuristic", configPath, spy).join("\n");

    expect(probed).toBe(false);
    expect(text).not.toMatch(/WARNING/);
    expect(text).toMatch(/heuristic/);
    expect(text).toContain(configPath);
  });
});

describe("sourcesStatusLines", () => {
  it("tells a fresh store capture_fact is how facts get in, then how to turn copy on", () => {
    const text = sourcesStatusLines([], "C:/dev/app/.facthouse").join("\n");
    expect(text).toMatch(/capture_fact is how facts get in/);
    expect(text).toMatch(/copy is off/i);
    expect(text).toContain(INIT_PROMPTS.copyRecipe);
    expect(text).not.toMatch(/facthouse consolidate/);
    expect(text).not.toMatch(/more than 50/);
  });

  it("names an already-configured source", () => {
    const text = sourcesStatusLines([
      { kind: "claude-code", home: "~/.claude", cwd: "C:\\dev\\app" },
    ], "C:/dev/app/.facthouse").join("\n");
    expect(text).toMatch(/1 source/);
    expect(text).toContain(INIT_PROMPTS.copyNext("C:/dev/app/.facthouse"));
    expect(text).toContain("facthouse consolidate --data C:/dev/app/.facthouse");
    expect(text).not.toMatch(/pull/);
    expect(text).toContain(INIT_PROMPTS.copyStorewide);
    expect(text).not.toMatch(/copy is off/i);
  });

  it("does not swallow an unknown kind", () => {
    const text = sourcesStatusLines([{ kind: "codex", home: "~/.codex" }], "C:/dev/app/.facthouse").join("\n");
    expect(text).toMatch(/invalid/i);
    expect(text).toMatch(/codex/);
  });
});

describe("appendCaptureRecipe", () => {
  it("uses declined copy instead of the empty-sources tutorial", () => {
    const lines = appendCaptureRecipe([], { captureAskedAndEmpty: true, dataDir: "C:/dev/app/.facthouse" });
    expect(lines.join("\n")).toMatch(/record/i);
    expect(lines.join("\n")).not.toMatch(/Add a claude-code/);
  });

  it("does not throw or mix-warn on invalid sources", () => {
    const lines = appendCaptureRecipe([{ kind: "codex", home: "~/.codex" }], { dataDir: "C:/dev/app/.facthouse" });
    expect(lines.join("\n")).toMatch(/invalid/i);
    expect(lines.join("\n")).not.toMatch(/record hooks/i);
  });

  it("adds the mix warning when a source is present", () => {
    const lines = appendCaptureRecipe([
      { kind: "claude-code", home: "~/.claude", cwd: "C:\\dev\\app" },
    ], { dataDir: "C:/dev/app/.facthouse" });
    expect(lines.join("\n")).toMatch(/record hooks/i);
  });
});

describe("embeddingStatusLines", () => {
  const configPath = path.resolve("/tmp/facthouse-walk/config.json");

  it("does not probe when search is off", async () => {
    let called = false;
    const lines = await embeddingStatusLines(
      { provider: null } as never,
      configPath,
      {},
      async () => {
        called = true;
        return { ok: false, host: "http://localhost:11434", models: [] };
      },
    );
    expect(called).toBe(false);
    expect(lines.join("\n")).toMatch(/Semantic search: off/);
    expect(lines.join("\n")).toContain(configPath);
    expect(lines.join("\n")).not.toMatch(/in config\.json/);
  });

  it("warns when ollama is down and does not claim search is on", async () => {
    const lines = await embeddingStatusLines(
      { provider: "ollama", model: null, dimensions: null, api_key_env: "VOYAGE_API_KEY", batch_size: 128, min_similarity_ratio: 0.85, min_similarity: null, host: "http://127.0.0.1:11435" },
      configPath,
      {},
      async (host) => ({ ok: false, host: host ?? "http://127.0.0.1:11435", models: [] }),
    );
    expect(lines.join("\n")).toMatch(/WARNING/);
    expect(lines.join("\n")).toContain("http://127.0.0.1:11435");
    expect(lines.join("\n")).not.toMatch(/Semantic search: on/);
    expect(lines.join("\n")).toContain(configPath);
  });

  it("strips a trailing slash before probing ollama", async () => {
    let probed: string | undefined;
    await embeddingStatusLines(
      { provider: "ollama", model: null, dimensions: null, api_key_env: "VOYAGE_API_KEY", batch_size: 128, min_similarity_ratio: 0.85, min_similarity: null, host: "http://127.0.0.1:11435/" },
      configPath,
      {},
      async (host) => {
        probed = host;
        return { ok: false, host: host ?? "", models: [] };
      },
    );
    expect(probed).toBe("http://127.0.0.1:11435");
  });

  it("warns when ollama is up but the model is missing", async () => {
    const lines = await embeddingStatusLines(
      { provider: "ollama", model: null, dimensions: null, api_key_env: "VOYAGE_API_KEY", batch_size: 128, min_similarity_ratio: 0.85, min_similarity: null, host: "http://127.0.0.1:11435" },
      configPath,
      {},
      async (host) => ({ ok: true, host: host ?? "http://127.0.0.1:11435", models: [] }),
    );
    expect(lines.join("\n")).toMatch(/WARNING/);
    expect(lines.join("\n")).toMatch(/nomic-embed-text/);
    expect(lines.join("\n")).not.toMatch(/Semantic search: on/);
    expect(lines.join("\n")).toContain(configPath);
  });

  it("reports on when ollama answers with the model", async () => {
    let probed: string | undefined;
    const lines = await embeddingStatusLines(
      { provider: "ollama", model: null, dimensions: null, api_key_env: "VOYAGE_API_KEY", batch_size: 128, min_similarity_ratio: 0.85, min_similarity: null },
      configPath,
      {},
      async (host) => {
        probed = host;
        return { ok: true, host: host ?? "", models: ["nomic-embed-text:latest"] };
      },
    );
    expect(probed).toBe("http://localhost:11434");
    expect(lines.join("\n")).toMatch(/Semantic search: on/);
    expect(lines.join("\n")).toMatch(/ollama/);
  });

  it("warns when voyage has no API key and does not probe", async () => {
    let called = false;
    const lines = await embeddingStatusLines(
      { provider: "voyage", model: null, dimensions: null, api_key_env: "VOYAGE_API_KEY", batch_size: 128, min_similarity_ratio: 0.85, min_similarity: null },
      configPath,
      {},
      async () => {
        called = true;
        return { ok: false, host: "", models: [] };
      },
    );
    expect(called).toBe(false);
    expect(lines.join("\n")).toMatch(/WARNING/);
    expect(lines.join("\n")).toMatch(/VOYAGE_API_KEY/);
    expect(lines.join("\n")).toContain(configPath);
  });
});

describe("installed launch (follows the global install)", () => {
  const spec = "@facthouse/mcp@1.2.3";

  it("snippet runs the installed server with no version", () => {
    const json = JSON.parse(mcpConfigSnippet(spec, "C:\\Users\\alex\\work", 0, "facthouse-work", "installed"));
    expect(json.mcpServers["facthouse-work"]).toEqual({
      command: "mcp-server-facthouse",
      args: [],
      env: { FACTHOUSE_DATA: "C:/Users/alex/work" },
    });
    const home = JSON.parse(mcpConfigSnippet(spec, undefined, 0, "facthouse", "installed"));
    expect(home.mcpServers.facthouse).toEqual({ command: "mcp-server-facthouse", args: [] });
    expect(mcpConfigSnippet(spec, undefined, 0, "facthouse", "installed")).not.toContain("1.2.3");
  });

  it("claude mcp add runs the installed server, the same line on every shell", () => {
    for (const shell of ["posix", "gitbash", "powershell"] as const) {
      expect(claudeMcpAddCommand(spec, undefined, "facthouse", shell, undefined, "installed")).toBe(
        "claude mcp add --scope user facthouse -- mcp-server-facthouse",
      );
    }
    expect(claudeMcpAddLines(spec, undefined, "facthouse", "win32", undefined, "installed")).toEqual([
      "claude mcp add --scope user facthouse -- mcp-server-facthouse",
    ]);
  });

  it("keeps the store, quoting and profile rules", () => {
    expect(
      claudeMcpAddCommand(spec, "C:/Users/alex/my store", "facthouse-my-store", "powershell", "default", "installed"),
    ).toBe(
      "$facthouseCfg=$env:CLAUDE_CONFIG_DIR; $env:CLAUDE_CONFIG_DIR=$null; claude mcp add --scope user facthouse-my-store --env 'FACTHOUSE_DATA=C:/Users/alex/my store' -- mcp-server-facthouse; $env:CLAUDE_CONFIG_DIR=$facthouseCfg",
    );
    expect(
      claudeMcpAddCommand(spec, undefined, "facthouse", "gitbash", { dir: "C:/Users/alex/.claude-work" }, "installed"),
    ).toBe(
      "CLAUDE_CONFIG_DIR='C:/Users/alex/.claude-work' claude mcp add --scope user facthouse -- mcp-server-facthouse",
    );
  });

  it("the PreCompact hook runs the installed facthouse with --data", () => {
    const hook = JSON.parse(precompactHookJson(spec, "C:\\Users\\alex\\.facthouse", 0, "installed"));
    expect(hook.hooks.PreCompact[0].hooks[0].command).toBe(
      "facthouse notify compaction --data C:/Users/alex/.facthouse",
    );
    const pinned = JSON.parse(precompactHookJson(spec, "C:\\Users\\alex\\.facthouse", 0));
    expect(pinned.hooks.PreCompact[0].hooks[0].command).toBe(
      'npx -y -p "@facthouse/mcp@1.2.3" -- facthouse notify compaction --data C:/Users/alex/.facthouse',
    );
  });
});
