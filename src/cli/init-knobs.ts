/**
 * The only knobs `facthouse init` is allowed to ask about.
 *
 * Silent values are expressions of DEFAULT_CONFIG / defaultDataDir(), not
 * copied literals. Prompt copy lives here so the wizard and tests cannot grow
 * a second vocabulary. Extra knobs go on MORE_SETTING_IDS, not a fourth
 * question inlined in init.ts.
 */

import { requestUrl } from "../redact-url.js";
import { stepWaitLine } from "../intelligence/steps-busy.js";
import {
  DEFAULT_CONFIG,
  captureSourceKindsList,
  CLI_DEFAULT_MODEL,
  CLI_DEFAULT_INTEGRATE_MODEL,
  CLI_DEFAULT_TIMEOUT_MS,
  CLI_HISTORIC_TIMEOUT_MS,
  HTTP_DEFAULT_BASE_URL,
  HTTP_EXTRACT_MIN_WINDOW,
  HTTP_WELL_KNOWN_BASE_URLS,
  RECOMMENDED_LOCAL_MODEL,
  RECOMMENDED_LOCAL_MODEL_SIZE,
  RECOMMENDED_LOCAL_WINDOW,
  type IntelligenceConfig,
  type IntelligenceStageName,
  type StageOnFail,
} from "../types/config.js";
import type {
  CaptureSource,
  CaptureSourceKind,
  EmbeddingProviderType,
  ServerConfig,
} from "../types/config.js";
import {
  CLI_NAME,
  NPM_PACKAGE,
  PRODUCT_NAME,
  SERVER_BIN,
  cliDataArg,
  pathFreeCli,
  storeCommand,
} from "../identity.js";
import { EXTRACT_CAP_EVENTS, INTEGRATE_BATCH_FACTS } from "../intelligence/steps.js";
import {
  DEFAULT_READ_SCOPE,
  READ_SCOPES,
  isReadScope,
  readScopeOf,
  type ReadScope,
} from "../intelligence/read-scope.js";

/** The wizard asks this; it does not import the engine's modules. */
export { isReadScope } from "../intelligence/read-scope.js";
import { QUARANTINE_AFTER_RUNS } from "../db/extract-quarantine.js";
import { formatDiskBudget } from "../db/disk-budget.js";
import { formatEta } from "./eta.js";
import { formatDuration } from "./progress-screen.js";
import { count } from "./plural.js";
import { parseDays } from "./history-days.js";
import { defaultServerConfig, mergeConfig } from "../config.js";
import { httpBaseUrlOf, httpIsOptedIn, httpModelOf } from "../intelligence/http.js";
import {
  DEFAULT_HTTP_STAGES,
  resolveStageOnFail,
  resolveStageProviderType,
} from "../intelligence/stage-router.js";

/** Topics init is allowed to ask about on the recommended path. */
export const INIT_KNOB_IDS = ["dataDir", "sources", "more"] as const;
export type InitKnobId = (typeof INIT_KNOB_IDS)[number];

/**
 * Extra knobs asked only after More settings? Y.
 * To add one: field on MoreOverlay, id in MORE_SETTING_IDS (the array must
 * list every key), prompt copy, a case in the wizard walk, and a write in
 * applyMoreOverlayToIntelligence. Do not inline a new question in init.ts.
 */
export interface MoreOverlay {
  cliModel?: string;
  /** CLI model for the integrate step. Omit to use cliModel. */
  cliIntegrateModel?: string;
  cliTimeoutMs?: number;
  /** Y on local OpenAI-compat extract. */
  httpExtract?: boolean;
  httpBaseUrl?: string;
  httpModel?: string;
  /** What extract reads of tool lines (`extraction.read`). */
  extractRead?: ReadScope;
  httpExtractOnFail?: StageOnFail;
}

export const MORE_SETTING_IDS = [
  "cliModel",
  "cliIntegrateModel",
  "cliTimeoutMs",
  "httpExtract",
  "httpBaseUrl",
  "httpModel",
  "extractRead",
  "httpExtractOnFail",
] as const satisfies readonly (keyof MoreOverlay)[];
export type MoreSettingId = (typeof MORE_SETTING_IDS)[number];

/** TTY init More Y still skips these; init --web must too. */
export function walksOnInitMore(id: MoreSettingId): boolean {
  return id !== "cliTimeoutMs" && id !== "httpExtractOnFail";
}

type _EveryMoreKeyListed = Exclude<keyof MoreOverlay, MoreSettingId> extends never
  ? true
  : never;
const _everyMoreKeyListed: _EveryMoreKeyListed = true;
void _everyMoreKeyListed;

/**
 * Overlay init is allowed to write. Not Partial<ServerConfig> — that type is
 * shallow and would accept storage.provider / embedding.ann / a full provider swap.
 */
export interface InitOverlay extends MoreOverlay {
  sources?: CaptureSource[];
  embeddingProvider?: EmbeddingProviderType | null;
}

export type OverlayWriteMode = "defaults" | "patch";

/** JSON paths actually written, for settingsWrote and tests. */
export type OverlayWrittenPath =
  | "intelligence.cli.model"
  | "intelligence.cli.integrate_model"
  | "intelligence.cli.timeout_ms"
  | "intelligence.http.base_url"
  | "intelligence.http.model"
  | "intelligence.stages.extract.provider"
  | "intelligence.stages.extract.on_fail"
  | "intelligence.stages.summarise.provider"
  | "intelligence.stages.reconcile.provider"
  | "intelligence.stages.supersede.provider"
  | "extraction.read"
  | "sources";

export interface MoreShown {
  cliModel: string;
  cliIntegrateModel: string;
  cliTimeoutMs: number;
  httpExtract: boolean;
  httpBaseUrl: string;
  httpModel: string;
  extractRead: ReadScope;
  /**
   * `extraction.read` as written, only when it is not a read scope (it reads
   * as the default). Any explicit choice rewrites it, the shown default too.
   */
  extractReadUnknown?: string;
  httpExtractOnFail: StageOnFail;
}

