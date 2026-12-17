/**
 * The disk-space limit end to end (roadmap: "Bug: disk-space limit end to end
 * (2026-12-16)"). A store at its `retention.disk_budget` must say so, once,
 * on every surface, with one next step a person can follow — and none in MCP
 * tool output.
 *
 * - 5a-1: copy at the budget raised "database table is locked" (a WAL
 *   checkpoint inside the copy transaction), never the budget refusal.
 * - 5a-2: `consolidate` opens the store twice, so a held-line refusal prints
 *   twice.
 * - 5a-3: the server's notify path drops a held-line refusal in silence.
 * - 5a-6: `prune --vacuum` sends VACUUM to Postgres, which gives nothing back.
 * - 4a-F3: the refusal names a bare CLI command (no `--data`) in MCP output
 *   and on the CLI, says "events", says nothing reclaimable remains when
 *   skipped lines hold the space, and `record` at the budget loses the line.
 * - N-1: a line too big for the pages left below the ceiling fails as a raw
 *   SQLITE_FULL; the guard only refuses when the file is exactly at its cap.
 * - 4a-F2 lives in skip-read-paths.test.ts.
 *
 * Synthetic stores only (temp `--data`, HOME at temp, store env stripped); no
 * model calls (a fake `claude` that exits 3). Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/db/connection.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { closeDatabase } = await import("../../src/db/connection.js");
const { openStore } = await import("../../src/db/store.js");
const { loadShippedStoreConfig } = await import("../../src/config.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { DiskBudgetError } = await import("../../src/db/disk-budget.js");
const { holdEvent } = await import("../../src/db/held-events.js");
const { copySources } = await import("../../src/sources/copy.js");
const { recordSkippedByChoice } = await import("../../src/db/extract-skips.js");
const { vacuum } = await import("../../src/db/prune.js");
const { attachPostgres } = await import("../../src/db/index.js");
const { createSessionManager } = await import("../../src/tools/session-manager.js");
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));
const SERVER = path.resolve(fileURLToPath(new URL("../../dist/index.js", import.meta.url)));
const BIG = "z".repeat(6000);

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "fh-disk-e2e-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

interface Store {
  dir: string;
  env: NodeJS.ProcessEnv;
  claudeHome: string;
}

/** A store made by `init`, with a 1 MB budget, a fake `claude`, and the given sources. */
/** A fake `claude` that reads every line it is sent and finds nothing. */
const ANSWERING_EMPTY =
  "process.stdin.resume();\nprocess.stdin.on('end', () => { process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '', " +
  "usage: { input_tokens: 10, output_tokens: 2 }, structured_output: { facts: [], confidence: 0.9 } }) + '\\n'); });\n";

function initStore(opts: { sources?: boolean; answering?: boolean } = {}): Store {
  const dir = path.join(scratch, "store");
  const env = { ...withoutStoreEnv(), HOME: scratch, USERPROFILE: scratch } as NodeJS.ProcessEnv;
  const init = spawnSync(process.execPath, [CLI, "init", dir, "--yes"], { encoding: "utf-8", env });
  expect(init.status, init.stderr).toBe(0);
  const claude = path.join(scratch, "claude.cjs");
  writeFileSync(
    claude,
    opts.answering ? ANSWERING_EMPTY : "process.stdin.resume();\nprocess.stdin.on('end', () => process.exit(3));\n",
  );
  const claudeHome = path.join(scratch, "claude-home");
  const configPath = path.join(dir, "config.json");
  const doc = JSON.parse(readFileSync(configPath, "utf-8"));
  doc.sources = opts.sources ? [{ kind: "claude-code", home: claudeHome }] : [];
  doc.retention = { ...(doc.retention ?? {}), disk_budget: "1MB" };
  doc.extraction = { ...doc.extraction, enabled: true, batch_size: opts.answering ? 50 : 1 };
  doc.consolidation = { ...doc.consolidation, triggers: ["threshold"] };
  doc.intelligence = {
    ...doc.intelligence,
    provider: "cli",
    cli: { ...(doc.intelligence?.cli ?? {}), command: [process.execPath, claude] },
  };
  writeFileSync(configPath, JSON.stringify(doc, null, 2));
  return { dir, env, claudeHome };
}

