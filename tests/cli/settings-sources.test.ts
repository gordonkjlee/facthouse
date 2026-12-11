/**
 * `facthouse settings` copy directories: keep, add (init's own capture walk
 * from the client question on), remove; one key patched; the combined-store
 * line. Synthetic homes only (C:\Users\alex\…, C:\dev\app).
 */

import { describe, it, expect } from "vitest";
import { INIT_PROMPTS, SETTINGS_PROMPTS } from "../../src/cli/init-knobs.js";
import type { InitIo, InitWizardDeps } from "../../src/cli/init-wizard.js";
import { askSourcesEdit, distinctHomes, runSettings } from "../../src/cli/settings.js";
import type { CaptureSource } from "../../src/types/config.js";

const HOME = "C:\\Users\\alex\\.claude";
const OLD = "C:\\Users\\alex\\.claude-old";

function fakeIo(answers: string[]): InitIo & { prompts: string[]; writes: string[] } {
  let i = 0;
  const prompts: string[] = [];
  const writes: string[] = [];
  return {
    isTTY: true,
    prompts,
    writes,
    async question(prompt: string) {
      prompts.push(prompt);
      if (i >= answers.length) throw new Error(`unexpected question: ${prompt}`);
      return answers[i++]!;
    },
    write(text: string) {
      writes.push(text);
    },
  };
}

/** No project list: the add walk asks the typed folder question. */
const deps: InitWizardDeps = {
  cwd: () => "C:\\dev\\app",
  exists: () => true,
  platform: () => "win32",
  env: {},
};

const WHOLE: CaptureSource = { kind: "claude-code", home: HOME };

describe("askSourcesEdit", () => {
  it("Enter keeps the list and asks nothing else", async () => {
    const io = fakeIo([""]);
    expect(await askSourcesEdit(io, deps, [WHOLE])).toEqual([WHOLE]);
    expect(io.prompts).toEqual([SETTINGS_PROMPTS.sourcesAsk]);
    expect(io.writes).toContain(SETTINGS_PROMPTS.sourceLine(1, "claude-code", HOME, undefined));
  });

  it("add walks init's client, home and folder questions, then says the stores combine", async () => {
    const io = fakeIo(["add", "", OLD, "C:\\dev\\app", ""]);
    const next = await askSourcesEdit(io, deps, [WHOLE]);
    expect(next).toEqual([WHOLE, { kind: "claude-code", home: OLD, cwd: "C:\\dev\\app" }]);
    expect(io.prompts[1]).toBe(INIT_PROMPTS.kind);
    expect(io.writes).toContain(SETTINGS_PROMPTS.sourcesCombined([HOME, OLD]));
    // The copy/record question is init's, not settings'.
    expect(io.prompts).not.toContain(INIT_PROMPTS.capture);
  });

  it("two projects of one home are not a combined store", async () => {
    const one: CaptureSource = { kind: "claude-code", home: HOME, cwd: "C:\\dev\\site" };
    const io = fakeIo(["add", "", HOME, "C:\\dev\\app", ""]);
    const next = await askSourcesEdit(io, deps, [one]);
    expect(next).toHaveLength(2);
    expect(io.writes.some((w) => w.includes("combined"))).toBe(false);
  });

  it("an entry already in the list is not added twice", async () => {
    const app: CaptureSource = { kind: "claude-code", home: HOME, cwd: "C:\\dev\\app" };
    const io = fakeIo(["add", "", HOME, "C:\\dev\\app", ""]);
    expect(await askSourcesEdit(io, deps, [app])).toEqual([app]);
    expect(io.writes).toContain(SETTINGS_PROMPTS.sourceAlready);
  });

  it("remove n drops that entry; removing the last turns copy off", async () => {
    const io = fakeIo(["remove 1", ""]);
    expect(await askSourcesEdit(io, deps, [WHOLE])).toEqual([]);
    expect(io.writes).toContain(SETTINGS_PROMPTS.sourceRemoved(1));
    expect(io.writes).toContain(SETTINGS_PROMPTS.sourcesNowOff);
    expect(io.writes).toContain(SETTINGS_PROMPTS.sourcesNone);
  });

  it("anything else re-asks with one line", async () => {
    const io = fakeIo(["remove 9", "delete", ""]);
    expect(await askSourcesEdit(io, deps, [WHOLE])).toEqual([WHOLE]);
    expect(io.writes.filter((w) => w === SETTINGS_PROMPTS.sourcesAskInvalid)).toHaveLength(2);
  });

  it("adding to a record store warns about record hooks", async () => {
    const io = fakeIo(["add", "", "", "C:\\dev\\app", ""]);
    const next = await askSourcesEdit(io, deps, []);
    expect(next).toHaveLength(1);
    expect(io.writes).toContain(SETTINGS_PROMPTS.sourcesNone);
    expect(io.writes).toContain(INIT_PROMPTS.mixCopyRecord);
  });

  it("a skipped folder adds nothing", async () => {
    const io = fakeIo(["add", "", "", "skip", ""]);
    expect(await askSourcesEdit(io, deps, [WHOLE])).toEqual([WHOLE]);
    expect(io.writes).toContain(SETTINGS_PROMPTS.sourceNothingAdded);
  });
});

