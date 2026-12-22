/**
 * fix/local-integrate-batch-timeout, design v2: the units behind the CLI
 * regression (tests/regressions/local-integrate-batch-timeout.test.ts).
 *
 * Integrate's classify and entities stages on a local (HTTP) model: bounded
 * serial chunks, two strikes then the rules, a host this run already stopped
 * is not asked again, and every fact the built-in rules handled because the
 * model gave no answer is counted on the run, reported only once the run has
 * committed those facts, and told after the run and over MCP.
 *
 * Fake `fetch` only; in-memory store; no model is called. Alex / Acme only.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import type { HttpFetcher } from "../../src/intelligence/http.js";
import type { IntelligenceConfig } from "../../src/types/config.js";
import type { SessionEvent } from "../../src/types/data.js";
import { inRun } from "../helpers/run-meter.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { createSession } = await import("../../src/db/sessions.js");
const { insertSessionFact } = await import("../../src/db/session-facts.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { ConsolidateAbortError } = await import("../../src/intelligence/abort.js");
const { createHttpProvider } = await import("../../src/intelligence/http.js");
const { createStageRouter } = await import("../../src/intelligence/stage-router.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { createSamplingProvider } = await import("../../src/intelligence/sampling.js");
const { RunMeter } = await import("../../src/intelligence/usage.js");
const { afterRunLines, createMomentLog } = await import("../../src/cli/after-run.js");
const { mcpConsolidatePayload } = await import("../../src/tools/fact-manager.js");

const MODEL_DOMAIN = "projects";
const MODEL_ENTITY = { name: "Lark Labs", type: "organisation", relationship: "works with" };

type Stage = "classify" | "entities" | "extract";
type Reply = "answer" | "hang" | "refuse" | { omit: string[]; empty?: string[] };

interface Call {
  stage: Stage;
  ids: string[];
}

function stageOf(prompt: string): Stage {
  if (prompt.startsWith("You route already-extracted facts")) return "classify";
  if (prompt.startsWith("You identify the named things")) return "entities";
  // Everything else a run sends here is extract (summarise, reconcile and
  // supersede are on the rules in these configs).
  return "extract";
}

/**
 * A fake OpenAI-compatible host. `plan` decides each chat call by its stage
 * and its index among that stage's calls. Every non-chat URL (model lists,
 * Ollama probes) is a 404 at once. A "hang" call waits until the client's
 * signal ends it, as a host that never answers does. An answered call
 * resolves one event-loop turn later, so two calls sent side by side would
 * both be in flight (counted in `maxInFlight`).
 */
function fakeHost(plan: (stage: Stage, index: number, ids: string[]) => Reply = () => "answer") {
  const calls: Call[] = [];
  const perStage = new Map<Stage, number>();
  const state = { inFlight: 0, maxInFlight: 0, onCall: undefined as ((c: Call) => void) | undefined };
  const fetch: HttpFetcher = async (url, init) => {
    if (!String(url).endsWith("/chat/completions")) {
      return { ok: false, status: 404, async text() { return "{}"; } };
    }
    const prompt = String(JSON.parse(init.body ?? "{}").messages?.[0]?.content ?? "");
    const stage = stageOf(prompt);
    const input = prompt.includes("INPUT:\n")
      ? (JSON.parse(prompt.slice(prompt.indexOf("INPUT:\n") + 7)) as { facts?: Array<{ id: string }> })
      : {};
    const ids = (input.facts ?? []).map((f) => f.id);
    const call = { stage, ids };
    calls.push(call);
    const index = perStage.get(stage) ?? 0;
    perStage.set(stage, index + 1);
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    try {
      state.onCall?.(call);
      const reply = plan(stage, index, ids);
      if (reply === "hang") {
        await new Promise((_, reject) => {
          const signal = init.signal as AbortSignal | undefined;
          if (!signal) return;
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      await new Promise((r) => setImmediate(r));
      if (reply === "refuse") return { ok: false, status: 503, async text() { return "busy"; } };
      const omit = typeof reply === "object" ? new Set(reply.omit) : new Set<string>();
      const empty = typeof reply === "object" ? new Set(reply.empty ?? []) : new Set<string>();
      const kept = ids.filter((id) => !omit.has(id));
      const content =
        stage === "classify"
          ? { classifications: kept.map((id) => ({ id, domain: MODEL_DOMAIN, subdomain: null })) }
          : stage === "entities"
            ? { facts: kept.map((id) => ({ id, entities: empty.has(id) ? [] : [MODEL_ENTITY] })) }
            : { facts: [] };
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 10 * Math.max(1, ids.length) },
          });
        },
      };
    } finally {
      state.inFlight -= 1;
    }
  };
  return { fetch, calls, state, of: (stage: Stage) => calls.filter((c) => c.stage === stage) };
}

