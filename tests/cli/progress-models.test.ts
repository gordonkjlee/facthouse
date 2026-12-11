import { describe, it, expect } from "vitest";
import { stageModelLabel, cliModelForStage } from "../../src/intelligence/stage-router.js";
import { defaultServerConfig } from "../../src/config.js";
import { INIT_PROMPTS } from "../../src/cli/init-knobs.js";
import { progressModels } from "../../src/cli/tty-progress.js";
import { CLI_DEFAULT_INTEGRATE_MODEL, CLI_DEFAULT_MODEL } from "../../src/types/config.js";

const NO_ENV = {} as NodeJS.ProcessEnv;

describe("the model each step runs on", () => {
  it("shipped defaults: extract on the extract model, integrate on the integrate model", () => {
    const intel = defaultServerConfig().intelligence;
    expect(stageModelLabel(intel, "extract", NO_ENV)).toBe(`cli/${CLI_DEFAULT_MODEL}`);
    expect(stageModelLabel(intel, "supersede", NO_ENV)).toBe(`cli/${CLI_DEFAULT_INTEGRATE_MODEL}`);
    expect(stageModelLabel(intel, "summarise", NO_ENV)).toBe(`cli/${CLI_DEFAULT_INTEGRATE_MODEL}`);
  });

  it("a listed stage model wins, as the router picks it", () => {
    const intel = {
      ...defaultServerConfig().intelligence,
      stages: { supersede: { model: "opus" } },
    };
    expect(cliModelForStage(intel, "supersede")).toBe("opus");
    expect(stageModelLabel(intel, "supersede", NO_ENV)).toBe("cli/opus");
  });

  it("one model for every stage when integrate is not set apart", () => {
    const intel = {
      ...defaultServerConfig().intelligence,
      cli: { model: "sonnet" },
    };
    expect(stageModelLabel(intel, "extract", NO_ENV)).toBe("cli/sonnet");
    expect(stageModelLabel(intel, "supersede", NO_ENV)).toBe("cli/sonnet");
  });

  it("the heuristic has no model", () => {
    const intel = { ...defaultServerConfig().intelligence, provider: "heuristic" as const };
    expect(stageModelLabel(intel, "extract", NO_ENV)).toBe("heuristic");
  });

  it("the header lists each distinct integrate model once", () => {
    const intel = defaultServerConfig().intelligence;
    expect(progressModels(intel, { extract: true, integrate: true }, NO_ENV)).toEqual({
      extract: `cli/${CLI_DEFAULT_MODEL}`,
      integrate: `cli/${CLI_DEFAULT_INTEGRATE_MODEL}`,
    });
    expect(progressModels(intel, { extract: false, integrate: true }, NO_ENV).extract).toBeUndefined();
  });

  it("the header names only the steps that run", () => {
    expect(INIT_PROMPTS.progressModels({ integrate: "cli/sonnet" })).toBe("Models: integrate cli/sonnet");
  });
});

describe("closing lines", () => {
  it("init's last line says how long the import took", () => {
    expect(INIT_PROMPTS.integrated(1189, 0, "/home/alex/.facthouse", 8_460_000)).toBe(
      "Integrated 1189 fact(s) in 2h 21m.",
    );
    expect(INIT_PROMPTS.integrated(3, 0, "/home/alex/.facthouse")).toBe("Integrated 3 fact(s).");
  });
});
