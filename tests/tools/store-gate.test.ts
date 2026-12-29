/**
 * The MCP server's gate: tools are registered before the handshake, the store
 * may still be upgrading, and a store this engine may only read must not be
 * written through any tool.
 */

import { describe, it, expect } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const { createStoreGate, gateServer, UPGRADING_MESSAGE, STOPPING_MESSAGE, WRITE_TOOLS } = await import(
  "../../src/tools/store-gate.js"
);
const { STORE_GUARD_MESSAGE } = await import("../../src/db/store-guard.js");

type Handler = (...args: unknown[]) => Promise<unknown>;

/** Just enough of McpServer: the two registration methods the gate wraps. */
function fakeServer() {
  const tools = new Map<string, Handler>();
  const resources = new Map<string, Handler>();
  const server = {
    tool: (...args: unknown[]) => {
      tools.set(String(args[0]), args[args.length - 1] as Handler);
    },
    registerResource: (...args: unknown[]) => {
      resources.set(String(args[0]), args[args.length - 1] as Handler);
    },
  };
  return { server: server as unknown as McpServer, tools, resources };
}

function text(result: unknown): string {
  return ((result as { content: Array<{ text: string }> }).content ?? []).map((c) => c.text).join("");
}

const READ_ONLY = "read-only because a newer Facthouse upgraded this store";

