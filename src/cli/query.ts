/**
 * search / stats CLI commands — read-only inspection of the knowledge base.
 *
 * Both are thin renderers over the same functions the MCP tools use
 * (`hybridSearch`, `getStats`). The shared object is `KnowledgeStats`; CLI
 * repair copy (`INIT_PROMPTS.semanticBackfill`) is surface-specific and is not
 * on the MCP payload.
 *
 * Default output is human-readable; `--json` emits the raw tool payload for
 * scripting.
 */

import { heldEventsPath } from "../db/held-events.js";
import { SCHEMA_VERSION } from "../db/schema-version.js";
import { storeConfigPath } from "../config.js";
import type { Db } from "../db/connection.js";
import { searchWithProvider } from "../search/index.js";
import type { VectorSearchOpts } from "../search/vector.js";
import type { EmbeddingProvider } from "../embedding/types.js";
import { getStats, type KnowledgeStats } from "../db/stats.js";
import {
  BACKLOG_NOT_MEASURED,
  CLI_FALLBACK_SENTENCE,
  estimateWords,
  healthDate,
  LINES_KEPT_SENTENCE,
  oldestWaitingWords,
} from "../db/extract-health.js";
import { formatDayTime } from "../when.js";
import { INIT_PROMPTS } from "./init-knobs.js";
import { storeCommand } from "../identity.js";
import { count } from "./plural.js";
import { humanPath } from "../db/store-open.js";
import {
  usageStageName,
  type IntelligenceRunSummary,
  type IntelligenceSpendRollup,
} from "../intelligence/usage.js";
import {
  TOKEN_BUDGET_HOW_TO,
  billedCapName,
  billedProviderName,
  breachForProvider,
  formatResetAt,
  formatTokenCount,
} from "../intelligence/token-budget.js";
import { formatDiskBudget } from "../db/disk-budget.js";
import type { ConsolidationResult } from "../intelligence/consolidate.js";
import type { EpisodeSlice, PendingFact, SearchResponse } from "../types/data.js";
import type { InterlocutorConfig } from "../types/config.js";

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

export interface SearchArgs {
  query: string;
  domain?: string;
  limit?: number;
  /** ISO 8601 instant; already parsed. Bi-temporal as-of-system-time read. */
  asOfSystemTime?: string;
}

/** Run a hybrid search — the same call `search_knowledge` makes. */
export async function runSearch(
  db: Db,
  args: SearchArgs,
  /** Null when semantic search is off — the shipped default. */
  embedding: EmbeddingProvider | null = null,
  tuning?: VectorSearchOpts,
  interlocutor?: InterlocutorConfig,
): Promise<SearchResponse> {
  // Same entry point the MCP tool uses, so the command line and an assistant
  // cannot get different answers to the same question.
  return await searchWithProvider(db, args.query, embedding, {
    domain: args.domain,
    limit: args.limit,
    asOfSystemTime: args.asOfSystemTime,
    tuning,
    interlocutor,
  });
}

/** Render search results for a terminal. */
export function formatSearch(response: SearchResponse, query: string): string {
  const pending = response.pending ?? [];
  const episodes = response.episodes ?? [];
  const extras = [
    response.suggested_refinement,
    response.system_time_warning,
  ].filter((s): s is string => Boolean(s));

  if (
    response.results.length === 0 &&
    pending.length === 0 &&
    episodes.length === 0
  ) {
    const hint = extras.length > 0 ? `\n\n${extras.join("\n")}` : "";
    return `No knowledge found for "${query}".${hint}`;
  }

  const lines: string[] = [];

  if (response.results.length > 0) {
    lines.push(
      `${response.results.length} result${response.results.length === 1 ? "" : "s"} for "${query}"`,
      "",
    );
    for (const r of response.results) {
      const f = r.fact;
      const scope = f.subdomain ? `${f.domain}/${f.subdomain}` : f.domain;
      lines.push(`  ${f.content}`);

      const meta = [
        scope,
        `score ${r.score.toFixed(3)}`,
        `confidence ${f.confidence.toFixed(2)}`,
      ];
      if (f.speaker) {
        meta.push(`speaker ${f.speaker}`);
      } else if (f.speaker_role) {
        meta.push(`speaker ${f.speaker_role}`);
      }
      if (r.entities.length) {
        meta.push(`entities: ${r.entities.map((e) => e.name).join(", ")}`);
      }
      lines.push(`    ${meta.join("  ·  ")}`);
      lines.push("");
    }
    // Retrieval-quality signals — the same ones the tool hands an AI, so a thin
    // result set is visibly thin rather than silently wrong. Integrated only.
    lines.push(
      `  coverage ${(response.coverage_estimate * 100).toFixed(0)}%  ·  ` +
        `confidence ${(response.result_confidence * 100).toFixed(0)}%`,
    );
  } else {
    lines.push(`No integrated facts for "${query}".`);
  }

  if (pending.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("Pending (not yet consolidated):", "");
    for (const p of pending) {
      lines.push(...formatPendingLines(p));
    }
  }

  // Shown whenever the search returned one: with no results, or beside
  // results that match only part of the query.
  if (episodes.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("Raw log window:", "");
    lines.push(...formatEpisodeSlices(episodes));
  }

  for (const extra of extras) {
    lines.push(`  ${extra}`);
  }

  return lines.join("\n");
}

