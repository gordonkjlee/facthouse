/**
 * What a run says about a model step it did not do because of another run:
 * the one wording, used by the run's `skipReason`, the after-run owner
 * (`afterRunLines`) and the progress screen's waiting line.
 *
 * `held`: another run is doing the step now (one line per step; a plain
 * holder, an older engine or import, once). `stood-down`: an automatic run
 * left every model step to a run the person started, said in one sentence
 * built only from that run (when it started and what it does), so moments
 * that asked for different steps say the same thing. `handed-over`: this run
 * gave its step to the person's run after the chunk or batch in hand. `lost`:
 * another run took integrate after this run had committed a batch.
 */

import type { HolderBy, Step, StepBusy } from "../db/consolidation-lock.js";
import { count } from "../cli/plural.js";
import { formatDayTime } from "../when.js";

/** Who holds a step, as a person reads it. */
export function holderName(by: HolderBy): string {
  switch (by) {
    case "cli":
      return "another Facthouse run you started";
    case "server":
      // Several MCP servers can share one store: never "the" server (it reads as this one).
      return "a Facthouse server on this store";
    case "assistant":
      return "a consolidate call from your assistant";
    default:
      return "another Facthouse run (an older version, or import)";
  }
}

const when = (iso: string): string => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? formatDayTime(ms) : iso;
};

/** "it extracts", "it integrates", "it extracts and integrates". */
function doesWhat(steps: Step[] | undefined): string | null {
  if (!steps || steps.length === 0) return null;
  const verbs = (["extract", "integrate"] as const)
    .filter((s) => steps.includes(s))
    .map((s) => (s === "extract" ? "extracts" : "integrates"));
  return verbs.length > 0 ? `it ${verbs.join(" and ")}` : null;
}

/**
 * The lines for the steps a run did not do, each state said once. `found`:
 * facts this run's own extract found, which wait for the next integrate when
 * integrate did not run (0 when it extracted none, or did not extract).
 */
export function stepsBusyLines(busy: readonly StepBusy[], found = 0): string[] {
  const lines: string[] = [];
  const waiting =
    found > 0
      ? `${count(found, "fact")} this run found ${found === 1 ? "waits" : "wait"} for the next integrate`
      : "facts waiting stay for the next integrate";
  // One cause, one line, however many steps it stopped.
  const unconnected = (["extract", "integrate"] as const).filter((step) =>
    busy.some((b) => b.noConnection && b.step === step),
  );
  if (unconnected.length > 0) {
    const steps = unconnected.length === 2 ? "Extract and integrate" : unconnected[0] === "extract" ? "Extract" : "Integrate";
    const tail = unconnected.includes("integrate") ? `; ${waiting}` : "";
    lines.push(`${steps} did not start: the Postgres server has no free connection for this run's lock${tail}.`);
  }
  const other = busy.find((b) => b.reason === "held" && b.by === "other" && !b.noConnection);
  if (other) {
    lines.push(`Another Facthouse run (an older version, or import) holds this store (since ${when(other.since)}).`);
  }
  for (const b of busy) {
    if (b.reason !== "held" || b.by === "other") continue;
    // A run about to take the step (its holder has gone) is not running it yet.
    const state = b.starting ? "starting" : "running";
    lines.push(
      b.step === "extract"
        ? `Extract is ${state} in ${holderName(b.by)} (since ${when(b.since)}).`
        : `Integrate is ${state} in ${holderName(b.by)} (since ${when(b.since)}); ${waiting}.`,
    );
  }
  // What this run did before it gave way comes first, then why it does no more.
  for (const b of busy) {
    if (b.reason !== "handed-over") continue;
    lines.push(
      b.step === "extract"
        ? "Handed extract to the consolidate run you started, after the chunk in hand."
        : "Handed integrate to the consolidate run you started, after the batch in hand.",
    );
  }
  if (busy.some((b) => b.reason === "lost")) {
    lines.push("Integrate lost its step to another run and stopped; the batches it committed are kept.");
  }
  const stood = busy.find((b) => b.reason === "stood-down");
  if (stood) {
    const what = doesWhat(stood.holderSteps);
    lines.push(
      `Model steps wait while the consolidate run you started is active (${what ? `${what}; ` : ""}since ${when(stood.since)}).`,
    );
  }
  return lines;
}

/** The progress line while a person's run waits for an automatic run to hand a step over. */
export function stepWaitLine(holder: Pick<StepBusy, "step" | "by">): string {
  const who = holderName(holder.by);
  return holder.step === "extract"
    ? `Waiting for ${who} to finish the chunk it is reading…`
    : `Waiting for ${who} to hand integrate over…`;
}
