/**
 * Read-scope eval: which `extraction.read` loses facts, and what it saves.
 *
 * Two layers:
 *   1. Hermetic (always in `npm test`): the fixture self-test (every planted
 *      fact sits where its stratum says, inside `all`'s prefix, and each
 *      scope's cut keeps or drops it as designed) and the decision rule.
 *   2. Live (opt-in): `npm run test:read-scope` with FACTHOUSE_HTTP_MODEL set
 *      (and FACTHOUSE_HTTP_BASE_URL for a host other than Ollama's default).
 *      Fail-closed: a missing host or model fails. Per seed: `all` twice (A1,
 *      A2: the client sends no sampling seed, so these are plain repeats) and
 *      each other scope once. Prints a row per run and the decision.
 *
 * Synthetic only: Alex, Acme, C:/dev/app.
 */

import { describe, it, expect } from "vitest";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDatabase, closeDatabase } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import { insertEvent } from "../../src/db/sessions.js";
import { consolidate } from "../../src/intelligence/consolidate.js";
import { createStageRouter } from "../../src/intelligence/stage-router.js";
import type { HttpFetcher } from "../../src/intelligence/http.js";
import { mapTranscriptLine } from "../../src/sources/claude-code.js";
import {
  READ_SCOPES,
  asRawLines,
  prepareCandidates,
  type ReadScope,
} from "../../src/intelligence/read-scope.js";
import { HTTP_DEFAULT_BASE_URL } from "../../src/types/config.js";
import { envValue } from "../../src/identity.js";
import type { SessionEvent } from "../../src/types/data.js";
import type { NewSessionEvent } from "../../src/db/sessions.js";
import {
  GATED_METRICS,
  NOISE_WORDS,
  buildReadScopeFixture,
  recallQualifies,
  type GoldFact,
  type ModeRuns,
  type SeedCounts,
} from "../helpers/read-scope-fixture.js";

const required = process.env.FACTHOUSE_REQUIRE_READ_SCOPE_EVAL === "1";
const model = envValue("HTTP_MODEL") ?? "";
const baseUrl = (envValue("HTTP_BASE_URL") ?? HTTP_DEFAULT_BASE_URL).replace(/\/+$/, "");
const SEEDS = [1, 2, 3, 4, 5];
const CAP = 2000;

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

/** The fixture's lines as the copy maps them. */
function mapped(seed: number): { fixture: ReturnType<typeof buildReadScopeFixture>; events: NewSessionEvent[] } {
  const fixture = buildReadScopeFixture(seed);
  const events = fixture.lines.flatMap((line, i) =>
    mapTranscriptLine(line, fixture.sessionId, `C:/dev/app/${fixture.sessionId}.jsonl`, i + 1),
  );
  return { fixture, events };
}

function asStored(events: NewSessionEvent[]): SessionEvent[] {
  return events.map(
    (e, i) =>
      ({
        id: `e${i}`,
        mcp_session_id: null,
        client_session_id: e.client_session_id ?? null,
        sequence: i + 1,
        event_type: e.event_type,
        role: e.role,
        content_type: e.content_type ?? "text",
        content: e.content,
        content_ref: null,
        speaker: e.speaker ?? null,
        metadata: e.metadata ?? null,
        created_at: "2026-12-01T00:00:00.000Z",
        occurred_at: e.occurred_at ?? null,
      }) as SessionEvent,
  );
}

function sentText(events: SessionEvent[], scope: ReadScope): string {
  const raw = asRawLines(events);
  return prepareCandidates(raw, [], scope, CAP).send.map((e) => e.content ?? "").join("\n\u0000\n");
}

