import fs from "node:fs";
import path from "node:path";
import { stripCommentsAndStrings } from "./languages/lexer-core.ts";
import { bindingMatches, componentMatches, type QueryCoverage } from "./query-shared.ts";
import { resolveImport } from "./languages/registry.ts";
import { queryLookup, symbolNames } from "./store.ts";
import type { CallLink, CodeSymbol, GraphIndex, QueryRelationships } from "./types.ts";

export const callable = (s: CodeSymbol) => s.kind === "function" || s.kind === "method";
const key = (s: CodeSymbol) => JSON.stringify([s.file, s.line, s.name]);

export function callRelationships(index: GraphIndex, files: Set<string>, roots: CodeSymbol[], depth: number,
  deadline: number, coverage: QueryCoverage, allowed = (_target: CodeSymbol, _caller: CodeSymbol) => true,
  moduleCallers?: Map<CodeSymbol, CodeSymbol[]>, moduleImports: Iterable<string> = []): QueryRelationships {
  const lookup = queryLookup(index);
  const context: QueryRelationships["context"] = [];
  const paths: CallLink[][] = [];
  const seenContext = new Set<string>();
  function addContext(item: QueryRelationships["context"][number]) {
    const id = JSON.stringify(item);
    if (!seenContext.has(id)) { seenContext.add(id); context.push(item); }
  }
  for (const file of moduleImports) addContext({ kind: "import", file });
  const candidates = (s: CodeSymbol) => [...new Set(symbolNames(s.name).flatMap(name => lookup.callersByName.get(name) ?? []))];
  const outOfTime = () => {
    if (performance.now() < deadline) return false;
    coverage.mark("deadline");
    return true;
  };
  const indexedFiles = roots.some(s => s.file.endsWith(".cs")) ? Object.keys(index.files) : [];
  const contextFiles = new Set<string>();
  for (const root of roots) {
    if (outOfTime()) break;
    const newFile = !contextFiles.has(root.file);
    contextFiles.add(root.file);
    if (newFile && !moduleCallers) for (const file of lookup.importers.get(root.file) ?? []) addContext({ kind: "import", file });
    if (root.file.endsWith(".cs")) {
      const ns = index.files[root.file]?.namespace;
      if (newFile && ns) for (const file of indexedFiles) {
        if (outOfTime()) break;
        if (file !== root.file && /\.(?:cs|xaml)$/i.test(file) && index.files[file]?.imports.includes(ns)) addContext({ kind: "import", file });
      }
    }
    if (moduleCallers || root.kind !== "property") continue;
    const names = symbolNames(root.name);
    for (const view of candidates(root)) {
      if (outOfTime()) break;
      if (!view.file.endsWith(".xaml") || !bindingMatches(index, view, root)) continue;
      for (const site of view.sites ?? []) if (site.role === "Binding" && names.includes(site.target)) {
        addContext({ kind: "binding", file: view.file, line: site.line, name: site.target });
      }
    }
  }
  const csharpSources = new Map<string, string | null>();
  let frontier = roots.filter(callable).map(target => ({ target, path: [] as CallLink[], visited: new Set([key(target)]) }));
  for (let hop = 0; hop < depth && frontier.length; hop++) {
    const next: typeof frontier = [];
    for (const { target, path, visited } of frontier) {
      const names = symbolNames(target.name);
      const peers = moduleCallers ? [] : (lookup.symbolByName.get(names.at(-1)!) ?? []).filter(callable);
      const sameLanguage = (s: CodeSymbol) => index.files[s.file]?.language === index.files[target.file]?.language;
      const seen = new Set<string>();
      for (const caller of moduleCallers ? (moduleCallers.get(target) ?? []) : candidates(target)) {
        if (outOfTime()) return { paths, context };
        const id = key(caller);
        if (!callable(caller) || caller.file.endsWith(".xaml") || seen.has(id) || visited.has(id)
          || !sameLanguage(caller) || !allowed(target, caller) || !componentMatches(index, files, caller, target)) continue;
        const link: CallLink = { caller: caller.name, file: caller.file, callee: target.name, evidence: "inferred" };
        let edge: CallLink = link;
        let follow = !target.file.endsWith(".cs");
        if (target.file.endsWith(".cs")) {
          const sites = caller.sites?.filter(s => s.role === "Call" && names.includes(s.target)) ?? [];
          const literal = sites.find(s => s.qualified?.startsWith("global::") && csharpIdentity(index, target, peers, s.qualified, csharpSources));
          if (literal) {
            edge = { ...link, evidence: "resolved", line: literal.line, targetFile: target.file };
            follow = true;
          } else {
            const localPeers = peers.filter(sameLanguage);
            const possible = sites.filter(s => csharpInference(index, caller, target, localPeers, s.text, s.qualified));
            if (!possible.length) continue;
            // Fully qualified inferred calls can connect a chain without publishing a site.
            follow = possible.some(s => s.text?.startsWith("global::"));
          }
        } else if (!moduleCallers) {
          const local = caller.localCallees?.some(n => names.includes(n));
          const imports = index.files[caller.file]?.imports.some(spec => resolveImport(caller.file,spec,files,index.projectRoot) === target.file);
          if (!names.some(n => caller.calls.includes(n)) || (local && caller.file !== target.file)
            || (!local && !imports && peers.filter(sameLanguage).length !== 1)) continue;
        }
        if (paths.length >= 256) { coverage.mark("candidate-limit"); return { paths, context }; }
        seen.add(id);
        const chain = [edge, ...path];
        paths.push(chain);
        if (follow) {
          next.push({ target: caller, path: chain, visited: new Set([...visited, id]) });
        }
      }
    }
    frontier = next;
  }
  return { paths, context };
}

