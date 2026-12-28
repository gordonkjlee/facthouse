/**
 * Schema creation and versioning.
 * SQLite: PRAGMA user_version, one ordered list of steps (MIGRATIONS).
 * Postgres: schema_migrations, current version in one shot.
 */

import { clearLegacyCaptureDefault, recomputeAllConfidence } from "../intelligence/credence.js";
import { backfillSaidAt } from "../intelligence/said-at-backfill.js";
import { pragmaRead, pragmaWrite } from "./connection.js";
import type { Db } from "./connection.js";
import { applyPostgresSchema, postgresSchemaVersionSafe } from "./postgres-schema.js";
import { seedExtractWatermarksFromConsolidations } from "./extract-watermarks.js";
import { placeWatermarks } from "./watermarks.js";
import { packageVersion } from "../package-version.js";
import {
  GUARD_SINCE,
  META_MIN_READ,
  META_MIN_WRITE,
  META_TRANSITION,
  ensureGuards,
  otherMayHaveUpgraded,
  raiseStamp,
  readStoreMeta,
  recordUpgrade,
} from "./store-guard.js";
export { SCHEMA_VERSION } from "./schema-version.js";

/** Read the current schema version from the database. */
export async function getSchemaVersion(db: Db): Promise<number> {
  if (db.dialect === "postgres") return postgresSchemaVersionSafe(db);
  return pragmaRead(db, "user_version");
}

/**
 * Which engines a migration stops. Required from the first entry after the
 * guard (37) on, where "writers" is the default and "none" must carry a `why`.
 *
 * - `none`: older engines may still read and write the store after this step.
 * - `writers`: older engines may read the store but must not change it (a
 *   renamed or dropped column, a NOT NULL column without a safe default, a new
 *   table or invariant writers must keep, rows whose meaning changed for
 *   writers). Raises `min_write_schema`.
 * - `readers`: older engines would misreport what the store holds; they must
 *   not open it. Raises `min_read_schema` (and `min_write_schema`).
 */
export type MigrationBreaks = "none" | "writers" | "readers";

export interface Migration {
  /** Schema this step reaches. Contiguous from 1. */
  to: number;
  /** The step. `from` is the schema the whole run started at (0 = new store). */
  apply: (db: Db, from: number) => Promise<void>;
  /**
   * Rebuilds a table with foreign keys off. The pragma cannot change inside a
   * transaction, so it is set before BEGIN and restored after COMMIT (SQLite's
   * documented table-alter procedure); the step still runs in its transaction.
   */
  foreignKeysOff?: boolean;
  breaks?: MigrationBreaks;
  /** Why a `none` step is safe for older writers. */
  why?: string;
}

/**
 * Every SQLite migration, in order. One definition: `SCHEMA_VERSION` must
 * equal the last entry's `to` (a test holds them together; the constant stays
 * a literal in schema-version.ts because the connection layer and the
 * Postgres adapter import it without importing these bodies).
 */
export const MIGRATIONS: readonly Migration[] = [
  { to: 1, apply: (db) => applyV1(db) },
  { to: 2, apply: (db) => applyV2(db), foreignKeysOff: true },
  { to: 3, apply: (db) => applyV3(db) },
  { to: 4, apply: (db) => applyV4(db) },
  { to: 5, apply: (db) => applyV5(db) },
  { to: 6, apply: (db) => applyV6(db) },
  { to: 7, apply: (db) => applyV7(db), foreignKeysOff: true },
  { to: 8, apply: (db) => applyV8(db) },
  { to: 9, apply: (db) => applyV9(db) },
  { to: 10, apply: (db) => applyV10(db) },
  { to: 11, apply: (db) => applyV11(db) },
  { to: 12, apply: (db) => applyV12(db) },
  { to: 13, apply: (db) => applyV13(db) },
  { to: 14, apply: (db) => applyV14(db) },
  { to: 15, apply: (db) => applyV15(db) },
  { to: 16, apply: (db) => applyV16(db) },
  { to: 17, apply: (db) => applyV17(db) },
  { to: 18, apply: (db) => applyV18(db) },
  { to: 19, apply: (db) => applyV19(db) },
  { to: 20, apply: (db) => applyV20(db) },
  { to: 21, apply: (db) => applyV21(db) },
  { to: 22, apply: (db) => applyV22(db) },
  { to: 23, apply: (db) => applyV23(db), foreignKeysOff: true },
  { to: 24, apply: (db) => applyV24(db) },
  { to: 25, apply: (db) => applyV25(db) },
  { to: 26, apply: (db) => applyV26(db) },
  { to: 27, apply: (db) => applyV27(db) },
  { to: 28, apply: (db, from) => applyV28(db, from) },
  { to: 29, apply: (db) => applyV29(db) },
  { to: 30, apply: (db, from) => applyV30(db, from) },
  { to: 31, apply: (db) => applyV31(db) },
  { to: 32, apply: (db) => applyV32(db) },
  { to: 33, apply: (db, from) => applyV33(db, from) },
  { to: 34, apply: (db) => applyV34(db) },
  { to: 35, apply: (db) => applyV35(db) },
  // The guard itself: from here an engine without the guard function cannot
  // change the store, and every later entry says whom it breaks.
  { to: 36, apply: (db) => applyV36(db) },
  // Lines skipped by a person's history window. An older engine would count
  // them as waiting and read them, so it must not write this store.
  { to: 37, apply: (db) => applyV37(db), breaks: "writers" },
];

/**
 * The stamps a store at `version` carries: the guard's own schema, raised by
 * every later `writers` / `readers` step (a missing `breaks` counts as
 * `writers`). Derived from {@link MIGRATIONS}; never written by hand.
 */
export function stampsAt(version: number): { minWrite: number; minRead: number } {
  let minWrite = 0;
  let minRead = 0;
  for (const m of MIGRATIONS) {
    if (m.to > version || m.to < GUARD_SINCE) continue;
    const breaks = m.to === GUARD_SINCE ? "writers" : (m.breaks ?? "writers");
    if (breaks === "writers" || breaks === "readers") minWrite = m.to;
    if (breaks === "readers") minRead = m.to;
  }
  return { minWrite, minRead };
}

export interface ApplySchemaOptions {
  /**
   * Facthouse version recorded in the store's upgrade history. Defaults to
   * this package's version.
   */
  engine?: string | null;
  /**
   * Run at most once, outside any transaction, just before this process's
   * first step on a store another release may have upgraded (see
   * `otherMayHaveUpgraded`): where the opener says an upgrade starts and
   * copies the store. `found` is the schema read inside the step's lock;
   * `appliedSoFar` is what this call had already applied. The step is
   * re-read inside its lock after the hook, so it may then find the work
   * done.
   */
  beforeOwnUpgrade?: (info: { found: number; appliedSoFar: AppliedSteps | null }) => Promise<void>;
  /**
   * Told after each step this call applied has committed (SQLite), with the
   * step itself, so a caller keeps what was applied even when a later step
   * fails. Postgres applies every step in one transaction and reports them
   * only by its return value.
   */
  onApplied?: (step: AppliedSteps) => void;
}

/** Steps this process applied: from the schema its first step found, to the last it reached. */
export interface AppliedSteps {
  from: number;
  to: number;
}

export interface ApplySchemaResult {
  /** What this call applied; null when another process had applied every step. */
  applied: AppliedSteps | null;
}

/**
 * One applySchema call's state. A stretch is a run of consecutive steps this
 * process applies; another process applying a step ends it.
 */