function formatPendingLines(p: PendingFact): string[] {
  const lines = [`  ${p.content}`];
  const meta: string[] = [];
  if (p.domain_hint) meta.push(p.domain_hint);
  if (p.confidence != null) meta.push(`hedge ${p.confidence.toFixed(2)}`);
  if (meta.length > 0) lines.push(`    ${meta.join("  ·  ")}`);
  lines.push("");
  return lines;
}

function formatEpisodeSlices(episodes: EpisodeSlice[]): string[] {
  const lines: string[] = [];
  for (const slice of episodes) {
    lines.push(`  conversation ${slice.conversation_id}`);
    for (const e of slice.events) {
      const mark = e.matched ? "*" : " ";
      const text = (e.content ?? "").replace(/\s+/g, " ").trim();
      lines.push(`  ${mark} [${e.role}] ${text}`);
    }
    lines.push("");
  }
  return lines;
}

// ---------------------------------------------------------------------------
// stats
// ---------------------------------------------------------------------------

/** Render knowledge base statistics for a terminal. */
/**
 * One wording for held chunks on every CLI surface (the value; each surface
 * pads its own label). A chunk is quarantined after it failed in two
 * consecutive runs where the provider was otherwise answering; its lines are
 * kept, and the retry command is the only thing that reads them again.
 */
export function quarantineValue(chunks: number, lines: number): string {
  return `${chunks} chunk(s), ${lines} line(s) kept`;
}

/** The command that re-reads quarantined chunks. */
export function retryQuarantineCommand(dataDir: string): string {
  return storeCommand("consolidate --retry-quarantine", dataDir);
}

/**
 * Human summary of one consolidate run. `--json` prints the result object
 * instead; this is what a person reads at the terminal.
 */
