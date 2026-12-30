/**
 * Server configuration types — how Facthouse is initialised and configured.
 */

/** Default importance when not specified by the calling LLM or user config. */
export const DEFAULT_IMPORTANCE = 0.5;

/** Default confidence when not specified by the calling LLM. */
export const DEFAULT_CONFIDENCE = 0.7;

/** A domain definition — seed domains ship in config, new ones created at runtime. */
export interface DomainDef {
  name: string;
  subdomains: string[];
  /**
   * What belongs here, in one short clause. Shown to a classifier so it can
   * route accurately without guessing what a name means.
   */
  description?: string;
  /**
   * Keyword patterns for the fallback classifier, as regex source strings
   * (matched case-insensitively). Only used when no LLM is available.
   *
   * Config rather than code because a vocabulary is not universal. A personal
   * store routes on "allergic" and "partner"; a corporate one routes on
   * "incident" and "SLA"; a research one on "dataset" and "hypothesis". The
   * engine cannot know which, so it ships none and reads what it is given.
   *
   * Omit for a domain only an LLM should route to.
   */
  patterns?: string[];
  /**
   * Default importance for facts in this domain (0–1), when the assistant gives
   * no explicit value and no provider signals one.
   *
   * Also not universal: a missed allergy is the costliest error in a personal
   * store; a missed SLA breach is the costliest in a corporate one. Whoever owns
   * the vocabulary owns its calibration.
   */
  importance?: number;
}

/** Temporal mode configuration. */
export type TemporalMode = "simple" | "bitemporal";

export interface TemporalConfig {
  mode: TemporalMode;
  /** ISO timestamp recorded automatically when switching from simple to bitemporal.
   *  System-time queries before this date return incomplete results. */
  bitemporal_since: string | null;
}

/** Intelligence provider type. */
export type IntelligenceProviderType =
  | "heuristic"
  | "sampling"
  | "cli"
  | "api"
  | "http";

/**
 * Well-known OpenAI-compat roots. The path `/v1` is shared; the port is not.
 * Default is Ollama because that is what we verified. Other hosts set
 * `intelligence.http.base_url`.
 */
export const HTTP_WELL_KNOWN_BASE_URLS = [
  { host: "Ollama", base_url: "http://localhost:11434/v1" },
  { host: "LM Studio", base_url: "http://localhost:1234/v1" },
  { host: "vLLM", base_url: "http://localhost:8000/v1" },
  { host: "llama.cpp", base_url: "http://localhost:8080/v1" },
] as const;

/** OpenAI-compatible chat host. Ollama's default /v1 port. */
export const HTTP_DEFAULT_BASE_URL = HTTP_WELL_KNOWN_BASE_URLS[0].base_url;

/**
 * The smallest context window HTTP extract runs on (tokens). The prompt with
 * its default context is about 5k tokens before a single candidate line;
 * below 8k each call carries so little context that extract quality falls,
 * so a smaller window holds the lines and names this number.
 */
export const HTTP_EXTRACT_MIN_WINDOW = 8192;

/**
 * The local chat model init and settings recommend for HTTP extract: the one
 * measured with Facthouse's live extract eval. One definition — update it
 * (and its pull size) here when another model is measured.
 */
export const RECOMMENDED_LOCAL_MODEL = "qwen2.5:7b";
/** Download size of `RECOMMENDED_LOCAL_MODEL`, as `ollama pull` reports it. */
export const RECOMMENDED_LOCAL_MODEL_SIZE = "about 4.7 GB";
/**
 * The context length to name when a host serves less than
 * `HTTP_EXTRACT_MIN_WINDOW`: twice the minimum, so long lines and their
 * context still fit. Named to the user, never set by Facthouse.
 */
export const RECOMMENDED_LOCAL_WINDOW = 16384;

/**
 * Answer cap (tokens) for one HTTP extract call, whatever the window. Clean
 * answers measured 95–1,874 tokens (one local host, synthetic data); a model
 * that loops on its input writes until the cap, so the cap bounds the time a
 * loop can take (~30 s at 50 tokens/s) instead of a share of the window
 * (6,554 tokens at 32k).
 */
export const HTTP_ANSWER_CAP_TOKENS = 1500;

