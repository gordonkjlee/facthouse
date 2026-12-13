/**
 * The suite guard (tests/helpers/store-guard.ts) must hold: no test resolves
 * the developer's real store, in this process or in a child.
 */
import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { GUARD_STORE_DIR } from "./helpers/store-guard.js";
import { withoutStoreEnv } from "./helpers/cli-env.js";
import { cliStoreDir, dataDirFromEnvOrDefault } from "../src/paths.js";

describe("store guard", () => {
  it("points every default store at a folder that does not exist", () => {
    expect(process.env.FACTHOUSE_DATA).toBe(GUARD_STORE_DIR);
    expect(existsSync(GUARD_STORE_DIR)).toBe(false);
    expect(cliStoreDir()).toBe(GUARD_STORE_DIR);
    // Walking up from the user's home cannot reach the real store either.
    expect(cliStoreDir(process.env, homedir())).toBe(GUARD_STORE_DIR);
    expect(dataDirFromEnvOrDefault()).toBe(GUARD_STORE_DIR);
  });

  it("survives the subprocess helper that strips store variables", () => {
    expect(withoutStoreEnv({ FACTHOUSE_DATA: path.join(homedir(), ".facthouse") }).FACTHOUSE_DATA).toBe(
      GUARD_STORE_DIR,
    );
  });

  it("is never the real home store", () => {
    expect(path.resolve(GUARD_STORE_DIR)).not.toBe(path.resolve(homedir(), ".facthouse"));
  });
});
