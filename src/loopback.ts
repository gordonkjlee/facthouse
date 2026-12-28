/**
 * Binding a loopback HTTP server that a browser or `fetch` will open.
 *
 * `listen(0)` takes whatever port the OS hands out. Where the dynamic range
 * starts at 1024 (Windows), that can be a port browsers and Node's fetch
 * refuse as unsafe, so a printed URL would not open. Every loopback HTTP
 * server binds through `bindLoopback`, which listens again on such a port.
 */
import type { Server } from "node:net";

/**
 * The Fetch standard's "bad ports": a fetch or navigation to one is blocked
 * (https://fetch.spec.whatwg.org/#port-blocking). Node's fetch enforces this
 * list; Chrome and Firefox block it too (Chrome allows 4190 and 6679, so the
 * list is a safe superset).
 */
export const FETCH_BAD_PORTS: ReadonlySet<number> = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679,
  6697, 10080,
]);

export function isFetchBadPort(port: number): boolean {
  return FETCH_BAD_PORTS.has(port);
}

/**
 * Windows hands out `listen(0)` ports in sequence, so after one bad port the
 * next binds are its neighbours. The longest run of bad ports a bind can be
 * given is 6665–6669 (five); every other bad port at or above 1024 has at
 * most one bad neighbour. Ten binds clear that run with room for another
 * process taking a port in between.
 */
export const LOOPBACK_BIND_ATTEMPTS = 10;

function listenOnce(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", onError);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("loopback listen did not bind a port"));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/**
 * Listen on 127.0.0.1 at a port a browser and fetch will open, on this one
 * server; returns that port. A bad port is closed and the same server listens
 * again (the check and the close run before the loop can accept a
 * connection). After `LOOPBACK_BIND_ATTEMPTS` bad ports the server is left
 * closed and this throws.
 */
export async function bindLoopback(server: Server): Promise<number> {
  for (let attempt = 0; attempt < LOOPBACK_BIND_ATTEMPTS; attempt += 1) {
    const port = await listenOnce(server);
    if (!isFetchBadPort(port)) return port;
    await closeServer(server);
  }
  throw new Error(
    `Could not open a local port that a browser will accept after ${LOOPBACK_BIND_ATTEMPTS} tries.`,
  );
}
