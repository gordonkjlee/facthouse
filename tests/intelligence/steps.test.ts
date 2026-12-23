/**
 * The vocabulary table. Copy, extract, integrate; consolidate; moments.
 * One definition, so these tests pin the public meaning of each flag and
 * each moment rather than re-deriving it in three places.
 */

import { describe, it, expect } from "vitest";
import {
  ALL_STEPS,
  EXTRACT_CAP_EVENTS,
  MOMENTS,
  MOMENT_POLICY,
  NOTIFIABLE_MOMENTS,
  isMoment,
  isNotifiableMoment,
  pipelineWhenMarkdown,
  stepsFromFlags,
  consolidateFlags,
} from "../../src/intelligence/steps.js";
import { DEFAULT_CONFIG } from "../../src/types/config.js";
import { THRESHOLD_MIN_INTERVAL_MS } from "../../src/scheduler.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

describe("stepsFromFlags", () => {
  it("no flags means every step", () => {
    expect(stepsFromFlags({})).toEqual({ copy: true, extract: true, integrate: true });
    expect(stepsFromFlags({ copy: false, extract: false, integrate: false })).toEqual(
      ALL_STEPS,
    );
  });

  it("named steps run and unnamed steps are skipped", () => {
    expect(stepsFromFlags({ copy: true })).toEqual({
      copy: true,
      extract: false,
      integrate: false,
    });
    expect(stepsFromFlags({ integrate: true })).toEqual({
      copy: false,
      extract: false,
      integrate: true,
    });
    expect(stepsFromFlags({ copy: true, extract: true })).toEqual({
      copy: true,
      extract: true,
      integrate: false,
    });
  });

  it("returns a fresh object, never the frozen ALL_STEPS", () => {
    const steps = stepsFromFlags({});
    expect(steps).not.toBe(ALL_STEPS);
    steps.copy = false;
    expect(ALL_STEPS.copy).toBe(true);
  });
});

describe("moments", () => {
  it("are the consolidation.triggers vocabulary", () => {
    expect([...MOMENTS]).toEqual([
      "session_start",
      "threshold",
      "compaction",
      "manual",
    ]);
    for (const m of MOMENTS) expect(isMoment(m)).toBe(true);
    // Retired: nothing runs at exit (fix/shutdown-on-client-close).
    expect(isMoment("shutdown")).toBe(false);
    expect(isMoment("tick")).toBe(false);
    expect(isMoment("flush")).toBe(false);
  });

  it("only threshold and compaction can be sent from another process", () => {
    expect([...NOTIFIABLE_MOMENTS]).toEqual(["threshold", "compaction"]);
    expect(isNotifiableMoment("compaction")).toBe(true);
    expect(isNotifiableMoment("shutdown")).toBe(false);
    expect(isNotifiableMoment("manual")).toBe(false);
  });

  it("threshold is the only gated moment and the only extract-only one", () => {
    expect(MOMENT_POLICY.threshold).toEqual({
      steps: { copy: false, extract: true, integrate: false },
      force: false,
    });
    for (const m of MOMENTS) {
      if (m === "threshold") continue;
      expect(MOMENT_POLICY[m].force).toBe(true);
    }
  });

  it("compaction, session start and manual run everything; no moment runs at exit", () => {
    expect(MOMENT_POLICY.compaction.steps).toEqual(ALL_STEPS);
    expect(MOMENT_POLICY.session_start.steps).toEqual(ALL_STEPS);
    expect(MOMENT_POLICY.manual.steps).toEqual(ALL_STEPS);
    expect(Object.keys(MOMENT_POLICY).sort()).toEqual([...MOMENTS].sort());
    expect(Object.keys(MOMENT_POLICY)).not.toContain("shutdown");
  });

  it("the extract cap is the documented 50 lines", () => {
    expect(EXTRACT_CAP_EVENTS).toBe(50);
  });

  it("the public when-table is MOMENT_POLICY plus read-time copy", () => {
    const table = pipelineWhenMarkdown();
    const cap = `cap ${EXTRACT_CAP_EVENTS}`;
    expect(table).toContain("**Automatic**");
    expect(table).toContain("**Callable**");
    expect(table).toContain("| Facthouse MCP server starts | yes |");
    expect(table).toContain(
      "| A Facthouse tool or resource is called | yes, if sources named and JSONL grew | no | no |",
    );
    // A client closing the connection starts no integrate (measured,
    // fix/shutdown-on-client-close): of the automatic rows, only the server
    // starting integrates.
    const automatic = table.slice(table.indexOf("**Automatic**"), table.indexOf("**Callable**"));
    const rows = automatic.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| When"));
    expect(rows.length).toBeGreaterThan(0);
    const integrating = rows.filter((l) => l.trimEnd().endsWith("| yes |")).map((l) => l.split(" | ")[0]);
    expect(integrating).toEqual(["| Facthouse MCP server starts"]);
    expect(table).toContain("`consolidate`");
    expect(table).toContain("Caller waits.");
    expect(table).toContain("recommended PreCompact; we do not install");
    expect(table).not.toContain("`record`");
    expect(table).toContain(
      `| \`facthouse notify threshold\` | Other process. Does not wait. Not a copy-store hook. | no | yes, if due (${cap}) | no |`,
    );
    expect(MOMENT_POLICY.session_start.steps).toEqual(ALL_STEPS);
    expect(MOMENT_POLICY.manual.steps).toEqual(MOMENT_POLICY.compaction.steps);
  });
});

