/**
 * A search finds a fact from an ordinary query: one carrying a word the fact
 * does not have. Runs on both storage engines.
 *
 * The centre of this file is a recorded set of searches a live agent wrote
 * during a recall benchmark run. Queries written by hand share the code's
 * assumptions; these are what a real caller sends.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/db/connection.js";
import { openDatabase, closeDatabase } from "../../src/db/connection.js";
import { applySchema } from "../../src/db/schema.js";
import {
  insertFact,
  keywordSearch,
  keywordSearchAny,
  sanitiseFtsQuery,
  supersedeFact,
  wordsMatched,
} from "../../src/db/facts.js";
import { ANY_WORD_CAP, keywordQuery, pgAnyWord } from "../../src/db/keyword-query.js";
import { insertSessionFact } from "../../src/db/session-facts.js";
import { createSession, insertEvent } from "../../src/db/sessions.js";
import { createEntity, linkFactEntity } from "../../src/db/entities.js";
import { EPISODE_NOTE, EPISODE_REFINEMENT } from "../../src/search/episodes.js";
import {
  PARTIAL_MATCH_CONFIDENCE,
  PARTIAL_MATCH_REFINEMENT,
  computeRetrievalQuality,
  hybridSearch,
} from "../../src/search/index.js";
import { openPgliteDatabase } from "../helpers/pglite-store.js";
import { QUESTIONS, fillerFacts } from "../helpers/recall/world.js";

const RECORDED = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../fixtures/recall/agent-queries.json", import.meta.url)),
    "utf-8",
  ),
) as { sentences: string[]; queries: Array<{ question: string; query: string }> };

describe("keywordQuery", () => {
  it("gives an every-word and an any-word form from the same words", () => {
    const q = keywordQuery("kaleidoscope kept where");
    expect(q.words).toEqual(["kaleidoscope", "kept", "where"]);
    expect(q.every).toBe('"kaleidoscope" "kept" "where"');
    expect(q.any).toBe('"kaleidoscope" OR "kept" OR "where"');
  });

  it("has one form for one word, and none for no words", () => {
    expect(keywordQuery("kaleidoscope")).toEqual({
      words: ["kaleidoscope"],
      every: '"kaleidoscope"',
      any: null,
    });
    expect(keywordQuery("Shelf shelf SHELF").any).toBeNull();
    expect(keywordQuery("   ")).toEqual({ words: [], every: "", any: null });
  });

  it("keeps the caller's text out of the query syntax", () => {
    const q = keywordQuery('cat OR "dog" NEAR(x) fish* (a) -b');
    // Every word is quoted, so an operator typed by the caller is a word.
    expect(q.any).toBe('"cat" OR "OR" OR "dog" OR "NEAR(x)" OR "fish*" OR "(a)" OR "-b"');
    expect(q.every).toBe(sanitiseFtsQuery('cat OR "dog" NEAR(x) fish* (a) -b'));
    for (const piece of q.any!.split(" OR ")) expect(piece).toMatch(/^"[^"]+"$/);
  });

  it("carries at most a fixed number of words into the any-word form", () => {
    const long = Array.from({ length: ANY_WORD_CAP + 10 }, (_, i) => `w${i}`).join(" ");
    const q = keywordQuery(long);
    expect(q.words).toHaveLength(ANY_WORD_CAP);
    expect(q.any!.split(" OR ")).toHaveLength(ANY_WORD_CAP);
    // The every-word form is unchanged by the cap.
    expect(q.every.split(" ")).toHaveLength(ANY_WORD_CAP + 10);
  });

  it("builds the Postgres fragments with every word as a parameter", () => {
    const any = pgAnyWord("f.content_tsv", ["a", "b'); DROP TABLE facts; --"]);
    expect(any.params).toEqual(["a", "b'); DROP TABLE facts; --"]);
    expect(any.tsquery).toBe("plainto_tsquery('simple', ?) || plainto_tsquery('simple', ?)");
    expect(any.matched).toBe(
      "(f.content_tsv @@ plainto_tsquery('simple', ?))::int + (f.content_tsv @@ plainto_tsquery('simple', ?))::int",
    );
    expect(any.tsquery + any.matched).not.toContain("DROP");
  });
});

describe("wordsMatched", () => {
  it("counts the query's distinct words a sentence contains, whatever their case or punctuation", () => {
    const sentence = "The user's cat, Miso, sleeps on the SHELF.";
    expect(wordsMatched(sentence, ["cat", "shelf", "kaleidoscope"])).toBe(2);
    expect(wordsMatched(sentence, ["Miso", "miso"])).toBe(2);
    expect(wordsMatched(sentence, ["user's"])).toBe(1);
    expect(wordsMatched(sentence, ["users"])).toBe(0);
    // Accents are folded, as the index folds them.
    expect(wordsMatched("The Café opens at nine.", ["cafe", "CAFÉ"])).toBe(2);
    // A word the index would split needs all of its pieces, not one.
    expect(wordsMatched(sentence, ["dog's"])).toBe(0);
    // Part of a word is not the word, and punctuation alone is nothing.
    expect(wordsMatched(sentence, ["she", "--", ""])).toBe(0);
    expect(wordsMatched("", ["cat"])).toBe(0);
  });
});

describe("computeRetrievalQuality with a partial match", () => {
  it("caps confidence and says the match is partial", () => {
    const clear = [{ score: 1 }, { score: 0.1 }];
    expect(computeRetrievalQuality(clear, 20).result_confidence).toBe(0.9);
    expect(computeRetrievalQuality(clear, 20).suggested_refinement).toBeNull();
    const partial = computeRetrievalQuality(clear, 20, true);
    expect(partial.result_confidence).toBe(PARTIAL_MATCH_CONFIDENCE);
    expect(partial.suggested_refinement).toBe(PARTIAL_MATCH_REFINEMENT);
    // A single partial hit is not a "single definitive match".
    expect(computeRetrievalQuality([{ score: 1 }], 20, true).result_confidence).toBe(
      PARTIAL_MATCH_CONFIDENCE,
    );
    // Nothing at all is still nothing, whatever the flag.
    expect(computeRetrievalQuality([], 20, true).suggested_refinement).toMatch(/Nothing matched/);
  });
});

const engines: Array<[string, () => Promise<Db>]> = [
  [
    "SQLite",
    async () => {
      const db = openDatabase(":memory:");
      await applySchema(db);
      return db;
    },
  ],
  ["Postgres", openPgliteDatabase],
];

describe.each(engines)("any-word search on %s", (engine, open) => {
  let db: Db;

  beforeEach(async () => {
    db = await open();
  });

  afterEach(async () => {
    await closeDatabase(db);
  });

  const fact = (content: string) =>
    insertFact(db, { content, domain: "profile", source_type: "conversation" });
  const found = async (query: string, limit = 5) =>
    (await hybridSearch(db, query, { limit })).results.map((r) => r.fact.content);

  describe("the searches a live agent wrote", () => {
    const needs = new Map(QUESTIONS.map((q) => [q.id, q.state.holds]));
    const hit = (sentences: string[], question: string) =>
      needs.get(question)!.some((pattern) => sentences.some((s) => pattern.test(s)));

    beforeEach(async () => {
      for (const sentence of RECORDED.sentences) await fact(sentence);
      for (const filler of fillerFacts(300)) {
        await insertFact(db, {
          content: filler.content,
          domain: "work",
          source_type: "conversation",
          importance: filler.importance,
        });
      }
    });

    it("has the recorded set it expects", () => {
      expect(RECORDED.queries).toHaveLength(46);
      expect(RECORDED.sentences.length).toBeGreaterThan(25);
      for (const q of RECORDED.queries) expect(needs.has(q.question), q.question).toBe(true);
    });

    it("finds a needed fact in the top five for most of them, where every-word matching finds few", async () => {
      let everyWord = 0;
      let search = 0;
      const missed: string[] = [];
      for (const { question, query } of RECORDED.queries) {
        const strict = (await keywordSearch(db, sanitiseFtsQuery(query), 5)).map(
          (r) => r.fact.content,
        );
        if (hit(strict, question)) everyWord += 1;
        if (hit(await found(query), question)) search += 1;
        else missed.push(query);
      }
      // The control: requiring every word answers about a quarter of them.
      // If this rises, the fixture no longer shows the problem.
      expect(everyWord).toBeLessThanOrEqual(14);
      // What is left are different words for the same thing ("vehicle" for a
      // car), which no word search finds.
      expect(search, `missed: ${missed.join(" | ")}`).toBeGreaterThanOrEqual(38);
    }, 120_000);
  });

  it("finds a fact from a query with a word the fact lacks, and says the match is partial", async () => {
    await fact("The user keeps a brass kaleidoscope on the shelf above their desk.");
    await fact("The user drives a blue Fiat Panda.");
    const response = await hybridSearch(db, "kaleidoscope kept where", { limit: 5 });
    expect(response.results.map((r) => r.fact.content)).toEqual([
      "The user keeps a brass kaleidoscope on the shelf above their desk.",
    ]);
    expect(response.result_confidence).toBeLessThanOrEqual(PARTIAL_MATCH_CONFIDENCE);
    expect(response.suggested_refinement).toBe(PARTIAL_MATCH_REFINEMENT);
    // Requiring every word, as before, finds nothing.
    expect(await keywordSearch(db, sanitiseFtsQuery("kaleidoscope kept where"), 5)).toEqual([]);
  });

  it("ranks a fact with every word above facts with some, and does not call that partial", async () => {
    await fact("Robin polishes the shelf brackets every spring.");
    await fact("The user keeps a brass kaleidoscope on the shelf above their desk.");
    await fact("Robin owns a kaleidoscope collection in Leeds.");
    const response = await hybridSearch(db, "kaleidoscope shelf", { limit: 5 });
    const order = response.results.map((r) => r.fact.content);
    expect(order[0]).toBe("The user keeps a brass kaleidoscope on the shelf above their desk.");
    // The others still surface, below it.
    expect(order).toHaveLength(3);
    expect(response.suggested_refinement).not.toBe(PARTIAL_MATCH_REFINEMENT);
    // It leads by being in two lists, not by its place in one: a first place
    // in a single list is worth 1/60, before the recency multiplier of at
    // most 1.3.
    expect(response.results[0]!.score).toBeGreaterThan((1 / 60) * 1.3);
    expect(response.results[1]!.score).toBeLessThanOrEqual((1 / 60) * 1.3);
  });

  it("a row with two of the words comes before a row with one of them many times", async () => {
    // One word of the query, over and over, against two of its words once
    // each in a long sentence. Counting occurrences alone puts the first on top.
    const repeated = Array.from({ length: 40 }, () => "shelf").join(" ");
    const both =
      "Among the many things the user has mentioned over the years while describing the study, " +
      "the reading chair, the lamp and the old oak desk, there is a kaleidoscope on a shelf.";
    await fact(repeated);
    await fact(both);
    const rows = await keywordSearchAny(db, keywordQuery("kaleidoscope shelf missing"), 5);
    expect(rows.map((r) => r.fact.content)).toEqual([both, repeated]);
  });

  it("naming a domain does not hide that the match is partial", async () => {
    await insertFact(db, {
      content: "The user keeps a brass kaleidoscope on the shelf above their desk.",
      domain: "home",
      source_type: "conversation",
    });
    await insertFact(db, {
      content: "The user waters the ferns on Sundays.",
      domain: "home",
      source_type: "conversation",
    });
    // The domain list is the domain's facts whatever the query says, so it
    // is not evidence that anything matched.
    const response = await hybridSearch(db, "kaleidoscope kept where", { limit: 5, domain: "home" });
    expect(response.results[0]!.fact.content).toMatch(/kaleidoscope/);
    expect(response.result_confidence).toBeLessThanOrEqual(PARTIAL_MATCH_CONFIDENCE);
    expect(response.suggested_refinement).toBe(PARTIAL_MATCH_REFINEMENT);
    // With every word present, the same domain search is not partial.
    const full = await hybridSearch(db, "kaleidoscope shelf", { limit: 5, domain: "home" });
    expect(full.suggested_refinement).not.toBe(PARTIAL_MATCH_REFINEMENT);
  });

  it("a fact with every word leads even in a store crowded with partial matches", async () => {
    // A long sentence: rank alone puts it far below short rows that repeat a word.
    const padding = Array.from({ length: 120 }, (_, i) => `detail${i}`).join(" ");
    const whole = `The garage holds a blue racing bicycle with a leather saddle. ${padding}`;
    await fact(whole);
    // The control: on its own, the any-word search does not reach it.
    const alone = await keywordSearchAny(db, keywordQuery("blue bicycle"), 50);
    // Many short rows, each repeating one of the two words: they fill the
    // any-word search's own top rows on rank alone.
    for (let i = 0; i < 80; i += 1) {
      await fact(`bicycle bicycle bicycle ${i}`);
      await fact(`blue blue blue ${i}`);
    }
    const reached = (await keywordSearchAny(db, keywordQuery("blue bicycle"), 50)).some(
      (r) => r.fact.content === whole,
    );
    expect(alone).toHaveLength(1);
    // On SQLite the search is cut by rank before rows are ordered by words
    // matched, so the full match is out of reach; Postgres orders first.
    expect(reached).toBe(engine !== "SQLite");
    const response = await hybridSearch(db, "blue bicycle", { limit: 5 });
    expect(response.results[0]!.fact.content).toBe(whole);
    expect(response.results[0]!.score).toBeGreaterThan((1 / 60) * 1.3);
    expect(response.suggested_refinement).not.toBe(PARTIAL_MATCH_REFINEMENT);
  });

  it("a query word that names a known entity does not hide that the match is partial", async () => {
    const about = await fact("Robin plays the cello on Thursdays.");
    const robin = await createEntity(db, { name: "Robin", type: "person" });
    await linkFactEntity(db, about.id, robin.id, "plays");
    // Facts about Robin come back through the entity graph; none of them is
    // an answer to this question, and the response must not read as one.
    const response = await hybridSearch(db, "Robin phone number", { limit: 5 });
    expect(response.results.map((r) => r.fact.id)).toContain(about.id);
    expect(response.result_confidence).toBeLessThanOrEqual(PARTIAL_MATCH_CONFIDENCE);
    expect(response.suggested_refinement).toBe(PARTIAL_MATCH_REFINEMENT);
    // The whole query present in a fact: not partial.
    const full = await hybridSearch(db, "Robin cello", { limit: 5 });
    expect(full.suggested_refinement).not.toBe(PARTIAL_MATCH_REFINEMENT);
  });

  it("can be asked for every-word matches only", async () => {
    await fact("The user keeps a brass kaleidoscope on the shelf above their desk.");
    const strict = await hybridSearch(db, "kaleidoscope kept where", { limit: 5, everyWordOnly: true });
    expect(strict.results).toEqual([]);
    expect(strict.suggested_refinement).toMatch(/Nothing matched/);
    const whole = await hybridSearch(db, "kaleidoscope shelf", { limit: 5, everyWordOnly: true });
    expect(whole.results).toHaveLength(1);
  });

  it("a one-word query behaves as before", async () => {
    await fact("The user keeps a brass kaleidoscope on the shelf above their desk.");
    await fact("The user drives a blue Fiat Panda.");
    expect(await keywordSearchAny(db, keywordQuery("kaleidoscope"), 5)).toEqual([]);
    const response = await hybridSearch(db, "kaleidoscope", { limit: 5 });
    expect(response.results).toHaveLength(1);
    expect(response.suggested_refinement).toBeNull();
    expect(response.result_confidence).toBe(0.7);
  });

  it("returns nothing, and says so, when no word matches", async () => {
    await fact("The user drives a blue Fiat Panda.");
    const response = await hybridSearch(db, "kaleidoscope shelf", { limit: 5 });
    expect(response.results).toEqual([]);
    expect(response.result_confidence).toBe(0);
    expect(response.suggested_refinement).toMatch(/Nothing matched/);
  });

  it("does not return a fact that is no longer current", async () => {
    const old = await fact("The user lives in a flat near the station in Bath.");
    await supersedeFact(db, old.id, {
      content: "The user lives in Bristol.",
      domain: "profile",
      source_type: "conversation",
    });
    const rows = await keywordSearchAny(db, keywordQuery("station flat anything"), 5);
    expect(rows).toEqual([]);
    expect(await found("lives station missing")).toEqual(["The user lives in Bristol."]);
  });

  it("treats quotes, operators and SQL in a query as words", async () => {
    await fact("The user keeps a brass kaleidoscope on the shelf above their desk.");
    for (const query of [
      `kaleidoscope"); DROP TABLE facts; --`,
      `kaleidoscope ' OR '1'='1`,
      `"kaleidoscope" OR NOT ( * ) :`,
      `kaleidoscope & | ! <-> shelf:*`,
      `- -- ; '`,
    ]) {
      const response = await hybridSearch(db, query, { limit: 5 });
      expect(Array.isArray(response.results), query).toBe(true);
    }
    expect(await found("kaleidoscope")).toHaveLength(1);
  });

  it("finds a pending fact from a query with a word it lacks", async () => {
    const session = await createSession(db, { source_tool: "test", project: null });
    await insertSessionFact(db, { session_id: session.id, content: "The user prefers oolong tea." });
    const response = await hybridSearch(db, "oolong brewed where", { limit: 5 });
    expect(response.pending.map((p) => p.content)).toEqual(["The user prefers oolong tea."]);
    expect((await hybridSearch(db, "oolong", { limit: 5 })).pending).toHaveLength(1);
    expect((await hybridSearch(db, "kaleidoscope shelf", { limit: 5 })).pending).toEqual([]);
  });

  describe("the raw-line fallback", () => {
    beforeEach(async () => {
      const session = await createSession(db, { source_tool: "test", project: null });
      await insertEvent(db, {
        mcp_session_id: session.id,
        event_type: "message",
        role: "user",
        content: "I keep the spare key under the blue flowerpot.",
      });
      await fact("The user has a blue bicycle.");
    });

    it("still appears when facts match only some of the words", async () => {
      const response = await hybridSearch(db, "blue flowerpot key", { limit: 5 });
      expect(response.results.map((r) => r.fact.content)).toEqual(["The user has a blue bicycle."]);
      expect(response.episodes.length).toBeGreaterThan(0);
      expect(JSON.stringify(response.episodes)).toContain("flowerpot");
      expect(response.suggested_refinement).toBe(`${PARTIAL_MATCH_REFINEMENT} ${EPISODE_NOTE}`);
    });

    it("stays out, beside partial facts, when no raw line holds the whole query", async () => {
      // Most full-sentence questions match facts only in part. A raw line
      // sharing a word or two is not shown beside them, or nearly every
      // search would carry a window.
      const response = await hybridSearch(db, "blue flowerpot greenhouse", { limit: 5 });
      expect(response.results.map((r) => r.fact.content)).toEqual(["The user has a blue bicycle."]);
      expect(response.episodes).toEqual([]);
      expect(response.suggested_refinement).toBe(PARTIAL_MATCH_REFINEMENT);
    });

    it("is not searched for a caller that asked for every-word matches only", async () => {
      const response = await hybridSearch(db, "flowerpot spare", { limit: 5, everyWordOnly: true });
      expect(response.results).toEqual([]);
      expect(response.episodes).toEqual([]);
    });

    it("finds a raw line from a query with a word the line lacks", async () => {
      const response = await hybridSearch(db, "flowerpot spare greenhouse", { limit: 5 });
      expect(response.results).toEqual([]);
      expect(JSON.stringify(response.episodes)).toContain("flowerpot");
    });

    it("appears with its usual message when no fact matches at all", async () => {
      const response = await hybridSearch(db, "flowerpot spare", { limit: 5 });
      expect(response.results).toEqual([]);
      expect(response.episodes.length).toBeGreaterThan(0);
      expect(response.suggested_refinement).toBe(EPISODE_REFINEMENT);
    });

    it("does not appear when a fact matches every word", async () => {
      const response = await hybridSearch(db, "blue bicycle", { limit: 5 });
      expect(response.results).toHaveLength(1);
      expect(response.episodes).toEqual([]);
      expect(response.suggested_refinement).not.toBe(PARTIAL_MATCH_REFINEMENT);
    });
  });

  it(`names its engine (${engine})`, () => {
    expect(db.dialect).toBe(engine === "SQLite" ? "sqlite" : "postgres");
  });
});
