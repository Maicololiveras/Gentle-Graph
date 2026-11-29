import fs from "node:fs";
import path from "node:path";

export function collectTelemetry(cwd,folder,calls){
  const recorded=[];
  const seen=new Set();
  const graphCalls=calls.filter(e=>e.tool.startsWith("graph_"));
  const keys=new Set(graphCalls.map(e=>JSON.stringify([e.id,e.tool])));
  const matched=new Set();
  let malformed=0;
  for(const name of ["telemetry.prev.jsonl","telemetry.jsonl"]){
    const file=path.join(cwd,".gentle-graph",name);
    if(!fs.existsSync(file))continue;
    fs.copyFileSync(file,path.join(folder,name));
    for(const line of fs.readFileSync(file,"utf8").split(/\r?\n/).filter(Boolean)){
      let e;
      try{e=JSON.parse(line);}catch{malformed++;continue;}
      const key=JSON.stringify([e.sessionId,e.callId,e.tool]);
      if(seen.has(key))continue;
      seen.add(key);
      const callKey=JSON.stringify([e.callId,e.tool]);
      const linked=keys.has(callKey) && path.relative(cwd,e.worktreeRoot??"") === "";
      if(linked)matched.add(callKey);
      recorded.push({sessionId:e.sessionId,callId:e.callId,tool:e.tool,viaCodemode:e.viaCodemode,bootMs:e.bootMs,workMs:e.workMs,cacheHit:e.cacheHit,worktreeRoot:e.worktreeRoot,linked});
    }
  }
  return {calls:recorded,missing:[...keys].filter(k=>!matched.has(k)).length,malformed};
}
