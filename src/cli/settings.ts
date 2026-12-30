/**
 * `facthouse settings` — merge More knobs into an existing config.json.
 *
 * Does not create a store, open a database, or reset the file. Missing or
 * malformed JSON is refused. `--json` / non-TTY dump and do not write.
 * `--web` serves a loopback page. Init `--yes` is not a settings flag.
 */

import { displayUrl } from "../redact-url.js";
import path from "node:path";
import {
  CONFIG_FILENAME,
  ConfigDocumentError,
  defaultServerConfig,
  mergeConfig,
  readConfigDocument,
  writeConfigDocument,
  honourLegacyConfigKeys,
} from "../config.js";
import { isCaptureSourceKind, type CaptureSource, type ServerConfig } from "../types/config.js";
import { expandTilde, resolveUserPath } from "../paths.js";
import { resolveSources } from "../sources/resolve.js";
import {
  INIT_PROMPTS,
  MORE_SETTING_IDS,
  SETTINGS_PROMPTS,
  moreShownFromConfig,
  patchConfigDocument,
  promptLabel,
  type InitOverlay,
  type MoreShown,
  type OverlayWrittenPath,
} from "./init-knobs.js";
import {
  askCapture,
  askMoreSettings,
  defaultInitWizardDeps,
  silentInitIo,
  type InitIo,
  type InitWizardDeps,
} from "./init-wizard.js";
import { collectSettingsWebAnswers } from "./web.js";
import { resolveIntegrateBatchFacts } from "../intelligence/steps.js";

export interface RunSettingsOpts {
  dataDir: string;
  json: boolean;
  stdinIsTTY: boolean;
  web?: boolean;
  io?: InitIo;
  probeHttp?: InitWizardDeps["probeHttp"];
  /** Ollama model check for the local-model question; omit in tests that do not script it. */
  ollama?: InitWizardDeps["ollama"];
  /** Tests: the init walk's deps for "add a directory" (project list, cwd, exists). */
  wizardDeps?: Partial<InitWizardDeps>;
  readDocument?: (dir: string) => Record<string, unknown>;
  writeDocument?: (dir: string, doc: Record<string, unknown>) => void;
  stdout?: { write(chunk: string): void };
  stderr?: { write(chunk: string): void };
}

function moreDumpJson(shown: MoreShown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const id of MORE_SETTING_IDS) {
    switch (id) {
      case "cliModel":
        out.cliModel = shown.cliModel;
        break;
      case "cliIntegrateModel":
        out.cliIntegrateModel = shown.cliIntegrateModel;
        break;
      case "cliTimeoutMs":
        out.cliTimeoutMs = shown.cliTimeoutMs;
        break;
      case "httpExtract":
        out.httpExtract = shown.httpExtract;
        break;
      case "httpBaseUrl":
        out.httpBaseUrl = shown.httpBaseUrl;
        break;
      case "httpModel":
        out.httpModel = shown.httpModel === "" ? null : shown.httpModel;
        break;
      case "extractRead":
        out.extractRead = shown.extractRead;
        break;
      case "httpExtractOnFail":
        out.httpExtractOnFail = shown.httpExtractOnFail;
        break;
      default: {
        const _exhaustive: never = id;
        void _exhaustive;
      }
    }
  }
  return out;
}

function moreDumpLines(shown: MoreShown): string[] {
  const lines: string[] = [];
  for (const id of MORE_SETTING_IDS) {
    switch (id) {
      case "cliModel":
        lines.push(
          `${promptLabel(INIT_PROMPTS.moreCliModel(""))}: ${shown.cliModel}`,
        );
        break;
      case "cliIntegrateModel":
        lines.push(
          `${promptLabel(INIT_PROMPTS.moreCliIntegrateModel(""))}: ${shown.cliIntegrateModel}`,
        );
        break;
      case "cliTimeoutMs":
        lines.push(
          `${promptLabel(INIT_PROMPTS.moreCliTimeout(""))}: ${shown.cliTimeoutMs}`,
        );
        break;
      case "httpExtract":
        lines.push(`Local extract: ${shown.httpExtract ? "yes" : "no"}`);
        break;
      case "httpBaseUrl":
        lines.push(`Host URL: ${displayUrl(shown.httpBaseUrl)}`);
        break;
      case "httpModel":
        lines.push(`Local chat model: ${shown.httpModel || "(unset)"}`);
        break;
      case "extractRead":
        lines.push(`${promptLabel(INIT_PROMPTS.moreExtractRead(""))}: ${shown.extractRead}`);
        break;
      case "httpExtractOnFail":
        lines.push(`Extract on-fail: ${shown.httpExtractOnFail}`);
        break;
      default: {
        const _exhaustive: never = id;
        void _exhaustive;
      }
    }
  }
  return lines;
}

