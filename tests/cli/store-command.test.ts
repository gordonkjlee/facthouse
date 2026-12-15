/**
 * A printed command that works on a store names that store.
 *
 * Without `--data` the line resolves its own store (FACTHOUSE_DATA, then the
 * nearest `.facthouse`, then the home store). A resume printed by a run on one
 * store and typed from the home folder would spend model calls on another.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { storeCommand } from "../../src/identity.js";
import { INIT_PROMPTS } from "../../src/cli/init-knobs.js";
import { formatPrune, formatStats, retryQuarantineCommand } from "../../src/cli/query.js";
import { afterRunLines, type AfterRunResult, type RunScope } from "../../src/cli/after-run.js";
import { ALL_STEPS } from "../../src/intelligence/steps.js";

const RUN: RunScope = { steps: { ...ALL_STEPS }, extractLimit: undefined, choice: "run" };

/** The after-run owner's command line for `result` on the spaced store. */
function ownerCommand(result: AfterRunResult, scope: RunScope = RUN): string {
  const lines = afterRunLines(result, scope, SPACED).filter((l) => /\bfacthouse /.test(l.text));
  expect(lines.length, JSON.stringify(result)).toBe(1);
  return lines[0].text;
}

const SPACED = "C:/Users/alex/.facthouse trial";
const NAMED = `--data "${SPACED}"`;

const STATS_WITH_RECLAIM = {
  facts: { active_latest: 4, total: 4 },
  entities: 0,
  domains: 1,
  consolidations: 1,
  domain_distribution: [],
  embeddings: [],
  events: { count: 40, bytes: 40_000, reclaimable: { events: 5, bytes: 5_000 } },
  extract: { watermark: 40, unextracted_events: 0 },
  pending_facts: 0,
  intelligence: {
    last_24h: { calls: 0, elapsed_ms: 0, by_stage: {}, by_provider: {} },
    all_time: { calls: 0, elapsed_ms: 0, by_stage: {}, by_provider: {} },
    recent: [],
  },
} as unknown as Parameters<typeof formatStats>[0];

/** Only the fields formatStats reads for the reclaim line; the rest stay empty. */
function reclaimableStats(): Parameters<typeof formatStats>[0] {
  return STATS_WITH_RECLAIM;
}

describe("storeCommand", () => {
  it("appends the store, with forward slashes, quoted when it has a space", () => {
    expect(storeCommand("consolidate --all", "C:\\Users\\alex\\.facthouse")).toBe(
      "facthouse consolidate --all --data C:/Users/alex/.facthouse",
    );
    expect(storeCommand("consolidate", SPACED)).toBe(`facthouse consolidate ${NAMED}`);
  });
});

describe("every printed store command names its store", () => {
  const messages: Record<string, string> = {
    afterRunStopped: ownerCommand({ aborted: true, skipped: false, eventsRemaining: 5, eventsExamined: 0 }),
    afterRunStoppedIntegrate: ownerCommand(
      { aborted: true, skipped: false, eventsRemaining: 0, eventsExamined: 0, pendingFacts: 2 },
      { ...RUN, steps: { copy: false, extract: false, integrate: true } },
    ),
    afterRunDegraded: ownerCommand({ skipped: false, eventsRemaining: 5, extractionDegraded: true }),
    afterRunWaiting: ownerCommand({ skipped: false, eventsRemaining: 7 }),
    afterRunQuarantine: ownerCommand({
      skipped: false,
      eventsRemaining: 0,
      quarantine: { newlyQuarantined: 1, retried: 0, cleared: 0, chunks: 1, lines: 3, retryRequested: false },
    }),
    copyNext: INIT_PROMPTS.copyNext(SPACED),
    semanticBackfill: INIT_PROMPTS.semanticBackfill(SPACED),
    retryQuarantine: retryQuarantineCommand(SPACED),
    historicExtract: INIT_PROMPTS.historicExtract(9, SPACED),
    existingConfig: INIT_PROMPTS.existingConfig(SPACED),
    webExisting: INIT_PROMPTS.webExisting(SPACED),
    statsPrune: formatStats(reclaimableStats(), SPACED),
    prune: formatPrune({ events: 3, bytes: 2048 }, false, 20, false, SPACED),
    pruneApplied: formatPrune({ events: 3, bytes: 2048 }, true, 20, false, SPACED),
  };
  for (const [name, text] of Object.entries(messages)) {
    it(name, () => {
      expect(text).toMatch(/facthouse (consolidate|settings|prune)/);
      expect(text).toContain(NAMED);
    });
  }

  it("every wait tip that shows a command names the store", () => {
    const withCommand = INIT_PROMPTS.waitTips(SPACED, { integrate: true }).filter((t) => /\bfacthouse /.test(t));
    expect(withCommand.length).toBeGreaterThan(0);
    for (const tip of withCommand) expect(tip).toContain(NAMED);
  });

  it("Stopped with nothing waiting prints no command", () => {
    const lines = afterRunLines({ aborted: true, skipped: false, eventsRemaining: 0, eventsExamined: 0 }, RUN, SPACED);
    expect(lines.map((l) => l.text)).toEqual(["Stopped."]);
  });
});

