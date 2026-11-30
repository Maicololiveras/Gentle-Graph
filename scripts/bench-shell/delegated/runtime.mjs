// The host owns child arguments, permissions, stdin/stdout and task history.
// Bootstrap the pinned child on the host-owned IPC channel before its CLI starts.
import childProcess from "node:child_process";
import {syncBuiltinESMExports} from "node:module";
import {fileURLToPath} from "node:url";
import path from "node:path";

export function pinChildRuntime(cli,access){
  process.argv[1]=cli;
  const spawn=childProcess.spawn;
  childProcess.spawn=function(command,args,options){
    if(options?.env?.GENTLE_PI_AGENTS_CHILD!=="1" || command!==process.execPath ||
       args[0]!==cli || !args.includes("rpc"))return spawn.apply(this,arguments);
    if(!Array.isArray(options.stdio) || !options.stdio.includes("ipc"))throw Error("Unexpected host RPC transport");
    const wrapper=fileURLToPath(new URL("../abc-pi.mjs",import.meta.url));
    const capture=path.join(path.dirname(wrapper),"abc-capture.mjs");
    const child=spawn(command,[wrapper,cli,...args.slice(1),"-e",capture],{
      ...options,env:{...options.env,GENTLE_ABC_KEEP_HOST_IPC:"1"}
    });
    child.once("spawn",()=>child.send(access,error=>{if(error)child.kill();}));
    return child;
  };
  syncBuiltinESMExports();
}
