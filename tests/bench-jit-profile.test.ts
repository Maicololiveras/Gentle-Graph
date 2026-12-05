import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {it} from "node:test";
import {fileURLToPath} from "node:url";

function sample(ci:boolean,preload:string[] = []) {
  const env={...process.env};
  delete env.GENTLE_GRAPH_JIT_PROFILE;
  env.GITHUB_ACTIONS=String(ci);
  const run=spawnSync(process.execPath,[...preload,"scripts/bench-jit.mjs","800","1","--check"],{
    cwd:fileURLToPath(new URL("../",import.meta.url)),env,encoding:"utf8",windowsHide:true,
  });
  assert.ifError(run.error);
  assert.equal(run.stderr,"");
  const output=JSON.parse(run.stdout);
  assert.equal(run.status,Object.values(output.summary).every((x:any)=>x.pass)?0:1);
  return output;
}

it("keeps the JIT gate series unprofiled and emits separate phase diagnostics on request",()=>{
  const plain=sample(false), profiled=sample(true);
  assert.deepEqual(Object.keys(plain),["count","node","platform","runs","summary"]);
  for(const gate of [plain,profiled]){
    assert.equal(gate.count,800);
    assert.equal(gate.runs.length,1);
    assert.deepEqual(Object.keys(gate.runs[0]),["indexed","coldGuideMs","architectureMs","pythonMsPerFile"]);
    assert.deepEqual(Object.values(gate.summary).map((x:any)=>x.limit),[150,15,2]);
    for(const key of ["coldGuideMs","architectureMs","pythonMsPerFile"]){
      assert.equal(gate.summary[key].p95,gate.runs[0][key]);
      assert.equal(gate.summary[key].pass,gate.runs[0][key]<gate.summary[key].limit);
    }
  }
  assert.equal(profiled.phaseProfile.mode,"separate-replay");
  assert.equal(profiled.phaseProfile.error,undefined,profiled.phaseProfile.error);
  assert.equal(profiled.phaseProfile.samples.length,1);
  const diagnostic=profiled.phaseProfile.samples[0];
  assert.equal(diagnostic.indexed,profiled.runs[0].indexed);
  const phases=Object.entries(diagnostic.phases) as [string,{count:number;ms:number;selfMs:number}][];
  for(const prefix of ["guide","arch","format"]){
    assert.equal(diagnostic.phases[prefix]?.count,1,prefix);
  }
  for(const label of ["inventory","classify","detectArchitecture","rankGuidePaths","parse","svelteConvention","writeProfile"]){
    assert.ok(phases.some(([name])=>name.endsWith(`/${label}`)),label);
  }
  for(const key of ["readdirSync","statSync","lstatSync"]){
    assert.equal(diagnostic.fsCalls[key],phases.filter(([name])=>name.endsWith(`/${key}`)).reduce((sum,[,x])=>sum+x.count,0));
  }
  assert.ok(diagnostic.gitTrace.some((entry:{command:string;ms:number})=>entry.command==="status" && entry.ms>0));
  for(const [name,p] of phases){
    assert.ok(p.count>0 && Number.isFinite(p.ms) && p.ms>=p.selfMs && p.selfMs>=0,name);
  }
});

for(const [label,operation,expectedSamples] of [["setup","mkdtempSync",0],["cleanup","rmSync",1]] as const){
  it(`reports the original gate even when diagnostic trace ${label} fails`,()=>{
    const shim=`import fs from 'node:fs';
const operation=${JSON.stringify(operation)}, original=fs[operation];
fs[operation]=function(file,...args){
  if(String(file).includes('gentle-jit-trace-')){
    if(operation==='rmSync')original.call(this,file,...args);
    throw Error('fixture trace ${label} failure');
  }
  return original.call(this,file,...args);
};`;
    const result=sample(true,["--import",`data:text/javascript,${encodeURIComponent(shim)}`]);
    assert.equal(result.runs.length,1);
    for(const key of ["coldGuideMs","architectureMs","pythonMsPerFile"]){
      assert.equal(result.summary[key].p95,result.runs[0][key]);
    }
    assert.equal(result.phaseProfile.samples.length,expectedSamples);
    assert.match(result.phaseProfile.error,new RegExp(`fixture trace ${label} failure`));
  });
}
