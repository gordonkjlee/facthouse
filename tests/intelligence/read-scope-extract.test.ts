/**
 * extraction.read through a real extract run: what the provider receives in
 * each scope, and that D, backing, provenance and local-read credit are
 * untouched. Synthetic fixtures only (Alex, Acme, C:/dev/app).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";
import type { SessionEvent, SessionFact, Fact } from "../../src/types/data.js";
import type { ExtractExtras, ExtractionOutcome } from "../../src/intelligence/types.js";
import type { NewSessionEvent } from "../../src/db/sessions.js";
import { CUT_MARKER_PATTERN, READ_SCOPES, type ReadScope } from "../../src/intelligence/read-scope.js";

const { openDatabase, closeDatabase } = await import("../../src/db/connection.js");
const { applySchema } = await import("../../src/db/schema.js");
const { insertEvent } = await import("../../src/db/sessions.js");
const { consolidate } = await import("../../src/intelligence/consolidate.js");
const { createHeuristicProvider } = await import("../../src/intelligence/heuristic.js");
const { credenceInputFor } = await import("../../src/intelligence/credence.js");
const { unexaminedEventCount, setConversationExtractThrough } = await import(
  "../../src/db/extract-watermarks.js"
);
const { PERSONAL_VOCABULARY } = await import("../fixtures/vocabulary.js");

let db: Db;

beforeEach(async () => {
  db = openDatabase(":memory:");
  await applySchema(db);
});

afterEach(async () => {
  await closeDatabase(db);
});

interface Call {
  session: string | null;
  events: string[];
  workingMemory: string[];
  reminder: string[] | null;
}

/** A provider that records what it is sent and returns fixed facts. */
function recording(
  facts: (events: SessionEvent[]) => string[],
  opts: { concurrency?: number; reread?: boolean } = {},
) {
  const calls: Call[] = [];
  let reread = opts.reread ?? false;
  const provider = {
    ...createHeuristicProvider(PERSONAL_VOCABULARY),
    extractConcurrency: opts.concurrency ?? 1,
    async extractFactsFromEvents(
      events: SessionEvent[],
      workingMemory: SessionEvent[],
      _summary: string | null,
      _ltm?: Fact[],
      extras?: ExtractExtras,
    ): Promise<ExtractionOutcome> {
      calls.push({
        session: events[0]?.client_session_id ?? null,
        events: events.map((e) => e.content ?? ""),
        workingMemory: workingMemory.map((e) => e.content ?? ""),
        reminder: extras?.reminderEvents ? extras.reminderEvents.map((e) => e.content ?? "") : null,
      });
      if (reread && !extras?.reminderEvents) {
        reread = false;
        return { facts: [], degraded: false, confidence: 0 };
      }
      return {
        facts: facts(events).map((content) => ({ content, domain_hint: "work" })),
        degraded: false,
      };
    },
    async summarise(fs: SessionFact[]) {
      return { summary: `summary of ${fs[0]?.session_id ?? "?"}`, openThreads: [] };
    },
  };
  return { provider, calls };
}

async function add(session: string, e: Omit<NewSessionEvent, "client_session_id">): Promise<SessionEvent> {
  return insertEvent(db, { client_session_id: session, ...e });
}
const say = (session: string, content: string, extra: Partial<NewSessionEvent> = {}) =>
  add(session, { event_type: "message", role: "user", content, ...extra });
const toolCall = (session: string, name: string, input: unknown, id?: string) =>
  add(session, {
    event_type: "tool_call",
    role: "assistant",
    content: JSON.stringify({ name, input, ...(id ? { id } : {}) }),
    content_type: "json",
  });
const toolResult = (session: string, content: string, id?: string, extra: Partial<NewSessionEvent> = {}) =>
  add(session, {
    event_type: "tool_result",
    role: "tool",
    content,
    ...(id ? { metadata: { tool_use_id: id } } : {}),
    ...extra,
  });

function config(scope: ReadScope, extra: Record<string, unknown> = {}) {
  return { extraction: { enabled: true, read: scope, ...extra } as never };
}
const EXTRACT_ONLY = { copy: false, extract: true, integrate: false };

async function dump(): Promise<string> {
  return JSON.stringify(await db.prepare(`SELECT * FROM session_events ORDER BY sequence`).all());
}

async function sessionFact(content: string) {
  return (await db
    .prepare(`SELECT * FROM session_facts WHERE content = ?`)
    .get(content)) as { id: string; speaker_role: string | null; speaker: string | null; said_at: string | null } | undefined;
}

