import {existingBackend} from "./sqlite-backend.ts";
// Git projects candidate paths in one pass. Only actual import declarations in reachable
// modules become file edges, and only bound operations require a full symbol parse.
import fs from "node:fs";
import path from "node:path";
import {stripCommentsAndStrings} from "./languages/lexer-core.ts";
import {resolveImport} from "./languages/registry.ts";
import {indexSpecificFiles, type syncGraphIndex} from "./indexer.ts";
import {symbolNames,saveGraphIndex} from "./store.ts";
import type {CodeSymbol,SymbolRef,QueryPartialReason} from "./types.ts";
import type {QueryCoverage} from "./query-shared.ts";

export const moduleProjection = Symbol("relative module specifiers");
export const jsModule=(file:string)=>/\.[cm]?[jt]sx?$/.test(file);

interface Edge {
  file:string;
  dependency:string;
  // Named imports map upstream export to local alias. Re-exports map it to the public alias.
  names:Map<string,string>;
  namespace?:string;
  reexport:boolean;
  star:boolean;
}

// Skip quoted and commented text before considering module declaration keywords.
// The clause may span lines. Side-effect imports contribute a file edge without a symbol.
const declarations = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\b(import|export)\s*(?:type\s+)?((?:(?:[$\w]+\s*,?\s*)?(?:\{[^}]*\}|\*\s*(?:as\s+[$\w]+)?)?)\s*from\s*)?["']([^"'\r\n]+)["']/g;

function edgesOf(root:string,file:string,text:string,paths:Set<string>,projected?:Map<string,string>) {
  const edges:Edge[]=[];
  // Test modules often have a short import header and long assertion bodies.
  // No declaration can begin past the final literal keyword in the source.
  const lastKeyword=Math.max(text.lastIndexOf("import"),text.lastIndexOf("export"));
  if(lastKeyword<0)return edges;
  for(const match of text.matchAll(declarations)){
    if(match.index>lastKeyword)break;
    if(!match[1])continue;
    const dependency=projected?.get(match[3]) ?? resolveImport(file,match[3],paths,root);
    if(!dependency)continue;
    const clause=(match[2]??"").replace(/\s*from\s*$/,"").replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,"").trim();
    const names=new Map<string,string>();
    const named=clause.match(/\{([^}]*)\}/);
    if(named)for(const pair of named[1].split(",")){
      const [upstream,local]=pair.trim().replace(/^type\s+/,"").split(/\s+as\s+/);
      if(upstream)names.set(upstream,local??upstream);
    }
    const def=clause.match(/^([$\w]+)/);
    if(def)names.set("default",def[1]);
    edges.push({file,dependency,names,namespace:clause.match(/\*\s+as\s+([$\w]+)/)?.[1],
      star:clause.startsWith("*"),reexport:match[1]==="export"});
  }
  return edges;
}

type Scope=ReturnType<typeof syncGraphIndex>;
export class ModuleReadBatch {
  readonly files: string[];
  readonly mark: (reason: QueryPartialReason)=>void;
  constructor(files: string[], mark: (reason: QueryPartialReason)=>void) { this.files=files;this.mark=mark; }
}

const fileLimit = 256 * 1024;
function readableModule(stat:fs.Stats, batch:ModuleReadBatch) {
  if (!stat.isFile()) { batch.mark("scope-unavailable"); return false; }
  if (stat.size>fileLimit) { batch.mark("source-size-limit"); return false; }
  return true;
}
export function readModuleBatchSync(root:string, batch:ModuleReadBatch, deadline:number):string[]{
  return batch.files.map(file=>{
    if(performance.now()>=deadline){batch.mark("deadline");return "";}
    try{
      const abs=path.join(root,file),stat=fs.lstatSync(abs);
      return readableModule(stat,batch) ? fs.readFileSync(abs,"utf8") : "";
    }catch{batch.mark("scope-unavailable");return "";}
  });
}

export async function readModuleBatch(root:string, batch:ModuleReadBatch, deadline:number):Promise<string[]>{
  const {files}=batch;
  const output=new Array<string>(files.length).fill("");
  let cursor=0;
  async function readLane(){
    while(cursor<files.length && performance.now()<deadline){
      const i=cursor++,abs=path.join(root,files[i]);
      try{
        const stat=await fs.promises.lstat(abs);
        if(readableModule(stat,batch))output[i]=await fs.promises.readFile(abs,"utf8");
      }catch{batch.mark("scope-unavailable");}
    }
  }
  await Promise.all(Array.from({length:Math.min(16,files.length)}, readLane));
  if(cursor<files.length)batch.mark("deadline");
  return output;
}

