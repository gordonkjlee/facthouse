/**
 * search / stats CLI rendering.
 *
 * The formatters are pure, so they are tested directly against synthetic
 * payloads; the dispatch, flags, and exit codes are covered by spawning the
 * real binary in tests/integration/cli-entry.test.ts.
 */

import { describe, it, expect } from "vitest";
import type { SearchResponse } from "../../src/types/data.js";
import type { KnowledgeStats } from "../../src/db/stats.js";

const query = await import("../../src/cli/query.js");
const { formatSearch } = query;
const STORE = "C:/dev/app/.facthouse";
const formatStats = (s: KnowledgeStats) => query.formatStats(s, STORE);
const formatConsolidate = (r: ConsolidationResult) => query.formatConsolidate(r, STORE);
import type { ConsolidationResult } from "../../src/intelligence/consolidate.js";

function result(content: string, domain = "preferences", subdomain: string | null = "food") {
  return {
    fact: {
      content,
      domain,
      subdomain,
      confidence: 0.9,
    },
    score: 0.1234,
    entities: [],
    source: null,
  };
}

function response(over: Partial<SearchResponse> = {}): SearchResponse {
  return {
    results: [],
    pending: [],
    episodes: [],
    coverage_estimate: 0.8,
    result_confidence: 0.7,
    suggested_refinement: null,
    ...over,
  } as SearchResponse;
}