function shownFromDocument(doc: Record<string, unknown>): MoreShown {
  // The on-disk document is patched, never re-rendered, so the legacy key is
  // honoured on a copy for display; the patch path migrates it on write.
  const merged = mergeConfig(
    defaultServerConfig(),
    honourLegacyConfigKeys(structuredClone(doc)),
  ) as ServerConfig;
  return moreShownFromConfig(merged, {});
}

function writeLine(stream: { write(chunk: string): void }, text: string): void {
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

export async function runSettings(opts: RunSettingsOpts): Promise<number> {
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const readDocument = opts.readDocument ?? readConfigDocument;
  const configPath = path.join(opts.dataDir, CONFIG_FILENAME);

  let doc: Record<string, unknown>;
  try {
    doc = readDocument(opts.dataDir);
  } catch (err) {
    if (err instanceof ConfigDocumentError) {
      if (err.code === "missing") {
        writeLine(stderr, SETTINGS_PROMPTS.missing(opts.dataDir));
      } else if (err.code === "malformed") {
        writeLine(stderr, SETTINGS_PROMPTS.malformed);
      } else {
        writeLine(stderr, SETTINGS_PROMPTS.notObject);
      }
      return 1;
    }
    throw err;
  }

  const shown = shownFromDocument(doc);
  if (opts.web) {
    const overlay = await collectSettingsWebAnswers({ shown, stdout });
    return writeOverlay(opts, doc, overlay, stdout, stderr, configPath);
  }
  const dumpOnly = opts.json || !opts.stdinIsTTY;

  if (dumpOnly) {
    if (opts.json) {
      writeLine(
        stdout,
        JSON.stringify(
          {
            data_dir: opts.dataDir,
            sources: doc.sources ?? [],
            more: moreDumpJson(shown),
            // Advanced keys this walk does not ask: shown resolved (omitted = default).
            integrate: integrateDumpJson(doc),
          },
          null,
          2,
        ),
      );
    } else {
      for (const line of sourceListLines(doc.sources)) writeLine(stdout, line);
      const homes = listedHomes(doc.sources);
      if (homes.length > 1) writeLine(stdout, SETTINGS_PROMPTS.sourcesCombined(homes));
      for (const line of moreDumpLines(shown)) writeLine(stdout, line);
      writeLine(stdout, SETTINGS_PROMPTS.needTty);
    }
    return 0;
  }

  const io = opts.io ?? silentInitIo();
  writeLine(stdout, SETTINGS_PROMPTS.intro(opts.dataDir));
  const deps: InitWizardDeps = {
    ...defaultInitWizardDeps,
    ...opts.wizardDeps,
    probeHttp: opts.probeHttp,
    ollama: opts.ollama,
  };
  const overlay: InitOverlay = {};
  const current = currentSources(doc.sources, stderr);
  if (current !== null) {
    overlay.sources = await askSourcesEdit(io, deps, current);
  }
  await askMoreSettings(io, overlay, deps, { gate: false, shown });

  return writeOverlay(opts, doc, overlay, stdout, stderr, configPath);
}

async function writeOverlay(
  opts: RunSettingsOpts,
  doc: Record<string, unknown>,
  overlay: InitOverlay,
  stdout: { write(chunk: string): void },
  stderr: { write(chunk: string): void },
  configPath: string,
): Promise<number> {
  const writeDocument = opts.writeDocument ?? writeConfigDocument;
  const { next, written } = patchConfigDocument(doc, overlay);
  const same =
    JSON.stringify(next, null, 2) + "\n" ===
    JSON.stringify(doc, null, 2) + "\n";
  if (same) {
    writeLine(stdout, SETTINGS_PROMPTS.noChanges);
    return 0;
  }

  try {
    writeDocument(opts.dataDir, next);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EACCES") {
      writeLine(stderr, SETTINGS_PROMPTS.eacces(configPath));
      return 1;
    }
    throw err;
  }

  writeLine(
    stdout,
    SETTINGS_PROMPTS.wrote(written as OverlayWrittenPath[], configPath),
  );
  return 0;
}