/** Init More walk only. Enable-default on_fail is cli, not resolved CLI none. */
export const SHIPPED_MORE_SHOWN: MoreShown = {
  cliModel: CLI_DEFAULT_MODEL,
  cliIntegrateModel: CLI_DEFAULT_INTEGRATE_MODEL,
  cliTimeoutMs: CLI_DEFAULT_TIMEOUT_MS,
  httpExtract: false,
  httpBaseUrl: HTTP_DEFAULT_BASE_URL,
  httpModel: "",
  extractRead: DEFAULT_READ_SCOPE,
  httpExtractOnFail: "cli",
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function ensureObj(
  parent: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const existing = asRecord(parent[key]);
  if (existing) return existing;
  const created: Record<string, unknown> = {};
  parent[key] = created;
  return created;
}

function materialiseDefaultStages(
  extractProvider: "http" | "cli",
): Record<string, unknown> {
  const stages: Record<string, unknown> = {};
  for (const [name, provider] of Object.entries(DEFAULT_HTTP_STAGES) as Array<
    [IntelligenceStageName, "http" | "cli"]
  >) {
    stages[name] = { provider: name === "extract" ? extractProvider : provider };
  }
  return stages;
}

const STAGE_PROVIDER_PATH: Record<
  IntelligenceStageName,
  OverlayWrittenPath
> = {
  extract: "intelligence.stages.extract.provider",
  summarise: "intelligence.stages.summarise.provider",
  reconcile: "intelligence.stages.reconcile.provider",
  supersede: "intelligence.stages.supersede.provider",
};

function writeMaterialisedStages(
  working: Record<string, unknown>,
  extractProvider: "http" | "cli",
  written: OverlayWrittenPath[],
): Record<string, unknown> {
  const stages = materialiseDefaultStages(extractProvider);
  working.stages = stages;
  for (const name of Object.keys(DEFAULT_HTTP_STAGES) as IntelligenceStageName[]) {
    written.push(STAGE_PROVIDER_PATH[name]);
  }
  return asRecord(stages)!;
}

function writeHttpField(
  working: Record<string, unknown>,
  overlay: MoreOverlay,
  written: OverlayWrittenPath[],
): Record<string, unknown> {
  const http = ensureObj(working, "http");
  if (overlay.httpBaseUrl !== undefined) {
    http.base_url = requestUrl(overlay.httpBaseUrl);
    written.push("intelligence.http.base_url");
  }
  if (overlay.httpModel !== undefined) {
    http.model = overlay.httpModel;
    written.push("intelligence.http.model");
  }
  return http;
}

function persistUrlIfNotOptedIn(
  working: Record<string, unknown>,
  overlay: MoreOverlay,
  written: OverlayWrittenPath[],
): void {
  if (httpIsOptedIn(working as { http?: { model?: string; base_url?: string }; provider?: string })) {
    return;
  }
  const http = ensureObj(working, "http");
  http.base_url = requestUrl(overlay.httpBaseUrl ?? HTTP_DEFAULT_BASE_URL);
  written.push("intelligence.http.base_url");
}

function setExtractProvider(
  working: Record<string, unknown>,
  provider: "http" | "cli",
  written: OverlayWrittenPath[],
): Record<string, unknown> {
  const stages = ensureObj(working, "stages");
  const extract = ensureObj(stages, "extract");
  if (extract.provider !== provider) {
    extract.provider = provider;
    written.push("intelligence.stages.extract.provider");
  } else if (!written.includes("intelligence.stages.extract.provider")) {
    written.push("intelligence.stages.extract.provider");
  }
  return extract;
}

function applyHttpEnable(
  working: Record<string, unknown>,
  overlay: MoreOverlay,
  mode: OverlayWriteMode,
  original: Record<string, unknown> | undefined,
  written: OverlayWrittenPath[],
): void {
  const extract = setExtractProvider(working, "http", written);
  writeHttpField(working, overlay, written);
  persistUrlIfNotOptedIn(working, overlay, written);
  const existingOnFail = asRecord(asRecord(original?.stages)?.extract)?.on_fail;
  if (overlay.httpExtractOnFail !== undefined) {
    extract.on_fail = overlay.httpExtractOnFail;
    written.push("intelligence.stages.extract.on_fail");
  } else if (
    mode === "defaults" ||
    (mode === "patch" && existingOnFail === undefined)
  ) {
    extract.on_fail = "cli";
    written.push("intelligence.stages.extract.on_fail");
  }
}

/**
 * The only More write path. Init uses mode "defaults"; settings uses "patch".
 * Predicates use mergeConfig + resolveStage*(..., {}), never process.env.
 */
export function applyMoreOverlayToIntelligence(
  intel: Record<string, unknown> | undefined,
  overlay: MoreOverlay,
  mode: OverlayWriteMode,
): { intel: Record<string, unknown> | undefined; written: OverlayWrittenPath[] } {
  const written: OverlayWrittenPath[] = [];
  const working: Record<string, unknown> = intel ? structuredClone(intel) : {};
  const merged = mergeConfig(
    defaultServerConfig().intelligence,
    working,
  ) as IntelligenceConfig;
  const alreadyExtractHttp =
    resolveStageProviderType(merged, "extract", {}) === "http";
  const omittedMap = Object.keys(asRecord(intel?.stages) ?? {}).length === 0;

  // The pre-vocabulary key is read for compatibility but never kept: any
  // write through this path migrates it, even an Enter-through settings walk.
  const legacyCli = asRecord(working.cli);
  if (legacyCli && legacyCli.graduate_model !== undefined) {
    if (legacyCli.integrate_model === undefined) {
      legacyCli.integrate_model = legacyCli.graduate_model;
    }
    delete legacyCli.graduate_model;
    written.push("intelligence.cli.integrate_model");
  }

  if (
    overlay.cliModel !== undefined ||
    overlay.cliIntegrateModel !== undefined ||
    overlay.cliTimeoutMs !== undefined
  ) {
    const cli = ensureObj(working, "cli");
    if (overlay.cliModel !== undefined) {
      cli.model = overlay.cliModel;
      written.push("intelligence.cli.model");
    }
    // A named integrate model is always written, even when it equals the
    // extract model: a missing key loads CLI_DEFAULT_INTEGRATE_MODEL, not the
    // extract model. Omit-if-unchanged is the caller's job (the overlay).
    if (overlay.cliIntegrateModel !== undefined) {
      cli.integrate_model = overlay.cliIntegrateModel;
      written.push("intelligence.cli.integrate_model");
    }
    if (overlay.cliTimeoutMs !== undefined) {
      cli.timeout_ms = overlay.cliTimeoutMs;
      written.push("intelligence.cli.timeout_ms");
    }
  }

  if (mode === "defaults") {
    if (overlay.httpExtract) {
      applyHttpEnable(working, overlay, mode, intel, written);
    }
  } else if (overlay.httpExtract === true) {
    if (!alreadyExtractHttp) {
      applyHttpEnable(working, overlay, mode, intel, written);
    } else {
      const setUrl = overlay.httpBaseUrl !== undefined;
      const setModel = overlay.httpModel !== undefined;
      const setOnFail = overlay.httpExtractOnFail !== undefined;
      if (setUrl || setModel || setOnFail) {
        writeHttpField(working, overlay, written);
        if (setOnFail) {
          if (omittedMap) {
            const stages = writeMaterialisedStages(working, "http", written);
            const extract = ensureObj(stages, "extract");
            extract.on_fail = overlay.httpExtractOnFail;
            written.push("intelligence.stages.extract.on_fail");
          } else {
            const extract = ensureObj(ensureObj(working, "stages"), "extract");
            if (extract.provider !== "http") {
              extract.provider = "http";
              written.push("intelligence.stages.extract.provider");
            }
            extract.on_fail = overlay.httpExtractOnFail;
            written.push("intelligence.stages.extract.on_fail");
          }
        }
      }
    }
  } else if (overlay.httpExtract === false && alreadyExtractHttp) {
    const listedExtractHttp =
      asRecord(asRecord(intel?.stages)?.extract)?.provider === "http";
    if (listedExtractHttp) {
      const extract = setExtractProvider(working, "cli", written);
      void extract;
    } else if (omittedMap) {
      writeMaterialisedStages(working, "cli", written);
    }
  }

  if (written.length === 0) return { intel, written };
  return { intel: working, written };
}

/**
 * The one write for `extraction.read`, shared by settings (patch) and init
 * (defaults). Omit-if-unchanged against the literal value in the file: absent
 * means the default, so choosing the default writes nothing; an unknown value
 * is rewritten by any choice, the default included. Defaults mode writes
 * nothing for the default. A wider scope applies to lines not yet extracted.
 */
export function applyExtractReadOverlay(
  extraction: Record<string, unknown> | undefined,
  value: ReadScope | undefined,
  mode: OverlayWriteMode,
): { extraction: Record<string, unknown> | undefined; written: OverlayWrittenPath[] } {
  if (value === undefined) return { extraction, written: [] };
  const stored = mode === "patch" ? extraction?.read : undefined;
  const unchanged = stored === undefined ? value === DEFAULT_READ_SCOPE : value === stored;
  if (unchanged) return { extraction, written: [] };
  return { extraction: { ...(extraction ?? {}), read: value }, written: ["extraction.read"] };
}

export function patchConfigDocument(
  doc: Record<string, unknown>,
  overlay: InitOverlay,
): { next: Record<string, unknown>; written: OverlayWrittenPath[] } {
  const more: MoreOverlay = {};
  if (overlay.cliModel !== undefined) more.cliModel = overlay.cliModel;
  if (overlay.cliIntegrateModel !== undefined) {
    more.cliIntegrateModel = overlay.cliIntegrateModel;
  }
  if (overlay.cliTimeoutMs !== undefined) more.cliTimeoutMs = overlay.cliTimeoutMs;
  if (overlay.httpExtract !== undefined) more.httpExtract = overlay.httpExtract;
  if (overlay.httpBaseUrl !== undefined) more.httpBaseUrl = overlay.httpBaseUrl;
  if (overlay.httpModel !== undefined) more.httpModel = overlay.httpModel;
  if (overlay.httpExtractOnFail !== undefined) {
    more.httpExtractOnFail = overlay.httpExtractOnFail;
  }

  const next = structuredClone(doc);
  const { intel, written } = applyMoreOverlayToIntelligence(
    asRecord(next.intelligence),
    more,
    "patch",
  );
  if (written.length > 0) {
    if (intel === undefined) {
      delete next.intelligence;
    } else {
      next.intelligence = intel;
    }
  }
  const read = applyExtractReadOverlay(asRecord(next.extraction), overlay.extractRead, "patch");
  if (read.written.length > 0) {
    next.extraction = read.extraction;
    written.push(...read.written);
  }
  // Settings' directory editor: replace the one key, omit-if-unchanged.
  if (
    overlay.sources !== undefined &&
    JSON.stringify(overlay.sources) !== JSON.stringify(doc.sources ?? [])
  ) {
    next.sources = structuredClone(overlay.sources);
    written.push("sources");
  }
  return { next, written };
}

export function applyInitOverlay(
  base: ServerConfig,
  overlay: InitOverlay,
): ServerConfig {
  const next: ServerConfig = {
    ...base,
    embedding: { ...base.embedding },
    intelligence: { ...base.intelligence },
    sources: [...base.sources],
  };
  if (overlay.sources !== undefined) next.sources = overlay.sources;
  if (overlay.embeddingProvider !== undefined) {
    next.embedding = { ...next.embedding, provider: overlay.embeddingProvider };
  }
  const { intel } = applyMoreOverlayToIntelligence(
    next.intelligence as unknown as Record<string, unknown>,
    overlay,
    "defaults",
  );
  if (intel) {
    next.intelligence = intel as unknown as IntelligenceConfig;
  }
  const read = applyExtractReadOverlay(
    base.extraction as unknown as Record<string, unknown>,
    overlay.extractRead,
    "defaults",
  );
  if (read.written.length > 0) {
    next.extraction = read.extraction as unknown as ServerConfig["extraction"];
  }
  return next;
}

export function moreShownFromConfig(
  config: ServerConfig,
  env: NodeJS.ProcessEnv = {},
): MoreShown {
  const shown: MoreShown = {
    cliModel: config.intelligence.cli?.model ?? CLI_DEFAULT_MODEL,
    cliIntegrateModel:
      config.intelligence.cli?.integrate_model ?? CLI_DEFAULT_INTEGRATE_MODEL,
    cliTimeoutMs: config.intelligence.cli?.timeout_ms ?? CLI_DEFAULT_TIMEOUT_MS,
    httpExtract:
      resolveStageProviderType(config.intelligence, "extract", env) === "http",
    httpBaseUrl: httpBaseUrlOf(config.intelligence.http),
    httpModel: httpModelOf(config.intelligence.http) ?? "",
    extractRead: readScopeOf(config),
    httpExtractOnFail: resolveStageOnFail(config.intelligence, "extract", env),
  };
  const storedRead = (config.extraction as { read?: unknown } | undefined)?.read;
  if (storedRead !== undefined && !isReadScope(storedRead)) shown.extractReadUnknown = String(storedRead);
  return shown;
}

/** Synthetic paths for docs and tests — never a real machine fingerprint. */
export const INIT_SYNTHETIC = {
  claudeHome: "~/.claude",
  cursorHome: "~/.cursor",
  grokHome: "~/.grok",
  cwd: "C:\\dev\\app",
  personalDir: "C:\\Users\\alex\\.facthouse-personal",
  workDir: "C:\\Users\\alex\\.facthouse-work",
} as const;

/** Copy — never return DEFAULT_CONFIG.sources by reference. */
export function silentSources(): CaptureSource[] {
  return [...DEFAULT_CONFIG.sources];
}

export function silentEmbeddingProvider(): EmbeddingProviderType | null {
  return DEFAULT_CONFIG.embedding.provider;
}

export function defaultHomeForKind(
  kind: CaptureSourceKind,
  env: NodeJS.ProcessEnv = {},
): string {
  if (kind === "cursor") return INIT_SYNTHETIC.cursorHome;
  if (kind === "grok") return env.GROK_HOME?.trim() || INIT_SYNTHETIC.grokHome;
  const fromEnv = env.CLAUDE_CONFIG_DIR?.trim();
  if (fromEnv) return fromEnv;
  return INIT_SYNTHETIC.claudeHome;
}

/** First line of an INIT_PROMPTS string, before the default in brackets. */
export function promptLabel(prompt: string): string {
  const first = prompt.split("\n")[0] ?? prompt;
  return first.split("  [")[0]!.replace(/\?$/, "").trim();
}

/** Isolation unit. Intro, done card, and README § Another store print this. */
const STORE_DIR =
  "The store is this directory. Clients share it by using the same path. " +
  "A second store is a second directory, not a second install.";

const SETUP_LEAD = "Facthouse setup.";

/**
 * How to give a local Ollama host a bigger context, for this platform. Named
 * to the person; Facthouse never changes the host (it reloads the model and
 * spends their GPU memory).
 */
export function contextFixLine(platform: NodeJS.Platform): string {
  const n = String(RECOMMENDED_LOCAL_WINDOW);
  const shown = RECOMMENDED_LOCAL_WINDOW.toLocaleString("en-GB");
  if (platform === "win32") {
    return (
      `Set it to ${shown}: Ollama app → Settings → Context length, or run ` +
      `setx OLLAMA_CONTEXT_LENGTH ${n} and quit and reopen Ollama.`
    );
  }
  if (platform === "darwin") {
    return (
      `Set it to ${shown}: Ollama app → Settings → Context length, or run ` +
      `launchctl setenv OLLAMA_CONTEXT_LENGTH ${n} and quit and reopen Ollama.`
    );
  }
  return (
    `Set it to ${shown}:\n` +
    `  sudo systemctl edit ollama, add Environment="OLLAMA_CONTEXT_LENGTH=${n}" under [Service],\n` +
    `  then sudo systemctl restart ollama (or start it by hand: OLLAMA_CONTEXT_LENGTH=${n} ollama serve).`
  );
}

export const INIT_PROMPTS = {
  storeDir: STORE_DIR,
  intro:
    SETUP_LEAD +
    " Press Enter to accept the default in [brackets].\n" +
    STORE_DIR,
  dataDir: (shown: string) => `Data directory [${shown}]: `,
  capture:
    "How do conversations get in?\n" +
    "  copy    session logs on disk (Claude Code, Cursor or Grok Build)\n" +
    "  record  the assistant saves facts as you talk (Desktop, …)\n" +
    "  [copy]: ",
  kind:
    "Which client writes those logs?  [claude-code]\n" +
    "  claude-code  Claude Code\n" +
    "  cursor       Cursor\n" +
    "  grok         Grok Build\n" +
    "  [claude-code]: ",
  unknownKind: () => `This version supports ${captureSourceKindsList()}.`,
  home: (shown: string) =>
    `Where those logs live (client home, not the project)  [${shown}]: `,
  cwd: (shown: string) =>
    `Which project folder are the logs for?  [${shown}]: `,
  cwdSkip:
    "A project folder is required to add a source. Leaving copy off (sources stays empty).",
  projectsIntro: (client: string, home: string, thisFolderListed: boolean) =>
    `Which projects should ${PRODUCT_NAME} copy logs from?\n` +
    `${client} has logs for these folders in ${home} ` +
    `(${thisFolderListed ? "this folder first, then most recent" : "most recent first"}):`,
  projectsMore: (n: number) =>
    `  …and ${n} more (all copies the whole home, them included; type a path to pick one).`,
  projectsHidden: (n: number, withHint: boolean = true) =>
    `  Not listed: ${n.toLocaleString("en-GB")} folder${n === 1 ? "" : "s"} with only automated runs.` +
    (withHint ? " Type a path to pick one." : ""),
  wholeHomeFound: (conversations: number, projects: number, automated: number) =>
    `Found ${conversations.toLocaleString("en-GB")} conversation${conversations === 1 ? "" : "s"} ` +
    `in ${projects.toLocaleString("en-GB")} project${projects === 1 ? "" : "s"}` +
    (automated > 0
      ? ` (${automated.toLocaleString("en-GB")} automated run${automated === 1 ? "" : "s"} will be left out)`
      : "") +
    ".",
  wholeHomeMore: (n: number) => `  …and ${n.toLocaleString("en-GB")} more`,
  wholeHomeOneStore:
    "Every conversation in this Claude home goes into this store. Keep work and personal in separate Claude homes, each with its own store.",
  wholeHomeAsk:
    "Copy all of them, including projects you start later? Y = all (the whole home), pick = choose projects, n = skip copy  [Y]: ",
  wholeHomeInvalid: "Answer Y (all: the whole home), pick (choose projects) or n (skip copy).",
  wholeHomeChosen: (home: string) =>
    `Copying every project in ${home}, and new ones as they appear.`,
  wholeHomeSkip: "Leaving copy off (sources stays empty).",
  projectsPick: (shown: string) =>
    `Numbers (1,3 or 1-3), all (the whole home), a folder path, or skip  [${shown}]: `,
  projectsPickInvalid:
    "Use numbers from the list (1,3 or 1-3), all (the whole home), a folder path, or skip.",
  projectsThisFolder: "(this folder)",
  projectsChosen: (labels: string[]) =>
    `Copying from ${labels.length} project${labels.length === 1 ? "" : "s"}: ${labels.join(", ")}`,
  projectsReading: (client: string) => `Reading ${client} projects…`,
  projectsOnlyAutomated: (n: number, client: string) =>
    `Found ${n.toLocaleString("en-GB")} automated ${client} run${n === 1 ? "" : "s"} (claude -p, Agent SDK, GitHub action, or old logs from a temp folder) and nothing else: they will be left out, so there is nothing to copy yet. Name a project folder for conversations still to come, or skip.`,
  projectsThisFolderAutomated: (cwd: string, client: string) =>
    `This folder (${cwd}) has only automated ${client} runs (claude -p, Agent SDK, GitHub action, or old logs from a temp folder); they are left out. Enter adds the folder anyway; a person's conversations there are copied.`,
  projectsThisFolderNoLogs: (cwd: string, client: string) =>
    `This folder (${cwd}) has no ${client} logs yet. Enter adds it anyway; copy picks its logs up once there are some.`,
  projectsLogFolders: (n: number) => `(${n} log folders)`,
  projectsConversations: (n: number) =>
    `${n} conversation${n === 1 ? "" : "s"}`,
  projectsLast: (day: string) => `last ${day}`,
  notAPath:
    "That is not a directory path. Use C:/..., ~/..., or ./... (or leave it blank for the default).",
  embedding:
    "Semantic search  [off]\n" +
    '  off     keyword only — "shellfish" finds a shellfish fact, "food" does not\n' +
    "  ollama  local, no API key (needs Ollama running)\n" +
    "  voyage  hosted (needs VOYAGE_API_KEY)\n" +
    "  [off]: ",
  more:
    "More settings?  [N]\n" +
    "  N  recommended — leave extra knobs at shipped defaults\n" +
    "  Y  semantic search, models, optional local extract\n" +
    "  [N]: ",
  moreCliModel: (shown: string) => `Extract model  [${shown}]: `,
  moreCliIntegrateModel: (shown: string) => `Integrate model  [${shown}]: `,
  moreCliTimeout: (shown: string) =>
    `Idle silence on the Claude CLI (ms)  [${shown}]: `,
  moreCliTimeoutInvalid:
    "Timeout must be a whole number of milliseconds greater than 0 (no pipe bytes before kill).",
  moreHttpExtract: (shownYn: "Y" | "N") =>
    `Local extract on an OpenAI-compatible host?  [${shownYn}]\n` +
    "  N  no — extract stays on the Claude CLI\n" +
    "  Y  yes — Ollama / LM Studio / vLLM / llama.cpp (not embeddings)\n" +
    `  [${shownYn}]: `,
  moreHttpBaseUrl: (shown: string) =>
    `Host URL  [${shown}]\n` +
    HTTP_WELL_KNOWN_BASE_URLS.map((row) => `  ${row.host}  ${row.base_url}`).join(
      "\n",
    ) +
    `\n  [${shown}]: `,
  moreHttpModel: (shown: string, listed: string[]) => {
    if (listed.length > 1) {
      const fallback = shown || "name one";
      return (
        `Local chat model  [${fallback}]\n` +
        `  Host lists: ${listed.join(", ")}\n` +
        `  [${fallback}]: `
      );
    }
    const fallback = shown || listed[0] || "blank if the host serves only one";
    return `Local chat model  [${fallback}]: `;
  },
  /** Model check: the host does not answer GET /api/version like Ollama. */
  modelCheckNoHost: "No model check: the host did not answer like Ollama (is it running?).",
  /** Model check: capabilities absent (Ollama before 0.6.4). Names listed, never guessed. */
  modelCheckUnknown: (version: string, names: string[]) =>
    `Ollama ${version} does not report what these models are (0.6.4 or later does), ` +
    `so they are not checked: ${names.join(", ")}.`,
  /** Model check: the request about these models failed (not the same as an older Ollama). */
  modelCheckUnread: (names: string[]) =>
    `Could not ask the host about these models, so they are not checked: ${names.join(", ")}.`,
  /** Backed by Facthouse's measurement on one laptop GPU (see the README's local-model section). */
  modelCheckVision: (name: string) =>
    `  ${name}: built for images; in Facthouse's measurement a text model read every ` +
    "conversation in one call, where a vision model failed on some.",
  modelCheckThinking: (name: string) =>
    `  ${name}: a thinking model; not recommended (unmeasured with Facthouse).`,
  modelCheckRecommend: (installed: boolean) =>
    installed
      ? `Recommended: ${RECOMMENDED_LOCAL_MODEL} (measured with Facthouse), installed.`
      : `Recommended: ${RECOMMENDED_LOCAL_MODEL} (measured with Facthouse). ` +
        `To install it: ollama pull ${RECOMMENDED_LOCAL_MODEL}  (${RECOMMENDED_LOCAL_MODEL_SIZE})`,
  modelCheckNotInstalled: (name: string) =>
    `${name} is not on this host yet; install it with: ollama pull ${name}`,
  modelCheckLoad: (name: string) =>
    `Load ${name} once to read the context it gets? It is unloaded straight after.  [y/N]: `,
  modelCheckLoading: (name: string) => `Loading ${name} (up to 2 minutes; Ctrl+C stops)…`,
  modelCheckLoadFailed: (name: string) =>
    `Could not load ${name}. Check that Ollama is running and the model is installed.`,
  /** A copy Facthouse did not load: what it has now, never a verdict on Facthouse's own calls. */
  modelCheckLoadedElsewhere: (name: string, window: number | null) =>
    window == null
      ? `${name} is currently loaded (not by this check); the host did not report its context.`
      : `${name} is currently loaded with a ${window.toLocaleString("en-GB")}-token context ` +
        "(not by this check); Facthouse's own calls may get a different context.",
  /** GET /api/ps failed: never read as "not loaded", so nothing is loaded or unloaded. */
  modelCheckPsUnread: "Could not read what Ollama has loaded, so the context was not checked.",
  modelCheckWindowUnreported: (name: string) =>
    `${name} loaded, but the host did not report its context.`,
  modelCheckWindowOk: (name: string, window: number) =>
    `${name} gets a ${window.toLocaleString("en-GB")}-token context and runs fully on the GPU.`,
  /** Window known, GPU share not reported: say only what is known. */
  modelCheckWindowOnly: (name: string, window: number) =>
    `${name} gets a ${window.toLocaleString("en-GB")}-token context.`,
  modelCheckCpuOnly: (name: string) =>
    `${name} runs on the CPU (nothing on a GPU), so extract will be slow.`,
  modelCheckWindowSmall: (name: string, window: number, platform: NodeJS.Platform) =>
    `${name} gets a ${window.toLocaleString("en-GB")}-token context; extract needs at least ` +
    `${HTTP_EXTRACT_MIN_WINDOW.toLocaleString("en-GB")}. ${contextFixLine(platform)}`,
  modelCheckSpilled: (name: string, onGpuPct: number) =>
    `${name} does not fit on the GPU (${onGpuPct}% on the GPU, the rest on the CPU), so extract ` +
    `will be slow. A smaller model fits better, or a smaller context (not below ` +
    `${HTTP_EXTRACT_MIN_WINDOW.toLocaleString("en-GB")}).`,
  moreHttpOnFail: (shown: string) =>
    `If local extract cannot run?  [${shown}]\n` +
    "  cli   retry on the Claude CLI (counts against the CLI token budget)\n" +
    "  none  hold the watermark; do not guess\n" +
    "  http  retry on HTTP (only useful when extract is the CLI)\n" +
    `  [${shown}]: `,
  moreHttpOnFailInvalid: "Use cli, none, or http.",
  moreExtractRead: (shown: string) =>
    `Extract reads (${READ_SCOPES.join(" / ")})  [${shown}]\n` +
    "  applies to lines not yet extracted\n" +
    `  [${shown}]: `,
  moreExtractReadInvalid: `Use ${READ_SCOPES.join(", ")}.`,
  moreExtractReadUnknown: (stored: string, shown: string) =>
    `config.json has extraction.read "${stored}", which is not ${READ_SCOPES.join(", ")}; ` +
    `extract reads ${shown}. Enter writes ${shown}.`,
  mixCopyRecord:
    "Do not install record hooks on this store — both write the same rows.",
  forceHelp:
    "Replace config.json with shipped defaults (and, on a TTY, with the wizard answers). Does not merge with the previous file.",
  existingConfig: (dataDir: string) =>
    `already exists — left unchanged; run ${storeCommand("settings", dataDir)} to change extra knobs, or --force to reset. Prompts run only when writing config.json.`,
  configMalformed:
    "config.json is malformed. Fix or restore it, or pass --force to replace it.",
  homeMissing: (stored: string) =>
    `Note: ${stored} does not exist yet. Copy writes nothing until the client creates that folder. A later copy picks the logs up.`,
  projectGroupMissing: (home: string, cwd: string, encoded: string) =>
    `Note: no project group for cwd ${cwd} under ${home} (looked for ${encoded}).`,
  gitBashCwdHint: (cwd: string, encoded: string) =>
    `A POSIX-looking cwd ${cwd} on Windows is not the path Claude Code encodes (${encoded} vs ${INIT_SYNTHETIC.cwd} → C--dev-app). Store what the client used.`,
  historicCopy:
    "Copy existing logs now?  [Y]\n" +
    "  Y  yes\n" +
    "  N  not now\n" +
    "  [Y]: ",
  historicExtract: (n: number, dataDir: string, opts?: { hasCursor?: boolean }) =>
    `Turn ${n} copied line(s) into knowledge now?  [all]\n` +
    "  Extract reads transcripts. Integrate writes facts.\n" +
    "  all    every remaining line (model calls; can take hours)\n" +
    "  7d     last 7 days; older lines are skipped (kept in the store, not read)\n" +
    "  30d    last 30 days; older lines are skipped (kept in the store, not read)\n" +
    "  <n>    oldest n lines (any whole number)\n" +
    `  N      not now — later: ${storeCommand("consolidate --all", dataDir)}\n` +
    (opts?.hasCursor
      ? "  Cursor has no said-at; 7d/30d there is last file activity, whole conversation.\n"
      : "") +
    "  [all]: ",
  daysTooMany: "More than 36,500 days (100 years). Pick all, fewer days, a number of lines, or N.",
  historicExtractConfirm: (
    choice: string,
    chosenCount: number,
    truncatedChars: number,
  ) => {
    const days = parseDays(choice);
    const label =
      choice === "all"
        ? "Every remaining line"
        : typeof days === "number"
          ? `Last ${count(days, "day")}`
          : `Oldest ${count(Number(choice), "line")}`;
    return (
      `${label} is ${count(chosenCount, "line")}, ${formatDiskBudget(truncatedChars)} sent to extract (model calls; can take hours).\n` +
      `Type ${choice} again to proceed, or pick another option / N.\n`
    );
  },
  copyingNow: "Copying transcripts…",
  copiedLines: (n: number) =>
    n === 0 ? "No new transcript lines." : `Copied ${n} line(s).`,
  extractingNow: (n: number) =>
    `Extracting and integrating ${n} line(s) (model calls; a large import can take hours).`,
  /** First line of the progress screen: the model each step runs on. */
  progressModels: (steps: { extract?: string; integrate?: string }) =>
    "Models: " +
    [
      steps.extract ? `extract ${steps.extract}` : null,
      steps.integrate ? `integrate ${steps.integrate}` : null,
    ]
      .filter(Boolean)
      .join(" · "),
  /** Printed when a run reads and integrates: the time shown is per step. */
  progressPerStep: "Reading comes first, then integrating; each step shows its own time left.",
  /**
   * Terminal only. Ctrl+C kills the in-flight model call; there is no confirm.
   * Extract keeps what it finished per conversation; integrate keeps its
   * committed batches, and only the batch in hand runs again next time.
   */
  progressStopHint:
    "Ctrl+C stops the run. Finished conversations and integrated batches are kept.",
  /** Terminal only: Ctrl+C while a history window is being recorded (about a second). */
  progressRecordingChoice: "Recording your choice; stopping after it (about a second).",
  /** Terminal only. In some terminals Ctrl+C copies a selection; in others it stops. */
  progressCopyHint:
    "To copy text, use your terminal's copy command: Ctrl+C may stop the run instead.",
  /** Live-line labels, one per step the run reports. */
  progressStep: {
    extract: "Reading lines",
    prepare: (n: number) => `Preparing ${n} fact(s)`,
    reconcile: "Checking for duplicates",
    supersede: "Checking for replaced facts",
    summarise: "Summarising conversations",
    /**
     * A run of several integrate batches: one run-level count, with the
     * store's batch size (`integrate.batch_facts`, default `INTEGRATE_BATCH_FACTS`).
     */
    batches: (perBatch: number = INTEGRATE_BATCH_FACTS) => `Integrating facts, ${perBatch} at a time`,
    embedCheck: "Checking embeddings",
    embed: "Embedding facts",
  },
  /**
   * A run you started waits for an automatic run to hand a step over (the
   * chunk or batch in hand). The live line on a terminal; one stderr line
   * when piped or `--json`. Wording: the busy-step owner (`steps-busy.ts`).
   */
  progressStepWait: stepWaitLine,
  progressEstimating: "estimating…",
  progressLeft: (etaMs: number) => `~${formatEta(etaMs)} left in this step`,
  /** Piped output with no milestone for a while: the run is alive. */
  progressStillWorking: (label: string, clock: string) => `${label}: still working (${clock})`,
  /** Piped output, a run of several integrate batches: the count goes with it. */
  progressStillWorkingCount: (label: string, done: number, total: number, clock: string) =>
    `${label}: ${done} of ${total}, still working (${clock})`,
  /** Piped output while the run waits for another run to hand a step over. */
  progressStillWaiting: (waitLine: string, clock: string) =>
    `${waitLine.replace(/…$/, "")}: still waiting (${clock})`,
  /** Piped output: one plain line per 10% of a step. No ANSI, no clock. */
  progressMilestone: (label: string, done: number, total: number) =>
    `${label}: ${done} of ${total} (${Math.floor((done / total) * 100)}%)`,
  /**
   * Shown one at a time under the live line, terminal only. Every claim here is
   * something the engine does; commands name the store.
   */
  waitTips: (dataDir: string, steps: { integrate: boolean }) => [
    ...(steps.integrate
      ? [
          "Facts reach search once duplicates and replaced facts are checked.",
          "A fact that corrects or updates an older one replaces it; history is kept.",
        ]
      : []),
    `Later automatic runs read at most ${EXTRACT_CAP_EVENTS} unread lines at a time, oldest first.`,
    `Browse later: ${storeCommand("inspect", dataDir)}`,
    `Change models: ${storeCommand("settings", dataDir)}`,
  ],
  /** Closing summary row. */
  took: (ms: number) => formatDuration(ms),
  semanticBackfill: (dataDir: string) =>
    `Not yet embedded. To embed them: ${storeCommand("consolidate --integrate", dataDir)}`,
  embedFailed: (err: string) => `Embedding failed — ${err}`,
  extractTimedOut: (idleSeconds: number) =>
    `No output from the model for ${idleSeconds}s. That chunk was not examined and stays eligible.`,
  extractSkippedHeuristic:
    "Skipped extract — the heuristic does not read transcripts.",
  /**
   * After a run that paused conversations at a failed chunk. Generated from
   * what was paused: one conversation pausing is not the run stopping.
   * `stop`: `none` (only those conversations paused), `stopped` (the model
   * then stopped; nothing took over), `cli` (the rest went to the CLI).
   * `again`: when the paused lines are read again — `next` run, once the
   * cause is `fixed`, or once the token `budget` allows. No command: the
   * after-run owner (`afterRunLines`) prints at most one next step.
   */
  extractPaused: (
    p: { conversations: number; kept: number; others: number; atRisk: number; parking: number },
    stop: "none" | "stopped" | "cli",
    again: "next" | "fixed" | "budget",
  ) => {
    const n = p.conversations;
    const head =
      n === 1 ? "1 conversation was paused at a chunk that failed" : `${n} conversations were each paused at a chunk that failed`;
    const after =
      stop === "cli"
        ? "; the rest went to the CLI"
        : stop === "stopped"
          ? "; the model then stopped, so no more conversations were read this run"
          : p.others > 0
            ? `; the other ${p.others} ${p.others === 1 ? "was" : "were"} read as usual`
            : "";
    const kept =
      p.kept === 0
        ? ""
        : n === 1
          ? " Facts from the lines before the failed chunk were kept."
          : p.kept === n
            ? " Facts from the lines before each failed chunk were kept."
            : ` In ${p.kept} of them, facts from the lines before the failed chunk were kept.`;
    const whose = n === 1 ? "Its" : "Their";
    const when =
      again === "fixed"
        ? "once the cause above is fixed"
        : again === "budget"
          ? "once the token budget allows (see the date above)"
          : "next run";
    const readAgain = ` ${whose} remaining lines are read again ${when}.`;
    const risk =
      p.atRisk > 0
        ? p.atRisk === 1
          ? " 1 of these chunks will be set aside (quarantined) if it fails again the next time it is read."
          : ` ${p.atRisk} of these chunks will be set aside (quarantined) if they fail again the next time they are read.`
        : "";
    const parking =
      p.parking > 0
        ? p.parking === 1
          ? ` 1 of these chunks has failed in ${QUARANTINE_AFTER_RUNS} runs in a row and will be set aside (quarantined) the next time it is read.`
          : ` ${p.parking} of these chunks have failed in ${QUARANTINE_AFTER_RUNS} runs in a row and will be set aside (quarantined) the next time they are read.`
        : "";
    return `${head}${after}.${kept}${readAgain}${risk}${parking}`;
  },
  /** After the init offer ran extract + integrate: the count only (the owner says what is left). */
  integrated: (facts: number, elapsedMs?: number) => {
    const took = elapsedMs != null ? ` in ${formatDuration(elapsedMs)}` : "";
    return `Integrated ${facts} fact(s)${took}.`;
  },
  captureDeclined:
    `Capture: copy is off (record). capture_fact is how facts get in; a client hook can pipe into ${CLI_NAME} record.`,
  cwdSkipped: (dataDir: string) =>
    `Capture: copy is off — no cwd was given. capture_fact is how facts get in; re-run ${CLI_NAME} init ${cliDataArg(dataDir)} --force on a terminal to name a source.`,
  /** The one sentence that says how a copy store starts. init prints it; README repeats it. */
  copyRecipe:
    `${CLI_NAME} init on a terminal, pick copy, set cwd. Init asks whether to copy existing logs, then whether to extract and integrate.`,
  copyNext: (dataDir: string) =>
    `Run ${storeCommand("consolidate", dataDir)} ` +
    `(oldest ${EXTRACT_CAP_EVENTS} lines per run; --all takes the lot).`,
  copyStorewide:
    "On a copy store, capture_fact is a correction for every MCP client, not only the one that writes JSONL.",
  webExisting: (dataDir: string) =>
    `config.json already exists — left unchanged; --web does not start a page. Run ${storeCommand("settings --web", dataDir)} for extra knobs, or --force to reset.`,
  mcpVsCli:
    "The MCP JSON starts the server via npx and does not need a global install. " +
    `npm install -g puts ${CLI_NAME} on PATH for init, settings, stats, and inspect. ` +
    `The same CLI without PATH is ${pathFreeCli("")} — pin the version; ` +
    "quote the package so PowerShell does not splat. " +
    "-p and -- stop an older global binary winning. " +
    `npx -y @facthouse/mcp with no -p / ${CLI_NAME} is the server; do not run it as a shell command for init, settings, or stats.`,
  /**
   * Printed as soon as the store exists, before historic copy/extract: the
   * user-level registration first (one store for all projects). One block per
   * Claude Code profile (`claudeProfilesFor`): `add` / `remove` are
   * `claudeMcpAddLines` / `claudeMcpRemoveLines` (printed, never run); `home`
   * labels a block when there are several; `prefixed` when a command sets
   * `CLAUDE_CONFIG_DIR` itself. `shellProfile` is a set `CLAUDE_CONFIG_DIR`.
   * `installed`: the commands run the installed `mcp-server-facthouse` with no
   * version (`serverFollowsThisInstall`); the first and re-add lines say so
   * instead of adding lines (the card is at its length limit).
   */
  mcpUserScope: (
    blocks: ReadonlyArray<{
      home?: string;
      prefixed?: boolean;
      add: readonly string[];
      remove: readonly string[];
    }>,
    shellProfile?: string,
    installed = false,
  ) => {
    const many = blocks.length > 1;
    const pad = many ? "  " : "";
    const indent = (lines: readonly string[]) =>
      lines.map((l) => `${pad}  ${l}`).join("\n");
    const out = [
      installed
        ? `Add this server now, once for all your projects. It runs your installed ${PRODUCT_NAME}: npm install -g ${NPM_PACKAGE}@<version> and a restart update every tool. Copy and extract may still run.`
        : "Add this server now, once for all your projects. Copy and extract may still run.",
      "Claude Code — run in a terminal:",
    ];
    for (const b of blocks) {
      if (many && b.home) out.push(`  For the Claude Code profile at ${b.home}:`);
      out.push(indent(b.add));
      out.push(
        installed
          ? `${pad}Already added with a pinned version? Run this first:`
          : `${pad}Already added (for example after an update)? Run this first:`,
      );
      out.push(indent(b.remove));
    }
    out.push("A project or local entry with the same name replaces this one, version included.");
    if (blocks.some((b) => b.prefixed)) {
      out.push(
        "Each prefixed command sets CLAUDE_CONFIG_DIR for that one command to the profile this store copies, or empties it, which Claude Code reads as the default profile; register each profile separately.",
      );
    } else if (shellProfile) {
      out.push(
        `This registers it in the Claude Code profile at ${shellProfile} (CLAUDE_CONFIG_DIR); register each profile separately.`,
      );
    }
    return out.join("\n");
  },
  /** The JSON clients, after the Claude Code command. Keeps the project-file route. */
  mcpPaste:
    "Other clients — add this to the config file and keep any other servers already in it:\n" +
    "  Cursor          ~/.cursor/mcp.json (all projects), or .cursor/mcp.json (only this project)\n" +
    "  Claude Desktop  claude_desktop_config.json\n" +
    "  Claude Code, only this project: .mcp.json in the project directory (not the data directory)\n" +
    "Use a project file only for a store that belongs to that project.",
  /**
   * After an installed-form snippet (`mcpConfigSnippet(…, "installed")`): the
   * pinned npx entry, one line, for a desktop app whose PATH lacks the npm
   * global folder (macOS apps opened from the Dock, Node version managers).
   */
  mcpPasteInstalledFallback: (spec: string) =>
    `If a desktop app cannot find ${SERVER_BIN}, use "command": "npx", "args": ["-y", "${spec}"] instead (that pins a version).`,
  /** Quick Start: MCP paste is not a shell install. */
  mcpPasteNoCli:
    `The MCP paste starts the server. It does not put ${CLI_NAME} on PATH. ` +
    "To inspect the file from a terminal, see CLI below.",
  mcpRestart:
    "Restart the client if you already added the snippet.",
  compactionHookLead:
    "Recommended PreCompact hook — paste into Claude Code `.claude/settings.json` (we do not install it). Notifies the running server when the client is about to compact; returns at once. `--data` is required; hooks do not see mcp.json env:",
  mcpInstallClash:
    "If npm install -g fails because a command named mcp already exists, remove that leftover command and retry.",
  /** Quick Start after `npx -y @facthouse/mcp` + TTY init. */
  quickStartNext:
    "Press Enter to accept each default (copy = Claude Code, Cursor or Grok Build session logs on disk; type record if the assistant should save facts). " +
    "If you picked copy, init asks whether to copy existing logs, then whether to extract and integrate. " +
    "As soon as the store is written, init prints a command that adds the server to Claude Code once for all your projects, and an MCP snippet for other clients — run the command, or add the snippet to the client's MCP config, while copy/extract run. Restart the client when init finishes.",
  /** MCP env does not apply to CLI or hooks. Do not write $FACTHOUSE_DATA (hang-safety). */
  mcpEnvNotCli:
    "FACTHOUSE_DATA on an MCP snippet applies only to that server process. " +
    `A terminal ${CLI_NAME} command needs --data, FACTHOUSE_DATA in the environment that shell inherits, or a .facthouse store in this project. ` +
    "Hooks do not see mcp.json env.",
  shellNote:
    "These CLI commands work in bash, zsh, and PowerShell. Quote @facthouse/mcp in PowerShell. " +
    "Git Bash /c/... paths are not PowerShell; use C:/... and pass --data instead of cd or export. " +
    "In Git Bash, quote a backslash path or write C:/... — unquoted \\ is an escape. " +
    "~/ is expanded on every platform. WSL uses /mnt/c/....",
  webYesRefuse:
    "--yes does not start a local page. Re-run without --yes, or skip --web.",
  webListening: (url: string) =>
    `Open ${url}  (bound to 127.0.0.1; this process does not open a browser). Ctrl+C to cancel.`,
  webSaved: "Answers received. The terminal shows what was written. Reload the MCP server for routing to change.",
} as const;

/** What a settings write changes in the running server: copying, routing, or both. */
function settingsChangeNoun(paths: readonly OverlayWrittenPath[]): string {
  const copying = paths.includes("sources");
  const routing = paths.some((p) => p !== "sources");
  if (copying && routing) return "copying and routing";
  return copying ? "copying" : "routing";
}

/** The client names users see: init --web, settings, import. */
export const KIND_LABEL: Record<CaptureSourceKind, string> = {
  "claude-code": "Claude Code",
  cursor: "Cursor",
  grok: "Grok Build",
};

export const SETTINGS_PROMPTS = {
  intro: (dir: string) =>
    `Facthouse settings for ${dir}. Press Enter to keep the current value.`,
  missing: (dir: string) =>
    `No config.json at ${dir}. Run ${CLI_NAME} init first (this command does not create a store).`,
  malformed:
    "config.json is malformed. Fix or restore it; this command will not replace it.",
  notObject:
    "config.json must be a JSON object. This command will not replace it.",
  noChanges: "No changes.",
  wrote: (paths: readonly OverlayWrittenPath[], configPath: string) =>
    `Wrote ${paths.join(", ")} in ${configPath}. Reload the MCP server for ${settingsChangeNoun(paths)} to change.`,
  needTty:
    "No terminal. Re-run on a TTY to change knobs, or pass --json to print them.",
  eacces: (configPath: string) =>
    `Could not write ${configPath} (permission denied).`,
  sourcesHeader: (n: number) => `Directories copied from (${n}):`,
  sourceLineInvalid: (index: number) =>
    `  ${index}. (an entry this version cannot read: fix it in config.json)`,
  sourceKeptHandSet: (folder: string, keys: readonly string[]) =>
    `The entry for ${folder} is kept: it has ${keys.join(", ")}.`,
  sourcesNone: "No directories: copy is off.",
  sourceLine: (index: number, kind: CaptureSourceKind, home: string, cwd: string | undefined) =>
    `  ${index}. ${KIND_LABEL[kind]}  ${home}  (${cwd ? cwd : "every project"})`,
  sourcesAsk: "Add another directory (add), remove one (remove <n>), or keep? [keep]: ",
  sourcesAskEmpty: "Add a directory (add), or keep? [keep]: ",
  sourcesAskInvalid: "Type add, remove and a number (e.g. remove 2), or press Enter to keep.",
  sourceAlready: "That directory is already copied.",
  sourceCovered: (home: string) =>
    `Every project in ${home} is already copied, so that project is already covered.`,
  sourceNothingAdded: "Nothing added.",
  sourcesReplaced: (home: string, n: number) =>
    `Every project in ${home} is now copied, so ${n === 1 ? "its project entry is" : `its ${n} project entries are`} no longer needed and ${n === 1 ? "was" : "were"} replaced.`,
  sourceRemoved: (index: number) =>
    `Stopped copying directory ${index}. Lines already copied stay in the store.`,
  sourcesNowOff: "No directories left: copy is now off.",
  sourcesCombined: (homes: readonly string[]) =>
    `Conversations from ${homes.slice(0, -1).join(", ")} and ${homes[homes.length - 1]} are combined in this store. ` +
    "Add only your own conversations: the person typing in each is treated as you.",
} as const;

export {
  CLI_DEFAULT_MODEL,
  CLI_DEFAULT_INTEGRATE_MODEL,
  CLI_DEFAULT_TIMEOUT_MS,
  CLI_HISTORIC_TIMEOUT_MS,
  HTTP_DEFAULT_BASE_URL,
};
