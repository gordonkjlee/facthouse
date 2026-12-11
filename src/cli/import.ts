/**
 * `facthouse import --from <dir>` — copy a client directory into the store
 * once. Lines into D only: no model call, nothing saved in config.json, so the
 * directory is never walked again unless it is also a copy source. Running the
 * same import again copies only what is new (progress is keyed by
 * conversation), so a stopped import resumes by running it again.
 */

import type { Db } from "../db/connection.js";
import { CLI_NAME, storeCommand } from "../identity.js";
import type { CaptureSourceKind } from "../types/config.js";
import { importDirectory, resolveImportTarget, type ImportTarget } from "../sources/import.js";
import type { CopyWalkResult } from "../sources/copy.js";
import { parseHistoricExtract } from "./init-backfill.js";
import { INIT_PROMPTS, KIND_LABEL } from "./init-knobs.js";
import { createLiveRegion, formatClock, renderProgressLine } from "./progress-screen.js";

/** "Claude Code, Cursor or Grok Build", from the one label map. */
function clientNames(): string {
  const names = Object.values(KIND_LABEL);
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;
}

/** Every string `import` prints. One definition; tests read these. */
export const IMPORT_PROMPTS = {
  usage: `Usage: ${CLI_NAME} import --from <dir> [--kind <client>] [--since <N>d] [--json] [--data <store>]`,
  intro: (kind: CaptureSourceKind, from: string, dataDir: string) =>
    `Importing ${KIND_LABEL[kind]} conversations from ${from} into ${dataDir}.`,
  once:
    "This copies them once. Nothing is saved in config.json, so this directory is not read again.",
  since: "How much history? all, or the last days, e.g. 30d [all]: ",
  sinceInvalid: "Type all, or a number of days such as 30d.",
  sinceFlagInvalid: (raw: string) =>
    `--since takes a number of days such as 30d (got ${JSON.stringify(raw)}).`,
  label: "Copying conversations",
  missing: (from: string) => `No directory at ${from}.`,
  store: (from: string) =>
    `${from} is a Facthouse store, not a client directory. Point --from at a client's own directory, e.g. ~/.claude.`,
  empty: (from: string) =>
    `No ${clientNames()} conversations found in ${from} (looked for projects/ and sessions/).`,
  projectFolder: (parent: string) =>
    `That looks like one project's folder. Import the client directory above it: ${parent}`,
  ambiguous: (from: string, kinds: readonly CaptureSourceKind[]) =>
    `${from} has conversations from more than one client (${kinds.join(", ")}). Pass --kind.`,
  nothingInWindow: (days: number) =>
    `No conversation changed in the last ${days} day(s). Nothing copied.`,
  done: (r: CopyWalkResult) =>
    `Copied ${plural(r.events_inserted, "line", "lines")} from ${plural(r.files_done, "conversation", "conversations")}` +
    (r.files_unchanged > 0 ? ` (${r.files_unchanged.toLocaleString("en-GB")} had nothing new).` : "."),
  next: (dataDir: string) =>
    `To turn them into knowledge: ${storeCommand("consolidate --all", dataDir)}`,
  stopped: (done: number, total: number) =>
    `Stopped after ${done.toLocaleString("en-GB")} of ${plural(total, "conversation", "conversations")}. ` +
    "What was copied is kept; run the same command again to continue.",
} as const;

/** `30d` → 30; anything else null. */
export function parseSinceDays(raw: string): number | null {
  const choice = parseHistoricExtract(raw);
  return choice.kind === "days" ? choice.days : null;
}

export interface ImportIo {
  isTTY: boolean;
  question(prompt: string): Promise<string>;
  out: { write(chunk: string): void; columns?: number };
  err: { write(chunk: string): void };
}

export interface RunImportOpts {
  from: string;
  dataDir: string;
  kind?: CaptureSourceKind;
  /** `--since` as typed; undefined asks on a terminal, all otherwise. */
  since?: string;
  json: boolean;
  io: ImportIo;
  withDb: <T>(fn: (db: Db) => Promise<T>) => Promise<T>;
  now?: () => number;
  stopped?: () => boolean;
  /** Tests: detection and file times. */
  target?: (from: string, dataDir: string, kind?: CaptureSourceKind) => ImportTarget;
  mtimeMs?: (filePath: string) => number;
}

