import type {GuideSource} from "./types.ts";
import { protocolLiteral } from "./protocol-name.ts";
import path from "node:path";
import {existsSync} from "node:fs";
import { MessageChannel, Worker } from "node:worker_threads";

import {prepareColdScope,forgetGitRoot,clearGitSession,GitScopeError} from "./git-scope.ts";

export interface Query {
  kind: "guide" | "inspect" | "impact";
  root: string;
  term: string;
  limit?: number;
  depth?: number;
  scope?:string;
  includeSnippets?: boolean;
}

interface WorkerReply {
  publication?:{sources:GuideSource[];headerLines:number};
  cacheHit:boolean | null;
  text:string;
  mode:string;
  indexed:number|null;
  partial:boolean;
}

export interface QueryReply extends WorkerReply {
  scope?:string;
  queueMs?: number;
  engineMs: number;
  bootMs: number;
  workMs: number;
}

interface Lane {
  worker?: Worker;
  compiler?: Worker;
  tail: Promise<unknown>;
  stopping?: Promise<number>;
  closed?: boolean;
  idle?:NodeJS.Timeout;
  pending: Map<string, SharedQuery>;
}

const WORKER_BOOT_TIMEOUT_MS = 10_000;
const IMPACT_BUDGET_MS = 1500;
let nextQueryId = 0;
const lanes = new Map<string, Lane>();

interface SharedQuery {
  result: Promise<QueryReply>;
  controller: AbortController;
  consumers: number;
}
function subscribe(entry:SharedQuery, signal?:AbortSignal){
  entry.consumers++;
  if(!signal)return entry.result;
  return new Promise<QueryReply>((resolve,reject)=>{
    function done(){signal.removeEventListener("abort",abort);}
    function abort(){
      done();
      if(--entry.consumers===0)entry.controller.abort();
      reject(signal.reason);
    }
    signal.addEventListener("abort",abort,{once:true});
    entry.result.then(value=>{done();resolve(value);},error=>{done();reject(error);});
  });
}

async function dispatch(lane: Lane, query: Query, requestedAt: number, signal:AbortSignal): Promise<QueryReply> {
  await lane.stopping;
  signal.throwIfAborted();
  const queueMs=performance.now()-requestedAt;
  if (lane.closed) throw new Error("Graph session has ended");
  const cold = !lane.worker;
  const started=process.env.GENTLE_GRAPH_PROFILE==="1"?performance.now():undefined;
  const profile=started===undefined?undefined:(phase:string,at:number,detail?:string)=>{
    console.error(JSON.stringify({graphProfile:"scopePhase",kind:query.kind,phase,ms:performance.now()-at,detail}));
  };
  function startWorker() {
    const data = {...query, profileStart:started};
    if (process.platform !== "win32" || query.kind !== "inspect" || protocolLiteral(query.term) === query.term ||
        process.env.GENTLE_GRAPH_DISABLE_TOOLCHAINS === "1" || !existsSync(path.join(query.root,"tsconfig.json"))) {
      return new Worker(new URL("./query-worker.ts", import.meta.url), {workerData:data});
    }
    const {port1,port2} = new MessageChannel();
    const signal = new Int32Array(new SharedArrayBuffer(8));
    const compiler = new Worker(new URL("./compiler-worker.ts", import.meta.url), {
      workerData:{root:query.root,port:port1,signal,profile:started!==undefined},transferList:[port1]
    });
    const unavailable = () => {
      Atomics.store(signal,1,1);
      Atomics.add(signal,0,1);
      Atomics.notify(signal,0);
    };
    lane.compiler=compiler;
    compiler.on("error",unavailable);
    compiler.once("exit",unavailable);
    compiler.unref();
    try {
      const worker = new Worker(new URL("./query-worker.ts",import.meta.url),{
        workerData:{...data,compiler:{port:port2,signal}},transferList:[port2]
      });
      worker.once("exit",()=>{void compiler.terminate();});
      return worker;
    } catch(error) {
      void compiler.terminate();
      throw error;
    }
  }
  const bootStarted = performance.now();
  const worker = lane.worker ??= startWorker();
  if(cold)profile?.("worker-create",bootStarted);
  return new Promise((resolve, reject) => {
    let bootMs = 0;
    let workStarted: number;
    const queryId = ++nextQueryId;
    let checkpoint = "Partial impact (time budget reached before first checkpoint)";
    let workTimer: ReturnType<typeof setTimeout>;
    const bootTimer = cold ? setTimeout(() => {
      retire();
      reject(new Error("Graph worker did not become ready within 10 seconds"));
    }, WORKER_BOOT_TIMEOUT_MS).unref() : undefined;

    function retire() {
      finish();
      lane.worker = undefined;
      lane.stopping = worker.terminate();
    }

    function partialReply(): WorkerReply {
      return {cacheHit:null,text:checkpoint,mode:"unknown",indexed:null,partial:true};
    }

    function complete(reply: WorkerReply) {
      const end = performance.now();
      resolve({...reply, ...(query.scope?{scope:query.scope}:{}), engineMs:end - requestedAt, queueMs, bootMs, workMs:end - workStarted});
    }

    function finish() {
      signal.removeEventListener("abort",abort);
      clearTimeout(bootTimer);
      clearTimeout(workTimer);
      worker.off("message", message);
      worker.off("exit", exit);
      worker.off("error", error);
      worker.unref();
    }

    function error(err: Error) {
      finish();
      if (lane.worker === worker) lane.worker = undefined;
      reject(err);
    }

    function exit(code: number) { error(new Error("Graph worker exited (" + code + ")")); }

    function message(reply: {ready?: boolean; started?: number; result?: WorkerReply; error?: string; checkpoint?: string; timedOut?: boolean}) {
      if (reply.ready) {
        if (cold) bootMs = performance.now() - bootStarted;
        clearTimeout(bootTimer);
        return;
      }
      if (reply.started !== undefined) {
        if (reply.started !== queryId || workStarted !== undefined) return;
        workStarted = performance.now();
        if (query.kind === "impact") {
          workTimer = setTimeout(() => {
            retire();
            complete(partialReply());
          }, IMPACT_BUDGET_MS).unref();
        }
        return;
      }
      if (reply.checkpoint) { checkpoint = reply.checkpoint; return; }
      if(started!==undefined)console.error(JSON.stringify({graphProfile:"reply",kind:query.kind,cold,ms:performance.now()-started}));
      finish();
      if (reply.timedOut) complete(partialReply());
      else if (reply.error) reject(new Error(reply.error));
      else complete(reply.result);
    }

    function abort(){retire();reject(signal.reason);}
    signal.addEventListener("abort",abort,{once:true});
    worker.ref();
    worker.on("message", message);
    worker.once("exit", exit);
    worker.once("error", error);
    async function send() {
      // Run the first Git commands while Node loads the language adapters in the worker.
      const prepared = cold ? await prepareColdScope(query.root, !query.scope && query.kind !== "guide" ? query.term : undefined, query.kind === "impact",profile) : undefined;
      if(started!==undefined)console.error(JSON.stringify({graphProfile:"scope",kind:query.kind,cold,ms:performance.now()-started}));
      if (lane.worker === worker) worker.postMessage({queryId,query, prepared, inventoryReady:started === undefined ? undefined : performance.now()});
    }
    send().catch(err => {
      if (lane.worker === worker) {
        if(err instanceof GitScopeError){worker.postMessage({queryId,query,degraded:true});return;}
        retire();
        reject(err);
      }
    });
  });
}

