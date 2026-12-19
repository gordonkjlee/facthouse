/**
 * The disk-space limit around runs and on the surfaces a person reads:
 * what a consolidate run, the server, import, prune and `record` do and say
 * when the store's disk budget refuses something, and the engine paths those
 * rest on (the clean-up and retry inside a line's write, extract planning,
 * the set-aside retry, embedding).
 *
 * Synthetic stores in a temp folder; no model call (counting providers, or a
 * fake `claude` that exits 3 for the built CLI). Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/db/connection.js";
import type { SessionEvent } from "../../src/types/data.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase: openStoreFile, closeDatabase, pragmaRead } = await import("../../src/db/connection.js");
// Fixtures write thousands of lines one commit at a time; on a slow CI disk
// every commit waits on the disk. Durability is not what these tests check.
const openDatabase = (file: string): Db => {
  const db = openStoreFile(file);
  void db.exec("PRAGMA synchronous = OFF");
  return db;
};
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const {
  applySqliteDiskBudget,
  bindDiskBudget,
  diskBudgetFacts,
  diskBudgetRefusedMessage,
  diskBudgetStateKey,
  DiskBudgetError,
  lineAdmission,
  lineMaxBytes,
} = await import("../../src/db/disk-budget.js");
const { prunableEvents } = await import("../../src/db/prune.js");
const { advanceExtractMarksToCurrentMax } = await import("../../src/db/extract-watermarks.js");
const { afterRunRoom } = await import("../../src/db/store-open.js");
const { copySources } = await import("../../src/sources/copy.js");
const { consolidate, PROVIDER_CHECK_LINE } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { insertFact } = await import("../../src/db/facts.js");
const { quarantineCounts } = await import("../../src/db/extract-quarantine.js");
const { afterRunLines } = await import("../../src/cli/after-run.js");
const { formatConsolidate } = await import("../../src/cli/query.js");
const { runImport, IMPORT_PROMPTS } = await import("../../src/cli/import.js");
const { createCopyHeartbeat, createCopyPassCache } = await import("../../src/sources/copy.js");
const { createSessionManager } = await import("../../src/tools/session-manager.js");
const { createFactManager } = await import("../../src/tools/fact-manager.js");

const MiB = 1024 * 1024;
const BUDGET = 2 * MiB;
const KEEP = 50;
const PAGE = 4096;
const BUDGET_PAGES = Math.ceil(BUDGET / PAGE);
const CEILING_PAGES = Math.ceil((BUDGET + 4 * MiB) / PAGE);
const CLI = path.resolve(fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url)));
const SERVER = path.resolve(fileURLToPath(new URL("../../dist/index.js", import.meta.url)));

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "fh-disk-runs-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function prose(seed: number, bytes: number): string {
  let x = seed * 2654435761 + 1;
  let s = "Alex at Acme";
  while (s.length < bytes) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    s += ` w${x % 50_000}`;
  }
  return s.slice(0, bytes);
}

function bind(db: Db, bytes = BUDGET): void {
  bindDiskBudget(db, { bytes, keepPerSession: KEEP });
}

async function budgetStore(bytes = BUDGET): Promise<Db> {
  const db = openDatabase(path.join(scratch, "memory.db"));
  await applySchema(db);
  await applySqliteDiskBudget(db, bytes);
  bind(db, bytes);
  return db;
}

async function usedPages(db: Db): Promise<number> {
  return (await pragmaRead(db, "page_count")) - (await pragmaRead(db, "freelist_count"));
}

/** Read conversations of `per` lines (all but the newest 50 removable) until `pages` are used. No budget bound. */
async function readLinesTo(db: Db, pages: number, per = 100, seed = 1, bytes = 1000): Promise<void> {
  let session: string | null = null;
  for (let n = 0; (await usedPages(db)) < pages; n++) {
    if (n % per === 0) session = (await createSession(db, { source_tool: "test", project: null })).id;
    await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: prose(seed + n, bytes) });
  }
  await advanceExtractMarksToCurrentMax(db);
}

async function padTo(db: Db, pages: number): Promise<void> {
  await db.exec("CREATE TABLE IF NOT EXISTS pad(x)");
  for (let i = 0; (await usedPages(db)) < pages; i++) {
    await db.prepare("INSERT INTO pad VALUES (?)").run(`${i} ${"p".repeat(3000)}`);
  }
}

function claudeHome(): string {
  return path.join(scratch, "claude-home");
}

