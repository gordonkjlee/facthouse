/**
 * One request in flight per local model host, across runs (owner decision
 * 2026-12-22, "Queue across runs").
 *
 * A local model server (Ollama, llama.cpp, LM Studio) answers one request at a
 * time while the caller's timeout clock runs. The engine already keeps its own
 * HTTP calls to one at a time inside a run (stage-router.ts, extractConcurrency).
 * Two runs side by side break that: on the default stage map integrate's
 * classify, entities and summarise calls go to the same host as extract's, so
 * extract times out twice and the rest of the run switches to the billed CLI
 * fallback (challenge round 2, R2B-1).
 *
 * The turn is machine-local (a folder under the user's home), so two runs on
 * one store, or on two stores, share it; it is not in the store. Two
 * `createHostTurns` instances on one folder stand in for two processes.
 * Orderings come from held promises in a fake host, never from a time ratio.
 * Synthetic stores, fake hosts, no model calls.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import type { Db } from "../../src/db/connection.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession, insertEvent } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { createStageRouter } = await import("../../src/intelligence/stage-router.js");
const { createOllamaProvider } = await import("../../src/embedding/ollama.js");
// PR 0 adds this module. On origin/main it does not exist: the routers below
// then run without a turn, which is today's behaviour, and the tests say why
// that fails.
const hostTurn = (await import("../../src/intelligence/host-turn.js" as string).catch(
  () => null,
)) as null | {
  createHostTurns(opts: {
    dir: string;
    pid?: number;
    host?: string;
    onWait?: (key: string) => void;
  }): unknown;
  hostKey(url: string): string;
};

let scratch: string;
let turnsDir: string;
const handles: Db[] = [];

beforeEach(async () => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("FACTHOUSE_")) vi.stubEnv(key, undefined as never);
  }
  scratch = mkdtempSync(path.join(tmpdir(), "fh-host-turns-"));
  vi.stubEnv("HOME", scratch);
  vi.stubEnv("USERPROFILE", scratch);
  vi.stubEnv("APPDATA", scratch);
  turnsDir = path.join(scratch, "turns");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  for (const db of handles.splice(0)) await closeDatabase(db).catch(() => undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** One "process": its own turn instance on the shared folder. */
function process_(onWait?: (key: string) => void) {
  return hostTurn?.createHostTurns({ dir: turnsDir, pid: process.pid, host: "test-machine", onWait });
}

/**
 * A local model host. It records how many generation requests are in flight
 * at once (the GPU) and can hold the n-th request of a kind until the test
 * releases it. Every request it answers is logged in the order it started.
 */