async function openFor(s: Store): Promise<Db> {
  return openStore(s.dir, loadShippedStoreConfig(s.dir, s.env), s.env);
}

/** Add unread lines until the budget refuses one; returns the refusal. */
async function fill(db: Db, occurredAt?: string): Promise<Error> {
  const session = await createSession(db, { source_tool: "test", project: null });
  for (let i = 0; i < 10_000; i++) {
    try {
      await insertEvent(db, {
        mcp_session_id: session.id,
        event_type: "message",
        role: "user",
        content: `Alex note ${i} ${BIG}`,
        ...(occurredAt ? { occurred_at: occurredAt } : {}),
      });
    } catch (err) {
      return err as Error;
    }
  }
  throw new Error("the budget never refused a line");
}

async function fullStore(opts: { sources?: boolean; answering?: boolean } = {}): Promise<Store> {
  const s = initStore(opts);
  const db = await openFor(s);
  const refusal = await fill(db);
  expect(refusal).toBeInstanceOf(DiskBudgetError);
  await closeDatabase(db);
  return s;
}

function hold(s: Store): void {
  const now = new Date().toISOString();
  holdEvent(s.dir, {
    id: `held-${Math.random().toString(16).slice(2)}`,
    role: "user",
    event_type: "message",
    content: "Alex said the Acme demo moved to Friday.",
    content_type: "text",
    session_id: "conv-alex",
    speaker: null,
    occurred_at: now,
    project: null,
    label_project: null,
  });
}

function writeTranscript(s: Store, lines: number): void {
  const file = path.join(s.claudeHome, "projects", "C--dev-acme", "sess-alex.jsonl");
  mkdirSync(path.dirname(file), { recursive: true });
  const body: string[] = [];
  for (let i = 0; i < lines; i++) {
    body.push(
      JSON.stringify({ type: "user", sessionId: "sess-alex", uuid: `u-${i}`, message: { role: "user", content: `Alex transcript ${i} ${BIG}` } }),
    );
  }
  writeFileSync(file, body.join("\n") + "\n");
}

const cli = (s: Store, args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args, "--data", s.dir], { encoding: "utf-8", env: s.env, timeout: 60_000 });

/** Lines of output that print a facthouse command. */
const commandLines = (text: string) => text.split("\n").filter((l) => /\bfacthouse [a-z]/.test(l));