export function formatConsolidate(
  r: ConsolidationResult,
  dataDir: string,
  elapsedMs?: number,
): string {
  // Counts only. What remains, what was refused and what to type are the
  // after-run owner's lines (afterRunLines), printed above the card.
  const lines: string[] = ["", "Facthouse consolidate", ""];
  if (r.skipped) {
    // Copy runs before the lock, so a skipped run may still have copied.
    lines.push(`  Lines copied       ${r.eventsCopied}`);
    const why =
      (r.stepsBusy ?? []).length > 0
        ? "busy — see the message above"
        : (r.budgetSkipped ?? []).length > 0
          ? "token budget — see the message above"
          : r.diskBudget && r.skipReason
            ? "disk budget — see the message above"
            : (r.skipReason ?? "nothing to do");
    lines.push(`  Skipped            ${why}`);
    lines.push(`  Lines remaining    ${r.eventsRemaining}`);
    return lines.join("\n");
  }
  lines.push(`  Lines copied       ${r.eventsCopied}`);
  lines.push(`  Candidates in      ${r.factsIn}`);
  lines.push(`  Facts integrated   ${r.factsIntegrated}`);
  if ((r.recoveredClaims ?? 0) > 0) {
    lines.push(`  Recovered          ${r.recoveredClaims} fact(s) from an interrupted run`);
  }
  if (r.factsRejected > 0) lines.push(`  Rejected           ${r.factsRejected}`);
  // Skipped entities: counts only, and only when there were some.
  const skipped = r.entitiesSkipped > 0 ? `, ${r.entitiesSkipped} skipped` : "";
  lines.push(
    `  Entities           ${r.entitiesCreated} created, ${r.entitiesLinked} linked${skipped}`,
  );
  // Same word as the progress screen's "Checking for replaced facts".
  if (r.supersessions > 0) lines.push(`  Replaced           ${r.supersessions}`);
  if (r.keptAlongside > 0) lines.push(`  Kept alongside     ${r.keptAlongside}`);
  if (r.corroborations > 0) lines.push(`  Corroborations     ${r.corroborations}`);
  lines.push(`  Lines remaining    ${r.eventsRemaining}`);
  if (r.budgetStop?.stopped) {
    lines.push(`  Budget             stopped part-way — see the message above`);
  }
  if (r.extractStop) {
    lines.push(
      `  Extraction         stopped: ${EXTRACT_STOP_WORDS[r.extractStop.kind] ?? "the model stopped"}` +
        (r.extractStop.switchedTo ? `; the rest went to the ${r.extractStop.switchedTo.toUpperCase()}` : "") +
        " — see the message above",
    );
  } else if (r.extractionDegraded) {
    lines.push(`  Extraction         degraded — see the message above`);
  }
  if (r.extractFit) {
    const { splits, cuts } = r.extractFit;
    const fitted = [
      splits > 0 ? `${splits} ${splits === 1 ? "chunk" : "chunks"} split to fit the model's window` : "",
      cuts > 0 ? `${cuts} ${cuts === 1 ? "answer" : "answers"} not used and read again` : "",
    ].filter(Boolean);
    lines.push(`  Fitted             ${fitted.join("; ")}`);
  }
  if (r.quarantine) {
    const q = r.quarantine;
    if (q.newlyQuarantined > 0) {
      lines.push(`  Newly quarantined  ${q.newlyQuarantined} chunk(s)`);
    }
    if (q.retried > 0) {
      lines.push(
        `  Retried            ${q.retried} chunk(s): ${q.cleared} read, ${q.retried - q.cleared} still failing`,
      );
    }
    if (q.chunks > 0) {
      lines.push(`  Quarantined        ${quarantineValue(q.chunks, q.lines)}`);
    } else if (q.retryRequested && q.retried === 0) {
      lines.push(`  Quarantined        none held — nothing to retry`);
    }
  }
  if (r.embedding) {
    const e = r.embedding;
    if (e.error) {
      const who = e.model ? ` (${e.model})` : "";
      lines.push(`  Semantic           failed${who} — ${e.error}`);
      if (e.embedded > 0) {
        lines.push(`  Embedded this run  ${e.embedded}`);
      }
      if (e.missing != null && e.missing > 0) {
        lines.push(`  Still unembedded   ${e.missing}`);
      }
    } else if (e.model && e.dimensions) {
      const coverage =
        e.embedded === 0 && (e.missing ?? 0) === 0
          ? "already complete"
          : (e.missing ?? 0) > 0
            ? `wrote ${e.embedded}; ${e.missing} still missing`
            : `wrote ${e.embedded}`;
      lines.push(`  Semantic           ${e.model} @ ${e.dimensions}d  ${coverage}`);
    }
  }
  if (elapsedMs != null) lines.push(`  Took               ${INIT_PROMPTS.took(elapsedMs)}`);
  if (r.summary) lines.push("", `  ${r.summary}`);
  return lines.join("\n");
}

function formatCoverageLine(
  model: string,
  dimensions: number | undefined,
  count: number,
  of: number,
  leftover: boolean,
): string {
  const dim = dimensions != null && dimensions > 0 ? ` @ ${dimensions}d` : "";
  const pct = of > 0 ? ` (${Math.round((count / of) * 100)}%)` : "";
  const counts = of > 0 ? `  ${count}/${of}${pct}` : "  (none yet)";
  return `    ${model}${dim}${counts}${leftover ? "  leftover" : ""}`;
}