async function backing(sfId: string) {
  return (await db
    .prepare(
      `SELECT b.extraction_type AS kind, e.id AS event_id
         FROM session_fact_sources b JOIN session_events e ON e.id = b.event_id
        WHERE b.session_fact_id = ? ORDER BY e.sequence`,
    )
    .all(sfId)) as Array<{ kind: string; event_id: string }>;
}

const ANSI_READ =
  "\x1b[2m1\x1b[0m  # Acme app settings\n\x1b[2m2\x1b[0m  \x1b[32mdb port: 5433\x1b[0m\n" +
  "\x1b[2m3\x1b[0m  region: eu-west-2\n";

describe("D is never rewritten", () => {
  for (const scope of READ_SCOPES) {
    it(`session_events are byte-identical after a ${scope} run`, async () => {
      await say("conv-a", "Alex asked to check the Acme config in C:/dev/app.");
      await toolCall("conv-a", "Read", { file_path: "C:/dev/app/config.yaml" }, "t1");
      await toolResult("conv-a", ANSI_READ + "x".repeat(2500), "t1");
      await toolCall("conv-a", "Bash", { command: "npm test" }, "t2");
      await toolResult("conv-a", "h".repeat(900) + "\nerror: exit code 1\n" + "t".repeat(900), "t2");
      const before = await dump();
      const { provider, calls } = recording(() => []);
      await consolidate(db, provider as never, config(scope), null, EXTRACT_ONLY, { extractLimit: null });
      expect(calls.length).toBe(1);
      expect(await dump()).toBe(before);
      expect(await unexaminedEventCount(db)).toBe(0);
    });
  }
});

