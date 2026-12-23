/**
 * A session start that failed (the store was busy, or any other write error)
 * must not leave the process without a session for good, and must not turn
 * reads into write attempts or freeze the server for seconds.
 *
 * - Only capture_fact and log_event attempt a start, at most once per call.
 *   No spacing: a capture right after the store frees is saved.
 * - A start attempt made by a capture or a logged line waits only
 *   SESSION_START_BUSY_MS for a busy store (the connection's busy timeout is
 *   restored after it, and no other caller's statement runs in between). The
 *   start when the client connects keeps the full busy timeout.
 * - Nothing retries on a timer.
 * - A call that waited on an attempt that then failed reports that failure
 *   and makes none of its own.
 * - Every other tool (get_events, get_session_context, check_fact, …) takes
 *   the current session once and never attempts.
 *
 * Most tests use a real SQLite store behind a Db wrapper whose `INSERT INTO
 * sessions` follows a script per attempt (fail, hold until released, or pass),
 * so attempts are counted without wall-clock waits. The busy-wait test uses a
 * real second connection holding the write lock.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncResource } from "node:async_hooks";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Db, Statement } from "../../src/db/connection.js";

const { openDatabase, closeDatabase, SQLITE_BUSY_TIMEOUT_MS } = await import(
  "../../src/db/connection.js"
);
const { applySchema } = await import("../../src/db/schema.js");
const { getUnconsolidatedSessionFacts } = await import("../../src/db/index.js");
const sessionMod = await import("../../src/tools/session-manager.js");
const factMod = await import("../../src/tools/fact-manager.js");
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { openPgliteDatabase } = await import("../helpers/pglite-store.js");

/** The design's named constant; absent until the fix (the first test pins it). */
const START_BUSY_MS = (sessionMod as Record<string, unknown>).SESSION_START_BUSY_MS;

let scratch: string;
let inner: Db;
let dbFile: string;

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fh-session-retry-"));
  dbFile = path.join(scratch, "memory.db");
  inner = openDatabase(dbFile);
  await applySchema(inner);
});

afterEach(async () => {
  vi.useRealTimers();
  await closeDatabase(inner);
  fs.rmSync(scratch, { recursive: true, force: true });
});

type Step = { fail: string } | { hold: Promise<void>; reached: () => void; thenFail?: string } | "pass";

function held(thenFail?: string) {
  let release: () => void = () => undefined;
  let reached: () => void = () => undefined;
  const released = new Promise<void>((r) => (release = r));
  const reachedP = new Promise<void>((r) => (reached = r));
  return { step: { hold: released, reached, thenFail } as Step, release, reachedP };
}

const CONVERSATION = "conv-1";

/**
 * `INSERT INTO sessions` follows a script per kind: the server's own session
 * row (`session`) and the client conversation stamp (`stamp`, the row whose
 * id is the client's conversation id). Entries past a script's end pass.
 */
function scripted(db: Db, script: { session?: Step[]; stamp?: Step[] }) {
  const attempts = { session: 0, stamp: 0 };
  const wrap = (sql: string, st: Statement): Statement => {
    const before = async (params: unknown[]) => {
      if (!/INSERT INTO sessions\b/.test(sql)) return;
      const kind = params[0] === CONVERSATION ? "stamp" : "session";
      const steps = script[kind] ?? [];
      const step = steps[attempts[kind]] ?? "pass";
      attempts[kind] += 1;
      if (step === "pass") return;
      if ("fail" in step) throw new Error(step.fail);
      step.reached();
      await step.hold;
      if (step.thenFail) throw new Error(step.thenFail);
    };
    return {
      run: async (...p) => (await before(p), st.run(...p)),
      get: async (...p) => (await before(p), st.get(...p)),
      all: async (...p) => (await before(p), st.all(...p)),
    };
  };
  const wrapped: Db = {
    dialect: db.dialect,
    exec: (sql) => db.exec(sql),
    prepare: (sql) => wrap(sql, db.prepare(sql)),
    close: () => db.close(),
    transaction: (fn) => db.transaction(fn),
    hold: (fn) => db.hold(fn),
  };
  return { db: wrapped, attempts };
}

const quiesce = async (turns = 5) => {
  for (let i = 0; i < turns; i += 1) await new Promise<void>((r) => setImmediate(r));
};

async function sessionRows(): Promise<Array<{ id: string; source_tool: string | null; project: string | null }>> {
  return (await inner.prepare("SELECT id, source_tool, project FROM sessions ORDER BY started_at").all()) as Array<{
    id: string;
    source_tool: string | null;
    project: string | null;
  }>;
}

