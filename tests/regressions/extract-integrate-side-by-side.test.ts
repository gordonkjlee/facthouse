/**
 * Extract and integrate side by side: one slot per step (PR A).
 *
 * Today one lease row covers every step, so a run that only extracts (local
 * GPU, hours) refuses a run that only integrates (a paid model), and the
 * other way round. The data model already allows one extract beside one
 * integrate (an extract inserts unclaimed session facts; integrate claims and
 * fences on its own claimed count). These tests pin what PR A must deliver:
 *
 * - `--extract` and `--integrate` on two handles both run and both progress;
 * - a second run of the same step is refused, naming who holds it and since when;
 * - automatic moments (server, assistant) stand down while a run the person
 *   started holds a step, and copy still runs;
 * - the person's run takes over an automatic extract after the conversation
 *   it is reading, with a waiting signal;
 * - a crashed holder's slot is reclaimed while a live slot keeps the row fresh;
 * - a plain holder (an older engine, or `import --from`) still blocks both steps,
 *   and an older engine still sees a new run's slots as "held".
 *
 * Orderings come from held promises in fake providers, never from a time
 * ratio. Two `Db` handles on one temp SQLite file stand in for two processes
 * (each handle is its own connection with its own gate). Synthetic stores,
 * no model calls, Alex / Robin / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { STALE_LOCK_MS } = await import("../../src/db/consolidation-lock.js");
const { STORE_GUARD_FUNCTION } = await import("../../src/db/store-guard.js");
const { SCHEMA_VERSION } = await import("../../src/db/schema-version.js");
const { afterRunLines, createMomentLog } = await import("../../src/cli/after-run.js");
const { formatConsolidate } = await import("../../src/cli/query.js");
const { createTtyProgress } = await import("../../src/cli/tty-progress.js");
const { mcpConsolidatePayload } = await import("../../src/tools/fact-manager.js");
const { formatDayTime } = await import("../../src/when.js");
const { ConsolidateAbortError } = await import("../../src/intelligence/abort.js");

const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
const INTEGRATE_ONLY = { copy: false, extract: false, integrate: true };
const ALL = { copy: true, extract: true, integrate: true };
const CONFIG = { extraction: { enabled: true } } as never;

let scratch: string;
let file: string;
const handles: Db[] = [];

/** A new connection to the one store file: what a second process would open. */
function open(): Db {
  const db = openDatabase(file);
  handles.push(db);
  return db;
}

beforeEach(async () => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("FACTHOUSE_")) vi.stubEnv(key, undefined as never);
  }
  scratch = mkdtempSync(path.join(tmpdir(), "fh-side-by-side-"));
  vi.stubEnv("HOME", scratch);
  vi.stubEnv("USERPROFILE", scratch);
  vi.stubEnv("APPDATA", scratch);
  file = path.join(scratch, "memory.db");
  const first = open();
  await applySchema(first);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  for (const db of handles.splice(0)) await closeDatabase(db).catch(() => undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Held promises
// ---------------------------------------------------------------------------

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * A provider whose n-th call of a stage can be held until the test releases
 * it. Extract answers one fact per user line, worded from the line, so every
 * conversation's fact is distinct and traceable. Concurrency 1 (the default
 * for a provider that does not say otherwise), so "the conversation it is
 * reading" is exactly one conversation.
 */
function gatedProvider() {
  const base = createHeuristicProvider(PERSONAL_VOCABULARY);
  const calls = { extract: 0, classify: 0 };
  const holds = new Map<string, { started: Deferred; go: Deferred }>();
  const hold = (key: string) => {
    const h = { started: deferred(), go: deferred() };
    holds.set(key, h);
    return { started: h.started.promise, release: () => h.go.resolve() };
  };
  const gate = async (key: string) => {
    const h = holds.get(key);
    if (!h) return;
    h.started.resolve();
    await h.go.promise;
  };
  const provider = {
    ...base,
    async extractFactsFromEvents(events: Array<{ role?: string | null; content?: unknown }>) {
      calls.extract += 1;
      await gate(`extract#${calls.extract}`);
      return {
        facts: events
          .filter((e) => e.role === "user" && typeof e.content === "string")
          .map((e) => ({ content: `The user said: ${String(e.content)}` })),
        degraded: false,
        now: null,
      };
    },
    async classifyFacts(facts: Array<{ id: string; content: string; domain_hint?: string | null }>) {
      calls.classify += 1;
      await gate(`classify#${calls.classify}`);
      return base.classifyFacts(facts);
    },
  };
  return { provider: provider as never, calls, hold };
}

// ---------------------------------------------------------------------------
// Synthetic store
// ---------------------------------------------------------------------------

/** Conversations with one user line each, oldest first. */
async function conversations(db: Db, lines: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const content of lines) {
    const session = await createSession(db, { source_tool: "test-client", project: "app" });
    await insertEvent(db, {
      mcp_session_id: session.id,
      event_type: "message",
      role: "user",
      content,
    });
    ids.push(session.id);
  }
  return ids;
}

/** Facts already extracted and waiting for integrate (no domain hint: classify runs). */
async function pendingFacts(db: Db, contents: string[]): Promise<void> {
  const session = await createSession(db, { source_tool: "test-client", project: "app" });
  for (const content of contents) {
    await insertSessionFact(db, { session_id: session.id, content });
  }
}

async function sessionFacts(db: Db) {
  return (await db
    .prepare(`SELECT content, consolidation_id FROM session_facts ORDER BY created_at ASC`)
    .all()) as Array<{ content: string; consolidation_id: string | null }>;
}

async function count(db: Db, sql: string): Promise<number> {
  const row = (await db.prepare(sql).get()) as { n: number | bigint } | undefined;
  return Number(row?.n ?? 0);
}

async function lockRow(db: Db) {
  return (await db
    .prepare(`SELECT holder, started_at, heartbeat_at FROM consolidation_lock WHERE id = 1`)
    .get()) as { holder: string; started_at: string; heartbeat_at: string | null } | undefined;
}

/**
 * The 0.60 engine's lease take, verbatim (`writeLease` at 71b6696): insert,
 * else refresh our own row, else compare-and-swap a row older than the stale
 * window. An older client pinned to 0.60 runs exactly this SQL on a store a
 * new engine is consolidating.
 */