describe("what the provider receives per scope", () => {
  async function seed() {
    await say("conv-a", "Alex wants the Acme build fixed today.");
    await toolCall("conv-a", "Bash", { command: "npm test" }, "t1");
    await toolResult("conv-a", "h".repeat(400) + "M".repeat(400) + "t".repeat(400), "t1");
    await say("conv-a", "Thanks, Alex will look after lunch.");
  }

  it("all: every line to max_content_length, no marker", async () => {
    await seed();
    const { provider, calls } = recording(() => []);
    await consolidate(db, provider as never, config("all"), null, EXTRACT_ONLY, { extractLimit: null });
    expect(calls[0]!.events.length).toBe(4);
    expect(calls[0]!.events[2]).toBe("h".repeat(400) + "M".repeat(400) + "t".repeat(400));
    expect(calls[0]!.events.some((c) => CUT_MARKER_PATTERN.test(c))).toBe(false);
  });

  it("excerpts: tool lines cut per kind, messages unchanged", async () => {
    await seed();
    const { provider, calls } = recording(() => []);
    await consolidate(db, provider as never, config("excerpts"), null, EXTRACT_ONLY, { extractLimit: null });
    const sent = calls[0]!.events;
    expect(sent[0]).toBe("Alex wants the Acme build fixed today.");
    expect(sent[2]!.split(CUT_MARKER_PATTERN)).toEqual(["h".repeat(300), "t".repeat(300)]);
  });

  it("conversation: tool lines not sent but examined; an all-tool conversation makes no call", async () => {
    await seed();
    await toolCall("conv-b", "Read", { file_path: "C:/dev/app/a.ts" }, "r1");
    await toolResult("conv-b", "export const a = 1;\n".repeat(30), "r1");
    const { provider, calls } = recording(() => []);
    await consolidate(db, provider as never, config("conversation"), null, EXTRACT_ONLY, { extractLimit: null });
    expect(calls.map((c) => c.session)).toEqual(["conv-a"]);
    expect(calls[0]!.events).toEqual([
      "Alex wants the Acme build fixed today.",
      "Thanks, Alex will look after lunch.",
    ]);
    expect(await unexaminedEventCount(db)).toBe(0);
  });

  it("--limit counts loaded lines, tool lines included", async () => {
    await seed();
    const { provider, calls } = recording(() => []);
    await consolidate(db, provider as never, config("conversation"), null, EXTRACT_ONLY, { extractLimit: 2 });
    expect(calls[0]!.events).toEqual(["Alex wants the Acme build fixed today."]);
    expect(await unexaminedEventCount(db)).toBe(2);
  });

  it("exact repeats are skipped within a conversation, not across conversations", async () => {
    const log = "PASS src/db.test.ts\n".repeat(20);
    for (const conv of ["conv-a", "conv-b"]) {
      await say(conv, "Alex ran the Acme tests twice.");
      await toolResult(conv, log);
      await toolResult(conv, log);
    }
    const { provider, calls } = recording(() => []);
    await consolidate(db, provider as never, config("all"), null, EXTRACT_ONLY, { extractLimit: null });
    expect(calls.map((c) => [c.session, c.events.filter((e) => e === log).length])).toEqual([
      ["conv-a", 1],
      ["conv-b", 1],
    ]);
    expect(await unexaminedEventCount(db)).toBe(0);
  });

  it("evidence windows hold no tool lines in conversation", async () => {
    await say("conv-a", "Alex set up the Acme repo in C:/dev/app.");
    await toolCall("conv-a", "Read", { file_path: "C:/dev/app/a.ts" }, "r1");
    await toolResult("conv-a", "export const a = 1;\n".repeat(10), "r1");
    const first = recording(() => []);
    await consolidate(db, first.provider as never, config("all"), null, EXTRACT_ONLY, { extractLimit: null });
    await say("conv-a", "Alex moved the Acme deploy to Friday.");
    const { provider, calls } = recording(() => []);
    await consolidate(db, provider as never, config("conversation"), null, EXTRACT_ONLY, { extractLimit: null });
    expect(calls[0]!.workingMemory).toEqual(["Alex set up the Acme repo in C:/dev/app."]);
    // In all, the same window carries the tool lines (the precondition).
    await say("conv-a", "Alex booked the Acme retro.");
    const allRun = recording(() => []);
    await consolidate(db, allRun.provider as never, config("all"), null, EXTRACT_ONLY, { extractLimit: null });
    expect(allRun.calls[0]!.workingMemory.length).toBeGreaterThan(2);
  });

  it("reminder windows are shaped from raw lines once", async () => {
    await say("conv-a", "Alex owns the Acme billing service.");
    await toolCall("conv-a", "Bash", { command: "npm test" }, "t1");
    const long = "h".repeat(400) + "M".repeat(400) + "t".repeat(400);
    await toolResult("conv-a", long, "t1");
    await say("conv-a", "Alex wants the tests green by Friday.");
    const { provider, calls } = recording(() => [], { reread: true });
    await consolidate(
      db,
      provider as never,
      config("excerpts", { batch_size: 1, max_content_length: 400 }),
      null,
      EXTRACT_ONLY,
      { extractLimit: null },
    );
    const withReminder = calls.filter((c) => c.reminder !== null);
    expect(withReminder.length).toBeGreaterThan(0);
    for (const c of calls) {
      for (const text of [...c.events, ...c.workingMemory, ...(c.reminder ?? [])]) {
        for (const piece of text.split(CUT_MARKER_PATTERN)) {
          expect([
            "Alex owns the Acme billing service.",
            "Alex wants the tests green by Friday.",
            JSON.stringify({ name: "Bash", input: { command: "npm test" }, id: "t1" }),
            long,
          ].some((raw) => raw.includes(piece))).toBe(true);
        }
      }
    }
  });
});

describe("concurrency", () => {
  it("sends the same lines at concurrency 1 and 3", async () => {
    const out = "PASS ".repeat(60);
    for (const conv of ["conv-a", "conv-b", "conv-c", "conv-d"]) {
      await say(conv, `Alex works on ${conv} at Acme.`);
      await toolCall(conv, "Bash", { command: "npm test" }, `${conv}-t`);
      await toolResult(conv, out + "h".repeat(900), `${conv}-t`);
      await toolResult(conv, out + "h".repeat(900));
    }
    const sends = async (concurrency: number) => {
      const { provider, calls } = recording(() => [], { concurrency });
      await consolidate(db, provider as never, config("excerpts", { batch_size: 2 }), null, EXTRACT_ONLY, {
        extractLimit: null,
      });
      await db.prepare(`DELETE FROM extract_watermarks`).run();
      return calls.map((c) => JSON.stringify(c.events)).sort();
    };
    const one = await sends(1);
    const three = await sends(3);
    expect(one.length).toBe(4);
    expect(three).toEqual(one);
  });
});

