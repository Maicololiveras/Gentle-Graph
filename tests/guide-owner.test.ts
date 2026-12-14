import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {it} from 'node:test';
import {execFileSync} from 'node:child_process';
import extension from '../extensions/gentle-graph.ts';
import {closeQuerySessions} from '../lib/gentle-graph/query-session.ts';
import {packGuideEvidence,receiveEvidence} from '../lib/gentle-graph/task-evidence.ts';
import {formatGuide,guidePublication} from '../lib/gentle-graph/format.ts';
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
        assert.ok(lines.slice(0,3).some(line=>line.startsWith(`${owner.file} `)),text);
        assert.match(lines[3],/^read\(/);assert.equal(lines.filter(line=>line.startsWith('read(')).length,1);
        assert.ok(receiveEvidence(root,text).includes(`Use read ${owner.file} offset=`),text);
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

it('keeps the discovery coordinate when an imported overlay becomes the guide lead',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-promoted-caller-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const files={
    'lib/agents-config.ts': "import {loadToolOverlays,applyToolOverlay} from './agent-tool-overlay.ts';\nexport function discoverAgentsIn(){return applyToolOverlay(loadToolOverlays());}\nexport function parseModelRef(){\n  return 1;\n}\nexport function listAgentWarnings(){}\nexport function globalProjectConfiguration(){}\nexport function discoverUnknownAgentKeys(){}\n",
    'lib/agent-tool-overlay.ts': 'export function loadToolOverlays(){\n  return [];\n}\nexport function applyToolOverlay(value:unknown){return value;}\n',
    'lib/consumer.ts': "import {parseModelRef} from './agents-config.ts';\nexport function useModels(){return parseModelRef();}\n",
    'tests/agents-config.test.ts': "import {discoverAgentsIn} from '../lib/agents-config.ts';\nit('discovers agents',()=>discoverAgentsIn());\n",
    'tests/agent-tool-overlay.test.ts': "import {loadToolOverlays} from '../lib/agent-tool-overlay.ts';\nit('loads overlays',()=>loadToolOverlays());\n",
  };
  for(const [file,body] of Object.entries(files)){
    const target=path.join(root,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,body);
  }
  const intent='subagent tool grants configuration global project discovery agent unknown warnings per-key API';
  const text=formatGuide(graphGuide(intent,{projectRoot:root}));
  assert.match(text.split('\n')[0],/^lib\/agent-tool-overlay\.ts loadToolOverlays L1-3 <- lib\/agents-config\.ts:2 /);
  assert.match(text,/^lib\/agents-config\.ts discoverAgentsIn L2-2 .*tests\/agents-config\.test\.ts/m);
  assert.doesNotMatch(text,/^lib\/agents-config\.ts parseModelRef/m);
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

it('keeps a legacy candidate when two tests have equally direct calls',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-ambiguous-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'src'));
  fs.writeFileSync(path.join(root,'src/orders.ts'),'export function saveOrder(){}');
  fs.writeFileSync(path.join(root,'orders.test.ts'),"import {saveOrder} from './src/orders.ts';\nit('one',()=>saveOrder());\nit('two',()=>saveOrder());");
  assert.equal(formatGuide(graphGuide('saveOrder',{projectRoot:root})).split('\n')[0],
    'src/orders.ts saveOrder L1-1 test orders.test.ts');
  assert.equal(formatGuide(graphGuide('saveOrder',{projectRoot:root,scope:'src'})).split('\n')[0],
    'src/orders.ts saveOrder L1-1');
});

