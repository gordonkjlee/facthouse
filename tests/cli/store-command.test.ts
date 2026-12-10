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
import { retryQuarantineCommand } from "../../src/cli/query.js";

const SPACED = "C:/Users/alex/.facthouse trial";
const NAMED = `--data "${SPACED}"`;

describe("storeCommand", () => {
  it("appends the store, with forward slashes, quoted when it has a space", () => {
    expect(storeCommand("consolidate --all", "C:\\Users\\alex\\.facthouse")).toBe(
      "facthouse consolidate --all --data C:/Users/alex/.facthouse",
    );
    expect(storeCommand("consolidate", SPACED)).toBe(`facthouse consolidate ${NAMED}`);
  });
});

describe("every printed consolidate command names its store", () => {
  const messages: Record<string, string> = {
    extractInterrupted: INIT_PROMPTS.extractInterrupted(5, SPACED),
    extractDegradedKept: INIT_PROMPTS.extractDegradedKept(9, SPACED),
    extractDegradedHeld: INIT_PROMPTS.extractDegradedHeld(SPACED),
    integrated: INIT_PROMPTS.integrated(3, 7, SPACED),
    copyNext: INIT_PROMPTS.copyNext(SPACED),
    semanticBackfill: INIT_PROMPTS.semanticBackfill(SPACED),
    retryQuarantine: retryQuarantineCommand(SPACED),
  };
  for (const [name, text] of Object.entries(messages)) {
    it(name, () => {
      expect(text).toMatch(/facthouse consolidate/);
      expect(text).toContain(NAMED);
    });
  }

  it("Stopped with nothing waiting prints no command", () => {
    expect(INIT_PROMPTS.extractInterrupted(0, SPACED)).toBe("Stopped.");
  });
});

/**
 * Guard for the next message: a template that prints `${CLI_NAME} consolidate`
 * (or a literal `facthouse consolidate`) outside a comment bypasses
 * storeCommand. Comments and doc strings that name the verb are fine.
 */
describe("no printed consolidate command bypasses storeCommand", () => {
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

  it("has no bare consolidate command in a string", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, i) => {
        const code = line.trim();
        if (code.startsWith("*") || code.startsWith("//") || code.startsWith("/*")) return;
        if (/\$\{CLI_NAME\} consolidate|["'`]facthouse consolidate/.test(line)) {
          offenders.push(`${path.relative(root, file)}:${i + 1}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
