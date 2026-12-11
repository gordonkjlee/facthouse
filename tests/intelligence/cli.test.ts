import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

// ---------------------------------------------------------------------------
// Mock child_process.spawn before importing the module under test
// ---------------------------------------------------------------------------

interface MockStdin extends EventEmitter {
  end: (
    chunk?: string,
    encoding?: string | (() => void),
    cb?: () => void,
  ) => void;
  write: (chunk: string) => boolean;
}

interface MockChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: MockStdin;
  kill: (sig?: string) => void;
}

let nextMockChildBehaviour: (child: MockChild, args: string[]) => void = () => {};
let behaviourQueue: Array<(child: MockChild, args: string[]) => void> = [];
let lastSpawnArgs: { cmd: string; args: string[]; opts: any } | null = null;
let lastStdin = "";
let spawnCount = 0;
let lastKillSignals: string[] = [];
let stdinEndDefer: ((cb: () => void) => void) | null = null;

vi.mock("node:child_process", async () => {
  return {
    spawn: (cmd: string, args: string[], opts: any) => {
      spawnCount += 1;
      lastSpawnArgs = { cmd, args, opts };
      const child = new EventEmitter() as MockChild;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      const stdin = new EventEmitter() as MockStdin;
      stdin.end = (
        chunk?: string,
        encodingOrCb?: string | (() => void),
        cb?: () => void,
      ) => {
        if (typeof chunk === "string") lastStdin += chunk;
        const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
        if (typeof done === "function") {
          if (stdinEndDefer) stdinEndDefer(done);
          else queueMicrotask(done);
        }
      };
      stdin.write = (chunk: string) => {
        lastStdin += chunk;
        return true;
      };
      child.stdin = stdin;
      child.kill = (sig?: string) => {
        lastKillSignals.push(sig ?? "");
      };
      // Defer behaviour to microtask so the caller gets a chance to wire
      // listeners before we emit.
      const behaviour = behaviourQueue.shift() ?? nextMockChildBehaviour;
      queueMicrotask(() => behaviour(child, args));
      return child;
    },
  };
});

const {
  createCliProvider,
  CLI_TIMEOUT_JOIN_MS,
  CLI_HARD_TIMEOUT_MS,
  parseClaudeCliStdout,
} = await import("../../src/intelligence/cli.js");
const {
  STAGE1_STDIN_CEILING,
  EXTRACT_EVIDENCE_SLICE,
  EXTRACT_REREAD_WINDOW,
} = await import("../../src/intelligence/extract-prompt.js");
const { DEFAULT_CONFIG } = await import("../../src/types/config.js");

