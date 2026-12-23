/**
 * fix/web-form-port-flake — the `init --web` / `settings --web` form server
 * listens on port 0, and where the OS hands out dynamic ports from 1024
 * (Windows does) it can be given a port that browsers and Node's fetch refuse
 * as unsafe (the Fetch spec's "bad port" list: 6000, 6665–6669, 10080, …).
 * The printed URL then cannot be opened, and `tests/cli/web.test.ts` fails
 * with "fetch failed … bad port".
 *
 * The OS choice is luck, so these tests make it deterministic: `node:http`
 * is wrapped so that `server.address()` reports a bad port for the first
 * binds (the socket itself still binds an ephemeral port, so nothing
 * collides). What the form server does with that reported port is the
 * behaviour under test.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";

const state = vi.hoisted(() => ({
  /** Ports `address()` reports for the next binds, one per server. */
  lies: [] as number[],
  /** When set, every bind reports this port. */
  always: null as number | null,
  servers: [] as Server[],
}));

vi.mock("node:http", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:http")>();
  const createServer = ((...args: Parameters<typeof real.createServer>) => {
    const server = real.createServer(...args);
    state.servers.push(server);
    const lie = state.always ?? state.lies.shift();
    if (lie !== undefined) {
      const address = server.address.bind(server);
      server.address = () => {
        const a = address();
        return a && typeof a === "object" ? { ...a, port: lie } : a;
      };
    }
    return server;
  }) as typeof real.createServer;
  return { ...real, default: { ...real, createServer }, createServer };
});

const { listenLoopback } = await import("../../src/cli/web.js");

function opts() {
  return {
    token: "t",
    title: "Facthouse",
    html: "<p>ok</p>",
    onPost: () => ({ status: 200, body: "<p>saved</p>", done: true }),
  };
}

afterEach(async () => {
  state.lies = [];
  state.always = null;
  for (const s of state.servers) {
    if (s.listening) await new Promise<void>((r) => s.close(() => r()));
  }
  state.servers = [];
});

describe("form server and the Fetch spec's bad ports", () => {
  it("control: Node's fetch refuses a bad port before connecting (the flake's message)", async () => {
    const err = await fetch("http://127.0.0.1:6000/").then(
      () => null,
      (e: unknown) => e as Error & { cause?: Error },
    );
    expect(err).not.toBeNull();
    expect(String(err!.cause?.message ?? err!.cause)).toMatch(/bad port/);
  });

  for (const bad of [6000, 6666, 10080]) {
    it(`never prints a URL on bad port ${bad}: binds again and the URL opens`, async () => {
      state.lies = [bad];
      const handle = await listenLoopback(opts());
      try {
        // The printed URL is what a person (or the suite) opens: it must open.
        const get = await fetch(handle.url);
        expect(get.status).toBe(200);
        expect(await get.text()).toContain("ok");
        expect(handle.port).not.toBe(bad);
        expect(handle.url).not.toContain(`:${bad}/`);
      } finally {
        await handle.close();
      }
      // The refused bind is closed, not left listening beside the real one.
      expect(state.servers.length).toBeGreaterThanOrEqual(2);
      expect(state.servers.filter((s) => s.listening)).toEqual([]);
    });
  }

  it("gives up after a bounded number of binds, with an error, and leaves nothing listening", async () => {
    state.always = 6667;
    await expect(listenLoopback(opts())).rejects.toThrow();
    expect(state.servers.length).toBeGreaterThanOrEqual(2);
    expect(state.servers.length).toBeLessThanOrEqual(10);
    expect(state.servers.filter((s) => s.listening)).toEqual([]);
  }, 10_000);
});
