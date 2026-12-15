/**
 * Credentials out of model-host URLs, at the source.
 *
 * A user name and password in a model-host URL (`intelligence.http.base_url`,
 * the Ollama embedding host) are not supported: Node's fetch refuses such a
 * URL, so nothing that worked stops working when they are dropped. They are
 * removed once, where the URL is read or typed (`withoutUrlCredentials`), so
 * every request, message, stored detail and doctor field is built from a
 * credential-free URL, and printing needs no guessing.
 *
 * `withoutCredentials` is only a narrow guard for text Facthouse did not
 * build from a clean URL: details an older release stored, and a third
 * party's error text.
 */

import { LOG_PREFIX } from "./identity.js";

let warned = false;

/** Tests only: let the once-per-process warning print again. */
export function resetUrlCredentialWarning(): void {
  warned = false;
}

/**
 * The URL without its user name and password. For one configured URL the rule
 * is unambiguous: with an "@" in it, everything between the scheme's "://"
 * (or the start, with no scheme) and the LAST "@" is the user information,
 * and goes. Warns once per process (never with the secret) when it removes
 * anything.
 */
export function withoutUrlCredentials(url: string): string {
  const at = url.lastIndexOf("@");
  if (at === -1) return url;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(url)?.[0] ?? "";
  if (at < scheme.length) return url;
  if (!warned) {
    warned = true;
    console.error(
      `${LOG_PREFIX} A user name and password in a model-host URL are not supported and were ignored.`,
    );
  }
  return scheme + url.slice(at + 1);
}

/**
 * `scheme://user…@` where the user information ends before the first "/"
 * (any "@" before the path is user information), or `user:password@` with
 * or without a scheme, where a ":" comes before the "@" inside one word (a
 * ":" right before "//" is a scheme, not a password). A word with no ":"
 * before its "@" (a model id such as `name@20250514`, an email address) and
 * an "@" after a URL's path are never touched.
 */
const SCHEME_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi;
const USER_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/)?[^\s:/?#@()<>"'[\]]+:(?!\/\/)[^\s@]*@(?=\S)/gi;

/**
 * Text Facthouse did not build from a clean URL (an older stored detail, a
 * third party's error) with the user information of any URL in it removed.
 */
export function withoutCredentials(text: string): string {
  return text
    .replace(SCHEME_USERINFO, "$1")
    .replace(USER_PASSWORD, (_m, scheme: string | undefined) => scheme ?? "");
}