beforeEach(() => {
  lastSpawnArgs = null;
  lastStdin = "";
  spawnCount = 0;
  lastKillSignals = [];
  stdinEndDefer = null;
  behaviourQueue = [];
  nextMockChildBehaviour = () => {};
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function respondWith(envelope: Record<string, unknown>) {
  return (child: MockChild) => {
    child.stdout.emit("data", Buffer.from(JSON.stringify(envelope)));
    child.emit("close", 0);
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("createCliProvider — extractFactsFromEvents", () => {
  /**
   * A stub fallback whose output is unmistakable.
   *
   * These tests used to prove the CLI provider had fallen back by checking that
   * the heuristic's regexes matched "I'm allergic to aspirin". The heuristic no
   * longer carries rules — that was a personal ontology hardcoded into a general
   * engine — so it extracts nothing, and "fell back" became indistinguishable
   * from "did nothing at all".
   *
   * Stubbing the fallback tests what these tests are actually for: that a failing
   * subprocess delegates. What it delegates *to* is not their business.
   */
  const FALLBACK_MARKER = "__from_fallback__";
  const stubFallback = {
    async classifyFacts() { return []; },
    async extractEntities() { return new Map(); },
    async extractFactsFromEvents() {
      // A fallback provider reports its own work as un-degraded. Whether the
      // *configured* extractor ran is the caller's judgement, not the
      // fallback's — the CLI provider sets degraded when it delegates here.
      return {
        facts: [
          {
            content: FALLBACK_MARKER,
            domain_hint: null,
            source_quality: "heuristic" as const,
          },
        ],
        degraded: false,
      };
    },
    async detectSupersession() { return null; },
    async reconcile() { return { kind: "add" as const }; },
    async summarise() { return { summary: "", openThreads: [] }; },
  };

  it("parses structured_output and returns typed ExtractedFact[]", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "ok",
      structured_output: {
        facts: [
          {
            content: "Allergic to aspirin",
            domain: "medical",
            subdomain: null,
            confidence: 0.9,
            importance: 0.95,
            capture_context: "discussing medication",
            valid_from: null,
            valid_until: null,
            entities: [{ name: "aspirin", type: "substance", relationship: "allergic_to" }],
          },
        ],
      },
    });

    const provider = createCliProvider();
    const events = [
      { id: "e1", role: "user", content: "I'm allergic to aspirin", sequence: 1 } as any,
    ];
    const result = await provider.extractFactsFromEvents(events, []);

    expect(result.facts).toHaveLength(1);
    expect(result.facts[0].content).toBe("Allergic to aspirin");
    expect(result.facts[0].domain_hint).toBe("medical");
    expect(result.facts[0].confidence_signal).toBe(0.9);
    expect(result.facts[0].source_quality).toBe("cli");
    expect(result.facts[0].entities?.[0]?.name).toBe("aspirin");
    expect(result.facts[0].valid_from).toBeNull();
    // The extractor ran, so the caller may advance its watermark.
    expect(result.degraded).toBe(false);
  });

  it("accepts an ISO valid_from and drops a hedge", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "ok",
      structured_output: {
        facts: [
          {
            content: "Went to the beach on 25 August 2026",
            domain: "profile",
            valid_from: "2026-08-25",
            valid_until: null,
            entities: [],
          },
          {
            content: "Worked in a bar when younger",
            domain: "work",
            valid_from: "about five years ago",
            valid_until: null,
            entities: [],
          },
        ],
      },
    });
    const provider = createCliProvider();
    const result = await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "beach", sequence: 1 } as any],
      [],
    );
    expect(result.facts[0].valid_from).toBe("2026-08-25T00:00:00.000Z");
    expect(result.facts[1].valid_from).toBeNull();
  });

  it("spawns with --setting-sources user and FACTHOUSE_SUBPROCESS=1", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "",
      structured_output: { facts: [] },
    });
    const provider = createCliProvider();
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "test", sequence: 1 } as any],
      [],
    );
    expect(lastSpawnArgs?.args).toContain("--setting-sources");
    const idx = lastSpawnArgs!.args.indexOf("--setting-sources");
    expect(lastSpawnArgs!.args[idx + 1]).toBe("user");
    expect(lastSpawnArgs!.opts?.env?.FACTHOUSE_SUBPROCESS).toBe("1");
    // Prompt is stdin, not argv — argv ends with the model and the pinned
    // effort, not the payload.
    expect(lastSpawnArgs!.args.slice(-4)).toEqual(["--model", "haiku", "--effort", "low"]);
    expect(lastSpawnArgs!.args).not.toContain(lastStdin);
    const fmt = lastSpawnArgs!.args.indexOf("--output-format");
    expect(lastSpawnArgs!.args[fmt + 1]).toBe("stream-json");
    expect(lastSpawnArgs!.args).toContain("--verbose");
    expect(lastSpawnArgs!.args).toContain("--include-partial-messages");
  });

  it("threads working memory, session summary and long-term memory into the stage-1 payload", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "",
      structured_output: { facts: [] },
    });
    const provider = createCliProvider();
    await provider.extractFactsFromEvents(
      [{ id: "e2", role: "user", content: "and I moved to Porto", sequence: 2 } as any],
      [{ id: "e1", role: "user", content: "we were talking about my move", sequence: 1 } as any],
      "The user has been discussing relocating for work.",
      [{ id: "f1", content: "User lives in Lisbon", domain: "profile" } as any],
    );
    expect(lastStdin).toContain("candidate_events");
    expect(lastStdin).toContain("and I moved to Porto");
    expect(lastStdin).toContain("recent_events");
    expect(lastStdin).toContain("we were talking about my move");
    expect(lastStdin).toContain("session_summary");
    expect(lastStdin).toContain("relocating for work");
    expect(lastStdin).toContain("long_term_memory");
    expect(lastStdin).toContain("User lives in Lisbon");
  });

  it("keeps a truncated stage-1 payload under the stdin ceiling", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "",
      structured_output: { facts: [] },
    });
    const max = DEFAULT_CONFIG.extraction.max_content_length;
    const fill = (n: number, tag: string) =>
      Array.from({ length: n }, (_, i) => ({
        id: `${tag}-${i}`,
        role: "user",
        content: "x".repeat(max),
        sequence: i + 1,
      })) as any[];
    const provider = createCliProvider();
    await provider.extractFactsFromEvents(
      fill(DEFAULT_CONFIG.extraction.batch_size, "c"),
      fill(EXTRACT_EVIDENCE_SLICE, "e"),
      null,
      [],
      { reminderEvents: fill(EXTRACT_REREAD_WINDOW, "r") },
    );
    expect(lastStdin.length).toBeLessThan(STAGE1_STDIN_CEILING);
    const marker = "\nINPUT:\n";
    const idx = lastStdin.indexOf(marker);
    expect(idx).toBeGreaterThanOrEqual(0);
    const payload = JSON.parse(lastStdin.slice(idx + marker.length)) as {
      candidate_events: Array<{ content: string }>;
      recent_events: Array<{ content: string }>;
      reminder_events: Array<{ content: string }>;
    };
    for (const ev of [
      ...payload.candidate_events,
      ...payload.recent_events,
      ...payload.reminder_events,
    ]) {
      expect(ev.content.length).toBeLessThanOrEqual(max);
    }
  });

  it("keeps argv under the Windows command-line limit when the prompt is huge", async () => {
    // Windows CreateProcess caps the full command line at 32,767 characters.
    // A pulled transcript event of tens of kilobytes used to go on argv and
    // every extract on Windows degraded with ENAMETOOLONG.
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "",
      structured_output: { facts: [] },
    });
    const huge = "x".repeat(40_000);
    const provider = createCliProvider();
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: huge, sequence: 1 } as any],
      [],
    );
    expect(lastStdin).toContain(huge);
    expect(lastSpawnArgs!.args.some((a) => a.includes(huge))).toBe(false);
    const argvChars = lastSpawnArgs!.args.reduce((n, a) => n + a.length + 3, 0);
    expect(argvChars).toBeLessThan(32_767);
  });

  it("falls back to heuristic when spawn emits error", async () => {
    nextMockChildBehaviour = (child) => {
      child.emit("error", new Error("ENOENT"));
    };
    const provider = createCliProvider({}, stubFallback);
    const result = await provider.extractFactsFromEvents(
      [
        {
          id: "e1",
          role: "user",
          content: "I'm allergic to aspirin",
          sequence: 1,
        } as any,
      ],
      [],
    );
    expect(result.facts.length).toBeGreaterThanOrEqual(1);
    expect(result.facts[0].source_quality).toBe("heuristic");
    // The point of the flag: these events were never examined, so the caller
    // must not advance past them.
    expect(result.degraded).toBe(true);
    expect(result.degradedKind).toBe("other");
  });

  it("falls back to heuristic when subprocess exits non-zero", async () => {
    nextMockChildBehaviour = (child) => {
      child.stderr.emit("data", Buffer.from("auth failed"));
      child.emit("close", 1);
    };
    const provider = createCliProvider({}, stubFallback);
    const result = await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    expect(result.facts[0].source_quality).toBe("heuristic");
    expect(result.degraded).toBe(true);
  });

  it("falls back to heuristic when envelope has is_error true", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: true,
      result: "rate limit exceeded",
    });
    const provider = createCliProvider({}, stubFallback);
    const result = await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    expect(result.facts[0].source_quality).toBe("heuristic");
    expect(result.degraded).toBe(true);
  });

  it("falls back to heuristic when structured_output is missing", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "sorry I don't speak JSON",
    });
    const provider = createCliProvider({}, stubFallback);
    const result = await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    expect(result.facts[0].source_quality).toBe("heuristic");
    expect(result.degraded).toBe(true);
  });

  it("resets idle timeout when the CLI writes stream-json", async () => {
    vi.useFakeTimers();
    nextMockChildBehaviour = (child) => {
      setTimeout(() => {
        child.stdout.emit("data", Buffer.from('{"type":"system","subtype":"init"}\n'));
      }, 80);
      setTimeout(() => {
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              type: "result",
              is_error: false,
              structured_output: { facts: [] },
            }) + "\n",
          ),
        );
        child.emit("close", 0);
      }, 150);
    };
    const provider = createCliProvider({ timeoutMs: 100 }, stubFallback);
    const eventPromise = provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    await vi.advanceTimersByTimeAsync(150);
    vi.useRealTimers();
    const result = await eventPromise;
    expect(result.degraded).toBe(false);
    expect(spawnCount).toBe(1);
  });

  it("keeps a live stream past the idle window", async () => {
    vi.useFakeTimers();
    nextMockChildBehaviour = (child) => {
      let n = 0;
      const tick = () => {
        n += 1;
        if (n >= 5) {
          child.stdout.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                type: "result",
                is_error: false,
                structured_output: { facts: [] },
              }) + "\n",
            ),
          );
          child.emit("close", 0);
          return;
        }
        child.stdout.emit("data", Buffer.from('{"type":"assistant"}\n'));
        setTimeout(tick, 80);
      };
      setTimeout(tick, 80);
    };
    const provider = createCliProvider({ timeoutMs: 100 }, stubFallback);
    const eventPromise = provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    await vi.advanceTimersByTimeAsync(400);
    vi.useRealTimers();
    const result = await eventPromise;
    expect(result.degraded).toBe(false);
    expect(spawnCount).toBe(1);
  });

  it("resets idle timeout when stdin finishes writing", async () => {
    vi.useFakeTimers();
    stdinEndDefer = (cb) => {
      setTimeout(cb, 80);
    };
    nextMockChildBehaviour = (child) => {
      setTimeout(() => {
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              type: "result",
              is_error: false,
              structured_output: { facts: [] },
            }) + "\n",
          ),
        );
        child.emit("close", 0);
      }, 150);
    };
    const provider = createCliProvider({ timeoutMs: 100 }, stubFallback);
    const eventPromise = provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    await vi.advanceTimersByTimeAsync(150);
    vi.useRealTimers();
    const result = await eventPromise;
    expect(result.degraded).toBe(false);
    expect(spawnCount).toBe(1);
  });

  it("resets idle timeout when the CLI writes stderr", async () => {
    vi.useFakeTimers();
    nextMockChildBehaviour = (child) => {
      setTimeout(() => {
        child.stderr.emit("data", Buffer.from("thinking\n"));
      }, 80);
      setTimeout(() => {
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              type: "result",
              is_error: false,
              structured_output: { facts: [] },
            }) + "\n",
          ),
        );
        child.emit("close", 0);
      }, 150);
    };
    const provider = createCliProvider({ timeoutMs: 100 }, stubFallback);
    const eventPromise = provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    await vi.advanceTimersByTimeAsync(150);
    vi.useRealTimers();
    const result = await eventPromise;
    expect(result.degraded).toBe(false);
    expect(spawnCount).toBe(1);
  });

  it("resets idle timeout when the child actually spawns", async () => {
    vi.useFakeTimers();
    nextMockChildBehaviour = (child) => {
      setTimeout(() => child.emit("spawn"), 80);
      setTimeout(() => {
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              type: "result",
              is_error: false,
              structured_output: { facts: [] },
            }) + "\n",
          ),
        );
        child.emit("close", 0);
      }, 150);
    };
    const provider = createCliProvider({ timeoutMs: 100 }, stubFallback);
    const eventPromise = provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    await vi.advanceTimersByTimeAsync(150);
    vi.useRealTimers();
    const result = await eventPromise;
    expect(result.degraded).toBe(false);
    expect(spawnCount).toBe(1);
  });

  it("kills a live stream at the hard ceiling", async () => {
    vi.useFakeTimers();
    nextMockChildBehaviour = (child) => {
      let live = true;
      const innerKill = child.kill;
      child.kill = (sig?: string) => {
        live = false;
        innerKill(sig);
      };
      const tick = () => {
        if (!live) return;
        child.stdout.emit("data", Buffer.from('{"type":"assistant"}\n'));
        setTimeout(tick, 50);
      };
      setTimeout(tick, 50);
    };
    const provider = createCliProvider({ timeoutMs: 100 }, stubFallback);
    let settled = false;
    const eventPromise = provider
      .extractFactsFromEvents(
        [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
        [],
      )
      .then((r) => {
        settled = true;
        return r;
      });
    await vi.advanceTimersByTimeAsync(200);
    expect(spawnCount).toBe(1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(
      2 * (CLI_HARD_TIMEOUT_MS + CLI_TIMEOUT_JOIN_MS),
    );
    expect(settled).toBe(true);
    vi.useRealTimers();
    const result = await eventPromise;
    expect(result.degraded).toBe(true);
    expect(result.facts[0].content).toBe(FALLBACK_MARKER);
    expect(spawnCount).toBe(2);
    expect(lastKillSignals).toContain("SIGKILL");
  });

  it("times out after the configured window", async () => {
    vi.useFakeTimers();
    nextMockChildBehaviour = () => {
      /* never emit */
    };
    const provider = createCliProvider({ timeoutMs: 100 }, stubFallback);
    const eventPromise = provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    // Timeout then join, twice (extract retries once).
    await vi.advanceTimersByTimeAsync(2 * (100 + CLI_TIMEOUT_JOIN_MS));
    vi.useRealTimers();
    const result = await eventPromise;
    expect(result.facts[0].content).toBe(FALLBACK_MARKER);
    expect(result.degraded).toBe(true);
    expect(result.degradedKind).toBe("timeout");
    expect(spawnCount).toBe(2);
  });

  it("always logs non-zero-exit with exit code when debug is off", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    nextMockChildBehaviour = (child) => child.emit("close", 1);
    const provider = createCliProvider({ debug: false }, stubFallback);
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    const lines = err.mock.calls.map((c) => c.map(String).join(" "));
    err.mockRestore();
    const failureLines = lines.filter((l) => l.includes("stage-1-extract") && l.includes("non-zero-exit"));
    expect(failureLines.length).toBeGreaterThanOrEqual(1);
    expect(failureLines[0]).toContain("stage-1-extract failed (non-zero-exit)");
    expect(failureLines[0]).toContain("exit=1");
    expect(failureLines[0]).toContain('stderr=""');
    expect(failureLines[0]).toContain("— retrying once");
  });

  it("logs exit=null when close reports null", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    nextMockChildBehaviour = (child) => child.emit("close", null);
    const provider = createCliProvider({ debug: false }, stubFallback);
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    const lines = err.mock.calls.map((c) => c.map(String).join(" "));
    err.mockRestore();
    const failureLines = lines.filter((l) => l.includes("non-zero-exit"));
    expect(failureLines[0]).toContain("exit=null");
  });

  it("always logs timeout failures when debug is off", async () => {
    vi.useFakeTimers();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    nextMockChildBehaviour = () => {
      /* never emit */
    };
    const provider = createCliProvider({ timeoutMs: 100, debug: false }, stubFallback);
    const eventPromise = provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    await vi.advanceTimersByTimeAsync(2 * (100 + CLI_TIMEOUT_JOIN_MS));
    vi.useRealTimers();
    await eventPromise;
    const lines = err.mock.calls.map((c) => c.map(String).join(" "));
    err.mockRestore();
    const failureLines = lines.filter((l) => l.includes("failed (timeout)"));
    expect(failureLines[0]).toContain("stage-1-extract failed (timeout)");
    expect(failureLines[0]).toContain("idle=100ms");
    expect(failureLines[0]).toMatch(/elapsed=\d+ms/);
    expect(failureLines[0]).not.toContain("after=");
    expect(failureLines[0]).toContain("— retrying once");
  });

  it("logs extract success only when debug is on", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "",
      structured_output: { facts: [] },
    });
    const provider = createCliProvider({ debug: true });
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "test", sequence: 1 } as any],
      [],
    );
    const lines = err.mock.calls.map((c) => c.map(String).join(" "));
    err.mockRestore();
    expect(lines.some((l) => l.includes("stage-1-extract ok in"))).toBe(true);
  });

  it("does not double-log a failure when debug is on", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    nextMockChildBehaviour = (child) => child.emit("close", 1);
    const provider = createCliProvider({ debug: true }, stubFallback);
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    const lines = err.mock.calls.map((c) => c.map(String).join(" "));
    err.mockRestore();
    const firstAttempt = lines.filter((l) => l.includes("stage-1-extract failed (non-zero-exit)"));
    expect(firstAttempt).toHaveLength(1);
    expect(lines.filter((l) => l.includes("ok in"))).toHaveLength(0);
  });

  it("retries extract once on non-zero-exit and keeps CLI facts", async () => {
    behaviourQueue = [
      (child) => child.emit("close", 1),
      respondWith({
        is_error: false,
        result: "ok",
        structured_output: {
          facts: [
            {
              content: "Allergic to aspirin",
              domain: "medical",
              entities: [],
            },
          ],
        },
      }),
    ];
    const provider = createCliProvider({}, stubFallback);
    const result = await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I'm allergic to aspirin", sequence: 1 } as any],
      [],
    );
    expect(result.degraded).toBe(false);
    expect(spawnCount).toBe(2);
    expect(result.facts[0].content).toBe("Allergic to aspirin");
    expect(result.facts[0].source_quality).toBe("cli");
  });

  it("retries extract timeout once then degrades after two hangs", async () => {
    vi.useFakeTimers();
    nextMockChildBehaviour = () => {
      /* never emit */
    };
    const provider = createCliProvider({ timeoutMs: 100 }, stubFallback);
    const eventPromise = provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    await vi.advanceTimersByTimeAsync(2 * (100 + CLI_TIMEOUT_JOIN_MS));
    vi.useRealTimers();
    const result = await eventPromise;
    expect(result.degraded).toBe(true);
    expect(spawnCount).toBe(2);
  });

  it("does not retry spawn-error", async () => {
    nextMockChildBehaviour = (child) => {
      child.emit("error", new Error("ENOENT"));
    };
    const provider = createCliProvider({}, stubFallback);
    const result = await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I'm allergic to aspirin", sequence: 1 } as any],
      [],
    );
    expect(result.degraded).toBe(true);
    expect(spawnCount).toBe(1);
  });

  it("does not retry is-error envelopes", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: true,
      result: "rate limit exceeded",
    });
    const provider = createCliProvider({}, stubFallback);
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    expect(spawnCount).toBe(1);
  });

  it("does not retry parse-error or missing structured_output", async () => {
    nextMockChildBehaviour = (child) => {
      child.stdout.emit("data", Buffer.from("not-json"));
      child.emit("close", 0);
    };
    const provider = createCliProvider({}, stubFallback);
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    expect(spawnCount).toBe(1);

    spawnCount = 0;
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "sorry I don't speak JSON",
    });
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "I prefer dark roast", sequence: 1 } as any],
      [],
    );
    expect(spawnCount).toBe(1);
  });
});

