import type {CheckoutContext, QueryPartialReason} from "./types.ts";
import {gitPartialReason,mergeTrace} from "./checkout-context.ts";
import {refreshAliases,currentAliasStamp} from "./path-aliases.ts";
import {existsSync} from "node:fs";
import path from "node:path";
import {attachCompiler, type CompilerConnection} from "./compiler-client.ts";
import {parentPort,workerData} from "node:worker_threads";
import {gitSnapshot,gitSessionInventory,adoptGitSnapshot,coldTrackedPaths,GitScopeError,type GitSnapshot} from "./git-scope.ts";
import {indexStamp,beginGraphWrites,flushGraphWrites} from "./store.ts";
import {syncGraphIndex,cachedScope,SYNC_TTL_MS} from "./indexer.ts";
import {guideFromScope,previewTrackedGuide} from "./query-guide.ts";
import {runAsync} from "./query-shared.ts";
import {guidePublication,formatInspect,formatImpact} from "./format.ts";
import type {Query,WorkerReply} from "./query-session.ts";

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
type Payload = Omit<WorkerReply,"cacheHit">;
function withCacheState(reply:Payload,cacheHit:boolean):WorkerReply {
  return {...reply,cacheHit,trace:{...reply.trace,cacheHit}};
}
function cacheable(reply:Payload) {
  // The source ceiling is deterministic for this snapshot. Preserve its
  // coverage reason on reuse; never cache a deadline or unavailable scope.
  const reasons=reply.trace?.partialReasons;
  return reply.mode!=="degraded" && (!reply.partial || !!reasons?.length && reasons.every(reason=>reason==="source-size-limit"));
}