describe.runIf(existsSync(CLI))("disk budget end to end", () => {
  it("5a-1 copy at the budget refuses with the disk budget, not a lock error (engine)", async () => {
    const s = await fullStore({ sources: true });
    writeTranscript(s, 20);
    const db = await openFor(s);
    try {
      const err = await copySources(db, [{ kind: "claude-code", home: s.claudeHome }]).then(
        () => null,
        (e: unknown) => e,
      );
      expect(String((err as Error | null)?.message)).not.toMatch(/locked/i);
      expect(err).toBeInstanceOf(DiskBudgetError);
    } finally {
      await closeDatabase(db);
    }
  }, 90_000);

  it("5a-1 `consolidate --copy` at the budget says the store is at its disk budget", async () => {
    const s = await fullStore({ sources: true });
    writeTranscript(s, 20);
    const r = cli(s, ["consolidate", "--copy"]);
    expect(r.stderr).not.toMatch(/table is locked/i);
    expect(r.stderr).toMatch(/disk budget/i);
  }, 90_000);

  // Disk-space limit PR 2 (roadmap row "Disk-space limit PR 2: one owner for telling people"):
  // one collector per command. PR 1 leaves the held-line refusal printed once per store open, as today.
  it.skip("5a-2 `consolidate` says once that a held line could not be added", async () => {
    const s = await fullStore();
    hold(s);
    const r = cli(s, ["consolidate"]);
    const said = r.stderr.match(/held line could not be added/gi) ?? [];
    expect(said.length, r.stderr).toBe(1);
  }, 90_000);

  // Disk-space limit PR 2 (roadmap row "Disk-space limit PR 2: one owner for telling people"):
  // the CLI next step.
  it.skip("4a-F3 the CLI at the budget prints one next command, and it names the store", async () => {
    const s = await fullStore();
    hold(s);
    const r = cli(s, ["consolidate", "--copy"]);
    expect(r.stderr).toMatch(/disk budget/i);
    const commands = commandLines(r.stderr);
    expect(commands, r.stderr).toHaveLength(1);
    expect(commands[0]).toContain(`--data ${s.dir.replace(/\\/g, "/")}`);
  }, 90_000);

  it("4a-F3 the refusal says lines, never events", async () => {
    const s = await fullStore();
    hold(s);
    const r = cli(s, ["consolidate", "--copy"]);
    expect(r.stderr).toMatch(/disk budget/i);
    expect(r.stderr).not.toMatch(/\bevents?\b|raw notes/i);
  }, 90_000);

  it("4a-F3 `record` at the budget keeps the line for later and exits 0", async () => {
    const s = await fullStore();
    const r = cli(s, ["record", "--content", "Alex prefers the Acme report on Mondays."]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/"held":true/);
    expect(readdirSync(path.join(s.dir, "held")).filter((n) => n.endsWith(".json"))).toHaveLength(1);
  }, 90_000);

  it("4a-F3 when skipped lines hold the space, the refusal says so instead of 'nothing reclaimable'", async () => {
    const s = initStore();
    const db = await openFor(s);
    try {
      // Old lines first, skipped by a history window while there is room.
      const session = await createSession(db, { source_tool: "test", project: null });
      for (let i = 0; i < 40; i++) {
        await insertEvent(db, {
          mcp_session_id: session.id,
          event_type: "message",
          role: "user",
          content: `Alex old ${i} ${BIG}`,
          occurred_at: new Date(Date.UTC(2020, 2, 1)).toISOString(),
        });
      }
      await recordSkippedByChoice(db, new Date(Date.UTC(2021, 0, 1)), "consolidate");
      const refusal = await fill(db, new Date().toISOString());
      expect(refusal).toBeInstanceOf(DiskBudgetError);
      expect(refusal.message).not.toMatch(/Nothing reclaimable remains/);
      expect(refusal.message).toMatch(/skipped/i);
    } finally {
      await closeDatabase(db);
    }
  }, 90_000);

  it("4a-F3 log_event at the budget: the tool output names no command and says lines", async () => {
    const s = await fullStore();
    const db = await openFor(s);
    try {
      const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
      const manager = createSessionManager(db);
      await manager.startSession("test", null);
      manager.registerTools(server);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      const client = new Client({ name: "t", version: "0" });
      await client.connect(b);
      const result = (await client.callTool({
        name: "log_event",
        arguments: { event_type: "message", role: "user", content: "Alex moved the Acme demo." },
      })) as { isError?: boolean; content: Array<{ text: string }> };
      const text = result.content.map((c) => c.text).join("");
      expect(result.isError).toBe(true);
      expect(text).toMatch(/disk budget/i);
      expect(text).not.toMatch(/facthouse |prune|--[a-z]/);
      expect(text).not.toMatch(/\bevents?\b|raw notes/i);
      await client.close();
    } finally {
      await closeDatabase(db);
    }
  }, 90_000);

  const heldFiles = (s: Store) => readdirSync(path.join(s.dir, "held")).filter((n) => n.endsWith(".json"));

  async function heldLineIn(s: Store): Promise<number> {
    // A plain open: no held-line pass of its own.
    const { openDatabase } = await import("../../src/db/connection.js");
    const db = openDatabase(path.join(s.dir, "memory.db"));
    try {
      const row = (await db
        .prepare("SELECT COUNT(*) AS n FROM session_events WHERE content = 'Alex said the Acme demo moved to Friday.'")
        .get()) as { n: number };
      return row.n;
    } finally {
      await closeDatabase(db);
    }
  }

  // At 630438d the held line is tried only when a command opens the store, which is
  // before `consolidate` reads anything; the room the run makes is never offered to it.
  it("a held line goes in after `consolidate` reads lines and room is made", async () => {
    const s = await fullStore({ answering: true });
    hold(s);
    expect(heldFiles(s)).toHaveLength(1);
    const r = cli(s, ["consolidate"]);
    expect(heldFiles(s), r.stderr).toEqual([]);
    expect(await heldLineIn(s)).toBe(1);
  }, 120_000);

  // Guard, green at 630438d: the held line's own insert at open runs the automatic
  // clean-up (outside any transaction), which removes the read lines first. The
  // design moves that clean-up and adds a held-line pass after prune's delete
  // (2b-F2); this must stay green through it.
  it("a held line goes in after `prune --apply` removes read lines", async () => {
    const s = await fullStore();
    {
      const { openDatabase } = await import("../../src/db/connection.js");
      const { advanceExtractMarksToCurrentMax } = await import("../../src/db/extract-watermarks.js");
      const db = openDatabase(path.join(s.dir, "memory.db"));
      await advanceExtractMarksToCurrentMax(db);
      await closeDatabase(db);
    }
    hold(s);
    const r = cli(s, ["prune", "--apply"]);
    expect(r.status, r.stderr).toBe(0);
    expect(heldFiles(s), r.stderr).toEqual([]);
    expect(await heldLineIn(s)).toBe(1);
  }, 120_000);

  // 5b-F5. The open's held-line insert runs the automatic clean-up first, so by
  // the time `prune --apply --vacuum` deletes, nothing is left to delete: on
  // 6abc4c3 it prints "Nothing to reclaim" and skips VACUUM (it compacts only
  // after a delete of its own), and the file keeps every freed page. With
  // `--vacuum` it compacts whenever the file has free pages.
  it("`prune --apply --vacuum` compacts the file after the automatic clean-up already removed the lines", async () => {
    const s = await fullStore();
    const { openDatabase, pragmaRead } = await import("../../src/db/connection.js");
    const pages = async () => {
      const db = openDatabase(path.join(s.dir, "memory.db"));
      try {
        return { pages: await pragmaRead(db, "page_count"), free: await pragmaRead(db, "freelist_count") };
      } finally {
        await closeDatabase(db);
      }
    };
    {
      const { advanceExtractMarksToCurrentMax } = await import("../../src/db/extract-watermarks.js");
      const db = openDatabase(path.join(s.dir, "memory.db"));
      await advanceExtractMarksToCurrentMax(db);
      await closeDatabase(db);
    }
    hold(s);
    const before = await pages();
    const r = cli(s, ["prune", "--apply", "--vacuum"]);
    expect(r.status, r.stderr).toBe(0);
    // Precondition: the held line went in at open, after its own clean-up.
    expect(heldFiles(s), r.stderr).toEqual([]);
    const after = await pages();
    expect(after.free, r.stdout).toBe(0);
    expect(after.pages, r.stdout).toBeLessThan(before.pages);
  }, 120_000);

  // Disk-space limit PR 2 (roadmap row "Disk-space limit PR 2: one owner for telling people"):
  // the server telling a held-line refusal (its own notice key). PR 1 keeps the line held;
  // it does not say so on notify.
  it.skip("5a-3 after a notify, the server says why a held line was not added", async () => {
    const s = await fullStore();
    const env = { ...s.env, FACTHOUSE_DATA: s.dir };
    const srv = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    srv.stderr.on("data", (d) => (stderr += String(d)));
    try {
      srv.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n",
      );
      srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      // Wait until the notify listener is up.
      let delivered = false;
      for (let i = 0; i < 40 && !delivered; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const probe = spawnSync(process.execPath, [CLI, "notify", "threshold", "--data", s.dir], { encoding: "utf-8", env });
        delivered = /"delivered":true/.test(probe.stdout);
      }
      expect(delivered).toBe(true);
      const before = stderr.length;
      hold(s);
      const n = spawnSync(process.execPath, [CLI, "notify", "threshold", "--data", s.dir], { encoding: "utf-8", env });
      expect(n.stdout).toMatch(/"delivered":true/);
      for (let i = 0; i < 20 && !/held line/i.test(stderr.slice(before)); i++) {
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(readdirSync(path.join(s.dir, "held")).filter((f) => f.endsWith(".json"))).toHaveLength(1);
      const said = stderr.slice(before);
      expect(said).toMatch(/held line/i);
      expect(said).toMatch(/disk budget/i);
    } finally {
      const exited = new Promise((r) => srv.once("exit", r));
      srv.kill();
      await exited;
    }
  }, 90_000);
});

