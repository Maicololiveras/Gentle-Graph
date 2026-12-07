import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

export function installSubagentOverlay({configHome, force = false, automatic = false} = {}) {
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
