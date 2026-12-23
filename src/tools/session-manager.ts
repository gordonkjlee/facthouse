/**
 * Session lifecycle management and event logging.
 * Provides the log_event MCP tool and the withEventLogging wrapper.
 */

import { pragmaWrite, SQLITE_BUSY_TIMEOUT_MS, type Db } from "../db/connection.js";
import { isBusyError } from "../db/store-open.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { toolError } from "./tool-error.js";
import { z } from "zod";
import type { Session, SessionEvent } from "../types/data.js";
import {
  createSession as dbCreateSession,
  ensureSession,
  insertEvent,
  getSession,
  getEvents,
  getEventCount,
} from "../db/sessions.js";

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

export interface SessionManager {
  /** The currently active session, or null if not yet started. */
  getActiveSession(): Session | null;

  /**
   * The active session, waiting for one that is starting. A tool call can
   * arrive before the session the server started after the handshake is
   * written; it waits for it rather than failing. Never starts one: a tool
   * that only reads the session must not write to the store.
   */
  activeSession(): Promise<Session | null>;

  /**
   * The session a save writes under. When there is none, makes at most one
   * start attempt (shared with any other call that asks meanwhile, and
   * waiting only {@link SESSION_START_BUSY_MS} for a busy SQLite store), else throws
   * {@link SessionUnavailableError} saying why.
   */
  requireSession(use: SessionSaveTool): Promise<Session>;

  /** Why there is no session, in the words a reader is told. Never starts one. */
  whyNoSession(use: SessionTool): string;

  /**
   * Start a new session. Called from server.server.oninitialized, with the
   * connection's full busy wait. Records what to start, so a later save can
   * try again when this attempt fails.
   *
   * `conversationProject` stamps the client's own conversation row (fill-null
   * only); pass only a directory-derived key, never a free-form label.
   */
  startSession(
    sourceTool: string | null,
    project: string | null,
    conversationProject?: string | null,
  ): Promise<Session>;

  /**
   * Log an event in the current session, starting it first if an earlier
   * start failed. Throws {@link SessionUnavailableError} when there is none.
   */
  logEvent(opts: {
    event_type: SessionEvent["event_type"];
    role: SessionEvent["role"];
    content: string | null;
    content_type?: SessionEvent["content_type"];
    content_ref?: string | null;
    metadata?: Record<string, unknown> | null;
    /** Named participant when the transcript has one. Role stays the channel. */
    speaker?: string | null;
  }): Promise<SessionEvent>;

  /** Register the log_event MCP tool on the server. */
  registerTools(server: McpServer): void;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * How long a start attempt made by a save (capture_fact, log_event) waits for
 * a busy store. node:sqlite waits synchronously, so the whole server stops for
 * that long: measured on Windows, 250 ms gives up in ~0.36 s, 1 000 ms in up
 * to 2.8 s and the connection's 5 s in 5.5–9.9 s. The start when the client
 * connects keeps the full wait, as a store busy for a moment then is common.
 */
export const SESSION_START_BUSY_MS = 250;

/** The tools that save under the session, and so may start it. */
export type SessionSaveTool = "capture_fact" | "log_event";
/** Every tool told why there is no session. */
export type SessionTool = SessionSaveTool | "get_events";

/** There is no session for this call, and the message says why. */
export class SessionUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SessionUnavailableError";
  }
}

/** Why no session: the server may not write, a start failed, or none was asked for. */
export type NoSessionCause =
  | { kind: "may-not-start"; reason: string }
  | { kind: "failed"; err: unknown }
  | { kind: "not-asked" };

const NOT_SAVED: Record<SessionTool, string> = {
  capture_fact: "This fact was not saved",
  log_event: "This line was not saved",
  get_events: "No lines were read",
};

