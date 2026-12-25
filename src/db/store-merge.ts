/**
 * Merge one store into another: `facthouse import --from <store>`.
 *
 * Every layer travels with its ids — D (lines), I (candidate facts), K (facts
 * with their history, checks and decisions), the entity graph, each
 * conversation's working memory and extract progress — and nothing calls a
 * model. The source is never opened for writing: the merge reads an upgraded
 * copy of it, attached read-only.
 *
 * Writes go in chunks of about a second. A chunk never yields inside its
 * transaction (node:sqlite is synchronous: an awaited loop would starve the
 * lease heartbeat, and the heartbeat's write would join the transaction and
 * be lost on rollback); between chunks the merge refreshes its lease and
 * yields. A crash leaves every finished chunk in place; running the merge
 * again completes it, because every row keeps its id, an absorbed duplicate
 * leaves a marker, and the sequence map is rebuilt from the line ids.
 */

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Db, SqlParam } from "./connection.js";
import { foldEntityToken } from "./entities.js";
import { normaliseForDedup } from "../intelligence/heuristic.js";
import { projectRelation } from "../sources/resolve.js";
import { deniedRepeatIds, sessionFactIdOf, recomputeConfidence } from "../intelligence/credence.js";
import { refreshLock } from "./consolidation-lock.js";
import { WAITING_SQL } from "./extract-skips.js";

/** How long one write chunk may run before the merge commits and yields. */
export const MERGE_CHUNK_MS = 1000;

/** Above this many time-ambiguous pairs, the merge lists them and writes none. */
export const STALE_PAIR_CAP = 25;

/** `decided_by` on every relation the merge itself writes. */
export const MERGE_DECIDED_BY = "import";

/** The source copy is attached under this schema name. */
const SRC = "src";

export interface MergeOptions {
  /** The source store's folder, as given (recorded in provenance). */
  sourcePath: string;
  /** `from=to` domain renames applied to every incoming domain. */
  domainMap?: ReadonlyMap<string, string>;
  /** Lease holder; null in a dry run (a snapshot needs no lock). */
  lockHolder: string | null;
  /** Bitemporal stores stamp `system_retired_at` when the merge retires a fact. */
  bitemporal: boolean;
  /** The target's embedding model and dimension; null when semantic search is off. */
  embedding: { model: string; dimensions?: number } | null;
  chunkMs?: number;
  now?: () => Date;
  /** Tests: called after every committed chunk (throw to simulate a crash). */
  afterChunk?: (n: number) => void | Promise<void>;
  /**
   * A stop asked (Ctrl+C): checked before every write chunk, which then
   * throws {@link MergeStoppedError}. Only for a pass on a copy (the dry run
   * and the check before the real run); the real write is never given one,
   * so it never stops part-way.
   */
  signal?: AbortSignal;
}

/** A stop was asked before the next write chunk; nothing after it was written. */
export class MergeStoppedError extends Error {
  constructor() {
    super("The merge was stopped.");
    this.name = "MergeStoppedError";
  }
}

export interface StalePair {
  current: string;
  head: string;
}

export interface MergeSummary {
  facts: { added: number; present: number; advanced: number; conflicts: number; absorbed: number };
  stale: { superseded: number; flagged: number; listed: StalePair[]; fromAbsorption: number; rerouted: number };
  entities: { matched: number; created: number; respelled: number; conflicts: number };
  domains: { mapped: Array<{ from: string; to: string }> };
  lines: { added: number; present: number; unextracted: number };
  consolidations: number;
  spendRows: number;
  candidates: number;
  checks: number;
  relations: number;
  embeddings: { copied: number; toEmbed: number };
  chunks: number;
}

/** Lost the lease between chunks: stop before writing again. */
export class MergeLockLostError extends Error {
  constructor() {
    super("Lost the consolidation lock during the merge and stopped. Run the same command again to finish it.");
  }
}

type Row = Record<string, unknown>;

interface ConvMap {
  /** Source sequences of this conversation's lines in the target, ascending. */
  src: number[];
  /** Target sequence of each, same order. */
  tgt: number[];
}

/** Largest target sequence whose source sequence is at or below `seq`. */
function mapAtOrBelow(m: ConvMap | undefined, seq: number): number | null {
  if (!m || m.src.length === 0) return null;
  let lo = 0;
  let hi = m.src.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (m.src[mid]! <= seq) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best < 0 ? null : m.tgt[best]!;
}

