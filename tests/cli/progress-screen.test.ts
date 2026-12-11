import { describe, it, expect } from "vitest";
import {
  cellWidth,
  fitLine,
  formatClock,
  formatDuration,
  progressBar,
  renderProgressLine,
} from "../../src/cli/progress-screen.js";
import { INIT_PROMPTS } from "../../src/cli/init-knobs.js";

const ETA = INIT_PROMPTS.progressLeft(52 * 60_000);
const LONG_STEPS = [
  INIT_PROMPTS.progressStep.extract,
  INIT_PROMPTS.progressStep.reconcile,
  INIT_PROMPTS.progressStep.supersede,
  INIT_PROMPTS.progressStep.summarise,
  INIT_PROMPTS.progressStep.embed,
];

function line(label: string, columns: number) {
  return renderProgressLine(
    { label, done: 1189, total: 7416, elapsedMs: 3_730_000, eta: ETA },
    columns,
  );
}

describe("renderProgressLine", () => {
  it("is label, bar, count, clock, time left on a wide terminal", () => {
    expect(line(INIT_PROMPTS.progressStep.supersede, 120)).toBe(
      `Checking for replaced facts  ${progressBar(1189, 7416)}  1189 of 7416  1:02:10  ${ETA}`,
    );
  });

  it.each(LONG_STEPS)("keeps time left at 80 columns with four-digit counts: %s", (label) => {
    const out = line(label, 80);
    expect(out).toContain(ETA);
    expect(out).toContain("1189 of 7416");
    expect(cellWidth(out)).toBeLessThan(80);
  });

  it.each(LONG_STEPS.flatMap((l) => [60, 62, 65].map((c) => [l, c] as const)))(
    "keeps the count whole at narrow widths: %s at %i",
    (label, columns) => {
      const out = line(label, columns);
      expect(out).toContain("1189 of 7416");
      expect(out.endsWith("…")).toBe(false);
      expect(cellWidth(out)).toBeLessThan(columns);
    },
  );

  it("drops the bar before the time left", () => {
    const at80 = line(INIT_PROMPTS.progressStep.supersede, 80);
    expect(at80).not.toContain("[");
    expect(at80).toContain(ETA);
  });

  it("is never wider than columns - 1", () => {
    for (let columns = 20; columns <= 140; columns++) {
      for (const label of LONG_STEPS) expect(cellWidth(line(label, columns))).toBeLessThan(columns);
    }
  });

  it("has no bar and no count for a step without units", () => {
    expect(
      renderProgressLine({ label: "Preparing 3 fact(s)", done: 0, total: 0, elapsedMs: 5000, eta: null }, 80),
    ).toBe("Preparing 3 fact(s)  0:00:05");
  });
});

describe("terminal cells", () => {
  it("counts CJK and the ellipsis as two cells", () => {
    expect(cellWidth("abc")).toBe(3);
    expect(cellWidth("学习")).toBe(4);
    expect(cellWidth("…")).toBe(2);
  });

  it("fitLine cuts by cells, not characters", () => {
    const fitted = fitLine("C:/Users/学生/学习笔记/.facthouse 一二三四五六七八九十", 30);
    expect(cellWidth(fitted)).toBeLessThan(30);
    expect(fitted.endsWith("…")).toBe(true);
    expect(fitLine("short", 80)).toBe("short");
  });
});

describe("formatting", () => {
  it("clock is h:mm:ss", () => {
    expect(formatClock(0)).toBe("0:00:00");
    expect(formatClock(8_441_000)).toBe("2:20:41");
  });

  it("duration reads as a person would say it", () => {
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(200_000)).toBe("3m 20s");
    expect(formatDuration(8_460_000)).toBe("2h 21m");
  });

  it("the bar is ASCII, twenty cells or ten", () => {
    expect(progressBar(0, 10)).toBe(`[${"-".repeat(20)}]`);
    expect(progressBar(10, 10)).toBe(`[${"#".repeat(20)}]`);
    expect(progressBar(5, 10, 10)).toBe("[#####-----]");
    expect(cellWidth(progressBar(3, 10))).toBe(22);
  });
});
