import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {it} from 'node:test';
import {formatGuide} from '../lib/gentle-graph/format.ts';
import {graphGuide} from '../lib/gentle-graph/index.ts';
import replays from './fixtures/guide-owner-replays.json' with {type:'json'};

// Minimal source reconstructions of the roles visible in the archived rows.
// The original Gentle Shell worktrees are not runtime inputs to this suite.
const overlay = {
  'lib/agents-config.ts': `import {loadToolOverlays, applyToolOverlay} from './agent-tool-overlay.ts';
export function discoverAgentsIn(global: string, project: string) {
  const overrides = loadToolOverlays(global, project);
  return applyToolOverlay(overrides);
}`,
  'lib/agent-tool-overlay.ts': `export function isAgentToolConfiguration(value: unknown) {
  return typeof value === 'string';
}
export function loadToolOverlays(global: string, project: string) {
  const scopes = [global, project];
  const warnings: string[] = [];
  const tools = scopes.filter(isAgentToolConfiguration);
  if (!tools.length) warnings.push('unknown agent');
  return {tools, warnings};
}
export function applyToolOverlay(value: ReturnType<typeof loadToolOverlays>) {
  return [...value.tools];
}`,
  'extensions/gentle-agents.ts': `export function agentResultPreview(result: string) { return result.slice(0, 40); }`,
  'tests/agent-tool-overlay.test.ts': `import {loadToolOverlays, applyToolOverlay} from '../lib/agent-tool-overlay.ts';
// Scope order and warnings belong to the loader and application.
it('loads global/project tool overrides and applies them per agent', () => {
  const settings = loadToolOverlays('global', 'project');
  assert.deepEqual(applyToolOverlay(settings), ['global', 'project']);
  const rejected = loadToolOverlays();
  assert.deepEqual(rejected.warnings, ['unknown agent']);
});`,
};
const rpc = {
  'extensions/gentle-desktop-rpc.ts': `import {DesktopUsageBridge} from '../lib/desktop-usage-service.ts';
export function desktopRpc() {
  return new DesktopUsageBridge();
}`,
  'lib/desktop-usage-service.ts': `import {readSubscriptionUsage, readSubscriptionUsageSummary, triggerSubscriptionUsageRefresh} from './desktop-rpc-usage.ts';
export class DesktopUsageBridge {
  handle(method: string, request: unknown) {
    const context = {request};
    if (!method) return null;
    if (method === 'get_subscription_usage') return readSubscriptionUsage(context);
    if (method === 'trigger_subscription_usage_refresh') return triggerSubscriptionUsageRefresh(context);
    if (method === 'get_subscription_usage_summary') return readSubscriptionUsageSummary(context);
    return null;
  }
}`,
  'lib/desktop-rpc-usage.ts': `export const DESKTOP_USAGE_METHODS = [
  'get_subscription_usage',
  'get_subscription_usage_summary',
  'trigger_subscription_usage_refresh',
];
export function isRefreshableUsageProvider(provider: unknown) { return Boolean(provider); }
export function isDesktopUsageServiceShape(service: unknown) { return Boolean(service); }
export function readSubscriptionUsage(context: unknown) {
  const provider = {context};
  if (!isRefreshableUsageProvider(provider)) return null;
  return {...provider, detailed: true};
}
export function readSubscriptionUsageSummary(context: unknown) { return {context}; }
export function triggerSubscriptionUsageRefresh(context: unknown) { return Boolean(context); }`,
  'tests/desktop-usage-service.test.ts': `import {DesktopUsageBridge} from '../lib/desktop-usage-service.ts';
describe('detailed usage and refresh', () => {
  it('dispatches the detailed usage read', () => {
    new DesktopUsageBridge().handle('get_subscription_usage', {});
  });
  it('dispatches refresh', () => {
    bridge.handle('trigger_subscription_usage_refresh', {});
  });
});
it('dispatches the summary read', () => {
  bridge.handle('get_subscription_usage_summary', {});
});`,
  'tests/desktop-rpc-usage.test.ts': `import {DESKTOP_USAGE_METHODS} from '../lib/desktop-rpc-usage.ts';
// Public method discovery is a separate contract from service dispatch.
describe('DESKTOP_USAGE_METHODS', () => {
  it('advertises detailed read', () => {
    assert.ok(DESKTOP_USAGE_METHODS.includes('get_subscription_usage'));
  });
  it('advertises summary and refresh', () => {
    assert.ok(DESKTOP_USAGE_METHODS.includes('get_subscription_usage_summary'));
    assert.ok(DESKTOP_USAGE_METHODS.includes('trigger_subscription_usage_refresh'));
  });
  // The suite is the smallest block covering the requested contract.
});`,
};

assert.equal(replays.length,13);
for (const row of replays) it(`owner replay ${row.profile}/${row.round} ${row.file}:${row.line}`,t=>{
  const projectRoot=fs.mkdtempSync(path.join(os.tmpdir(),'guide-owner-replay-'));
  t.after(()=>fs.rmSync(projectRoot,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  for(const [file,source] of Object.entries(row.profile==='default'?overlay:rpc)){
    const target=path.join(projectRoot,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,source);
  }
  const [file,symbol,test,start,end,evidence]=row.expected;
  const guide=graphGuide(row.intent,{projectRoot});
  const result=formatGuide(guide);
  const primary=guide.recommendedModules[0];
  assert.equal(primary.file,file,result);
  assert.equal(primary.range?.symbol,symbol,result);
  assert.equal(primary.associatedTest,test,result);
  // The unbound bridge in the replay cannot prove summary or combined dispatch.
  const exact=start!==null && end!==null;
  assert.deepEqual(primary.testRange && [primary.testRange.start,primary.testRange.end],exact?[start,end]:undefined,result);
  assert.ok(result.split('\n')[0].endsWith(`test ${test}${exact?` L${start}-${end}`:''}`),result);
  assert.ok(result.split('\n')[0].includes(String(evidence)),result);
  if(row.profile==='default'){
    assert.ok(guide.recommendedModules.slice(0,3).some(m=>m.range?.symbol==='discoverAgentsIn'),result);
  }
  assert.ok(result.split('\n').includes('read('+JSON.stringify({path:file,offset:primary.range.start,limit:primary.range.end-primary.range.start+1})+')'),result);
  assert.ok(Buffer.byteLength(result)<=1199,result);
});
