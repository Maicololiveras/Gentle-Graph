import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const cli = fileURLToPath(new URL('../scripts/setup-subagents.mjs', import.meta.url));
const rules = JSON.parse(fs.readFileSync(new URL('../.pi/gentle-ai/tools.json', import.meta.url), 'utf8'));
const overlay = {
  'gentle-ai-explore': rules['gentle-ai-explore'],
  'gentle-ai-worker': rules['gentle-ai-worker'],
  'gentle-ai-verify': rules['gentle-ai-verify'],
};
function fixture(t: {after(fn: () => void): void}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-setup-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const env = {...process.env, HOME:dir, USERPROFILE:dir, GENTLE_PI_CONFIG_HOME:'', GENTLE_SHELL_PREFIX:'', GENTLE_SHELL_CONFIG_HOME:''};
  const run = (...args: string[]) => spawnSync(process.execPath, [cli,...args], {env, encoding:'utf8'});
  const target = (home: string) => path.join(home,'agent-overlays.d','gentle-graph.json');
  const check = (home: string, ...args: string[]) => {const r=run(...args); assert.equal(r.status,0,r.stderr); assert.deepEqual(JSON.parse(fs.readFileSync(target(home),'utf8')),overlay);};
  return {dir,env,target,run,check};
}

test('standalone: default, absolute launcher marker, configured home and explicit override', t => {
  const {dir,env,check}=fixture(t);
  env.GENTLE_SHELL_CONFIG_HOME='relative'; check(path.join(dir,'.pi','gentle-ai'));
  env.GENTLE_SHELL_CONFIG_HOME=path.join(dir,'launcher'); check(env.GENTLE_SHELL_CONFIG_HOME);
  env.GENTLE_PI_CONFIG_HOME=path.join(dir,'configured'); check(env.GENTLE_PI_CONFIG_HOME);
  check(dir,'--config-home',dir);
});
test('bundled config wins over standalone overrides only for a valid installation', t => {
  const {dir,env,check}=fixture(t); const version='5.1.0';
  env.GENTLE_SHELL_PREFIX=dir; env.GENTLE_PI_CONFIG_HOME=path.join(dir,'configured'); check(env.GENTLE_PI_CONFIG_HOME);
  const release=path.join(dir,'versions',version); fs.mkdirSync(path.join(release,'node_modules','gentle-pi'),{recursive:true});
  fs.writeFileSync(path.join(release,'.gentle-shell-version'),version+'\n');
  if(process.platform==='win32') fs.writeFileSync(path.join(dir,'current'),version+'\n');
  else fs.symlinkSync('versions/'+version,path.join(dir,'current'));
  check(path.join(dir,'config','gentle-ai'));
});
test('identical installation preserves modification time', t => {
  const {dir,target,check}=fixture(t); check(dir,'--config-home',dir);
  fs.utimesSync(target(dir),1,1); check(dir,'--config-home',dir); assert.equal(fs.statSync(target(dir)).mtimeMs,1000);
});
test('custom overlay is preserved unless explicitly forced', t => {
  const {dir,target,run,check}=fixture(t); fs.mkdirSync(path.dirname(target(dir))); fs.writeFileSync(target(dir),'custom');
  const r=run('--config-home',dir); assert.equal(r.status,1); assert.match(r.stderr,/--force/); assert.equal(fs.readFileSync(target(dir),'utf8'),'custom');
  check(dir,'--config-home',dir,'--force');
});

test('loading the package extension provisions child tools and respects an existing overlay', async t => {
  const {dir,target}=fixture(t);
  const previousHome=process.env.GENTLE_PI_CONFIG_HOME;
  const previousPrefix=process.env.GENTLE_SHELL_PREFIX;
  process.env.GENTLE_PI_CONFIG_HOME=dir;
  delete process.env.GENTLE_SHELL_PREFIX;
  t.after(() => {
    if (previousHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
    else process.env.GENTLE_PI_CONFIG_HOME=previousHome;
    if (previousPrefix !== undefined) process.env.GENTLE_SHELL_PREFIX=previousPrefix;
  });
  const {default:register}=await import('../extensions/gentle-graph.ts');
  const host={registerTool() {}, on() {}} as unknown as Parameters<typeof register>[0];
  register(host);
  assert.deepEqual(JSON.parse(fs.readFileSync(target(dir),'utf8')),overlay);
  fs.writeFileSync(target(dir),'{}');
  register(host);
  assert.equal(fs.readFileSync(target(dir),'utf8'),'{}');
});
