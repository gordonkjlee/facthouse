/**
 * The built MCP servers a test starts over stdio, and the one way to stop them
 * before removing their folder.
 *
 * `Client.close()` does not promise the server has gone. The SDK's stdio
 * transport ends the child's stdin and waits up to 2 s for it to close, then
 * sends SIGTERM and waits up to 2 s more, then sends SIGKILL and returns
 * without waiting. Windows refuses to remove a file a live process holds open
 * (EPERM), so a test removes a server's store only after `closeAll()`, which
 * closes every client and then waits until every child has ended. A server a
 * test spawned itself, without the SDK, is stopped with `stopChild`.
 */

import type { ChildProcess } from "node:child_process";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export class StdioServers {
  private readonly clients: Client[] = [];
  /** One per server started: settles when that child has ended and its pipes have closed. */
  private readonly exits: Array<Promise<void>> = [];

  /**
   * Connect `client` over `transport`, tracked from before the handshake: a
   * server still starting when a test fails is stopped and waited on too.
   * Resolves when `client.connect` does; the caller may hold it (a test that
   * acts during the handshake).
   */
  connect(client: Client, transport: StdioClientTransport): Promise<void> {
    // The transport calls onclose on the child's "close" event (also after a
    // spawn that failed). The client keeps a handler set before it connects
    // and runs it first, so this one sees every close.
    let ended!: () => void;
    const exit = new Promise<void>((resolve) => (ended = resolve));
    const before = transport.onclose;
    transport.onclose = () => {
      before?.();
      ended();
    };
    let started = false;
    const start = transport.start.bind(transport);
    transport.start = () => {
      started = true;
      // A start that failed left no child (spawn threw, or the command was
      // not found): there is nothing to wait for.
      return start().catch((error: unknown) => {
        ended();
        throw error;
      });
    };
    this.exits.push(exit);
    this.clients.push(client);
    // Client.connect starts the transport (spawns the child) before its first
    // await. If it refused before that (a client already connected), there
    // is no child to wait for.
    const connecting = client.connect(transport);
    if (!started) ended();
    return connecting;
  }

  /** Close every client, then wait until every server child has ended. Safe to call again. */
  async closeAll(): Promise<void> {
    const clients = this.clients.splice(0);
    const exits = this.exits.splice(0);
    await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
    await Promise.all(exits);
  }
}

/** Kill a server a test spawned itself, and wait until it has gone. */
export async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await gone;
}
