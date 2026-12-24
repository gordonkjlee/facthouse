/**
 * fix/windows-exit-crash: a stop reaches every wait of the HTTP provider, not
 * only the model call. A retry pause (after a network error, a timeout or a
 * transient host error) and a probe of the host stop with the run: they reject
 * with ConsolidateAbortError, never "the host is unreachable". Answered calls
 * leave no listener on the stop signal.
 *
 * Injected fetch and sleep; every pause is a held promise that only the stop
 * can end. No timers decide anything here: a pause that ignored the stop would
 * hold until the test's ceiling.
 */

import { describe, it, expect } from "vitest";
import { getEventListeners } from "node:events";
import { createHttpProvider, pauseUnlessStopped, type HttpFetcher } from "../../src/intelligence/http.js";
import { createHeuristicProvider } from "../../src/intelligence/heuristic.js";
import { ConsolidateAbortError } from "../../src/intelligence/abort.js";
import { RunMeter } from "../../src/intelligence/usage.js";
import { inRun } from "../helpers/run-meter.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";
import type { SessionEvent } from "../../src/types/data.js";

const BASE = "http://127.0.0.1:9/v1";
/** Longer than any stop takes here, far shorter than the test timeout: a wait that ignores the stop hits it. */
const CEILING_MS = 3_000;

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

async function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** A pause that never ends by itself: only a stop can cut it. `paused` resolves when it starts. */
function heldSleep() {
  let markPaused!: () => void;
  const paused = new Promise<void>((r) => (markPaused = r));
  const sleep = (): Promise<void> => {
    markPaused();
    return new Promise<void>(() => undefined);
  };
  return { sleep, paused };
}

const notFound = { ok: false, status: 404, text: async () => "" };

/** Routes: GET /api/ps (window probe) → 404, GET /models → `models`, POST chat → `chat`. */
function fetcher(chat: () => Promise<unknown>, models: (signal: AbortSignal) => Promise<unknown>): HttpFetcher {
  return (async (url: string, init: { method: string; signal: AbortSignal }) => {
    if (url.endsWith("/api/ps") || url.endsWith("/api/show") || url.endsWith("/api/version")) return notFound;
    if (init.method === "GET") return models(init.signal);
    return chat();
  }) as unknown as HttpFetcher;
}

const modelsOk = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: "fake-local" }] }) });

/** A fetch that is answered only by its signal: it rejects with the signal's reason when aborted. */
const hangs = (signal: AbortSignal): Promise<unknown> =>
  new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

const networkError = async (): Promise<never> => {
  throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
};