const messageOf = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (err: Error) => err.message,
  );

const BUSY = "database is locked";

describe("a start attempt on a busy store", () => {
  it("names a short busy wait for a start attempt", () => {
    expect(typeof START_BUSY_MS).toBe("number");
    expect(START_BUSY_MS as number).toBeGreaterThan(0);
    expect(START_BUSY_MS as number).toBeLessThanOrEqual(SQLITE_BUSY_TIMEOUT_MS / 10);
  });

  it("a capture's attempt gives up after the short busy wait, and the connection's busy timeout is back afterwards", async () => {
    // The start at connect failed (scripted, at once); the capture's attempt
    // then meets a real lock held by a second connection.
    const { db } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);
    const lock = new DatabaseSync(dbFile);
    try {
      lock.exec("BEGIN IMMEDIATE");
      const t0 = Date.now();
      const failed = await messageOf(facts.captureFact({ content: "The user prefers green tea" }));
      const ms = Date.now() - t0;
      expect(failed).toMatch(/^The session could not be started: another app was changing this store\./);
      // Measured: 250 ms fails in ~0.36 s; the 5 s default in 5.5–9.9 s.
      expect(ms).toBeLessThan(2_000);
      const after = (await inner.prepare("PRAGMA busy_timeout").get()) as Record<string, number>;
      expect(Object.values(after)[0]).toBe(SQLITE_BUSY_TIMEOUT_MS);
    } finally {
      if (lock.isTransaction) lock.exec("ROLLBACK");
      lock.close();
    }
  }, 30_000);

  it("a statement queued behind a capture's attempt runs with the full busy timeout", async () => {
    const second = held();
    const { db } = scripted(inner, { session: [{ fail: BUSY }, second.step] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    // Another caller (another tool call) has its own async context, bound
    // now, before anything holds the connection.
    const asAnotherCaller = AsyncResource.bind(<T>(fn: () => T): T => fn());

    const capture = facts.captureFact({ content: "The user prefers green tea" });
    const settled = capture.then(
      () => "settled",
      (err: Error) => `rejected: ${err.message}`,
    );
    expect(await Promise.race([second.reachedP.then(() => "attempting"), settled])).toBe("attempting");
    // The attempt is inside its short-wait window now. The other caller's
    // statement, prepared and sent at its own turn, must wait for the window
    // to close.
    // SQLite fills in a pragma's value when the statement is prepared, so the
    // read is prepared at its own turn on the connection, not now.
    const read = asAnotherCaller(() =>
      inner.hold(async () => (await inner.prepare("PRAGMA busy_timeout").get()) as Record<string, number>),
    );
    await quiesce();
    const early = await Promise.race([
      read.then(() => "answered inside the window"),
      new Promise((r) => setImmediate(() => r("waiting"))),
    ]);
    expect(early).toBe("waiting");
    second.release();
    await capture;
    expect(Object.values(await read)[0]).toBe(SQLITE_BUSY_TIMEOUT_MS);
  });

  it("on Postgres a session starts, a failed start is retried by a capture and a line, and no SQLite statement is sent", async () => {
    const refused: string[] = [];
    const pg = await openPgliteDatabase({ onError: (sql) => refused.push(sql) });
    try {
      const { db, attempts } = scripted(pg, { session: [{ fail: "canceling statement due to lock timeout" }] });
      const sessions = sessionMod.createSessionManager(db);
      const facts = factMod.createFactManager(db, sessions);
      await expect(sessions.startSession("test-client", null)).rejects.toThrow(/lock timeout/);

      const fact = await facts.captureFact({ content: "The user prefers green tea" });
      const line = await sessions.logEvent({ event_type: "message", role: "user", content: "hello" });

      expect(attempts.session).toBe(2);
      const rows = (await pg.prepare("SELECT id FROM sessions").all()) as Array<{ id: string }>;
      expect(rows).toHaveLength(1);
      expect(fact?.session_id).toBe(rows[0].id);
      expect(line.mcp_session_id).toBe(rows[0].id);
      expect(refused).toEqual([]);
    } finally {
      await closeDatabase(pg);
    }
  }, 30_000);
});

describe("a session start that failed", () => {
  it("is tried again by the next capture, with the client the server named", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);
    expect(attempts.session).toBe(1);

    const fact = await facts.captureFact({ content: "The user prefers green tea" });

    expect(attempts.session).toBe(2);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].source_tool).toBe("test-client");
    expect(fact?.session_id).toBe(rows[0].id);
  });

  it("is tried again by the next logged line", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    const line = await sessions.logEvent({ event_type: "message", role: "user", content: "hello" });

    expect(attempts.session).toBe(2);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(line.mcp_session_id).toBe(rows[0].id);
  });

  it("is never retried in the background: only a call attempts, once", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }, { fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    // Ten minutes with nothing asking: a timer-driven retry would attempt here.
    await vi.advanceTimersByTimeAsync(600_000);
    await quiesce();
    expect(attempts.session).toBe(1);

    await messageOf(facts.captureFact({ content: "The user prefers green tea" }));
    expect(attempts.session).toBe(2);
    await vi.advanceTimersByTimeAsync(600_000);
    await quiesce();
    expect(attempts.session).toBe(2);
  });

  it("calls arriving together share one attempt", async () => {
    const second = held();
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }, second.step] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    const calls = Promise.all([
      facts.captureFact({ content: "The user prefers green tea" }),
      facts.captureFact({ content: "The user lives in Leeds" }),
      sessions.logEvent({ event_type: "message", role: "user", content: "hello" }),
    ]);
    const settled = calls.then(
      () => "settled",
      (err: Error) => `rejected: ${err.message}`,
    );
    // The attempt must reach the store before any call answers.
    expect(await Promise.race([second.reachedP.then(() => "attempting"), settled])).toBe("attempting");
    await quiesce();
    expect(attempts.session).toBe(2);
    second.release();
    const [a, b, line] = await calls;

    expect(attempts.session).toBe(2);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(a?.session_id).toBe(rows[0].id);
    expect(b?.session_id).toBe(rows[0].id);
    expect(line.mcp_session_id).toBe(rows[0].id);
  });

  it("a call that arrives while the start is under way and then fails reports that failure and attempts nothing more", async () => {
    const first = held(BUSY);
    const { db, attempts } = scripted(inner, { session: [first.step] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    const started = messageOf(sessions.startSession("test-client", null));
    await first.reachedP;

    const capture = messageOf(facts.captureFact({ content: "The user prefers green tea" }));
    await quiesce();
    first.release();
    expect(await started).toBe(BUSY);
    const failed = await capture;

    expect(attempts.session).toBe(1);
    expect(failed).toBe(
      "The session could not be started: another app was changing this store. " +
        "This fact was not saved; calling capture_fact again can save it. " +
        "If calling it again does not save it, tell the person.",
    );
  });

  it("a cause that is not a busy store is named and the person is told; the next call tries once more", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }, { fail: "disk I/O error" }] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    const failed = await messageOf(facts.captureFact({ content: "The user prefers green tea" }));
    expect(attempts.session).toBe(2);
    expect(failed).toBe(
      "The session could not be started (disk I/O error). This fact was not saved. " +
        "If calling capture_fact again does not save it, tell the person about this error.",
    );

    const fact = await facts.captureFact({ content: "The user prefers green tea" });
    expect(attempts.session).toBe(3);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(fact?.session_id).toBe(rows[0].id);
  });

  it("a reason that ends in a full stop is not given two", async () => {
    const { db } = scripted(inner, { session: [{ fail: BUSY }, { fail: "disk I/O error." }] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    const failed = await messageOf(facts.captureFact({ content: "The user prefers green tea" }));
    expect(failed).toBe(
      "The session could not be started (disk I/O error). This fact was not saved. " +
        "If calling capture_fact again does not save it, tell the person about this error.",
    );
  });

  it("a logged line that cannot be saved says the line was not saved", async () => {
    const { db } = scripted(inner, { session: [{ fail: BUSY }, { fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    const failed = await messageOf(
      sessions.logEvent({ event_type: "message", role: "user", content: "hello" }),
    );
    expect(failed).toBe(
      "The session could not be started: another app was changing this store. " +
        "This line was not saved; calling log_event again can save it. " +
        "If calling it again does not save it, tell the person.",
    );
  });

  it("a server that has not asked for a session says so, without a promise it cannot keep", async () => {
    const { db, attempts } = scripted(inner, {});
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);

    const failed = await messageOf(facts.captureFact({ content: "The user prefers green tea" }));
    expect(attempts.session).toBe(0);
    expect(failed).toBe(
      "The session has not started: the AI tool has not finished connecting to Facthouse. " +
        "This fact was not saved. If this keeps happening, tell the person; restarting the AI tool may help.",
    );
  });

  it("the client conversation stamp is written once, and an attempt stops at its first busy failure", async () => {
    const { db, attempts } = scripted(inner, {
      // Attempt 1: the stamp is busy, so the attempt stops (no session insert).
      // Attempt 2: the stamp lands, the session insert is busy.
      // Attempt 3: the row is already there, so no second insert; the session lands.
      // `stamp` counts inserts of the conversation row: a retry that wrote it
      // again would make it 3 (and hit the primary key).
      stamp: [{ fail: BUSY }],
      session: [{ fail: BUSY }],
    });
    const sessions = sessionMod.createSessionManager(db, CONVERSATION);
    await expect(sessions.startSession("test-client", null, "proj-key")).rejects.toThrow(BUSY);
    expect(attempts).toEqual({ stamp: 1, session: 0 });

    await expect(
      sessions.logEvent({ event_type: "message", role: "user", content: "hello" }),
    ).rejects.toThrow(/^The session could not be started/);
    expect(attempts).toEqual({ stamp: 2, session: 1 });

    const line = await sessions.logEvent({ event_type: "message", role: "user", content: "hello" });
    expect(attempts).toEqual({ stamp: 2, session: 2 });

    const rows = await sessionRows();
    const conversation = rows.filter((r) => r.id === CONVERSATION);
    const own = rows.filter((r) => r.id !== CONVERSATION);
    expect(conversation).toHaveLength(1);
    expect(conversation[0].project).toBe("proj-key");
    expect(own).toHaveLength(1);
    expect(line.mcp_session_id).toBe(own[0].id);
  });
});

describe("tools that only read the session", () => {
  type Sessions = ReturnType<typeof sessionMod.createSessionManager>;
  async function serve(db: Db, sessions: Sessions, factSessions: Sessions = sessions) {
    const facts = factMod.createFactManager(db, factSessions);
    const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
    facts.registerTools(server);
    sessionMod.registerSessionReadTools(server, sessions, db);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    return { client, server, facts };
  }
  const text = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "");

  it("get_events with no session attempts no start and says why, in the tool error shape", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);
    const { client, server } = await serve(db, sessions);
    try {
      const r = await client.callTool({ name: "get_events", arguments: {} });
      expect(attempts.session).toBe(1);
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(JSON.parse(text(r))).toEqual({
        error:
          "The session could not be started: another app was changing this store. " +
          "No lines were read; saving a fact or line with capture_fact or log_event can start the session.",
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  // Guard: passes on main (no tool retries there); fails on any design where
  // get_session_context attempts a start (round 1's v1 did).
  it("get_session_context attempts no start", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);
    const { client, server } = await serve(db, sessions);
    try {
      const r = await client.callTool({ name: "get_session_context", arguments: {} });
      expect(attempts.session).toBe(1);
      const payload = JSON.parse(text(r)) as { session_id: string | null; count: number };
      expect(payload.session_id).toBeNull();
      expect(payload.count).toBe(0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("get_session_context answers facts and session_id from one read, even when a session starts meanwhile", async () => {
    const { db } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    // The tool's first read of the session is slow: it took its value, then
    // waits here while a session starts and a fact is captured under it.
    let release: () => void = () => undefined;
    const released = new Promise<void>((r) => (release = r));
    let reachedFirst: () => void = () => undefined;
    const firstRead = new Promise<void>((r) => (reachedFirst = r));
    let reads = 0;
    const slow: Sessions = {
      ...sessions,
      getActiveSession: () => sessions.getActiveSession(),
      activeSession: async () => {
        const value = await sessions.activeSession();
        reads += 1;
        if (reads === 1) {
          reachedFirst();
          await released;
        }
        return value;
      },
    };
    const { client, server } = await serve(db, sessions, slow);
    try {
      const call = client.callTool({ name: "get_session_context", arguments: {} });
      await firstRead;
      // A session starts (as a later retry would) and a fact lands in it.
      const started = await sessions.startSession("test-client", null);
      const direct = factMod.createFactManager(db, sessions);
      await direct.captureFact({ content: "The user prefers green tea" });
      release();
      const payload = JSON.parse(text(await call)) as { session_id: string | null; count: number };

      // One read, taken before the session started: no session, no facts.
      // (Two reads answer the new session with the facts of none.)
      expect(payload.session_id).toBeNull();
      expect(payload.count).toBe(0);
      expect((await getUnconsolidatedSessionFacts(inner, started.id)).length).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  // Guard: passes on main; fails on any design where check_fact attempts a start.
  it("check_fact attempts no start", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);
    const { client, server } = await serve(db, sessions);
    try {
      await client.callTool({ name: "check_fact", arguments: { fact_id: "no-such-fact", answer: "unsure" } });
      expect(attempts.session).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
