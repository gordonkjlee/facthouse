/**
 * "The store is busy" has one meaning: another connection holds the lock.
 * SQLite says "database is locked" (SQLITE_BUSY); Postgres says "canceling
 * statement due to lock timeout" or "could not obtain lock" (55P03). A busy
 * error wrapped as another error's cause is still busy. Pinned through the
 * callers that decide on it, so the predicate's name and home can move.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TransactionEndedError } from "../../src/db/connection.js";
import { mcpStoreMessage, STORE_BUSY_MESSAGE } from "../../src/db/store-open.js";
import { isTransientStoreRefusal } from "../../src/db/held-events.js";
import { sessionUnavailableMessage } from "../../src/tools/session-manager.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** A real SQLITE_BUSY: two connections, the second wants the write lock now. */
function realSqliteBusy(): Error {
  dir = mkdtempSync(path.join(tmpdir(), "fh-store-busy-"));
  const file = path.join(dir, "busy.db");
  const a = new DatabaseSync(file, { timeout: 0 });
  const b = new DatabaseSync(file, { timeout: 0 });
  try {
    a.exec("CREATE TABLE t (v TEXT)");
    a.exec("BEGIN IMMEDIATE");
    try {
      b.exec("BEGIN IMMEDIATE");
    } catch (err) {
      return err as Error;
    }
    throw new Error("the second writer was not refused");
  } finally {
    try {
      a.exec("ROLLBACK");
    } catch {
      // Nothing open.
    }
    a.close();
    b.close();
  }
}

/** What pg raises: a message, and the SQLSTATE in `code`. */
function pgError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code, severity: "ERROR" });
}

const busy: Array<[string, () => unknown]> = [
  ["a real SQLITE_BUSY", realSqliteBusy],
  ["SQLite's message", () => new Error("database is locked")],
  ["SQLITE_BUSY in the message", () => new Error("SQLITE_BUSY: cannot commit transaction")],
  ["a thrown string", () => "database is locked"],
  ["Postgres lock_timeout (55P03)", () => pgError("canceling statement due to lock timeout", "55P03")],
  ["Postgres NOWAIT (55P03)", () => pgError('could not obtain lock on row in relation "facts"', "55P03")],
  ["a wrapped SQLite busy", () => new Error("upgrade failed", { cause: new Error("database is locked") })],
  [
    "a doubly wrapped Postgres busy",
    () =>
      new Error("outer", {
        cause: new Error("middle", { cause: pgError("canceling statement due to lock timeout", "55P03") }),
      }),
  ],
  [
    "a transaction a lock timeout ended",
    () => new TransactionEndedError({ cause: pgError("canceling statement due to lock timeout", "55P03") }),
  ],
];

function cyclic(): Error {
  const a = new Error("first fault");
  const b = new Error("second fault", { cause: a });
  (a as Error & { cause?: unknown }).cause = b;
  return a;
}

const notBusy: Array<[string, () => unknown]> = [
  ["a full disk", () => Object.assign(new Error("database or disk is full"), { errcode: 13 })],
  ["a plain fault", () => new Error("disk I/O error")],
  ["a wrapped plain fault", () => new Error("outer", { cause: new Error("no such table: facts") })],
  ["a cyclic cause chain", cyclic],
  ["a transaction ended by a constraint", () => new TransactionEndedError({ cause: new Error("UNIQUE constraint failed") })],
];

describe("the store is busy", () => {
  it.each(busy)("a tool says the store is busy for %s", (_name, make) => {
    expect(mcpStoreMessage(make())).toBe(STORE_BUSY_MESSAGE);
  });

  it.each(busy)("a session that could not start says another app was changing the store for %s", (_name, make) => {
    expect(sessionUnavailableMessage("capture_fact", { kind: "failed", err: make() })).toMatch(
      /^The session could not be started: another app was changing this store\./,
    );
  });

  it("says the refusal lasts until the app restarts, never to try again, and claims no upgrade outcome", () => {
    // The server shows this only once it has stopped waiting for the store,
    // and nothing re-opens it: trying again cannot succeed before a restart.
    expect(STORE_BUSY_MESSAGE).not.toMatch(/try again/i);
    // Shown when an upgrade stayed busy, when it finished and a later write
    // stayed busy, and when a new store was busy at start: no upgrade claim
    // is true in all three.
    expect(STORE_BUSY_MESSAGE).not.toMatch(/upgrad/i);
    // The whole sentence, so a reworded promise of a retry or an outcome is a
    // deliberate edit here, not something a phrase check lets through.
    expect(STORE_BUSY_MESSAGE).toBe(
      "Another app was changing this store for longer than Facthouse waits, so memory is unavailable " +
        "here until this app restarts. Tell the person to restart this app once the other app has " +
        "finished with the store.",
    );
    expect(STORE_BUSY_MESSAGE).toContain("until this app restarts");
    expect(STORE_BUSY_MESSAGE).toContain("once the other app has finished");
  });

  it.each(notBusy)("%s is not busy", (_name, make) => {
    const err = make();
    expect(mcpStoreMessage(err)).not.toBe(STORE_BUSY_MESSAGE);
    expect(sessionUnavailableMessage("capture_fact", { kind: "failed", err })).not.toMatch(
      /another app was changing this store/,
    );
  });

  // The held-line loader, record and consolidate's retries share the open
  // path's predicate: a Postgres lock refusal or a wrapped busy is kept too.
  it.each(busy)("a held line refused by %s is kept for the next try", (_name, make) => {
    expect(isTransientStoreRefusal(make())).toBe(true);
  });

  it.each(notBusy.filter(([name]) => name !== "a full disk"))(
    "a held line refused by %s is not kept as a busy refusal",
    (_name, make) => {
      expect(isTransientStoreRefusal(make())).toBe(false);
    },
  );
});
