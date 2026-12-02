import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {runPi} from "../abc-auth.mjs";
import {roles,verifyChild} from "./profile.mjs";
import {checkChildCodegraph} from "./control.mjs";

export async function checkRoles({route,args,cwd,env,folder,engine,cli,access,job,runInArm}){
  for(const role of roles){
    const probeEnv={...env,GENTLE_ABC_PROBE:"1",GENTLE_ABC_CONTROL_ROLE:role,GENTLE_ABC_ENGINE:engine};
    const code=await runInArm("control-"+role,()=>runPi(cli,[...args,"--mode","rpc","--no-session"],cwd,probeEnv,
      path.join(folder,"control-"+role+".log"),access,true,job));
    if(code!==0)throw Error(role+" control failed: "+fs.readFileSync(path.join(folder,"control-"+role+".log"),"utf8").slice(-4000));
    const result=JSON.parse(fs.readFileSync(path.join(folder,"control-"+role+".json"),"utf8"));
    assert.equal(result.passed,true);
    verifyChild(env.GENTLE_PI_CONFIG_HOME,role,result.state,route);
    checkChildCodegraph(JSON.parse(fs.readFileSync(path.join(folder,"control-"+role+"-tools.json"),"utf8")),env.GENTLE_ABC_ARM);
  }
}