/** The one sentence a tool answers when it has no session. Names no command. */
export function sessionUnavailableMessage(use: SessionTool, cause: NoSessionCause): string {
  if (cause.kind === "may-not-start") return cause.reason;
  const notSaved = NOT_SAVED[use];
  if (cause.kind === "not-asked") {
    return (
      `The session has not started: the AI tool has not finished connecting to Facthouse. ` +
      `${notSaved}. If this keeps happening, tell the person; restarting the AI tool may help.`
    );
  }
  if (isBusyError(cause.err)) {
    const head = "The session could not be started: another app was changing this store.";
    if (use === "get_events") {
      return `${head} ${notSaved}; saving a fact or line with capture_fact or log_event can start the session.`;
    }
    return (
      `${head} ${notSaved}; calling ${use} again can save it. ` +
      `If calling it again does not save it, tell the person.`
    );
  }
  const raw = cause.err instanceof Error ? cause.err.message : String(cause.err);
  // The reason sits in brackets before a full stop; its own would double it.
  const reason = raw.trim().replace(/\.+$/, "");
  const head = `The session could not be started (${reason}).`;
  if (use === "get_events") {
    return `${head} ${notSaved}. If saving a fact or line does not start it, tell the person about this error.`;
  }
  return `${head} ${notSaved}. If calling ${use} again does not save it, tell the person about this error.`;
}

export interface SessionManagerOptions {
  /**
   * The reason this server may not write to its store now (a read-only or
   * refused store), or null when it may. While it gives one, no start is
   * attempted and that reason is the answer.
   */
  mayStart?: () => string | null;
}