function transcript(name: string, lines: number, bytes: (i: number) => number = () => 1000, seed = 70_000): string {
  const file = path.join(claudeHome(), "projects", "C--dev-acme", `${name}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });
  const body = Array.from({ length: lines }, (_, i) =>
    JSON.stringify({ type: "user", sessionId: name, uuid: `${name}-${i}`, message: { role: "user", content: prose(seed + i, bytes(i)) } }),
  );
  writeFileSync(file, body.join("\n") + "\n");
  return name;
}

const copy = (db: Db) =>
  copySources(db, [{ kind: "claude-code", home: claudeHome() }]).then(
    () => null,
    (e: unknown) => e,
  );

async function linesOf(db: Db, conversation: string): Promise<number> {
  return ((await db
    .prepare("SELECT COUNT(*) AS n FROM session_events WHERE client_session_id = ? OR mcp_session_id = ?")
    .get(conversation, conversation)) as { n: number }).n;
}

const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
const CONFIG = { extraction: { enabled: true, batch_size: 100 } as never };

// ---------------------------------------------------------------------------
// Room after a run
// ---------------------------------------------------------------------------

describe("room after a run", () => {
  it("never fails a committed run when another writer holds the store", async () => {
    const db = openDatabase(path.join(scratch, "memory.db"));
    const other = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      await readLinesTo(db, BUDGET_PAGES + 4);
      bind(db);
      const facts = await diskBudgetFacts(db, "lines");
      const result: { diskBudget?: typeof facts } = { diskBudget: facts };
      // Precondition: there is a clean-up to run, and another writer holds the write lock.
      expect((await prunableEvents(db, KEEP)).events).toBeGreaterThan(0);
      await other.exec("BEGIN IMMEDIATE");
      try {
        const err = await afterRunRoom(db, scratch, result).then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeNull();
      } finally {
        await other.exec("ROLLBACK");
      }
      // The run's own report is kept as it was.
      expect(result.diskBudget).toBe(facts);
    } finally {
      await closeDatabase(other);
      await closeDatabase(db);
    }
  }, 60_000);

  it("drops a lines refusal once room is made, and keeps a line too big for the store", async () => {
    const db = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      await readLinesTo(db, BUDGET_PAGES + 4);
      bind(db);
      const result: { diskBudget?: Awaited<ReturnType<typeof diskBudgetFacts>> } = {
        diskBudget: await diskBudgetFacts(db, "lines"),
      };
      await afterRunRoom(db, scratch, result);
      expect(await usedPages(db)).toBeLessThan(BUDGET_PAGES);
      expect(result.diskBudget).toBeUndefined();
      // A line too big for the store is not helped by room: it stays reported.
      const stoppedAt = [{ conversation: "sess-alex", line: 3, lineBytes: 3 * MiB }];
      const over = await diskBudgetFacts(db, "oversized", 3 * MiB, { stoppedAt });
      const kept: { diskBudget?: typeof over } = { diskBudget: over };
      await afterRunRoom(db, scratch, kept);
      expect(kept.diskBudget?.kind).toBe("oversized");
      expect(kept.diskBudget?.stoppedAt).toEqual(stoppedAt);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// A line's write
// ---------------------------------------------------------------------------

describe("a line refused inside its write", () => {
  it("cleans up once and goes in when the clean-up made room", async () => {
    const db = openDatabase(path.join(scratch, "memory.db"));
    const other = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      await readLinesTo(db, BUDGET_PAGES - 40);
      bind(db);
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      // Another writer's 300 KB lands between this line's first check and its write.
      let injected = false;
      const own = db as unknown as { exec: (s: string) => Promise<unknown> };
      const exec = own.exec;
      own.exec = async function (s: string) {
        if (!injected && /^\s*BEGIN/i.test(s)) {
          injected = true;
          await insertEvent(other, { mcp_session_id: session, event_type: "message", role: "user", content: prose(35, 300 * 1024) });
        }
        return exec.call(db, s);
      };
      try {
        const written = await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: "Alex moved the Acme demo." });
        expect(written.id).toBeTruthy();
      } finally {
        own.exec = exec;
      }
      expect(injected).toBe(true);
      expect((await prunableEvents(db, KEEP)).events).toBe(0);
      const row = (await db.prepare("SELECT COUNT(*) AS n FROM session_events WHERE content = 'Alex moved the Acme demo.'").get()) as { n: number };
      expect(row.n).toBe(1);
    } finally {
      await closeDatabase(other);
      await closeDatabase(db);
    }
  }, 120_000);

  it("takes a line of exactly the line maximum, and refuses one byte more", async () => {
    const db = await budgetStore();
    try {
      expect(await lineAdmission(db, lineMaxBytes(BUDGET))).toBe("ok");
      expect(await lineAdmission(db, lineMaxBytes(BUDGET) + 1)).toBe("oversized");
    } finally {
      await closeDatabase(db);
    }
  });

  it("in the ceiling state a refused line says the ceiling sentence, with the ceiling's key", async () => {
    const db = await budgetStore();
    try {
      await padTo(db, CEILING_PAGES + 4);
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      const err = (await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: "Alex moved the Acme demo." }).then(
        () => null,
        (e: unknown) => e,
      )) as InstanceType<typeof DiskBudgetError> | null;
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.kind).toBe("ceiling");
      expect(err?.message).toMatch(/^The store has used its disk budget and the 4 MB kept above it/);
      transcript("sess-alex-ceiling", 5);
      const walk = (await copy(db)) as InstanceType<typeof DiskBudgetError> | null;
      expect(walk?.kind).toBe("ceiling");
      expect(diskBudgetStateKey(walk!.facts!)).toBe(diskBudgetStateKey(err!.facts!));
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

describe("copy and its recount", () => {
  it("counts the conversation a retried file wrote after the clean-up", async () => {
    const db = await budgetStore(64 * MiB);
    try {
      transcript("a-sess-alex-x", 80, () => 1000, 1_000_000);
      expect(await copy(db)).toBeNull();
      bind(db);
      // Large read lines: removing them frees whole pages.
      await readLinesTo(db, BUDGET_PAGES - 8, 100, 41, 6000);
      // The first file grows by far more than the room left: refused part-way, cleaned, retried.
      transcript("a-sess-alex-x", 110, (i) => (i < 80 ? 1000 : 3000), 1_000_000);
      const w = transcript("d-sess-alex-w", 3000, () => 1000, 1_100_000);
      const err = (await copy(db)) as InstanceType<typeof DiskBudgetError> | null;
      // Preconditions: the retried file finished, and the refusal came in the later one.
      const lastOfA = (await db
        .prepare("SELECT COUNT(*) AS n FROM session_events WHERE client_session_id = 'a-sess-alex-x' AND json_extract(metadata, '$.line') = 110")
        .get()) as { n: number };
      expect(lastOfA.n).toBe(1);
      expect(await linesOf(db, w)).toBeGreaterThan(0);
      expect(err).toBeInstanceOf(DiskBudgetError);
      const inA = await prunableEvents(db, KEEP, { conversations: new Set(["a-sess-alex-x"]) });
      expect(inA.events).toBeGreaterThan(0);
      expect(err?.facts?.reclaimable?.events).toBe((await prunableEvents(db, KEEP)).events);
    } finally {
      await closeDatabase(db);
    }
  }, 240_000);

  it("a line too big for the store names its conversation, and a run reports it after its room pass", async () => {
    const db = await budgetStore();
    try {
      transcript("sess-alex-big", 5, (i) => (i === 2 ? 2 * MiB : 1000));
      const { provider } = counting();
      const result = await consolidate(db, provider as never, CONFIG, null, { copy: true, extract: false, integrate: false }, {
        copy: () => copySources(db, [{ kind: "claude-code", home: claudeHome() }]),
      });
      await afterRunRoom(db, scratch, result);
      expect(result.diskBudget?.kind).toBe("oversized");
      const lines = afterRunLines(result, { steps: { copy: true, extract: false, integrate: false }, extractLimit: undefined, choice: "run" }, scratch);
      const said = lines.filter((l) => l.kind === "disk-budget");
      expect(said).toHaveLength(1);
      expect(said[0]!.text).toMatch(/\(line 3 of conversation sess-alex-big\)/);
      expect(said[0]!.text).toMatch(/that conversation's later lines wait until the disk budget is raised\.$/);
      expect(await linesOf(db, "sess-alex-big")).toBe(2);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Consolidate at the limit
// ---------------------------------------------------------------------------

function counting(onExtract?: (events: SessionEvent[]) => Promise<{ degraded?: boolean } | void>) {
  const seen: string[] = [];
  const provider = {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    async extractFactsFromEvents(events: SessionEvent[]) {
      for (const e of events) seen.push(String(e.content));
      const r = await onExtract?.(events);
      return r?.degraded ? { facts: [], degraded: true, degradedKind: "other" } : { facts: [], degraded: false };
    },
  };
  return { provider, seen };
}

describe("consolidate at the limit", () => {
  it("one at a time, each committed plan stops counting as work in flight", async () => {
    const db = await budgetStore();
    try {
      const sessions: string[] = [];
      for (let c = 0; c < 8; c++) {
        const s = (await createSession(db, { source_tool: "test", project: null })).id;
        sessions.push(s);
        for (let i = 0; i < 5; i++) {
          await insertEvent(db, { mcp_session_id: s, event_type: "message", role: "user", content: `Alex ${c}.${i} ${prose(c * 100 + i, 300)}` });
        }
      }
      // Room for about two plans' estimate at once, never for all eight.
      await padTo(db, CEILING_PAGES - 14);
      let calls = 0;
      const provider = {
        ...createHeuristicProvider(PERSONAL_VOCABULARY),
        extractConcurrency: 1,
        async extractFactsFromEvents() {
          calls++;
          return { facts: [], degraded: false };
        },
      };
      const result = await consolidate(db, provider as never, CONFIG, null, EXTRACT_ONLY, { extractLimit: null });
      expect(calls).toBe(8);
      expect(result.diskBudget).toBeUndefined();
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  it("a halt for the disk budget makes no provider check call", async () => {
    const db = await budgetStore();
    try {
      const a = (await createSession(db, { source_tool: "test", project: null })).id;
      await insertEvent(db, { mcp_session_id: a, event_type: "message", role: "user", content: "fail-me Alex at Acme" });
      const b = (await createSession(db, { source_tool: "test", project: null })).id;
      await insertEvent(db, { mcp_session_id: b, event_type: "message", role: "user", content: "Alex at Acme again" });
      const { provider, seen } = counting(async (events) => {
        if (events.some((e) => String(e.content).startsWith("fail-me"))) {
          await padTo(db, CEILING_PAGES);
          return { degraded: true };
        }
      });
      const result = await consolidate(db, { ...provider, extractConcurrency: 1 } as never, CONFIG, null, EXTRACT_ONLY, { extractLimit: null });
      expect(result.diskBudget?.kind).toBe("ceiling");
      expect(seen).toEqual(["fail-me Alex at Acme"]);
      expect(seen).not.toContain(PROVIDER_CHECK_LINE);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  it("the set-aside retry sends no chunk once the store is at the budget plus the reserve", async () => {
    const db = await budgetStore();
    try {
      for (const name of ["conv-alex-a", "conv-alex-b"]) {
        await insertEvent(db, { client_session_id: name, event_type: "message", role: "user", content: `fail-me ${name} at Acme` });
      }
      const failing = counting(async (events) => {
        if (events.some((e) => String(e.content).startsWith("fail-me"))) return { degraded: true };
      });
      for (let run = 1; run <= 6 && (await quarantineCounts(db)).chunks < 2; run++) {
        await insertEvent(db, { client_session_id: `conv-alex-clean-${run}`, event_type: "message", role: "user", content: `Alex clean ${run}` });
        await consolidate(db, { ...failing.provider, extractConcurrency: 1 } as never, CONFIG, null, EXTRACT_ONLY, {});
      }
      // Precondition: both chunks are set aside.
      expect((await quarantineCounts(db)).chunks).toBe(2);
      const retry = counting(async () => {
        await padTo(db, CEILING_PAGES);
      });
      const result = await consolidate(db, { ...retry.provider, extractConcurrency: 1 } as never, CONFIG, null, EXTRACT_ONLY, {
        retryQuarantine: true,
      } as never);
      expect(retry.seen).toHaveLength(1);
      expect(result.diskBudget?.kind).toBe("ceiling");
      // The chunk already sent finished and was kept; the one never sent stays set aside.
      expect((await quarantineCounts(db)).chunks).toBe(1);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  it("an embed batch refused by the disk budget is reported as the ceiling", async () => {
    const db = await budgetStore();
    try {
      for (let i = 0; i < 6; i++) {
        await insertFact(db, { content: `The user's Acme project ${i} is ${prose(7000 + i, 200)}`, domain: "work", source_type: "conversation" } as never);
      }
      const vec = (n: number) => Array.from({ length: n }, () => new Float32Array(8).fill(0.5));
      const embedder = {
        model: "fake-embed",
        dimensions: 8,
        async embed(texts: string[]) {
          if (!(texts.length === 1 && texts[0] === "dimension probe")) await padTo(db, CEILING_PAGES);
          return { vectors: vec(texts.length), model: "fake-embed", dimensions: 8 };
        },
      };
      const result = await consolidate(
        db,
        createHeuristicProvider(PERSONAL_VOCABULARY) as never,
        { ...CONFIG, embedding: { batch_size: 2 } as never },
        embedder as never,
        { copy: false, extract: false, integrate: true },
      );
      expect(result.embedding?.refused).toBe("disk-budget");
      expect(result.diskBudget?.kind).toBe("ceiling");
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  it("a run refused at the start gives its true reason on the card and over MCP", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const db = await budgetStore();
    try {
      await padTo(db, CEILING_PAGES + 2);
      const { provider } = counting();
      const result = await consolidate(db, provider as never, CONFIG, null, EXTRACT_ONLY);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toBe(diskBudgetRefusedMessage(result.diskBudget!));
      expect(formatConsolidate(result, scratch)).toMatch(/Skipped\s+disk budget — see the message above/);
      const lines = afterRunLines(result, { steps: EXTRACT_ONLY, extractLimit: undefined, choice: "run" }, scratch);
      expect(lines.filter((l) => /disk budget/.test(l.text))).toHaveLength(1);

      const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
      const sessions = createSessionManager(db);
      await sessions.startSession("test", null);
      const after: unknown[] = [];
      const facts = createFactManager(db, sessions, {
        autoLinkEvents: 0,
        intelligence: provider as never,
        serverConfig: { domains: PERSONAL_VOCABULARY, extraction: { enabled: true } } as never,
        afterRun: async (r) => void after.push(r),
      });
      facts.registerTools(server);
      const [x, y] = InMemoryTransport.createLinkedPair();
      await server.connect(x);
      const client = new Client({ name: "t", version: "0" });
      await client.connect(y);
      const r = (await client.callTool({ name: "consolidate", arguments: {} })) as { content: Array<{ text: string }> };
      const body = JSON.parse(r.content.map((c) => c.text).join("")) as Record<string, unknown>;
      expect(body.skipped).toBe(true);
      expect(body.skip_reason).toBe(body.disk_budget);
      // The server's room pass runs after every run of the tool.
      expect(after).toHaveLength(1);
      const tools = (await client.listTools()).tools;
      const description = tools.find((t) => t.name === "consolidate")?.description ?? "";
      expect(description).toMatch(/disk_budget is present while the store is at its disk budget/);
      expect(description).toMatch(/do not call consolidate again in this conversation/);
      expect(description).toMatch(/retention\.disk_budget setting/);
      expect(description).not.toMatch(/disk-space limit|facthouse [a-z]|--[a-z]/);
      await client.close();
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

describe("import at the limit", () => {
  function io() {
    const out = { chunks: [] as string[], write: (c: string) => void out.chunks.push(c) };
    const err = { chunks: [] as string[], write: (c: string) => void err.chunks.push(c) };
    return { isTTY: false, out, err, async question() { return ""; } };
  }

  for (const json of [false, true]) {
    it(`says what it copied before the refusal${json ? " (--json)" : ""}`, async () => {
      const db = await budgetStore();
      try {
        await readLinesTo(db, BUDGET_PAGES - 30, 60, 11);
        await db.exec("UPDATE extract_watermarks SET last_event_sequence = 0");
        transcript("sess-alex-import", 300, () => 1000, 500_000);
        const t = io();
        const code = await runImport({
          from: claudeHome(),
          dataDir: path.join(scratch, "store-dir"),
          json,
          io: t as never,
          withDb: (fn) => fn(db),
        });
        const copied = await linesOf(db, "sess-alex-import");
        // Precondition: some lines went in before the refusal.
        expect(copied).toBeGreaterThan(0);
        expect(copied).toBeLessThan(300);
        expect(code).toBe(1);
        const out = t.out.chunks.join("");
        if (json) {
          const body = JSON.parse(out) as { lines_inserted: number; disk_budget?: string };
          expect(body.lines_inserted).toBe(copied);
          expect(body.disk_budget).toMatch(/disk budget/);
        } else {
          expect(out).toContain(`Copied ${copied.toLocaleString("en-GB")} lines from 1 conversation.`);
          // What was copied is waiting to be read: the next step is offered.
          expect(out).toContain(IMPORT_PROMPTS.next(path.join(scratch, "store-dir")));
          expect(t.err.chunks.join("")).toMatch(/disk budget/);
        }
      } finally {
        await closeDatabase(db);
      }
    }, 120_000);
  }
});

// ---------------------------------------------------------------------------
// The built CLI and server
// ---------------------------------------------------------------------------

interface Store {
  dir: string;
  env: NodeJS.ProcessEnv;
}

function initStore(edit: (doc: Record<string, unknown>) => void = () => undefined): Store {
  const dir = path.join(scratch, "store");
  const env = { ...withoutStoreEnv(), HOME: scratch, USERPROFILE: scratch } as NodeJS.ProcessEnv;
  const init = spawnSync(process.execPath, [CLI, "init", dir, "--yes"], { encoding: "utf-8", env });
  expect(init.status, init.stderr).toBe(0);
  const claude = path.join(scratch, "claude.cjs");
  writeFileSync(claude, "process.stdin.resume();\nprocess.stdin.on('end', () => process.exit(3));\n");
  const configPath = path.join(dir, "config.json");
  const doc = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, Record<string, unknown>>;
  doc.sources = [] as never;
  doc.retention = { ...(doc.retention ?? {}), disk_budget: "1MB" };
  doc.extraction = { ...doc.extraction, enabled: false };
  doc.intelligence = { ...doc.intelligence, provider: "cli", cli: { ...((doc.intelligence?.cli as object) ?? {}), command: [process.execPath, claude] } };
  edit(doc);
  writeFileSync(configPath, JSON.stringify(doc, null, 2));
  return { dir, env };
}

async function openFor(s: Store): Promise<Db> {
  const { openStore } = await import("../../src/db/store.js");
  const { loadShippedStoreConfig } = await import("../../src/config.js");
  return openStore(s.dir, loadShippedStoreConfig(s.dir, s.env), s.env);
}

function hold(s: Store, content = "Alex said the Acme demo moved to Friday."): void {
  mkdirSync(path.join(s.dir, "held"), { recursive: true });
  const id = `held-${Math.random().toString(16).slice(2)}`;
  const created = new Date().toISOString();
  writeFileSync(
    path.join(s.dir, "held", `${created.replace(/[:.]/g, "-")}-${id}.json`),
    JSON.stringify({ id, created_at: created, role: "user", event_type: "message", content, content_type: "text", session_id: "conv-alex", speaker: null, occurred_at: created, project: null, label_project: null }),
  );
}

const heldFiles = (s: Store) => (existsSync(path.join(s.dir, "held")) ? readdirSync(path.join(s.dir, "held")).filter((n) => n.endsWith(".json")) : []);
const cli = (s: Store, args: string[], input?: string) =>
  spawnSync(process.execPath, [CLI, ...args, "--data", s.dir], { encoding: "utf-8", env: s.env, timeout: 60_000, input });

describe.runIf(existsSync(CLI))("the built CLI at the limit", () => {
  it("`prune --skipped --apply` adds a held line once it has made room", async () => {
    const s = initStore();
    const db = await openFor(s);
    try {
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      for (let i = 0; i < 10_000; i++) {
        const e = await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: `Alex old ${i} ${"z".repeat(6000)}`, occurred_at: new Date(Date.UTC(2020, 2, 1)).toISOString() }).then(
          () => null,
          (x: unknown) => x,
        );
        if (e) break;
      }
      const { recordSkippedByChoice } = await import("../../src/db/extract-skips.js");
      await recordSkippedByChoice(db, new Date(Date.UTC(2021, 0, 1)), "consolidate");
    } finally {
      await closeDatabase(db);
    }
    hold(s);
    const r = cli(s, ["prune", "--skipped", "--apply"]);
    expect(r.status, r.stderr).toBe(0);
    // Precondition: the open could not add it (skipped lines are kept by the automatic clean-up).
    expect(r.stderr).toMatch(/could not be added/);
    expect(heldFiles(s), r.stderr).toEqual([]);
  }, 120_000);

  it("`record` of a line too big for the store says it is added once the budget is raised", () => {
    const s = initStore();
    const r = cli(s, ["record"], `Alex ${"q".repeat(2 * 1024 * 1024)}`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/"held":true/);
    expect(r.stderr).toMatch(/too big|larger than/);
    expect(r.stderr).toMatch(/added once the disk budget is raised\./);
    expect(r.stderr).not.toMatch(/held until then/);
  }, 120_000);

  it("`consolidate --copy` says once which conversation waits at a line too big for the store", () => {
    const home = path.join(scratch, "claude-home");
    const s = initStore((doc) => {
      doc.sources = [{ kind: "claude-code", home }] as never;
    });
    const file = path.join(home, "projects", "C--dev-acme", "sess-alex-big.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      [0, 1, 2, 3].map((i) => JSON.stringify({ type: "user", sessionId: "sess-alex-big", uuid: `b-${i}`, message: { role: "user", content: i === 1 ? "q".repeat(2 * 1024 * 1024) : `Alex ${i}` } })).join("\n") + "\n",
    );
    const r = cli(s, ["consolidate", "--copy"]);
    expect(r.status, r.stderr).toBe(0);
    const said = r.stderr.split("\n").filter((l) => /line 2 of conversation sess-alex-big/.test(l));
    expect(said, r.stderr).toHaveLength(1);
    expect(r.stderr).not.toMatch(/\bevents?\b|database or disk is full/i);
  }, 120_000);
});

describe.runIf(existsSync(SERVER))("the built server at the limit", () => {
  it("a consolidate tool run makes room and adds a held line", async () => {
    const s = initStore();
    const db = await openFor(s);
    try {
      // Unread lines in conversations of 100 until lines are refused, then all read.
      let session: string | null = null;
      for (let i = 0; i < 10_000; i++) {
        if (i % 100 === 0) session = (await createSession(db, { source_tool: "test", project: null })).id;
        const e = await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: `Alex note ${i} ${"z".repeat(3000)}` }).then(
          () => null,
          (x: unknown) => x,
        );
        if (e) break;
      }
      await advanceExtractMarksToCurrentMax(db);
    } finally {
      await closeDatabase(db);
    }
    const srv = spawn(process.execPath, [SERVER], { env: { ...s.env, FACTHOUSE_DATA: s.dir }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    srv.stdout.on("data", (d) => (out += String(d)));
    srv.stderr.on("data", (d) => (err += String(d)));
    const send = (m: unknown) => srv.stdin.write(JSON.stringify(m) + "\n");
    const answer = async (id: number) => {
      for (let i = 0; i < 600; i++) {
        const line = out.split("\n").find((l) => l.startsWith("{") && JSON.parse(l).id === id);
        if (line) return JSON.parse(line) as { result?: { content?: Array<{ text: string }> } };
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`no answer to ${id}: ${err}`);
    };
    try {
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      await answer(1);
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      // Held after the server opened the store: only a run's room pass can add it.
      hold(s);
      send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "consolidate", arguments: {} } });
      await answer(2);
      expect(heldFiles(s), err).toEqual([]);
    } finally {
      const exited = new Promise((r) => srv.once("exit", r));
      srv.kill();
      await exited;
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// One state, one sentence; every stop told
// ---------------------------------------------------------------------------

/** A line of `bytes` characters for transcript line `i` of `name`. */
function jsonLine(name: string, i: number, content: string): string {
  return JSON.stringify({ type: "user", sessionId: name, uuid: `${name}-${i}`, message: { role: "user", content } });
}

function writeTranscript(name: string, lines: string[]): void {
  const file = path.join(claudeHome(), "projects", "C--dev-acme", `${name}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.map((c, i) => jsonLine(name, i, c)).join("\n") + "\n");
}

async function mcpConsolidate(db: Db, copyToo = false): Promise<Record<string, unknown>> {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
  const sessions = createSessionManager(db);
  await sessions.startSession("test", null);
  const { provider } = counting();
  const facts = createFactManager(db, sessions, {
    autoLinkEvents: 0,
    intelligence: provider as never,
    serverConfig: { domains: PERSONAL_VOCABULARY, extraction: { enabled: true } } as never,
    ...(copyToo ? { copy: () => copySources(db, [{ kind: "claude-code", home: claudeHome() }]) } : {}),
    // The server's own room pass.
    afterRun: (r) => afterRunRoom(db, scratch, r),
  });
  facts.registerTools(server);
  const [x, y] = InMemoryTransport.createLinkedPair();
  await server.connect(x);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(y);
  try {
    const r = (await client.callTool({ name: "consolidate", arguments: {} })) as { content: Array<{ text: string }> };
    return JSON.parse(r.content.map((c) => c.text).join("")) as Record<string, unknown>;
  } finally {
    await client.close();
  }
}

describe("one state, one sentence", () => {
  it("a run refused at its start, with read lines it can remove, gives the reason the room pass reports", async () => {
    const db = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      // Read lines with plenty removable, then non-line rows well past the budget plus the reserve,
      // so removing the read lines still leaves the store over it.
      await readLinesTo(db, BUDGET_PAGES, 100, 51, 1000);
      await padTo(db, CEILING_PAGES + 600);
      bind(db);
      expect((await prunableEvents(db, KEEP)).events).toBeGreaterThan(0);
      const body = await mcpConsolidate(db);
      expect(body.skipped).toBe(true);
      expect(body.disk_budget).toMatch(/^The store has used its disk budget/);
      expect(body.skip_reason).toBe(body.disk_budget);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  it("a run whose start finds room once read lines are removed is not refused", async () => {
    const db = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      // Read lines past the budget plus the reserve: removing them makes room.
      await readLinesTo(db, CEILING_PAGES + 2, 1000, 61, 1000);
      bind(db);
      expect((await prunableEvents(db, KEEP)).events).toBeGreaterThan(0);
      const body = await mcpConsolidate(db);
      expect(body.skipped).toBe(false);
      expect(body.skip_reason).toBeNull();
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

describe("every conversation stopped at a line too big for the store", () => {
  it("is named, by copy, by a run's report and over MCP", async () => {
    const db = await budgetStore();
    try {
      const big = "q".repeat(2 * MiB);
      writeTranscript("sess-alex-one", ["Alex one", big, "Alex one after"]);
      writeTranscript("sess-alex-two", ["Alex two", "Alex two again", big, "Alex two after"]);
      const err = (await copy(db)) as InstanceType<typeof DiskBudgetError> | null;
      expect(err).toBeInstanceOf(DiskBudgetError);
      expect(err?.message).toMatch(/^2 conversations stopped at a line larger than/);
      expect(err?.message).toMatch(/line 2 of conversation sess-alex-one/);
      expect(err?.message).toMatch(/line 3 of conversation sess-alex-two/);
      const body = await mcpConsolidate(db, true);
      expect(String(body.disk_budget)).toMatch(/line 2 of conversation sess-alex-one/);
      expect(String(body.disk_budget)).toMatch(/line 3 of conversation sess-alex-two/);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  it("is still named when the same pass is refused for lines, and on the server's next pass", async () => {
    const db = await budgetStore(1 * MiB);
    try {
      writeTranscript("a-sess-alex-big", ["Alex before", "q".repeat(2 * MiB), "Alex after"]);
      writeTranscript("b-sess-alex-fill", Array.from({ length: 400 }, (_, i) => prose(90_000 + i, 6000)));
      // The walk takes the oversized file first (older), then the one that fills the store.
      const now = Date.now() / 1000;
      const dirOf = path.join(claudeHome(), "projects", "C--dev-acme");
      utimesSync(path.join(dirOf, "a-sess-alex-big.jsonl"), now - 100, now - 100);
      utimesSync(path.join(dirOf, "b-sess-alex-fill.jsonl"), now, now);
      const cache = createCopyPassCache();
      const pass = () =>
        copySources(db, [{ kind: "claude-code", home: claudeHome() }], cache).then(
          () => null,
          (e: unknown) => e as InstanceType<typeof DiskBudgetError>,
        );
      const first = await pass();
      // Precondition: the pass ended refused for lines, after the oversized stop.
      expect(first?.kind).toBe("lines");
      expect(first?.message).toMatch(/line 2 of conversation a-sess-alex-big/i);
      // The server's next pass skips the remembered file unread, and still names it.
      const second = await pass();
      expect(second?.message).toMatch(/line 2 of conversation a-sess-alex-big/i);
      // A run's room pass keeps it however the store's state changes.
      const result: { diskBudget?: NonNullable<typeof second>["facts"] } = { diskBudget: second!.facts! };
      await db.exec("DELETE FROM session_events WHERE client_session_id = 'b-sess-alex-fill'");
      await afterRunRoom(db, scratch, result);
      expect(result.diskBudget?.kind).toBe("oversized");
      expect(diskBudgetRefusedMessage(result.diskBudget!)).toMatch(/line 2 of conversation a-sess-alex-big/i);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);

  it("the server says a refusal that stays the same once, not on every tool call", async () => {
    const db = await budgetStore();
    try {
      writeTranscript("sess-alex-big", ["Alex", "q".repeat(2 * MiB)]);
      const said: string[] = [];
      const hb = createCopyHeartbeat({
        db,
        sources: [{ kind: "claude-code", home: claudeHome() }],
        debounceMs: 0,
        onError: (e) => said.push(e.message),
      });
      for (let i = 0; i < 3; i++) await hb.copyIfGrown();
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/line 2 of conversation sess-alex-big/);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

describe("a stop the copy reported, at the ceiling", () => {
  it("is still named when the run is refused at its start", async () => {
    const db = await budgetStore();
    try {
      await padTo(db, CEILING_PAGES + 2);
      const stop = { conversation: "sess-alex-big", line: 2, lineBytes: 2 * MiB };
      let copied = 0;
      const caller = {
        copy: async (): Promise<{ events_inserted: number }> => {
          copied++;
          const err = new DiskBudgetError("oversized", { dialect: "sqlite", budgetBytes: BUDGET, stoppedAt: [stop] });
          await err.settle(db);
          throw err;
        },
      };
      const result = await consolidate(
        db,
        createHeuristicProvider() as never,
        CONFIG,
        null,
        { copy: true, extract: true, integrate: false },
        caller as never,
      );
      expect(result.skipped).toBe(true);
      expect(result.diskBudget?.kind).toBe("ceiling");
      expect(copied).toBe(1);
      expect(result.diskBudget?.stoppedAt.map((s) => s.conversation)).toEqual(["sess-alex-big"]);
      await afterRunRoom(db, scratch, result);
      expect(result.diskBudget?.stoppedAt.map((s) => s.conversation)).toEqual(["sess-alex-big"]);
      expect(diskBudgetRefusedMessage(result.diskBudget!)).toMatch(/sess-alex-big/);
    } finally {
      await closeDatabase(db);
    }
  }, 120_000);
});

describe("room after a run, when it fails", () => {
  it("logs an unexpected fault once, never silently and never twice", async () => {
    const db = await budgetStore();
    await closeDatabase(db);
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (c: string) => boolean }).write = (c: string) => {
      written.push(String(c));
      return true;
    };
    try {
      for (let i = 0; i < 2; i++) {
        const r: { diskBudget?: never } = {};
        expect(await afterRunRoom(db, scratch, r).then(() => null, (e: unknown) => e)).toBeNull();
      }
    } finally {
      (process.stderr as unknown as { write: typeof write }).write = write;
    }
    const logged = written.filter((t) => /Making room after the run did not finish/.test(t));
    expect(logged).toHaveLength(1);
  });
});

describe("what a client reads about the disk budget", () => {
  it("get_stats documents store.limit and names the setting, never a command", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { registerReadTools } = await import("../../src/tools/read-tools.js");
    const db = await budgetStore();
    try {
      const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
      registerReadTools(server, db);
      const [x, y] = InMemoryTransport.createLinkedPair();
      await server.connect(x);
      const client = new Client({ name: "t", version: "0" });
      await client.connect(y);
      const description = (await client.listTools()).tools.find((t) => t.name === "get_stats")?.description ?? "";
      expect(description).toMatch(/`store\.limit` is present only when a disk budget is set/);
      expect(description).toMatch(/lines_refused true means new conversation lines are not being saved/);
      expect(description).toMatch(/facts_refused true means facts are not being saved either/);
      expect(description).toMatch(/retention\.disk_budget setting/);
      expect(description).not.toMatch(/facthouse [a-z]|--[a-z]/);
      await client.close();
    } finally {
      await closeDatabase(db);
    }
  });

  it("at the budget plus the reserve the sentence never says lines are waiting to be read", async () => {
    const db = await budgetStore();
    try {
      await padTo(db, CEILING_PAGES + 2);
      const facts = await diskBudgetFacts(db, "ceiling");
      expect(facts.kind).toBe("ceiling");
      const text = diskBudgetRefusedMessage(facts);
      expect(text).not.toMatch(/are waiting to be read|is waiting to be read/);
      expect(text).toMatch(/kept and read once there is room\.$/);
    } finally {
      await closeDatabase(db);
    }
  });
});

describe("the clean-up's record of where it left the store", () => {
  // 1b-F2: the clean-up reads its change token after COMMIT. A plain write
  // from another caller must land neither inside the clean-up's transaction
  // nor between its COMMIT and that read, or the store is recorded as
  // cleaned while a line it could remove is there.
  it("is not moved past a plain write made while its transaction was open", async () => {
    const { reclaimForLines } = await import("../../src/db/disk-budget.js");
    const db = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      for (let i = 0; i < KEEP + 5; i++) {
        await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: `Alex read ${i}` });
      }
      await advanceExtractMarksToCurrentMax(db);
      bind(db);
      // Hold the clean-up just before its COMMIT, its delete done.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let committing = false;
      const own = db as unknown as { exec: (s: string) => Promise<unknown> };
      const exec = own.exec;
      own.exec = async function (s: string) {
        if (!committing && /^\s*COMMIT/i.test(s)) {
          committing = true;
          await gate;
        }
        return exec.call(db, s);
      };
      let first: number;
      try {
        const cleaning = reclaimForLines(db);
        for (let i = 0; i < 1000 && !committing; i++) await new Promise((r) => setImmediate(r));
        expect(committing).toBe(true);
        // A plain write from another caller: one more line in the same
        // conversation, so its oldest kept read line becomes removable.
        const plain = db
          .prepare(
            "INSERT INTO session_events (id, mcp_session_id, sequence, event_type, role, content_type, content, created_at) VALUES ('plain-line', ?, (SELECT MAX(sequence) + 1 FROM session_events), 'message', 'user', 'text', 'Alex plain', ?)",
          )
          .run(session, new Date().toISOString());
        await new Promise((r) => setImmediate(r));
        release();
        first = await cleaning;
        await plain;
      } finally {
        own.exec = exec;
      }
      expect(first).toBe(5);
      // Precondition: the plain line made one more line removable.
      expect((await prunableEvents(db, KEEP)).events).toBe(1);
      expect(await reclaimForLines(db)).toBe(1);
    } finally {
      await closeDatabase(db);
    }
  });

  it("is not moved past a write queued on the same handle while it ran", async () => {
    const { reclaimForLines } = await import("../../src/db/disk-budget.js");
    const { withTransaction } = await import("../../src/db/connection.js");
    const db = openDatabase(path.join(scratch, "memory.db"));
    try {
      await applySchema(db);
      const session = (await createSession(db, { source_tool: "test", project: null })).id;
      for (let i = 0; i < KEEP + 5; i++) {
        await insertEvent(db, { mcp_session_id: session, event_type: "message", role: "user", content: `Alex read ${i}` });
      }
      await advanceExtractMarksToCurrentMax(db);
      bind(db);
      // A write queued behind the clean-up's transaction (from outside it): one more
      // line in the same conversation, so its oldest kept read line becomes removable.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let began = false;
      const own = db as unknown as { exec: (s: string) => Promise<unknown> };
      const exec = own.exec;
      own.exec = async function (s: string) {
        if (!began && /^\s*BEGIN/i.test(s)) {
          began = true;
          await gate;
        }
        return exec.call(db, s);
      };
      let first: number;
      try {
        const cleaning = reclaimForLines(db);
        for (let i = 0; i < 1000 && !began; i++) await new Promise((r) => setImmediate(r));
        expect(began).toBe(true);
        const queued = withTransaction(db, async () => {
          await db
            .prepare(
              "INSERT INTO session_events (id, mcp_session_id, sequence, event_type, role, content_type, content, created_at) VALUES ('queued-line', ?, (SELECT MAX(sequence) + 1 FROM session_events), 'message', 'user', 'text', 'Alex queued', ?)",
            )
            .run(session, new Date().toISOString());
        });
        release();
        first = await cleaning;
        await queued;
      } finally {
        own.exec = exec;
      }
      expect(first).toBe(5);
      // Precondition: the queued line made one more line removable.
      expect((await prunableEvents(db, KEEP)).events).toBe(1);
      expect(await reclaimForLines(db)).toBe(1);
    } finally {
      await closeDatabase(db);
    }
  });
});