export function sessionQueryDetails(input: Query, signal?:AbortSignal): Promise<QueryReply> {
  if(signal?.aborted)return Promise.reject(signal.reason);
  const query = {...input, root: path.resolve(input.root)};
  let lane = lanes.get(query.root);
  if (!lane) {
    lane = {tail: Promise.resolve(), pending: new Map()};
    lanes.set(query.root, lane);
  }
  clearTimeout(lane.idle);
  lanes.delete(query.root);lanes.set(query.root,lane);
  const key = JSON.stringify(query);
  const active = lane.pending.get(key);
  if (active && !active.controller.signal.aborted) return subscribe(active,signal);
  const requestedAt = performance.now();
  const controller=new AbortController();
  const result = lane.tail.catch(() => {}).then(() => dispatch(lane, query, requestedAt,controller.signal));
  const entry={result,controller,consumers:0};
  lane.pending.set(key, entry);
  lane.tail = result;
  const cleanup = () => {
    if(lane.pending.get(key)===entry)lane.pending.delete(key);
    if(lane.pending.size || lane.closed)return;
    const release=(root:string,entry:Lane)=>{
      if(lanes.get(root)!==entry || entry.pending.size)return;
      lanes.delete(root);forgetGitRoot(root);void closeLane(entry);
    };
    lane.idle=setTimeout(()=>release(query.root,lane),60000).unref();
    for(const [root,entry] of lanes){
      if(lanes.size<=3)break;
      release(root,entry);
    }
  };
  result.then(cleanup, cleanup);
  return subscribe(entry,signal);
}

export async function closeQuerySessions() {
  const active = [...lanes.values()];
  lanes.clear();
  clearGitSession();
  await Promise.all(active.map(closeLane));
}
async function closeLane(lane:Lane){
    clearTimeout(lane.idle);
    lane.closed = true;
    await lane.tail.catch(() => {});
    await lane.stopping;
    const worker=lane.worker;
    if(worker && worker.threadId!==-1){
      worker.ref();
      await new Promise<void>(resolve=>{
        const done=()=>{worker.off("message",message);worker.off("exit",done);resolve();};
        const message=(reply:{drained?:boolean})=>{if(reply.drained)done();};
        worker.on("message",message);
        worker.once("exit",done);
        worker.postMessage({close:true});
      });
    }
    await Promise.all([worker?.terminate(),lane.compiler?.terminate()]);
}

const textResults=new WeakMap<Promise<QueryReply>,Promise<string>>();
export function sessionQuery(input:Query){
  const reply=sessionQueryDetails(input);
  let text=textResults.get(reply);
  if(!text){
    text=reply.then(result=>result.text);
    textResults.set(reply,text);
  }
  return text;
}
