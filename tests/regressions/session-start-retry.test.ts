/**
 * A session start that failed (the store was busy past the busy timeout, or
 * any other write error) must not leave the process without a session for
 * good, and must not turn every tool call into a write attempt either.
 *
 * - Only the calls that need the session (capture_fact, log_event,
 *   get_events) may attempt a start, at most once per call.
 * - After a failed attempt no new one is made within
 *   SESSION_RETRY_SPACING_MS; inside it a call answers the last failure at
 *   once. Nothing retries on a timer.
 * - A call that waited on an attempt that then failed reports that failure
 *   and makes none of its own.
 * - Every other reader takes the current session once, without attempting.
 *
 * The store is a real SQLite store behind a Db wrapper whose `INSERT INTO
 * sessions` follows a script per attempt (fail with a reason, hold until
 * released, or pass), so attempts are counted and ordered without wall-clock
 * waits. Spacing is driven by fake timers (Date and setTimeout faked,
 * setImmediate real), so a retry on a timer would be counted too.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Db, Statement } from "../../src/db/connection.js";

const { openDatabase, closeDatabase, SQLITE_BUSY_TIMEOUT_MS } = await import(
  "../../src/db/connection.js"
);
const { applySchema } = await import("../../src/db/schema.js");
const sessionMod = await import("../../src/tools/session-manager.js");
const factMod = await import("../../src/tools/fact-manager.js");
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

/** The design's named constant. Until it exists the tests use 30 s and the first test fails. */
const EXPORTED_SPACING = (sessionMod as Record<string, unknown>).SESSION_RETRY_SPACING_MS;
const SPACING = typeof EXPORTED_SPACING === "number" ? EXPORTED_SPACING : 30_000;

let scratch: string;
let inner: Db;

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fh-session-retry-"));
  inner = openDatabase(path.join(scratch, "memory.db"));
  await applySchema(inner);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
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