describe("read-scope fixture (self-test)", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}: every fact is where its stratum says`, () => {
      const { fixture, events } = mapped(seed);
      expect(fixture.facts.filter((f) => f.stratum === "A")).toHaveLength(10);
      expect(fixture.facts.filter((f) => f.stratum.startsWith("B"))).toHaveLength(15);
      for (const fact of fixture.facts) {
        const hosts = events.filter((e) => (e.content ?? "").includes(fact.planted));
        // Stated exactly once: no other line carries it.
        expect(hosts, fact.id).toHaveLength(1);
        const line = hosts[0]!;
        const text = line.content!;
        const at = text.indexOf(fact.planted);
        const end = at + fact.planted.length;
        // `all` must see every gated fact: inside today's 2000-character prefix.
        if (fact.stratum !== "B-middle") expect(end, fact.id).toBeLessThanOrEqual(CAP);
        switch (fact.stratum) {
          case "A":
            expect(line.event_type).toBe("message");
            break;
          case "B-head":
            expect(line.event_type).toBe("tool_result");
            expect(end, fact.id).toBeLessThanOrEqual(250);
            break;
          case "B-tail":
            expect(line.event_type).toBe("tool_result");
            expect(text.length).toBeGreaterThan(900);
            expect(text.length).toBeLessThanOrEqual(CAP);
            expect(at).toBeGreaterThanOrEqual(text.length - 200);
            break;
          case "B-middle": {
            expect(line.event_type).toBe("tool_result");
            expect(at).toBeGreaterThan(600);
            expect(end).toBeLessThan(text.length - 300);
            expect(text.length).toBeLessThanOrEqual(CAP);
            const hostLine = text.slice(text.lastIndexOf("\n", at) + 1, text.indexOf("\n", end));
            expect(hostLine).not.toMatch(/exit code\s*-?\d+|^error|failed/i);
            break;
          }
          case "B-edit":
            expect(line.event_type).toBe("tool_call");
            expect(text).toMatch(/"name":"(Edit|Write)"/);
            break;
        }
      }
      // Each scope's cut keeps or drops it as designed.
      const stored = asStored(events);
      const all = sentText(stored, "all");
      const excerpts = sentText(stored, "excerpts");
      const conversation = sentText(stored, "conversation");
      for (const fact of fixture.facts) {
        expect(all, `${fact.id} in all`).toContain(fact.planted);
        if (fact.stratum === "B-middle") expect(excerpts, `${fact.id} cut in excerpts`).not.toContain(fact.planted);
        else expect(excerpts, `${fact.id} in excerpts`).toContain(fact.planted);
        if (fact.stratum === "A") expect(conversation).toContain(fact.planted);
        else expect(conversation).not.toContain(fact.planted);
      }
      // Stratum C: exact repeats are sent once.
      const raw = asRawLines(stored);
      expect(prepareCandidates(raw, [], "all", CAP).repeats).toBe(5);
    });
  }

  it("is near the measured character mix (tool output 51%, calls 35%, assistant 11%, user 3%)", () => {
    const totals = { result: 0, call: 0, assistant: 0, user: 0 };
    for (const seed of SEEDS) {
      for (const e of mapped(seed).events) {
        const n = Math.min(e.content?.length ?? 0, CAP);
        if (e.event_type === "tool_result") totals.result += n;
        else if (e.event_type === "tool_call") totals.call += n;
        else if (e.role === "assistant") totals.assistant += n;
        else totals.user += n;
      }
    }
    const sum = totals.result + totals.call + totals.assistant + totals.user;
    const share = (n: number) => Math.round((100 * n) / sum);
    const mix = [share(totals.result), share(totals.call), share(totals.assistant), share(totals.user)];
    console.log(`read-scope fixture mix (result/call/assistant/user %): ${mix.join("/")}`);
    expect(Math.abs(mix[0]! - 51)).toBeLessThanOrEqual(12);
    expect(Math.abs(mix[1]! - 35)).toBeLessThanOrEqual(12);
    expect(mix[2]! + mix[3]!).toBeLessThanOrEqual(25);
  });
});

describe("read-scope decision rule", () => {
  const seeds = (xs: number[]): SeedCounts[] => xs.map((total) => ({ total, head: 6, tail: 3, edit: 3 }));
  it("the worked example does not qualify (Σloss 4 > Σnoise 2 + 1)", () => {
    const runs: ModeRuns = { A1: seeds([7, 6, 7, 8, 6]), A2: seeds([6, 6, 7, 8, 7]), M: seeds([6, 5, 6, 7, 6]) };
    const verdict = recallQualifies(runs);
    expect(verdict.per.total).toEqual({ loss: 4, noise: 2, ok: false });
    expect(verdict.ok).toBe(false);
  });
  it("a loss within noise + 1 qualifies; a gain in one stratum does not offset a loss in another", () => {
    const ok = recallQualifies({ A1: seeds([7, 6, 7, 8, 6]), A2: seeds([6, 6, 7, 8, 7]), M: seeds([6, 6, 6, 8, 6]) });
    expect(ok.ok).toBe(true);
    const mixed = recallQualifies({
      A1: [{ total: 20, head: 6, tail: 1, edit: 3 }],
      A2: [{ total: 20, head: 6, tail: 1, edit: 3 }],
      M: [{ total: 20, head: 3, tail: 3, edit: 4 }],
    });
    expect(mixed.per.head!.ok).toBe(false);
    expect(mixed.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Live

interface RunRow {
  seed: number;
  label: string;
  scope: ReadScope;
  found: Record<string, number>;
  counts: SeedCounts;
  promptChars: number;
  calls: number;
  seconds: number;
  hostCuts: number;
  noiseFacts: number;
  facts: number;
  degraded: boolean;
}

function score(facts: string[], gold: GoldFact[]): { found: Record<string, number>; counts: SeedCounts } {
  const found: Record<string, number> = { A: 0, "B-head": 0, "B-tail": 0, "B-middle": 0, "B-edit": 0 };
  for (const g of gold) if (facts.some((f) => g.match.test(f))) found[g.stratum]! += 1;
  return {
    found,
    counts: {
      total: found.A! + found["B-head"]! + found["B-tail"]! + found["B-edit"]! + found["B-middle"]!,
      head: found["B-head"]!,
      tail: found["B-tail"]!,
      edit: found["B-edit"]!,
    },
  };
}

async function runOnce(seed: number, scope: ReadScope, label: string): Promise<RunRow> {
  const { fixture, events } = mapped(seed);
  const db = openDatabase(":memory:");
  await applySchema(db);
  try {
    for (const e of events) await insertEvent(db, e);
    let calls = 0;
    let promptChars = 0;
    const tap: HttpFetcher = async (url, init) => {
      if (init.method === "POST") {
        calls += 1;
        try {
          const body = JSON.parse(String(init.body)) as { messages?: Array<{ content?: string }> };
          promptChars += (body.messages ?? []).reduce((n, m) => n + (m.content?.length ?? 0), 0);
        } catch {
          // Not a chat body.
        }
      }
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
      { extraction: { enabled: true, batch_size: 50, max_content_length: CAP, read: scope }, intelligence } as never,
      null,
      { copy: false, extract: true, integrate: false },
      { extractLimit: null },
    );
    const facts = ((await db.prepare("SELECT content FROM session_facts").all()) as Array<{ content: string }>).map(
      (r) => r.content,
    );
    const { found, counts } = score(facts, fixture.facts);
    const row: RunRow = {
      seed,
      label,
      scope,
      found,
      counts,
      promptChars,
      calls,
      seconds: Math.round((Date.now() - started) / 1000),
      hostCuts: result.extractFit?.cuts ?? 0,
      noiseFacts: facts.filter((f) => NOISE_WORDS.test(f)).length,
      facts: facts.length,
      degraded: result.extractionDegraded === true,
    };
    console.log(JSON.stringify({ model, ...row }));
    return row;
  } finally {
    await closeDatabase(db);
  }
}

describe.skipIf(!required)("live read-scope eval", () => {
  it("refuses to skip: the host and model must be there", () => {
    expect(unavailable).toBeNull();
  });

  const rows: RunRow[] = [];
  for (const seed of SEEDS) {
    it(`seed ${seed}: all twice, then each other scope once`, async () => {
      expect(unavailable).toBeNull();
      rows.push(await runOnce(seed, "all", "A1"));
      rows.push(await runOnce(seed, "all", "A2"));
      for (const scope of READ_SCOPES.filter((s) => s !== "all")) rows.push(await runOnce(seed, scope, "M"));
    }, 3_600_000);
  }

  it("decides the default from the recorded runs", () => {
    expect(rows.length).toBe(SEEDS.length * (READ_SCOPES.length + 1));
    const pick = (label: string, scope: ReadScope) =>
      SEEDS.map((s) => rows.find((r) => r.seed === s && r.label === label && r.scope === scope)!);
    const a1 = pick("A1", "all");
    const a2 = pick("A2", "all");
    const allChars = a1.reduce((n, r) => n + r.promptChars, 0);
    const verdicts: Record<string, unknown> = {};
    const qualifying: ReadScope[] = [];
    for (const scope of READ_SCOPES.filter((s) => s !== "all")) {
      const m = pick("M", scope);
      const recall = recallQualifies({ A1: a1.map((r) => r.counts), A2: a2.map((r) => r.counts), M: m.map((r) => r.counts) });
      const chars = m.reduce((n, r) => n + r.promptChars, 0);
      const saving = 1 - chars / allChars;
      const fixtureSaving = saving >= 0.35;
      verdicts[scope] = { recall, promptChars: chars, saving: Math.round(saving * 1000) / 10, fixtureSaving };
      if (recall.ok && fixtureSaving) qualifying.push(scope);
    }
    // Cheapest qualifying mode on the fixture; the owner's count is the second half of the rule.
    const byChars = (s: ReadScope) => pick("M", s).reduce((n, r) => n + r.promptChars, 0);
    const cheapest = qualifying.sort((a, b) => byChars(a) - byChars(b))[0] ?? "all";
    const summary = {
      model,
      gated: GATED_METRICS,
      allPromptChars: allChars,
      verdicts,
      defaultOnFixture: cheapest,
      rows,
    };
    const out = path.join(tmpdir(), "facthouse-read-scope-eval.json");
    writeFileSync(out, JSON.stringify(summary, null, 2));
    console.log(`read-scope decision on the fixture: ${cheapest} (details: ${out})`);
    console.log(JSON.stringify(verdicts, null, 2));
  });
});
