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
import { EXTRACT_CAP_EVENTS } from "../intelligence/steps.js";
import { importDirectory, resolveImportTarget, type ImportTarget } from "../sources/import.js";
import type { CopyWalkResult } from "../sources/copy.js";
import { parseDays } from "./history-days.js";
import { INIT_PROMPTS, KIND_LABEL } from "./init-knobs.js";
import { createLiveRegion, formatClock, renderProgressLine } from "./progress-screen.js";
import { count } from "./plural.js";
import { DiskBudgetError } from "../db/disk-budget.js";

/** "Claude Code, Cursor or Grok Build", from the one label map. */
function clientNames(
  kinds: readonly CaptureSourceKind[] = Object.keys(KIND_LABEL) as CaptureSourceKind[],
  joiner: "or" | "and" = "or",
): string {
  const names = kinds.map((k) => KIND_LABEL[k]);
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} ${joiner} ${names[names.length - 1]}`;
}

/** Where each client keeps its conversations, under its own directory. */
const CLIENT_FOLDER: Record<CaptureSourceKind, string> = {
  "claude-code": "projects/",
  cursor: "projects/*/agent-transcripts/",
  grok: "sessions/",
};

/** "(12 had nothing new; 3 automated runs skipped)" — empty when both are 0. */
function asides(r: CopyWalkResult, withNothingNew: boolean): string {
  const parts: string[] = [];
  if (withNothingNew && r.files_unchanged > 0) {
    parts.push(`${r.files_unchanged.toLocaleString("en-GB")} had nothing new`);
  }
  if (r.automated_runs > 0) parts.push(`${count(r.automated_runs, "automated run", "automated runs")} skipped`);
  return parts.length > 0 ? ` (${parts.join("; ")})` : "";
}

/** " 2 could not be read — run it again to retry." — empty when none. */
function unreadSentence(unread: number): string {
  return unread > 0
    ? ` ${unread.toLocaleString("en-GB")} could not be read — run it again to retry.`
    : "";
}

/** Conversations that gave at least one new line. */
export function conversationsWithNewLines(r: CopyWalkResult): number {
  return Math.max(0, r.files_done - r.files_unchanged - r.automated_runs - r.files_unread);
}

/** Every string `import` prints. One definition; tests read these. */
export const IMPORT_PROMPTS = {
  usage: `Usage: ${CLI_NAME} import --from <dir> [--kind <client>] [--since <N>d] [--json] [--data <store>]`,
  intro: (kind: CaptureSourceKind, from: string, dataDir: string) =>
    `Importing ${KIND_LABEL[kind]} conversations from ${from} into ${dataDir}.`,
  ownership: "Import only your own conversations: the person typing in them is treated as you.",
  once: (dataDir: string) =>
    "This copies them once. Nothing is saved in config.json, so this directory is not read again " +
    `unless you add it in ${storeCommand("settings", dataDir)}.`,
  since: "How much history? all, or the last days, e.g. 30d [all]: ",
  sinceInvalid: "Type all, or a number of days up to 36,500 (100 years), such as 30d.",
  sinceFlagInvalid: (raw: string) =>
    `--since takes all or a number of days up to 36,500 (100 years), such as 30d (got ${JSON.stringify(raw)}).`,
  label: "Copying conversations",
  missing: (from: string) => `No directory at ${from}.`,
  same: (dir: string) =>
    `--from and --data are the same directory (${dir}). --data is the store to import into; --from is the client's own directory, e.g. ~/.claude.`,
  store: (from: string) =>
    `${from} is a Facthouse store, not a client directory. Point --from at a client's own directory, e.g. ~/.claude.`,
  empty: (from: string) =>
    `No ${clientNames()} conversations found in ${from} (looked for projects/ and sessions/).`,
  emptyKind: (from: string, kind: CaptureSourceKind) =>
    `No ${KIND_LABEL[kind]} conversations found in ${from} (looked in ${CLIENT_FOLDER[kind]}).`,
  otherKinds: (kinds: readonly CaptureSourceKind[]) =>
    `It has ${clientNames(kinds, "and")} conversations: pass --kind ${kinds.join(" or --kind ")}.`,
  projectFolder: (parent: string) =>
    `That looks like one project's folder. Import the client directory above it: ${parent}`,
  ambiguous: (from: string, kinds: readonly CaptureSourceKind[]) =>
    `${from} has conversations from more than one client (${clientNames(kinds, "and")}). Pass --kind ${kinds.join(" or --kind ")}.`,
  nothingInWindow: (days: number) =>
    `No conversation changed in the last ${count(days, "day", "days")}. Nothing copied.`,
  done: (r: CopyWalkResult) =>
    `Copied ${count(r.events_inserted, "line", "lines")} from ` +
    `${count(conversationsWithNewLines(r), "conversation", "conversations")}${asides(r, true)}.` +
    unreadSentence(r.files_unread),
  nothingNew: (r: CopyWalkResult) =>
    `Nothing new in ${count(r.files_done - r.files_unread, "conversation", "conversations")} read${asides(r, false)}` +
    (r.files_unread > 0
      ? `; ${r.files_unread.toLocaleString("en-GB")} could not be read — run it again to retry.`
      : "."),
  next: (dataDir: string) =>
    `To turn them into knowledge: ${storeCommand("consolidate --all", dataDir)}\n` +
    `Until then, Facthouse reads them up to ${EXTRACT_CAP_EVENTS} lines per run (on start, threshold and compaction), ` +
    "after lines already waiting and ahead of conversations copied later.",
  stopped: (done: number, total: number, unread = 0) =>
    `Stopped after ${done.toLocaleString("en-GB")} of ${count(total, "conversation", "conversations")}` +
    (unread > 0 ? ` (${unread.toLocaleString("en-GB")} could not be read)` : "") +
    ". What was copied is kept; run the same command again to continue.",
} as const;

