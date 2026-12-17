import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {rootLayout,onlyTrackedEntries,prepareTrackedGuideChanges,verifiedCleanIndex,verifiedRacyFolders,type GitLayout} from "./clean-index.ts";
import {projectionArgs,projectionPattern} from "./git-projection.ts";
import { promisify } from "node:util";
import {readTrackedIndexPaths} from "./git-index-paths.ts";
import { isIndexableFile, sourceExtensions } from "./languages/registry.ts";
import {nativeHead} from "./git-head.ts";
import {graphDir} from "./graph-dir.ts";
import {checkoutFromStatus} from "./checkout-context.ts";
import type {CheckoutContext, CheckoutDirty} from "./types.ts";
import type {WorkerReply} from "./query-session.ts";

const run = promisify(execFile);
const MAX_OUTPUT = 32 * 1024 * 1024;
const GIT_TTL_MS = 2000;
const grepArgs = ["grep", "--untracked", "-I", "-z", "-l", "-F", "-f", "-", "--",
  ...sourceExtensions.map(ext => ":(glob,icase)**/*" + ext),
  ":(exclude,glob)**/.gentle-graph/**", ":(exclude,glob)**/node_modules/**"];
const layoutArgs = ["rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir", "--show-prefix"];

// Git for Windows exposes cmd/git.exe as a launcher. Use the sibling native
// executable only when the first git.exe on PATH belongs to that layout.
let resolvedGit:{searchPath:string;executable:string}|undefined;
function gitExecutable(){
  if(process.platform!=="win32")return "git";
  const searchPath=process.env.PATH??"";
  if(resolvedGit?.searchPath===searchPath)return resolvedGit.executable;
  let executable="git";
  for(const entry of searchPath.split(path.delimiter)){
    const dir=entry.replace(/^"|"$/g,"");
    if(!dir || !fs.existsSync(path.join(dir,"git.exe")))continue;
    if(path.basename(dir).toLowerCase()==="cmd"){
      const native=path.resolve(dir,"../mingw64/bin/git.exe");
      if(fs.existsSync(native))executable=native;
    }
    break;
  }
  resolvedGit={searchPath,executable};
  return executable;
}

type Inventory = { files:string[]; untracked:string[]; dirty?:string[] };
const inventoryCheckouts=new WeakMap<Inventory,CheckoutContext>();
export function inventoryCheckout(inventory:Inventory|null):CheckoutContext|undefined {
  return inventory ? inventoryCheckouts.get(inventory) : undefined;
}
function observeInventory(inventory:Inventory, checkout:CheckoutContext):Inventory {
  inventoryCheckouts.set(inventory,checkout);
  return inventory;
}

export function checkoutAtRoot(root:string,dirty:CheckoutDirty="unknown",layout=rootLayout(root)):CheckoutContext {
  const head=nativeHead(layout);
  return checkoutFromStatus(head?.head,head?.branch??"(detached)",dirty);
}
type GitFailure = { code?:string|number; status?:number; killed?:boolean; stderr?:string|Buffer };
export class GitScopeError extends Error {
  readonly timedOut:boolean;
  constructor(command:string,timedOut:boolean) {
    super("Git " + command + (timedOut ? " timed out" : " failed") + "; retry the graph query.");
    this.timedOut=timedOut;
  }
}

class SessionCache<K,V> extends Map<K,V>{
  override get(key:K){
    const value=super.get(key);
    if(value!==undefined){super.delete(key);super.set(key,value);}
    return value;
  }
  override set(key:K,value:V){
    super.delete(key);
    if(this.size>=64)this.delete(this.keys().next().value);
    return super.set(key,value);
  }
}
const layouts = new SessionCache<string,GitLayout>();
function gitFailure(root:string, args:string[], failure:GitFailure):null|string {
  if(args[0]==="grep" && (failure.status===1 || failure.code===1))return "";
  if(failure.code==="ENOENT"){
    let dir=path.resolve(root);
    while(!fs.existsSync(path.join(dir,".git"))){
      const parent=path.dirname(dir);if(parent===dir)return null;dir=parent;
    }
    throw new GitScopeError(args[0],false);
  }
  // Keep the no-Git fallback explicit. A timeout, lock or corrupt index is
  // never permission to enumerate a potentially huge checkout on foot.
  if(failure.stderr?.toString().includes("not a git repository"))return null;
  throw new GitScopeError(args[0],failure.code==="ETIMEDOUT" || !!failure.killed);
}