describe("a session start that failed", () => {
  it("names its retry spacing, several busy timeouts long", () => {
    expect(typeof EXPORTED_SPACING).toBe("number");
    expect(SPACING).toBeGreaterThanOrEqual(5 * SQLITE_BUSY_TIMEOUT_MS);
  });

  it("is tried again by the first capture after the spacing, with the client the server named", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);
    expect(attempts.session).toBe(1);

    await vi.advanceTimersByTimeAsync(SPACING);
    const fact = await facts.captureFact({ content: "The user prefers green tea" });

    expect(attempts.session).toBe(2);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].source_tool).toBe("test-client");
    expect(fact?.session_id).toBe(rows[0].id);
  });

  it("is tried again by the first logged line after the spacing", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    await vi.advanceTimersByTimeAsync(SPACING);
    const line = await sessions.logEvent({ event_type: "message", role: "user", content: "hello" });

    expect(attempts.session).toBe(2);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(line.mcp_session_id).toBe(rows[0].id);
  });

  it("inside the spacing, a capture answers the last failure at once and attempts nothing", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    await vi.advanceTimersByTimeAsync(SPACING - 1_000);
    const failed = await messageOf(facts.captureFact({ content: "The user prefers green tea" }));

    expect(attempts.session).toBe(1);
    expect(failed).not.toBeNull();
    expect(failed).toMatch(/^The session could not be started: another app was changing this store\./);
    expect(failed).toMatch(/This fact was not saved; calling capture_fact again in \d+ seconds? can save it\./);
    expect(failed).not.toMatch(/startSession/);
  });

  it("is never retried in the background: only a call after the spacing attempts, once", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    // Ten spacings with nothing asking: a timer-driven retry would attempt here.
    await vi.advanceTimersByTimeAsync(10 * SPACING);
    await quiesce();
    expect(attempts.session).toBe(1);

    await facts.captureFact({ content: "The user prefers green tea" });
    expect(attempts.session).toBe(2);
    await vi.advanceTimersByTimeAsync(10 * SPACING);
    await quiesce();
    expect(attempts.session).toBe(2);
  });

  it("calls arriving together after the spacing share one attempt", async () => {
    const second = held();
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }, second.step] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);
    await vi.advanceTimersByTimeAsync(SPACING);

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
    expect(failed).toMatch(/^The session could not be started: another app was changing this store\./);
    expect(failed).toMatch(/This fact was not saved/);
  });

  it("a cause that is not a busy store is named and the person is told; the call after the spacing tries once more", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }, { fail: "disk I/O error" }] });
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    await vi.advanceTimersByTimeAsync(SPACING);
    const failed = await messageOf(facts.captureFact({ content: "The user prefers green tea" }));
    expect(attempts.session).toBe(2);
    expect(failed).toMatch(/^The session could not be started \(disk I\/O error\)\./);
    expect(failed).toMatch(/This fact was not saved\./);
    expect(failed).toMatch(/Tell the person/);
    expect(failed).toMatch(/calling capture_fact again in \d+ seconds? can save it/);
    expect(failed).not.toMatch(/startSession/);

    await vi.advanceTimersByTimeAsync(SPACING);
    const fact = await facts.captureFact({ content: "The user prefers green tea" });
    expect(attempts.session).toBe(3);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(fact?.session_id).toBe(rows[0].id);
  });

  it("a logged line that cannot be saved says the line was not saved", async () => {
    const { db } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    const failed = await messageOf(
      sessions.logEvent({ event_type: "message", role: "user", content: "hello" }),
    );
    expect(failed).toMatch(/^The session could not be started: another app was changing this store\./);
    expect(failed).toMatch(/This line was not saved; calling log_event again in \d+ seconds? can save it\./);
  });

  it("a server that has not asked for a session says it will not start on this connection, and to tell the person", async () => {
    const { db, attempts } = scripted(inner, {});
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);

    const failed = await messageOf(facts.captureFact({ content: "The user prefers green tea" }));
    expect(attempts.session).toBe(0);
    expect(failed).toMatch(/not finished connecting/);
    expect(failed).toMatch(/will not change on this connection/);
    expect(failed).toMatch(/Tell the person/);
    expect(failed).not.toMatch(/startSession/);
  });

  it("the client conversation stamp is written once, and an attempt stops at its first busy wait", async () => {
    const { db, attempts } = scripted(inner, {
      // Attempt 1: the stamp is busy, so the attempt stops (no session insert).
      // Attempt 2: the stamp lands, the session insert is busy.
      // Attempt 3: no stamp again, the session lands.
      stamp: [{ fail: BUSY }],
      session: [{ fail: BUSY }],
    });
    const sessions = sessionMod.createSessionManager(db, CONVERSATION);
    await expect(sessions.startSession("test-client", null, "proj-key")).rejects.toThrow(BUSY);
    expect(attempts).toEqual({ stamp: 1, session: 0 });

    await vi.advanceTimersByTimeAsync(SPACING);
    await expect(
      sessions.logEvent({ event_type: "message", role: "user", content: "hello" }),
    ).rejects.toThrow(/^The session could not be started/);
    expect(attempts).toEqual({ stamp: 2, session: 1 });

    await vi.advanceTimersByTimeAsync(SPACING);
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
  async function serve(db: Db, sessions: ReturnType<typeof sessionMod.createSessionManager>) {
    const facts = factMod.createFactManager(db, sessions);
    const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
    facts.registerTools(server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    return { client, server };
  }
  const text = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "");

  // Guards: these pass on main (no tool retries there) and fail on any design
  // where a read tool attempts a start (round 1's v1 did).
  it("get_session_context attempts no start and answers from one read of the session", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);
    await vi.advanceTimersByTimeAsync(SPACING);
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

  it("check_fact attempts no start", async () => {
    const { db, attempts } = scripted(inner, { session: [{ fail: BUSY }] });
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);
    await vi.advanceTimersByTimeAsync(SPACING);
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
