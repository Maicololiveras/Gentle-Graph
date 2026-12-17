import {protocolLiteral} from "./protocol-name.ts";
import {literalSites,containingSymbol} from "./protocol-literal.ts";
import {gitGrepFilesSync,GitScopeError} from "./git-scope.ts";
import path from "node:path";
import { queryLookup,symbolNames } from "./store.ts";
import { isTestFile,resolveImport } from "./languages/registry.ts";
import { indexSpecificFiles,syncSymbolIndex,cachedScope } from "./indexer.ts";
import {componentMatches,bindingMatches,readBoundedSnippet,searchFrontier,runSync,queryCoverage,failedGitScope,type QueryScope,type QuerySteps} from "./query-shared.ts";
import {callRelationships,callable} from "./relationship-evidence.ts";
import {gitPartialReason} from "./checkout-context.ts";
import type {CodeSymbol,InspectResult,SymbolRef,QueryTrace} from "./types.ts";
/**
 * @gentle-domain graph
 * @gentle-reuse Inspecciona firma, código acotado, callees y callers de un símbolo hasta depth saltos.
 */
function contractKeys(s:CodeSymbol){return s.file.endsWith(".svelte") && /\.(prop|event)\./.test(s.name)?[s.name]:symbolNames(s.name);}
const JS_BUILTIN_CALLS = new Set([
  "parse","stringify","trim","trimStart","trimEnd","split","join","slice","splice","map","filter","reduce","forEach",
  "push","pop","shift","unshift","includes","indexOf","lastIndexOf","startsWith","endsWith","replace","replaceAll",
  "match","matchAll","test","exec","keys","values","entries","assign","from","isArray","resolve","reject","all",
  "allSettled","race","then","catch","finally","log","warn","error","info","debug","now","toLowerCase","toUpperCase",
  "toString","valueOf","has","get","set","delete","add","clear","sort","flat","flatMap","find","findIndex","some","every"
]);
function compatibleLanguage(from?:string, to?:string):boolean {
  if (!from || !to) return true;
  if (from === to) return true;
  const jsFamily = (l:string) => l === "typescript" || l === "javascript" || l === "svelte";
  if (jsFamily(from) && jsFamily(to)) return true;
  if ((from === "csharp" || from === "xaml") && (to === "csharp" || to === "xaml")) return true;
  return false;
}
export function graphInspect(symbolQuery:string, options:{projectRoot?: string; depth?: number; maxMatches?: number}={}):InspectResult[] {
  const root=path.resolve(options.projectRoot??process.cwd());
  function inspect(scope:QueryScope){
    const deadline=performance.now()+1500;
    return runSync(root,inspectSteps(symbolQuery,options,root,scope,deadline),deadline);
  }
  try{return inspect(syncSymbolIndex(root));}
  catch(error){if(!(error instanceof GitScopeError))throw error;
    return inspect(failedGitScope(cachedScope(root),error));
  }
}
export function* inspectSteps(symbolQuery:string, options:{projectRoot?: string; depth?: number; maxMatches?: number},resolved:string,scope:QueryScope,deadline=performance.now()+1500, observeTrace?:(trace:QueryTrace)=>void):QuerySteps<InspectResult[]> {
  const maxDepth = Math.max(1, Math.min(3, options.depth ?? 1));
  const maxMatches = options.maxMatches ?? 5;
  const { index } = scope;
  const coverage = queryCoverage(scope);
  const search = searchFrontier(resolved, scope,coverage,deadline);
  function finish(results: InspectResult[]) {
    if (coverage.incomplete("source-size-limit")) scope.degraded=true;
    const trace = coverage.trace();
    if (trace) observeTrace?.(trace);
    return results.map(result=>({...result,trace}));
  }
  const name = symbolQuery.split("#").at(-1) ?? symbolQuery;
  if (protocolLiteral(symbolQuery) === symbolQuery) {
    const candidates = scope.mode === "jit" ? coverage.rows(yield [name],scope.git) : Object.keys(index.files);
    const identifiers = new Set<string>();
    const sites = literalSites(resolved, candidates ?? Object.keys(index.files), name, identifiers);
    // Parse actual identifiers fully so a declared snake_case function keeps
    // normal symbol semantics. Quoted-only references need just lexical ranges.
    indexSpecificFiles(resolved,identifiers,{index,paths:scope.paths});
    if (!queryLookup(index).symbolByName.has(name) && sites.length) {
      const references: InspectResult[] = [];
      for (const site of sites) {
        indexSpecificFiles(resolved,[site.file],{index,paths:scope.paths,preview:true});
        const symbol = containingSymbol(index.files[site.file]?.symbols ?? [],site.line);
        if (!symbol) continue;
        references.push({symbol,literalReference:{name,line:site.line},snippet:"",callers:[],callees:[]});
        if(references.length>=Math.min(3,maxMatches))break;
      }
      if(references.length)return finish(references);
    }
  } else {
    yield* search([name]);
    if (scope.mode === "jit" && !coverage.incomplete("source-size-limit") && name && !queryLookup(index).symbolByName.has(name)) {
      // Partial queries can match a mixed-case declaration or only its path.
      const lower = symbolQuery.toLowerCase();
      const files=new Set<string>();
      const limit=80;
      function add(file:string){
        files.add(file);
        if(files.size<=limit)return true;
        files.delete(file);
        coverage.mark("candidate-limit");
        return false;
      }
      for(const file of scope.knownFiles){
        if(performance.now()>=deadline){coverage.mark("deadline");break;}
        if(file.toLowerCase().includes(lower) && !add(file))break;
      }
      const remaining=Math.ceil(deadline-performance.now());
      if(remaining>0){
        try {
          const hits=gitGrepFilesSync(resolved,name,limit+1,remaining,true);
          coverage.rows(hits,scope.git);
          if(hits && hits.length>limit)coverage.mark("candidate-limit");
          for(const file of hits??[])if(!add(file))break;
        }catch(error){if(!(error instanceof GitScopeError))throw error;coverage.mark(gitPartialReason(error));}
      }else coverage.mark("deadline");
      const {stats}=indexSpecificFiles(resolved,files,{index,paths:scope.paths,deadline});
      if(stats.scanned<files.size)coverage.mark("deadline");
    }
  }
  // A receiver may be a local instance of a directly imported class.
  if(scope.mode==="jit"){
    const roots=queryLookup(index).symbolByName.get(name)??[];
    for(const file of new Set(roots.map(s=>s.file))){
      if(/\.[cm]?[jt]sx?$/.test(file))indexSpecificFiles(resolved,[file],{index:scope.index,paths:scope.paths,followImports:1});
    }
  }
  let frontierNames = new Set([name]);
  for (let hop = 0; scope.mode === "jit" && hop < maxDepth; hop++) {
    const lookup = queryLookup(index);
    const next = new Set<string>();
    for (const key of frontierNames) {
      for (const sym of lookup.symbolByName.get(key) ?? []) for (const call of sym.importCallees??sym.calls) next.add(call);
      if (hop + 1 < maxDepth) for (const caller of lookup.callersByName.get(key) ?? []) next.add(caller.name);
    }
    if (!(yield* search(next))) break;
    frontierNames = next;
  }
  const { symbolByName: byName, symbolById, callersByName } = queryLookup(index);
  const qLower = symbolQuery.toLowerCase();
  const byId = symbolById.get(symbolQuery);
  const exact = byId ? [byId] : byName.get(symbolQuery) ?? [];
  const partial =
    exact.length > 0
      ? exact
      : queryLookup(index).partial(qLower,maxMatches);

  const results: InspectResult[] = partial.slice(0, maxMatches).map((rootSym) => {
    const evidence: NonNullable<InspectResult["evidence"]> = (rootSym.sites ?? [])
      .filter(s => s.role === "Execute" || s.role === "CanExecute")
      .map(site => ({ ...site, file: rootSym.file }));
    const collectSites = (target: CodeSymbol, roles: string[], via?: string[]) => {
      const keys = new Set(symbolNames(target.name));
      const candidates = new Set([...keys].flatMap(key => callersByName.get(key) ?? []));
      for (const caller of candidates) {
        if (!bindingMatches(index, caller, target)) continue;
        for (const site of caller.sites ?? []) {
          if (!roles.includes(site.role) || !keys.has(site.target)) continue;
          if (site.role === "Test call" && (site.qualified !== target.name || byName.get(target.name)?.length !== 1)) continue;
          evidence.push({ ...site, file: caller.file, via });
        }
      }
    };
    collectSites(rootSym, ["Binding", "Test call"]);
    const callees: SymbolRef[] = [];
    const seenCallees = new Set<string>([rootSym.name]);
    const routes = new Map<string, string[]>([[rootSym.id, [rootSym.name]]]);
    let frontier: CodeSymbol[] = [rootSym];

    for (let hop = 1; hop <= maxDepth; hop++) {
      const nextFrontier: CodeSymbol[] = [];
      for (const node of frontier) {
        for (const callName of node.calls) {
          if (seenCallees.has(callName)) continue;
          seenCallees.add(callName);
          const qualified = node.qualifiedCalls?.filter(ref => ref.endsWith(`.${callName}`));
          let key: string | undefined;
          if (!qualified) key = callName;
          else if (qualified.length === 1) key = qualified[0];
          const nodeLang = index.files[node.file]?.language;
          const candidates = key ? byName.get(key)?.filter(c => compatibleLanguage(nodeLang, index.files[c.file]?.language)) : undefined;
          const nearby = () => {
            const imports=new Set(index.files[node.file].imports.map(spec=>resolveImport(node.file,spec,scope.paths,resolved)));
            return candidates?.filter(c=>imports.has(c.file) || c.file===node.file);
          };
          let possible = candidates;
          if (node.localCallees?.includes(callName)) possible = candidates?.filter(c=>c.file===node.file);
          else if (node.importCallees && !node.importCallees.includes(callName)) possible = nearby();
          else if ((nodeLang === "typescript" || nodeLang === "javascript" || nodeLang === "svelte") && JS_BUILTIN_CALLS.has(callName) && !node.importCallees?.includes(callName)) possible = nearby();
          const resolvedTarget = possible?.length === 1 ? possible[0] : undefined;
          callees.push(
            resolvedTarget
              ? { name: callName, file: resolvedTarget.file, line: resolvedTarget.line, hop }
              : { name: callName, hop }
          );
          if (resolvedTarget) {
            nextFrontier.push(resolvedTarget);
            if (rootSym.sites?.some(s => s.role === "Execute")) {
              const via = routes.get(node.id)!;
              routes.set(resolvedTarget.id, [...via, resolvedTarget.name]);
              collectSites(resolvedTarget, ["Test call"], via);
            }
          }
        }
      }
      frontier = nextFrontier;
    }

    const callers: SymbolRef[] = [];
    const seenCallers = new Set<string>([rootSym.id]);
    let previous = [rootSym];
    let callerTargets = new Set<string>(contractKeys(rootSym));

    for (let hop = 1; hop <= maxDepth; hop++) {
      const nextTargets = new Set<string>();
      const found: CodeSymbol[] = [];
      for (const candidate of [...callerTargets].flatMap(name => callersByName.get(name) ?? [])) {
        if (seenCallers.has(candidate.id) || !previous.some(t=>componentMatches(index,scope.paths,candidate,t))) continue;
        if (candidate.file.endsWith(".xaml") && !previous.some(t => candidate.calls.some(name => symbolNames(t.name).includes(name)) && bindingMatches(index, candidate, t))) continue;
        if (candidate.qualifiedCalls && isTestFile(candidate.file) &&
            !candidate.qualifiedCalls.some(ref => callerTargets.has(ref) && byName.get(ref)?.length === 1)) continue;
        if (candidate.calls.some((c) => callerTargets.has(c))) {
          seenCallers.add(candidate.id);
          found.push(candidate);
          const site = candidate.sites?.find(s => s.role !== "Call" && callerTargets.has(s.qualified ?? s.target));
          callers.push({ name: candidate.name, file: candidate.file, line: site?.line ?? candidate.line, hop });
          for (const key of contractKeys(candidate)) nextTargets.add(key);
        }
      }
      previous = found;
      callerTargets = nextTargets;
      if (callerTargets.size === 0) break;
    }

    const implementations: SymbolRef[] = [];
    if (["interface","class","struct","trait","record"].includes(rootSym.kind)) {
      const language = index.files[rootSym.file].language;
      const peers = (byName.get(rootSym.name) ?? []).filter(s => s.kind === rootSym.kind && index.files[s.file].language === language);
      for (const candidate of queryLookup(index).implementationsByContract.get(rootSym.name) ?? []) {
        if (index.files[candidate.file].language !== language) continue;
        // An unqualified base name alone cannot attribute a homonymous contract.
        if (peers.length !== 1) continue;
        implementations.push({ name: candidate.implementationName ?? candidate.name, file: candidate.file, line: candidate.line, hop: 1 });
      }
    }
    return {
      ...(exact.length > 1 && !byId ? { alternatives: exact.map(s => s.id) } : {}),
      evidence,
      implementations,
      symbol: rootSym,
      snippet: readBoundedSnippet(resolved, rootSym.file, rootSym.line, rootSym.endLine),
      callees,
      callers
    };
  });
  const namespaces = new Set(results.flatMap(({symbol:s}) => callable(s) && s.file.endsWith(".cs") && index.files[s.file]?.namespace ? [index.files[s.file].namespace] : []));
  if (namespaces.size) yield* search(namespaces);
  for (const row of results) row.relationships = callRelationships(index, scope.paths, [row.symbol], maxDepth, deadline, coverage);
  return finish(results);
}
