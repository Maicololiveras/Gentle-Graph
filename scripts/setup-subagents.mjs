import {parseArgs} from 'node:util';
import {installSubagentOverlay} from '../lib/subagent-overlay.mjs';

try {
  const {values} = parseArgs({options:{'config-home':{type:'string'},force:{type:'boolean'},help:{type:'boolean'}}});
  if (values.help) {
    console.log('Usage: node scripts/setup-subagents.mjs [--config-home <dir>] [--force]');
  } else {
    if (values['config-home'] === '') throw new Error('--config-home requires a directory');
    const file = installSubagentOverlay({configHome:values['config-home'], force:values.force});
    console.log(`Subagent overlay: ${file}`);
  }
} catch (error) {
  console.error(error.message); process.exitCode = 1;
}
