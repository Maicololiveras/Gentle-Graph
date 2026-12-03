import fs from "node:fs";
import path from "node:path";
import {gitStrictGrepFilesSync,gitTextSync} from "./git-scope.ts";
import {isIndexableFile,isTestFile,parseSourceFile,resolveImport} from "./languages/registry.ts";
import {workspaceCompiler} from "./languages/typescript.ts";
import type * as TS from "typescript";
import type {ParsedFile} from "./languages/types.ts";
import {getLookup,symbolNames} from "./store.ts";
import type {CodeSymbol,GraphIndex} from "./types.ts";

export const sourceLimit=256*1024;
export const mapFileLimit=12;
const candidateLimit=24, targetLimit=12, symbolLimit=2048, mapBudget=1200, patchBudgetMs=1500;
export type Source={body:string;node:ParsedFile};
type Range=[start:number,end:number];
type LocalFile=(root:string,file:string)=>fs.Stats|undefined;

export function safeGitPath(file:string){
  // POSIX permits literal backslashes, but on Windows they would change path traversal.
  return !path.isAbsolute(file) && !file.includes("\0") &&
    (process.platform!=="win32" || !/[:\\]/.test(file)) &&
    file.split("/").every(part=>part && part!=="." && part!=="..");
}

function patchRanges(root:string,file:string,lines:string[],reasons:Set<string>,deadline:number):Range[]{
  const timeout=Math.floor(deadline-performance.now());
  const expired=()=>{reasons.add("worktree patch deadline reached");return [];};
  if(timeout<1)return expired(); // A zero Git timeout would be unlimited.
  let patch:string|null|undefined;
  try {
    // NUL-delimited inventories supply the path. A literal, single-file pathspec
    // avoids interpreting Git's quoted patch headers or pathspec metacharacters.
    patch=gitTextSync(root,["diff","--relative","--no-renames","--no-ext-diff","--no-textconv",
      "--no-color","--word-diff=none","--submodule=short","--output-indicator-new=+","--output-indicator-old=-",
      "--unified=0","--inter-hunk-context=0","HEAD","--",`:(literal)${file}`],undefined,timeout,512*1024);
  }catch{/* Report failed, timed-out and oversized patches below. */}
  if(performance.now()>=deadline)return expired();
  if(patch==null){reasons.add("worktree patch unavailable");return [];}
  const rows=patch.split("\n");
  const invalid=()=>{reasons.add("worktree patch does not match source");return [];};
  if(rows.filter(row=>row.startsWith("diff --git ")).length>1)return invalid();
  const ranges:Range[]=[];
  let sawHunk=false, lastEnd=0;
  for(let i=0;i<rows.length;i++){
    if(!rows[i].startsWith("@@"))continue;
    const m=rows[i].match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/);
    if(!m)return invalid();
    sawHunk=true;
    const start=Number(m[2]),added=Number(m[3]??1),end=start+added-1;
    let old=Number(m[1]??1),line=start;
    if(!Number.isSafeInteger(end) || !Number.isSafeInteger(old) || start<lastEnd ||
       added && (start<=lastEnd || end>lines.length) || old+added>rows.length-i-1)return invalid();
    while(old || line<=end){
      const row=rows[++i];
      if(row==="\\ No newline at end of file")continue;
      if(row?.[0]==="-" && old){old--;continue;}
      if(row?.[0]==="+" && line<=end && row.slice(1).replace(/\r$/,"")===lines[line-1]){line++;continue;}
      return invalid();
    }
    if(added){ranges.push([start,end]);lastEnd=end;}
    else reasons.add("deletion-only hunk has no current range");
  }
  if(!sawHunk)reasons.add("patch has no text ranges");
  return ranges;
}

const display=(text:string)=>text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,c=>`\\u{${c.codePointAt(0)!.toString(16)}}`);
const label=(s:CodeSymbol)=>`${display(s.file)}#${display(s.name)} L${s.line}-${s.endLine}`;

