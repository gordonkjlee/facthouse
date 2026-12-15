import { describe, it, expect } from "vitest";
import {
  INTELLIGENCE_STATS_LAST_N,
  UsageAccumulator,
  addOptional,
  canonicalStage,
  parseEnvelopeUsage,
  parseStoredUsage,
  rollupRuns,
  sumStageUsage,
  type StoredIntelligenceRun,
} from "../../src/intelligence/usage.js";

describe("canonicalStage", () => {
  it("maps CLI stage names to the public stage list", () => {
    expect(canonicalStage("stage-1-extract")).toBe("extract");
    expect(canonicalStage("stage-2-reconcile")).toBe("reconcile");
    expect(canonicalStage("stage-3-supersede")).toBe("supersede");
    expect(canonicalStage("stage-4-summarise")).toBe("summarise");
    expect(canonicalStage("stage-classify")).toBe("classify");
    expect(canonicalStage("stage-entities")).toBe("entities");
  });
});

describe("parseEnvelopeUsage", () => {
  it("maps input and output tokens and discards USD", () => {
    const parsed = parseEnvelopeUsage({
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        total_cost_usd: 0.42,
      },
    });
    expect(parsed).toEqual({ input_tokens: 100, output_tokens: 20 });
    expect(parsed).not.toHaveProperty("total_cost_usd");
  });

  it("folds cache-creation and cache-read into input", () => {
    const parsed = parseEnvelopeUsage({
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 5,
        cache_read_input_tokens: 3,
        output_tokens: 2,
      },
    });
    expect(parsed.input_tokens).toBe(18);
    expect(parsed.output_tokens).toBe(2);
  });

  it("omits token keys when usage is missing, rather than storing zero", () => {
    expect(parseEnvelopeUsage({ result: "ok" })).toEqual({});
    expect(parseEnvelopeUsage({ usage: {} })).toEqual({});
    expect(parseEnvelopeUsage(null)).toEqual({});
  });
});

describe("UsageAccumulator", () => {
  it("sums calls and tokens per stage and keeps provider plus model", () => {
    const acc = new UsageAccumulator({ provider: "cli", model: "haiku" });
    acc.record("stage-1-extract", {
      input_tokens: 100,
      output_tokens: 10,
      elapsed_ms: 50,
    });
    acc.record("stage-1-extract", {
      input_tokens: 80,
      output_tokens: 8,
      elapsed_ms: 40,
    });
    const snap = acc.snapshot();
    expect(snap.calls).toBe(2);
    expect(snap.input_tokens).toBe(180);
    expect(snap.output_tokens).toBe(18);
    expect(snap.elapsed_ms).toBe(90);
    expect(snap.stages.extract).toEqual({
      provider: "cli",
      model: "haiku",
      calls: 2,
      input_tokens: 180,
      output_tokens: 18,
      elapsed_ms: 90,
    });
  });

  it("leaves token keys absent when the provider did not report them", () => {
    const acc = new UsageAccumulator({ provider: "cli", model: "haiku" });
    acc.record("stage-classify", { elapsed_ms: 12 });
    const snap = acc.snapshot();
    expect(snap.calls).toBe(1);
    expect(snap).not.toHaveProperty("input_tokens");
    expect(snap).not.toHaveProperty("output_tokens");
    expect(snap.stages.classify).not.toHaveProperty("input_tokens");
  });

  it("keeps a stage's effort only while every call ran at it", () => {
    const acc = new UsageAccumulator({ provider: "cli", model: "haiku" });
    acc.record("stage-1-extract", { elapsed_ms: 1, effort: "low" });
    acc.record("stage-1-extract", { elapsed_ms: 1, effort: "low" });
    acc.record("stage-3-supersede", { elapsed_ms: 1, effort: "medium" });
    acc.record("stage-3-supersede", { elapsed_ms: 1 });
    acc.record("stage-4-summarise", { elapsed_ms: 1 });
    acc.record("stage-4-summarise", { elapsed_ms: 1, effort: "medium" });
    const snap = acc.snapshot();
    expect(snap.stages.extract.effort).toBe("low");
    // One call without the flag: the stage must not claim medium for both.
    expect(snap.stages.supersede).not.toHaveProperty("effort");
    expect(snap.stages.summarise).not.toHaveProperty("effort");
  });

  it("take() drains so a later run does not inherit the previous bill", () => {
    const acc = new UsageAccumulator({ provider: "cli", model: "haiku" });
    acc.record("extract", { input_tokens: 1, elapsed_ms: 1 });
    const first = acc.take();
    expect(first?.calls).toBe(1);
    expect(acc.take()).toBeNull();
  });
});

describe("addOptional", () => {
  it("stays absent when both sides are absent", () => {
    expect(addOptional(undefined, undefined)).toBeUndefined();
    expect(addOptional(4, undefined)).toBe(4);
    expect(addOptional(undefined, 3)).toBe(3);
  });
});

