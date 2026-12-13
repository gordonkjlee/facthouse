import { describe, expect, it } from "vitest";
import { checkChosenLocalModel, surveyLocalModels } from "../../src/cli/model-check.js";
import { INIT_PROMPTS, contextFixLine } from "../../src/cli/init-knobs.js";
import { askMoreSettings, type InitIo } from "../../src/cli/init-wizard.js";
import { SHIPPED_MORE_SHOWN } from "../../src/cli/init-knobs.js";
import type { OllamaCheck } from "../../src/intelligence/ollama-check.js";
import type { OllamaLoadedRow } from "../../src/intelligence/http.js";
import {
  HTTP_EXTRACT_MIN_WINDOW,
  RECOMMENDED_LOCAL_MODEL,
  RECOMMENDED_LOCAL_MODEL_SIZE,
} from "../../src/types/config.js";

const BASE = "http://localhost:11434/v1";

function fakeIo(answers: string[], isTTY = true): InitIo & { out: string[]; prompts: string[] } {
  const out: string[] = [];
  const prompts: string[] = [];
  return {
    isTTY,
    out,
    prompts,
    question: async (p: string) => {
      prompts.push(p);
      return answers.shift() ?? "";
    },
    write: (t: string) => {
      out.push(t);
    },
  };
}

interface Scripted {
  version?: string | null;
  caps?: Record<string, string[] | null | "failed">;
  loads?: boolean;
  /** /api/ps before any load (already loaded by someone else). */
  before?: OllamaLoadedRow | null | "failed";
  /** /api/ps answers before any load, in order (overrides `before`). */
  beforeSeq?: Array<OllamaLoadedRow | null | "failed">;
  /** /api/ps after our load. */
  loaded?: OllamaLoadedRow | null | "failed";
}

function scriptedCheck(s: Scripted): OllamaCheck & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async version() {
      calls.push("version");
      return s.version === undefined ? "0.40.22" : s.version;
    },
    async capabilities(_b, model) {
      calls.push(`caps:${model}`);
      return s.caps?.[model] ?? null;
    },
    async load(_b, model) {
      calls.push(`load:${model}`);
      return s.loads ?? true;
    },
    async unload(_b, model) {
      calls.push(`unload:${model}`);
      return true;
    },
    async loaded(_b, model) {
      calls.push(`loaded:${model}`);
      const didLoad = calls.includes(`load:${model}`);
      if (!didLoad) return s.beforeSeq ? (s.beforeSeq.shift() ?? null) : (s.before ?? null);
      return s.loaded === undefined ? null : s.loaded;
    },
  };
}

const CAPS: Record<string, string[] | null> = {
  "qwen2.5vl:7b": ["completion", "vision"],
  "qwen2.5:7b": ["completion", "tools"],
  "qwen3:8b": ["completion", "tools", "thinking"],
  // An embedding model whose name does not say so: hidden by what the host reports.
  "bge-m3:latest": ["embedding"],
  // A chat model whose name looks like an embedding model: kept, because the host says chat.
  "embedder-chat:3b": ["completion"],
  // A name that suggests vision, but the host does not report capabilities: never guessed.
  "llava-ish:7b": null,
};