function facts(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `f${i + 1}`,
    content: `The user's Acme project ${i + 1} ships to Lark Labs.`,
    domain_hint: null,
  })) as never[];
}

/** The run's count of facts the rules handled, or a marker when the meter has none. */
function fallbackOf(meter: InstanceType<typeof RunMeter>): unknown {
  const read = (meter as unknown as { rulesFallback?: () => unknown }).rulesFallback;
  return typeof read === "function" ? read.call(meter) : "the run meter counts no rules fallback";
}

function event(content: string): SessionEvent {
  return {
    id: "e1",
    mcp_session_id: "s",
    client_session_id: "s",
    sequence: 1,
    event_type: "message",
    role: "user",
    content_type: "text",
    content,
    content_ref: null,
    occurred_at: null,
    speaker: null,
    metadata: null,
    created_at: "2026-08-31T12:00:00.000Z",
  };
}

const BASE_URL = "http://127.0.0.1:9/v1";

function routerConfig(timeoutMs: number): IntelligenceConfig {
  return {
    provider: "cli",
    api_key: null,
    http: { base_url: BASE_URL, model: "qwen2.5:7b", timeout_ms: timeoutMs },
    stages: {
      extract: { provider: "http" },
      summarise: { provider: "heuristic" },
      reconcile: { provider: "heuristic" },
      supersede: { provider: "heuristic" },
    },
  } as IntelligenceConfig;
}

describe("HTTP classify and entities: bounded serial chunks", () => {
  it("classifies 25 facts in chunks of 10, 10 and 5, one at a time; a failed chunk goes to the rules and is counted", async () => {
    const host = fakeHost((stage, index) => (stage === "classify" && index === 1 ? "refuse" : "answer"));
    const provider = createHttpProvider(
      { baseUrl: BASE_URL, model: "qwen2.5:7b", timeoutMs: 1_000, fetch: host.fetch, sleep: async () => {} },
      createHeuristicProvider(),
    );
    const input = facts(25);
    const { value, meter } = await inRun(() => provider.classifyFacts(input));

    expect(host.of("classify").map((c) => c.ids.length), "chunk sizes").toEqual([10, 10, 5]);
    expect(host.of("classify").flatMap((c) => c.ids), "every id once, in order").toEqual(
      input.map((f: { id: string }) => f.id),
    );
    expect(host.state.maxInFlight, "requests in flight at once").toBe(1);
    // Precondition: the failing call was made (the second).
    expect(host.of("classify")[1]!.ids[0]).toBe("f11");
    expect(value.map((c) => c.id)).toEqual(input.map((f: { id: string }) => f.id));
    const fromModel = value.filter((c) => c.domain === MODEL_DOMAIN).map((c) => c.id);
    expect(fromModel).toEqual([...input.slice(0, 10), ...input.slice(20)].map((f: { id: string }) => f.id));
    expect(fallbackOf(meter)).toEqual({ classify: 10, entities: 0, timedOut: false });
  });

  it("extracts entities in chunks of 10 one at a time; a failed chunk's facts have no entities and are counted", async () => {
    const host = fakeHost((stage, index) => (stage === "entities" && index === 1 ? "refuse" : "answer"));
    const provider = createHttpProvider(
      { baseUrl: BASE_URL, model: "qwen2.5:7b", timeoutMs: 1_000, fetch: host.fetch, sleep: async () => {} },
      createHeuristicProvider(),
    );
    const input = facts(25);
    const { value, meter } = await inRun(() => provider.extractEntities(input));

    expect(host.of("entities").map((c) => c.ids.length), "chunk sizes").toEqual([10, 10, 5]);
    expect(host.state.maxInFlight, "requests in flight at once").toBe(1);
    expect([...value.keys()].sort()).toEqual(
      [...input.slice(0, 10), ...input.slice(20)].map((f: { id: string }) => f.id).sort(),
    );
    expect(fallbackOf(meter)).toEqual({ classify: 0, entities: 10, timedOut: false });
  });

  it("counts ids an answer left out: classify's top-up, and entities with no row (an empty list is an answer)", async () => {
    const host = fakeHost((stage) =>
      stage === "classify"
        ? { omit: ["f3", "f7"] }
        : { omit: ["f8", "f9", "f10"], empty: ["f7"] },
    );
    const provider = createHttpProvider(
      { baseUrl: BASE_URL, model: "qwen2.5:7b", timeoutMs: 1_000, fetch: host.fetch, sleep: async () => {} },
      createHeuristicProvider(),
    );
    const input = facts(10);
    const { meter } = await inRun(async () => {
      const classified = await provider.classifyFacts(input);
      expect(classified).toHaveLength(10);
      const map = await provider.extractEntities(input);
      expect([...map.keys()].sort()).toEqual(["f1", "f2", "f3", "f4", "f5", "f6"].sort());
    });
    expect(fallbackOf(meter)).toEqual({ classify: 2, entities: 3, timedOut: false });
  });
});

