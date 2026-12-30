/**
 * The pipeline vocabulary, in one place.
 *
 * Layers: D (session_events) → I (session_facts, pending) → K (facts).
 * Steps:  copy (sources → D), extract (D → I), integrate (I → K).
 * Umbrella: consolidate = copy + extract + integrate.
 *
 * Moments are when the server runs consolidate on its own: the values of
 * `consolidation.triggers` in config.json. Each moment maps to the steps it
 * runs and whether it bypasses the threshold / throttle gate. The `notify`
 * CLI verb and the IPC byte carry a moment, never a step, so the policy
 * below is the only place the mapping lives.
 */

export interface ConsolidateSteps {
  copy: boolean;
  extract: boolean;
  integrate: boolean;
}

export const ALL_STEPS: ConsolidateSteps = Object.freeze({
  copy: true,
  extract: true,
  integrate: true,
});

/**
 * Build the step set from CLI flags. Named steps run, in pipeline order,
 * over whatever is already there; unnamed steps are skipped; none named
 * means all three.
 */
export function stepsFromFlags(flags: {
  copy?: boolean;
  extract?: boolean;
  integrate?: boolean;
}): ConsolidateSteps {
  const any = Boolean(flags.copy || flags.extract || flags.integrate);
  if (!any) return { ...ALL_STEPS };
  return {
    copy: Boolean(flags.copy),
    extract: Boolean(flags.extract),
    integrate: Boolean(flags.integrate),
  };
}

/**
 * The flags that select `steps` again, with a leading space (or "" for the
 * default run): the inverse of stepsFromFlags. All three steps → no step
 * flags; otherwise the named steps in pipeline order. With extract, the
 * line limit: null → --all, n → --limit n, undefined → the default cap.
 */
export function consolidateFlags(
  steps: ConsolidateSteps,
  extractLimit: number | null | undefined,
): string {
  const all = steps.copy && steps.extract && steps.integrate;
  const flags: string[] = [];
  if (!all) {
    if (steps.copy) flags.push("--copy");
    if (steps.extract) flags.push("--extract");
    if (steps.integrate) flags.push("--integrate");
  }
  if (steps.extract) {
    if (extractLimit === null) flags.push("--all");
    else if (typeof extractLimit === "number") flags.push(`--limit ${extractLimit}`);
  }
  return flags.length ? ` ${flags.join(" ")}` : "";
}

/**
 * Extract is the only step whose cost scales with the backlog: one model
 * call per conversation chunk. Every run extracts at most this many of the
 * oldest unexamined events unless told otherwise (`--all`, `--limit N`), so a
 * first backfill of a whole client home never spawns the model on the lot,
 * and an automatic run never blocks — it always makes bounded progress.
 */
export const EXTRACT_CAP_EVENTS = 50;

/**
 * Integrate claims at most this many waiting session facts at a time (the
 * shipped default; a store sets its own with `integrate.batch_facts`), oldest
 * said first, and commits them before it claims more. A run integrates as many
 * facts as waited when it started, unless it hands integrate over, loses it,
 * is stopped, or the token budget refuses the next batch; this bounds what a
 * stop loses (one batch), how far a run can go past the token budget (the
 * batch in hand) and how long a person's run waits for an automatic one to
 * hand integrate over (to the end of the batch in hand).
 */
export const INTEGRATE_BATCH_FACTS = 50;
/** The range `integrate.batch_facts` accepts. */
export const MIN_INTEGRATE_BATCH_FACTS = 1;
export const MAX_INTEGRATE_BATCH_FACTS = 1000;

let invalidBatchNoticeShown = false;

/** Tests only: say the invalid-value notice again. */
export function resetIntegrateBatchNotice(): void {
  invalidBatchNoticeShown = false;
}

/**
 * The batch size a store asked for: the `integrate` block of config.json,
 * its `batch_facts`. An omitted block, or an omitted or null value, is the
 * shipped default, `INTEGRATE_BATCH_FACTS`. A block that is not an object,
 * or a value that is not a whole number from 1 to 1,000, keeps the default
 * and says so once on stderr: 0 or a negative number would claim nothing
 * and never drain, and a huge one would make a stop lose a huge batch.
 */
export function resolveIntegrateBatchFacts(block: unknown): number {
  if (block === undefined || block === null) return INTEGRATE_BATCH_FACTS;
  if (typeof block !== "object" || Array.isArray(block)) {
    return invalidBatch("integrate must be an object");
  }
  const value = (block as Record<string, unknown>).batch_facts;
  if (value === undefined || value === null) return INTEGRATE_BATCH_FACTS;
  const ok =
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_INTEGRATE_BATCH_FACTS &&
    value <= MAX_INTEGRATE_BATCH_FACTS;
  if (ok) return value;
  return invalidBatch(
    `integrate.batch_facts must be a whole number from ${MIN_INTEGRATE_BATCH_FACTS} to ` +
      MAX_INTEGRATE_BATCH_FACTS.toLocaleString("en-GB"),
  );
}

