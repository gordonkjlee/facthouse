/**
 * Per-stage intelligence routing when HTTP is configured.
 *
 * Engine default (no stages map): extract + summarise on HTTP, reconcile +
 * supersede on cli. Classify/entities follow extract.
 */

import { displayUrl } from "../redact-url.js";
import { LOG_PREFIX } from "../identity.js";
import {
  CLI_DEFAULT_MODEL,
  HTTP_DEFAULT_TIMEOUT_MS,
  isStageOnFail,
  type IntelligenceConfig,
  type IntelligenceProviderType,
  type IntelligenceStageName,
  type StageOnFail,
} from "../types/config.js";
import type { IntelligenceProvider } from "./types.js";
import { createCliProvider } from "./cli.js";
import { createHeuristicProvider } from "./heuristic.js";
import {
  createHttpProvider,
  httpBaseUrlOf,
  httpIsOptedIn,
  httpModelOf,
  resolveHttpChatTarget,
  type HttpFetcher,
} from "./http.js";
import { resolveProviderType } from "./provider-type.js";
import { currentRunMeter, noteRulesFallback, type RunMeter } from "./usage.js";
import type { DomainDef } from "../types/config.js";

export const DEFAULT_HTTP_STAGES: Record<IntelligenceStageName, "http" | "cli"> = {
  extract: "http",
  summarise: "http",
  reconcile: "cli",
  supersede: "cli",
};

/** I→K stages that share the integrate lock. Classify/entities follow extract. */
export const INTEGRATE_STAGE_NAMES = [
  "reconcile",
  "supersede",
  "summarise",
] as const satisfies readonly IntelligenceStageName[];

/**
 * Every stage integrate calls a provider for: reconcile, supersede, summarise,
 * plus the extract stage's route (integrate asks it to classify facts and
 * name their entities). The token-budget gate reads this so integrate cannot
 * spend on a provider it refused.
 */
export function integrateProviderStages(
  config: IntelligenceConfig,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ stage: IntelligenceStageName; provider: IntelligenceProviderType }> {
  const stages: IntelligenceStageName[] = [...INTEGRATE_STAGE_NAMES, "extract"];
  return stages.map((stage) => ({ stage, provider: resolveStageProviderType(config, stage, env) }));
}

export function httpIsConfigured(config: IntelligenceConfig): boolean {
  return httpModelOf(config.http) != null;
}

/**
 * Whether this config builds the per-stage router. Kill-switch heuristic /
 * sampling / api never mix with HTTP — that would bill the wrong pot.
 */
function cliIntegrateModelDiffers(config: IntelligenceConfig): boolean {
  const integrate = config.cli?.integrate_model?.trim();
  if (!integrate) return false;
  const extract = (config.cli?.model ?? CLI_DEFAULT_MODEL).trim();
  return integrate !== extract;
}

export function usesStageRouter(
  config: IntelligenceConfig,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const type = resolveProviderType(config.provider, env);
  if (type === "heuristic" || type === "sampling" || type === "api") return false;
  return httpIsOptedIn(config) || type === "http" || cliIntegrateModelDiffers(config);
}

export function resolveStageProviderType(
  config: IntelligenceConfig,
  stage: IntelligenceStageName,
  env: NodeJS.ProcessEnv = process.env,
): IntelligenceProviderType {
  if (!usesStageRouter(config, env)) {
    return resolveProviderType(config.provider, env);
  }
  const listed = config.stages?.[stage]?.provider;
  if (listed) return listed;
  const anyStages = Boolean(
    config.stages && Object.keys(config.stages).length > 0,
  );
  if (httpIsOptedIn(config) && !anyStages) {
    return DEFAULT_HTTP_STAGES[stage];
  }
  return resolveProviderType(config.provider, env);
}

/**
 * The CLI model the stage router asks for at this stage: a listed stage model,
 * else the integrate model for I→K stages, else the extract model. Undefined
 * means the provider's own default. The router and the progress header both
 * read this, so the header cannot name a model that does not run.
 */
export function cliModelForStage(
  config: IntelligenceConfig,
  stage: IntelligenceStageName,
): string | undefined {
  const listed = config.stages?.[stage]?.model?.trim();
  if (listed) return listed;
  const integrate =
    stage === "summarise" || stage === "reconcile" || stage === "supersede";
  return (
    (integrate ? config.cli?.integrate_model?.trim() : undefined) ||
    config.cli?.model
  );
}

/**
 * `provider/model` for a stage, as stats prints it (`cli/haiku`). The model is
 * left off when it is not known before the run (an HTTP server that names its
 * first model at run time) or does not apply (heuristic).
 */
export function stageModelLabel(
  config: IntelligenceConfig,
  stage: IntelligenceStageName,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const type = resolveStageProviderType(config, stage, env);
  if (type === "cli") {
    const model = usesStageRouter(config, env)
      ? cliModelForStage(config, stage)
      : config.cli?.model;
    return `cli/${(model ?? CLI_DEFAULT_MODEL).trim() || CLI_DEFAULT_MODEL}`;
  }
  if (type === "http") {
    const model = config.stages?.[stage]?.model?.trim() || httpModelOf(config.http);
    return model ? `http/${model}` : "http";
  }
  return type;
}

