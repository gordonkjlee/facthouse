/**
 * The disk-space limit, PR 1 (the engine), 4a-F11: a copy pass against a store
 * whose lines are refused must not read transcripts it cannot keep.
 *
 * On 6abc4c3 the copy reads a file's whole unread remainder, opens its
 * transaction, and only then meets the budget (the first insert). The server
 * walks on every tool call, so a store at its budget re-read every waiting
 * transcript each time. Under Design v5 the walk checks the limit before it
 * opens a file.
 *
 * `node:fs` is wrapped here (pass-through, counting bytes read per path), so
 * this lives in its own file. Synthetic store in a temp folder; no model call.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const io = vi.hoisted(() => ({ fdPath: new Map<number, string>(), bytesRead: new Map<string, number>() }));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const openSync = ((p: import("node:fs").PathLike, ...rest: unknown[]) => {
    const fd = (real.openSync as (...a: unknown[]) => number)(p, ...rest);
    io.fdPath.set(fd, String(p));
    return fd;
  }) as typeof real.openSync;
  const readSync = ((fd: number, ...rest: unknown[]) => {
    const n = (real.readSync as (...a: unknown[]) => number)(fd, ...rest);
    const p = io.fdPath.get(fd);
    if (p) io.bytesRead.set(p, (io.bytesRead.get(p) ?? 0) + n);
    return n;
  }) as typeof real.readSync;
  return { ...real, default: { ...real, openSync, readSync }, openSync, readSync };
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { applySqliteDiskBudget, bindDiskBudget, DiskBudgetError } = await import("../../src/db/disk-budget.js");
const { copySources } = await import("../../src/sources/copy.js");

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "fh-disk-reads-"));
  io.fdPath.clear();
  io.bytesRead.clear();
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const norm = (p: string) => path.resolve(p).toLowerCase();

describe("copy at the budget reads nothing it cannot keep", () => {
  it("a pass against a store whose lines are refused opens no transcript", async () => {
    const BUDGET = 1024 * 1024;
    const db = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      await applySqliteDiskBudget(db, BUDGET);
      bindDiskBudget(db, { bytes: BUDGET, keepPerSession: 50 });
      // Unread lines until the budget refuses one: nothing can be removed to make room.
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      let refused: unknown = null;
      for (let i = 0; i < 10_000 && !refused; i++) {
        await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: `Alex note ${i} ${"z".repeat(6000)}` }).catch(
          (e: unknown) => (refused = e),
        );
      }
      expect(refused).toBeInstanceOf(Error);
      const home = path.join(scratch, "claude-home");
      const file = path.join(home, "projects", "C--dev-acme", "sess-alex-waiting.jsonl");
      mkdirSync(path.dirname(file), { recursive: true });
      const body: string[] = [];
      for (let i = 0; i < 200; i++) {
        body.push(JSON.stringify({ type: "user", sessionId: "sess-alex-waiting", uuid: `w-${i}`, message: { role: "user", content: `Alex waiting ${i} ${"y".repeat(1000)}` } }));
      }
      writeFileSync(file, body.join("\n") + "\n");
      io.bytesRead.clear();
      const err = await copySources(db, [{ kind: "claude-code", home }]).then(
        () => null,
        (e: unknown) => e,
      );
      const read = [...io.bytesRead].filter(([p]) => norm(p) === norm(file)).reduce((n, [, b]) => n + b, 0);
      expect(read).toBe(0);
      expect(err).toBeInstanceOf(DiskBudgetError);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});
