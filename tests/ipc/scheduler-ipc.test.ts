import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  schedulerIpcPath,
  startNotifyListener,
  notifyServer,
  isServerListening,
  type NotifyListener,
} from "../../src/ipc/scheduler-ipc.js";
import type { NotifiableMoment } from "../../src/intelligence/steps.js";

let dir: string;
const listeners: NotifyListener[] = [];

/**
 * How long a test's `notifyServer` waits for the listener, which runs in this
 * same process. The listener calls onMoment before it ends the connection, and
 * `notifyServer` resolves true once that end arrives, so a delivered moment
 * has normally been received already: no sleep would help after it. Two
 * windows of the product's own can still lose a moment when this process's
 * event loop stalls, and no wait in a test can recover one: `notifyServer`'s
 * 500 ms default (the hook's budget; the tests give it longer and assert every
 * delivery) and the listener's 1 s idle timeout, which ends a connection it
 * has not read — `notifyServer` then reports it delivered (a stall over 1 s).
 */
const NOTIFY_WAIT_MS = 10_000;
const notify = (moment: NotifiableMoment) => notifyServer(dir, moment, NOTIFY_WAIT_MS);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "om-ipc-"));
});

afterEach(async () => {
  await Promise.all(listeners.map((l) => l.close()));
  listeners.length = 0;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe("notify IPC", () => {
  it("derives a stable path per data dir", () => {
    const a = schedulerIpcPath(dir);
    const b = schedulerIpcPath(dir);
    expect(a).toBe(b);
    const other = schedulerIpcPath(path.join(dir, "sub"));
    expect(other).not.toBe(a);
  });

  it("delivers a threshold moment from client to server", async () => {
    const received: NotifiableMoment[] = [];
    const listener = await startNotifyListener(dir, (moment) => {
      received.push(moment);
    });
    listeners.push(listener);
    expect(listener.bound).toBe(true);

    const ok = await notify("threshold");
    expect(ok).toBe(true);
    expect(received).toEqual(["threshold"]);
  });

  it("delivers compaction distinctly from threshold", async () => {
    const received: NotifiableMoment[] = [];
    const listener = await startNotifyListener(dir, (moment) => {
      received.push(moment);
    });
    listeners.push(listener);

    expect(await notify("compaction")).toBe(true);
    expect(await notify("threshold")).toBe(true);
    expect(await notify("compaction")).toBe(true);

    expect(received).toEqual(["compaction", "threshold", "compaction"]);
  });

  it("handles rapid successive moments without dropping any", async () => {
    const received: NotifiableMoment[] = [];
    const listener = await startNotifyListener(dir, (moment) => {
      received.push(moment);
    });
    listeners.push(listener);

    const N = 20;
    const delivered = await Promise.all(Array.from({ length: N }, () => notify("threshold")));
    expect(delivered.every((ok) => ok)).toBe(true);

    expect(received).toHaveLength(N);
    expect(received.every((m) => m === "threshold")).toBe(true);
  });

  it("notifyServer returns false when no server is listening", async () => {
    const ok = await notifyServer(dir, "threshold", 200);
    expect(ok).toBe(false);
  });

  it("isServerListening probes without delivering a moment", async () => {
    expect(await isServerListening(dir)).toBe(false);
    const received: NotifiableMoment[] = [];
    const listener = await startNotifyListener(dir, (moment) => {
      received.push(moment);
    });
    listeners.push(listener);
    expect(await isServerListening(dir)).toBe(true);
    // A moment sent after the probe, received in order: had the probe written
    // a byte, the listener would have read it before this later connection's.
    expect(await notify("compaction")).toBe(true);
    expect(received).toEqual(["compaction"]);
  });

  it("accepts the 0.25 bytes 't' and 'f' as threshold and compaction", async () => {
    const { createConnection } = await import("node:net");
    const received: NotifiableMoment[] = [];
    const listener = await startNotifyListener(dir, (moment) => {
      received.push(moment);
    });
    listeners.push(listener);
    const sendRaw = (byte: string) =>
      new Promise<void>((resolve) => {
        const c = createConnection(schedulerIpcPath(dir));
        c.once("connect", () => c.write(byte, () => c.end()));
        c.once("close", () => resolve());
        c.once("error", () => resolve());
      });
    // sendRaw settles when the connection has closed, which the listener does
    // only after onMoment returned.
    await sendRaw("t");
    await sendRaw("f");
    expect(received).toEqual(["threshold", "compaction"]);
  });

  it("detects a concurrent listener on the same data dir", async () => {
    const first = await startNotifyListener(dir, () => {});
    listeners.push(first);
    expect(first.bound).toBe(true);

    const second = await startNotifyListener(dir, () => {});
    listeners.push(second);
    expect(second.bound).toBe(false);
  });

  it("close waits until the bind is gone so the next listen can succeed", async () => {
    const first = await startNotifyListener(dir, () => {});
    expect(first.bound).toBe(true);
    expect(await isServerListening(dir)).toBe(true);
    await first.close();
    expect(first.bound).toBe(false);
    expect(await isServerListening(dir)).toBe(false);

    const again = await startNotifyListener(dir, () => {});
    listeners.push(again);
    expect(again.bound).toBe(true);
  });

  it("survives an onMoment callback that throws", async () => {
    let callCount = 0;
    const listener = await startNotifyListener(dir, () => {
      callCount++;
      throw new Error("boom");
    });
    listeners.push(listener);

    expect(await notify("threshold")).toBe(true);
    expect(await notify("threshold")).toBe(true);

    expect(callCount).toBe(2);
    // Listener should still be bound and usable.
    expect(listener.bound).toBe(true);
  });
});