// Bind one already-bounded test source, without loading its imports or a
// project program. A property call or a shadowed name is not import evidence.
function jsTests(root:string,file:string,body:string,target:CodeSymbol,paths:Set<string>):Range[]{
  const ts=workspaceCompiler(root) as typeof TS|undefined;
  if(!ts)return [];
  const sf=ts.createSourceFile(file,body,ts.ScriptTarget.Latest,true);
  const options:TS.CompilerOptions={allowJs:true,noLib:true,noResolve:true,types:[]};
  const program=ts.createProgram([file],options,{...ts.createCompilerHost(options),
    getSourceFile:name=>name===file?sf:undefined,fileExists:()=>false,readFile:()=>undefined});
  const checker=program.getTypeChecker();
  const bindings=new Set<TS.Symbol>();
  for(const statement of sf.statements){
    if(!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
      resolveImport(file,statement.moduleSpecifier.text,paths,root)!==target.file)continue;
    const clause=statement.importClause, named=clause?.namedBindings;
    if(clause?.isTypeOnly || !named || !ts.isNamedImports(named))continue;
    for(const element of named.elements){
      if(element.isTypeOnly || (element.propertyName??element.name).text!==target.name)continue;
      const binding=checker.getSymbolAtLocation(element.name);
      if(binding)bindings.add(binding);
    }
  }
  if(!bindings.size)return [];
  function usesBinding(node:TS.Node):true|undefined {
    // A definition inside a test does not prove a call from the test body.
    if(ts!.isFunctionLike(node) || ts!.isClassLike(node))return;
    if(ts!.isCallExpression(node) && ts!.isIdentifier(node.expression)){
      const binding=checker.getSymbolAtLocation(node.expression);
      if(binding && bindings.has(binding))return true;
    }
    return ts!.forEachChild(node,usesBinding);
  }
  const ranges:Range[]=[];
  const line=(offset:number)=>sf.getLineAndCharacterOfPosition(offset).line+1;
  function visit(node:TS.Node){
    if(ts!.isCallExpression(node) && ts!.isIdentifier(node.expression) && /^(it|test)$/.test(node.expression.text)){
      const callback=node.arguments.find(arg=>ts!.isArrowFunction(arg)||ts!.isFunctionExpression(arg));
      if(callback && ts!.isBlock(callback.body) && usesBinding(callback.body))
        ranges.push([line(node.getStart(sf)),line(node.end-1)]);
    }
    ts!.forEachChild(node,visit);
  }
  visit(sf);
  return ranges;
}

function contractOwners(target:CodeSymbol,source?:Source){
  return source?.node.symbols.filter(owner=>owner.contracts?.length && (owner===target ||
    owner.kind==="class" && target.name===`${owner.name}.${symbolNames(target.name).at(-1)}`))??[];
}

function candidateGraph(root:string,targets:CodeSymbol[],sources:Map<string,Source>,localFile:LocalFile,reasons:Set<string>){
  const files:GraphIndex["files"]=Object.create(null);
  const index:GraphIndex={projectRoot:root,files,version:0,updatedAt:""};
  const terms=new Set<string>();
  for(const s of targets){
    const contracts=contractOwners(s,sources.get(s.file)).flatMap(owner=>owner.contracts??[]);
    for(const term of [...symbolNames(s.name),path.posix.parse(s.file).name,...contracts]){
      if(term.length<=120 && !/[\r\n\0]/.test(term))terms.add(term);
      else reasons.add("graph search term skipped");
    }
  }
  let hits:string[]|undefined;
  try {
    const result=terms.size?gitStrictGrepFilesSync(root,[...terms],candidateLimit+1,1800):null;
    if(result?.malformed)reasons.add("unrepresentable Git path");
    hits=result?.paths;
  }catch{/* Report missing graph evidence below. */}
  if(!hits)reasons.add("graph search unavailable");
  if((hits?.length??0)>candidateLimit)reasons.add("graph candidate limit reached");
  const read=new Map<string,Source>();
  for(const file of new Set([...targets.map(s=>s.file),...(hits??[]).slice(0,candidateLimit)])){
    try {
      const stat=safeGitPath(file)?localFile(root,file):undefined;
      if(!stat || stat.size>sourceLimit)throw new Error("candidate unavailable");
      const cached=sources.get(file);
      const body=cached?.body??fs.readFileSync(path.join(root,file),"utf8");
      const node=cached?.node??parseSourceFile(root,file,body,true);
      if(!mappable({body,node}))throw new Error("candidate exceeds graph limits");
      files[file]={...node,path:file,mtimeMs:stat.mtimeMs,sha256:""};
      read.set(file,{body,node});
    }catch{reasons.add("graph candidate skipped");}
  }
  return {files,read,graph:getLookup(index)};
}