function gitBufferSync(root:string,args:string[],input?:string,timeout=4000,maxBuffer=MAX_OUTPUT):Buffer|null {
  const started=process.env.GENTLE_GRAPH_PROFILE==="1"?performance.now():undefined;
  try {
    return execFileSync(gitExecutable(),args,{cwd:root,windowsHide:true,timeout,
      maxBuffer,input,stdio:[input===undefined?"ignore":"pipe","pipe","pipe"],env:gitEnv()});
  } catch(error) {return gitFailure(root,args,error)===null?null:Buffer.alloc(0);}
  finally {if(started!==undefined)profileGit(args,started,"sync");}
}

export function gitTextSync(root:string,args:string[],input?:string,timeout=4000,maxBuffer=MAX_OUTPUT):string|null {
  return gitBufferSync(root,args,input,timeout,maxBuffer)?.toString("utf8")??null;
}

const gitPathDecoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});

// Only for Git commands that emit a NUL-delimited path list. Decode records
// independently so an invalid path neither aliases a valid one nor hides it.
export function gitStrictPathsSync(root:string,args:string[],input?:string,timeout=4000){
  const raw=gitBufferSync(root,args,input,timeout);
  if(raw===null)return null;
  const paths:string[]=[];
  let malformed=false;
  for(let start=0;start<raw.length;){
    const nul=raw.indexOf(0,start);
    if(nul===-1){malformed=true;break;}
    if(nul>start){
      try {paths.push(gitPathDecoder.decode(raw.subarray(start,nul)));}
      catch {malformed=true;}
    }
    start=nul+1;
  }
  return {paths,malformed};
}

export function gitPathsSync(root:string,args:string[],_grep=false,input?:string,timeout=4000):string[]|null{
  return gitTextSync(root,args,input,timeout)?.split("\0").filter(Boolean)??null;
}

// Keep diagnostics consistent and prevent read-only status from rewriting the index.
function gitEnv(){return {...process.env,LC_ALL:"C",GIT_OPTIONAL_LOCKS:"0"};}

type GitResult={status:"ok"|"not_git"|"git_error";paths:string[];error?:GitScopeError};
export async function gitPaths(root:string,args:string[],input?:string,timeout=4000):Promise<GitResult>{
  try{
    const paths=await executeGitPaths(root,args,input,timeout);
    return paths===null?{status:"not_git",paths:[]}:{status:"ok",paths};
  }catch(error){
    if(!(error instanceof GitScopeError))throw error;
    return {status:"git_error",paths:[],error};
  }
}
export async function requireGitPaths(root:string,args:string[],input?:string,timeout=4000){
  const result=await gitPaths(root,args,input,timeout);
  if(result.status==="git_error")throw result.error;
  return result.status==="ok"?result.paths:null;
}
function profileGitOperation(args:string[]){
  const command=args[0];
  if(command==="grep")return "grep:"+(args.includes("--cached")?"cached":args.includes("--untracked")?"untracked":"tracked");
  if(command==="ls-files")return "ls-files:"+(args.includes("--cached")?"inventory":args.includes("--others")?"untracked":"tracked");
  if(command==="diff" && args.includes("--cached"))return "diff:staged";
  if(command==="status")return "status:"+(args.find(arg=>arg.startsWith("--porcelain="))?.slice(12)??"default");
  return command;
}

function profileGit(args:string[],started:number,mode:"sync"|"async"){
  console.error(JSON.stringify({graphProfile:"git",command:args[0],operation:profileGitOperation(args),mode,ms:performance.now()-started}));
}

async function executeGitPaths(root:string,args:string[],input?:string,timeout=4000):Promise<string[]|null>{
  const started=process.env.GENTLE_GRAPH_PROFILE==="1"?performance.now():undefined;
  try {
    const result=run(gitExecutable(),args,{cwd:root,encoding:"utf8",windowsHide:true,timeout,maxBuffer:MAX_OUTPUT,env:gitEnv()});
    result.child.stdin?.on("error",()=>{}).end(input);
    return (await result).stdout.split("\0").filter(Boolean);
  } catch(error){
    return gitFailure(root,args,error)===null?null:[];
  } finally {
    if(started!==undefined)profileGit(args,started,"async");
  }
}

function rememberLayout(root:string,output:string|null):GitLayout|null {
  if(output===null)return null;
  const [dir,common,prefix]=output.replace(/\r?\n$/, "").split(/\r?\n/);
  if(!dir || !common || prefix===undefined)throw new GitScopeError("rev-parse",false);
  const layout={dir,common,prefix};
  layouts.set(path.resolve(root),layout);
  return layout;
}