/**
 * HTTP request deadline (ms) when `intelligence.http.timeout_ms` is unset. Its
 * own number: the CLI's timeout is idle silence, while an HTTP host sends
 * nothing until its first token, so this covers model load, prompt reading
 * and an answer at the cap on a GPU host. CPU-only hosts may need more.
 */
export const HTTP_DEFAULT_TIMEOUT_MS = 120_000;

/** Tokens kept free for the answer in a window of `window` tokens. */
export function httpAnswerReserve(window: number): number {
  return Math.max(1024, Math.round(window * 0.2));
}

export type IntelligenceStageName =
  | "extract"
  | "summarise"
  | "reconcile"
  | "supersede";

/** What to do when a stage's primary provider cannot run. */
export const STAGE_ON_FAIL_VALUES = ["cli", "http", "none"] as const;
export type StageOnFail = (typeof STAGE_ON_FAIL_VALUES)[number];

export function isStageOnFail(value: unknown): value is StageOnFail {
  return (
    typeof value === "string" &&
    (STAGE_ON_FAIL_VALUES as readonly string[]).includes(value)
  );
}

export interface IntelligenceStageOverride {
  provider?: IntelligenceProviderType;
  model?: string;
  /** Omit to use the engine default for that stage's primary. */
  on_fail?: StageOnFail;
}

/** Options for the HTTP intelligence provider (OpenAI-compat chat). */
export interface HttpProviderConfig {
  /** Chat completions root, no trailing slash required. */
  base_url?: string;
  /**
   * Chat model id as the host lists it (GET /v1/models). Required to pin a
   * host that serves more than one chat model. A host with exactly one chat
   * model can be used for this run without pinning.
   */
  model?: string;
  /** Request wall-clock (ms). Default HTTP_DEFAULT_TIMEOUT_MS (an HTTP host is silent until its first token). */
  timeout_ms?: number;
}

/**
 * Optional ranking priors by channel or by display name. Absent means no
 * weight, not 0.5. Engine ships none. Search ranking only — not capture
 * confidence.
 */
export interface InterlocutorConfig {
  role_weights?: Partial<Record<"user" | "assistant" | "system" | "tool", number>>;
  speaker_weights?: Record<string, number>;
}

// capture.default_confidence removed: a fact's confidence is derived from its
// evidence (src/intelligence/credence.ts), and a value a caller gives can only
// lower it. An old config file that still has the key loads; nothing reads it.

/** Event extraction configuration (D→I during consolidation). */
export interface ExtractionConfig {
  /** Whether to scan raw events for facts during consolidation.
   *  Defaults to true — the in-process scheduler relies on this to integrate
   *  session_events into facts without requiring the AI client to call
   *  capture_fact. Set to false to make consolidation rely solely on explicit
   *  capture. */
  enabled: boolean;
  /** Which event types to process. */
  event_types: string[];
  /** Which roles to process. */
  roles: string[];
  /** Max events per LLM extraction call. Read by extractFactsFromEvents. */
  batch_size: number;
  /** Skip events shorter than this (chars). */
  min_content_length: number;
  /**
   * Truncate events longer than this for extraction (full content preserved).
   * Applied to every event in a stage-1 prompt, not only candidates.
   */
  max_content_length: number;
  /**
   * Reachable recent D kept per conversation: prune spares this many newest
   * already-read events, and forgetfulness reread may fetch from that pool.
   * Happy-path extract passes only a short evidence prefix of this pool, not
   * the whole window — situation and referents live on consolidations.now.
   * 0 disables the prefix and the reread pool.
   */
  working_memory_size: number;
  /**
   * What extract reads of tool lines: `all` (each line to max_content_length),
   * `excerpts` (tool lines cut per tool kind) or `conversation` (tool lines
   * not sent). Absent or unknown means the default (`DEFAULT_READ_SCOPE`); a
   * new store's config.json does not list it. Applies to lines not yet extracted.
   */
  read?: string;
}

/** Default `--model` for the CLI intelligence provider (extract). One definition. */
export const CLI_DEFAULT_MODEL = "haiku";
/** Default CLI model for the integrate step. One definition. Extract stays `CLI_DEFAULT_MODEL`. */
export const CLI_DEFAULT_INTEGRATE_MODEL = "sonnet";
/** Values `claude -p --effort` accepts. */
export const CLI_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type CliEffort = (typeof CLI_EFFORT_LEVELS)[number];
/**
 * `--effort` for extract (and classify / entities). Pinned so the user's own
 * interactive `effortLevel` (read through `--setting-sources user`) does not
 * decide how hard every background call thinks. Extract is high-volume,
 * schema-shaped transcription; integrate judges it afterwards. One definition.
 */