interface SchemaRun {
  /** Schema read before any lock (0 = an empty store). Feeds `step.apply`. */
  start: number;
  /** Where the current stretch began: `start`, then the schema a skipped step found. */
  from: number;
  /** Decided at the stretch's first applied step, inside its lock; null until then. */
  otherUpgraded: boolean | null;
  hook: ApplySchemaOptions["beforeOwnUpgrade"] | null;
  applied: AppliedSteps | null;
}

type StepOutcome =
  | { kind: "applied"; found: number }
  | { kind: "skipped"; found: number }
  | { kind: "hook"; found: number };

/**
 * Apply any pending schema migrations.
 *
 * Each step runs in its own write transaction (BEGIN IMMEDIATE), re-reads the
 * schema inside it and skips a step another process already applied, so two
 * engines opening one old store cannot both migrate it, and a crash leaves the
 * store at the last whole step. From the guard on, each step also raises the
 * store's stamps, extends its upgrade history and re-asserts the guard
 * triggers (a rebuilt table loses them) in the same transaction.
 *
 * At the first step of each run of consecutive steps this process applies,
 * it decides inside that step's lock whether another release may have
 * upgraded the store before (see `otherMayHaveUpgraded`): that decides the
 * notice for older engines and whether `beforeOwnUpgrade` runs first.
 *
 * A store newer than this engine is left alone. Backups and whether the store
 * may be written at all are the caller's (see store-open.ts).
 */
export async function applySchema(db: Db, opts: ApplySchemaOptions = {}): Promise<ApplySchemaResult> {
  const engine = opts.engine === undefined ? packageVersion() : opts.engine;
  if (db.dialect === "postgres") return applyPostgresSchema(db, engine, opts.beforeOwnUpgrade);
  const start = await getSchemaVersion(db);
  const run: SchemaRun = { start, from: start, otherUpgraded: null, hook: opts.beforeOwnUpgrade ?? null, applied: null };
  for (const step of MIGRATIONS) {
    if (step.to <= start) continue;
    // A step hands back for the hook at most once: a second hand-back would
    // otherwise loop for ever, so it fails the upgrade instead.
    let handedBack = false;
    for (;;) {
      const outcome = await runStep(db, step, run, engine);
      if (outcome.kind === "hook") {
        if (handedBack || !run.hook) throw new Error(`step ${step.to} asked for the upgrade hook twice`);
        handedBack = true;
        // Outside any transaction (a copy cannot be made inside one), then
        // the same step again: its lock re-reads where the store is.
        const hook = run.hook;
        await hook({ found: outcome.found, appliedSoFar: run.applied });
        run.hook = null;
        continue;
      }
      if (outcome.kind === "skipped") {
        // Another process applied it: this process's next applied step starts a new stretch.
        run.from = outcome.found;
        run.otherUpgraded = null;
      } else {
        run.applied = { from: run.applied?.from ?? outcome.found, to: step.to };
        opts.onApplied?.({ from: outcome.found, to: step.to });
      }
      break;
    }
  }
  return { applied: run.applied };
}

/**
 * Run one step in its own write transaction: skipped when another process
 * already applied it, or handed back unapplied (nothing written) when the
 * hook must run first.
 */
async function runStep(
  db: Db,
  step: Migration,
  run: SchemaRun,
  engine: string | null,
): Promise<StepOutcome> {
  if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = OFF");
  try {
    return await db.transaction(async (): Promise<StepOutcome> => {
      // Another process may have applied this step while we waited for the lock.
      const found = await getSchemaVersion(db);
      if (found >= step.to) return { kind: "skipped", found };
      if (run.otherUpgraded === null) {
        // The first step of this stretch: decide, from the history as it
        // stands before this stretch adds to it, whether another release
        // may have upgraded the store.
        run.from = found;
        const otherUpgraded = otherMayHaveUpgraded(await readStoreMeta(db), engine, run);
        if (otherUpgraded && run.hook) return { kind: "hook", found };
        run.otherUpgraded = otherUpgraded;
      }
      await step.apply(db, run.start);
      // A rebuild with foreign keys off must leave none broken (SQLite's
      // table-alter procedure). The historic steps never checked, and a new
      // check there could refuse stores that upgrade today, so from 37 on.
      if (step.foreignKeysOff && step.to > GUARD_SINCE) {
        const broken = (await db.prepare(`PRAGMA foreign_key_check`).all()) as unknown[];
        if (broken.length > 0) {
          const refs = broken.length === 1 ? "1 broken foreign key reference" : `${broken.length} broken foreign key references`;
          throw new Error(`step ${step.to} left ${refs}`);
        }
      }
      await pragmaWrite(db, `user_version = ${step.to}`);
      if (step.to >= GUARD_SINCE) {
        await afterGuardedStep(db, step.to, { from: run.from, otherUpgraded: run.otherUpgraded ?? false }, engine);
      }
      return { kind: "applied", found };
    });
  } finally {
    if (step.foreignKeysOff) await pragmaWrite(db, "foreign_keys = ON");
  }
}

/**
 * Stamps, history and guards for a step at or after the guard. Shared with
 * the Postgres path so both dialects stamp from the same list.
 *
 * `run.from` is where this process's own consecutive steps began, which is
 * where its history record starts; `run.otherUpgraded` (decided inside the lock
 * at that stretch's first step, see `otherMayHaveUpgraded`) is whether there is
 * an older release to tell.
 */
export async function afterGuardedStep(
  db: Db,
  to: number,
  run: { from: number; otherUpgraded: boolean },
  engine: string | null,
): Promise<void> {
  const before = await readStoreMeta(db);
  const stamps = stampsAt(to);
  await raiseStamp(db, META_MIN_WRITE, stamps.minWrite);
  await raiseStamp(db, META_MIN_READ, stamps.minRead);
  await recordUpgrade(db, engine, run.from, to);
  if (run.otherUpgraded && stamps.minWrite > before.minWrite) {
    // Another release may have upgraded this store, and this step stopped
    // older engines writing it. The briefing says so for a while (see
    // transitionNotice); a store only this release made has nobody to tell.
    await db
      .prepare(`INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, '')`)
      .run(META_TRANSITION);
    await db
      .prepare(`UPDATE store_meta SET value = ? WHERE key = ?`)
      .run(
        JSON.stringify({ engine, at: new Date().toISOString(), min_write: stamps.minWrite }),
        META_TRANSITION,
      );
  }
  await ensureGuards(db);
}

// ---------------------------------------------------------------------------
// Schema version 1 — sessions + session_events (DIKW Data layer)
// ---------------------------------------------------------------------------

