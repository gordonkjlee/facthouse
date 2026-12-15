/**
 * `extraction.read` on the config surfaces: init More, settings (TTY and
 * web), one sibling write, omit-if-unchanged, defaults write nothing.
 */

import { describe, it, expect } from "vitest";
import { defaultServerConfig } from "../../src/config.js";
import {
  INIT_PROMPTS,
  SHIPPED_MORE_SHOWN,
  applyExtractReadOverlay,
  applyInitOverlay,
  moreShownFromConfig,
  patchConfigDocument,
  type MoreShown,
} from "../../src/cli/init-knobs.js";
import { askMoreSettings, defaultInitWizardDeps, type InitIo } from "../../src/cli/init-wizard.js";
import { runSettings } from "../../src/cli/settings.js";
import { parseSettingsWebPost, renderSettingsWebHtml } from "../../src/cli/web.js";
import { DEFAULT_READ_SCOPE } from "../../src/intelligence/read-scope.js";
import type { ServerConfig } from "../../src/types/config.js";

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

function sink() {
  const chunks: string[] = [];
  return { chunks, write: (c: string) => void chunks.push(c) };
}

describe("one sibling write for extraction.read", () => {
  it("patch: omits a value the file already means; writes a different one beside other keys", () => {
    expect(applyExtractReadOverlay(undefined, DEFAULT_READ_SCOPE, "patch").written).toEqual([]);
    expect(applyExtractReadOverlay({ read: "excerpts" }, "excerpts", "patch").written).toEqual([]);
    // An unknown value is rewritten by any choice, the default included.
    expect(applyExtractReadOverlay({ read: "bogus" }, DEFAULT_READ_SCOPE, "patch").written).toEqual(["extraction.read"]);
    const next = applyExtractReadOverlay({ batch_size: 20 }, "conversation", "patch");
    expect(next).toEqual({ extraction: { batch_size: 20, read: "conversation" }, written: ["extraction.read"] });
  });

  it("settings patch writes only extraction.read and keeps the rest of the document", () => {
    const doc = { extraction: { enabled: true, max_content_length: 1500 }, sources: [], extra: 1 };
    const other = DEFAULT_READ_SCOPE === "all" ? "excerpts" : "all";
    const { next, written } = patchConfigDocument(doc, { extractRead: other });
    expect(written).toEqual(["extraction.read"]);
    expect(next).toEqual({ ...doc, extraction: { enabled: true, max_content_length: 1500, read: other } });
    expect(patchConfigDocument(doc, { extractRead: DEFAULT_READ_SCOPE }).written).toEqual([]);
  });

  it("init defaults write nothing for the default; another scope is written", () => {
    const base = defaultServerConfig();
    expect("read" in base.extraction).toBe(false);
    const same = applyInitOverlay(base, { extractRead: DEFAULT_READ_SCOPE });
    expect("read" in same.extraction).toBe(false);
    expect(applyInitOverlay(base, {}).extraction).toEqual(base.extraction);
    const other = applyInitOverlay(base, { extractRead: "conversation" });
    expect(other.extraction.read).toBe("conversation");
    expect(base.extraction.read).toBeUndefined();
  });
});

describe("shown value", () => {
  it("reads the file's scope; an unknown value shows the default", () => {
    const cfg = (read: unknown) =>
      ({ ...defaultServerConfig(), extraction: { ...defaultServerConfig().extraction, read } }) as ServerConfig;
    expect(moreShownFromConfig(cfg("excerpts")).extractRead).toBe("excerpts");
    expect(moreShownFromConfig(cfg("everything")).extractRead).toBe(DEFAULT_READ_SCOPE);
    expect(SHIPPED_MORE_SHOWN.extractRead).toBe(DEFAULT_READ_SCOPE);
  });
});