export const CLI_EXTRACT_EFFORT: CliEffort = "low";
/** `--effort` for the integrate step: reconcile, supersede, summarise. One definition. */
export const CLI_INTEGRATE_EFFORT: CliEffort = "medium";
/**
 * Canonical stage names that run at `CLI_INTEGRATE_EFFORT`. Must equal
 * `INTEGRATE_STAGE_NAMES` in `src/intelligence/stage-router.ts` (a test holds
 * them together; importing from there would be a cycle).
 */
export const CLI_INTEGRATE_EFFORT_STAGES = ["reconcile", "supersede", "summarise"] as const;

/** Effort for one canonical stage name (`canonicalStage` in usage.ts). */
export function cliEffortForStage(stage: string): CliEffort {
  return (CLI_INTEGRATE_EFFORT_STAGES as readonly string[]).includes(stage)
    ? CLI_INTEGRATE_EFFORT
    : CLI_EXTRACT_EFFORT;
}
/** Default idle silence on the CLI subprocess pipes (ms). One definition. Automatic runs. */
export const CLI_DEFAULT_TIMEOUT_MS = 45_000;
/**
 * Conversations whose extract calls the CLI provider runs at once. One
 * definition. Total tokens are the same at any value; only wall time changes.
 * HTTP, sampling and heuristic extract stay at 1, and a billed token budget on
 * extract forces 1 so the cap is never overshot by calls already in flight.
 */
export const CLI_EXTRACT_CONCURRENCY = 3;
/** Init historic extract/integrate idle overlay. Automatic session_start stays `CLI_DEFAULT_TIMEOUT_MS`. */
export const CLI_HISTORIC_TIMEOUT_MS = 180_000;
/** Same Ctrl+C can fire process SIGINT and readline SIGINT. Hard-exit only after this. */
export const ABORT_SECOND_KEYPRESS_MS = 500;

/** Options for the 'cli' provider (subprocess `claude -p`). All optional —
 *  sensible defaults are applied by createCliProvider. */
export interface CliProviderConfig {
  /** Command + args to invoke the CLI. Default: resolves `claude` via PATH. */
  command?: string[];
  /** Model alias passed via --model. Default: CLI_DEFAULT_MODEL. */
  model?: string;
  /**
   * CLI model for the integrate step. Omit to use `CLI_DEFAULT_INTEGRATE_MODEL`.
   * Extract still uses `model` / `CLI_DEFAULT_MODEL`.
   */
  integrate_model?: string;
  /** Idle silence on the subprocess pipes before kill (ms). Default: CLI_DEFAULT_TIMEOUT_MS. */
  timeout_ms?: number;
  /** Emit provider debug logging to stderr. Default: false. */
  debug?: boolean;
}

/** Intelligence provider configuration. */
export interface IntelligenceConfig {
  /** Which provider to use for consolidation intelligence. */
  provider: IntelligenceProviderType;
  // No `fallback` field. The heuristic provider is the terminal fallback and is
  // not configurable on purpose: it is the only one that cannot itself fail,
  // needing neither a subprocess nor an MCP client. A configurable fallback
  // could name a provider with the same dependency that just failed, which is
  // the situation the fallback exists to survive.
  /** API key for the 'api' provider (when configured). */
  api_key: string | null;
  /** Options for the 'cli' provider. */
  cli?: CliProviderConfig;
  /** Options for the HTTP chat provider. Opt-in; model is required. */
  http?: HttpProviderConfig;
  /**
   * Per-stage provider/model overrides. Omitted when HTTP is configured
   * applies the engine default (extract+summarise HTTP, reconcile+supersede CLI).
   */
  stages?: Partial<Record<IntelligenceStageName, IntelligenceStageOverride>>;
  /**
   * Optional per-provider token caps. Omit / null = unlimited. Object keyed
   * by billed provider then rolling window (`hour` / `day` / `week` / `month`).
   * A bare string is invalid.
   */
  token_budget?: Record<string, Record<string, string | number>> | null;
}