function csharpName(index: GraphIndex, symbol: CodeSymbol) {
  const ns = index.files[symbol.file]?.namespace;
  return `global::${ns ? `${ns}.` : ""}${symbol.name}`;
}

function csharpIdentity(index: GraphIndex, target: CodeSymbol, peers: CodeSymbol[], identity: string, sources: Map<string, string | null>) {
  if (!target.file.endsWith(".cs") || !/^\s*(?:(?:public|private|internal)\s+)?static\s/.test(target.signature)) return false;
  const node = index.files[target.file];
  const leaf = target.name.split(".").at(-1)!;
  if (!new RegExp(`\\b${leaf}\\s*\\(\\s*\\)`).test(target.signature) || identity !== csharpName(index,target)
    || peers.filter(s => s.file.endsWith(".cs") && csharpName(index,s) === identity).length !== 1) return false;
  const owner = target.name.split(".")[0];
  const types = node.symbols.filter(s => ["class", "struct", "record", "interface", "enum"].includes(s.kind)
    && s.line <= target.line && s.endLine >= target.line);
  if (types.length !== 1 || types[0].name !== owner || !/^\s*(?:(?:public|internal)\s+)?static\s+class\s+\w+\s*(?:\{|$)/.test(types[0].signature)) return false;
  // Confirm the target grammar too: one file-scoped namespace at most, no
  // conditional declarations, and no overload hidden by the line-based parser.
  if (!sources.has(target.file)) {
    let clean: string | null = null;
    try {
      const abs = path.join(index.projectRoot, target.file), st = fs.lstatSync(abs);
      if (st.isFile() && st.size <= 256 * 1024 && st.mtimeMs === node.mtimeMs) {
        const source = fs.readFileSync(abs, "utf8");
        if (!/"""|\$@?"|@\$"/.test(source)) clean = stripCommentsAndStrings(source, "csharp");
      }
    } catch { /* No exact identity claim for an unavailable source. */ }
    sources.set(target.file, clean);
  }
  const clean = sources.get(target.file);
  if (clean == null || /^\s*#/m.test(clean)) return false;
  const namespaces = [...clean.matchAll(/\bnamespace\s+([\w.]+)\s*([;{])/g)];
  if (node.namespace ? namespaces.length !== 1 || namespaces[0][1] !== node.namespace || namespaces[0][2] !== ";" : namespaces.length !== 0) return false;
  return [...clean.matchAll(new RegExp(`\\b${leaf}\\s*(?:<[^<>]*>)?\\s*\\(`, "g"))].length === 1;
}

function csharpInference(index: GraphIndex, caller: CodeSymbol, target: CodeSymbol, peers: CodeSymbol[], receiver?: string, hint?: string) {
  if (receiver?.startsWith("global::")) {
    const identity = receiver + target.name.split(".").at(-1);
    return identity === csharpName(index,target) && peers.filter(s => csharpName(index,s) === identity).length === 1;
  }
  const owner = target.name.split(".")[0];
  if (!receiver || receiver === "this." || receiver === "this?.") {
    return caller.file === target.file && caller.name.startsWith(`${owner}.`)
      && peers.filter(s => s.file === target.file && s.name === target.name).length === 1;
  }
  // A callsite hint can rule out a candidate, but cannot resolve it. If the
  // receiver is a class spelling, keep requiring the exact owner spelling.
  if (peers.length !== 1 || (hint && hint !== target.name) || /^base\??\.$/.test(receiver)) return false;
  return /^[A-Z]/.test(receiver) ? receiver === `${owner}.` : /^[a-z_]\w*\??\.$/.test(receiver);
}