describe("quarantine retry", () => {
  it("re-reads a held range with the same read scope", async () => {
    await say("conv-a", "Alex kept the Acme notes.");
    const first = await toolCall("conv-a", "Bash", { command: "npm test" }, "t1");
    await toolResult("conv-a", "h".repeat(400) + "M".repeat(400) + "t".repeat(400), "t1");
    const last = await say("conv-a", "Alex will check again.");
    await setConversationExtractThrough(db, { kind: "client", id: "conv-a" }, last.sequence);
    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO extract_quarantine
           (kind, conversation_id, start_sequence, end_sequence, consecutive_runs,
            last_kind, first_failed_at, last_failed_at, quarantined_at)
         VALUES ('client', 'conv-a', ?, ?, 3, 'other', ?, ?, ?)`,
      )
      .run(first.sequence, last.sequence, now, now, now);
    const conv = recording(() => []);
    await consolidate(db, conv.provider as never, config("conversation"), null, EXTRACT_ONLY, {
      retryQuarantine: true,
    });
    expect(conv.calls.map((c) => c.events)).toEqual([["Alex will check again."]]);
  });
});

describe("backing, provenance and local-read credit are untouched in every scope", () => {
  for (const scope of READ_SCOPES) {
    it(`${scope}: a fact in an ANSI Read result keeps its observation row and local-read credit`, async () => {
      await say("conv-a", "Alex thinks the db port: 5433 is set in the Acme config, can you check?");
      await toolCall("conv-a", "Read", { file_path: "C:/dev/app/config.yaml" }, "r1");
      const read = await toolResult("conv-a", ANSI_READ + "z".repeat(1200), "r1");
      const { provider } = recording(() => ["db port: 5433"]);
      await consolidate(db, provider as never, config(scope), null, { copy: false, extract: true, integrate: true }, {
        extractLimit: null,
      });
      const sf = await sessionFact("db port: 5433");
      expect(sf).toBeDefined();
      const links = await backing(sf!.id);
      expect(links.map((l) => l.kind)).toContain("primary");
      expect(links).toContainEqual({ kind: "observation", event_id: read.id });
      const fact = (await db
        .prepare(`SELECT f.id FROM facts f JOIN sources s ON s.id = f.source_id WHERE s.metadata LIKE ?`)
        .get(`%${sf!.id}%`)) as { id: string } | undefined;
      expect(fact).toBeDefined();
      const input = await credenceInputFor(db, fact!.id);
      expect(input!.evidence.has("local_observation")).toBe(true);
    });

    it(`${scope}: a fact in a command result's tail links primary to that result`, async () => {
      await say("conv-a", "Alex ran the Acme suite.");
      await toolCall("conv-a", "Bash", { command: "npm test" }, "b1");
      const out = await toolResult(
        "conv-a",
        "h".repeat(1200) + "\nTests: 3 failed, 117 passed\n" + "z".repeat(100),
        "b1",
      );
      const { provider } = recording(() => ["Tests: 3 failed, 117 passed"]);
      await consolidate(db, provider as never, config(scope), null, EXTRACT_ONLY, { extractLimit: null });
      const sf = await sessionFact("Tests: 3 failed, 117 passed");
      expect(sf).toBeDefined();
      expect(await backing(sf!.id)).toContainEqual({ kind: "primary", event_id: out.id });
    });
  }
});

describe("speaker follows what was sent; backing follows raw D", () => {
  const FACT = "db port 5433 refused";
  async function seed() {
    await say("conv-a", "Alex asked why the Acme deploy failed.", {
      speaker: "Alex",
      occurred_at: "2026-12-01T10:00:00.000Z",
    });
    await toolCall("conv-a", "Bash", { command: "npm run migrate" }, "b1");
    const text = "h".repeat(799) + "\n" + FACT + "\n" + "z".repeat(1600 - 800 - FACT.length - 2);
    expect(text.indexOf(FACT)).toBeGreaterThan(600);
    const result = await toolResult("conv-a", text, "b1", { occurred_at: "2026-12-01T10:01:00.000Z" });
    const user = await say("conv-a", `So the ${FACT}, Alex says.`, {
      speaker: "Alex",
      occurred_at: "2026-12-01T10:02:00.000Z",
    });
    return { result, user };
  }

  it("excerpts: the speaker is the user line; backing still includes the tool result", async () => {
    const { result, user } = await seed();
    const { provider } = recording(() => [FACT]);
    await consolidate(db, provider as never, config("excerpts"), null, EXTRACT_ONLY, { extractLimit: null });
    const sf = await sessionFact(FACT);
    expect(sf).toMatchObject({ speaker_role: "user", speaker: "Alex", said_at: "2026-12-01T10:02:00.000Z" });
    const links = await backing(sf!.id);
    expect(links).toContainEqual({ kind: "primary", event_id: result.id });
    expect(links.map((l) => l.event_id)).toContain(user.id);
  });

  it("all: the speaker is the tool result, as before", async () => {
    const { result } = await seed();
    const { provider } = recording(() => [FACT]);
    await consolidate(db, provider as never, config("all"), null, EXTRACT_ONLY, { extractLimit: null });
    const sf = await sessionFact(FACT);
    expect(sf).toMatchObject({ speaker_role: "tool", speaker: null, said_at: "2026-12-01T10:01:00.000Z" });
    expect(await backing(sf!.id)).toContainEqual({ kind: "primary", event_id: result.id });
  });
});

