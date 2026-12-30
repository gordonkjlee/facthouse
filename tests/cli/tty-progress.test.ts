import { describe, it, expect } from "vitest";
import {
  createTtyProgress,
  progressCallbacks,
  progressModels,
} from "../../src/cli/tty-progress.js";
import { afterRunLines } from "../../src/cli/after-run.js";
import { ALL_STEPS } from "../../src/intelligence/steps.js";
import { defaultServerConfig } from "../../src/config.js";
import { INIT_PROMPTS } from "../../src/cli/init-knobs.js";
import { EXTRACT_CAP_EVENTS } from "../../src/intelligence/steps.js";

const STORE = "/home/alex/.facthouse";
const MODELS = { extract: "cli/haiku", integrate: "cli/sonnet" };
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

function fakeOut(isTTY: boolean, columns = 80, writes: string[] = []) {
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
    expect(rows[0]).toMatch(/^Reading lines {2}\[[#-]{20}\] {2}300 of 7416 {2}0:00:00/);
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
    expect(INIT_PROMPTS.waitTips(STORE, { integrate: true }).join("\n")).toContain(
      `at most ${EXTRACT_CAP_EVENTS} unread lines`,
    );
  });
});

describe("the live line owns the terminal while it is up", () => {
  it("a write to stderr mid-run lands on its own row and the live line repaints under it", () => {
    const writes: string[] = [];
    const o = fakeOut(true, 80, writes);
    const e = fakeOut(true, 80, writes);
    const originalErrWrite = e.out.write;
    const p = createTtyProgress({ out: o.out, err: e.out, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onExtractProgress(100, 7416);
    e.out.write("[facthouse] stage failed: timeout\n");
    o.out.write("a stray console.log without a newline");
    p.onExtractProgress(200, 7416);
    p.stop();
    const rows = screen(writes.join(""));
    const err = rows.findIndex((r) => r === "[facthouse] stage failed: timeout");
    const stray = rows.findIndex((r) => r === "a stray console.log without a newline");
    const live = rows.findIndex((r) => r.startsWith("Reading lines") && r.includes("200 of 7416"));
    expect(err).toBeGreaterThanOrEqual(0);
    expect(stray).toBeGreaterThan(err);
    expect(live).toBeGreaterThan(stray);
    expect(rows.filter((r) => r.startsWith("Reading lines"))).toHaveLength(1);
    // Restored on stop.
    expect(e.out.write).toBe(originalErrWrite);
  });
});

describe("piped liveness", () => {
  it("prints a plain still-working line when a step has been quiet, and none while milestones flow", () => {
    const o = fakeOut(false);
    const c = clock();
    const p = createTtyProgress({ out: o.out, now: c.now, tickMs: 0, quietMs: 150_000 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onIntegrateProgress(0, 1189, "supersede");
    c.advance(100_000);
    p.tick();
    expect(o.text()).not.toContain("still working");
    c.advance(60_000);
    p.tick();
    expect(o.text()).toContain("Checking for replaced facts: still working (0:02:40)");
    expect(o.text()).not.toMatch(/\x1b|\r/);
    const before = o.text();
    c.advance(10_000);
    p.tick();
    expect(o.text()).toBe(before);
    p.stop();
  });

  it("names the wait, not the step before it, while the run waits for another run's step", () => {
    const o = fakeOut(false);
    const e = fakeOut(false);
    const c = clock();
    const p = createTtyProgress({ out: o.out, err: e.out, now: c.now, tickMs: 0, quietMs: 150_000 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onExtractProgress(5, 5);
    const holder = { step: "integrate" as const, by: "server" as const, since: "2026-12-22T14:02:00.000Z", reason: "held" as const };
    p.onStepWait(holder);
    // Said once, on stderr (stdout stays the result).
    expect(e.text()).toContain(INIT_PROMPTS.progressStepWait(holder));
    c.advance(160_000);
    p.tick();
    expect(o.text()).not.toContain("Reading lines: still working");
    expect(o.text()).toContain(
      "Waiting for a Facthouse server on this store to hand integrate over: still waiting (0:02:40)",
    );
    // Not repeated on stdout, and no doubled ellipsis.
    expect(o.text()).not.toContain("over……");
    expect(o.text()).not.toContain(`${INIT_PROMPTS.progressStepWait(holder)}\n`);
    p.stop();
  });

  it("labels a run of several integrate batches with the batch size", () => {
    expect(INIT_PROMPTS.progressStep.batches()).toBe("Integrating facts, 50 at a time");
    expect(INIT_PROMPTS.progressStep.batches(20)).toBe("Integrating facts, 20 at a time");
  });

  it("piped: a run of several batches says its count in every still-working line", () => {
    const o = fakeOut(false);
    const c = clock();
    const p = createTtyProgress({ out: o.out, now: c.now, tickMs: 0, quietMs: 150_000 });
    p.start({ models: { integrate: "cli/sonnet" }, dataDir: STORE });
    p.onIntegrateProgress(0, 69_704, "batches");
    c.advance(1_200_000);
    p.onIntegrateProgress(50, 69_704, "batches");
    c.advance(160_000);
    p.tick();
    expect(o.text()).toContain("Integrating facts, 50 at a time: 50 of 69704, still working (0:22:40)");
    p.stop();
  });

  it("terminal: time left for batches comes from finished batches and holds still between them", () => {
    const o = fakeOut(true, 120);
    const c = clock();
    const p = createTtyProgress({ out: o.out, now: c.now, tickMs: 0 });
    p.start({ models: { integrate: "cli/sonnet" }, dataDir: STORE });
    p.onIntegrateProgress(0, 200, "batches");
    c.advance(1_200_000);
    p.onIntegrateProgress(50, 200, "batches");
    p.tick();
    const first = screen(o.text()).find((r) => r.startsWith("Integrating facts"));
    expect(first).toBeDefined();
    expect(first).toContain("~1h left in this step");
    c.advance(600_000);
    p.tick();
    const later = screen(o.text()).find((r) => r.startsWith("Integrating facts"));
    expect(later).toContain("~1h left in this step");
    p.stop();
  });

  it("says it is still waiting when the wait is the first step (integrate only)", () => {
    const o = fakeOut(false);
    const e = fakeOut(false);
    const c = clock();
    const p = createTtyProgress({ out: o.out, err: e.out, now: c.now, tickMs: 0, quietMs: 150_000 });
    p.start({ models: { integrate: "cli/sonnet" }, dataDir: STORE });
    p.onStepWait({ step: "integrate", by: "server", since: "2026-12-22T14:02:00.000Z", reason: "held" });
    c.advance(160_000);
    p.tick();
    expect(o.text()).toContain(
      "Waiting for a Facthouse server on this store to hand integrate over: still waiting (0:02:40)",
    );
    p.stop();
  });
});

describe("timing", () => {
  it("has no elapsed time for a run that never started, so nothing claims Took 0s", () => {
    const p = createTtyProgress({ out: fakeOut(false).out, tickMs: 0 });
    expect(p.elapsedMs()).toBeUndefined();
  });
});

describe("tips", () => {
  const WIN_STORE = "C:/Users/alexander/.facthouse";

  it("only mention integrate when integrate runs", () => {
    const readOnly = INIT_PROMPTS.waitTips(STORE, { integrate: false }).join("\n");
    expect(readOnly).not.toMatch(/search|replaces/);
    const both = INIT_PROMPTS.waitTips(STORE, { integrate: true }).join("\n");
    expect(both).toContain("Facts reach search once duplicates and replaced facts are checked");
    expect(both).toContain("A fact that corrects or updates an older one replaces it");
  });

  it("every tip fits an 80-column terminal with a typical Windows store", () => {
    for (const tip of INIT_PROMPTS.waitTips(WIN_STORE, { integrate: true })) {
      expect(`Tip: ${tip}`.length).toBeLessThan(80);
    }
  });

  it("change no more often than once a minute", () => {
    const o = fakeOut(true, 120);
    const c = clock();
    const p = createTtyProgress({ out: o.out, now: c.now, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onExtractProgress(1, 10);
    const tipAt = () => screen(o.text()).find((r) => r.startsWith("Tip: "));
    const first = tipAt();
    c.advance(59_000);
    p.tick();
    expect(tipAt()).toBe(first);
    c.advance(2_000);
    p.tick();
    expect(tipAt()).not.toBe(first);
    p.stop();
  });
});

describe("header models", () => {
  it("names the heuristic when sampling cannot run from a terminal", () => {
    const intel = { ...defaultServerConfig().intelligence, provider: "sampling" as const };
    expect(progressModels(intel, { extract: true, integrate: true }, {})).toEqual({
      extract: "heuristic",
      integrate: "heuristic",
    });
  });

  it("the Ctrl+C lines match what is kept and do not promise Ctrl+C never copies", () => {
    expect(INIT_PROMPTS.progressStopHint).toContain("Finished conversations and integrated batches are kept.");
    expect(INIT_PROMPTS.progressCopyHint).toMatch(/may stop the run/);
  });
});

describe("run wiring", () => {
  it("ends the live line before the run prints anything (beforeOutput is stop)", () => {
    const o = fakeOut(true);
    const p = createTtyProgress({ out: o.out, tickMs: 0 });
    const wiring = progressCallbacks(p);
    p.start({ models: MODELS, dataDir: STORE });
    wiring.onExtractProgress(3, 10);
    wiring.beforeOutput();
    o.out.write("Facthouse consolidate\n");
    const rows = screen(o.text());
    const live = rows.findIndex((r) => r.startsWith("Reading lines"));
    const summary = rows.findIndex((r) => r === "Facthouse consolidate");
    expect(summary).toBeGreaterThan(live);
    expect(rows.some((r) => r.startsWith("Tip: "))).toBe(false);
    expect(typeof wiring.elapsedMs()).toBe("number");
  });

  it("a stopped consolidate ends the live line, then the after-run lines name this store", () => {
    const o = fakeOut(true);
    const p = createTtyProgress({ out: o.out, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    p.onExtractProgress(1200, 7416);
    // consolidateInProcess calls beforeOutput before it prints anything.
    progressCallbacks(p).beforeOutput();
    const lines = afterRunLines(
      { aborted: true, skipped: false, eventsRemaining: 6216, eventsExamined: 0 },
      { steps: { ...ALL_STEPS }, extractLimit: undefined, choice: "run" },
      STORE,
    );
    for (const l of lines) o.out.write(`${l.text}\n`);
    expect(lines.map((l) => l.text)).toEqual([
      "Stopped. 6216 line(s) still waiting.",
      `Continue: facthouse consolidate --data ${STORE}`,
    ]);
    const rows = screen(o.text());
    expect(rows.findIndex((r) => r.startsWith("Stopped."))).toBeGreaterThan(
      rows.findIndex((r) => r.startsWith("Reading lines")),
    );
  });
});

describe("the waiting line on a terminal", () => {
  it("is painted as the live line while the run waits, then replaced by the step that starts", () => {
    const o = fakeOut(true);
    const c = clock();
    const p = createTtyProgress({ out: o.out, now: c.now, tickMs: 0 });
    p.start({ models: MODELS, dataDir: STORE });
    const holder = { step: "extract" as const, by: "server" as const, since: "2026-12-22T14:02:00.000Z", reason: "held" as const };
    p.onStepWait(holder);
    const waiting = INIT_PROMPTS.progressStepWait(holder);
    expect(waiting).toBe("Waiting for a Facthouse server on this store to finish the chunk it is reading…");
    const during = screen(o.text()).filter((r) => r.trim().length > 0);
    expect(during.some((r) => r.startsWith(waiting.slice(0, 30)))).toBe(true);

    // The server hands extract over: the live line becomes the reading line, in place.
    p.onExtractProgress(1, 6);
    const after = screen(o.text()).filter((r) => r.trim().length > 0);
    expect(after.some((r) => r.startsWith("Reading lines"))).toBe(true);
    expect(after.some((r) => r.startsWith("Waiting for"))).toBe(false);
    p.stop();
  });

  it("names the assistant's run as a consolidate call", () => {
    const line = INIT_PROMPTS.progressStepWait({ step: "integrate", by: "assistant" });
    expect(line).toBe("Waiting for a consolidate call from your assistant to hand integrate over…");
  });
});