describe("N-1 a line that does not fit below the budget", () => {
  it("is refused as the disk budget, not as a raw 'database or disk is full'", async () => {
    const { openDatabase, pragmaRead } = await import("../../src/db/connection.js");
    const { applySchema } = await import("../../src/db/schema.js");
    const { applySqliteDiskBudget, bindDiskBudget } = await import("../../src/db/disk-budget.js");
    const db = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      await applySqliteDiskBudget(db, 1024 * 1024);
      bindDiskBudget(db, { bytes: 1024 * 1024, keepPerSession: 50 });
      const session = await createSession(db, { source_tool: "test", project: null });
      // A few short lines, half deleted: the free pages left over make the file
      // stop a few pages short of its ceiling (measured: 252 of 256).
      for (let i = 0; i < 40; i++) {
        await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content: `Alex ${i}` });
      }
      await db.exec("DELETE FROM session_events WHERE rowid % 2 = 0");
      let refusal: Error | null = null;
      for (let i = 0; i < 10_000 && !refusal; i++) {
        await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content: `Alex note ${i} ${BIG}` }).catch(
          (e: unknown) => (refusal = e as Error),
        );
      }
      // Precondition: the file stopped short of its ceiling (the guard saw room).
      expect(await pragmaRead(db, "page_count")).toBeLessThan(await pragmaRead(db, "max_page_count"));
      expect(String(refusal)).not.toMatch(/database or disk is full/i);
      expect(refusal).toBeInstanceOf(DiskBudgetError);
    } finally {
      await closeDatabase(db);
    }
  }, 60_000);
});

