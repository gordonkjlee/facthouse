/**
 * Credentials out of anything Facthouse prints or stores: one definition for
 * a URL (`printableUrl`) and for text that may quote one (`withoutCredentials`).
 */

/**
 * A base URL fit to print: any user name and password in it are removed, and
 * the rest is printed as written (no normalising, no added "/").
 *
 * A URL that parses (`scheme://…`) keeps the parser's reading: the
 * credentials end at the last "@" before the first "/", "?" or "#" ("\\" too,
 * for http and https), so a raw "@" inside a password is handled. Anything
 * else that holds an "@" (no scheme, or a password with a raw "/", "?" or "#",
 * which no parser accepts) loses everything up to its last "@", keeping a
 * leading `scheme://`. Without an "@" it is returned as it is.
 */
export function printableUrl(baseUrl: string): string {
  if (!baseUrl.includes("@")) return baseUrl;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(baseUrl)?.[0] ?? "";
  const parses = scheme !== "" && URL.canParse(baseUrl);
  const rest = baseUrl.slice(scheme.length);
  if (parses) {
    const special = /^(https?|wss?|ftp|file):\/\//i.test(scheme);
    const end = rest.search(special ? /[/?#\\]/ : /[/?#]/);
    const authority = end === -1 ? rest : rest.slice(0, end);
    const at = authority.lastIndexOf("@");
    return at === -1 ? baseUrl : scheme + rest.slice(at + 1);
  }
  return scheme + rest.slice(rest.lastIndexOf("@") + 1);
}

/**
 * Text (an error message, a log line, a stored detail) with credentials
 * removed. First every literal URL given (the request URL, the configured
 * base URL) is replaced by its printable form, which also covers a password
 * with a space or tab; then every `scheme://` URL in the text; then any other
 * word holding an "@" (a URL with no scheme, or what an older Facthouse
 * stored after cutting a password at its first "@").
 */
export function withoutCredentials(text: string, urls: readonly string[] = []): string {
  let out = text;
  for (const url of [...urls].filter((u) => u.includes("@")).sort((x, y) => y.length - x.length)) {
    out = out.split(url).join(printableUrl(url));
  }
  out = out.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, (m) => printableUrl(m));
  return out.replace(/\S*@\S*/g, (m) => printableUrl(m));
}
