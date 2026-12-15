/**
 * TTY walk-through for `facthouse init`.
 *
 * Prompts live in init-knobs.ts. This file only asks them. Silent / --yes
 * never constructs readline and never calls question().
 */

import { displayUrl, requestUrl } from "../redact-url.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { CONFIG_FILENAME } from "../config.js";
import { acceptTypedPath, expandTilde, resolveUserPath } from "../paths.js";
import {
  isCaptureSourceKind,
  type CaptureSource,
  type CaptureSourceKind,
} from "../types/config.js";
import {
  PROJECT_LIST_CLIENTS,
  PROJECT_LIST_MAX_ROWS,
  formatProjectList,
  formatProjectPreview,
  listProjects,
  parseProjectPick,
  projectChosenLabel,
  type ListProjectsOptions,
  type ProjectListing,
  type ProjectRow,
} from "./init-projects.js";
import {
  encodeCursorProjectDir,
  encodeProjectDir,
} from "../sources/resolve.js";
import { grokGroupNames } from "../sources/grok.js";
import {
  INIT_PROMPTS,
  MORE_SETTING_IDS,
  isReadScope,
  SHIPPED_MORE_SHOWN,
  defaultHomeForKind,
  walksOnInitMore,
  type InitOverlay,
  type MoreShown,
} from "./init-knobs.js";
import { isStageOnFail } from "../types/config.js";
import {
  checkChosenLocalModel,
  surveyLocalModels,
  type OllamaCheck,
} from "./model-check.js";

export const MAX_INIT_QUESTIONS = 20;

export interface InitIo {
  isTTY: boolean;
  /** Raw line, no trim inside the interface. Wizard trims. */
  question(prompt: string, opts?: { signal?: AbortSignal }): Promise<string>;
  /** Wizard-owned copy: intro, skip notes, existence warnings. */
  write(text: string): void;
}

export function bindInitIo(rl: {
  question(prompt: string, options?: { signal?: AbortSignal }): Promise<string>;
}): InitIo {
  return {
    isTTY: true,
    question: (p, opts) =>
      opts?.signal ? rl.question(p, { signal: opts.signal }) : rl.question(p),
    write: (t) => {
      process.stdout.write(t.endsWith("\n") ? t : `${t}\n`);
    },
  };
}

export function silentInitIo(): InitIo {
  return {
    isTTY: false,
    question: async () => {
      throw new Error("silentInitIo.question must not be called");
    },
    write: () => {},
  };
}

export interface InitWizardDeps {
  cwd: () => string;
  exists: (absPath: string) => boolean;
  platform: () => NodeJS.Platform;
  /** Client env for home defaults. Tests pass `{}`. */
  env?: NodeJS.ProcessEnv;
  /**
   * Projects a client has logs for (`listProjects` in init-projects.ts).
   * Omitted, or null / no rows: the typed project-folder question.
   */
  listProjects?: (
    kind: CaptureSourceKind,
    homeAbs: string,
    opts: ListProjectsOptions,
  ) => ProjectListing | null;
  /** OpenAI-compat GET /v1/models. Omit in tests. */
  probeHttp?: (
    baseUrl: string,
  ) => Promise<{ ok: boolean; ids: string[] }>;
  /** Ollama model check (capabilities, a consented load, /api/ps). Omit in tests that do not script it. */
  ollama?: OllamaCheck;
}

export const defaultInitWizardDeps: InitWizardDeps = {
  cwd: () => process.cwd(),
  exists: existsSync,
  platform: () => process.platform,
  env: process.env,
  listProjects,
};

export interface InitWizardSeed {
  dataDir: string;
  dataDirLocked: boolean;
  force: boolean;
}

export interface InitWizardResult {
  dataDir: string;
  overlay: InitOverlay;
  writeConfig: boolean;
  captureAskedAndEmpty: boolean;
  /** Copy was chosen but no cwd given: sources stays empty, and the outro says why. */
  captureSkippedCwd: boolean;
}