function invalidBatch(what: string): number {
  if (!invalidBatchNoticeShown) {
    invalidBatchNoticeShown = true;
    console.error(`[facthouse] config.json: ${what}; using ${INTEGRATE_BATCH_FACTS}.`);
  }
  return INTEGRATE_BATCH_FACTS;
}

/** Init historic confirm gate: selection line count. One definition. */
export const HISTORIC_CONFIRM_LINES = 500;

export type Moment =
  | "session_start"
  | "threshold"
  | "compaction"
  | "manual";

export const MOMENTS: readonly Moment[] = Object.freeze([
  "session_start",
  "threshold",
  "compaction",
  "manual",
]);

export function isMoment(value: string): value is Moment {
  return (MOMENTS as readonly string[]).includes(value);
}

export interface MomentPolicy {
  steps: ConsolidateSteps;
  /** Bypass the threshold check and the rate throttle. */
  force: boolean;
}

/**
 * What the server does at each moment.
 *
 * threshold     — events arrived (record, or a client nudge). Extract if
 *                 the unexamined count is due and the throttle allows. No
 *                 copy: a record store has no sources, and a copy store's
 *                 heartbeat already copied before the call that raised the
 *                 count.
 * compaction    — the client is about to compact. Copy new JSONL, extract,
 *                 integrate, asynchronously. Not a photocopy of the live window.
 * session_start — leftovers from a previous process. Everything.
 * manual        — the MCP tool. Everything.
 *
 * There is no moment at exit. A client that closes the connection may stop
 * the server within seconds (or at once, on Windows, when it quits), so a run
 * started then would be cut mid-way; what waits is integrated by the next
 * session_start. A config that still lists "shutdown" loads; nothing reads it.
 */
export const MOMENT_POLICY: Readonly<Record<Moment, MomentPolicy>> = Object.freeze({
  session_start: { steps: { ...ALL_STEPS }, force: true },
  threshold: {
    steps: { copy: false, extract: true, integrate: false },
    force: false,
  },
  compaction: { steps: { ...ALL_STEPS }, force: true },
  manual: { steps: { ...ALL_STEPS }, force: true },
});

/** Moments a separate process may send to the running server. */
export type NotifiableMoment = "threshold" | "compaction";

export const NOTIFIABLE_MOMENTS: readonly NotifiableMoment[] = Object.freeze([
  "threshold",
  "compaction",
]);

export function isNotifiableMoment(value: string): value is NotifiableMoment {
  return (NOTIFIABLE_MOMENTS as readonly string[]).includes(value);
}

function yn(on: boolean): string {
  return on ? "yes" : "no";
}

function extractCell(moment: Moment): string {
  const policy = MOMENT_POLICY[moment];
  if (!policy.steps.extract) return "no";
  const cap = `cap ${EXTRACT_CAP_EVENTS}`;
  if (!policy.force) return `yes, if due (${cap})`;
  return `yes (${cap})`;
}

function cells(moment: Moment): [string, string, string] {
  const s = MOMENT_POLICY[moment].steps;
  return [yn(s.copy), extractCell(moment), yn(s.integrate)];
}

function grid(
  header: string,
  sep: string,
  rows: Array<string[]>,
): string {
  return [header, sep, ...rows.map((cols) => "| " + cols.join(" | ") + " |")].join(
    "\n",
  );
}

/**
 * Public when-tables. One projection of MOMENT_POLICY plus the read-time
 * copy (not a moment: heartbeat on a named-source store). README includes
 * this string; do not hand-edit the grids.
 *
 * Automatic rows are events the server notices. Callable rows are
 * endpoints. `notify compaction` is not a second pipeline: it asks the
 * running server to run the same steps as `consolidate`, without waiting.
 */
export function pipelineWhenMarkdown(): string {
  const auto = grid(
    "| When | Copy | Extract (D→I) | Integrate (I→K) |",
    "|------|------|---------------|-----------------|",
    [
      ["Facthouse MCP server starts", ...cells("session_start")],
      [
        "A Facthouse tool or resource is called",
        "yes, if sources named and JSONL grew",
        "no",
        "no",
      ],
    ],
  );
  const calls = grid(
    "| Call | From | Copy | Extract (D→I) | Integrate (I→K) |",
    "|------|------|------|---------------|-----------------|",
    [
      [
        "`consolidate`",
        "MCP tool or CLI. Caller waits.",
        ...cells("manual"),
      ],
      [
        "`facthouse notify compaction`",
        "Other process (recommended PreCompact; we do not install). Does not wait.",
        ...cells("compaction"),
      ],
      [
        "`facthouse notify threshold`",
        "Other process. Does not wait. Not a copy-store hook.",
        ...cells("threshold"),
      ],
    ],
  );
  return (
    "**Automatic**\n\n" +
    auto +
    "\n\n**Callable**\n\n" +
    calls
  );
}