describe("entities: no row is a rules fallback, a malformed entity is not", () => {
  it("counts only the fact with no row; malformed, empty and null lists are the model's answer, passed on raw", async () => {
    const { entityRowIds } = await import("../../src/intelligence/entity-shape.js");
    const untyped = [{ name: "Lark Labs", relationship: "works with" }];
    const rows = [
      { id: "f1", entities: untyped },
      { id: "f2", entities: null },
      { id: "f3", entities: [] },
      { id: "f4", entities: "Lark Labs" },
      null,
      { entities: [MODEL_ENTITY] },
      { id: 7, entities: [MODEL_ENTITY] },
    ];
    expect([...entityRowIds(rows)].sort(), "rows that answer a fact").toEqual(["f1", "f2", "f3", "f4"]);
    expect(entityRowIds({ facts: rows }).size, "not a list").toBe(0);

    const fetch: HttpFetcher = async (url) => {
      if (!String(url).endsWith("/chat/completions")) return { ok: false, status: 404, async text() { return "{}"; } };
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ facts: rows }) }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          });
        },
      };
    };
    const provider = createHttpProvider(
      { baseUrl: BASE_URL, model: "qwen2.5:7b", timeoutMs: 1_000, fetch, sleep: async () => {} },
      createHeuristicProvider(),
    );
    const { value, meter } = await inRun(() => provider.extractEntities(facts(5)));
    // f1's unusable list reaches consolidate as sent, where it is a counted skip.
    expect(value.get("f1")).toEqual(untyped);
    expect(value.get("f4")).toBe("Lark Labs");
    expect(value.has("f2") || value.has("f3"), "null and empty lists say nothing").toBe(false);
    expect(fallbackOf(meter), "only f5, which had no row").toEqual({ classify: 0, entities: 1, timedOut: false });
  });
});

describe("the run meter's fallback counts and host stops", () => {
  it("counts facts, ignores zero, keeps the timeout flag once set; the first host stop wins", async () => {
    const { noteRulesFallback } = await import("../../src/intelligence/usage.js");
    // No run: nothing to count on, and nothing throws.
    expect(() => noteRulesFallback("classify", 3, true)).not.toThrow();
    const { meter } = await inRun(async () => {
      noteRulesFallback("classify", 0, true);
      noteRulesFallback("entities", -1, false);
    });
    expect(meter.rulesFallback(), "zero and negative counts are not counted").toBeNull();

    const m = new RunMeter();
    m.noteRulesFallback("classify", 3, true);
    m.noteRulesFallback("classify", 2, false);
    m.noteRulesFallback("entities", 4, false);
    expect(m.rulesFallback()).toEqual({ classify: 5, entities: 4, timedOut: true });

    expect(m.hostStopped(BASE_URL)).toBeUndefined();
    m.stopHost(BASE_URL, "unreachable");
    m.stopHost(BASE_URL, "timeout");
    expect(m.hostStopped(BASE_URL), "the first stop wins").toBe("unreachable");
    expect(m.hostStopped("http://127.0.0.1:10/v1"), "keyed by host").toBeUndefined();
  });
});