export function willAskQuestions(seed: InitWizardSeed, configExists: boolean): boolean {
  if (!seed.dataDirLocked) return true;
  return !configExists || seed.force;
}

export function isInteractiveInit(opts: {
  stdinIsTTY: boolean;
  yes: boolean;
  seed: InitWizardSeed;
  configExists: boolean;
}): boolean {
  if (!opts.stdinIsTTY || opts.yes) return false;
  return willAskQuestions(opts.seed, opts.configExists);
}

export function isCrossPlatformAbsolute(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/");
}

export function storeCwdAnswer(trimmed: string, processCwd: string): string | "skip" {
  if (trimmed === "-" || trimmed.toLowerCase() === "skip") return "skip";
  if (trimmed === "") return processCwd;
  const expanded = expandTilde(trimmed);
  if (expanded !== trimmed) return expanded;
  if (isCrossPlatformAbsolute(trimmed)) return trimmed;
  return path.resolve(processCwd, trimmed);
}

export function shouldHintGitBashCwd(
  stored: string,
  platform: NodeJS.Platform,
): boolean {
  return platform === "win32" && stored.startsWith("/");
}

export function yesNo(
  raw: string,
  emptyDefault: "yes" | "no" = "no",
): "yes" | "no" | "retry" {
  const t = raw.trim().toLowerCase();
  if (t === "") return emptyDefault;
  if (t === "n" || t === "no") return "no";
  if (t === "y" || t === "yes") return "yes";
  return "retry";
}

/** TTY first question. Empty is copy — the recommended path when JSONL exists. */
export function copyOrRecord(raw: string): "copy" | "record" | "retry" {
  const t = raw.trim().toLowerCase();
  if (t === "" || t === "copy" || t === "c") return "copy";
  if (t === "record" || t === "r") return "record";
  return "retry";
}

function parseTimeoutMs(raw: string): number | "empty" | "invalid" {
  const t = raw.trim();
  if (t === "") return "empty";
  if (!/^[0-9]+$/.test(t)) return "invalid";
  const n = Number.parseInt(t, 10);
  if (!Number.isFinite(n) || n <= 0) return "invalid";
  return n;
}

export type CaptureOutcome = "copy" | "record" | "cwd-skipped";

/**
 * Init's capture walk: copy or record, then client, home, and the project list
 * (or the typed folder). `facthouse settings` adds a directory with the same
 * walk from the client question on (`askMode: false`), so the two never ask
 * different questions. Writes `overlay.sources` when copy is chosen.
 */