it('packs the exact primary read and evidence before expensive optional UTF-8 rows',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-utf8-'));
  t.after(async()=>{await closeQuerySessions();fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const stem=`orders-${'界'.repeat(45)}`;
  const source=`${stem}.ts`;
  const test=`${stem}.test.ts`;
  const body='export function saveOrder(){\n  return 1;\n}';
  fs.writeFileSync(path.join(root,source),body);
  fs.writeFileSync(path.join(root,test),`import {saveOrder} from './${source}';\nit('saves an order',()=>{\n  assert.equal(saveOrder(),1);\n});`);
  for(const prefix of ['orders-a','orders-b']){
    const extra=prefix+'界'.repeat(50);
    fs.writeFileSync(path.join(root,`${extra}.ts`),`export function ${prefix.replace('-','_')}(){}`);
    fs.writeFileSync(path.join(root,`${extra}.test.ts`),'// candidate');
  }
  const git=(...args:string[])=>execFileSync('git',args,{cwd:root});
  git('init','-q');git('add','.');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture');
  type Tool={name:string;execute:(id:string,p:{intent:string;projectRoot:string;includeSnippets:boolean})=>Promise<{content:{text:string}[]}>};
  let guideTool!:Tool;
  extension({registerTool(tool:Tool){if(tool.name==='graph_guide')guideTool=tool;},on(){}} as unknown as Parameters<typeof extension>[0]);
  const prior=process.env.GENTLE_PI_AGENTS_CHILD;
  process.env.GENTLE_PI_AGENTS_CHILD='1';
  t.after(()=>{if(prior===undefined)delete process.env.GENTLE_PI_AGENTS_CHILD;else process.env.GENTLE_PI_AGENTS_CHILD=prior;});
  for(const includeSnippets of [false,true]){
    const {content}=await guideTool.execute('utf8',{intent:'orders saveOrder',projectRoot:root,includeSnippets});
    const text=content[0].text;
    assert.ok(Buffer.byteLength(text)<=(includeSnippets?3000:1199),text);
    assert.equal(text.split('\n')[0],`${source} saveOrder L1-3 test ${test} L2-4`);
    assert.ok(text.split('\n').includes(`read(${JSON.stringify({path:source,offset:1,limit:3})})`),text);
    assert.ok(receiveEvidence(root,text).includes(`Use read ${source} offset=1 limit=3`),text);
    if(includeSnippets){
      assert.ok(receiveEvidence(root,text).includes(`Related test ${test} offset=2 limit=3`),text);
      fs.appendFileSync(path.join(root,test),'\n// changed after publication');
      assert.match(receiveEvidence(root,text),/^Revalidate /m);
      assert.ok(!receiveEvidence(root,text).includes(`Related test ${test} offset=`));
    }
  }
});

function assertPortableFixturePath(file:string,expectedBytes:number){
  assert.equal(Buffer.byteLength(file),expectedBytes);
  assert.ok(file.split('/').every(component=>Buffer.byteLength(component)<100),file);
}

it('only resolves test ranges for rows that survive the publication budget',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-unpublished-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const nestedStem=(prefix:string,character:string)=>{
    const dir=character.repeat(25);
    return `${dir}/${dir}/${dir}/${prefix}${character.repeat(26)}`;
  };
  const cases=[['orders','saveOrder'],[nestedStem('orders-a-','字'),'ordersAlpha'],[nestedStem('orders-b-','界'),'ordersBeta']];
  for(const [stem,name] of cases){
    assertPortableFixturePath(`${stem}.ts`,name==='saveOrder'?9:318);
    assertPortableFixturePath(`${stem}.test.ts`,name==='saveOrder'?14:323);
    fs.mkdirSync(path.dirname(path.join(root,stem)),{recursive:true});
    fs.writeFileSync(path.join(root,`${stem}.ts`),`export function ${name}(){return 1;}`);
    fs.writeFileSync(path.join(root,`${stem}.test.ts`),`import {${name}} from './${path.posix.basename(stem)}.ts'; it('works',()=>${name}());`);
  }
  const original=fs.readFileSync;
  const readTests=new Set<string>();
  const names=new Set(cases.map(([stem])=>`${stem}.test.ts`));
  const canonicalRoot=fs.realpathSync.native(root);
  fs.readFileSync=((...args:Parameters<typeof original>)=>{
    const name=path.relative(canonicalRoot,String(args[0])).split(path.sep).join('/');
    if(names.has(name) && new Error().stack?.includes('guideSyntax'))readTests.add(name);
    return original(...args);
  }) as typeof original;
  try{
    const g=graphGuide('orders saveOrder',{projectRoot:root});
    assert.equal(g.recommendedModules.slice(0,3).filter(m=>m.associatedTest).length,3);
    const {sources}=guidePublication(g);
    assert.equal(sources.length,2);
    assert.deepEqual(readTests,new Set(sources.map(row=>row.associatedTest)));
    assert.ok(sources.every(row=>row.testRange?.start===1 && row.testRange.end===1));
  }finally{fs.readFileSync=original;}
});

it('drops the optional caller before a feasible primary exact test range',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-tight-range-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir='界'.repeat(25),short='界'.repeat(20);
  const owner=`${dir}/${dir}/${short}/orders-${short}.ts`,test='t.test.ts';
  assertPortableFixturePath(owner,283);
  const caller=`${'c'.repeat(94)}.ts`;
  fs.mkdirSync(path.dirname(path.join(root,owner)),{recursive:true});
  fs.writeFileSync(path.join(root,owner),'export function saveOrder(){\n  return 1;\n}\n');
  fs.writeFileSync(path.join(root,test),`import {saveOrder} from './${owner}';\n\nit('orders',()=>{\n  saveOrder();\n});\n`);
  fs.writeFileSync(path.join(root,caller),`import {saveOrder} from './${owner}';\nexport function dispatch(){return saveOrder();}\n`);
  const git=(...args:string[])=>execFileSync('git',args,{cwd:root});
  git('init','-q');git('add','.');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture');
  const primary=`${owner} saveOrder L1-3`;
  const read=`read(${JSON.stringify({path:owner,offset:1,limit:3})})`;
  const row=`${primary} <- ${caller}:2 test ${test} L3-5`;
  const publication={headerLines:2,sources:[{file:owner,symbol:'saveOrder',start:1,end:3,associatedTest:test,testRange:{symbol:'orders',start:3,end:5}}]};
  for(const cap of [1199,3000]){
    const packed=await packGuideEvidence(root,`${row}\n${read}`,publication,cap);
    assert.ok(Buffer.byteLength(packed)<=cap,packed);
    assert.match(packed.split('\n')[0],/test t\.test\.ts L3-5$/);
    assert.ok(packed.split('\n').includes(read));
    assert.ok(receiveEvidence(root,packed).startsWith(`Use read ${owner} offset=1 limit=3`));
  }
});

