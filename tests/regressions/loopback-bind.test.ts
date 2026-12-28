/**
 * fix/web-form-port-flake — `bindLoopback`, the one way a loopback HTTP
 * server that a browser or fetch opens is bound: listen on 127.0.0.1:0 and,
 * while the port is one the Fetch standard blocks, close and listen again on
 * the same server, a bounded number of times.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeLyingServers, portLies, resetPortLies } from "../helpers/lying-ports.js";

vi.mock("node:http", async (orig) =>
  (await import("../helpers/lying-ports.js")).lyingHttp(await orig()),
);

const { createServer } = await import("node:http");
const { bindLoopback, LOOPBACK_BIND_ATTEMPTS } = await import("../../src/loopback.js");

function hello() {
  return createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("hello");
  });
}

afterEach(async () => {
  await closeLyingServers();
  resetPortLies();
});

describe("bindLoopback", () => {
  it("a good first port: one listen, that port", async () => {
    const server = hello();
    const port = await bindLoopback(server);
    expect(portLies.listens).toBe(1);
    expect(server.listening).toBe(true);
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(await res.text()).toBe("hello");
  });

  it("a bad first port: listens again on the same server and returns a port fetch opens", async () => {
    portLies.queue = [6000];
    const server = hello();
    const errorListeners = server.listenerCount("error");
    const port = await bindLoopback(server);
    expect(port).not.toBe(6000);
    // Each bind's own error listener is removed: none piles up per attempt.
    expect(server.listenerCount("error")).toBe(errorListeners);
    expect(portLies.listens).toBe(2);
    expect(portLies.servers).toEqual([server]);
    expect(server.listening).toBe(true);
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(await res.text()).toBe("hello");
  });

  it("gets past the longest run of bad ports, 6665–6669", async () => {
    portLies.queue = [6665, 6666, 6667, 6668, 6669];
    const server = hello();
    const errorListeners = server.listenerCount("error");
    const port = await bindLoopback(server);
    expect(portLies.listens).toBe(6);
    expect(server.listenerCount("error")).toBe(errorListeners);
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
  });

  it("a listen error that is not a bad port (EACCES, EADDRINUSE) rejects after one listen and leaves no error listener", async () => {
    for (const code of ["EACCES", "EADDRINUSE"]) {
      resetPortLies();
      portLies.failWith = code;
      const server = hello();
      const errorListeners = server.listenerCount("error");
      await expect(bindLoopback(server)).rejects.toMatchObject({ code });
      expect(portLies.listens, code).toBe(1);
      expect(server.listenerCount("error"), code).toBe(errorListeners);
      expect(server.listening, code).toBe(false);
    }
  });

  it("gives up after LOOPBACK_BIND_ATTEMPTS binds, more than the longest bad run, and leaves the server closed", async () => {
    expect(LOOPBACK_BIND_ATTEMPTS).toBeGreaterThanOrEqual(6);
    expect(LOOPBACK_BIND_ATTEMPTS).toBeLessThanOrEqual(10);
    portLies.always = 10080;
    const server = hello();
    const errorListeners = server.listenerCount("error");
    await expect(bindLoopback(server)).rejects.toThrow();
    expect(server.listenerCount("error")).toBe(errorListeners);
    expect(portLies.listens).toBe(LOOPBACK_BIND_ATTEMPTS);
    expect(server.listening).toBe(false);
  }, 10_000);
});
