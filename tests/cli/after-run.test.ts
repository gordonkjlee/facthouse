/**
 * The after-run owner: what a person is told once a run ends, stops, is
 * refused or pauses. Synthetic results and stores only (Alex / Acme).
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterRunLines,
  createMomentLog,
  AFTER_RUN_PROMPTS,
  type AfterRunLine,
  type AfterRunResult,
  type RunScope,
} from "../../src/cli/after-run.js";
import { ALL_STEPS } from "../../src/intelligence/steps.js";
import { tokenBudgetBreachMessage, type BudgetStepSkip } from "../../src/intelligence/token-budget.js";
import type { ConsolidationBudgetStop } from "../../src/intelligence/consolidate.js";

const STORE = "C:/Users/alex/.facthouse";
const S = `--data ${STORE}`;
const RUN: RunScope = { steps: { ...ALL_STEPS }, extractLimit: undefined, choice: "run" };
const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };
const INTEGRATE_ONLY = { copy: false, extract: false, integrate: true };
const RESETS = "2028-01-15T00:00:00.000Z";

const texts = (lines: AfterRunLine[]) => lines.map((l) => l.text);
const commands = (lines: AfterRunLine[]) => texts(lines).filter((t) => t.includes("facthouse consolidate"));
const base = (over: Partial<AfterRunResult> = {}): AfterRunResult => ({
  skipped: false,
  eventsRemaining: 0,
  ...over,
});

const breach = {
  provider: "cli" as const,
  scale: "week" as const,
  used: 40,
  cap: 100,
  resets_at: RESETS,
  unmetered: true,
  refusing: false,
  legacy: false,
};
const REASON = tokenBudgetBreachMessage(breach);
const skip = (step: BudgetStepSkip["step"], reason = REASON): BudgetStepSkip => ({
  step,
  provider: "cli",
  reason,
  resetsAt: RESETS,
});
const stopAt = (step: ConsolidationBudgetStop["step"]): ConsolidationBudgetStop => ({
  stopped: true,
  step,
  provider: "cli",
  scale: "week",
  used: breach.used,
  cap: breach.cap,
  capName: "CLI weekly cap",
  resetsAt: RESETS,
  eventsUnexamined: 3,
  unmetered: true,
});

describe("afterRunLines", () => {
  it("a run that never started says so and offers nothing", () => {
    expect(afterRunLines(null, RUN, STORE)).toEqual([{ kind: "stopped", text: "Stopped before the run started." }]);
  });

  it("a stopped -e run continues with --extract only", () => {
    const lines = afterRunLines(
      base({ aborted: true, eventsRemaining: 3, eventsExamined: 0 }),
      { ...RUN, steps: EXTRACT_ONLY },
      STORE,
    );
    expect(texts(lines)).toEqual([
      "Stopped. 3 line(s) still waiting.",
      `Continue: facthouse consolidate --extract ${S}`,
    ]);
  });

  it("a stopped --limit 500 run that committed 200 lines continues with --limit 300", () => {
    const lines = afterRunLines(
      base({ aborted: true, eventsRemaining: 800, eventsExamined: 200 }),
      { ...RUN, steps: EXTRACT_ONLY, extractLimit: 500 },
      STORE,
    );
    expect(commands(lines)).toEqual([`Continue: facthouse consolidate --extract --limit 300 ${S}`]);
  });

  it("a stopped --limit 3 run that read all 3 continues with --integrate for the pending facts", () => {
    const lines = afterRunLines(
      base({ aborted: true, eventsRemaining: 9, eventsExamined: 3, pendingFacts: 2 }),
      { ...RUN, extractLimit: 3 },
      STORE,
    );
    expect(texts(lines)).toEqual([
      "Stopped. 9 line(s) still waiting and 2 fact(s) still pending integration.",
      `Continue: facthouse consolidate --integrate ${S}`,
    ]);
  });

  it("a stopped -i run names the pending facts, not unread lines", () => {
    const lines = afterRunLines(
      base({ aborted: true, eventsRemaining: 5, pendingFacts: 1 }),
      { ...RUN, steps: INTEGRATE_ONLY },
      STORE,
    );
    expect(texts(lines)).toEqual([
      "Stopped. 1 fact(s) still pending integration.",
      `Continue: facthouse consolidate --integrate ${S}`,
    ]);
  });

  it("an extract budget stop with integrate refused on the same provider: the provider sentence once, no command, no 'next run'", () => {
    const lines = afterRunLines(
      base({ eventsRemaining: 3, budgetStop: stopAt("extract"), budgetSkipped: [skip("integrate")] }),
      RUN,
      STORE,
    );
    const all = texts(lines).join("\n");
    expect(lines.map((l) => l.kind)).toEqual(["budget-stop", "refused"]);
    expect(all.split(REASON).length - 1).toBe(1);
    expect(texts(lines)[1]).toBe("Integrate did not run, so extracted facts stay pending.");
    expect(commands(lines)).toEqual([]);
    expect(all).not.toMatch(/next run|still waiting/);
  });

  it("a budget stop at integrate prints the integrate refusal only", () => {
    const lines = afterRunLines(
      base({ budgetStop: stopAt("integrate"), budgetSkipped: [skip("integrate")] }),
      RUN,
      STORE,
    );
    expect(texts(lines)).toEqual([`Integrate did not run, so extracted facts stay pending. ${REASON}`]);
  });

  it("steps refused for the same reason share one line, and a refusal is not also a busy line", () => {
    const lines = afterRunLines(
      base({
        skipped: true,
        skipReason: "both refused",
        eventsRemaining: 4,
        budgetSkipped: [skip("extract"), skip("integrate")],
      }),
      RUN,
      STORE,
    );
    expect(texts(lines)).toEqual([
      "Extract and integrate did not run, so no lines were examined, the watermark was held and extracted facts stay pending. " +
        REASON,
    ]);
  });

  it("refusals for different reasons keep a line each", () => {
    const lines = afterRunLines(
      base({ skipped: true, budgetSkipped: [skip("extract", "Reason A."), skip("integrate", "Reason B.")] }),
      RUN,
      STORE,
    );
    expect(texts(lines)).toEqual([
      "Extract did not run, so no lines were examined and the watermark was held. Reason A.",
      "Integrate did not run, so extracted facts stay pending. Reason B.",
    ]);
  });

  it("extract refused: no 'still waiting', no retry, no command for the refused step", () => {
    const lines = afterRunLines(
      base({
        eventsRemaining: 5,
        budgetSkipped: [skip("extract")],
        quarantine: { newlyQuarantined: 0, retried: 0, cleared: 0, chunks: 1, lines: 2, retryRequested: false },
      }),
      RUN,
      STORE,
    );
    expect(lines.map((l) => l.kind)).toEqual(["refused"]);
    expect(texts(lines).join("\n")).not.toMatch(/still waiting|Re-read|Continue/);
  });

  it("integrate refused while extract stopped at its cap: the waiting command keeps extract and drops integrate", () => {
    const lines = afterRunLines(
      base({ eventsRemaining: 60, budgetSkipped: [skip("integrate")] }),
      { ...RUN, steps: { copy: false, extract: true, integrate: true } },
      STORE,
    );
    expect(commands(lines)).toEqual([
      AFTER_RUN_PROMPTS.linesWaiting(60, `facthouse consolidate --extract --all ${S}`),
    ]);
  });

  it("a scoped choice is never an extract command: unfinished, then finished with lines left", () => {
    const scoped: RunScope = { ...RUN, extractLimit: 3, choice: "scoped", label: "oldest 3 lines" };
    const unfinished = afterRunLines(base({ aborted: true, eventsRemaining: 5, eventsExamined: 1 }), scoped, STORE);
    expect(texts(unfinished)).toEqual([
      "Stopped. 5 line(s) still waiting.",
      "Your choice (oldest 3 lines) was not finished. Later runs read the oldest waiting lines first, which may go beyond it.",
    ]);
    const finished = afterRunLines(base({ eventsRemaining: 3, eventsExamined: 3 }), scoped, STORE);
    expect(texts(finished)).toEqual([AFTER_RUN_PROMPTS.scopedLeft(3)]);
    expect(commands([...unfinished, ...finished])).toEqual([]);
  });

  it("an 'all history' run with lines waiting offers --all on this store", () => {
    const lines = afterRunLines(
      base({ eventsRemaining: 4 }),
      { ...RUN, extractLimit: null, choice: "all-history" },
      STORE,
    );
    expect(texts(lines)).toEqual([AFTER_RUN_PROMPTS.linesWaiting(4, `facthouse consolidate --all ${S}`)]);
  });

  it("a busy store says why, once", () => {
    const lines = afterRunLines(
      base({ skipped: true, skipReason: "Another consolidation is in progress", eventsRemaining: 7 }),
      RUN,
      STORE,
    );
    expect(lines).toEqual([{ kind: "busy", text: "Another consolidation is in progress" }]);
  });

  it("offers the quarantine retry only when chunks are held and the run did not just retry", () => {
    const q = { newlyQuarantined: 1, retried: 0, cleared: 0, chunks: 1, lines: 3, retryRequested: false };
    const retry = `Re-read quarantined chunks: facthouse consolidate --retry-quarantine ${S}`;
    expect(texts(afterRunLines(base({ quarantine: q }), RUN, STORE))).toEqual([retry]);
    expect(texts(afterRunLines(base({ quarantine: { ...q, retryRequested: true } }), RUN, STORE))).toEqual([]);
    expect(texts(afterRunLines(base({ quarantine: { ...q, chunks: 0 } }), RUN, STORE))).toEqual([]);
    expect(texts(afterRunLines(base({ quarantine: q }), { ...RUN, steps: INTEGRATE_ONLY }, STORE))).toEqual([]);
  });

  it("a degraded run with nothing taking over waits for the cause before continuing", () => {
    const lines = afterRunLines(base({ eventsRemaining: 4, extractionDegraded: true }), RUN, STORE);
    expect(texts(lines)).toEqual([
      AFTER_RUN_PROMPTS.degraded,
      `Once the cause above is fixed, continue: facthouse consolidate ${S}`,
    ]);
  });
});

describe("createMomentLog", () => {
  const waiting = (n: number): AfterRunLine[] => [{ kind: "waiting", text: `${n} line(s) still waiting` }];
  const refusal = (text: string): AfterRunLine[] => [{ kind: "refused", text }];

  it("logs a changing waiting count once, a new refusal, and a refusal after an empty run", () => {
    const written: string[] = [];
    const log = createMomentLog((t) => written.push(t));
    log(waiting(50));
    log(waiting(40));
    expect(written).toEqual(["50 line(s) still waiting"]);
    log(refusal("Extract did not run."));
    log(refusal("Extract did not run."));
    expect(written).toHaveLength(2);
    // A refusal for another step is a different message.
    log(refusal("Integrate did not run."));
    expect(written).toHaveLength(3);
    log([]);
    log(refusal("Integrate did not run."));
    expect(written).toHaveLength(4);
  });
});

describe("consolidate prints the owner's lines on both exits, --json included", () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /**
   * The real `facthouse consolidate --json` in this process (run.ts runs
   * main() on import), stopped the way Ctrl+C does (its SIGINT listener) while
   * a fake `claude` hangs on the first call.
   */
  it("a stopped --json run: the after-run lines on stderr, the partial with aborted on stdout, exit 130", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "fh-after-run-"));
    const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
    const { applySchema } = await import("../../src/db/schema.js");
    const { insertEvent } = await import("../../src/db/sessions.js");
    const { DEFAULT_CONFIG } = await import("../../src/types/config.js");
    const { withoutStoreEnv } = await import("../helpers/cli-env.js");
    const store = path.join(dir, "store");
    mkdirSync(store, { recursive: true });
    const marker = path.join(dir, "started");
    const hang = path.join(dir, "hang.cjs");
    writeFileSync(
      hang,
      `const fs = require("fs");\nif (fs.existsSync(${JSON.stringify(marker)})) process.exit(3);\n` +
        `fs.writeFileSync(${JSON.stringify(marker)}, "1");\nsetInterval(() => {}, 1000);\n`,
    );
    const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    config.extraction = { ...config.extraction, enabled: true, batch_size: 1, max_content_length: 64 };
    config.intelligence = { ...config.intelligence, provider: "cli", cli: { ...(config.intelligence?.cli ?? {}), command: [process.execPath, hang] } };
    config.sources = [];
    writeFileSync(path.join(store, "config.json"), JSON.stringify(config, null, 2));
    const db = openDatabase(path.join(store, "memory.db"));
    await applySchema(db);
    for (let i = 0; i < 2; i++) {
      await insertEvent(db, { client_session_id: "conv-alex", event_type: "message", role: "user", content: `${i + 1} The user prefers oat milk at Acme` });
    }
    await closeDatabase(db);

    const saved = { argv: process.argv, env: { ...process.env } };
    const env = withoutStoreEnv();
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env, { HOME: dir, USERPROFILE: dir, FACTHOUSE_PROVIDER: "cli" });
    process.argv = [process.execPath, "facthouse", "consolidate", "-e", "--json", "--data", store];
    const err: string[] = [];
    const out: string[] = [];
    let exited: (code: number) => void = () => {};
    const exit = new Promise<number>((resolve) => (exited = resolve));
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exited(code ?? 0);
      return undefined as never;
    }) as never);
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    const before = new Set(process.listeners("SIGINT"));
    try {
      vi.resetModules();
      await import("../../src/cli/run.js");
      const deadline = Date.now() + 30_000;
      while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(existsSync(marker)).toBe(true);
      const ctrlC = process.listeners("SIGINT").filter((l) => !before.has(l)).at(-1);
      expect(ctrlC).toBeDefined();
      (ctrlC as () => void)();
      const code = await Promise.race([exit, new Promise<number>((r) => setTimeout(() => r(-1), 20_000))]);
      expect(code, err.join("\n")).toBe(130);
    } finally {
      process.argv = saved.argv;
      for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k];
      Object.assign(process.env, saved.env);
    }
    expect(err, err.join("\n")).toContain("[facthouse] Stopped. 2 line(s) still waiting.");
    expect(err.some((l) => l.startsWith("[facthouse] Continue: facthouse consolidate --extract --data "))).toBe(true);
    const json = out.filter((l) => l.trim().startsWith("{"));
    expect(json, out.join("\n")).toHaveLength(1);
    expect(JSON.parse(json[0])).toMatchObject({ aborted: true, eventsRemaining: 2, eventsExamined: 0 });
  }, 60_000);
});