describe("createCliProvider — reconcile", () => {
  it("returns {kind:'add'} when no existing facts", async () => {
    const provider = createCliProvider();
    const decision = await provider.reconcile(
      { id: "s1", content: "new fact" } as any,
      [],
    );
    expect(decision.kind).toBe("add");
  });

  it("returns noop when LLM emits noop decision", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      structured_output: { decisions: [{ id: "s1", decision: "noop" }] },
    });
    const provider = createCliProvider();
    const decision = await provider.reconcile(
      { id: "s1", content: "existing paraphrase" } as any,
      [{ id: "f1", content: "existing fact" } as any],
    );
    expect(decision.kind).toBe("noop");
    const fmt = lastSpawnArgs!.args.indexOf("--output-format");
    expect(lastSpawnArgs!.args[fmt + 1]).toBe("stream-json");
    expect(lastSpawnArgs!.args).toContain("--verbose");
    expect(lastSpawnArgs!.args).toContain("--include-partial-messages");
  });

  it("returns enrich with existingFactId validated against candidates", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      structured_output: {
        decisions: [{ id: "s1", decision: "enrich", existingFactId: "f1" }],
      },
    });
    const provider = createCliProvider();
    const decision = await provider.reconcile(
      { id: "s1", content: "paraphrase" } as any,
      [{ id: "f1", content: "existing" } as any],
    );
    expect(decision.kind).toBe("enrich");
    if (decision.kind === "enrich") {
      expect(decision.existingFactId).toBe("f1");
    }
  });

  it("treats hallucinated existingFactId as 'add'", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      structured_output: {
        decisions: [{ id: "s1", decision: "enrich", existingFactId: "nonsense" }],
      },
    });
    const provider = createCliProvider();
    const decision = await provider.reconcile(
      { id: "s1", content: "x" } as any,
      [{ id: "f1", content: "y" } as any],
    );
    expect(decision.kind).toBe("add");
  });

  it("logs reconcile non-zero-exit always-on and does not retry", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    nextMockChildBehaviour = (child) => child.emit("close", 1);
    const provider = createCliProvider({ debug: false });
    const decision = await provider.reconcile(
      { id: "s1", content: "x" } as any,
      [{ id: "f1", content: "y" } as any],
    );
    const lines = err.mock.calls.map((c) => c.map(String).join(" "));
    err.mockRestore();
    expect(decision.kind).toBe("add");
    expect(spawnCount).toBe(1);
    const failureLines = lines.filter((l) => l.includes("stage-2-reconcile"));
    expect(failureLines).toHaveLength(1);
    expect(failureLines[0]).toContain("stage-2-reconcile failed (non-zero-exit)");
    expect(failureLines[0]).toContain("exit=1");
    expect(failureLines[0]).not.toContain("— retrying once");
  });
});