it('keeps order_dispatch_state at L120 outside an unrelated L1 export',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-literal-only-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,'orders.ts'),
    `export function unrelated(){}\n${'\n'.repeat(118)}const states = ['order_dispatch_state'];`);
  const guide=graphGuide('order_dispatch_state',{projectRoot:root});
  assert.deepEqual(guide.recommendedModules[0]?.range,{symbol:'order_dispatch_state',start:120,end:120});
  assert.deepEqual(formatGuide(guide).split('\n').slice(0,2),[
    'orders.ts order_dispatch_state L120-120',
    'read({"path":"orders.ts","offset":120,"limit":1})',
  ]);
});

for(const [kind,statement,ext='ts'] of [
  ['real alias call','assert.equal(persist(), 1);','ts'],
  ['real alias call in JavaScript','assert.equal(persist(), 1);','js'],
  ['real alias call between divisions','const half=8 / 2; persist(); const quarter=half / 2; assert.equal(quarter,2);'],
  ['identifier without call','assert.ok(persist);'],
  ['incidental string/comment','console.log("saveOrder"); // persist()'],
  ['shadowed binding','const persist = () => 2; assert.equal(persist(), 2);'],
  ['uninvoked nested function','function helper(){ persist(); }'],
  ['wrong import owner','assert.equal(persist(), 1);'],
  ['type-only binding','persist();'],
] as const) it(`uses a test range only for a bound call: ${kind}`,t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-alias-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,'orders.ts'),'export function saveOrder(){ return 1; }');
  if(kind==='wrong import owner')fs.writeFileSync(path.join(root,'other.ts'),'export function saveOrder(){ return 1; }');
  const testFile=`orders.test.${ext}`;
  const exact=kind.startsWith('real alias call');
  fs.writeFileSync(path.join(root,testFile),[
    `import ${kind==='type-only binding'?'type ':''}{saveOrder as persist} from './${kind==='wrong import owner'?'other':'orders'}.ts';`,
    `it('candidate', () => { ${statement}\n});`,
    ...(exact?[`it('audit', () => { console.log('saveOrder'); /* persist(); */ });`]:[]),
  ].join('\n'));
  const guide=graphGuide('orders saveOrder',{projectRoot:root});
  const owner=guide.recommendedModules[0];
  assert.equal(owner.associatedTest,testFile);
  assert.deepEqual(owner.testRange,exact?{symbol:'candidate',start:2,end:3}:undefined);
  assert.equal(formatGuide(guide).split('\n')[0],`orders.ts saveOrder L1-1 test ${testFile}${exact?' L2-3':''}`);
});

it('retains the primary symbol instead of a distant literal on overflow',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'guide-span-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const lines=['export function saveOrder(){}','export function shipOrder(){}',...Array(98).fill(''),"console.log('order_dispatch_state')"];
  fs.writeFileSync(path.join(root,'ops.ts'),lines.join('\n'));
  assert.equal(graphGuide('saveOrder shipOrder order_dispatch_state',{projectRoot:root}).recommendedModules[0]?.coordinate,'saveOrder L1-1');
});

it('finds inflected verbs through both the path shortlist and the module ranker', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-inflection-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  for (let i=0; i<505; i++) fs.writeFileSync(path.join(root, 'file'+i+'.ts'), 'export const x=0;');
  fs.writeFileSync(path.join(root, 'offerVacancy.ts'), 'export function offerVacancy(){}');
  fs.writeFileSync(path.join(root, 'flagBreach.ts'), 'export function flagBreach(){}');
  execFileSync('git', ['init','-q'], {cwd:root});
  execFileSync('git', ['add','.'], {cwd:root});
  const first = (intent:string) => graphGuide(intent, {projectRoot:root}).recommendedModules[0]?.file;
  assert.equal(first('Where is it offered?'), 'offerVacancy.ts');
  assert.equal(first('What flags it?'), 'flagBreach.ts');
  assert.equal(first('offerVacancy'), 'offerVacancy.ts');
});
