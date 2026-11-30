// The host owns child arguments, permissions, stdin/stdout and task history.
// Bootstrap the pinned child on the host-owned IPC channel before its CLI starts.
import childProcess from "node:child_process";
import {syncBuiltinESMExports} from "node:module";
import {fileURLToPath} from "node:url";
import {createInterface} from "node:readline";
import path from "node:path";

export function pinChildRuntime(cli,access){
  process.argv[1]=cli;
  const spawn=childProcess.spawn;
  childProcess.spawn=function(command,args,options){
    if(options?.env?.GENTLE_PI_AGENTS_CHILD!=="1")return spawn.apply(this,arguments);
    if(command!==process.execPath || args[0]!==cli || !args.includes("rpc")){
      if(process.env.GENTLE_ABC_CONTROL_ROLE)throw Error("Unexpected control child command");
      return spawn.apply(this,arguments);
    }
    if(!Array.isArray(options.stdio) || !options.stdio.includes("ipc"))throw Error("Unexpected host RPC transport");
    const wrapper=fileURLToPath(new URL("../abc-pi.mjs",import.meta.url));
    const capture=path.join(path.dirname(wrapper),"abc-capture.mjs");
    const child=spawn(command,[wrapper,cli,...args.slice(1),"-e",capture],{
      ...options,env:{...options.env,GENTLE_ABC_KEEP_HOST_IPC:"1"}
    });
    if(process.env.GENTLE_ABC_CONTROL_ROLE) interceptControl(child);
    child.once("spawn",()=>child.send(access,error=>{if(error)child.kill();}));
    return child;
  };
  syncBuiltinESMExports();
}

// Only the host runner's get_state request may reach a control child.
function interceptControl(child){
  const outcome=globalThis[Symbol.for("gentleGraph.childState")];
  const write=child.stdin.write.bind(child.stdin);
  let id, state, intercepted=false;
  const finish=()=>{if(intercepted && state)outcome.resolve(state);};
  child.stdin.write=line=>{
    const command=JSON.parse(line);
    if(command.type==="get_state"){id=command.id;return write(line);}
    if(command.type==="prompt"){intercepted=true;finish();}
    return true;
  };
  const lines=createInterface({input:child.stdout});
  lines.on("line",line=>{
    let event;
    try{event=JSON.parse(line);}catch{return;}
    if(event.type==="response" && event.command==="get_state" && event.id===id && event.success){
      state=event.data;
      finish();
    }
  });
  child.once("exit",()=>outcome.reject(Error("Control child exited before state and prompt")));
}