describe("lines the mark passes count as examined on a walk that stops early", () => {
  /** 8 blocks of one user message and nine tool lines (80 lines, one conversation). */
  async function seedBlocks() {
    for (let b = 0; b < 8; b++) {
      await say("conv-a", `Alex noted item ${b} for the Acme release.`);
      for (let t = 0; t < 9; t++) {
        if (t % 2 === 0) await toolCall("conv-a", "Bash", { command: `step ${b}.${t}` }, `t${b}-${t}`);
        else await toolResult("conv-a", `output of step ${b}.${t} `.repeat(4), `t${b}-${t - 1}`);
      }
    }
  }

  it("conversation: a call that fails on the third chunk counts every line the mark passed", async () => {
    await seedBlocks();
    let n = 0;
    const { provider, calls } = recording(() => []);
    const failing = {
      ...provider,
      async extractFactsFromEvents(...args: Parameters<typeof provider.extractFactsFromEvents>) {
        n += 1;
        if (n === 3) return { facts: [], degraded: true, degradedKind: "other" } as ExtractionOutcome;
        return provider.extractFactsFromEvents(...args);
      },
    };
    const result = await consolidate(
      db,
      failing as never,
      config("conversation", { batch_size: 1, max_content_length: 60 }),
      null,
      EXTRACT_ONLY,
      { extractLimit: 40 },
    );
    // Two clean chunks, then the failed one (a provider check may follow).
    expect(calls[0]!.events).toEqual(["Alex noted item 0 for the Acme release."]);
    expect(n).toBeGreaterThanOrEqual(3);
    // The mark passed block 1 (10 lines) and block 2's message: 11 lines examined.
    expect(await unexaminedEventCount(db)).toBe(80 - 11);
    expect(result.eventsExamined).toBe(11);
    const { afterRunLines } = await import("../../src/cli/after-run.js");
    const text = afterRunLines(
      result as never,
      { steps: EXTRACT_ONLY, extractLimit: 40, choice: "run" },
      "C:/dev/app/.facthouse",
    )
      .map((l) => l.text)
      .join("\n");
    expect(text).toContain("--limit 29");
  });
});

describe("windows pair a tool result with its call exactly as candidates do", () => {
  it("a result cut as a command candidate is cut as a command in later evidence windows", async () => {
    const FACT = "Deployed build 4.12.0 to Acme staging";
    await say("conv-a", "Alex asked to deploy the Acme build.");
    await toolCall("conv-a", "Grep", { pattern: "deploy" }); // its empty result was dropped at copy
    await say("conv-a", "ok"); // below min_content_length: not a candidate, still a run boundary
    await toolCall("conv-a", "Bash", { command: "npm run deploy" });
    const text = "h".repeat(883 - FACT.length - 1) + "\n" + FACT;
    expect(text.length).toBe(883);
    await toolResult("conv-a", text);
    // Long enough to start a new chunk, so the result is in its evidence window.
    await say("conv-a", `Thanks, Alex will tell the Acme team. ${"More notes on the release. ".repeat(70)}`);
    const { provider, calls } = recording(() => []);
    await consolidate(
      db,
      provider as never,
      config("excerpts", { batch_size: 1, max_content_length: 2000, min_content_length: 10 }),
      null,
      EXTRACT_ONLY,
      { extractLimit: null },
    );
    const asCandidate = calls.flatMap((c) => c.events).find((e) => e.startsWith("hhh"));
    expect(asCandidate).toBeDefined();
    expect(asCandidate).toContain(FACT); // command: head 300 + tail 300
    const inWindows = calls.flatMap((c) => c.workingMemory).filter((e) => e.startsWith("hhh"));
    expect(inWindows.length).toBeGreaterThan(0);
    for (const w of inWindows) expect(w).toBe(asCandidate);
  });
});
