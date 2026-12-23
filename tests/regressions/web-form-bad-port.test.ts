/**
 * fix/web-form-port-flake — the `init --web` / `settings --web` form server
 * listens on port 0, and where the OS hands out dynamic ports from 1024
 * (Windows does, in sequence) it can be given a port that browsers and
 * Node's fetch refuse as unsafe (the Fetch standard's "bad port" list: 6000,
 * 6665–6669, 10080, …). The printed URL then cannot be opened, and
 * `tests/cli/web.test.ts` fails with "fetch failed … bad port".
 *
 * `node:http` is wrapped (tests/helpers/lying-ports.ts) so each `listen`
 * call can report a chosen port; what the form server does with it is the
 * behaviour under test.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeLyingServers, portLies, resetPortLies } from "../helpers/lying-ports.js";

vi.mock("node:http", async (orig) =>
  (await import("../helpers/lying-ports.js")).lyingHttp(await orig()),
);

const { listenLoopback } = await import("../../src/cli/web.js");

function opts() {
  return {
    token: "t",
    title: "Facthouse",
    html: "<p>ok</p>",
    onPost: () => ({ status: 200, body: "<p>saved</p>", done: true }),
  };
}

const listening = () => portLies.servers.filter((s) => s.listening);

afterEach(async () => {
  await closeLyingServers();
  resetPortLies();
});

describe("form server and the Fetch standard's bad ports", () => {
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
      portLies.queue = [bad];
      const handle = await listenLoopback(opts());
      try {
        // The printed URL is what a person (or the suite) opens: it must open.
        const get = await fetch(handle.url);
        expect(get.status).toBe(200);
        expect(await get.text()).toContain("ok");
        expect(handle.port).not.toBe(bad);
        expect(handle.url).not.toContain(`:${bad}/`);
        expect(portLies.listens).toBeGreaterThanOrEqual(2);
      } finally {
        await handle.close();
      }
      // The refused bind is not left listening beside the kept one.
      expect(listening()).toEqual([]);
    });
  }

  it("after a rebind, a save from the printed URL's origin is accepted and closes the form", async () => {
    portLies.queue = [6000];
    const handle = await listenLoopback(opts());
    const origin = new URL(handle.url).origin;
    expect(origin).not.toContain(":6000");
    const res = await fetch(handle.url, {
      method: "POST",
      headers: { Origin: origin, "content-type": "application/x-www-form-urlencoded" },
      body: "capture=record",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("saved");
    await handle.finished;
    // The save closed the server it was served from, and nothing else listens.
    expect(listening()).toEqual([]);
  });

  it("gets past the longest run of bad ports (6665–6669, handed out in sequence)", async () => {
    portLies.queue = [6665, 6666, 6667, 6668, 6669];
    const handle = await listenLoopback(opts());
    try {
      const get = await fetch(handle.url);
      expect(get.status).toBe(200);
      expect(portLies.listens).toBe(6);
    } finally {
      await handle.close();
    }
    expect(listening()).toEqual([]);
  });

  it("gives up after a bounded number of binds (more than the longest bad run), with an error, and leaves nothing listening", async () => {
    portLies.always = 6667;
    await expect(listenLoopback(opts())).rejects.toThrow();
    expect(portLies.listens).toBeGreaterThanOrEqual(6);
    expect(portLies.listens).toBeLessThanOrEqual(10);
    expect(listening()).toEqual([]);
  }, 10_000);
});
