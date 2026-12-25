/**
 * fix/web-form-port-flake — one definition of the ports a browser and Node's
 * fetch refuse ("bad ports", Fetch standard § port blocking), and every
 * loopback HTTP server goes through the one bind helper that avoids them.
 *
 * The source scans read the TypeScript syntax tree, not text, so a comment,
 * a string holding "/*", or a variable name cannot hide or fake a call.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import ts from "typescript";
import { FETCH_BAD_PORTS, isFetchBadPort } from "../../src/loopback.js";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

// The ports at or above 1024 on the Fetch standard's bad-port list — the only
// ones an ephemeral bind can be handed (Windows hands out from 1024).
// https://fetch.spec.whatwg.org/#port-blocking
const SPEC_HIGH = [
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665,
  6666, 6667, 6668, 6669, 6679, 6697, 10080,
];

/** The only src files that may call `.listen(`: the bind helper and the IPC pipe. */
const SRC_LISTEN_ALLOWED = ["src/loopback.ts", "src/ipc/scheduler-ipc.ts"];
/** The only test file that may call `.listen(` freely: the port-lying wrapper. */
const TEST_LISTEN_EXEMPT = ["tests/helpers/lying-ports.ts"];

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
  );
}

const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");

function parse(name: string, text: string): ts.SourceFile {
  return ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function each(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((c) => each(c, visit));
}

function unwrap(e: ts.Expression): ts.Expression {
  let x = e;
  for (;;) {
    if (ts.isAwaitExpression(x) || ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x) || ts.isSatisfiesExpression(x)) {
      x = x.expression;
    } else {
      return x;
    }
  }
}

/** The called name: `f()`, `o.f()`, and `o["f"]()` (a literal key) all name `f`. */
function calleeName(call: ts.CallExpression): string | null {
  const c = unwrap(call.expression);
  if (ts.isIdentifier(c)) return c.text;
  if (ts.isPropertyAccessExpression(c)) return c.name.text;
  if (ts.isElementAccessExpression(c)) {
    const key = unwrap(c.argumentExpression);
    if (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) return key.text;
  }
  return null;
}

/** The name a member access reads: `o.f` and `o["f"]` name `f`; a computed key (`o[k]`) names anything (null). */
function memberName(e: ts.Expression): string | null | undefined {
  const x = unwrap(e);
  if (ts.isPropertyAccessExpression(x)) return x.name.text;
  if (ts.isElementAccessExpression(x)) {
    const key = unwrap(x.argumentExpression);
    return ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key) ? key.text : null;
  }
  return undefined; // not a member access
}

/** The object a member access reads from (`o` in `o.f` / `o["f"]`). */
function memberOwner(e: ts.Expression): ts.Expression {
  const x = unwrap(e) as ts.PropertyAccessExpression | ts.ElementAccessExpression;
  return x.expression;
}

/** Is `n` a non-import declaration of `name` (variable, parameter, function, class, or a destructured name)? */
function declares(n: ts.Node, name: string): boolean {
  return (
    (ts.isVariableDeclaration(n) ||
      ts.isParameter(n) ||
      ts.isFunctionDeclaration(n) ||
      ts.isClassDeclaration(n) ||
      ts.isBindingElement(n)) &&
    n.name !== undefined &&
    ts.isIdentifier(n.name) &&
    n.name.text === name
  );
}

/** Does a declaration of `name` other than an import reach `at` (a local that shadows an import)? */
function shadowed(name: string, at: ts.Node): boolean {
  const sf = at.getSourceFile();
  let found = false;
  each(sf, (n) => {
    if (found || !declares(n, name)) return;
    const scope = ts.isParameter(n) ? n.parent : scopeOf(n);
    if (at.getStart(sf) >= scope.getStart(sf) && at.getEnd() <= scope.getEnd()) found = true;
  });
  return found;
}

