/**
 * fix/web-form-port-flake — one definition of the ports a browser and Node's
 * fetch refuse ("bad ports", Fetch standard § port blocking), and every
 * loopback HTTP server goes through the one bind helper that avoids them.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { FETCH_BAD_PORTS, isFetchBadPort } from "../../src/loopback.js";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SELF = fileURLToPath(import.meta.url);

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

/** Code without comments, so neither a call nor a mention hides in one. */
function code(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** First argument text of every `.listen(` call in the source. */
function listenArgs(src: string): string[] {
  return [...src.matchAll(/\.listen\(\s*([^,)]*)/g)].map((m) => m[1]!.trim());
}

function servesHttp(src: string): boolean {
  return /createServer/.test(src) && /["']node:https?["']/.test(src);
}

const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");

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
    for (const p of [1024, 5999, 6001, 6664, 6670, 10079, 10081, 65535]) {
      expect(isFetchBadPort(p), String(p)).toBe(false);
    }
  });
});

describe("every loopback server goes through bindLoopback", () => {
  it("src: the only .listen( calls are bindLoopback's own and named pipe / socket paths", () => {
    const files = walk(path.join(ROOT, "src")).filter((f) => f.endsWith(".ts"));
    const found: string[] = [];
    for (const f of files) {
      if (rel(f) === "src/loopback.ts") continue;
      for (const arg of listenArgs(code(f))) {
        found.push(`${rel(f)}: ${arg}`);
      }
    }
    // A named pipe or Unix socket has no port; any other listen — listen(0),
    // listen(), listen(undefined), listen({ port: 0 }) — must be bindLoopback.
    expect(found.filter((x) => !/:\s*\w*(socket|pipe)\w*$/i.test(x))).toEqual([]);
    expect(found.length).toBeGreaterThan(0); // the IPC socket: the scan sees calls
  });

  it("src: every file that serves HTTP binds through bindLoopback", () => {
    const files = walk(path.join(ROOT, "src")).filter((f) => f.endsWith(".ts"));
    const http = files.filter((f) => servesHttp(code(f)));
    expect(http.map(rel)).toContain("src/cli/web.ts");
    for (const f of http) expect(code(f), rel(f)).toMatch(/\bbindLoopback\(/);
  });

  it("tests: a fake host binds through bindLoopback; a later .listen( only re-opens a port already chosen", () => {
    const files = walk(path.join(ROOT, "tests")).filter(
      (f) => f.endsWith(".ts") && f !== SELF && !rel(f).startsWith("tests/helpers/"),
    );
    const bad: string[] = [];
    for (const f of files) {
      const src = code(f);
      for (const arg of listenArgs(src)) {
        // A named port variable is a re-open of a port bindLoopback chose.
        if (!/^[A-Za-z_$][\w$]*$/.test(arg) || arg === "undefined") bad.push(`${rel(f)}: listen(${arg}`);
      }
      if (servesHttp(src) && !/\bbindLoopback\(/.test(src)) bad.push(`${rel(f)}: serves HTTP without bindLoopback`);
    }
    expect(bad).toEqual([]);
  });
});