function related(root:string,targets:CodeSymbol[],sources:Map<string,Source>,localFile:LocalFile,reasons:Set<string>){
  if(!targets.length)return [];
  const {files,read,graph}=candidateGraph(root,targets,sources,localFile,reasons);
  const paths={has:(file:string)=>!!localFile(root,file)} as Set<string>;
  const result=new Set<string>();
  const add=(row:string)=>{
    if(result.size<256)result.add(row);
    else reasons.add("related evidence row limit reached");
  };
  for(const s of targets){
    const names=symbolNames(s.name);
    const imported=graph.importers.get(s.file)??new Set<string>();
    const calls=new Set(names.flatMap(name=>graph.callersByName.get(name)??[]));
    const unique=graph.symbolByName.get(s.name)?.length===1;
    const uniqueCall=names.every(name=>graph.symbolByName.get(name)?.length===1);
    const testPaths=new Set([...imported].filter(isTestFile));
    const ranges=new Set<string>();
    if(!uniqueCall && (calls.size || testPaths.size))reasons.add("call target is ambiguous");
    for(const caller of calls){
      if(caller.id===s.id)continue;
      const site=caller.sites?.find(site=>site.qualified===s.name && site.role==="Test call");
      const qualified=unique && caller.qualifiedCalls?.includes(s.name);
      let provenance:string|undefined;
      if(qualified)provenance="qualified call";
      else if(uniqueCall && caller.file===s.file)provenance="local call";
      else if(uniqueCall && imported.has(caller.file))provenance="import + call";
      if(!provenance)continue;
      if(!isTestFile(caller.file))add(`Caller ${label(caller)} (${provenance} → ${display(s.name)})`);
      else if(site && unique && site.line>=caller.line && site.line<=caller.endLine){
        ranges.add(caller.file);
        add(`Test ${display(caller.file)} L${caller.line}-${caller.endLine} (qualified call → ${display(s.name)})`);
      }else testPaths.add(caller.file);
    }
    for(const file of testPaths){
      if(ranges.has(file))continue;
      const source=read.get(file);
      const blocks=uniqueCall && source && ["typescript","javascript"].includes(source.node.language) && imported.has(file)
        ? jsTests(root,file,source.body,s,paths) : [];
      if(blocks.length){
        for(const [start,end] of blocks)add(`Test ${display(file)} L${start}-${end} (import + call → ${display(s.name)})`);
      }else{
        reasons.add("exact test range unavailable for path-only evidence");
        add(`Test candidate ${display(file)} (path only; ${imported.has(file)?"imports changed module":"graph call"} → ${display(s.name)})`);
      }
    }
    for(const owner of contractOwners(s,sources.get(s.file)))for(const name of owner.contracts??[]){
      const candidates=(graph.symbolByName.get(name)??[]).filter(c=>c.exported &&
        ["class","interface","trait","type"].includes(c.kind) && files[c.file]?.language===files[s.file]?.language);
      if(candidates.length===1)add(`Contract ${label(candidates[0])} (implements: ${display(owner.name)})`);
      else reasons.add("public contract range unavailable or ambiguous");
    }
    if(unique && s.exported)for(const implementation of graph.implementationsByContract.get(s.name)??[])
      if(files[implementation.file].language===files[s.file]?.language)
        add(`Implementation ${label(implementation)} (contract: ${display(s.name)})`);
  }
  return [...result];
}

function mappable({body,node}:Source){
  return !body.includes("\0") && !body.includes("\ufffd") && node.symbols.length<=symbolLimit;
}

export function postEditMap(root:string,changed:string[],untracked:Set<string>,sources:Map<string,Source>,localFile:LocalFile,reasons:Set<string>){
  const targets:CodeSymbol[]=[];
  const sourcePaths=changed.filter(isIndexableFile);
  if(sourcePaths.length>mapFileLimit)reasons.add("changed source map limit reached");
  const patchDeadline=performance.now()+patchBudgetMs;
  for(const file of sourcePaths.slice(0,mapFileLimit)){
    const source=sources.get(file);
    if(!source){
      reasons.add(fs.existsSync(path.join(root,file))?"worktree source range unavailable":"deleted or missing source has no current range");
      continue;
    }
    if(!mappable(source)){reasons.add("source cannot be mapped within parser limits");continue;}
    const lines=source.body.split(/\r?\n/);
    if(lines.at(-1)==="")lines.pop();
    let ranges:Range[];
    if(untracked.has(file))ranges=lines.length?[[1,lines.length]]:[];
    else ranges=patchRanges(root,file,lines,reasons,patchDeadline);
    // Prefix counts avoid scanning every hunk for every symbol.
    const covered=new Uint32Array(lines.length+1);
    for(const [start,end] of ranges)covered.fill(1,start,end+1);
    for(let i=1;i<covered.length;i++)covered[i]+=covered[i-1];
    const mapped=source.node.symbols.filter(s=>s.line>0 && s.endLine>=s.line && s.line<=lines.length &&
      covered[Math.min(s.endLine,lines.length)]>covered[s.line-1]).sort((a,b)=>a.line-b.line);
    let span=0;
    for(const [start,end] of ranges){
      while(span<mapped.length && mapped[span].endLine<start)span++;
      if(span===mapped.length || mapped[span].line>end){
        reasons.add("some hunks have no indexed symbol range");
        break;
      }
    }
    targets.push(...mapped);
  }
  if(targets.length>targetLimit)reasons.add("related evidence target limit reached");
  let edges:string[]=[];
  try {edges=related(root,targets.slice(0,targetLimit),sources,localFile,reasons);}
  catch{reasons.add("graph evidence unavailable");}
  const rows=[...new Set([...targets.map(s=>`Changed ${label(s)}${s.exported?" (public)":""}`),...edges])];
  const shown:string[]=[];
  let remaining=mapBudget;
  for(const row of rows){
    const bytes=Buffer.byteLength(row)+1;
    if(bytes>remaining)continue;
    remaining-=bytes;
    shown.push(row);
  }
  if(shown.length<rows.length)reasons.add("map output budget reached");
  return [`Post-edit map: ${shown.length}/${rows.length} shown/total${reasons.size?" (partial)":""}.`,...shown];
}