describe("createCliProvider — detectSupersession", () => {
  it("returns null when no same-domain active candidates", async () => {
    const provider = createCliProvider();
    const result = await provider.detectSupersession(
      { id: "s1", content: "new", domain: "profile" } as any,
      [],
    );
    expect(result).toBeNull();
  });

  it("returns supersession candidate when LLM identifies one", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      structured_output: {
        supersessions: [{ new_id: "s1", existing_id: "f1", reason: "location change" }],
      },
    });
    const provider = createCliProvider();
    const result = await provider.detectSupersession(
      { id: "s1", content: "moved to Porto", domain: "profile" } as any,
      [
        {
          id: "f1",
          content: "live in Lisbon",
          domain: "profile",
          status: "active",
          is_latest: true,
        } as any,
      ],
    );
    expect(result?.existingFactId).toBe("f1");
    expect(result?.basis).toBeUndefined();
    expect(result?.source_quality).toBe("cli");
    expect(lastStdin).toContain("named artefact");
    expect(lastStdin).toContain("a state that cannot hold twice");
    expect(lastStdin).toContain('"correction"');
    expect(lastStdin).toContain('"change"');
    expect(lastStdin).toContain('"coexists"');
    expect(lastStdin).toContain('"uncertain"');
  });

  it("requires basis on the stage schema", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const src = readFileSync(
      fileURLToPath(new URL("../../src/intelligence/cli.ts", import.meta.url)),
      "utf8",
    );
    const start = src.indexOf("const STAGE_3_SCHEMA");
    const end = src.indexOf("const STAGE_4_SCHEMA");
    const schema = src.slice(start, end);
    expect(schema).toMatch(/required:\s*\[[^\]]*basis/);
  });
});

