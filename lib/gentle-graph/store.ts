import {withFileLock,writeAtomic} from "./atomic-json.ts";
export {withFileLock} from "./atomic-json.ts";
import { resolveImport } from "./languages/registry.ts";
import {existingBackend,sqliteBackend,SQL_FILE_THRESHOLD} from "./sqlite-backend.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ArchGuideStore, CodeSymbol, GraphIndex } from "./types.ts";
import {graphDir,guideFile} from "./graph-dir.ts";
export {GRAPH_DIR,GUIDE_FILE} from "./graph-dir.ts";

export const INDEX_FILE = "index.json";

const memoryIndexCache = new Map<string, GraphIndex>();

type GraphLookup = {
  symbols: CodeSymbol[];
  implementationsByContract: Map<string, CodeSymbol[]>;
  importers: Map<string, Set<string>>;
  symbolByName: Map<string, CodeSymbol[]>;
  symbolById: Map<string, CodeSymbol>;
  callersByName: Map<string, CodeSymbol[]>;
};


export function symbolNames(name: string): string[] {
  const short = name.split(/::|\./).at(-1)!;
  return name === short ? [name] : [name, short];
}

type NodeEntry=GraphIndex["files"][string];
class LookupState {
  entries=new Map<string,NodeEntry>();
  order=new Map<string,number>();
  next=0;
  watched=new Map<string,Set<string>>();
  probes=new Map<string,Set<string>>();
  targets=new Map<string,Set<string>>();
  flat?:CodeSymbol[];
  lookup:GraphLookup;
  constructor(){
    const state=this;
    this.lookup={get symbols(){return state.flat??=Array.from(state.entries.values()).flatMap(f=>f.symbols);},
      implementationsByContract:new Map(),importers:new Map(),symbolByName:new Map(),symbolById:new Map(),callersByName:new Map()};
  }
  symbols(file:NodeEntry,remove:boolean){
    const l=this.lookup;
    const update=(map:Map<string,CodeSymbol[]>,key:string,s:CodeSymbol)=>{
      const group=map.get(key);
      if(remove){if(group){const pos=group.indexOf(s);if(pos>=0)group.splice(pos,1);if(!group.length)map.delete(key);}return;}
      if(!group){map.set(key,[s]);return;}
      const rank=this.order.get(file.path);
      if(this.order.get(group.at(-1).file)<=rank){group.push(s);return;}
      group.splice(group.findIndex(x=>this.order.get(x.file)>rank),0,s);
    };
    for(const s of file.symbols){
      if(remove)l.symbolById.delete(s.id);else l.symbolById.set(s.id,s);
      for(const key of symbolNames(s.name))update(l.symbolByName,key,s);
      for(const key of s.calls)update(l.callersByName,key,s);
      for(const key of new Set(s.contracts))update(l.implementationsByContract,key,s);
    }
  }
  imports(index:GraphIndex,file:string){
    const drop=(map:Map<string,Set<string>>,keys?:Set<string>)=>{
      for(const key of keys??[]){const set=map.get(key);set?.delete(file);if(!set?.size)map.delete(key);}
    };
    const attach=(map:Map<string,Set<string>>,key:string)=>{
      let set=map.get(key);if(!set)map.set(key,set=new Set());set.add(file);
    };
    drop(this.watched,this.probes.get(file));drop(this.lookup.importers,this.targets.get(file));
    this.probes.delete(file);this.targets.delete(file);
    const node=this.entries.get(file);
    if(!node?.imports.length)return;
    const probes=new Set<string>(),targets=new Set<string>();
    // Adapters resolve using membership tests. Track failed probes as well,
    // so a newly created higher-priority module changes existing import edges.
    const paths={has:(p:string)=>{probes.add(p);return Object.hasOwn(index.files,p);}} as Set<string>;
    for(const spec of node.imports){const hit=resolveImport(file,spec,paths,index.projectRoot);if(hit)targets.add(hit);}
    for(const p of probes)attach(this.watched,p);
    for(const p of targets)attach(this.lookup.importers,p);
    this.probes.set(file,probes);this.targets.set(file,targets);
  }
}
const states=new WeakMap<GraphIndex,LookupState>();
export function patchLookup(index:GraphIndex,changedPaths:Iterable<string>,removedPaths:Iterable<string>=[]){
  existingBackend()?.markSqlChanges(index,changedPaths);
  const state=states.get(index);if(!state)return;
  const touched=new Set([...changedPaths,...removedPaths]),importers=new Set(touched);
  for(const file of touched){
    const old=state.entries.get(file),node=index.files[file];
    if(!old || !node)for(const ref of state.watched.get(file)??[])importers.add(ref);
    if(old)state.symbols(old,true);
    if(node){
      if(!state.order.has(file))state.order.set(file,state.next++);
      state.entries.set(file,node);state.symbols(node,false);
    }else{state.entries.delete(file);state.order.delete(file);}
  }
  state.flat=undefined;
  for(const file of importers)state.imports(index,file);
}
export function getLookup(index:GraphIndex):GraphLookup{
  let state=states.get(index);
  if(!state){state=new LookupState();states.set(index,state);patchLookup(index,Object.keys(index.files));}
  return state.lookup;
}
export function queryLookup(index:GraphIndex){
  const paths={has:(file:string)=>Object.hasOwn(index.files,file)} as Set<string>;
  const lookup=existingBackend()?.sqlQueryLookup(index,(file,spec)=>resolveImport(file,spec,paths,index.projectRoot));
  if(lookup)return lookup;
  const memory=getLookup(index);
  const {symbolByName,symbolById,importers,callersByName,implementationsByContract}=memory;
  return {symbolByName,symbolById,importers,callersByName,implementationsByContract,partial:(term:string,limit:number)=>memory.symbols.filter(s=>s.id.toLowerCase().includes(term)).slice(0,limit)};
}
export function invalidateLookup(index:GraphIndex){states.delete(index);}