async function applyV1(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      source_tool TEXT,
      project TEXT,
      started_at TEXT NOT NULL,
      last_activity_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      sequence INTEGER NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('message', 'tool_call', 'tool_result', 'artifact')),
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
      content_type TEXT NOT NULL DEFAULT 'text' CHECK (content_type IN ('text', 'json', 'image', 'audio', 'binary')),
      content TEXT,
      content_ref TEXT,
      metadata TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(session_id, sequence)
    );

    CREATE INDEX IF NOT EXISTS idx_session_events_session
      ON session_events(session_id, sequence);
  `);

  await pragmaWrite(db, "user_version = 1");
}

// ---------------------------------------------------------------------------
// Schema version 2 — drop FK, split session_id into two nullable columns
// ---------------------------------------------------------------------------

async function applyV2(db: Db): Promise<void> {
  // Foreign keys are off for this step: MIGRATIONS marks it, and the runner
  // sets the pragma outside the step's transaction.
  await db.exec(`
    CREATE TABLE session_events_new (
      id TEXT PRIMARY KEY,
      mcp_session_id TEXT,
      client_session_id TEXT,
      sequence INTEGER NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('message', 'tool_call', 'tool_result', 'artifact')),
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
      content_type TEXT NOT NULL DEFAULT 'text' CHECK (content_type IN ('text', 'json', 'image', 'audio', 'binary')),
      content TEXT,
      content_ref TEXT,
      metadata TEXT,
      created_at TEXT NOT NULL
    );

    INSERT INTO session_events_new
      (id, mcp_session_id, client_session_id, sequence, event_type, role,
       content_type, content, content_ref, metadata, created_at)
    SELECT id, session_id, NULL, sequence, event_type, role,
           content_type, content, content_ref, metadata, created_at
    FROM session_events;

    DROP TABLE session_events;
    ALTER TABLE session_events_new RENAME TO session_events;

    CREATE INDEX idx_session_events_mcp ON session_events(mcp_session_id, sequence);
    CREATE INDEX idx_session_events_client ON session_events(client_session_id);
  `);

  await pragmaWrite(db, "user_version = 2");
}

// ---------------------------------------------------------------------------
// Schema version 3 — session_facts + provenance + domains + consolidation lock
// No FOREIGN KEY constraints on v3/v4 tables. FKs were removed in v2 for
// flexibility with hook-sourced events. Application layer enforces referential
// integrity via findOrCreateEntity, claimForConsolidation, etc.
// ---------------------------------------------------------------------------

async function applyV3(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS session_facts (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      source_origin TEXT NOT NULL DEFAULT 'explicit'
        CHECK (source_origin IN ('explicit', 'inferred')),
      source_event_id TEXT,
      domain_hint TEXT,
      confidence REAL,
      importance REAL,
      source_tool TEXT,
      capture_context TEXT,
      consolidation_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_facts_session
      ON session_facts(session_id);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_facts_hash
      ON session_facts(session_id, content_hash);

    CREATE INDEX IF NOT EXISTS idx_session_facts_unclaimed
      ON session_facts(created_at) WHERE consolidation_id IS NULL;

    CREATE TABLE IF NOT EXISTS session_fact_sources (
      session_fact_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      relevance REAL NOT NULL DEFAULT 1.0,
      extraction_type TEXT NOT NULL DEFAULT 'contextual'
        CHECK (extraction_type IN ('primary', 'corroborating', 'contextual')),
      PRIMARY KEY (session_fact_id, event_id)
    );

    CREATE TABLE IF NOT EXISTS domains (
      name TEXT PRIMARY KEY,
      subdomains TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS consolidation_lock (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      holder TEXT NOT NULL,
      started_at TEXT NOT NULL
    );
  `);

  await pragmaWrite(db, "user_version = 3");
}

// ---------------------------------------------------------------------------
// Schema version 4 — Knowledge layer: facts + FTS5 + entities + graph + sources + consolidations
// ---------------------------------------------------------------------------

async function applyV4(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS facts (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      domain TEXT NOT NULL,
      subdomain TEXT,
      confidence REAL NOT NULL DEFAULT 0.7,
      importance REAL NOT NULL DEFAULT 0.5,
      source_type TEXT NOT NULL,
      source_tool TEXT,
      source_id TEXT,
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'superseded', 'rejected')),
      superseded_by TEXT,
      is_latest INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      valid_from TEXT,
      valid_until TEXT,
      system_retired_at TEXT,
      session_id TEXT,
      capture_context TEXT,
      access_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
      content, domain, subdomain,
      content=facts, content_rowid=rowid
    );

    -- FTS5 external content sync triggers.
    -- Only INSERT and DELETE are needed: facts are immutable so the
    -- FTS5-indexed columns (content, domain, subdomain) are never UPDATEd.
    -- supersedeFact only updates status/is_latest/valid_until (and, in
    -- bi-temporal mode, system_retired_at), which are not in the FTS5 index.
    -- DELETE trigger is a safety net — facts are never deleted in normal
    -- operation, but if one were, FTS5 must stay in sync.
    CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON facts BEGIN
      INSERT INTO facts_fts(rowid, content, domain, subdomain)
      VALUES (new.rowid, new.content, new.domain, new.subdomain);
    END;

    CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON facts BEGIN
      INSERT INTO facts_fts(facts_fts, rowid, content, domain, subdomain)
      VALUES ('delete', old.rowid, old.content, old.domain, old.subdomain);
    END;

    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      canonical_name TEXT NOT NULL,
      metadata TEXT,
      created_at TEXT NOT NULL,
      access_count INTEGER NOT NULL DEFAULT 0,
      last_accessed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS fact_entities (
      fact_id TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      relationship TEXT NOT NULL,
      PRIMARY KEY (fact_id, entity_id, relationship)
    );

    CREATE TABLE IF NOT EXISTS entity_edges (
      from_entity TEXT NOT NULL,
      to_entity TEXT NOT NULL,
      relationship TEXT NOT NULL,
      strength REAL NOT NULL,
      metadata TEXT,
      created_at TEXT NOT NULL,
      last_accessed_at TEXT,
      PRIMARY KEY (from_entity, to_entity, relationship)
    );

    -- Source provenance records.
    CREATE TABLE IF NOT EXISTS sources (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      tool_id TEXT,
      timestamp TEXT NOT NULL,
      raw_content TEXT,
      metadata TEXT
    );

    CREATE TABLE IF NOT EXISTS consolidations (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      facts_in INTEGER NOT NULL,
      facts_graduated INTEGER NOT NULL,
      facts_rejected INTEGER NOT NULL,
      entities_created INTEGER NOT NULL DEFAULT 0,
      entities_linked INTEGER NOT NULL DEFAULT 0,
      supersessions INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      open_threads TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_facts_domain ON facts(domain, subdomain);
    CREATE INDEX IF NOT EXISTS idx_facts_status ON facts(status, is_latest);
    CREATE INDEX IF NOT EXISTS idx_facts_session ON facts(session_id);
    CREATE INDEX IF NOT EXISTS idx_fact_entities_entity ON fact_entities(entity_id);
    CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_entities_canonical_type ON entities(canonical_name, type);
    CREATE INDEX IF NOT EXISTS idx_entity_edges_from ON entity_edges(from_entity);
    CREATE INDEX IF NOT EXISTS idx_entity_edges_to ON entity_edges(to_entity);
  `);

  await pragmaWrite(db, "user_version = 4");
}

// ---------------------------------------------------------------------------
// Schema version 5 — consolidations.last_event_sequence watermark
// Every consolidation records the highest session_events.sequence observed at
// run start, so threshold checks and extraction catch-up can read a durable
// watermark instead of joining through session_fact_sources (which stalls
// when a run emits zero facts).
// ---------------------------------------------------------------------------

async function applyV5(db: Db): Promise<void> {
  await db.exec(`
    ALTER TABLE consolidations ADD COLUMN last_event_sequence INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX IF NOT EXISTS idx_consolidations_created ON consolidations(created_at);
  `);

  await pragmaWrite(db, "user_version = 5");
}

// ---------------------------------------------------------------------------
// Schema version 6 — intelligence provenance + rich staging
// Facts gain a source_quality column so heuristic-era facts can be identified
// and (later) reprocessed when a better provider is available. session_facts
// gain columns for rich extraction output — signals and pre-computed entities
// that the consolidation pipeline carries through to the K-layer without
// re-invoking the LLM. All nullable so the heuristic provider stays conformant.
// ---------------------------------------------------------------------------

async function applyV6(db: Db): Promise<void> {
  await db.exec(`
    ALTER TABLE facts ADD COLUMN source_quality TEXT NOT NULL DEFAULT 'heuristic'
      CHECK (source_quality IN ('heuristic', 'cli', 'sampling', 'explicit'));

    ALTER TABLE session_facts ADD COLUMN subdomain_hint TEXT;
    ALTER TABLE session_facts ADD COLUMN confidence_signal REAL;
    ALTER TABLE session_facts ADD COLUMN importance_signal REAL;
    ALTER TABLE session_facts ADD COLUMN valid_from_hint TEXT;
    ALTER TABLE session_facts ADD COLUMN valid_until_hint TEXT;
    ALTER TABLE session_facts ADD COLUMN entities_json TEXT;
    ALTER TABLE session_facts ADD COLUMN source_quality TEXT NOT NULL DEFAULT 'heuristic'
      CHECK (source_quality IN ('heuristic', 'cli', 'sampling', 'explicit'));
  `);

  await pragmaWrite(db, "user_version = 6");
}

// ---------------------------------------------------------------------------
// Schema version 7 — drop NOT NULL on consolidations.session_id
// Earlier releases created the column as NOT NULL, but the application
// legitimately writes NULL when a consolidation spans multiple sessions or
// when an empty run has no session context. SQLite has no ALTER COLUMN, so
// this is the standard table-rebuild dance.
// ---------------------------------------------------------------------------

async function applyV7(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE consolidations_new (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      facts_in INTEGER NOT NULL,
      facts_graduated INTEGER NOT NULL,
      facts_rejected INTEGER NOT NULL,
      entities_created INTEGER NOT NULL DEFAULT 0,
      entities_linked INTEGER NOT NULL DEFAULT 0,
      supersessions INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      open_threads TEXT,
      created_at TEXT NOT NULL,
      last_event_sequence INTEGER NOT NULL DEFAULT 0
    );

    INSERT INTO consolidations_new
      (id, session_id, facts_in, facts_graduated, facts_rejected,
       entities_created, entities_linked, supersessions,
       summary, open_threads, created_at, last_event_sequence)
    SELECT id, session_id, facts_in, facts_graduated, facts_rejected,
           entities_created, entities_linked, supersessions,
           summary, open_threads, created_at, last_event_sequence
    FROM consolidations;

    DROP TABLE consolidations;
    ALTER TABLE consolidations_new RENAME TO consolidations;

    CREATE INDEX IF NOT EXISTS idx_consolidations_created ON consolidations(created_at);
  `);
  await pragmaWrite(db, "user_version = 7");
}