describe("createCliProvider — summarise", () => {
  it("returns LLM summary + openThreads", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      structured_output: {
        summary: "User captured medical and preferences facts.",
        openThreads: ["follow up on allergy severity"],
      },
    });
    const provider = createCliProvider();
    const result = await provider.summarise(
      [],
      [{ id: "f1", content: "x", domain: "medical", subdomain: null } as any],
    );
    expect(result.summary).toContain("medical");
    expect(result.openThreads).toHaveLength(1);
  });

  it("returns heuristic summary for empty integration set", async () => {
    const provider = createCliProvider();
    const result = await provider.summarise([], []);
    expect(result.summary).toBe("No facts integrated.");
  });

  it("threads the prior rolling summary into the stage-4 payload", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      structured_output: { summary: "cumulative", openThreads: [] },
    });
    const provider = createCliProvider();
    await provider.summarise(
      [],
      [{ id: "f1", content: "x", domain: "medical", subdomain: null } as any],
      "Earlier the user shared work context.",
    );
    expect(lastStdin).toContain("prior_summary");
    expect(lastStdin).toContain("Earlier the user shared work context.");
  });
});

describe("createCliProvider — explicit captures get real intelligence", () => {
  /**
   * Facts inferred from events are classified and have their entities extracted
   * during stage 1, so consolidation never asks the provider about them. What
   * reaches classifyFacts and extractEntities is the explicit capture path —
   * capture_fact — which is the path every tool description tells an assistant
   * to use.
   *
   * Both used to delegate straight to the heuristic. That was defensible while
   * the heuristic carried a keyword vocabulary and a name regex; once the engine
   * stopped shipping either, the delegation quietly became "route everything to
   * the fallback domain and extract nothing". Measured on one sentence: as an
   * event it produced a real domain and three typed entities; through
   * capture_fact, the default domain and none.
   */
  const stubFallback = {
    async classifyFacts(facts: any[]) {
      return facts.map((f) => ({
        id: f.id,
        content: f.content,
        domain: "__fallback__",
        subdomain: null,
      }));
    },
    async extractEntities() {
      return new Map([["__fallback__", []]]);
    },
    async extractFactsFromEvents() { return { facts: [], degraded: false }; },
    async detectSupersession() { return null; },
    async reconcile() { return { kind: "add" as const }; },
    async summarise() { return { summary: "", openThreads: [] }; },
  };

  const facts = [
    { id: "f1", content: "Robin at Acme leads the Atlas migration" },
    { id: "f2", content: "The user is allergic to shellfish" },
  ] as any[];

  it("routes explicit facts with the model rather than the fallback", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "",
      structured_output: {
        classifications: [
          { id: "f1", domain: "work", subdomain: "leadership" },
          { id: "f2", domain: "health", subdomain: null },
        ],
      },
    });

    const provider = createCliProvider({}, stubFallback as any);
    const classified = await provider.classifyFacts(facts);

    expect(classified.map((c) => c.domain)).toEqual(["work", "health"]);
    expect(classified[0].subdomain).toBe("leadership");
    // Not a single one came from the fallback.
    expect(classified.some((c) => c.domain === "__fallback__")).toBe(false);
  });

  it("classifies a fact the model omitted rather than dropping it", async () => {
    // A fact that comes back unclassified would be dropped by consolidation.
    // Anything the model skips has to fall through, not vanish.
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "",
      structured_output: {
        classifications: [{ id: "f1", domain: "work", subdomain: null }],
      },
    });

    const provider = createCliProvider({}, stubFallback as any);
    const classified = await provider.classifyFacts(facts);

    expect(classified).toHaveLength(2);
    expect(classified.find((c) => c.id === "f1")!.domain).toBe("work");
    expect(classified.find((c) => c.id === "f2")!.domain).toBe("__fallback__");
  });

  it("falls back for every fact when the classify stage fails", async () => {
    nextMockChildBehaviour = (child) => child.emit("close", 1);

    const provider = createCliProvider({}, stubFallback as any);
    const classified = await provider.classifyFacts(facts);

    expect(classified).toHaveLength(2);
    expect(classified.every((c) => c.domain === "__fallback__")).toBe(true);
  });

  it("extracts entities for explicit facts, marking the subject", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "",
      structured_output: {
        facts: [
          {
            id: "f1",
            entities: [
              { name: "Robin", type: "person", relationship: "subject_of" },
              { name: "Acme", type: "organisation", relationship: "employer" },
            ],
          },
          { id: "f2", entities: [] },
        ],
      },
    });

    const provider = createCliProvider({}, stubFallback as any);
    const map = await provider.extractEntities(facts);

    expect(map.get("f1")!.map((e) => e.name)).toEqual(["Robin", "Acme"]);
    expect(map.get("f1")![0].relationship).toBe("subject_of");
    // A fact naming nothing is absent rather than mapped to an empty list.
    expect(map.has("f2")).toBe(false);
    expect(map.has("__fallback__")).toBe(false);
  });

  it("falls back when the entity stage fails", async () => {
    nextMockChildBehaviour = (child) => child.emit("close", 1);

    const provider = createCliProvider({}, stubFallback as any);
    const map = await provider.extractEntities(facts);

    expect(map.has("__fallback__")).toBe(true);
  });

  it("spawns nothing when there is nothing to classify or extract", async () => {
    const provider = createCliProvider({}, stubFallback as any);

    expect(await provider.classifyFacts([])).toEqual([]);
    expect((await provider.extractEntities([])).size).toBe(0);
    expect(lastSpawnArgs).toBeNull();
  });
});

