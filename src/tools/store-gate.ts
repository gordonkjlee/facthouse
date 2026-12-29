/**
 * The MCP server's one gate on how it may use its store (see store-open.ts).
 *
 * Tools and resources are registered before the transport connects (the
 * capabilities freeze then), but an older store is upgraded only after the
 * handshake, so a client's start-up timeout never covers a backup or a
 * rescore. Every handler therefore goes through this gate:
 *
 * - `upgrading`: the store is not settled yet (the upgrade, or a busy retry
 *   before or after it); wait up to {@link UPGRADE_WAIT_MS}, then answer that
 *   it is not ready. Most upgrades finish well inside that, and "try again"
 *   makes an assistant drop a capture.
 * - `refused`: every tool and resource answers with the reason.
 * - `read`: tools that change the store answer with the reason; reads work.
 * - `write`: everything runs. A write the store's guard refuses (another
 *   engine raised the stamp while this one ran) turns the gate to `read`.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isStoreGuardError, type StoreMode } from "../db/store-guard.js";
import { toolError } from "./tool-error.js";

/** How long a tool waits for the pending gate before answering that the store is not ready yet. */
export const UPGRADE_WAIT_MS = 20_000;

/** Tools that change the store. Every other tool only reads it. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "capture_fact",
  "check_fact",
  "consolidate",
  "log_event",
  "capture_inference",
  "validate_inference",
]);

/** What a tool is told when the store is read-only and the gate holds no reason of its own. */
export const READ_ONLY_FALLBACK = "This Facthouse can read this store but not change it.";

/**
 * What a tool or resource is told when its wait ends with the gate still
 * pending. The gate is pending only while the deferred server's upgrade loop
 * runs: the upgrade itself, a retry while another app holds the store before
 * it, or a retry of a busy write after it (the upgrade already done). So it
 * names no cause; "try again" holds because the loop settles the gate on every
 * exit.
 */
export const UPGRADING_MESSAGE =
  "Facthouse is not ready to use this store yet; try again in a moment.";

/**
 * What a tool still waiting on the pending gate is told when the server stops
 * first. The stop can land before the upgrade began, during a retry before it,
 * or after it finished, so it claims nothing about the upgrade.
 */
export const STOPPING_MESSAGE = "Facthouse is stopping, so memory is unavailable here.";

export interface StoreGate {
  readonly mode: StoreMode;
  /** The reason shown when the mode is not `write`. */
  readonly message: string | null;
  /** Resolves when the store's mode is settled (after an upgrade, if any). */
  readonly ready: Promise<void>;
  /** Settle the mode once (after the upgrade, or at boot when there was none). */
  settle(mode: StoreMode, message: string | null): void;
  /** Turn to read-only for the rest of the process. Idempotent. */
  toRead(message: string): void;
  /** Called once when the gate turns to read-only mid-life. */
  onReadOnly(listener: (message: string) => void): void;
}

export function createStoreGate(initial: StoreMode, message: string | null = null): StoreGate {
  let mode: StoreMode = initial;
  let reason: string | null = message;
  let resolveReady: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  if (initial !== "upgrading") resolveReady();
  const listeners: Array<(message: string) => void> = [];
  return {
    get mode() {
      return mode;
    },
    get message() {
      return reason;
    },
    ready,
    settle(next, nextMessage) {
      mode = next;
      reason = nextMessage;
      resolveReady();
    },
    toRead(nextMessage) {
      if (mode === "read" || mode === "refused") return;
      mode = "read";
      reason = nextMessage;
      for (const listener of listeners) {
        try {
          listener(nextMessage);
        } catch {
          // A listener must not keep the gate from turning.
        }
      }
    },
    onReadOnly(listener) {
      listeners.push(listener);
    },
  };
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

const errorResult = toolError;

/** Did a handler's own error result come from the store's write guard? */
function resultIsGuardRefusal(result: unknown): boolean {
  const r = result as ToolResult | undefined;
  if (!r || !r.isError || !Array.isArray(r.content)) return false;
  return r.content.some((c) => typeof c?.text === "string" && isStoreGuardError(new Error(c.text)));
}

async function waitForUpgrade(gate: StoreGate, waitMs: number): Promise<void> {
  if (gate.mode !== "upgrading") return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    gate.ready,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/**
 * Route every tool and resource registered on `server` from now on through
 * the gate. Call before any registration. `onGuardRefusal` is told when a
 * write was refused by the store's guard, to build the read-only message.
 */
export function gateServer(
  server: McpServer,
  gate: StoreGate,
  onGuardRefusal: () => Promise<string>,
  waitMs: number = UPGRADE_WAIT_MS,
  /** Called when a handler finds the store upgrading (starts it if nothing has). */
  onUpgradingCall?: () => void,
): void {
  const tool = server.tool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { tool: (...args: unknown[]) => unknown }).tool = (...args: unknown[]) => {
    const name = String(args[0]);
    const last = args.length - 1;
    const handler = args[last];
    if (typeof handler === "function") {
      args[last] = async (...callArgs: unknown[]) => {
        if (gate.mode === "upgrading") onUpgradingCall?.();
        await waitForUpgrade(gate, waitMs);
        if (gate.mode === "upgrading") return errorResult(UPGRADING_MESSAGE);
        if (gate.mode === "refused") return errorResult(gate.message ?? UPGRADING_MESSAGE);
        if (gate.mode === "read" && WRITE_TOOLS.has(name)) {
          return errorResult(gate.message ?? READ_ONLY_FALLBACK);
        }
        try {
          const result = await (handler as (...a: unknown[]) => unknown)(...callArgs);
          if (resultIsGuardRefusal(result)) {
            gate.toRead(await onGuardRefusal());
            return errorResult(gate.message ?? "");
          }
          return result;
        } catch (err) {
          if (!isStoreGuardError(err)) throw err;
          gate.toRead(await onGuardRefusal());
          return errorResult(gate.message ?? "");
        }
      };
    }
    return tool(...args);
  };

  const registerResource = server.registerResource.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { registerResource: (...args: unknown[]) => unknown }).registerResource = (
    ...args: unknown[]
  ) => {
    const last = args.length - 1;
    const read = args[last];
    if (typeof read === "function") {
      args[last] = async (...callArgs: unknown[]) => {
        if (gate.mode === "upgrading") onUpgradingCall?.();
        await waitForUpgrade(gate, waitMs);
        if (gate.mode === "upgrading") throw new Error(UPGRADING_MESSAGE);
        if (gate.mode === "refused") throw new Error(gate.message ?? UPGRADING_MESSAGE);
        return (read as (...a: unknown[]) => unknown)(...callArgs);
      };
    }
    return registerResource(...args);
  };
}