/**
 * Is this `join(...)` / `resolve(...)` node:path's? The module bound by a
 * default or namespace import (`path.join`, `path.posix.join`), or a named
 * import of `join` / `resolve` (under any local name), not shadowed by a
 * local of the same name. Any other `join` or `resolve` (a Promise's, a local
 * function) could return a port.
 */
function isPathModuleCall(call: ts.CallExpression): boolean {
  const sf = call.getSourceFile();
  const modules = new Set<string>();
  const named = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!/^(node:)?path(\/(posix|win32))?$/.test(st.moduleSpecifier.text)) continue;
    const clause = st.importClause;
    if (!clause) continue;
    if (clause.name) modules.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) modules.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (imported === "join" || imported === "resolve") named.add(el.name.text);
        if (imported === "posix" || imported === "win32") modules.add(el.name.text);
      }
    }
  }
  const c = unwrap(call.expression);
  if (ts.isIdentifier(c)) return named.has(c.text) && !shadowed(c.text, call);
  if (ts.isPropertyAccessExpression(c)) {
    if (c.name.text !== "join" && c.name.text !== "resolve") return false;
    let owner = unwrap(c.expression);
    if (ts.isPropertyAccessExpression(owner) && (owner.name.text === "posix" || owner.name.text === "win32")) {
      owner = unwrap(owner.expression);
    }
    return ts.isIdentifier(owner) && modules.has(owner.text) && !shadowed(owner.text, call);
  }
  return false;
}

/**
 * A string that names a pipe or socket path. Node's net reads a string as a
 * TCP port when `Number(s) >= 0` ("0", "0x0", "0e0", " +0 "), so a literal is
 * a pipe only when that test fails. A template's value is unknown: it counts
 * only when its fixed text holds a path separator, as every socket or pipe
 * path does (`\\.\pipe\…`, `/tmp/….sock`).
 */
function isPipeString(e: ts.Expression): boolean {
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return !(Number(e.text) >= 0);
  if (ts.isTemplateExpression(e)) {
    const text = e.head.text + e.templateSpans.map((s) => s.literal.text).join("");
    return /[\\/]/.test(text);
  }
  return false;
}

function isStringish(e: ts.Expression): boolean {
  return ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isTemplateExpression(e);
}

type ArgKind = "pipe" | "chosen-port" | "bad";

/** What a variable's initialiser holds: a pipe path, a port already chosen safely, or anything else. */
function initKind(init: ts.Expression | undefined): ArgKind {
  if (!init) return "bad";
  const e = unwrap(init);
  if (isStringish(e)) return isPipeString(e) ? "pipe" : "bad";
  if (ts.isCallExpression(e)) {
    const name = calleeName(e);
    if (name === "bindLoopback") return "chosen-port";
    if (isPathModuleCall(e)) return "pipe";
    if (name === "join" || name === "resolve") return "bad";
    // By name: a helper that builds a pipe path (`schedulerIpcPath`).
    if (name !== null && /Path$/.test(name)) return "pipe";
    return "bad";
  }
  // `(server.address() as AddressInfo).port` — the port a bind already chose.
  if (ts.isPropertyAccessExpression(e) && e.name.text === "port") {
    const inner = unwrap(e.expression);
    if (ts.isCallExpression(inner) && calleeName(inner) === "address") return "chosen-port";
  }
  return "bad";
}

/** The nearest function (or the file) a node is declared in: its scope here. */
function scopeOf(n: ts.Node): ts.Node {
  let p: ts.Node | undefined = n.parent;
  while (p && !ts.isFunctionLike(p) && !ts.isSourceFile(p)) p = p.parent;
  return p ?? n.getSourceFile();
}

function depth(n: ts.Node): number {
  let d = 0;
  for (let p = n.parent; p; p = p.parent) d += 1;
  return d;
}