describe("distinctHomes", () => {
  it("counts client directories, not entries", () => {
    expect(
      distinctHomes([
        WHOLE,
        { kind: "claude-code", home: HOME, cwd: "C:\\dev\\app" },
        { kind: "cursor", home: HOME },
      ]),
    ).toEqual([HOME, HOME]);
  });
});

describe("runSettings with directories", () => {
  function sink() {
    const chunks: string[] = [];
    return { chunks, write: (c: string) => void chunks.push(c) };
  }

  it("writes only the sources key, through the patch", async () => {
    const doc = { sources: [WHOLE], intelligence: { cli: { model: "haiku" } }, extra: 1 };
    let written: Record<string, unknown> | null = null;
    const out = sink();
    const code = await runSettings({
      dataDir: "C:\\Users\\alex\\.facthouse",
      json: false,
      stdinIsTTY: true,
      io: fakeIo(["add", "", OLD, "", "", "", "", "", "n"]),
      wizardDeps: deps,
      stdout: out,
      stderr: sink(),
      readDocument: () => structuredClone(doc),
      writeDocument: (_dir, next) => {
        written = next;
      },
    });
    expect(code).toBe(0);
    expect(written).not.toBeNull();
    expect(written!.sources).toEqual([WHOLE, { kind: "claude-code", home: OLD, cwd: "C:\\dev\\app" }]);
    expect(written!.intelligence).toEqual(doc.intelligence);
    expect(written!.extra).toBe(1);
    expect(out.chunks.join("")).toContain("Wrote sources in");
    expect(out.chunks.join("")).toContain("Reload the MCP server for copying to change.");
  });

  it("--json prints the stored sources; the non-TTY dump lists them", async () => {
    const out = sink();
    await runSettings({
      dataDir: "/tmp/s",
      json: true,
      stdinIsTTY: false,
      stdout: out,
      stderr: sink(),
      readDocument: () => ({ sources: [WHOLE] }),
    });
    expect(JSON.parse(out.chunks.join("")).sources).toEqual([WHOLE]);

    const lines = sink();
    await runSettings({
      dataDir: "/tmp/s",
      json: false,
      stdinIsTTY: false,
      stdout: lines,
      stderr: sink(),
      readDocument: () => ({ sources: [WHOLE] }),
    });
    expect(lines.chunks.join("")).toContain(SETTINGS_PROMPTS.sourceLine(1, "claude-code", HOME, undefined));
  });

  it("a sources key that does not parse skips the editor and says why", async () => {
    const err = sink();
    const io = fakeIo(["", "", "", "n"]);
    await runSettings({
      dataDir: "/tmp/s",
      json: false,
      stdinIsTTY: true,
      io,
      stdout: sink(),
      stderr: err,
      readDocument: () => ({ sources: "nope" }),
      writeDocument: () => {},
    });
    expect(err.chunks.join("")).toContain("config.sources must be an array");
    expect(io.prompts).not.toContain(SETTINGS_PROMPTS.sourcesAsk);
  });
});
