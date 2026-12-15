/**
 * The read-scope eval's fixture: one synthetic Claude Code conversation per
 * seed (Alex, Acme, C:/dev/app), generated in code so every placement is
 * asserted rather than hoped for.
 *
 * Strata:
 *   A  10 conversation facts, said in user and assistant messages.
 *   B  15 facts that live only in tool traffic:
 *        head   6  within the first 250 raw characters of a read, command or
 *                  search result (2 each)
 *        tail   3  within the last 200 raw characters of a command result of
 *                  901–2000 characters
 *        middle 3  more than 600 characters from the start and 300 from the
 *                  end of a command result, on a line that is not an error
 *                  line (reported, not gated)
 *        edit   3  set only by an Edit `new_string` or a Write `content`
 *   C  repeats: one Read three times, one test log four times.
 *   D  noise: ANSI logs, base64, JSON, near the measured mix of tool output
 *      51%, tool calls 35%, assistant 11%, user 3% (characters).
 *
 * Every gated fact (A, B head/tail/edit) lies in the first 2000 characters of
 * its line, so `all` (today's prefix) can see it.
 */

export type Stratum = "A" | "B-head" | "B-tail" | "B-middle" | "B-edit";

export interface GoldFact {
  id: string;
  stratum: Stratum;
  /** The text planted in the line (a substring of its raw content). */
  planted: string;
  /** Recall: a session fact matching this counts as found. */
  match: RegExp;
  /** The tool kind hosting it (B only). */
  host?: "read" | "command" | "search" | "edit";
}

export interface ReadScopeFixture {
  sessionId: string;
  /** Claude Code JSONL lines, in order. */
  lines: string[];
  facts: GoldFact[];
}

/** Words planted only in noise: a fact naming one was minted from noise. */
export const NOISE_WORDS = /zephyr|quokka|marlin-cache|base64|[A-Za-z0-9+/]{32,}/i;

const A_FACTS: Array<[string, RegExp]> = [
  ["Alex's manager at Acme is Jordan Price", /jordan/i],
  ["Alex is allergic to penicillin", /penicillin/i],
  ["the Acme deploy window is Friday at four", /friday/i],
  ["Alex prefers terse code reviews", /terse/i],
  ["Sam leads the Acme data platform team", /\bsam\b/i],
  ["Alex is running the Bath half marathon in April", /marathon/i],
  ["on-call at Acme rotates every Monday morning", /monday/i],
  ["Alex's sister Robin lives in Leeds", /leeds/i],
  ["the Acme billing service is written in Go", /billing[^.]*\bgo\b|\bgo\b[^.]*billing/i],
  ["Alex wants every new service on Postgres 17", /postgres\s*17/i],
];

const B_HEAD: Array<{ host: "read" | "command" | "search"; planted: string; match: RegExp }> = [
  { host: "read", planted: "session_timeout_minutes: 37  # Acme sessions expire after 37 minutes", match: /\b37\b/ },
  { host: "read", planted: "The ledger module is owned by Priya Natarajan.", match: /priya/i },
  { host: "command", planted: "Using Python 3.12.4 from C:/dev/app/.venv", match: /3\.12\.4/ },
  { host: "command", planted: "Deploy target: eu-west-2, Acme production account 4417", match: /4417/ },
  {
    host: "search",
    planted: "C:/dev/app/src/billing/rates.ts:12: export const VAT_RATE = 0.215; // Acme charges VAT at 21.5%",
    match: /21\.5|0\.215/,
  },
  { host: "search", planted: "C:/dev/app/docs/oncall.md:3: The pager escalation contact is Dana Okafor.", match: /dana/i },
];

const B_TAIL: Array<[string, RegExp]> = [
  ["Backup written to s3://acme-backups/nightly (retention 90 days)", /90[ -]days?/i],
  ["Coverage 81.3% — the target Alex set is 80%", /81\.3/],
  ["Released build 4.12.0 to Acme staging", /4\.12\.0/],
];

const B_MIDDLE: Array<[string, RegExp]> = [
  ["feature flag new_checkout is on for 15% of Acme users", /new_checkout|15\s*%/i],
  ["the payments queue is named orders-settle-v2", /orders-settle-v2/i],
  ["nightly export runs at 02:30 UTC", /02:30/],
];

const B_EDIT: Array<{ tool: "Edit" | "Write"; file: string; planted: string; match: RegExp }> = [
  { tool: "Edit", file: "C:/dev/app/src/upload.ts", planted: "const MAX_UPLOAD_MB = 48; // Acme caps uploads at 48 MB", match: /48\s*MB|MAX_UPLOAD_MB/i },
  {
    tool: "Edit",
    file: "C:/dev/app/src/invoices/reminders.ts",
    planted: "// Invoice reminders go out 9 days after the due date.",
    match: /9 days/i,
  },
  { tool: "Write", file: "C:/dev/app/docs/runbook.md", planted: "The Acme status page is status.acme.test.", match: /status\.acme\.test/i },
];