export async function askCapture(
  io: InitIo,
  deps: InitWizardDeps,
  overlay: InitOverlay,
  opts: { askMode?: boolean } = {},
): Promise<CaptureOutcome> {
  for (; opts.askMode !== false;) {
    const choice = copyOrRecord(await io.question(INIT_PROMPTS.capture));
    if (choice === "retry") continue;
    if (choice === "record") return "record";
    break;
  }
  const quiet = opts.askMode === false;

  let kind: CaptureSourceKind;
  for (;;) {
    const raw = (await io.question(INIT_PROMPTS.kind)).trim().toLowerCase();
    const chosen = raw === "" ? "claude-code" : raw;
    if (isCaptureSourceKind(chosen)) {
      kind = chosen;
      break;
    }
    io.write(INIT_PROMPTS.unknownKind());
  }

  const homeDefault = defaultHomeForKind(kind, deps.env ?? {});
  let home = homeDefault;
  for (;;) {
    const homeRaw = (await io.question(INIT_PROMPTS.home(homeDefault))).trim();
    if (homeRaw === "") break;
    if (!acceptTypedPath(homeRaw, deps.exists)) {
      io.write(INIT_PROMPTS.notAPath);
      continue;
    }
    home = homeRaw;
    break;
  }
  const homeAbs = resolveUserPath(home);
  const homeOk = deps.exists(homeAbs);
  if (!homeOk) io.write(INIT_PROMPTS.homeMissing(home));

  let listing: ProjectListing | null = null;
  const listClient = PROJECT_LIST_CLIENTS[kind];
  if (homeOk && deps.listProjects && listClient) {
    // The list can take a few seconds on a large home.
    io.write(INIT_PROMPTS.projectsReading(listClient));
    try {
      listing = deps.listProjects(kind, homeAbs, { terminalCwd: deps.cwd() });
    } catch {
      listing = null;
    }
    if (listing && listing.rows.length === 0) {
      // Logs, but every one an automated run: say so before the typed
      // question, which would otherwise look like there was nothing there.
      if (listing.automatedRuns > 0) {
        io.write(INIT_PROMPTS.projectsOnlyAutomated(listing.automatedRuns, listClient));
      }
      listing = null;
    }
  }
  if (listing) {
    const scope = await askWholeHome(io, listing);
    if (scope === "skip") {
      // Settings' "add" says "Nothing added" itself; copy is not turned off.
      if (!quiet) io.write(INIT_PROMPTS.wholeHomeSkip);
      return "cwd-skipped";
    }
    if (scope === "all") {
      // No cwd: every project in the home, and any started later.
      overlay.sources = [{ kind, home }];
      if (!quiet) io.write(INIT_PROMPTS.wholeHomeChosen(home));
      return "copy";
    }
    return await askProjectPick(io, deps, overlay, { kind, home, homeAbs, listing, quiet });
  }

  let cwdRaw: string;
  for (;;) {
    cwdRaw = (await io.question(INIT_PROMPTS.cwd(deps.cwd()))).trim();
    if (
      cwdRaw === "" ||
      cwdRaw === "-" ||
      cwdRaw.toLowerCase() === "skip" ||
      acceptTypedPath(cwdRaw, deps.exists)
    ) {
      break;
    }
    io.write(INIT_PROMPTS.notAPath);
  }
  const stored = storeCwdAnswer(cwdRaw, deps.cwd());
  if (stored === "skip") {
    if (!quiet) io.write(INIT_PROMPTS.cwdSkip);
    return "cwd-skipped";
  }
  overlay.sources = [typedCwdSource(io, deps, { kind, home, homeAbs, homeOk }, stored)];
  return "copy";
}

/**
 * Whole home or choose: what was found, one line on what goes where, then
 * Y (every project, now and later), pick (the numbered list) or n (copy off).
 */
async function askWholeHome(
  io: InitIo,
  listing: ProjectListing,
): Promise<"all" | "pick" | "skip"> {
  io.write(formatProjectPreview(listing));
  io.write(INIT_PROMPTS.wholeHomeOneStore);
  for (;;) {
    const answer = (await io.question(INIT_PROMPTS.wholeHomeAsk)).trim().toLowerCase();
    if (answer === "" || answer === "y" || answer === "yes" || answer === "all") return "all";
    if (answer === "pick" || answer === "p") return "pick";
    if (answer === "n" || answer === "no" || answer === "skip" || answer === "-") return "skip";
    io.write(INIT_PROMPTS.wholeHomeInvalid);
  }
}

/**
 * The project list: pick rows by number, `all`, a typed folder, or skip.
 * Enter is the terminal folder: its row (always row 1) when it has logs,
 * otherwise the folder itself, as the typed question has always meant.
 */