/**
 * Guard for the next message: a non-comment line that prints a store verb
 * (`${CLI_NAME} <verb>` or a literal `facthouse <verb>`, anywhere in the line)
 * must build it with storeCommand, or name the folder with cliDataArg. The
 * allowlist is lines that need no store or cannot know it yet, each with why.
 */
const STORE_VERBS = "consolidate|prune|settings|stats|inspect|search|notify|record|init";
const PRINTED = new RegExp(`(\\$\\{CLI_NAME\\}|\\bfacthouse) (${STORE_VERBS})\\b`);
const ALLOWED: ReadonlyArray<[file: string, contains: string, why: string]> = [
  ["cli/init-knobs.ts", "pipe into ${CLI_NAME} record", "hook wiring recipe, not a pasteable line"],
  ["cli/init-knobs.ts", "${CLI_NAME} init on a terminal, pick copy", "how a store starts: none exists yet"],
  ["cli/init-knobs.ts", "Run ${CLI_NAME} init first", "the store does not exist yet"],
  ["cli/listings.ts", "facthouse init. Request update", "operator note about the README"],
  ["cli/web.ts", "SETTINGS_WEB_TITLE", "page title"],
  ["config.ts", "run facthouse settings to rewrite it", "legacy-key notice; loadConfig's parser has no folder (follow-up)"],
  ["db/disk-budget.ts", "facthouse prune --apply --vacuum.", "can reach MCP tool output, which must name no command (follow-up)"],
  ["intelligence/routing-view.ts", "run ${CLI_NAME} settings on a terminal", "inspect view text; no folder in the view (follow-up)"],
  ["intelligence/steps.ts", "`facthouse notify ", "moment table documentation"],
];

describe("no printed store command bypasses storeCommand", () => {
  const root = path.resolve(__dirname, "../../src");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith(".ts")) files.push(full);
    }
  };
  walk(root);

  it("finds the source files", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("names the store in every printed store command", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const rel = path.relative(root, file).replace(/\\/g, "/");
      readFileSync(file, "utf8")
        .split(/\r?\n/)
        .forEach((line, i) => {
          const code = line.trim();
          if (code.startsWith("//") || code.startsWith("/*") || /^\*(\s|\/|$)/.test(code)) return;
          if (!PRINTED.test(line)) return;
          if (/storeCommand\(|cliDataArg\(|Usage: /.test(line)) return;
          if (ALLOWED.some(([f, c]) => rel === f && line.includes(c))) return;
          offenders.push(`${rel}:${i + 1}`);
        });
    }
    expect(offenders).toEqual([]);
  });

  it("catches a bare command in the middle of a string", () => {
    expect(PRINTED.test('"  N  not now — later: facthouse consolidate --all"')).toBe(true);
    expect(PRINTED.test("`Run ${CLI_NAME} prune --apply`")).toBe(true);
  });
});
