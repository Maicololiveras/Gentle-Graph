// Exercise the public command, discovery seam, RPC router and usage owner of the candidate checkout.
import assert from "node:assert/strict";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {test} from "node:test";
const host=file=>import(pathToFileURL(path.resolve(file)).href);
const {default:desktop}=await host("extensions/gentle-desktop-rpc.ts");
const {DESKTOP_RPC_SCHEMA}=await host("lib/desktop-rpc.ts");
const {DESKTOP_USAGE_SERVICE_CHANNEL,DESKTOP_USAGE_SERVICE_SCHEMA}=await host("lib/desktop-rpc-usage.ts");
const {parseCodexUsage}=await host("lib/shell-usage.ts");
const {INTERACTIVE_HOST_ENV}=await host("lib/rpc-host.ts");
process.env[INTERACTIVE_HOST_ENV]="1";
const method="get_subscription_usage_summary";
const counts=()=>({ok:0,pending:0,stale:0,failed:0,unavailable:0});

function client(entries,online=true){
  const calls=[],frames=[],commands=new Map(),hooks=new Map();
  const owner={
    schema:DESKTOP_USAGE_SERVICE_SCHEMA,
    read(provider){calls.push(provider);return {providers:entries.filter(e=>!provider||e.provider===provider)};},
    refresh(){throw Error("unexpected refresh");},observe(){return ()=>{};},dispose(){}
  };
  desktop({on:(n,f)=>hooks.set(n,f),registerCommand:(n,c)=>commands.set(n,c),
    events:{emit(channel,request){if(online && channel===DESKTOP_USAGE_SERVICE_CHANNEL)request.respond(owner);}}});
  const ctx={mode:"rpc",ui:{setWidget(_key,lines){frames.push(...lines.map(line=>JSON.parse(line)));}}};
  hooks.get("session_start")({},ctx);
  let id=0;
  return {calls,async request(name,params={}){
    frames.length=0;
    await commands.get("gentle:desktop").handler(JSON.stringify({schema:DESKTOP_RPC_SCHEMA,requestId:"bench-"+(++id),method:name,params}),ctx);
    assert.equal(frames.length,1,"request must emit exactly one response");
    return frames[0];
  }};
}
test("public capabilities advertise the summary and retain detailed reads",async()=>{
  const {data}=await client([]).request("capabilities");
  for(const name of [method,"get_subscription_usage","refresh_subscription_usage"])assert(data.methods.includes(name),name);
});
test("summary matches the canonical projected statuses with one owner read",async()=>{
  const snapshot=stamp=>parseCodexUsage({plan_type:"private-plan",rate_limit:{primary_window:{used_percent:40,limit_window_seconds:3600}}},stamp);
  const cases=[
    {provider:"openai-codex",snapshot:snapshot(Date.now())},{provider:"openai-codex",snapshot:snapshot(1)},
    {provider:"nan"},{provider:"anthropic",failed:true},{provider:"other",supported:false}
  ];
  for(const fields of cases){
    const c=client([{supported:true,refreshable:true,failed:false,...fields}]);
    const detail=await c.request("get_subscription_usage",{provider:fields.provider});
    assert.equal(detail.ok,true);
    const expected=counts();expected[detail.data.providers[0].status]++;
    const answer=await c.request(method,{provider:fields.provider});
    assert.equal(answer.ok,true);assert.deepEqual(answer.data,{counts:expected});
    assert.deepEqual(c.calls,[fields.provider,fields.provider]);
  }
});
test("aggregates multiple providers and handles empty results",async()=>{
  const entries=["a","b","c"].map((provider,i)=>({provider,supported:true,refreshable:false,failed:i===2}));
  for(const rows of [entries,[]]){
    const c=client(rows),answer=await c.request(method);
    assert.deepEqual(answer.data,{counts:{...counts(),pending:rows.length?2:0,failed:rows.length?1:0}});
    assert.deepEqual(c.calls,[undefined]);
  }
});
test("reuses invalid-request and unavailable-owner errors",async()=>{
  for(const params of [{provider:7},{provider:""},{extra:true}]){
    const c=client([]);
    const detail=await c.request("get_subscription_usage",params);
    const summary=await c.request(method,params);
    assert.equal(summary.ok,false);assert.deepEqual(summary.error,detail.error);assert.deepEqual(c.calls,[]);
  }
  const missing=client([],false);
  assert.deepEqual((await missing.request(method)).error,(await missing.request("get_subscription_usage")).error);
});

test("summary executes the shared status policy on the real RPC path",async()=>{
  const {Session}=await import("node:inspector/promises");
  const profiler=new Session();
  profiler.connect();
  try{
    await profiler.post("Profiler.enable");
    await profiler.post("Profiler.startPreciseCoverage",{callCount:true,detailed:false});
    const c=client([{provider:"nan",supported:true,refreshable:true,failed:false}]);
    assert.equal((await c.request(method)).ok,true);
    const {result}=await profiler.post("Profiler.takePreciseCoverage");
    assert(result.some(script=>script.functions.some(fn=>fn.functionName==="desktopUsageStatus" && fn.ranges[0].count>0)),
      "reuse the owner's existing status policy");
  }finally{profiler.disconnect();}
});