describe("formatSearch", () => {
  it("prints a fact with the situation the user said it holds in", () => {
    // Search returns the condition rendered into the content, with the phrase beside it.
    const row = {
      ...result("The user lives in Bath (applies: for tax purposes)", "profile", null),
      applies_when: "for tax purposes",
    };
    const out = formatSearch(response({ results: [row] } as Partial<SearchResponse>), "Bath");
    expect(out).toContain("The user lives in Bath (applies: for tax purposes)");
  });

  it("says so plainly when nothing matches", () => {
    const out = formatSearch(response(), "coffee");
    expect(out).toContain('No knowledge found for "coffee"');
  });

  it("includes the refinement hint on an empty result set", () => {
    const out = formatSearch(
      response({ suggested_refinement: "Try a broader term." }),
      "coffee",
    );
    expect(out).toContain("Try a broader term.");
  });

  it("includes a system-time warning on empty and non-empty results", () => {
    const warning = "Results may be incomplete: earlier supersessions did not stamp it.";
    expect(
      formatSearch(response({ system_time_warning: warning }), "coffee"),
    ).toContain(warning);
    expect(
      formatSearch(
        response({
          results: [result("Prefers tea")] as any,
          system_time_warning: warning,
        }),
        "tea",
      ),
    ).toContain(warning);
  });

  it("renders the fact, its scope, score and confidence", () => {
    const out = formatSearch(
      response({ results: [result("Prefers dark roast coffee")] as any }),
      "coffee",
    );
    expect(out).toContain("Prefers dark roast coffee");
    expect(out).toContain("preferences/food");
    expect(out).toContain("score 0.123");
    expect(out).toContain("confidence 0.90");
  });

  it("omits the subdomain separator when there is no subdomain", () => {
    const out = formatSearch(
      response({ results: [result("The user is called Alex", "profile", null)] as any }),
      "alex",
    );
    expect(out).toContain("profile");
    expect(out).not.toContain("profile/");
  });

  it("pluralises the result count correctly", () => {
    expect(formatSearch(response({ results: [result("a")] as any }), "q")).toContain(
      "1 result for",
    );
    expect(
      formatSearch(response({ results: [result("a"), result("b")] as any }), "q"),
    ).toContain("2 results for");
  });

  it("surfaces retrieval quality so a thin result set looks thin", () => {
    const out = formatSearch(
      response({
        results: [result("Prefers dark roast coffee")] as any,
        coverage_estimate: 0.3,
        result_confidence: 0.25,
      }),
      "coffee",
    );
    expect(out).toContain("coverage 30%");
    expect(out).toContain("confidence 25%");
  });

  it("renders episode slices when K is empty and D hit", () => {
    const out = formatSearch(
      response({
        episodes: [
          {
            conversation_id: "sess-aaa",
            events: [
              {
                id: "e1",
                sequence: 1,
                role: "user",
                event_type: "message",
                content: "Alex keeps a brass kaleidoscope on the desk at Acme.",
                matched: true,
              },
            ],
          },
        ],
        suggested_refinement: "No integrated facts matched.",
      }),
      "kaleidoscope",
    );
    expect(out).toContain("No integrated facts");
    expect(out).toContain("kaleidoscope");
    expect(out).not.toContain("No knowledge found");
  });

  it("lists linked entities when a result has them", () => {
    const r = result("Robin likes sushi", "people", null);
    (r as any).entities = [{ name: "Robin" }];
    const out = formatSearch(response({ results: [r] as any }), "robin");
    expect(out).toContain("entities: Robin");
  });

  it("renders pending when nothing has integrated yet", () => {
    const out = formatSearch(
      response({
        pending: [
          {
            id: "p1",
            content: "The user prefers dark roast coffee",
            source_origin: "explicit",
            domain_hint: "preferences",
            confidence: 0.7,
            created_at: "2026-08-31T12:00:00.000Z",
            session_id: "s1",
          },
        ],
      }),
      "coffee",
    );
    expect(out).toContain("No integrated facts for \"coffee\"");
    expect(out).toContain("Pending (not yet consolidated)");
    expect(out).toContain("The user prefers dark roast coffee");
    expect(out).toContain("preferences");
    expect(out).toContain("hedge 0.70");
    expect(out).not.toContain("No knowledge found");
  });

  it("renders pending after integrated results", () => {
    const out = formatSearch(
      response({
        results: [result("Prefers tea")] as any,
        pending: [
          {
            id: "p1",
            content: "The user prefers dark roast coffee",
            source_origin: "explicit",
            domain_hint: null,
            confidence: null,
            created_at: "2026-08-31T12:00:00.000Z",
            session_id: "s1",
          },
        ],
      }),
      "prefer",
    );
    const tea = out.indexOf("Prefers tea");
    const pending = out.indexOf("Pending (not yet consolidated)");
    const coffee = out.indexOf("The user prefers dark roast coffee");
    expect(tea).toBeGreaterThanOrEqual(0);
    expect(pending).toBeGreaterThan(tea);
    expect(coffee).toBeGreaterThan(pending);
    expect(out).toContain("coverage");
  });

  it("shows pending before episodes when K is empty", () => {
    const out = formatSearch(
      response({
        pending: [
          {
            id: "p1",
            content: "The user prefers dark roast coffee",
            source_origin: "explicit",
            domain_hint: null,
            confidence: null,
            created_at: "2026-08-31T12:00:00.000Z",
            session_id: "s1",
          },
        ],
        episodes: [
          {
            conversation_id: "sess-aaa",
            events: [
              {
                id: "e1",
                sequence: 1,
                role: "user",
                event_type: "message",
                content: "coffee at the Acme kitchen",
                matched: true,
              },
            ],
          },
        ],
      }),
      "coffee",
    );
    const pending = out.indexOf("Pending (not yet consolidated)");
    const raw = out.indexOf("Raw log window");
    expect(pending).toBeGreaterThanOrEqual(0);
    expect(raw).toBeGreaterThan(pending);
    expect(out).not.toContain("No knowledge found");
  });

  it("shows the raw log window beside results that match only part of the query", () => {
    const refinement =
      "No fact contains every word of the query. `episodes` is a short raw-log window around a keyword hit.";
    const out = formatSearch(
      response({
        results: [result("The user has a blue bicycle")] as never,
        result_confidence: 0.5,
        suggested_refinement: refinement,
        episodes: [
          {
            conversation_id: "sess-aaa",
            events: [
              {
                id: "e1",
                sequence: 1,
                role: "user",
                event_type: "message",
                content: "I keep the spare key under the blue flowerpot",
                matched: true,
              },
            ],
          },
        ],
      }),
      "blue flowerpot key",
    );
    // A sentence that names the window is only honest if the window is shown.
    expect(out).toContain("The user has a blue bicycle");
    expect(out).toContain("Raw log window");
    expect(out).toContain("blue flowerpot");
    expect(out).toContain(refinement);
    expect(out.indexOf("Raw log window")).toBeGreaterThan(out.indexOf("blue bicycle"));
    expect(out).toContain("confidence 50%");
  });

  it("shows no raw log window when the search returned none", () => {
    const out = formatSearch(
      response({ results: [result("The user has a blue bicycle")] as never }),
      "blue bicycle",
    );
    expect(out).not.toContain("Raw log window");
  });
});