describe("a local host that does not answer", () => {
  it("sends no classify or entities chunk to a host extract stopped earlier in the same run", async () => {
    const host = fakeHost(() => "hang");
    const router = createStageRouter(routerConfig(50), { fetch: host.fetch, sleep: async () => {} });
    const { meter } = await inRun(async () => {
      const out = await router.extractFactsFromEvents([event("Alex works at Acme with Lark Labs.")], []);
      // Precondition: extract stopped the host ("did not answer … twice").
      expect(out.providerStop, "extract stopped its provider").toBe(true);
      expect(out.degradedKind).toBe("timeout");
      expect(host.of("extract").length).toBeGreaterThan(0);
      await router.classifyFacts(facts(25));
      await router.extractEntities(facts(25));
    });
    expect(host.of("classify"), "classify calls").toEqual([]);
    expect(host.of("entities"), "entities calls").toEqual([]);
    // The skipped facts are counted; no fact-stage chunk timed out (extract's
    // own stop line carries the hint).
    expect(fallbackOf(meter)).toEqual({ classify: 25, entities: 25, timedOut: false });
  });

  it("stops after two chunks in a row time out, and the run's entities stage sends nothing", async () => {
    const host = fakeHost(() => "hang");
    const router = createStageRouter(routerConfig(50), { fetch: host.fetch, sleep: async () => {} });
    const { meter } = await inRun(async () => {
      const classified = await router.classifyFacts(facts(25));
      expect(classified).toHaveLength(25);
      await router.extractEntities(facts(25));
    });
    expect(host.of("classify").map((c) => c.ids.length), "classify chunks sent").toEqual([10, 10]);
    expect(host.of("entities"), "entities calls").toEqual([]);
    expect(fallbackOf(meter)).toEqual({ classify: 25, entities: 25, timedOut: true });
  });
});

describe("the run reports only facts it committed", () => {
  let db: Db;
  beforeEach(async () => {
    db = openDatabase(":memory:");
    await applySchema(db);
  });
  afterEach(async () => {
    await closeDatabase(db);
  });

  async function pending(n: number): Promise<void> {
    const session = await createSession(db, { source_tool: "test-client", project: "acme" });
    for (let i = 1; i <= n; i++) {
      const made = await insertSessionFact(db, {
        session_id: session.id,
        content: `The user's Acme project ${i} ships to Lark Labs on day ${i}.`,
        source_origin: "explicit",
      });
      expect(made, `fact ${i} inserted`).not.toBeNull();
    }
  }

  const INTEGRATE_ONLY = { copy: false, extract: false, integrate: true };

  it("carries the count on a run that committed its facts", async () => {
    await pending(12);
    const host = fakeHost((stage) => (stage === "classify" ? "refuse" : "answer"));
    const config = routerConfig(1_000);
    const router = createStageRouter(config, { fetch: host.fetch, sleep: async () => {} });
    const result = await consolidate(db, router, { intelligence: config }, null, INTEGRATE_ONLY);
    expect(host.of("classify").length, "classify asked").toBeGreaterThan(0);
    expect(result.factsIn).toBe(12);
    expect((result as { rulesFallback?: unknown }).rulesFallback).toEqual({
      classify: 12,
      entities: 0,
      timedOut: false,
    });
  });

  it("says nothing about facts a stop sent back to pending", async () => {
    await pending(12);
    const stop = new AbortController();
    const host = fakeHost((stage) => {
      if (stage === "classify") return "refuse";
      if (stage === "entities") {
        stop.abort();
        return "hang";
      }
      return "answer";
    });
    const config = routerConfig(1_000);
    const router = createStageRouter(config, { fetch: host.fetch, sleep: async () => {}, abort: stop.signal });
    let caught: unknown;
    try {
      await consolidate(db, router, { intelligence: config }, null, INTEGRATE_ONLY, { abort: stop.signal });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConsolidateAbortError);
    // Preconditions: classify was refused (the rules routed those facts), the
    // stop came during entities, before the commit.
    expect(host.of("classify").length).toBeGreaterThan(0);
    expect(host.of("entities").length).toBeGreaterThan(0);
    const partial = (caught as { partial?: Record<string, unknown> }).partial;
    expect(partial, "the stop carries what the run did").toBeDefined();
    expect(partial!.factsIntegrated).toBe(0);
    expect(partial!.pendingFacts).toBe(12);
    expect(partial!.rulesFallback).toBeUndefined();
  });
});

