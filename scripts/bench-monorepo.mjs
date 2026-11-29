import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {graphGuide} from "../lib/gentle-graph/index.ts";
import {clearMemoryCache,loadGraphIndex,queryLookup,saveGraphIndex} from "../lib/gentle-graph/store.ts";
const [mode,root,scope]=process.argv.slice(2);
if(mode==="query"){
  const start=performance.now();
  const reply=graphGuide("billing",{projectRoot:root,scope:scope||undefined});
  if(!reply.recommendedModules.some(m=>m.file==="pkg0/billing.ts"))throw Error("Missing billing module");
  console.log(performance.now()-start);
}else if(mode==="heap"){
  global.gc();
  const before=process.memoryUsage().heapUsed;
  const index=loadGraphIndex(root),lookup=queryLookup(index);
  for(let i=0;i<100;i++)if(lookup.symbolByName.get("entry"+i)?.length!==1)throw Error("Missing symbol");
  global.gc();
  console.log(process.memoryUsage().heapUsed-before);
  clearMemoryCache(root);
}else{
  const fixture=fs.mkdtempSync(path.join(os.tmpdir(),"graph-monorepo-"));
  const self=fileURLToPath(import.meta.url);
  const sample=(...args)=>Number(execFileSync(process.execPath,["--expose-gc",self,...args],{encoding:"utf8",windowsHide:true}));
  try{
    for(let i=0;i<420;i++){
      const dir=path.join(fixture,"pkg"+(i%21));
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(path.join(dir,i===0?"billing.ts":i+".ts"),"export function entry"+i+"(){}");
    }
    const pairs=[];
    for(let i=0;i<3;i++){
      const times={};
      for(const s of i%2?["pkg0",""]:["","pkg0"]){
        fs.rmSync(path.join(fixture,".gentle-graph"),{recursive:true,force:true});
        times[s||"all"]=sample("query",fixture,s);
      }
      pairs.push(times);
    }
    fs.rmSync(path.join(fixture,".gentle-graph"),{recursive:true,force:true});
    const index=loadGraphIndex(fixture);
    for(let i=0;i<2200;i++){
      const file="entry"+i+".ts",name="entry"+i;
      index.files[file]={path:file,language:"typescript",mtimeMs:1,sha256:"fixture",imports:[],exports:[name],
        symbols:[{id:file+"#"+name,name,kind:"function",line:1,endLine:1,file,signature:name+"()",calls:[],exported:true}]};
    }
    saveGraphIndex(fixture,index,new Set(Object.keys(index.files)));
    clearMemoryCache(fixture);
    const retainedHeapBytes=sample("heap",fixture);
    const savings=1-pairs.reduce((n,p)=>n+p.pkg0,0)/pairs.reduce((n,p)=>n+p.all,0);
    console.log(JSON.stringify({pairs,scopedSavingsPercent:100*savings,retainedHeapBytes},null,2));
    if(savings<0.5 || retainedHeapBytes>=5_000_000)process.exitCode=1;
  }finally{clearMemoryCache(fixture);fs.rmSync(fixture,{recursive:true,force:true,maxRetries:8,retryDelay:150});}
}
