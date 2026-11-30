import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {pathToFileURL,fileURLToPath} from "node:url";
import {runPi} from "../abc-auth.mjs";

export async function checkRoles({cwd,env,folder,engine,cli,access,job}){
  const host=file=>import(pathToFileURL(path.join(cwd,"lib",file)));
  const {discoverAgentsIn}=await host("agents-config.ts");
  const {childArguments}=await host("agents-runner.ts");
  const {agents}=discoverAgentsIn({cwd,configHome:env.GENTLE_PI_CONFIG_HOME},[{dir:path.join(cwd,"assets","agents"),scope:"user",source:"user"}]);
  const capture=fileURLToPath(new URL("../abc-capture.mjs",import.meta.url));
  for(const role of ["explore","worker","verify"]){
    const agent=agents.find(a=>a.name==="gentle-ai-"+role);
    assert.ok(agent,role);
    const args=childArguments({agent,cwd,sessionDir:path.join(folder,"control-sessions"),env,thinking:"high",
      model:{provider:"openai-codex",id:"gpt-6.2-sol"},extensionPaths:[]});
    const probeEnv={...env,GENTLE_ABC_PROBE:"1",GENTLE_PI_AGENTS_CHILD:"1",GENTLE_GRAPH_ACTOR_ROLE:role,GENTLE_ABC_CONTROL_ROLE:role,GENTLE_ABC_ENGINE:engine};
    const code=await runPi(cli,[...args,"--no-session","-e",capture],cwd,probeEnv,path.join(folder,"control-"+role+".log"),access,true,job);
    assert.equal(code,0,role+" control failed");
    assert.equal(JSON.parse(fs.readFileSync(path.join(folder,"control-"+role+".json"),"utf8")).passed,true);
  }
}