/** Does an assignment target (`x`, `[x]`, `{ x }`, `{ k: x }`) write `name`? */
function writes(target: ts.Expression, name: string): "plain" | "pattern" | null {
  const t = unwrap(target);
  if (ts.isIdentifier(t)) return t.text === name ? "plain" : null;
  let hit = false;
  each(t, (n) => {
    if (ts.isIdentifier(n) && n.text === name && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) hit = true;
  });
  return hit ? "pattern" : null;
}

/**
 * The worst kind any later assignment to `name` inside `scope` gives it:
 * `x = <pipe path>` keeps a pipe a pipe; anything else (another value, a
 * compound operator, a destructuring) could put a port there.
 */
function reassignedKind(name: string, scope: ts.Node, sf: ts.SourceFile, kind: ArgKind): ArgKind {
  let worst = kind;
  each(scope, (n) => {
    if (
      !ts.isBinaryExpression(n) ||
      n.operatorToken.kind < ts.SyntaxKind.FirstAssignment ||
      n.operatorToken.kind > ts.SyntaxKind.LastAssignment
    ) {
      return;
    }
    // An assignment inside a nested function that declares its own `name` is another variable.
    for (let p: ts.Node | undefined = n.parent; p && p !== scope; p = p.parent) {
      if (ts.isFunctionLike(p) && p.getChildren(sf).some((c) => c !== n && containsDeclaration(c, name))) return;
    }
    const how = writes(n.left, name);
    if (how === null) return;
    const now = how === "plain" && n.operatorToken.kind === ts.SyntaxKind.EqualsToken ? initKind(n.right) : "bad";
    if (now !== worst) worst = "bad";
  });
  return worst;
}

/** Does `node` (not crossing into nested functions) declare `name`? */
function containsDeclaration(node: ts.Node, name: string): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (declares(n, name)) found = true;
    else if (!ts.isFunctionLike(n)) n.forEachChild(walk);
  };
  walk(node);
  return found;
}

/**
 * Classify the port argument of a listen call. An identifier resolves to its
 * nearest declaration in scope (the innermost function or the file that
 * declares it and holds the call); a parameter could hold anything, and so
 * could a variable assigned again after its declaration.
 */
function listenArgKind(arg: ts.Expression | undefined, call: ts.CallExpression, sf: ts.SourceFile): ArgKind {
  if (!arg) return "bad";
  const e = unwrap(arg);
  if (isStringish(e) || ts.isCallExpression(e)) return initKind(e);
  if (!ts.isIdentifier(e) || e.text === "undefined") return "bad";
  let best: { d: number; kind: ArgKind } | null = null;
  each(sf, (n) => {
    if (!declares(n, e.text) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) return;
    const scope = ts.isParameter(n) ? n.parent : scopeOf(n);
    if (call.getStart(sf) < scope.getStart(sf) || call.getEnd() > scope.getEnd()) return;
    // A parameter or a destructured name could hold anything.
    const declared: ArgKind = ts.isVariableDeclaration(n) ? initKind(n.initializer) : "bad";
    const kind = reassignedKind(e.text, scope, sf, declared);
    const d = depth(scope);
    if (!best || d > best.d) best = { d, kind };
    else if (d === best.d && kind === "bad") best = { d, kind };
  });
  return best ? (best as { kind: ArgKind }).kind : "bad";
}

interface Finding {
  line: number;
  what: string;
}

/**
 * Could a computed key in this file name `listen`? Yes when the file spells
 * "listen" in a string, or creates a server at all (a key can be built:
 * `"lis" + "ten"`).
 */
function mayNameListen(sf: ts.SourceFile): boolean {
  let found = false;
  each(sf, (n) => {
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && n.text === "listen") found = true;
    if (ts.isCallExpression(n) && calleeName(n) === "createServer") found = true;
  });
  return found;
}

