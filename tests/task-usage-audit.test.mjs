import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {auditTaskUsage} from "../scripts/task-usage-audit.mjs";

const loc=name=>path.resolve("fixture",name+".jsonl");
const msg=(id,timestamp,usage)=>({id,timestamp,message:{role:"assistant",provider:"fixture",model:"offline",usage,content:"private sample"}});
const result=(callId,timestamp)=>({timestamp,message:{role:"toolResult",details:{gentleGraph:{
  tool:"graph_guide",callId,viaCodemode:true,engineMs:33,bootMs:13,workMs:12,worktreeRoot:"/private/example"}}}});
const root={id:"parent",file:loc("parent"),records:[msg("outside",999,{input:111}),
  msg("a",1050,{input:8,output:3,cacheRead:5,cacheWrite:0,totalTokens:16,cost:{total:.01}})]};
const child={id:"first",file:loc("first"),records:[...root.records.slice(-1),
  msg("b",1150,{input:7,output:4,cacheRead:0,cacheWrite:0,totalTokens:11,cost:{total:0}}),
  result("nested",1200),result("nested",1200)]};
const sibling={id:"second",file:loc("second"),records:[msg("c",1170,{
  input:1,output:2,cacheRead:0,cacheWrite:1,totalTokens:4
})]};
const tasks=[
  {id:"1",parentSessionId:"parent",sessionPath:child.file,createdAt:1100,startedAt:1150,endedAt:1400,status:"completed",tokens:999},
  {id:"2",parentSessionId:"first",sessionPath:sibling.file,createdAt:1160,startedAt:1250,endedAt:1450,status:"completed"},
  {id:"3",parentSessionId:"parent",createdAt:1480,startedAt:null,endedAt:1500,status:"stalled"}
];

test("reconciles transcript usage once and never treats missing child as free",()=>{
  const value=auditTaskUsage({sessions:[root,child,sibling],tasks,rootId:"parent",fromMs:1000,toMs:1500});
  assert.equal(value.assistantMessages,3);
  assert.equal(value.linkedTasks,3);
  assert.equal(value.missingChildTranscripts,1);
  assert.equal(value.childTimeouts,1);
  assert.equal(value.timing.parentObservationWindowMs,500);
  assert.equal(value.timing.measuredChildExecutionUnionMs,300);
  assert.equal(value.timing.measuredChildLifetimeUnionMs,370);
  assert.equal(value.timing.graphCalls,1);
  assert.equal(value.timing.nestedViaCodemode,1);
  assert.equal(value.timing.engineMs.p50,33);
  assert.deepEqual(value.usage.input,{observed:16,total:null,measuredMessages:3});
  assert.deepEqual(value.usage.providerCostUSD,{observed:.01,total:null,measuredMessages:2});
  assert.doesNotMatch(JSON.stringify(value),/private|fixture|parent"|first"/);
});
test("keeps partial usage fields unavailable even when all sessions are captured",()=>{
  const value=auditTaskUsage({sessions:[root,child,sibling],tasks:tasks.slice(0,2),rootId:"parent",fromMs:1000,toMs:1500});
  assert.equal(value.completeObservedRecords,true);
  assert.equal(value.usage.totalTokens.total,31);
  assert.equal(value.usage.cacheRead.total,5);
  assert.equal(value.usage.providerCostUSD.total,null);
});