export function createSessionManager(
  db: Db,
  clientSessionId?: string | null,
  options: SessionManagerOptions = {},
): SessionManager {
  let activeSession: Session | null = null;
  let starting: Promise<Session> | null = null;
  /** What this connection should start: recorded by startSession. */
  let wanted: { sourceTool: string | null; project: string | null; conversationProject: string | null } | null =
    null;
  /** Why the last attempt failed; cleared when one succeeds. */
  let lastFailure: { err: unknown } | null = null;
  const mayStart = options.mayStart ?? (() => null);

  const statements = async (want: NonNullable<typeof wanted>): Promise<Session> => {
    // Events also carry the client's own conversation id. Give that row the
    // same project so facts from one conversation compare `same`, not
    // `not_comparable`. Fill-null only: an existing project is never
    // changed. Written first so this server's own row stays the latest
    // session. Provenance must never cost the session, so a failure here
    // is logged and skipped, except a busy store: the session row would
    // wait on the same lock, so the attempt stops at its first busy wait.
    // A retry runs this again: ensureSession inserts only a missing row and
    // fills only a null project, so a row written by an earlier attempt is
    // left as it is.
    if (clientSessionId && want.conversationProject != null) {
      try {
        await ensureSession(db, {
          id: clientSessionId,
          source_tool: want.sourceTool,
          project: want.conversationProject,
        });
      } catch (err) {
        if (isBusyError(err)) throw err;
        console.error(
          `[facthouse] Could not record the client conversation's project: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return dbCreateSession(db, {
      source_tool: want.sourceTool,
      project: want.project,
    });
  };

  /**
   * One start attempt, shared by every caller until it settles. `short`
   * (a save's attempt) waits only SESSION_START_BUSY_MS for a busy SQLite
   * store; the connection is held for the window so no other caller's
   * statement runs with the short wait, and the full wait is put back on
   * every exit.
   */
  const attempt = (want: NonNullable<typeof wanted>, short: boolean): Promise<Session> => {
    const run = (async () => {
      try {
        const session =
          short && db.dialect === "sqlite"
            ? await db.hold(async () => {
                await pragmaWrite(db, `busy_timeout = ${SESSION_START_BUSY_MS}`);
                try {
                  return await statements(want);
                } finally {
                  await pragmaWrite(db, `busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
                }
              })
            : await statements(want);
        activeSession = session;
        lastFailure = null;
        return session;
      } catch (err) {
        lastFailure = { err };
        throw err;
      }
    })();
    starting = run;
    const settle = () => {
      if (starting === run) starting = null;
    };
    run.then(settle, settle);
    return run;
  };

  /** Why there is no session now, without attempting: may-not-start, then the last failure, then not asked. */
  const cause = (): NoSessionCause => {
    const reason = mayStart();
    if (reason !== null) return { kind: "may-not-start", reason };
    if (lastFailure) return { kind: "failed", err: lastFailure.err };
    return { kind: "not-asked" };
  };

  const unavailable = (use: SessionTool, why: NoSessionCause): SessionUnavailableError =>
    new SessionUnavailableError(
      sessionUnavailableMessage(use, why),
      why.kind === "failed" ? { cause: why.err } : undefined,
    );

  const manager: SessionManager = {
    getActiveSession() {
      return activeSession;
    },

    async activeSession() {
      // A failed start leaves no session; the caller says so.
      if (starting) await starting.catch(() => undefined);
      return activeSession;
    },

    async requireSession(use) {
      if (activeSession) return activeSession;
      const reason = mayStart();
      if (reason !== null) throw unavailable(use, { kind: "may-not-start", reason });
      // A start under way: its outcome is this call's answer. At most one
      // attempt per call, so a call that waited on a failed one stops here.
      if (starting) {
        try {
          return await starting;
        } catch (err) {
          throw unavailable(use, { kind: "failed", err });
        }
      }
      if (!wanted) throw unavailable(use, { kind: "not-asked" });
      try {
        return await attempt(wanted, true);
      } catch (err) {
        throw unavailable(use, { kind: "failed", err });
      }
    },

    whyNoSession(use) {
      return sessionUnavailableMessage(use, cause());
    },

    startSession(sourceTool, project, conversationProject = null) {
      wanted = { sourceTool, project, conversationProject };
      return attempt(wanted, false);
    },

    async logEvent(opts) {
      const session = await manager.requireSession("log_event");

      const event = await insertEvent(db, {
        mcp_session_id: session.id,
        client_session_id: clientSessionId ?? null,
        event_type: opts.event_type,
        role: opts.role,
        content: opts.content,
        content_type: opts.content_type,
        content_ref: opts.content_ref,
        metadata: opts.metadata,
        speaker: opts.speaker ?? null,
        // Live capture: the call is the turn. Same as the hook `record` verb.
        occurred_at: new Date().toISOString(),
      });

      // Keep local copy in sync.
      activeSession = (await getSession(db, session.id)) ?? session;

      return event;
    },

    registerTools(server) {
      server.tool(
        "log_event",
        `Record a raw exchange — a user message, your response, a tool call, a ` +
          `tool result, an artifact — as the episodic record consolidation later ` +
          `extracts facts from. Logging both sides gives that extraction the ` +
          `context to know what a reply refers to.\n\n` +
          `Where the client has hooks configured, every event is logged for you ` +
          `automatically and you do not need to call this at all. Call it when ` +
          `there are no hooks, or when an exchange matters enough to preserve ` +
          `verbatim — a decision, a correction, a specification — and you want it ` +
          `recorded whether or not hooks are running. Duplicates are reconciled ` +
          `at consolidation, so logging something twice is safe.\n\n` +
          `To store a fact you already know, use capture_fact instead: this tool ` +
          `records what was said, not what it means.`,
        {
          event_type: z
            .enum(["message", "tool_call", "tool_result", "artifact"])
            .describe("Type of event"),
          role: z
            .enum(["user", "assistant", "system", "tool"])
            .describe(
              "Channel that produced this event (user, assistant, system, tool). " +
                "For a named person on a group transcript, keep role as user and pass speaker.",
            ),
          content: z
            .string()
            .nullable()
            .describe("Text content of the event"),
          content_type: z
            .enum(["text", "json", "image", "audio", "binary"])
            .optional()
            .default("text")
            .describe(
              "How to interpret the content. Defaults to 'text' for messages. " +
                "Use 'json' for structured data, 'image' for screenshots or " +
                "generated images, 'audio' for voice or audio clips, 'binary' " +
                "for anything else non-text.",
            ),
          content_ref: z
            .string()
            .nullable()
            .optional()
            .describe("URI or path for non-text content"),
          metadata: z
            .record(z.string(), z.unknown())
            .nullable()
            .optional()
            .describe("Arbitrary metadata"),
          speaker: z
            .string()
            .nullable()
            .optional()
            .describe(
              "Named participant when the transcript has one (e.g. Alex). " +
                "Role stays the channel — do not invent a person role.",
            ),
        },
        async (args) => {
          let event: SessionEvent;
          try {
            event = await manager.logEvent({
              event_type: args.event_type,
              role: args.role,
              content: args.content,
              content_type: args.content_type,
              content_ref: args.content_ref,
              metadata: args.metadata,
              speaker: args.speaker,
            });
          } catch (err: unknown) {
            // The shape every tool answers an error in. The store gate still
            // sees a guard refusal in the text.
            return toolError(err instanceof Error ? err.message : String(err));
          }

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  event_id: event.id,
                  sequence: event.sequence,
                }),
              },
            ],
          };
        },
      );
    },
  };

  return manager;
}