describe("5a-6 prune on Postgres", () => {
  // Disk-space limit PR 2 (roadmap row "Disk-space limit PR 2: one owner for telling people"):
  // prune's Postgres report. Superseded as written: VACUUM does give space back on
  // Postgres (measured on PGlite after pruning skipped lines), so PR 2 replaces this with
  // "reports the database size before and after and claims no file rewrite", asserted so
  // that it can fail when --vacuum is passed.
  it.skip("never sends VACUUM to Postgres (measured: it gives no space back there)", async () => {
    const sent: string[] = [];
    // A Postgres handle whose every statement is recorded; nothing is run.
    const db = attachPostgres({
      async query(sql) {
        sent.push(sql);
        return { rows: [], rowCount: 0 };
      },
      async exec(sql) {
        sent.push(sql);
      },
      async close() {},
    });
    expect(db.dialect).toBe("postgres");
    await vacuum(db);
    expect(sent.filter((q) => /\bVACUUM\b/i.test(q))).toEqual([]);
  });
});

/**
 * Clean-up that actually runs. A copy refused at the budget used to roll its
 * whole file back, which put the store back under the budget: the automatic
 * clean-up then saw room, removed nothing, and the next pass was refused the
 * same way for ever. What a refusal reports must be measured after any
 * clean-up, and a write that follows a "disk full" inside a transaction must
 * never be kept (SQLite has already rolled the whole transaction back).
 */