async function askProjectPick(
  io: InitIo,
  deps: InitWizardDeps,
  overlay: InitOverlay,
  ctx: {
    kind: CaptureSourceKind;
    home: string;
    homeAbs: string;
    listing: ProjectListing;
    /** Settings' "add": no "leaving copy off" line on a skip. */
    quiet?: boolean;
  },
): Promise<CaptureOutcome> {
  const { kind, home, homeAbs, listing, quiet } = ctx;
  const client = PROJECT_LIST_CLIENTS[kind] ?? kind;
  io.write(formatProjectList(client, home, listing));
  const terminalListed = listing.rows[0]?.isTerminal === true;
  const shownDefault = terminalListed ? "1" : deps.cwd();
  if (!terminalListed) {
    io.write(
      listing.terminalAutomated
        ? INIT_PROMPTS.projectsThisFolderAutomated(deps.cwd(), client)
        : INIT_PROMPTS.projectsThisFolderNoLogs(deps.cwd(), client),
    );
  }
  // Numbers address the rows on screen; `all` is the whole home.
  const shownRows = Math.min(listing.rows.length, PROJECT_LIST_MAX_ROWS);

  for (;;) {
    const pick = parseProjectPick(
      await io.question(INIT_PROMPTS.projectsPick(shownDefault)),
      shownRows,
    );
    if (pick.kind === "invalid") {
      io.write(INIT_PROMPTS.projectsPickInvalid);
      continue;
    }
    if (pick.kind === "skip") {
      if (!quiet) io.write(INIT_PROMPTS.cwdSkip);
      return "cwd-skipped";
    }
    let rows: ProjectRow[];
    if (pick.kind === "all") {
      // One meaning for "all": the whole home, as Y at the question before.
      overlay.sources = [{ kind, home }];
      if (!quiet) io.write(INIT_PROMPTS.wholeHomeChosen(home));
      return "copy";
    } else if (pick.kind === "rows") {
      rows = pick.rows.map((n) => listing.rows[n - 1]!);
    } else if (pick.kind === "default" && terminalListed) {
      rows = [listing.rows[0]!];
    } else {
      const raw = pick.kind === "path" ? pick.raw : "";
      if (raw !== "" && !acceptTypedPath(raw, deps.exists)) {
        io.write(INIT_PROMPTS.notAPath);
        continue;
      }
      const stored = storeCwdAnswer(raw, deps.cwd());
      if (stored === "skip") {
        if (!quiet) io.write(INIT_PROMPTS.cwdSkip);
        return "cwd-skipped";
      }
      overlay.sources = [
        typedCwdSource(io, deps, { kind, home, homeAbs, homeOk: true }, stored),
      ];
      return "copy";
    }
    overlay.sources = rows.flatMap((row) =>
      row.cwds.map((cwd) => ({ kind, home, cwd })),
    );
    if (!quiet) io.write(INIT_PROMPTS.projectsChosen(rows.map(projectChosenLabel)));
    return "copy";
  }
}

/** A typed or default folder: the hints the typed question always gave. */
function typedCwdSource(
  io: InitIo,
  deps: InitWizardDeps,
  ctx: { kind: CaptureSourceKind; home: string; homeAbs: string; homeOk: boolean },
  stored: string,
): CaptureSource {
  const { kind, home, homeAbs, homeOk } = ctx;
  if (shouldHintGitBashCwd(stored, deps.platform())) {
    io.write(INIT_PROMPTS.gitBashCwdHint(stored, encodeProjectDir(stored)));
  }

  if (homeOk) {
    // Each client's own layout and encoding — the adapter's, not a second one.
    // A long Grok cwd is the slug-hash name from encodeGrokSessionDir.
    const grok = kind === "grok" ? grokGroupNames(stored) : null;
    const { root, names } = grok
      ? { root: path.join(homeAbs, "sessions"), names: grok.names }
      : {
          root: path.join(homeAbs, "projects"),
          names: [kind === "cursor" ? encodeCursorProjectDir(stored) : encodeProjectDir(stored)],
        };
    if (!names.some((name) => deps.exists(path.join(root, name)))) {
      io.write(INIT_PROMPTS.projectGroupMissing(home, stored, names[0] ?? stored));
    }
  }
  return { kind, home, cwd: stored };
}

