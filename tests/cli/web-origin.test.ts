/**
 * What a real browser sends to the `--web` loopback pages, not what a test
 * would write by hand.
 *
 * Measured in Chrome 158 against the served init page: under
 * `<meta name="referrer" content="no-referrer">` the form POST carries
 * `Origin: null` (and no Referer); with the meta removed, or set to
 * `same-origin` / `strict-origin`, it carries `Origin: http://127.0.0.1:<port>`.
 * That is the Fetch spec's origin serialisation: a non-CORS request whose
 * referrer policy is `no-referrer` serialises its origin as `null`.
 */
import { describe, it, expect } from "vitest";
import { request } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  listenLoopback,
  renderInitWebHtml,
  renderSettingsWebHtml,
  INIT_WEB_TITLE,
  SETTINGS_WEB_TITLE,
} from "../../src/cli/web.js";
import { SHIPPED_MORE_SHOWN, patchConfigDocument } from "../../src/cli/init-knobs.js";
import { CLI_DEFAULT_INTEGRATE_MODEL, CLI_DEFAULT_MODEL } from "../../src/types/config.js";
import { loadConfig } from "../../src/config.js";

const TOKEN = "test-token";

/** The page's referrer policy as a browser reads it (meta wins over the default). */
function referrerPolicyOf(html: string): string {
  const m = html.match(/<meta\s+name="referrer"\s+content="([^"]*)"/i);
  return m ? m[1]!.trim().toLowerCase() : "strict-origin-when-cross-origin";
}

/** Fetch spec "serialising a request origin" for a same-origin form POST (navigate, no CORS). */
function originAChromeFormPostSends(html: string, port: number): string {
  return referrerPolicyOf(html) === "no-referrer" ? "null" : `http://127.0.0.1:${port}`;
}

function rawPost(
  port: number,
  headers: Record<string, string>,
  body = "capture=record",
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: `/?token=${encodeURIComponent(TOKEN)}`,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(Buffer.byteLength(body)),
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function withPage(
  html: string,
  title: string,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const handle = await listenLoopback({
    token: TOKEN,
    title,
    html,
    onPost: () => ({ status: 200, body: "<p>saved</p>", done: true }),
  });
  try {
    await run(handle.port);
  } finally {
    await handle.close();
  }
}

const initHtml = () =>
  renderInitWebHtml({
    token: TOKEN,
    dataDir: "C:/Users/alex/.facthouse",
    processCwd: "C:/dev/app",
    homeDefaults: { "claude-code": "~/.claude", cursor: "~/.cursor", grok: "~/.grok" },
    exists: () => false,
  });
const settingsHtml = () => renderSettingsWebHtml({ token: TOKEN, shown: SHIPPED_MORE_SHOWN });

describe("--web form POST from a real browser", () => {
  for (const [name, html, title] of [
    ["init --web", initHtml, INIT_WEB_TITLE],
    ["settings --web", settingsHtml, SETTINGS_WEB_TITLE],
  ] as const) {
    it(`${name}: the Origin a browser sends from the served page is accepted`, async () => {
      const page = html();
      await withPage(page, title, async (port) => {
        const origin = originAChromeFormPostSends(page, port);
        expect(await rawPost(port, { origin, host: `127.0.0.1:${port}` })).toBe(200);
      });
    });

    it(`${name}: the page does not send its tokened URL to another origin`, () => {
      // The token rides in the page URL; a policy that sends the full URL
      // cross-origin would hand it to any other site the page reached.
      expect(["unsafe-url", "no-referrer-when-downgrade"]).not.toContain(
        referrerPolicyOf(html()),
      );
    });
  }

  it("a POST with no Origin header, the right token and a loopback Host is accepted", async () => {
    await withPage(initHtml(), INIT_WEB_TITLE, async (port) => {
      expect(await rawPost(port, { host: `127.0.0.1:${port}` })).toBe(200);
    });
  });

  // Guards: these hold before and after the fix.
  it("a literal Origin: null is still refused (sandboxed frames, file:// pages)", async () => {
    await withPage(initHtml(), INIT_WEB_TITLE, async (port) => {
      expect(await rawPost(port, { origin: "null", host: `127.0.0.1:${port}` })).toBe(403);
    });
  });

  it("no Origin with a non-loopback Host (DNS rebinding) is refused", async () => {
    await withPage(initHtml(), INIT_WEB_TITLE, async (port) => {
      expect(await rawPost(port, { host: `rebind.example:${port}` })).toBe(403);
    });
  });

  it("a cross-site Origin is refused even with the token", async () => {
    await withPage(initHtml(), INIT_WEB_TITLE, async (port) => {
      expect(
        await rawPost(port, { origin: "http://example.com", host: `127.0.0.1:${port}` }),
      ).toBe(403);
    });
  });
});

describe("--web model placeholders name the shipped defaults", () => {
  it("init's Extract and Integrate model placeholders are the defaults a blank keeps", () => {
    const page = initHtml();
    const placeholder = (name: string) =>
      page.match(new RegExp(`name="${name}"[^>]*placeholder="([^"]*)"`))?.[1];
    expect(placeholder("cliModel")).toBe(CLI_DEFAULT_MODEL);
    expect(placeholder("cliIntegrateModel")).toBe(CLI_DEFAULT_INTEGRATE_MODEL);
  });
});

describe("an integrate model equal to the extract model is kept", () => {
  it("patching integrate to the extract model still loads that model", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "fh-integrate-model-"));
    try {
      const { next } = patchConfigDocument(
        { intelligence: { cli: { model: CLI_DEFAULT_MODEL, integrate_model: CLI_DEFAULT_INTEGRATE_MODEL } } },
        { cliIntegrateModel: CLI_DEFAULT_MODEL },
      );
      writeFileSync(path.join(dir, "config.json"), JSON.stringify(next));
      expect(CLI_DEFAULT_MODEL).not.toBe(CLI_DEFAULT_INTEGRATE_MODEL);
      expect(loadConfig(dir).intelligence.cli?.integrate_model).toBe(CLI_DEFAULT_MODEL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