// ---------------------------------------------------------------------------
// Read tools — expose session events to calling AIs
// ---------------------------------------------------------------------------

/**
 * Register read tools for session events on the server.
 * Separated from SessionManager.registerTools so they can be wrapped
 * with withEventLogging independently.
 */
export function registerSessionReadTools(
  server: McpServer,
  manager: SessionManager,
  db: Db,
  beforeRead?: () => Promise<void>,
): void {
  server.tool(
    "get_events",
    `Retrieve events from the current or a previous session. Returns the raw ` +
      `episodic record — messages, tool calls, tool results, and artifacts in ` +
      `sequence order. Use this to recall what happened earlier in a conversation ` +
      `(especially after context compaction), or to review a previous session.`,
    {
      session_id: z
        .string()
        .optional()
        .describe(
          "Session to query (matches MCP or client session ID). " +
            "Omit for the current session.",
        ),
      after_sequence: z
        .number()
        .optional()
        .describe("Only return events after this sequence number (for pagination)."),
      limit: z
        .number()
        .optional()
        .default(50)
        .describe("Maximum events to return (default 50)."),
    },
    async (args) => {
      await beforeRead?.();
      // Reads never start a session: with none, the answer says why.
      const sessionId = args.session_id ?? (await manager.activeSession())?.id;
      if (!sessionId) return toolError(manager.whyNoSession("get_events"));

      const events = await getEvents(db, sessionId, {
        after_sequence: args.after_sequence,
        limit: args.limit,
      });

      const total = await getEventCount(db, sessionId);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              session_id: sessionId,
              total_events: total,
              returned: events.length,
              events: events.map((e) => ({
                id: e.id,
                sequence: e.sequence,
                event_type: e.event_type,
                role: e.role,
                content: e.content,
                content_type: e.content_type,
                content_ref: e.content_ref,
                metadata: e.metadata,
                created_at: e.created_at,
                occurred_at: e.occurred_at,
              })),
            }),
          },
        ],
      };
    },
  );
}

// ---------------------------------------------------------------------------
// Tool callback wrapper — logs tool_call and tool_result events automatically
// ---------------------------------------------------------------------------

type ToolCallback = (...args: any[]) => any;

/**
 * Wrap a tool handler to automatically log tool_call and tool_result events.
 * Do NOT apply this to the log_event tool itself (infinite recursion).
 */
export function withEventLogging(
  manager: SessionManager,
  toolName: string,
  handler: ToolCallback,
): ToolCallback {
  const logError = async (err: unknown) => {
    await manager.logEvent({
      event_type: "tool_result",
      role: "tool",
      content: JSON.stringify({ error: String(err) }),
      content_type: "json",
      metadata: { tool: toolName, is_error: true },
    });
  };

  const logResult = async (res: any) => {
    await manager.logEvent({
      event_type: "tool_result",
      role: "tool",
      content: JSON.stringify(res),
      content_type: "json",
      metadata: { tool: toolName },
    });
    return res;
  };

  return async (...args: any[]) => {
    // Log the tool call.
    await manager.logEvent({
      event_type: "tool_call",
      role: "assistant",
      content: JSON.stringify({ tool: toolName, arguments: args[0] }),
      content_type: "json",
    });

    try {
      const result = await handler(...args);
      return await logResult(result);
    } catch (err) {
      await logError(err);
      throw err;
    }
  };
}