// ---------------------------------------------------------------------------
// Schema version 8 — FTS index over session_facts (unconsolidated knowledge)
// ---------------------------------------------------------------------------

/**
 * Makes captured-but-not-yet-consolidated facts searchable.
 *
 * capture_fact writes to session_facts; only integrated facts reach the `facts`
 * table and its FTS index. Until consolidation ran — by default after 10 events
 * or at session end — a fact the assistant had just been told was unfindable by
 * search_knowledge. "I just told you that" failing is a bad look for a memory
 * engine, and it was silent.
 *
 * Only `content` is indexed. A session fact's domain_hint is a suggestion, not a
 * routing decision, and its entities are unresolved — keyword is the only signal
 * that means anything before consolidation.
 */
async function applyV8(db: Db): Promise<void> {
  await db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS session_facts_fts USING fts5(
      content,
      content=session_facts, content_rowid=rowid
    );

    -- Sync triggers. INSERT and DELETE only, deliberately:
    -- session_facts.content is never UPDATEd — the sole update in the codebase
    -- sets consolidation_id (claimForConsolidation, and its release on rollback),
    -- which is not indexed here. An UPDATE trigger would fire on every claim and
    -- rewrite the index for a column change FTS5 cannot see.
    -- The DELETE trigger is a safety net: nothing deletes session_facts today,
    -- but retention will, and an external-content index that silently drifts is
    -- worse than one that costs a trigger.
    CREATE TRIGGER IF NOT EXISTS session_facts_ai AFTER INSERT ON session_facts BEGIN
      INSERT INTO session_facts_fts(rowid, content) VALUES (new.rowid, new.content);
    END;

    CREATE TRIGGER IF NOT EXISTS session_facts_ad AFTER DELETE ON session_facts BEGIN
      INSERT INTO session_facts_fts(session_facts_fts, rowid, content)
      VALUES ('delete', old.rowid, old.content);
    END;
  `);

  // Backfill. Triggers only catch rows inserted from now on, so without this
  // every fact captured before this migration stays invisible to search — the
  // exact bug this migration exists to fix, preserved for existing users.
  await db.exec(`
    INSERT INTO session_facts_fts(rowid, content)
    SELECT rowid, content FROM session_facts;
  `);

  await pragmaWrite(db, "user_version = 8");
}

// ---------------------------------------------------------------------------
// Schema version 9 — a designated self entity
//
// Every fact→entity link is currently a mention. There is no way to distinguish
// "this fact is about Robin" from "this fact happens to name Robin", so
// `subject = X` cannot be asked at all — which is why "tell me about my car"
// has no mechanism and identity retrieval has to guess at a domain label
// instead.
//
// Marking subjects needs no schema change: `fact_entities.relationship` is
// freeform text and can carry a reserved value. What does need one is the
// harder half — knowing which entity is the user. "Alex likes coffee" is a fact
// about the user or about a friend depending on who Alex is, and nothing in the
// store has ever recorded that. It is chicken-and-egg, because the user's name
// is learned *from* facts about them.
//
// A nameless singleton breaks it. Identity is a slot, not a value: the row
// exists from `init`, and the name attaches later as an ordinary fact like any
// other. Nothing has to be known about the user for the anchor to be usable.
//
// A column rather than a metadata key or a reserved `type`, because this is an
// invariant the schema can enforce and the other two cannot. A partial unique
// index makes "at most one self" a constraint rather than a convention, and
// `type` is deliberately freeform vocabulary — spending it on a structural flag
// would put a shipped word back into an engine that ships none.
// ---------------------------------------------------------------------------
async function applyV9(db: Db): Promise<void> {
  // SQLite cannot add a column conditionally, and this migration must be safe
  // to run against a store already carrying entities. DEFAULT 0 backfills every
  // existing row as "not the user", which is correct: none of them was.
  await db.exec(`
    ALTER TABLE entities ADD COLUMN is_self INTEGER NOT NULL DEFAULT 0;
  `);

  await db.exec(`
    -- Partial, so it constrains only the single row that claims to be the user
    -- and leaves every other entity unaffected. A second self becomes an error
    -- at the database rather than a duplicate nobody notices.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_entities_self
      ON entities(is_self) WHERE is_self = 1;
  `);

  await pragmaWrite(db, "user_version = 9");
}

// ---------------------------------------------------------------------------
// Schema version 10 — fact embeddings, for semantic retrieval
//
// Search matches words, not meanings: `shellfish` finds the allergy fact,
// `food` does not. FTS5 cannot close that gap — it is lexical by construction.
//
// A separate table rather than columns on `facts`, for two reasons. Facts are
// immutable, and an embedding is not part of the fact — it is a derived view of
// it under one particular model. And re-embedding (a model change, or a
// backfill after a failed run) becomes a delete and insert here, instead of a
// rewrite of a row the whole design says is never rewritten.
//
// No sqlite-vec, no ANN index. The extension is loadable — `node:sqlite`
// supports `allowExtension` — but it is a per-platform native binary, and this
// project deliberately removed its last native dependency when it moved off
// better-sqlite3. At the scale this store operates at, an index also buys
// nothing: a brute-force scan is exact, and the binding constraint is bytes
// read per query rather than arithmetic. 4,000 facts at 512 dimensions is under
// 8 MB — page-cache resident. The scan stops being viable when the working set
// stops fitting there, which is why `dimensions` is configurable: halving it
// doubles the facts that fit in the same budget.
// ---------------------------------------------------------------------------
async function applyV10(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS fact_embeddings (
      fact_id TEXT PRIMARY KEY,
      -- The model and dimension that produced this vector. NOT metadata:
      -- vectors from different models occupy different spaces and comparing
      -- them yields confident nonsense with no error anywhere. Every read
      -- filters on both, so a model change is a detectable state with a
      -- re-embed path rather than silent corruption.
      model TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      -- Float32Array, little-endian. 4 bytes per dimension.
      vector BLOB NOT NULL,
      created_at TEXT NOT NULL
    );

    -- The scan filters on (model, dimensions) before touching any vector, so
    -- a store mid-migration between models reads only the rows it can use.
    CREATE INDEX IF NOT EXISTS idx_fact_embeddings_model
      ON fact_embeddings(model, dimensions);
  `);

  await pragmaWrite(db, "user_version = 10");
}