/** The stored list, or null (with the reason on stderr) when it does not parse. */
function currentSources(
  raw: unknown,
  stderr: { write(chunk: string): void },
): CaptureSource[] | null {
  try {
    resolveSources(raw);
  } catch (err) {
    writeLine(stderr, err instanceof Error ? err.message : String(err));
    return null;
  }
  return Array.isArray(raw) ? (raw as CaptureSource[]).map((s) => ({ ...s })) : [];
}

/**
 * An entry the list can show and compare: kind and home as strings. A
 * hand-edited config.json can hold anything; the dump prints it, never
 * crashes on it (the terminal walk refuses such a list before it starts).
 */
function isListable(raw: unknown): raw is CaptureSource {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const entry = raw as Record<string, unknown>;
  return (
    isCaptureSourceKind(entry.kind) &&
    typeof entry.home === "string" &&
    (entry.cwd === undefined || typeof entry.cwd === "string")
  );
}

/** Keys beyond kind, home and cwd, set by hand (e.g. include_automated). */
function handSetKeys(source: CaptureSource): string[] {
  return Object.keys(source).filter((k) => k !== "kind" && k !== "home" && k !== "cwd");
}

function sourceListLines(raw: unknown): string[] {
  const list = Array.isArray(raw) ? (raw as unknown[]) : [];
  if (list.length === 0) return [SETTINGS_PROMPTS.sourcesNone];
  return [
    SETTINGS_PROMPTS.sourcesHeader(list.length),
    ...list.map((s, i) =>
      isListable(s)
        ? SETTINGS_PROMPTS.sourceLine(i + 1, s.kind, s.home, s.cwd)
        : SETTINGS_PROMPTS.sourceLineInvalid(i + 1),
    ),
  ];
}

/** The combined line's directories, from the entries that name one. */
function listedHomes(raw: unknown): string[] {
  return Array.isArray(raw) ? distinctHomes(raw.filter(isListable)) : [];
}

function caseless(): boolean {
  return process.platform === "win32" || process.platform === "darwin";
}

/**
 * A path as a comparison key: no trailing separator; case folded where the
 * file system ignores it. A Windows drive path ignores case wherever it is
 * read (a config written on Windows may be read on Linux), so it is folded
 * by its form, and kept verbatim (not resolved against this machine).
 */