describe("what the person is told", () => {
  const scope = {
    steps: { copy: false, extract: false, integrate: true },
    extractLimit: undefined,
    choice: "run" as const,
  };
  const ran = (rulesFallback: unknown) =>
    ({ skipped: false, eventsRemaining: 0, pendingFacts: 0, rulesFallback }) as never;

  it("one line from the counts; the timeout setting only when a chunk timed out", () => {
    const only = afterRunLines(ran({ classify: 3, entities: 0, timedOut: false }), scope, "/tmp/store");
    const line = only.find((l) => (l.kind as string) === "rules-fallback");
    expect(line, "the rules line").toBeDefined();
    expect(line!.text).toContain("domains: 3 facts by the built-in rules");
    expect(line!.text).not.toContain("entities:");
    expect(line!.text).not.toContain("timeout_ms");

    const both = afterRunLines(ran({ classify: 3, entities: 2, timedOut: true }), scope, "/tmp/store");
    const text = both.find((l) => (l.kind as string) === "rules-fallback")!.text;
    expect(text).toContain("domains: 3 facts by the built-in rules");
    expect(text).toContain("entities: 2 facts by the built-in rules");
    expect(text).toContain("intelligence.http.timeout_ms");

    expect(afterRunLines(ran(undefined), scope, "/tmp/store").some((l) => (l.kind as string) === "rules-fallback")).toBe(
      false,
    );
  });

  it("the server's moment log writes it once while only the numbers move, and again when the hint changes", () => {
    const written: string[] = [];
    const log = createMomentLog((t) => written.push(t));
    log(afterRunLines(ran({ classify: 80, entities: 80, timedOut: true }), scope, "/tmp/store"));
    log(afterRunLines(ran({ classify: 70, entities: 70, timedOut: true }), scope, "/tmp/store"));
    expect(written.filter((t) => t.includes("by the built-in rules")), "after two runs").toHaveLength(1);
    log(afterRunLines(ran({ classify: 70, entities: 70, timedOut: false }), scope, "/tmp/store"));
    expect(written.filter((t) => t.includes("by the built-in rules")), "after the hint changed").toHaveLength(2);
  });

  it("MCP carries the counts and the timeout signal", () => {
    const base = {
      consolidationId: "c1",
      factsIn: 3,
      factsIntegrated: 3,
      factsRejected: 0,
      entitiesCreated: 0,
      entitiesLinked: 0,
      supersessions: 0,
      keptAlongside: 0,
      corroborations: 0,
      relations: [],
      eventsCopied: 0,
      eventsRemaining: 0,
      summary: null,
      openThreads: [],
      skipped: false,
      examinedThrough: 0,
    };
    const clean = mcpConsolidatePayload(base as never) as unknown as Record<string, unknown>;
    expect(clean.rules_fallback).toBeNull();
    const fell = mcpConsolidatePayload({
      ...base,
      rulesFallback: { classify: 3, entities: 1, timedOut: true },
    } as never) as unknown as Record<string, unknown>;
    expect(fell.rules_fallback).toEqual({ classify: 3, entities: 1, timed_out: true });
  });
});

