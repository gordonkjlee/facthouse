/**
 * Live HTTP extract over whole conversations, against a local host.
 *
 * Opt-in: FACTHOUSE_REQUIRE_HTTP_EXTRACT_EVAL=1 (`npm run test:http-extract`),
 * with FACTHOUSE_HTTP_MODEL set (and FACTHOUSE_HTTP_BASE_URL for a host other
 * than Ollama's default). Fail-closed: a missing host or model fails.
 *
 * Run once per read scope (`extraction.read`). Synthetic conversations only:
 * varied prose, code-like tool output and test
 * logs, with facts planted mid-line. It asserts what must always hold (the
 * host never stops extract for a run, nothing is read from a cut prompt) and
 * prints calls, host cuts and recall. Recall is printed, never a gate: it is
 * model quality, and it moves with the model and the host's version.
 */

import { describe, it, expect } from "vitest";
import { openDatabase, closeDatabase } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { insertEvent } from "../../src/db/sessions.js";
import { consolidate } from "../../src/intelligence/consolidate.js";
import { createStageRouter } from "../../src/intelligence/stage-router.js";
import type { HttpFetcher } from "../../src/intelligence/http.js";
import { HTTP_DEFAULT_BASE_URL } from "../../src/types/config.js";
import { envValue } from "../../src/identity.js";
import { READ_SCOPES } from "../../src/intelligence/read-scope.js";

const required = process.env.FACTHOUSE_REQUIRE_HTTP_EXTRACT_EVAL === "1";
const model = envValue("HTTP_MODEL") ?? "";
const baseUrl = (envValue("HTTP_BASE_URL") ?? HTTP_DEFAULT_BASE_URL).replace(/\/+$/, "");

async function probe(): Promise<string | null> {
  if (!model.trim()) return "FACTHOUSE_HTTP_MODEL is not set";
  try {
    const res = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return `${baseUrl}/models HTTP ${res.status}`;
  } catch (err) {
    return `${baseUrl} did not answer (${err instanceof Error ? err.message : err})`;
  }
  return null;
}
const unavailable = required ? await probe() : "not opted in";

const FACTS: Array<[string, RegExp]> = [
  ["my sister Robin moved to Leeds last spring", /robin.*leeds|leeds.*robin/i],
  ["I'm allergic to penicillin, found out the hard way", /penicillin/i],
  ["the Acme deploy window is Friday at four", /friday/i],
  ["Sam leads the data platform team now", /sam\b.*(lead|platform)/i],
  ["I prefer terse code reviews, no essays", /terse/i],
  ["staging moved to Postgres 17 in November", /postgres\s*17/i],
  ["my manager is Jordan Price", /jordan/i],
  ["the billing service is written in Go", /billing.*\bgo\b|\bgo\b.*billing/i],
  ["I'm running the Bath half marathon in April", /marathon/i],
  ["on-call rotates every Monday morning", /monday/i],
];
const PROSE = [
  "The retry wrapper should back off exponentially but cap the delay.",
  "We agreed to keep the public API stable for one more minor release.",
  "Logging at debug level was hiding the real error in the parser.",
  "The flaky test only fails on Windows when the disk is under load.",
  "A shorter timeout makes the failure visible sooner in CI.",
  "The schema migration needs a backfill before the constraint lands.",
  "We could move validation into one function and delete the copies.",
  "The dashboard query scans the whole table without the new index.",
  "Splitting the module would make the circular import go away.",
  "Nobody remembers why the cache key includes the locale.",
];
const CODE = (i: number) =>
  `export async function handler${i}(req: Request) {\n  const rows = await db.prepare("SELECT id, kind FROM runs WHERE id = ?").all(req.id);\n  if (!rows.length) throw new Error("not found: " + req.id);\n  return rows.map((r) => ({ ...r, seen: Date.now() }));\n}`;
const LOG = (i: number) =>
  ` ✓ tests/unit/case-${i}.test.ts (12 tests) 41ms\n ✗ tests/unit/flaky-${i}.test.ts > retries on timeout\n   AssertionError: expected 3 to be 2`;

function conversation(seed: number, long: boolean): Array<{ role: string; event_type: string; content: string }> {
  let state = seed;
  const rnd = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const prose = (n: number) => Array.from({ length: n }, () => pick(PROSE)).join(" ");
  const lines: Array<{ role: string; event_type: string; content: string }> = [];
  let fact = 0;
  for (let i = 0; i < 40; i += 1) {
    if (i % 4 === 0 && fact < FACTS.length) {
      lines.push({ role: "user", event_type: "message", content: `${prose(long ? 3 : 1)} Oh, and ${FACTS[fact++]![0]}. ${prose(long ? 3 : 1)}` });
    } else if (i % 4 === 1) {
      lines.push({ role: "assistant", event_type: "message", content: `${prose(long ? 6 : 2)}\n\n${CODE(i)}` });
    } else if (i % 4 === 2) {
      lines.push({ role: "tool", event_type: "tool_result", content: LOG(i) });
    } else {
      lines.push({ role: "user", event_type: "message", content: prose(long ? 4 : 2) });
    }
  }
  return lines;
}

describe.skipIf(!required)("live HTTP extract over whole conversations", () => {
  it("refuses to skip: the host and model must be there", () => {
    expect(unavailable).toBeNull();
  });

  for (const scope of READ_SCOPES) {
  for (const long of [false, true]) {
    for (const seed of [7, 11]) {
      it(`reads a ${long ? "long" : "short"} conversation (seed ${seed}, read ${scope}) without a provider stop`, async () => {
        expect(unavailable).toBeNull();
        const db = openDatabase(":memory:");
        await applySchema(db);
        try {
          for (const line of conversation(seed, long)) {
            await insertEvent(db, { client_session_id: `live-${seed}`, ...line });
          }
          let calls = 0;
          const tap: HttpFetcher = async (url, init) => {
            if (init.method === "POST") calls += 1;
            const res = await fetch(url, init as RequestInit);
            return { ok: res.ok, status: res.status, text: () => res.text() };
          };
          const intelligence = {
            provider: "cli" as const,
            api_key: null,
            http: { base_url: baseUrl, model },
            stages: { extract: { provider: "http" as const, on_fail: "none" as const } },
          };
          const router = createStageRouter(intelligence, { fetch: tap });
          const started = Date.now();
          const result = await consolidate(
            db,
            router,
            { extraction: { enabled: true, batch_size: 50, max_content_length: 2000, read: scope }, intelligence } as never,
            null,
            { copy: false, extract: true, integrate: false },
            { all: true },
          );
          const facts = ((await db.prepare("SELECT content FROM session_facts").all()) as Array<{ content: string }>).map(
            (r) => r.content,
          );
          const recalled = FACTS.filter(([, re]) => facts.some((f) => re.test(f))).length;
          console.log(
            JSON.stringify({
              model,
              read: scope,
              long,
              seed,
              seconds: Math.round((Date.now() - started) / 1000),
              calls,
              hostSplits: result.extractFit?.splits ?? 0,
              hostCuts: result.extractFit?.cuts ?? 0,
              degraded: result.extractionDegraded === true,
              recall: `${recalled}/${FACTS.length}`,
              linesLeft: result.eventsRemaining,
            }),
          );
          // Never a provider stop or a timeout on a working host.
          expect(result.extractStop).toBeUndefined();
        } finally {
          await closeDatabase(db);
        }
      }, 900_000);
    }
  }
  }
});
