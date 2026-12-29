/**
 * StdioServers.closeAll waits only for children that exist: a connect that
 * never started a child must not leave closeAll waiting for a close that
 * cannot come. No Facthouse server is started here.
 */
import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServers } from "./stdio-servers.js";

/** Ceiling on a wait that must not hang: a hang fails here, not at the hook timeout. */
const CEILING_MS = 5_000;
const within = <T>(p: Promise<T>): Promise<T | "timeout"> =>
  Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), CEILING_MS).unref())]);

const client = () => new Client({ name: "stdio-servers", version: "1.0.0" }, { capabilities: {} });

describe("StdioServers.closeAll", () => {
  it("settles when the spawn throws inside start (no child)", async () => {
    const servers = new StdioServers();
    // A NUL in an argument makes spawn throw synchronously inside start().
    const transport = new StdioClientTransport({ command: process.execPath, args: ["a\u0000b"], stderr: "ignore" });
    // Precondition: start() was reached and refused, with no child behind it.
    await expect(servers.connect(client(), transport)).rejects.toThrow(/null bytes/);
    expect(transport.pid).toBeNull();
    expect(await within(servers.closeAll().then(() => "closed" as const))).toBe("closed");
  });

  it("settles when the spawn fails (no such command)", async () => {
    const servers = new StdioServers();
    const transport = new StdioClientTransport({ command: "facthouse-no-such-command", stderr: "ignore" });
    await expect(servers.connect(client(), transport)).rejects.toThrow();
    expect(await within(servers.closeAll().then(() => "closed" as const))).toBe("closed");
  });

  it("settles when connect refuses before start (client already connected)", async () => {
    const servers = new StdioServers();
    const c = client();
    // A child that never answers the handshake and leaves when its stdin ends.
    const first = servers
      .connect(
        c,
        new StdioClientTransport({
          command: process.execPath,
          args: ["-e", "process.stdin.on('end', () => process.exit(0)); process.stdin.resume();"],
          stderr: "ignore",
        }),
      )
      .catch(() => undefined);
    // The client holds its first transport, so a second connect is refused before it starts one.
    await expect(
      servers.connect(c, new StdioClientTransport({ command: process.execPath, args: ["-e", ""], stderr: "ignore" })),
    ).rejects.toThrow(/Already connected/);
    expect(await within(servers.closeAll().then(() => "closed" as const))).toBe("closed");
    await first;
  });
});