describe("formatStats", () => {
  function stats(over: Partial<KnowledgeStats> = {}): KnowledgeStats {
    return {
      facts: { active_latest: 0, total: 0 },
      entities: 0,
      domains: 0,
      consolidations: 0,
      domain_distribution: [],
      embeddings: [],
      events: { count: 0, bytes: 0, reclaimable: { events: 0, bytes: 0 } },
      extract: { watermark: 0, unextracted_events: 0 },
      pending_facts: 0,
      intelligence: {
        last_24h: { calls: 0, elapsed_ms: 0, by_stage: {}, by_provider: {} },
        all_time: { calls: 0, elapsed_ms: 0, by_stage: {}, by_provider: {} },
        recent: [],
      },
      ...over,
    };
  }

  it("human stats and prune output say line, never event", () => {
    // Every optional block on, so a new line in these formatters is covered.
    const out = formatStats(
      stats({
        facts: { active_latest: 4, total: 5 },
        events: {
          count: 10,
          bytes: 1024 * 1024,
          reclaimable: { events: 8, bytes: 512 * 1024 },
        },
        extract: {
          watermark: 12,
          unextracted_events: 3,
          quarantined: { chunks: 1, lines: 2 },
        },
        pending_facts: 2,
        listener: false,
      }),
    );
    expect(out).toContain("  Raw lines");
    expect(out).toContain("Reclaimable    8 lines");
    expect(out).toContain("    unextracted lines   3");
    const prunes = [
      query.formatPrune({ events: 0, bytes: 0 }, false, 20, false, STORE),
      query.formatPrune({ events: 3, bytes: 2048 }, false, 20, false, STORE),
      query.formatPrune({ events: 3, bytes: 2048 }, true, 20, false, STORE),
      query.formatPrune({ events: 3, bytes: 2048 }, true, 20, true, STORE),
    ];
    expect(prunes[1]).toContain("Removable  3 lines");
    expect(prunes[2]).toContain("Pruned raw lines");
    for (const text of [out, ...prunes]) {
      expect(text).not.toMatch(/\bevents?\b/i);
    }
  });

  it("says nothing is captured on an empty store", () => {
    expect(formatStats(stats())).toContain("Nothing captured yet.");
  });

  it("reports the current fact count", () => {
    const out = formatStats(
      stats({ facts: { active_latest: 4, total: 4 }, domains: 3 }),
    );
    expect(out).toContain("4 current");
    expect(out).not.toContain("Nothing captured yet.");
  });

  it("shows the superseded gap only when history exists", () => {
    expect(formatStats(stats({ facts: { active_latest: 4, total: 4 } }))).not.toContain(
      "superseded",
    );
    const out = formatStats(stats({ facts: { active_latest: 4, total: 6 } }));
    expect(out).toContain("6 total (2 superseded)");
  });

  it("reports semantic coverage against the current fact count, not alone", () => {
    // A bare vector count says nothing: 40 embeddings is full coverage of 40
    // facts and a failed run over 100. The proportion is the whole signal.
    const out = formatStats(
      stats({
        facts: { active_latest: 100, total: 100 },
        semantic: {
          provider: "ollama",
          model: "nomic-embed-text",
          dimensions: 768,
          stored: 40,
        },
        embeddings: [{ model: "nomic-embed-text", dimensions: 768, count: 40 }],
      }),
    );
    expect(out).toContain("nomic-embed-text @ 768d  40/100 (40%)");
    expect(out).toContain("facthouse consolidate --integrate");
    expect(out).not.toContain("leftover");
  });

  it("lists leftover vector groups when meaning-search is off", () => {
    const out = formatStats(
      stats({
        facts: { active_latest: 10, total: 10 },
        embeddings: [
          { model: "voyage-3.5-lite", dimensions: 512, count: 10 },
          { model: "nomic-embed-text", dimensions: 768, count: 3 },
        ],
      }),
    );
    expect(out).toContain("voyage-3.5-lite @ 512d  10/10 (100%)  leftover");
    expect(out).toContain("nomic-embed-text @ 768d  3/10 (30%)  leftover");
    expect(out).not.toContain("consolidate --integrate");
  });

  it("shows configured-empty coverage and names the drain", () => {
    const out = formatStats(
      stats({
        facts: { active_latest: 6186, total: 6186 },
        semantic: { provider: "ollama", model: "nomic-embed-text", stored: 0 },
        embeddings: [],
      }),
    );
    expect(out).toContain("Semantic coverage");
    expect(out).toContain("nomic-embed-text  0/6186 (0%)");
    expect(out).not.toContain("@ 0d");
    expect(out).toContain("Not yet embedded. To embed them: facthouse consolidate --integrate --data C:/dev/app/.facthouse");
  });

  it("labels leftover groups after a model change and still prints the repair line", () => {
    const out = formatStats(
      stats({
        facts: { active_latest: 100, total: 100 },
        semantic: { provider: "ollama", model: "nomic-embed-text", stored: 0 },
        embeddings: [{ model: "voyage-4-lite", dimensions: 512, count: 100 }],
      }),
    );
    expect(out).toContain("voyage-4-lite @ 512d  100/100 (100%)  leftover");
    expect(out).toContain("nomic-embed-text  0/100 (0%)");
    expect(out).toContain("facthouse consolidate --integrate");
  });

  it("prints mixed leftover and partial matching coverage", () => {
    const out = formatStats(
      stats({
        facts: { active_latest: 100, total: 100 },
        semantic: {
          provider: "ollama",
          model: "nomic-embed-text",
          dimensions: 768,
          stored: 40,
        },
        embeddings: [
          { model: "voyage-4-lite", dimensions: 512, count: 60 },
          { model: "nomic-embed-text", dimensions: 768, count: 40 },
        ],
      }),
    );
    expect(out).toContain("voyage-4-lite @ 512d  60/100 (60%)  leftover");
    expect(out).toContain("nomic-embed-text @ 768d  40/100 (40%)");
    expect(out).toContain("facthouse consolidate --integrate");
  });

  it("omits the repair line at full coverage and on an empty store", () => {
    expect(
      formatStats(
        stats({
          facts: { active_latest: 4, total: 4 },
          semantic: {
            provider: "ollama",
            model: "nomic-embed-text",
            dimensions: 768,
            stored: 4,
          },
          embeddings: [{ model: "nomic-embed-text", dimensions: 768, count: 4 }],
        }),
      ),
    ).not.toContain("consolidate --integrate");
    expect(
      formatStats(
        stats({
          semantic: { provider: "ollama", model: "nomic-embed-text", stored: 0 },
        }),
      ),
    ).toContain("(none yet)");
    expect(
      formatStats(
        stats({
          semantic: { provider: "ollama", model: "nomic-embed-text", stored: 0 },
        }),
      ),
    ).not.toContain("consolidate --integrate");
  });

  it("says nothing about semantics when the store has no vectors", () => {
    // Keyword-only is the shipped default, not a fault. An empty section
    // reading "0%" would look like breakage on a store working as configured.
    expect(formatStats(stats({ facts: { active_latest: 4, total: 4 } }))).not.toContain(
      "Semantic coverage",
    );
  });

  it("renders the domain distribution aligned", () => {
    const out = formatStats(
      stats({
        facts: { active_latest: 3, total: 3 },
        domain_distribution: [
          { domain: "preferences", count: 2 },
          { domain: "work", count: 1 },
        ],
      }),
    );
    expect(out).toContain("By domain");
    // Shorter names pad to the longest so the counts line up.
    expect(out).toContain("preferences  2");
    expect(out).toContain("work         1");
  });

  it("omits the distribution section entirely when there is nothing to show", () => {
    expect(formatStats(stats())).not.toContain("By domain");
  });

  it("reports reclaimable raw events below the old 50 MB gate", () => {
    const out = formatStats(
      stats({
        facts: { active_latest: 2, total: 2 },
        events: {
          count: 10,
          bytes: 1024 * 1024,
          reclaimable: { events: 8, bytes: 512 * 1024 },
        },
      }),
    );
    expect(out).toContain("Reclaimable");
    expect(out).toContain("8 lines");
    expect(out).toContain("facthouse prune");
  });

  it("shows store file against a budget when set", () => {
    const out = formatStats(
      stats({
        facts: { active_latest: 1, total: 1 },
        store: { bytes: 1024 * 1024 * 1024, budget_bytes: 2 * 1024 * 1024 * 1024 },
      }),
    );
    expect(out).toContain("Store file");
    expect(out).toContain("1 GB of 2 GB");
  });

  it("prints extract watermark, unextracted lines, and pending I", () => {
    const out = formatStats(
      stats({
        facts: { active_latest: 4, total: 4 },
        extract: { watermark: 12, unextracted_events: 3 },
        pending_facts: 2,
        listener: false,
      }),
    );
    expect(out).toContain("watermark           12");
    expect(out).toContain("unextracted lines   3");
    expect(out).toContain("pending facts (I)   2");
    expect(out).toContain("not listening");
  });

  it("prints intelligence spend with provider and model on recent runs", () => {
    const out = formatStats(
      stats({
        facts: { active_latest: 4, total: 4 },
        intelligence: {
          last_24h: {
            calls: 3,
            elapsed_ms: 90,
            input_tokens: 200,
            output_tokens: 20,
            by_stage: { extract: { calls: 2, elapsed_ms: 70, input_tokens: 180, output_tokens: 16 } },
            by_provider: { cli: { calls: 3, elapsed_ms: 90, input_tokens: 200, output_tokens: 20 } },
          },
          all_time: {
            calls: 3,
            elapsed_ms: 90,
            input_tokens: 200,
            output_tokens: 20,
            by_stage: {},
            by_provider: { cli: { calls: 3, elapsed_ms: 90, input_tokens: 200, output_tokens: 20 } },
          },
          recent: [
            {
              id: "r1",
              kind: "consolidate",
              created_at: "2026-08-28T12:00:00.000Z",
              consolidation_id: "c1",
              calls: 2,
              elapsed_ms: 70,
              input_tokens: 180,
              output_tokens: 16,
              stages: {
                extract: {
                  provider: "cli",
                  model: "haiku",
                  calls: 2,
                  elapsed_ms: 70,
                  input_tokens: 180,
                  output_tokens: 16,
                },
              },
            },
          ],
        },
      }),
    );
    expect(out).toContain("Intelligence");
    expect(out).toContain("last 24h");
    expect(out).toContain("3 calls");
    expect(out).toContain("200 in / 20 out");
    expect(out).toContain("cli");
    expect(out).toContain("extract×2 (cli/haiku)");
  });

  it("names the effort a recent stage requested", () => {
    const out = formatStats(
      stats({
        facts: { active_latest: 1, total: 1 },
        intelligence: {
          last_24h: { calls: 2, elapsed_ms: 3, by_stage: {}, by_provider: {} },
          all_time: { calls: 2, elapsed_ms: 3, by_stage: {}, by_provider: {} },
          recent: [
            {
              id: "r1",
              kind: "consolidate",
              created_at: "2026-08-28T12:00:00.000Z",
              consolidation_id: "c1",
              calls: 2,
              elapsed_ms: 3,
              stages: {
                extract: { provider: "cli", model: "haiku", effort: "low", calls: 1, elapsed_ms: 1 },
                supersede: { provider: "cli", model: "sonnet", calls: 1, elapsed_ms: 2 },
              },
            },
          ],
        },
      }),
    );
    expect(out).toContain("extract×1 (cli/haiku, low effort requested)");
    expect(out).toContain("supersede×1 (cli/sonnet)");
  });

  it("prints how to set a token budget when none is configured", () => {
    const out = formatStats(stats({ facts: { active_latest: 4, total: 4 } }));
    expect(out).toContain("Token budget");
    expect(out).toContain('"week": "10M"');
    expect(out).toContain("config.json");
  });

  it("prints remaining room then the one-line how-to when a cap is set", () => {
    const out = formatStats(
      stats({
        facts: { active_latest: 4, total: 4 },
        token_budget: {
          how_to: "Edit token_budget in this store's config.json.",
          tightest: {
            provider: "cli",
            scale: "week",
            used: 1_000_000,
            cap: 10_000_000,
            remaining: 9_000_000,
            resets_at: "2026-09-05T12:00:00.000Z",
          },
          providers: {
            cli: {
              unmetered: false,
              windows: [
                {
                  scale: "week",
                  used: 1_000_000,
                  cap: 10_000_000,
                  remaining: 9_000_000,
                  resets_at: "2026-09-05T12:00:00.000Z",
                },
              ],
            },
          },
        },
      }),
    );
    expect(out).toContain("CLI weekly cap");
    expect(out).not.toContain("cli week");
    expect(out).toContain("1M used · 9M remaining");
    expect(out).toContain("resets");
    expect(out).toContain("Edit token_budget in this store's config.json.");
  });
});