/**
 * The port argument of a call that may be a listen, or `undefined` when the
 * call is not one: `o.listen(p)`, `o["listen"](p)`, `o[k](p)` in a file that
 * spells "listen" as a string (the only way a computed key can name it),
 * `o.listen.call(o, p)`, `o.listen.apply(o, [p])`, and
 * `o.listen.bind(o, …)(…)`. `null` stands for an argument the scan cannot see
 * (a spread, a non-literal argument list): always a finding.
 */
function listenArgument(call: ts.CallExpression): ts.Expression | null | undefined {
  const callee = unwrap(call.expression);
  const direct = memberName(callee);
  if (direct === "listen" || (direct === null && mayNameListen(call.getSourceFile()))) return call.arguments[0] ?? null;
  if ((direct === "call" || direct === "apply") && memberName(memberOwner(callee)) === "listen") {
    if (direct === "call") return call.arguments[1] ?? null;
    const list = call.arguments[1] ? unwrap(call.arguments[1]) : undefined;
    return list && ts.isArrayLiteralExpression(list) ? (list.elements[0] ?? null) : null;
  }
  if (ts.isCallExpression(callee)) {
    const inner = unwrap(callee.expression);
    if (memberName(inner) === "bind" && memberName(memberOwner(inner)) === "listen") {
      return callee.arguments[1] ?? call.arguments[0] ?? null;
    }
  }
  return undefined;
}

/**
 * Is this read of a member named `listen` one the scan can follow? Only as the
 * callee (`o.listen(p)`), or as `o.listen.call(…)` / `.apply(…)` called at
 * once, or `o.listen.bind(…)(…)`. Any other read — kept in a variable, passed
 * to `Reflect.apply`, destructured — hides the call from the scan.
 */
function followedListenRead(n: ts.Expression): boolean {
  let top: ts.Node = n;
  while (ts.isParenthesizedExpression(top.parent) || ts.isAsExpression(top.parent) || ts.isNonNullExpression(top.parent)) {
    top = top.parent;
  }
  const p = top.parent;
  if (ts.isCallExpression(p) && p.expression === top) return true;
  if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === top) {
    const m = memberName(p);
    const call = p.parent;
    if ((m === "call" || m === "apply") && ts.isCallExpression(call) && call.expression === p) return true;
    if (m === "bind" && ts.isCallExpression(call) && call.expression === p) {
      return ts.isCallExpression(call.parent) && call.parent.expression === call;
    }
  }
  return false;
}

/** Every listen call in a file, with how its argument classifies. */
function listenCalls(sf: ts.SourceFile): { line: number; kind: ArgKind; text: string }[] {
  const out: { line: number; kind: ArgKind; text: string }[] = [];
  const at = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  each(sf, (n) => {
    // `listen` taken out of its object: the scan cannot see the call it makes.
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && memberName(n) === "listen" && !followedListenRead(n)) {
      out.push({ line: at(n), kind: "bad", text: `listen kept apart from its call: ${n.getText(sf).slice(0, 60)}` });
    }
    if (ts.isBindingElement(n) && (n.propertyName ?? n.name).getText(sf) === "listen") {
      out.push({ line: at(n), kind: "bad", text: `listen destructured: ${n.getText(sf).slice(0, 60)}` });
    }
    if (!ts.isCallExpression(n)) return;
    const arg = listenArgument(n);
    if (arg === undefined) return;
    out.push({
      line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
      kind: arg === null || ts.isSpreadElement(arg) ? "bad" : listenArgKind(arg, n, sf),
      text: n.getText(sf).slice(0, 80),
    });
  });
  return out;
}

/** Does the file create an HTTP server (node:http or node:https), and does it call bindLoopback? */
function httpUse(sf: ts.SourceFile): { servesHttp: boolean; binds: boolean } {
  let importsHttp = false;
  let creates = false;
  let binds = false;
  each(sf, (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && /^(node:)?https?$/.test(n.moduleSpecifier.text)) {
      importsHttp = true;
    }
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      if (n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const a = n.arguments[0];
        if (a && ts.isStringLiteral(a) && /^(node:)?https?$/.test(a.text)) importsHttp = true;
      }
      if (name === "createServer") creates = true;
      if (name === "bindLoopback") binds = true;
    }
  });
  return { servesHttp: importsHttp && creates, binds };
}