export function formatStats(stats: KnowledgeStats, dataDir: string): string {
  const lines: string[] = ["", "Facthouse statistics", ""];

  lines.push(`  Facts           ${stats.facts.active_latest} current`);
  // Superseded facts are kept deliberately — history is never deleted — so the
  // gap between these two is meaningful rather than noise.
  const rejected = stats.facts.rejected ?? 0;
  const superseded = stats.facts.total - stats.facts.active_latest - rejected;
  if (superseded > 0 || rejected > 0) {
    const parts = [
      ...(superseded > 0 ? [`${superseded} superseded`] : []),
      ...(rejected > 0 ? [`${rejected} rejected by you`] : []),
    ];
    lines.push(`                  ${stats.facts.total} total (${parts.join(", ")})`);
  }
  if (stats.open_conflicts) {
    const n = stats.open_conflicts;
    lines.push(
      `  Conflicts       ${n} ${n === 1 ? "pair" : "pairs"} of facts awaiting your answer`,
    );
  }
  if (stats.checks) {
    const c = stats.checks;
    if (c.confirmed + c.denied > 0) {
      lines.push(`  Checked         ${c.confirmed} confirmed, ${c.denied} denied by you`);
    }
    if (c.corrections > 0) {
      lines.push(
        // The provider's reading of why a fact was replaced, not the user's answer.
        `  Corrected       ${c.corrections} ${c.corrections === 1 ? "replacement" : "replacements"} read as ${c.corrections === 1 ? "a correction" : "corrections"}`,
      );
    }
  }
  lines.push(`  Entities        ${stats.entities}`);
  lines.push(`  Domains         ${stats.domains}`);
  lines.push(`  Consolidations  ${stats.consolidations}`);
  if (stats.engine) {
    const e = stats.engine;
    lines.push(
      `  Engine          ${e.version ?? "unknown"} · store format ${e.store_schema}` +
        (e.min_write_schema !== undefined
          ? ` · changes need format ${e.min_write_schema}+ (older versions can only read)`
          : ""),
    );
  }
  if (stats.briefing) {
    const b = stats.briefing;
    lines.push(
      b.max_tokens === 0
        ? `  Briefing        off`
        : `  Briefing        ~${b.tokens_estimate} of ${b.max_tokens} tokens (${b.facts_shown} of ${b.facts_total} facts)`,
    );
  }

  if (stats.domain_distribution.length) {
    lines.push("", "  By domain");
    const width = Math.max(...stats.domain_distribution.map((d) => d.domain.length));
    for (const d of stats.domain_distribution) {
      lines.push(`    ${d.domain.padEnd(width)}  ${d.count}`);
    }
  }

  // Coverage, not just presence. `semantic` is intent plus the join;
  // `embeddings[]` is holdings, including leftovers from a previous model.
  const of = stats.facts.active_latest;
  if (stats.semantic || stats.embeddings.length) {
    lines.push("", "  Semantic coverage");
    const working = stats.semantic;
    for (const e of stats.embeddings) {
      const leftover =
        !working ||
        e.model !== working.model ||
        (working.dimensions != null && e.dimensions !== working.dimensions);
      if (leftover) {
        lines.push(formatCoverageLine(e.model, e.dimensions, e.count, of, true));
      }
    }
    if (working) {
      const matching = stats.embeddings.filter(
        (e) =>
          e.model === working.model &&
          (working.dimensions == null || e.dimensions === working.dimensions),
      );
      const dim =
        working.dimensions ??
        (matching.length === 1 ? matching[0]!.dimensions : undefined);
      if (of === 0) {
        lines.push(`    ${working.model}  (none yet)`);
      } else {
        lines.push(formatCoverageLine(working.model, dim, working.stored, of, false));
        if (working.stored < of) lines.push(`    ${INIT_PROMPTS.semanticBackfill(dataDir)}`);
      }
    }
  }

  if (stats.store?.bytes != null || stats.store?.budget_bytes != null) {
    lines.push("", "  Store file");
    const used =
      stats.store.bytes != null ? formatDiskBudget(stats.store.bytes) : "unknown";
    if (stats.store.budget_bytes != null) {
      lines.push(`    ${used} of ${formatDiskBudget(stats.store.budget_bytes)}`);
    } else {
      lines.push(`    ${used}`);
    }
  }

  // Shown against the fact count, because the ratio is the finding. A store
  // whose raw layer is three orders of magnitude larger than its knowledge is
  // working correctly and still worth knowing about.
  if (stats.events.count > 0) {
    const mb = stats.events.bytes / 1048576;
    lines.push("", "  Raw lines");
    lines.push(
      `    ${stats.events.count} logged` +
        (mb >= 0.1 ? `  (${mb.toFixed(1)} MB of content)` : ""),
    );
    const reclaim = stats.events.reclaimable;
    if (reclaim && reclaim.events > 0) {
      lines.push(
        `    Reclaimable    ${reclaim.events} lines  (${formatDiskBudget(reclaim.bytes)} of content)`,
      );
      lines.push(`    Reclaim what nothing can reach:  ${storeCommand("prune", dataDir)}`);
    }
  }
  const automated = stats.copy?.automated_runs_skipped ?? 0;
  if (automated > 0) {
    // Counted, never silent: these are whole conversations the copy step did
    // not read. The switch is a hand edit, so name the file it lives in.
    lines.push("", "  Copy");
    lines.push(`    Automated runs skipped  ${automated}`);
    lines.push(
      "      claude -p, Agent SDK and GitHub action runs, and old logs with no marker from a temp folder.",
    );
    lines.push(
      `      To copy them, set "include_automated": true on the claude-code source in ${storeConfigPath(dataDir)}`,
    );
  }

  lines.push("", "  Extract");
  if (stats.extract.failing) {
    const f = stats.extract.failing;
    lines.push(`    failing             since ${healthDate(f.since)}, ${f.runs} runs in a row that tried to extract`);
    if (f.detail) lines.push(`      ${f.detail}`);
    lines.push(`      ${f.switched_to === "cli" ? CLI_FALLBACK_SENTENCE : LINES_KEPT_SENTENCE}`);
  }
  lines.push(`    watermark           ${stats.extract.watermark}`);
  lines.push(`    unextracted lines   ${stats.extract.unextracted_events}`);
  const backlog = stats.extract.backlog;
  if (backlog) {
    // The count is live; the oldest line's date is as of the last measure.
    const words = oldestWaitingWords(backlog.oldest_waiting_at, backlog.as_of);
    const waiting = count(backlog.waiting, "line");
    lines.push(
      words
        ? `    backlog             ${waiting} waiting · ${words.said} (${words.asOf})`
        : `    backlog             ${waiting} waiting; ${BACKLOG_NOT_MEASURED}`,
    );
    lines.push(
      `    estimate            ${backlog.estimate_hours === null ? "no estimate yet" : `${estimateWords(backlog.estimate_hours)} at the last run's pace`}`,
    );
  }
  const chosen = stats.extract.skipped_by_choice;
  if (chosen) {
    lines.push(
      `    skipped by choice   ${count(chosen.lines, "line")} (said before ${formatDayTime(Date.parse(chosen.before))}; kept, not read)`,
    );
  }
  if (stats.extract.read) lines.push(`    reads               ${stats.extract.read}`);
  if (stats.extract.quarantined) {
    const q = stats.extract.quarantined;
    lines.push(`    quarantined         ${quarantineValue(q.chunks, q.lines)}`);
    lines.push(`    Re-read them:  ${retryQuarantineCommand(dataDir)}`);
  }
  lines.push(`    pending facts (I)   ${stats.pending_facts}`);
  if (typeof stats.listener === "boolean") {
    lines.push(
      `    MCP scheduler       ${stats.listener ? "listening" : "not listening"}`,
    );
  }

  const spend = stats.intelligence;
  if (spend) {
    lines.push("", "  Intelligence");
    lines.push(`    last 24h           ${formatSpendLine(spend.last_24h)}`);
    lines.push(`    all time           ${formatSpendLine(spend.all_time)}`);
    const providers = Object.keys(spend.all_time.by_provider).sort();
    if (providers.length > 0) {
      for (const p of providers) {
        const bucket = spend.all_time.by_provider[p];
        lines.push(`    ${p.padEnd(18)}  ${formatSpendLine(bucket)}`);
      }
    }
    if (spend.recent.length > 0) {
      lines.push("    recent");
      for (const run of spend.recent) {
        lines.push(`      ${formatRecentRun(run)}`);
      }
    }
  }

  const budget = stats.token_budget;
  if (budget) {
    lines.push("", "  Token budget");
    const providers = Object.entries(budget.providers);
    if (providers.length === 0) {
      for (const line of budget.how_to.split("\n")) lines.push(`    ${line}`);
    } else {
      for (const [provider, slice] of providers) {
        const breach = slice.unmetered ? breachForProvider(budget, provider) : null;
        if (breach?.resets_at) {
          lines.push(
            `    ${billedProviderName(provider).padEnd(22)}  tokens were not reported · ` +
              `refused until ${formatResetAt(breach.resets_at)}`,
          );
        }
        for (const w of slice.windows) {
          const label = billedCapName(provider, w.scale);
          const reset = w.resets_at ? ` · resets ${formatResetAt(w.resets_at)}` : "";
          lines.push(
            `    ${label.padEnd(22)}  ${formatTokenCount(w.used)} used · ${formatTokenCount(w.remaining)} remaining${reset}`,
          );
        }
      }
      lines.push(`    ${budget.how_to}`);
    }
  } else {
    lines.push("", "  Token budget");
    for (const line of TOKEN_BUDGET_HOW_TO.split("\n")) lines.push(`    ${line}`);
  }

  if (stats.held_events && (stats.held_events.files > 0 || stats.held_events.setAside > 0)) {
    const h = stats.held_events;
    const folder = heldEventsPath(dataDir).replace(/\\/g, "/");
    const waits = h.files === 1 ? "1 line waits" : `${h.files} lines wait`;
    if (h.files > 0) {
      // This version can change the store: its next change adds them.
      const canWrite = (stats.engine?.min_write_schema ?? 0) <= SCHEMA_VERSION;
      lines.push(
        canWrite
          ? `  Held lines      ${waits} in ${folder} (${formatDiskBudget(h.bytes)}); the next change from this facthouse (record or consolidate) adds them`
          : `  Held lines      ${waits} in ${folder} for a version that can change this store (${formatDiskBudget(h.bytes)})`,
      );
    }
    if (h.setAside > 0) {
      lines.push(
        `                  ${h.setAside === 1 ? "1 file was" : `${h.setAside} files were`} set aside there unread (.bad or .tmp); they hold conversation text. Rename a .bad file back to .json to try it again.`,
      );
    }
  }

  if (stats.facts.total === 0) {
    lines.push("", "  Nothing captured yet.");
  }

  lines.push("");
  return lines.join("\n");
}

