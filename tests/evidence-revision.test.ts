import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {it} from 'node:test';
import {packEvidence} from '../lib/gentle-graph/task-evidence.ts';

it('packs the verified HEAD of each worktree without requiring git on a warm repeat', t=>{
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
  const repeat=(cwd:string)=>{
    const expected=git(cwd,'rev-parse','--verify','HEAD');assert.equal(revision(pack(cwd)),expected);
    try{process.env.PATH=dir;assert.equal(revision(pack(cwd)),expected);}finally{process.env.PATH=original;}
  };
  repeat(root);repeat(child);
  git(root,'pack-refs','--all','--prune');repeat(root);
  git(child,'switch','-qc','linked-test');repeat(child);
  const nested=path.join(child,'src');fs.mkdirSync(nested);fs.copyFileSync(path.join(child,'a.ts'),path.join(nested,'a.ts'));
  assert.equal(revision(pack(nested)),git(child,'rev-parse','HEAD'),'Git fallback for a subdirectory');
});