describe("surveyLocalModels", () => {
  it("does nothing new without a TTY: no host calls, today's list", async () => {
    const io = fakeIo([], false);
    const check = scriptedCheck({ caps: CAPS });
    const survey = await surveyLocalModels(io, check, BASE, ["qwen2.5:7b", "nomic-embed-text:latest"]);
    expect(check.calls).toEqual([]);
    expect(io.out).toEqual([]);
    expect(survey.ollama).toBe(false);
    expect(survey.chat).toEqual(["qwen2.5:7b"]);
  });

  it("says there is no model check when the host does not answer like Ollama", async () => {
    const io = fakeIo([]);
    const check = scriptedCheck({ version: null, caps: CAPS });
    const survey = await surveyLocalModels(io, check, BASE, ["some-model", "nomic-embed-text"]);
    expect(io.out).toEqual([INIT_PROMPTS.modelCheckNoHost]);
    expect(check.calls).toEqual(["version"]);
    expect(survey.ollama).toBe(false);
    expect(survey.chat).toEqual(["some-model"]);
  });

  it("hides embedding models by what the host reports, warns on vision and thinking, names unknowns", async () => {
    const io = fakeIo([]);
    const ids = Object.keys(CAPS);
    const survey = await surveyLocalModels(io, scriptedCheck({ caps: CAPS }), BASE, ids);
    expect(survey.ollama).toBe(true);
    expect(survey.chat).toEqual([
      "qwen2.5vl:7b",
      "qwen2.5:7b",
      "qwen3:8b",
      "embedder-chat:3b",
      "llava-ish:7b",
    ]);
    expect(survey.chat).not.toContain("bge-m3:latest");
    expect(io.out).toContain(INIT_PROMPTS.modelCheckVision("qwen2.5vl:7b"));
    expect(io.out).toContain(INIT_PROMPTS.modelCheckThinking("qwen3:8b"));
    expect(io.out).toContain(INIT_PROMPTS.modelCheckUnknown("0.40.22", ["llava-ish:7b"]));
    // Unknown is never guessed from the name.
    expect(io.out).not.toContain(INIT_PROMPTS.modelCheckVision("llava-ish:7b"));
    expect(io.out).not.toContain(INIT_PROMPTS.modelCheckVision("qwen2.5:7b"));
    expect(io.out).toContain(INIT_PROMPTS.modelCheckRecommend(true));
  });

  it("tells a failed /api/show apart from an older Ollama that does not describe models", async () => {
    const io = fakeIo([]);
    await surveyLocalModels(
      io,
      scriptedCheck({ caps: { "a:1b": "failed", "b:1b": null, "c:1b": ["completion"] } }),
      BASE,
      ["a:1b", "b:1b", "c:1b"],
    );
    expect(io.out).toContain(INIT_PROMPTS.modelCheckUnread(["a:1b"]));
    expect(io.out).toContain(INIT_PROMPTS.modelCheckUnknown("0.40.22", ["b:1b"]));
  });

  it("names the pull command for the measured model when it is not installed", async () => {
    const io = fakeIo([]);
    await surveyLocalModels(io, scriptedCheck({ caps: CAPS }), BASE, ["qwen2.5vl:7b"]);
    const line = INIT_PROMPTS.modelCheckRecommend(false);
    expect(io.out).toContain(line);
    expect(line).toContain(`ollama pull ${RECOMMENDED_LOCAL_MODEL}`);
    expect(line).toContain(RECOMMENDED_LOCAL_MODEL_SIZE);
  });

  it("matches the measured model with or without :latest-style tags only by Ollama's own key", async () => {
    const io = fakeIo([]);
    await surveyLocalModels(io, scriptedCheck({ caps: CAPS }), BASE, ["QWEN2.5:7B"]);
    expect(io.out).toContain(INIT_PROMPTS.modelCheckRecommend(true));
  });
});

async function survey(ids: string[], s: Scripted = { caps: CAPS }) {
  return surveyLocalModels(fakeIo([]), scriptedCheck(s), BASE, ids);
}

