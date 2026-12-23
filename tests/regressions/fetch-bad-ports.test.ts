/**
 * fix/web-form-port-flake — one definition of the ports a browser and Node's
 * fetch refuse ("bad ports", Fetch standard § port blocking), and every
 * loopback server a browser or fetch opens picks again when bound on one.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { FETCH_BAD_PORTS, isFetchBadPort } from "../../src/fetch-bad-ports.js";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

// The ports at or above 1024 on the Fetch standard's bad-port list — the only
// ones an ephemeral bind can be handed (Windows hands out from 1024).
// https://fetch.spec.whatwg.org/#port-blocking
const SPEC_HIGH = [
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665,
  6666, 6667, 6668, 6669, 6679, 6697, 10080,
];

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
  );
}

describe("FETCH_BAD_PORTS", () => {
  it("holds every bad port an ephemeral bind can be handed", () => {
    for (const p of SPEC_HIGH) expect(FETCH_BAD_PORTS.has(p), String(p)).toBe(true);
    expect([...FETCH_BAD_PORTS].filter((p) => p >= 1024).sort((a, b) => a - b)).toEqual(SPEC_HIGH);
  });

  it("every listed port is one Node's fetch really refuses (no invented entries)", async () => {
    for (const p of FETCH_BAD_PORTS) {
      if (p === 0) continue;
      const err = await fetch(`http://127.0.0.1:${p}/`).then(
        () => null,
        (e: unknown) => e as Error & { cause?: Error },
      );
      expect(String(err?.cause?.message ?? err?.cause), String(p)).toMatch(/bad port/);
    }
  });

  it("isFetchBadPort answers from the list", () => {
    expect(isFetchBadPort(6000)).toBe(true);
    expect(isFetchBadPort(10080)).toBe(true);
    for (const p of [1024, 5999, 6001, 6670, 10079, 10081, 65535]) {
      expect(isFetchBadPort(p), String(p)).toBe(false);
    }
  });
});

describe("loopback servers a browser or fetch opens", () => {
  it("every src file that listens on port 0 checks the bound port", () => {
    const files = walk(path.join(ROOT, "src")).filter((f) => f.endsWith(".ts"));
    const listeners = files.filter((f) => /\.listen\(\s*0\b/.test(readFileSync(f, "utf8")));
    expect(listeners.length).toBeGreaterThan(0);
    for (const f of listeners) {
      expect(readFileSync(f, "utf8"), path.relative(ROOT, f)).toMatch(/isFetchBadPort/);
    }
  });

  it("test stubs listen through the shared helper, never a bare listen(0)", () => {
    const files = walk(path.join(ROOT, "tests")).filter(
      (f) => f.endsWith(".ts") && !f.includes(`${path.sep}helpers${path.sep}`),
    );
    const bare = files.filter((f) => /\.listen\(\s*0\s*,/.test(readFileSync(f, "utf8")));
    expect(bare.map((f) => path.relative(ROOT, f))).toEqual([]);
  });
});
