import {coChanged} from "./history.ts";
import {moduleImpact,moduleProjection,jsModule,possibleModuleDefinitions} from "./impact-modules.ts";
import {GitScopeError} from "./git-scope.ts";
import path from "node:path";
import { queryLookup,loadArchGuide,symbolNames } from "./store.ts";
import { isTestFile } from "./languages/registry.ts";
import { indexSpecificFiles,syncGraphIndex,syncSymbolIndex,cachedScope } from "./indexer.ts";
import fs from "node:fs";
import {componentMatches,bindingMatches,searchFrontier,runSync,queryCoverage,failedGitScope,type QueryScope,type QuerySteps} from "./query-shared.ts";
import {callRelationships,callable} from "./relationship-evidence.ts";
import type {CodeSymbol,ImpactResult,SymbolRef} from "./types.ts";
/**
 * @gentle-domain graph
 * @gentle-reuse Calcula el radio de impacto (directo y transitivo), tests relacionados y patrones afectados.
 */
export function graphImpact(target:string, options:{projectRoot?: string; scope?:string; budgetMs?:number}={}):ImpactResult {
  const root=path.resolve(options.projectRoot??process.cwd());
  const deadline=performance.now()+Math.min(1500,Math.max(0,options.budgetMs??1500));
  try{return runSync(root,impactSteps(target,options,root,options.scope?syncGraphIndex(root,{scope:options.scope}):syncSymbolIndex(root),deadline),deadline);}
  catch(error){if(!(error instanceof GitScopeError))throw error;
    return runSync(root,impactSteps(target,options,root,failedGitScope(cachedScope(root),error),deadline),deadline);
  }
}
export function* impactSteps(target:string, options:{projectRoot?: string; scope?:string; budgetMs?:number},resolved:string,scope:QueryScope, deadline:number,checkpoint?:(partial:ImpactResult)=>void):QuerySteps<ImpactResult> {
  const { index } = scope;
  const coverage = queryCoverage(scope);
  const search = searchFrontier(resolved, scope,coverage,deadline);
  const isFile = scope.paths.has(target);
  if (scope.mode === "jit" && isFile) indexSpecificFiles(resolved, [target], { index:scope.index, paths: scope.paths, followImports: 1 });
  const owner=target.includes("#")?target.slice(0,target.lastIndexOf("#")):undefined;
  const term=target.split("#").at(-1)??target;
  let initialHits:string[]|null=null;
  if(scope.mode==="jit" && !isFile){
    if(owner && scope.paths.has(owner)){
      indexSpecificFiles(resolved,[owner],{index:scope.index,paths:scope.paths,deadline});
    } else {
      const reply=yield [term];
      initialHits=coverage.rows(reply,scope.git);
      if(initialHits)indexSpecificFiles(resolved,possibleModuleDefinitions(resolved,initialHits,term,coverage),{index:scope.index,paths:scope.paths,deadline});
      else if (reply || scope.git) scope.degraded=true;
    }
  }
  function identifyRoots(){
    const lookup=queryLookup(index);
    const exact=lookup.symbolById.get(target);
    if(exact)return [exact];
    return isFile ? index.files[target]?.symbols??[] : lookup.symbolByName.get(target)??[];
  }
  function moduleRoots(symbols:CodeSymbol[]){
    return symbols.length>0 && symbols.every(s=>jsModule(s.file)
      && (index.files[s.file].imports.length || index.files[s.file].exports.length));
  }
  let initial=identifyRoots();
  let scoped=moduleRoots(initial);
  if(!scoped){
    // Other adapters expand aliases such as WPF's generated SaveCommand → Save.
    yield* search(isFile ? (index.files[target]?.symbols??[]).map(s=>s.name) : [term]);
    initial=identifyRoots();
    scoped=moduleRoots(initial);
  }
  const live = new Map<string, boolean>();
  function exists(file: string) {
    if (!live.has(file)) {
      try { live.set(file, fs.lstatSync(path.join(resolved, file)).isFile()); }
      catch { live.set(file, false); }
    }
    return live.get(file)!;
  }
  const alternatives = isFile ? [] : (queryLookup(index).symbolByName.get(target) ?? []).filter(s => s.kind === "property" && exists(s.file));
  if (alternatives.length > 1) return { target, ...(scope.degraded ? {partial:true} : {}),
    trace:coverage.trace(), alternatives: alternatives.map(s => s.id),
    directCallers: [], transitiveCallers: [], affectedFiles: [], relatedTests: [], affectedPatterns: [] };
  const guide = loadArchGuide(resolved);
  const expandedScopes=new Set<string>();
  const packages=new Map<string,string>();
  function goPackage(file:string){
    if(!packages.has(file)){
      let name="";
      try{name=fs.readFileSync(path.join(resolved,file),"utf8").match(/^\s*package\s+(\w+)/m)?.[1]??"";}catch{}
      packages.set(file,name);
    }
    return packages.get(file);
  }
  // These modifiers have a language-defined scope. Other adapters can describe
  // package-internal or conventionally private symbols, so keep their rules.
  function visibility(s:CodeSymbol){
    if(s.exported)return "external";
    if(s.file.endsWith(".go"))return "package";
    if(/\bprivate\b/.test(s.signature)){
      if(s.file.endsWith(".cs"))return "partial-type";
      if(/\.(?:java|kt|kts|swift)$/.test(s.file))return "file";
    }
    return "external";
  }
  function inScope(source:CodeSymbol,caller:CodeSymbol){
    if(source.file===caller.file)return true;
    if(!componentMatches(index,scope.paths,caller,source))return false;
    switch(visibility(source)){
      case "file":return false;
      case "package":return caller.file.endsWith(".go") && path.posix.dirname(source.file)===path.posix.dirname(caller.file) && goPackage(source.file)===goPackage(caller.file);
      case "partial-type":{
        if(`${caller.file}.cs`===source.file && caller.file.endsWith(".xaml"))return true;
        const owner=source.name.split(".")[0];
        return caller.file.endsWith(".cs") && caller.name.startsWith(`${owner}.`)
          && index.files[caller.file]?.namespace===index.files[source.file]?.namespace
          && index.files[caller.file]?.symbols.some(s=>s.name===owner && /\bpartial\b/.test(s.signature));
      }
      default:return true;
    }
  }

  function traverse() {
    const { importers, symbolById, symbolByName, callersByName } = queryLookup(index);
    const byId = symbolById.get(target);
    const roots = byId ? [byId] : index.files[target]?.symbols ?? symbolByName.get(target) ?? [];
    const seen = new Set(roots.map(s => s.id));
    let frontier = roots.length ? roots.flatMap(s => [...(s.file.endsWith(".svelte") && /\.(prop|event)\./.test(s.name)?[s.name]:symbolNames(s.name)), ...(s.contracts ?? [])]) : [target];
    const directCallers: SymbolRef[] = [];
    const transitiveCallers: SymbolRef[] = [];
    let previous = roots;
    for (let hop = 1; frontier.length && performance.now()<deadline; hop++) {
      const found: CodeSymbol[] = [];
      const next = new Set<string>();
      for (const name of frontier) {
        for (const s of callersByName.get(name) ?? []) {
          if (seen.has(s.id) || !exists(s.file)) continue;
          if(previous.length && !previous.some(t=>(symbolNames(t.name).includes(name) || t.contracts?.includes(name)) && inScope(t,s)))continue;
          if (s.file.endsWith(".xaml") && !previous.filter(t => symbolNames(t.name).includes(name)).some(t => bindingMatches(index, s, t))) continue;
          if (s.qualifiedCalls && isTestFile(s.file) && !previous.some(t => s.qualifiedCalls!.includes(t.name) && symbolByName.get(t.name)?.length === 1)) continue;
          found.push(s);
          seen.add(s.id);
          for (const key of symbolNames(s.name)) next.add(key);
          (hop === 1 ? directCallers : transitiveCallers).push({ name: s.name, file: s.file, line: s.line, hop });
        }
      }
      previous = found;
      frontier = [...next];
    }

    if (frontier.length && performance.now()>=deadline) coverage.mark("deadline");
    const origins = new Set(roots.map(s => s.file));
    if (Object.hasOwn(index.files, target)) origins.add(target);
    const dependentFiles = new Set([...directCallers, ...transitiveCallers].flatMap(c => c.file ? [c.file] : []));
    for (const s of roots) if (s.kind === "property") dependentFiles.add(s.file);
    const visited = new Set([...origins, ...dependentFiles]);
    for (const file of visited) {
      for (const dependent of importers.get(file) ?? []) {
        if (!exists(dependent)) continue;
        visited.add(dependent);
        if (!origins.has(dependent)) dependentFiles.add(dependent);
      }
    }
    const affectedFiles = [...dependentFiles];

    return { origins, affectedFiles, directCallers, transitiveCallers, contracts: roots.flatMap(s => s.contracts ?? []) };
  }
  const projected = scoped && scope.mode==="jit" ? coverage.rows(yield moduleProjection) : null;
  const modular=scoped && (scope.mode==="full" || projected!==null);
  const modules = modular ? yield* moduleImpact(resolved,scope,initial,projected,deadline,coverage) : undefined;
  let closure = modules ?? traverse();
  if(checkpoint) checkpoint({target,trace:coverage.trace(),directCallers:closure.directCallers,
    transitiveCallers:closure.transitiveCallers,affectedFiles:closure.affectedFiles,partial:true,
    relatedTests:closure.affectedFiles.filter(isTestFile),affectedPatterns:[]});
  while (!modular && scope.mode === "jit" && performance.now()<deadline) {
    const terms:string[]=[];
    const localFiles=new Set<string>();
    for(const ref of [...closure.directCallers,...closure.transitiveCallers]){
      const symbol=index.files[ref.file]?.symbols.find(s=>s.name===ref.name && s.line===ref.line);
      const scopeKind=symbol && visibility(symbol);
      if(scopeKind==="file")continue;
      if(scopeKind==="package"){
        const dir=path.posix.dirname(ref.file);
        if(!expandedScopes.has(dir)){
          expandedScopes.add(dir);
          for(const f of scope.knownFiles)if(f.endsWith(".go") && path.posix.dirname(f)===dir && goPackage(f)===goPackage(ref.file))localFiles.add(f);
        }
      } else if(scopeKind==="partial-type"){
        const owner=ref.name.split(".")[0];
        // A split C# type is discoverable by its owner even for a generic private method.
        if(index.files[ref.file].symbols.some(s=>s.name===owner && /\bpartial\b/.test(s.signature)))terms.push(owner);
      } else terms.push(ref.name);
    }
    if(localFiles.size)indexSpecificFiles(resolved,localFiles,{index:scope.index,paths:scope.paths,deadline});
    terms.push(...closure.contracts);
    const paths: string[] = [];
    for (const file of [...closure.origins, ...closure.affectedFiles]) {
      const stem = path.posix.parse(file).name;
      // Directory imports can resolve to index.ts even via "." or "..".
      paths.push(stem === "index" ? "." : stem);
    }
    if (!(yield* search(terms,paths)) && !localFiles.size) break;
    closure = traverse();
  }
  if (!modular && scope.mode === "jit" && performance.now() >= deadline) coverage.mark("deadline");
  const { origins, affectedFiles, directCallers, transitiveCallers } = closure;
  const relationshipRoots = (modular?initial:identifyRoots()).filter(s=>exists(s.file));
  const namespaces = new Set(relationshipRoots.flatMap(s => callable(s) && s.file.endsWith(".cs") && index.files[s.file]?.namespace ? [index.files[s.file].namespace] : []));
  if (namespaces.size) yield* search(namespaces);
  const relationships = callRelationships(index, scope.paths, relationshipRoots, Infinity, deadline,
    coverage, (callee,caller)=>inScope(callee,caller)&&exists(caller.file), modules?.moduleCallers, modules?.affectedFiles);
  if(isFile && !relationships.context.length && !relationships.paths.length){
    for(const file of affectedFiles)relationships.context.push({kind:"file-level",file});
  }
  // .Tests projects can contain helpers, GlobalUsings and build metadata.
  const testSource = (file: string) => isTestFile(file) && (!file.toLowerCase().endsWith(".cs")
    || /Tests?\.cs$/i.test(file)
    || index.files[file]?.symbols.some(s => s.kind === "method" && /\[(?:Test|Fact|Theory|TestCase|TestMethod)\b/.test(s.signature)));
  const dependencyTests = affectedFiles.filter(testSource);
  const stem = (file: string) => path.posix.parse(file).name.toLowerCase();
  const stems = new Set([...origins, ...affectedFiles.filter(f => !isTestFile(f))].map(stem));
  const namedTests = scope.tests.filter(file => {
    if (!testSource(file)) return false;
    const subject = stem(file).replace(/^test_/, "").replace(/(?:[._-]?(?:tests?|spec))$/, "");
    return stems.has(subject) && exists(file);
  });
  const relatedTests = [...new Set([...dependencyTests, ...namedTests])];
  const affectedPatterns = guide.patterns.filter(
    (p) => p.entry.includes(target) || p.files.includes(target) || p.files.some((f) => affectedFiles.includes(f))
  );

  return {
    target,
    coChanged: origins.size===1 && performance.now()+25<deadline ? coChanged(resolved,[...origins][0],options.scope) : undefined,
    // The legacy text flags interrupted analysis. Detailed output also
    // reports deterministic limits that existed before traceability.
    ...(scope.degraded || performance.now()>=deadline ? {partial:true}:{}),
    trace:coverage.trace(),
    relationships,
    directCallers,
    transitiveCallers,
    affectedFiles,
    relatedTests,
    dependencyTests,
    namedTests: namedTests.filter(file => !dependencyTests.includes(file)),
    affectedPatterns
  };
}