function ensureGraphDir(projectRoot: string): string {
  const dir = graphDir(projectRoot);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

const stamps = new Map<string,string>();
export function clearMemoryCache(projectRoot?:string){
  const root=projectRoot ? path.resolve(projectRoot) : undefined;
  if(root){memoryIndexCache.delete(root);stamps.delete(root);}
  else{memoryIndexCache.clear();stamps.clear();}
  existingBackend()?.closeSql(root);
}
const unc=(dir:string)=>/^(?:\\\\|\/\/)/.test(dir);
export function jsonOnly(root:string){
  return process.env.GENTLE_GRAPH_STORE==="json" || unc(root) || !!process.env.GENTLE_GRAPH_DIR && unc(graphDir(root));
}
function hasSql(root:string){
  return !jsonOnly(root) && fs.existsSync(path.join(graphDir(root),"index.sqlite"));
}
export function searchIndexedFiles(root:string,intent:string,limit=15){
  return hasSql(root)?sqliteBackend().searchSqlFiles(root,intent,limit):undefined;
}
function jsonStamp(file:string){
  const stat=fs.statSync(file,{bigint:true,throwIfNoEntry:false});
  return stat ? "json:"+stat.mtimeNs+":"+stat.size+":"+stat.ino : "absent";
}
export function indexStamp(root:string){
  return hasSql(root)?"sql:"+sqliteBackend().sqlVersion(root):jsonStamp(path.join(graphDir(root),INDEX_FILE));
}
export function loadGraphIndex(projectRoot:string):GraphIndex{
  const root=path.resolve(projectRoot);
  if(!memoryIndexCache.has(root) && memoryIndexCache.size>=3){
    const oldest=memoryIndexCache.keys().next().value;
    clearMemoryCache(oldest);
  }
  const stamp=indexStamp(root);
  const cached=memoryIndexCache.get(root);
  if(cached){memoryIndexCache.delete(root);memoryIndexCache.set(root,cached);}
  if(cached && stamps.get(root)===stamp)return cached;
  if(cached && stamp.startsWith("sql:") && stamps.get(root)?.startsWith("sql:")){
    const changed=sqliteBackend().refreshSqlIndex(root,cached);
    if(changed){patchLookup(cached,changed);stamps.set(root,stamp);return cached;}
  }
  let index:GraphIndex;
  if(stamp.startsWith("sql:"))index=sqliteBackend().readSqlIndex(root);
  else if(stamp!=="absent"){
    try{const data=JSON.parse(fs.readFileSync(path.join(graphDir(root),INDEX_FILE),"utf8"));if(data.version===8 && data.files)index=data;}
    catch{/* Rebuild an unreadable JSON cache on the next query. */}
  }
  index??={version:8,projectRoot:root,updatedAt:new Date(0).toISOString(),files:{}};
  memoryIndexCache.set(root,index);stamps.set(root,stamp);return index;
}

// Host queries are serialized per root. Combine intermediate frontier updates
// into a single durable write before the host receives the result.
const pendingWrites=new Map<string,{index?:GraphIndex;files:Set<string>}>();
export function beginGraphWrites(root:string){pendingWrites.set(root,{files:new Set()});}
// The first JSON snapshot is a disposable cache. Publish it atomically in
// the background for Windows sessions; ordinary writes and migrations keep
// their existing transaction semantics.
export function flushGraphWrites(root:string,idleMs=0,onPublished?:(stamp:string)=>void):{done:Promise<void>;start:()=>void}|undefined{
  const batch=pendingWrites.get(root);
  pendingWrites.delete(root);
  if(!batch?.index || !batch.files.size)return;
  const index=batch.index;
  if(idleMs>0 && process.platform==="win32" && !jsonOnly(root) && stamps.get(root)==="absent" &&
      Object.keys(index.files).length<=SQL_FILE_THRESHOLD){
    const dir=graphDir(root),file=path.join(dir,INDEX_FILE);
    const tmp=file+"."+randomUUID()+".tmp";
    index.projectRoot=root;
    index.updatedAt=new Date().toISOString();
    const bytes=JSON.stringify(index);
    let start:()=>void;
    const idle=new Promise<void>(resolve=>{
      const timer=setTimeout(resolve,idleMs);
      start=()=>{clearTimeout(timer);resolve();};
    });
    const done=idle.then(async()=>{
      try{
        await fs.promises.mkdir(dir,{recursive:true});
        await fs.promises.writeFile(tmp,bytes,{flag:"wx"});
        const published=jsonStamp(tmp);
        await fs.promises.link(tmp,file);
        if(!hasSql(root) && !fs.existsSync(path.join(dir,"index.lock"))){
          memoryIndexCache.set(root,index);
          stamps.set(root,published);
          onPublished?.(published);
          return;
        }
      }catch(error){
        if(!["EEXIST","EPERM","ENOTSUP","EOPNOTSUPP","EXDEV","EACCES","ENOSYS"].includes(error.code))throw error;
      }finally{await fs.promises.unlink(tmp).catch(e=>{if(e.code!=="ENOENT")throw e;});}
      persistIndex(root,index,batch.files);
    });
    return {done,start};
  }
  persistIndex(root,index,batch.files);
}
export function saveGraphIndex(projectRoot:string,index:GraphIndex,changed:Set<string>){
  const batch=pendingWrites.get(projectRoot);
  if(!batch){persistIndex(projectRoot,index,changed);return;}
  if(batch.index && batch.index!==index)persistIndex(projectRoot,batch.index,batch.files);
  if(batch.index!==index)batch.files.clear();
  batch.index=index;
  for(const file of changed)batch.files.add(file);
}
function persistIndex(projectRoot:string,index:GraphIndex,changed:Set<string>){
  const root=path.resolve(projectRoot),dir=graphDir(root),file=path.join(dir,INDEX_FILE);
  index.projectRoot=root;index.updatedAt=new Date().toISOString();
  // On a new Windows checkout publish the directory with its completed
  // index in one rename. Windows refuses to replace an existing directory;
  // a concurrent publisher or guide writer takes the locked merge path.
  if(process.platform==="win32" && !jsonOnly(root) && stamps.get(root)==="absent" &&
      !fs.existsSync(dir) && Object.keys(index.files).length<=SQL_FILE_THRESHOLD){
    fs.mkdirSync(path.dirname(dir),{recursive:true});
    const staging=fs.mkdtempSync(dir+"-init-");
    let published=false;
    try{
      const snapshot=path.join(staging,INDEX_FILE);
      fs.writeFileSync(snapshot,JSON.stringify(index));
      const stamp=jsonStamp(snapshot);
      fs.renameSync(staging,dir);
      published=true;
      memoryIndexCache.set(root,index);
      stamps.set(root,stamp);
      return;
    }catch(error){
      if(!fs.existsSync(dir))throw error;
    }finally{
      if(!published)fs.rmSync(staging,{recursive:true,force:true,maxRetries:5,retryDelay:20});
    }
  }
  ensureGraphDir(root);
  // Retain the version observed before our write. A concurrent commit is then
  // detected on the next read, even when it landed just before this transaction.
  if(hasSql(root) && !fs.existsSync(file)){
    sqliteBackend().writeSqlIndex(root,index,changed,false);return;
  }
  // Publish the first JSON snapshot without allocating a second lock file.
  // A hard link installs complete bytes exclusively. Contending creators
  // merge their deltas under the regular lock when the destination exists.
  // On NTFS publishing a second hard link and immediately removing the
  // first can stall. Use the same locked rename as subsequent snapshots.
  if(process.platform!=="win32" && stamps.get(root)==="absent" && !jsonOnly(root) &&
      Object.keys(index.files).length<=SQL_FILE_THRESHOLD && !fs.existsSync(file)){
    const tmp=file+"."+randomUUID()+".tmp";
    try{
      fs.writeFileSync(tmp,JSON.stringify(index));
      const published=jsonStamp(tmp);
      fs.linkSync(tmp,file);
      if(!hasSql(root) && !fs.existsSync(path.join(dir,"index.lock"))){
        memoryIndexCache.set(root,index);stamps.set(root,published);return;
      }
    }catch(error){
      if(!["EEXIST","EPERM","ENOTSUP","EOPNOTSUPP","EXDEV","EACCES","ENOSYS"].includes(error.code))throw error;
    }finally{fs.rmSync(tmp,{force:true});}
  }
  withFileLock(path.join(dir,"index.lock"),()=>{
    if(hasSql(root)){
      sqliteBackend().writeSqlIndex(root,index,changed,true);fs.rmSync(file,{force:true});stamps.delete(root);return;
    }
    const before=jsonStamp(file);
    let next=index;
    if(before!=="absent" && before!==stamps.get(root)){
      const disk=JSON.parse(fs.readFileSync(file,"utf8")) as GraphIndex;
      next={...index,files:{...disk.files}};
      for(const f of changed){if(index.files[f])next.files[f]=index.files[f];else delete next.files[f];}
    }
    if(!jsonOnly(root) && Object.keys(next.files).length>SQL_FILE_THRESHOLD){
      sqliteBackend().writeSqlIndex(root,next,changed,true);
      fs.rmSync(file,{force:true});
      stamps.delete(root);
    }else{
      writeAtomic(file,next);memoryIndexCache.set(root,next);stamps.set(root,jsonStamp(file));
    }
  });
}

export function loadArchGuide(projectRoot: string): ArchGuideStore {
  const filePath = guideFile(path.resolve(projectRoot));
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as ArchGuideStore;
      if (parsed && parsed.version === 1 && (parsed.patterns === undefined || Array.isArray(parsed.patterns))) {
        return { ...parsed, patterns: parsed.patterns ?? [] };
      }
    } catch {
      // Fallback limpio
    }
  }
  return { version: 1, patterns: [] };
}

