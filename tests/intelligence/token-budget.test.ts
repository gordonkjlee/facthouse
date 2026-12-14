import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import type { StoredIntelligenceRun } from "../../src/intelligence/usage.js";
import {
  parseTokenCount,
  parseTokenBudget,
  formatTokenCount,
  evaluateTokenBudget,
  verdictForProvider,
  billedProviderName,
  billedCapName,
  forBilledProvider,
  formatResetAt,
  tokenBudgetUsageLead,
  breachForProvider,
  formatBudgetStopLine,
  stageIsUnmetered,
  tokenBudgetBreachMessage,
  TOKEN_BUDGET_HOW_TO,
  TOKEN_BUDGET_HOW_TO_SET,
  TokenBudgetError,
} from "../../src/intelligence/token-budget.js";

const NOW = new Date("2026-08-29T12:00:00.000Z");

function run(opts: {
  id?: string;
  createdAt?: string;
  provider?: string;
  tokens?: number;
  unmetered?: boolean;
  trigger?: string;
}): StoredIntelligenceRun {
  const provider = opts.provider ?? "cli";
  const stage = opts.unmetered
    ? { provider, model: "haiku", calls: 1, elapsed_ms: 5 }
    : {
        provider,
        model: "haiku",
        calls: 1,
        elapsed_ms: 5,
        input_tokens: opts.tokens ?? 100,
        output_tokens: 0,
      };
  return {
    id: opts.id ?? "r1",
    kind: "consolidate",
    consolidation_id: null,
    created_at: opts.createdAt ?? NOW.toISOString(),
    usage: {
      calls: 1,
      elapsed_ms: 5,
      stages: { extract: stage },
      ...(opts.unmetered
        ? {}
        : { input_tokens: opts.tokens ?? 100, output_tokens: 0 }),
    },
    trigger: opts.trigger ?? "mcp",
  };
}

describe("parseTokenCount", () => {
  it("parses k M G suffixes", () => {
    expect(parseTokenCount("500k")).toBe(500_000);
    expect(parseTokenCount("10M")).toBe(10_000_000);
    expect(parseTokenCount("1G")).toBe(1_000_000_000);
    expect(parseTokenCount(250)).toBe(250);
  });

  it("rejects disk units rather than treating them as tokens", () => {
    expect(() => parseTokenCount("2GB")).toThrow(TokenBudgetError);
    expect(() => parseTokenCount("2GB")).toThrow(/not disk units/);
    expect(() => parseTokenCount("512MB")).toThrow(TokenBudgetError);
  });
});

describe("parseTokenBudget", () => {
  it("treats omit as unlimited", () => {
    expect(parseTokenBudget(null)).toBeNull();
    expect(parseTokenBudget(undefined)).toBeNull();
    expect(parseTokenBudget("")).toBeNull();
    expect(parseTokenBudget({})).toBeNull();
  });

  it("parses per-provider stacked windows", () => {
    expect(parseTokenBudget({ cli: { hour: "500k", week: "10M" } })).toEqual({
      cli: { hour: 500_000, week: 10_000_000 },
    });
  });

  it("rejects a bare string", () => {
    expect(() => parseTokenBudget("2M")).toThrow(/token_budget/);
    expect(() => parseTokenBudget("2M")).toThrow(/cli/);
  });

  it("rejects disk units on a window value", () => {
    expect(() => parseTokenBudget({ cli: { week: "2GB" } })).toThrow(
      /not disk units/,
    );
  });

  it("ignores http — local intelligence is not billed", () => {
    expect(parseTokenBudget({ http: { week: "10M" } })).toBeNull();
    expect(
      parseTokenBudget({ http: { week: "10M" }, cli: { week: "10M" } }),
    ).toEqual({ cli: { week: 10_000_000 } });
  });

  it("rejects unknown provider keys", () => {
    expect(() => parseTokenBudget({ ollama: { week: "10M" } })).toThrow(
      /token_budget/,
    );
  });
});

describe("provider copy", () => {
  it("says CLI rather than cli", () => {
    expect(billedProviderName("cli")).toBe("CLI");
    expect(forBilledProvider("cli")).toBe("for the CLI");
    expect(forBilledProvider("sampling")).toBe("for sampling");
  });
});

