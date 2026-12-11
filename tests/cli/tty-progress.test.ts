import { describe, it, expect } from "vitest";
import { createTtyProgress } from "../../src/cli/tty-progress.js";
import { INIT_PROMPTS } from "../../src/cli/init-knobs.js";
import { EXTRACT_CAP_EVENTS } from "../../src/intelligence/steps.js";

const STORE = "/home/alex/.facthouse";
const MODELS = { extract: "cli/haiku", integrate: "cli/sonnet" };
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

function fakeOut(isTTY: boolean, columns = 80) {
  const writes: string[] = [];
  const out = {
    isTTY,
    columns,
    write: (chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    },
    on: () => out,
    off: () => out,
  } as unknown as NodeJS.WriteStream;
  return { out, writes, text: () => writes.join("") };
}

/** What a terminal shows: replay \r, \n, \x1b[K, \x1b[1A onto a grid. */
function screen(raw: string): string[] {
  const rows: string[] = [""];
  let row = 0;
  let col = 0;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\x1b") {
      const m = /^\x1b\[(\d*)([A-Za-z])/.exec(raw.slice(i));
      if (m) {
        if (m[2] === "K") rows[row] = rows[row].slice(0, col);
        if (m[2] === "A") row = Math.max(0, row - Number(m[1] || 1));
        i += m[0].length;
        continue;
      }
    }
    if (ch === "\r") col = 0;
    else if (ch === "\n") {
      row += 1;
      col = 0;
      if (rows[row] === undefined) rows[row] = "";
    } else {
      const line = rows[row].padEnd(col, " ");
      rows[row] = line.slice(0, col) + ch + line.slice(col + 1);
      col += 1;
    }
    i += 1;
  }
  return rows;
}

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("progress screen on a terminal", () => {
  it("prints the models and what Ctrl+C does before the live line", () => {
    const o = fakeOut(true);
    const p = createTtyProgress({ out: o.out, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    const head = o.text();
    expect(head).toContain("Models: extract cli/haiku · integrate cli/sonnet");
    expect(head).toContain(INIT_PROMPTS.progressStopHint);
    expect(head).toContain(INIT_PROMPTS.progressPerStep);
    p.stop();
  });

  it("never draws a line as wide as the terminal, so \\r cannot land on a wrapped row", () => {
    const o = fakeOut(true, 40);
    const c = clock();
    const p = createTtyProgress({ out: o.out, now: c.now, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    for (let i = 1; i <= 30; i++) {
      c.advance(15_000);
      p.onIntegrateProgress(i, 1191, "supersede");
    }
    p.stop();
    const live = screen(o.text()).filter(
      (r) => r.startsWith("Checking for replaced") || r.startsWith("Tip:"),
    );
    expect(live.length).toBeGreaterThan(0);
    for (const row of live) expect(row.length).toBeLessThan(40);
  });

  it("repaints in place: one progress row, cleared to the end of the line", () => {
    const o = fakeOut(true);
    const c = clock();
    const p = createTtyProgress({ out: o.out, now: c.now, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onExtractProgress(100, 7416);
    p.onExtractProgress(200, 7416);
    p.onExtractProgress(300, 7416);
    expect(o.text()).toContain("\x1b[K");
    const rows = screen(o.text()).filter((r) => r.includes("of 7416"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(/^Reading lines {2}\[[█░]{20}\] {2}300 of 7416 {2}0:00:00/);
    p.stop();
  });

  it("labels the replaced-fact check instead of sitting on the last duplicate count", () => {
    const o = fakeOut(true);
    const p = createTtyProgress({ out: o.out, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onIntegrateStart(1191);
    p.onIntegrateProgress(1189, 1191);
    p.onIntegrateProgress(0, 1189, "supersede");
    p.onIntegrateProgress(412, 1189, "supersede");
    p.stop();
    const rows = screen(o.text());
    expect(rows.some((r) => r.startsWith("Checking for replaced facts") && r.includes("412 of 1189"))).toBe(true);
    expect(o.text().replace(ANSI, "")).not.toMatch(/fact\(s\)\s*line|line\(s\)…/);
  });

  it("never shows a lower count for the same step", () => {
    const o = fakeOut(true);
    const p = createTtyProgress({ out: o.out, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onIntegrateProgress(1189, 1191);
    p.onIntegrateProgress(1, 1191);
    p.stop();
    const last = screen(o.text()).filter((r) => r.includes("of 1191")).pop();
    expect(last).toContain("1189 of 1191");
  });

  it("says estimating until a step has enough samples, then a time left", () => {
    const o = fakeOut(true, 120);
    const c = clock();
    const p = createTtyProgress({ out: o.out, now: c.now, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onIntegrateProgress(0, 1000, "supersede");
    c.advance(4000);
    p.onIntegrateProgress(1, 1000, "supersede");
    expect(screen(o.text()).find((r) => r.includes("of 1000"))).toContain("estimating…");
    for (let i = 2; i <= 10; i++) {
      c.advance(4000);
      p.onIntegrateProgress(i, 1000, "supersede");
    }
    const row = screen(o.text()).find((r) => r.includes("of 1000"))!;
    expect(row).toMatch(/~\d+(h|m)[^ ]* ?\d*m? left/);
    p.stop();
  });

  it("shows a tip under the live line and clears it when the run ends", () => {
    const o = fakeOut(true, 120);
    const p = createTtyProgress({ out: o.out, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onExtractProgress(1, 10);
    expect(screen(o.text()).some((r) => r.startsWith("Tip: "))).toBe(true);
    p.stop();
    expect(screen(o.text()).some((r) => r.startsWith("Tip: "))).toBe(false);
  });

  it("drops a tip that would be cut rather than show half a command", () => {
    const o = fakeOut(true, 50);
    const p = createTtyProgress({ out: o.out, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onExtractProgress(1, 10);
    const tips = screen(o.text()).filter((r) => r.startsWith("Tip: "));
    for (const tip of tips) expect(tip.endsWith("…")).toBe(false);
    p.stop();
  });

  it("prints a message above the live line without losing it", () => {
    const o = fakeOut(true);
    const p = createTtyProgress({ out: o.out, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onExtractProgress(5, 10);
    p.log("No output from the model for 600s.");
    p.stop();
    const rows = screen(o.text());
    const msg = rows.findIndex((r) => r.startsWith("No output from the model"));
    const live = rows.findIndex((r) => r.startsWith("Reading lines"));
    expect(msg).toBeGreaterThanOrEqual(0);
    expect(live).toBeGreaterThan(msg);
  });

  it("stop is idempotent", () => {
    const o = fakeOut(true);
    const p = createTtyProgress({ out: o.out, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onExtractProgress(1, 2);
    p.stop();
    const n = o.writes.length;
    p.stop();
    expect(o.writes.length).toBe(n);
  });
});

describe("progress screen when output is piped", () => {
  it("prints plain 10% milestones, no ANSI, no \\r, no tips, no Ctrl+C line", () => {
    const o = fakeOut(false);
    const p = createTtyProgress({ out: o.out, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    for (let i = 1; i <= 100; i++) p.onExtractProgress(i, 100);
    p.stop();
    const out = o.text();
    expect(out).not.toMatch(/\x1b|\r/);
    expect(out).not.toContain("Tip:");
    expect(out).not.toContain(INIT_PROMPTS.progressStopHint);
    expect(out).toContain("Models: extract cli/haiku · integrate cli/sonnet");
    const milestones = out.split("\n").filter((l) => l.startsWith("Reading lines:"));
    expect(milestones).toHaveLength(10);
    expect(milestones[0]).toBe("Reading lines: 10 of 100 (10%)");
  });

  it("embed progress says facts, not lines", () => {
    const o = fakeOut(false);
    const p = createTtyProgress({ out: o.out, tickMs: 0 });
    p.onEmbedStart();
    p.onEmbedProgress(0, 3);
    p.onEmbedProgress(3, 3, { durationMs: 1000, factCount: 3 });
    p.onEmbedEnd();
    const out = o.text();
    expect(out).toContain(`${INIT_PROMPTS.progressStep.embedCheck}…`);
    expect(out).toContain("Embedding facts: 3 of 3 (100%)");
    expect(out).not.toMatch(/line\(s\)/);
  });
});

describe("progress screen with --json", () => {
  it("writes nothing at all", () => {
    for (const isTTY of [true, false]) {
      const o = fakeOut(isTTY);
      const p = createTtyProgress({ json: true, out: o.out, tickMs: 0 });
      p.start({ models: MODELS, dataDir: STORE });
      p.onExtractProgress(1, 2);
      p.onIntegrateStart(3);
      p.onIntegrateProgress(1, 3, "supersede");
      p.onEmbedStart();
      p.onEmbedProgress(1, 2, { durationMs: 1, factCount: 1 });
      p.log("x");
      p.stop();
      expect(o.writes).toEqual([]);
    }
  });
});

describe("wait tips", () => {
  it("state the automatic cap from the constant, not a copy of the number", () => {
    expect(INIT_PROMPTS.waitTips(STORE).join("\n")).toContain(
      `at most ${EXTRACT_CAP_EVENTS} new lines`,
    );
  });
});
