import type {GuideSource} from "./types.ts";
import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {diskHead} from "./git-head.ts";
import {rootLayout} from "./clean-index.ts";

// Read the ref and ownership on every pack, even for cached worktrees.
const verified = new Map<string,{revision:string; ownership:string}>();
function ownershipStamp(root:string){
  const layout=rootLayout(root);
  if(!layout || process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER || process.env.SUDO_UID)return;
  try{
    // Git checks the worktree, gitfile and gitdir. A replacement or ownership
    // change invalidates its earlier decision, including on NTFS (ctime).
    return [...new Set([root,path.join(root,".git"),layout.dir,layout.common])].map(file=>{
      const stat=fs.statSync(file,{bigint:true});
      if(!stat.ino || !stat.ctimeNs)throw Error("unavailable identity");
      return [fs.realpathSync(file),stat.dev,stat.ino,stat.uid,stat.ctimeNs].join(":");
    }).join("\n");
  }catch{return;}
}
function evidenceHead(root:string){
  const observed=diskHead(root),ownership=observed && ownershipStamp(root);
  const cached=verified.get(root);
  if(ownership && cached && cached.revision===observed && cached.ownership===ownership)return observed;
  const gitHead=(options:string[])=>execFileSync("git",[...options,"rev-parse","--verify","HEAD"],{cwd:root,encoding:"utf8",windowsHide:true,timeout:1000,stdio:["ignore","pipe","ignore"]}).trim();
  if(observed && ownership){
    // Reset the allow-list for this probe only. Never memoize an answer
    // that depends on a revocable safe.directory exception.
    try{
      const revision=gitHead(["-c","safe.directory="]);
      if(observed===revision){
        verified.delete(root);
        if(verified.size>=8)verified.delete(verified.keys().next().value!);
        verified.set(root,{revision,ownership});
      }
      return revision;
    }catch{ /* A shared checkout needs Git's current, unmodified policy. */ }
  }
  return gitHead([]);
}

const prefix="GG-EVIDENCE/1 ";
type Entry={file:string;role:string;symbol:string;start:number;end:number;sha256:string};
function fingerprint(root:string,file:string){
  if(!file || file.split("/").some(p=>!p || p==="." || p==="..") || /[:\\\x00-\x1f]/.test(file))return;
  try{
    const base=fs.realpathSync(root), target=fs.realpathSync(path.join(base,file));
    if(!target.startsWith(base+path.sep))return;
    const stat=fs.statSync(target);
    if(!stat.isFile() || stat.size>256*1024)return;
    return createHash("sha256").update(fs.readFileSync(target)).digest("hex");
  }catch{return;}
}
function legacySources(guide:string):GuideSource[]{
  return guide.split("\n").slice(0,3).flatMap(line=>{
    const match=/^(.+?\.\w+) ([^\s]+) L(\d+)-(\d+)/.exec(line);
    return match ? [{file:match[1],symbol:match[2],start:+match[3],end:+match[4],associatedTest:line.match(/ test (.+)$/)?.[1]}] : [];
  });
}
export function packEvidence(root:string,guide:string|GuideSource[],budget=6000){
  const entries:Entry[]=[],tests:Entry[]=[];
  for(const {file,symbol,start,end,associatedTest:test} of typeof guide==="string"?legacySources(guide):guide){
    const sha256=fingerprint(root,file);
    if(sha256)entries.push({file,symbol,start,end,role:"source",sha256});
    const testHash=test && fingerprint(root,test);
    if(test && testHash)(typeof guide==="string"?entries:tests).push({file:test,symbol:"",start:1,end:1,role:"related-test",sha256:testHash});
  }
  entries.push(...tests);
  if(!entries.length)return "";
  let revision:string;
  try{revision=evidenceHead(root);}
  catch{return "";}
  while(entries.length){
    const block=prefix+JSON.stringify({revision,entries});
    if(Buffer.byteLength(block)<=budget)return block;
    entries.pop();
  }
  return "";
}
export function receiveEvidence(root:string,prompt:string){
  const line=prompt.split("\n").find(s=>s.startsWith(prefix));
  if(!line || line.length>6000)return "";
  try{
    const block=JSON.parse(line.slice(prefix.length));
    if(!/^[a-f0-9]{40,64}$/.test(block.revision)||!Array.isArray(block.entries))return "";
    const out:string[]=[];
    for(const e of block.entries.slice(0,6)){
      if(typeof e.file!=="string" || !["related-test","source"].includes(e.role) ||
          !Number.isSafeInteger(e.start)||!Number.isSafeInteger(e.end)||e.start<1||e.end<e.start||!(/^[a-f0-9]{64}$/).test(e.sha256))continue;
      const hash=fingerprint(root,e.file);
      if(!hash)continue;
      out.push(hash!==e.sha256 ? "Revalidate "+e.file :
        e.role==="related-test" ? "Related test candidate "+e.file :
        "Use read "+e.file+" offset="+e.start+" limit="+(e.end-e.start+1));
    }
    return out.join("\n");
  }catch{return "";}
}