// ---------------------------------------------------------------------------
// Schema version 11 — per-file watermarks for client-agnostic capture
//
// Pull tails named transcript files into session_events. A crash mid-file
// must not re-insert lines already written, and a file that was truncated
// or replaced must not be tailed from a now-invalid offset. Consolidation
// already has a watermark (`consolidations.last_event_sequence`); that is
// "how far extraction has read", not "how far a source file has been
// consumed". Stuffing file offsets into consolidations would couple two
// clocks that move independently.
//
// One row per absolute path. `fingerprint` is prefix-hash + suffix-hash +
// size, so a rewrite (compaction) that keeps the same header is still
// detected rather than tailed from a now-invalid offset.
// ---------------------------------------------------------------------------
async function applyV11(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS source_watermarks (
      path TEXT PRIMARY KEY,
      byte_offset INTEGER NOT NULL,
      line_number INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  await pragmaWrite(db, "user_version = 11");
}

// ---------------------------------------------------------------------------
// Schema version 12 — conversation situation for D→I
//
// Per-session extract context lives on consolidations next to the rolling
// summary (same "latest row for this session_id" read). `now` is the activity
// gist; `now_referents` is the last-known deictic board; `segments` are closed
// nows (gist + referents + sequence range). Nullable so existing INSERT
// column lists keep working.
// ---------------------------------------------------------------------------
async function applyV12(db: Db): Promise<void> {
  await db.exec(`
    ALTER TABLE consolidations ADD COLUMN now TEXT;
    ALTER TABLE consolidations ADD COLUMN now_start_sequence INTEGER;
    ALTER TABLE consolidations ADD COLUMN now_referents TEXT;
    ALTER TABLE consolidations ADD COLUMN segments TEXT;
    CREATE INDEX IF NOT EXISTS idx_consolidations_session ON consolidations(session_id);
  `);

  await pragmaWrite(db, "user_version = 12");
}

// ---------------------------------------------------------------------------
// Schema version 13 — FTS index over session_events (D when K is thin)
//
// search_knowledge only looks at integrated facts and pending session_facts.
// A copied line that extraction has not yet turned into a fact is invisible,
// which is the first-fact miss: the words are in the store and search says
// nothing. Keyword-on-D is the honest fill — not embeddings, not a second
// retrieval product. hybridSearch only reads this index when `results` has
// no firm match, and returns a short window as `episodes`, kept off `results`.
//
// Only `content` is indexed. Events are append-only: nothing UPDATEs content
// (prune DELETEs). INSERT and DELETE triggers; no UPDATE trigger.
// ---------------------------------------------------------------------------
async function applyV13(db: Db): Promise<void> {
  await db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS session_events_fts USING fts5(
      content,
      content=session_events, content_rowid=rowid
    );

    CREATE TRIGGER IF NOT EXISTS session_events_ai AFTER INSERT ON session_events
    WHEN new.content IS NOT NULL BEGIN
      INSERT INTO session_events_fts(rowid, content) VALUES (new.rowid, new.content);
    END;

    CREATE TRIGGER IF NOT EXISTS session_events_ad AFTER DELETE ON session_events
    WHEN old.content IS NOT NULL BEGIN
      INSERT INTO session_events_fts(session_events_fts, rowid, content)
      VALUES ('delete', old.rowid, old.content);
    END;
  `);

  await db.exec(`
    INSERT INTO session_events_fts(rowid, content)
    SELECT rowid, content FROM session_events WHERE content IS NOT NULL;
  `);

  await pragmaWrite(db, "user_version = 13");
}

// ---------------------------------------------------------------------------
// Schema version 14 — when a session event was said, vs when it was copied
//
// `created_at` is when Facthouse wrote the row. Claude Code JSONL lines
// already carry a top-level ISO `timestamp` for when the turn was recorded;
// copy used to drop it, so a backfill looked like it all happened at copy time.
// `occurred_at` is when the turn was said: JSONL `timestamp` on pull, or the
// hook/MCP call instant on live capture. A pulled line without a usable
// timestamp stays null rather than copying copy time.
//
// Sequence remains conversation order; this column does not reorder
// extract. Since schema 32 a fact carries its own `said_at`, taken from
// these lines when it is extracted.
// ---------------------------------------------------------------------------
async function applyV14(db: Db): Promise<void> {
  await db.exec(`
    ALTER TABLE session_events ADD COLUMN occurred_at TEXT;
  `);

  await pragmaWrite(db, "user_version = 14");
}

// ---------------------------------------------------------------------------
// Schema version 15 — gated inferences (hypotheses, not speech)
//
// A hypothesis is not a fact. I→K still only integrates what was said (or
// capture_fact). These rows are the gate: pending until validate_inference
// confirms or rejects. Confirming inserts a facts row with
// source_type = 'inference' and provenance pointing here. Default-off: the
// table exists so a store can opt in without a second migration.
// ---------------------------------------------------------------------------
async function applyV15(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS inferences (
      id TEXT PRIMARY KEY,
      hypothesis TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'rejected')),
      reason TEXT,
      fact_id TEXT,
      created_at TEXT NOT NULL,
      validated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_inferences_status
      ON inferences(status, created_at);

    CREATE TABLE IF NOT EXISTS inference_evidence (
      inference_id TEXT NOT NULL,
      fact_id TEXT NOT NULL,
      PRIMARY KEY (inference_id, fact_id)
    );
  `);

  await pragmaWrite(db, "user_version = 15");
}

// ---------------------------------------------------------------------------
// Schema version 16 — speaker on I and K
//
// Who uttered the line is source monitoring, not capture path. `source_origin`
// is explicit vs inferred; `source_type` is conversation vs inference. Neither
// is the event's role. Null when we cannot tell (no primary event).
// ---------------------------------------------------------------------------
async function applyV16(db: Db): Promise<void> {
  await db.exec(`
    ALTER TABLE session_facts ADD COLUMN speaker_role TEXT
      CHECK (speaker_role IS NULL OR speaker_role IN ('user', 'assistant', 'system', 'tool'));
    ALTER TABLE facts ADD COLUMN speaker_role TEXT
      CHECK (speaker_role IS NULL OR speaker_role IN ('user', 'assistant', 'system', 'tool'));
  `);
  await pragmaWrite(db, "user_version = 16");
}

