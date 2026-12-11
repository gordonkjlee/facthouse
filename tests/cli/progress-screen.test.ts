import { describe, it, expect } from "vitest";
import {
  BAR_MIN_COLUMNS,
  fitLine,
  formatClock,
  formatDuration,
  progressBar,
  renderProgressLine,
} from "../../src/cli/progress-screen.js";

const LINE = {
  label: "Checking for replaced facts",
  done: 412,
  total: 1189,
  elapsedMs: 3_730_000,
  eta: "~52m left",
};

describe("renderProgressLine", () => {
  it("is label, bar, count, clock, time left at 100 columns", () => {
    expect(renderProgressLine(LINE, 100)).toBe(
      `Checking for replaced facts  ${progressBar(412, 1189)}  412 of 1189  1:02:10  ~52m left`,
    );
  });

  it("is never wider than columns - 1", () => {
    for (let columns = 20; columns <= 120; columns++) {
      expect(renderProgressLine(LINE, columns).length).toBeLessThan(columns);
    }
  });

  it("drops the bar below the minimum width", () => {
    expect(renderProgressLine(LINE, BAR_MIN_COLUMNS - 1)).not.toContain("[");
    expect(renderProgressLine(LINE, BAR_MIN_COLUMNS + 40)).toContain("[");
  });

  it("drops time left, then the clock, before cutting the count", () => {
    const at45 = renderProgressLine(LINE, 45);
    expect(at45).toBe("Checking for replaced facts  412 of 1189");
  });

  it("has no bar and no count for a step without units", () => {
    expect(
      renderProgressLine({ label: "Preparing 3 fact(s)", done: 0, total: 0, elapsedMs: 5000, eta: null }, 80),
    ).toBe("Preparing 3 fact(s)  0:00:05");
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

  it("fitLine cuts with an ellipsis", () => {
    expect(fitLine("abcdefghijklmnop", 12)).toBe("abcdefghij…");
    expect(fitLine("short", 80)).toBe("short");
  });

  it("bar is twenty cells", () => {
    expect(progressBar(0, 10)).toBe(`[${"░".repeat(20)}]`);
    expect(progressBar(10, 10)).toBe(`[${"█".repeat(20)}]`);
    expect(progressBar(5, 10)).toBe(`[${"█".repeat(10)}${"░".repeat(10)}]`);
  });
});
