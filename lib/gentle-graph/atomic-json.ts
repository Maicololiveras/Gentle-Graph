import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";

function retrySharingError<T>(work:()=>T):T {
  for(let attempt=0;;attempt++){
    try{return work();}
    catch(error){
      if(process.platform!=="win32" || !["EPERM","EACCES","EBUSY"].includes(error.code) || attempt>=10)throw error;
      Atomics.wait(sleep,0,0,15+Math.floor(Math.random()*36));
    }
  }
}

export function writeAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, path.basename(filePath) === "guide.json" ? 2 : undefined), "utf8");
    retrySharingError(()=>fs.renameSync(tmp,filePath));
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* Preserve the original write failure. */ }
    throw error;
  }
}

const sleep=new Int32Array(new SharedArrayBuffer(4));
export function withFileLock<T>(file:string,work:()=>T):T{
  const limit=Date.now()+15000;

  for(;;){
    let fd:number;
    try{fd=retrySharingError(()=>fs.openSync(file,"wx"));}
    catch(error){
      if(error.code!=="EEXIST")throw error;
      const stat=fs.statSync(file,{throwIfNoEntry:false});
      if(stat && Date.now()-stat.mtimeMs>5000){
        // Only one contender can reclaim a dead owner's file at a time.
        let guard:number;
        try{guard=fs.openSync(file+".reap","wx");}catch(e){if(e.code!=="EEXIST")throw e;}
        if(guard!==undefined){
          try{
            const current=fs.statSync(file,{throwIfNoEntry:false});
            if(current && current.ino===stat.ino && current.mtimeMs===stat.mtimeMs){
              const pid=Number(fs.readFileSync(file,"utf8"));
              let alive=Number.isSafeInteger(pid) && pid>0;
              if(alive)try{process.kill(pid,0);}catch(e){alive=e.code!=="ESRCH";}
              if(!alive)fs.rmSync(file,{force:true});
            }
          }catch(e){if(e.code!=="ENOENT")throw e;}
          finally{fs.closeSync(guard);fs.rmSync(file+".reap",{force:true});}
        }
      }
      if(Date.now()>=limit)throw new Error("Timed out waiting for "+path.basename(file));
      Atomics.wait(sleep,0,0,15+Math.floor(Math.random()*36));continue;
    }
    try{fs.writeFileSync(fd,String(process.pid));return work();}
    finally{fs.closeSync(fd);retrySharingError(()=>fs.rmSync(file,{force:true}));}
  }
}
