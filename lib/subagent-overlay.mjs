import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';

const loadHost = createRequire(import.meta.url);

// Outside the Shell process, identify its bundle via the launcher's current release.
function bundledHome(prefix) {
  if (!prefix || !path.isAbsolute(prefix)) return;
  const current = path.join(prefix, 'current');
  try {
    const id = process.platform === 'win32' ? fs.readFileSync(current, 'utf8').match(/^([\w.\-]+)\n$/)?.[1]
      : fs.readlinkSync(current).match(/^versions\/([^/]+)$/)?.[1];
    if (!id || !/^[0-9A-Za-z][0-9A-Za-z.\-]*$/.test(id) || id.includes('..')) return;
    const release = path.join(prefix, 'versions', id);
    if (fs.readFileSync(path.join(release, '.gentle-shell-version'), 'utf8') !== id + '\n') return;
    if (fs.statSync(path.join(release, 'node_modules', 'gentle-pi')).isDirectory()) return path.join(prefix,'config','gentle-ai');
  } catch (error) {
    if (!['ENOENT','ENOTDIR','EINVAL'].includes(error.code)) throw error;
  }
}

// Resolve against the extension that registered the live dispatch tool. An
// installed copy elsewhere on disk cannot identify this session's host.
export function activeShellConfigHome(tools) {
  const info = tools.find(tool => tool.name === 'subagent_run')?.sourceInfo;
  if (info?.scope !== 'user' || info.origin !== 'package') return;
  const source = info.path;
  if (!source || !path.isAbsolute(source) || path.basename(source) !== 'gentle-agents.ts') return;
  const extensions = path.dirname(source);
  if (path.basename(extensions) !== 'extensions') return;
  const root = path.dirname(extensions);
  if (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name !== 'gentle-pi') return;
  const runtime = loadHost(path.join(root, 'runtime', 'gentle-shell-bundled.mjs'));
  return runtime.resolveGentlePiConfigHome(process.env, os.homedir());
}

function validateAutomaticHome(home) {
  if (!home || !path.isAbsolute(home) || home.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..') ||
      path.resolve(home) === path.parse(home).root) return false;
  if (process.platform === 'win32' && !path.win32.parse(home).root.match(/^(?:[a-z]:|\\\\[^\\]+\\[^\\]+)\\$/i)) return false;
  for (let dir = path.resolve(home); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const stat = fs.lstatSync(dir, {throwIfNoEntry:false});
    if (stat && !stat.isDirectory()) throw new Error(`Invalid config directory: ${dir}`);
  }
  return true;
}

export function installSubagentOverlay({configHome, force = false, automatic = false} = {}) {
  if (automatic && !validateAutomaticHome(configHome)) return;
  const env = process.env;
  const home = configHome ?? (bundledHome(env.GENTLE_SHELL_PREFIX) || env.GENTLE_PI_CONFIG_HOME ||
    (env.GENTLE_SHELL_CONFIG_HOME && path.isAbsolute(env.GENTLE_SHELL_CONFIG_HOME) && env.GENTLE_SHELL_CONFIG_HOME) || path.join(os.homedir(),'.pi','gentle-ai'));
  const dir = path.resolve(home, 'agent-overlays.d');
  const file = path.join(dir, 'gentle-graph.json');
  fs.mkdirSync(dir, {recursive:true});
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`Refusing linked overlay directory: ${dir}`);
  const existing = fs.lstatSync(file, {throwIfNoEntry:false});
  if (existing && !existing.isFile()) throw new Error(`Not a regular file: ${file}`);
  if (existing && automatic) return file;

  const rules = JSON.parse(fs.readFileSync(new URL('../.pi/gentle-ai/tools.json', import.meta.url), 'utf8'));
  const agents = ['gentle-ai-explore', 'gentle-ai-worker', 'gentle-ai-verify'];
  const overlay = Buffer.from(JSON.stringify(Object.fromEntries(agents.map(name => [name, rules[name]])), null, 2) + '\n');
  if (existing) {
    if (fs.readFileSync(file).equals(overlay)) return file;
    if (!force) throw new Error(`Customized overlay preserved: ${file}. Use --force to replace it.`);
  }

  const tmp = fs.mkdtempSync(path.join(dir, '.gentle-graph-'));
  try {
    const next = path.join(tmp, 'overlay');
    fs.writeFileSync(next, overlay);
    if (existing && force) fs.renameSync(next, file);
    else {
      try { fs.linkSync(next, file); }
      catch (error) {
        if (error.code !== 'EEXIST' || !fs.lstatSync(file).isFile()) throw error;
        if (!automatic && !fs.readFileSync(file).equals(overlay)) throw new Error(`Customized overlay preserved: ${file}. Use --force to replace it.`);
      }
    }
  } finally {
    fs.rmSync(tmp, {recursive:true, force:true});
  }
  return file;
}