/** Consolidation trigger configuration. */
export interface ConsolidationConfig {
  /** Which triggers are active. */
  triggers: string[];
  /** Auto-consolidate after this many session_facts accumulate. */
  threshold: number;
  /** Number of recent events to auto-link as contextual sources on capture_fact. */
  auto_link_events: number;
}

/**
 * Retention policy for the raw event layer.
 *
 * Deliberately holds no schedule. The previous field here — days to keep
 * staging data — was read by nothing, which is worse than absent: a setting
 * that looks like a safeguard and is not stops anyone looking further.
 *
 * What replaced it is not a clock but `facthouse prune`, which removes events
 * nothing can reach — read by extraction, cited by no fact's provenance, and
 * outside the working-memory window. Age is the wrong instrument: an event's
 * value has nothing to do with how old it is, and a store that sits quiet for a
 * month should not lose events it has not extracted yet.
 *
 * Explicit rather than scheduled, because deletion is irreversible and this is
 * a memory product. Automatic prune is allowed only against `disk_budget`,
 * and only of already-unreachable D.
 */
export interface RetentionConfig {
  /**
   * Events per session spared as reachable recent D when pruning. Null defers to
   * `extraction.working_memory_size`, which is the setting it protects — the
   * two must not drift, so there is normally no reason to set this.
   */
  prune_keep_per_session: number | null;
  /**
   * Optional ceiling on this brain's main database file (`2GB`, `1TB`,
   * `512MB`). Omitted or null is unlimited — the engine ships none. Init
   * does not write it. Cap-driven prune reuses the reachability rule and
   * does not compact; a human `prune --apply --vacuum` returns space to
   * the operating system.
   */
  disk_budget?: string | null;
}

/** Gated hypotheses. Off until a store opts in. */
export interface InferencesConfig {
  /** When false (default), inference tools are not registered. */
  enabled: boolean;
}

/** Which embedding backend produces vectors, if any. */
export type EmbeddingProviderType = "voyage" | "ollama";

/**
 * Auto HNSW threshold: 32 MiB of float32 for the current model+dimension.
 * 8,192 facts at 1024-d; 16,384 at 512-d. 4,000 at 512-d (8 MiB) stays exact.
 */
export const ANN_DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Semantic search configuration.
 *
 * Replaces a `search.embedding_provider` field that shipped for months with
 * nowhere to record a model, a dimension, or where the key lives — and with no
 * code reading it.
 *
 * `provider: null` is the default and means keyword-only search, exactly as
 * before. Nothing is shipped enabled, because shipping a default model would be
 * shipping an assumption about what "similar" means — the same mistake as
 * shipping a domain vocabulary, on a different axis.
 */
export interface EmbeddingConfig {
  /** null = semantic search off. Nothing downloads, nothing is called. */
  provider: EmbeddingProviderType | null;
  /** Provider default when null. Recorded on every vector it produces. */
  model: string | null;
  /**
   * Truncate vectors to this many dimensions, on models that support it.
   *
   * The scaling lever, not a storage micro-optimisation: the scan reads every
   * vector on every query, so dimension decides how many facts fit in page
   * cache. null keeps the model's native size.
   */
  dimensions: number | null;
  /**
   * Environment variable holding the API key. The key itself is never stored
   * in config.json — a config file that holds secrets is a config file that
   * gets committed.
   */
  api_key_env: string;
  /** Facts per embedding call during consolidation. */
  batch_size: number;
  /**
   * How close to the best match a semantic result must be to count as one,
   * as a ratio of the best score. Default 0.85.
   *
   * Cosine similarity has no natural zero: every stored vector scores against
   * every query, and unrelated facts land near the model's floor rather than
   * near 0. Some cut is therefore unavoidable, or semantic search returns the
   * whole store for every query.
   *
   * Tunable because **the floor is a property of the model, not of relevance**.
   * The default was measured against `nomic-embed-text`, where unrelated facts
   * sit around 0.45; a model with a tighter or wider spread wants a different
   * ratio. This is the same reason `dimensions` is configurable rather than
   * fixed.
   *
   * Lower keeps more and recalls more loosely; higher keeps fewer and demands
   * closer matches. The extremes are meaningful rather than invalid: 0 keeps
   * everything and leaves the ranking entirely to the merge, 1 keeps only
   * results tied with the best. Values outside 0–1 are clamped.
   */
  min_similarity_ratio: number;
  /**
   * Absolute cosine floor for a semantic hit. Null (the default) defers to the
   * provider's own measured value; `0` disables the floor entirely.
   *
   * `min_similarity_ratio` asks whether a result is comparable to the best
   * result. It cannot ask whether the best result is any good — so a query the
   * store knows nothing about produces a tight cluster of noise in which every
   * ratio passes, and the whole store comes back. This is the cut that answers
   * it, and it is off by default because the right value is a property of the
   * embedding model rather than of relevance — which is why the number lives
   * on the provider and this field only overrides it. Measure your own by
   * embedding a query your store genuinely cannot answer and reading the top
   * score: anything at or below it is noise.
   */
  min_similarity: number | null;
  /**
   * HNSW for meaning-search. null = auto above `ann_max_bytes`; false =
   * never; true = force when the engine allows (Postgres `vector`
   * extension, or the in-process index on SQLite). Exact scan below the
   * threshold and when the engine is missing.
   */
  ann: boolean | null;
  /**
   * Auto threshold: bytes of the current model+dimension working set
   * (`count * dimensions * 4`). Default ANN_DEFAULT_MAX_BYTES.
   */
  ann_max_bytes: number;
  /** Ollama only. */
  host?: string;
}

