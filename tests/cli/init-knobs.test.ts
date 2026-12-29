import { EXTRACT_CAP_EVENTS, HISTORIC_CONFIRM_LINES } from "../../src/intelligence/steps.js";
import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  CAPTURE_SOURCE_KINDS,
  DEFAULT_CONFIG,
  HTTP_WELL_KNOWN_BASE_URLS,
} from "../../src/types/config.js";
import { defaultServerConfig } from "../../src/config.js";
import { CLI_STORE_DEFAULT_HELP } from "../../src/paths.js";
import {
  INIT_KNOB_IDS,
  MORE_SETTING_IDS,
  CLI_DEFAULT_TIMEOUT_MS,
  CLI_HISTORIC_TIMEOUT_MS,
  INIT_PROMPTS,
  INIT_SYNTHETIC,
  SETTINGS_PROMPTS,
  SHIPPED_MORE_SHOWN,
  applyInitOverlay,
  moreShownFromConfig,
  silentEmbeddingProvider,
  silentSources,
  applyMoreOverlayToIntelligence,
  defaultHomeForKind,
} from "../../src/cli/init-knobs.js";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

/** Checkout on Windows may be CRLF; fence scans are written against LF. */
function readmeText(): string {
  return readFileSync(path.join(ROOT, "README.md"), "utf-8").replace(/\r\n/g, "\n");
}