async function askSearch(io: InitIo, overlay: InitOverlay): Promise<void> {
  for (;;) {
    const raw = (await io.question(INIT_PROMPTS.embedding)).trim().toLowerCase();
    if (raw === "" || raw === "off" || raw === "none" || raw === "n") return;
    if (raw === "ollama") {
      overlay.embeddingProvider = "ollama";
      return;
    }
    if (raw === "voyage") {
      overlay.embeddingProvider = "voyage";
      return;
    }
  }
}

/**
 * Extra knobs after More settings? Y, or the whole `facthouse settings` walk.
 * Walk MORE_SETTING_IDS — add a case here, not a question in index.ts.
 * Empty table: init writes URL/on_fail on empty; settings omits.
 */
export async function askMoreSettings(
  io: InitIo,
  overlay: InitOverlay,
  deps: InitWizardDeps,
  opts: { gate: boolean; shown: MoreShown },
): Promise<void> {
  if (opts.gate) {
    for (;;) {
      const yn = yesNo(await io.question(INIT_PROMPTS.more));
      if (yn === "retry") continue;
      if (yn === "no") return;
      break;
    }
    await askSearch(io, overlay);
  }

  const shown = opts.shown;
  const initEmpty = opts.gate;

  for (const id of MORE_SETTING_IDS) {
    if (initEmpty && !walksOnInitMore(id)) {
      continue;
    }
    switch (id) {
      case "cliModel": {
        const modelRaw = (
          await io.question(INIT_PROMPTS.moreCliModel(shown.cliModel))
        ).trim();
        if (modelRaw !== "") overlay.cliModel = modelRaw;
        break;
      }
      case "cliIntegrateModel": {
        const shownIntegrate = shown.cliIntegrateModel;
        const raw = (
          await io.question(INIT_PROMPTS.moreCliIntegrateModel(shownIntegrate))
        ).trim();
        if (raw !== "") overlay.cliIntegrateModel = raw;
        break;
      }
      case "cliTimeoutMs": {
        for (;;) {
          const parsed = parseTimeoutMs(
            await io.question(
              INIT_PROMPTS.moreCliTimeout(String(shown.cliTimeoutMs)),
            ),
          );
          if (parsed === "empty") break;
          if (parsed === "invalid") {
            io.write(INIT_PROMPTS.moreCliTimeoutInvalid);
            continue;
          }
          overlay.cliTimeoutMs = parsed;
          break;
        }
        break;
      }
      case "httpExtract": {
        const emptyDefault = shown.httpExtract ? "yes" : "no";
        const bracket = shown.httpExtract ? "Y" : "N";
        for (;;) {
          const yn = yesNo(
            await io.question(INIT_PROMPTS.moreHttpExtract(bracket)),
            emptyDefault,
          );
          if (yn === "retry") continue;
          overlay.httpExtract = yn === "yes";
          break;
        }
        break;
      }
      case "httpBaseUrl": {
        if (!overlay.httpExtract) break;
        const raw = (
          await io.question(INIT_PROMPTS.moreHttpBaseUrl(displayUrl(shown.httpBaseUrl)))
        ).trim();
        // Credentials are not supported in a model-host URL: dropped as typed.
        if (raw !== "") overlay.httpBaseUrl = requestUrl(raw);
        else if (initEmpty) overlay.httpBaseUrl = shown.httpBaseUrl;
        break;
      }
      case "httpModel": {
        if (!overlay.httpExtract) break;
        const probeBase = overlay.httpBaseUrl ?? shown.httpBaseUrl;
        let ids: string[] = [];
        if (deps.probeHttp) {
          const probed = await deps.probeHttp(probeBase);
          ids = probed.ok ? probed.ids : [];
        }
        const survey = await surveyLocalModels(io, deps.ollama, probeBase, ids);
        const listed = survey.chat;
        const raw = (
          await io.question(INIT_PROMPTS.moreHttpModel(shown.httpModel, listed))
        ).trim();
        if (raw !== "") overlay.httpModel = raw;
        else if (!shown.httpExtract && listed.length === 1) {
          overlay.httpModel = listed[0];
        }
        const chosen = overlay.httpModel ?? shown.httpModel;
        if (chosen) {
          await checkChosenLocalModel(io, deps.ollama, probeBase, chosen, survey, deps.platform());
        }
        break;
      }
      case "extractRead": {
        // A value the file holds that is not a scope: say so; Enter rewrites it.
        if (shown.extractReadUnknown !== undefined) {
          io.write(INIT_PROMPTS.moreExtractReadUnknown(shown.extractReadUnknown, shown.extractRead));
        }
        for (;;) {
          const raw = (await io.question(INIT_PROMPTS.moreExtractRead(shown.extractRead)))
            .trim()
            .toLowerCase();
          // Enter keeps it (the write omits a value the file already holds),
          // except an unknown value, which Enter replaces with the shown one.
          if (raw === "") {
            if (shown.extractReadUnknown !== undefined) overlay.extractRead = shown.extractRead;
            break;
          }
          if (isReadScope(raw)) {
            overlay.extractRead = raw;
            break;
          }
          io.write(INIT_PROMPTS.moreExtractReadInvalid);
        }
        break;
      }
      case "httpExtractOnFail": {
        if (!overlay.httpExtract) break;
        const onFailShown = !shown.httpExtract ? "cli" : shown.httpExtractOnFail;
        for (;;) {
          const raw = (
            await io.question(INIT_PROMPTS.moreHttpOnFail(onFailShown))
          )
            .trim()
            .toLowerCase();
          if (raw === "") {
            if (initEmpty) overlay.httpExtractOnFail = "cli";
            break;
          }
          if (isStageOnFail(raw)) {
            overlay.httpExtractOnFail = raw;
            break;
          }
          io.write(INIT_PROMPTS.moreHttpOnFailInvalid);
        }
        break;
      }
      default: {
        const _exhaustive: never = id;
        void _exhaustive;
      }
    }
  }
}