/** Why extract stopped, in words, for the consolidate summary row. */
const EXTRACT_STOP_WORDS: Record<string, string> = {
  unreachable: "the model's host did not answer",
  "context-too-small": "the model's context window is too small",
  "model-shape": "the model did not follow the extract format",
  "no-usage": "the host does not report token usage",
  timeout: "the model did not answer in time",
};

function formatSpendLine(
  s: Pick<IntelligenceSpendRollup, "calls" | "input_tokens" | "output_tokens" | "elapsed_ms">,
): string {
  const parts = [`${s.calls} call${s.calls === 1 ? "" : "s"}`];
  if (s.input_tokens != null || s.output_tokens != null) {
    parts.push(`${s.input_tokens ?? "—"} in / ${s.output_tokens ?? "—"} out`);
  }
  if (s.elapsed_ms > 0) parts.push(`${s.elapsed_ms} ms`);
  return parts.join("  ");
}

function formatRecentRun(run: IntelligenceRunSummary): string {
  const stageBits = Object.entries(run.stages).map(([name, stage]) => {
    const who = stage.model ? `${stage.provider}/${stage.model}` : stage.provider;
    // Requested, not measured: a model may round or ignore it.
    const effort = stage.effort ? `, ${stage.effort} effort requested` : "";
    // `extract@cli` prints as extract; the provider is already in the brackets.
    return `${usageStageName(name)}×${stage.calls} (${who}${effort})`;
  });
  const tokens =
    run.input_tokens != null || run.output_tokens != null
      ? `  ${run.input_tokens ?? "—"}/${run.output_tokens ?? "—"} tok`
      : "";
  return `${run.created_at}  ${run.kind}  ${run.calls} calls${tokens}` +
    (stageBits.length ? `  ${stageBits.join(", ")}` : "");
}

