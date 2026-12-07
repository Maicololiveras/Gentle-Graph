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
  fs.mkdirSync(path.join(agent, 'agents'), {recursive:true});
  fs.copyFileSync(path.join(host, 'assets/agents/gentle-ai-explore.md'), path.join(agent, 'agents/gentle-ai-explore.md'));
  fs.writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({packages:[{source:host,extensions:['extensions/**','!extensions/pi-pretty.ts']},root]}));
  // A valid release pointer can belong to a different installation.
  const prefix = path.join(home, 'other-shell');
  const release = path.join(prefix, 'versions', '1.0.0');
  fs.mkdirSync(path.join(release, 'node_modules', 'gentle-pi'), {recursive:true});
  fs.writeFileSync(path.join(release, '.gentle-shell-version'), '1.0.0\n');
  if (process.platform === 'win32') fs.writeFileSync(path.join(prefix, 'current'), '1.0.0\n');
  else fs.symlinkSync('versions/1.0.0', path.join(prefix, 'current'));
  const configHome = path.join(home, 'active-config');
  provisionProfile(configHome, defaultRoute);
  const profiles = path.join(configHome, 'profiles.json');
  const originalProfiles = fs.readFileSync(profiles);
  const overlay = path.join(configHome, 'agent-overlays.d/gentle-graph.json');
  assert.equal(fs.existsSync(overlay), false);
  let firstOverlay;
  for (const project of ['billing', 'catalog']) {
    const cwd = path.join(home, project);
    const folder = path.join(home, project + '-evidence');
    fs.mkdirSync(cwd);
    fs.mkdirSync(folder);
    const source = project + '-agent-tool-overlay.ts';
    fs.copyFileSync(path.join(host, 'lib/agent-tool-overlay.ts'), path.join(cwd, source));
    const git = (...args) => execFileSync('git', args, {cwd, encoding:'utf8'}).trim();
    git('init', '--quiet');
    git('add', source);
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','--quiet','-m', project);
    const revision = git('rev-parse', 'HEAD');
    const env = armEnvironment({cwd, home, agent, profile:'delegated', arm:'C', folder, cleanupCheck:true});
    Object.assign(env, {
      GENTLE_SHELL_PREFIX:prefix, GENTLE_PI_CONFIG_HOME:configHome,
      GENTLE_ABC_PROBE:'1', GENTLE_ABC_CONTROL_ROLE:'explore'
    });
    fs.mkdirSync(env.TEMP, {recursive:true});
    const args = ['--mode','rpc','--no-session','--model',defaultRoute.model,'--thinking',defaultRoute.thinking,
      '-e',path.join(root,'scripts/bench-shell/abc-capture.mjs')];
    const log = path.join(folder, 'session.log');
    const code = await runPi(cli,args,cwd,env,log,{access:'offline-test',expires:Date.now()+120000},true);
    assert.equal(code, 0, fs.readFileSync(log,'utf8'));
    const block = fs.readFileSync(path.join(folder,'control-context.txt'),'utf8');
    const evidence = JSON.parse(block.replace(/^GG-EVIDENCE\/1 /, ''));
    assert.equal(evidence.revision, revision);
    assert.ok(evidence.entries.some(entry => entry.file === source));
    assert.ok(JSON.parse(fs.readFileSync(path.join(folder,'control-explore.json'),'utf8')).passed);
    assert.equal(git('diff', '--name-only', 'HEAD'), '');
    assert.equal(fs.existsSync(path.join(cwd,'.pi','gentle-ai','tools.json')), false);
    const stat = fs.statSync(overlay, {bigint:true});
    const currentOverlay = [stat.ino, stat.mtimeNs, fs.readFileSync(overlay)];
    if (firstOverlay) assert.deepEqual(currentOverlay, firstOverlay);
    else firstOverlay = currentOverlay;
    assert.deepEqual(fs.readFileSync(profiles), originalProfiles);
  }
  assert.equal(fs.existsSync(path.join(prefix, 'config', 'gentle-ai', 'agent-overlays.d')), false);
} finally {
  fs.rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