export async function collectInitAnswers(
  io: InitIo,
  seed: InitWizardSeed,
  deps: InitWizardDeps = defaultInitWizardDeps,
): Promise<InitWizardResult> {
  const seedExists = deps.exists(path.join(seed.dataDir, CONFIG_FILENAME));

  if (!io.isTTY) {
    return {
      dataDir: seed.dataDir,
      overlay: {},
      writeConfig: !seedExists || seed.force,
      captureAskedAndEmpty: false,
      captureSkippedCwd: false,
    };
  }

  if (willAskQuestions(seed, seedExists)) io.write(INIT_PROMPTS.intro);

  let dataDir = seed.dataDir;
  if (!seed.dataDirLocked) {
    for (;;) {
      const raw = (await io.question(INIT_PROMPTS.dataDir(seed.dataDir))).trim();
      if (raw === "") {
        dataDir = seed.dataDir;
        break;
      }
      if (!acceptTypedPath(raw, deps.exists)) {
        io.write(INIT_PROMPTS.notAPath);
        continue;
      }
      dataDir = resolveUserPath(raw);
      break;
    }
  }

  const chosenExists = deps.exists(path.join(dataDir, CONFIG_FILENAME));
  const willWrite = !chosenExists || seed.force;
  if (!willWrite) {
    return {
      dataDir,
      overlay: {},
      writeConfig: false,
      captureAskedAndEmpty: false,
      captureSkippedCwd: false,
    };
  }

  const overlay: InitOverlay = {};
  const captureOutcome = await askCapture(io, deps, overlay);
  await askMoreSettings(io, overlay, deps, {
    gate: true,
    shown: SHIPPED_MORE_SHOWN,
  });

  return {
    dataDir,
    overlay,
    writeConfig: true,
    captureAskedAndEmpty: captureOutcome !== "copy",
    captureSkippedCwd: captureOutcome === "cwd-skipped",
  };
}