describe("checkChosenLocalModel", () => {
  it("says how to install a model the host does not have, and asks nothing", async () => {
    const io = fakeIo([]);
    const check = scriptedCheck({ caps: CAPS });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5vl:7b"]), "win32");
    expect(io.out).toEqual([INIT_PROMPTS.modelCheckNotInstalled("qwen2.5:7b")]);
    expect(io.prompts).toEqual([]);
    expect(check.calls).toEqual([]);
  });

  it("does not repeat the survey's vision warning, and loads nothing on the default answer", async () => {
    const io = fakeIo([""]);
    const check = scriptedCheck({ caps: CAPS });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5vl:7b", await survey(["qwen2.5vl:7b"]), "win32");
    expect(io.out).toEqual([]);
    expect(io.prompts).toEqual([INIT_PROMPTS.modelCheckLoad("qwen2.5vl:7b")]);
    expect(check.calls).toEqual(["loaded:qwen2.5vl:7b"]);
  });

  it("only describes a copy another program loaded: no question, no load, no unload, no verdict", async () => {
    const io = fakeIo([]);
    const check = scriptedCheck({ before: { window: 4096, size: 5e9, sizeVram: 5e9 } });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "win32");
    expect(io.prompts).toEqual([]);
    expect(check.calls).toEqual(["loaded:qwen2.5:7b"]);
    expect(io.out).toEqual([INIT_PROMPTS.modelCheckLoadedElsewhere("qwen2.5:7b", 4096)]);
    expect(io.out.join("\n")).not.toContain("extract needs at least");
  });

  it("re-checks right before loading: loaded meanwhile means no load and no unload", async () => {
    const io = fakeIo(["y"]);
    const check = scriptedCheck({ beforeSeq: [null, { window: 32768, size: 5e9, sizeVram: 5e9 }] });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "win32");
    expect(check.calls).toEqual(["loaded:qwen2.5:7b", "loaded:qwen2.5:7b"]);
    expect(io.out).toEqual([INIT_PROMPTS.modelCheckLoadedElsewhere("qwen2.5:7b", 32768)]);
  });

  it("on yes, says it is loading, loads, reads, unloads, and names the platform fix for a small context", async () => {
    const io = fakeIo(["y"]);
    const check = scriptedCheck({ loaded: { window: 4096, size: 5e9, sizeVram: 5e9 } });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "win32");
    expect(check.calls).toEqual([
      "loaded:qwen2.5:7b",
      "loaded:qwen2.5:7b",
      "load:qwen2.5:7b",
      "loaded:qwen2.5:7b",
      "unload:qwen2.5:7b",
    ]);
    const line = INIT_PROMPTS.modelCheckWindowSmall("qwen2.5:7b", 4096, "win32");
    expect(io.out).toEqual([INIT_PROMPTS.modelCheckLoading("qwen2.5:7b"), line]);
    expect(line).toContain("setx OLLAMA_CONTEXT_LENGTH 16384");
    expect(line).toContain(HTTP_EXTRACT_MIN_WINDOW.toLocaleString("en-GB"));
  });

  it("unloads even when reading /api/ps throws", async () => {
    const io = fakeIo(["y"]);
    const check = scriptedCheck({});
    const orig = check.loaded.bind(check);
    let n = 0;
    check.loaded = async (b, m) => {
      n += 1;
      if (n === 3) throw new Error("boom");
      return orig(b, m);
    };
    await expect(
      checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "win32"),
    ).rejects.toThrow("boom");
    expect(check.calls).toContain("unload:qwen2.5:7b");
  });

  it("says how much is on the GPU when part runs on the CPU", async () => {
    const io = fakeIo(["yes"]);
    const check = scriptedCheck({ loaded: { window: 16384, size: 8e9, sizeVram: 6e9 } });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "linux");
    expect(io.out.slice(1)).toEqual([INIT_PROMPTS.modelCheckSpilled("qwen2.5:7b", 75)]);
  });

  it("says it runs on the CPU when nothing is on a GPU (no GPU claim)", async () => {
    const io = fakeIo(["y"]);
    const check = scriptedCheck({ loaded: { window: 16384, size: 5e9, sizeVram: 0 } });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "linux");
    expect(io.out.slice(1)).toEqual([INIT_PROMPTS.modelCheckCpuOnly("qwen2.5:7b")]);
  });

  it("claims fully on the GPU only when the host says so; otherwise names the context only", async () => {
    const io = fakeIo(["y"]);
    const check = scriptedCheck({ loaded: { window: 16384, size: 5e9, sizeVram: 5e9 } });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "darwin");
    expect(io.out.slice(1)).toEqual([INIT_PROMPTS.modelCheckWindowOk("qwen2.5:7b", 16384)]);
    const io2 = fakeIo(["y"]);
    const check2 = scriptedCheck({ loaded: { window: 16384, size: null, sizeVram: null } });
    await checkChosenLocalModel(io2, check2, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "darwin");
    expect(io2.out.slice(1)).toEqual([INIT_PROMPTS.modelCheckWindowOnly("qwen2.5:7b", 16384)]);
  });

  it("tells a failed load apart from a context the host did not report", async () => {
    const io = fakeIo(["y"]);
    const check = scriptedCheck({ loads: false });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "win32");
    expect(check.calls).toEqual(["loaded:qwen2.5:7b", "loaded:qwen2.5:7b", "load:qwen2.5:7b"]);
    expect(io.out).toEqual([
      INIT_PROMPTS.modelCheckLoading("qwen2.5:7b"),
      INIT_PROMPTS.modelCheckLoadFailed("qwen2.5:7b"),
    ]);
    const io2 = fakeIo(["y"]);
    const check2 = scriptedCheck({ loaded: { window: null, size: 5e9, sizeVram: 5e9 } });
    await checkChosenLocalModel(io2, check2, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "win32");
    expect(io2.out.slice(1)).toEqual([INIT_PROMPTS.modelCheckWindowUnreported("qwen2.5:7b")]);
    expect(check2.calls).toContain("unload:qwen2.5:7b");
  });

  it("never treats a failed /api/ps read as not loaded: first read fails → no question, no load", async () => {
    const io = fakeIo(["y"]);
    const check = scriptedCheck({ before: "failed" });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "win32");
    expect(io.prompts).toEqual([]);
    expect(check.calls).toEqual(["loaded:qwen2.5:7b"]);
    expect(io.out).toEqual([INIT_PROMPTS.modelCheckPsUnread]);
  });

  it("re-check fails after the yes → no load, no unload", async () => {
    const io = fakeIo(["y"]);
    const check = scriptedCheck({ beforeSeq: [null, "failed"] });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "win32");
    expect(check.calls).toEqual(["loaded:qwen2.5:7b", "loaded:qwen2.5:7b"]);
    expect(io.out).toEqual([INIT_PROMPTS.modelCheckPsUnread]);
  });

  it("read after our own load fails → still unloads, says the context was not checked", async () => {
    const io = fakeIo(["y"]);
    const check = scriptedCheck({ loaded: "failed" });
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "win32");
    expect(check.calls).toContain("unload:qwen2.5:7b");
    expect(io.out).toEqual([INIT_PROMPTS.modelCheckLoading("qwen2.5:7b"), INIT_PROMPTS.modelCheckPsUnread]);
  });

  it("asks again on an answer that is not yes or no", async () => {
    const io = fakeIo(["maybe", "n"]);
    const check = scriptedCheck({});
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", await survey(["qwen2.5:7b"]), "win32");
    expect(io.prompts.length).toBe(2);
    expect(check.calls).toEqual(["loaded:qwen2.5:7b"]);
  });

  it("checks nothing on a host that is not Ollama", async () => {
    const io = fakeIo(["y"]);
    const check = scriptedCheck({ version: null });
    const s = await surveyLocalModels(fakeIo([]), check, BASE, ["qwen2.5:7b"]);
    await checkChosenLocalModel(io, check, BASE, "qwen2.5:7b", s, "win32");
    expect(io.out).toEqual([]);
    expect(io.prompts).toEqual([]);
  });
});