function fakeHost() {
  let inFlight = 0;
  let maxInFlight = 0;
  const started: string[] = [];
  const counts = new Map<string, number>();
  const holds = new Map<string, { started: Deferred; go: Deferred }>();
  const overlap = deferred();
  const hold = (key: string) => {
    const h = { started: deferred(), go: deferred() };
    holds.set(key, h);
    return { started: h.started.promise, release: () => h.go.resolve() };
  };
  const kindOf = (url: string, body: string): string => {
    if (url.endsWith("/api/embed")) return "embed";
    const prompt = String(JSON.parse(body || "{}").messages?.[0]?.content ?? "");
    if (/route already-extracted/.test(prompt)) return "classify";
    if (/^You identify the named things/.test(prompt)) return "entities";
    if (/summarise a consolidation/.test(prompt)) return "summarise";
    return "extract";
  };
  const answer = (kind: string, body: string) => {
    if (kind === "embed") {
      const input = (JSON.parse(body || "{}").input ?? []) as string[];
      return { embeddings: input.map(() => [0.1, 0.2, 0.3]) };
    }
    const content =
      kind === "extract"
        ? { facts: [{ content: "The user said something" }] }
        : kind === "classify"
          ? { classifications: [] }
          : kind === "entities"
            ? { entities: [] }
            : { summary: "s", open_threads: [] };
    return {
      choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
  };
  const fetch = async (url: string, init: { body?: string } = {}) => {
    const generation = url.endsWith("/chat/completions") || url.endsWith("/api/embed");
    if (!generation) {
      const models = { data: [{ id: "local-gpu" }], models: [{ name: "nomic-embed-text" }] };
      return { ok: true, status: 200, text: async () => JSON.stringify(models), json: async () => models };
    }
    const kind = kindOf(url, init.body ?? "");
    const n = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, n);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (inFlight > 1) overlap.resolve();
    started.push(kind);
    const h = holds.get(`${kind}#${n}`);
    if (h) {
      h.started.resolve();
      await h.go.promise;
    }
    inFlight -= 1;
    const payload = answer(kind, init.body ?? "");
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    };
  };
  return {
    fetch,
    hold,
    started,
    overlap: overlap.promise,
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

/** What init writes for "local model for extract, Claude for the rest". */
const INTEL = {
  provider: "cli",
  http: { base_url: "http://127.0.0.1:11434/v1", model: "local-gpu", timeout_ms: 120_000 },
} as never;

function router(host: ReturnType<typeof fakeHost>, turns: unknown, cliCalls?: string[]) {
  const heur = createHeuristicProvider(PERSONAL_VOCABULARY);
  const cli = cliCalls
    ? new Proxy(heur, {
        get(target, prop, recv) {
          const v = Reflect.get(target, prop, recv);
          if (typeof v === "function") {
            return (...a: unknown[]) => {
              cliCalls.push(String(prop));
              return (v as (...x: unknown[]) => unknown).apply(target, a);
            };
          }
          return v;
        },
      })
    : heur;
  return createStageRouter(INTEL, {
    fetch: host.fetch as never,
    cli: cli as never,
    env: {},
    vocabulary: PERSONAL_VOCABULARY,
    sleep: async () => {},
    hostTurns: turns,
  } as never);
}

const FACT = [{ id: "f1", content: "Robin is allergic to penicillin" }] as never;

/** Settle whichever comes first. */
async function firstOf(entries: Record<string, Promise<unknown>>) {
  return Promise.race(
    Object.entries(entries).map(([kind, p]) => p.then(() => kind)),
  );
}

describe("one request in flight per local host, across runs", () => {
  it("a second run's local call waits for the host while the first run's call is in flight", async () => {
    const host = fakeHost();
    const waiting = deferred();
    const t1 = router(host, process_());
    const t2 = router(host, process_(() => waiting.resolve()));

    const held = host.hold("classify#1");
    const first = t1.classifyFacts(FACT);
    await held.started;

    const second = t2.extractEntities(FACT);
    // On origin/main the second request reaches the host at once ("overlap").
    const seen = await firstOf({ waiting: waiting.promise, overlap: host.overlap });
    held.release();
    await Promise.all([first, second]);

    expect(seen).toBe("waiting");
    expect(host.maxInFlight).toBe(1);
    expect(host.started).toEqual(["classify", "entities"]);
  });

  it("a call's timeout clock starts at its turn, not while it waits", async () => {
    const host = fakeHost();
    const order: string[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      order.push("timeout clock started");
      return real(ms);
    });
    const waiting = deferred();
    const t1 = router(host, process_());
    const t2 = router(host, process_(() => waiting.resolve()));

    const held = host.hold("classify#1");
    const first = t1.classifyFacts(FACT);
    await held.started;
    order.length = 0;

    const second = t2.extractEntities(FACT);
    await firstOf({ waiting: waiting.promise, overlap: host.overlap });
    order.push("first call released");
    held.release();
    await Promise.all([first, second]);

    // On origin/main the second call's clock runs while the host is busy with
    // the first: a slow host times it out though it never started.
    expect(order[0]).toBe("first call released");
    expect(order).toContain("timeout clock started");
  });

  it("turns alternate: a waiting run goes next, not after the busy run's next call", async () => {
    const host = fakeHost();
    const waiting = deferred();
    const t1 = router(host, process_());
    const t2 = router(host, process_(() => waiting.resolve()));

    const held = host.hold("classify#1");
    // The busy run asks again as soon as each answer lands, as extract does.
    const busy = (async () => {
      for (let i = 0; i < 3; i++) await t1.classifyFacts(FACT);
    })();
    await held.started;
    const other = t2.extractEntities(FACT);
    await firstOf({ waiting: waiting.promise, overlap: host.overlap });
    held.release();
    await Promise.all([busy, other]);

    // Without a queue: overlap (max 2). With a plain lock and no order: the
    // busy run takes the host back three times before the other gets it.
    expect(host.maxInFlight).toBe(1);
    expect(host.started).toEqual(["classify", "entities", "classify", "classify"]);
  });

  it("integrate's document embeddings on the same host take a turn; localhost and 127.0.0.1 are one host", async () => {
    const host = fakeHost();
    vi.stubGlobal("fetch", host.fetch);
    const waiting = deferred();
    const t1 = router(host, process_());
    const embedder = createOllamaProvider({
      host: "http://localhost:11434",
      hostTurns: process_(() => waiting.resolve()),
    } as never);

    const held = host.hold("classify#1");
    const first = t1.classifyFacts(FACT);
    await held.started;
    const vectors = embedder.embed(["Robin is allergic to penicillin"], "document");
    const seen = await firstOf({ waiting: waiting.promise, overlap: host.overlap });
    held.release();
    await Promise.all([first, vectors]);

    expect(seen).toBe("waiting");
    expect(host.maxInFlight).toBe(1);
    if (hostTurn) {
      expect(hostTurn.hostKey("http://localhost:11434")).toBe(
        hostTurn.hostKey("http://127.0.0.1:11434/v1"),
      );
    }
  });

  it("a search's query embedding does not wait behind a consolidation call", async () => {
    const host = fakeHost();
    vi.stubGlobal("fetch", host.fetch);
    const waiting = deferred();
    const t1 = router(host, process_());
    const embedder = createOllamaProvider({
      host: "http://localhost:11434",
      hostTurns: process_(() => waiting.resolve()),
    } as never);

    const held = host.hold("classify#1");
    const first = t1.classifyFacts(FACT);
    await held.started;
    // A pin: green on origin/main. It fails on a queue that also makes a
    // person's search wait up to a whole extract call.
    const query = embedder.embed(["shellfish"], "query");
    const seen = await firstOf({ waiting: waiting.promise, answered: query });
    held.release();
    await first;
    expect(seen).toBe("answered");
  });

  it("a turn held by a process that has gone is taken at once", async () => {
    expect(hostTurn).not.toBeNull();
    // A real pid that no longer runs on this machine.
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    const key = hostTurn!.hostKey("http://127.0.0.1:11434/v1");
    const keyDir = path.join(turnsDir, encodeURIComponent(key));
    mkdirSync(keyDir, { recursive: true });
    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const ticket = `t-${String(Date.now() - 1000).padStart(13, "0")}-${gone}-0`;
    writeFileSync(path.join(keyDir, `${ticket}.json`), JSON.stringify({ pid: gone, host: "test-machine", at: new Date().toISOString() }));
    writeFileSync(path.join(keyDir, "turn"), JSON.stringify({ ticket, pid: gone, host: "test-machine", until }));

    const host = fakeHost();
    const waits: string[] = [];
    const t2 = router(host, process_((k) => waits.push(k)));
    // The dead holder's `until` is an hour away: only the pid says it is gone.
    await t2.extractEntities(FACT);
    expect(host.started).toEqual(["entities"]);
  });
});

