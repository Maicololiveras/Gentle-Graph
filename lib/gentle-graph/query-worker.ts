import type {GuideSource} from "./types.ts";
import {refreshAliases,currentAliasStamp} from "./path-aliases.ts";
import {existsSync} from "node:fs";
import path from "node:path";
import {attachCompiler, type CompilerConnection} from "./compiler-client.ts";
import {parentPort,workerData} from "node:worker_threads";
import {gitSnapshot,gitSessionInventory,adoptGitSnapshot,coldTrackedPaths,GitScopeError,type GitSnapshot} from "./git-scope.ts";
import {indexStamp,beginGraphWrites,flushGraphWrites} from "./store.ts";
import {syncGraphIndex,cachedScope,SYNC_TTL_MS} from "./indexer.ts";
import {guideFromScope,previewTrackedGuide} from "./query-guide.ts";
import {inspectSteps} from "./query-inspect.ts";
import {impactSteps} from "./query-impact.ts";
import {runAsync} from "./query-shared.ts";
import {guidePublication,formatInspect,formatImpact} from "./format.ts";
import type {Query} from "./query-session.ts";

// Git discovers the first worktree scope concurrently on the parent thread.
const initial = workerData as Query & {profileStart?:number;compiler?:CompilerConnection};
const profile = initial.kind === "inspect" && initial.profileStart !== undefined;
const workerReady = profile ? performance.now() : 0;

if (initial.compiler) attachCompiler(initial.compiler);

const profileCache={};
let previews:ReturnType<typeof previewTrackedGuide>;
if(!initial.scope && initial.kind==="guide" && process.platform==="win32"){
  const tracked=coldTrackedPaths(initial.root);
  if(tracked)previews=previewTrackedGuide(initial.root,initial.term,tracked);
}
type Prepared = [GitSnapshot | null, Awaited<ReturnType<typeof gitSessionInventory>>];
let publishing:Promise<void>|undefined;
let startPublication:(()=>void)|undefined;
async function handle(q:Query,prepared?:Prepared,degraded=false){
  const deadline=performance.now()+1450;
  let state=degraded?null:prepared ? prepared[0] : await gitSnapshot(q.root,JSON.stringify([q.kind,q.term])).catch(e=>{if(!(e instanceof GitScopeError))throw e;degraded=true;return null;});
  if(prepared && state){state.inventory=prepared[1]??undefined;adoptGitSnapshot(state); }
  const queryKey=JSON.stringify(q);
  let key=queryKey+(state?.results.size?refreshAliases(q.root):currentAliasStamp(q.root));
  const before=indexStamp(q.root);
  let cacheKey=key+before;
  const cached=state?.results.get(cacheKey);
  if(cached!==undefined)return {...cached,cacheHit:true};
  if(publishing){
    startPublication?.();
    await publishing;
    const committed=state?.results.get(key+indexStamp(q.root));
    if(committed!==undefined)return {...committed,cacheHit:true};
  }
  const inventory=degraded?null:prepared ? prepared[1] : await gitSessionInventory(q.root,state);
  let publication:ReturnType<typeof flushGraphWrites>;
  let guideRows:{sources:GuideSource[];headerLines:number}|undefined;
  let text:string,partial=false,mode:string,indexed:number;
  const timings=prepared && initial.profileStart!==undefined ? {scope:0,query:0,flush:0} : undefined;
  const started=performance.now();
  beginGraphWrites(q.root);
  try {
  const scope=degraded && !q.scope?cachedScope(q.root):syncGraphIndex(q.root,{scope:q.scope,guidePreview:q.kind==="guide"&&!q.includeSnippets,inventory:degraded?{files:cachedScope(q.root).knownFiles,untracked:[]}:inventory,dirty:state?.dirty,refresh:true});
  key=queryKey+currentAliasStamp(q.root);
  cacheKey=key+before;
  if(timings)timings.scope=performance.now()-started;
  mode=scope.degraded?"degraded":scope.mode;
  if(q.kind==="guide"){
    const guide=guidePublication(guideFromScope(q.term,q,q.root,scope,profileCache,previews));
    text=guide.text;
    guideRows={sources:guide.sources,headerLines:guide.headerLines};
    previews=undefined;
  } else if(q.kind==="inspect"){
    text=formatInspect(await runAsync(q.root,inspectSteps(q.term,q,q.root,scope,deadline),state,deadline));
    partial=scope.degraded || degraded || performance.now()>=deadline;
  } else {
    const prefetch = scope.mode === "jit" && existsSync(path.join(q.root,"tsconfig.json"));
    const result=await runAsync(q.root,impactSteps(q.term,{scope:q.scope},q.root,scope,deadline,partial=>
      parentPort.postMessage({checkpoint:formatImpact(partial)})),state,deadline,prefetch);
    text=formatImpact(result);
    partial=!!result.partial;
  }
  indexed=Object.keys(scope.index.files).length;
  } finally {
    if(timings)timings.query=performance.now()-started-timings.scope;
    try{publication=flushGraphWrites(q.root,prepared && state && mode==="jit" ? SYNC_TTL_MS : 0,stamp=>{
      if(state && !partial && !degraded)state.results.set(key+stamp,{text,partial,mode,indexed});
    });}catch(e){if(!["EROFS","EACCES","EPERM"].includes(e.code))throw e;}
  }
  if(timings){
    timings.flush=performance.now()-started-timings.scope-timings.query;
    console.error(JSON.stringify({graphProfile:"worker",kind:q.kind,...timings}));
  }
  const reply={text,partial,mode,indexed,...(guideRows && {publication:guideRows})};
  if(state && !partial && !degraded){
    if(state.results.size>=64)state.results.delete(state.results.keys().next().value);
    // During first publication, use the observed pre-write stamp. The publish
    // callback adds the committed stamp. An NTFS stat racing mkdir/link can
    // otherwise put the background write back on the response path.
    state.results.set(publication ? cacheKey : key+indexStamp(q.root),reply);
  }
  if(publication){
    startPublication=publication.start;
    publishing=publication.done.catch(error=>{
      // An unavailable disk cache does not invalidate the computed answer.
      if(initial.profileStart!==undefined)console.error("Graph cache publication failed",error.code);
    }).finally(()=>{publishing=undefined;startPublication=undefined;});
  }
  return {...reply,cacheHit:false};
}
parentPort.on("message",async({queryId,query,prepared,inventoryReady,degraded,close}:{queryId:number;close?:boolean;query:Query;prepared?:Prepared;inventoryReady?:number;degraded?:boolean})=>{
  if(close){startPublication?.();await publishing;parentPort.postMessage({drained:true});return;}
  try {
    parentPort.postMessage({started:queryId});
    const received = profile ? performance.now() : 0;
    let result:Awaited<ReturnType<typeof handle>>;
    try{result=await handle(query,prepared,degraded);}
    catch(error){
      if(!(error instanceof GitScopeError) || degraded)throw error;
      result=await handle(query,undefined,true);
    }
    if(profile && prepared && inventoryReady !== undefined) {
      const start = initial.profileStart!;
      console.error(JSON.stringify({graphProfile:"inspectCold",start,inventoryReady,workerReady,received,end:performance.now()}));
    }
    parentPort.postMessage({result});
  }
  catch(e){if(query.kind==="impact" && e instanceof GitScopeError && e.timedOut) parentPort.postMessage({timedOut:true});
    else parentPort.postMessage({error:String(e)});}
});
parentPort.postMessage({ready:true});