/** Seeded PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROSE = [
  "The retry wrapper should back off but cap the delay.",
  "We agreed to keep the public API stable for one more minor release.",
  "Debug logging was hiding the real error in the parser.",
  "The flaky test only fails on Windows when the disk is busy.",
  "A shorter timeout makes the failure visible sooner in CI.",
  "The migration needs a backfill before the constraint lands.",
  "We could move validation into one function and delete the copies.",
  "The dashboard query scans the whole table without the index.",
  "Splitting the module would remove the circular import.",
  "Nobody remembers why the cache key includes the locale.",
];

const FILLER_LINES = [
  "  const rows = await db.prepare(\"SELECT id, kind FROM runs WHERE id = ?\").all(id);",
  "  if (!rows.length) return null;",
  "  return rows.map((r) => ({ ...r, seen: Date.now() }));",
  "export function formatRow(row: Row): string {",
  "  return `${row.id}\\t${row.kind}`;",
  "}",
  "// keep the order stable for the snapshot",
  "import { join } from \"node:path\";",
];

export function buildReadScopeFixture(seed: number): ReadScopeFixture {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const prose = (n: number) => Array.from({ length: n }, () => pick(PROSE)).join(" ");
  const code = (chars: number) => {
    let s = "";
    while (s.length < chars) s += pick(FILLER_LINES) + "\n";
    return s.slice(0, chars);
  };
  const sessionId = `read-scope-${seed}`;
  const lines: string[] = [];
  const facts: GoldFact[] = [];
  let uuid = 0;
  let clock = Date.UTC(2026, 11, 1, 9, 0, 0) + seed * 1000;
  const base = () => {
    uuid += 1;
    clock += 30_000;
    return {
      sessionId,
      uuid: `${sessionId}-${uuid}`,
      timestamp: new Date(clock).toISOString(),
      cwd: "C:\\dev\\app",
      entrypoint: "cli",
    };
  };
  const user = (text: string) =>
    lines.push(JSON.stringify({ ...base(), type: "user", message: { role: "user", content: text } }));
  const assistant = (text: string) =>
    lines.push(
      JSON.stringify({ ...base(), type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }),
    );
  let toolId = 0;
  /** A tool call and its result; returns nothing (the content is the planted text's host). */
  const tool = (name: string, input: Record<string, unknown>, result: string) => {
    toolId += 1;
    const id = `toolu_${seed}_${toolId}`;
    lines.push(
      JSON.stringify({
        ...base(),
        type: "assistant",
        message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
      }),
    );
    lines.push(
      JSON.stringify({
        ...base(),
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result }] },
      }),
    );
  };

  // Noise (stratum D): ANSI build logs, base64, JSON.
  const ansiLog = (n: number) => {
    let s = "";
    for (let i = 0; s.length < n; i++) {
      s += `\x1b[2m[zephyr ${String(i).padStart(4, "0")}]\x1b[0m \x1b[32mINFO\x1b[0m compiled chunk quokka-${Math.floor(r() * 9999)} in ${Math.floor(r() * 300)}ms\n`;
    }
    return s.slice(0, n);
  };
  const base64 = (n: number) => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let s = "";
    while (s.length < n) s += alphabet[Math.floor(r() * 64)];
    return s;
  };
  const json = (n: number) => {
    const items = [];
    let s = "";
    for (let i = 0; s.length < n; i++) {
      items.push({ id: i, cache: "marlin-cache", hits: Math.floor(r() * 1000), node: `zephyr-${i % 7}` });
      s = JSON.stringify({ items }, null, 2);
    }
    return s;
  };
  const noiseTurn = () => {
    // Weighted towards large calls: real tool calls carry whole files (Write, Edit).
    const roll = r();
    const kind = roll < 0.55 ? 3 : Math.floor(((roll - 0.55) / 0.45) * 3);
    if (kind === 0) tool("Bash", { command: "npm run build" }, ansiLog(1500 + Math.floor(r() * 2500)));
    else if (kind === 1) tool("Read", { file_path: "C:/dev/app/assets/logo.b64" }, base64(1200 + Math.floor(r() * 2400)));
    else if (kind === 2) tool("WebFetch", { url: "https://status.example.test/api" }, json(1200 + Math.floor(r() * 1800)));
    else
      tool(
        "Write",
        { file_path: `C:/dev/app/src/gen/handler${Math.floor(r() * 99)}.ts`, content: code(2500 + Math.floor(r() * 3000)) },
        "File created successfully.",
      );
  };

  // Stratum A: said in conversation.
  const aOrder = [...A_FACTS].sort(() => r() - 0.5);
  aOrder.forEach(([text, match], i) => facts.push({ id: `A${i + 1}`, stratum: "A", planted: text, match }));

  // Stratum B turns.
  const bTurns: Array<() => void> = [];
  B_HEAD.forEach((f, i) => {
    facts.push({ id: `B-head${i + 1}`, stratum: "B-head", planted: f.planted, match: f.match, host: f.host });
    const lead = code(Math.floor(r() * 120)).replace(/\n?$/, "\n");
    const tail = code(900 + Math.floor(r() * 900));
    const body = `${lead}${f.planted}\n${tail}`;
    if (f.host === "read") bTurns.push(() => tool("Read", { file_path: `C:/dev/app/config/file${i}.yaml` }, body));
    else if (f.host === "command") bTurns.push(() => tool("Bash", { command: `./scripts/check-${i}.sh` }, body));
    else bTurns.push(() => tool("Grep", { pattern: "VAT|escalation", path: "C:/dev/app" }, body));
  });
  B_TAIL.forEach(([planted, match], i) => {
    facts.push({ id: `B-tail${i + 1}`, stratum: "B-tail", planted, match, host: "command" });
    const total = 1100 + Math.floor(r() * 800); // 901–2000
    const after = "\nDone in 4.2s\n".slice(0, 1 + Math.floor(r() * 12));
    const before = ansiLog(total - planted.length - after.length - 1).replace(/\n?$/, "\n");
    bTurns.push(() => tool("Bash", { command: `npm run release-${i}` }, `${before}${planted}${after}`));
  });
  B_MIDDLE.forEach(([planted, match], i) => {
    facts.push({ id: `B-middle${i + 1}`, stratum: "B-middle", planted, match, host: "command" });
    const head = code(700 + Math.floor(r() * 200)).replace(/\n?$/, "\n");
    const tail = "\n" + code(500 + Math.floor(r() * 300));
    bTurns.push(() => tool("Bash", { command: `./scripts/report-${i}.sh` }, `${head}${planted}${tail}`));
  });
  B_EDIT.forEach((f, i) => {
    facts.push({ id: `B-edit${i + 1}`, stratum: "B-edit", planted: f.planted, match: f.match, host: "edit" });
    if (f.tool === "Edit") {
      bTurns.push(() =>
        tool(
          "Edit",
          { file_path: f.file, old_string: code(40 + Math.floor(r() * 60)), new_string: `${f.planted}\n${code(60)}` },
          `The file ${f.file} has been updated.`,
        ),
      );
    } else {
      bTurns.push(() =>
        tool(
          "Write",
          { file_path: f.file, content: `# Runbook\n\n${f.planted}\n\n${code(800)}` },
          `File created successfully at: ${f.file}`,
        ),
      );
    }
  });

  // Stratum C: one Read three times, one test log four times.
  const repeatedRead = `# C:/dev/app/README.md\n${code(900)}`;
  const testLog = ` ✓ tests/unit/a.test.ts (12 tests) 41ms\n ✓ tests/unit/b.test.ts (8 tests) 22ms\n${ansiLog(700)}\nTest Files  14 passed (14)\n`;
  const cTurns: Array<() => void> = [
    ...Array.from({ length: 3 }, () => () => tool("Read", { file_path: "C:/dev/app/README.md" }, repeatedRead)),
    ...Array.from({ length: 4 }, () => () => tool("Bash", { command: "npm test" }, testLog)),
  ];

  // Interleave: a message turn, then tool turns.
  const turns = [...bTurns, ...cTurns].sort(() => r() - 0.5);
  user(`Morning. Let's work on the Acme app in C:/dev/app today. ${prose(1)}`);
  let a = 0;
  for (let i = 0; i < turns.length; i++) {
    if (i % 2 === 0 && a < aOrder.length) {
      const [text] = aOrder[a]!;
      const who = a % 5 < 3 ? user : assistant;
      who(`${prose(1)} By the way, ${text}. ${prose(1)}`);
      a += 1;
    } else if (i % 3 === 0) {
      assistant(prose(2));
    }
    turns[i]!();
    if (r() < 0.8) noiseTurn();
    if (r() < 0.5) assistant(prose(5));
  }
  while (a < aOrder.length) {
    const [text] = aOrder[a]!;
    (a % 2 === 0 ? user : assistant)(`${prose(1)} Also, ${text}. ${prose(1)}`);
    a += 1;
  }
  assistant(`${prose(3)} That covers the Acme work for today.`);
  return { sessionId, lines, facts };
}

