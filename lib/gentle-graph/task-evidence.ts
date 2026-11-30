import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {diskHead} from "./git-head.ts";

// Reuse only the last Git-confirmed (root, OID) pair. Read the ref on every
// pack: a checkout, commit or new worktree must not inherit stale identity.
let verified: {root:string; revision:string} | undefined;
function evidenceHead(root:string){
  const observed=diskHead(root);
  if(observed && verified?.root===root && verified.revision===observed)return observed;
  const revision=execFileSync("git",["rev-parse","--verify","HEAD"],{cwd:root,encoding:"utf8",windowsHide:true,timeout:1000,stdio:["ignore","pipe","ignore"]}).trim();
  if(observed===revision)verified={root,revision};
  return revision;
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
export function packEvidence(root:string,guide:string,budget=6000){
  const entries:Entry[]=[];
  for(const line of guide.split("\n").slice(0,3)){
    const match=/^(.+?\.\w+) ([^\s]+) L(\d+)-(\d+)/.exec(line);
    if(!match)continue;
    const [,file,symbol,start,end]=match;
    const sha256=fingerprint(root,file);
    if(sha256)entries.push({file,symbol,start:+start,end:+end,role:"source",sha256});
    const test=line.match(/ test (.+)$/)?.[1];
    const testHash=test && fingerprint(root,test);
    if(testHash)entries.push({file:test,symbol:"",start:1,end:1,role:"related-test",sha256:testHash});
  }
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
