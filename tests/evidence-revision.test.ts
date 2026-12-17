import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {it} from 'node:test';
import {packEvidence} from '../lib/gentle-graph/task-evidence.ts';

it('packs the verified HEAD of each worktree without requiring git on a warm repeat', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'evidence-head-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,'repo'), child=path.join(dir,'linked');fs.mkdirSync(root);
  const git=(cwd:string,...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const pack=(cwd:string)=>packEvidence(cwd,'a.ts a L1-1');
  const revision=(block:string)=>JSON.parse(block.slice('GG-EVIDENCE/1 '.length)).revision;
  git(root,'init','-q');fs.writeFileSync(path.join(root,'a.ts'),'export const a = 1;');git(root,'add','.');
  const commit=(msg:string)=>git(root,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm',msg);
  commit('first');git(root,'worktree','add','-q','--detach',child,'HEAD');
  fs.appendFileSync(path.join(root,'a.ts'),'\n');git(root,'add','.');commit('second');
  const original=process.env.PATH!;
  const repeat=async (cwd:string)=>{
    const expected=git(cwd,'rev-parse','--verify','HEAD');assert.equal(revision(await pack(cwd)),expected);
    try{process.env.PATH=dir;assert.equal(revision(await pack(cwd)),expected);}finally{process.env.PATH=original;}
  };
  await repeat(root);await repeat(child);
  const mainHead=git(root,'rev-parse','HEAD');
  try{process.env.PATH=dir;assert.equal(revision(await pack(root)),mainHead);}finally{process.env.PATH=original;}
  // A shared checkout requiring an explicit Git trust exception must consult
  // current policy on every pack, unlike the ordinary owned checkout above.
  const overrides={GIT_TEST_ASSUME_DIFFERENT_OWNER:'1',GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'safe.directory',GIT_CONFIG_VALUE_0:'*'};
  const saved=Object.fromEntries(Object.keys(overrides).map(key=>[key,process.env[key]]));
  try{
    Object.assign(process.env,overrides);
    assert.equal(revision(await pack(child)),git(child,'rev-parse','HEAD'));
    process.env.PATH=dir;
    assert.equal(await pack(child),'');
  }finally{
    process.env.PATH=original;
    for(const [key,value] of Object.entries(saved))if(value===undefined)delete process.env[key];else process.env[key]=value;
  }
  git(root,'pack-refs','--all','--prune');await repeat(root);
  git(child,'switch','-qc','linked-test');await repeat(child);
  const nested=path.join(child,'src');fs.mkdirSync(nested);fs.copyFileSync(path.join(child,'a.ts'),path.join(nested,'a.ts'));
  assert.equal(revision(await pack(nested)),git(child,'rev-parse','HEAD'),'Git fallback for a subdirectory');
});

it("separates guide, inspect and impact across revisions through warm repeats and rejects stale handoff", async t=>{
  const {closeQuerySessions,sessionQueryDetails}=await import("../lib/gentle-graph/query-session.ts");
  const {receiveEvidence}=await import("../lib/gentle-graph/task-evidence.ts");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"graph-two-revisions-"));
  t.after(async()=>{await closeQuerySessions();fs.rmSync(dir,{force:true,recursive:true});});
  const main=path.join(dir,"main"),previous=path.join(dir,"previous"),archive=path.join(dir,"archive");
  fs.mkdirSync(main);fs.mkdirSync(archive);
  const git=(cwd:string,...args:string[])=>execFileSync("git",args,{cwd,encoding:"utf8",windowsHide:true}).trim();
  git(main,"init","-q");
  const commit=(name:string)=>{git(main,"add",".");git(main,"-c","user.name=Test","-c","user.email=t@example.invalid","commit","-qm",name);};
  const write=(root:string,name:string,str:string)=>fs.writeFileSync(path.join(root,name),str);
  write(main,"billing.ts","export function calculateInvoice() { return 11; }");
  write(main,"service.ts","import {calculateInvoice} from './billing.ts';\nexport function legacyConsumer() {return calculateInvoice();}\n");
  commit("legacy");
  git(main,"worktree","add","-q","--detach",previous,"HEAD");
  write(main,"billing.ts","// reviewed revision\nexport function calculateInvoice() { return 22; }");
  write(main,"service.ts","import {calculateInvoice} from './billing.ts';\nexport function currentConsumer() {return calculateInvoice();}\n");
  commit("current");
  for(const [root,consumer,other,line] of [[main,"currentConsumer","legacyConsumer",2],[previous,"legacyConsumer","currentConsumer",1]] as const){
    const head=git(root,"rev-parse","HEAD");
    for(const kind of ["guide","inspect","impact"] as const){
      const query={kind,root,term:kind==="guide"?"billing calculateInvoice":"calculateInvoice"};
      const first=await sessionQueryDetails(query),next=await sessionQueryDetails(query);
      for(const reply of [first,next]){
        assert.equal(reply.trace.checkout?.kind==="branch"|| reply.trace.checkout?.kind==="detached"?reply.trace.checkout.head:undefined,head);
        assert.match(reply.text,/billing\.ts|calculateInvoice/);
        assert.doesNotMatch(reply.text,new RegExp(other));
        if(kind!=="guide")assert.match(reply.text,new RegExp(consumer));
        if(kind==="inspect")assert.match(reply.text,new RegExp(`billing\\.ts:${line}`));
      }
    }
  }
  const evidence=await packEvidence(previous,"billing.ts calculateInvoice L1-1");
  const prompt="Review invoice\n\n## Context\n"+evidence;
  assert.match(receiveEvidence(main,prompt),/Revalidate billing\.ts/);
  fs.copyFileSync(path.join(previous,"billing.ts"),path.join(archive,"billing.ts"));
  const result=await sessionQueryDetails({kind:"inspect",root:archive,term:"calculateInvoice"});
  assert.deepEqual(result.trace.checkout,{kind:"no-git"});
  assert.equal(await packEvidence(archive,"billing.ts calculateInvoice L1-1"),"");
});