describe("sampling: counted where the rules answer, and only there", () => {
  function server(reply: () => Promise<unknown>) {
    return {
      getClientCapabilities: () => ({ sampling: {} }),
      createMessage: reply,
    } as never;
  }
  const text = (payload: unknown) => async () => ({ content: { type: "text", text: JSON.stringify(payload) } });

  it("counts a whole batch the rules took because the client's model failed", async () => {
    const provider = createSamplingProvider(
      server(async () => {
        throw new Error("transport error");
      }),
      createHeuristicProvider(),
    );
    const { meter } = await inRun(() => provider.classifyFacts(facts(2)));
    expect(fallbackOf(meter)).toEqual({ classify: 2, entities: 0, timedOut: false });
  });

  it("counts a skipped or unusable classify id: the rules route it, never a made-up domain", async () => {
    const classifier = createSamplingProvider(
      server(text([{ id: "f1", domain: MODEL_DOMAIN, subdomain: null }, { id: "f3", domain: 7 }])),
      createHeuristicProvider(),
    );
    const { value, meter } = await inRun(() => classifier.classifyFacts(facts(3)));
    expect(value.map((c) => c.id)).toEqual(["f1", "f2", "f3"]);
    expect(value.find((c) => c.id === "f1")!.domain).toBe(MODEL_DOMAIN);
    expect(fallbackOf(meter)).toEqual({ classify: 2, entities: 0, timedOut: false });
  });

  it("does not count an omitted entities key", async () => {
    const entities = createSamplingProvider(server(text({})), createHeuristicProvider());
    const { meter } = await inRun(async () => {
      const map = await entities.extractEntities(facts(2));
      expect(map.size).toBe(0);
    });
    expect(fallbackOf(meter)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Design v3 (challenge round 2): a network error is a strike only after the
// paused retry extract uses; a strike count resets on an answer; a refused
// host is stopped after two probed strikes; a stop after the commit keeps the
// count; a failed model discovery is tried again by the next run.
// ---------------------------------------------------------------------------

/** A connection the host refused, as undici's fetch reports it. */
function refused(): Error {
  return Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
}

function idsOf(init: { body?: string }): string[] {
  const prompt = String(JSON.parse(init.body ?? "{}").messages?.[0]?.content ?? "");
  if (!prompt.includes("INPUT:\n")) return [];
  const input = JSON.parse(prompt.slice(prompt.indexOf("INPUT:\n") + 7)) as { facts?: Array<{ id: string }> };
  return (input.facts ?? []).map((f) => f.id);
}

/**
 * A real local OpenAI-compatible host (node:http) on 127.0.0.1. It lists one
 * chat model and answers classify and entities for every fact. `down()` closes
 * it (connections are refused), `up()` listens again on the same port.
 */
async function realHost() {
  const { createServer } = await import("node:http");
  const seen: Call[] = [];
  const modelLists = { count: 0 };
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      modelLists.count += 1;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [{ id: "qwen2.5:7b", object: "model" }] }));
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const prompt = String(JSON.parse(body || "{}").messages?.[0]?.content ?? "");
      const stage = stageOf(prompt);
      const ids = idsOf({ body });
      seen.push({ stage, ids });
      const content =
        stage === "classify"
          ? { classifications: ids.map((id) => ({ id, domain: MODEL_DOMAIN, subdomain: null })) }
          : { facts: ids.map((id) => ({ id, entities: [MODEL_ENTITY] })) };
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    seen,
    /** GET /models requests the host answered. */
    modelLists,
    of: (stage: Stage) => seen.filter((c) => c.stage === stage),
    down: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
    up: () => new Promise<void>((r) => server.listen(port, "127.0.0.1", r)),
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

describe("design v3: when a host counts as not answering", () => {
  it("a refused connection shorter than the retry pause is not a strike: the chunk is sent again and the stages carry on", async () => {
    const host = await realHost();
    await host.down();
    // The host comes back 1 s later, inside extract's 2 s pause.
    const back = setTimeout(() => void host.up(), 1_000);
    try {
      const config = {
        ...routerConfig(5_000),
        http: { base_url: host.baseUrl, model: "qwen2.5:7b", timeout_ms: 5_000 },
      } as IntelligenceConfig;
      // Real fetch and the real pause: nothing injected.
      const router = createStageRouter(config);
      const input = facts(25);
      const { value, meter } = await inRun(async () => {
        const classified = await router.classifyFacts(input);
        const linked = await router.extractEntities(input);
        return { classified, linked };
      });
      expect(host.of("classify").map((c) => c.ids.length), "classify chunks that reached the host").toEqual([10, 10, 5]);
      expect(value.classified.every((c) => c.domain === MODEL_DOMAIN), "every fact routed by the model").toBe(true);
      // Nothing was stopped: the run's entities stage reaches the host too.
      expect(host.of("entities").map((c) => c.ids.length), "entities chunks").toEqual([10, 10, 5]);
      expect(value.linked.size).toBe(25);
      expect(fallbackOf(meter)).toBeNull();
    } finally {
      clearTimeout(back);
      await host.close().catch(() => {});
    }
  }, 20_000);

  it("a host extract stopped as unreachable is checked again before classify trusts the stop: back up, it gets every chunk", async () => {
    const host = await realHost();
    await host.down();
    try {
      const config = {
        ...routerConfig(5_000),
        http: { base_url: host.baseUrl, model: "qwen2.5:7b", timeout_ms: 5_000 },
      } as IntelligenceConfig;
      // Real fetch and extract's real 2 s pause: nothing injected.
      const router = createStageRouter(config);
      const input = facts(25);
      let listsBeforeStages = -1;
      const { value, meter } = await inRun(async () => {
        const started = Date.now();
        const out = await router.extractFactsFromEvents([event("Alex works at Acme with Lark Labs.")], []);
        // Preconditions: extract paused, re-checked the host while it was still
        // down, and stopped it for the run as unreachable.
        expect(Date.now() - started, "extract's real pause").toBeGreaterThanOrEqual(1_900);
        expect(out.providerStop, "extract stopped its provider").toBe(true);
        expect(out.degradedKind).toBe("unreachable");
        expect(host.of("extract"), "extract never reached the host").toEqual([]);
        // The host comes back after extract gave up on it (a ~2.5 s restart).
        await host.up();
        listsBeforeStages = host.modelLists.count;
        const classified = await router.classifyFacts(input);
        const linked = await router.extractEntities(input);
        return { classified, linked };
      });
      expect(listsBeforeStages, "the host was down for extract's check").toBe(0);
      expect(host.of("classify").map((c) => c.ids.length), "classify chunks that reached the host").toEqual([10, 10, 5]);
      expect(host.of("entities").map((c) => c.ids.length), "entities chunks that reached the host").toEqual([10, 10, 5]);
      expect(value.classified.every((c) => c.domain === MODEL_DOMAIN), "every fact routed by the model").toBe(true);
      expect(value.linked.size).toBe(25);
      // One check per stage call, not one per chunk.
      expect(host.modelLists.count, "one GET /models per stage call").toBe(2);
      expect(fallbackOf(meter)).toBeNull();
    } finally {
      await host.close().catch(() => {});
    }
  }, 20_000);

  it("a host that refuses and fails the probe is a strike per chunk: two, then the rules, and entities sends nothing", async () => {
    const chat: string[][] = [];
    const probes: string[] = [];
    const pauses: number[] = [];
    const fetch: HttpFetcher = async (url, init) => {
      if (String(url).endsWith("/chat/completions")) chat.push(idsOf(init as { body?: string }));
      else probes.push(String(url));
      throw refused();
    };
    const router = createStageRouter(routerConfig(1_000), {
      fetch,
      sleep: async (ms) => {
        pauses.push(ms);
      },
    });
    const models = () => probes.filter((u) => u === `${BASE_URL}/models`).length;
    let afterClassify = -1;
    const { meter } = await inRun(async () => {
      const classified = await router.classifyFacts(facts(25));
      expect(classified).toHaveLength(25);
      afterClassify = models();
      await router.extractEntities(facts(25));
    });
    expect(chat.map((ids) => ids.length), "classify chunks tried (none resent: the probe failed)").toEqual([10, 10]);
    expect(afterClassify, "a GET /models probe after each refusal").toBe(2);
    // The stop classify made is "unreachable": entities checks the host once
    // before trusting it, finds it still down, and sends nothing.
    expect(models() - afterClassify, "entities checks the host once").toBe(1);
    expect(pauses, "extract's pause before each probe; none before the check").toEqual([2_000, 2_000]);
    expect(fallbackOf(meter)).toEqual({ classify: 25, entities: 25, timedOut: false });
  });

  it("an answer between two timeouts resets the count: every chunk is sent", async () => {
    const host = fakeHost((stage, index) => (stage === "classify" && index % 2 === 0 ? "hang" : "answer"));
    const router = createStageRouter(routerConfig(50), { fetch: host.fetch, sleep: async () => {} });
    const input = facts(35);
    const { meter } = await inRun(async () => {
      await router.classifyFacts(input);
      await router.extractEntities(input);
    });
    // timeout, answer, timeout, answer: never two strikes in a row.
    expect(host.of("classify").map((c) => c.ids.length), "classify chunks sent").toEqual([10, 10, 10, 5]);
    expect(host.of("entities").map((c) => c.ids.length), "entities chunks sent (host not stopped)").toEqual([
      10, 10, 10, 5,
    ]);
    expect(fallbackOf(meter)).toEqual({ classify: 20, entities: 0, timedOut: true });
  });
});

describe("design v3: a stop after the commit", () => {
  let db: Db;
  beforeEach(async () => {
    db = openDatabase(":memory:");
    await applySchema(db);
  });
  afterEach(async () => {
    await closeDatabase(db);
  });

  it("keeps the count: the facts were taken in before Ctrl+C", async () => {
    const session = await createSession(db, { source_tool: "test-client", project: "acme" });
    for (let i = 1; i <= 12; i++) {
      await insertSessionFact(db, {
        session_id: session.id,
        content: `The user's Acme project ${i} ships to Lark Labs on day ${i}.`,
        source_origin: "explicit",
      });
    }
    const stop = new AbortController();
    const host = fakeHost((stage) => (stage === "classify" ? "refuse" : "answer"));
    // Ctrl+C lands while the run embeds the facts it just committed (Phase E).
    let embedCalls = 0;
    const embedder = {
      model: "fake-embed",
      dimensions: 4,
      async embed(): Promise<never> {
        embedCalls += 1;
        stop.abort();
        throw new Error("stopped");
      },
    };
    const config = routerConfig(1_000);
    const router = createStageRouter(config, { fetch: host.fetch, sleep: async () => {}, abort: stop.signal });
    let caught: unknown;
    try {
      await consolidate(
        db,
        router,
        { intelligence: config },
        embedder as never,
        { copy: false, extract: false, integrate: true },
        { abort: stop.signal },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConsolidateAbortError);
    // Preconditions: classify was refused, the stop came after the commit.
    expect(host.of("classify").length).toBeGreaterThan(0);
    expect(embedCalls, "the stop came during embedding").toBe(1);
    const partial = (caught as { partial?: Record<string, unknown> }).partial;
    expect(partial!.factsIntegrated, "Phase D committed").toBe(12);
    expect(partial!.rulesFallback).toEqual({ classify: 12, entities: 0, timedOut: false });
  });
});

describe("design v3: a model discovery that found nothing", () => {
  it("is tried again by the next run on the same router (the server's), once per run", async () => {
    let up = false;
    const host = fakeHost();
    const modelProbes: number[] = [];
    let run = 0;
    const fetch: HttpFetcher = async (url, init) => {
      if (!up) {
        if (String(url) === `${BASE_URL}/models`) modelProbes.push(run);
        throw refused();
      }
      if (String(url) === `${BASE_URL}/models`) {
        modelProbes.push(run);
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ object: "list", data: [{ id: "qwen2.5:7b" }] });
          },
        };
      }
      if (!String(url).startsWith(BASE_URL)) throw refused();
      return host.fetch(url, init);
    };
    const config = {
      ...routerConfig(1_000),
      http: { base_url: BASE_URL, timeout_ms: 1_000 },
    } as IntelligenceConfig;
    // One router for both runs, as the server builds one at boot.
    const router = createStageRouter(config, { fetch, sleep: async () => {} });

    run = 1;
    const first = await inRun(async () => {
      await router.classifyFacts(facts(5));
      await router.extractEntities(facts(5));
    });
    expect(host.of("classify"), "run 1: host down, nothing sent").toEqual([]);
    expect(fallbackOf(first.meter)).toEqual({ classify: 5, entities: 5, timedOut: false });
    expect(modelProbes.filter((r) => r === 1), "run 1 looks for a model once").toHaveLength(1);

    up = true;
    run = 2;
    const second = await inRun(() => router.classifyFacts(facts(5)));
    expect(host.of("classify").map((c) => c.ids.length), "run 2: the host is up and asked").toEqual([5]);
    expect(second.value.every((c) => c.domain === MODEL_DOMAIN)).toBe(true);
    expect(fallbackOf(second.meter)).toBeNull();
  });
});