export function gitInventory(root:string):Inventory|null {
  const rows=gitTextSync(root,["ls-files","-t","--deduplicate","-z","--cached","--others","--exclude-standard","--","."]);
  if(rows===null)return null;
  const files:string[]=[], untracked:string[]=[];
  for(let start=0,end=rows.indexOf("\0");end>=0;start=end+1,end=rows.indexOf("\0",start)){
    const file=rows.slice(start+2,end);
    files.push(file);
    if(rows[start]==="?")untracked.push(file);
  }
  return {files,untracked};
}

export function gitWorkspaceInventory(root: string): Inventory | null {
  const layout = rootLayout(root);
  if (!layout) return gitInventory(root);
  const indexPath=path.join(layout.dir,"index");
  const statIndex=()=>{
    try {return fs.statSync(indexPath,{bigint:true,throwIfNoEntry:false});}
    catch {return undefined;}
  };
  const before=statIndex();
  const largeLinux=process.platform==="linux" && before && before.size>1_000_000n;
  const nativeIndexStillCurrent=()=>{
    const after=statIndex();
    return !!before && !!after && before.dev===after.dev && before.ino===after.ino &&
      before.size===after.size && before.ctimeNs===after.ctimeNs && before.mtimeNs===after.mtimeNs;
  };
  function fallback():Inventory|null {
    const inventory=gitInventory(root);
    if(!largeLinux || !inventory)return inventory;
    const dirty=gitDirtyFilesSync(root,inventory.untracked);
    return dirty===null?null:{...inventory,dirty:[...new Set(dirty)]};
  }
  const indexSecond=before ? Number(before.mtimeNs/1000000000n) : Infinity;
  let timestampTies=0;
  const offsets: number[] = [];
  let bytes: Buffer | undefined;
  // Let Git handle the tracked-file refresh on large indexes. Small Linux
  // worktrees retain their exact, bounded racy-folder proof.
  const tracked = readTrackedIndexPaths(root, layout, process.platform === "linux" && !largeLinux ? (_file, index, offset) => {
    bytes = index;
    offsets.push(offset);
    if(index.readUInt32BE(offset+8)>=indexSecond)timestampTies++;
  } : undefined);
  if (!tracked) return fallback();
  // For broad timestamp ties, native Git checks the worktree in parallel.
  // Reserve exact per-folder lstat checks for a small racy subset.
  const unchecked = timestampTies>0 && timestampTies<tracked.length/2 && bytes && before && verifiedRacyFolders(root, layout, tracked, offsets, bytes);
  if (unchecked) {
    const remaining = unchecked.length ? gitPathsSync(root, ["diff-files","--name-only","--no-renames","-z","--",...unchecked]) : [];

    const untracked = gitPathsSync(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
    const staged = gitPathsSync(root, ["diff", "--cached", "--name-only", "--no-renames", "-z", "--", "."]);
    if (!nativeIndexStillCurrent()) return fallback();
    if (untracked && staged && remaining) {
      const changed=[...new Set([...staged,...remaining,...untracked])];
      return observeInventory({files: untracked.length ? tracked.concat(untracked) : tracked, untracked, dirty:changed.filter(isIndexableFile)},
        checkoutAtRoot(root,changed.length ? "dirty" : "clean",layout));
    }
  }
  const inventory=inventoryFromStatus(root,tracked,layout);
  // Do not combine status rows with paths decoded from a replaced index.
  return inventory && !nativeIndexStillCurrent()?fallback():inventory;
}
function inventoryFromStatus(root:string,tracked:string[],layout:GitLayout):Inventory|null{
  // The native decoder proved this is a worktree root. Omit the pathspec
  // so normal status can use Git's untracked cache; expand only collapsed rows.
  const status=(untracked:"normal"|"all")=>gitPathsSync(root,["status","--porcelain=v1","-z","--no-renames",`--untracked-files=${untracked}`]);
  let rows=status("normal");
  if (rows?.some(row=>row.startsWith("?? ") && row.endsWith("/"))) rows=status("all");
  if (rows === null) return null;
  const dirty=new Set<string>(), untracked:string[]=[];
  for (const row of rows) {
    const file=row.slice(3);
    if (row.startsWith("?? ")) untracked.push(file);
    if (isIndexableFile(file)) dirty.add(file);
  }
  return observeInventory({files: untracked.length ? untracked.concat(tracked) : tracked, untracked, dirty:[...dirty]},
    checkoutAtRoot(root,rows.length ? "dirty" : "clean",layout));
}

export function gitListIndexableFilesSync(root:string){
  return gitInventory(root)?.files.filter(isIndexableFile)??null;
}

export function gitDirtyFilesSync(root:string,untracked?:string[]):string[]|null {
  const rows=gitTextSync(root,["status","--porcelain=v1","-z","--no-renames",
    untracked?"--untracked-files=no":"--untracked-files=all","--","."]);
  if(rows===null)return null;
  if(!rows)return untracked?.filter(isIndexableFile)??[];
  const layout=layouts.get(path.resolve(root))??rememberLayout(root,gitTextSync(root,layoutArgs));
  if(!layout)return null;
  return rows.split("\0").filter(Boolean).map(row=>row.slice(3)).filter(file=>file.startsWith(layout.prefix))
    .map(file=>file.slice(layout.prefix.length)).concat(untracked??[]).filter(isIndexableFile);
}

export function gitGrepFilesSync(root:string,literal:string|string[],maxFiles=80,timeout=4000,ignoreCase=false):string[]|null{
  const terms=typeof literal==="string"?[literal]:literal;
  if(!terms.length)return [];
  const args=ignoreCase ? ["grep","-i",...grepArgs.slice(1)] : grepArgs;
  const rows=gitTextSync(root,args,terms.join("\n")+"\n",timeout);
  return rows?.split("\0").filter(isIndexableFile).slice(0,maxFiles)??null;
}

export function gitStrictGrepFilesSync(root:string,terms:string[],maxFiles:number,timeout:number){
  const result=gitStrictPathsSync(root,grepArgs,terms.join("\n")+"\n",timeout);
  return result && {paths:result.paths.filter(isIndexableFile).slice(0,maxFiles),malformed:result.malformed};
}

// Read the worktree once for both the target and the reverse-import projection.
export async function grepImpactProjection(root:string, term:string, trackedOnly=false){
  if(!/^[a-z][a-zA-Z0-9_]*$/.test(term))return null;
  const args=[...projectionArgs.slice(0,projectionArgs.indexOf("--")+1),...grepArgs.slice(grepArgs.indexOf("--")+1)];
  const search=trackedOnly ? args.filter(arg=>arg!=="--untracked") : args;
  const rows=await requireGitPaths(root,search,projectionPattern+term+"\n");
  if(!rows)return null;
  const hits=new Set<string>();
  const projection:string[]=[];
  let file=rows[0];
  for(const row of rows.slice(1)){
    const newline=row.indexOf("\n");
    if(newline<0) return null;
    const match=row.slice(0,newline).replace(/\r$/,"");
    if(match.includes(term) && isIndexableFile(file))hits.add(file);
    if((match[0]==="'" || match[0]==='"') && /\.(?:[cm]?[jt]s|[jt]sx|svelte)$/.test(file)){
      if(!projection.length)projection.push(file);
      else projection[projection.length-1]+=file;
      projection.push(match+"\n");
    }
    file=row.slice(newline+1);
  }
  return {hits:[...hits],projection};
}

// Searching the staged objects avoids opening every working file on NTFS.
// Only use these speculative hits after status confirms a clean tree and
// attributes confirm that checkout does not transform the searchable text.
export async function cleanLiteralHits(root:string,term:string,tracked:string[]){
  const [attributes,rows]=await Promise.all([
    requireGitPaths(root,["check-attr","-z","--all","--stdin"],tracked.join("\0")+"\0"),
    requireGitPaths(root,grepArgs.map(arg=>arg==="--untracked"?"--cached":arg),term+"\n")
  ]);
  if(!attributes || !rows)return null;
  for(let i=1;i<attributes.length;i+=3){
    if(["ident","filter","working-tree-encoding"].includes(attributes[i]))return null;
  }
  return rows.filter(isIndexableFile);
}

export interface GitSnapshot {
  root:string;
  key:string;
  dirty:string[];
  untracked?:string[];
  inventory?: Inventory;
  projection?: string[];
  greps:Map<string,string[]>;
  firstQuery?:string;
  checkout:CheckoutContext;
  results:Map<string,Omit<WorkerReply,"cacheHit">>;
  checkedAt:number;
  markers:string[];
  stamp:string;
}
const snapshots=new SessionCache<string,GitSnapshot>();
export function adoptGitSnapshot(state:GitSnapshot){snapshots.set(state.root,state);}
export function forgetGitRoot(root:string){snapshots.delete(root);layouts.delete(root);}
export function clearGitSession(){snapshots.clear();layouts.clear();}

function controlFiles(root:string,layout:GitLayout):string[]{
  const head=path.join(layout.dir,"HEAD");
  const guides=new Set([path.join(root,".gentle-graph","guide.json"),path.join(graphDir(root),"guide.json")]);
  const files=[head,path.join(layout.dir,"index"),path.join(layout.common,"packed-refs"),...guides];
  try{
    const ref=fs.readFileSync(head,"utf8").trimEnd();
    if(ref.startsWith("ref: "))files.push(path.join(layout.common,ref.slice(5)));
  }catch{/* Missing HEAD will be revisited by status. */}
  return files;
}
async function metadata(files:string[]):Promise<string>{
  const hash=createHash("sha256");
  // Keep concurrent reads bounded even in a checkout with thousands of edits.
  for(let start=0;start<files.length;start+=32){
    const stamps=await Promise.all(files.slice(start,start+32).map(async file=>{
      try {
        const stat=await fs.promises.lstat(file,{bigint:true});
        return stat.mtimeNs+":"+stat.ctimeNs+":"+stat.size+";";
      } catch(error) {
        const code=(error as NodeJS.ErrnoException).code;
        if(code==="ENOENT" || code==="ENOTDIR")return "-;";
        throw error;
      }
    }));
    hash.update(stamps.join(""));
  }
  return hash.digest("hex");
}

export type ScopeProfile = (phase:string,startedAt:number,detail?:string)=>void;
type GuideScopeProof = {head:NonNullable<ReturnType<typeof nativeHead>>; indexIsCurrent:()=>boolean};

async function snapshotFromChanges(root:string,layout:GitLayout,files:string[],untracked:string[],staged:string[],changedOnDisk:string[],checkoutDirty:CheckoutDirty,profile?:ScopeProfile,proof?:GuideScopeProof):Promise<[GitSnapshot,Inventory]|undefined>{
  const started=profile?performance.now():0;
  const markers=controlFiles(root,layout);
  const head=proof?.head??nativeHead(layout,true);
  if(!head){profile?.("snapshot",started,"unresolved-head");return;}
  const changed=[...new Set([...untracked,...staged,...changedOnDisk])].filter(f=>!f.startsWith(".gentle-graph/") || f===".gentle-graph/guide.json");
  markers.push(...changed.map(f=>path.join(root,f)));
  const stamp=await metadata(markers);
  if(proof){
    // Fence the observations after stamping, so a newer marker cannot make
    // an older file inventory look current to the cache.
    const observed=nativeHead(layout,true);
    if(observed?.head!==head.head || observed.branch!==head.branch){
      profile?.("snapshot",started,observed?"changed-head":"unresolved-head");return;
    }
    if(!proof.indexIsCurrent()){profile?.("snapshot",started,"changed-index");return;}
  }
  const checkout=checkoutFromStatus(head.head,head.branch??"(detached)",checkoutDirty);
  const key=createHash("sha256").update(head.head).update(JSON.stringify(changed)).update(stamp).digest("hex");
  const inventory={files:[...files,...untracked],untracked};
  const state:GitSnapshot={root,key,checkout,dirty:changed.filter(isIndexableFile),inventory,greps:new SessionCache(),results:new SessionCache(),checkedAt:Date.now(),markers,stamp};
  layouts.set(root,layout);
  profile?.("snapshot",started);
  return [state,inventory];
}

export function coldTrackedPaths(root:string,layout=rootLayout(root)){
  if(!layout || fs.existsSync(path.join(graphDir(root),"index.json")) ||
      fs.existsSync(path.join(graphDir(root),"index.sqlite")))return;
  return readTrackedIndexPaths(root,layout);
}

async function prepareWindowsGuideScope(root:string,layout:GitLayout,index:NonNullable<ReturnType<typeof prepareTrackedGuideChanges>>,profile?:ScopeProfile):Promise<[GitSnapshot|null,Inventory|null]>{
  const planStart=profile?performance.now():0;
  const {files,scanChanges}=index;
  async function fromGit(recheck=false):Promise<[GitSnapshot|null,Inventory|null]>{
    profile?.("plan",planStart,"guide-generic-fallback");
    // After a race, neither cached checkout evidence nor decoded paths are authoritative.
    const snapshot=recheck?await refreshGitSnapshot(path.resolve(root),profile):await gitSnapshot(root,undefined,profile);
    if(!snapshot)return [null,await gitSessionInventory(root,null)];
    const untracked=snapshot.untracked??[];
    const inventoryFiles=recheck || !index.isCurrent() ? (await gitSessionInventory(root,null))?.files : [...files,...untracked];
    if(!inventoryFiles)return [snapshot,null];
    const inventory={files:inventoryFiles,untracked};
    snapshot.inventory=inventory;
    return [snapshot,inventory];
  }
  // When HEAD needs Git (for example a packed branch ref), porcelain v2
  // supplies both branch identity and changed paths. Do not start a different plan.
  const head=nativeHead(layout,true);
  if(!head)return fromGit();
  const proof={head,indexIsCurrent:index.isCurrent};
  // Use the same decoded paths for both proofs. An unfamiliar entry, even
  // node_modules, delegates to Git before any staged diff is started.
  const trackedOnly=!!scanChanges && await onlyTrackedEntries(root,files);
  profile?.("inventory-proof",planStart,trackedOnly?"tracked-only":"use-git");
  if(trackedOnly && scanChanges){
    profile?.("plan",planStart,"guide-metadata");
    const metadataStart=profile?performance.now():0;
    // Neither read depends on the other's result. Only combine their evidence
    // if both still describe the index generation used for the directory proof.
    const [changed,staged]=await Promise.all([
      scanChanges(isIndexableFile).then(changed=>{
        profile?.("tracked-metadata",metadataStart,"scanned");
        return changed;
      }),
      requireGitPaths(root,["diff","--cached","--name-only","--no-renames","-z","--","."])
    ]);
    if(staged){
      // Metadata candidates can also be inconclusive; a staged diff is proof.
      const dirty=staged.length ? "dirty" : changed.length ? "unknown" : "clean";
      const prepared=await snapshotFromChanges(root,layout,files,[],staged,changed,dirty,profile,proof);
      if(prepared)return prepared;
    }
  }else{
    profile?.("plan",planStart,"guide-status");
    const rows=await requireGitPaths(root,["status","--porcelain=v1","-z","--no-renames","--untracked-files=all","--","."]);
    if(rows){
      const untracked:string[]=[], modified:string[]=[];
      for(const row of rows)(row.startsWith("?? ")?untracked:modified).push(row.slice(3));
      const prepared=await snapshotFromChanges(root,layout,files,untracked,[],modified,rows.length ? "dirty" : "clean",profile,proof);
      if(prepared)return prepared;
    }
  }
  return fromGit(true);
}

export async function prepareColdScope(root:string, inspectTerm?:string, impact=false,profile?:ScopeProfile):Promise<[GitSnapshot|null,Inventory|null]>{
  const layoutStart=profile?performance.now():0;
  const layout=rootLayout(root);
  if(layout)layouts.set(root,layout);
  profile?.("layout",layoutStart,layout?"native":"unavailable");
  // Only a persisted graph needs a worktree-wide delta. Git's index supplies
  // tracked names for import resolution; enumerate just untracked paths in
  // parallel with the worktree search (including untracked callers and tests).
  if(inspectTerm && layout){
    const indexStart=profile?performance.now():0;
    const tracked=coldTrackedPaths(root,layout);
    profile?.("index",indexStart,tracked?"native-query":"unavailable");
    if(tracked){
      const planStart=profile?performance.now():0;
      const name=inspectTerm.split("#").at(-1) ?? inspectTerm;
      const projected=impact && /^[a-z][a-zA-Z0-9_]*$/.test(name) && fs.existsSync(path.join(root,"tsconfig.json"));
      profile?.("plan",planStart,projected?"projected-search":"worktree-search");
      // Git can search tracked working-tree bytes directly without its
      // untracked directory traversal. Include untracked source when present.
      const searchFiles=async(trackedOnly:boolean)=>{
        if(projected)return grepImpactProjection(root,name,trackedOnly);
        const args=trackedOnly?grepArgs.filter(arg=>arg!=="--untracked"):grepArgs;
        const rows=await requireGitPaths(root,args,name+"\n");
        return rows && {hits:rows.filter(isIndexableFile),projection:undefined};
      };
      const [untracked,trackedSearch]=await Promise.all([
        requireGitPaths(root,["ls-files","--others","--exclude-standard","-z","--","."]),
        searchFiles(true)
      ]);
      const search=untracked?.some(isIndexableFile)?await searchFiles(false):trackedSearch;
      if(untracked && search){
        const state=await snapshotFromChanges(root,layout,tracked,untracked,[],search.hits,"unknown",profile);
        if(state){
          const [snapshot]=state;
          snapshot.dirty=[];
          snapshot.firstQuery=JSON.stringify([impact?"impact":"inspect",inspectTerm]);
          snapshot.greps.set(JSON.stringify([name]),search.hits);
          snapshot.projection=search.projection;
          return state;
        }
      }
    }
  }
  // Git for Windows scans tracked and untracked entries in one status pass.
  // Avoid a second filesystem walk in Node and sequential fallbacks on NTFS.
  if(layout && process.platform==="win32"){
    const indexStart=profile?performance.now():0;
    const guide=!inspectTerm && !impact;
    const nativeGuide=guide?prepareTrackedGuideChanges(root,layout):undefined;
    const tracked=guide?nativeGuide?.files:readTrackedIndexPaths(root,layout);
    profile?.("index",indexStart,tracked?"native-inventory":"unavailable");
    if(nativeGuide)return prepareWindowsGuideScope(root,layout,nativeGuide,profile);
    if(tracked){
      const inventorySnapshot = async ():Promise<[GitSnapshot,Inventory]|undefined> => {
        // diff-files preloads tracked stats using Git's parallel index reader.
        // Keep untracked discovery independent of the tracked stat sweep.
        const [changed,untracked,staged]=await Promise.all([
          requireGitPaths(root,["diff-files","--name-only","--no-renames","-z","--","."]),
          requireGitPaths(root,["ls-files","--others","--exclude-standard","-z","--","."]),
          requireGitPaths(root,["diff","--cached","--name-only","--no-renames","-z","--","."])
        ]);
        if(!changed || !untracked || !staged)return;
        return snapshotFromChanges(root,layout,tracked,untracked,staged,changed,
          untracked.length || staged.length || changed.length ? "dirty" : "clean",profile);
      };
      // A single unqualified lowercase-initial name is the first literal of
      // inspect. Overlap its read-only search with status on large worktrees.
      // Dirty snapshots use the normal search after status has settled.
      const simple = inspectTerm && /^[a-z][$\w]*$/.test(inspectTerm) && !inspectTerm.endsWith("Command");
      const projectImports=impact && fs.existsSync(path.join(root,"tsconfig.json"));
      // Search the bytes the parser sees, including smudged files. This
      // eliminates the separate check-attr pass over every tracked path.
      const combined=projectImports && simple && /^[a-z][a-zA-Z0-9_]*$/.test(inspectTerm!)
        ? grepImpactProjection(root,inspectTerm!,true).catch(()=>null) : undefined;
      // status reports staged, unstaged and untracked changes together. With
      // grep already scanning, avoid three competing Git processes on NTFS.
      profile?.("plan",indexStart,"windows-query-fallback");
      const [state, hits, projection] = await Promise.all([
        inventorySnapshot().then(result=>result?.[0] ?? gitSnapshot(root,undefined,profile)),
        combined ? combined.then(result=>result?.hits) : simple ? cleanLiteralHits(root,inspectTerm!,tracked).catch(()=>null) : null,
        combined ? combined.then(result=>result?.projection) : projectImports ? requireGitPaths(root, projectionArgs, projectionPattern).catch(() => null) : null
      ]);
      if (state && !state.dirty.length && projection) state.projection = projection;
      if (simple && state && !state.dirty.length && hits) {
        state.greps.set(JSON.stringify([inspectTerm]), hits);
      }
      if(state){
        const untracked=state.inventory?.untracked??state.untracked??[];
        const inventory={files:[...tracked,...untracked],untracked};
        state.inventory=inventory;
        return [state,inventory];
      }
    }
  }
  if(layout && process.platform!=="win32"){
    // All three operations are read-only and independent. The index validation
    // establishes clean tracked bytes. Git supplies staged and untracked changes.
    const indexStart=profile?performance.now():0;
    profile?.("plan",indexStart,"posix-inventory");
    const [verified,untracked,staged]=await Promise.all([
      verifiedCleanIndex(root,layout).then(result=>{
        profile?.("index",indexStart,result?"verified":"unavailable");
        return result;
      }),
      requireGitPaths(root,["ls-files","--others","--exclude-standard","-z","--","."]),
      requireGitPaths(root,["diff","--cached","--name-only","--no-renames","-z","--","."])
    ]);
    if(verified && untracked && staged){
      const {files,suspects}=verified;
      const changedOnDisk=suspects.length ? await requireGitPaths(root,["diff-files","--name-only","--no-renames","-z","--",...suspects.map(f=>":(literal)"+f)]) : [];
      if(changedOnDisk===null)return [null,null];
      const prepared=await snapshotFromChanges(root,layout,files,untracked,staged,changedOnDisk,
        untracked.length || staged.length || changedOnDisk.length ? "dirty" : "clean",profile);
      if(prepared)return prepared;
    }
  }
  if(profile)profile("plan",performance.now(),"generic-git");
  return Promise.all([gitSnapshot(root,undefined,profile),gitSessionInventory(root,null)]);
}

export async function gitSnapshot(projectRoot:string,query?:string,profile?:ScopeProfile):Promise<GitSnapshot|null>{
  const root=path.resolve(projectRoot);
  const old=snapshots.get(root);
  // The TTL bounds discovery of previously clean or new paths. A modified
  // dirty file, branch/index change or manual guide edit invalidates immediately.
  if(old && (!old.firstQuery || old.firstQuery===query) && Date.now()-old.checkedAt<GIT_TTL_MS && await metadata(old.markers)===old.stamp)return old;
  return refreshGitSnapshot(root,profile,old);
}

async function refreshGitSnapshot(root:string,profile?:ScopeProfile,old?:GitSnapshot):Promise<GitSnapshot|null>{
  const [rows,layout]=await Promise.all([
    requireGitPaths(root,["status","--branch","--no-ahead-behind","--porcelain=v2","-z","--no-renames","--untracked-files=all","--","."]),
    layouts.get(root)??requireGitPaths(root,layoutArgs).then(r=>rememberLayout(root,r?.join("")??null))
  ]);
  if(!rows || !layout)return null;
  const started=profile?performance.now():0;
  const markers=controlFiles(root,layout);
  const hash=createHash("sha256"), dirty:string[]=[],untracked:string[]=[];
  let oid:string|undefined, branch:string|undefined, observedDirty=false;
  for(const row of rows){
    if(row.startsWith("#")){
      if(row.startsWith("# branch.oid "))oid=row.slice(13);
      else if(row.startsWith("# branch.head "))branch=row.slice(14);
      hash.update(row).update("\0");continue;
    }
    const file=row.startsWith("? ")?row.slice(2):row.replace(/^(?:1 (?:\S+ ){7}|u (?:\S+ ){9})/,"");
    if(!file.startsWith(layout.prefix))continue;
    const rel=file.slice(layout.prefix.length);
    if(rel.startsWith(".gentle-graph/") && rel!==".gentle-graph/guide.json")continue;
    if(/^(?:[1u?] )/.test(row))observedDirty=true;
    if(row.startsWith("? "))untracked.push(rel);
    hash.update(row).update("\0");
    markers.push(path.join(root,rel));
    if(isIndexableFile(rel))dirty.push(rel);
  }
  const stamp=await metadata(markers);
  const key=hash.update(stamp).digest("hex");
  profile?.("snapshot",started,"generic-git");
  if(old?.key===key){
    old.checkedAt=Date.now();
    return old;
  }
  const checkout=checkoutFromStatus(oid,branch,observedDirty ? "dirty" : layout.prefix ? "unknown" : "clean");
  const snapshot:GitSnapshot={root,key,checkout,dirty,untracked,markers,stamp,checkedAt:Date.now(),greps:new SessionCache(),results:new SessionCache()};
  snapshots.set(root,snapshot);
  return snapshot;
}

export async function gitListIndexableFiles(root:string,state?:GitSnapshot|null){
  const snapshot=state===undefined?await gitSnapshot(root):state;
  const inventory=await gitSessionInventory(root,snapshot);
  return inventory?.files.filter(isIndexableFile)??null;
}
export async function gitSessionInventory(root:string,snapshot:GitSnapshot|null):Promise<Inventory|null>{
  if(snapshot?.inventory)return snapshot.inventory;
  const files=await requireGitPaths(root,["ls-files","--deduplicate","-z","--cached","--others","--exclude-standard","--","."]);
  if(!files)return null;
  const inventory={files,untracked:[]};
  if(snapshot)snapshot.inventory=inventory;
  return inventory;
}
export async function gitDirtyFiles(root:string){return (await gitSnapshot(root))?.dirty??null;}

export async function gitGrepFiles(root:string,literal:string|string[],maxFiles=80,state?:GitSnapshot|null,timeout=4000){
  const terms=[...new Set(typeof literal==="string"?[literal]:literal)].sort();
  if(!terms.length)return [];
  const snapshot=state===undefined?await gitSnapshot(root):state;
  const key=JSON.stringify(terms);
  let files=snapshot?.greps.get(key);
  if(!files){
    const rows=await requireGitPaths(root,grepArgs,terms.join("\n")+"\n",timeout);
    if(rows===null)return null;
    files=rows.filter(isIndexableFile);
    if(snapshot){
      if(snapshot.greps.size>=64)snapshot.greps.delete(snapshot.greps.keys().next().value);
      snapshot.greps.set(key,files);
    }
  }
  return files.slice(0,maxFiles);
}