// ---------------------------------------------------------------------------
// Schema version 17 — named speaker on D, I, and K
//
// Role is the channel (user/assistant/system/tool). A Teams line is still
// role=user; the person's name lives beside it. Null when the transcript has
// no name. Do not spend a role value on "person".
// ---------------------------------------------------------------------------
async function applyV17(db: Db): Promise<void> {
  await db.exec(`
    ALTER TABLE session_events ADD COLUMN speaker TEXT;
    ALTER TABLE session_facts ADD COLUMN speaker TEXT;
    ALTER TABLE facts ADD COLUMN speaker TEXT;
  `);
  await pragmaWrite(db, "user_version = 17");
}

// ---------------------------------------------------------------------------
// Schema version 18 — backing kinds on session_fact_sources
//
// `corroborating` stays "mentioned again" (same speaker repeating the
// sentence). Assent, tool observation, and restatement by a different
// speaker are extra evidence, not a second fact and not a confidence bump.
// SQLite cannot ALTER a CHECK, so the table is rebuilt.
// ---------------------------------------------------------------------------
async function applyV18(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE session_fact_sources_v18 (
      session_fact_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      relevance REAL NOT NULL DEFAULT 1.0,
      extraction_type TEXT NOT NULL DEFAULT 'contextual'
        CHECK (extraction_type IN (
          'primary', 'corroborating', 'contextual',
          'assent', 'observation', 'restatement'
        )),
      PRIMARY KEY (session_fact_id, event_id)
    );
    INSERT INTO session_fact_sources_v18
      (session_fact_id, event_id, relevance, extraction_type)
      SELECT session_fact_id, event_id, relevance, extraction_type
      FROM session_fact_sources;
    DROP TABLE session_fact_sources;
    ALTER TABLE session_fact_sources_v18 RENAME TO session_fact_sources;
  `);
  await pragmaWrite(db, "user_version = 18");
}

// ---------------------------------------------------------------------------
// Schema version 19 — per-conversation extract watermarks
//
// Consolidation already has last_event_sequence on the run row; that is an
// audit of a global through, not how far each conversation has been read.
// Frequent incremental pull interleaves sequences, so a MAX over run rows would skip a
// neighbour. Same split as source_watermarks (how far a file has been
// consumed) vs extract (how far D→I has read).
// ---------------------------------------------------------------------------
async function applyV19(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS extract_watermarks (
      kind TEXT NOT NULL CHECK (kind IN ('client', 'mcp', 'unkeyed')),
      conversation_id TEXT NOT NULL,
      last_event_sequence INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (kind, conversation_id)
    );
  `);
  await seedExtractWatermarksFromConsolidations(db);
  await pragmaWrite(db, "user_version = 19");
}