function line(stream: { write(chunk: string): void }, text: string): void {
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

/** Exit code: 0 done, 1 refused, 130 stopped. */
export async function runImport(opts: RunImportOpts): Promise<number> {
  const { io } = opts;
  const now = opts.now ?? Date.now;
  const resolveTarget =
    opts.target ??
    ((from: string, dataDir: string, kind?: CaptureSourceKind) =>
      resolveImportTarget({ dir: from, dataDir, kind }));

  let days: number | null = null;
  if (opts.since !== undefined && opts.since !== "all") {
    days = parseSinceDays(opts.since);
    if (days === null) {
      line(io.err, IMPORT_PROMPTS.sinceFlagInvalid(opts.since));
      return 1;
    }
  }

  const target = resolveTarget(opts.from, opts.dataDir, opts.kind);
  if (target.kind !== "ok") {
    if (target.kind === "missing") line(io.err, IMPORT_PROMPTS.missing(opts.from));
    else if (target.kind === "store") line(io.err, IMPORT_PROMPTS.store(opts.from));
    else if (target.kind === "ambiguous") {
      line(io.err, IMPORT_PROMPTS.ambiguous(opts.from, target.kinds));
    } else {
      line(io.err, IMPORT_PROMPTS.empty(opts.from));
      if (target.projectFolderParent) {
        line(io.err, IMPORT_PROMPTS.projectFolder(target.projectFolderParent));
      }
    }
    return 1;
  }

  const chatty = !opts.json;
  if (chatty) {
    line(io.out, IMPORT_PROMPTS.intro(target.source.kind, target.source.home, opts.dataDir));
    line(io.out, IMPORT_PROMPTS.once);
  }
  if (opts.since === undefined && io.isTTY && !opts.json) {
    for (;;) {
      const raw = (await io.question(IMPORT_PROMPTS.since)).trim().toLowerCase();
      if (raw === "" || raw === "all") break;
      const parsed = parseSinceDays(raw);
      if (parsed !== null) {
        days = parsed;
        break;
      }
      line(io.out, IMPORT_PROMPTS.sinceInvalid);
    }
  }

  const since = days === null ? undefined : new Date(now() - days * 24 * 60 * 60 * 1000);
  const started = now();
  const live =
    chatty && io.isTTY ? createLiveRegion(io.out as NodeJS.WriteStream) : null;
  let lastTenth = -1;
  const onFile = (done: number, total: number) => {
    if (!chatty) return;
    if (live) {
      live.paint(
        renderProgressLine(
          { label: IMPORT_PROMPTS.label, done, total, elapsedMs: now() - started, eta: null },
          live.columns(),
        ),
        null,
      );
      return;
    }
    const tenth = Math.floor((done / total) * 10);
    if (tenth > lastTenth) {
      lastTenth = tenth;
      line(io.out, INIT_PROMPTS.progressMilestone(IMPORT_PROMPTS.label, done, total));
    }
  };

  const result = await opts.withDb((db) =>
    importDirectory(db, target.source, {
      since,
      onFile,
      stopped: opts.stopped,
      mtimeMs: opts.mtimeMs,
    }),
  );
  live?.finish();

  if (opts.json) {
    line(
      io.out,
      JSON.stringify(
        {
          from: opts.from,
          kind: target.source.kind,
          since_days: days,
          conversations: result.files,
          conversations_copied: result.files_done,
          conversations_unchanged: result.files_unchanged,
          lines_inserted: result.events_inserted,
          lines_skipped: result.events_skipped,
          stopped: result.stopped,
          elapsed: formatClock(now() - started),
        },
        null,
        2,
      ),
    );
    return result.stopped ? 130 : 0;
  }

  if (result.stopped) {
    line(io.out, IMPORT_PROMPTS.stopped(result.files_done, result.files));
    return 130;
  }
  if (result.files === 0 && days !== null) {
    line(io.out, IMPORT_PROMPTS.nothingInWindow(days));
    return 0;
  }
  line(io.out, IMPORT_PROMPTS.done(result));
  if (result.events_inserted > 0) line(io.out, IMPORT_PROMPTS.next(opts.dataDir));
  return 0;
}