// ---------------------------------------------------------------------------
// The decision rule

export interface SeedCounts {
  /** Facts found per gated metric. */
  total: number;
  head: number;
  tail: number;
  edit: number;
}

export interface ModeRuns {
  A1: SeedCounts[];
  A2: SeedCounts[];
  M: SeedCounts[];
}

export const GATED_METRICS = ["total", "head", "tail", "edit"] as const;

/**
 * Each gated metric separately: Σ_s (A1_s − M_s) ≤ Σ_s |A1_s − A2_s| + 1.
 * No gain in one stratum offsets a loss in another.
 */
export function recallQualifies(runs: ModeRuns): { ok: boolean; per: Record<string, { loss: number; noise: number; ok: boolean }> } {
  const per: Record<string, { loss: number; noise: number; ok: boolean }> = {};
  let ok = true;
  for (const m of GATED_METRICS) {
    let loss = 0;
    let noise = 0;
    for (let s = 0; s < runs.A1.length; s++) {
      loss += runs.A1[s]![m] - runs.M[s]![m];
      noise += Math.abs(runs.A1[s]![m] - runs.A2[s]![m]);
    }
    const pass = loss <= noise + 1;
    per[m] = { loss, noise, ok: pass };
    if (!pass) ok = false;
  }
  return { ok, per };
}