/** The src rule: `.listen(` only in the allowlist, and there only on a pipe or a chosen port. */
function srcFindings(file: string, text: string): Finding[] {
  const sf = parse(file, text);
  const out: Finding[] = [];
  for (const c of listenCalls(sf)) {
    if (!SRC_LISTEN_ALLOWED.includes(file)) out.push({ line: c.line, what: `listen outside the allowlist: ${c.text}` });
    else if (file !== "src/loopback.ts" && c.kind === "bad") out.push({ line: c.line, what: `listen on a port: ${c.text}` });
  }
  const http = httpUse(sf);
  if (http.servesHttp && !http.binds) out.push({ line: 0, what: "serves HTTP without bindLoopback" });
  return out;
}

/** The tests rule: `.listen(` only on a pipe path or a port bindLoopback already chose. */
function testFindings(file: string, text: string): Finding[] {
  if (TEST_LISTEN_EXEMPT.includes(file)) return [];
  const sf = parse(file, text);
  const out: Finding[] = [];
  for (const c of listenCalls(sf)) {
    if (c.kind === "bad") out.push({ line: c.line, what: `listen on a port not chosen by bindLoopback: ${c.text}` });
  }
  const http = httpUse(sf);
  if (http.servesHttp && !http.binds) out.push({ line: 0, what: "serves HTTP without bindLoopback" });
  return out;
}

describe("FETCH_BAD_PORTS", () => {
  it("holds every bad port an ephemeral bind can be handed", () => {
    for (const p of SPEC_HIGH) expect(FETCH_BAD_PORTS.has(p), String(p)).toBe(true);
    expect([...FETCH_BAD_PORTS].filter((p) => p >= 1024).sort((a, b) => a - b)).toEqual(SPEC_HIGH);
  });

  it("every listed port is one Node's fetch really refuses (no invented entries)", async () => {
    for (const p of FETCH_BAD_PORTS) {
      if (p === 0) continue;
      const err = await fetch(`http://127.0.0.1:${p}/`).then(
        () => null,
        (e: unknown) => e as Error & { cause?: Error },
      );
      expect(String(err?.cause?.message ?? err?.cause), String(p)).toMatch(/bad port/);
    }
  });

  it("isFetchBadPort answers from the list", () => {
    expect(isFetchBadPort(6000)).toBe(true);
    expect(isFetchBadPort(10080)).toBe(true);
    for (const p of [1024, 5999, 6001, 6664, 6670, 10079, 10081, 65535]) {
      expect(isFetchBadPort(p), String(p)).toBe(false);
    }
  });
});