describe("formatTokenCount", () => {
  it("uses the same suffixes the config accepts", () => {
    expect(formatTokenCount(10_000_000)).toBe("10M");
    expect(formatTokenCount(8_000_000)).toBe("8M");
    expect(formatTokenCount(2_000_000)).toBe("2M");
    expect(formatTokenCount(7_976_000)).toBe("7.98M");
    expect(formatTokenCount(500_000)).toBe("500k");
  });

  it("leads with used and remaining, then when the window refills", () => {
    expect(billedCapName("cli", "week")).toBe("CLI weekly cap");
    const reset = "2026-09-05T12:00:00.000Z";
    expect(
      tokenBudgetUsageLead({
        provider: "cli",
        scale: "week",
        used: 2_024_000,
        remaining: 7_976_000,
        cap: 10_000_000,
        resets_at: reset,
        now: NOW,
      }),
    ).toEqual({
      lead: "2.02M used · 7.98M remaining",
      detail: "10M CLI weekly cap · resets 5 Sept",
    });
  });

  it("shows the UTC clock only when reset is within 36 hours", () => {
    const reset = "2026-09-05T12:00:00.000Z";
    expect(formatResetAt(reset, NOW)).toBe("5 Sept");
    expect(formatResetAt(reset, new Date("2026-09-04T09:07:00.000Z"))).toBe(
      "5 Sept, 12:00",
    );
  });
});