describe("createCliProvider — billed usage", () => {
  const stubFallback = {
    async classifyFacts() { return []; },
    async extractEntities() { return new Map(); },
    async extractFactsFromEvents() {
      return { facts: [], degraded: false };
    },
    async detectSupersession() { return null; },
    async reconcile() { return { kind: "add" as const }; },
    async summarise() { return { summary: "", openThreads: [] }; },
  };

  it("records provider, model, and tokens from the envelope", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "ok",
      usage: { input_tokens: 120, output_tokens: 15, total_cost_usd: 0.01 },
      structured_output: { facts: [] },
    });
    const provider = createCliProvider({ model: "haiku" });
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "The user prefers oat milk", sequence: 1 } as any],
      [],
    );
    const usage = provider.takeUsage?.();
    expect(usage).toBeTruthy();
    expect(usage!.calls).toBe(1);
    expect(usage!.input_tokens).toBe(120);
    expect(usage!.output_tokens).toBe(15);
    expect(usage).not.toHaveProperty("total_cost_usd");
    expect(usage!.stages.extract.provider).toBe("cli");
    expect(usage!.stages.extract.model).toBe("haiku");
  });

  it("omits token keys when the envelope has no usage", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "ok",
      structured_output: { facts: [] },
    });
    const provider = createCliProvider();
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "The user prefers oat milk", sequence: 1 } as any],
      [],
    );
    const usage = provider.takeUsage?.();
    expect(usage!.calls).toBe(1);
    expect(usage).not.toHaveProperty("input_tokens");
    expect(usage!.stages.extract).not.toHaveProperty("input_tokens");
  });

  it("counts a retried extract as two calls", async () => {
    behaviourQueue.push((child) => child.emit("close", 1));
    behaviourQueue.push(
      respondWith({
        is_error: false,
        result: "ok",
        usage: { input_tokens: 10, output_tokens: 2 },
        structured_output: { facts: [] },
      }),
    );
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = createCliProvider({}, stubFallback);
    await provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "The user prefers oat milk", sequence: 1 } as any],
      [],
    );
    err.mockRestore();
    const usage = provider.takeUsage?.();
    expect(usage!.stages.extract.calls).toBe(2);
    expect(usage!.input_tokens).toBe(10);
  });

  it("counts two extract calls plus a retry as three", async () => {
    behaviourQueue.push((child) => child.emit("close", 1));
    behaviourQueue.push(
      respondWith({
        is_error: false,
        result: "ok",
        usage: { input_tokens: 10, output_tokens: 1 },
        structured_output: { facts: [] },
      }),
    );
    behaviourQueue.push(
      respondWith({
        is_error: false,
        result: "ok",
        usage: { input_tokens: 20, output_tokens: 2 },
        structured_output: { facts: [] },
      }),
    );
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = createCliProvider({}, stubFallback);
    const event = { id: "e1", role: "user", content: "The user prefers oat milk", sequence: 1 } as any;
    await provider.extractFactsFromEvents([event], []);
    await provider.extractFactsFromEvents([{ ...event, id: "e2", sequence: 2 }], []);
    err.mockRestore();
    const usage = provider.takeUsage?.();
    expect(usage!.stages.extract.calls).toBe(3);
    expect(usage!.input_tokens).toBe(30);
  });

  it("records classify as its own stage with identity", async () => {
    nextMockChildBehaviour = respondWith({
      is_error: false,
      result: "",
      usage: { input_tokens: 40, output_tokens: 6 },
      structured_output: {
        classifications: [{ id: "f1", domain: "preferences", subdomain: null }],
      },
    });
    const provider = createCliProvider({ model: "haiku" }, stubFallback as any);
    await provider.classifyFacts([
      { id: "f1", content: "The user prefers oat milk" } as any,
    ]);
    const usage = provider.takeUsage?.();
    expect(usage!.stages.classify).toMatchObject({
      provider: "cli",
      model: "haiku",
      calls: 1,
      input_tokens: 40,
      output_tokens: 6,
    });
    expect(usage!.stages).not.toHaveProperty("extract");
  });
});