/**
 * A named capture source for this store.
 *
 * Empty `sources` (the default) means copy is off: nothing is discovered, and
 * MCP `log_event` / `capture_fact` keep working as they do today. A source is
 * explicit — `{ kind, home, cwd? }` — and scoped to this store. Facthouse
 * does not auto-glob `~/.claude*` / `~/.cursor*` or honour `CLAUDE_CONFIG_DIR`
 * as implicit discovery; that variable is only useful as an example of what
 * `home` is (the client config dir).
 *
 * `claude-code` tails session JSONL. `cursor` tails Cursor Agent JSONL under
 * home/projects/<group>/agent-transcripts/ only — not Composer SQLite, not
 * `state.vscdb`. `grok` tails Grok Build's
 * home/sessions/<group>/<session-id>/chat_history.jsonl only — not
 * `updates.jsonl`. Codex remains a later adapter.
 */
export const CAPTURE_SOURCE_KINDS = ["claude-code", "cursor", "grok"] as const;
export type CaptureSourceKind = (typeof CAPTURE_SOURCE_KINDS)[number];

/** `"claude-code", "cursor" and "grok"` — the one sentence for error and init copy. */
export function captureSourceKindsList(): string {
  const quoted = CAPTURE_SOURCE_KINDS.map((k) => `"${k}"`);
  if (quoted.length <= 2) return quoted.join(" and ");
  return quoted.slice(0, -1).join(", ") + " and " + quoted[quoted.length - 1];
}

export function isCaptureSourceKind(value: unknown): value is CaptureSourceKind {
  return (
    typeof value === "string" &&
    (CAPTURE_SOURCE_KINDS as readonly string[]).includes(value)
  );
}

export interface CaptureSource {
  /** Adapter to run. `"claude-code"`, `"cursor"` or `"grok"` in this version. */
  kind: CaptureSourceKind;
  /**
   * Client config dir, e.g. `~/.claude` / `C:\\Users\\alex\\.claude` for
   * Claude Code, `~/.cursor` / `C:\\Users\\alex\\.cursor` for Cursor,
   * `~/.grok` / `C:\\Users\\alex\\.grok` (or `GROK_HOME`) for Grok Build.
   * Transcripts are read from `home/projects/` (`home/sessions/` for Grok)
   * only.
   */
  home: string;
  /**
   * Strongly recommended. Restricts copy to that project's transcript
   * group. Encodings differ by client: Claude Code turns `C:\\dev\\app`
   * into `C--dev-app`; Cursor into `c-dev-app`; Grok into
   * `C%3A%5Cdev%5Capp`. A bare `home` walks every project group — a first
   * copy of a shared home can be thousands of files.
   */
  cwd?: string;
  /**
   * Claude Code only (refused on other kinds). Copy automated runs too: one-off `claude -p` and
   * Agent SDK sessions (their `entrypoint` starts `sdk-`) and the GitHub
   * action. Default false: their user turns are text a program wrote, and
   * copy would credit it to the store's owner. Skipped runs are counted by
   * `facthouse stats`. Not asked by init; set it here by hand.
   */
  include_automated?: boolean;
}