describe("store gate", () => {
  it("names every tool that changes the store", () => {
    for (const name of ["capture_fact", "check_fact", "consolidate", "log_event"]) {
      expect(WRITE_TOOLS.has(name)).toBe(true);
    }
    expect(WRITE_TOOLS.has("search_knowledge")).toBe(false);
  });

  it("makes a tool wait for an upgrade, then run", async () => {
    const gate = createStoreGate("upgrading");
    const { server, tools } = fakeServer();
    gateServer(server, gate, async () => READ_ONLY, 5_000);
    let ran = false;
    server.tool("capture_fact", "d", {}, async () => {
      ran = true;
      return { content: [{ type: "text", text: "saved" }] };
    });
    const call = tools.get("capture_fact")!();
    await new Promise((r) => setTimeout(r, 20));
    expect(ran).toBe(false);
    gate.settle("write", null);
    expect(text(await call)).toBe("saved");
    expect(ran).toBe(true);
  });

  it("says the store is not ready yet when the wait runs out", async () => {
    const gate = createStoreGate("upgrading");
    const { server, tools } = fakeServer();
    gateServer(server, gate, async () => READ_ONLY, 10);
    server.tool("search_knowledge", "d", {}, async () => ({ content: [{ type: "text", text: "hit" }] }));
    const result = await tools.get("search_knowledge")!();
    expect(text(result)).toContain(UPGRADING_MESSAGE);
  });

  it("a resource read whose wait runs out is told the same", async () => {
    const gate = createStoreGate("upgrading");
    const { server, resources } = fakeServer();
    gateServer(server, gate, async () => READ_ONLY, 10);
    server.registerResource("briefing", "memory://briefing", {}, async () => ({ contents: [] }));
    const err = await resources.get("briefing")!().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(UPGRADING_MESSAGE);
  });

  // The pending gate is shown while the server's upgrade loop runs: the upgrade
  // itself, a busy retry before it, or a busy write after it. So the sentence
  // names no cause, and keeps "try again" (the loop settles the gate).
  it("words the pending answer without claiming an upgrade, and the stop answer without claiming one either", () => {
    expect(UPGRADING_MESSAGE).toBe("Facthouse is not ready to use this store yet; try again in a moment.");
    expect(UPGRADING_MESSAGE).not.toMatch(/upgrad/i);
    expect(UPGRADING_MESSAGE).toContain("try again");
    expect(STOPPING_MESSAGE).toBe("Facthouse is stopping, so memory is unavailable here.");
    expect(STOPPING_MESSAGE).not.toMatch(/upgrad|try again|next start/i);
  });

  it("answers a tool already waiting with the stop sentence when the gate settles refused", async () => {
    const gate = createStoreGate("upgrading");
    const { server, tools } = fakeServer();
    gateServer(server, gate, async () => READ_ONLY, 30_000);
    server.tool("capture_fact", "d", {}, async () => ({ content: [{ type: "text", text: "saved" }] }));
    let answered: unknown = undefined;
    const call = tools.get("capture_fact")!().then((r) => (answered = r));
    await new Promise((r) => setImmediate(r));
    expect(answered).toBeUndefined();
    const t0 = Date.now();
    expect(STOPPING_MESSAGE).toBeTypeOf("string");
    gate.settle("refused", STOPPING_MESSAGE);
    await call;
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(JSON.parse(text(answered))).toEqual({ error: STOPPING_MESSAGE });
  });

  it("lets reads through and refuses writes on a store it may only read", async () => {
    const gate = createStoreGate("read", READ_ONLY);
    const { server, tools } = fakeServer();
    gateServer(server, gate, async () => READ_ONLY);
    let wrote = false;
    server.tool("capture_fact", "d", {}, async () => {
      wrote = true;
      return { content: [{ type: "text", text: "saved" }] };
    });
    server.tool("search_knowledge", "d", {}, async () => ({ content: [{ type: "text", text: "hit" }] }));
    expect(text(await tools.get("capture_fact")!())).toContain(READ_ONLY);
    expect(wrote).toBe(false);
    expect(text(await tools.get("search_knowledge")!())).toBe("hit");
  });

  it("answers every tool and resource with the reason on a refused store", async () => {
    const gate = createStoreGate("refused", "cannot read this store");
    const { server, tools, resources } = fakeServer();
    gateServer(server, gate, async () => READ_ONLY);
    server.tool("search_knowledge", "d", {}, async () => ({ content: [{ type: "text", text: "hit" }] }));
    server.registerResource("briefing", "memory://briefing", {}, async () => ({ contents: [] }));
    expect(text(await tools.get("search_knowledge")!())).toContain("cannot read this store");
    await expect(resources.get("briefing")!()).rejects.toThrow("cannot read this store");
  });

  it("turns read-only for good when the store's guard refuses a write", async () => {
    const gate = createStoreGate("write");
    const { server, tools } = fakeServer();
    gateServer(server, gate, async () => READ_ONLY);
    const told: string[] = [];
    gate.onReadOnly((m) => told.push(m));
    let calls = 0;
    // The handler catches its own error and returns it, as the real tools do.
    server.tool("capture_fact", "d", {}, async () => {
      calls += 1;
      return {
        content: [{ type: "text", text: JSON.stringify({ error: STORE_GUARD_MESSAGE }) }],
        isError: true,
      };
    });
    expect(text(await tools.get("capture_fact")!())).toContain(READ_ONLY);
    expect(gate.mode).toBe("read");
    expect(told).toEqual([READ_ONLY]);
    // The next write is refused before it reaches the store.
    expect(text(await tools.get("capture_fact")!())).toContain(READ_ONLY);
    expect(calls).toBe(1);
  });

  it("turns read-only when a handler throws the guard's error", async () => {
    const gate = createStoreGate("write");
    const { server, tools } = fakeServer();
    gateServer(server, gate, async () => READ_ONLY);
    server.tool("log_event", "d", {}, async () => {
      throw new Error("no such function: update_facthouse_engine_schema_check");
    });
    expect(text(await tools.get("log_event")!())).toContain(READ_ONLY);
    expect(gate.mode).toBe("read");
  });

  it("does not swallow other errors", async () => {
    const gate = createStoreGate("write");
    const { server, tools } = fakeServer();
    gateServer(server, gate, async () => READ_ONLY);
    server.tool("log_event", "d", {}, async () => {
      throw new Error("disk on fire");
    });
    await expect(tools.get("log_event")!()).rejects.toThrow("disk on fire");
    expect(gate.mode).toBe("write");
  });
});
