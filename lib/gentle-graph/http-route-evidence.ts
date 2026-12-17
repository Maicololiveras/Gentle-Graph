import {stripCommentsAndStrings} from "./languages/lexer-core.ts";

export type HttpIntent = {method?: string; pathname: string};
export type HttpRouteSite = HttpIntent & {line: number};

const verbs = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)$/i;
const wrappers = new Map([["`", "`"], ["'", "'"], ['"', '"'], ["(", ")"]]);
const parameter = /^(?::[A-Za-z_]\w*|\{[A-Za-z_]\w*\})$/;
const segment = /^[A-Za-z0-9_~-]+(?:\.[A-Za-z0-9_~-]+)*$/;

function normalizePath(value: string): string | undefined {
  if (value.length > 512 || value.startsWith("//")) return;
  const parts = value.split("/").filter(Boolean);
  if (parts.length > 32 || parts.some(part => !segment.test(part) && !parameter.test(part))) return;
  return "/" + parts.map(part => parameter.test(part) ? ":param" : part).join("/");
}

export function parseHttpIntent(intent: string): HttpIntent | undefined {
  if (intent.length > 4096) return;
  let query: HttpIntent | undefined, prior = "";
  for (const word of intent.match(/\S+/g) ?? []) {
    const wrapper = wrappers.get(word[0]);
    let path = wrapper ? word.slice(1) : word;
    if (path.startsWith("/")) {
      const previousWrapper = wrappers.get(prior[0]);
      const verb = previousWrapper ? prior.slice(1) : prior;
      const method = verbs.test(verb) ? verb.toUpperCase() : undefined;
      const close = wrapper ?? (method ? previousWrapper : undefined);
      if (close) {
        const end = path.lastIndexOf(close);
        if (end < 0 || !/^[.!?,]?$/.test(path.slice(end + 1))) return;
        path = path.slice(0, end);
      }
      const pathname = normalizePath(path);
      if (!pathname || query) return;
      if (pathname !== "/" || method) query = method ? {method, pathname} : {pathname};
    }
    prior = word;
  }
  return query;
}

// Fixed strings only, never regular expressions or shell fragments. Prefer the
// first and last static segments, so a controller prefix can be found separately.
export function httpRouteSearchTerms(query: HttpIntent): string[] {
  const parts = query.pathname.split("/").filter(part => !part.startsWith("-") && segment.test(part));
  return parts.length ? [...new Set([parts[0], parts.at(-1)!])] : [];
}

export function scoreHttpRoutes(query: HttpIntent, sites: readonly HttpRouteSite[]): number {
  let matched = false, conflict = false;
  for (const site of sites) {
    if (site.pathname !== query.pathname) continue;
    if (query.method && site.method === query.method) return 3;
    if (!query.method || !site.method) matched = true;
    else conflict = true;
  }
  return matched ? 2 : conflict ? -1 : 0;
}

type Token = {text: string; start: number; end: number; line: number; value?: string; open?: number; close?: number; brace?: number};
const identifier = /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u;
const control = new Set(["if", "for", "while", "switch", "catch", "with"]);
const regexPrefix = new Set(["(", "[", "{", "}", "=", "=>", ";", ",", ":", "?", "!", "&", "|", "^", "~", "+", "-", "*", "%", "<", ">",
  "return", "throw", "case", "yield", "await", "typeof", "void", "delete", "in", "of", "else", "do"]);
const closing = new Map([["}", "{"], ["]", "["], [")", "("]]);

function regexEnd(source: string, start: number): number | undefined {
  let inClass = false;
  for (let i = start + 1; i < source.length; i++) {
    const c = source[i];
    if (/[\r\n\u2028\u2029]/u.test(c)) return;
    if (c === "\\") i++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      while (/[a-z]/i.test(source[i + 1] ?? "")) i++;
      return i + 1;
    }
  }
}