describe("createCliProvider — pinned effort", () => {
  const stubFallback = {
    async classifyFacts() { return []; },
    async extractEntities() { return new Map(); },
    async extractFactsFromEvents() { return { facts: [], degraded: false }; },
    async detectSupersession() { return null; },
    async reconcile() { return { kind: "add" as const }; },
    async summarise() { return { summary: "", openThreads: [] }; },
  };
  const event = { id: "e1", role: "user", content: "The user prefers oat milk", sequence: 1 } as any;
  const effortOf = (args: string[]): string | null => {
    const i = args.indexOf("--effort");
    return i === -1 ? null : args[i + 1];
  };
  const seen: string[][] = [];
  const ok = (structured: unknown) => (child: MockChild, args: string[]) => {
    seen.push(args);
    child.stdout.emit(
      "data",
      Buffer.from(JSON.stringify({ is_error: false, result: "", structured_output: structured })),
    );
    child.emit("close", 0);
  };
  /** A `claude` that predates `--effort`: Commander rejects it before any model call. */
  const old = (structured: unknown) => (child: MockChild, args: string[]) => {
    seen.push(args);
    if (args.includes("--effort")) {
      child.stderr.emit("data", Buffer.from("error: unknown option '--effort'\n"));
      child.emit("close", 1);
      return;
    }
    ok(structured)(child, args);
    seen.pop();
  };
  beforeEach(() => {
    seen.length = 0;
  });

  it("extract, classify and entities run at the extract effort", async () => {
    const { CLI_EXTRACT_EFFORT } = await import("../../src/types/config.js");
    const provider = createCliProvider({}, stubFallback as any);
    nextMockChildBehaviour = ok({ facts: [] });
    await provider.extractFactsFromEvents([event], []);
    nextMockChildBehaviour = ok({ classifications: [] });
    await provider.classifyFacts([{ id: "f1", content: "The user prefers oat milk" } as any]);
    nextMockChildBehaviour = ok({ facts: [] });
    await provider.extractEntities([{ id: "f1", content: "Robin works at Acme" } as any]);
    expect(seen).toHaveLength(3);
    expect(seen.map(effortOf)).toEqual([CLI_EXTRACT_EFFORT, CLI_EXTRACT_EFFORT, CLI_EXTRACT_EFFORT]);
    expect(CLI_EXTRACT_EFFORT).toBe("low");
  });

  it("reconcile, supersede and summarise run at the integrate effort", async () => {
    const { CLI_INTEGRATE_EFFORT } = await import("../../src/types/config.js");
    const provider = createCliProvider({}, stubFallback as any);
    nextMockChildBehaviour = ok({ decisions: [{ id: "s1", decision: "add" }] });
    await provider.reconcile({ id: "s1", content: "new" } as any, [{ id: "f1", content: "old" } as any]);
    nextMockChildBehaviour = ok({ supersessions: [] });
    await provider.detectSupersession(
      { id: "s1", content: "The user moved to Porto", domain: "profile" } as any,
      [{ id: "f1", content: "The user lives in Lisbon", domain: "profile", status: "active", is_latest: true } as any],
    );
    nextMockChildBehaviour = ok({ summary: "s", openThreads: [] });
    await provider.summarise([], [{ id: "f1", content: "x", domain: "profile", subdomain: null } as any]);
    expect(seen).toHaveLength(3);
    expect(seen.map(effortOf)).toEqual([CLI_INTEGRATE_EFFORT, CLI_INTEGRATE_EFFORT, CLI_INTEGRATE_EFFORT]);
    expect(CLI_INTEGRATE_EFFORT).toBe("medium");
  });

  it("records the effort on the stage usage", async () => {
    nextMockChildBehaviour = ok({ facts: [] });
    const provider = createCliProvider({ model: "haiku" }, stubFallback as any);
    await provider.extractFactsFromEvents([event], []);
    const usage = provider.takeUsage?.();
    expect(usage!.stages.extract.effort).toBe("low");
  });

  it("an old claude that rejects --effort runs without it, once, uncounted", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    nextMockChildBehaviour = old({ facts: [] });
    const provider = createCliProvider({}, stubFallback as any);
    const first = await provider.extractFactsFromEvents([event], []);
    const second = await provider.extractFactsFromEvents([{ ...event, id: "e2", sequence: 2 }], []);
    const logged = err.mock.calls.map((c) => String(c[0]));
    err.mockRestore();
    expect(first.degraded).toBe(false);
    expect(second.degraded).toBe(false);
    // Rejected spawn, then the bare retry, then the second call without the flag.
    expect(spawnCount).toBe(3);
    expect(seen.map(effortOf)).toEqual(["low", null, null]);
    expect(logged.filter((l) => l.includes("does not accept --effort"))).toHaveLength(1);
    const usage = provider.takeUsage?.();
    // The rejected spawn made no model call: two calls, and no effort claimed.
    expect(usage!.stages.extract.calls).toBe(2);
    expect(usage!.stages.extract).not.toHaveProperty("effort");
  });

  it("any other non-zero exit is not taken for an old claude", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    behaviourQueue.push((child, args) => {
      seen.push(args);
      child.stderr.emit("data", Buffer.from("error: rate limited\n"));
      child.emit("close", 1);
    });
    behaviourQueue.push(ok({ facts: [] }));
    const provider = createCliProvider({}, stubFallback as any);
    await provider.extractFactsFromEvents([event], []);
    err.mockRestore();
    // The transient retry still carries the flag.
    expect(seen.map(effortOf)).toEqual(["low", "low"]);
    expect(provider.takeUsage?.()!.stages.extract.calls).toBe(2);
  });

  it("a user's effort variable does not reach a pinned call", async () => {
    const { CLAUDE_EFFORT_ENV } = await import("../../src/intelligence/cli.js");
    expect(CLAUDE_EFFORT_ENV).toBe("CLAUDE_CODE_EFFORT_LEVEL");
    vi.stubEnv(CLAUDE_EFFORT_ENV, "max");
    try {
      nextMockChildBehaviour = ok({ facts: [] });
      const provider = createCliProvider({}, stubFallback as any);
      await provider.extractFactsFromEvents([event], []);
      expect(lastSpawnArgs!.opts.env).not.toHaveProperty(CLAUDE_EFFORT_ENV);
      expect(lastSpawnArgs!.opts.env.FACTHOUSE_SUBPROCESS).toBe("1");
      // The parent's own environment is untouched.
      expect(process.env[CLAUDE_EFFORT_ENV]).toBe("max");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("an old claude keeps the user's effort variable once the flag is dropped", async () => {
    const { CLAUDE_EFFORT_ENV } = await import("../../src/intelligence/cli.js");
    vi.stubEnv(CLAUDE_EFFORT_ENV, "high");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const envs: Array<Record<string, string | undefined>> = [];
    try {
      nextMockChildBehaviour = (child, args) => {
        envs.push(lastSpawnArgs!.opts.env);
        old({ facts: [] })(child, args);
      };
      const provider = createCliProvider({}, stubFallback as any);
      await provider.extractFactsFromEvents([event], []);
    } finally {
      err.mockRestore();
      vi.unstubAllEnvs();
    }
    expect(envs).toHaveLength(2);
    expect(envs[0]).not.toHaveProperty(CLAUDE_EFFORT_ENV);
    expect(envs[1][CLAUDE_EFFORT_ENV]).toBe("high");
  });

  it("concurrent calls on an old claude log the fallback once", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    nextMockChildBehaviour = old({ facts: [] });
    const provider = createCliProvider({}, stubFallback as any);
    await Promise.all([
      provider.extractFactsFromEvents([event], []),
      provider.extractFactsFromEvents([{ ...event, id: "e2", sequence: 2 }], []),
      provider.extractFactsFromEvents([{ ...event, id: "e3", sequence: 3 }], []),
    ]);
    const logged = err.mock.calls.map((c) => String(c[0]));
    err.mockRestore();
    // All three were in flight with the flag; each falls back, one line.
    expect(seen.map(effortOf).filter((e) => e === "low")).toHaveLength(3);
    expect(logged.filter((l) => l.includes("does not accept --effort"))).toHaveLength(1);
    expect(provider.takeUsage?.()!.stages.extract.calls).toBe(3);
  });

  it("finds the rejection past the stderr slice", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    nextMockChildBehaviour = (child, args) => {
      seen.push(args);
      if (args.includes("--effort")) {
        child.stderr.emit("data", Buffer.from("w".repeat(400) + "\nerror: unknown option '--effort'\n"));
        child.emit("close", 1);
        return;
      }
      ok({ facts: [] })(child, args);
      seen.pop();
    };
    const provider = createCliProvider({}, stubFallback as any);
    const out = await provider.extractFactsFromEvents([event], []);
    err.mockRestore();
    expect(out.degraded).toBe(false);
    expect(seen.map(effortOf)).toEqual(["low", null]);
  });

  it("integrate effort stages are the integrate step's stages", async () => {
    const { CLI_INTEGRATE_EFFORT_STAGES } = await import("../../src/types/config.js");
    const { INTEGRATE_STAGE_NAMES } = await import("../../src/intelligence/stage-router.js");
    expect([...CLI_INTEGRATE_EFFORT_STAGES].sort()).toEqual([...INTEGRATE_STAGE_NAMES].sort());
  });
});

