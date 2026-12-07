// Exercise the installed host's real subagent_run transport without a model request.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {armEnvironment} from './bench-shell/abc.mjs';
import {runPi} from './bench-shell/abc-auth.mjs';
import {defaultRoute} from './bench-shell/abc-loadout.mjs';
import {provisionProfile} from './bench-shell/delegated/profile.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const host = fs.realpathSync(process.argv[2]);
const cli = path.join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js');
const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'graph-session-'));
try {
  const agent = path.join(home, 'agent');
  const cwd = path.join(home, 'gp-p');
  fs.mkdirSync(cwd);
  fs.copyFileSync(path.join(host, 'lib/agent-tool-overlay.ts'), path.join(cwd, 'agent-tool-overlay.ts'));
  for (const args of [['init','--quiet'], ['add','agent-tool-overlay.ts'], ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','--quiet','-m','Fixture']]) {
    execFileSync('git', args, {cwd});
  }
  fs.mkdirSync(path.join(agent, 'agents'), {recursive:true});
  fs.copyFileSync(path.join(host, 'assets/agents/gentle-ai-explore.md'), path.join(agent, 'agents/gentle-ai-explore.md'));
  fs.writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({packages:[{source:host,extensions:['extensions/**','!extensions/pi-pretty.ts']},root]}));
  const env = armEnvironment({cwd, home, agent, profile:'delegated', arm:'C', folder:home, cleanupCheck:true});
  // A valid release pointer can belong to a different installation.
  const prefix = path.join(home, 'other-shell');
  const release = path.join(prefix, 'versions', '1.0.0');
  fs.mkdirSync(path.join(release, 'node_modules', 'gentle-pi'), {recursive:true});
  fs.writeFileSync(path.join(release, '.gentle-shell-version'), '1.0.0\n');
  if (process.platform === 'win32') fs.writeFileSync(path.join(prefix, 'current'), '1.0.0\n');
  else fs.symlinkSync('versions/1.0.0', path.join(prefix, 'current'));
  env.GENTLE_SHELL_PREFIX = prefix;
  env.GENTLE_PI_CONFIG_HOME = path.join(home, 'active-config');
  fs.mkdirSync(env.TEMP, {recursive:true});
  provisionProfile(env.GENTLE_PI_CONFIG_HOME, defaultRoute);
  const overlay = path.join(env.GENTLE_PI_CONFIG_HOME, 'agent-overlays.d/gentle-graph.json');
  assert.equal(fs.existsSync(overlay), false);
  Object.assign(env, {GENTLE_ABC_PROBE:'1', GENTLE_ABC_CONTROL_ROLE:'explore'});
  const args = ['--mode','rpc','--no-session','--model',defaultRoute.model,'--thinking',defaultRoute.thinking,'-e',path.join(root,'scripts/bench-shell/abc-capture.mjs')];
  const log = path.join(home,'session.log');
  const code = await runPi(cli,args,cwd,env,log,{access:'offline-test',expires:Date.now()+120000},true);
  assert.equal(code,0,fs.readFileSync(log,'utf8'));
  assert.ok(fs.existsSync(overlay));
  assert.equal(fs.existsSync(path.join(prefix, 'config', 'gentle-ai', 'agent-overlays.d')), false);
  assert.match(fs.readFileSync(path.join(home,'control-context.txt'),'utf8'),/agent-tool-overlay\.ts/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(home,'control-explore.json'),'utf8')).passed);
} finally {
  fs.rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