// The shared lexer masks ordinary strings. Template interpolation and C# raw
// strings can contain their own delimiters; consume the whole opaque span so
// code-looking text within them cannot become a route site.
function opaqueEnd(source: string, start: number, csharp: boolean, nesting = 0): number {
  const quote = source[start];
  const verbatim = csharp && /(?:@|@\$)$/.test(source.slice(Math.max(0, start - 2), start));
  const raw = csharp && quote === '"' ? /^"{3,}/.exec(source.slice(start))?.[0] : undefined;
  const interpolated = quote === "`" || (csharp && /\$(?:@)?$/.test(source.slice(Math.max(0, start - 2), start)));
  if (nesting > 32) return source.length;
  if (raw) {
    const end = source.indexOf(raw, start + raw.length);
    return end < 0 ? source.length : end + raw.length;
  }
  for (let i = start + 1; i < source.length; i++) {
    if (!verbatim && source[i] === "\\") { i++; continue; }
    if (source[i] === quote) {
      if (verbatim && source[i + 1] === quote) { i++; continue; }
      return i + 1;
    }
    const enters = interpolated && (csharp ? source[i] === "{" : source.startsWith("${", i));
    if (!enters) continue;
    if (csharp && source[i + 1] === "{") { i++; continue; }
    if (!csharp) i++;
    let depth = 1, prefix = true;
    while (++i < source.length) {
      const c = source[i];
      if (source.startsWith("//", i) || source.startsWith("/*", i)) {
        const line = source[i + 1] === "/";
        const end = line ? /[\r\n\u2028\u2029]/u.exec(source.slice(i + 2))?.index : source.indexOf("*/", i + 2);
        if (end === undefined || end < 0) return source.length;
        i = line ? i + end + 1 : end + 1;
        continue;
      }
      if (c === '"' || c === "'" || (!csharp && c === "`")) {
        i = opaqueEnd(source, i, csharp, nesting + 1) - 1;
        prefix = false;
      } else if (!csharp && c === "/" && prefix) {
        i = (regexEnd(source, i) ?? i + 1) - 1;
        prefix = false;
      } else if (c === "}") {
        if (--depth === 0) break;
        prefix = false;
      } else if (!/\s/u.test(c)) {
        if (c === "{") depth++;
        prefix = /[({[=,:;!?&|+*%-]/.test(c);
      }
    }
  }
  return source.length;
}

function tokenize(source: string, csharp: boolean): Token[] {
  const tokens: Token[] = [], groups: number[] = [], braces: number[] = [];
  const pattern = /[$_\p{ID_Start}][$\p{ID_Continue}]*|\d[\w]*|=>|\?\.|\S/gu;
  const lines = /\r\n|[\r\n\u2028\u2029]/gu;
  let line = 1, nextLine = lines.exec(source);
  let base = 0, mask = "", strings: {start: number; end: number}[] = [], stringIndex = 0, recoveries = 0;
  const remask = (start: number) => {
    base = start;
    strings = [];
    stringIndex = 0;
    mask = stripCommentsAndStrings(source.slice(start), csharp ? "csharp" : "typescript",
      (a, b) => strings.push({start: start + a, end: start + b}));
    pattern.lastIndex = 0;
  };
  const push = (text: string, start: number, end: number, value?: string) => {
    while (nextLine && nextLine.index < start) { line++; nextLine = lines.exec(source); }
    const token: Token = {text, start, end, line, value, brace: braces.at(-1)};
    if (text === "(" || text === "[" || text === "{") groups.push(tokens.length);
    if (text === "{") braces.push(tokens.length);
    if (closing.has(text)) {
      const open = groups.pop();
      if (open === undefined || tokens[open].text !== closing.get(text)) return false;
      token.open = open;
      tokens[open].close = tokens.length;
      if (text === "}") braces.pop();
    }
    tokens.push(token);
    return true;
  };
  remask(0);
  let match = pattern.exec(mask);
  while (match || strings[stringIndex]) {
    const string = strings[stringIndex];
    if (string && (!match || string.start < base + match.index)) {
      stringIndex++;
      const {start} = string;
      const quote = source[start];
      const special = quote === "`" || (csharp && quote === '"' &&
        (source.startsWith('"""', start) || /\$(?:@)?$/.test(source.slice(Math.max(0, start - 2), start))));
      const end = special ? opaqueEnd(source, start, csharp) : string.end;
      const raw = source.slice(start + 1, end - 1);
      const value = !special && source[end - 1] === quote && end > start + 1 && !/[\\\r\n"']/u.test(raw) &&
        (!csharp || quote === '"') ? raw : undefined;
      push("", start, end, value);
      if (end !== string.end) {
        if (++recoveries > 16) return [];
        remask(end);
        match = pattern.exec(mask);
      }
      continue;
    }
    const start = base + match!.index, text = match![0];
    const previous = tokens.at(-1);
    const startsRegex = !previous || regexPrefix.has(previous.text) ||
      (previous.text === ")" && previous.open !== undefined && control.has(tokens[previous.open - 1]?.text));
    const end = !csharp && text === "/" && startsRegex ? regexEnd(source, start) : undefined;
    if (end !== undefined) {
      push("", start, end);
      while (strings[stringIndex] && strings[stringIndex].start < end) stringIndex++;
      // A quote or comment marker inside the regex may have masked past it.
      const maskedAfter = source[end] && !/\s/u.test(source[end]) && mask[end - base] === " " && strings[stringIndex]?.start !== end;
      if (maskedAfter || strings[stringIndex - 1]?.end > end) {
        if (++recoveries > 16) return [];
        remask(end);
      } else pattern.lastIndex = end - base;
    } else if (!push(text, start, start + text.length)) return [];
    match = pattern.exec(mask);
  }
  return groups.length ? [] : tokens;
}

function separated(tokens: Token[], start: number, end: number): [number, number][] {
  const spans: [number, number][] = [];
  for (let i = start; i < end; i = (tokens[i].close ?? i) + 1) {
    if (tokens[i].text !== ",") continue;
    if (start < i) spans.push([start, i]);
    start = i + 1;
  }
  if (start < end) spans.push([start, end]);
  return spans;
}

type Role = "express" | "namespace" | "routerFactory" | "routeReceiver";
type Binding = {role?: Role; init?: number; routerProperty?: boolean; declared: number};

function expressSites(tokens: Token[]): HttpRouteSite[] {
  const text = (i: number) => tokens[i]?.text;
  const id = (i: number) => identifier.test(text(i) ?? "");
  const scopes = new Map<number, Map<string, Binding>>();
  const expressionScopes: {start: number; end: number; names: Set<string>}[] = [];
  const functions = new Set<number>();
  const bind = (scope: number, name: string, binding: Binding) => {
    const bindings = scopes.get(scope) ?? new Map<string, Binding>();
    if (!scopes.has(scope)) scopes.set(scope, bindings);
    bindings.set(name, bindings.has(name) ? {declared: -1} : binding);
  };
  const scopeOf = (i: number) => tokens[i]?.brace ?? -1;
  const namesIn = (start: number, end: number) => new Set(tokens.slice(start, end).map(t => t.text).filter(name => identifier.test(name)));
  const statementEnd = (i: number): boolean => !tokens[i] || /^(?:;|,|\}|\))$/.test(text(i)) ||
    (tokens[i].line > tokens[i - 1].line && id(i) && !/^(?:as|satisfies|in|instanceof)$/.test(text(i)));

  function bindParameters(i: number, paramsEnd: number) {
    const arrow = text(i) === "=>";
    const open = tokens[paramsEnd]?.open;
    const before = text((open ?? 0) - 1);
    if (!arrow && control.has(before) && before !== "catch") return;
    const names = open === undefined ? (arrow && id(paramsEnd) ? new Set([text(paramsEnd)]) : new Set<string>()) :
      namesIn(open + 1, paramsEnd);
    const body = arrow ? i + 1 : i;
    if (text(body) === "{") {
      if (before !== "catch") functions.add(body);
      for (const name of names) bind(body, name, {declared: -1});
    } else if (names.size) {
      let finish = body;
      while (tokens[finish] && (finish === body || !statementEnd(finish)) && text(finish) !== "]")
        finish = (tokens[finish].close ?? finish) + 1;
      expressionScopes.push({start: body, end: finish, names});
    }
  }

  const typedBodies = new Map<number, number>();
  // Index shadowing bindings before recognizing receivers. Recovered roles are
  // deliberately restricted to imports and simple immutable initializers.
  for (let i = 0; i < tokens.length; i++) {
    if (text(i) === ")" && text(i + 1) === ":") {
      // Accept a simple TypeScript return annotation including generic types.
      let body = i + 2;
      while (id(body) || /^[<>.,|&?]$/.test(text(body))) body++;
      if (text(body) === "{" || text(body) === "=>") typedBodies.set(body, i);
    }
    if (text(i) === "=>" || text(i) === "{" && (text(i - 1) === ")" || typedBodies.has(i)))
      bindParameters(i, typedBodies.get(i) ?? i - 1);
    if (text(i) === "import" && scopeOf(i) === -1 && text(i + 1) !== "type") {
      let j = i + 1;
      const locals: [string, Role?][] = [];
      if (id(j)) {
        locals.push([text(j++), "express"]);
        if (text(j) === ",") j++;
      }
      if (text(j) === "*" && text(j + 1) === "as" && id(j + 2)) {
        locals.push([text(j + 2), "namespace"]);
        j += 3;
      }
      if (text(j) === "{") {
        const close = tokens[j].close!;
        for (const [a, b] of separated(tokens, j + 1, close)) {
          const local = b - a === 1 ? a : b - a === 3 && text(a + 1) === "as" ? a + 2 : -1;
          if (id(local)) locals.push([text(local), text(a) === "Router" ? "routerFactory" : text(a) === "default" ? "express" : undefined]);
        }
        j = close + 1;
      }
      if (text(j) === "from" && tokens[j + 1]?.value !== undefined) {
        for (const [name, role] of locals) bind(-1, name, {role: tokens[j + 1].value === "express" ? role : undefined, declared: -1});
      }
    }
    if (/^(?:function|class)$/.test(text(i)) && id(i + 1)) bind(scopeOf(i), text(i + 1), {declared: -1});
    if (!/^(?:const|let|var)$/.test(text(i)) || text(i - 1) === ".") continue;
    const mutable = text(i) !== "const";
    let scope = scopeOf(i);
    if (text(i) === "var") while (scope !== -1 && !functions.has(scope)) scope = scopeOf(scope);
    for (let j = i + 1; id(j) || text(j) === "{" || text(j) === "[";) {
      const end = tokens[j].close ?? j;
      let eq = end + 1;
      if (id(j) && text(eq) === ":" && id(eq + 1)) eq += 2;
      const init = !mutable && text(eq) === "=" ? eq + 1 : undefined;
      if (id(j)) bind(scope, text(j), {declared: j, init});
      else {
        const pairs = separated(tokens, j + 1, end);
        for (const [a, b] of pairs) {
          const local = b - a === 1 ? a : b - a === 3 && text(a + 1) === ":" ? a + 2 : -1;
          if (text(j) === "{" && text(a) === "Router" && id(local))
            bind(scope, text(local), {declared: j, init, routerProperty: true});
          else for (const name of namesIn(a, b)) bind(scope, name, {declared: -1});
        }
      }
      let next = end + 1;
      while (!statementEnd(next)) next = (tokens[next].close ?? next) + 1;
      if (text(next) !== ",") break;
      j = next + 1;
    }
  }

  function lookup(name: string, i: number): Binding | undefined {
    if (expressionScopes.some(s => s.start <= i && i < s.end && s.names.has(name))) return {declared: -1};
    for (let scope = scopeOf(i);; scope = scopeOf(scope)) {
      const binding = scopes.get(scope)?.get(name);
      if (binding || scope === -1) return binding;
    }
  }
  function roleAt(i: number, depth = 0): Role | undefined {
    if (depth > 12) return;
    const binding = lookup(text(i), i);
    if (!binding || binding.declared >= i) return;
    if (binding.role) return binding.role;
    if (binding.init === undefined) return;
    const [role, end] = initializer(binding.init, depth + 1);
    if (!statementEnd(end)) return;
    return binding.routerProperty ? (role === "express" || role === "namespace" ? "routerFactory" : undefined) : role;
  }
  function initializer(start: number, depth: number): [Role | undefined, number] {
    let role = roleAt(start, depth), next = start + 1;
    const call = tokens[next];
    if (text(start) === "require" && !lookup("require", start) && call?.text === "(" && call.close === next + 2 &&
        tokens[next + 1].value === "express") {
      role = "express";
      next = call.close + 1;
    }
    if ((role === "express" || role === "namespace") && text(next) === "." && text(next + 1) === "Router") {
      role = "routerFactory";
      next += 2;
    }
    if ((role === "express" || role === "routerFactory") && text(next) === "(") return ["routeReceiver", tokens[next].close! + 1];
    return [role, next];
  }

  const sites: HttpRouteSite[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (text(i - 1) === "." || text(i - 1) === "?." || text(i + 1) !== "." ||
        !/^(?:get|post|put|patch|delete)$/.test(text(i + 2)) || text(i + 3) !== "(" ||
        text(i + 5) !== "," || text(i + 6) === ")") continue;
    const route = tokens[i + 4]?.value;
    if (!route?.startsWith("/") || roleAt(i) !== "routeReceiver") continue;
    const pathname = normalizePath(route);
    if (pathname) sites.push({method: text(i + 2).toUpperCase(), pathname, line: tokens[i].line});
  }
  return sites;
}

const attributes = new Map([["HttpGet", "GET"], ["HttpPost", "POST"], ["HttpPut", "PUT"], ["HttpDelete", "DELETE"]]);
const modifier = /^(?:public|private|protected|internal|sealed|abstract|new|partial|static|virtual|override|async|unsafe|extern|readonly)$/;

type Attribute = {name: string; line: number; method?: string; path?: string; absolute?: boolean};

function csharpSites(tokens: Token[]): HttpRouteSite[] {
  const text = (i: number) => tokens[i]?.text;
  const id = (i: number) => identifier.test(text(i) ?? "");
  const classes = new Map<number, number>();
  const prefixes = new Map<number, string | null>();
  const sites: HttpRouteSite[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (text(i) !== "class" || !id(i + 1)) continue;
    let j = i + 2;
    while (tokens[j] && !/^[{;=()\[\]}]$/.test(text(j))) j++;
    if (text(j) === "{") classes.set(i, j);
  }
  const classBodies = new Set(classes.values());
  function readAttribute(start: number, end: number): Attribute | undefined {
    let i = start;
    while (i + 2 < end && (text(i + 1) === "." || text(i + 1) === ":" && text(i + 2) === ":"))
      i += text(i + 1) === "." ? 2 : 3;
    const name = text(i)?.replace(/Attribute$/, "");
    const method = attributes.get(name);
    if (!method && name !== "Route") return;
    const attr: Attribute = {name, line: tokens[i].line, method};
    if (text(i + 1) !== "(" || tokens[i + 1].close !== end - 1) return attr;
    const [arg] = separated(tokens, i + 2, end - 1);
    if (!arg) return attr;
    const val = arg[0] + (text(arg[0]) === "@" ? 1 : 0);
    const route = arg[1] === val + 1 ? tokens[val].value : undefined;
    if (route === undefined) return attr;
    attr.path = normalizePath(route.replace(/^~(?=\/)/, ""));
    attr.absolute = /^~?\//.test(route);
    return attr;
  }
  for (let i = 0; i < tokens.length; i++) {
    if (text(i) !== "[") continue;
    const scope = tokens[i].brace;
    const attrs: Attribute[] = [];
    let head = i;
    while (text(head) === "[") {
      const close = tokens[head].close!;
      for (const [a, b] of separated(tokens, head + 1, close)) {
        const attr = readAttribute(a, b);
        if (attr) attrs.push(attr);
      }
      head = close + 1;
    }
    if (!attrs.length) continue;
    i = head - 1;
    while (modifier.test(text(head))) head++;
    const body = classes.get(head);
    if (body !== undefined) {
      const routes = attrs.filter(a => a.name === "Route");
      const paths = new Set(routes.map(a => a.path));
      if (paths.size) prefixes.set(body, paths.size === 1 ? (routes[0].path ?? null) : null);
    } else {
      if (scope === undefined || !classBodies.has(scope)) continue;
      let params = head;
      while (tokens[params] && !/^(?:[=;{}()[\]]|=>)$/.test(text(params))) params++;
      if (params <= head + 1 || !id(params - 1) || text(params) !== "(" ||
          !/^(?:\{|=>|;|where)$/.test(text(tokens[params].close! + 1))) continue;
    }
    const methods = new Set(attrs.flatMap(a => a.method ? [a.method] : []));
    for (const attr of attrs) {
      if (!attr.path) continue;
      const prefix = body === undefined && scope !== undefined && !attr.absolute ? prefixes.get(scope) : undefined;
      if (prefix === null) continue;
      const pathname = prefix && prefix !== "/" ? normalizePath(prefix + attr.path) : attr.path;
      if (!pathname) continue;
      if (attr.method) sites.push({method: attr.method, pathname, line: attr.line});
      else if (methods.size) for (const method of methods) sites.push({method, pathname, line: attr.line});
      else sites.push({pathname, line: attr.line});
    }
  }
  return sites;
}

/** Bounded, file-local evidence only; never follows imports, mounts or client calls. */
export function httpRouteSites(file: string, source: string): HttpRouteSite[] {
  if (source.length > 256 * 1024) return [];
  if (/\.cs$/i.test(file) && /\b(?:Route|Http(?:Get|Post|Put|Delete))(?:Attribute)?\b/.test(source))
    return csharpSites(tokenize(source, true));
  if (/\.[cm]?[jt]s$/i.test(file) && /['"]express['"]/.test(source)) return expressSites(tokenize(source, false));
  return [];
}

/** A literal same-origin request at a supported call site. Not runtime dispatch. */
export function localFetchSites(file: string, source: string): HttpRouteSite[] {
  if (!/\.[cm]?[jt]sx?$/i.test(file) || source.length > 256 * 1024 || !source.includes("globalThis")) return [];
  const tokens = tokenize(source, false);
  const text = (i: number) => tokens[i]?.text;
  const sites: HttpRouteSite[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (text(i) !== "globalThis") continue;
    // Abort on any different use, including assignments or local bindings of
    // globalThis. This intentionally favors missing a complex site to guessing.
    if ([".", "?."].includes(text(i - 1)) || text(i + 1) !== "." || text(i + 2) !== "fetch" || text(i + 3) !== "(") return [];
    const close = tokens[i + 3].close;
    if (close === undefined) continue;
    const args = separated(tokens, i + 4, close);
    if (args.length < 1 || args.length > 2) continue;
    const [a,b] = args[0];
    const raw = tokens[a]?.value;
    if (b !== a + 1 || !raw?.startsWith("/") || normalizePath(raw) !== raw) continue;
    let method = "GET";
    if (args.length === 2) {
      const [start,end] = args[1];
      const finish = tokens[start]?.close;
      if (text(start) !== "{" || finish !== end - 1) continue;
      const fields = separated(tokens, start + 1, finish);
      if (fields.length !== 1) continue;
      const [key,last] = fields[0];
      const value = tokens[key + 2]?.value;
      if (last !== key + 3 || (text(key) || tokens[key]?.value) !== "method" || text(key + 1) !== ":" || !value || !verbs.test(value)) continue;
      method = value.toUpperCase();
    }
    sites.push({method, pathname:raw, line:tokens[i].line});
  }
  return sites;
}
