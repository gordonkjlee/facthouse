import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOCKUP } from "../../src/identity.js";
import {
  LISTING_SURFACES,
  formatListingWalk,
} from "../../src/cli/listings.js";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

describe("listing surfaces — one inventory", () => {
  it("lockup is npm and server.json description", () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      description: string;
    };
    const server = JSON.parse(readFileSync(path.join(ROOT, "server.json"), "utf8")) as {
      description: string;
    };
    const approved =
      "Neuroscience-inspired memory that learns your facts as they evolve, across your AI agents.";
    const rejected = "A local memory engine any AI tool can use.";
    expect(LOCKUP).toBe(approved);
    expect(LOCKUP.length).toBe(90);
    expect(LOCKUP.length).toBeLessThanOrEqual(100);
    expect(pkg.description).toBe(LOCKUP);
    expect(server.description).toBe(LOCKUP);
    expect(pkg.description).not.toBe(rejected);
    expect(server.description).not.toBe(rejected);
    expect(LOCKUP).not.toBe(rejected);
    const pages = readFileSync(
      path.join(ROOT, ".github/scripts/build_pages.py"),
      "utf8",
    );
    expect(pages).toContain("Neuroscience-inspired memory that learns");
    expect(pages).toContain("your facts as they evolve, across your AI agents.");
    expect(pages).not.toContain(rejected);
    expect(LOCKUP).toMatch(/across your AI agents/);
    expect(LOCKUP).not.toMatch(/you own the file/i);
    const pagesMeta = LISTING_SURFACES.find((s) => s.id === "pages-meta");
    expect(pagesMeta?.dump).toMatch(/SHORT_PITCH/);
    expect(pagesMeta?.dump).not.toMatch(/LOCKUP/);
    expect(pagesMeta?.sources).toEqual([".github/scripts/build_pages.py"]);
    const mcpservers = LISTING_SURFACES.find((s) => s.id === "mcpservers-org");
    expect(mcpservers?.dump).toMatch(/npx -y @facthouse\/mcp/);
    // The scrape still finds the server command; the terminal step is init.
    expect(mcpservers?.dump).toMatch(/facthouse init/);
    expect(mcpservers?.dump).toMatch(/installs the CLI globally/);
  });

  it("only Cursor Directory has a client overlay", () => {
    const cursor = LISTING_SURFACES.filter((s) => s.client === "cursor");
    expect(cursor.map((s) => s.id)).toEqual(["cursor-directory"]);
    expect(cursor[0]?.channel).toBe("generated-paste");
    expect(cursor[0]?.dump).toBe("node dist/cli/cursor-listing.js");
    for (const surface of LISTING_SURFACES) {
      if (surface.id === "cursor-directory") continue;
      expect(surface.client).toBe("any");
    }
  });

  it("ids are unique and every surface has a dump", () => {
    const ids = LISTING_SURFACES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const surface of LISTING_SURFACES) {
      expect(surface.dump.length).toBeGreaterThan(0);
      expect(surface.url).toMatch(/^https:\/\//);
      expect(surface.sources.length).toBeGreaterThan(0);
    }
  });

  it("walk dump names the lockup and the Cursor dump command", () => {
    const walk = formatListingWalk();
    expect(walk).toContain(LOCKUP);
    expect(walk).toContain("node dist/cli/cursor-listing.js");
    expect(walk).toContain("client=cursor");
    expect(walk).toMatch(/Do not paste Cursor setup/);
  });
});