/**
 * The model label of extract's CLI fallback (what reads the rest of a run
 * after an HTTP provider stop): `cli/<intelligence.cli.model>`, as
 * {@link stageModelLabel} writes a CLI stage.
 */
export function extractFallbackLabel(config: IntelligenceConfig): string {
  return `cli/${(config.cli?.model ?? CLI_DEFAULT_MODEL).trim() || CLI_DEFAULT_MODEL}`;
}

/**
 * Engine defaults: HTTP extract/summarise retry CLI; contradiction does not
 * switch provider (`none`). Listed `stages.<name>.on_fail` always wins.
 */
export function resolveStageOnFail(
  config: IntelligenceConfig,
  stage: IntelligenceStageName,
  env: NodeJS.ProcessEnv = process.env,
): StageOnFail {
  const listed = config.stages?.[stage]?.on_fail;
  if (isStageOnFail(listed)) return listed;
  const primary = resolveStageProviderType(config, stage, env);
  if (primary === "http" && (stage === "extract" || stage === "summarise")) {
    return "cli";
  }
  return "none";
}

function stageForMethod(
  method: keyof IntelligenceProvider,
): IntelligenceStageName {
  switch (method) {
    case "extractFactsFromEvents":
    case "classifyFacts":
    case "extractEntities":
      return "extract";
    case "summarise":
      return "summarise";
    case "reconcile":
      return "reconcile";
    case "detectSupersession":
      return "supersede";
    default:
      return "extract";
  }
}

/** One run's usage across providers: one definition, in usage.ts. */
export { mergeUsage } from "./usage.js";

export interface StageRouterContext {
  heuristic?: IntelligenceProvider;
  vocabulary?: DomainDef[];
  env?: NodeJS.ProcessEnv;
  fetch?: HttpFetcher;
  /** Injected CLI provider (tests). Production constructs one per model. */
  cli?: IntelligenceProvider;
  abort?: AbortSignal;
  /** Pause before an HTTP retry (tests inject a no-op). */
  sleep?: (ms: number) => Promise<void>;
}

