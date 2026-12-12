import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    // A local checkout carries private, untracked .claude/ and .grok/ trees
    // (process scripts, staged CI files). They are not the product; a stray
    // *.spec.ts there must not join the suite.
    exclude: [...configDefaults.exclude, ".claude/**", ".grok/**"],
    // No test resolves the developer's real store: FACTHOUSE_DATA points at a
    // folder that does not exist unless a test chooses one.
    setupFiles: ["tests/helpers/store-guard.ts"],
    // GitHub Windows runners sometimes run the whole suite 3-6x slower than
    // usual (one run: cli-entry 251s against a typical 87s, init 131s against
    // 22s). Spawn-heavy tests that take ~3s on a quiet runner then crossed a
    // 20s budget, a different test each time. 60s still fails a real hang well
    // inside the job's 20-minute limit; it is a wall-clock budget, not a
    // latency claim.
    testTimeout: process.platform === "win32" ? 60_000 : 5_000,
    // beforeEach/afterEach open and delete file-backed SQLite. Vitest's 10s
    // default is a load detector on a contended Windows runner (applySchema +
    // rmSync of WAL files), not a hang detector. 60s still fails a stuck close.
    hookTimeout: process.platform === "win32" ? 60_000 : 10_000,
  },
});