// ---------------------------------------------------------------------------
// Schema version 20 — intelligence spend meter
//
// One row per billed intelligence run. Not a column on consolidations: capture
// may later bill without a run row, and stats must not have two definitions.
// ---------------------------------------------------------------------------
async function applyV20(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS intelligence_runs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('consolidate', 'capture')),
      consolidation_id TEXT,
      created_at TEXT NOT NULL,
      usage TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_intelligence_runs_created
      ON intelligence_runs(created_at);
  `);
  await pragmaWrite(db, "user_version = 20");
}

// ---------------------------------------------------------------------------
// Schema version 21 — optional metadata on inferences (entity pair for same_as)
// ---------------------------------------------------------------------------
async function applyV21(db: Db): Promise<void> {
  const cols = (await db.prepare(`PRAGMA table_info(inferences)`).all()) as Array<{
    name: string;
  }>;
  if (!cols.some((c) => c.name === "metadata")) {
    await db.exec(`ALTER TABLE inferences ADD COLUMN metadata TEXT;`);
  }
  await pragmaWrite(db, "user_version = 21");
}

// ---------------------------------------------------------------------------
// Schema version 22 — who invoked a billed intelligence run
//
// Nullable on migrate so we do not invent a trigger for rows written before
// this existed. New writes always set trigger.
// ---------------------------------------------------------------------------
async function applyV22(db: Db): Promise<void> {
  const cols = (await db.prepare(`PRAGMA table_info(intelligence_runs)`).all()) as Array<{
    name: string;
  }>;
  const names = new Set(cols.map((c) => c.name));
  if (!names.has("trigger")) {
    await db.exec(`ALTER TABLE intelligence_runs ADD COLUMN trigger TEXT;`);
  }
  if (!names.has("source_tool")) {
    await db.exec(`ALTER TABLE intelligence_runs ADD COLUMN source_tool TEXT;`);
  }
  if (!names.has("project")) {
    await db.exec(`ALTER TABLE intelligence_runs ADD COLUMN project TEXT;`);
  }
  await pragmaWrite(db, "user_version = 22");
}

// ---------------------------------------------------------------------------
// Schema version 23 — HTTP intelligence on source_quality
//
// SQLite cannot ALTER a CHECK. Rebuild facts and session_facts, then recreate
// their FTS indexes from the new rowids.
// ---------------------------------------------------------------------------
async function applyV23(db: Db): Promise<void> {
  const quality =
    "CHECK (source_quality IN ('heuristic', 'cli', 'sampling', 'explicit', 'http'))";
  const tables = (await db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all()) as Array<{ name: string }>;
  const names = new Set(tables.map((t) => t.name));
  if (names.has("facts")) {
    await db.exec(`
    DROP TRIGGER IF EXISTS facts_ai;
    DROP TRIGGER IF EXISTS facts_ad;
    DROP TABLE IF EXISTS facts_fts;

    CREATE TABLE facts_v23 (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      domain TEXT NOT NULL,
      subdomain TEXT,
      confidence REAL NOT NULL DEFAULT 0.7,
      importance REAL NOT NULL DEFAULT 0.5,
      source_type TEXT NOT NULL,
      source_tool TEXT,
      source_id TEXT,
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'superseded', 'rejected')),
      superseded_by TEXT,
      is_latest INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      valid_from TEXT,
      valid_until TEXT,
      system_retired_at TEXT,
      session_id TEXT,
      capture_context TEXT,
      access_count INTEGER NOT NULL DEFAULT 0,
      source_quality TEXT NOT NULL DEFAULT 'heuristic' ${quality},
      speaker_role TEXT
        CHECK (speaker_role IS NULL OR speaker_role IN ('user', 'assistant', 'system', 'tool')),
      speaker TEXT
    );
    INSERT INTO facts_v23 (
      id, content, domain, subdomain, confidence, importance,
      source_type, source_tool, source_id, status, superseded_by, is_latest,
      created_at, valid_from, valid_until, system_retired_at, session_id,
      capture_context, access_count, source_quality, speaker_role, speaker
    )
    SELECT
      id, content, domain, subdomain, confidence, importance,
      source_type, source_tool, source_id, status, superseded_by, is_latest,
      created_at, valid_from, valid_until, system_retired_at, session_id,
      capture_context, access_count, source_quality, speaker_role, speaker
    FROM facts;
    DROP TABLE facts;
    ALTER TABLE facts_v23 RENAME TO facts;
    CREATE INDEX IF NOT EXISTS idx_facts_domain ON facts(domain, subdomain);
    CREATE INDEX IF NOT EXISTS idx_facts_status ON facts(status, is_latest);
    CREATE INDEX IF NOT EXISTS idx_facts_session ON facts(session_id);

    CREATE VIRTUAL TABLE facts_fts USING fts5(
      content, domain, subdomain,
      content=facts, content_rowid=rowid
    );
    CREATE TRIGGER facts_ai AFTER INSERT ON facts BEGIN
      INSERT INTO facts_fts(rowid, content, domain, subdomain)
      VALUES (new.rowid, new.content, new.domain, new.subdomain);
    END;
    CREATE TRIGGER facts_ad AFTER DELETE ON facts BEGIN
      INSERT INTO facts_fts(facts_fts, rowid, content, domain, subdomain)
      VALUES ('delete', old.rowid, old.content, old.domain, old.subdomain);
    END;
    INSERT INTO facts_fts(rowid, content, domain, subdomain)
    SELECT rowid, content, domain, subdomain FROM facts;
  `);
  }
  if (names.has("session_facts")) {
    await db.exec(`
    DROP TRIGGER IF EXISTS session_facts_ai;
    DROP TRIGGER IF EXISTS session_facts_ad;
    DROP TABLE IF EXISTS session_facts_fts;

    CREATE TABLE session_facts_v23 (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      source_origin TEXT NOT NULL DEFAULT 'explicit'
        CHECK (source_origin IN ('explicit', 'inferred')),
      source_event_id TEXT,
      domain_hint TEXT,
      subdomain_hint TEXT,
      confidence REAL,
      importance REAL,
      confidence_signal REAL,
      importance_signal REAL,
      valid_from_hint TEXT,
      valid_until_hint TEXT,
      entities_json TEXT,
      source_quality TEXT NOT NULL DEFAULT 'heuristic' ${quality},
      source_tool TEXT,
      capture_context TEXT,
      consolidation_id TEXT,
      created_at TEXT NOT NULL,
      speaker_role TEXT
        CHECK (speaker_role IS NULL OR speaker_role IN ('user', 'assistant', 'system', 'tool')),
      speaker TEXT
    );
    INSERT INTO session_facts_v23 (
      id, session_id, content, content_hash, source_origin, source_event_id,
      domain_hint, subdomain_hint, confidence, importance, confidence_signal,
      importance_signal, valid_from_hint, valid_until_hint, entities_json,
      source_quality, source_tool, capture_context, consolidation_id, created_at,
      speaker_role, speaker
    )
    SELECT
      id, session_id, content, content_hash, source_origin, source_event_id,
      domain_hint, subdomain_hint, confidence, importance, confidence_signal,
      importance_signal, valid_from_hint, valid_until_hint, entities_json,
      source_quality, source_tool, capture_context, consolidation_id, created_at,
      speaker_role, speaker
    FROM session_facts;
    DROP TABLE session_facts;
    ALTER TABLE session_facts_v23 RENAME TO session_facts;
    CREATE INDEX IF NOT EXISTS idx_session_facts_session ON session_facts(session_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_facts_hash
      ON session_facts(session_id, content_hash);
    CREATE INDEX IF NOT EXISTS idx_session_facts_unclaimed
      ON session_facts(created_at) WHERE consolidation_id IS NULL;

    CREATE VIRTUAL TABLE session_facts_fts USING fts5(
      content,
      content=session_facts, content_rowid=rowid
    );
    CREATE TRIGGER session_facts_ai AFTER INSERT ON session_facts BEGIN
      INSERT INTO session_facts_fts(rowid, content) VALUES (new.rowid, new.content);
    END;
    CREATE TRIGGER session_facts_ad AFTER DELETE ON session_facts BEGIN
      INSERT INTO session_facts_fts(session_facts_fts, rowid, content)
      VALUES ('delete', old.rowid, old.content);
    END;
    INSERT INTO session_facts_fts(rowid, content)
    SELECT rowid, content FROM session_facts;
  `);
  }
  await pragmaWrite(db, "user_version = 23");
}

/**
 * v24: the pipeline vocabulary settled on copy / extract / integrate, and the
 * run row's count of facts that reached K is named after the step that put
 * them there. Guarded: a store rebuilt at v7 already carries the old name;
 * a store created at v24 has the new one from applyV4's successor DDL.
 */
async function applyV24(db: Db): Promise<void> {
  const cols = (await db.prepare(`PRAGMA table_info(consolidations)`).all()) as Array<{
    name: string;
  }>;
  if (cols.some((c) => c.name === "facts_graduated")) {
    await db.exec(
      `ALTER TABLE consolidations RENAME COLUMN facts_graduated TO facts_integrated`,
    );
  }
  await pragmaWrite(db, "user_version = 24");
}

/**
 * v25: a record of each supersession decision. The project each fact was
 * recorded in is evidence on the row, not a constraint. No CHECK list — the
 * vocabulary lives with the writer, and a later kind must not require a
 * rebuild. No foreign keys: the row is written in the same transaction as
 * the fact, and a missing neighbour must not fail that write.
 */
async function applyV25(db: Db): Promise<void> {
  await db.exec(`
CREATE TABLE IF NOT EXISTS fact_relations (
  id TEXT PRIMARY KEY,
  consolidation_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  related_fact_id TEXT,
  session_fact_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  context_verdict TEXT NOT NULL,
  fact_project TEXT,
  candidate_project TEXT,
  basis TEXT,
  reason TEXT NOT NULL,
  decided_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fact_relations_fact
  ON fact_relations(fact_id);
CREATE INDEX IF NOT EXISTS idx_fact_relations_related
  ON fact_relations(related_fact_id);
CREATE INDEX IF NOT EXISTS idx_fact_relations_kind_basis
  ON fact_relations(kind, basis);
CREATE INDEX IF NOT EXISTS idx_fact_relations_session_fact
  ON fact_relations(session_fact_id);
`);
  await pragmaWrite(db, "user_version = 25");
}

/**
 * v26: the consolidation lease records a heartbeat separately from when
 * the run started. A long extract refreshes the heartbeat; started_at
 * stays the moment the run took the row. Nullable so a row written by
 * an older build still has a lease (its started_at).
 */
async function applyV26(db: Db): Promise<void> {
  // A fixture can sit at v21+ without the v3 tables. A real store has the row
  // from v3; only then is there a lease to extend.
  const table = (await db
    .prepare(
      `SELECT 1 AS ok FROM sqlite_master
       WHERE type = 'table' AND name = 'consolidation_lock'`,
    )
    .get()) as { ok: number } | undefined;
  if (table) {
    const cols = (await db.prepare(`PRAGMA table_info(consolidation_lock)`).all()) as Array<{
      name: string;
    }>;
    if (!cols.some((c) => c.name === "heartbeat_at")) {
      await db.exec(`ALTER TABLE consolidation_lock ADD COLUMN heartbeat_at TEXT`);
    }
    await db.exec(
      `UPDATE consolidation_lock SET heartbeat_at = started_at WHERE heartbeat_at IS NULL`,
    );
  }
  await pragmaWrite(db, "user_version = 26");
}

/**
 * v27: extract quarantine. A chunk that fails in two consecutive runs that
 * otherwise reached the provider is skipped (its conversation continues) and
 * kept here, so its lines are not pruned and an explicit retry can read them.
 * Rows with `quarantined_at` NULL are a failure streak still being counted.
 */
async function applyV27(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS extract_quarantine (
      kind TEXT NOT NULL CHECK (kind IN ('client', 'mcp')),
      conversation_id TEXT NOT NULL,
      start_sequence INTEGER NOT NULL,
      end_sequence INTEGER NOT NULL,
      consecutive_runs INTEGER NOT NULL,
      last_kind TEXT NOT NULL,
      first_failed_at TEXT NOT NULL,
      last_failed_at TEXT NOT NULL,
      quarantined_at TEXT,
      PRIMARY KEY (kind, conversation_id, start_sequence)
    );
  `);
  await pragmaWrite(db, "user_version = 27");
}

