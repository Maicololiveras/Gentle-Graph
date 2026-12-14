import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const cli = fileURLToPath(new URL('../scripts/setup-subagents.mjs', import.meta.url));
const rules = JSON.parse(fs.readFileSync(new URL('../.pi/gentle-ai/tools.json', import.meta.url), 'utf8'));
const overlay = rules;
test('development overlay only grants tools to canonical Shell agents', () => {
  assert.deepEqual(Object.keys(overlay).sort(), ['gentle-ai-explore','gentle-ai-verify','gentle-ai-worker']);
});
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

test('automatic setup writes only the active host home and tolerates an unusable directory', async t => {
  const {dir,target}=fixture(t);
  const {default:register}=await import('../extensions/gentle-graph.ts');
  const hostRoot=path.join(dir,'host');
  fs.mkdirSync(path.join(hostRoot,'runtime'),{recursive:true});
  fs.writeFileSync(path.join(hostRoot,'package.json'),'{"name":"gentle-pi"}');
  const configHome=path.join(dir,'active');
  fs.writeFileSync(path.join(hostRoot,'runtime/gentle-shell-bundled.mjs'),
    'export const resolveGentlePiConfigHome = () => '+JSON.stringify(configHome));
  const dispatch={name:'subagent_run',sourceInfo:{scope:'user',origin:'package',path:path.join(hostRoot,'extensions','gentle-agents.ts')}};
  const registered:string[]=[];
  let start:() => void;
  let tools:typeof dispatch[]=[];
  register({
    on(event,handler){if(event==='session_start') start=handler;},
    registerTool(tool){registered.push(tool.name);},
    getAllTools(){return tools;},
  } as unknown as Parameters<typeof register>[0]);
  start();
  assert.equal(fs.existsSync(configHome),false);
  tools=[dispatch];
  start();
  assert.deepEqual(JSON.parse(fs.readFileSync(target(configHome),'utf8')),overlay);
  fs.writeFileSync(target(configHome),'{}');
  start();
  assert.equal(fs.readFileSync(target(configHome),'utf8'),'{}');
  fs.rmSync(configHome,{recursive:true});
  t.mock.method(fs,'mkdirSync',()=>{throw Object.assign(new Error('Permission denied'),{code:'EACCES'});});
  const warning=t.mock.method(console,'warn',()=>{});
  start();
  assert.equal(warning.mock.callCount(),1);
  assert.ok(registered.includes('graph_guide') && registered.includes('graph_inspect'));
});

test('automatic provisioning rejects relative and traversing homes before mkdir', async t => {
  const {dir}=fixture(t);
  const {installSubagentOverlay}=await import('../lib/subagent-overlay.mjs');
  for (const configHome of ['relative-home',dir+path.sep+'absent'+path.sep+'..'+path.sep+'target']) {
    installSubagentOverlay({configHome,automatic:true});
  }
  assert.deepEqual(fs.readdirSync(dir),[]);
});