describe("public when-table", () => {
  it("README includes the generated grid and the due-rule numbers", () => {
    const readme = readFileSync(
      path.resolve(fileURLToPath(new URL("../../README.md", import.meta.url))),
      "utf-8",
    ).replace(/\r\n/g, "\n");
    expect(readme).toContain(pipelineWhenMarkdown());
    // Nor may the prose: no sentence puts an integrate beside an exit, and
    // it says what waits at close is integrated at the next start.
    const sentences = readme.split("\n").flatMap((line) => line.split(/(?<=[.!?])\s+/));
    const exitIntegrate = sentences.filter((x) => /\bintegrat/i.test(x) && /\bexits?\b/i.test(x));
    expect(exitIntegrate).toEqual([]);
    expect(readme).toContain("Nothing new starts when the assistant's tool closes the connection");
    expect(readme).toContain("integrated the next time Facthouse starts");
    // A run under way finishes only if the tool lets it: say so, not "it finishes".
    expect(readme).toContain("the tool may stop the server within seconds of closing");
    expect(readme).not.toContain("a run already under way finishes");
    expect(readme).toContain(
      `${DEFAULT_CONFIG.consolidation.threshold} unexamined lines`,
    );
    expect(THRESHOLD_MIN_INTERVAL_MS).toBe(120_000);
    expect(readme).toContain("two minutes");
    expect(readme).toContain("same three steps as `consolidate`");
  });
});

describe("consolidateFlags", () => {
  /** Parse printed flags the way `facthouse consolidate` does (long and short forms). */
  function parse(flags: string) {
    const words = flags.trim().split(/\s+/).filter(Boolean);
    const named = {
      copy: words.includes("--copy"),
      extract: words.includes("--extract"),
      integrate: words.includes("--integrate"),
    };
    const at = words.indexOf("--limit");
    const limit = words.includes("--all") ? null : at >= 0 ? Number(words[at + 1]) : undefined;
    return { steps: stepsFromFlags(named), limit };
  }

  it("is the inverse of stepsFromFlags for every step set and limit", () => {
    for (const copy of [false, true]) {
      for (const extract of [false, true]) {
        for (const integrate of [false, true]) {
          const named = { copy, extract, integrate };
          const steps = stepsFromFlags(named);
          for (const limit of [undefined, null, 300]) {
            const back = parse(consolidateFlags(steps, limit));
            expect(back.steps, `${JSON.stringify(named)} ${limit}`).toEqual(steps);
            // A limit only means something with extract.
            expect(back.limit).toBe(steps.extract ? limit : undefined);
          }
        }
      }
    }
  });

  it("all three steps print no step flags; others print in pipeline order", () => {
    expect(consolidateFlags({ ...ALL_STEPS }, undefined)).toBe("");
    expect(consolidateFlags({ ...ALL_STEPS }, null)).toBe(" --all");
    expect(consolidateFlags({ copy: true, extract: false, integrate: true }, null)).toBe(" --copy --integrate");
    expect(consolidateFlags({ copy: false, extract: true, integrate: true }, 50)).toBe(" --extract --integrate --limit 50");
  });
});