describe("evaluateTokenBudget", () => {
  const week100 = parseTokenBudget({ cli: { week: "100" } });

  it("skips when a set window is at cap", () => {
    const report = evaluateTokenBudget(
      [run({ tokens: 100 })],
      week100,
      NOW,
    );
    const verdict = verdictForProvider(report, "cli");
    expect(verdict.skip).toBe(true);
    expect(verdict.reason).toMatch(/CLI/);
    expect(verdict.reason).toMatch(/last 7 days/);
    expect(verdict.reason).toMatch(/100/);
    expect(report.providers.cli?.windows[0]?.remaining).toBe(0);
    expect(breachForProvider(report, "cli")).toMatchObject({
      provider: "cli",
      scale: "week",
      used: 100,
      cap: 100,
      unmetered: false,
    });
    expect(breachForProvider(report, "http")).toBeNull();
  });

  it("requires every set window to pass", () => {
    const budget = parseTokenBudget({
      cli: { hour: "1000000", week: "100" },
    });
    const twoHoursAgo = new Date(NOW.getTime() - 2 * 60 * 60 * 1000).toISOString();
    const report = evaluateTokenBudget(
      [run({ tokens: 100, createdAt: twoHoursAgo })],
      budget,
      NOW,
    );
    expect(verdictForProvider(report, "cli").skip).toBe(true);
  });

  it("leaves unset scales unlimited", () => {
    const report = evaluateTokenBudget(
      [run({ tokens: 1000 })],
      parseTokenBudget({ cli: { week: "10000" } }),
      NOW,
    );
    expect(verdictForProvider(report, "cli").skip).toBe(false);
    expect(report.providers.cli?.windows).toHaveLength(1);
  });

  it("is unlimited when token_budget is unset", () => {
    const report = evaluateTokenBudget([run({ tokens: 9_000_000_000 })], null, NOW);
    expect(verdictForProvider(report, "cli").skip).toBe(false);
    expect(report.how_to).toBe(TOKEN_BUDGET_HOW_TO);
    expect(report.how_to).toContain('"week": "10M"');
  });

  it("fails closed on unmetered billed work in the window", () => {
    const report = evaluateTokenBudget(
      [run({ unmetered: true })],
      week100,
      NOW,
    );
    const verdict = verdictForProvider(report, "cli");
    expect(verdict.skip).toBe(true);
    expect(verdict.reason).toMatch(/recorded a billed CLI call without a token count/);
    expect(report.providers.cli?.unmetered).toBe(true);
    expect(report.providers.cli?.windows[0]?.used).toBe(0);
  });

  it("does not treat heuristic rows as billed", () => {
    const report = evaluateTokenBudget(
      [run({ unmetered: true, provider: "heuristic" })],
      week100,
      NOW,
    );
    expect(verdictForProvider(report, "cli").skip).toBe(false);
  });

  it("does not add http usage to the cli pot", () => {
    const report = evaluateTokenBudget(
      [
        run({ id: "http", provider: "http", tokens: 10_000 }),
        run({ id: "cli", tokens: 100 }),
      ],
      week100,
      NOW,
    );
    expect(report.providers.cli?.windows[0]?.used).toBe(100);
    expect(verdictForProvider(report, "cli").skip).toBe(true);
    expect(verdictForProvider(report, "http").skip).toBe(false);
  });

  it("drops usage older than the rolling window", () => {
    const eightDaysAgo = new Date(
      NOW.getTime() - 8 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const report = evaluateTokenBudget(
      [run({ tokens: 100, createdAt: eightDaysAgo })],
      week100,
      NOW,
    );
    expect(verdictForProvider(report, "cli").skip).toBe(false);
    expect(report.providers.cli?.windows[0]?.used).toBe(0);
  });

  it("sums both agents onto one provider pot", () => {
    const report = evaluateTokenBudget(
      [
        run({ id: "a", tokens: 40, trigger: "mcp" }),
        run({ id: "b", tokens: 60, trigger: "cli" }),
      ],
      week100,
      NOW,
    );
    expect(report.providers.cli?.windows[0]?.used).toBe(100);
    expect(verdictForProvider(report, "cli").skip).toBe(true);
  });

  it("points remaining at the same helper the gate uses", () => {
    const report = evaluateTokenBudget(
      [run({ tokens: 1_000_000 })],
      parseTokenBudget({ cli: { week: "10M" } }),
      NOW,
    );
    expect(report.providers.cli?.windows[0]?.remaining).toBe(9_000_000);
    // A window with room has no reset: resets_at is when a window at its cap is under it again.
    expect(report.providers.cli?.windows[0]?.resets_at).toBeNull();
    expect(report.how_to).toBe(TOKEN_BUDGET_HOW_TO_SET);
    expect(report.tightest?.provider).toBe("cli");
    expect(report.tightest?.scale).toBe("week");
  });
});

describe("token-budget module", () => {
  it("does not import parseDiskBudget", () => {
    const src = readFileSync(
      fileURLToPath(new URL("../../src/intelligence/token-budget.ts", import.meta.url)),
      "utf8",
    );
    expect(src).not.toMatch(/from ["'][^"']*disk-budget/);
  });
});

describe("the breach (one rule, per provider)", () => {
  const H = 60 * 60 * 1000;
  const D = 24 * H;
  const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
  const stored = (id: string, createdAt: string, stages: Record<string, Record<string, unknown>>): StoredIntelligenceRun =>
    ({ id, kind: "consolidate", consolidation_id: null, created_at: createdAt, usage: { calls: 1, elapsed_ms: 1, stages } }) as unknown as StoredIntelligenceRun;
  const cliTokens = (n: number) => ({ provider: "cli", calls: 1, elapsed_ms: 1, input_tokens: n, output_tokens: 0 });
  const cliUncounted = { provider: "cli", calls: 1, elapsed_ms: 1, uncounted: 1 };

  it("judges a stage by its uncounted key, else by the legacy rule", () => {
    expect(stageIsUnmetered({ provider: "cli", calls: 1, elapsed_ms: 1, uncounted: 1 })).toBe(true);
    expect(stageIsUnmetered({ provider: "cli", calls: 1, elapsed_ms: 1, input_tokens: 5, uncounted: 1 })).toBe(true);
    expect(stageIsUnmetered({ provider: "cli", calls: 1, elapsed_ms: 1, input_tokens: 5 })).toBe(false);
    expect(stageIsUnmetered({ provider: "sampling", calls: 1, elapsed_ms: 1 })).toBe(true);
    expect(stageIsUnmetered({ provider: "cli", calls: 0, elapsed_ms: 0 })).toBe(false);
  });

  it("resets_at walks oldest rows out until the window is under its cap", () => {
    const report = evaluateTokenBudget(
      [stored("a", at(6 * D), { extract: cliTokens(60) }), stored("b", at(5 * D), { extract: cliTokens(60) }), stored("c", at(D), { extract: cliTokens(60) })],
      parseTokenBudget({ cli: { week: "100" } }),
      NOW,
    );
    // 180 ≥ 100; dropping a → 120, still over; dropping b → 60 < 100.
    expect(report.providers.cli!.windows[0]!.resets_at).toBe(new Date(NOW.getTime() - 5 * D + 7 * D).toISOString());
  });

  it("counts only this provider's stages and tokens in a mixed row", () => {
    const report = evaluateTokenBudget(
      [stored("m", at(H), { extract: cliTokens(50), reconcile: { provider: "sampling", calls: 1, elapsed_ms: 1 } })],
      parseTokenBudget({ cli: { week: "100" }, sampling: { week: "100" } }),
      NOW,
    );
    expect(report.providers.cli!.windows[0]!.used).toBe(50);
    expect(report.providers.cli!.unmetered).toBe(false);
    expect(report.providers.sampling!.windows[0]!.used).toBe(0);
    expect(report.providers.sampling!.unmetered).toBe(true);
  });

  it("an unmetered row outside the provider's longest window does not count", () => {
    const report = evaluateTokenBudget(
      [stored("old", at(10 * D), { extract: cliUncounted })],
      parseTokenBudget({ cli: { day: "100", week: "1000" } }),
      NOW,
    );
    expect(report.providers.cli!.unmetered).toBe(false);
    expect(report.providers.cli!.unmetered_until).toBeNull();
    expect(breachForProvider(report, "cli")).toBeNull();
  });

  it("unmetered_until is the newest unmetered row plus the longest window", () => {
    const report = evaluateTokenBudget(
      [stored("u1", at(3 * D), { extract: cliUncounted }), stored("u2", at(D), { extract: cliUncounted })],
      parseTokenBudget({ cli: { hour: "100", week: "1000" } }),
      NOW,
    );
    const breach = breachForProvider(report, "cli")!;
    expect(breach.unmetered).toBe(true);
    expect(breach.refusing).toBe(false);
    expect(breach.scale).toBe("week");
    expect(breach.resets_at).toBe(new Date(NOW.getTime() - D + 7 * D).toISOString());
  });

  it("the governing window is the refusing one that clears last; resets_at is the latest of all", () => {
    const report = evaluateTokenBudget(
      [stored("old", at(5 * D), { extract: cliTokens(300) }), stored("new", at(2 * H), { extract: cliTokens(50) })],
      parseTokenBudget({ cli: { day: "40", week: "100" } }),
      NOW,
    );
    const breach = breachForProvider(report, "cli")!;
    expect(breach.scale).toBe("week");
    expect(breach.used).toBe(350);
    expect(breach.resets_at).toBe(new Date(NOW.getTime() - 5 * D + 7 * D).toISOString());
  });

  it("a refusing window that outlasts unmetered_until sets the date and governs", () => {
    const report = evaluateTokenBudget(
      [stored("u", at(6.5 * D), { extract: cliUncounted }), stored("d", at(H), { extract: cliTokens(40) })],
      parseTokenBudget({ cli: { day: "40", week: "1000" } }),
      NOW,
    );
    const breach = breachForProvider(report, "cli")!;
    expect(breach).toMatchObject({ scale: "day", used: 40, cap: 40, unmetered: true, refusing: true });
    expect(breach.resets_at).toBe(new Date(NOW.getTime() - H + D).toISOString());
  });

  it("the wording follows the newest unmetered row (legacy or not)", () => {
    const budget = parseTokenBudget({ cli: { week: "1000" } });
    const legacyRow = stored("l", at(D), { extract: { provider: "cli", calls: 1, elapsed_ms: 1 } });
    const newRow = stored("n", at(6 * D), { extract: cliUncounted });
    expect(verdictForProvider(evaluateTokenBudget([newRow, legacyRow], budget, NOW), "cli").reason).toMatch(
      /^Facthouse recorded a billed CLI call without a token count, so the CLI token budget cannot be checked\./,
    );
    const newer = stored("n2", at(H), { extract: cliUncounted });
    expect(verdictForProvider(evaluateTokenBudget([legacyRow, newer], budget, NOW), "cli").reason).toMatch(
      /^Facthouse made a billed CLI call that reported no token count/,
    );
  });

  it("three sentences: refusing only, unmetered only, both — no step, no command", () => {
    const base = { provider: "cli" as const, scale: "week" as const, used: 120, cap: 100, resets_at: new Date(NOW.getTime() + 3 * D).toISOString(), legacy: false };
    const when = formatResetAt(base.resets_at, NOW);
    expect(tokenBudgetBreachMessage({ ...base, unmetered: false, refusing: true }, NOW)).toBe(
      `Billed CLI calls are at the token budget (120 of 100 in the last 7 days) until ${when}. Raise or remove intelligence.token_budget.cli to go on sooner.`,
    );
    expect(tokenBudgetBreachMessage({ ...base, used: 0, unmetered: true, refusing: false }, NOW)).toBe(
      `Facthouse made a billed CLI call that reported no token count, so the CLI token budget cannot be checked. Billed CLI calls are refused until ${when}, when that call leaves the last 7 days, or until you remove intelligence.token_budget.cli.`,
    );
    expect(tokenBudgetBreachMessage({ ...base, unmetered: true, refusing: true, legacy: true }, NOW)).toBe(
      `Facthouse recorded a billed CLI call without a token count, and billed CLI calls are also at the token budget (120 of 100 in the last 7 days). They are refused until ${when}, or until you remove intelligence.token_budget.cli.`,
    );
  });
});