export function updateArchGuide(root: string, edit: (guide: ArchGuideStore) => void): void {
  const file=guideFile(path.resolve(root));
  const dir=path.dirname(file);
  function snapshot(){
    try{return fs.readFileSync(file,"utf8");}
    catch(e){if(e.code!=="ENOENT")throw e;return "";}
  }
  function changed(data:string){
    const guide:ArchGuideStore=data?JSON.parse(data):{version:1,patterns:[]};
    if(guide.version!==1)throw new Error("Unsupported guide version");
    guide.patterns??=[];
    const before=JSON.stringify(guide);
    edit(guide);
    return JSON.stringify(guide)===before?undefined:guide;
  }
  const original=snapshot();
  const proposal=changed(original);
  if(!proposal)return;
  fs.mkdirSync(dir,{recursive:true});
  withFileLock(path.join(dir,"guide.lock"),()=>{
    const latest=snapshot();
    const next=latest===original?proposal:changed(latest);
    if(!next)return;
    try{fs.accessSync(file,fs.constants.W_OK);}
    catch(e){
      if(e.code==="EACCES"||e.code==="EPERM"||e.code==="EROFS")throw new Error("Guide is read-only: "+file);
      if(e.code!=="ENOENT")throw e;
    }
    writeAtomic(file,next);
  });
}