async function legacyAcquire(db: Db, holder: string): Promise<boolean> {
  const now = new Date().toISOString();
  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO consolidation_lock (id, holder, started_at, heartbeat_at)
       VALUES (1, ?, ?, ?)`,
    )
    .run(holder, now, now);
  if (inserted.changes > 0) return true;
  const existing = (await db
    .prepare(`SELECT holder, started_at, heartbeat_at FROM consolidation_lock WHERE id = 1`)
    .get()) as { holder: string; started_at: string; heartbeat_at: string | null } | undefined;
  if (!existing) return false;
  if (existing.holder === holder) return true;
  const stamp = existing.heartbeat_at ?? existing.started_at;
  if (!(Date.parse(now) - Date.parse(stamp) > STALE_LOCK_MS)) return false;
  const taken = await db
    .prepare(
      `UPDATE consolidation_lock SET holder = ?, started_at = ?, heartbeat_at = ?
       WHERE id = 1 AND holder = ? AND COALESCE(heartbeat_at, started_at) = ?`,
    )
    .run(holder, now, now, existing.holder, stamp);
  return taken.changes > 0;
}

type Busy = { step: string; by: string; since: string; reason?: string };
const busyOf = (result: unknown): Busy[] => ((result as { stepsBusy?: Busy[] }).stepsBusy ?? []);

/** Settle whichever comes first: the run, or the signal that it is waiting. */
async function firstOf<T>(run: Promise<T>, waiting: Promise<unknown>) {
  return Promise.race([
    run.then((result) => ({ kind: "finished" as const, result })),
    waiting.then(() => ({ kind: "waiting" as const })),
  ]);
}

// ---------------------------------------------------------------------------
// 1. Separate runs, separate steps: both progress
// ---------------------------------------------------------------------------

describe("--extract and --integrate side by side", () => {
  it("integrates pending facts while another run's extract is held on a model call", async () => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds", "Robin joined Acme"]);
    await pendingFacts(a, ["Alex prefers oat milk", "Robin is allergic to penicillin"]);

    const ex = gatedProvider();
    const held = ex.hold("extract#1");
    const extractRun = consolidate(a, ex.provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
    });
    await held.started;

    const integ = gatedProvider();
    const integrated = await consolidate(b, integ.provider, CONFIG, null, INTEGRATE_ONLY, {
      trigger: "cli",
    });
    // On 71b6696: skipped, "Another consolidation is in progress".
    expect(integrated.skipReason).toBeUndefined();
    expect(integrated.skipped).toBe(false);
    expect(integrated.factsIn).toBe(2);
    expect(integrated.factsIntegrated).toBe(2);

    held.release();
    const extracted = await extractRun;
    expect(extracted.skipped).toBe(false);
    expect(extracted.eventsExamined).toBe(2);
    // What extract found waits for the next integrate: not claimed, not stranded.
    const rows = await sessionFacts(a);
    const fresh = rows.filter((r) => r.content.startsWith("The user said:"));
    expect(fresh).toHaveLength(2);
    expect(fresh.every((r) => r.consolidation_id === null)).toBe(true);
    expect(await count(a, `SELECT COUNT(*) AS n FROM facts`)).toBe(2);
    expect(await lockRow(a)).toBeUndefined();
  });

  it("extracts while another run's integrate is held mid-classify, and integrate keeps only its own claim", async () => {
    const a = open();
    const b = open();
    await pendingFacts(a, ["Alex prefers oat milk", "Robin is allergic to penicillin"]);
    await conversations(a, ["Alex moved to Leeds"]);

    const integ = gatedProvider();
    const held = integ.hold("classify#1");
    const integrateRun = consolidate(a, integ.provider, CONFIG, null, INTEGRATE_ONLY, {
      trigger: "cli",
    });
    await held.started;

    const ex = gatedProvider();
    const extracted = await consolidate(b, ex.provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
    });
    // On 71b6696: skipped, "Another consolidation is in progress", no model call.
    expect(extracted.skipped).toBe(false);
    expect(ex.calls.extract).toBe(1);
    expect(extracted.eventsExamined).toBe(1);

    held.release();
    const integrated = await integrateRun;
    expect(integrated.skipped).toBe(false);
    expect(integrated.factsIntegrated).toBe(2);
    // The fact extract committed after the claim was not swept into it.
    const waiting = (await sessionFacts(a)).filter((r) => r.consolidation_id === null);
    expect(waiting.map((r) => r.content)).toEqual(["The user said: Alex moved to Leeds"]);
  });
});

// ---------------------------------------------------------------------------
// 2. The same step twice: refused, naming who and since when
// ---------------------------------------------------------------------------

describe("a second run of a held step", () => {
  it("refuses a second extract and names the run that holds it", async () => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds", "Robin joined Acme"]);
    const before = Date.now();

    const first = gatedProvider();
    const held = first.hold("extract#1");
    const firstRun = consolidate(a, first.provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
    });
    await held.started;

    const second = gatedProvider();
    const refused = await consolidate(b, second.provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
    });
    expect(refused.skipped).toBe(true);
    expect(second.calls.extract).toBe(0);
    expect(await count(a, `SELECT COUNT(*) AS n FROM session_facts`)).toBe(0);
    // On 71b6696: no stepsBusy, only the generic "Another consolidation" reason.
    const busy = busyOf(refused);
    expect(busy).toHaveLength(1);
    expect(busy[0]).toMatchObject({ step: "extract", by: "cli", reason: "held" });
    const since = Date.parse(busy[0]!.since);
    expect(since).toBeGreaterThanOrEqual(before - 1000);
    expect(since).toBeLessThanOrEqual(Date.now());

    held.release();
    expect((await firstRun).eventsExamined).toBe(2);
  });

  it("refuses a second integrate without releasing the live run's claims", async () => {
    const a = open();
    const b = open();
    await pendingFacts(a, ["Alex prefers oat milk", "Robin is allergic to penicillin"]);

    const first = gatedProvider();
    const held = first.hold("classify#1");
    const firstRun = consolidate(a, first.provider, CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" });
    await held.started;
    const claimedBefore = await count(
      a,
      `SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NOT NULL`,
    );
    expect(claimedBefore).toBe(2);

    const second = gatedProvider();
    const refused = await consolidate(b, second.provider, CONFIG, null, INTEGRATE_ONLY, {
      trigger: "cli",
    });
    expect(refused.skipped).toBe(true);
    expect(second.calls.classify).toBe(0);
    expect(
      await count(a, `SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NOT NULL`),
    ).toBe(2);
    // On 71b6696: no stepsBusy.
    expect(busyOf(refused)).toEqual([
      expect.objectContaining({ step: "integrate", by: "cli", reason: "held" }),
    ]);

    held.release();
    expect((await firstRun).factsIntegrated).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 3. Automatic moments stand down while the person's run is active (F2)
// ---------------------------------------------------------------------------

describe("automatic runs while a run the person started holds a step", () => {
  it.each([
    ["the server's session_start", "scheduler"],
    ["the assistant's consolidate tool", "mcp"],
  ] as const)("%s copies, then stands down from extract and integrate", async (_label, trigger) => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds"]);
    await pendingFacts(a, ["Alex prefers oat milk"]);

    const person = gatedProvider();
    const held = person.hold("extract#1");
    const personRun = consolidate(a, person.provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
    });
    await held.started;

    const auto = gatedProvider();
    let copies = 0;
    const result = await consolidate(b, auto.provider, CONFIG, null, ALL, {
      trigger,
      copy: async () => {
        copies += 1;
        return { events_inserted: 0 };
      },
    });
    // Copy keeps running; no model step does (integrate was free: it still stood down).
    expect(copies).toBe(1);
    expect(auto.calls.extract).toBe(0);
    expect(auto.calls.classify).toBe(0);
    expect(
      await count(a, `SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`),
    ).toBe(1);
    // On 71b6696: skipped with the generic reason and no stepsBusy.
    const busy = busyOf(result);
    expect(busy.map((b) => b.step).sort()).toEqual(["extract", "integrate"]);
    expect(busy.every((b) => b.by === "cli")).toBe(true);
    // Neither step is "being done by" the person's run (integrate is free):
    // this run stood down from both, and says so (round 1, B2).
    expect(busy.every((b) => b.reason === "stood-down")).toBe(true);

    held.release();
    await personRun;
  });
});

// ---------------------------------------------------------------------------
// 4. The person's run takes over an automatic extract (F3)
// ---------------------------------------------------------------------------

describe("the person's run finds extract held by the server", () => {
  it(
    "waits, the server hands the slot over after the conversation it is reading, and the person's run extracts the rest",
    async () => {
      const a = open();
      const b = open();
      await conversations(a, ["Alex moved to Leeds", "Robin joined Acme", "Alex adopted a cat"]);

      const server = gatedProvider();
      const reading = server.hold("extract#1");
      const serverRun = consolidate(a, server.provider, CONFIG, null, EXTRACT_ONLY, {
        trigger: "scheduler",
      });
      await reading.started;

      const person = gatedProvider();
      const waiting = deferred<unknown>();
      const personRun = consolidate(b, person.provider, CONFIG, null, EXTRACT_ONLY, {
        trigger: "cli",
        extractLimit: null,
        onStepWait: (holder: unknown) => waiting.resolve(holder),
      } as never);

      // On 71b6696 the person's run returns at once: skipped, "Another consolidation".
      const first = await firstOf(personRun, waiting.promise);
      expect(first.kind).toBe("waiting");
      expect(await waiting.promise).toMatchObject({ step: "extract", by: "server" });

      reading.release();
      const [serverResult, personResult] = await Promise.all([serverRun, personRun]);

      // The server finished the conversation in hand and read no further.
      expect(server.calls.extract).toBe(1);
      expect(serverResult.eventsExamined).toBe(1);
      expect(busyOf(serverResult)).toEqual([
        expect.objectContaining({ step: "extract", by: "cli", reason: "handed-over" }),
      ]);
      // The person's run read the other two.
      expect(personResult.skipped).toBe(false);
      expect(person.calls.extract).toBe(2);
      expect(personResult.eventsExamined).toBe(2);
      // Every conversation read exactly once.
      const contents = (await sessionFacts(a)).map((r) => r.content).sort();
      expect(contents).toEqual([
        "The user said: Alex adopted a cat",
        "The user said: Alex moved to Leeds",
        "The user said: Robin joined Acme",
      ]);
      expect(await lockRow(a)).toBeUndefined();
    },
    20_000,
  );
});

// ---------------------------------------------------------------------------
// 5. A crashed holder's slot is reclaimed; a live slot is left alone
// ---------------------------------------------------------------------------

describe("stale slots", () => {
  it("takes a dead extract slot while a live integrate slot keeps the row fresh", async () => {
    const a = open();
    await conversations(a, ["Alex moved to Leeds"]);
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const liveIntegrate = {
      id: "live-integrate",
      by: "cli",
      since: iso(now - 60_000),
      at: iso(now),
      pid: 4242,
    };
    const holder = JSON.stringify({
      v: 1,
      steps: {
        // Crashed: its own heartbeat stopped longer ago than the stale window.
        extract: {
          id: "dead-extract",
          by: "cli",
          since: iso(now - 10 * 60_000),
          at: iso(now - STALE_LOCK_MS - 60_000),
          pid: 4141,
        },
        integrate: liveIntegrate,
      },
    });
    // The row's heartbeat is fresh: the live integrate slot refreshes it.
    await a
      .prepare(
        `INSERT INTO consolidation_lock (id, holder, started_at, heartbeat_at) VALUES (1, ?, ?, ?)`,
      )
      .run(holder, iso(now - 10 * 60_000), iso(now));

    const ex = gatedProvider();
    const result = await consolidate(a, ex.provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
    });
    // On 71b6696: skipped (the row is fresh), nothing read.
    expect(result.skipped).toBe(false);
    expect(ex.calls.extract).toBe(1);
    expect(result.eventsExamined).toBe(1);

    // The live integrate slot is untouched; the dead extract slot is gone.
    const row = await lockRow(a);
    expect(row).toBeDefined();
    const after = JSON.parse(row!.holder) as { steps: Record<string, unknown> };
    expect(after.steps.extract).toBeUndefined();
    expect(after.steps.integrate).toEqual(liveIntegrate);

    // And the live slot still refuses a new integrate.
    const integ = gatedProvider();
    const refused = await consolidate(a, integ.provider, CONFIG, null, INTEGRATE_ONLY, {
      trigger: "cli",
    });
    expect(refused.skipped).toBe(true);
    expect(busyOf(refused)).toEqual([
      expect.objectContaining({ step: "integrate", by: "cli", reason: "held" }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// 6. Older engines and `import --from`: a plain holder holds everything
// ---------------------------------------------------------------------------

describe("a plain holder (an older engine, or import --from)", () => {
  it("blocks both steps and is named as another Facthouse run", async () => {
    const a = open();
    await conversations(a, ["Alex moved to Leeds"]);
    await pendingFacts(a, ["Alex prefers oat milk"]);
    const now = new Date().toISOString();
    await a
      .prepare(
        `INSERT INTO consolidation_lock (id, holder, started_at, heartbeat_at) VALUES (1, ?, ?, ?)`,
      )
      .run("6f1c2d3e-0000-4000-8000-000000000060", now, now);

    for (const steps of [EXTRACT_ONLY, INTEGRATE_ONLY]) {
      const p = gatedProvider();
      const result = await consolidate(a, p.provider, CONFIG, null, steps, { trigger: "cli" });
      expect(result.skipped).toBe(true);
      expect(p.calls.extract + p.calls.classify).toBe(0);
      const step = steps.extract ? "extract" : "integrate";
      // On 71b6696: no stepsBusy.
      expect(busyOf(result)).toEqual([expect.objectContaining({ step, by: "other", reason: "held" })]);
    }
    expect(await count(a, `SELECT COUNT(*) AS n FROM facts`)).toBe(0);
    expect(
      await count(a, `SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`),
    ).toBe(1);
  });

  // Pin (green on 71b6696, must stay green): an older engine sees a new run's
  // slots as a fresh lease and takes nothing; the row is gone once the run ends.
  it("pin: an older engine's lease take is refused while any slot is live", async () => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds"]);

    const ex = gatedProvider();
    const held = ex.hold("extract#1");
    const run = consolidate(a, ex.provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
    });
    await held.started;
    expect(await legacyAcquire(b, "older-engine")).toBe(false);

    held.release();
    await run;
    expect(await lockRow(a)).toBeUndefined();
    expect(await legacyAcquire(b, "older-engine")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 7. Surfaces: the after-run owner and the MCP wire
// ---------------------------------------------------------------------------

describe("what the person and the assistant are told", () => {
  const since = "2026-12-22T14:02:00.000Z";
  const busyResult = {
    skipped: true,
    eventsRemaining: 40,
    stepsBusy: [{ step: "extract", by: "cli", since, reason: "held" }],
  };

  it("after-run: says the busy step once, with who and since, and offers no command for it", () => {
    const lines = afterRunLines(
      busyResult as never,
      { steps: { ...EXTRACT_ONLY }, extractLimit: null, choice: "run" },
      "C:/Users/alex/.facthouse",
    );
    const busy = lines.filter((l) => l.kind === "busy");
    // On 71b6696: no busy line (no skipReason; stepsBusy is ignored).
    expect(busy).toHaveLength(1);
    expect(busy[0]!.text.toLowerCase()).toContain("extract");
    expect(busy[0]!.text).toContain(formatDayTime(Date.parse(since)));
    expect(lines.map((l) => l.text).filter((t) => t.includes("consolidate --extract"))).toEqual([]);
  });

  it("MCP: serialises steps_busy on the wire", () => {
    const payload = mcpConsolidatePayload({
      consolidationId: "c1",
      factsIn: 0,
      factsIntegrated: 0,
      factsRejected: 0,
      entitiesCreated: 0,
      entitiesLinked: 0,
      supersessions: 0,
      keptAlongside: 0,
      corroborations: 0,
      relations: [],
      eventsCopied: 0,
      eventsRemaining: 40,
      examinedThrough: 0,
      summary: null,
      openThreads: [],
      skipped: true,
      stepsBusy: [{ step: "extract", by: "cli", since, reason: "held" }],
    } as never);
    const wire = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
    // On 71b6696: the key is absent.
    expect(wire.steps_busy).toEqual([{ step: "extract", by: "cli", since, reason: "held" }]);
  });

  it("MCP: a step that found no free Postgres connection says so on the wire, not as another run", () => {
    const payload = mcpConsolidatePayload({
      consolidationId: "c1",
      factsIn: 0,
      factsIntegrated: 0,
      factsRejected: 0,
      entitiesCreated: 0,
      entitiesLinked: 0,
      supersessions: 0,
      keptAlongside: 0,
      corroborations: 0,
      relations: [],
      eventsCopied: 0,
      eventsRemaining: 0,
      examinedThrough: 0,
      summary: null,
      openThreads: [],
      skipped: false,
      stepsBusy: [{ step: "integrate", by: "other", since, reason: "held", noConnection: true }],
    } as never);
    const wire = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
    // On bf91ba9 the serialiser dropped it: the assistant read "another run is doing it".
    expect(wire.steps_busy).toEqual([
      { step: "integrate", by: "other", since, reason: "held", no_connection: true },
    ]);
  });
});

// ===========================================================================
// Design v3: what challenge round 1 found (A1–A4, B1–B6). Each test fails on
// 71b6696, and on the v2 shape, for the reason in its comment.
// ===========================================================================

/** One conversation with several user lines, in order. */
async function longConversation(db: Db, lines: string[]): Promise<string> {
  const session = await createSession(db, { source_tool: "test-client", project: "app" });
  for (const content of lines) {
    await insertEvent(db, { mcp_session_id: session.id, event_type: "message", role: "user", content });
  }
  return session.id;
}

const EXTRACT_AND_INTEGRATE = { copy: false, extract: true, integrate: true };

// ---------------------------------------------------------------------------
// 8. Situations belong to extract's commit (A1)
// ---------------------------------------------------------------------------

describe("a conversation's situation is saved with its facts", () => {
  it("an extract-only run keeps the situation of a conversation it read while an older one still waits", async () => {
    const a = open();
    await longConversation(a, ["alpha line the provider cannot read"]);
    const robin = await longConversation(a, ["Robin is planning a trip to Lisbon"]);
    const base = createHeuristicProvider(PERSONAL_VOCABULARY);
    const provider = {
      ...base,
      async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
        const text = events.map((e) => String(e.content)).join(" ");
        if (text.includes("alpha")) {
          return { facts: [], degraded: true, degradedKind: "timeout", now: null };
        }
        return {
          facts: [{ content: `The user said: ${text}` }],
          degraded: false,
          now: "Robin is planning a trip to Lisbon",
        };
      },
    } as never;
    await consolidate(a, provider, CONFIG, null, EXTRACT_ONLY, { trigger: "cli", extractLimit: null });
    // Robin's facts and mark were committed ...
    expect(await count(a, `SELECT COUNT(*) AS n FROM session_facts`)).toBe(1);
    // ... and so was the situation the next chunk of Robin's conversation reads.
    // On 71b6696: no row (the empty-run row and its situations are written only
    // when the store-wide watermark moves, and the older conversation holds it).
    const rows = (await a
      .prepare(`SELECT session_id FROM consolidations WHERE now IS NOT NULL`)
      .all()) as Array<{ session_id: string | null }>;
    expect(rows.map((r) => r.session_id)).toContain(robin);
  });
});

// ---------------------------------------------------------------------------
// 9. Slots match the step being done (A2, B2)
// ---------------------------------------------------------------------------

describe("an all-steps run holds each slot only while it does that step", () => {
  it("the owner's two terminals: --integrate integrates while consolidate --all is still extracting", async () => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds"]);
    await pendingFacts(a, ["Alex prefers oat milk", "Robin is allergic to penicillin"]);

    const t1 = gatedProvider();
    const reading = t1.hold("extract#1");
    const allRun = consolidate(a, t1.provider, CONFIG, null, EXTRACT_AND_INTEGRATE, {
      trigger: "cli",
      extractLimit: null,
    });
    await reading.started;

    const t2 = gatedProvider();
    const integrated = await consolidate(b, t2.provider, CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" });
    // On 71b6696 (and on v2, which takes the integrate slot at Phase A): skipped.
    expect(integrated.skipped).toBe(false);
    expect(integrated.factsIntegrated).toBe(2);

    reading.release();
    const all = await allRun;
    // Integrate was free again by the time the --all run reached it.
    expect(all.eventsExamined).toBe(1);
    expect(all.factsIntegrated).toBe(1);
    expect(busyOf(all)).toEqual([]);
    expect(await count(a, `SELECT COUNT(*) AS n FROM facts`)).toBe(3);
    expect(await lockRow(a)).toBeUndefined();
  });

  it("an all-steps run that reaches integrate while another run you started integrates says so; its facts wait", async () => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds"]);
    await pendingFacts(a, ["Alex prefers oat milk", "Robin is allergic to penicillin"]);

    const t1 = gatedProvider();
    const reading = t1.hold("extract#1");
    const allRun = consolidate(a, t1.provider, CONFIG, null, EXTRACT_AND_INTEGRATE, {
      trigger: "cli",
      extractLimit: null,
    });
    await reading.started;

    const t2 = gatedProvider();
    const classifying = t2.hold("classify#1");
    const integrateRun = consolidate(b, t2.provider, CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" });
    // On 71b6696 the --integrate run finishes first: refused by the one lease.
    const first = await firstOf(integrateRun, classifying.started);
    expect(first.kind).toBe("waiting");

    reading.release();
    const all = await allRun;
    expect(all.eventsExamined).toBe(1);
    // What this run found (review CC-2: the card said "Candidates in 0").
    expect(all.factsIn).toBe(1);
    expect(t1.calls.classify).toBe(0);
    expect(busyOf(all)).toEqual([
      expect.objectContaining({ step: "integrate", by: "cli", reason: "held" }),
    ]);
    // The held line says how many facts this run found wait for the next integrate.
    const held = afterRunLines(all, { steps: { ...EXTRACT_AND_INTEGRATE }, extractLimit: null, choice: "run" }, "C:/Users/alex/.facthouse")
      .filter((l) => l.kind === "busy")
      .map((l) => l.text);
    expect(held).toEqual([expect.stringContaining("1 fact this run found waits for the next integrate")]);
    const waiting = (await sessionFacts(a)).filter((r) => r.consolidation_id === null);
    expect(waiting.map((r) => r.content)).toEqual(["The user said: Alex moved to Leeds"]);

    classifying.release();
    expect((await integrateRun).factsIntegrated).toBe(2);
  });

  it("the held line counts only the facts this run found that still wait: another integrate took the earlier ones", async () => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds", "Robin joined Acme"]);

    // T1 commits the first conversation, then is held reading the second.
    const t1 = gatedProvider();
    const readingSecond = t1.hold("extract#2");
    const allRun = consolidate(a, t1.provider, CONFIG, null, EXTRACT_AND_INTEGRATE, {
      trigger: "cli",
      extractLimit: null,
    });
    await readingSecond.started;

    // T2 --integrate starts now: it claims T1's first fact and is held in classify.
    const t2 = gatedProvider();
    const classifying = t2.hold("classify#1");
    const integrateRun = consolidate(b, t2.provider, CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" });
    expect((await firstOf(integrateRun, classifying.started)).kind).toBe("waiting");

    // T1 commits the second conversation and finds integrate held.
    readingSecond.release();
    const all = await allRun;
    expect(all.factsIn).toBe(2);
    expect(busyOf(all)).toEqual([expect.objectContaining({ step: "integrate", reason: "held" })]);
    const held = afterRunLines(all, { steps: { ...EXTRACT_AND_INTEGRATE }, extractLimit: null, choice: "run" }, "C:/Users/alex/.facthouse")
      .filter((l) => l.kind === "busy")
      .map((l) => l.text);
    // On 72c3fdd: "2 facts this run found wait", though T2 had taken one.
    expect(held).toEqual([expect.stringContaining("; 1 fact this run found waits for the next integrate.")]);

    classifying.release();
    expect((await integrateRun).factsIntegrated).toBe(1);
  });

  it("a person's --extract runs while an all-steps run is in integrate's model calls", async () => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds"]);

    const t1 = gatedProvider();
    const classifying = t1.hold("classify#1");
    const allRun = consolidate(a, t1.provider, CONFIG, null, EXTRACT_AND_INTEGRATE, {
      trigger: "cli",
      extractLimit: null,
    });
    await classifying.started;
    // New lines arrive while the first run is integrating.
    await conversations(b, ["Robin joined Acme"]);

    const t2 = gatedProvider();
    const extracted = await consolidate(b, t2.provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
    });
    // On 71b6696 (and on v2, which keeps the extract slot to the end of Phase D): skipped.
    expect(extracted.skipped).toBe(false);
    expect(t2.calls.extract).toBe(1);
    expect(extracted.eventsExamined).toBe(1);

    classifying.release();
    const all = await allRun;
    expect(all.factsIntegrated).toBe(1);
    const waiting = (await sessionFacts(a)).filter((r) => r.consolidation_id === null);
    expect(waiting.map((r) => r.content)).toEqual(["The user said: Robin joined Acme"]);
  });
});

// ---------------------------------------------------------------------------
// 10. Handover at the next chunk, not the end of the conversation (B1)
// ---------------------------------------------------------------------------

describe("the assistant's consolidate (all: true) holds extract on a long conversation", () => {
  it("hands extract over at the next chunk boundary; every line is read once", async () => {
    const a = open();
    const b = open();
    // One line per chunk: batch_size 1, and two lines never fit max_content_length.
    const chunked = { extraction: { enabled: true, batch_size: 1, max_content_length: 30 } } as never;
    const lines = ["Alex moved to Leeds", "Robin joined Acme", "Alex adopted a cat", "Robin likes green tea"];
    await longConversation(a, lines);

    const assistant = gatedProvider();
    const reading = assistant.hold("extract#1");
    const assistantRun = consolidate(a, assistant.provider, chunked, null, ALL, {
      trigger: "mcp",
      extractLimit: null,
      copy: async () => ({ events_inserted: 0 }),
    });
    await reading.started;

    const person = gatedProvider();
    const waiting = deferred<unknown>();
    const personRun = consolidate(b, person.provider, chunked, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
      onStepWait: (holder: unknown) => waiting.resolve(holder),
    } as never);
    // On 71b6696 the person's run returns at once, refused.
    const first = await firstOf(personRun, waiting.promise);
    expect(first.kind).toBe("waiting");

    reading.release();
    const [assistantResult] = await Promise.all([assistantRun, personRun]);
    // On v2 the assistant's run reads all four chunks before it commits and
    // hands over: the person waits for the whole conversation.
    expect(assistant.calls.extract).toBe(1);
    expect(assistant.calls.classify).toBe(0);
    // It handed extract over and, with the person's run active, stood down
    // from integrate: both said (review CC-3: integrate was skipped unsaid).
    expect(busyOf(assistantResult)).toEqual([
      expect.objectContaining({ step: "extract", by: "cli", reason: "handed-over" }),
      expect.objectContaining({ step: "integrate", by: "cli", reason: "stood-down", holderSteps: ["extract"] }),
    ]);
    expect(person.calls.extract).toBe(3);
    const contents = (await sessionFacts(a)).map((r) => r.content).sort();
    expect(contents).toEqual(lines.map((l) => `The user said: ${l}`).sort());
    // What the assistant reads: this call did extract (a model call, a fact
    // in) before it stood down from integrate. The tool text must not say a
    // stood-down call ran no model step (re-review N1).
    const wire = mcpConsolidatePayload(assistantResult);
    expect(wire.facts_in).toBe(1);
    expect(wire.steps_busy.map((b) => [b.step, b.reason])).toEqual([
      ["extract", "handed-over"],
      ["integrate", "stood-down"],
    ]);
    // And the person reads the hand-over before the stand-down (re-review M5).
    const said = afterRunLines(assistantResult, { steps: { ...ALL }, extractLimit: null, choice: "run" }, "C:/Users/alex/.facthouse")
      .filter((l) => l.kind === "busy")
      .map((l) => l.text);
    expect(said).toHaveLength(2);
    expect(said[0]).toMatch(/^Handed extract to/);
    expect(said[1]).toMatch(/^Model steps wait while/);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 11. The person's run is visible from its first moment (B5)
// ---------------------------------------------------------------------------

describe("a person's run that is still copying", () => {
  it("an automatic moment stands down while the person's run copies", async () => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds"]);
    await pendingFacts(a, ["Alex prefers oat milk"]);

    const copying = deferred();
    const copyDone = deferred();
    const person = gatedProvider();
    const personRun = consolidate(a, person.provider, CONFIG, null, ALL, {
      trigger: "cli",
      extractLimit: null,
      copy: async () => {
        copying.resolve();
        await copyDone.promise;
        return { events_inserted: 0 };
      },
    });
    await copying.promise;

    const auto = gatedProvider();
    const result = await consolidate(b, auto.provider, CONFIG, null, ALL, {
      trigger: "scheduler",
      copy: async () => ({ events_inserted: 0 }),
    });
    // On 71b6696: the moment takes the free lease and extracts and integrates
    // everything, though the person's run started first.
    expect(auto.calls.extract).toBe(0);
    expect(auto.calls.classify).toBe(0);
    const busy = busyOf(result);
    expect(busy.map((x) => x.step).sort()).toEqual(["extract", "integrate"]);
    expect(busy.every((x) => x.by === "cli" && x.reason === "stood-down")).toBe(true);

    copyDone.resolve();
    const mine = await personRun;
    expect(mine.eventsExamined).toBe(1);
    expect(mine.factsIntegrated).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 12. Every extract write is fenced inside its transaction (A4, v2 test 4)
// ---------------------------------------------------------------------------

/**
 * The run's handle, with a thief: once the planner has read a conversation's
 * mark, the next extract write (a transaction, or a plain write to an extract
 * table) is preceded by another process replacing the lock row with its own
 * plain holder. A write that still lands was not fenced inside its own
 * transaction.
 */
function withThief(db: Db) {
  const state = { armed: false, stolen: false };
  const steal = () => {
    if (!state.armed || state.stolen) return;
    const raw = new DatabaseSync(file, { timeout: 0 });
    // What every engine's connection registers, or the write guard refuses it.
    raw.function(STORE_GUARD_FUNCTION, () => SCHEMA_VERSION);
    try {
      const now = new Date().toISOString();
      const r = raw
        .prepare(`UPDATE consolidation_lock SET holder = ?, heartbeat_at = ? WHERE id = 1`)
        .run("7a1b2c3d-0000-4000-8000-0000000000ff", now);
      state.stolen = Number(r.changes) > 0;
    } catch (e) {
      (state as Record<string, unknown>).err = String(e);
      // The run holds the write lock: nothing could be taken at this moment.
    } finally {
      raw.close();
    }
  };
  const extractWrite = /^\s*(INSERT|UPDATE|DELETE)\b[\s\S]*\b(session_facts|extract_\w+)\b/i;
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === "transaction") {
        return async <T>(fn: () => Promise<T>) => {
          steal();
          return target.transaction(fn);
        };
      }
      if (prop === "prepare") {
        return (sql: string) => {
          if (/last_event_sequence AS seq/.test(sql)) state.armed = true;
          const stmt = target.prepare(sql);
          if (!extractWrite.test(sql)) return stmt;
          return new Proxy(stmt, {
            get(s, p) {
              const v = Reflect.get(s, p, s) as unknown;
              if (p === "run" && typeof v === "function") {
                return (...args: unknown[]) => {
                  steal();
                  return (v as (...a: unknown[]) => unknown).apply(s, args);
                };
              }
              return typeof v === "function" ? (v as () => unknown).bind(s) : v;
            },
          });
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as () => unknown).bind(target) : v;
    },
  }) as Db;
  return { db: proxy, state };
}

describe("extract writes nothing once its slot is gone", () => {
  it.each([
    ["a walked conversation's facts and mark", "Alex moved to Leeds", 0],
    // Shorter than min_content_length: planned as a skip, no model call, only its mark moves.
    ["a skipped conversation's mark", "ok", 10],
  ] as const)("%s", async (_label, content, minLength) => {
    const a = open();
    const id = await longConversation(a, [content]);
    const thief = withThief(a);
    const ex = gatedProvider();
    const config = { extraction: { enabled: true, min_content_length: minLength } } as never;
    await consolidate(thief.db, ex.provider, config, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
    }).catch(() => undefined);
    expect(thief.state).toEqual({ armed: true, stolen: true });
    expect(ex.calls.extract).toBe(minLength === 0 ? 1 : 0);
    // On 71b6696 the ownership check runs before the transaction (or, for a
    // skipped conversation's mark, before a plain write), so the write lands
    // after the row was taken.
    expect(await count(a, `SELECT COUNT(*) AS n FROM session_facts`)).toBe(0);
    expect(
      await count(a, `SELECT COUNT(*) AS n FROM extract_watermarks WHERE conversation_id = '${id}'`),
    ).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 13. A busy store does not kill an extract run (A3)
// ---------------------------------------------------------------------------

describe("another process's write transaction during an extract commit", () => {
  it("retries the commit instead of failing the run", async () => {
    const a = open();
    await conversations(a, ["Alex moved to Leeds", "Robin joined Acme", "Alex adopted a cat"]);
    // Stands in for integrate's Phase D in another process: it holds the
    // write lock past one busy timeout, then commits.
    const other = new DatabaseSync(file, { timeout: 0 });
    let calls = 0;
    const base = createHeuristicProvider(PERSONAL_VOCABULARY);
    const provider = {
      ...base,
      async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
        calls += 1;
        if (calls === 2) {
          other.exec("BEGIN IMMEDIATE");
          setTimeout(() => {
            try {
              other.exec("COMMIT");
            } catch {
              // already ended
            }
          }, 300);
        }
        return {
          facts: events.map((e) => ({ content: `The user said: ${String(e.content)}` })),
          degraded: false,
          now: null,
        };
      },
    } as never;
    let error: unknown = null;
    try {
      await consolidate(a, provider, CONFIG, null, EXTRACT_ONLY, { trigger: "cli", extractLimit: null });
    } catch (err) {
      error = err;
    } finally {
      try {
        other.exec("COMMIT");
      } catch {
        // already committed
      }
      other.close();
    }
    // On 71b6696: "database is locked", one conversation of three kept.
    expect(error).toBeNull();
    expect(await count(a, `SELECT COUNT(*) AS n FROM session_facts`)).toBe(3);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 14. What each surface says (B2 copy, B3, B4, B6)
// ---------------------------------------------------------------------------

describe("busy and stood-down, said truly and once", () => {
  const since = "2026-12-22T14:02:00.000Z";
  const stoodDown = {
    skipped: true,
    eventsCopied: 0,
    eventsRemaining: 40,
    stepsBusy: [
      { step: "extract", by: "cli", since, reason: "stood-down" },
      { step: "integrate", by: "cli", since, reason: "stood-down" },
    ],
  };
  const serverScope = { steps: { ...ALL }, extractLimit: undefined, choice: "run" as const };

  it("after-run: a stood-down run says it left the steps to the person's run, in one line", () => {
    const lines = afterRunLines(stoodDown as never, serverScope, "C:/Users/alex/.facthouse");
    const busy = lines.filter((l) => l.kind === "busy");
    // On 71b6696: no busy line. On v2: one line per step, each saying another
    // run "is doing" it, though integrate was free.
    expect(busy).toHaveLength(1);
    expect(busy[0]!.text).toContain(formatDayTime(Date.parse(since)));
    expect(busy[0]!.text).not.toMatch(/is (extracting|integrating|running)/i);
    expect(lines.map((l) => l.text).filter((t) => /consolidate --/.test(t))).toEqual([]);
  });

  it("the card says busy once, pointing to the message above", () => {
    const card = formatConsolidate(
      {
        ...stoodDown,
        skipReason: "Left extract and integrate to the consolidate run you started.",
        stepsBusy: [{ step: "extract", by: "cli", since, reason: "held" }],
      } as never,
      "C:/Users/alex/.facthouse",
    );
    // On 71b6696: the card repeats the skip reason the after-run line already said.
    expect(card).toContain("busy — see the message above");
    expect(card).not.toContain("Left extract and integrate");
  });

  it("the server's moment log says a busy state once and a new one again", () => {
    const written: string[] = [];
    const log = createMomentLog((t) => written.push(t));
    log(afterRunLines(stoodDown as never, serverScope, "C:/Users/alex/.facthouse"));
    log(afterRunLines(stoodDown as never, serverScope, "C:/Users/alex/.facthouse"));
    // On 71b6696: nothing written (no busy line).
    expect(written).toHaveLength(1);
    const later = "2026-12-22T16:30:00.000Z";
    const next = {
      ...stoodDown,
      stepsBusy: stoodDown.stepsBusy.map((b) => ({ ...b, since: later })),
    };
    log(afterRunLines(next as never, serverScope, "C:/Users/alex/.facthouse"));
    expect(written).toHaveLength(2);
    expect(written[1]).toContain(formatDayTime(Date.parse(later)));
  });

  it("a --json run that waits says so on stderr, once", () => {
    const out: string[] = [];
    const err: string[] = [];
    const stream = (sink: string[]) =>
      ({ isTTY: false, columns: 80, write: (t: string) => (sink.push(t), true), on() {}, off() {} }) as never;
    const progress = createTtyProgress({ json: true, out: stream(out), err: stream(err), tickMs: 0 });
    const holder = { step: "extract", by: "server", since, reason: "held" };
    // On 71b6696: no wait signal on the progress owner (TypeError).
    (progress as unknown as { onStepWait: (h: unknown) => void }).onStepWait(holder);
    (progress as unknown as { onStepWait: (h: unknown) => void }).onStepWait(holder);
    expect(out).toEqual([]);
    expect(err.join("")).toMatch(/wait/i);
    expect(err.filter((t) => /wait/i.test(t))).toHaveLength(1);
    progress.stop();
  });
});

// ===========================================================================
// Design v4: what challenge round 2 found (R2A-1..6, R2B-2..3). Each test
// fails on origin/main 583a478 (source identical to 71b6696), and on the v3
// shape, for the reason in its comment. The host queue (R2B-1) is
// tests/regressions/local-host-turns.test.ts.
// ===========================================================================

/** A gated provider whose summaries say which run wrote them. */
function labelled(gp: ReturnType<typeof gatedProvider>, label: string) {
  const provider = gp.provider as unknown as Record<string, unknown>;
  return {
    ...gp,
    provider: {
      ...provider,
      async summarise() {
        return { summary: `summary by ${label}`, openThreads: [] };
      },
    } as never,
  };
}

async function newestSummaryOf(db: Db, sessionId: string): Promise<string | null> {
  const row = (await db
    .prepare(
      `SELECT summary FROM consolidations
       WHERE session_id = ? AND summary IS NOT NULL
       ORDER BY created_at DESC, last_event_sequence DESC, rowid DESC LIMIT 1`,
    )
    .get(sessionId)) as { summary: string } | undefined;
  return row?.summary ?? null;
}

// ---------------------------------------------------------------------------
// 15. A summary lands in a row stamped when the summary is written (R2A-1)
// ---------------------------------------------------------------------------

describe("the newest summary of a conversation is the one written last", () => {
  it("an all-steps run's summary is not shadowed by another run's summary written while it extracted", async () => {
    const a = open();
    const b = open();
    const alex = await longConversation(a, ["Alex moved to Leeds"]);
    await longConversation(a, ["Robin joined Acme"]);
    // Alex's conversation already has a fact waiting for integrate.
    await insertSessionFact(a, { session_id: alex, content: "Alex prefers oat milk" });

    const base = Date.parse("2026-12-22T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(base);
    try {
      // T2 --integrate claims Alex's waiting fact and is held in classify.
      const t2 = labelled(gatedProvider(), "T2");
      const classifying = t2.hold("classify#1");
      const integrateRun = consolidate(b, t2.provider, CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" });
      expect((await firstOf(integrateRun, classifying.started)).kind).toBe("waiting");

      // T1 consolidate --all commits Alex's conversation (its situation row,
      // stamped now) and is held reading Robin's.
      const t1 = labelled(gatedProvider(), "T1");
      const readingRobin = t1.hold("extract#2");
      const allRun = consolidate(a, t1.provider, CONFIG, null, EXTRACT_AND_INTEGRATE, {
        trigger: "cli",
        extractLimit: null,
      });
      // On origin/main T1 finishes first: refused by the one lease.
      expect((await firstOf(allRun, readingRobin.started)).kind).toBe("waiting");

      // T2 finishes and writes its summary of Alex's conversation, later.
      vi.setSystemTime(base + 1_000);
      classifying.release();
      expect((await integrateRun).factsIntegrated).toBe(1);
      expect(await newestSummaryOf(a, alex)).toBe("summary by T2");

      // T1 integrates Alex's new fact and summarises the conversation, later still.
      vi.setSystemTime(base + 2_000);
      readingRobin.release();
      const all = await allRun;
      expect(all.factsIntegrated).toBe(2);
      // On the v3 shape T1's summary goes into the situation row stamped at
      // base, and T2's row (base + 1 s) stays the newest for good.
      expect(await newestSummaryOf(a, alex)).toBe("summary by T1");
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// 16. Closed topic gists come from the saved situation rows (R2A-2 / R2B-5)
// ---------------------------------------------------------------------------

describe("a topic closed by an extract-only run reaches the next integrate's summary", () => {
  it("--extract, then --integrate: summarise is given the gist of the topic that closed", async () => {
    const a = open();
    const closedSeen: string[][] = [];
    const provider = (outcome: () => Record<string, unknown>) =>
      ({
        ...createHeuristicProvider(PERSONAL_VOCABULARY),
        async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
          return {
            facts: events.filter((e) => e.content).map((e) => ({ content: String(e.content), domain_hint: "preferences" })),
            degraded: false,
            ...outcome(),
          };
        },
        async summarise(_f: unknown, _i: unknown, _p: unknown, closed?: string[]) {
          closedSeen.push(closed ?? []);
          return { summary: "summary", openThreads: [] };
        },
      }) as never;
    await insertEvent(a, { client_session_id: "sess-aaa", event_type: "message", role: "user", content: "Alex is trying oat milk." });
    await consolidate(a, provider(() => ({ now: "oat-milk work" })), CONFIG);
    await insertEvent(a, { client_session_id: "sess-aaa", event_type: "message", role: "user", content: "Alex is allergic to shellfish." });
    closedSeen.length = 0;

    const shift = () => ({ now: "shellfish allergy", topic_shifted: true });
    await consolidate(a, provider(shift), CONFIG, null, EXTRACT_ONLY, { trigger: "cli", extractLimit: null });
    await consolidate(a, provider(shift), CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" });
    // On origin/main (and v3) the gist lives only in the extract run's memory:
    // the integrate run summarises with [] although the saved segments hold it.
    expect(closedSeen.flat()).toContain("oat-milk work");
  });
});

// ---------------------------------------------------------------------------
// 17. The yield covers the parked re-read phase, per chunk (R2A-3)
// ---------------------------------------------------------------------------

describe("an automatic run re-reading a parked range when a person's run wants extract", () => {
  it("stops before the next chunk; the range stays parked; the person's run is not kept waiting for the whole range", async () => {
    const a = open();
    const b = open();
    for (let i = 0; i < 6; i++) {
      await insertEvent(a, { client_session_id: "sess-aaa", event_type: "message", role: "user", content: `Alex line ${i}` });
    }
    const seqs = ((await a.prepare(`SELECT sequence FROM session_events ORDER BY sequence`).all()) as Array<{ sequence: number }>).map((r) => Number(r.sequence));
    const now = new Date().toISOString();
    await a
      .prepare(
        `INSERT INTO extract_quarantine (kind, conversation_id, start_sequence, end_sequence, consecutive_runs, last_kind, first_failed_at, last_failed_at, quarantined_at)
         VALUES ('client','sess-aaa',?,?,3,'other',?,?,?)`,
      )
      .run(seqs[0], seqs[5], now, now, now);
    const { setConversationExtractThrough } = await import("../../src/db/extract-watermarks.js");
    await setConversationExtractThrough(a, { kind: "client", id: "sess-aaa" } as never, seqs[5]!);

    // One line per chunk; an HTTP extract provider re-reads parked ranges first.
    const parkedConfig = {
      extraction: { enabled: true, batch_size: 1, max_content_length: 30 },
      intelligence: { provider: "http", api_key: null },
    } as never;
    const server = gatedProvider();
    const reading = server.hold("extract#1");
    const serverRun = consolidate(a, server.provider, parkedConfig, null, EXTRACT_ONLY, { trigger: "scheduler" });
    await reading.started;

    const person = gatedProvider();
    const waiting = deferred<unknown>();
    const personRun = consolidate(b, person.provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
      onStepWait: (holder: unknown) => waiting.resolve(holder),
    } as never);
    // On origin/main the person's run returns at once, refused.
    expect((await firstOf(personRun, waiting.promise)).kind).toBe("waiting");

    reading.release();
    const [serverResult] = await Promise.all([serverRun, personRun]);
    // On the v3 shape the re-read loop checks once per range: six chunks.
    expect(server.calls.extract).toBe(1);
    expect(busyOf(serverResult)).toEqual([
      expect.objectContaining({ step: "extract", by: "cli", reason: "handed-over" }),
    ]);
    // Cut short like a budget cut: the range stays parked, unread.
    expect(await count(a, `SELECT COUNT(*) AS n FROM extract_quarantine WHERE conversation_id = 'sess-aaa'`)).toBe(1);
    expect(await count(a, `SELECT COUNT(*) AS n FROM session_facts`)).toBe(0);
  }, 20_000);
});

describe("an automatic run that yields after a failed re-read of a parked range", () => {
  it("writes that range's re-read mark before it gives extract up, so it is not re-read automatically again", async () => {
    const a = open();
    const b = open();
    const { listQuarantined, isFitRetried } = await import("../../src/db/extract-quarantine.js");
    const { setConversationExtractThrough } = await import("../../src/db/extract-watermarks.js");
    // Range A: one line the model answers in the wrong shape. Range B: two lines.
    await insertEvent(a, { client_session_id: "sess-aaa", event_type: "message", role: "user", content: "Alex line one" });
    for (const content of ["Robin is learning the cello", "Robin moved to a new flat"]) {
      await insertEvent(a, { client_session_id: "sess-bbb", event_type: "message", role: "user", content });
    }
    const seqs = ((await a.prepare(`SELECT sequence FROM session_events ORDER BY sequence`).all()) as Array<{ sequence: number }>).map((r) => Number(r.sequence));
    const now = new Date().toISOString();
    const park = async (conv: string, from: number, to: number) => {
      await a
        .prepare(
          `INSERT INTO extract_quarantine (kind, conversation_id, start_sequence, end_sequence, consecutive_runs, last_kind, first_failed_at, last_failed_at, quarantined_at)
           VALUES ('client', ?, ?, ?, 3, 'other', ?, ?, ?)`,
        )
        .run(conv, from, to, now, now, now);
      await setConversationExtractThrough(a, { kind: "client", id: conv } as never, to);
    };
    await park("sess-aaa", seqs[0]!, seqs[0]!);
    await park("sess-bbb", seqs[1]!, seqs[2]!);

    const parkedConfig = {
      extraction: { enabled: true, batch_size: 1, max_content_length: 30 },
      intelligence: { provider: "http", api_key: null },
    } as never;
    // Call 1 (range A) answers in the wrong shape: a failure counted only once
    // the run reads a real chunk cleanly. Call 2 (range B, first chunk) is
    // clean and held while the person's run asks for extract.
    const server = gatedProvider();
    const reading = server.hold("extract#2");
    const base = server.provider as unknown as Record<string, (...args: never[]) => Promise<unknown>>;
    let calls = 0;
    const provider = {
      ...base,
      async extractFactsFromEvents(...args: never[]) {
        calls += 1;
        if (calls === 1) {
          server.calls.extract += 1;
          return { facts: [], degraded: true, degradedKind: "model-shape" };
        }
        return base.extractFactsFromEvents!(...args);
      },
    } as never;
    const serverRun = consolidate(a, provider, parkedConfig, null, EXTRACT_ONLY, { trigger: "scheduler" });
    await reading.started;

    const waiting = deferred<unknown>();
    const personRun = consolidate(b, gatedProvider().provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
      onStepWait: (holder: unknown) => waiting.resolve(holder),
    } as never);
    expect((await firstOf(personRun, waiting.promise)).kind).toBe("waiting");

    reading.release();
    const [serverResult] = await Promise.all([serverRun, personRun]);
    expect(busyOf(serverResult)).toEqual([expect.objectContaining({ step: "extract", reason: "handed-over" })]);
    // Range A's failed automatic re-read is marked: it is never re-read
    // automatically again. On bf91ba9 the yield returned before the mark.
    const rangeA = (await listQuarantined(a)).find((r) => r.conversation_id === "sess-aaa");
    expect(rangeA).toBeDefined();
    expect(isFitRetried(rangeA!)).toBe(true);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 18. An entry whose process has gone on this machine is stale (R2A-4)
// ---------------------------------------------------------------------------

describe("a run that died without releasing (second Ctrl+C, closed terminal)", () => {
  it("its extract slot is taken at once on the same machine, not after the stale window", async () => {
    const a = open();
    await conversations(a, ["Alex moved to Leeds"]);
    const { spawnSync } = await import("node:child_process");
    const { machineIdentity } = await import("../../src/process-identity.js");
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    const now = new Date().toISOString();
    // v5 (R3B-3): a pid is judged only for an entry of this machine identity.
    const machine = machineIdentity();
    const holder = JSON.stringify({
      v: 1,
      steps: { extract: { id: "dead-run", by: "cli", since: now, at: now, pid: gone, machine } },
      people: { "dead-run": { since: now, at: now, pid: gone, machine, steps: ["extract"] } },
    });
    await a
      .prepare(`INSERT INTO consolidation_lock (id, holder, started_at, heartbeat_at) VALUES (1, ?, ?, ?)`)
      .run(holder, now, now);

    const person = gatedProvider();
    const result = await consolidate(a, person.provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
    });
    // On origin/main: a fresh row, so skipped for two minutes.
    expect(result.skipped).toBe(false);
    expect(person.calls.extract).toBe(1);
    expect(busyOf(result)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 19. A yield commits every finished walk, in order (R2A-5)
// ---------------------------------------------------------------------------

describe("an automatic extract at concurrency 3 yields to a person's run", () => {
  it("commits the three conversations it finished, plans no fourth; the person's run reads only the fourth", async () => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds", "Robin joined Acme", "Alex adopted a cat", "Robin likes green tea"]);

    const gp = gatedProvider();
    const server = { ...gp, provider: { ...(gp.provider as unknown as Record<string, unknown>), extractConcurrency: 3 } as never };
    const held = [gp.hold("extract#1"), gp.hold("extract#2"), gp.hold("extract#3")];
    const serverRun = consolidate(a, server.provider, CONFIG, null, EXTRACT_ONLY, { trigger: "scheduler" });
    await Promise.all(held.map((h) => h.started));

    const person = gatedProvider();
    const waiting = deferred<unknown>();
    const personRun = consolidate(b, person.provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
      onStepWait: (holder: unknown) => waiting.resolve(holder),
    } as never);
    // On origin/main the person's run returns at once, refused.
    expect((await firstOf(personRun, waiting.promise)).kind).toBe("waiting");

    // The later two finish first; they wait for the first to commit in order.
    held[1]!.release();
    held[2]!.release();
    held[0]!.release();
    const [serverResult] = await Promise.all([serverRun, personRun]);

    // On the v3 shape the yield is a budget cut: the first conversation is
    // committed, the two finished after it are dropped and read again by the person.
    expect(gp.calls.extract).toBe(3);
    expect(serverResult.eventsExamined).toBe(3);
    expect(person.calls.extract).toBe(1);
    const contents = (await sessionFacts(a)).map((r) => r.content).sort();
    expect(contents).toHaveLength(4);
    expect(new Set(contents).size).toBe(4);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 20. Moving every mark with extraction off is an extract write (R2A-6)
// ---------------------------------------------------------------------------

describe("a run with extraction turned off while another run holds extract", () => {
  it("moves no conversation's mark and says extract is busy", async () => {
    const a = open();
    const b = open();
    const [first, second] = await conversations(a, ["Alex moved to Leeds", "Robin joined Acme"]);

    const t1 = gatedProvider();
    const reading = t1.hold("extract#1");
    const extractRun = consolidate(a, t1.provider, CONFIG, null, EXTRACT_ONLY, { trigger: "cli", extractLimit: null });
    await reading.started;

    const off = { extraction: { enabled: false } } as never;
    const result = await consolidate(b, gatedProvider().provider, off, null, EXTRACT_ONLY, { trigger: "cli" });
    // On origin/main: refused by the one lease, with no stepsBusy. On the v3
    // shape: advanceExtractMarksToCurrentMax runs unfenced and moves both marks
    // under T1's walk.
    expect(busyOf(result)).toEqual([expect.objectContaining({ step: "extract", reason: "held" })]);
    expect(
      await count(a, `SELECT COUNT(*) AS n FROM extract_watermarks WHERE conversation_id IN ('${first}', '${second}')`),
    ).toBe(0);

    reading.release();
    expect((await extractRun).eventsExamined).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 21. "Handed over" only when a want took the slot (R2B-2)
// ---------------------------------------------------------------------------

describe("an automatic extract when a person's run starts a different step", () => {
  it("stops at the next chunk and says it stood down, not that it handed extract over", async () => {
    const a = open();
    const b = open();
    const chunked = { extraction: { enabled: true, batch_size: 1, max_content_length: 30 } } as never;
    await longConversation(a, ["Alex moved to Leeds", "Robin joined Acme", "Alex adopted a cat"]);
    await pendingFacts(a, ["Alex prefers oat milk"]);

    const server = gatedProvider();
    const reading = server.hold("extract#1");
    const serverRun = consolidate(a, server.provider, chunked, null, EXTRACT_ONLY, { trigger: "scheduler" });
    await reading.started;

    // The person's --integrate posts `people`; nobody wants extract.
    const person = gatedProvider();
    const classifying = person.hold("classify#1");
    const integrateRun = consolidate(b, person.provider, chunked, null, INTEGRATE_ONLY, { trigger: "cli" });
    // On origin/main the --integrate run is refused at once.
    expect((await firstOf(integrateRun, classifying.started)).kind).toBe("waiting");

    reading.release();
    const serverResult = await serverRun;
    expect(server.calls.extract).toBe(1);
    // On the v3 shape every yield records handed-over, though nobody took extract.
    expect(busyOf(serverResult)).toEqual([
      expect.objectContaining({ step: "extract", by: "cli", reason: "stood-down" }),
    ]);
    classifying.release();
    await integrateRun;
  }, 20_000);
});

// ===========================================================================
// Design v5: what challenge round 3 found (R3B-1, R3B-2) and the rest of
// PR A's list (F3 for integrate, a stop while waiting, situation rows kept
// off the run id). Each fails on the shape without its fix.
// ===========================================================================

/** A gated provider whose summarise call can be held, recording each prior it was given. */
function summarising(label: string) {
  const gp = gatedProvider();
  const priors: Array<string | null> = [];
  const closed: string[][] = [];
  const summariseHold = { started: deferred(), go: deferred(), armed: false };
  const provider = {
    ...(gp.provider as unknown as Record<string, unknown>),
    async summarise(_f: unknown, _i: unknown, prior?: string | null, closedTopics?: string[]) {
      priors.push(prior ?? null);
      closed.push(closedTopics ?? []);
      if (summariseHold.armed) {
        summariseHold.armed = false;
        summariseHold.started.resolve();
        await summariseHold.go.promise;
      }
      return { summary: `summary by ${label}`, openThreads: [] };
    },
  } as never;
  const holdSummarise = () => {
    summariseHold.armed = true;
    return { started: summariseHold.started.promise, release: () => summariseHold.go.resolve() };
  };
  return { ...gp, provider, priors, closed, holdSummarise };
}

// ---------------------------------------------------------------------------
// 23. A conversation's rolling summary has one owner (R3B-1)
// ---------------------------------------------------------------------------

describe("two integrate runs on one conversation", () => {
  it("the second is refused until the first's summary is written; the next summary is written from it", async () => {
    const a = open();
    const b = open();
    const alex = await longConversation(a, ["Alex moved to Leeds"]);
    await insertSessionFact(a, { session_id: alex, content: "Alex prefers oat milk" });

    const first = summarising("T1");
    const writing = first.holdSummarise();
    const firstRun = consolidate(a, first.provider, CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" });
    await writing.started;
    // Facts committed; T1 is writing its summary. A new fact arrives.
    await insertSessionFact(b, { session_id: alex, content: "Alex is allergic to shellfish" });

    const second = summarising("T2");
    const refused = await consolidate(b, second.provider, CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" });
    // On the shape that gives integrate back before the summaries, T2 claims
    // the new fact now and summarises Alex's conversation from a prior that
    // lacks T1's summary: two summaries, each missing the other's facts.
    expect(refused.skipped).toBe(true);
    expect(busyOf(refused)).toEqual([expect.objectContaining({ step: "integrate", by: "cli", reason: "held" })]);
    expect(second.priors).toEqual([]);

    writing.release();
    expect((await firstRun).factsIntegrated).toBe(1);
    expect(await newestSummaryOf(a, alex)).toBe("summary by T1");

    const third = summarising("T3");
    expect((await consolidate(b, third.provider, CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" })).factsIntegrated).toBe(1);
    expect(third.priors).toEqual(["summary by T1"]);
    expect(await newestSummaryOf(a, alex)).toBe("summary by T3");
  });
});

// ---------------------------------------------------------------------------
// 24. A closed topic reaches exactly one summary (R3B-2)
// ---------------------------------------------------------------------------

describe("a topic that closes right after a summary", () => {
  it("is given to the next summary once, and never again", async () => {
    const a = open();
    const closedSeen: string[][] = [];
    const provider = (outcome: () => Record<string, unknown>) =>
      ({
        ...createHeuristicProvider(PERSONAL_VOCABULARY),
        async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
          return {
            facts: events.filter((e) => e.content).map((e) => ({ content: String(e.content), domain_hint: "preferences" })),
            degraded: false,
            ...outcome(),
          };
        },
        async summarise(_f: unknown, _i: unknown, _p: unknown, closed?: string[]) {
          closedSeen.push(closed ?? []);
          return { summary: "summary", openThreads: [] };
        },
      }) as never;
    const say = (content: string) =>
      insertEvent(a, { client_session_id: "sess-aaa", event_type: "message", role: "user", content });

    // Run 1 reads the first line and summarises: the topic is open.
    await say("Alex is trying oat milk.");
    await consolidate(a, provider(() => ({ now: "oat-milk work" })), CONFIG);
    // The previous summary's line is the closed topic's last line: a filter
    // on "ended after the previous summary" drops this gist.
    await say("Alex is allergic to shellfish.");
    closedSeen.length = 0;
    await consolidate(a, provider(() => ({ now: "shellfish allergy", topic_shifted: true })), CONFIG);
    expect(closedSeen).toEqual([["oat-milk work"]]);

    // The next summary of the conversation is not given it again.
    await say("Alex booked a table at Acme Bistro.");
    closedSeen.length = 0;
    await consolidate(a, provider(() => ({ now: "shellfish allergy" })), CONFIG);
    expect(closedSeen).toEqual([[]]);
  });
});

// ---------------------------------------------------------------------------
// 25. F3 for integrate: the person's run waits for an automatic claimed pass
// ---------------------------------------------------------------------------

describe("the person's --integrate finds the server integrating", () => {
  it("waits for the server's claimed pass to finish whole, then integrates what is pending", async () => {
    const a = open();
    const b = open();
    await pendingFacts(a, ["Alex prefers oat milk"]);

    const server = gatedProvider();
    const classifying = server.hold("classify#1");
    const serverRun = consolidate(a, server.provider, CONFIG, null, INTEGRATE_ONLY, { trigger: "scheduler" });
    await classifying.started;
    // A fact arrives after the server claimed its pass.
    await pendingFacts(b, ["Robin joined Acme"]);

    const person = gatedProvider();
    const waiting = deferred<unknown>();
    const personRun = consolidate(b, person.provider, CONFIG, null, INTEGRATE_ONLY, {
      trigger: "cli",
      onStepWait: (holder: unknown) => waiting.resolve(holder),
    } as never);
    // On the shape where a person's run is refused by any holder: finished first.
    expect((await firstOf(personRun, waiting.promise)).kind).toBe("waiting");
    expect(await waiting.promise).toMatchObject({ step: "integrate", by: "server" });

    classifying.release();
    const [serverResult, personResult] = await Promise.all([serverRun, personRun]);
    // The server's claimed pass finished whole and handed integrate over; the
    // person's run then took the step and integrated the rest.
    expect(serverResult.skipped).toBe(false);
    expect(serverResult.factsIntegrated).toBe(1);
    expect(personResult.skipped).toBe(false);
    expect(busyOf(personResult)).toEqual([]);
    expect(personResult.factsIntegrated).toBe(1);
    expect(person.calls.classify).toBe(1);
    expect(await count(a, `SELECT COUNT(*) AS n FROM facts`)).toBe(2);
    // Nothing integrated twice: one source per session fact, none left claimed or pending.
    expect(
      await count(
        a,
        `SELECT COALESCE(MAX(c), 0) AS n FROM (SELECT COUNT(*) AS c FROM sources WHERE type = 'session-fact'
           GROUP BY json_extract(metadata, '$.session_fact_id'))`,
      ),
    ).toBe(1);
    expect(await count(a, `SELECT COUNT(*) AS n FROM session_facts WHERE consolidation_id IS NULL`)).toBe(0);
    expect(await lockRow(a)).toBeUndefined();
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 26. A stop while waiting withdraws the want
// ---------------------------------------------------------------------------

describe("Ctrl+C while the person's run waits", () => {
  it("withdraws the want: the automatic run keeps extract, reads on and integrates", async () => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds", "Robin joined Acme"]);

    const server = gatedProvider();
    const reading = server.hold("extract#1");
    const serverRun = consolidate(a, server.provider, CONFIG, null, EXTRACT_AND_INTEGRATE, { trigger: "scheduler" });
    await reading.started;

    const stop = new AbortController();
    const waiting = deferred<unknown>();
    const personRun = consolidate(b, gatedProvider().provider, CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
      abort: stop.signal,
      onStepWait: (holder: unknown) => waiting.resolve(holder),
    } as never);
    await waiting.promise;
    stop.abort();
    await expect(personRun).rejects.toBeInstanceOf(ConsolidateAbortError);

    reading.release();
    const serverResult = await serverRun;
    // No want and no person's run left: the server neither yielded nor stood down.
    expect(busyOf(serverResult)).toEqual([]);
    expect(server.calls.extract).toBe(2);
    expect(serverResult.factsIntegrated).toBe(2);
    expect(await lockRow(a)).toBeUndefined();
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 27. Situation rows saved in extract's commit never carry the run's id
// ---------------------------------------------------------------------------

describe("a situation row written in extract's commit", () => {
  it("has an id of its own: the run's id marks only what its integrate committed", async () => {
    const a = open();
    await longConversation(a, ["Robin is planning a trip to Lisbon"]);
    const provider = {
      ...createHeuristicProvider(PERSONAL_VOCABULARY),
      async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
        return {
          facts: events.map((e) => ({ content: `The user said: ${String(e.content)}` })),
          degraded: false,
          now: "Robin's Lisbon trip",
        };
      },
    } as never;
    const result = await consolidate(a, provider, CONFIG, null, EXTRACT_ONLY, { trigger: "cli", extractLimit: null });
    const rows = (await a.prepare(`SELECT id FROM consolidations WHERE now IS NOT NULL`).all()) as Array<{ id: string }>;
    expect(rows).toHaveLength(1);
    // A crashed integrate's claims are recovered only when no row carries
    // its id: a situation row under the run's id would make them look committed.
    expect(rows[0]!.id).not.toBe(result.consolidationId);
  });
});

// ===========================================================================
// The built-code review at bf91ba9: a store this version writes is read
// correctly by 0.60.x (CR-1), and rows 0.60.x writes do not lose a topic here.
// ===========================================================================

/**
 * 0.60.3's situation read, verbatim (origin/main befcafd,
 * `latestConversationSituation`): the newest row with now, referents or
 * segments; segments parsed to their four keys. A pinned older engine runs
 * exactly this on a store this version writes.
 */
async function situationAs0603(db: Db, sessionId: string) {
  const row = (await db
    .prepare(
      `SELECT now, now_start_sequence, now_referents, segments
           FROM consolidations
           WHERE session_id = ?
             AND (now IS NOT NULL OR now_referents IS NOT NULL OR segments IS NOT NULL)
           ORDER BY created_at DESC, last_event_sequence DESC, rowid DESC
           LIMIT 1`,
    )
    .get(sessionId)) as { now: string | null; now_referents: string | null; segments: string | null } | undefined;
  if (!row) return null;
  const segments = (JSON.parse(row.segments ?? "[]") as Array<Record<string, unknown>>).map((s) => ({
    start_sequence: s.start_sequence as number,
    end_sequence: s.end_sequence as number,
    gist: s.gist as string,
    referents: (s.referents ?? []) as unknown[],
  }));
  return { now: row.now, referents: JSON.parse(row.now_referents ?? "[]") as unknown[], segments };
}

/**
 * A row as 0.60.3 writes one for a conversation it extracted (its
 * `persistSituations`): the situation, segments with their four keys only,
 * optionally the summary its run row carries.
 */
async function rowAs0603(
  db: Db,
  sessionId: string,
  situation: { now: string; segments: Array<{ start_sequence: number; end_sequence: number; gist: string }> },
  summary: string | null = null,
): Promise<void> {
  const through = (await db.prepare(`SELECT MAX(sequence) AS s FROM session_events`).get()) as { s: number };
  await db
    .prepare(
      `INSERT INTO consolidations
       (id, session_id, facts_in, facts_integrated, facts_rejected,
        entities_created, entities_linked, supersessions,
        summary, open_threads, last_event_sequence, created_at,
        now, now_start_sequence, now_referents, segments)
       VALUES (?, ?, 0, 0, 0, 0, 0, 0, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `old-${Math.random()}`,
      sessionId,
      summary,
      Number(through.s),
      new Date().toISOString(),
      situation.now,
      Number(through.s),
      "[]",
      JSON.stringify(situation.segments.map((s) => ({ ...s, referents: [] }))),
    );
}

