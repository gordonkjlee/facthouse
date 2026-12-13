/**
 * Env vars that select a store. Subprocess tests must drop them or a
 * developer's machine leaks into assertions. FACTHOUSE_DATA comes back as the
 * guard folder (tests/helpers/store-guard.ts); a test that means another store
 * passes --data or sets FACTHOUSE_DATA itself.
 */
import { STORE_ENV_KEYS } from "../../src/identity.js";
import { GUARD_STORE_DIR } from "./store-guard.js";

export function withoutStoreEnv(
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  for (const key of STORE_ENV_KEYS) delete env[key];
  // Never fall back to the developer's store: a verb run without --data from
  // a temp folder would otherwise walk up into the real ~/.facthouse.
  env.FACTHOUSE_DATA = GUARD_STORE_DIR;
  return env;
}
