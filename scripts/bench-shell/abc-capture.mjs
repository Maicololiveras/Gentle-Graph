import {publishedGuide,searchKey} from "./guide-replay.mjs";
import {waitForLoadout,isNativeCodeGraph} from "./abc-loadout.mjs";
import {daemonObservationFile,observeDaemon} from "./abc-codegraph.mjs";
import fs from "node:fs";
import path from "node:path";

export default function capture(pi) {
  const dir = process.env.GENTLE_ABC_EVIDENCE;
  const probe = process.env.GENTLE_ABC_PROBE === "1";
  const save = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2));
  const snapshot = ctx => ({
    active: pi.getActiveTools(),
    registered: pi.getAllTools().map(t => t.name),
    model: ctx.model && ctx.model.provider + "/" + ctx.model.id,
    thinking: pi.getThinkingLevel()
  });
  async function loadout(ctx) {
    const state=await waitForLoadout(()=>snapshot(ctx),process.env.GENTLE_ABC_ARM);
    if(process.env.GENTLE_ABC_PROFILE==="controlled-reuse"){
      const {controlledState}=await import("./controlled-reuse.mjs");
      state.controlled=await controlledState(ctx.cwd, process.env.GENTLE_PI_CONFIG_HOME, ctx.sessionManager.getSessionId());
    }
    return state;
  }
  if (probe && process.env.GENTLE_ABC_CONTROL_ROLE && process.env.GENTLE_PI_AGENTS_CHILD==="1") return;
  if (probe) {
    pi.on("session_start", (_event, ctx) => {
      // No prompt is sent. Let the remaining session_start handlers run first.
      setImmediate(async () => {
        try{
          const state=await loadout(ctx);
          state.available=(await ctx.modelRegistry.getAvailable()).some(m=>m.provider+"/"+m.id===state.model);
          if(process.env.GENTLE_ABC_CONTROL_ROLE){
            const result=await globalThis[Symbol.for("gentleGraph.benchControl")];
            if(!result)throw Error("Missing controlled Pi session");
            save("control-"+process.env.GENTLE_ABC_CONTROL_ROLE+".json",result);
          }else{
            save("preflight-tools.json",state);
            if(process.env.GENTLE_ABC_ARM==="B"){
              try{
                if(!state.active.some(isNativeCodeGraph))throw Error("No native codegraph in B's preflight loadout");
                const record=await observeDaemon(process.cwd(),process.env.HOME);
                save(daemonObservationFile,{record});
              }catch(error){save(daemonObservationFile,{error:String(error)});}
            }
          }
        }finally{ctx.shutdown();}
      });
    });
    return;
  }
  pi.on("before_agent_start",async (_event,ctx)=>{
    if(process.env.GENTLE_PI_AGENTS_CHILD==="1")return;
    save("active-tools.json",await loadout(ctx));
  });
  pi.on("tool_execution_end",(e,ctx)=>{
    if(e.toolName==="graph_guide" || e.toolName==="edit")fs.appendFileSync(path.join(dir,"navigation.jsonl"),JSON.stringify({
      phase:"end",time:Date.now(),session:ctx.sessionManager.getSessionId(),tool:e.toolName,id:e.toolCallId,error:e.isError,
      ...(e.toolName==='graph_guide' && publishedGuide(e.result?.content?.find(c=>c.type==="text")?.text))})+"\n");
    if(isNativeCodeGraph(e.toolName) && e.isError===false)
      fs.appendFileSync(path.join(dir,"codegraph-success.jsonl"),JSON.stringify({id:e.toolCallId,tool:e.toolName,success:true})+"\n");
  });
  pi.on("tool_execution_start", (e,ctx) => {
    const row = {time:Date.now(), id:e.toolCallId, parent:e.parentToolCallId, tool:e.toolName};
    if (["bash","powershell"].includes(row.tool)) row.search = /\b(?:rg|grep|findstr|Select-String)\b/i.test(e.args?.command ?? "");
    const args=e.args??{};
    fs.appendFileSync(path.join(dir,"navigation.jsonl"),JSON.stringify({...row,phase:"start",session:ctx.sessionManager.getSessionId(),
      file:args.path,offset:args.offset,limit:args.limit,searchKey:searchKey(row.tool,args)})+"\n");
    fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify(row) + "\n");
  });
}
