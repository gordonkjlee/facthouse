/**
 * `extraction.read` where it is reported: stats, get_stats, the run line,
 * the last-run record, and doctor's warning on an unknown value.
 * Synthetic stores only.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDatabase, closeDatabase, type Db } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { getStats } from "../../src/db/stats.js";
import { formatStats } from "../../src/cli/query.js";
import { runDoctor, storeModelsOf, type DoctorContext, type StoreProbe } from "../../src/cli/doctor.js";
import { parseExtractLastRun } from "../../src/db/extract-health.js";
import { extractRunLines } from "../../src/intelligence/http.js";
import { newExtractEventCounts } from "../../src/intelligence/types.js";
import { DEFAULT_READ_SCOPE } from "../../src/intelligence/read-scope.js";
import { SCHEMA_VERSION } from "../../src/db/schema-version.js";

const HOME = "C:/Users/alex";
const STORE = `${HOME}/.facthouse`;

let db: Db | undefined;
let dir: string | undefined;
afterEach(async () => {
  if (db) await closeDatabase(db);
  db = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("stats and get_stats", () => {
  it("report the configured read scope", async () => {
    db = openDatabase(":memory:");
    await applySchema(db);
    const stats = await getStats(db, null, undefined, { readScope: "excerpts" });
    expect(stats.extract.read).toBe("excerpts");
    expect((await getStats(db)).extract.read).toBe(DEFAULT_READ_SCOPE);
    dir = mkdtempSync(path.join(tmpdir(), "read-stats-"));
    expect(formatStats(stats, dir)).toMatch(/\n {4}reads {15}excerpts\n/);
  });
});

describe("the run line", () => {
  const base = {
    model: "http/qwen2.5:7b",
    calls: 3,
    window: 8192,
    windowSource: "host-confirmed" as const,
    probes: 1,
    splits: 0,
    events: newExtractEventCounts(),
  };
  it("says what was shortened and skipped, only when non-zero", () => {
    expect(extractRunLines({ ...base, read: { shortened: 12, repeats: 3 } })).toContain(
      "Read: 12 tool lines shortened, 3 repeated outputs skipped.",
    );
    expect(extractRunLines({ ...base, read: { shortened: 1, repeats: 0 } })).toContain(
      "Read: 1 tool line shortened, 0 repeated outputs skipped.",
    );
    expect(extractRunLines({ ...base, read: { shortened: 0, repeats: 0 } }).some((l) => l.startsWith("Read:"))).toBe(false);
  });
});

describe("the last-run record", () => {
  it("keeps the read counts (display only) and still reads an older record", () => {
    const run = {
      model: "http/qwen2.5:7b",
      window: null,
      window_source: null,
      lines: 10,
      ms: 1000,
      calls: 1,
      clean: 1,
      cuts_by_rule: { prompt: 0, answer: 0, shift: 0, half: 0 },
      loops: 0,
      at: "2026-12-13T10:00:00.000Z",
    };
    expect(parseExtractLastRun(JSON.stringify({ ...run, read: "excerpts", repeats: 2, left_out: 0, shortened: 5 }))).toMatchObject({
      read: "excerpts",
      repeats: 2,
      left_out: 0,
      shortened: 5,
    });
    expect(parseExtractLastRun(JSON.stringify(run))).not.toHaveProperty("read");
  });
});

describe("doctor", () => {
  function ctxFor(probe: StoreProbe): DoctorContext {
    return {
      home: HOME,
      env: {},
      cwd: `${HOME}/Desktop`,
      platform: "win32",
      cliVersion: "0.57.0",
      cliStore: STORE,
      readText: () => null,
      isDir: (p) => p.toLowerCase() === STORE.toLowerCase(),
      listDir: () => [],
      probeStore: (d) => (d.toLowerCase() === STORE.toLowerCase() ? probe : { provider: "sqlite", missing: true }),
      sleep: async () => {},
    };
  }
  const probe = (doc: unknown): StoreProbe => ({
    provider: "sqlite",
    schema: SCHEMA_VERSION,
    backups: 0,
    models: storeModelsOf(doc, {}),
    extract: {},
  });

  it("warns on an unknown extraction.read, and only then", async () => {
    const bad = await runDoctor(ctxFor(probe({ extraction: { read: "everything" } })));
    const warn = bad.findings.find((f) => f.text.includes("extraction.read"));
    expect(warn).toBeDefined();
    expect(warn!.severity).toBe("warn");
    expect(warn!.text).toContain('"everything"');
    expect(warn!.text).toContain(`extract reads ${DEFAULT_READ_SCOPE}`);
    for (const doc of [{}, { extraction: { read: "excerpts" } }, { extraction: { read: "conversation" } }]) {
      const ok = await runDoctor(ctxFor(probe(doc)));
      expect(ok.findings.some((f) => f.text.includes("extraction.read"))).toBe(false);
    }
  });
});