describe("rollupRuns", () => {
  const now = Date.parse("2026-08-28T12:00:00.000Z");

  function run(
    over: Partial<StoredIntelligenceRun> & { id: string; created_at: string },
  ): StoredIntelligenceRun {
    return {
      kind: "consolidate",
      consolidation_id: null,
      usage: {
        calls: 1,
        elapsed_ms: 10,
        input_tokens: 5,
        output_tokens: 1,
        stages: {
          extract: {
            provider: "cli",
            model: "haiku",
            calls: 1,
            elapsed_ms: 10,
            input_tokens: 5,
            output_tokens: 1,
          },
        },
      },
      ...over,
    };
  }

  it("splits last 24h from all-time and keeps last N newest first", () => {
    const runs = [
      run({ id: "old", created_at: "2026-08-26T12:00:00.000Z" }),
      run({ id: "mid", created_at: "2026-08-28T01:00:00.000Z" }),
      run({
        id: "cap",
        kind: "capture",
        created_at: "2026-08-28T11:00:00.000Z",
        usage: {
          calls: 2,
          elapsed_ms: 20,
          stages: {
            classify: {
              provider: "cli",
              model: "haiku",
              calls: 1,
              elapsed_ms: 10,
            },
            entities: {
              provider: "cli",
              model: "haiku",
              calls: 1,
              elapsed_ms: 10,
            },
          },
        },
      }),
    ];
    const stats = rollupRuns(runs, now, 2);
    expect(INTELLIGENCE_STATS_LAST_N).toBe(10);
    expect(stats.all_time.calls).toBe(4);
    expect(stats.last_24h.calls).toBe(3);
    expect(stats.recent).toHaveLength(2);
    expect(stats.recent[0].id).toBe("cap");
    expect(stats.recent[0].kind).toBe("capture");
    expect(stats.recent[1].id).toBe("mid");
    expect(stats.all_time.by_provider.cli.calls).toBe(4);
    expect(stats.last_24h.by_stage.classify?.calls).toBe(1);
    expect(stats.last_24h.by_stage.extract?.calls).toBe(1);
  });
});

describe("parseStoredUsage", () => {
  it("rejects malformed blobs rather than inventing zeros", () => {
    expect(parseStoredUsage("not-json")).toBeNull();
    expect(parseStoredUsage("{}")).toBeNull();
  });

  it("reads a stage's effort back, and leaves it absent on older rows", () => {
    const parsed = parseStoredUsage(
      JSON.stringify({
        calls: 2,
        elapsed_ms: 3,
        stages: {
          extract: { provider: "cli", model: "haiku", effort: "low", calls: 1, elapsed_ms: 1 },
          supersede: { provider: "cli", model: "sonnet", calls: 1, elapsed_ms: 2 },
        },
      }),
    );
    expect(parsed!.stages.extract.effort).toBe("low");
    expect(parsed!.stages.supersede).not.toHaveProperty("effort");
  });
});

describe("uncounted CLI calls", () => {
  it("record writes the key only on a cli stage, only from 1", () => {
    const acc = new UsageAccumulator({ provider: "cli", model: "haiku" });
    acc.record("stage-1-extract", { input_tokens: 10, output_tokens: 2, elapsed_ms: 1 });
    expect(acc.peek()!.stages.extract).not.toHaveProperty("uncounted");
    acc.record("stage-1-extract", { uncounted: true, elapsed_ms: 1 });
    acc.record("stage-1-extract", { uncounted: true, elapsed_ms: 1 });
    // One counted call does not mask the later uncounted ones.
    expect(acc.peek()!.stages.extract).toMatchObject({ calls: 3, input_tokens: 10, uncounted: 2 });

    const sampling = new UsageAccumulator({ provider: "sampling" });
    sampling.record("extract", { uncounted: true, elapsed_ms: 1 });
    expect(sampling.peek()!.stages.extract).not.toHaveProperty("uncounted");
  });

  it("sumStageUsage carries it, and never writes 0", () => {
    const a = { provider: "cli", calls: 1, elapsed_ms: 1, input_tokens: 5 };
    expect(sumStageUsage(a, { provider: "cli", calls: 1, elapsed_ms: 1, uncounted: 1 })).toMatchObject({ calls: 2, uncounted: 1 });
    expect(sumStageUsage(a, a)).not.toHaveProperty("uncounted");
  });

  it("parseStoredUsage carries it", () => {
    const parsed = parseStoredUsage(
      JSON.stringify({ calls: 1, elapsed_ms: 1, stages: { extract: { provider: "cli", calls: 1, elapsed_ms: 1, uncounted: 1 } } }),
    );
    expect(parsed!.stages.extract.uncounted).toBe(1);
  });
});
