/**
 * `facthouse upgrade`, and the CLI verbs that upgrade inline or refuse.
 *
 * Requires a build (CI runs `build` before `test`); skips when dist is absent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { withoutStoreEnv } from "../helpers/cli-env.js";

const { openDatabase, closeDatabase, pragmaWrite } = await import("../../src/db/connection.js");
const { MIGRATIONS } = await import("../../src/db/schema.js");
const { SCHEMA_VERSION } = await import("../../src/db/schema-version.js");
const { STORE_GUARD_FUNCTION } = await import("../../src/db/store-guard.js");

const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const runnable = existsSync(CLI);

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function cli(...args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...withoutStoreEnv(process.env), FACTHOUSE_PROVIDER: "heuristic" },
    encoding: "utf-8",
  });
}

async function storeAt35(dir: string): Promise<void> {
  const db = openDatabase(path.join(dir, "memory.db"));
  for (const step of MIGRATIONS) {
    if (step.to > 35) break;
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = OFF");
    await db.transaction(() => step.apply(db, 0));
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = ON");
    await pragmaWrite(db, `user_version = ${step.to}`);
  }
  await closeDatabase(db);
}

describe.skipIf(!runnable)("facthouse upgrade", () => {
  it("upgrades after a copy, then has nothing to do", async () => {
    root = mkdtempSync(path.join(tmpdir(), "fh-cli-upgrade-"));
    await storeAt35(root);
    const recorded = spawnSync(process.execPath, [CLI, "record", "--data", root, "--content", "Alex prefers green tea."], {
      env: { ...withoutStoreEnv(process.env), FACTHOUSE_PROVIDER: "heuristic" },
      encoding: "utf-8",
    });
    expect(recorded.status, recorded.stderr).toBe(0);
    expect(recorded.stderr).toContain("This line is held until then.");
    const first = cli("upgrade", "--data", root);
    expect(first.stdout).toContain("Added 1 held line that hooks recorded");
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain(`format 35 to ${SCHEMA_VERSION}`);
    expect(first.stdout).toContain("The copy from before is at");
    expect(first.stdout).toContain("can no longer save");
    expect(readdirSync(path.join(root, "backups"))).toHaveLength(1);
    const again = cli("upgrade", "--data", root);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain(`already at format ${SCHEMA_VERSION}`);
  });

  it("upgrades without a copy when asked", async () => {
    root = mkdtempSync(path.join(tmpdir(), "fh-cli-upgrade-"));
    await storeAt35(root);
    const out = cli("upgrade", "--data", root, "--no-backup");
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("without a copy; there is no way back to the old format");
    expect(existsSync(path.join(root, "backups"))).toBe(false);
  });

  it("upgrades inline from a writing verb, with one line on stderr", async () => {
    root = mkdtempSync(path.join(tmpdir(), "fh-cli-upgrade-"));
    await storeAt35(root);
    const out = cli("consolidate", "--copy", "--data", root);
    expect(out.stderr).toContain(`Upgrading this store (format 35 to ${SCHEMA_VERSION})`);
  });

  it("refuses a writing verb, and lets stats read, on a store a newer Facthouse upgraded", async () => {
    root = mkdtempSync(path.join(tmpdir(), "fh-cli-upgrade-"));
    expect(cli("init", root, "--yes").status).toBe(0);
    const raw = new DatabaseSync(path.join(root, "memory.db"));
    raw.function(STORE_GUARD_FUNCTION, () => 999);
    raw.prepare(`UPDATE store_meta SET value = ? WHERE key = 'min_write_schema'`).run(String(SCHEMA_VERSION + 1));
    raw.close();
    const write = cli("prune", "--apply", "--data", root);
    expect(write.status).toBe(1);
    expect(write.stderr).toContain("can read it but not change it");
    const stats = cli("stats", "--data", root);
    expect(stats.status, stats.stderr).toBe(0);
    expect(stats.stdout).toContain(`changes need format ${SCHEMA_VERSION + 1}+ (older versions can only read)`);
    const upgrade = cli("upgrade", "--data", root);
    expect(upgrade.status).toBe(1);
  });

  it("says which Node it needs on one too old for the store's guard", () => {
    // Node 22.5–22.12 has node:sqlite but not DatabaseSync.function.
    const connection = new URL("../../dist/db/connection.js", import.meta.url).href;
    const script =
      `const { DatabaseSync } = await import("node:sqlite");` +
      `delete DatabaseSync.prototype.function;` +
      `const { openDatabase } = await import(${JSON.stringify(connection)});` +
      `try { openDatabase(":memory:"); console.log("opened"); } catch (e) { console.log(e.message); }`;
    const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf-8" });
    expect(out.stdout).toContain(`Facthouse needs Node 22.16 or 24+ (this is ${process.version}).`);
    expect(out.stdout).not.toContain("opened");
  });

  it("says nothing about upgrading when an empty store file is created", () => {
    root = mkdtempSync(path.join(tmpdir(), "fh-cli-upgrade-"));
    // An existing but empty memory.db is format 0: it is created, not upgraded.
    writeFileSync(path.join(root, "memory.db"), "");
    const out = cli("stats", "--data", root);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stderr).not.toContain("Upgrading");
    expect(out.stderr).not.toContain("no way back");
  });
});