describe("clean-up at the budget", () => {
  const BUDGET = 2 * 1024 * 1024;
  const KEEP = 50;

  /** Varied words, so the keyword index grows the way real text makes it. */
  function prose(seed: number, bytes: number): string {
    let x = seed * 2654435761 + 1;
    let s = "Alex at Acme";
    while (s.length < bytes) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      s += ` w${x % 50_000}`;
    }
    return s.slice(0, bytes);
  }

  async function budgetStore(): Promise<Db> {
    const { openDatabase } = await import("../../src/db/connection.js");
    const { applySchema } = await import("../../src/db/schema.js");
    const { applySqliteDiskBudget, bindDiskBudget } = await import("../../src/db/disk-budget.js");
    const db = openDatabase(path.join(scratch, "memory.db"));
    await applySchema(db);
    await applySqliteDiskBudget(db, BUDGET);
    bindDiskBudget(db, { bytes: BUDGET, keepPerSession: KEEP });
    return db;
  }

  async function usedPages(db: Db): Promise<number> {
    const { pragmaRead } = await import("../../src/db/connection.js");
    return (await pragmaRead(db, "page_count")) - (await pragmaRead(db, "freelist_count"));
  }

  /** Conversations of `perConversation` lines until used pages are `gapPages` under the budget. */
  async function fillTo(db: Db, gapPages: number, perConversation: number, seed: number): Promise<number> {
    const budgetPages = Math.ceil(BUDGET / 4096);
    let n = 0;
    let session: string | null = null;
    while ((await usedPages(db)) < budgetPages - gapPages) {
      if (!session || n % perConversation === 0) {
        session = (await createSession(db, { source_tool: "test", project: null })).id;
      }
      await insertEvent(db, {
        mcp_session_id: session,
        event_type: "message",
        role: "user",
        content: prose(seed + n, 1000),
      });
      n += 1;
    }
    return n;
  }

  async function markAllRead(db: Db): Promise<void> {
    const { advanceExtractMarksToCurrentMax } = await import("../../src/db/extract-watermarks.js");
    await advanceExtractMarksToCurrentMax(db);
  }

  function transcript(lines: number): { home: string; id: string } {
    const home = path.join(scratch, "claude-home");
    const id = "sess-alex-long";
    const file = path.join(home, "projects", "C--dev-acme", `${id}.jsonl`);
    mkdirSync(path.dirname(file), { recursive: true });
    const body: string[] = [];
    for (let i = 0; i < lines; i++) {
      body.push(
        JSON.stringify({ type: "user", sessionId: id, uuid: `t-${i}`, message: { role: "user", content: prose(900_000 + i, 1000) } }),
      );
    }
    writeFileSync(file, body.join("\n") + "\n");
    return { home, id };
  }

  async function linesOf(db: Db, conversation: string): Promise<number> {
    const row = (await db
      .prepare(
        "SELECT COUNT(*) AS n FROM session_events WHERE client_session_id = ? OR mcp_session_id = ?",
      )
      .get(conversation, conversation)) as { n: number };
    return row.n;
  }

  it("a transcript larger than the room left gets in when read lines can be removed to make room", async () => {
    const { prunableEvents } = await import("../../src/db/prune.js");
    const db = await budgetStore();
    try {
      // Read conversations of 100 lines: 50 of each are removable.
      await fillTo(db, 30, 100, 1);
      await markAllRead(db);
      const removable = await prunableEvents(db, KEEP);
      // Preconditions: plenty can be removed, and 30 pages (120 KB) is far less than 300 lines need.
      expect(removable.events).toBeGreaterThan(300);
      const t = transcript(300);
      const err = await copySources(db, [{ kind: "claude-code", home: t.home }]).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err, String(err)).toBeNull();
      expect(await linesOf(db, t.id)).toBe(300);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  it("a transcript larger than all the room that can be made keeps the lines that fit", async () => {
    const db = await budgetStore();
    try {
      await fillTo(db, 30, 100, 2);
      await markAllRead(db);
      // Far more than the budget holds: some lines must wait.
      const t = transcript(3000);
      const err = await copySources(db, [{ kind: "claude-code", home: t.home }]).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err).toBeInstanceOf(DiskBudgetError);
      // The lines that fitted were kept: the copy did not roll the whole file back.
      expect(await linesOf(db, t.id)).toBeGreaterThan(0);
      expect(await usedPages(db)).toBeGreaterThanOrEqual(Math.ceil(BUDGET / 4096));
    } finally {
      await closeDatabase(db);
    }
  }, 180_000);

  it("a copy refusal reports what can be removed as measured after the clean-up it ran", async () => {
    const { prunableEvents } = await import("../../src/db/prune.js");
    const db = await budgetStore();
    try {
      // Two read conversations of 70 lines (20 removable), then unread lines up to the gap.
      for (let c = 0; c < 2; c++) {
        const session = (await createSession(db, { source_tool: "test", project: null })).id;
        for (let i = 0; i < 70; i++) {
          await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: prose(3000 + c * 100 + i, 1000) });
        }
      }
      await markAllRead(db);
      expect((await prunableEvents(db, KEEP)).events).toBeGreaterThan(0);
      await fillTo(db, 30, 60, 4);
      const t = transcript(300);
      const err = (await copySources(db, [{ kind: "claude-code", home: t.home }]).then(
        () => null,
        (e: unknown) => e,
      )) as (Error & { facts?: { reclaimable?: { events: number } } }) | null;
      expect(err).toBeInstanceOf(DiskBudgetError);
      const after = await prunableEvents(db, KEEP);
      expect(err?.facts?.reclaimable?.events).toBe(after.events);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  // Not the disk limit's any more (Design v5): the limit sets no SQLite page
  // limit, so "disk full" means a full disk, as on 0.60.0. SQLite does roll the
  // whole transaction back then, and a later write in the same callback would
  // run outside it; no transaction body catches and continues today (audit in
  // Design v3). Skipped, not deleted: Open questions v5 asks where it goes.
  it.skip("a write after a caught 'disk full' inside a transaction is never kept", async () => {
    const { openDatabase, pragmaRead, pragmaWrite, withTransaction } = await import("../../src/db/connection.js");
    const db = openDatabase(path.join(scratch, "tx.db"));
    try {
      await db.exec("CREATE TABLE t(x); CREATE TABLE u(x)");
      await pragmaWrite(db, `max_page_count = ${(await pragmaRead(db, "page_count")) + 20}`);
      let full: unknown = null;
      await withTransaction(db, async () => {
        await db.prepare("INSERT INTO u VALUES ('first')").run();
        try {
          await withTransaction(db, async () => {
            for (let i = 0; i < 500; i++) await db.prepare("INSERT INTO t VALUES (?)").run("y".repeat(3000));
          });
        } catch (e) {
          full = e; // a step that treats its own failure as non-critical
        }
        await db.prepare("INSERT INTO u VALUES ('after the caught error')").run();
        throw new Error("the caller fails and expects nothing kept");
      }).catch(() => undefined);
      // Precondition: the inner block did hit the page cap.
      expect(String(full)).toMatch(/full|disk budget/i);
      const rows = (await db.prepare("SELECT x FROM u").all()) as Array<{ x: string }>;
      expect(rows.map((r) => r.x)).toEqual([]);
    } finally {
      await closeDatabase(db);
    }
  });
});

// 5b-F5 / 5b-F8 and the reserve. On 6abc4c3 the README says a full store
// prunes and then refuses "raw events", says nothing of the room kept above the
// number, and is silent on Postgres, where removing lines does not make the
// database smaller (measured: neither DELETE nor VACUUM lowers
// pg_database_size), so it must not suggest that clean-up makes room there.
// The paragraph is frozen to the design's text, and its "a tenth" and "4 MB"
// to the reserve the code computes.
describe("the README on the disk limit", () => {
  it("says what the engine does, on SQLite and on Postgres", async () => {
    const readme = readFileSync(path.resolve(fileURLToPath(new URL("../../README.md", import.meta.url))), "utf-8");
    const paragraph = readme.split(/\r?\n/).find((l) => l.startsWith("Set `retention.disk_budget`"));
    expect(paragraph).toBe(
      "Set `retention.disk_budget` in `config.json` to a size such as `\"2GB\"`. Unset is unlimited; init does not write a cap. " +
        "On SQLite (the default), when `memory.db` holds that much, new conversation lines stop being saved; lines already read that nothing needs are removed automatically first to make room. " +
        "Reading waiting lines and saving facts go on until the store is a tenth larger (at least 4 MB more), so `memory.db` can be larger than the number you set; work already under way when that is reached finishes. " +
        "A single line that would take more than that room is not saved until the number is raised. " +
        "Facts are never deleted to meet it, and removing lines always works. " +
        "On SQLite, compacting (`--vacuum`) copies the whole file so the operating system sees the smaller size; it is still a human step. " +
        "On Postgres the number is the whole database's size, which removing lines does not make smaller: when it is reached, new lines stop being saved until the number is raised; nothing is removed automatically, and facts are not held back by it.",
    );
    const budget = (await import("../../src/db/disk-budget.js")) as Record<string, unknown>;
    const reserveOf = budget.diskBudgetReserve as ((bytes: number) => number) | undefined;
    expect(typeof reserveOf).toBe("function");
    expect(reserveOf!(1024 * 1024)).toBe(4 * 1024 * 1024);
    expect(reserveOf!(2 * 1024 * 1024 * 1024)).toBe((2 * 1024 * 1024 * 1024) / 10);
  });
});
