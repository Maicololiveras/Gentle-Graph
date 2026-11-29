// History is supporting evidence only. Keep commit membership, never an
// all-pairs graph (a bulk rename would otherwise grow quadratically).
import fs from "node:fs";
import path from "node:path";
import {inflateSync} from "node:zlib";
import {profileData,updateProfile} from "./profile.ts";
import {rootLayout} from "./clean-index.ts";
import {gitPathsSync} from "./git-scope.ts";

const cache = new Map<string,{head:string; commits:string[][]}>();
function currentHead(root:string){
  const layout=rootLayout(root);
  if(!layout)return;
  const head=fs.readFileSync(path.join(layout.dir,"HEAD"),"utf8").trim();
  if(/^[a-f\d]{40,64}$/.test(head))return head;
  const ref=head.match(/^ref: (refs\/[\w./-]+)$/)?.[1];
  if(!ref || ref.includes(".."))return;
  try{return fs.readFileSync(path.join(layout.common,ref),"utf8").trim();}
  catch{
    const packed=path.join(layout.common,"packed-refs");
    if(fs.existsSync(packed)){
      for(const line of fs.readFileSync(packed,"utf8").split(/\r?\n/)){
        const [oid,name]=line.split(" ");
        if(name===ref && /^[a-f0-9]{40,64}$/.test(oid))return oid;
      }
    }
    return gitPathsSync(root,["rev-parse","--verify","HEAD"])?.[0]?.trim();
  }
}

// A shallow boundary or an initial commit has zero parent diffs. Answer that
// case without launching Git (common in CI and newly imported monorepos).
function hasNoParentDiff(root:string,head:string){
  const layout=rootLayout(root);
  if(!layout || !/^[a-f0-9]{40,64}$/.test(head))return false;
  try{
    const shallow=path.join(layout.common,"shallow");
    if(fs.existsSync(shallow) && fs.readFileSync(shallow,"utf8").split(/\r?\n/).includes(head))return true;
    if(process.env.GIT_REPLACE_REF_BASE || fs.existsSync(path.join(layout.common,"refs","replace"))
        || fs.existsSync(path.join(layout.common,"info","grafts")) || fs.existsSync(path.join(layout.common,"packed-refs")))return false;
    const object=path.join(layout.common,"objects",head.slice(0,2),head.slice(2));
    if((fs.statSync(object,{throwIfNoEntry:false})?.size??Infinity)>8192)return false;
    const header=inflateSync(fs.readFileSync(object),{maxOutputLength:32768}).toString("utf8").split("\n\n",1)[0];
    return /^commit \d+\0tree [0-9a-f]+\nauthor /.test(header);
  }catch{return false;}
}

function safePath(file:unknown):file is string{
  return typeof file==="string" && !!file && !path.win32.isAbsolute(file) && !/[\\:\x00-\x1f]/.test(file) &&
    !file.split("/").some(part=>part===".." || part==="." || !part);
}

export function coChanged(root:string, anchor:string|undefined, scope?:string){
  if(!anchor)return;
  try {
    const head=currentHead(root);
    if(!head)return;
    let entry=cache.get(root);
    if(entry?.head!==head){
      const saved=profileData(root).history;
      if(saved?.version===1 && saved.headSha===head && Array.isArray(saved.commits) && saved.commits.length<=30 &&
          saved.commits.every(group=>Array.isArray(group) && group.length<=64 && group.every(safePath))){
        entry={head,commits:saved.commits};
      }else{
        const commits:string[][]=[];
        if(!hasNoParentDiff(root,head)){
          const rows=gitPathsSync(root,["log","-n","30","--min-parents=1","--format=/%H","--name-only","--no-renames","-z",head,"--"]);
          if(!rows)return;
          let files:string[]|undefined;
          for(const row of rows){
            // A tracked path is relative, so a leading slash is reserved for headers.
            if(row.startsWith("/")){files=[];commits.push(files);continue;}
            const file=files?.length===0?row.replace(/^\n/,""):row;
            if(files && !/[\r\n]/.test(file))files.push(file);
          }
          const useful=commits.filter(group=>group.length>1 && group.length<=64 && group.every(safePath));
          updateProfile(root,{history:{version:1,headSha:head,commits:useful}});
          entry={head,commits:useful};
        }else entry={head,commits};
      }
      cache.set(root,entry);
      if(cache.size>3)cache.delete(cache.keys().next().value);
    }
    const counts=new Map<string,number>();
    for(const commit of entry.commits){
      // Bulk formatting or vendor imports provide little evidence of coupling.
      if(commit.length>64 || !commit.includes(anchor))continue;
      for(const file of commit)if(file!==anchor && (!scope || file.startsWith(scope.replace(/\/$/,"")+"/")))
        counts.set(file,(counts.get(file)??0)+1);
    }
    for(const [file,count] of [...counts].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]))){
      if(count<2)break;
      if(fs.lstatSync(path.join(root,file),{throwIfNoEntry:false})?.isFile())return file+" ("+count+" commits)";
    }
  }catch{/* History can be unavailable in exported or shallow worktrees. */}
}
