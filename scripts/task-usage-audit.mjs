#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";

const fields=["input","output","cacheRead","cacheWrite","totalTokens","providerCostUSD"];
const quantity=value=>typeof value==="number" && Number.isFinite(value) && value>=0;
const numberTime=value=>quantity(value)?value:typeof value==="string"?Date.parse(value):NaN;
function usageOf(message) {
  return Object.fromEntries(fields.map(key=>{
    const value=key==="providerCostUSD"?message.usage?.cost?.total:message.usage?.[key];
    return [key,quantity(value)?value:null];
  }));
}
function measurements(records, complete) {
  return Object.fromEntries(fields.map(key=>{
    const values=records.map(record=>record[key]).filter(quantity);
    const measured=values.length?values.reduce((acc,value)=>acc+value,0):null;
    return [key,{observed:measured,total:complete && values.length===records.length?measured:null,
      measuredMessages:values.length}];
  }));
}
function union(spans) {
  if(!spans.length)return null;
  const ordered=spans.toSorted((a,b)=>a[0]-b[0]);
  let [[start,end],...rest]=ordered,total=0;
  for(const [nextStart,nextEnd] of rest){
    if(nextStart>end){total+=end-start;start=nextStart;end=nextEnd;}
    else end=Math.max(end,nextEnd);
  }
  return total+end-start;
}
function sample(values) {
  const present=values.filter(quantity).sort((a,b)=>a-b);
  return {samples:present.length,p50:present[Math.ceil(present.length*.5)-1]??null,
    p95:present[Math.ceil(present.length*.95)-1]??null};
}

export function auditTaskUsage({sessions,tasks,rootId,fromMs,toMs,malformed=0}) {
  if(!rootId || !sessions.some(s=>s.id===rootId))throw new Error("Selected parent session missing");
  if(!quantity(fromMs) || !quantity(toMs) || toMs<=fromMs)throw new Error("Provide a valid bounded observation window");
  const index=new Map(sessions.map(s=>[s.file,s.id]));
  const ids=new Set([rootId]);
  const linked=new Map();
  const childrenByParent=new Map(), missingTasks=new Set();
  const within=time=>quantity(time) && time>=fromMs && time<=toMs;
  for(const task of tasks){
    if(!task.id || !task.parentSessionId || !within(task.createdAt))continue;
    const group=childrenByParent.get(task.parentSessionId)??[];
    group.push(task);childrenByParent.set(task.parentSessionId,group);
  }
  for(const parent of ids)for(const task of childrenByParent.get(parent)??[]){
    if(linked.has(task.id))continue;
    linked.set(task.id,task);
    const child=task.sessionPath && index.get(path.resolve(task.sessionPath));
    if(child)ids.add(child);
    else missingTasks.add(task.id);
  }
  const usage=new Map(), calls=new Map();
  let ambiguous=0, untimed=0;
  for(const session of sessions) {
    if(!ids.has(session.id))continue;
    for(const record of session.records){
      const message=record?.message;
      if(!message)continue;
      const at=numberTime(record.timestamp??message.timestamp);
      if(!quantity(at)){if(message.role==="assistant"||message.details?.gentleGraph)untimed++;continue;}
      if(!within(at))continue;
      if(message.role==="assistant"){
        if(typeof record.id!=="string" || !record.id){ambiguous++;continue;}
        const state=usageOf(message);
        // Inherited transcript entries may be copied to children/exports.
        // Log identifiers and timestamps survive those copies; never add
        // the host's final-assistant summary to the transcript's token sum.
        const key=JSON.stringify([record.id,at,message.provider,message.model]);
        if(!usage.has(key))usage.set(key,state);
        else if(JSON.stringify(usage.get(key))!==JSON.stringify(state)){
          usage.set(key,Object.fromEntries(fields.map(k=>[k,null])));ambiguous++;
        }
      }
      const event=message.details?.gentleGraph;
      if(event?.callId && typeof event.tool==="string" && event.tool.startsWith("graph_")){
        if(event.sessionId && !ids.has(event.sessionId))continue;
        calls.set(JSON.stringify([event.sessionId??session.id,event.callId]),event);
      }
    }
  }
  const spans=[], lifetime=[];
  let childTimeouts=0, openIntervals=0;
  for(const task of linked.values()){
    if(task.status==="stalled" || task.status==="timeout" || task.status==="timed_out")childTimeouts++;
    if(quantity(task.endedAt) && task.endedAt>=task.createdAt){
      lifetime.push([task.createdAt,Math.min(task.endedAt,toMs)]);
      if(quantity(task.startedAt) && task.startedAt>=task.createdAt && task.startedAt<=Math.min(task.endedAt,toMs))
        spans.push([task.startedAt,Math.min(task.endedAt,toMs)]);
      if(task.endedAt>toMs)openIntervals++;
    }else openIntervals++;
  }
  const observed=[...usage.values()];
  const events=[...calls.values()];
  const complete=missingTasks.size===0 && !ambiguous && !untimed && !malformed && !openIntervals;
  return {
    linkedTasks:linked.size, linkedSessions:ids.size, missingChildTranscripts:missingTasks.size,
    childTimeouts, openIntervals, malformedRecords:malformed, unprovenAssistantRecords:ambiguous+untimed,
    assistantMessages:observed.length, completeObservedRecords:Boolean(complete),
    usage:measurements(observed,complete),
    timing:{parentObservationWindowMs:toMs-fromMs, measuredChildLifetimeUnionMs:union(lifetime),
      measuredChildExecutionUnionMs:union(spans), graphCalls:events.length,
      engineMs:sample(events.map(e=>e.engineMs)), bootMs:sample(events.map(e=>e.bootMs)),
      workMs:sample(events.map(e=>e.workMs)), nestedViaCodemode:events.filter(e=>e.viaCodemode===true).length}
  };
}
function main(){
  const {values,positionals}=parseArgs({allowPositionals:true, options:{
    "root-session":{type:"string"},"from-ms":{type:"string"},"to-ms":{type:"string"}
  }});
  if(positionals.length!==1)throw new Error("Specify a captured sessions directory (with sibling tasks directory)");
  const dir=path.resolve(positionals[0]);
  const names=(directory,suffix)=>fs.existsSync(directory)?fs.readdirSync(directory,{withFileTypes:true})
    .filter(f=>f.isFile() && f.name.endsWith(suffix)).map(f=>path.join(directory,f.name)):[];
  let malformed=0;
  function parse(line){try{return JSON.parse(line);}catch{malformed++;}}
  const sessions=names(dir,".jsonl").flatMap(file=>{
    const records=fs.readFileSync(file,"utf8").split(/\r?\n/).filter(Boolean).map(parse).filter(Boolean);
    const header=records.find(r=>r.type==="session");
    return header?.id?[{file,id:header.id,records}]:[];
  });
  const tasks=names(path.resolve(dir,"../tasks"),".json").map(file=>parse(fs.readFileSync(file,"utf8"))?.task).filter(Boolean);
  console.log(JSON.stringify(auditTaskUsage({sessions,tasks,rootId:values["root-session"],
    fromMs:Number(values["from-ms"]??NaN),toMs:Number(values["to-ms"]??NaN),malformed}),null,2));
}
if(process.argv[1] && fileURLToPath(import.meta.url)===path.resolve(process.argv[1]))main();
