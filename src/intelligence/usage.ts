/**
 * One definition of billed intelligence spend.
 *
 * Tokens are provider-reported (input + output + cache fields). Envelope USD
 * is discarded. Missing token keys stay absent — never stored as zero, which
 * would look like a free successful extract.
 *
 * Shared by the CLI subprocess parser, the sampling path, persistence, and
 * `get_stats` / `facthouse stats` so those surfaces cannot disagree.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { IntelligenceStageName } from "../types/config.js";

export const INTELLIGENCE_STATS_LAST_N = 10;

export type IntelligenceRunKind = "consolidate" | "capture";

export interface StageUsage {
  provider: string;
  model?: string;
  /**
   * `--effort` every call of this stage requested (CLI provider). It is the
   * level asked for, not a measurement: a model may round it to a level it
   * offers or ignore it. Absent when the flag was not passed, or when calls
   * asked for different levels.
   */
  effort?: string;
  calls: number;
  input_tokens?: number;
  output_tokens?: number;
  elapsed_ms: number;
  /**
   * CLI calls of this stage that started a session but reported no token
   * count (no result line, an unparsable one, or one without `usage`). Written
   * only by `UsageAccumulator.record`, only on `cli` stages, only when at
   * least 1. Its presence tells a new row from one an older engine wrote: the
   * token budget judges a stage without the key by the legacy rule.
   */
  uncounted?: number;
}

export interface IntelligenceUsage {
  calls: number;
  input_tokens?: number;
  output_tokens?: number;
  elapsed_ms: number;
  stages: Record<string, StageUsage>;
}

export interface IntelligenceSpendRollup {
  calls: number;
  input_tokens?: number;
  output_tokens?: number;
  elapsed_ms: number;
  by_stage: Record<string, Omit<StageUsage, "provider" | "model">>;
  by_provider: Record<string, Omit<StageUsage, "provider" | "model">>;
}

export interface IntelligenceRunSummary {
  id: string;
  kind: IntelligenceRunKind;
  created_at: string;
  consolidation_id: string | null;
  calls: number;
  input_tokens?: number;
  output_tokens?: number;
  elapsed_ms: number;
  stages: Record<string, StageUsage>;
  trigger?: string | null;
  source_tool?: string | null;
  project?: string | null;
}

export interface IntelligenceSpendStats {
  last_24h: IntelligenceSpendRollup;
  all_time: IntelligenceSpendRollup;
  recent: IntelligenceRunSummary[];
}

export interface StoredIntelligenceRun {
  id: string;
  kind: IntelligenceRunKind;
  consolidation_id: string | null;
  created_at: string;
  usage: IntelligenceUsage;
  trigger?: string | null;
  source_tool?: string | null;
  project?: string | null;
}

const STAGE_ALIASES: Record<string, string> = {
  "stage-1-extract": "extract",
  "stage-2-reconcile": "reconcile",
  "stage-3-supersede": "supersede",
  "stage-4-summarise": "summarise",
  "stage-classify": "classify",
  "stage-entities": "entities",
};

/**
 * Between a stage and its provider in a usage key, when two providers ran the
 * same stage in one run (`extract@cli` beside `extract` on HTTP). The token
 * cap reads every entry by its own `provider`; displays fold the key back.
 */
export const STAGE_PROVIDER_SEPARATOR = "@";

/** `extract@cli` → `extract`; a plain key is unchanged. */
export function usageStageName(key: string): string {
  const at = key.indexOf(STAGE_PROVIDER_SEPARATOR);
  return at < 0 ? key : key.slice(0, at);
}

/** Two entries of one stage summed; the first entry's provider is kept. */
export function sumStageUsage(a: StageUsage, b: StageUsage): StageUsage {
  const next: StageUsage = {
    provider: a.provider,
    calls: a.calls + b.calls,
    elapsed_ms: a.elapsed_ms + b.elapsed_ms,
  };
  if (a.model && a.model === b.model) next.model = a.model;
  if (a.effort && a.effort === b.effort) next.effort = a.effort;
  const input = addOptional(a.input_tokens, b.input_tokens);
  const output = addOptional(a.output_tokens, b.output_tokens);
  if (input != null) next.input_tokens = input;
  if (output != null) next.output_tokens = output;
  const uncounted = (a.uncounted ?? 0) + (b.uncounted ?? 0);
  if (uncounted >= 1) next.uncounted = uncounted;
  return next;
}

