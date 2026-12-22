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
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { STALE_LOCK_MS } = await import("../../src/db/consolidation-lock.js");
const { afterRunLines } = await import("../../src/cli/after-run.js");
const { mcpConsolidatePayload } = await import("../../src/tools/fact-manager.js");
const { formatDayTime } = await import("../../src/when.js");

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

type Busy = { step: string; by: string; since: string; handedOver?: boolean };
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
    expect(busy[0]).toMatchObject({ step: "extract", by: "cli" });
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
    expect(busyOf(refused)).toEqual([expect.objectContaining({ step: "integrate", by: "cli" })]);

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
        expect.objectContaining({ step: "extract", by: "cli", handedOver: true }),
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
    expect(busyOf(refused)).toEqual([expect.objectContaining({ step: "integrate", by: "cli" })]);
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
      expect(busyOf(result)).toEqual([expect.objectContaining({ step, by: "other" })]);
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
    stepsBusy: [{ step: "extract", by: "cli", since }],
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
      stepsBusy: [{ step: "extract", by: "cli", since }],
    } as never);
    const wire = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
    // On 71b6696: the key is absent.
    expect(wire.steps_busy).toEqual([{ step: "extract", by: "cli", since }]);
  });
});
