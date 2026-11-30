import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import {pathToFileURL} from "node:url";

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
    try{outcome.resolve(await check(this));}catch(error){outcome.reject(error);}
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
