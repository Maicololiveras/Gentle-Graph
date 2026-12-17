import {protocolLiterals} from "./protocol-name.ts";
import { literalSites, containingSymbol} from "./protocol-literal.ts";
import {gitGrepFilesSync,gitTextSync,GitScopeError} from "./git-scope.ts";
import {httpRouteSearchTerms,httpRouteSites,localFetchSites,parseHttpIntent,scoreHttpRoutes,type HttpIntent} from "./http-route-evidence.ts";
import type {LaravelRouteSite} from "./laravel-route-evidence.ts";
import {createRequire} from "node:module";
import {guideCallCohesion} from "./guide-call-cohesion.ts";
import {coChanged} from "./history.ts";
import {existingBackend,sqliteBackend} from "./sqlite-backend.ts";
import path from "node:path";
import fs from "node:fs";
import { detectArchitecture,type ArchitectureCache } from "./arch-detector.ts";
import { guideMatcher, rankModules, recommendPath, tokenizeIntent, isFixturePath, testsOnly } from "./arch-guide.ts";
import {runSync} from "./query-shared.ts";
import { inspectSteps } from "./query-inspect.ts";
import { getLookup,loadArchGuide,searchIndexedFiles,saveGraphIndex } from "./store.ts";
import { guideTest,isTestFile,parseSourceFile,resolveImport } from "./languages/registry.ts";
import { indexSpecificFiles, listWorkspaceFiles, syncGraphIndex } from "./indexer.ts";
import {guideTestRange,inferredDispatchSite,namedGuideConstant} from "./guide-test-range.ts";
import {planGuideHeader} from "./format.ts";
import {stripCommentsAndStrings} from "./languages/lexer-core.ts";
import { gitPartialReason } from "./checkout-context.ts";
import { queryCoverage, type QueryCoverage, type QueryScope } from "./query-shared.ts";
import type { GuideRecommendation, CodeSymbol, GraphIndex, FileNode } from "./types.ts";
/**
 * @gentle-domain graph
 * @gentle-reuse Punto de entrada principal para guiar al agente antes de crear archivos o abstracciones nuevas.
 */
