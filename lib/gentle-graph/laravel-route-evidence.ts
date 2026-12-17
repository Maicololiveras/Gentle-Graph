import type {FileNode} from "./types.ts";

export interface LaravelRouteSite {
  method: string;
  pathname: string;
  line: number;
  file: string;
  controllerFile: string;
  controllerLine: number;
}

const verbs = new Set(["get", "post", "put", "patch", "delete", "options", "head"]);
const facade = "Illuminate\\Support\\Facades\\Route";
const routeKey = (method: string, pathname: string) => method + " " + pathname;
const boundedPath = /^(?:\/[A-Za-z0-9_~-]+(?:\.[A-Za-z0-9_~-]+)*)*\/?$/;

function safeRelative(file: string) {
  return file.split("/").every(part => part && part !== "." && part !== ".." &&
    !/^(?:vendor|node_modules|\.git)$/i.test(part) && !/[\\:\u0000]/.test(part));
}

function literal(t = "") {
  return /^(['"])[A-Za-z0-9_./~-]*\1$/.test(t) ? t.slice(1, -1) : undefined;
}

function manifest(text: string): Record<string, unknown> | undefined {
  try {
    const pkg = JSON.parse(text);
    if (!pkg?.require || typeof pkg.require["laravel/framework"] !== "string") return;
    const psr = pkg.autoload?.["psr-4"];
    if (psr && typeof psr === "object" && !Array.isArray(psr)) return psr;
  } catch { /* No valid local Composer metadata. */ }
}

/** Conservative static Laravel evidence. No implicit prefixes or custom route registration. */
export function parseLaravelRoutes(
  file: string, source: string, composerFile: string, composerSource: string,
  fileNode: (file: string) => Pick<FileNode, "language" | "namespace" | "symbols"> | undefined,
): LaravelRouteSite[] {
  const dir = composerFile === "composer.json" ? "" : composerFile.endsWith("/composer.json") ? composerFile.slice(0, -13) : undefined;
  if (dir === undefined || (dir && !safeRelative(dir.slice(0, -1))) || file !== dir + "routes/web.php") return [];
  const roots = manifest(composerSource);
  if (!roots || source.length > 256 * 1024 || /<<<|\?>/.test(source)) return [];
  const header = /^\s*<\?php(?=\s)/.exec(source);
  if (!header) return [];
  const tokens: {text: string; line: number}[] = [];
  const lexer = /\s+|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|#[^\r\n]*|'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"|[A-Za-z_\\][A-Za-z0-9_\\]*|::|->|./gs;
  let line = 1 + (header[0].match(/\n/g)?.length ?? 0);
  for (const [t] of source.slice(header[0].length).matchAll(lexer)) {
    if (t === "'" || t === '"' || t === "\x60" || (t === "/" && /\/\*/.test(source) && !/\*\//.test(source))) return [];
    if (!/^(?:\s|\/\/|#|\/\*)/.test(t)) tokens.push({text:t,line});
    line += t.match(/\n/g)?.length ?? 0;
  }
  if (tokens.some(({text}) => /^(?:endif|endfor|endforeach|endwhile|endswitch|enddeclare)$/i.test(text))) return [];

  const imports = new Map<string, string | null>();
  const counts = new Map<string, number>();
  const candidates: {method:string; pathname:string; line:number; handler:string; name:string; explicitFacade:boolean}[] = [];
  const expected: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const at = (offset: number) => tokens[i + offset]?.text ?? "";
    const t = at(0);
    const close = t === "{" ? "}" : t === "(" ? ")" : t === "[" ? "]" : "";
    if (close) { expected.push(close); continue; }
    if (t === "}" || t === ")" || t === "]") { if (expected.pop() !== t) return []; continue; }
    if (expected.length || (i && at(-1) !== ";")) continue;
    if (t.toLowerCase() === "namespace") return [];
    if (t.toLowerCase() === "use") {
      const fq = at(1).replace(/^\\/, "");
      const alias = at(2).toLowerCase() === "as" ? at(3) : fq.split("\\").at(-1);
      if (fq && alias && (at(2) === ";" || (at(2).toLowerCase() === "as" && at(4) === ";")))
        imports.set(alias.toLowerCase(), imports.has(alias.toLowerCase()) ? null : fq);
      continue;
    }
    if ((t !== "Route" && t !== "\\" + facade) || at(1) !== "::" ||
        !verbs.has(at(2).toLowerCase()) || at(3) !== "(" || at(5) !== ",") continue;
    const uri = literal(at(4));
    if (uri === undefined || uri.startsWith("//")) continue;
    const pathname = (uri.startsWith("/") ? uri : "/" + uri);
    if (pathname.length > 512 || !boundedPath.test(pathname)) continue;
    const method = at(2).toUpperCase();
    const key = routeKey(method,pathname);
    counts.set(key,(counts.get(key) ?? 0) + 1);
    const handler = literal(at(11));
    if (at(6) !== "[" || at(8) !== "::" || at(9).toLowerCase() !== "class" || at(10) !== "," ||
        at(12) !== "]" || at(13) !== ")" || at(14) !== ";" || !/^[A-Za-z_][\w]*$/.test(handler ?? "") ||
        !/^\\?[A-Za-z_]\w*(?:\\[A-Za-z_]\w*)*$/.test(at(7))) continue;
    candidates.push({method,pathname,line:tokens[i].line,handler:handler!,name:at(7),explicitFacade:t==="\\"+facade});
  }
  if (expected.length || (imports.has("route") && imports.get("route") !== facade)) return [];
  // A loader may have custom configuration; record the verified call site,
  // not a promise that Laravel has registered this endpoint at runtime.
  const mappings = Object.entries(roots).filter(([prefix]) => prefix.endsWith("\\"));
  return candidates.flatMap(d => {
    if ((!d.explicitFacade && imports.get("route") !== facade) || counts.get(routeKey(d.method,d.pathname)) !== 1) return [];
    const [head, ...rest] = d.name.split("\\");
    const fq = d.name.startsWith("\\") ? d.name.slice(1) :
      imports.get(head.toLowerCase()) ? [imports.get(head.toLowerCase()),...rest].join("\\") : undefined;
    if (!fq) return [];
    const match = mappings.filter(([prefix]) => fq.startsWith(prefix)).sort((a,b) => b[0].length - a[0].length)[0];
    if (!match) return [];
    const [prefix, configured] = match;
    const className = fq.split("\\").at(-1)!;
    const paths = new Set((Array.isArray(configured) ? configured : [configured]).flatMap((mapping:unknown) => {
      if (typeof mapping !== "string" || mapping.startsWith("/")) return [];
      const base = mapping.replace(/^\.\//, "").replace(/\/$/, "");
      if (base && !safeRelative(base)) return [];
      const target = dir + (base ? base + "/" : "") + fq.slice(prefix.length).replace(/\\/g,"/") + ".php";
      return safeRelative(target) ? [target] : [];
    }));
    const resolved = [...paths].flatMap(target => {
      const node = fileNode(target);
      if (!node || node.language !== "php" || node.namespace + "\\" + className !== fq ||
          !node.symbols.some(s => s.kind === "class" && s.name === className)) return [];
      const methods = node.symbols.filter(s => s.kind === "method" && s.name === className + "." + d.handler && s.exported);
      return methods.length === 1 ? [{controllerFile:target,controllerLine:methods[0].line}] : [];
    });
    return resolved.length === 1 ? [{method:d.method,pathname:d.pathname,line:d.line,file,...resolved[0]}] : [];
  });
}
