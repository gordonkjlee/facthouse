/**
 * Consolidation scheduler.
 *
 * The scheduler is purely the coordinating layer around consolidate() — it
 * owns the threshold check, the throttle, and the in-flight guard, and
 * exposes run(moment) for callers that receive a wake-up.
 *
 * Which steps a moment runs, and whether it bypasses the gate, is the
 * MOMENT_POLICY table in src/intelligence/steps.ts — one definition.
 *
 * A gated moment is due when at least `threshold` lines are waiting for
 * extract, outside the throttle. The same rule on every store engine, and
 * however the lines arrived (another process, or this server's own
 * connection adding held lines): no change token, no engine-specific read.
 *
 * Wake-up mechanisms live outside:
 *   - IPC moment from another process (src/ipc/scheduler-ipc.ts)
 *   - The server's session start (src/server.ts)
 *   - Manual calls via the `consolidate` MCP tool
 *
 * This module intentionally knows nothing about sockets, pipes, or fs events.
 */

import { LOG_PREFIX } from "./identity.js";
import { RunMeterMissingError } from "./intelligence/usage.js";
import type { Db } from "./db/connection.js";
import { unexaminedEventCount } from "./db/extract-watermarks.js";
import type { ConsolidationResult } from "./intelligence/consolidate.js";
import {
  MOMENT_POLICY,
  type ConsolidateSteps,
  type Moment,
} from "./intelligence/steps.js";

export interface SchedulerOpts {
  db: Db;
  /** Called when the scheduler decides to fire a consolidation run. */
  runConsolidate: (
    steps: ConsolidateSteps,
    moment: Moment,
  ) => Promise<ConsolidationResult>;
  /** Unexamined events at which a non-forced moment fires. */
  threshold: number;
  /** Minimum ms between non-forced runs. Protects LLM rate limits during
   *  event bursts. Forced moments bypass this throttle. */
  minIntervalMs?: number;
}

/** Gated-moment throttle. README says "two minutes"; do not restate the ms. */
export const THRESHOLD_MIN_INTERVAL_MS = 120_000;

export interface Scheduler {
  /** Run the steps MOMENT_POLICY assigns to this moment. */
  run(moment: Moment): Promise<ConsolidationResult | null>;
  /**
   * Resolves once no run is in flight and no gated moment is pending. Starts
   * nothing: a server that is stopping waits here for work already begun.
   */
  idle(): Promise<void>;
  /** Release any internal resources. Idempotent. */
  stop(): void;
}

export function startScheduler(opts: SchedulerOpts): Scheduler {
  const minIntervalMs = opts.minIntervalMs ?? THRESHOLD_MIN_INTERVAL_MS;

  // Timestamp of last completed consolidation. Used by the minIntervalMs
  // throttle to prevent threshold-driven runs from firing too often.
  let lastRunAt = 0;

  // Two slots, each holding one kind of thing, so a moment that is refused or
  // still gated never hands its `null` to another moment:
  //   inFlight — a run, and nothing else. Assigned before startRun returns,
  //              so moments in one turn share one run. The DB lock is the
  //              authoritative guard; this just avoids the wasted call.
  //   gating   — a non-forced moment whose gate read is pending (and the
  //              run it may start), so a burst of them makes one count read.
  // A forced moment never reads `gating`. Each slot is cleared by identity in
  // a reaction attached after the assignment, so a body that settles at once
  // cannot leave a slot set. A run started from inside runConsolidate's
  // synchronous start is not guarded; nothing does that.
  let inFlight: Promise<ConsolidationResult | null> | null = null;
  let gating: Promise<ConsolidationResult | null> | null = null;

  function startRun(moment: Moment): Promise<ConsolidationResult | null> {
    // A moment arriving during a run gets that run's result.
    if (inFlight) return inFlight;
    const current = (async () => {
      try {
        return await opts.runConsolidate({ ...MOMENT_POLICY[moment].steps }, moment);
      } catch (err) {
        // A billed call with no run to own it is a bug: say so. Other
        // failures stay quiet (observable as no new consolidations row).
        if (err instanceof RunMeterMissingError) {
          console.error(`${LOG_PREFIX} consolidation stopped: ${err.name}: ${err.message}`);
        }
        // The scheduler must not crash the server.
        return null;
      } finally {
        lastRunAt = Date.now();
      }
    })();
    inFlight = current;
    const clear = () => {
      if (inFlight === current) inFlight = null;
    };
    current.then(clear, clear);
    return current;
  }

  async function gateThenRun(moment: Moment): Promise<ConsolidationResult | null> {
    try {
      // Due when enough lines wait, however they arrived.
      if ((await unexaminedEventCount(opts.db)) < opts.threshold) return null;
    } catch {
      // Schema not yet applied, DB closed, etc. Skip silently.
      return null;
    }
    // A run may have ended while the count was pending.
    if (Date.now() - lastRunAt < minIntervalMs) return null;
    return startRun(moment);
  }

  function run(moment: Moment): Promise<ConsolidationResult | null> {
    if (MOMENT_POLICY[moment].force) return startRun(moment);
    if (inFlight) return inFlight;
    // A refusal holds no slot.
    if (Date.now() - lastRunAt < minIntervalMs) return Promise.resolve(null);
    if (gating) return gating;
    const current = gateThenRun(moment);
    gating = current;
    const clear = () => {
      if (gating === current) gating = null;
    };
    current.then(clear, clear);
    return current;
  }

  async function idle(): Promise<void> {
    // Look again after each wait until both slots are empty: while this waits
    // on a gated read, a forced moment can start a run, and the read can then
    // refuse, so the slot it waited on clears while a run is still in flight.
    for (;;) {
      const pending = inFlight ?? gating;
      if (!pending) return;
      await pending.catch(() => undefined);
    }
  }

  return {
    run,
    idle,
    stop: () => {
      // Nothing to release now that the scheduler holds no timers or watchers.
    },
  };
}