async function handle(q:Query,observeCheckout:(checkout:CheckoutContext)=>void,prepared?:Prepared,initialFailure?:QueryPartialReason,priorCheckout?:CheckoutContext){
  const deadline=performance.now()+1450;
  let scopeFailure=initialFailure;
  let state:GitSnapshot|null=null;
  if(!scopeFailure) {
    state=prepared ? prepared[0] : await gitSnapshot(q.root,JSON.stringify([q.kind,q.term])).catch(e=>{
      if(!(e instanceof GitScopeError))throw e;
      scopeFailure=gitPartialReason(e);
      return null;
    });
  }
  let checkout=state?.checkout??priorCheckout;
  if(checkout)observeCheckout(checkout);
  if(prepared && state){state.inventory=prepared[1]??undefined;adoptGitSnapshot(state); }
  const queryKey=JSON.stringify(q);
  let key=queryKey+(state?.results.size?refreshAliases(q.root):currentAliasStamp(q.root));
  const before=indexStamp(q.root);
  let cacheKey=key+before;
  const cached=state?.results.get(cacheKey);
  if(cached!==undefined)return withCacheState(cached,true);
  if(publishing){
    startPublication?.();
    await publishing;
    const committed=state?.results.get(key+indexStamp(q.root));
    if(committed!==undefined)return withCacheState(committed,true);
  }
  let inventory:Prepared[1]=null;
  if(!scopeFailure){
    inventory=prepared ? prepared[1] : await gitSessionInventory(q.root,state);
    if(inventory===null){checkout??={kind:"no-git"};observeCheckout(checkout);}
  }
  let publication:ReturnType<typeof flushGraphWrites>;
  let reply:Payload|undefined;
  const timings=prepared && initial.profileStart!==undefined ? {scope:0,query:0,flush:0} : undefined;
  const started=performance.now();
  beginGraphWrites(q.root);
  try {
  const fallback=scopeFailure ? cachedScope(q.root) : undefined;
  const scope=fallback && !q.scope ? fallback : syncGraphIndex(q.root,{scope:q.scope,guidePreview:q.kind==="guide"&&!q.includeSnippets,
    inventory:fallback ? {files:fallback.knownFiles,untracked:[]} : inventory,dirty:state?.dirty,refresh:true,checkout});
  if(scopeFailure)scope.trace={...scope.trace,checkout:checkout??scope.trace.checkout,partialReasons:[scopeFailure]};
  key=queryKey+currentAliasStamp(q.root);
  cacheKey=key+before;
  if(timings)timings.scope=performance.now()-started;
  function envelope(text:string,result?:Payload["result"],observed=scope.trace):Payload {
    const trace=scope.degraded && !observed.partialReasons?.length ? mergeTrace(observed,undefined,"scope-unavailable") : observed;
    return {text,result,trace,mode:scope.degraded || scopeFailure ? "degraded" : scope.mode,
      indexed:Object.keys(scope.index.files).length,partial:!!trace.partialReasons?.length};
  }
  if(q.kind==="guide"){
    const result=guideFromScope(q.term,q,q.root,scope,profileCache,previews);
    const {text,...publication}=guidePublication(result);
    reply={...envelope(text,result,mergeTrace(scope.trace,result.trace)),publication};
    previews=undefined;
  } else if(q.kind==="inspect"){
    // The callback preserves coverage even when no matches survive analysis.
    let trace=scope.trace;
    const {inspectSteps}=await import("./query-inspect.ts");
    const result=await runAsync(q.root,inspectSteps(q.term,q,q.root,scope,deadline,observed=>{trace=mergeTrace(trace,observed);}),state,deadline);
    reply=envelope(formatInspect(result),result,trace);
  } else {
    const prefetch = scope.mode === "jit" && existsSync(path.join(q.root,"tsconfig.json"));
    const {impactSteps}=await import("./query-impact.ts");
    const result=await runAsync(q.root,impactSteps(q.term,{scope:q.scope},q.root,scope,deadline,partial=>{
      const trace=mergeTrace(scope.trace,partial.trace);
      parentPort.postMessage({checkpoint:withCacheState({...envelope(formatImpact(partial),partial,trace),partial:true},false)});
    }),state,deadline,prefetch);
    let trace=mergeTrace(scope.trace,result.trace);
    if(result.partial && !trace.partialReasons?.length)trace=mergeTrace(trace,undefined,"scope-unavailable");
    reply=envelope(formatImpact(result),result,trace);
  }
  } finally {
    if(timings)timings.query=performance.now()-started-timings.scope;
    try{publication=flushGraphWrites(q.root,prepared && state && reply?.mode==="jit" ? SYNC_TTL_MS : 0,stamp=>{
      if(state && reply && cacheable(reply))state.results.set(key+stamp,reply);
    });}catch(e){if(!["EROFS","EACCES","EPERM"].includes(e.code))throw e;}
  }
  if(timings){
    timings.flush=performance.now()-started-timings.scope-timings.query;
    console.error(JSON.stringify({graphProfile:"worker",kind:q.kind,...timings}));
  }
  if(state && cacheable(reply)){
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
  return withCacheState(reply,false);
}
parentPort.on("message",async({queryId,query,prepared,inventoryReady,scopeFailure,close}:{queryId:number;close?:boolean;query:Query;prepared?:Prepared;inventoryReady?:number;scopeFailure?:QueryPartialReason})=>{
  if(close){startPublication?.();await publishing;parentPort.postMessage({drained:true});return;}
  let checkout:CheckoutContext|undefined;
  const observeCheckout=(value:CheckoutContext)=>{
    checkout=value;
    if(query.kind==="impact")parentPort.postMessage({checkout:value});
  };
  try {
    parentPort.postMessage({started:queryId});
    const received = profile ? performance.now() : 0;
    let result:Awaited<ReturnType<typeof handle>>;
    try{result=await handle(query,observeCheckout,prepared,scopeFailure);}
    catch(error){
      if(!(error instanceof GitScopeError) || scopeFailure)throw error;
      result=await handle(query,observeCheckout,undefined,gitPartialReason(error),checkout);
    }
    if(profile && prepared && inventoryReady !== undefined) {
      const start = initial.profileStart!;
      console.error(JSON.stringify({graphProfile:"inspectCold",start,inventoryReady,workerReady,received,end:performance.now()}));
    }
    parentPort.postMessage({result});
  }
  catch(e){if(query.kind==="impact" && e instanceof GitScopeError) parentPort.postMessage({scopeFailure:gitPartialReason(e)});
    else parentPort.postMessage({error:String(e)});}
});
parentPort.postMessage({ready:true});
