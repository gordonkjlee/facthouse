/**
 * User-initiated stop of consolidate. Not a degrade and not a timeout.
 */

import type { ConsolidationResult } from "./consolidate.js";

export class ConsolidateAbortError extends Error {
  readonly code = "CONSOLIDATE_ABORTED";
  /**
   * Lines of conversations extract committed this run before the stop. Set by
   * extract on the way out; never lines walked in a conversation not committed.
   */
  examined?: number;
  /**
   * What the run had done when it stopped, built by consolidate after it has
   * released the store: the after-run lines are told from this. Absent when it
   * could not be built (the caller then says only what it can count).
   */
  partial?: ConsolidationResult;
  /**
   * Lines this run recorded as skipped by the person's choice of history
   * window, set before the partial is built so a caller still has it when
   * the partial could not be built.
   */
  skippedByChoice?: { lines: number; before: string };
  constructor() {
    super("consolidate aborted");
    this.name = "ConsolidateAbortError";
  }
}

export function isConsolidateAbort(err: unknown): boolean {
  return err instanceof ConsolidateAbortError;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ConsolidateAbortError();
}