/**
 * A run's stages keyed by stage name only (`extract@cli` added into
 * `extract`), for views that show one row per stage. Never for the token
 * cap, which must see each provider.
 */
export function foldStageUsage(
  stages: Record<string, StageUsage>,
): Record<string, StageUsage> {
  const out: Record<string, StageUsage> = {};
  for (const [key, stage] of Object.entries(stages)) {
    const name = usageStageName(key);
    out[name] = out[name] ? sumStageUsage(out[name]!, stage) : { ...stage };
  }
  return out;
}

export function canonicalStage(stageName: string): string {
  if (STAGE_ALIASES[stageName]) return STAGE_ALIASES[stageName];
  return stageName.replace(/^stage-\d+-/, "").replace(/^stage-/, "");
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Sum optional counts. Both absent → absent (not zero). */
export function addOptional(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  if (a == null && b == null) return undefined;
  return (a ?? 0) + (b ?? 0);
}

/**
 * Map a CLI result envelope's `usage` object (`stream-json` type:result, or a json envelope).
 * Cache-creation and cache-read tokens are billed/quota'd, so they fold into
 * input. `total_cost_usd` is ignored.
 */
export function parseEnvelopeUsage(
  envelope: Record<string, unknown> | null | undefined,
): { input_tokens?: number; output_tokens?: number } {
  if (!envelope || typeof envelope.usage !== "object" || envelope.usage == null) {
    return {};
  }
  const usage = envelope.usage as Record<string, unknown>;
  const input = addOptional(
    asFiniteNumber(usage.input_tokens),
    addOptional(
      asFiniteNumber(usage.cache_creation_input_tokens),
      asFiniteNumber(usage.cache_read_input_tokens),
    ),
  );
  const output = asFiniteNumber(usage.output_tokens);
  return {
    ...(input != null ? { input_tokens: input } : {}),
    ...(output != null ? { output_tokens: output } : {}),
  };
}

export class UsageAccumulator {
  private readonly stages = new Map<string, StageUsage>();

  constructor(private readonly defaults: { provider: string; model?: string }) {}

  record(
    stageName: string,
    call: {
      provider?: string;
      model?: string;
      effort?: string;
      input_tokens?: number;
      output_tokens?: number;
      elapsed_ms: number;
      /** The call started a session but reported no token count (CLI only). */
      uncounted?: boolean;
    },
  ): void {
    const stage = canonicalStage(stageName);
    const provider = call.provider ?? this.defaults.provider;
    const model = call.model ?? this.defaults.model;
    const prev = this.stages.get(stage);
    const next: StageUsage = {
      provider,
      calls: (prev?.calls ?? 0) + 1,
      elapsed_ms: (prev?.elapsed_ms ?? 0) + Math.max(0, call.elapsed_ms),
    };
    // Same model on every call, or none recorded: a part never names a model
    // some of its calls did not use (what summing two per-model parts gives).
    const agreedModel = prev ? (prev.model === model ? model : undefined) : model;
    if (agreedModel) next.model = agreedModel;
    // Same requested effort on every call, or none recorded: a stage line must
    // not name a level some of its calls did not ask for.
    const effort = prev ? (prev.effort === call.effort ? prev.effort : undefined) : call.effort;
    if (effort) next.effort = effort;
    const input = addOptional(prev?.input_tokens, call.input_tokens);
    const output = addOptional(prev?.output_tokens, call.output_tokens);
    if (input != null) next.input_tokens = input;
    if (output != null) next.output_tokens = output;
    // Only a CLI stage carries the key, and only from 1: a stage without it is
    // judged by the legacy rule (sampling, which never reports tokens, stays
    // fail-closed that way).
    const uncounted = (prev?.uncounted ?? 0) + (call.uncounted ? 1 : 0);
    if (provider === "cli" && uncounted >= 1) next.uncounted = uncounted;
    this.stages.set(stage, next);
  }

  snapshot(): IntelligenceUsage {
    const stages: Record<string, StageUsage> = {};
    let calls = 0;
    let elapsed = 0;
    let input: number | undefined;
    let output: number | undefined;
    for (const [name, stage] of this.stages) {
      stages[name] = { ...stage };
      calls += stage.calls;
      elapsed += stage.elapsed_ms;
      input = addOptional(input, stage.input_tokens);
      output = addOptional(output, stage.output_tokens);
    }
    const usage: IntelligenceUsage = { calls, elapsed_ms: elapsed, stages };
    if (input != null) usage.input_tokens = input;
    if (output != null) usage.output_tokens = output;
    return usage;
  }

  /** Drain recorded usage. Null when nothing was billed (no fake zeros). */
  take(): IntelligenceUsage | null {
    const snap = this.snapshot();
    this.stages.clear();
    return snap.calls >= 1 ? snap : null;
  }

  /** Usage so far. Does not drain — a mid-run budget check must leave the row intact. */
  peek(): IntelligenceUsage | null {
    const snap = this.snapshot();
    return snap.calls >= 1 ? snap : null;
  }
}

export function emptySpendRollup(): IntelligenceSpendRollup {
  return {
    calls: 0,
    elapsed_ms: 0,
    by_stage: {},
    by_provider: {},
  };
}

export function emptySpendStats(): IntelligenceSpendStats {
  return {
    last_24h: emptySpendRollup(),
    all_time: emptySpendRollup(),
    recent: [],
  };
}

function createdAtMs(value: string): number {
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

function addToBucket(
  buckets: Record<string, Omit<StageUsage, "provider" | "model">>,
  key: string,
  stage: Pick<StageUsage, "calls" | "input_tokens" | "output_tokens" | "elapsed_ms">,
): void {
  const prev = buckets[key];
  const next: Omit<StageUsage, "provider" | "model"> = {
    calls: (prev?.calls ?? 0) + stage.calls,
    elapsed_ms: (prev?.elapsed_ms ?? 0) + stage.elapsed_ms,
  };
  const input = addOptional(prev?.input_tokens, stage.input_tokens);
  const output = addOptional(prev?.output_tokens, stage.output_tokens);
  if (input != null) next.input_tokens = input;
  if (output != null) next.output_tokens = output;
  buckets[key] = next;
}

function rollupOf(runs: StoredIntelligenceRun[]): IntelligenceSpendRollup {
  const out = emptySpendRollup();
  for (const run of runs) {
    out.calls += run.usage.calls;
    out.elapsed_ms += run.usage.elapsed_ms;
    out.input_tokens = addOptional(out.input_tokens, run.usage.input_tokens);
    out.output_tokens = addOptional(out.output_tokens, run.usage.output_tokens);
    for (const [name, stage] of Object.entries(run.usage.stages)) {
      addToBucket(out.by_stage, usageStageName(name), stage);
      addToBucket(out.by_provider, stage.provider, stage);
    }
  }
  return out;
}

function asSummary(run: StoredIntelligenceRun): IntelligenceRunSummary {
  const summary: IntelligenceRunSummary = {
    id: run.id,
    kind: run.kind,
    created_at: run.created_at,
    consolidation_id: run.consolidation_id,
    calls: run.usage.calls,
    elapsed_ms: run.usage.elapsed_ms,
    stages: run.usage.stages,
    trigger: run.trigger ?? null,
    source_tool: run.source_tool ?? null,
    project: run.project ?? null,
  };
  if (run.usage.input_tokens != null) summary.input_tokens = run.usage.input_tokens;
  if (run.usage.output_tokens != null) summary.output_tokens = run.usage.output_tokens;
  return summary;
}

/** Roll stored runs into the stats shape. `nowMs` is injectable for tests. */
export function rollupRuns(
  runs: StoredIntelligenceRun[],
  nowMs: number = Date.now(),
  lastN: number = INTELLIGENCE_STATS_LAST_N,
): IntelligenceSpendStats {
  const cutoff = nowMs - 24 * 60 * 60 * 1000;
  const newestFirst = [...runs].sort((a, b) => {
    const byTime = createdAtMs(b.created_at) - createdAtMs(a.created_at);
    return byTime !== 0 ? byTime : b.id.localeCompare(a.id);
  });
  const last24h = newestFirst.filter((r) => createdAtMs(r.created_at) >= cutoff);
  return {
    last_24h: rollupOf(last24h),
    all_time: rollupOf(newestFirst),
    recent: newestFirst.slice(0, lastN).map(asSummary),
  };
}

export function parseStoredUsage(raw: string): IntelligenceUsage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.calls !== "number" || typeof obj.elapsed_ms !== "number") return null;
  if (!obj.stages || typeof obj.stages !== "object") return null;
  const stages: Record<string, StageUsage> = {};
  for (const [name, value] of Object.entries(obj.stages as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const s = value as Record<string, unknown>;
    if (typeof s.provider !== "string" || typeof s.calls !== "number") continue;
    const stage: StageUsage = {
      provider: s.provider,
      calls: s.calls,
      elapsed_ms: typeof s.elapsed_ms === "number" ? s.elapsed_ms : 0,
    };
    if (typeof s.model === "string") stage.model = s.model;
    if (typeof s.effort === "string") stage.effort = s.effort;
    if (typeof s.input_tokens === "number") stage.input_tokens = s.input_tokens;
    if (typeof s.output_tokens === "number") stage.output_tokens = s.output_tokens;
    if (typeof s.uncounted === "number" && s.uncounted >= 1) stage.uncounted = s.uncounted;
    stages[name] = stage;
  }
  const usage: IntelligenceUsage = {
    calls: obj.calls,
    elapsed_ms: obj.elapsed_ms,
    stages,
  };
  if (typeof obj.input_tokens === "number") usage.input_tokens = obj.input_tokens;
  if (typeof obj.output_tokens === "number") usage.output_tokens = obj.output_tokens;
  return usage;
}

/** The configured stage a usage key belongs to (classify and entities follow extract). */
function configStageOfUsageKey(key: string): IntelligenceStageName {
  if (key === "summarise" || key === "reconcile" || key === "supersede") return key;
  return "extract";
}


/**
 * One run's usage across the router's providers. A stage two providers ran
 * (HTTP extract, then the CLI after a provider stop) keeps both: the stage's
 * configured provider under the plain key, any other as `<stage>@<provider>`.
 * The token cap reads every entry by its provider, so no billed call is lost.
 */
export function mergeUsage(
  parts: Array<IntelligenceUsage | null | undefined>,
  configuredProvider: (stage: IntelligenceStageName) => string = () => "",
): IntelligenceUsage | null {
  const present = parts.filter((p): p is IntelligenceUsage => Boolean(p));
  if (present.length === 0) return null;
  const stages: IntelligenceUsage["stages"] = {};
  let calls = 0;
  let elapsed = 0;
  let input: number | undefined;
  let output: number | undefined;
  for (const part of present) {
    calls += part.calls;
    elapsed += part.elapsed_ms;
    input = addOptional(input, part.input_tokens);
    output = addOptional(output, part.output_tokens);
    for (const [key, stage] of Object.entries(part.stages)) {
      const plain = usageStageName(key);
      const own = stage.provider === configuredProvider(configStageOfUsageKey(plain));
      const existing = stages[plain];
      let target: string;
      if (!existing || existing.provider === stage.provider) {
        target = plain;
      } else if (own) {
        // The configured provider takes the plain key; the other moves aside.
        const moved = `${plain}${STAGE_PROVIDER_SEPARATOR}${existing.provider}`;
        stages[moved] = stages[moved] ? sumStageUsage(stages[moved]!, existing) : existing;
        delete stages[plain];
        target = plain;
      } else {
        target = `${plain}${STAGE_PROVIDER_SEPARATOR}${stage.provider}`;
      }
      stages[target] = stages[target] ? sumStageUsage(stages[target]!, stage) : { ...stage };
    }
  }
  return {
    calls,
    elapsed_ms: elapsed,
    stages,
    ...(input != null ? { input_tokens: input } : {}),
    ...(output != null ? { output_tokens: output } : {}),
  };
}

// ---------------------------------------------------------------------------
// The run's meter: who owns a billed call
// ---------------------------------------------------------------------------

/**
 * A billed model call was about to be made with no run to own its spend.
 * A bug, never a degraded answer: every catch between a billed call and the
 * caller of consolidate rethrows it, and nothing was spent.
 */
export class RunMeterMissingError extends Error {
  constructor() {
    super("a billed model call was about to be made outside any consolidate run");
    this.name = "RunMeterMissingError";
  }
}

type MeterCall = Parameters<UsageAccumulator["record"]>[1] & { provider: string };

/**
 * Facts whose domain (classify) or entities came from the built-in rules
 * because the model gave no answer for them. `timedOut`: at least one of
 * those was an HTTP call that ran out of time (a longer timeout could help).
 */
export interface RulesFallback {
  classify: number;
  entities: number;
  timedOut: boolean;
}

/**
 * Why a local host was stopped for the rest of a run: it ran out of time, or
 * a network error and a failed check of its model list.
 */
export type HostStopKind = "timeout" | "unreachable";

/**
 * One run's spend. Each consolidate run owns one, in its async context, and
 * every provider call made for the run records here — never on the provider
 * object, which the server shares between runs. Parts are kept per (stage,
 * provider), so two providers on one stage (HTTP extract, then the CLI
 * fallback) stay apart for the token cap.
 */
export class RunMeter {
  private readonly parts = new Map<string, UsageAccumulator>();
  /** When the latest call was recorded: the time the run's spend row carries. */
  latestCallAt: Date | null = null;
  /** Calls recorded so far (a write of the row knows whether anything is new). */
  recordCount = 0;
  /** Called after every record (the run writes its spend row). */
  onRecord?: () => void;
  private readonly fallback: RulesFallback = { classify: 0, entities: 0, timedOut: false };
  private readonly stoppedHosts = new Map<string, HostStopKind>();

  constructor(
    private readonly configuredProvider: (stage: IntelligenceStageName) => string = () => "",
  ) {}

  record(stageName: string, call: MeterCall): void {
    const stage = canonicalStage(stageName);
    const key = `${stage}${STAGE_PROVIDER_SEPARATOR}${call.provider}`;
    let part = this.parts.get(key);
    if (!part) {
      part = new UsageAccumulator({ provider: call.provider });
      this.parts.set(key, part);
    }
    part.record(stage, call);
    this.recordCount += 1;
    this.latestCallAt = new Date();
    this.onRecord?.();
  }

  /** The run's usage so far; null before its first call. Never drains. */
  peek(): IntelligenceUsage | null {
    const usage = mergeUsage(
      [...this.parts.values()].map((part) => part.peek()),
      this.configuredProvider,
    );
    return usage && usage.calls >= 1 ? usage : null;
  }

  /** Count facts the built-in rules classified or gave no entities, this run. */
  noteRulesFallback(stage: "classify" | "entities", facts: number, timedOut: boolean): void {
    if (!(facts > 0)) return;
    this.fallback[stage] += facts;
    if (timedOut) this.fallback.timedOut = true;
  }

  /** What the rules handled so far this run; null when nothing. */
  rulesFallback(): RulesFallback | null {
    const f = this.fallback;
    return f.classify > 0 || f.entities > 0 ? { ...f } : null;
  }

  /**
   * Stop a local host (its normalised base URL) for the rest of this run.
   * The first stop wins; later calls are ignored.
   */
  stopHost(baseUrl: string, kind: HostStopKind): void {
    if (!this.stoppedHosts.has(baseUrl)) this.stoppedHosts.set(baseUrl, kind);
  }

  /** Why this run stopped the host, if it did. */
  hostStopped(baseUrl: string): HostStopKind | undefined {
    return this.stoppedHosts.get(baseUrl);
  }
}

/**
 * Count, on the current run if there is one, facts the built-in rules
 * handled because the model gave no answer. Never throws; ignores 0.
 */
export function noteRulesFallback(stage: "classify" | "entities", facts: number, timedOut: boolean): void {
  try {
    currentRunMeter()?.noteRulesFallback(stage, facts, timedOut);
  } catch {
    // Counting is a report; it must never cost the run.
  }
}

const runMeterContext = new AsyncLocalStorage<RunMeter>();

/** Run `fn` as the owner of every call it makes (consolidate, and tests). */
export function withRunMeter<T>(meter: RunMeter, fn: () => T): T {
  return runMeterContext.run(meter, fn);
}

/** The current run's meter, if any. Unbilled providers record only when present. */
export function currentRunMeter(): RunMeter | undefined {
  return runMeterContext.getStore();
}

/** Billed providers call this before spending: no run, no call. */
export function requireRunMeter(): RunMeter {
  const meter = runMeterContext.getStore();
  if (!meter) throw new RunMeterMissingError();
  return meter;
}