describe("contextFixLine", () => {
  it("names a number and the platform's own way to set it", () => {
    expect(contextFixLine("win32")).toContain("setx OLLAMA_CONTEXT_LENGTH 16384");
    expect(contextFixLine("darwin")).toContain("launchctl setenv OLLAMA_CONTEXT_LENGTH 16384");
    expect(contextFixLine("linux")).toContain('Environment="OLLAMA_CONTEXT_LENGTH=16384"');
    for (const p of ["win32", "darwin", "linux"] as const) expect(contextFixLine(p)).toContain("16,384");
  });
});

describe("askMoreSettings with the model check", () => {
  it("runs the check around the local-model question in the settings walk", async () => {
    // cliModel, cliIntegrateModel, timeout, httpExtract (keep on), base URL, model (keep), load? (y), on-fail
    const io = fakeIo(["", "", "", "", "", "", "y", ""]);
    const check = scriptedCheck({
      caps: CAPS,
      loaded: { window: 8192, size: 5e9, sizeVram: 5e9 },
    });
    await askMoreSettings(
      io,
      {},
      {
        cwd: () => "",
        exists: () => false,
        platform: () => "win32",
        probeHttp: async () => ({ ok: true, ids: ["qwen2.5vl:7b", "bge-m3:latest"] }),
        ollama: check,
      },
      {
        gate: false,
        shown: { ...SHIPPED_MORE_SHOWN, httpExtract: true, httpModel: "qwen2.5vl:7b" },
      },
    );
    const modelPrompt = io.prompts.find((p) => p.startsWith("Local chat model"));
    expect(modelPrompt).toBeDefined();
    expect(modelPrompt).not.toContain("bge-m3");
    expect(io.out).toContain(INIT_PROMPTS.modelCheckVision("qwen2.5vl:7b"));
    expect(io.prompts).toContain(INIT_PROMPTS.modelCheckLoad("qwen2.5vl:7b"));
    expect(check.calls).toContain("load:qwen2.5vl:7b");
    expect(io.out).toContain(INIT_PROMPTS.modelCheckLoading("qwen2.5vl:7b"));
    expect(io.out).toContain(INIT_PROMPTS.modelCheckWindowOk("qwen2.5vl:7b", 8192));
    expect(check.calls).toContain("unload:qwen2.5vl:7b");
  });
});
