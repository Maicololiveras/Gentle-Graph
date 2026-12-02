import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {it} from 'node:test';
import {execFileSync} from 'node:child_process';
import extension from '../extensions/gentle-graph.ts';
import {closeQuerySessions} from '../lib/gentle-graph/query-session.ts';
import {receiveEvidence} from '../lib/gentle-graph/task-evidence.ts';
import {formatGuide} from '../lib/gentle-graph/format.ts';
import {graphGuide} from '../lib/gentle-graph/index.ts';

const intents = [
  'Locate Gentle Shell subagent tool override configuration loader literal keys unknown agent warnings discovery application and tests',
  'loadToolOverlays applyToolOverlay tool-overlays config permission files regression tests and user docs configuration format',
  'Locate existing subagent tool grant/revoke config loader literal per-name API, unknown agent warnings and normal discovery, tests and docs',
  'Locate subagent tool overrides configuration per agent global project merge unknown agent warning and discovery caching plus tests',
];
for (const [i, intent] of intents.entries()) it(`keeps the overlay owner and discovery caller for measured intent ${i+1}`, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-owner-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const files = {
    'agents-config.ts': "import {loadToolOverlays, applyToolOverlay} from './agent-tool-overlay.ts';\nimport {gentlePiConfigHome} from './gentle-agent-config-home.ts';\nexport function discoverAgentsIn(){ return applyToolOverlay(loadToolOverlays(gentlePiConfigHome())); }\nexport function unknownSubagentDiscoveryKeys(){}\nexport function parseDiscoveryConfig(){}\nexport function listAgentWarnings(){}\nexport function listGlobalProjectOverrides(){}\nexport function mergeToolConfiguration(){}",
    'agent-tool-overlay.ts': 'export function loadToolOverlays(){\n  return [];\n}\n\nexport function applyToolOverlay(value){\n  return value;\n}',
    'gentle-agent-config-home.ts': 'export function gentlePiConfigHome(){ return 1; }\nexport function agentHome(){}',
    'agent-discovery.ts': 'export function discoverUnknownAgentKeys(){}\nexport function subagentWarnings(){}',
    'agent-status.ts': 'export function reportUnknownAgentDiscovery(){}\nexport function subagentWarnings(){}',
  };
  for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(root,file),source);
  const top = graphGuide(intent,{projectRoot:root}).recommendedModules.slice(0,3);
  assert.ok(top.some(m=>m.file==='agents-config.ts'), 'missing caller');
  fs.mkdirSync(path.join(root,'docs'));
  fs.writeFileSync(path.join(root,'docs/tool-overlays.md'),'# Tool overrides\n[API](#api)\n');
  const withDocs=graphGuide(intent,{projectRoot:root});
  assert.deepEqual(withDocs.recommendedModules.slice(0,3).map(m=>m.file),top.map(m=>m.file));
  assert.match(formatGuide(withDocs),/Docs: docs\/tool-overlays\.md L1-2/);
  const owner = top.find(m=>m.file==='agent-tool-overlay.ts');
  assert.ok(owner, `missing owner: ${top.map(m=>m.file)}`);
  if (i===0) {
    const git=(...args:string[])=>execFileSync('git',args,{cwd:root});
    git('init','-q');git('add','--',...Object.keys(files));git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture');
    type Tool={name:string;execute:(id:string,p:{intent:string;projectRoot:string;includeSnippets:boolean})=>Promise<{content:{text:string}[]}>};
    let guideTool!:Tool;
    extension({registerTool(tool:Tool){if(tool.name==='graph_guide')guideTool=tool;},on(){}} as unknown as Parameters<typeof extension>[0]);
    const prior=process.env.GENTLE_PI_AGENTS_CHILD;
    try {
      process.env.GENTLE_PI_AGENTS_CHILD='1';
      for(const includeSnippets of [false,true]){
        const {content}=await guideTool.execute('owner',{intent,projectRoot:root,includeSnippets});
        const text=content[0].text,lines=text.split('\n');
        assert.ok(Buffer.byteLength(text)<=(includeSnippets?3000:1199));
        assert.ok(lines.slice(0,3).some(line=>line.startsWith(owner.file+' ')),text);
        assert.match(lines[3],/^read\(/);assert.equal(lines.filter(line=>line.startsWith('read(')).length,1);
        assert.ok(receiveEvidence(root,text).includes('Use read '+owner.file+' offset='),text);
      }
    } finally {
      if(prior===undefined)delete process.env.GENTLE_PI_AGENTS_CHILD;else process.env.GENTLE_PI_AGENTS_CHILD=prior;
      await closeQuerySessions();
    }
  }
  if (i===1) {
    const range = owner.coordinate?.match(/ L(\d+)-(\d+)/);
    assert.ok(range);
    for (const [symbol,start,end] of [['loadToolOverlays',1,3],['applyToolOverlay',5,7]] as const)
      assert.ok(+range[1]<=start && +range[2]>=end, `${symbol} outside ${owner.coordinate}`);
  }
});

it('keeps both named operations and the literal coordinate', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-literal-range-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,'agent-tool-overlay.ts'),
    "export function loadToolOverlays(){\n  return 'agent_tool_overlay';\n}\n\nexport function applyToolOverlay(value:string){\n  return value;\n}\n");
  const guide=graphGuide('loadToolOverlays applyToolOverlay agent_tool_overlay',{projectRoot:root});
  assert.equal(guide.recommendedModules[0]?.coordinate,'loadToolOverlays,applyToolOverlay L1-7 agent_tool_overlay @2');
  assert.deepEqual(guide.recommendedModules[0].range,{symbol:'loadToolOverlays,applyToolOverlay',start:1,end:7});
  assert.ok(formatGuide(guide).split('\n').includes('read({"path":"agent-tool-overlay.ts","offset":1,"limit":7})'));
});

it('keeps a literal outside the named operations within the advertised range',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-external-site-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,'ops.ts'),"export function loadToolOverlays(){}\nexport function applyToolOverlay(){}\nexport function dispatch(){\n  return 'agent_tool_overlay';\n}");
  const guide=graphGuide('loadToolOverlays applyToolOverlay agent_tool_overlay',{projectRoot:root});
  assert.equal(guide.recommendedModules[0]?.coordinate,'loadToolOverlays,applyToolOverlay L1-4 agent_tool_overlay @4');
});

for (const [intent,gap,combined] of [
  ['get config and run tests',0,false],
  ['config: `get` and run()',0,true],
  ['`config.get` and `config.run`',0,true],
  ['loadToolOverlays applyToolOverlay',200,false],
] as const) it(`bounds explicit guide coordinates: ${intent}`,t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-explicit-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const names=gap ? ['loadToolOverlays','applyToolOverlay'] : ['get','run'];
  fs.writeFileSync(path.join(root,'config.ts'),`export function ${names[0]}(){}
${'\n'.repeat(gap)}export function ${names[1]}(){}`);
  const coordinate=graphGuide(intent,{projectRoot:root}).recommendedModules[0]?.coordinate;
  assert.ok(coordinate);
  if(combined)assert.equal(coordinate,'get,run L1-2');
  else assert.match(coordinate,/^\w+ L(\d+)-\1$/);
});

it('retains the primary symbol instead of a distant literal on overflow',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-span-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const lines=['export function saveOrder(){}','export function shipOrder(){}',...Array(98).fill(''),"console.log('order_dispatch_state')"];
  fs.writeFileSync(path.join(root,'ops.ts'),lines.join('\n'));
  assert.equal(graphGuide('saveOrder shipOrder order_dispatch_state',{projectRoot:root}).recommendedModules[0]?.coordinate,'saveOrder L1-1');
});