/** `30d` → 30; anything else, including more than 100 years, null. */
export function parseSinceDays(raw: string): number | null {
  const days = parseDays(raw);
  return typeof days === "number" ? days : null;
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
  /**
   * Refuse before anything is printed or asked when `--data` is not a store.
   * Returns the message, or null when the store is there.
   */
  checkStore?: () => string | null;
  now?: () => number;
  stopped?: () => boolean;
  /** Tests: detection and file times. */
  target?: (from: string, dataDir: string, kind?: CaptureSourceKind) => ImportTarget;
  mtimeMs?: (filePath: string) => number;
}

function line(stream: { write(chunk: string): void }, text: string): void {
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

function refusal(target: Exclude<ImportTarget, { kind: "ok" }>, from: string): string[] {
  switch (target.kind) {
    case "missing":
      return [IMPORT_PROMPTS.missing(from)];
    case "same":
      return [IMPORT_PROMPTS.same(from)];
    case "store":
      return [IMPORT_PROMPTS.store(from)];
    case "ambiguous":
      return [IMPORT_PROMPTS.ambiguous(from, target.kinds)];
    case "empty": {
      const lines = [
        target.wanted ? IMPORT_PROMPTS.emptyKind(from, target.wanted) : IMPORT_PROMPTS.empty(from),
      ];
      if (target.others && target.others.length > 0) {
        lines.push(IMPORT_PROMPTS.otherKinds(target.others));
      }
      if (target.projectFolderParent) {
        lines.push(IMPORT_PROMPTS.projectFolder(target.projectFolderParent));
      }
      return lines;
    }
  }
}

/** Exit code: 0 done, 1 refused (by the target, the store, or its disk budget part-way), 130 stopped. */
export async function runImport(opts: RunImportOpts): Promise<number> {
  const { io } = opts;
  const now = opts.now ?? Date.now;
  const resolveTarget =
    opts.target ??
    ((from: string, dataDir: string, kind?: CaptureSourceKind) =>
      resolveImportTarget({ dir: from, dataDir, kind }));

  let days: number | null = null;
  const sinceFlag = opts.since?.trim().toLowerCase();
  if (sinceFlag !== undefined && sinceFlag !== "all") {
    days = parseSinceDays(sinceFlag);
    if (days === null) {
      line(io.err, IMPORT_PROMPTS.sinceFlagInvalid(opts.since!));
      return 1;
    }
  }

  // Refuse first: no intro, question or progress line before a refusal.
  const target = resolveTarget(opts.from, opts.dataDir, opts.kind);
  if (target.kind !== "ok") {
    for (const text of refusal(target, opts.from)) line(io.err, text);
    return 1;
  }
  const storeProblem = opts.checkStore?.() ?? null;
  if (storeProblem) {
    line(io.err, storeProblem);
    return 1;
  }

  const chatty = !opts.json;
  if (chatty) {
    line(io.out, IMPORT_PROMPTS.intro(target.source.kind, target.source.home, opts.dataDir));
    line(io.out, IMPORT_PROMPTS.ownership);
    line(io.out, IMPORT_PROMPTS.once(opts.dataDir));
  }
  if (sinceFlag === undefined && io.isTTY && !opts.json) {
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

  // The store's disk budget can stop the copy part-way: what it copied is
  // kept and reported like any other result, then the refusal is said.
  let budgetRefusal: DiskBudgetError | null = null;
  const result = await opts.withDb((db) =>
    importDirectory(db, target.source, {
      since,
      onFile,
      stopped: opts.stopped,
      mtimeMs: opts.mtimeMs,
    }).catch((err: unknown) => {
      if (!(err instanceof DiskBudgetError) || !err.partial) throw err;
      budgetRefusal = err;
      return err.partial;
    }),
  );
  live?.finish();
  const refused = budgetRefusal as DiskBudgetError | null;

  if (opts.json) {
    line(
      io.out,
      JSON.stringify(
        {
          from: opts.from,
          kind: target.source.kind,
          since_days: days,
          conversations: result.files,
          conversations_read: result.files_done,
          conversations_with_new_lines: conversationsWithNewLines(result),
          conversations_unchanged: result.files_unchanged,
          automated_runs_skipped: result.automated_runs,
          conversations_unread: result.files_unread,
          lines_inserted: result.events_inserted,
          lines_skipped: result.events_skipped,
          stopped: result.stopped,
          elapsed: formatClock(now() - started),
          ...(refused ? { disk_budget: refused.message } : {}),
        },
        null,
        2,
      ),
    );
    return result.stopped ? 130 : refused ? 1 : 0;
  }

  if (refused) {
    if (result.events_inserted > 0) line(io.out, IMPORT_PROMPTS.done(result));
    line(io.err, refused.message);
    if (result.events_inserted > 0) line(io.out, IMPORT_PROMPTS.next(opts.dataDir));
    return 1;
  }

  if (result.stopped) {
    line(io.out, IMPORT_PROMPTS.stopped(result.files_done, result.files, result.files_unread));
    return 130;
  }
  if (result.files === 0 && days !== null) {
    line(io.out, IMPORT_PROMPTS.nothingInWindow(days));
    return 0;
  }
  if (result.events_inserted === 0) {
    line(io.out, IMPORT_PROMPTS.nothingNew(result));
    return 0;
  }
  line(io.out, IMPORT_PROMPTS.done(result));
  line(io.out, IMPORT_PROMPTS.next(opts.dataDir));
  return 0;
}