/** Smallest target sequence whose source sequence is at or above `seq`. */
function mapAtOrAbove(m: ConvMap | undefined, seq: number): number | null {
  if (!m || m.src.length === 0) return null;
  let lo = 0;
  let hi = m.src.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (m.src[mid]! >= seq) {
      best = mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return best < 0 ? null : m.tgt[best]!;
}

/** Same CASE as extract-watermarks.ts / prune: client, then mcp, then the row id. */
function convKindSql(a: string): string {
  return `CASE WHEN NULLIF(${a}.client_session_id, '') IS NOT NULL THEN 'client'
               WHEN NULLIF(${a}.mcp_session_id, '') IS NOT NULL THEN 'mcp'
               ELSE 'unkeyed' END`;
}
function convIdSql(a: string): string {
  return `CASE WHEN NULLIF(${a}.client_session_id, '') IS NOT NULL THEN ${a}.client_session_id
               WHEN NULLIF(${a}.mcp_session_id, '') IS NOT NULL THEN ${a}.mcp_session_id
               ELSE ${a}.id END`;
}

/**
 * A read-only SQLite URI for a file path. `%`, `?`, `#` and spaces in the path
 * are percent-encoded (SQLite decodes them), so a folder named `a#1` or `50%`
 * is not cut short or misread as a query.
 */
export function readOnlyUri(filePath: string): string {
  const p = filePath.replace(/\\/g, "/").replace(/[%?# ]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
  return `file:${p}?mode=ro`;
}

/** Attach the upgraded source copy read-only. */
export async function attachSource(db: Db, copyPath: string): Promise<void> {
  await db.prepare(`ATTACH DATABASE ? AS ${SRC}`).run(readOnlyUri(copyPath));
}

export async function detachSource(db: Db): Promise<void> {
  try {
    await db.exec(`DETACH DATABASE ${SRC}`);
  } catch {
    // Not attached.
  }
}

/**
 * SHA-256 of everything a store file holds, for "did this merge change
 * anything": the one verdict, read from the rows themselves rather than from
 * a list of counters that a new write site could miss.
 *
 * Every base table of `main` (from `pragma_table_list`, so FTS virtual and
 * shadow tables, which are derived from hashed rows, are left out; `sqlite_*`
 * too), in name order; each table's rows in primary-key order (rowid where
 * none is declared); each value with its storage type. Read through its own
 * read-only connection with 64-bit integers as bigints (`source_line_ids`
 * holds signed 64-bit hashes a JS number cannot represent), streamed row by
 * row so memory stays flat on a large store.
 */
export function storeDigest(file: string): string {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const hash = createHash("sha256");
    const put = (tag: string, payload: string | Uint8Array) => {
      const bytes = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
      hash.update(`${tag}${bytes.length}:`);
      hash.update(bytes);
    };
    const quote = (id: string) => `"${id.replace(/"/g, '""')}"`;
    const tables = db
      .prepare(
        `SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    const real = Buffer.alloc(8);
    for (const { name } of tables) {
      const cols = db.prepare(`SELECT name, pk FROM pragma_table_info(?) ORDER BY cid`).all(name) as Array<{ name: string; pk: number }>;
      const keys = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => quote(c.name));
      put("T", name);
      put("C", cols.map((c) => c.name).join("\u0000"));
      const stmt = db.prepare(`SELECT * FROM main.${quote(name)} ORDER BY ${keys.length > 0 ? keys.join(", ") : "rowid"}`);
      stmt.setReadBigInts(true);
      for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
        hash.update("R");
        for (const v of Object.values(row)) {
          if (v === null) hash.update("n");
          else if (typeof v === "bigint") put("i", v.toString());
          else if (typeof v === "number") {
            real.writeDoubleBE(v);
            put("r", real);
          } else if (typeof v === "string") put("t", v);
          else if (v instanceof Uint8Array) put("b", v);
          else throw new Error(`storeDigest: unexpected ${typeof v} in ${name}`);
        }
      }
    }
    return hash.digest("hex");
  } finally {
    db.close();
  }
}

/** Conversations both stores hold lines for, where the target has lines the source lacks. */
export async function sharedHistory(
  db: Db,
  target = "main",
): Promise<{ conversations: string[]; paths: string[] }> {
  const conv = (await db
    .prepare(
      `SELECT DISTINCT ${convIdSql("t")} AS id
         FROM ${target}.session_events t
        WHERE ${convKindSql("t")} <> 'unkeyed'
          AND ${convIdSql("t")} IN (SELECT ${convIdSql("s")} FROM ${SRC}.session_events s
                                     WHERE ${convKindSql("s")} <> 'unkeyed')
          AND NOT EXISTS (SELECT 1 FROM ${SRC}.session_events s2 WHERE s2.id = t.id)
        ORDER BY id`,
    )
    .all()) as Array<{ id: string }>;
  const paths = (await db
    .prepare(
      `SELECT t.path AS path
         FROM ${target}.source_watermarks t
         JOIN ${SRC}.source_watermarks s ON lower(s.path) = lower(t.path)
        WHERE s.byte_offset <> t.byte_offset OR s.fingerprint <> t.fingerprint
        ORDER BY t.path`,
    )
    .all()) as Array<{ path: string }>;
  return { conversations: conv.map((r) => r.id), paths: paths.map((r) => r.path) };
}

/**
 * A suggested domain map: incoming names that fold (with the existing
 * {@link foldEntityToken} — no second normaliser) onto a target domain, and
 * punctuation twins within the source, mapped to the target's spelling or
 * else the source spelling with the most facts.
 */
export async function suggestDomainMap(db: Db): Promise<Array<{ from: string; to: string; facts: number }>> {
  const target = (await db.prepare(`SELECT name FROM main.domains`).all()) as Array<{ name: string }>;
  const source = (await db
    .prepare(
      `SELECT d.name AS name, (SELECT COUNT(*) FROM ${SRC}.facts f WHERE f.domain = d.name) AS n
         FROM ${SRC}.domains d`,
    )
    .all()) as Array<{ name: string; n: number }>;
  const targetByFold = new Map<string, string>();
  for (const t of target) {
    const k = foldEntityToken(t.name);
    if (k && !targetByFold.has(k)) targetByFold.set(k, t.name);
  }
  const groups = new Map<string, Array<{ name: string; n: number }>>();
  for (const s of source) {
    const k = foldEntityToken(s.name);
    if (!k) continue;
    const g = groups.get(k) ?? [];
    g.push(s);
    groups.set(k, g);
  }
  const out: Array<{ from: string; to: string; facts: number }> = [];
  for (const [k, members] of groups) {
    const to =
      targetByFold.get(k) ??
      [...members].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))[0]!.name;
    for (const m of members) if (m.name !== to) out.push({ from: m.name, to, facts: m.n });
  }
  return out.sort((a, b) => a.from.localeCompare(b.from));
}

/** Parse `from=to` lines; `#` comments and blank lines ignored. */
export function parseDomainMap(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error(`Domain map line is not from=to: ${JSON.stringify(raw)}`);
    const from = line.slice(0, eq).trim();
    const to = line.slice(eq + 1).trim();
    if (!from || !to) throw new Error(`Domain map line is not from=to: ${JSON.stringify(raw)}`);
    map.set(from, to);
  }
  return map;
}

export function formatDomainMap(entries: ReadonlyArray<{ from: string; to: string; facts: number }>): string {
  const lines = [
    "# Domain renames for this merge: from=to, one per line. Edit or delete lines,",
    "# then pass this file with --domain-map. A domain not listed keeps its name.",
  ];
  for (const e of entries) lines.push(`${e.from}=${e.to}   # ${e.facts} fact${e.facts === 1 ? "" : "s"}`);
  return lines.join("\n") + "\n";
}

/**
 * Merge the attached source into `db`. The caller has taken the backup and
 * the lease (or is working on a snapshot); refusals are the caller's.
 */
export async function mergeStore(db: Db, opts: MergeOptions): Promise<MergeSummary> {
  const now = opts.now ?? (() => new Date());
  const chunkMs = opts.chunkMs ?? MERGE_CHUNK_MS;
  const mapDomain = (d: string | null | undefined): string | null =>
    d == null ? null : (opts.domainMap?.get(d) ?? d);
  const importedAt = now().toISOString();
  const summary: MergeSummary = {
    facts: { added: 0, present: 0, advanced: 0, conflicts: 0, absorbed: 0 },
    stale: { superseded: 0, flagged: 0, listed: [], fromAbsorption: 0, rerouted: 0 },
    entities: { matched: 0, created: 0, respelled: 0, conflicts: 0 },
    domains: { mapped: [] },
    lines: { added: 0, present: 0, unextracted: 0 },
    consolidations: 0,
    spendRows: 0,
    candidates: 0,
    checks: 0,
    relations: 0,
    embeddings: { copied: 0, toEmbed: 0 },
    chunks: 0,
  };

  /** Before every write chunk: a stop asked between chunks ends the pass here. */
  function stopIfAsked(): void {
    if (opts.signal?.aborted) throw new MergeStoppedError();
  }

  /** Run `each` over `items` in chunks of about `chunkMs`, committing between. */
  async function inChunks<T>(items: readonly T[], each: (item: T) => Promise<void>): Promise<void> {
    let i = 0;
    while (i < items.length) {
      stopIfAsked();
      await db.transaction(async () => {
        const started = Date.now();
        do {
          await each(items[i]!);
          i++;
        } while (i < items.length && Date.now() - started < chunkMs);
      });
      await betweenChunks();
    }
  }

  async function betweenChunks(): Promise<void> {
    summary.chunks++;
    if (opts.lockHolder && !(await refreshLock(db, opts.lockHolder))) throw new MergeLockLostError();
    await opts.afterChunk?.(summary.chunks);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  const provenance = (extra: Row = {}) => ({
    source_path: opts.sourcePath,
    imported_at: importedAt,
    ...extra,
  });

  // ---- Domains -----------------------------------------------------------
  const srcDomains = (await db.prepare(`SELECT name, subdomains, created_at FROM ${SRC}.domains`).all()) as Array<{
    name: string;
    subdomains: string;
    created_at: string;
  }>;
  for (const d of srcDomains) {
    const to = mapDomain(d.name)!;
    if (to !== d.name) summary.domains.mapped.push({ from: d.name, to });
  }
  await inChunks(srcDomains, async (d) => {
    const name = mapDomain(d.name)!;
    const existing = (await db.prepare(`SELECT subdomains FROM main.domains WHERE name = ?`).get(name)) as
      | { subdomains: string }
      | undefined;
    if (!existing) {
      await db
        .prepare(`INSERT INTO main.domains (name, subdomains, created_at) VALUES (?, ?, ?)`)
        .run(name, d.subdomains, d.created_at);
      return;
    }
    const union = [...new Set([...parseList(existing.subdomains), ...parseList(d.subdomains)])];
    await db.prepare(`UPDATE main.domains SET subdomains = ? WHERE name = ?`).run(JSON.stringify(union), name);
  });

  // ---- Entities ----------------------------------------------------------
  const entityMap = new Map<string, string>();
  const tgtEntities = (await db
    .prepare(`SELECT id, canonical_name, type, is_self FROM main.entities`)
    .all()) as Array<{ id: string; canonical_name: string; type: string; is_self: number }>;
  const byExact = new Map<string, string>();
  const byFold = new Map<string, string>();
  const tgtIds = new Map<string, string>();
  let tgtSelf: string | null = null;
  const indexEntity = (e: { id: string; canonical_name: string; type: string }) => {
    tgtIds.set(e.id, `${e.canonical_name}\u0000${e.type}`);
    const exact = `${e.canonical_name}\u0000${e.type}`;
    if (!byExact.has(exact)) byExact.set(exact, e.id);
    const fold = `${foldEntityToken(e.canonical_name)}\u0000${foldEntityToken(e.type)}`;
    if (!byFold.has(fold)) byFold.set(fold, e.id);
  };
  for (const e of tgtEntities) {
    indexEntity(e);
    if (e.is_self) tgtSelf = e.id;
  }
  const srcEntities = (await db
    .prepare(
      `SELECT id, type, name, canonical_name, metadata, created_at, access_count, last_accessed_at, is_self
         FROM ${SRC}.entities ORDER BY created_at, id`,
    )
    .all()) as Array<Row & { id: string; canonical_name: string; type: string; is_self: number }>;
  await inChunks(srcEntities, async (e) => {
    const sameId = tgtIds.get(e.id);
    if (sameId !== undefined) {
      if (sameId === `${e.canonical_name}\u0000${e.type}`) {
        entityMap.set(e.id, e.id);
        return;
      }
      // Same id, a different entity: never merge them by id. Match by name below,
      // or leave its links out.
      summary.entities.conflicts++;
    }
    if (e.is_self && tgtSelf) {
      entityMap.set(e.id, tgtSelf);
      summary.entities.matched++;
      return;
    }
    const exact = byExact.get(`${e.canonical_name}\u0000${e.type}`);
    if (exact && !e.is_self) {
      entityMap.set(e.id, exact);
      summary.entities.matched++;
      return;
    }
    const fold = byFold.get(`${foldEntityToken(e.canonical_name)}\u0000${foldEntityToken(e.type)}`);
    if (fold && !e.is_self) {
      entityMap.set(e.id, fold);
      summary.entities.matched++;
      summary.entities.respelled++;
      return;
    }
    if (sameId !== undefined) return;
    const isSelf = e.is_self && !tgtSelf ? 1 : 0;
    await db
      .prepare(
        `INSERT INTO main.entities (id, type, name, canonical_name, metadata, created_at, access_count, last_accessed_at, is_self)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.id,
        e.type as string,
        e.name as string,
        e.canonical_name,
        (e.metadata as string | null) ?? null,
        e.created_at as string,
        (e.access_count as number) ?? 0,
        (e.last_accessed_at as string | null) ?? null,
        isSelf,
      );
    if (isSelf) tgtSelf = e.id;
    indexEntity(e);
    entityMap.set(e.id, e.id);
    summary.entities.created++;
  });

  const srcEdges = (await db.prepare(`SELECT * FROM ${SRC}.entity_edges`).all()) as Row[];
  await inChunks(srcEdges, async (edge) => {
    let from = entityMap.get(edge.from_entity as string);
    let to = entityMap.get(edge.to_entity as string);
    if (!from || !to || from === to) return;
    if (edge.relationship === "same_as" && from > to) [from, to] = [to, from];
    await db
      .prepare(
        `INSERT INTO main.entity_edges (from_entity, to_entity, relationship, strength, metadata, created_at, last_accessed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(from_entity, to_entity, relationship) DO UPDATE SET strength = MAX(strength, excluded.strength)`,
      )
      .run(
        from,
        to,
        edge.relationship as string,
        edge.strength as number,
        (edge.metadata as string | null) ?? null,
        edge.created_at as string,
        (edge.last_accessed_at as string | null) ?? null,
      );
  });

  // ---- Sessions ----------------------------------------------------------
  const srcSessions = (await db.prepare(`SELECT * FROM ${SRC}.sessions`).all()) as Row[];
  await inChunks(srcSessions, async (s) => {
    await db
      .prepare(
        `INSERT INTO main.sessions (id, source_tool, project, started_at, last_activity_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        s.id as string,
        (s.source_tool as string | null) ?? null,
        (s.project as string | null) ?? null,
        s.started_at as string,
        s.last_activity_at as string,
      );
  });

  // ---- Lines, conversation by conversation -------------------------------
  // The map is rebuilt from line ids each run, so a re-run after a crash
  // continues from what is already there.
  const lineRows = (await db
    .prepare(
      `SELECT s.id AS id, s.sequence AS src_seq, t.sequence AS tgt_seq,
              ${convKindSql("s")} AS kind, ${convIdSql("s")} AS conv
         FROM ${SRC}.session_events s
         LEFT JOIN main.session_events t ON t.id = s.id
        ORDER BY conv, s.sequence`,
    )
    .all()) as Array<{ id: string; src_seq: number; tgt_seq: number | null; kind: string; conv: string }>;
  const convMaps = new Map<string, ConvMap>();
  const convKind = new Map<string, string>();
  for (const l of lineRows) {
    convKind.set(l.conv, l.kind);
    if (l.tgt_seq != null) {
      const m = convMaps.get(l.conv) ?? { src: [], tgt: [] };
      m.src.push(l.src_seq);
      m.tgt.push(l.tgt_seq);
      convMaps.set(l.conv, m);
      summary.lines.present++;
    }
  }
  const srcThrough = new Map<string, number>();
  for (const w of (await db
    .prepare(`SELECT kind, conversation_id, last_event_sequence FROM ${SRC}.extract_watermarks`)
    .all()) as Array<{ kind: string; conversation_id: string; last_event_sequence: number }>) {
    srcThrough.set(`${w.kind}\u0000${w.conversation_id}`, w.last_event_sequence);
  }
  const insertLine = db.prepare(
    `INSERT INTO main.session_events
       (id, mcp_session_id, client_session_id, sequence, event_type, role, content_type,
        content, content_ref, metadata, created_at, occurred_at, speaker)
     SELECT id, mcp_session_id, client_session_id, ?, event_type, role, content_type,
            content, content_ref, metadata, created_at, occurred_at, speaker
       FROM ${SRC}.session_events WHERE id = ?`,
  );
  // A line the other store skipped by the person's choice stays skipped here,
  // written with the line (never for a line already present: this store may
  // have read it since).
  const insertSkip = db.prepare(
    `INSERT OR IGNORE INTO main.extract_skips (event_id, before, chosen_at, origin)
     SELECT event_id, before, chosen_at, origin FROM ${SRC}.extract_skips WHERE event_id = ?`,
  );
  const writeWatermark = async (conv: string) => {
    const kind = convKind.get(conv)!;
    const through = srcThrough.get(`${kind}\u0000${conv}`);
    if (through == null) return;
    const mapped = mapAtOrBelow(convMaps.get(conv), through);
    if (mapped == null) return;
    await db
      .prepare(
        `INSERT INTO main.extract_watermarks (kind, conversation_id, last_event_sequence, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(kind, conversation_id) DO UPDATE
           SET last_event_sequence = MAX(last_event_sequence, excluded.last_event_sequence)`,
      )
      .run(kind, conv, mapped, importedAt);
  };
  const missingLines = lineRows.filter((l) => l.tgt_seq == null);
  {
    let i = 0;
    while (i < missingLines.length) {
      stopIfAsked();
      await db.transaction(async () => {
        const started = Date.now();
        const touched = new Set<string>();
        // Read inside the transaction: a hook may have added a line between chunks.
        let nextSeq =
          (((await db.prepare(`SELECT MAX(sequence) AS m FROM main.session_events`).get()) as { m: number | null })
            .m ?? 0) + 1;
        do {
          const l = missingLines[i]!;
          const seq = nextSeq++;
          await insertLine.run(seq, l.id);
          await insertSkip.run(l.id);
          const m = convMaps.get(l.conv) ?? { src: [], tgt: [] };
          // Lines arrive in each conversation's source order, so both arrays stay ascending.
          m.src.push(l.src_seq);
          m.tgt.push(seq);
          convMaps.set(l.conv, m);
          touched.add(l.conv);
          summary.lines.added++;
          i++;
        } while (i < missingLines.length && Date.now() - started < chunkMs);
        // The watermark over the lines inserted so far: a valid prefix.
        for (const conv of touched) await writeWatermark(conv);
      });
      await betweenChunks();
    }
  }
  // Conversations whose lines were all present already (a re-run): watermark too.
  {
    const convs = [...convMaps.keys()];
    await inChunks(convs, writeWatermark);
  }

  // Quarantine ranges are this conversation's lines and map exactly.
  const srcQuarantine = (await db.prepare(`SELECT * FROM ${SRC}.extract_quarantine`).all()) as Row[];
  await inChunks(srcQuarantine, async (q) => {
    const m = convMaps.get(q.conversation_id as string);
    const start = mapAtOrAbove(m, q.start_sequence as number);
    const end = mapAtOrBelow(m, q.end_sequence as number);
    if (start == null || end == null) return;
    await db
      .prepare(
        `INSERT INTO main.extract_quarantine
           (kind, conversation_id, start_sequence, end_sequence, consecutive_runs, last_kind,
            first_failed_at, last_failed_at, quarantined_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(
        q.kind as string,
        q.conversation_id as string,
        start,
        end,
        q.consecutive_runs as number,
        q.last_kind as string,
        q.first_failed_at as string,
        q.last_failed_at as string,
        (q.quarantined_at as string | null) ?? null,
      );
  });

  // ---- Consolidations (before any claimed candidate) -----------------------
  const maxTarget = async () =>
    (((await db.prepare(`SELECT MAX(sequence) AS m FROM main.session_events`).get()) as { m: number | null }).m ?? 0);
  const srcConsolidations = (await db.prepare(`SELECT * FROM ${SRC}.consolidations`).all()) as Row[];
  await inChunks(srcConsolidations, async (c) => {
    const exists = await db.prepare(`SELECT 1 FROM main.consolidations WHERE id = ?`).get(c.id as string);
    if (exists) return;
    const m = c.session_id ? convMaps.get(c.session_id as string) : undefined;
    const last =
      (c.last_event_sequence as number) > 0 && m
        ? (mapAtOrBelow(m, c.last_event_sequence as number) ?? (await maxTarget()))
        : await maxTarget();
    const nowStart =
      c.now_start_sequence != null && m ? mapAtOrAbove(m, c.now_start_sequence as number) : null;
    await db
      .prepare(
        `INSERT INTO main.consolidations
           (id, session_id, facts_in, facts_integrated, facts_rejected, entities_created, entities_linked,
            supersessions, summary, open_threads, created_at, last_event_sequence, now, now_start_sequence,
            now_referents, segments)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        c.id as string,
        (c.session_id as string | null) ?? null,
        c.facts_in as number,
        c.facts_integrated as number,
        c.facts_rejected as number,
        c.entities_created as number,
        c.entities_linked as number,
        c.supersessions as number,
        (c.summary as string | null) ?? null,
        (c.open_threads as string | null) ?? null,
        c.created_at as string,
        last,
        (c.now as string | null) ?? null,
        nowStart,
        (c.now_referents as string | null) ?? null,
        translateSegments(c.segments as string | null, m),
      );
    summary.consolidations++;
  });

  const srcRuns = (await db.prepare(`SELECT * FROM ${SRC}.intelligence_runs`).all()) as Row[];
  await inChunks(srcRuns, async (r) => {
    const res = await db
      .prepare(
        `INSERT INTO main.intelligence_runs (id, kind, consolidation_id, created_at, usage, trigger, source_tool, project)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        r.id as string,
        r.kind as string,
        (r.consolidation_id as string | null) ?? null,
        r.created_at as string,
        r.usage as string,
        (r.trigger as string | null) ?? null,
        (r.source_tool as string | null) ?? null,
        (r.project as string | null) ?? null,
      );
    summary.spendRows += res.changes;
  });

  // ---- Copy state ----------------------------------------------------------
  stopIfAsked();
  await db.transaction(async () => {
    await db.exec(
      `INSERT OR IGNORE INTO main.source_watermarks (path, byte_offset, line_number, fingerprint, updated_at, source_kind, conversation_key)
       SELECT path, byte_offset, line_number, fingerprint, updated_at, source_kind, conversation_key FROM ${SRC}.source_watermarks`,
    );
    await db.exec(`INSERT OR IGNORE INTO main.source_line_ids (id) SELECT id FROM ${SRC}.source_line_ids`);
    await db.exec(
      `INSERT OR IGNORE INTO main.copy_skips (source_kind, conversation_key, path, reason, marker, checked_at)
       SELECT source_kind, conversation_key, path, reason, marker, checked_at FROM ${SRC}.copy_skips`,
    );
  });
  await betweenChunks();

  // ---- Candidates (I) --------------------------------------------------------
  const srcCandidates = (await db.prepare(`SELECT * FROM ${SRC}.session_facts`).all()) as Row[];
  const candidateCols = [
    "id", "session_id", "content", "content_hash", "source_origin", "source_event_id", "domain_hint",
    "subdomain_hint", "confidence", "importance", "confidence_signal", "importance_signal",
    "valid_from_hint", "valid_until_hint", "entities_json", "source_quality", "source_tool",
    "capture_context", "consolidation_id", "created_at", "speaker_role", "speaker", "said_at",
  ];
  await inChunks(srcCandidates, async (sf) => {
    const values = candidateCols.map((c) =>
      c === "domain_hint" ? mapDomain(sf.domain_hint as string | null) : ((sf[c] ?? null) as SqlParam),
    );
    const res = await db
      .prepare(
        `INSERT INTO main.session_facts (${candidateCols.join(", ")})
         VALUES (${candidateCols.map(() => "?").join(", ")}) ON CONFLICT(id) DO NOTHING`,
      )
      .run(...values);
    summary.candidates += res.changes;
  });
  stopIfAsked();
  await db.transaction(async () => {
    await db.exec(
      `INSERT OR IGNORE INTO main.session_fact_sources (session_fact_id, event_id, relevance, extraction_type)
       SELECT session_fact_id, event_id, relevance, extraction_type FROM ${SRC}.session_fact_sources`,
    );
  });
  await betweenChunks();

  // ---- Facts (K) -------------------------------------------------------------
  const projectOf = new Map<string, string | null>();
  for (const s of (await db.prepare(`SELECT id, project FROM main.sessions`).all()) as Array<{
    id: string;
    project: string | null;
  }>)
    projectOf.set(s.id, s.project);

  // Absorptions recorded by earlier runs (or by this one): source fact → incumbent.
  // One marker per folded fact under `imported_from.absorbed_by` (a row cited by
  // several folded facts holds one entry for each); every entry is read.
  const absorbed = new Map<string, string>();
  for (const r of (await db
    .prepare(
      `SELECT json_extract(metadata, '$.imported_from.absorbed_by') AS m
         FROM main.sources
        WHERE json_extract(metadata, '$.imported_from.absorbed_by') IS NOT NULL`,
    )
    .all()) as Array<{ m: string }>) {
    try {
      const map = JSON.parse(r.m) as Record<string, unknown>;
      for (const [factId, into] of Object.entries(map)) if (typeof into === "string") absorbed.set(factId, into);
    } catch {
      // A hand-edited row that does not parse records nothing.
    }
  }
  const remap = (id: string | null | undefined): string | null => (id == null ? null : (absorbed.get(id) ?? id));

  // Current target facts by (domain, normalised wording): twin candidates.
  const twinKey = (domain: string, content: string) => `${domain}\u0000${normaliseForDedup(content)}`;
  const currentByKey = new Map<string, string>();
  for (const f of (await db
    .prepare(`SELECT id, domain, content FROM main.facts WHERE status = 'active' AND is_latest = 1`)
    .all()) as Array<{ id: string; domain: string; content: string }>) {
    const k = twinKey(f.domain, f.content);
    if (!currentByKey.has(k)) currentByKey.set(k, f.id);
  }

  const srcFacts = (await db.prepare(`SELECT * FROM ${SRC}.facts ORDER BY created_at, id`).all()) as Row[];
  const srcSources = new Map<string, Row>();
  for (const s of (await db.prepare(`SELECT * FROM ${SRC}.sources`).all()) as Row[]) srcSources.set(s.id as string, s);
  const importedIds = new Set<string>();
  const laterStates: Row[] = [];
  const touched = new Set<string>();
  let mergeRowId: string | null = null;
  const oldestImported =
    (((await db.prepare(`SELECT MIN(created_at) AS t FROM ${SRC}.facts`).get()) as { t: string | null }).t ??
      importedAt);
  const ensureMergeRow = async (): Promise<string> => {
    if (mergeRowId) return mergeRowId;
    const id = `merge-${createHash("sha256").update(opts.sourcePath).digest("hex").slice(0, 16)}`;
    await db
      .prepare(
        `INSERT INTO main.consolidations
           (id, session_id, facts_in, facts_integrated, facts_rejected, entities_created, entities_linked,
            supersessions, summary, open_threads, created_at, last_event_sequence)
         VALUES (?, NULL, 0, 0, 0, 0, 0, 0, NULL, NULL, ?, 0) ON CONFLICT(id) DO NOTHING`,
      )
      .run(id, oldestImported);
    mergeRowId = id;
    return id;
  };

  const insertSourceRow = async (src: Row, metadata: Row): Promise<number> => {
    const res = await db
      .prepare(
        `INSERT INTO main.sources (id, type, tool_id, timestamp, raw_content, metadata)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        src.id as string,
        src.type as string,
        (src.tool_id as string | null) ?? null,
        src.timestamp as string,
        (src.raw_content as string | null) ?? null,
        JSON.stringify(metadata),
      );
    return res.changes;
  };
  /**
   * Record that source fact `factId` was folded into `into`, on the sources row
   * that cites it: inserted with the marker, or — when the row is here already
   * (another fact cites it) — merged into its metadata. Never overwrites
   * another fold's entry. Same transaction as the remap.
   */
  const recordFold = async (sourceRow: Row, factId: string, into: string): Promise<void> => {
    const existing = (await db.prepare(`SELECT metadata FROM main.sources WHERE id = ?`).get(sourceRow.id as string)) as
      | { metadata: string | null }
      | undefined;
    const base = existing ? metadataOf(existing as Row) : metadataOf(sourceRow);
    const prior = (base.imported_from && typeof base.imported_from === "object" ? base.imported_from : {}) as Row;
    const folds = (prior.absorbed_by && typeof prior.absorbed_by === "object" ? prior.absorbed_by : {}) as Row;
    const metadata = {
      ...base,
      imported_from: { ...provenance(), ...prior, absorbed_by: { ...folds, [factId]: into } },
    };
    if (!existing) {
      if ((await insertSourceRow(sourceRow, metadata)) === 0) throw new Error(`could not record the fold of ${factId}`);
      return;
    }
    const res = await db
      .prepare(`UPDATE main.sources SET metadata = ? WHERE id = ?`)
      .run(JSON.stringify(metadata), sourceRow.id as string);
    if (res.changes === 0) throw new Error(`could not record the fold of ${factId}`);
  };
  const metadataOf = (src: Row | undefined): Row => {
    if (!src?.metadata) return {};
    try {
      const parsed = JSON.parse(src.metadata as string);
      return parsed && typeof parsed === "object" ? (parsed as Row) : {};
    } catch {
      return {};
    }
  };
  const factCols = [
    "id", "content", "domain", "subdomain", "confidence", "importance", "source_type", "source_tool",
    "source_id", "status", "superseded_by", "is_latest", "created_at", "valid_from", "valid_until",
    "system_retired_at", "session_id", "capture_context", "access_count", "source_quality", "speaker_role",
    "speaker", "said_at",
  ];

  await inChunks(srcFacts, async (f) => {
    const id = f.id as string;
    const domain = mapDomain(f.domain as string)!;
    const existing = (await db
      .prepare(`SELECT content, domain, created_at, status, is_latest FROM main.facts WHERE id = ?`)
      .get(id)) as { content: string; domain: string; created_at: string; status: string; is_latest: number } | undefined;
    if (existing) {
      if (existing.content !== f.content || existing.domain !== domain || existing.created_at !== f.created_at) {
        summary.facts.conflicts++;
        return;
      }
      summary.facts.present++;
      importedIds.add(id);
      // Forward-only: a later state in the source moves an active target row
      // on — once every fact is in, because its successor may come later.
      if (existing.status === "active" && f.status !== "active") laterStates.push(f);
      return;
    }
    if (absorbed.has(id)) {
      summary.facts.present++;
      return;
    }
    const src = f.source_id ? srcSources.get(f.source_id as string) : undefined;

    // A twin: integrate's own rule — no second K row.
    if (f.status === "active" && f.is_latest === 1) {
      const incumbent = currentByKey.get(twinKey(domain, f.content as string));
      if (incumbent && incumbent !== id) {
        // Re-checked here: a chunk boundary sits between building the index and this write.
        const still = await db
          .prepare(`SELECT session_id FROM main.facts WHERE id = ? AND status = 'active' AND is_latest = 1`)
          .get(incumbent) as { session_id: string | null } | undefined;
        if (still) {
          const sourceRow: Row = src ?? {
            id: `merge-src-${id}`,
            type: "import",
            tool_id: null,
            timestamp: f.created_at,
            raw_content: null,
          };
          await recordFold(sourceRow, id, incumbent);
          absorbed.set(id, incumbent);
          summary.facts.absorbed++;
          const sfId = sessionFactIdOf((src?.metadata as string | null) ?? null);
          const ownProject = f.session_id ? (projectOf.get(f.session_id as string) ?? null) : null;
          const theirProject = still.session_id ? (projectOf.get(still.session_id) ?? null) : null;
          const verdict = projectRelation(theirProject, ownProject);
          if (verdict === "different" && sfId) {
            await insertRelation(db, {
              consolidationId: await ensureMergeRow(),
              factId: incumbent,
              relatedFactId: null,
              sessionFactId: sfId,
              kind: "corroborated_by",
              contextVerdict: verdict,
              factProject: theirProject,
              candidateProject: ownProject,
              basis: null,
              reason: "said in another store's conversation (merged)",
              createdAt: (f.said_at as string | null) ?? (f.created_at as string),
            });
            summary.relations++;
          }
          touched.add(incumbent);
          return;
        }
      }
    }

    if (src) await insertSourceRow(src, { ...metadataOf(src), imported_from: provenance() });
    const values = factCols.map((c): SqlParam => {
      if (c === "domain") return domain;
      // Set after every fact is in (its successor may come later in this run).
      if (c === "superseded_by") return null;
      return (f[c] ?? null) as SqlParam;
    });
    await db
      .prepare(`INSERT INTO main.facts (${factCols.join(", ")}) VALUES (${factCols.map(() => "?").join(", ")})`)
      .run(...values);
    importedIds.add(id);
    touched.add(id);
    summary.facts.added++;
  });

  // Successor links, once every fact is present (idempotent).
  const links = srcFacts.filter((f) => f.superseded_by != null && importedIds.has(f.id as string));
  await inChunks(links, async (f) => {
    const successor = remap(f.superseded_by as string);
    if (!successor || successor === f.id) return;
    await db
      .prepare(`UPDATE main.facts SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL AND status = 'superseded'`)
      .run(successor, f.id as string);
  });

  await inChunks(laterStates, async (f) => {
    const successor = remap(f.superseded_by as string | null);
    const successorThere = successor
      ? await db.prepare(`SELECT 1 FROM main.facts WHERE id = ?`).get(successor)
      : null;
    if (f.status !== "rejected" && !successorThere) return;
    const res = await db
      .prepare(
        `UPDATE main.facts SET status = ?, superseded_by = ?, is_latest = ?, valid_until = ?,
                system_retired_at = ? WHERE id = ? AND status = 'active'`,
      )
      .run(
        f.status as string,
        f.status === "rejected" ? null : successor,
        f.is_latest as number,
        (f.valid_until as string | null) ?? null,
        (f.system_retired_at as string | null) ?? null,
        f.id as string,
      );
    if (res.changes === 0) return;
    summary.facts.advanced++;
    touched.add(f.id as string);
  });

  // ---- Relations, checks, inferences, entity links -----------------------------
  const srcRelations = (await db.prepare(`SELECT * FROM ${SRC}.fact_relations`).all()) as Row[];
  await inChunks(srcRelations, async (r) => {
    const factId = remap(r.fact_id as string)!;
    const related = remap(r.related_fact_id as string | null);
    if (!(await db.prepare(`SELECT 1 FROM main.facts WHERE id = ?`).get(factId))) return;
    const res = await db
      .prepare(
        `INSERT INTO main.fact_relations
           (id, consolidation_id, fact_id, related_fact_id, session_fact_id, kind, context_verdict,
            fact_project, candidate_project, basis, reason, decided_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        r.id as string,
        r.consolidation_id as string,
        factId,
        related,
        r.session_fact_id as string,
        r.kind as string,
        r.context_verdict as string,
        (r.fact_project as string | null) ?? null,
        (r.candidate_project as string | null) ?? null,
        (r.basis as string | null) ?? null,
        r.reason as string,
        (r.decided_by as string | null) ?? null,
        r.created_at as string,
      );
    summary.relations += res.changes;
    if (res.changes) touched.add(factId);
  });

  const srcChecks = (await db.prepare(`SELECT * FROM ${SRC}.fact_checks ORDER BY created_at, id`).all()) as Row[];
  await inChunks(srcChecks, async (c) => {
    const factId = remap(c.fact_id as string)!;
    if (!(await db.prepare(`SELECT 1 FROM main.facts WHERE id = ?`).get(factId))) return;
    const res = await db
      .prepare(
        `INSERT INTO main.fact_checks (id, fact_id, answer, session_id, created_at, applies_when)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        c.id as string,
        factId,
        c.answer as string,
        (c.session_id as string | null) ?? null,
        c.created_at as string,
        (c.applies_when as string | null) ?? null,
      );
    summary.checks += res.changes;
    if (res.changes) touched.add(factId);
  });

  const srcInferences = (await db.prepare(`SELECT * FROM ${SRC}.inferences`).all()) as Row[];
  await inChunks(srcInferences, async (inf) => {
    await db
      .prepare(
        `INSERT INTO main.inferences (id, hypothesis, status, reason, fact_id, created_at, validated_at, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        inf.id as string,
        inf.hypothesis as string,
        inf.status as string,
        (inf.reason as string | null) ?? null,
        remap(inf.fact_id as string | null),
        inf.created_at as string,
        (inf.validated_at as string | null) ?? null,
        (inf.metadata as string | null) ?? null,
      );
  });
  const srcEvidence = (await db.prepare(`SELECT * FROM ${SRC}.inference_evidence`).all()) as Row[];
  await inChunks(srcEvidence, async (ev) => {
    await db
      .prepare(`INSERT OR IGNORE INTO main.inference_evidence (inference_id, fact_id) VALUES (?, ?)`)
      .run(ev.inference_id as string, remap(ev.fact_id as string)!);
  });

  const srcLinks = (await db.prepare(`SELECT * FROM ${SRC}.fact_entities`).all()) as Row[];
  await inChunks(srcLinks, async (fe) => {
    const factId = remap(fe.fact_id as string)!;
    const entityId = entityMap.get(fe.entity_id as string);
    if (!entityId) return;
    if (!(await db.prepare(`SELECT 1 FROM main.facts WHERE id = ?`).get(factId))) return;
    await db
      .prepare(`INSERT OR IGNORE INTO main.fact_entities (fact_id, entity_id, relationship) VALUES (?, ?, ?)`)
      .run(factId, entityId, fe.relationship as string);
  });

  // ---- Stale pairs across stores ---------------------------------------------
  await settleStalePairs(db, {
    importedIds,
    absorbedInto: new Set(absorbed.values()),
    bitemporal: opts.bitemporal,
    now: importedAt,
    ensureMergeRow,
    summary,
    touched,
    inChunks,
  });

  // ---- Embeddings ----------------------------------------------------------------
  if (opts.embedding) {
    const params: SqlParam[] = [opts.embedding.model];
    let dimClause = "";
    if (opts.embedding.dimensions != null) {
      dimClause = " AND dimensions = ?";
      params.push(opts.embedding.dimensions);
    }
    const vectors = (await db
      .prepare(`SELECT fact_id FROM ${SRC}.fact_embeddings WHERE model = ?${dimClause}`)
      .all(...params)) as Array<{ fact_id: string }>;
    const wanted = vectors.filter((v) => importedIds.has(v.fact_id));
    await inChunks(wanted, async (v) => {
      const res = await db
        .prepare(
          `INSERT OR IGNORE INTO main.fact_embeddings (fact_id, model, dimensions, vector, created_at)
           SELECT fact_id, model, dimensions, vector, created_at FROM ${SRC}.fact_embeddings
            WHERE fact_id = ? AND model = ?`,
        )
        .run(v.fact_id, opts.embedding!.model);
      summary.embeddings.copied += res.changes;
    });
    const missing = (await db
      .prepare(
        `SELECT COUNT(*) AS n FROM main.facts f
          WHERE f.status = 'active'
            AND NOT EXISTS (SELECT 1 FROM main.fact_embeddings e WHERE e.fact_id = f.id AND e.model = ?)`,
      )
      .get(opts.embedding.model)) as { n: number };
    summary.embeddings.toEmbed = [...importedIds].length > 0 ? missing.n : 0;
  }

  // ---- Recompute ------------------------------------------------------------------
  const ids = [...touched];
  const slices: string[][] = [];
  for (let i = 0; i < ids.length; i += 200) slices.push(ids.slice(i, i + 200));
  await inChunks(slices, async (slice) => {
    await recomputeConfidence(db, slice);
  });
  {
    const repeats = await deniedRepeatIds(db);
    const repeatSlices: string[][] = [];
    for (let i = 0; i < repeats.length; i += 200) repeatSlices.push(repeats.slice(i, i + 200));
    await inChunks(repeatSlices, async (slice) => {
      await recomputeConfidence(db, slice);
    });
  }

  summary.lines.unextracted = (
    (await db
      .prepare(
        `SELECT COUNT(*) AS n FROM main.session_events e
          LEFT JOIN main.extract_watermarks w
            ON w.kind = ${convKindSql("e")} AND w.conversation_id = ${convIdSql("e")}
         WHERE e.id IN (SELECT id FROM ${SRC}.session_events)
           AND ${WAITING_SQL("e")}`,
      )
      .get()) as { n: number }
  ).n;

  return summary;
}

function parseList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * `segments[].start_sequence/end_sequence/closed_at_sequence` through this
 * conversation's lines (where a topic closed is the first line of the next).
 */
function translateSegments(raw: string | null, m: ConvMap | undefined): string | null {
  if (!raw) return raw;
  try {
    const segments = JSON.parse(raw);
    if (!Array.isArray(segments)) return raw;
    const out = segments.map((s: Row) => {
      const copy: Row = { ...s };
      if (typeof s.start_sequence === "number") copy.start_sequence = mapAtOrAbove(m, s.start_sequence) ?? s.start_sequence;
      if (typeof s.end_sequence === "number") copy.end_sequence = mapAtOrBelow(m, s.end_sequence) ?? s.end_sequence;
      if (typeof s.closed_at_sequence === "number") {
        copy.closed_at_sequence = mapAtOrAbove(m, s.closed_at_sequence) ?? s.closed_at_sequence;
      }
      return copy;
    });
    return JSON.stringify(out);
  } catch {
    return raw;
  }
}

interface RelationRow {
  consolidationId: string;
  factId: string;
  relatedFactId: string | null;
  sessionFactId: string;
  kind: "supersedes" | "kept_alongside" | "corroborated_by";
  contextVerdict: string;
  factProject: string | null;
  candidateProject: string | null;
  basis: string | null;
  reason: string;
  createdAt: string;
}

/**
 * A merge decision row. Deterministic id, so a re-run does not record the
 * same decision twice.
 */
async function insertRelation(db: Db, r: RelationRow): Promise<number> {
  const id = `merge-${createHash("sha256")
    .update(`${r.kind}|${r.factId}|${r.relatedFactId ?? ""}|${r.sessionFactId}`)
    .digest("hex")
    .slice(0, 24)}`;
  const res = await db
    .prepare(
      `INSERT INTO main.fact_relations
         (id, consolidation_id, fact_id, related_fact_id, session_fact_id, kind, context_verdict,
          fact_project, candidate_project, basis, reason, decided_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    )
    .run(
      id,
      r.consolidationId,
      r.factId,
      r.relatedFactId,
      r.sessionFactId,
      r.kind,
      r.contextVerdict,
      r.factProject,
      r.candidateProject,
      r.basis,
      r.reason,
      MERGE_DECIDED_BY,
      r.createdAt,
    );
  return res.changes;
}

interface FactLite {
  id: string;
  domain: string;
  content: string;
  status: string;
  is_latest: number;
  superseded_by: string | null;
  said_at: string | null;
  created_at: string;
  source_id: string | null;
  session_id: string | null;
}

/**
 * One store's current fact worded like the other store's retired one. Where
 * time decides it (the current side was said before the replacement of its
 * retired twin), the current side is out of date and is superseded by that
 * replacement's current head. Otherwise the pair is time-ambiguous: an open
 * conflict for the owner, up to {@link STALE_PAIR_CAP}; above that, listed
 * and not written.
 */
async function settleStalePairs(
  db: Db,
  ctx: {
    importedIds: Set<string>;
    absorbedInto: Set<string>;
    bitemporal: boolean;
    now: string;
    ensureMergeRow: () => Promise<string>;
    summary: MergeSummary;
    touched: Set<string>;
    inChunks: <T>(items: readonly T[], each: (item: T) => Promise<void>) => Promise<void>;
  },
): Promise<void> {
  const all = (await db
    .prepare(
      `SELECT id, domain, content, status, is_latest, superseded_by, said_at, created_at, source_id, session_id
         FROM main.facts WHERE status IN ('active', 'superseded')`,
    )
    .all()) as FactLite[];
  const byId = new Map(all.map((f) => [f.id, f]));
  const origin = (f: FactLite) => (ctx.importedIds.has(f.id) ? "in" : "here");
  const groups = new Map<string, FactLite[]>();
  for (const f of all) {
    const k = `${f.domain}\u0000${normaliseForDedup(f.content)}`;
    const g = groups.get(k) ?? [];
    g.push(f);
    groups.set(k, g);
  }
  const when = (f: FactLite) => Date.parse(f.said_at ?? f.created_at);
  // Latest confirmation per fact: the owner's word outranks a date.
  const confirmedAt = new Map<string, number>();
  for (const r of (await db
    .prepare(`SELECT fact_id, MAX(created_at) AS t FROM main.fact_checks WHERE answer = 'confirmed' GROUP BY fact_id`)
    .all()) as Array<{ fact_id: string; t: string }>)
    confirmedAt.set(r.fact_id, Date.parse(r.t));
  const headOf = (f: FactLite): FactLite | null => {
    let cur: FactLite | undefined = f;
    for (let i = 0; i < 64 && cur; i++) {
      if (cur.status === "active" && cur.is_latest === 1) return cur;
      cur = cur.superseded_by ? byId.get(cur.superseded_by) : undefined;
    }
    return null;
  };
  const decided: Array<{ current: FactLite; head: FactLite }> = [];
  const ambiguous: Array<{ current: FactLite; head: FactLite; viaAbsorption: boolean }> = [];
  const seen = new Set<string>();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const origins = new Set(g.map(origin));
    if (origins.size < 2 && !g.some((f) => ctx.absorbedInto.has(f.id))) continue;
    for (const c of g) {
      if (c.status !== "active" || c.is_latest !== 1) continue;
      for (const r of g) {
        if (r.status !== "superseded" || r === c) continue;
        const crossStore = origin(r) !== origin(c);
        const viaAbsorption = !crossStore && ctx.absorbedInto.has(r.superseded_by ?? "");
        if (!crossStore && !viaAbsorption) continue;
        const head = headOf(r);
        if (!head || head.id === c.id) continue;
        const key = `${c.id}|${head.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // Time decides only when the current side was said before the head
        // that replaced its twin, and the owner has not confirmed it since.
        const confirmedAfter = (confirmedAt.get(c.id) ?? -Infinity) > when(head);
        if (when(c) < when(head) && !confirmedAfter) decided.push({ current: c, head });
        else ambiguous.push({ current: c, head, viaAbsorption });
      }
    }
  }

  // Deterministic, newest current side first: an older statement whose head is
  // itself settled in this pass then follows straight to the final head.
  decided.sort((x, y) => when(y.current) - when(x.current) || x.current.id.localeCompare(y.current.id));
  const late: Array<{ current: FactLite; head: FactLite; viaAbsorption: boolean }> = [];
  const currentHeadOf = async (id: string): Promise<string | null> => {
    let cur: string | null = id;
    for (let i = 0; i < 64 && cur; i++) {
      const row = (await db.prepare(`SELECT status, is_latest, superseded_by FROM main.facts WHERE id = ?`).get(cur)) as
        | { status: string; is_latest: number; superseded_by: string | null }
        | undefined;
      if (!row) return null;
      if (row.status === "active" && row.is_latest === 1) return cur;
      cur = row.superseded_by;
    }
    return null;
  };
  await ctx.inChunks(decided, async ({ current, head: firstHead }) => {
    let head = firstHead;
    // Only onto a head that is still current: an earlier decision in this pass
    // may have retired it, and superseding onto it would close a cycle.
    const headCurrent = `EXISTS (SELECT 1 FROM main.facts h WHERE h.id = ? AND h.status = 'active' AND h.is_latest = 1)`;
    const res = ctx.bitemporal
      ? await db
          .prepare(
            `UPDATE main.facts SET status = 'superseded', superseded_by = ?, is_latest = 0, valid_until = ?,
                    system_retired_at = ? WHERE id = ? AND status = 'active' AND ${headCurrent}`,
          )
          .run(head.id, ctx.now, ctx.now, current.id, head.id)
      : await db
          .prepare(
            `UPDATE main.facts SET status = 'superseded', superseded_by = ?, is_latest = 0, valid_until = ?
              WHERE id = ? AND status = 'active' AND ${headCurrent}`,
          )
          .run(head.id, ctx.now, current.id, head.id);
    let changes = res.changes;
    if (changes === 0) {
      const still = (await db.prepare(`SELECT 1 FROM main.facts WHERE id = ? AND status = 'active'`).get(current.id)) as unknown;
      if (!still) return;
      // The head was retired earlier in this pass: follow it to the current
      // head and try once more; otherwise the pair is the owner's to settle.
      const nowHead = await currentHeadOf(head.id);
      const retried =
        nowHead && nowHead !== current.id
          ? await db
              .prepare(
                `UPDATE main.facts SET status = 'superseded', superseded_by = ?, is_latest = 0, valid_until = ?
                  ${ctx.bitemporal ? ", system_retired_at = ?" : ""}
                  WHERE id = ? AND status = 'active' AND ${headCurrent}`,
              )
              .run(...((ctx.bitemporal
                ? [nowHead, ctx.now, ctx.now, current.id, nowHead]
                : [nowHead, ctx.now, current.id, nowHead]) as SqlParam[]))
          : { changes: 0 };
      changes = retried.changes;
      if (changes === 0) {
        if (nowHead && nowHead !== current.id) late.push({ current, head: byId.get(nowHead) ?? head, viaAbsorption: false });
        ctx.summary.stale.rerouted++;
        return;
      }
      head = byId.get(nowHead!) ?? { ...head, id: nowHead! };
      ctx.summary.stale.rerouted++;
    }
    await insertRelation(db, {
      consolidationId: await ctx.ensureMergeRow(),
      factId: head.id,
      relatedFactId: current.id,
      sessionFactId: await sessionFactFor(db, current) ?? `merge:${current.id}`,
      kind: "supersedes",
      contextVerdict: "not_comparable",
      factProject: null,
      candidateProject: null,
      basis: "update",
      reason: "the other store had already replaced this statement (merged)",
      createdAt: ctx.now,
    });
    ctx.summary.stale.superseded++;
    ctx.touched.add(current.id);
    ctx.touched.add(head.id);
  });

  ambiguous.push(...late);
  ctx.summary.stale.listed = ambiguous.map((a) => ({ current: a.current.id, head: a.head.id }));
  ctx.summary.stale.fromAbsorption = ambiguous.filter((a) => a.viaAbsorption).length;
  if (ambiguous.length === 0 || ambiguous.length > STALE_PAIR_CAP) return;
  await ctx.inChunks(ambiguous, async ({ current, head }) => {
    // Both sides must still be current, or there is nothing to settle.
    const both = (await db
      .prepare(
        `SELECT COUNT(*) AS n FROM main.facts WHERE id IN (?, ?) AND status = 'active' AND is_latest = 1`,
      )
      .get(current.id, head.id)) as { n: number };
    if (both.n !== 2) return;
    const written = await insertRelation(db, {
      consolidationId: await ctx.ensureMergeRow(),
      factId: current.id,
      relatedFactId: head.id,
      sessionFactId: (await sessionFactFor(db, current)) ?? `merge:${current.id}`,
      kind: "kept_alongside",
      contextVerdict: "not_comparable",
      factProject: null,
      candidateProject: null,
      basis: "uncertain",
      reason: "one store still holds this; the other replaced it later (merged)",
      createdAt: ctx.now,
    });
    if (written === 0) return;
    ctx.summary.stale.flagged++;
    ctx.touched.add(current.id);
    ctx.touched.add(head.id);
  });
}

async function sessionFactFor(db: Db, f: FactLite): Promise<string | null> {
  if (!f.source_id) return null;
  const row = (await db.prepare(`SELECT metadata FROM main.sources WHERE id = ?`).get(f.source_id)) as
    | { metadata: string | null }
    | undefined;
  return sessionFactIdOf(row?.metadata ?? null);
}
