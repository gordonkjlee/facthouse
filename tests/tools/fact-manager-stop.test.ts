/**
 * fix/windows-exit-crash: the fact manager owns every consolidate run in
 * flight, so it owns the server's stop. A run asked for after the stop began
 * is refused before anything is copied, claimed or spent; `settled()` waits
 * for every run already under way, tool-started or not.
 *
 * In-memory store, the heuristic provider (wrapped to count and to hold a
 * call), an in-memory MCP client. Held promises, never timers.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import type { IntelligenceProvider } from "../../src/intelligence/provider.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

const dbMod = await import("../../src/db/index.js");
const sessionMod = await import("../../src/tools/session-manager.js");
const factMod = await import("../../src/tools/fact-manager.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

/** The refusal the assistant reads (its one definition is beside the tool). */
const REFUSED = "Facthouse is stopping, so it started nothing. Facts waiting to be integrated still wait.";

let db: Db;

beforeEach(async () => {
  db = dbMod.openDatabase(":memory:");
  await dbMod.applySchema(db);
});

afterEach(async () => {
  await dbMod.closeDatabase(db);
});

/** The heuristic provider, counting calls; `holdClassify` makes the first classify wait for `release()`. */
function countingProvider(holdClassify = false) {
  const inner = createHeuristicProvider(PERSONAL_VOCABULARY);
  let calls = 0;
  let markEntered!: () => void;
  const entered = new Promise<void>((r) => (markEntered = r));
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let held = false;
  const provider = new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        calls += 1;
        if (holdClassify && prop === "classifyFacts" && !held) {
          held = true;
          markEntered();
          await released;
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as IntelligenceProvider;
  return { provider, calls: () => calls, entered, release };
}

async function setup(stop: AbortSignal, provider: IntelligenceProvider, copy: () => Promise<unknown>) {
  const sessions = sessionMod.createSessionManager(db);
  await sessions.startSession("test-client", null);
  const facts = factMod.createFactManager(db, sessions, {
    autoLinkEvents: 0,
    intelligence: provider,
    serverConfig: { domains: PERSONAL_VOCABULARY } as never,
    copy: copy as never,
    stop,
  });
  for (const content of ["The user prefers green tea.", "The user's colleague Robin works at Acme."]) {
    expect(await facts.captureFact({ content })).not.toBeNull();
  }
  return { facts };
}

describe("the fact manager and the server's stop", () => {
  it("after the stop began, a consolidate is refused before anything is copied or called", async () => {
    const stop = new AbortController();
    const counting = countingProvider();
    let copies = 0;
    const { facts } = await setup(stop.signal, counting.provider, async () => {
      copies += 1;
      return { events_inserted: 0 };
    });
    stop.abort();

    // Direct callers (the scheduler) get the refusal as a typed error.
    await expect(facts.runConsolidate()).rejects.toBeInstanceOf(factMod.ServerStoppingError);

    // The tool answers it in the one tool-error shape.
    const server = new McpServer({ name: "facthouse-test", version: "0.0.0" });
    facts.registerTools(server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    const r = (await client.callTool({ name: "consolidate", arguments: {} })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0]!.text)).toEqual({ error: REFUSED });
    await client.close();

    // Nothing was copied (a store write) and no model stage ran.
    expect(copies).toBe(0);
    expect(counting.calls()).toBe(0);
    const pending = await facts.getSessionContext();
    expect(pending).toHaveLength(2);
    expect(pending.every((f) => f.consolidation_id === null)).toBe(true);
  });

  it("settled() resolves only after a run under way has settled", async () => {
    const stop = new AbortController();
    const counting = countingProvider(true);
    const { facts } = await setup(stop.signal, counting.provider, async () => ({ events_inserted: 0 }));

    let runSettled = false;
    const run = facts.runConsolidate().then(
      () => (runSettled = true),
      () => (runSettled = true),
    );
    await counting.entered;
    // The run is held inside a model call; settled() must wait for it.
    let settledFirst: boolean | null = null;
    const settled = facts.settled().then(() => (settledFirst = !runSettled));
    stop.abort();
    await new Promise((r) => setImmediate(r));
    expect(settledFirst).toBeNull();

    counting.release();
    await settled;
    await run;
    expect(settledFirst).toBe(false);
    // The stopped run handed its claims back.
    const pending = await facts.getSessionContext();
    expect(pending).toHaveLength(2);
  });

  it("settled() with nothing running resolves at once", async () => {
    const stop = new AbortController();
    const { facts } = await setup(stop.signal, countingProvider().provider, async () => ({ events_inserted: 0 }));
    await expect(facts.settled()).resolves.toBeUndefined();
  });
});