/**
 * v28: confidence is derived from evidence. No table changes. An existing
 * store's facts are scored by the same function integrate uses, so old facts
 * and new ones mean the same thing; that pass runs at schema 30.
 */
async function applyV28(db: Db, from: number): Promise<void> {
  // The rescore itself runs at schema 30, once every table the score reads
  // exists (the user's answers arrive at 29). Here: only the one-time
  // clean-up of the default that older captures stored.
  const present = (await db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_facts'`)
    .all()) as Array<{ name: string }>;
  if (from > 0 && present.length === 1) await clearLegacyCaptureDefault(db);
  await pragmaWrite(db, "user_version = 28");
}

/**
 * v29: the user's answer when a client checked a fact with them. A label,
 * kept even after the fact is retired; the latest answer for a fact counts.
 */
async function applyV29(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS fact_checks (
      id TEXT PRIMARY KEY,
      fact_id TEXT NOT NULL,
      answer TEXT NOT NULL CHECK (answer IN ('confirmed', 'denied', 'unsure')),
      session_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_fact_checks_fact ON fact_checks(fact_id, created_at);
  `);
  await pragmaWrite(db, "user_version = 29");
}

/**
 * v30: an open conflict between two facts no longer lowers either score; it
 * floors how the fact is used instead. An index for reading open conflicts;
 * an existing store's facts are scored once without that weight (this is
 * also where a store older than 28 is first scored from evidence). No model
 * calls.
 */
async function applyV30(db: Db, from: number): Promise<void> {
  const needed = [
    "facts",
    "session_facts",
    "sources",
    "fact_relations",
    "session_fact_sources",
    "fact_checks",
  ];
  const present = (await db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${needed.map(() => "?").join(",")})`,
    )
    .all(...needed)) as Array<{ name: string }>;
  if (present.some((t) => t.name === "fact_relations")) {
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_fact_relations_kind_basis ON fact_relations(kind, basis)`,
    );
  }
  // A partial store (a test fixture, a store cut down by hand) has nothing
  // to rescore. Evidence is left as it is: a confidence a caller gave stays.
  if (from > 0 && present.length === needed.length) await recomputeAllConfidence(db);
  await pragmaWrite(db, "user_version = 30");
}

/**
 * v31: the user's condition beside an answer ("for tax purposes"). Null on
 * every existing answer. A partial store without the table has nothing to
 * alter.
 */
async function applyV31(db: Db): Promise<void> {
  const present = (await db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fact_checks'`)
    .all()) as Array<{ name: string }>;
  if (present.length === 1) {
    const columns = (await db.prepare(`PRAGMA table_info(fact_checks)`).all()) as Array<{
      name: string;
    }>;
    if (!columns.some((c) => c.name === "applies_when")) {
      await db.exec(`ALTER TABLE fact_checks ADD COLUMN applies_when TEXT`);
    }
  }
  await pragmaWrite(db, "user_version = 31");
}

/**
 * v32: when a fact was said, beside when the store recorded it. Written once
 * at insert on the candidate and copied onto the fact; null on every existing
 * row and wherever the store does not know. A partial store without a table
 * has nothing to alter.
 */
async function applyV32(db: Db): Promise<void> {
  for (const table of ["session_facts", "facts"]) {
    const present = (await db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .all(table)) as Array<{ name: string }>;
    if (present.length !== 1) continue;
    const columns = (await db.prepare(`PRAGMA table_info(${table})`).all()) as Array<{
      name: string;
    }>;
    if (!columns.some((c) => c.name === "said_at")) {
      await db.exec(`ALTER TABLE ${table} ADD COLUMN said_at TEXT`);
    }
  }
  await pragmaWrite(db, "user_version = 32");
}

/**
 * v33: an existing store's facts are given a said time once, where the
 * store can tell (data only; no model calls). A new store has nothing to
 * fill, and a partial store without the tables is left alone.
 */
async function applyV33(db: Db, from: number): Promise<void> {
  const needed = ["facts", "session_facts", "sources", "session_fact_sources", "session_events"];
  const present = (await db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${needed.map(() => "?").join(",")})`,
    )
    .all(...needed)) as Array<{ name: string }>;
  if (from > 0 && present.length === needed.length) await backfillSaidAt(db);
  await pragmaWrite(db, "user_version = 33");
}

/**
 * v34: copy progress belongs to a conversation as well as a file. Each
 * watermark row names its client kind and conversation, read from the row's
 * own path (no transcript is opened), so a moved home or a second copy of a
 * conversation continues instead of being read again. `source_line_ids`
 * holds one 64-bit integer per copied line (the rowid itself), so a line
 * copied from now on is not inserted twice. A partial
 * store without the watermark table gets only the new table.
 */
async function applyV34(db: Db): Promise<void> {
  const present = (await db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'source_watermarks'`)
    .all()) as Array<{ name: string }>;
  if (present.length === 1) {
    const columns = (await db.prepare(`PRAGMA table_info(source_watermarks)`).all()) as Array<{
      name: string;
    }>;
    for (const column of ["source_kind", "conversation_key"]) {
      if (!columns.some((c) => c.name === column)) {
        // Every row is named just below; the empty default exists only so
        // SQLite can add a NOT NULL column to a table that has rows.
        await db.exec(
          `ALTER TABLE source_watermarks ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`,
        );
      }
    }
    await placeWatermarks(db);
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_source_watermarks_conversation
         ON source_watermarks(source_kind, conversation_key)`,
    );
  }
  await db.exec(
    `CREATE TABLE IF NOT EXISTS source_line_ids (id INTEGER PRIMARY KEY)`,
  );
  await pragmaWrite(db, "user_version = 34");
}

/**
 * v35: copy_skips — Claude Code conversations the copy step decided not to
 * copy (automated runs: a one-off `claude -p`, an Agent SDK program, the
 * GitHub action, or an old log with no marker that ran in a temp folder).
 * Keyed like copy progress (client kind + conversation), with the path it
 * was decided from as a hint, so a moved or duplicated home is not read
 * again or counted twice.
 */
async function applyV35(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS copy_skips (
      source_kind TEXT NOT NULL,
      conversation_key TEXT NOT NULL,
      path TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN ('entrypoint', 'temp-folder')),
      marker TEXT,
      checked_at TEXT NOT NULL,
      PRIMARY KEY (source_kind, conversation_key)
    );
  `);
  await pragmaWrite(db, "user_version = 35");
}

/**
 * v36: the store's write guard. `store_meta` holds the stamps (which engines
 * may change or read this store) and the upgrade history; the runner raises
 * `min_write_schema` to 36 and puts guard triggers on every base table, so an
 * engine released before the guard can still read the store but no longer
 * change it.
 */
async function applyV36(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS store_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

/**
 * v37: extract_skips — lines a person chose not to have read (init's `7d` /
 * `30d`, `consolidate --since`). One row per line (line ids survive import
 * and merge). No extract path sends a line with a row to a model, and plain
 * prune keeps it. Older engines would treat these lines as waiting, so the
 * step breaks writers.
 */
async function applyV37(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS extract_skips (
      event_id TEXT PRIMARY KEY,
      before TEXT NOT NULL,
      chosen_at TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('init', 'consolidate'))
    ) WITHOUT ROWID;
  `);
}