/**
 * Render a prune report for a terminal.
 *
 * States what was spared as clearly as what would go. A user weighing an
 * irreversible delete needs to know the rule, not just the number — and the
 * commonest reason for a small result is that most events are still ahead of
 * the extraction watermark, which reads as "prune is broken" without a word of
 * explanation.
 */
export function formatPrune(
  stats: { events: number; bytes: number },
  applied: boolean,
  keepPerSession: number,
  vacuumed: boolean,
  dataDir: string,
  /** Lines skipped by choice, which plain prune keeps. */
  skippedKept: { events: number; bytes: number } = { events: 0, bytes: 0 },
): string {
  const mb = (stats.bytes / 1048576).toFixed(1);
  const lines: string[] = ["", applied ? "Pruned raw lines" : "Prune (dry run)", ""];
  const kept = skippedKept.events;
  const keptLine = (): string =>
    `  ${count(kept, "line")} skipped by choice ${kept === 1 ? "is" : "are"} kept (${(skippedKept.bytes / 1048576).toFixed(1)} MB).`;

  if (stats.events === 0) {
    lines.push("  Nothing to reclaim.", "");
    lines.push("  A line is only removable once extraction has read it, no fact's");
    lines.push("  provenance points at it, and it has fallen out of its session's most");
    lines.push(`  recent ${keepPerSession} lines. Anything newer is still in use.`, "");
    // The only next step in this branch: the way to see what a choice kept.
    if (kept > 0) lines.push(`${keptLine()} To see them: ${storeCommand("prune --skipped", dataDir)}`, "");
    return lines.join("\n");
  }

  lines.push(
    `  ${applied ? "Removed" : "Removable"}  ${stats.events} lines  (${mb} MB of content)`,
  );
  lines.push("");
  lines.push("  These have been read by extraction, are not cited as the provenance of");
  lines.push(`  any fact, and are older than the last ${keepPerSession} lines of their session.`);
  lines.push("  No fact, entity or search result changes.");
  lines.push("");
  if (kept > 0) lines.push(keptLine(), "");

  if (applied && !vacuumed) {
    lines.push("  The file will not shrink until the database is rebuilt:");
    lines.push(`    ${storeCommand("prune --apply --vacuum", dataDir)}`);
    lines.push("  (VACUUM rewrites the whole database and needs comparable free disk.)");
  } else if (!applied) {
    lines.push("  Nothing has been deleted. To do it:");
    lines.push(`    ${storeCommand("prune --apply --vacuum", dataDir)}`);
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * `prune --skipped`: lines skipped by a history window. One next command, on
 * the dry run only.
 */
/** `prune --skipped` while a consolidate run holds the store: the one refusal, no second step. */
export const PRUNE_SKIPPED_BUSY = (dataDir: string) =>
  `A consolidate run is using ${humanPath(dataDir)} now, and it may already have read some of these lines. ` +
  "Run this again once it has finished.";

export function formatPruneSkipped(
  stats: { events: number; bytes: number },
  applied: boolean,
  dataDir: string,
): string {
  if (stats.events === 0) return ["", "  No lines are skipped by choice.", ""].join("\n");
  const mb = (stats.bytes / 1048576).toFixed(1);
  if (applied) {
    return [
      "",
      "Pruned lines skipped by choice",
      "",
      `  Removed  ${count(stats.events, "line")} (${mb} MB of content)`,
      "",
    ].join("\n");
  }
  return [
    "",
    "Prune lines skipped by choice (dry run)",
    "",
    `  Removable  ${count(stats.events, "line")} (${mb} MB of content)`,
    "",
    "  These were skipped when a history window was chosen: never read, and no fact cites them. Deleting them is permanent.",
    `  To delete them: ${storeCommand("prune --skipped --apply", dataDir)}`,
    "",
  ].join("\n");
}

export { getStats };
