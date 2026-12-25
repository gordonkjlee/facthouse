/**
 * record CLI command — inserts one SessionEvent directly into the database.
 * Used by AI client hooks to pipe conversation messages to Facthouse.
 */

import { mkdirSync } from "node:fs";
import { closeDatabase, isStoreBusyError, type Db } from "../db/connection.js";
import { clientSessionId, getLatestSession } from "../db/sessions.js";
import { packageVersion } from "../package-version.js";
import { openStore } from "../db/store.js";
import { humanPath, prepareStore } from "../db/store-open.js";
import { isStoreGuardError, readStoreMeta, storeTooNewMessage } from "../db/store-guard.js";
import {
  heldEventsPath,
  holdEvent,
  insertRecordedEvent,
  isTransientStoreRefusal,
  type RecordedEvent,
} from "../db/held-events.js";
import { loadShippedStoreConfig } from "../config.js";
import { envValue } from "../identity.js";
import { CLAUDE_CODE_CLIENT, sessionProject } from "../sources/resolve.js";
import { notifyServer } from "../ipc/scheduler-ipc.js";
import { DiskBudgetError } from "../db/disk-budget.js";
import type { SessionEvent } from "../types/data.js";

export interface RecordEventArgs {
  role: SessionEvent["role"];
  eventType: SessionEvent["event_type"];
  content: string;
  contentType?: SessionEvent["content_type"];
  sessionId?: string;
  dataDir: string;
  speaker?: string | null;
  /** Tests pass a clean object so a developer's store env cannot leak. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Insert an event via the CLI.
 * Opens the database, inserts the event, and closes. Stateless.
 *
 * When a sessionId is provided (e.g. from a hook payload), it is stored as
 * client_session_id. When it is not, the event is attached to the most recent
 * session, creating one if the store has none.
 *
 * That fallback is load-bearing, not tidiness, and it is **only** for this
 * command. The copy step writes `client_session_id` from the JSONL and
 * never calls `getLatestSession()` — two files in one copy stay two
 * conversations. Consolidation groups extraction by that id; an event with
 * both session columns null is examined and declined, not attached to
 * whatever was last active. Events used to be stored that way whenever no
 * session id was supplied, which meant the documented manual form
 * (`record --content "..."`) wrote rows that extraction skipped for ever,
 * with nothing reported at either end.
 *
 * After insertion, best-effort tells the running MCP server events arrived
 * (threshold moment). If the server is not reachable (not running, another
 * user session), the notification is dropped — session_start on the
 * next server launch will pick up the event.
 *
 * A store older than this Facthouse, or one it may no longer change, is not
 * written: the event is held on disk (see held-events.ts) and the outcome
 * says so. A new, empty store is created as before.
 *
 * Creates the data directory if it doesn't exist, mirroring what the server
 * does on boot. Hooks are the primary caller and can fire before the server
 * has ever run for a given data dir, in which case opening the database fails
 * and the event is lost — with the error going to a hook's stderr, where
 * nobody sees it.
 */
export async function recordEvent(args: RecordEventArgs): Promise<RecordOutcome> {
  const env = args.env ?? process.env;
  const config = loadShippedStoreConfig(args.dataDir, env);
  mkdirSync(args.dataDir, { recursive: true });

  // Resolved now, from the hook's own environment, so an event held for later
  // lands exactly as it would have.
  const ev: RecordedEvent = {
    role: args.role,
    event_type: args.eventType,
    content: args.content,
    content_type: args.contentType ?? "text",
    session_id: args.sessionId ?? null,
    speaker: args.speaker ?? null,
    // The hook fires at the turn. Claude Code's payload has no timestamp
    // field; this instant is when it was said. Copy must not do the same —
    // copying can be hours later, and a missing JSONL timestamp stays
    // null rather than copying created_at.
    occurred_at: new Date().toISOString(),
    // `record` runs from a Claude Code hook or a person's terminal, so the
    // project directory Claude Code sets is the context it was said in.
    project: sessionProject(env, CLAUDE_CODE_CLIENT),
    // With no session id the event joins the most recent session, which may
    // belong to another client; only an explicit label may fill its project.
    label_project: envValue("PROJECT", env) ?? null,
  };

  const db = await openStore(args.dataDir, config, env);
  let outcome: RecordOutcome;
  try {
    // A hook never upgrades an existing store (a backup and a rescore do not
    // fit in a hook) and cannot write one this Facthouse may not change. In
    // both cases the event is held on disk for the next opener that can.
    const state = await prepareStore(db, args.dataDir, { purpose: "record", audience: "cli" });
    if (state.mode !== "write") {
      await rememberSession(db, ev);
      outcome = holdOrDrop(args.dataDir, ev, state.message ?? "");
    } else if (state.heldWaiting > 0) {
      // Earlier lines are still held (one could not be added just now): hold
      // this one behind them, so the lines go in in the order they were said.
      await rememberSession(db, ev);
      outcome = holdOrDrop(
        args.dataDir,
        ev,
        `${state.heldWaiting === 1 ? "An earlier line is" : `${state.heldWaiting} earlier lines are`} still waiting to be added.`,
      );
    } else {
      try {
        outcome = { kind: "inserted", event: await insertRecordedEvent(db, ev) };
      } catch (err) {
        if (isStoreBusyError(err)) {
          // Another process held the write lock past the busy timeout (a long
          // consolidate commit): the line is held, not lost, and the next
          // opener that can write adds it.
          await rememberSession(db, ev);
          outcome = holdOrDrop(args.dataDir, ev, RECORD_BUSY_REASON);
        } else if (isStoreGuardError(err)) {
          // Another engine raised the store's stamp since this one opened it.
          const meta = await readStoreMeta(db);
          await rememberSession(db, ev);
          outcome = holdOrDrop(args.dataDir, ev, storeTooNewMessage(meta, packageVersion(), "read", "cli"));
        } else if (isTransientStoreRefusal(err)) {
          // The disk budget or a full disk: kept for the next opener that can add it.
          await rememberSession(db, ev);
          outcome = holdOrDrop(args.dataDir, ev, err instanceof Error ? err.message : String(err));
          // A line too big for the store goes in only once the number is raised.
          if (outcome.kind === "held" && err instanceof DiskBudgetError && err.kind === "oversized") {
            outcome.until = "limit-raised";
          }
        } else {
          throw err;
        }
      }
    }
  } finally {
    await closeDatabase(db);
  }

  // Tell the running MCP server lines arrived. It extracts when the
  // threshold is due, and a server that can change the store adds held lines
  // first. 500ms timeout internally; never throws.
  if (outcome.kind !== "dropped") await notifyServer(args.dataDir, "threshold");
  return outcome;
}

/**
 * A held line with no conversation id remembers the session it would join now,
 * so it is not attached to whichever session is latest when it is added.
 */
async function rememberSession(db: Db, ev: RecordedEvent): Promise<void> {
  try {
    // A conversation id this store would not keep is no id (`clientSessionId`).
    if (await clientSessionId(db, ev.session_id)) return;
    ev.fallback_session_id = (await getLatestSession(db))?.id ?? null;
  } catch {
    // A store this version cannot read: the line joins the latest session later.
  }
}

/**
 * Why a line could not go in when the store was busy. The caller adds what
 * happened to the line ("held until then", or "not kept" when the held
 * folder is full), so this sentence names only the cause and when held lines
 * go in.
 */
export const RECORD_BUSY_REASON =
  "The store was busy (another process was writing to it); the next Facthouse run that can write to it adds the lines waiting for it.";

/** What `record` did with one event. */
export type RecordOutcome =
  | { kind: "inserted"; event: SessionEvent }
  /**
   * Held on disk; the next opener that can write the store inserts it.
   * `limit-raised`: too big for the store's disk budget, so only once the number is raised.
   */
  | { kind: "held"; id: string; reason: string; until?: "limit-raised" }
  /** The held-events folder is full; the event was not kept. */
  | { kind: "dropped"; reason: string };

function holdOrDrop(dataDir: string, ev: RecordedEvent, reason: string): RecordOutcome {
  const held = holdEvent(dataDir, ev);
  if (held.held) return { kind: "held", id: held.id, reason };
  return {
    kind: "dropped",
    reason:
      `${reason} The folder of lines waiting for it (${humanPath(heldEventsPath(dataDir))}) ` +
      `is full, so this line was not kept.`,
  };
}

// ---------------------------------------------------------------------------
// Stdin helpers for AI client hooks
// ---------------------------------------------------------------------------

/** Known hook payload field names for content extraction. */
const HOOK_CONTENT_FIELDS: Record<string, string> = {
  UserPromptSubmit: "prompt",
  Stop: "last_assistant_message",
};

/**
 * Extract content from an AI client hook JSON payload on stdin.
 * Returns the extracted text, or the raw input if not a known hook format.
 */
export function extractContentFromHookPayload(raw: string): {
  content: string;
  sessionId?: string;
} {
  try {
    const payload = JSON.parse(raw) as Record<string, unknown>;
    const hookEvent = payload.hook_event_name as string | undefined;

    // Try known hook fields first.
    if (hookEvent && hookEvent in HOOK_CONTENT_FIELDS) {
      const field = HOOK_CONTENT_FIELDS[hookEvent];
      const content = payload[field];
      if (typeof content === "string") {
        return {
          content,
          sessionId: typeof payload.session_id === "string" ? payload.session_id : undefined,
        };
      }
    }

    // For PostToolUse or unknown hooks, stringify the whole payload.
    return {
      content: raw,
      sessionId: typeof payload.session_id === "string" ? payload.session_id : undefined,
    };
  } catch {
    // Not JSON — use raw text.
    return { content: raw };
  }
}
