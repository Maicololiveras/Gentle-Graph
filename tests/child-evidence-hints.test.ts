import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {it} from 'node:test';
import extension from '../extensions/gentle-graph.ts';
import {packEvidence} from '../lib/gentle-graph/task-evidence.ts';

it('keeps verify recovery tools when worker evidence has no fresh read coordinates', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),'child-hints-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const git=(...args:string[])=>execFileSync('git',args,{cwd});
  git('init','-q');
  for (const file of ['a.ts','a.test.ts']) fs.writeFileSync(path.join(cwd,file),'export const a = 1;');
  git('add','.'); git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture');
  const old=process.env.GENTLE_PI_AGENTS_CHILD;
  process.env.GENTLE_PI_AGENTS_CHILD='1';
  t.after(()=>{if(old===undefined)delete process.env.GENTLE_PI_AGENTS_CHILD;else process.env.GENTLE_PI_AGENTS_CHILD=old;});
  type Hook=(event:{prompt:string;systemPromptOptions:{selectedTools:string[];appendSystemPrompt:string}},ctx:{cwd:string})=>Promise<void>;
  let hook!:Hook;
  extension({registerTool(){},on(name:string,fn:Hook){if(name==='before_agent_start')hook=fn;}} as unknown as Parameters<typeof extension>[0]);
  const prompt=async(block:string,role:'worker'|'verify',guard=false)=>{
    const options={selectedTools:['read','codemode','graph_inspect','graph_impact',...(role==='worker'?['graph_guide']:[]),...(guard?['graph_guard_diff']:[])],appendSystemPrompt:''};
    await hook({prompt:block,systemPromptOptions:options},{cwd}); return options.appendSystemPrompt;
  };
  const text='a.ts a L1-1 test a.test.ts';
  const normal=await packEvidence(cwd,text,1199);
  const reduced=await packEvidence(cwd,text,Buffer.byteLength(normal)-1);
  const read='Use read a.ts offset=1 limit=1', test='Related test candidate a.test.ts';
  const hints='Use tools.graph_inspect via codemode. Use tools.graph_impact via codemode.';
  for (const role of ['worker','verify'] as const) {
    assert.equal(await prompt(normal,role),read+'\n'+test);
    assert.equal(await prompt(reduced,role),read);
  }
  const guard='tools.graph_guard_diff({paths}) for known task files, otherwise tools.graph_guard_diff({})';
  await t.test('Verify advertises the guard without an envelope',async()=>{
    assert.equal(await prompt('', 'verify', true), guard+'\n\n'+hints);
  });
  await t.test('Verify advertises the guard with a valid envelope',async()=>{
    assert.equal(await prompt(normal, 'verify', true), guard+'\n\n'+read+'\n'+test);
  });
  assert.equal(await prompt('', 'verify'), hints);
  const mixed=await packEvidence(cwd,[text,'a.test.ts a L1-1'].join('\n'),1199);
  fs.appendFileSync(path.join(cwd,'a.ts'),' // worker edit');
  assert.equal(await prompt(mixed,'verify'),['Revalidate a.ts',test,'Use read a.test.ts offset=1 limit=1','',hints].join('\n'));
  assert.equal(await prompt(normal,'verify'),'Revalidate a.ts\n'+test+'\n\n'+hints);
  assert.equal(await prompt(reduced,'verify'),'Revalidate a.ts\n\n'+hints);
});
