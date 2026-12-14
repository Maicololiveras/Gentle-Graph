import type {GuideSource,QueryTrace} from "./types.ts";
import {formatPackedGuide,guideRead,guideTraceReserve,type GuidePublication} from "./format.ts";
import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {diskHead} from "./git-head.ts";
import {rootLayout} from "./clean-index.ts";

const runGit = promisify(execFile);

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
async function evidenceHead(root:string){
  const observed=diskHead(root),ownership=observed && ownershipStamp(root);
  const cached=verified.get(root);
  if(ownership && cached && cached.revision===observed && cached.ownership===ownership)return observed;
  async function gitHead(options:string[]){
    const {stdout}=await runGit("git",[...options,"rev-parse","--verify","HEAD"],{
      cwd:root,encoding:"utf8",windowsHide:true,timeout:1000
    });
    return stdout.trim();
  }
  if(observed && ownership){
    // Reset the allow-list for this probe only. Never memoize an answer
    // that depends on a revocable safe.directory exception.
    try{
      const revision=await gitHead(["-c","safe.directory="]);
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
export async function packEvidence(root:string,guide:string|GuideSource[],budget=6000){
  const entries:Entry[]=[],tests:Entry[]=[];
  for(const {file,symbol,start,end,associatedTest:test,testRange} of typeof guide==="string"?legacySources(guide):guide){
    const sha256=fingerprint(root,file);
    if(sha256)entries.push({file,symbol,start,end,role:"source",sha256});
    const testHash=test && fingerprint(root,test);
    if(test && testHash)(typeof guide==="string"?entries:tests).push({file:test,symbol:testRange?"test":"",
      start:testRange?.start??1,end:testRange?.end??1,role:"related-test",sha256:testHash});
  }
  // Reserve the primary exact test before optional source rows. Legacy
  // string envelopes still retain their original interleaved order.
  if(typeof guide!=="string" && guide[0]?.testRange && tests[0]?.file===guide[0].associatedTest && entries[0]?.file===guide[0].file)
    entries.splice(1,0,tests.shift()!);
  entries.push(...tests);
  if(!entries.length)return "";
  let revision:string;
  try{revision=await evidenceHead(root);}
  catch{return "";}
  while(entries.length){
    const block=prefix+JSON.stringify({revision,entries});
    if(Buffer.byteLength(block)<=budget)return block;
    entries.pop();
  }
  return "";
}
export async function packGuideEvidence(root:string,text:string,{sources,headerLines}:{sources:GuideSource[];headerLines:number},budget:number){
  const owner=sources[0];
  if(!owner)return text;
  const coordinate=({file,symbol,start,end}:GuideSource)=>`${file} ${symbol} L${start}-${end}`;
  const hasRow=(row:string,prefix:string)=>row===prefix || row.startsWith(`${prefix} `);
  const ownerRow=coordinate(owner), read=guideRead(owner);
  const lines=text.split("\n"), header=lines.slice(0,headerLines), tail=lines.slice(headerLines);
  if(!header.includes(read))return text;
  for(;;){
    const visible=sources.filter(s=>header.some(row=>hasRow(row,coordinate(s))));
    const block=await packEvidence(root,visible,budget-Buffer.byteLength(header.join("\n"))-1);
    if(block){
      let bytes=Buffer.byteLength([...header,...tail,block].join("\n"));
      while(bytes>budget && tail.length)bytes-=1+Buffer.byteLength(tail.pop()!);
      return [...header,...tail,block].join("\n");
    }
    const optional=header.findLastIndex(row=>row!==read && !hasRow(row,ownerRow));
    if(optional>=0){header.splice(optional,1);continue;}
    const row=header.findIndex(line=>hasRow(line,ownerRow) && line!==ownerRow);
    if(row<0)return text;
    const line=header[row], caller=line.indexOf(" <- ",ownerRow.length);
    const test=owner.associatedTest ? line.lastIndexOf(` test ${owner.associatedTest}`) : -1;
    if(caller>=0 && test>caller)header[row]=line.slice(0,caller)+line.slice(test);
    else header[row]=ownerRow;
  }
}

export async function packTracedGuideEvidence(root:string,text:string,publication:GuidePublication,trace:QueryTrace,budget:number){
  const reserved=guideTraceReserve(text,publication,trace);
  const packed=await packGuideEvidence(root,text,publication,Math.max(0,budget-reserved));
  return formatPackedGuide(text,packed,publication,trace,budget);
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
      const range=`${e.file} offset=${e.start} limit=${e.end-e.start+1}`;
      if(hash!==e.sha256)out.push(`Revalidate ${e.file}`);
      else if(e.role==="source")out.push(`Use read ${range}`);
      else if(e.symbol==="test")out.push(`Related test ${range}`);
      else out.push(`Related test candidate ${e.file}`);
    }
    return [...new Set(out)].join("\n");
  }catch{return "";}
}
