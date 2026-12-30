/**
 * Facthouse MCP Server
 *
 * AI memory engine exposed as an MCP server.
 * Structured knowledge with server-side intelligence. Any AI tool can query it via MCP.
 */

import { readScopeOf } from "./intelligence/read-scope.js";
import { stageModelLabel } from "./intelligence/stage-router.js";
import { packageVersion } from "./package-version.js";
import { parseArgs } from "node:util";
import { mkdirSync } from "node:fs";
import {
  DEFAULT_MCP_SERVER_NAME,
  envValue,
  LOG_PREFIX,
} from "./identity.js";
import { dataDirFromEnvOrDefault, resolveUserPath } from "./paths.js";
import { clientProjectKey, sessionProject } from "./sources/resolve.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { closeDatabase, isStoreBusyError, type Db } from "./db/connection.js";
import { openStore } from "./db/store.js";
import {
  afterRunRoom,
  DEFERRED_UPGRADE_START_LINE,
  inspectStore,
  mcpStoreMessage,
  newUpgradeRecord,
  prepareStore,
  setReadOnly,
  upgradeOutcome,
  upgradeStartLine,
} from "./db/store-open.js";
import { isStoreGuardError, readStoreMeta, storeTooNewMessage } from "./db/store-guard.js";
import { ingestHeldEvents } from "./db/held-events.js";

/** When no `initialized` arrives, the upgrade starts this long after connect. */
const UPGRADE_FALLBACK_START_MS = 3_000;

/** How long a busy store is retried before the server says it is busy. */
const UPGRADE_BUSY_RETRY_MS = 120_000;

import { ensureSelfEntity } from "./db/entities.js";
import {
  createStoreGate,
  gateServer,
  READ_ONLY_FALLBACK,
  STOPPING_MESSAGE,
  type StoreGate,
} from "./tools/store-gate.js";
import { loadStoreVocabulary } from "./db/domains.js";
import { createEmbeddingProvider, semanticIntentOf } from "./embedding/provider.js";
import { createSessionManager, registerSessionReadTools } from "./tools/session-manager.js";
import { createFactManager, ServerStoppingError, type FactManager } from "./tools/fact-manager.js";
import { ConsolidateAbortError, isConsolidateAbort } from "./intelligence/abort.js";
import { createHeuristicProvider } from "./intelligence/heuristic.js";
import { createIntelligenceProvider } from "./intelligence/provider.js";
import { pauseUnlessStopped, realSleep } from "./intelligence/http.js";
import { registerReadTools } from "./tools/read-tools.js";
import { registerInferenceTools } from "./tools/inferences.js";
import { briefingOptionsFor, registerResources, sessionInstructions } from "./tools/resources.js";
import { resolveBriefingTokens } from "./tools/briefing.js";
import { startScheduler, type Scheduler } from "./scheduler.js";
import { loadShippedStoreConfig, ensureBitemporalSince } from "./config.js";
import { startNotifyListener, type NotifyListener } from "./ipc/scheduler-ipc.js";
import { createCopyHeartbeat } from "./sources/copy.js";
import { MOMENT_POLICY, resolveIntegrateBatchFacts } from "./intelligence/steps.js";
import { afterRunLines, createMomentLog } from "./cli/after-run.js";

// ---------------------------------------------------------------------------
// Parse arguments
// ---------------------------------------------------------------------------

const { values } = parseArgs({
  options: {
    data: {
      type: "string",
      default: dataDirFromEnvOrDefault(),
    },
  },
  strict: false, // Allow unknown flags (MCP clients may pass extras).
});

const dataDir = resolveUserPath(values.data as string);
mkdirSync(dataDir, { recursive: true });

// Storage check before opening an engine. Unknown providers and postgres
// without a URL must not create memory.db. Print the message and exit rather
// than dumping a stack into the MCP stdio stream.
let loadedConfig: ReturnType<typeof loadShippedStoreConfig>;
try {
  loadedConfig = loadShippedStoreConfig(dataDir);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}


// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

let db: Db | undefined;
let scheduler: Scheduler | undefined;
/** The fact manager: every consolidate run goes through it, so the stop waits on it. */
let runs: FactManager | undefined;
let stdio: StdioServerTransport | undefined;
let ipcListener: NotifyListener | null = null;
/** The start-of-session work begun when the client said `initialized`; the stop waits for it. */
let initializing: Promise<void> | undefined;

