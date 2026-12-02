import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import {pathToFileURL} from "node:url";
import {isCodeGraph,isNativeCodeGraph,waitForLoadout} from "../abc-loadout.mjs";

export function checkChildCodegraph({active,callable},arm){
  if(arm==="B")assert.ok(callable.some(isNativeCodeGraph),"B must expose native callable codegraph");
  assert.ok(![...active,...callable].some(n=>isCodeGraph(n) && (arm!=="B" || !isNativeCodeGraph(n))),
    "Unexpected CodeGraph tool in delegated arm "+arm);
}

// Exercise the actual Pi session and installed tools using a local assistant
// fixture. No prompt, provider stream or remote model request is needed.
export async function installControlProbe(dist){
  const {AgentSession}=await import(pathToFileURL(path.join(dist,"core/agent-session.js")));
  const bound=AgentSession.prototype.bindExtensions;
  const outcome=Promise.withResolvers();
  globalThis[Symbol.for("gentleGraph.benchControl")]=outcome.promise;
  outcome.promise.catch(()=>{});
  AgentSession.prototype.bindExtensions=async function(bindings){
    await bound.call(this,bindings);
    if(process.env.GENTLE_PI_AGENTS_CHILD==="1"){
      const arm=process.env.GENTLE_ABC_ARM,role=process.env.GENTLE_ABC_CONTROL_ROLE;
      const tools=await waitForLoadout(()=>({active:this.getCallableToolNames()}),arm);
      const loadout={active:this.getActiveToolNames(),callable:tools.active};
      checkChildCodegraph(loadout,arm);
      if(arm==="C")await check(this);
      fs.writeFileSync(path.join(process.env.GENTLE_ABC_EVIDENCE,"control-"+role+"-tools.json"),JSON.stringify(loadout,null,2));
      return;
    }
    setImmediate(()=>dispatch(this).then(outcome.resolve,outcome.reject));
  };
}
async function check(session){
  const role=process.env.GENTLE_ABC_CONTROL_ROLE;
  const active=session.getActiveToolNames(),callable=session.getCallableToolNames();
  assert.equal(callable.includes("edit"),role==="worker");
  assert.equal(callable.includes("graph_guide"),role!=="verify");
  assert.ok(callable.includes("read") && callable.includes("graph_inspect"));
  const run=async(name,args)=>{
    const tool=session.agent.state.tools.find(t=>t.name===name);
    assert.ok(tool,name+" missing from "+role);
    const call={type:"toolCall",id:"control-"+role+"-"+name,name,arguments:args};
    session.agent.state.messages=[{role:"assistant",content:[call],model:"offline-fixture",provider:"fixture",timestamp:Date.now(),stopReason:"toolUse"}];
    const reply=await tool.execute(call.id,args);
    assert.ok(!reply.isError);
    return reply.content.map(c=>c.text??"").join("\n");
  };
  const folder=process.env.GENTLE_ABC_EVIDENCE;
  const evidenceFile=path.join(folder,"control-context.txt");
  if(role==="explore"){
    const guide=await run("graph_guide",{intent:"subagent tool grants configuration global project discovery agent unknown warnings per-key API"});
    const block=guide.split("\n").find(line=>line.startsWith("GG-EVIDENCE/1 "));
    assert.ok(block,"explorer produced no evidence");
    fs.writeFileSync(evidenceFile,block);
  }else{
    const module=file=>import(pathToFileURL(path.join(process.env.GENTLE_ABC_ENGINE,file)));
    const {receiveEvidence}=await module("lib/gentle-graph/task-evidence.ts");
    const {promptText}=await import(pathToFileURL(path.resolve("lib/agents-runner.ts")));
    const prompt=promptText({prompt:"Review the task",context:fs.readFileSync(evidenceFile,"utf8")});
    const match=/^Use read (.+) offset=(\d+) limit=(\d+)$/m.exec(receiveEvidence(process.cwd(),prompt));
    assert.ok(match,"stale or missing evidence");
    const text=await run("read",{path:match[1],offset:+match[2],limit:+match[3]});
    assert.ok(text.trim());
    if(role==="verify"){
      const text=await run("codemode",{code:'text(await tools.graph_inspect({symbol:"loadToolOverlays"}))'});
      assert.match(text,/lib\/agent-tool-overlay\.ts:64/);
    }
  }
  return {role,active,callable,mode:"offline-control",passed:true};
}

async function dispatch(session){
  const role=process.env.GENTLE_ABC_CONTROL_ROLE;
  const observation=Promise.withResolvers();
  globalThis[Symbol.for("gentleGraph.childState")]=observation;
  const timer=setTimeout(()=>observation.reject(Error("Timed out waiting for "+role)),60000);
  try{
    const task=role==="worker"?"Offline routing check\n\n## Allowed edit surfaces\n- README.md":"Offline routing check";
    const args={agent:"gentle-ai-"+role,task,mode:"background"};
    const tools=session.agent.state.tools;
    const direct=tools.find(t=>t.name==="subagent_run");
    const tool=direct??tools.find(t=>t.name==="codemode");
    assert.ok(tool,"Missing subagent_run dispatch");
    const params=direct?args:{code:"text(await tools.subagent_run("+JSON.stringify(args)+"))"};
    const reply=await tool.execute("control-dispatch-"+role,params);
    assert.ok(!reply.isError,JSON.stringify(reply.content));
    console.log("Offline dispatch",JSON.stringify(reply.content));
    const state=await observation.promise;
    return {role,state:{model:{provider:state.model?.provider,id:state.model?.id},thinkingLevel:state.thinkingLevel},passed:true};
  }finally{clearTimeout(timer);}
}