describe("every loopback server goes through bindLoopback", () => {
  it("src: no finding in any file; web.ts serves HTTP through bindLoopback", () => {
    const files = walk(path.join(ROOT, "src")).filter((f) => f.endsWith(".ts"));
    const findings = files.flatMap((f) =>
      srcFindings(rel(f), readFileSync(f, "utf8")).map((x) => `${rel(f)}:${x.line} ${x.what}`),
    );
    expect(findings).toEqual([]);
    // The scan sees real calls and the HTTP server it guards.
    const ipc = parse("ipc", readFileSync(path.join(ROOT, "src/ipc/scheduler-ipc.ts"), "utf8"));
    expect(listenCalls(ipc).map((c) => c.kind)).toEqual(["pipe"]);
    const web = httpUse(parse("web", readFileSync(path.join(ROOT, "src/cli/web.ts"), "utf8")));
    expect(web).toEqual({ servesHttp: true, binds: true });
  });

  it("tests: no finding in any file; the fake hosts are seen", () => {
    const files = walk(path.join(ROOT, "tests")).filter((f) => f.endsWith(".ts"));
    const findings = files.flatMap((f) =>
      testFindings(rel(f), readFileSync(f, "utf8")).map((x) => `${rel(f)}:${x.line} ${x.what}`),
    );
    expect(findings).toEqual([]);
    const serving = files.filter((f) => httpUse(parse(f, readFileSync(f, "utf8"))).servesHttp).map(rel);
    for (const f of [
      "tests/intelligence/fact-stage-fallback.test.ts",
      "tests/regressions/http-stage-reply-shapes.test.ts",
      "tests/regressions/local-integrate-batch-timeout.test.ts",
      "tests/regressions/shutdown-on-client-close.test.ts",
      "tests/regressions/untyped-entity.test.ts",
    ]) {
      expect(serving).toContain(f);
    }
  });

  describe("the scans catch every way round them", () => {
    const http = `import { createServer } from "node:http";\nconst server = createServer(() => {});\n`;
    // The server is also bound through bindLoopback, so the HTTP rule has
    // nothing to say: only the listen rule can catch each case below.
    const bound = `${http}await bindLoopback(server);\n`;
    const bypasses: [string, string][] = [
      ["listen(0)", `${bound}server.listen(0, "127.0.0.1");`],
      ["host-less listen(0)", `${bound}server.listen(0);`],
      ["listen()", `${bound}server.listen();`],
      ["listen(undefined)", `${bound}server.listen(undefined, "127.0.0.1");`],
      ["listen({ port: 0 })", `${bound}server.listen({ port: 0, host: "127.0.0.1" });`],
      ["a variable holding 0", `${bound}const p = 0;\nserver.listen(p, "127.0.0.1");`],
      ["a socket-sounding name holding 0", `${bound}const socketPath = 0;\nserver.listen(socketPath);`],
      ["a parameter", `${bound}export function up(port: number) { server.listen(port); }`],
      ["a call hidden after a string holding /*", `${bound}const a = "/*";\nserver.listen(0);\nconst b = "*/";`],
      ["a port re-used from a bare listen", `${bound}server.listen(0);\nconst port = (server.address() as { port: number }).port;\nserver.listen(port);`],
      ["element access server[\"listen\"](0)", `${bound}server["listen"](0, "127.0.0.1");`],
      ["element access with a template key", `${bound}server[\`listen\`](0);`],
      ["a local join() returning a port", `${bound}const join = (n: number) => n;\nserver.listen(join(0));`],
      ["a Promise's resolve()", `${bound}server.listen(Promise.resolve(0) as never);`],
      ["a bare resolve() not from node:path", `${bound}new Promise((resolve) => server.listen(resolve(0) as never));`],
      ["a numeric string (Node reads it as a port)", `${bound}server.listen("0", "127.0.0.1");`],
      ["a template holding only a number", `${bound}const port = 0;\nserver.listen(\`\${port}\`);`],
      ["a variable holding a numeric string", `${bound}const sock = "0";\nserver.listen(sock);`],
      ["listen.call", `${bound}server.listen.call(server, 0);`],
      ["listen.apply", `${bound}server.listen.apply(server, [0]);`],
      ["listen.bind", `${bound}server.listen.bind(server)(0);`],
      ["a computed key", `${bound}const k = "listen";\n(server as never as Record<string, (p: number) => void>)[k](0);`],
      ["a node:path import shadowed by a local", `import path from "node:path";\n${bound}function up() { const path = { join: (n: number) => n };\nserver.listen(path.join(0)); }`],
      ["a pipe-path variable assigned a port later", `${bound}let sock = "x.sock";\nsock = 0 as never;\nserver.listen(sock);`],
      ["a hex numeric string", `${bound}server.listen("0x0", "127.0.0.1");`],
      ["an exponent numeric string", `${bound}server.listen("0e0");`],
      ["a template that builds a number", `${bound}const port = 0;\nserver.listen(\`0x\${port.toString(16)}\`);`],
      ["a destructured local shadowing a node:path named import", `import { join } from "node:path";\n${bound}function up() { const { join } = { join: (n: number) => n };\nserver.listen(join(0)); }`],
      ["a destructured parameter shadowing the path import", `import path from "node:path";\n${bound}const up = ({ path }: { path: { join: (n: number) => number } }) => server.listen(path.join(0));`],
      ["a destructured local shadowing a pipe variable", `${bound}const sock = "x.sock";\nfunction up() { const { sock } = { sock: 0 };\nserver.listen(sock); }`],
      ["a destructuring assignment of a port", `${bound}let sock = "x.sock";\n[sock] = [0 as never];\nserver.listen(sock);`],
      ["listen bound and kept", `${bound}const up = server.listen.bind(server);\nup(0);`],
      ["listen destructured", `${bound}const { listen } = server;\nlisten.call(server, 0);`],
      ["listen through Reflect.apply", `${bound}Reflect.apply(server.listen, server, [0]);`],
      ["a computed key built from parts", `${bound}const k = "lis" + "ten";\n(server as never as Record<string, (p: number) => void>)[k](0);`],
    ];
    for (const [label, text] of bypasses) {
      it(`tests scan refuses ${label}`, () => {
        // Precondition: the HTTP rule is satisfied, so the finding is the listen rule's.
        expect(httpUse(parse("x", text))).toEqual({ servesHttp: true, binds: true });
        expect(testFindings("tests/x.test.ts", text).length).toBeGreaterThan(0);
      });
    }

    it("a helper file is not exempt unless it is the port-lying wrapper", () => {
      expect(testFindings("tests/helpers/other.ts", `${bound}server.listen(0);`).length).toBeGreaterThan(0);
      expect(testFindings("tests/helpers/lying-ports.ts", `${bound}server.listen(0);`)).toEqual([]);
    });

    it("src scan refuses a listen outside the allowlist, whatever its argument", () => {
      expect(srcFindings("src/cli/other.ts", `${http}const socketPath = "/tmp/x.sock";\nserver.listen(socketPath);\nbindLoopback(server);`).length).toBeGreaterThan(0);
      expect(srcFindings("src/ipc/scheduler-ipc.ts", `server.listen(0);`).length).toBeGreaterThan(0);
      expect(srcFindings("src/cli/other.ts", http).length).toBeGreaterThan(0); // serves HTTP without bindLoopback
    });

    it("allows a pipe path and a port bindLoopback chose", () => {
      const ok = [
        `import path from "node:path";\nconst sock = path.join(dir, "x.sock");\nserver.listen(sock);`,
        `import path from "node:path";\nserver.listen(path.join(dir, "x.sock"));`,
        `import * as p from "path";\nserver.listen(p.posix.join(dir, "x.sock"));`,
        `import { join as j } from "node:path";\nserver.listen(j(dir, "x.sock"));`,
        `import path from "node:path";\nfunction a() { let sock = "a.sock"; sock = "b.sock"; }\nfunction b() { const sock = path.join(dir, "x.sock"); server.listen(sock); }`,
        `import path from "node:path";\nlet sock = path.join(dir, "a.sock");\nsock = path.join(dir, "b.sock");\nserver.listen(sock);`,
        "server.listen(`\\\\\\\\.\\\\pipe\\\\facthouse-${id}`);",
        `const sock = schedulerIpcPath(dir);\nserver.listen(sock);`,
        `${http}const port = await bindLoopback(server);\nserver.close();\nserver.listen(port, "127.0.0.1");`,
      ];
      for (const text of ok) expect(testFindings("tests/x.test.ts", text), text).toEqual([]);
      expect(srcFindings("src/ipc/scheduler-ipc.ts", `const socketPath = schedulerIpcPath(dataDir);\nserver.listen(socketPath);`)).toEqual([]);
    });
  });
});
