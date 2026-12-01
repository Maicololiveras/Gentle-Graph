import {protocolLiterals} from "./protocol-name.ts";
import { literalSites, containingSymbol} from "./protocol-literal.ts";
import {gitGrepFilesSync,GitScopeError} from "./git-scope.ts";
import {coChanged} from "./history.ts";
import {existingBackend,sqliteBackend} from "./sqlite-backend.ts";
import path from "node:path";
import fs from "node:fs";
import { detectArchitecture,type ArchitectureCache } from "./arch-detector.ts";
import { rankModules, recommendPath, tokenizeIntent, isFixturePath, testsOnly } from "./arch-guide.ts";
import {runSync} from "./query-shared.ts";
import { inspectSteps } from "./query-inspect.ts";
import { getLookup,loadArchGuide,searchIndexedFiles,saveGraphIndex } from "./store.ts";
import { guideTest,isTestFile,resolveImport } from "./languages/registry.ts";
import { indexSpecificFiles, listWorkspaceFiles, syncGraphIndex } from "./indexer.ts";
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
const normalizedInventories=new WeakMap<string[],string[]>();
function rankGuidePaths(files:string[], words:string[], referenced:Set<string>, dirty:Set<string>, matches:Set<string>, onlyTests:boolean, priorities = new Map<string,number>()){
    if (onlyTests && !words.length) words=["test"];
    const tokens = words.includes("configuration") ? [...words, "config"] : words;
    const ranked: { file: string; score: number }[] = [];
    const pathOnly = !priorities.size && !matches.size && !referenced.size && !dirty.size;
    let names=normalizedInventories.get(files);
    // Every hit has the same score in this case. The general loop would
    // walk the rest of a large inventory even after its stable top 15 is full.
    if(pathOnly && tokens.length===1){
      for(let i=0;i<files.length && ranked.length<15;i++){
        if((names?.[i] ?? files[i].toLowerCase()).includes(tokens[0]) && guideTest(files[i])===onlyTests)ranked.push({file:files[i],score:4});
      }
      return ranked;
    }
    if(!names){names=files.map(file=>file.toLowerCase());normalizedInventories.set(files,names);}
    for (let i=0;i<files.length;i++) {
      const file=files[i],name=names[i];
      let score = (priorities.get(file) ?? 0) + Number(matches.has(file))*4 + Number(referenced.size > 0 && referenced.has(file)) + Number(dirty.size > 0 && dirty.has(file));
      for (const token of tokens) if (name.includes(token)) score += 4;
      if (!score || (ranked.length === 15 && score <= ranked[14].score)) continue;
      if(guideTest(file)!==onlyTests)continue;
      const pos = ranked.findIndex(item => item.score < score);
      ranked.splice(pos < 0 ? ranked.length : pos, 0, { file, score });
      if (ranked.length > 15) ranked.pop();
    }
    return ranked;
}