describe("the walk asks it", () => {
  const shown: MoreShown = { ...SHIPPED_MORE_SHOWN };

  it("init More Y asks it after the local model; Enter keeps the default", async () => {
    // More? Y, search, extract model, integrate model, local extract N, then this.
    const walk = fakeIo(["y", "", "", "", "n", ""]);
    const answers: Record<string, unknown> = {};
    await askMoreSettings(walk, answers, defaultInitWizardDeps, { gate: true, shown });
    expect(walk.prompts.at(-1)).toBe(INIT_PROMPTS.moreExtractRead(DEFAULT_READ_SCOPE));
    expect(answers).not.toHaveProperty("extractRead");
  });

  it("re-asks an unknown answer and keeps a valid one", async () => {
    const io = fakeIo(["", "", "", "n", "everything", "excerpts"]);
    const overlay: Record<string, unknown> = {};
    await askMoreSettings(io, overlay, defaultInitWizardDeps, { gate: false, shown });
    expect(io.writes).toContain(INIT_PROMPTS.moreExtractReadInvalid);
    expect(overlay.extractRead).toBe("excerpts");
  });

  it("settings TTY: a new scope is written; Enter-through writes nothing", async () => {
    const doc = { extraction: { enabled: true }, sources: [] };
    let written: Record<string, unknown> | null = null;
    const out = sink();
    await runSettings({
      dataDir: "/tmp/s",
      json: false,
      stdinIsTTY: true,
      io: fakeIo(["", "", "", "", "n", "conversation"]),
      stdout: out,
      stderr: sink(),
      readDocument: () => structuredClone(doc),
      writeDocument: (_d, next) => {
        written = next;
      },
    });
    expect(written).toEqual({ extraction: { enabled: true, read: "conversation" }, sources: [] });
    expect(out.chunks.join("")).toContain("extraction.read");

    written = null;
    const quiet = sink();
    await runSettings({
      dataDir: "/tmp/s",
      json: false,
      stdinIsTTY: true,
      io: fakeIo(["", "", "", "", "n", ""]),
      stdout: quiet,
      stderr: sink(),
      readDocument: () => structuredClone(doc),
      writeDocument: (_d, next) => {
        written = next;
      },
    });
    expect(written).toBeNull();
  });

  it("settings --json lists it", async () => {
    const out = sink();
    await runSettings({
      dataDir: "/tmp/s",
      json: true,
      stdinIsTTY: false,
      stdout: out,
      stderr: sink(),
      readDocument: () => ({ extraction: { read: "excerpts" } }),
    });
    expect(JSON.parse(out.chunks.join("")).more.extractRead).toBe("excerpts");
  });
});

describe("settings --web", () => {
  it("shows a select with the current scope and posts only a change", () => {
    const shown = { ...SHIPPED_MORE_SHOWN, extractRead: "excerpts" as const };
    const html = renderSettingsWebHtml({ token: "t", shown });
    expect(html).toContain('<select name="extractRead">');
    expect(html).toContain('<option value="excerpts" selected>');
    const same = parseSettingsWebPost(new URLSearchParams({ extractRead: "excerpts" }), shown);
    expect(same).toEqual({ ok: true, overlay: {} });
    const changed = parseSettingsWebPost(new URLSearchParams({ extractRead: "conversation" }), shown);
    expect(changed).toEqual({ ok: true, overlay: { extractRead: "conversation" } });
    const bogus = parseSettingsWebPost(new URLSearchParams({ extractRead: "bogus" }), shown);
    expect(bogus).toEqual({ ok: true, overlay: {} });
  });
});

describe("an unknown stored value is rewritten by an explicit choice", () => {
  it("patch writes the default over an unknown value", () => {
    const doc = { extraction: { read: "excerpt" } };
    const { next, written } = patchConfigDocument(doc, { extractRead: DEFAULT_READ_SCOPE });
    expect(written).toEqual(["extraction.read"]);
    expect(next).toEqual({ extraction: { read: DEFAULT_READ_SCOPE } });
    // Absent still means the default: choosing it writes nothing.
    expect(patchConfigDocument({ extraction: {} }, { extractRead: DEFAULT_READ_SCOPE }).written).toEqual([]);
  });

  it("settings TTY: Enter on the shown default rewrites an unknown value, and says so first", async () => {
    const doc = { extraction: { read: "excerpt" }, sources: [] };
    let written: Record<string, unknown> | null = null;
    const io = fakeIo(["", "", "", "", "n", ""]);
    await runSettings({
      dataDir: "/tmp/s",
      json: false,
      stdinIsTTY: true,
      io,
      stdout: sink(),
      stderr: sink(),
      readDocument: () => structuredClone(doc),
      writeDocument: (_d, next) => {
        written = next;
      },
    });
    expect(io.writes).toContain(INIT_PROMPTS.moreExtractReadUnknown("excerpt", DEFAULT_READ_SCOPE));
    expect(written).toEqual({ extraction: { read: DEFAULT_READ_SCOPE }, sources: [] });
  });

  it("settings --web: posting the shown default rewrites an unknown value", () => {
    const shown = moreShownFromConfig({
      ...defaultServerConfig(),
      extraction: { ...defaultServerConfig().extraction, read: "excerpt" },
    } as ServerConfig);
    expect(shown.extractReadUnknown).toBe("excerpt");
    const posted = parseSettingsWebPost(new URLSearchParams({ extractRead: DEFAULT_READ_SCOPE }), shown);
    expect(posted).toEqual({ ok: true, overlay: { extractRead: DEFAULT_READ_SCOPE } });
  });
});
