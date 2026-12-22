/**
 * Call a provider the way a consolidate run does: inside a run that owns its
 * spend. Billed providers refuse a call with no run, so a test that calls a
 * provider method directly goes through here, with a real `RunMeter`. There
 * is deliberately no way around that refusal for tests.
 */

import {
  RunMeter,
  currentRunMeter,
  requireRunMeter,
  withRunMeter,
  type IntelligenceUsage,
} from "../../src/intelligence/usage.js";

export async function inRun<T>(
  fn: () => Promise<T> | T,
  meter: RunMeter = new RunMeter(),
): Promise<{ value: T; usage: IntelligenceUsage | null; meter: RunMeter }> {
  const value = await withRunMeter(meter, fn);
  return { value, usage: meter.peek(), meter };
}

/**
 * The provider with every method called inside one test run. `takeUsage`
 * returns that run's spend so far and starts a fresh run; `peekUsage` reads
 * it. A call made inside a real run (the provider reached consolidate) is
 * left to that run's meter: this never replaces it. Test plumbing only.
 */
export function ownedByOneRun<P extends object>(
  provider: P,
): P & { takeUsage(): IntelligenceUsage | null; peekUsage(): IntelligenceUsage | null } {
  let meter = new RunMeter();
  return new Proxy(provider, {
    get(target, prop, receiver) {
      if (prop === "takeUsage") {
        return () => {
          const usage = meter.peek();
          meter = new RunMeter();
          return usage;
        };
      }
      if (prop === "peekUsage") return () => meter.peek();
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) =>
        currentRunMeter()
          ? value.apply(target, args)
          : withRunMeter(meter, () => value.apply(target, args));
    },
  }) as P & { takeUsage(): IntelligenceUsage | null; peekUsage(): IntelligenceUsage | null };
}

/**
 * For fake providers: record a call on the run that is making it, as real
 * providers do. Throws, like a billed provider, when no run owns the call.
 */
export function runRecorder(defaults: { provider: string; model?: string }) {
  return {
    record(stage: string, call: Omit<Parameters<RunMeter["record"]>[1], "provider"> & { provider?: string }): void {
      requireRunMeter().record(stage, {
        ...(defaults.model ? { model: defaults.model } : {}),
        ...call,
        provider: call.provider ?? defaults.provider,
      });
    },
  };
}
