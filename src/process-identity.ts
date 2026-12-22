/**
 * Which process wrote an entry, and whether it is still running.
 *
 * A process id means something only inside the pid namespace that issued it.
 * A WSL process and a Windows process can share a hostname, and a container
 * sharing a home folder has its own pid namespace, so a pid is judged only
 * when the entry's machine identity equals this process's. Anything else is
 * judged by the age of its own heartbeat.
 *
 * Pids are reused (Windows reissues one within seconds), so "gone" is a
 * reliable answer and "alive" may be a stranger: a caller that frees work on
 * "gone" frees it at once; a reused pid holds it only until its heartbeat ages.
 */

import { createHash } from "node:crypto";
import { readlinkSync } from "node:fs";
import { hostname } from "node:os";

let cached: string | null = null;

/** The pid namespace on Linux (`pid:[4026531836]`), empty elsewhere. */
function pidNamespace(): string {
  if (process.platform !== "linux") return "";
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return "";
  }
}

/**
 * This process's machine identity: the first 8 hex of sha256 over platform,
 * hostname and pid namespace. Two processes with the same identity read each
 * other's pids correctly.
 */
export function machineIdentity(): string {
  if (cached === null) {
    cached = createHash("sha256")
      .update(`${process.platform}\u0000${hostname()}\u0000${pidNamespace()}`)
      .digest("hex")
      .slice(0, 8);
  }
  return cached;
}

/**
 * Whether a process with this id is running here. ESRCH is gone; EPERM (it
 * exists, owned by someone else) and any other answer count as alive.
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