describe("init knobs — one definition", () => {
  it("silent sources copy DEFAULT_CONFIG and do not share the array", () => {
    const copy = silentSources();
    expect(copy).toEqual([]);
    expect(copy).toEqual(DEFAULT_CONFIG.sources);
    Object.freeze(DEFAULT_CONFIG.sources);
    copy.push({
      kind: "claude-code",
      home: INIT_SYNTHETIC.claudeHome,
      cwd: INIT_SYNTHETIC.cwd,
    });
    expect(DEFAULT_CONFIG.sources).toEqual([]);
    expect(silentSources()).toEqual([]);
  });

  it("silent embedding is DEFAULT_CONFIG.embedding.provider (null)", () => {
    expect(silentEmbeddingProvider()).toBe(DEFAULT_CONFIG.embedding.provider);
    expect(silentEmbeddingProvider()).toBeNull();
  });

  it("README repeats INIT_PROMPTS.mcpVsCli so global vs npx is one definition", () => {
    const readme = readmeText();
    expect(readme).toContain(INIT_PROMPTS.mcpVsCli);
    const start = readme.indexOf("## Quick Start");
    const next = readme.indexOf("\n## ", start + 1);
    const quick = readme.slice(start, next === -1 ? undefined : next);
    expect(quick).not.toContain(INIT_PROMPTS.mcpVsCli);
    expect(readme).toContain(INIT_PROMPTS.shellNote);
    expect(quick).not.toContain(INIT_PROMPTS.shellNote);
    // The client runs the server; the terminal installs the CLI then runs init.
    // `npx -y @facthouse/mcp` typed in a shell starts the server and hangs.
    expect(quick).toContain("`npx -y @facthouse/mcp`");
    expect(quick).not.toMatch(/^npx -y @facthouse\/mcp$/m);
    expect(quick).toMatch(/^npm install -g @facthouse\/mcp@\d+\.\d+\.\d+$/m);
    expect(quick).toMatch(/^facthouse init$/m);
    expect(readme).toContain(INIT_PROMPTS.copyStorewide);
    expect(INIT_PROMPTS.shellNote).toMatch(/C:\/\.\.\./);
    expect(INIT_PROMPTS.shellNote).toMatch(/~\/ is expanded/);
    expect(readme).not.toMatch(/\$FACTHOUSE_DATA\b/);
    expect(readme).toContain(INIT_PROMPTS.mcpPasteNoCli);
    expect(quick).not.toContain(INIT_PROMPTS.mcpPasteNoCli);
    expect(readme).toContain(INIT_PROMPTS.quickStartNext);
    expect(quick).toContain(INIT_PROMPTS.quickStartNext);
    expect(INIT_PROMPTS.quickStartNext).toMatch(
      /run the command, or add the snippet to the client's MCP config/,
    );
    expect(INIT_PROMPTS.quickStartNext).not.toMatch(/\.mcp\.json/);
    expect(readme).toContain(INIT_PROMPTS.mcpEnvNotCli);
    expect(readme).toContain(CLI_STORE_DEFAULT_HELP);
    expect(quick).not.toContain(INIT_PROMPTS.mcpEnvNotCli);
    expect(quick).toContain(INIT_PROMPTS.mcpInstallClash);
    expect(readme).toContain(INIT_PROMPTS.mcpInstallClash);
    expect(readme).toContain(INIT_PROMPTS.storeDir);
    expect(quick).not.toContain(INIT_PROMPTS.storeDir);
  });

  it("Unix-only path or env recipes have a following PowerShell fence", () => {
    const readme = readmeText();
    const fenceRe = /```(bash|powershell)\n([\s\S]*?)```/g;
    const fences: Array<{ lang: string; body: string }> = [];
    for (const m of readme.matchAll(fenceRe)) {
      fences.push({ lang: m[1] ?? "", body: m[2] ?? "" });
    }
    const live = (body: string) =>
      body
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("#"));
    const needsPair = (line: string) =>
      line.startsWith("export ") ||
      /(?:^|\s)\/tmp\//.test(line) ||
      line.startsWith("rm -rf ");
    let paired = 0;
    for (let i = 0; i < fences.length; i++) {
      const fence = fences[i];
      if (fence.lang !== "bash") continue;
      if (!live(fence.body).some(needsPair)) continue;
      expect(fences[i + 1]?.lang).toBe("powershell");
      paired += 1;
    }
    expect(paired).toBeGreaterThan(0);
  });

  it("capture prompt is copy versus record", () => {
    expect(INIT_PROMPTS.capture).toMatch(/\[copy\]/);
    expect(INIT_PROMPTS.capture).toMatch(/\bcopy\b/);
    expect(INIT_PROMPTS.capture).toMatch(/\brecord\b/);
    expect(INIT_PROMPTS.capture).toMatch(/\bGrok\b/);
    expect(INIT_PROMPTS.capture).not.toMatch(/\bhere\b/);
    expect(INIT_PROMPTS.capture).toMatch(/\[copy\]: $/);
    expect(INIT_PROMPTS.kind).toMatch(/\[claude-code\]: $/);
    expect(INIT_PROMPTS.home("~/.claude")).toMatch(/not the project/);
    expect(INIT_PROMPTS.cwd("C:\\dev\\app")).toMatch(/project folder/);
    expect(INIT_PROMPTS.embedding).toMatch(/\[off\]: $/);
    expect(INIT_PROMPTS.more).toMatch(/\[N\]: $/);
    expect(INIT_PROMPTS.moreCliModel("haiku")).toBe("Extract model  [haiku]: ");
    expect(INIT_PROMPTS.moreCliIntegrateModel("haiku")).toBe(
      "Integrate model  [haiku]: ",
    );
    expect(INIT_PROMPTS.historicCopy).toMatch(/\[Y\]: $/);
    expect(INIT_PROMPTS.historicCopy).toMatch(/\n  N  /);
    expect(INIT_PROMPTS.historicExtract(3, "C:/dev/app/.facthouse")).toMatch(/\[all\]: $/);
    expect(INIT_PROMPTS.historicExtract(3, "C:/dev/app/.facthouse")).toMatch(/\n  N  /);
  });

  it("done-card CTA names the three MCP config files and does not replace", () => {
    expect(INIT_PROMPTS.mcpPaste).toMatch(/\.mcp\.json/);
    expect(INIT_PROMPTS.mcpPaste).toMatch(/\.cursor\/mcp\.json/);
    // Global Cursor file first; the project file is the narrower choice.
    expect(INIT_PROMPTS.mcpPaste.indexOf("~/.cursor/mcp.json")).toBeGreaterThanOrEqual(0);
    expect(INIT_PROMPTS.mcpPaste.indexOf("~/.cursor/mcp.json")).toBeLessThan(
      INIT_PROMPTS.mcpPaste.indexOf("or .cursor/mcp.json (only this project)"),
    );
    expect(INIT_PROMPTS.mcpPaste).toMatch(/only this project: \.mcp\.json/);
    expect(INIT_PROMPTS.mcpPaste).toMatch(/claude_desktop_config\.json/);
    expect(INIT_PROMPTS.mcpPaste).toMatch(/not the data directory/);
    expect(INIT_PROMPTS.mcpPaste).toMatch(/keep any other servers/);
    expect(INIT_PROMPTS.mcpPaste).not.toMatch(/facthouse-store/);
    expect(INIT_PROMPTS.mcpPaste).not.toContain(INIT_PROMPTS.mcpVsCli);
  });

  it("done card leads with one user-level registration for all projects", () => {
    const add = ['claude mcp add --scope user facthouse -- npx -y "@facthouse/mcp@1.2.3"'];
    const remove = ["claude mcp remove --scope user facthouse"];
    const card = INIT_PROMPTS.mcpUserScope([{ add, remove }]);
    expect(card).toMatch(/once for all your projects/);
    expect(card).toContain(`\n  ${add[0]}`);
    expect(card).toContain("Already added (for example after an update)? Run this first:\n  claude mcp remove --scope user facthouse");
    expect(card).toMatch(/same name replaces this one, version included/);
    expect(card).not.toMatch(/CLAUDE_CONFIG_DIR/);
    expect(card).not.toMatch(/For the Claude Code profile at/);
    // The project-file sentence sits with the project-file lines.
    expect(card).not.toMatch(/belongs to that project/);
    expect(INIT_PROMPTS.mcpPaste).toMatch(
      /only this project: \.mcp\.json[^\n]*\nUse a project file only for a store that belongs to that project\./,
    );
    const shell = INIT_PROMPTS.mcpUserScope([{ add, remove }], "C:/Users/alex/.claude-work");
    expect(shell).toContain(
      "Claude Code profile at C:/Users/alex/.claude-work (CLAUDE_CONFIG_DIR); register each profile separately.",
    );
    const prefixed = INIT_PROMPTS.mcpUserScope(
      [{ home: "C:/Users/alex/.claude-work", prefixed: true, add, remove }],
      "C:/Users/alex/.claude",
    );
    expect(prefixed).toContain(
      "Each prefixed command sets CLAUDE_CONFIG_DIR for that one command to the profile this store copies, or empties it, which Claude Code reads as the default profile; register each profile separately.",
    );
    expect(prefixed).not.toMatch(/\(CLAUDE_CONFIG_DIR\); register/);
    const two = INIT_PROMPTS.mcpUserScope([
      { home: "C:/Users/alex/.claude", add, remove },
      { home: "C:/Users/alex/.claude-work", prefixed: true, add, remove },
    ]);
    expect(two).toContain("\n  For the Claude Code profile at C:/Users/alex/.claude:\n    claude mcp add");
    expect(two).toContain("\n  For the Claude Code profile at C:/Users/alex/.claude-work:");
    expect(two).toContain("\n  Already added (for example after an update)? Run this first:\n    claude mcp remove");
  });

  it("done card for the installed server says one install updates every tool", () => {
    const add = ["claude mcp add --scope user facthouse -- mcp-server-facthouse"];
    const remove = ["claude mcp remove --scope user facthouse"];
    const card = INIT_PROMPTS.mcpUserScope([{ add, remove }], undefined, true);
    expect(card.split("\n")[0]).toBe(
      "Add this server now, once for all your projects. It runs your installed Facthouse: npm install -g @facthouse/mcp@<version> and a restart update every tool. Copy and extract may still run.",
    );
    expect(card).toContain("Already added with a pinned version? Run this first:");
    expect(card).not.toMatch(/for example after an update/);
    // Same number of lines as the pinned card: replaced, not added.
    expect(card.split("\n").length).toBe(INIT_PROMPTS.mcpUserScope([{ add, remove }]).split("\n").length);
    const fallback = INIT_PROMPTS.mcpPasteInstalledFallback("@facthouse/mcp@1.2.3");
    expect(fallback).toBe(
      'If a desktop app cannot find mcp-server-facthouse, use "command": "npx", "args": ["-y", "@facthouse/mcp@1.2.3"] instead (that pins a version).',
    );
  });

  it("kind prompt names every shipped kind and no later adapter", () => {
    for (const kind of CAPTURE_SOURCE_KINDS) {
      expect(INIT_PROMPTS.kind).toContain(kind);
    }
    expect(CAPTURE_SOURCE_KINDS).toContain("grok");
    expect(INIT_PROMPTS.kind).not.toMatch(/codex/i);
    // Grok Build copies now; the record line must not still claim it.
    const [copyLine, recordLine] = INIT_PROMPTS.capture.split("\n").slice(1, 3);
    expect(copyLine).toMatch(/Grok Build/);
    expect(recordLine).not.toMatch(/Grok/);
    const unknown = INIT_PROMPTS.unknownKind();
    for (const kind of CAPTURE_SOURCE_KINDS) {
      expect(unknown).toContain(`"${kind}"`);
    }
  });

  it("INIT_PROMPTS has exactly the owned keys", () => {
    expect(Object.keys(INIT_PROMPTS).sort()).toEqual(
      [
        "capture",
        "captureDeclined",
        "historicCopy",
        "historicExtract",
        "historicExtractConfirm",
        "daysTooMany",
        "extractPaused",
        "embedFailed",
        "semanticBackfill",
        "copyStorewide",
        "configMalformed",
        "copiedLines",
        "copyingNow",
        "cwd",
        "cwdSkip",
        "cwdSkipped",
        "copyRecipe",
        "copyNext",
        "integrated",
        "dataDir",
        "embedding",

        "extractSkippedHeuristic",
        "extractTimedOut",
        "extractingNow",
        "progressCopyHint",
        "progressRecordingChoice",
        "progressEstimating",
        "progressLeft",
        "progressMilestone",
        "progressModels",
        "progressPerStep",
        "progressStep",
        "progressStepWait",
        "progressStillWaiting",
        "progressStillWorking",
        "progressStillWorkingCount",
        "progressStopHint",
        "took",
        "waitTips",
        "existingConfig",
        "forceHelp",
        "gitBashCwdHint",
        "home",
        "homeMissing",
        "intro",
        "kind",
        "compactionHookLead",
        "mcpEnvNotCli",
        "mcpInstallClash",
        "mcpPaste",
        "mcpPasteInstalledFallback",
        "mcpPasteNoCli",
        "mcpRestart",
        "mcpUserScope",
        "mcpVsCli",
        "quickStartNext",
        "mixCopyRecord",
        "notAPath",
        "shellNote",
        "storeDir",
        "more",
        "webExisting",
        "webListening",
        "webSaved",
        "webYesRefuse",
        "moreCliModel",
        "moreCliIntegrateModel",
        "moreCliTimeout",
        "moreCliTimeoutInvalid",
        "moreHttpBaseUrl",
        "moreHttpExtract",
        "moreHttpModel",
        "moreHttpOnFail",
        "moreHttpOnFailInvalid",
        "moreExtractRead",
        "moreExtractReadInvalid",
        "moreExtractReadUnknown",
        "modelCheckLoad",
        "modelCheckNoHost",
        "modelCheckPsUnread",
        "modelCheckCpuOnly",
        "modelCheckLoadFailed",
        "modelCheckLoadedElsewhere",
        "modelCheckLoading",
        "modelCheckUnread",
        "modelCheckWindowOnly",
        "modelCheckWindowUnreported",
        "modelCheckNotInstalled",
        "modelCheckRecommend",
        "modelCheckSpilled",
        "modelCheckThinking",
        "modelCheckUnknown",
        "modelCheckVision",
        "modelCheckWindowOk",
        "modelCheckWindowSmall",
        "projectGroupMissing",
        "projectsChosen",
        "projectsConversations",
        "projectsHidden",
        "projectsIntro",
        "projectsLast",
        "projectsLogFolders",
        "projectsMore",
        "projectsPick",
        "projectsPickInvalid",
        "projectsReading",
        "projectsThisFolder",
        "projectsOnlyAutomated",
        "projectsThisFolderAutomated",
        "projectsThisFolderNoLogs",
        "unknownKind",
        "wholeHomeAsk",
        "wholeHomeChosen",
        "wholeHomeFound",
        "wholeHomeInvalid",
        "wholeHomeMore",
        "wholeHomeOneStore",
        "wholeHomeSkip",
      ].sort(),
    );
    expect(Object.keys(SETTINGS_PROMPTS).sort()).toEqual(
      [
        "eacces",
        "intro",
        "malformed",
        "missing",
        "needTty",
        "noChanges",
        "notObject",
        "sourceAlready",
        "sourceCovered",
        "sourceKeptHandSet",
        "sourceLine",
        "sourceLineInvalid",
        "sourceNothingAdded",
        "sourceRemoved",
        "sourcesAsk",
        "sourcesAskEmpty",
        "sourcesAskInvalid",
        "sourcesCombined",
        "sourcesHeader",
        "sourcesNone",
        "sourcesNowOff",
        "sourcesReplaced",
        "wrote",
      ].sort(),
    );
    expect(SHIPPED_MORE_SHOWN.httpExtractOnFail).toBe("cli");
    expect(moreShownFromConfig(defaultServerConfig(), {}).httpExtractOnFail).toBe(
      "none",
    );
    expect(INIT_KNOB_IDS).toEqual(["dataDir", "sources", "more"]);
    expect(defaultHomeForKind("claude-code")).toBe("~/.claude");
    expect(
      defaultHomeForKind("claude-code", {
        CLAUDE_CONFIG_DIR: "C:/Users/alex/.claude-work",
      }),
    ).toBe("C:/Users/alex/.claude-work");
    expect(defaultHomeForKind("cursor")).toBe("~/.cursor");
    expect(defaultHomeForKind("grok")).toBe("~/.grok");
    expect(defaultHomeForKind("grok", { GROK_HOME: "C:/Users/alex/.grok-work" })).toBe(
      "C:/Users/alex/.grok-work",
    );
    // Each client's own variable only: Claude's dir is not Grok's home.
    expect(defaultHomeForKind("grok", { CLAUDE_CONFIG_DIR: "C:/Users/alex/.claude-work" })).toBe(
      "~/.grok",
    );
    expect(MORE_SETTING_IDS).toEqual([
      "cliModel",
      "cliIntegrateModel",
      "cliTimeoutMs",
      "httpExtract",
      "httpBaseUrl",
      "httpModel",
      "extractRead",
      "httpExtractOnFail",
    ]);
    expect(INIT_PROMPTS.intro).toContain(INIT_PROMPTS.storeDir);
    expect(INIT_PROMPTS.notAPath).toMatch(/leave it blank/);
    expect(INIT_PROMPTS.notAPath).not.toMatch(/\bEnter\b/);
    expect(INIT_PROMPTS.storeDir).toMatch(/same path/i);
    expect(INIT_PROMPTS.storeDir).toMatch(/second directory/i);
    expect(INIT_PROMPTS.storeDir).not.toMatch(/\bmemory\b/i);
    expect(INIT_PROMPTS.intro).not.toMatch(/two brains/i);
    expect(INIT_PROMPTS.intro).not.toMatch(/work and personal/i);
    expect(CLI_HISTORIC_TIMEOUT_MS).toBeGreaterThan(CLI_DEFAULT_TIMEOUT_MS);
    expect(INIT_PROMPTS.extractTimedOut(180)).toMatch(/180s/);
    expect(INIT_PROMPTS.extractTimedOut(180)).not.toMatch(/[Cc]ontinuing/);
    expect(INIT_PROMPTS.moreCliTimeout("45000")).toMatch(/Idle silence/);
    expect(INIT_PROMPTS.extractingNow(3)).not.toMatch(/several minutes/);
    expect(INIT_PROMPTS.homeMissing("~/.claude")).toBe(
      "Note: ~/.claude does not exist yet. Copy writes nothing until the client creates that folder. A later copy picks the logs up.",
    );
    expect(INIT_PROMPTS.homeMissing("~/.grok")).toBe(
      "Note: ~/.grok does not exist yet. Copy writes nothing until the client creates that folder. A later copy picks the logs up.",
    );
    expect(INIT_PROMPTS.homeMissing("~/.claude")).not.toMatch(/\bfail\b/i);
    expect(INIT_PROMPTS.projectGroupMissing("~/.claude", "C:\\dev\\app", "C--dev-app")).toContain(
      "C--dev-app",
    );
  });

  it("CLI and MCP entry use defaultDataDir / resolveUserPath, not path.join(homedir()", () => {
    const cli = readFileSync(path.join(ROOT, "src/cli/run.ts"), "utf-8");
    const server = readFileSync(path.join(ROOT, "src/server.ts"), "utf-8");
    expect(cli).toMatch(/timeoutMs:\s*CLI_HISTORIC_TIMEOUT_MS/);
    expect(cli).toMatch(/cliStoreDir/);
    expect(cli).toMatch(/resolveUserPath/);
    expect(cli).not.toMatch(/path\.join\(homedir\(/);
    expect(server).toMatch(/dataDirFromEnvOrDefault/);
    expect(server).toMatch(/resolveUserPath/);
    expect(server).not.toMatch(/path\.join\(homedir\(/);
  });

  it("applyInitOverlay sets only embedding.provider", () => {
    const next = applyInitOverlay(defaultServerConfig(), {
      embeddingProvider: "ollama",
    });
    expect(next.embedding.provider).toBe("ollama");
    expect(next.embedding.api_key_env).toBe(
      defaultServerConfig().embedding.api_key_env,
    );
    expect(next.embedding.batch_size).toBe(
      defaultServerConfig().embedding.batch_size,
    );
    expect(next.storage.provider).toBe("sqlite");
    expect(next.intelligence.provider).toBe(
      defaultServerConfig().intelligence.provider,
    );
  });

  it("applyInitOverlay writes model and timeout only when set", () => {
    const next = applyInitOverlay(defaultServerConfig(), {
      cliModel: "sonnet",
      cliTimeoutMs: 180_000,
    });
    expect(next.intelligence.cli?.model).toBe("sonnet");
    expect(next.intelligence.cli?.timeout_ms).toBe(180_000);
    expect(next.intelligence.cli?.integrate_model).toBe("sonnet");
    expect(next.intelligence.provider).toBe("cli");
    const split = applyInitOverlay(defaultServerConfig(), {
      cliModel: "haiku",
      cliIntegrateModel: "sonnet",
    });
    expect(split.intelligence.cli?.model).toBe("haiku");
    expect(split.intelligence.cli?.integrate_model).toBe("sonnet");
    const same = applyInitOverlay(defaultServerConfig(), {
      cliModel: "sonnet",
      cliIntegrateModel: "sonnet",
    });
    expect(same.intelligence.cli?.model).toBe("sonnet");
    expect(same.intelligence.cli?.integrate_model).toBe("sonnet");
    // Equal to extract and to the shipped extract default: still written, so
    // it does not fall back to CLI_DEFAULT_INTEGRATE_MODEL on load.
    const bothHaiku = applyInitOverlay(defaultServerConfig(), {
      cliModel: "haiku",
      cliIntegrateModel: "haiku",
    });
    expect(bothHaiku.intelligence.cli?.model).toBe("haiku");
    expect(bothHaiku.intelligence.cli?.integrate_model).toBe("haiku");
    const withHttp = applyInitOverlay(defaultServerConfig(), {
      httpExtract: true,
      httpBaseUrl: "http://localhost:1234/v1",
      httpModel: "qwen2.5vl:7b",
      httpExtractOnFail: "none",
    });
    expect(withHttp.intelligence.http?.base_url).toBe("http://localhost:1234/v1");
    expect(withHttp.intelligence.http?.model).toBe("qwen2.5vl:7b");
    expect(withHttp.intelligence.stages?.extract).toEqual({
      provider: "http",
      on_fail: "none",
    });
    const recommended = applyInitOverlay(defaultServerConfig(), {});
    expect(recommended.intelligence.cli?.model).toBe("haiku");
    expect(recommended.intelligence.cli?.integrate_model).toBe("sonnet");
    expect(recommended.intelligence.cli?.timeout_ms).toBeUndefined();
  });

  it("applyInitOverlay ignores extra keys on a plain object", () => {
    const sneaky = {
      embeddingProvider: "voyage" as const,
      storage: { provider: "postgres" },
      intelligence: { provider: "heuristic" },
      ann: true,
      interlocutor: { role_weights: { user: 2 } },
      disk_budget: "2GB",
    };
    const next = applyInitOverlay(defaultServerConfig(), sneaky);
    expect(next.embedding.provider).toBe("voyage");
    expect(next.storage.provider).toBe("sqlite");
    expect(next.embedding.ann).toBeNull();
    expect(next.intelligence.provider).toBe(
      defaultServerConfig().intelligence.provider,
    );
    expect(next.interlocutor).toBeUndefined();
    expect(next.retention.disk_budget).toBeUndefined();
    expect(defaultServerConfig().interlocutor).toBeUndefined();
  });

  it("README two-memories JSON uses INIT_SYNTHETIC paths", () => {
    const readme = readmeText();
    const jsonEscape = (p: string) => p.replaceAll("\\", "\\\\");
    expect(readme).toContain(jsonEscape(INIT_SYNTHETIC.personalDir));
    expect(readme).toContain(jsonEscape(INIT_SYNTHETIC.workDir));
    expect(readme).toMatch(
      /non-default data directory prints a distinct MCP server name/i,
    );
    expect(readme).toContain(INIT_PROMPTS.mixCopyRecord);
  });

  it("scripted README init uses --yes, except a lone walk-through fence", () => {
    const readme = readmeText();
    const initCall = /\b(?:om|facthouse) init\b([^`\n]*)/g;
    const fenceRe = /```(?:bash|powershell)\n([\s\S]*?)```/g;
    const fences: Array<{ start: number; end: number; body: string }> = [];
    for (const fence of readme.matchAll(fenceRe)) {
      const body = fence[1] ?? "";
      const start = fence.index ?? 0;
      fences.push({ start, end: start + fence[0].length, body });
    }

    const liveLines = (body: string) =>
      body
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("#"));

    const walkThroughFence = (body: string) => {
      const commands = liveLines(body);
      if (
        commands.length === 1 &&
        /^(?:om|facthouse) init\s*$/.test(commands[0] ?? "")
      ) {
        return true;
      }
      if (
        commands.length === 1 &&
        /^npx -y -p "?@facthouse\/mcp@\d+\.\d+\.\d+"? -- facthouse init\s*$/.test(
          commands[0] ?? "",
        )
      ) {
        return true;
      }
      return (
        commands.length === 2 &&
        /^npm install -g @facthouse\/mcp@\d+\.\d+\.\d+$/.test(commands[0] ?? "") &&
        /^(?:om|facthouse) init\s*$/.test(commands[1] ?? "")
      );
    };

    let recipeB = 0;
    for (const fence of fences) {
      if (walkThroughFence(fence.body)) recipeB += 1;
    }
    expect(recipeB).toBeGreaterThanOrEqual(1);

    const silentInstall = fences.find((f) =>
      liveLines(f.body).some((l) =>
        /^npm install -g @facthouse\/mcp@\d+\.\d+\.\d+$/.test(l),
      ) && liveLines(f.body).some((l) => /init --yes\s*$/.test(l)),
    );
    expect(silentInstall).toBeDefined();
    expect(liveLines(silentInstall?.body ?? "")).toEqual([
      expect.stringMatching(/^npm install -g @facthouse\/mcp@\d+\.\d+\.\d+$/),
      "facthouse init --yes",
    ]);

    const wizardInstall = fences.find((f) => walkThroughFence(f.body) &&
      liveLines(f.body).some((l) =>
        /^npm install -g @facthouse\/mcp@\d+\.\d+\.\d+$/.test(l),
      ),
    );
    expect(wizardInstall).toBeDefined();
    expect(liveLines(wizardInstall?.body ?? "")).toEqual([
      expect.stringMatching(/^npm install -g @facthouse\/mcp@\d+\.\d+\.\d+$/),
      "facthouse init",
    ]);
    // No fence tells a human to run the server binary as a shell step.
    for (const fence of fences) {
      expect(liveLines(fence.body)).not.toContain("npx -y @facthouse/mcp");
    }

    const quickStartAt = readme.indexOf("## Quick Start");
    const quickStartEnd = readme.indexOf("\n## ", quickStartAt + 1);

    for (const m of readme.matchAll(initCall)) {
      const at = m.index ?? 0;
      const lineStart = readme.lastIndexOf("\n", at) + 1;
      const line = readme.slice(lineStart, readme.indexOf("\n", at));
      if (/^#{1,6}\s/.test(line.trim())) continue;
      const fence = fences.find((f) => at >= f.start && at < f.end);
      if (fence && walkThroughFence(fence.body)) continue;
      const rest = m[1] ?? "";
      // Prose / lede: `facthouse init` and `facthouse init --web` are the
      // human walk-through (TTY or the same questions as a browser form).
      if (!fence && (rest.trim() === "" || /^\s*--web\b/.test(rest))) continue;
      expect(rest).toMatch(/(?:--yes|-y)\b/);
      expect(rest).not.toMatch(/^-y\b/);
    }

    for (const m of readme.matchAll(/npx[^\n]*facthouse init([^\n`]*)/g)) {
      expect(m[1]).toMatch(/--yes\b/);
    }
  });

  it("Quick Start does not shout copy steps, hooks, embeddings, or a second store", () => {
    const readme = readmeText();
    const start = readme.indexOf("## Quick Start");
    const next = readme.indexOf("\n## ", start + 1);
    expect(start).toBeGreaterThanOrEqual(0);
    const quick = readme.slice(start, next === -1 ? undefined : next);
    expect(quick).not.toMatch(/log-event/);
    expect(quick).not.toMatch(/facthouse record/);
    expect(quick).not.toMatch(/"hooks"/);
    expect(quick).not.toMatch(/embedding\.provider/);
    expect(quick).not.toMatch(/intelligence\.http/);
    expect(quick).not.toMatch(/11434/);
    expect(quick).not.toMatch(/ollama pull/);
    expect(quick).not.toMatch(/facthouse settings/);
    expect(quick).not.toMatch(/facthouse pull/);
    expect(quick).toMatch(/facthouse init --web/);
    expect(quick).toMatch(/same setup as a browser form/);
    expect(quick).not.toMatch(/skip the wizard/);
    expect(quick).not.toMatch(/"mcpServers"/);
    expect(quick).not.toMatch(/\bStop\b/);
    expect(quick).not.toMatch(/openmemory-personal/);
    expect(quick).not.toMatch(/facthouse-personal/);
    for (const fence of quick.matchAll(/```(?:bash|powershell|text|json)\n([\s\S]*?)```/g)) {
      expect(fence[1]).not.toMatch(/\bpull\b/);
      expect(fence[1]).not.toMatch(/"mcpServers"/);
    }
    const advancedAt = readme.indexOf("## Advanced");
    const advancedEnd = readme.indexOf("\n## ", advancedAt + 1);
    const advanced = readme.slice(
      advancedAt,
      advancedEnd === -1 ? undefined : advancedEnd,
    );
    expect(advanced).toMatch(/### MCP-only record mode/);
    expect(advanced).toMatch(/skip the wizard \(record only/);
    expect(advanced).toMatch(/"mcpServers"/);
  });

  it("README states the extract cap with the one constant, in every sentence that names it", () => {
    const readme = readmeText();
    const cap = String(EXTRACT_CAP_EVENTS);
    // Each sentence that teaches the cap must carry the same number the
    // engine enforces; a change to EXTRACT_CAP_EVENTS must fail here.
    expect(readme).toContain(`when extract runs, it takes the oldest ${cap} lines`);
    expect(readme).toContain(`Extract is capped at ${cap} lines per run`);
    expect(readme).toContain(`A first backfill of more than ${cap} lines`);
    expect(readme).toContain(
      `a selection of ${HISTORIC_CONFIRM_LINES} or more asks you to type the choice again`,
    );
    expect(readme).toContain(INIT_PROMPTS.mixCopyRecord);
  });

  it("init's copy recipe and the extract prompt name the cap once", () => {
    expect(INIT_PROMPTS.historicExtract(3, "C:/dev/app/.facthouse")).not.toContain(String(EXTRACT_CAP_EVENTS));
    expect(INIT_PROMPTS.historicExtract(3, "C:/dev/app/.facthouse")).toMatch(/skipped/);
    // The window is recorded before the run: older lines are kept, not read; never "gone for good".
    expect(INIT_PROMPTS.historicExtract(3, "C:/dev/app/.facthouse")).toMatch(
      /7d {5}last 7 days; older lines are skipped \(kept in the store, not read\)/,
    );
    expect(INIT_PROMPTS.historicExtract(3, "C:/dev/app/.facthouse")).not.toMatch(/as this run reaches them/);
    expect(INIT_PROMPTS.historicExtract(3, "C:/dev/app/.facthouse")).not.toMatch(/not extracted later/);
    expect(INIT_PROMPTS.historicExtract(3, "C:/dev/app/.facthouse")).not.toMatch(/\bdone\b/);
    expect(INIT_PROMPTS.historicExtract(1, "C:/dev/app/.facthouse")).toMatch(/line\(s\)/);
    expect(INIT_PROMPTS.historicExtract(3, "C:/dev/app/.facthouse", { hasCursor: true })).toMatch(
      /last file activity/,
    );
    expect(INIT_PROMPTS.historicExtract(3, "C:/dev/app/.facthouse")).not.toMatch(/file activity/);
    expect(INIT_PROMPTS.historicExtractConfirm("all", HISTORIC_CONFIRM_LINES, 800_000)).toMatch(
      /Type all again/,
    );
    expect(INIT_PROMPTS.historicExtractConfirm("all", HISTORIC_CONFIRM_LINES, 800_000)).not.toMatch(
      /\[all\]:/,
    );
    expect(INIT_PROMPTS.copyNext("C:/dev/app/.facthouse")).toContain(String(EXTRACT_CAP_EVENTS));
    expect(INIT_PROMPTS.copyNext("C:/dev/app/.facthouse")).toMatch(
      /^Run facthouse consolidate --data C:\/dev\/app\/\.facthouse /,
    );
    // The count only: what remains is the after-run owner's line, never a second "--all".
    expect(INIT_PROMPTS.integrated(3)).toBe("Integrated 3 fact(s).");
  });

  it("does not recommend a Stop hook as the copy path", () => {
    const readme = readmeText();
    expect(readme).not.toMatch(/"Stop"\s*:/);
    expect(readme).not.toMatch(/Stop tails new lines/);
    expect(readme).not.toMatch(/Stop-hook pull/);
  });

  it("later-editor copy names facthouse settings, not TTY init as the later path", () => {
    const readme = readmeText();
    expect(readme).toMatch(/#### `facthouse settings`/);
    expect(readme).toMatch(/later, `facthouse settings`/i);
    const start = readme.indexOf("## Quick Start");
    const next = readme.indexOf("\n## ", start + 1);
    const quick = readme.slice(start, next === -1 ? undefined : next);
    expect(quick).not.toMatch(/facthouse settings/);
  });

  it("does not tell anyone to ollama pull", () => {
    expect(readmeText()).not.toMatch(/ollama pull/);
  });

  it("names well-known OpenAI-compat roots only after Quick Start", () => {
    const readme = readmeText();
    const start = readme.indexOf("## Quick Start");
    const next = readme.indexOf("\n## ", start + 1);
    const quick = readme.slice(start, next === -1 ? undefined : next);
    expect(HTTP_WELL_KNOWN_BASE_URLS.length).toBeGreaterThan(1);
    for (const row of HTTP_WELL_KNOWN_BASE_URLS) {
      expect(readme).toContain(row.base_url);
      expect(quick).not.toContain(row.base_url);
    }
  });

  it("How it works is two speeds without paper names", () => {
    const readme = readmeText();
    const start = readme.indexOf("## How it works");
    const next = readme.indexOf("\n## ", start + 1);
    const body = readme.slice(start, next === -1 ? undefined : next);
    expect(body).toMatch(/two speeds/i);
    expect(body).not.toMatch(/hippocampus/i);
    expect(body).not.toMatch(/McClelland/);
    expect(body).not.toMatch(/decisions\.md/);
    expect(body).not.toMatch(/ADR-/);
  });
});

describe("legacy intelligence.cli.graduate_model on a settings write", () => {
  it("migrates the key on an Enter-through walk, so the notice stops repeating", () => {
    const { intel, written } = applyMoreOverlayToIntelligence(
      { provider: "cli", cli: { model: "haiku", graduate_model: "sonnet" } },
      {},
      "patch",
    );
    const cli = intel?.cli as Record<string, unknown>;
    expect(cli.integrate_model).toBe("sonnet");
    expect(cli).not.toHaveProperty("graduate_model");
    expect(written).toContain("intelligence.cli.integrate_model");
  });

  it("keeps the new key when both are present", () => {
    const { intel } = applyMoreOverlayToIntelligence(
      { provider: "cli", cli: { graduate_model: "old", integrate_model: "new" } },
      {},
      "patch",
    );
    const cli = intel?.cli as Record<string, unknown>;
    expect(cli.integrate_model).toBe("new");
    expect(cli).not.toHaveProperty("graduate_model");
  });
});

describe("a model-host URL typed with a user name and password", () => {
  const save = (url: string): Record<string, unknown> => {
    const { intel } = applyMoreOverlayToIntelligence(
      {},
      { httpExtract: true, httpBaseUrl: url, httpModel: "qwen2.5:7b" },
      "patch",
    );
    return intel?.http as Record<string, unknown>;
  };

  it("is written to config.json without the credentials the URL parser reads, and nothing else changes", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(save("http://admin:pw@gpu-box:11434/v1").base_url).toBe("http://gpu-box:11434/v1");
      // Not credentials to the parser, or none at all: saved as typed.
      expect(save("http://admin:2024/hunter2@gpu-box:11434/v1").base_url).toBe(
        "http://admin:2024/hunter2@gpu-box:11434/v1",
      );
      expect(save("https://gw.example.com/@org/v1").base_url).toBe("https://gw.example.com/@org/v1");
    } finally {
      spy.mockRestore();
    }
  });
});