/**
 * The server's stop. Aborted only by shutdown(): every run in flight stops (at
 * its next check, or inside its model call, through the provider) and no new
 * run starts. Created before the provider, which is built with it.
 */
const runStop = new AbortController();
/** Resolves when the stop begins: a wait raced against it ends at the stop. */
const stopBegun = new Promise<void>((resolve) =>
  runStop.signal.addEventListener("abort", () => resolve(), { once: true }),
);
/** The deferred upgrade of an older store, once started; the stop waits for an attempt under way. */
let upgrading: Promise<void> | undefined;

// Stop path for the transport closing itself, SIGINT and SIGTERM. It starts
// no run, and it stops a run under way: a client that stops a server kills it
// within seconds, so waiting would leave the run cut mid-way with its claims
// held and its spend unrecorded. A stopped run hands its claims back and
// settles its spend; what waits is there for the next run. The store closes
// only once every run has settled.
let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  runStop.abort();
  // Start-of-session work under way returns at its next check (a listener it
  // bound after the stop is closed there); its session write finishes first.
  if (initializing) await initializing;
  // An upgrade attempt under way runs to its end (backup, every remaining
  // step, the self entity; none of it is cancellable, so nothing is cut
  // mid-transaction); a busy-retry pause ends at the stop and no further
  // attempt starts.
  if (upgrading) await upgrading;
  if (ipcListener) await ipcListener.close();
  // Tool-started and scheduler runs alike (both run through the fact manager).
  if (runs) await runs.settled();
  // A gated moment between its count and its (refused) run.
  if (scheduler) await scheduler.idle();
  if (db) await closeDatabase(db);
}

/** How long the stop lets the event loop end by itself before forcing the exit. */
const EXIT_FALLBACK_MS = 2_000;

let leaving = false;
/**
 * The one way the server leaves on purpose. It stops (shutdown: every run in
 * flight stopped and settled, the store closed), stops reading stdin, then
 * lets the event loop end by itself: a forced exit straight after HTTP traffic
 * can crash Node 24 on Windows (V8 is still finishing background work that a
 * normal end of the loop waits for). Something this server does not own may
 * still hold the loop: after EXIT_FALLBACK_MS it exits anyway, on a timer that
 * never holds the loop itself.
 */
function leave(code: number): void {
  if (leaving) return;
  leaving = true;
  void shutdown()
    // shutdown() has waited for runs.settled(), so a stopped consolidate's
    // answer has been written before the transport closes.
    .then(() => stdio?.close())
    .catch((err: unknown) => {
      console.error(`${LOG_PREFIX} ${err instanceof Error ? err.message : String(err)}`);
    })
    .finally(() => {
      process.exitCode = code;
      setTimeout(() => process.exit(code), EXIT_FALLBACK_MS).unref();
    });
}

// Stdout is the protocol channel: when it breaks, the client has stopped
// listening and nothing more can be answered, so the server leaves. Stderr is
// diagnostics: a client may never read it, so a failed write there is dropped
// and the session goes on. Neither is ever an uncaught exception.
process.stdout.on("error", () => leave(0));
process.stderr.on("error", () => undefined);