export function graphGuide(
  intent: string,
  options: { projectRoot?: string; scope?:string; limit?: number; includeSnippets?: boolean } = {}
): GuideRecommendation {
  const resolved = path.resolve(options.projectRoot ?? process.cwd());
  return guideFromScope(intent,options,resolved,syncGraphIndex(resolved,{scope:options.scope,guidePreview:!options.includeSnippets}));
}
function guideIdentifiers(intent:string){
  // Bare prose is not a symbol reference. Accept code-like names, or
  // ordinary identifiers explicitly marked with backticks or call syntax.
  const identifiers=new Set<string>();
  for(const m of intent.matchAll(/`(?:[$_\p{ID_Start}][$\p{ID_Continue}]*\.)*([$_\p{ID_Start}][$\p{ID_Continue}]*)`|([$_\p{ID_Start}][$\p{ID_Continue}]*)(\s*\()?/gu)){
    if(m[1] || m[3] || /[a-z][A-Z]|[_$]|^[A-Z][A-Z0-9_]+$/.test(m[2]))identifiers.add(m[1] ?? m[2]);
  }
  return identifiers;
}

const routeExtensions=[".ts",".js",".mts",".cts",".mjs",".cjs",".cs"];
const isRouteFile=(file:string)=>routeExtensions.includes(path.posix.extname(file).toLowerCase());
const loadLaravelEvidence=createRequire(import.meta.url);
type RouteGuideEvidence={score:number;site?:{line:number;literal:string}};
function guideRouteSites(root:string,scope:QueryScope,query:HttpIntent,onlyTests:boolean,coverage:QueryCoverage){
  const files=new Set<string>();
  const manifests=new Set(onlyTests?[]:scope.manifests.filter(f=>path.posix.basename(f)==="composer.json"));
  const laravelRoute=(file:string)=>manifests.size>0 && /(?:^|\/)routes\/web\.php$/.test(file);
  const localClient=(file:string)=>manifests.size>0 && /(?:^|\/)resources\/js\/.*\.[cm]?[jt]sx?$/i.test(file);
  const eligible=(file:string)=>scope.paths.has(file) && !/(?:^|\/)(?:vendor|node_modules)\//i.test(file) &&
    (isRouteFile(file) || laravelRoute(file) || localClient(file)) && guideTest(file)===onlyTests;
  const term=httpRouteSearchTerms(query).reduce((best,part)=>part.length>=best.length?part:best,"");
  if(scope.git && term){
    try{
      const rows=coverage.rows(gitTextSync(root,["grep","--untracked","-I","-z","-l","-F","-f","-","--",
        ...routeExtensions.map(ext=>`:(glob,icase)**/*${ext}`),
        ...(manifests.size?[":(glob)**/routes/web.php",":(glob)**/resources/js/**/*.tsx",":(glob)**/resources/js/**/*.jsx",":(exclude,glob)**/vendor/**"]:[]),
        ":(exclude,glob)**/.gentle-graph/**",":(exclude,glob)**/node_modules/**"],`${term}\n`,400,64*1024)?.split("\0")??null);
      for(const file of rows??[]){
        if(eligible(file))files.add(file);
        if(files.size===48)break;
      }
    }catch(error){if(!(error instanceof GitScopeError))throw error;coverage.mark(gitPartialReason(error));}
  }
  if(!files.size)for(const file of scope.knownFiles){
    if(eligible(file))files.add(file);
    if(files.size===24)break;
  }
  const results=new Map<string,RouteGuideEvidence>();
  const routes: {composer:string; hit:LaravelRouteSite; score:number}[]=[];
  const clients: {file:string; composer:string; method:string; pathname:string; line:number; score:number}[]=[];
  const nearestComposer=(file:string)=>{
    for(let dir=path.posix.dirname(file);;dir=path.posix.dirname(dir)){
      const manifest=path.posix.join(dir,"composer.json");
      if(manifests.has(manifest))return manifest;
      if(dir===".")return;
    }
  };
  const safeRead=(file:string)=>{
    const location=path.join(root,file);
    const stat=fs.lstatSync(location,{throwIfNoEntry:false});
    if(!stat?.isFile() || stat.size>256*1024)return;
    const rel=path.relative(fs.realpathSync(root),fs.realpathSync(location));
    if(rel.replaceAll(path.sep,"/")!==file)return;
    return fs.readFileSync(location,"utf8");
  };
  const composers=new Map<string,string|undefined>();
  for(const file of files)try{
    if(laravelRoute(file)){
      const composer=nearestComposer(file);
      const source=safeRead(file);
      if(!composer || !source)continue;
      if(!composers.has(composer))composers.set(composer,safeRead(composer));
      const data=composers.get(composer);
      if(!data)continue;
      const scopePrefix=composer.slice(0,-"composer.json".length);
      const {parseLaravelRoutes}=loadLaravelEvidence("./laravel-route-evidence.ts") as typeof import("./laravel-route-evidence.ts");
      for(const hit of parseLaravelRoutes(file,source,composer,data,target=>{
        if(!scope.paths.has(target) || !target.startsWith(scopePrefix) || nearestComposer(target)!==composer)return;
        const contents=safeRead(target);
        if(contents!==undefined)return parseSourceFile(root,target,contents);
      })){
        const score=scoreHttpRoutes(query,[hit]);
        if(score>0)routes.push({composer,hit,score});
      }
      continue;
    }
    const location=path.join(root,file);
    const stat=fs.lstatSync(location);
    if(!stat.isFile() || stat.size>256*1024)continue;
    const source=localClient(file)?safeRead(file):fs.readFileSync(location,"utf8");
    if(source===undefined)continue;
    if(localClient(file)){
      const composer=nearestComposer(file);
      const prefix=composer?.slice(0,-"composer.json".length);
      if(composer && file.startsWith(prefix+"resources/js/"))for(const item of localFetchSites(file,source)){
        const score=scoreHttpRoutes(query,[item]);
        if(score>0 && item.method)clients.push({file,composer,method:item.method,pathname:item.pathname,line:item.line,score});
      }
    }
    const sites=httpRouteSites(file,source);
    const score=scoreHttpRoutes(query,sites);
    if(!score)continue;
    if(score<0){results.set(file,{score});continue;}
    const site=sites.find(site=>scoreHttpRoutes(query,[site])===score)!;
    results.set(file,{score,site:{line:site.line,literal:site.method?`${site.method} ${site.pathname}`:site.pathname}});
  }catch(error){if(!(error instanceof Error) || !("code" in error))throw error;}
  for(const {composer,hit,score} of routes){
    // Same-package, single literal declaration. Do not infer a relationship
    // for identical routes in different Laravel applications.
    const label=`${hit.method} ${hit.pathname}`;
    if(routes.filter(r=>r.composer===composer && r.hit.method===hit.method && r.hit.pathname===hit.pathname).length!==1)continue;
    results.set(hit.file,{score:score+2,site:{line:hit.line,literal:`${label} [Laravel route]`}});
    if(!results.has(hit.controllerFile))results.set(hit.controllerFile,{score:score+1,
      site:{line:hit.controllerLine,literal:`${label} [Laravel controller]`}});
    for(const client of clients)if(client.composer===composer && client.method===hit.method && client.pathname===hit.pathname && !results.has(client.file))
      results.set(client.file,{score:client.score,site:{line:client.line,literal:`${label} [HTTP client]`}});
  }
  return results;
}

// Even a file matching every alias gains less than one literal symbol match.
const shadowBonus=(hits:number)=>Math.min(1.75,0.75*hits);
function addShadowPriorities(index:GraphIndex,files:Iterable<string>,shadows:string[],priorities:Map<string,number>){
  if(!shadows.length)return;
  for(const file of files){
    const node=index.files[file];
    if(!node)continue;
    const name=file.toLowerCase();
    const symbols=node.symbols.map(symbol=>symbol.name.toLowerCase());
    const exported=node.exports.map(name=>name.toLowerCase());
    const bonus=shadowBonus(shadows.filter(token=>name.includes(token) || symbols.some(name=>name.includes(token)) ||
      exported.some(name=>name.includes(token))).length);
    if(bonus)priorities.set(file,(priorities.get(file)??0)+bonus);
  }
}

const normalizedInventories=new WeakMap<string[],string[]>();
function rankGuidePaths(files:string[], words:string[], referenced:Set<string>, dirty:Set<string>, matches:Set<string>, onlyTests:boolean, priorities = new Map<string,number>(), shadows:string[]=[]){
    if (onlyTests && !words.length) words=["test"];
    const tokens = words.includes("configuration") ? [...words, "config"] : words;
    const ranked: { file: string; score: number }[] = [];
    const pathOnly = !priorities.size && !matches.size && !referenced.size && !dirty.size;
    let names=normalizedInventories.get(files);
    // Every hit has the same score in this case. The general loop would
    // walk the rest of a large inventory even after its stable top 15 is full.
    if(pathOnly && tokens.length===1 && !shadows.length){
      for(let i=0;i<files.length && ranked.length<15;i++){
        if((names?.[i] ?? files[i].toLowerCase()).includes(tokens[0]) && guideTest(files[i])===onlyTests)ranked.push({file:files[i],score:4});
      }
      // Prefer a literal file name over a stem (billing vs bill). Only
      // broaden an empty shortlist when the token has an inflected form.
      if(ranked.length || !/(?:ing|ed|s)$/.test(tokens[0]))return ranked;
    }
    const has = guideMatcher(tokens);
    if(!names){names=files.map(file=>file.toLowerCase());normalizedInventories.set(files,names);}
    for (let i=0;i<files.length;i++) {
      const file=files[i],name=names[i];
      let score = (priorities.get(file) ?? 0) + Number(matches.has(file))*4 + Number(referenced.size > 0 && referenced.has(file)) + Number(dirty.size > 0 && dirty.has(file));
      for (let j = 0; j < tokens.length; j++) if (has(name, j)) score += 4;
      if(shadows.length){
        let count=0;
        for(const shadow of shadows)if(name.includes(shadow))count++;
        score+=shadowBonus(count);
      }
      if (score <= 0 || (ranked.length === 15 && score <= ranked[14].score)) continue;
      if(guideTest(file)!==onlyTests)continue;
      const pos = ranked.findIndex(item => item.score < score);
      ranked.splice(pos < 0 ? ranked.length : pos, 0, { file, score });
      if (ranked.length > 15) ranked.pop();
    }
    return ranked;
}

const previewRanks=new WeakMap<Record<string,FileNode>,{
  intent:string; knownFiles:string[]; ranked:ReturnType<typeof rankGuidePaths>;
}>();

// Prepare lexical candidates while Git discovers edits. Only actual candidates
// with matching content hashes are reused. Speculation never writes the index.
export function previewTrackedGuide(root:string,intent:string,tracked:string[]){
  const {knownFiles}=listWorkspaceFiles(root,{files:tracked,untracked:[]});
  if(knownFiles.length<=500)return;
  const ranked=rankGuidePaths(knownFiles,tokenizeIntent(intent),new Set(),new Set(),new Set(),testsOnly(intent));
  const index:GraphIndex={projectRoot:root,version:1,updatedAt:"",files:Object.create(null)};
  indexSpecificFiles(root,ranked.map(row=>row.file),{index,paths:new Set(knownFiles),preview:true,deferSave:new Set()});
  previewRanks.set(index.files,{intent,knownFiles,ranked});
  return index.files;
}
export function guideFromScope(intent:string,options:{limit?:number;includeSnippets?:boolean;scope?:string},resolved:string,scope:QueryScope,profileCache?:ArchitectureCache, prepared?:Record<string,FileNode>){
  const coverage = queryCoverage(scope);
  let index = scope.index;
  let sqlGuide=false;
  const http=intent.includes("/")?parseHttpIntent(intent):undefined;
  // The controlled verb and path can themselves look like code identifiers.
  // Guard the rest of the request, without changing non-HTTP handling.
  const remainder=http?.method?intent.replace(new RegExp(`[\`'"(]?\\b${http.method}\\s+[\`'"(]?/\\S+`,"i")," "):intent;
  let identifiers=guideIdentifiers(remainder);
  let literals=protocolLiterals(remainder);
  const routeIntent=http?.method && !identifiers.size && !literals.length?http:undefined;
  if(!routeIntent && remainder!==intent){
    identifiers=guideIdentifiers(intent);
    literals=protocolLiterals(intent);
  }
  const open=!http && !literals.length && !identifiers.size && /\s/u.test(intent.trim());
  const lexical=open?tokenizeIntent(intent,{secondary:true}):{primary:tokenizeIntent(intent),secondary:[]};
  const {primary:words,secondary:shadows}=lexical;
  const onlyTests=testsOnly(intent);
  const findSites = (terms:string[]) => {
    if(!terms.length)return [];
    let hits: string[] | null = null;
    try { hits = coverage.rows(gitGrepFilesSync(resolved,terms,Infinity),scope.git); }
    catch (error) { if (!(error instanceof GitScopeError)) throw error; coverage.mark(gitPartialReason(error)); }
    // Small inventories may be outside a usable Git grep pathspec (e.g.
    // untracked files on Windows). Keep that fallback bounded to indexed files.
    const candidates=hits?.length || scope.knownFiles.length>500 ? hits : null;
    const files = (candidates ?? Object.keys(scope.index.files)).filter(f=>scope.paths.has(f));
    return terms.flatMap(term=>literalSites(resolved,files,term));
  };
  const sites = findSites(literals);
  const parents = literals.filter(term=>term.split("_").length>=4 && !sites.some(site=>site.literal===term))
    .map(term=>term.slice(0,term.lastIndexOf("_")));
  const relatives=findSites([...new Set(parents)]);
  for(const site of relatives)if(relatives.some(s=>s.literal===site.literal && s.weight===4))sites.push(site);
  sites.sort((a,b)=>b.weight-a.weight);
  const priorities = new Map<string,number>();
  for(const site of sites) if(site.weight>=3 && !priorities.has(site.file))
    priorities.set(site.file,site.weight*(words.length+1)*10);
  const routeSites=routeIntent?guideRouteSites(resolved,scope,routeIntent,onlyTests,coverage):undefined;
  // Positive pathname or verb+pathname evidence must survive the real Top 15.
  // A full-method match also beats every neutral match regardless of lexical hits.
  // A wrong verb breaks lexical ties without erasing other relevant evidence.
  for(const [file,{score}] of routeSites??[]){
    const adjustment=score>0?score*(words.length+1)*12:score;
    priorities.set(file,(priorities.get(file)??0)+adjustment);
  }
  let shortlist:string[]|undefined;
  const allRules = loadArchGuide(resolved);
  const rules=options.scope?{...allRules,patterns:allRules.patterns.filter(p=>scope.paths.has(p.entry.split("#")[0])||p.files.some(f=>scope.paths.has(f)))}:allRules;
  if (scope.mode === "jit" || existingBackend()?.isSqlIndex(index)) {
    const referenced=new Set(rules.patterns.flatMap(p=>[p.entry.split("#")[0],...p.files]));
    const hits=searchIndexedFiles(resolved,intent);
    sqlGuide=hits!==undefined;
    function rankCandidates(){
      const preview=prepared && previewRanks.get(prepared);
      // Git's final inventory must agree in order too: equal scores keep the first 15.
      // Reuse only the lexical ranking; indexSpecificFiles still checks content hashes.
      if(preview && preview.intent===intent && !referenced.size && !scope.dirty.length &&
        !hits?.length && !priorities.size && !shadows.length && preview.knownFiles.length===scope.knownFiles.length &&
        preview.knownFiles.every((file,i)=>file===scope.knownFiles[i]))return preview.ranked;
      // bench-retrieval instruments this declaration for reciprocal rank fusion.
      const ranked=rankGuidePaths(scope.knownFiles,words,referenced,new Set(scope.dirty),new Set(hits),testsOnly(intent),priorities,shadows);
      return ranked;
    }
    const ranked=rankCandidates();
    const changed=new Set<string>();
    const batch={index:scope.index,paths:scope.paths,preview:true,deferSave:changed,prepared};
    const candidates=ranked.map(row=>row.file);
    const singlePass=candidates.length<=3;
    indexSpecificFiles(resolved,candidates,singlePass ? {...batch,followImports:1} : batch);
    if(sqlGuide){
      const files=Object.create(null);
      for(const {file} of ranked)if(scope.index.files[file])files[file]=scope.index.files[file];
      index={...scope.index,files};
    }
    shortlist=candidates;
    addShadowPriorities(index,candidates,shadows,priorities);
    const seeds=singlePass ? ranked : rankModules(index,words,3,onlyTests,priorities);
    if(!singlePass){
      const pending=seeds.filter(({file})=>{
        const node=index.files[file];
        return node.preview || node.imports.some(spec=>{
          const target=resolveImport(file,spec,scope.paths,resolved);
          return target && !scope.index.files[target];
        });
      });
      if(pending.length)indexSpecificFiles(resolved,pending.map(seed=>seed.file),{...batch,followImports:1});
    }
    if(changed.size){
      try{saveGraphIndex(resolved,scope.index,changed);}catch{/* Read-only checkouts retain the in-memory guide. */}
    }
    if(sqlGuide)for(const seed of seeds)for(const spec of index.files[seed.file]?.imports??[]){
      const neighbor=resolveImport(seed.file,spec,scope.paths,resolved);
      if(neighbor && scope.index.files[neighbor])index.files[neighbor]=scope.index.files[neighbor];
    }
  }else if(shadows.length)addShadowPriorities(index,Object.keys(index.files),shadows,priorities);
  if(open && words.length){
    const candidates=shortlist??rankModules(index,words,15,onlyTests,priorities).map(row=>row.file);
    for(const [file,bonus] of guideCallCohesion(resolved,scope.paths,index,candidates,words))
      priorities.set(file,(priorities.get(file)??0)+bonus);
  }
  const guide = recommendPath(resolved, index, intent, options.limit ?? 5, rules, priorities, scope.knownFiles.length);
  const signals = new Set<string>(sqlGuide?sqliteBackend().sqlArchitectureSignals(resolved):[]);
  for (const node of Object.values(index.files)) {
    if (node.language === "swift" && node.imports.includes("SwiftUI")) signals.add("SwiftUI");
    if (node.language === "java" && node.symbols.some(s=>["RestController","Service","Repository"].includes(s.domainTag))) signals.add("Spring Boot");
    if (node.language !== "csharp") continue;
    if (node.dataContexts?.some(type => /(?:VM|ViewModel)$/.test(type))) signals.add("MVVM");
    for (const symbol of node.symbols) {
      if (/^Add(?:Scoped|Singleton|Transient)</.test(symbol.name)) signals.add("DI");
      if (symbol.contracts?.some(c => /^(?:IRequestHandler|INotificationHandler)$/.test(c))) signals.add("CQRS");
    }
  }
  const profile = detectArchitecture(resolved, scope.knownFiles, scope.manifests, [...signals].sort(), profileCache, scope.sourceFolders);
  const labels = profile.architectures.join(" + ");
  if (labels || profile.frameworks.length) {
    guide.architecture = [labels, profile.frameworks.length ? "(" + profile.frameworks.join(", ") + ")" : ""].filter(Boolean).join(" ");
    if (profile.layers.length > 1) guide.architecture += " | layers: " + profile.layers.join(", ");
  }
  const manual = [rules.boundaries, rules.rules].flatMap(items => Array.isArray(items) ? items.filter(rule => typeof rule === "string") : []);
  const eligible = scope.contracts.filter(f=>!isFixturePath(f));
  const contracts = eligible.map(file => {
    const parts = file.split("/");
    const domain = tokenizeIntent(parts.slice(1,-1).join(" ")).filter(t=>words.includes(t));
    const basename = tokenizeIntent(parts.at(-1)).filter(t=>words.includes(t));
    const score = domain.length || basename.length >= 2 ? 2*domain.length + basename.length : 0;
    return {file,score};
  }).filter(row=>row.score>0).sort((a,b)=>b.score-a.score || a.file.localeCompare(b.file)).map(row=>row.file);
  if (contracts.length) manual.push("Consultar "+contracts.slice(0,2).join(", "));
  const explicit = manual.length || guide.matchingPatterns.length || guide.recommendedModules.some(m => m.boundaries.length);
  guide.boundaries = (explicit ? manual : profile.boundaries).filter(line=>!isFixturePath(line));
  if (!explicit) {
    const slice = profile.slices.find(s => words.some(t => path.posix.basename(s).toLowerCase().includes(t)));
    if (slice) {
      guide.slice = "Ubica el caso de uso en " + slice;
      guide.suggestedPath.unshift(guide.slice);
    }
  }
  const entry=index.files[guide.recommendedModules[0]?.file];
  const entryCalls=new Set(entry?.symbols.flatMap(s=>s.calls));
  if(sqlGuide)for(const mod of guide.recommendedModules.slice(0,3)){
    for(const symbol of index.files[mod.file].symbols.filter(s=>s.exported))
      for(const file of sqliteBackend().sqlCallerFiles(resolved,symbol.name)){
        if(!index.files[file] && scope.index.files[file])index.files[file]=scope.index.files[file];
      }
  }
  const lookup=getLookup(index);
  if (!guide.matchingPatterns.length && guide.recommendedModules.length) {
    for (const mod of guide.recommendedModules.slice(0, 2)) {
      if (mod.reuseNotes.length) continue;
      const importers = lookup.importers.get(mod.file);
      if (importers && importers.size >= 2) {
        mod.reuseNotes.push(`Core hub (imported by ${importers.size} modules) — reuse before creating a new helper`);
      }
    }
  }
  const top = guide.recommendedModules.slice(0, 3);
  const missingTests = new Set(top.map(module => path.posix.parse(module.file).name));
  const testByStem = new Map<string, string>();
  // Only the three displayed modules need a convention-based test candidate.
  for (const file of scope.tests) {
    if (!missingTests.size) break;
    const start = file.lastIndexOf("/") + 1;
    for (const stem of missingTests) {
      if (!file.startsWith(stem, start)) continue;
      if (path.posix.parse(file).name.replace(/(?:[._-](?:test|spec))$/i, "") !== stem) continue;
      testByStem.set(stem, file);
      missingTests.delete(stem);
      break;
    }
  }
  const short=(s:CodeSymbol)=>s.name.split(/::|\./).at(-1)!;
  const callersOf=(s:CodeSymbol)=>lookup.callersByName.get(s.name)??
    (lookup.symbolByName.get(short(s))?.length===1?lookup.callersByName.get(short(s)):[])??[];
  const importsOwner=(caller:CodeSymbol,owner:string)=>index.files[caller.file]?.imports.some(
    spec=>resolveImport(caller.file,spec,scope.paths,resolved)===owner);
  const relevant=(s:CodeSymbol)=>words.filter(word=>short(s).toLowerCase().includes(word)).length;
  const entryImports=new Set(entry?.imports.map(spec=>resolveImport(entry.path,spec,scope.paths,resolved)));
  const handlerIntent=!literals.length && words.some(word=>word==="handler" || word==="dispatch");
  const ranked=top.map(module=>{
    const node=index.files[module.file];
    const operations=node.symbols.filter(s=>s.exported && ["function","method","const"].includes(s.kind));
    const named=node.symbols.filter(s=>s.exported && (identifiers.has(s.name)||identifiers.has(short(s))));
    const constant=namedGuideConstant(resolved,module.file,identifiers);
    const literal=sites.find(s=>s.file===module.file && (!constant || s.line>=constant.start && s.line<=constant.end));
    const route=constant?undefined:routeSites?.get(module.file)?.site;
    const site=literal ?? route ??
      (handlerIntent && operations.some(op=>/^(?:handle|dispatch)/i.test(short(op)))
        ? inferredDispatchSite(resolved,module.file,words) : undefined);
    const httpSite=route!==undefined && site===route;
    const contained=site && containingSymbol(node.symbols,site.line);
    const dependency=entryImports.has(module.file) && operations.filter(s=>entryCalls.has(short(s)) && relevant(s)).length>=2;
    const score=(s:CodeSymbol)=> {
      const called=callersOf(s).some(c=>c.file!==s.file && !isTestFile(c.file) && importsOwner(c,s.file));
      const small=s.endLine-s.line<6;
      return relevant(s)*2 + (called?8:0) + (entryCalls.has(short(s)) && module.file!==entry?.path?3:0)
        +Math.min(5,s.endLine-s.line) + Number(s.calls.length>0)
        -(small && /^(?:is|has|can|should)[A-Z]/.test(short(s))?12:0);
    };
    let symbol:CodeSymbol|undefined;
    if(httpSite)symbol=contained;
    else if(!site || contained || named.length>1 || constant)
      symbol=named[0] ?? contained ?? operations.sort((a,b)=>score(b)-score(a))[0] ?? node.symbols[0];
    let priority=Number(dependency);
    if(httpSite || (site && "weight" in site && site.weight===4))priority=2;
    if(constant || (!httpSite && named.length))priority=3;
    return {module,symbol,named:httpSite?[]:named,constant,site,httpSite,priority};
  });
  // Only change the displayed lead on positive evidence. Module membership
  // and the dependency tie-break remain rankModules' responsibility.
  const entryRow=ranked[0];
  const primary=ranked.reduce((best,row)=>!best || row.priority>best.priority?row:best,entryRow);
  if(primary && primary!==entryRow){
    // A promoted dependency owns the work; keep its unambiguous entry caller
    // as the coordinate of the original module, not an unrelated export.
    if(primary.priority===1 && primary.symbol && !entryRow.site &&
       lookup.symbolByName.get(primary.symbol.name)?.length===1){
      const callers=callersOf(primary.symbol).filter(s=>s.exported && s.file===entryRow.module.file);
      if(callers.length===1)entryRow.symbol=callers[0];
    }
    const i=guide.recommendedModules.indexOf(primary.module);
    guide.recommendedModules.splice(i,1);
    guide.recommendedModules.unshift(primary.module);
  }
  const testAnchors=new Map<string,{literals:string[]; constant:boolean}>();
  for (const {module,symbol,named,constant,site,httpSite} of ranked) {
    const stem=path.posix.parse(module.file).name;
    const callers=symbol && !constant && !httpSite ? callersOf(symbol) : [];
    module.associatedTest=callers.find(s=>isTestFile(s.file))?.file ?? testByStem.get(stem);
    if (constant) module.range=constant;
    else if (symbol) {
      const spans=named.length>1?named:[symbol];
      let start=Math.min(site?.line ?? Infinity,...spans.map(op=>op.line));
      let end=Math.max(site?.line ?? 0,...spans.map(op=>op.endLine));
      let name=spans.map(op=>op.name).join(",");
      if(end-start+1>100 && (spans.length>1 || site)){
        start=symbol.line;end=symbol.endLine;name=symbol.name;
      }
      module.range={symbol:name,start,end};
    } else if(site) module.range={symbol:site.literal,start:site.line,end:site.line};
    const range=module.range;
    if(!range)continue;
    const includedSite=site && site.line>=range.start && site.line<=range.end;
    module.coordinate=`${range.symbol} L${range.start}-${range.end}${includedSite && (symbol || constant)?` ${site.literal} @${site.line}`:""}`;
    if(symbol && !constant && lookup.symbolByName.get(symbol.name)?.length===1 &&
       (!sqlGuide || sqliteBackend().uniqueSqlSymbol(resolved,symbol.name))){
      const crossFile=callers.filter(s=>s.file!==module.file);
      const caller=crossFile.find(s=>!isTestFile(s.file) && importsOwner(s,module.file)) ??
        crossFile.find(s=>s.file===entry?.path) ?? crossFile[0];
      if(caller)try {
        const source=fs.readFileSync(path.join(resolved,caller.file),"utf8");
        const lines=stripCommentsAndStrings(source,index.files[caller.file]?.language ?? "").split(/\r?\n/);
        const name=short(symbol).replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
        const call=new RegExp("\\b"+name+"\\s*\\(");
        for(let line=caller.line;line<=caller.endLine;line++) if(call.test(lines[line-1]??"")){
          module.caller=caller.file+":"+line;break;
        }
      } catch { /* A concurrent edit may remove the caller. */ }
    }
    if(!httpSite && module.associatedTest && (symbol || constant)){
      let anchors:string[]=[];
      if(includedSite)anchors=literals.length?literals.filter(literal=>sites.some(s=>
        s.file===module.file && s.literal===literal && s.line>=range.start && s.line<=range.end)):[site.literal];
      testAnchors.set(module.file,{literals:anchors,constant:Boolean(constant)});
    }
  }
  if (options.includeSnippets) {
    const tokens = tokenizeIntent(intent);
    const candidates = guide.recommendedModules.flatMap(module => index.files[module.file]?.symbols ?? []);
    const score = (s: CodeSymbol) => Number(s.exported) + 4 * tokens.filter(t => s.name.toLowerCase().includes(t)).length;
    const selected = candidates.sort((a,b) => score(b)-score(a)).slice(0,3);
    guide.subgraph = selected.flatMap(s => {
      const deadline = performance.now() + 1500;
      return runSync(resolved,inspectSteps(s.id,{maxMatches:1},resolved,scope,deadline,trace=>{
        for (const reason of trace.partialReasons ?? []) coverage.mark(reason);
      }),deadline);
    });
  }
  if(testAnchors.size){
    const {top,testRows}=planGuideHeader(guide);
    for(const i of testRows){
      const module=top[i];
      const anchors=testAnchors.get(module.file);
      const {associatedTest,range}=module;
      if(anchors && associatedTest && range)module.testRange=guideTestRange(resolved,associatedTest,range.symbol.split(","),
        anchors,spec=>resolveImport(associatedTest,spec,scope.paths,resolved)===module.file);
    }
  }
  guide.coChanged=coChanged(resolved,guide.recommendedModules[0]?.file,options.scope);
  if (/\b(create|add|implement|introduce|crear|agregar|añadir|implementar)\b/i.test(intent)) {
    const registered=guide.matchingPatterns.map(p=>p.entry.split("#")[0]);
    const annotated=guide.recommendedModules.filter(m=>m.reuseNotes.length &&
      words.some(word=>(m.file+" "+m.reuseNotes.join(" ")).toLowerCase().includes(word))).map(m=>m.file);
    let shortest=Infinity;
    for(const file of new Set([...registered,...annotated])){
      if(!scope.paths.has(file) || isTestFile(file) || isFixturePath(file))continue;
      if(options.scope && !file.startsWith(options.scope.replace(/\/$/,"")+"/"))continue;
      const stat=fs.lstatSync(path.join(resolved,file),{throwIfNoEntry:false});
      if(stat?.isFile() && stat.size>0 && stat.size<=8192 && stat.size<shortest){
        shortest=stat.size;
        guide.example=file;
      }
    }
  }
  return {...guide,trace:coverage.trace()};
}