export function* moduleImpact(root:string,scope:Scope,roots:CodeSymbol[],rows:string[]|null,deadline:number,coverage:QueryCoverage){
  const candidates=new Map<string,Set<string>>();
  const resolvedSpecs=new Map<string,Map<string,string>>();
  let file=rows?.[0];
  // With -z -o, Git emits path NUL match LF repeatedly. Keep embedded newlines in paths.
  for(let i=1;file && i<rows!.length;i++){
    const sep=rows[i].indexOf("\n");
    if(sep<0)break;
    const end=rows[i][sep-1]==="\r"?sep-1:sep;
    const spec=rows[i].slice(1,end-1);
    if(scope.paths.has(file)){
      const dependency=resolveImport(file,spec,scope.paths,root);
      if(dependency){
        let specs=resolvedSpecs.get(file);
        if(!specs){specs=new Map();resolvedSpecs.set(file,specs);}
        specs.set(spec,dependency);
        let files=candidates.get(dependency);
        if(!files){files=new Set();candidates.set(dependency,files);}
        files.add(file);
      }
    }
    file=rows[i].slice(sep+1);
  }
  if(rows===null){
    const db=existingBackend();
    function* imports():Generator<[string,string]>{
      if(db?.isSqlIndex(scope.index)){yield* db.sqlImportEntries(scope.index);return;}
      for(const node of Object.values(scope.index.files))
        for(const spec of node.imports)yield [node.path,spec];
    }
    for(const [file,spec] of imports()){
      const dependency=resolveImport(file,spec,scope.paths,root);
      if(!dependency)continue;
      let files=candidates.get(dependency);
      if(!files){files=new Set();candidates.set(dependency,files);}
      files.add(file);
    }
  }
  const origins=new Set(roots.map(s=>s.file));
  const reachable=new Set(origins);
  const inbound=new Map<string,Edge[]>();
  const seen=new Set<string>();
  const textByFile=new Map<string,string>();
  let frontier=[...origins];
  while(frontier.length && performance.now()<deadline){
    const files:string[]=[];
    for(const dependency of frontier){
      for(const candidate of candidates.get(dependency)??[]){
        if(seen.has(candidate))continue;
        seen.add(candidate);
        files.push(candidate);
      }
    }
    const texts=files.length ? coverage.rows(yield new ModuleReadBatch(files,coverage.mark)) : [];
    if(!texts)break;
    for(const [i,file] of files.entries()){
      const text=texts[i];
      if(!text)continue;
      textByFile.set(file,text);
      for(const edge of edgesOf(root,file,text,scope.paths,resolvedSpecs.get(file))){
        let edges=inbound.get(edge.dependency);
        if(!edges){edges=[];inbound.set(edge.dependency,edges);}
        edges.push(edge);
      }
    }
    const next:string[]=[];
    for(const dependency of frontier){
      for(const edge of inbound.get(dependency)??[]){
        if(reachable.has(edge.file))continue;
        reachable.add(edge.file);
        next.push(edge.file);
      }
    }
    frontier=next;
  }

  if(frontier.length && performance.now()>=deadline)coverage.mark("deadline");
  const moduleCallers=new Map<CodeSymbol,CodeSymbol[]>();
  const directCallers:SymbolRef[]=[],transitiveCallers:SymbolRef[]=[];
  const found=new Set(roots.map(s=>s.id));
  const operations=roots.map(symbol=>({symbol,hop:0}));
  // A single impacted exported operation can flow through a cycle of barrels.
  const propagated=new Set<string>();
  const maskedLines=new Map<string,string[]>();
  function usesBinding(symbol:CodeSymbol,names:Set<string>,namespace?:string){
    let lines=maskedLines.get(symbol.file);
    if(!lines){
      lines=stripCommentsAndStrings(textByFile.get(symbol.file)??"", "typescript").split(/\r?\n/);
      maskedLines.set(symbol.file,lines);
    }
    const body=lines.slice(symbol.line-1,symbol.endLine).join("\n");
    for(const name of names){
      const prefix=namespace?`${namespace.replace(/[$]/g,"\\$&")}\\s*(?:\\?\\.|\\.)\\s*`:"";
      const re=new RegExp(`(?:^|[^\\w$])(${prefix}${name.replace(/[$]/g,"\\$&")})\\s*(?:\\?\\.\\s*)?[<(]`,"g");
      for(const match of body.matchAll(re)){
        const before=body.slice(0,match.index+match[0].indexOf(match[1])).trimEnd();
        if(!before.endsWith("."))return true;
      }
    }
    return false;
  }
  function addCallers(target:CodeSymbol,file:string,names:Set<string>,hop:number,namedImport=false,namespace?:string){
    const node=scope.index.files[file];
    for(const symbol of node?.symbols??[]){
      const calls=namedImport ? symbol.importCallees??symbol.calls : symbol.calls;
      if(!calls.some(c=>names.has(c)))continue;
      if((namespace || (namedImport && !symbol.importCallees)) && !usesBinding(symbol,names,namespace))continue;
      const callers=moduleCallers.get(target);
      if(callers)callers.push(symbol);else moduleCallers.set(target,[symbol]);
      if(found.has(symbol.id))continue;
      found.add(symbol.id);
      operations.push({symbol,hop});
      (hop===1?directCallers:transitiveCallers).push({file,name:symbol.name,line:symbol.line,hop});
    }
  }
  const changed=new Set<string>();
  const parsed=new Set<string>();
  const localExports=new Map<string,Map<string,string[]>>();
  function exportedAs(file:string,local:string){
    let names=localExports.get(file);
    if(!names){
      let text=textByFile.get(file);
      if(text===undefined){
        try{text=fs.readFileSync(path.join(root,file),"utf8");}catch{text="";}
      }
      names=new Map();
      const add=(local:string,out:string)=>names.set(local,[...(names.get(local)??[]),out]);
      const lists=/\bexport\s*\{([^}]*)\}(?!\s*from\b)|\bexport\s+default\s+([$\w]+)\s*(?:;|$)/gm;
      for(const match of text.matchAll(lists)){
        if(match[2]){add(match[2],"default");continue;}
        for(const item of match[1].split(",")){
          const [source,out]=item.trim().split(/\s+as\s+/);
          if(source)add(source,out??source);
        }
      }
      localExports.set(file,names);
    }
    return names.get(local)??[];
  }
  const invocations=new Map<string,RegExp>();
  function hasInvocation(file:string,name:string){
    let re=invocations.get(name);
    if(!re){
      // Generic arguments can nest. A '<' leaves the candidate for the real parser.
      re=new RegExp(`(?:^|[^\\w$])${name.replace(/[$]/g,"\\$&")}\\s*(?:\\?\\.\\s*)?(?:[<(]|/\\*|//)`);
      invocations.set(name,re);
    }
    return re.test(textByFile.get(file)??"");
  }
  for(const {symbol,hop} of operations){
    if(performance.now()>=deadline){coverage.mark("deadline");break;}
    addCallers(symbol,symbol.file,new Set(symbolNames(symbol.name)),hop+1);

    const member=symbol.kind==="method"? symbol.name.split(".").at(-1):undefined;
    const name=member?symbol.name.split(".")[0]:symbol.name;
    const forwards=exportedAs(symbol.file,name).map(alias=>({file:symbol.file,name:alias}));
    if(symbol.exported)forwards.push({file:symbol.file,name});
    if(/\bexport\s+default\b/.test(symbol.signature))forwards.push({file:symbol.file,name:"default"});
    for(const current of forwards){
      const key=JSON.stringify([current.file,current.name,member]);
      if(propagated.has(key))continue;
      propagated.add(key);
      for(const edge of inbound.get(current.file)??[]){
        const alias=edge.names.get(current.name);
        if(edge.reexport){
          if(alias || edge.star && current.name!=="default")forwards.push({file:edge.file,name:alias??current.name});
          continue;
        }
        if(!alias && !edge.namespace)continue;
        if(alias)for(const out of exportedAs(edge.file,alias))forwards.push({file:edge.file,name:out});
        const call=member??alias??current.name;
        if(!hasInvocation(edge.file,call))continue;
        if(!parsed.has(edge.file)){
          parsed.add(edge.file);
          indexSpecificFiles(root,[edge.file],{index:scope.index,paths:scope.paths,deadline,deferSave:changed});
        }
        addCallers(symbol,edge.file,new Set([call]),hop+1,!member && !!alias && !edge.namespace,member?undefined:edge.namespace);
      }
    }
  }
  if(changed.size){
    try{saveGraphIndex(root,scope.index,changed);}catch{ /* Read-only projects retain the session index. */ }
  }
  return {origins,affectedFiles:[...reachable].filter(file=>!origins.has(file)),
    directCallers,transitiveCallers,moduleCallers,contracts:[] as string[]};
}

// Git can return hundreds of call sites, comments or test strings for a unique
// declaration. Identify likely JS declaration files before invoking a parser.
export function possibleModuleDefinitions(root:string,hits:string[],symbol:string,coverage:QueryCoverage){
  if(!/^[$\w]+$/.test(symbol))return [];
  const name=symbol.replace(/[$]/g,"\\$&");
  const declaration=new RegExp(`\\b(?:function\\s*\\*?\\s*|(?:class|interface|type|const|var|let)\\s+)${name}(?![\\w$])`);
  return hits.filter(file=>{
    if(!jsModule(file))return true;
    try{
      const abs=path.join(root,file);
      const stat=fs.lstatSync(abs);
      if(!stat.isFile()){coverage.mark("scope-unavailable");return false;}
      if(stat.size>fileLimit){coverage.mark("source-size-limit");return false;}
      return declaration.test(fs.readFileSync(abs,"utf8"));
    }catch{coverage.mark("scope-unavailable");return false;}
  });
}