/** A provider whose extract answers with the given situation fields; it records the closed topics summarise is given. */
function situated(closedSeen: string[][], outcome: () => Record<string, unknown>) {
  return {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    async extractFactsFromEvents(events: Array<{ content?: unknown }>) {
      return {
        facts: events.filter((e) => e.content).map((e) => ({ content: String(e.content), domain_hint: "preferences" })),
        degraded: false,
        ...outcome(),
      };
    },
    async summarise(_f: unknown, _i: unknown, _p: unknown, closed?: string[]) {
      closedSeen.push(closed ?? []);
      return { summary: "summary", openThreads: [] };
    },
  } as never;
}

describe("a store this version writes, read by 0.60.x", () => {
  it("0.60.3's situation read finds the conversation's current topic and every closed one", async () => {
    const a = open();
    const seen: string[][] = [];
    const say = (content: string) =>
      insertEvent(a, { client_session_id: "sess-aaa", event_type: "message", role: "user", content });
    await say("Alex is trying oat milk.");
    await consolidate(a, situated(seen, () => ({ now: "oat-milk work" })), CONFIG);
    await say("Alex is allergic to shellfish.");
    const shift = () => ({ now: "shellfish allergy", topic_shifted: true });
    await consolidate(a, situated(seen, shift), CONFIG, null, EXTRACT_ONLY, { trigger: "cli", extractLimit: null });
    await consolidate(a, situated(seen, shift), CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" });

    // On bf91ba9 the newest row is the summary row, read by 0.60.3 as the
    // situation: now null and the closed topic's list only.
    const old = await situationAs0603(a, "sess-aaa");
    expect(old?.now).toBe("shellfish allergy");
    expect(old?.segments.map((s) => s.gist)).toEqual(["oat-milk work"]);
  });

  it("branch, then 0.60.3, then branch: each closed topic reaches a summary; none is lost", async () => {
    const a = open();
    const seen: string[][] = [];
    const say = (content: string) =>
      insertEvent(a, { client_session_id: "sess-aaa", event_type: "message", role: "user", content });
    await say("Alex is trying oat milk.");
    await consolidate(a, situated(seen, () => ({ now: "oat-milk work" })), CONFIG);
    await say("Alex is allergic to shellfish.");
    await consolidate(a, situated(seen, () => ({ now: "shellfish allergy", topic_shifted: true })), CONFIG);
    expect(seen.at(-1)).toEqual(["oat-milk work"]);

    // 0.60.3 extracts the next line: it reads the situation this version
    // left, closes "shellfish allergy" and saves its row (four-key segments).
    await say("Alex is planning a trip to Lisbon.");
    const before = await situationAs0603(a, "sess-aaa");
    expect(before?.now).toBe("shellfish allergy");
    const last = (await a.prepare(`SELECT MAX(sequence) AS s FROM session_events`).get()) as { s: number };
    await rowAs0603(a, "sess-aaa", {
      now: "trip planning",
      segments: [
        ...before!.segments,
        { start_sequence: Number(last.s) - 1, end_sequence: Number(last.s) - 1, gist: "shellfish allergy" },
      ],
    });
    await insertSessionFact(a, { session_id: "sess-aaa", content: "Alex is planning a trip to Lisbon" });

    // This version integrates next: the topic 0.60.3 closed is given, once,
    // and the one already given is not given again.
    seen.length = 0;
    await consolidate(a, situated(seen, () => ({ now: "trip planning" })), CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" });
    expect(seen).toEqual([["shellfish allergy"]]);
  });

  it("a topic an older extract closed is not taken as given because a 0.60.x run row lists it", async () => {
    const a = open();
    const seen: string[][] = [];
    const say = (content: string) =>
      insertEvent(a, { client_session_id: "sess-aaa", event_type: "message", role: "user", content });
    await say("Alex is trying oat milk.");
    await consolidate(a, situated(seen, () => ({ now: "oat-milk work" })), CONFIG);
    // This version's extract-only run closes "oat-milk work"; no summary yet.
    await say("Alex is allergic to shellfish.");
    await consolidate(a, situated(seen, () => ({ now: "shellfish allergy", topic_shifted: true })), CONFIG, null, EXTRACT_ONLY, {
      trigger: "cli",
      extractLimit: null,
    });
    // A 0.60.x all-steps run then writes its run row: summary plus the
    // conversation's cumulative segments, though it gave its summary only the
    // topics its own extract closed (none here).
    const current = await situationAs0603(a, "sess-aaa");
    await rowAs0603(a, "sess-aaa", { now: "shellfish allergy", segments: current!.segments }, "summary by 0.60.x");
    await insertSessionFact(a, { session_id: "sess-aaa", content: "Alex is allergic to shellfish" });

    seen.length = 0;
    await consolidate(a, situated(seen, () => ({ now: "shellfish allergy" })), CONFIG, null, INTEGRATE_ONLY, { trigger: "cli" });
    // On bf91ba9 every segment on a summary row counted as given: lost.
    expect(seen).toEqual([["oat-milk work"]]);
  });
});

describe("the assistant's consolidate while a person's --integrate runs", () => {
  it("stops extract after the chunk in hand: facts_in counts what it did, extract and integrate are stood-down", async () => {
    const a = open();
    const b = open();
    const chunked = { extraction: { enabled: true, batch_size: 1, max_content_length: 30 } } as never;
    await longConversation(a, ["Alex moved to Leeds", "Robin joined Acme", "Alex adopted a cat"]);
    await pendingFacts(a, ["Alex prefers oat milk"]);

    const assistant = gatedProvider();
    const reading = assistant.hold("extract#1");
    const assistantRun = consolidate(a, assistant.provider, chunked, null, ALL, {
      trigger: "mcp",
      extractLimit: null,
      copy: async () => ({ events_inserted: 0 }),
    });
    await reading.started;

    // The person's --integrate posts its run; nobody wants extract.
    const person = gatedProvider();
    const classifying = person.hold("classify#1");
    const integrateRun = consolidate(b, person.provider, chunked, null, INTEGRATE_ONLY, { trigger: "cli" });
    expect((await firstOf(integrateRun, classifying.started)).kind).toBe("waiting");

    reading.release();
    const result = await assistantRun;
    const wire = mcpConsolidatePayload(result);
    // It did extract one chunk (a fact in) before it stood down: the tool
    // text must not say a stood-down call "did not do that step" (S1).
    expect(assistant.calls.extract).toBe(1);
    expect(wire.facts_in).toBeGreaterThanOrEqual(1);
    expect(wire.steps_busy.map((x) => [x.step, x.by, x.reason])).toEqual([
      ["extract", "cli", "stood-down"],
      ["integrate", "cli", "stood-down"],
    ]);
    classifying.release();
    await integrateRun;
  }, 20_000);
});

describe("two MCP servers on one store", () => {
  it("names the other server's run as a Facthouse server on this store, not as this one", async () => {
    const a = open();
    const b = open();
    await conversations(a, ["Alex moved to Leeds"]);
    const first = gatedProvider();
    const reading = first.hold("extract#1");
    const firstRun = consolidate(a, first.provider, CONFIG, null, EXTRACT_ONLY, { trigger: "scheduler" });
    await reading.started;

    const second = await consolidate(b, gatedProvider().provider, CONFIG, null, EXTRACT_ONLY, { trigger: "scheduler" });
    const said = afterRunLines(second, { steps: { ...EXTRACT_ONLY }, extractLimit: undefined, choice: "run" }, "C:/Users/alex/.facthouse")
      .filter((l) => l.kind === "busy")
      .map((l) => l.text);
    // On 9810bd7: "Extract is running in the Facthouse server", read by the
    // second server as itself (CC3-1).
    expect(said).toEqual([expect.stringMatching(/^Extract is running in a Facthouse server on this store \(since /)]);
    reading.release();
    await firstRun;
  });
});

// ---------------------------------------------------------------------------
// 22. The stood-down line names what the person's run does, and is the same
//     sentence whichever steps this moment asked for (R2B-2, R2B-3)
// ---------------------------------------------------------------------------

describe("stood-down copy", () => {
  const since = "2026-12-22T14:02:00.000Z";
  const scope = { steps: { ...ALL }, extractLimit: undefined, choice: "run" as const };
  const stoodDown = (steps: string[], holderSteps: string[]) => ({
    skipped: true,
    eventsCopied: 0,
    eventsRemaining: 40,
    stepsBusy: steps.map((step) => ({ step, by: "cli", since, reason: "stood-down", holderSteps })),
  });

  it("never says the person's run does a step it does not", () => {
    const lines = afterRunLines(stoodDown(["extract", "integrate"], ["integrate"]) as never, scope, "C:/Users/alex/.facthouse");
    const busy = lines.filter((l) => l.kind === "busy");
    // On origin/main: no busy line.
    expect(busy).toHaveLength(1);
    expect(busy[0]!.text).toMatch(/integrat/i);
    expect(busy[0]!.text).not.toMatch(/extract/i);
  });

  it("the server's moment log says one state once, though threshold and compaction moments ask for different steps", () => {
    const written: string[] = [];
    const log = createMomentLog((t) => written.push(t));
    const threshold = stoodDown(["extract"], ["extract", "integrate"]);
    const compaction = stoodDown(["extract", "integrate"], ["extract", "integrate"]);
    for (const r of [threshold, compaction, threshold, compaction, threshold]) {
      log(afterRunLines(r as never, scope, "C:/Users/alex/.facthouse"));
    }
    // On origin/main: 0 (no busy line). On v3 copy ("Left extract …" vs
    // "Left extract and integrate …"): 5.
    expect(written).toHaveLength(1);
  });
});
