#!/usr/bin/env node
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";

const script=fileURLToPath(import.meta.url);
const engineRoot=fileURLToPath(new URL("../",import.meta.url));
const args=process.argv.slice(2);
delete process.env.GENTLE_GRAPH_DIR; // Same cache placement as the existing gate.
if(args[0]==="--sample"){
  const [,engine,root]=args;
  // Import the same modules as the official measurement before starting time.
  const load=file=>import(pathToFileURL(path.join(engine,file)).href);
  await load("lib/gentle-graph/arch-detector.ts");
  await load("lib/gentle-graph/languages/python.ts");
  await load("lib/gentle-graph/indexer.ts");
  const {graphGuide}=await load("lib/gentle-graph/index.ts");
  await load("lib/gentle-graph/store.ts");
  const start=performance.now(), cpu=process.cpuUsage();
  const result=graphGuide("billing",{projectRoot:root});
  const wallMs=performance.now()-start;
  const {user,system}=process.cpuUsage(cpu);
  assert.ok(result.recommendedModules.some(module=>module.file==="billing.ts"),"missing billing module in diagnostic");
  assert.equal(result.trace?.partialReasons?.length??0,0,"partial result in diagnostic");
  console.log(JSON.stringify({wallMs,nodeCpuMs:(user+system)/1000}));
}else{
  const [base,countArg]=args;
  assert.match(base??"",/^[a-f0-9]{40}$/,"provide the full baseline commit");
  const count=Number(countArg??30000);
  assert.ok(Number.isSafeInteger(count) && count>=501 && count<=30000,"use 501–30000 files");
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"gg-profile-pair-"));
  const baseline=path.join(parent,"baseline"),root=path.join(parent,"fixture");
  const git=(cwd,...gitArgs)=>execFileSync("git",gitArgs,{cwd,windowsHide:true,encoding:"utf8",stdio:"pipe",timeout:90_000}).trim();
  try {
    const head=git(engineRoot,"rev-parse","HEAD");
    git(engineRoot,"worktree","add","--detach","--quiet",baseline,base);
    const dependencies=path.join(engineRoot,"node_modules");
    if(fs.existsSync(dependencies))
      fs.symlinkSync(fs.realpathSync(dependencies),path.join(baseline,"node_modules"),process.platform==="win32"?"junction":"dir");
    fs.mkdirSync(root);
    for(let i=1;i<count;i++){
      const dir=path.join(root,String(Math.floor(i/250)));
      if(i===1||i%250===0)fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(path.join(dir,`mod-${i}.ts`),"export function unrelated() {}\n");
    }
    fs.writeFileSync(path.join(root,"billing.ts"),"export function billing() {}\n");
    git(root,"init","-q");
    git(root,"config","gc.auto","0");
    git(root,"config","core.autocrlf","false");
    git(root,"add",".");
    git(root,"-c","user.name=Benchmark","-c","user.email=bench@example.invalid","commit","-qm","fixture");
    const samples=[];
    for(const arm of ["base","candidate","candidate","base"]){
      fs.rmSync(path.join(root,".gentle-graph"),{recursive:true,force:true,maxRetries:8,retryDelay:200});
      const target=arm==="base"?baseline:engineRoot;
      const run=spawnSync(process.execPath,[script,"--sample",target,root],{
        encoding:"utf8",windowsHide:true,timeout:90_000,env:{...process.env,GENTLE_GRAPH_PROFILE:"1"}
      });
      assert.ifError(run.error);
      assert.equal(run.status,0,run.stderr);
      const result=JSON.parse(run.stdout);
      const gitSpans=run.stderr.split(/\r?\n/).flatMap(line=>{
        let item;
        try{item=JSON.parse(line);}catch{return [];}
        return item.graphProfile==="git" && item.mode==="sync" && Number.isFinite(item.ms) &&
          typeof item.operation==="string" ? [{operation:item.operation,ms:item.ms}]:[];
      });
      const synchronousGitMs=gitSpans.reduce((total,span)=>total+span.ms,0);
      samples.push({arm,...result,synchronousGitMs,
        otherWallMs:Math.max(0,result.wallMs-synchronousGitMs),gitSpans});
    }
    console.log(JSON.stringify({base,head,count,platform:process.platform,node:process.version,samples},null,2));
  } finally {
    if(fs.existsSync(path.join(baseline,".git"))){
      const link=path.join(baseline,"node_modules");
      if(fs.lstatSync(link,{throwIfNoEntry:false})?.isSymbolicLink())fs.unlinkSync(link);
      git(engineRoot,"worktree","remove","--force",baseline);
    }
    fs.rmSync(parent,{force:true,recursive:true,maxRetries:8,retryDelay:200});
  }
}
