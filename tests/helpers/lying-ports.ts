/**
 * A `node:http` whose servers can report a chosen port per `listen` call.
 *
 * Windows hands out ephemeral ports from 1024, so a `listen(0)` can land on a
 * port browsers and Node's fetch refuse ("bad ports"). Which port the OS picks
 * is luck; this makes it a choice. Each `listen` call takes the next entry of
 * `portLies.queue` (or `portLies.always`), still binds a real ephemeral port
 * (so nothing collides), and `address()` reports the lie until the next
 * `listen`. `portLies.failWith` makes every `listen` fail instead, the way
 * the OS refuses a bind (EACCES, EADDRINUSE): no port is bound and the server
 * emits "error" on a later tick. Use it from a test file:
 *
 *   vi.mock("node:http", async (orig) =>
 *     (await import("../helpers/lying-ports.js")).lyingHttp(await orig()));
 */
import type { Server } from "node:http";

export const portLies = {
  /** Port reported for each next `listen`, one entry per call. */
  queue: [] as number[],
  /** When set, every `listen` reports this port. */
  always: null as number | null,
  /** When set, every `listen` binds nothing and the server emits an error with this code. */
  failWith: null as string | null,
  /** Every server created through the wrapped `createServer`. */
  servers: [] as Server[],
  /** How many times `listen` was called, across all servers. */
  listens: 0,
};

export function resetPortLies(): void {
  portLies.queue = [];
  portLies.always = null;
  portLies.failWith = null;
  portLies.servers = [];
  portLies.listens = 0;
}

export async function closeLyingServers(): Promise<void> {
  for (const s of portLies.servers) {
    if (s.listening) await new Promise<void>((r) => s.close(() => r()));
  }
}

export function lyingHttp(real: typeof import("node:http")): typeof import("node:http") {
  const createServer = ((...args: Parameters<typeof real.createServer>) => {
    const server = real.createServer(...args);
    portLies.servers.push(server);
    let lie: number | undefined;
    const realListen = server.listen;
    const realAddress = server.address;
    server.listen = function (this: Server, ...a: unknown[]) {
      portLies.listens += 1;
      const code = portLies.failWith;
      if (code !== null) {
        const err = Object.assign(new Error(`listen ${code}: synthetic refusal`), { code, syscall: "listen" });
        process.nextTick(() => this.emit("error", err));
        return this;
      }
      lie = portLies.always ?? portLies.queue.shift();
      return (realListen as (...x: unknown[]) => Server).apply(this, a);
    } as Server["listen"];
    server.address = function (this: Server) {
      const addr = realAddress.call(this);
      return lie !== undefined && addr && typeof addr === "object" ? { ...addr, port: lie } : addr;
    };
    return server;
  }) as typeof real.createServer;
  return { ...real, default: { ...real, createServer }, createServer } as typeof import("node:http");
}