describe("a stop and the HTTP provider's waits", () => {
  it.each([
    ["a network error (pause, then a probe)", networkError],
    [
      "a timeout (pause, then one retry)",
      async (): Promise<never> => {
        throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      },
    ],
    ["a transient host error (pause, then one retry)", async () => ({ ok: false, status: 503, text: async () => "busy" })],
  ])("extract: the retry pause after %s stops with the run", async (_what, chat) => {
    const stop = new AbortController();
    const held = heldSleep();
    let chats = 0;
    const provider = createHttpProvider({
      baseUrl: BASE,
      model: "fake-local",
      abort: stop.signal,
      sleep: held.sleep,
      fetch: fetcher(async () => {
        chats += 1;
        return chat();
      }, modelsOk),
    });
    const run = inRun(() => provider.extractFactsFromEvents([event("Alex prefers tea.")], []));
    run.catch(() => undefined);
    expect(await within(held.paused, CEILING_MS)).not.toBe("timeout");
    stop.abort();
    const out = await within(run.then(() => "returned", (err: unknown) => err), CEILING_MS);
    expect(out, "the pause ignored the stop").not.toBe("timeout");
    expect(out).toBeInstanceOf(ConsolidateAbortError);
    // No call after the stop.
    expect(chats).toBe(1);
  });

  it("extract: a probe of the host stops with the run (not read as 'unreachable')", async () => {
    const stop = new AbortController();
    let probed!: () => void;
    const probing = new Promise<void>((r) => (probed = r));
    const provider = createHttpProvider({
      baseUrl: BASE,
      model: "fake-local",
      abort: stop.signal,
      sleep: async () => undefined,
      fetch: fetcher(networkError, (signal) => {
        probed();
        return hangs(signal);
      }),
    });
    const run = inRun(() => provider.extractFactsFromEvents([event("Alex prefers tea.")], []));
    run.catch(() => undefined);
    expect(await within(probing, CEILING_MS)).not.toBe("timeout");
    stop.abort();
    const out = await within(run.then((r) => r.value, (err: unknown) => err), CEILING_MS);
    expect(out).not.toBe("timeout");
    expect(out).toBeInstanceOf(ConsolidateAbortError);
  });

  it("classify: the probe of a host this run stopped stops with the run", async () => {
    const stop = new AbortController();
    let probed!: () => void;
    const probing = new Promise<void>((r) => (probed = r));
    let chats = 0;
    const provider = createHttpProvider(
      {
        baseUrl: BASE,
        model: "fake-local",
        abort: stop.signal,
        sleep: async () => undefined,
        fetch: fetcher(
          async () => {
            chats += 1;
            return networkError();
          },
          (signal) => {
            probed();
            return hangs(signal);
          },
        ),
      },
      createHeuristicProvider(PERSONAL_VOCABULARY),
      PERSONAL_VOCABULARY,
    );
    const meter = new RunMeter();
    // Earlier in this run the host stopped answering: the stage checks it once before trusting it.
    meter.stopHost(BASE, "unreachable");
    const run = inRun(
      () => provider.classifyFacts([{ id: "f1", content: "The user prefers green tea.", domain_hint: null }]),
      meter,
    );
    run.catch(() => undefined);
    expect(await within(probing, CEILING_MS)).not.toBe("timeout");
    stop.abort();
    const out = await within(run.then((r) => r.value, (err: unknown) => err), CEILING_MS);
    expect(out).not.toBe("timeout");
    expect(out).toBeInstanceOf(ConsolidateAbortError);
    expect(chats).toBe(0);
  });

  it("classify: the pause after a network error stops with the run", async () => {
    const stop = new AbortController();
    const held = heldSleep();
    let chats = 0;
    const provider = createHttpProvider(
      {
        baseUrl: BASE,
        model: "fake-local",
        abort: stop.signal,
        sleep: held.sleep,
        fetch: fetcher(async () => {
          chats += 1;
          return networkError();
        }, modelsOk),
      },
      createHeuristicProvider(PERSONAL_VOCABULARY),
      PERSONAL_VOCABULARY,
    );
    const run = inRun(() =>
      provider.classifyFacts([{ id: "f1", content: "The user prefers green tea.", domain_hint: null }]),
    );
    run.catch(() => undefined);
    expect(await within(held.paused, CEILING_MS)).not.toBe("timeout");
    stop.abort();
    const out = await within(run.then((r) => r.value, (err: unknown) => err), CEILING_MS);
    expect(out).not.toBe("timeout");
    expect(out).toBeInstanceOf(ConsolidateAbortError);
    expect(chats).toBe(1);
  });

  it("answered calls leave no listener on the stop signal", async () => {
    const stop = new AbortController();
    const provider = createHttpProvider(
      {
        baseUrl: BASE,
        model: "fake-local",
        abort: stop.signal,
        fetch: fetcher(
          async () => ({
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                choices: [{ message: { content: JSON.stringify({ classifications: [] }) }, finish_reason: "stop" }],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              }),
          }),
          modelsOk,
        ),
      },
      createHeuristicProvider(PERSONAL_VOCABULARY),
      PERSONAL_VOCABULARY,
    );
    for (let i = 0; i < 5; i++) {
      await inRun(() => provider.classifyFacts([{ id: `f${i}`, content: "The user prefers green tea.", domain_hint: null }]));
    }
    expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
  });
});

describe("pauseUnlessStopped", () => {
  it("a pause that ends by itself leaves no listener on the stop", async () => {
    const stop = new AbortController();
    await pauseUnlessStopped(async () => undefined, 5, stop.signal);
    expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
  });

  it("an already-stopped pause rejects at once without sleeping", async () => {
    const stop = new AbortController();
    stop.abort();
    let slept = false;
    await expect(
      pauseUnlessStopped(async () => void (slept = true), 5, stop.signal),
    ).rejects.toBeInstanceOf(ConsolidateAbortError);
    expect(slept).toBe(false);
  });
});