async function main() {
  // ---------------------------------------------------------------------------
  // Database
  // ---------------------------------------------------------------------------

  let database: Db;
  try {
    database = await openStore(dataDir, loadedConfig);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
    return;
  }
  db = database;

  // How this server may use the store (see store-open.ts). A new store is
  // created here; a store this engine may only read, or not open at all, is
  // settled now. An existing older store is upgraded only after the handshake
  // (below), so the client's start-up timeout never covers a backup or a
  // rescore: until then every tool waits on the gate.
  const first = await inspectStore(database);
  const deferUpgrade = first.needsUpgrade && first.storeSchema > 0;
  let gate: StoreGate;
  if (deferUpgrade) {
    gate = createStoreGate("upgrading");
  } else {
    try {
      // A store read empty here can still turn out to be one another
      // release upgraded (it made the store meanwhile): then this open says
      // the upgrade starts, copies it first, and says how it ended.
      const state = await prepareStore(database, dataDir, {
        purpose: "write",
        onUpgradeStart: (info) => console.error(`[facthouse] ${upgradeStartLine(info)}`),
      });
      for (const line of upgradeOutcome(state, "server").lines) console.error(line);
      gate = createStoreGate(state.mode, state.message);
    } catch (err) {
      // The terminal form (with its command) for stderr; the tool form names none.
      console.error(`[facthouse] ${err instanceof Error ? err.message : String(err)}`);
      gate = createStoreGate("refused", mcpStoreMessage(err));
    }
  }
  if (gate.mode === "read" && gate.message) console.error(`[facthouse] ${gate.message}`);
  // Also here, not only in `facthouse init` — init is optional, and a store the
  // server created on first boot needs the anchor just as much as one that was
  // set up ahead of time. Idempotent. Only on a store this engine may change.
  if (gate.mode === "write") await ensureSelfEntity(database);

  // ---------------------------------------------------------------------------
  // MCP Server
  // ---------------------------------------------------------------------------

  // The session-start briefing's size budget. 0 turns it off, and then the
  // initialize instructions stop asking for a session-start call.
  const briefingTokens = resolveBriefingTokens(loadedConfig.briefing?.max_tokens);

  // `subscribe` must be declared here: registering a resource auto-registers
  // `resources: { listChanged: true }`, but not subscribe, and capabilities are
  // frozen once a transport is attached. Without it, clients can't ask to be told
  // when the briefing changes.
  const server = new McpServer(
    {
      name: DEFAULT_MCP_SERVER_NAME,
      version: packageVersion() ?? "0.0.0",
    },
    {
      capabilities: { resources: { subscribe: true, listChanged: true } },
      // Tools-only clients never fetch memory://briefing. This is the session-start
      // result that tells them to call get_session_context instead — same briefing.
      instructions: sessionInstructions(briefingTokens),
    },
  );

  // Every tool and resource registered from here on goes through the gate.
  const readOnlyMessage = async () =>
    storeTooNewMessage(await readStoreMeta(database), packageVersion() ?? null, "read");
  // Started once: from `initialized` (the normal path), from the first tool
  // call, or by a short timer after connect when a client never sends
  // `initialized`. Defined below; declared here so the gate can reach it.
  let startUpgradeOnce: () => void = () => undefined;
  gateServer(server, gate, readOnlyMessage, undefined, () => startUpgradeOnce());
  /** A write the store's guard refused: this server is read-only from now on. */
  const onWriteError = (err: unknown): void => {
    if (!isStoreGuardError(err)) return;
    void readOnlyMessage().then(
      (message) => gate.toRead(message),
      () => gate.toRead("A newer Facthouse upgraded this store; this app can read it but not change it."),
    );
  };
  gate.onReadOnly(() => {
    // Another engine raised the store's stamp: stop writing for good, and give
    // the notify pipe to a server that can still act on it.
    void setReadOnly(database).catch(() => undefined);
    if (ipcListener) void ipcListener.close().catch(() => undefined);
    console.error(`[facthouse] ${gate.message ?? ""}`);
  });

  const clientSessionId = envValue("CLIENT_SESSION") ?? null;

  // While the store may not be changed, no session start is attempted and the
  // gate's own sentence is the answer.
  const sessionManager = createSessionManager(database, clientSessionId, {
    mayStart: () =>
      gate.mode === "write"
        ? null
        : (gate.message ?? READ_ONLY_FALLBACK),
  });
  sessionManager.registerTools(server);

  // A store that has just switched to bi-temporal mode gets `bitemporal_since`
  // stamped here — historical supersessions cannot be backfilled.
  const config =
    gate.mode === "write" || gate.mode === "upgrading"
      ? ensureBitemporalSince(dataDir, loadedConfig)
      : loadedConfig;
  const triggerSet = new Set(config.consolidation.triggers);

  // Provider selector — heuristic is always the terminal fallback. Defaults to
  // the CLI provider: subprocess `claude -p` for real LLM consolidation
  // via the user's own subscription. The FACTHOUSE_PROVIDER env var overrides
  // the config.json choice (kill-switch, e.g. FACTHOUSE_PROVIDER=heuristic).
  // Read from the store as it is now. An upgrade does not change the domain
  // rows, and a store this engine may not open contributes none.
  const storeVocabulary = await loadStoreVocabulary(database, config.domains ?? []).catch(
    () => config.domains ?? [],
  );
  const heuristic = createHeuristicProvider(storeVocabulary);
  const intelligence = createIntelligenceProvider(config.intelligence, {
    vocabulary: storeVocabulary,
    server: server.server,
    heuristic,
    // The stop cuts a model call in flight (HTTP, claude -p, sampling).
    abort: runStop.signal,
  });

  // Semantic search, if this store has opted in. Null is the shipped default and
  // means keyword-only retrieval — nothing is downloaded and nothing is called.
  // Built once at boot: resolution reads config and the environment, neither of
  // which changes mid-process.
  const embeddingProvider = createEmbeddingProvider(config.embedding, {
    onUnavailable: (reason) => console.error(`[facthouse] ${reason}`),
  });
  const semanticIntent = semanticIntentOf(config.embedding);

  // Named sources: copy new lines when a tool or resource is read if the
  // files grew. Empty sources never walks a client home. Does not extract.
  const heartbeat = createCopyHeartbeat({
    db: database,
    sources: config.sources,
    onCopied: (copied) => {
      console.error(
        `[facthouse] Copied ${copied.events_inserted} line(s) from ${copied.files} source file(s).`,
      );
    },
    onError: (err) => {
      console.error(`[facthouse] Source copy failed: ${err.message}`);
      onWriteError(err);
    },
  });
  const beforeRead = async () => {
    // Copying writes: only on a store this engine may change.
    if (gate.mode !== "write") return;
    try {
      await heartbeat.copyIfGrown();
    } catch {
      // copyIfGrown already swallows; a throwing hook must not fail search.
    }
  };

  // Resources are automatically-loaded context (memory://briefing, memory://profile).
  // Registered before connect(), because registering one registers the resources
  // capability and capabilities are frozen once the transport attaches.
  const resources = registerResources(
    server,
    database,
    beforeRead,
    briefingTokens,
    briefingOptionsFor(config.intelligence),
  );

  const factManager = createFactManager(database, sessionManager, {
    intelligence,
    embedding: embeddingProvider,
    serverConfig: {
      extraction: config.extraction,
      temporal: config.temporal,
      intelligence: config.intelligence,
    },
    // This shipped in the default config and never reached the code that
    // reads it, so the hardcoded default always won whatever a store set.
    autoLinkEvents: config.consolidation.auto_link_events,
    sources: config.sources,
    briefingTokens,
    beforeRead,
    // The copy step of consolidate is this same heartbeat.
    copy: () => heartbeat.copyIfGrown({ force: true }),
    // Room for new lines after every run, before anything is told.
    afterRun: (result) => afterRunRoom(database, dataDir, result),
    // Consolidation is the only thing that changes integrated knowledge, so it's
    // the only thing that can change what these resources render.
    onConsolidated: () => resources.notifyUpdated(),
    stop: runStop.signal,
  });
  runs = factManager;
  registerSessionReadTools(server, sessionManager, database, beforeRead);
  factManager.registerTools(server);
  if (config.inferences.enabled) {
    registerInferenceTools(server, database, {
      onConfirmed: () => resources.notifyUpdated(),
    });
  }
  registerReadTools(
    server,
    database,
    embeddingProvider,
    {
      minSimilarityRatio: config.embedding?.min_similarity_ratio,
      minSimilarity: config.embedding?.min_similarity ?? undefined,
      ann: config.embedding?.ann,
      annMaxBytes: config.embedding?.ann_max_bytes,
    },
    config.temporal,
    config.interlocutor,
    beforeRead,
    semanticIntent,
    briefingTokens,
    readScopeOf(config),
    stageModelLabel(config.intelligence, "extract"),
    resolveIntegrateBatchFacts(config.integrate?.batch_facts),
  );

  // What a person is told after each moment's run: the after-run owner, once
  // per distinct message (a changing count is not logged again).
  const momentLog = createMomentLog((text) => console.error(`[facthouse] ${text}`));
  const sched = startScheduler({
    db: database,
    // The only place a scheduler run happens, so every moment logs here (not
    // after sched.run, which hands an overlapping moment the first one's result).
    runConsolidate: async (steps, moment) => {
      // The scheduler treats a throw as "no run".
      if (gate.mode !== "write") throw new Error(gate.message ?? "store not writable");
      try {
        const result = await factManager.runConsolidate(steps, {
          trigger: "scheduler",
          project: envValue("PROJECT") ?? null,
        });
        momentLog(
          afterRunLines(
            result,
            { steps: MOMENT_POLICY[moment].steps, extractLimit: undefined, choice: "run" },
            dataDir,
          ),
        );
        return result;
      } catch (err) {
        // Refused because the server is stopping: no run, nothing to say.
        if (err instanceof ServerStoppingError) throw err;
        // Stopped mid-way: the person is told from the run's own counts.
        if (isConsolidateAbort(err) && (err as ConsolidateAbortError).partial) {
          momentLog(
            afterRunLines(
              (err as ConsolidateAbortError).partial!,
              { steps: MOMENT_POLICY[moment].steps, extractLimit: undefined, choice: "run" },
              dataDir,
            ),
          );
          throw err;
        }
        onWriteError(err);
        throw err;
      }
    },
    threshold: config.consolidation.threshold,
  });
  scheduler = sched;

  const transport = new StdioServerTransport();
  stdio = transport;

  let upgradeStarted = false;
  startUpgradeOnce = () => {
    // Once stopping, no upgrade starts: the store keeps its format until the
    // next server opens it.
    if (!deferUpgrade || upgradeStarted || runStop.signal.aborted) return;
    upgradeStarted = true;
    upgrading = new Promise<void>((resolve) => setImmediate(resolve)).then(runDeferredUpgrade);
  };
  /** A pause that ends early at the stop (or at once if already stopping); true when it ran its full length. */
  const pauseUnlessStopping = (ms: number): Promise<boolean> =>
    pauseUnlessStopped(realSleep, ms, runStop.signal).then(
      () => true,
      (err: unknown) => {
        if (isConsolidateAbort(err)) return false;
        throw err;
      },
    );
  /**
   * Back up and upgrade an older store, then open the gate. Another app may
   * hold the store's write lock for a while: retry with a growing pause for up
   * to {@link UPGRADE_BUSY_RETRY_MS} (each try re-reads the schema, so a peer
   * that finished the upgrade meanwhile makes this a no-op), and only then say
   * it is busy.
   */
  const runDeferredUpgrade = async (): Promise<void> => {
    /** Tools still waiting are told the server is stopping (one answer for both stop exits). */
    const stopWaiting = (): void => gate.settle("refused", STOPPING_MESSAGE);
    // The stop can come between startUpgradeOnce and this turn: then no
    // attempt starts.
    if (runStop.signal.aborted) {
      stopWaiting();
      return;
    }
    console.error(`[facthouse] ${DEFERRED_UPGRADE_START_LINE}`);
    const started = Date.now();
    let pause = 250;
    // Said once, as soon as an open returns, so a retry for a later busy
    // write (the self entity) neither repeats nor contradicts it.
    let reported = false;
    // One record for every attempt: a copy taken before a busy store is named
    // (or reused) by the attempt that finishes, and an attempt that finds the
    // store current knows whether an earlier one of its own did the work.
    const record = newUpgradeRecord();
    for (;;) {
      try {
        const state = await prepareStore(database, dataDir, { purpose: "write", record });
        if (!reported) {
          reported = true;
          for (const line of upgradeOutcome(state, "server-deferred").lines) console.error(line);
        }
        if (state.mode === "write") await ensureSelfEntity(database);
        gate.settle(state.mode, state.message);
        return;
      } catch (err) {
        if (isStoreBusyError(err) && Date.now() - started < UPGRADE_BUSY_RETRY_MS) {
          // The stop ends the wait and starts no further attempt (the upgrade
          // may or may not have run; a busy write after it is retried here too).
          if (runStop.signal.aborted || !(await pauseUnlessStopping(pause))) {
            stopWaiting();
            return;
          }
          pause = Math.min(pause * 2, 5_000);
          continue;
        }
        console.error(`[facthouse] ${err instanceof Error ? err.message : String(err)}`);
        gate.settle("refused", mcpStoreMessage(err));
        return;
      }
    }
  };

  // Start session when the MCP handshake completes: session row, notify
  // listener, session-start run.
  // A stop can arrive at any await here; from then on nothing more is started,
  // and the stop waits for this to finish before it closes the store.
  const stopping = (): boolean => runStop.signal.aborted;
  const startOfSession = async (): Promise<void> => {
    // An older store is upgraded only now, after the client has its
    // `initialize` answer: node:sqlite is synchronous, so a backup or a rescore
    // started any earlier would hold that answer back until it finished. The
    // macrotask yield lets the transport flush first.
    startUpgradeOnce();
    // Session, notify listener and session-start consolidation all write:
    // wait for the store's mode, and do none of them on a store this engine
    // may not change (a read-only server must not take the notify pipe from
    // one that can act on it).
    // Raced against the stop: an upgrade can keep the gate shut for minutes
    // on a busy store, and the stop must not wait for that.
    await Promise.race([gate.ready, stopBegun]);
    if (stopping() || gate.mode !== "write") return;
    const clientInfo = server.server.getClientVersion();
    const clientName = clientInfo?.name ?? null;
    // A failed session write must not take the server down after the handshake.
    // Not awaited before the rest starts; awaited before this ends, so the stop
    // never closes the store under it.
    const sessionStarted = sessionManager
      .startSession(
        clientName,
        sessionProject(process.env, clientName),
        clientProjectKey(process.env, clientName),
      )
      .catch((err: unknown) => {
        console.error(
          `${LOG_PREFIX} Could not start the session: ${err instanceof Error ? err.message : String(err)}`,
        );
        onWriteError(err);
      });
    try {
      await startListenerAndRun();
    } finally {
      await sessionStarted;
    }
  };

  const startListenerAndRun = async (): Promise<void> => {
    // Listener for moments another process reports (threshold, compaction).
    // The moment → steps policy is MOMENT_POLICY; the listener only relays.
    if (triggerSet.has("threshold") || triggerSet.has("compaction")) {
      try {
        // A delivered moment is an explicit request from another process
        // (a hook, `facthouse notify`); `triggers` decides whether this server
        // listens at all, not whether it honours what it was told.
        const listener = await startNotifyListener(dataDir, (moment) => {
          // Lines a hook held while the store could not be changed go in
          // first, so they keep their order ahead of what the moment extracts.
          void (async () => {
            if (gate.mode === "write") {
              const held = await ingestHeldEvents(database, dataDir);
              if (held.failed > 0) onWriteError(new Error(held.reason ?? ""));
            }
            await sched.run(moment);
          })();
        });
        // The stop came while the pipe was being bound: it closed nothing,
        // so this listener is closed here and the moment is not listened for.
        if (stopping()) {
          await listener.close();
          return;
        }
        ipcListener = listener;
        if (!ipcListener.bound) {
          console.error(
            "[facthouse] Another MCP server is handling notifications for this data dir.",
          );
        }
      } catch (err) {
        console.error(
          `[facthouse] Could not start IPC listener: ${(err as Error).message}. ` +
            `Threshold / compaction triggers will not fire.`,
        );
      }
    }

    // session_start: copy, extract (capped), integrate. The copy step is the
    // same heartbeat every tool read uses, so a first get_session_context
    // cannot race a second walk of the same file. A large first backfill is
    // not extracted on the lot: the cap bounds the run and the remainder is
    // reported once.
    if (stopping()) return;
    if (triggerSet.has("session_start")) {
      // The run logs its own after-run lines (runConsolidate above).
      void sched.run("session_start");
    } else {
      // No session_start trigger: still keep D current for the first read.
      await heartbeat.copyIfGrown();
    }
  };

  server.server.oninitialized = () => {
    // The stop waits for this (never for a failure: that was already said).
    initializing = startOfSession().catch(() => undefined);
  };

  // Over stdio this fires only when the transport closes itself: a message
  // larger than its read buffer (10 MiB). A client ending stdin does not fire
  // it; the process then leaves when nothing else is running. The stop's own
  // `transport.close()` lands here too; `leave` runs once.
  server.server.onclose = () => leave(0);

  await server.connect(transport);
  // A client that never sends `initialized` (and calls no tool) still gets
  // its store upgraded.
  // Only once a client has said who it is (`initialize` answered): a
  // connection that never initialises is not a client to upgrade for.
  if (deferUpgrade) {
    const fallback = setTimeout(() => {
      if (server.server.getClientVersion() !== undefined) startUpgradeOnce();
    }, UPGRADE_FALLBACK_START_MS);
    // The stop cancels it: no upgrade starts once stopping, and the timer must
    // not hold the process open.
    runStop.signal.addEventListener("abort", () => clearTimeout(fallback), { once: true });
  }
}

// SIGINT and SIGTERM: the stop, then leave by draining. A second one quits at
// once (a second Ctrl+C still quits).
let signals = 0;
function onSignal(): void {
  signals += 1;
  if (signals > 1) process.exit(0);
  else leave(0);
}
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

main().catch(async (error) => {
  console.error("Fatal error:", error);
  if (db) await closeDatabase(db).catch(() => undefined);
  process.exit(1);
});
