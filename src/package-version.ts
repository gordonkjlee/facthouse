/**
 * Package version of the answering binary. The one definition: MCP
 * `serverInfo`, `get_stats` / `stats`, the MCP snippet pin, `inspect --json`,
 * `--version` and doctor all read it here.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The installed package folder (the one holding package.json). */
export function packageRoot(): string {
  return fileURLToPath(new URL("..", import.meta.url));
}

export function packageVersion(): string | null {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
    );
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}
