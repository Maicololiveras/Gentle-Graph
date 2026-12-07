import fs from "node:fs";
import path from "node:path";
import {writeAtomic,withFileLock} from "./atomic-json.ts";
import {graphDir} from "./graph-dir.ts";

export function profileData(root:string) {
  try {
    const file=path.join(graphDir(root),"profile.json");
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat?.isFile() || stat.size>1024*1024)return {};
    const data=JSON.parse(fs.readFileSync(file,"utf8"));
    return data && typeof data==="object" && !Array.isArray(data)?data:{};
  } catch { return {}; }
}

// Independent workers update different sections of the same derived cache.
export function updateProfile(root:string, fields:Record<string,unknown>){
  const dir=graphDir(root);
  try{
    fs.mkdirSync(dir,{recursive:true});
    withFileLock(path.join(dir,"profile.lock"),()=>{
      const data={...profileData(root),...fields};
      if(Buffer.byteLength(JSON.stringify(data))<=1024*1024)writeAtomic(path.join(dir,"profile.json"),data);
    });
  }catch{/* Read-only worktrees can serve the in-memory result. */}
}
