/**
 * Credentials and model-host URLs. Two jobs, two functions:
 *
 * - `requestUrl` decides where a request goes and what is saved. It removes
 *   a user name and password exactly as the URL parser reads them (they are
 *   not supported: the runtime's fetch refuses such a URL) and changes
 *   nothing else, so a request never goes to a different host than the
 *   parser would choose, and a URL without credentials is left byte for byte.
 * - `displayUrl` is for printing a configured URL. It hides everything up to
 *   the last "@", so nothing that might be a password is ever shown; an
 *   unusual "@" in a path is over-hidden in print, never in a request.
 *
 * `withoutCredentials` is a narrow guard for text Facthouse did not build
 * (details an older release stored, a third party's error text).
 */

import { LOG_PREFIX } from "./identity.js";

let warned = false;

/** Tests only: let the once-per-process warning print again. */
export function resetUrlCredentialWarning(): void {
  warned = false;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * The URL a request goes to (or that is saved): the user information the URL
 * parser reads (`scheme://` + the text up to the first "/", "?" or "#", and
 * "\\" for http and https, through its last "@") removed, nothing else
 * touched. A URL that does not parse is returned unchanged (it fails as it
 * would anyway). Warns once per process, never with the secret, only when it
 * actually removed something.
 */
export function requestUrl(url: string): string {
  if (!url.includes("@") || !URL.canParse(url)) return url;
  const parsed = new URL(url);
  if (parsed.username === "" && parsed.password === "") return url;
  const scheme = SCHEME.exec(url)?.[0];
  if (scheme === undefined) return url;
  const rest = url.slice(scheme.length);
  const special = /^(https?|wss?|ftp|file):\/\//i.test(scheme);
  const end = rest.search(special ? /[/?#\\]/ : /[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const at = authority.lastIndexOf("@");
  if (at === -1) return url;
  if (!warned) {
    warned = true;
    console.error(
      `${LOG_PREFIX} A user name and password in a model-host URL are not supported and were ignored.`,
    );
  }
  return scheme + rest.slice(at + 1);
}

/**
 * A configured URL fit to print: with an "@" anywhere, everything after the
 * scheme's "://" (or from the start) through the LAST "@" is hidden.
 */
export function displayUrl(url: string): string {
  const at = url.lastIndexOf("@");
  if (at === -1) return url;
  const scheme = SCHEME.exec(url)?.[0] ?? "";
  return at < scheme.length ? url : scheme + url.slice(at + 1);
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
 * Text Facthouse did not build (an older stored detail, a third party's
 * error) with the user information of any URL in it removed. `urls`: the
 * configured URLs the text may quote, replaced by `displayUrl` first.
 * Known over-redaction: free text shaped `a:b@c` (e.g. `10:30@host`) loses
 * `a:b@`; a numeric user name or password makes that shape ambiguous.
 */
export function withoutCredentials(text: string, urls: readonly string[] = []): string {
  let out = text;
  // The URLs the text was built from, as configured, first: their display form
  // hides even a password the patterns below cannot see (a space in it).
  for (const url of [...urls].filter((u) => u.includes("@")).sort((x, y) => y.length - x.length)) {
    out = out.split(url).join(displayUrl(url));
  }
  return out
    .replace(SCHEME_USERINFO, "$1")
    .replace(USER_PASSWORD, (_m, scheme: string | undefined) => scheme ?? "");
}