describe("formatConsolidate", () => {
  function run(over: Partial<ConsolidationResult> = {}): ConsolidationResult {
    return {
      consolidationId: "c1",
      factsIn: 0,
      factsIntegrated: 0,
      factsRejected: 0,
      entitiesCreated: 0,
      entitiesLinked: 0,
      supersessions: 0,
      keptAlongside: 0,
      corroborations: 0,
      relations: [],
      eventsCopied: 0,
      eventsRemaining: 531,
      summary: null,
      openThreads: [],
      skipped: false,
      examinedThrough: 0,
      ...over,
    };
  }

  // The card keeps counts only: refusals, dates and commands are the after-run
  // lines printed above it (tests/cli/after-run.test.ts), said once.
  it("points a refused step at the message above and never repeats the refusal", () => {
    const integrate = { step: "integrate" as const, provider: "cli" as const, reason: "Billed CLI calls are at the token budget.", resetsAt: null };
    const extract = { ...integrate, step: "extract" as const };
    const partial = formatConsolidate(run({ budgetSkipped: [integrate] }));
    expect(partial).not.toMatch(/did not run|Billed CLI calls/);
    const whole = formatConsolidate(run({ skipped: true, skipReason: "stale", budgetSkipped: [extract, integrate] }));
    expect(whole).toContain("  Skipped            token budget — see the message above");
    expect(whole).not.toMatch(/did not run|Billed CLI calls|stale/);
    // A skip with no budget refusal (another run held the store) still says why.
    expect(formatConsolidate(run({ skipped: true, skipReason: "Another consolidation is in progress" }))).toContain(
      "  Skipped            Another consolidation is in progress",
    );
  });

  it("says how long the run took when the caller timed it, and nothing when it did not", () => {
    expect(query.formatConsolidate(run(), STORE, 8_460_000)).toContain("  Took               2h 21m");
    expect(formatConsolidate(run())).not.toContain("Took");
  });

  it("says semantic search already complete when integrate wrote no vectors", () => {
    const out = formatConsolidate(
      run({
        embedding: {
          model: "nomic-embed-text",
          dimensions: 768,
          embedded: 0,
          missing: 0,
        },
      }),
    );
    expect(out).toContain("Facts integrated   0");
    expect(out).toContain("nomic-embed-text @ 768d  already complete");
  });

  it("reports vectors written and any remainder", () => {
    const out = formatConsolidate(
      run({
        embedding: {
          model: "nomic-embed-text",
          dimensions: 768,
          embedded: 128,
          missing: 20,
        },
      }),
    );
    expect(out).toContain("wrote 128; 20 still missing");
  });

  it("omits still-unembedded when missing is unknown", () => {
    const out = formatConsolidate(
      run({
        embedding: {
          model: null,
          dimensions: null,
          embedded: 0,
          error: "ECONNREFUSED",
        },
      }),
    );
    expect(out).toContain("failed — ECONNREFUSED");
    expect(out).not.toContain("Still unembedded");
  });

  it("surfaces a swallowed embed failure", () => {
    const out = formatConsolidate(
      run({
        embedding: {
          model: "nomic-embed-text",
          dimensions: 768,
          embedded: 0,
          missing: 6186,
          error: "provider unreachable",
        },
      }),
    );
    expect(out).toContain("failed (nomic-embed-text) — provider unreachable");
    expect(out).toContain("Still unembedded   6186");
  });

  it("prints kept alongside only when a pair was declined", () => {
    expect(formatConsolidate(run())).not.toContain("Kept alongside");
    expect(formatConsolidate(run({ keptAlongside: 2 }))).toContain("Kept alongside     2");
    expect(formatConsolidate(run())).not.toContain("Corroborations");
    expect(formatConsolidate(run({ corroborations: 1 }))).toContain("Corroborations     1");
  });

  it("prints one row when the run stopped on the token budget", () => {
    const out = formatConsolidate(
      run({
        eventsRemaining: 12,
        budgetStop: {
          stopped: true,
          step: "extract",
          provider: "cli",
          scale: "week",
          used: 10_000_000,
          cap: 10_000_000,
          capName: "CLI weekly cap",
          resetsAt: "2028-01-15T00:00:00.000Z",
          eventsUnexamined: 12,
        },
      }),
    );
    expect(out).toContain("  Budget             stopped part-way — see the message above");
    expect(out).not.toContain("Stopped at the token budget");
    expect(out).not.toContain("Skipped");
  });

  it("omits semantic lines when search is off", () => {
    const out = formatConsolidate(
      run({
        embedding: { model: null, dimensions: null, embedded: 0, missing: 0 },
      }),
    );
    expect(out).not.toContain("Semantic");
  });
});