export function createStageRouter(
  config: IntelligenceConfig,
  ctx: StageRouterContext = {},
): IntelligenceProvider {
  const vocabulary = ctx.vocabulary ?? [];
  const heuristic = ctx.heuristic ?? createHeuristicProvider(vocabulary);
  const env = ctx.env ?? process.env;
  let resolvedModel = httpModelOf(config.http);
  let baseUrl = httpBaseUrlOf(config.http);
  // The latest model discovery. Concurrent callers share one in flight, so a
  // second caller waits for the answer rather than reading "already tried" as
  // "no model". A model found is kept for the router's life; "none found" only
  // for the run that asked (the server keeps one router across runs, and its
  // host may start after the server did).
  let discovery: { promise: Promise<string | null>; run: RunMeter | undefined; settled: boolean } | null =
    null;
  const timeoutMs = config.http?.timeout_ms ?? HTTP_DEFAULT_TIMEOUT_MS;
  const fetchImpl = ctx.fetch;

  function ensureHttpModel(): Promise<string | null> {
    if (resolvedModel) return Promise.resolve(resolvedModel);
    const run = currentRunMeter();
    if (discovery && (!discovery.settled || (run !== undefined && discovery.run === run))) {
      return discovery.promise;
    }
    const attempt: { promise: Promise<string | null>; run: RunMeter | undefined; settled: boolean } = {
      promise: Promise.resolve(null),
      run,
      settled: false,
    };
    attempt.promise = (async () => {
      const found = await resolveHttpChatTarget({
        preferredBaseUrl: baseUrl,
        fetchImpl,
      });
      if (found.hint) {
        console.error(`${LOG_PREFIX} ${found.hint}`);
      }
      if (!found.ok || !found.model) return null;
      baseUrl = found.baseUrl;
      resolvedModel = found.model;
      return resolvedModel;
    })().finally(() => {
      attempt.settled = true;
    });
    discovery = attempt;
    return attempt.promise;
  }

  /**
   * Classify and entities follow the extract stage. On HTTP they find the
   * model the way extract and summarise do (a configured model, else
   * discovery); null means no model, so the rules answer.
   */
  async function httpFactTarget(): Promise<IntelligenceProvider | null> {
    const model = config.stages?.extract?.model?.trim() || (await ensureHttpModel());
    return model ? httpFor(model) : null;
  }
  const httpByModel = new Map<string, IntelligenceProvider>();
  const cliByModel = new Map<string, IntelligenceProvider>();

  function httpFor(model: string): IntelligenceProvider {
    const existing = httpByModel.get(model);
    if (existing) return existing;
    const created = createHttpProvider(
      { baseUrl, model, timeoutMs, fetch: ctx.fetch, abort: ctx.abort, sleep: ctx.sleep },
      heuristic,
      vocabulary,
    );
    httpByModel.set(model, created);
    return created;
  }

  function cliFor(model: string | undefined): IntelligenceProvider {
    if (ctx.cli) return ctx.cli;
    const key = (model ?? config.cli?.model ?? "").trim();
    const existing = cliByModel.get(key);
    if (existing) return existing;
    const created = createCliProvider(
      {
        command: config.cli?.command,
        model: key || undefined,
        timeoutMs: config.cli?.timeout_ms,
        debug: config.cli?.debug,
        abort: ctx.abort,
      },
      heuristic,
      vocabulary,
    );
    cliByModel.set(key, created);
    return created;
  }

  const pick = (method: keyof IntelligenceProvider): IntelligenceProvider => {
    const stage = stageForMethod(method);
    const type = resolveStageProviderType(config, stage, env);
    const modelOverride = config.stages?.[stage]?.model?.trim();
    if (type === "http") {
      const model = modelOverride || resolvedModel;
      if (!model) return heuristic;
      return httpFor(model);
    }
    if (type === "cli") {
      return cliFor(cliModelForStage(config, stage));
    }
    return heuristic;
  };

  const self: IntelligenceProvider = {
    // The extract stage's provider decides. Only the CLI runs conversations
    // side by side. HTTP stays at 1 (a local server queues requests while
    // their timeout clocks run), and so does CLI extract whose failures retry
    // on HTTP: every failed call would land on that server at once.
    get extractConcurrency(): number {
      if (resolveStageProviderType(config, "extract", env) !== "cli") return 1;
      if (resolveStageOnFail(config, "extract", env) === "http") return 1;
      return cliFor(config.cli?.model).extractConcurrency ?? 1;
    },
    async extractFactsFromEvents(...args) {
      const type = resolveStageProviderType(config, "extract", env);
      const extras = args[4];
      if (type === "http") {
        // HTTP-primary extract never retries a chunk elsewhere here: a chunk
        // sized for the HTTP host must not reach the CLI, and a size failure
        // is consolidate's to repair. After a provider stop, consolidate
        // routes the rest of the run to the fallback.
        if (extras?.route === "fallback") {
          return cliFor(config.cli?.model).extractFactsFromEvents(...args);
        }
        const model =
          config.stages?.extract?.model?.trim() || (await ensureHttpModel());
        if (!model) {
          return {
            facts: [],
            degraded: true,
            degradedKind: "unreachable",
            providerStop: true,
            degradedDetail: `No chat model to use at ${displayUrl(baseUrl)}. Set intelligence.http.model.`,
          };
        }
        return httpFor(model).extractFactsFromEvents(...args);
      }
      const out = await pick("extractFactsFromEvents").extractFactsFromEvents(
        ...args,
      );
      if (out.aborted) return out;
      if (!out.degraded) return out;
      const fail = resolveStageOnFail(config, "extract", env);
      // CLI-primary extract whose on_fail is HTTP keeps its per-chunk retry.
      if (fail !== "http") return out;
      const model = await ensureHttpModel();
      if (!model) return out;
      console.error(`${LOG_PREFIX} extract failed — retrying on HTTP`);
      return httpFor(model).extractFactsFromEvents(...args);
    },
    async classifyFacts(facts, sessionContext) {
      if (resolveStageProviderType(config, "extract", env) !== "http") {
        return pick("classifyFacts").classifyFacts(facts, sessionContext);
      }
      if (facts.length === 0) return [];
      const target = await httpFactTarget();
      if (target) return target.classifyFacts(facts, sessionContext);
      noteRulesFallback("classify", facts.length, false);
      return heuristic.classifyFacts(facts, sessionContext);
    },
    async extractEntities(facts) {
      if (resolveStageProviderType(config, "extract", env) !== "http") {
        return pick("extractEntities").extractEntities(facts);
      }
      if (facts.length === 0) return new Map();
      const target = await httpFactTarget();
      if (target) return target.extractEntities(facts);
      noteRulesFallback("entities", facts.length, false);
      return heuristic.extractEntities(facts);
    },
    reconcile: (...args) => pick("reconcile").reconcile(...args),
    detectSupersession: (...args) =>
      pick("detectSupersession").detectSupersession(...args),
    // Batching follows whichever provider the supersede stage resolves to.
    // One without it reports 1, and integrate calls it once per fact.
    supersessionBatchLimit() {
      const target = pick("detectSupersession");
      return target.detectSupersessionBatch
        ? (target.supersessionBatchLimit?.() ?? 1)
        : 1;
    },
    async detectSupersessionBatch(items) {
      const target = pick("detectSupersession");
      if (target.detectSupersessionBatch) {
        return target.detectSupersessionBatch(items);
      }
      const results = [];
      for (const item of items) {
        results.push(
          await target.detectSupersession(item.newFact, item.existingFacts, item.context),
        );
      }
      return results;
    },
    async summarise(...args) {
      const type = resolveStageProviderType(config, "summarise", env);
      if (type !== "http") return pick("summarise").summarise(...args);
      const model =
        config.stages?.summarise?.model?.trim() || (await ensureHttpModel());
      if (!model) return heuristic.summarise(...args);
      return httpFor(model).summarise(...args);
    },
  };
  return self;
}
