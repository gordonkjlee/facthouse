/**
 * fix/windows-exit-crash: a sampling call stops with the server. The stop
 * signal the provider is built with goes to the client request, so a call
 * the client never answers is cut, the run stops (ConsolidateAbortError, not
 * a fallback to the rules), and the cut call is still recorded on the run as
 * an unmetered sampling call (every failed sampling call is, fail-closed).
 */

import { describe, it, expect } from "vitest";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { createSamplingProvider } from "../../src/intelligence/sampling.js";
import { createHeuristicProvider } from "../../src/intelligence/heuristic.js";
import { ConsolidateAbortError } from "../../src/intelligence/abort.js";
import { RunMeter } from "../../src/intelligence/usage.js";
import { inRun } from "../helpers/run-meter.js";
import { PERSONAL_VOCABULARY } from "../fixtures/vocabulary.js";

/** A client that never answers a sampling request unless the request's signal aborts. */
function silentClient() {
  let markAsked!: () => void;
  const asked = new Promise<void>((r) => (markAsked = r));
  let sawSignal = false;
  const server = {
    getClientCapabilities: () => ({ sampling: {} }),
    createMessage: (_params: unknown, options?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        sawSignal = options?.signal !== undefined;
        markAsked();
        options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
      }),
  } as unknown as Server;
  return { server, asked, sawSignal: () => sawSignal };
}

describe("a sampling call and the server's stop", () => {
  it("the stop cuts a call the client never answers: the run stops, and the call is recorded", async () => {
    const stop = new AbortController();
    const client = silentClient();
    const heuristic = createHeuristicProvider(PERSONAL_VOCABULARY);
    const provider = createSamplingProvider(client.server, heuristic, PERSONAL_VOCABULARY, stop.signal);
    const meter = new RunMeter();

    const call = inRun(
      () => provider.classifyFacts([{ id: "f1", content: "The user prefers green tea.", domain_hint: null }]),
      meter,
    );
    await client.asked;
    expect(client.sawSignal()).toBe(true);
    stop.abort();

    await expect(call).rejects.toBeInstanceOf(ConsolidateAbortError);
    // Recorded on the run, unmetered: a sampling call that failed is spend.
    const usage = meter.peek();
    expect(usage).not.toBeNull();
    expect(JSON.stringify(usage)).toContain("sampling");
    expect(meter.recordCount).toBe(1);
  });
});