function pathKey(p: string): string {
  const expanded = expandTilde(p.trim());
  if (/^[A-Za-z]:[\\/]/.test(expanded)) {
    return expanded.replace(/\//g, "\\").replace(/[\\]+$/, "").toLowerCase();
  }
  const resolved = resolveUserPath(expanded).replace(/[\\/]+$/, "");
  return caseless() ? resolved.toLowerCase() : resolved;
}

function homeKey(source: CaptureSource): string {
  return `${source.kind}\0${pathKey(source.home)}`;
}

function sameSource(a: CaptureSource, b: CaptureSource): boolean {
  if (homeKey(a) !== homeKey(b)) return false;
  const cwd = (s: CaptureSource) => (s.cwd ? pathKey(s.cwd) : "");
  return cwd(a) === cwd(b);
}

/** A project of a home whose every project is already copied (a whole-home entry). */
function coveredByWholeHome(candidate: CaptureSource, list: readonly CaptureSource[]): boolean {
  return (
    candidate.cwd !== undefined &&
    list.some((s) => s.cwd === undefined && homeKey(s) === homeKey(candidate))
  );
}

/** One entry per client directory (kind + home), for the combined-stores line. */
export function distinctHomes(list: readonly CaptureSource[]): string[] {
  const seen = new Map<string, string>();
  for (const source of list) {
    const key = homeKey(source);
    if (!seen.has(key)) seen.set(key, source.home);
  }
  return [...seen.values()];
}

/** The list, then the combined line whenever it holds more than one client directory. */
function writeSourceList(io: InitIo, list: readonly CaptureSource[]): void {
  for (const line of sourceListLines(list)) io.write(line);
  const homes = distinctHomes(list);
  if (homes.length > 1) io.write(SETTINGS_PROMPTS.sourcesCombined(homes));
}

/**
 * The one sources question in `facthouse settings`: keep, add (init's own
 * capture walk from the client question on), or remove one. Returns the new
 * list; unchanged when the answer is keep.
 */
export async function askSourcesEdit(
  io: InitIo,
  deps: InitWizardDeps,
  current: readonly CaptureSource[],
): Promise<CaptureSource[]> {
  let list = [...current];
  let showList = true;
  for (;;) {
    if (showList) writeSourceList(io, list);
    showList = true;
    const ask = list.length === 0 ? SETTINGS_PROMPTS.sourcesAskEmpty : SETTINGS_PROMPTS.sourcesAsk;
    const raw = (await io.question(ask)).trim().toLowerCase();
    if (raw === "" || raw === "keep") return list;
    if (raw === "add") {
      const wasEmpty = list.length === 0;
      const added: InitOverlay = {};
      const outcome = await askCapture(io, deps, added, { askMode: false });
      const picked = outcome === "copy" ? added.sources ?? [] : [];
      if (picked.length === 0) {
        io.write(SETTINGS_PROMPTS.sourceNothingAdded);
        continue;
      }
      const covered = picked.filter((p) => coveredByWholeHome(p, list));
      const fresh = picked.filter(
        (p) => !list.some((s) => sameSource(p, s)) && !coveredByWholeHome(p, list),
      );
      if (fresh.length === 0) {
        io.write(
          covered.length > 0
            ? SETTINGS_PROMPTS.sourceCovered(covered[0]!.home)
            : SETTINGS_PROMPTS.sourceAlready,
        );
        continue;
      }
      // A whole home makes its project entries redundant: replace them.
      // A whole home makes that home's plain project entries redundant:
      // replace them. An entry with a hand-set key (include_automated, …) is
      // kept: the key must not silently vanish or spread to the whole home.
      const whole = fresh.find((f) => f.cwd === undefined);
      const underWhole = whole ? list.filter((s) => coveredByWholeHome(s, [whole])) : [];
      const replaced = underWhole.filter((s) => handSetKeys(s).length === 0);
      for (const kept of underWhole.filter((s) => handSetKeys(s).length > 0)) {
        io.write(SETTINGS_PROMPTS.sourceKeptHandSet(kept.cwd ?? kept.home, handSetKeys(kept)));
      }
      if (replaced.length > 0) {
        list = list.filter((s) => !replaced.includes(s));
        io.write(SETTINGS_PROMPTS.sourcesReplaced(whole!.home, replaced.length));
      }
      list = [...list, ...fresh];
      if (wasEmpty) io.write(INIT_PROMPTS.mixCopyRecord);
      continue;
    }
    const remove = /^remove\s+([0-9]+)$/.exec(raw);
    if (remove && list.length > 0) {
      const index = Number.parseInt(remove[1]!, 10);
      if (index >= 1 && index <= list.length) {
        list = list.filter((_, i) => i !== index - 1);
        io.write(SETTINGS_PROMPTS.sourceRemoved(index));
        if (list.length === 0) {
          // "Copy is now off" already says there is nothing to list.
          io.write(SETTINGS_PROMPTS.sourcesNowOff);
          showList = false;
        }
        continue;
      }
    }
    io.write(SETTINGS_PROMPTS.sourcesAskInvalid);
  }
}

/**
 * The `integrate` block as the engine resolves it: each key's value in
 * force (omitted or invalid = its default). Hand-edited in config.json;
 * the settings walk does not ask it.
 */
export function integrateDumpJson(doc: Record<string, unknown>): { batch_facts: number } {
  const block = doc.integrate;
  const raw = block && typeof block === "object" ? (block as Record<string, unknown>).batch_facts : undefined;
  return { batch_facts: resolveIntegrateBatchFacts(raw) };
}
