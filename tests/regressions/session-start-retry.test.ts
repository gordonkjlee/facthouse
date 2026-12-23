/**
 * A session start that failed (the store was busy past the busy timeout, or
 * any other write error) must not leave the process without a session for
 * good: the next call that needs the session tries the start again, once,
 * shared by every call waiting on it, and a call that still cannot have a
 * session says why.
 *
 * The store is a real SQLite store behind a Db wrapper whose `INSERT INTO
 * sessions` follows a script (fail with a reason, hold until released, or
 * pass), so each attempt is counted and ordered without wall-clock waits.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db, Statement } from "../../src/db/connection.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const sessionMod = await import("../../src/tools/session-manager.js");
const factMod = await import("../../src/tools/fact-manager.js");

let scratch: string;
let inner: Db;

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fh-session-retry-"));
  inner = openDatabase(path.join(scratch, "memory.db"));
  await applySchema(inner);
});

afterEach(async () => {
  await closeDatabase(inner);
  fs.rmSync(scratch, { recursive: true, force: true });
});

type Step = { fail: string } | { hold: Promise<void>; reached: () => void } | "pass";

function held() {
  let release: () => void = () => undefined;
  let reached: () => void = () => undefined;
  const released = new Promise<void>((r) => (release = r));
  const reachedP = new Promise<void>((r) => (reached = r));
  return { step: { hold: released, reached } as Step, release, reachedP };
}

/** `INSERT INTO sessions` follows `script`, one entry per attempt; later attempts pass. */
function scripted(db: Db, script: Step[]) {
  let attempts = 0;
  const wrap = (sql: string, st: Statement): Statement => {
    const before = async () => {
      if (!/INSERT INTO sessions\b/.test(sql)) return;
      const step = script[attempts] ?? "pass";
      attempts += 1;
      if (step === "pass") return;
      if ("fail" in step) throw new Error(step.fail);
      step.reached();
      await step.hold;
    };
    return {
      run: async (...p) => (await before(), st.run(...p)),
      get: async (...p) => (await before(), st.get(...p)),
      all: async (...p) => (await before(), st.all(...p)),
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
  return { db: wrapped, attempts: () => attempts };
}

const quiesce = () => new Promise<void>((r) => setImmediate(r));

async function sessionRows(): Promise<Array<{ id: string; source_tool: string | null }>> {
  return (await inner.prepare("SELECT id, source_tool FROM sessions").all()) as Array<{
    id: string;
    source_tool: string | null;
  }>;
}

const BUSY = "database is locked";

describe("a session start that failed", () => {
  it("is tried again by the next capture, with the client the server named", async () => {
    const { db, attempts } = scripted(inner, [{ fail: BUSY }]);
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);
    expect(attempts()).toBe(1);

    const fact = await facts.captureFact({ content: "The user prefers green tea" });

    expect(attempts()).toBe(2);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].source_tool).toBe("test-client");
    expect(fact?.session_id).toBe(rows[0].id);
  });

  it("is tried again by the next logged line", async () => {
    const { db, attempts } = scripted(inner, [{ fail: BUSY }]);
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    const line = await sessions.logEvent({ event_type: "message", role: "user", content: "hello" });

    expect(attempts()).toBe(2);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(line.mcp_session_id).toBe(rows[0].id);
  });

  it("is not retried on a timer, and calls arriving together share one retry", async () => {
    const second = held();
    const { db, attempts } = scripted(inner, [{ fail: BUSY }, second.step]);
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    // Nothing asks for the session: nothing tries again.
    for (let i = 0; i < 5; i += 1) await quiesce();
    expect(attempts()).toBe(1);

    const calls = Promise.all([
      facts.captureFact({ content: "The user prefers green tea" }),
      facts.captureFact({ content: "The user lives in Leeds" }),
      sessions.logEvent({ event_type: "message", role: "user", content: "hello" }),
    ]);
    const settled = calls.then(
      () => "settled",
      (err: Error) => `rejected: ${err.message}`,
    );
    // The retry must reach the store before any call answers.
    expect(await Promise.race([second.reachedP.then(() => "retrying"), settled])).toBe("retrying");
    for (let i = 0; i < 5; i += 1) await quiesce();
    // One retry in flight, shared by all three calls.
    expect(attempts()).toBe(2);
    second.release();
    const [a, b, line] = await calls;

    expect(attempts()).toBe(2);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(a?.session_id).toBe(rows[0].id);
    expect(b?.session_id).toBe(rows[0].id);
    expect(line.mcp_session_id).toBe(rows[0].id);
  });

  it("says why when the retry fails too, and the call after that tries once more", async () => {
    const { db, attempts } = scripted(inner, [{ fail: BUSY }, { fail: "disk I/O error" }]);
    const sessions = sessionMod.createSessionManager(db);
    const facts = factMod.createFactManager(db, sessions);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    const failed = await facts.captureFact({ content: "The user prefers green tea" }).then(
      () => null,
      (err: Error) => err.message,
    );
    expect(attempts()).toBe(2);
    expect(failed).not.toBeNull();
    expect(failed).toMatch(/^The session could not be started: /);
    expect(failed).toContain("disk I/O error");
    expect(failed).not.toMatch(/startSession/);

    const fact = await facts.captureFact({ content: "The user prefers green tea" });
    expect(attempts()).toBe(3);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(fact?.session_id).toBe(rows[0].id);
  });

  it("names a busy store as the cause, not a call the assistant cannot make", async () => {
    const { db } = scripted(inner, [{ fail: BUSY }, { fail: BUSY }]);
    const sessions = sessionMod.createSessionManager(db);
    await expect(sessions.startSession("test-client", null)).rejects.toThrow(BUSY);

    const failed = await sessions
      .logEvent({ event_type: "message", role: "user", content: "hello" })
      .then(
        () => null,
        (err: Error) => err.message,
      );
    expect(failed).not.toBeNull();
    expect(failed).toMatch(/^The session could not be started: /);
    expect(failed).toMatch(/busy/i);
    expect(failed).not.toMatch(/startSession/);
  });
});