describe("parseClaudeCliStdout", () => {
  it("prefers the last type:result line in NDJSON", () => {
    const stdout = [
      '{"type":"system","subtype":"init"}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"working"}]}}',
      '{"type":"result","is_error":false,"structured_output":{"facts":[{"content":"A"}]}}',
    ].join("\n");
    const envelope = parseClaudeCliStdout(stdout);
    expect(envelope.type).toBe("result");
    expect(envelope.structured_output).toEqual({ facts: [{ content: "A" }] });
  });

  it("falls back to the last object with structured_output", () => {
    const stdout = [
      '{"type":"system"}',
      '{"structured_output":{"facts":[{"content":"kept"}]}}',
    ].join("\n");
    expect(parseClaudeCliStdout(stdout).structured_output).toEqual({
      facts: [{ content: "kept" }],
    });
  });

  it("parses a single JSON envelope (tests, --output-format json)", () => {
    const envelope = parseClaudeCliStdout(
      JSON.stringify({
        is_error: false,
        structured_output: { facts: [] },
      }),
    );
    expect(envelope.is_error).toBe(false);
    expect(envelope.structured_output).toEqual({ facts: [] });
  });

  it("ignores non-JSON lines and still finds the result", () => {
    const stdout = [
      "not json",
      '{"type":"result","is_error":false,"structured_output":{"facts":[]}}',
    ].join("\n");
    expect(parseClaudeCliStdout(stdout).type).toBe("result");
  });

  it("throws when stdout is not a JSON object", () => {
    expect(() => parseClaudeCliStdout("[]")).toThrow(/not a JSON object/);
    expect(() => parseClaudeCliStdout("")).toThrow();
  });
});

describe("createCliProvider — extract calls side by side", () => {
  it("says it can run conversations side by side", () => {
    expect(createCliProvider().extractConcurrency).toBe(3);
  });

  it("classifies each failed call by its own failure, not a sibling's", async () => {
    // Call A fails twice with a non-zero exit (overflow). While A is still in
    // its fallback, call B starts and succeeds. A shared "last error" would
    // be reset by B's start, and A would report "other".
    let enterFallback: () => void = () => {};
    const inFallback = new Promise<void>((r) => (enterFallback = r));
    let releaseFallback: () => void = () => {};
    const fallbackGate = new Promise<void>((r) => (releaseFallback = r));
    const gatedFallback = {
      async classifyFacts() { return []; },
      async extractEntities() { return new Map(); },
      async extractFactsFromEvents() {
        enterFallback();
        await fallbackGate;
        return { facts: [], degraded: false };
      },
      async reconcile() { return { kind: "add" as const }; },
      async detectSupersession() { return null; },
      async summarise() { return { summary: "", openThreads: [] } as never; },
    };
    behaviourQueue = [
      (child) => child.emit("close", 1),
      (child) => child.emit("close", 1),
      respondWith({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "",
        structured_output: { facts: [] },
      }),
    ];
    const provider = createCliProvider({}, gatedFallback as never);
    const a = provider.extractFactsFromEvents(
      [{ id: "a1", role: "user", content: "Alex prefers tea", sequence: 1 } as any],
      [],
    );
    await inFallback;
    const b = await provider.extractFactsFromEvents(
      [{ id: "b1", role: "user", content: "Robin works at Acme", sequence: 1 } as any],
      [],
    );
    expect(b.degraded).toBe(false);
    releaseFallback();
    const outcome = await a;
    expect(outcome.degraded).toBe(true);
    expect(outcome.degradedKind).toBe("overflow");
  });

  it("stops a call in flight when the extract's own stop signal fires", async () => {
    // The child never answers. Only the per-call signal can end it early.
    nextMockChildBehaviour = () => {};
    const stop = new AbortController();
    const provider = createCliProvider({ timeoutMs: 60_000 });
    const call = provider.extractFactsFromEvents(
      [{ id: "e1", role: "user", content: "Alex prefers tea", sequence: 1 } as any],
      [],
      null,
      [],
      { abort: stop.signal } as never,
    );
    setTimeout(() => stop.abort(), 20);
    const started = Date.now();
    await expect(call).rejects.toBeInstanceOf(
      (await import("../../src/intelligence/abort.js")).ConsolidateAbortError,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(lastKillSignals.length).toBeGreaterThan(0);
  });
});
