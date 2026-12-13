/**
 * Test-suite guard: no test may resolve the developer's real store.
 *
 * The CLI's default store is FACTHOUSE_DATA, else the nearest `.facthouse`
 * walking up from the current folder, else `~/.facthouse`. A test that runs
 * a verb without `--data` from a temp folder (on Windows, under the user's
 * home) walks up into the real `~/.facthouse`. Setting FACTHOUSE_DATA to a
 * folder that does not exist stops both the walk and the home fallback, for
 * this process and for every child that inherits the environment.
 * `withoutStoreEnv` puts the same value back after stripping the store keys.
 */
import { tmpdir } from "node:os";
import path from "node:path";

export const GUARD_STORE_DIR = path.join(tmpdir(), "facthouse-tests-no-store-chosen");

process.env.FACTHOUSE_DATA = GUARD_STORE_DIR;