/** Top-level server configuration (loaded from config.json in data dir). */
export interface ServerConfig {
  /**
   * Transactional engine. sqlite is the default and needs no extra software.
   * postgres is optional: set this (or FACTHOUSE_STORAGE) and put the
   * connection string in FACTHOUSE_POSTGRES_URL — not here, because a
   * config file that holds a password is a config file that gets committed.
   * A missing URL or a failed handshake does not open SQLite.
   */
  storage: {
    provider: "sqlite" | "postgres";
    sqlite?: { path: string };
  };
  temporal: TemporalConfig;
  embedding: EmbeddingConfig;

  extraction: ExtractionConfig;
  intelligence: IntelligenceConfig;
  consolidation: ConsolidationConfig;
  retention: RetentionConfig;

  /**
   * Invented knowledge with a gate. Default off: consolidate never mints a
   * sentence nobody said. When enabled, `capture_inference` / `validate_inference`
   * / `list_inferences` are registered; a confirmed hypothesis becomes a fact
   * with `source_type: "inference"` and supporting fact ids as provenance.
   */
  inferences: InferencesConfig;

  /**
   * The session-start briefing (`memory://briefing`, `get_session_context`).
   * `max_tokens` is its approximate size budget (characters / 4): 0 turns it
   * off, otherwise a whole number from 200 to 16,000. `memory://profile` gets
   * twice the budget. See src/tools/briefing.ts.
   */
  briefing: { max_tokens: number };

  /**
   * Integrate tuning. Optional and omitted from shipped defaults: each key
   * omitted (or null) is its default. `batch_facts`: waiting facts claimed
   * and committed per integrate batch (default `INTEGRATE_BATCH_FACTS`,
   * 1–1,000; resolved by `resolveIntegrateBatchFacts`, src/intelligence/steps.ts).
   */
  integrate?: { batch_facts?: number | null };

  /**
   * Named capture sources to copy into `session_events`. Default `[]` — copy
   * is off until the user names a source. Replaced (not merged) like every
   * other config array: a user-supplied list is the whole list.
   */
  sources: CaptureSource[];

  /**
   * Optional who-said-it ranking priors. Omitted from shipped defaults so
   * init does not write an opinion. Unset keys are no multiplier.
   */
  interlocutor?: InterlocutorConfig;

  /** Optional seed domains with suggested subdomains, created on init.
   *  New domains can also be created at runtime by the calling LLM or server.
   *  If omitted, the server starts with an empty domains table. */
  domains?: DomainDef[];
}

/** Default configuration values. */
export const DEFAULT_CONFIG: Omit<ServerConfig, "storage" | "temporal"> = {
  embedding: {
    provider: null,
    model: null,
    dimensions: null,
    api_key_env: "VOYAGE_API_KEY",
    batch_size: 128,
    min_similarity_ratio: 0.85,
    min_similarity: null,
    ann: null,
    ann_max_bytes: ANN_DEFAULT_MAX_BYTES,
  },
  extraction: {
    enabled: true,
    event_types: ["message", "tool_call", "tool_result", "artifact"],
    roles: ["user", "assistant", "system", "tool"],
    batch_size: 50,
    min_content_length: 10,
    max_content_length: 2000,
    working_memory_size: 50,
  },
  intelligence: {
    // Default to the CLI provider — spawns the `claude` CLI using the user's
    // existing subscription for real LLM consolidation, with no API key. Many
    // MCP clients don't advertise the sampling capability, so the sampling
    // provider would degrade to regex for them; the CLI provider is the path
    // that actually delivers server-side intelligence on those hosts. Every
    // stage falls back to the heuristic provider on failure (CLI not installed,
    // rate limit, timeout). Override with the FACTHOUSE_PROVIDER env var
    // (e.g. =heuristic) or intelligence.provider in config.json.
    provider: "cli",
    api_key: null,
    cli: {
      model: CLI_DEFAULT_MODEL,
      integrate_model: CLI_DEFAULT_INTEGRATE_MODEL,
    },
  },
  consolidation: {
    triggers: ["session_start", "threshold", "compaction", "manual"],
    threshold: 10,
    auto_link_events: 5,
  },
  retention: {
    prune_keep_per_session: null,
  },
  inferences: {
    enabled: false,
  },
  briefing: {
    // One definition: DEFAULT_BRIEFING_TOKENS in src/tools/briefing.ts.
    max_tokens: 1200,
  },
  sources: [],
};