// ---------------------------------------------------------------------------
// The owner's two terminals on the default stage map (R2B-1)
// ---------------------------------------------------------------------------

function open(file: string): Db {
  const db = openDatabase(file);
  handles.push(db);
  return db;
}

describe("the owner's two terminals share one local model", () => {
  it("T1 --extract on the local model, T2 --integrate: T2's local calls take turns, nothing falls back to Claude", async () => {
    const file = path.join(scratch, "memory.db");
    const a = open(file);
    await applySchema(a);
    const b = open(file);
    for (const content of ["Alex moved to Leeds", "Robin joined Acme"]) {
      const s = await createSession(a, { source_tool: "test-client", project: "app" });
      await insertEvent(a, { mcp_session_id: s.id, event_type: "message", role: "user", content });
    }
    const waitingFacts = await createSession(a, { source_tool: "test-client", project: "app" });
    for (const content of ["Alex prefers oat milk", "Robin is allergic to penicillin"]) {
      await insertSessionFact(a, { session_id: waitingFacts.id, content });
    }

    const host = fakeHost();
    const t1Cli: string[] = [];
    const t2Cli: string[] = [];
    const waiting = deferred();
    const r1 = router(host, process_(), t1Cli);
    const r2 = router(host, process_(() => waiting.resolve()), t2Cli);
    const config = { intelligence: INTEL, extraction: { enabled: true } } as never;

    const reading = host.hold("extract#1");
    const t1 = consolidate(a, r1, config, null, { copy: false, extract: true, integrate: false }, {
      trigger: "cli",
      extractLimit: null,
    });
    await reading.started;

    const t2 = consolidate(b, r2, config, null, { copy: false, extract: false, integrate: true }, {
      trigger: "cli",
    });
    // On origin/main T2 finishes first: refused by the one lease. Without the
    // host turn, T2's classify reaches the host while T1's extract is on it.
    const seen = await firstOf({ waiting: waiting.promise, overlap: host.overlap, finished: t2 });
    reading.release();
    const [r1Result, r2Result] = await Promise.all([t1, t2]);

    expect(seen).toBe("waiting");
    expect(r2Result.skipped).toBe(false);
    expect(r2Result.factsIntegrated).toBe(2);
    expect(r1Result.eventsExamined).toBe(2);
    expect(r1Result.extractStop ?? null).toBeNull();
    // Extract never switched to the billed fallback.
    expect(t1Cli.filter((c) => c === "extractFactsFromEvents")).toEqual([]);
    expect(host.maxInFlight).toBe(1);
  }, 20_000);
});
