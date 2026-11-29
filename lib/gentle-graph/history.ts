// History is supporting evidence only. Keep commit membership, never an
// all-pairs graph (a bulk rename would otherwise grow quadratically).
import fs from "node:fs";
import path from "node:path";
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
  catch{return gitPathsSync(root,["rev-parse","--verify","HEAD"])?.[0]?.trim();}
}

export function coChanged(root:string, anchor:string|undefined, scope?:string){
  if(!anchor)return;
  try {
    const head=currentHead(root);
    if(!head)return;
    let entry=cache.get(root);
    if(entry?.head!==head){
      const commits:string[][]=[];
      // At a repository root no pathspec is needed. Path-limited log forces
      // Git to simplify history, even for a single bulk import with no parent.
      const rows=gitPathsSync(root,["log","-n","30","--min-parents=1","--format=/%H","--name-only","--no-renames","-z",head,"--"]);
      if(!rows)return;
      let files:string[]|undefined;
      for(const row of rows){
        // A tracked path is relative, so a leading slash is reserved for headers.
        if(row.startsWith("/")){files=[];commits.push(files);continue;}
        const file=files?.length===0?row.replace(/^\n/,""):row;
        if(files && !/[\r\n]/.test(file))files.push(file);
      }
      entry={head,commits};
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