// Prepare lexical candidates while Git discovers edits. Only actual candidates
// with matching content hashes are reused. Speculation never writes the index.
export function previewTrackedGuide(root:string,intent:string,tracked:string[]){
  const {knownFiles}=listWorkspaceFiles(root,{files:tracked,untracked:[]});
  if(knownFiles.length<=500)return;
  const ranked=rankGuidePaths(knownFiles,tokenizeIntent(intent),new Set(),new Set(),new Set(),testsOnly(intent));
  const index:GraphIndex={projectRoot:root,version:1,updatedAt:"",files:Object.create(null)};
  indexSpecificFiles(root,ranked.map(row=>row.file),{index,paths:new Set(knownFiles),preview:true,deferSave:new Set()});
  return index.files;
}
export function guideFromScope(intent:string,options:{limit?:number;includeSnippets?:boolean;scope?:string},resolved:string,scope:ReturnType<typeof syncGraphIndex>,profileCache?:ArchitectureCache, prepared?:Record<string,FileNode>){
  let index = scope.index;
  let sqlGuide=false;
  const words = tokenizeIntent(intent);
  const literals = protocolLiterals(intent);
  const findSites = (terms:string[]) => {
    if(!terms.length)return [];
    let hits: string[] | null = null;
    try { hits = gitGrepFilesSync(resolved,terms,Infinity); }
    catch (error) { if (!(error instanceof GitScopeError)) throw error; }
    const files = (hits ?? Object.keys(scope.index.files)).filter(f=>scope.paths.has(f));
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
  const allRules = loadArchGuide(resolved);
  const rules=options.scope?{...allRules,patterns:allRules.patterns.filter(p=>scope.paths.has(p.entry.split("#")[0])||p.files.some(f=>scope.paths.has(f)))}:allRules;
  if (scope.mode === "jit" || existingBackend()?.isSqlIndex(index)) {
    const referenced=new Set(rules.patterns.flatMap(p=>[p.entry.split("#")[0],...p.files]));
    const hits=searchIndexedFiles(resolved,intent);
    sqlGuide=hits!==undefined;
    const ranked=rankGuidePaths(scope.knownFiles,words,referenced,new Set(scope.dirty),new Set(hits),testsOnly(intent),priorities);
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
    const seeds=singlePass ? ranked : rankModules(index,words,3,testsOnly(intent),priorities);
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
  }
  const guide = recommendPath(resolved, index, intent, options.limit ?? 5, rules, priorities);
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
  const profile = detectArchitecture(resolved, scope.knownFiles, scope.manifests, [...signals].sort(),profileCache);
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
  const neighborExports = new Set(guide.recommendedModules.slice(1,3).flatMap(m=>index.files[m.file].exports));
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
  // Bare prose is not a symbol reference. Accept code-like names, or
  // ordinary identifiers explicitly marked with backticks or call syntax.
  const identifiers = new Set<string>();
  for(const m of intent.matchAll(/`([$_\p{ID_Start}][$\p{ID_Continue}]*)`|([$_\p{ID_Start}][$\p{ID_Continue}]*)(\s*\()?/gu)){
    if(m[1] || m[3] || /[a-z][A-Z]|[_$]/.test(m[2]))identifiers.add(m[1] ?? m[2]);
  }
  for (const module of top) {
    const node=index.files[module.file];
    const operations=node.symbols.filter(s=>s.exported && (s.kind==="function" || s.kind==="method" || s.kind==="const"));
    const score=(s:CodeSymbol)=> (module.file===entry?.path && s.calls.some(c=>neighborExports.has(c))?12:0)+(entryCalls.has(s.name)?6:0)+words.filter(w=>s.name.toLowerCase().includes(w)).length*2
      +Number(s.calls.length>0);
    const site=sites.find(s=>s.file===module.file);
    const named = operations.filter(op => identifiers.has(op.name));
    const symbol=site ? containingSymbol(node.symbols,site.line) ?? (named.length>1 ? named[0] : undefined) : operations.sort((a,b)=>score(b)-score(a))[0] ?? node.symbols[0];
    if (!symbol) {
      if(site) module.coordinate = site.literal+" L"+site.line+"-"+site.line;
      module.associatedTest=testByStem.get(path.posix.parse(module.file).name);
      continue;
    }
    let range = named.length > 1 ? named : [symbol];
    let start = Math.min(site?.line ?? Infinity,...range.map(op => op.line));
    let end = Math.max(site?.line ?? 0,...range.map(op => op.endLine));
    if(range.length>1 && end-start+1>100){
      range=[symbol]; start=symbol.line; end=symbol.endLine;
      if(site && (site.line<start || site.line>end)){
        module.coordinate=site.literal+" L"+site.line+"-"+site.line;
        module.associatedTest=testByStem.get(path.posix.parse(module.file).name);
        continue;
      }
    }
    module.coordinate=range.map(op => op.name).join(",")+" L"+start+"-"+end + (site ? " "+site.literal+" @"+site.line : "");
    const short=symbol.name.split(/::|\./).at(-1);
    const callers=lookup.callersByName.get(symbol.name)??(lookup.symbolByName.get(short)?.length===1?lookup.callersByName.get(short):[])??[];
    const caller=callers.find(s=>s.file===entry?.path && s.file!==module.file) ?? callers.find(s=>s.file!==module.file);
    if(caller && lookup.symbolByName.get(symbol.name)?.length===1 && (!sqlGuide || sqliteBackend().uniqueSqlSymbol(resolved,symbol.name))){
      try {
        const lines=fs.readFileSync(path.join(resolved,caller.file),"utf8").split(/\r?\n/);
        const name=short.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
        const call=new RegExp("\\b"+name+"\\s*\\(");
        for(let line=caller.line;line<=caller.endLine;line++) if(call.test(lines[line-1]??"")){
          module.caller=caller.file+":"+line;break;
        }
      } catch { /* A concurrent edit may remove the caller. */ }
    }
    const stem=path.posix.parse(module.file).name;
    module.associatedTest=callers.find(s=>isTestFile(s.file))?.file ??
      testByStem.get(stem);
  }
  if (options.includeSnippets) {
    const tokens = tokenizeIntent(intent);
    const candidates = guide.recommendedModules.flatMap(module => index.files[module.file]?.symbols ?? []);
    const score = (s: CodeSymbol) => Number(s.exported) + 4 * tokens.filter(t => s.name.toLowerCase().includes(t)).length;
    const selected = candidates.sort((a,b) => score(b)-score(a)).slice(0,3);
    guide.subgraph = selected.flatMap(s => runSync(resolved,inspectSteps(s.id,{maxMatches:1},resolved,scope)));
  }
  guide.coChanged=coChanged(resolved,top[0]?.file,options.scope);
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
  return guide;
}
