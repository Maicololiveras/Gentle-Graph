import assert from "node:assert/strict";
import child from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {syncBuiltinESMExports} from "node:module";
import {it,type TestContext} from "node:test";
import {formatDetailedImpact,formatDetailedInspect,formatGuide,guidePublication} from "../lib/gentle-graph/format.ts";
import type {CallLink,CodeSymbol,GuideRecommendation,ImpactResult,QueryTrace} from "../lib/gentle-graph/types.ts";
import {packTracedGuideEvidence,receiveEvidence} from "../lib/gentle-graph/task-evidence.ts";
import "./fixtures/trust-checkout-cases.ts";
import {graphImpact,graphInspect} from "../lib/gentle-graph/index.ts";
import {clearMemoryCache} from "../lib/gentle-graph/store.ts";
import {closeQuerySessions,sessionQueryDetails} from "../lib/gentle-graph/query-session.ts";

process.env.GIT_CEILING_DIRECTORIES = path.resolve(os.tmpdir());

it("distinguishes an interrupted symbol search from a complete miss", () => {
  const response = formatDetailedInspect([], {partialReasons:["git-timeout"]});
  assert.match(response, /Search incomplete/);
  assert.match(response, /git-timeout/);
  assert.doesNotMatch(response, /No matching symbols/);
  assert.match(formatDetailedInspect([]), /No matching symbols/);
});
await import("./fixtures/trust-relationship-cases.ts");

const trace:QueryTrace={checkout:{kind:"branch",branch:"feature",head:"abcdef1234567890abcdef1234567890abcdef12",dirty:"unknown"},index:"cold"};
const target:CodeSymbol={id:"op#save",name:"save",kind:"method",file:"src/op.cs",line:50,endLine:52,exported:true,signature:"void Save()",calls:[]};
const call=(i:number):CallLink=>({caller:`entry${i}`,file:`src/entry-${i}-${"é".repeat(20)}.cs`,callee:"save",evidence:"inferred"});
const impact=(paths:CallLink[][]):ImpactResult=>({target:"save",directCallers:[],transitiveCallers:[],affectedFiles:[],relatedTests:[],affectedPatterns:[],relationships:{paths,context:[]},trace});

it("counts the actually published rows after the UTF-8 byte limit",()=>{
  const report=formatDetailedImpact(impact(Array.from({length:80},(_,i)=>[call(i)])));
  assert.ok(Buffer.byteLength(report)<=2000);
  const visible=report.split("\n").filter(line=>line.includes("[inferred]")).length;
  assert.ok(visible>0 && visible<80);
  assert.match(report,new RegExp(`${visible}/80 · output-budget`));
  assert.doesNotMatch(report,/total unknown|^…$/m);
});

it("separates cache state and partial reasons instead of implying a total",()=>{
  const report=formatDetailedImpact({...impact([[call(1)]]),trace:{...trace,index:"warm",cacheHit:true,partialReasons:["deadline","candidate-limit"]}});
  assert.match(report,/feature@abcdef1.*dirty: unknown/);
  assert.match(report,/index: warm.*cache-hit/);
  assert.match(report,/1 detected · total unknown · analysis-partial: deadline, candidate-limit/);
  assert.doesNotMatch(report,/output-budget/);
});

it("publishes depth, callsite proof and non-executable context separately",()=>{
  const verified:CallLink={file:"src/service.cs",caller:"execute",callee:"save",targetFile:"src/op.cs",line:12,evidence:"resolved"};
  const unknown:CallLink={file:"src/install.cs",caller:"install",callee:"execute",evidence:"inferred"};
  const context=[{kind:"import" as const,file:"src/Screen.cs"},{kind:"binding" as const,file:"src/View.xaml",name:"SaveCommand",line:2}];
  const report=formatDetailedInspect([{symbol:target,snippet:"",callers:[],callees:[],relationships:{paths:[[verified],[unknown,verified]],context},trace}]);
  assert.match(report,/Direct:.*src\/service\.cs:12.*\[resolved\]/);
  assert.match(report,/Indirect:.*src\/install\.cs.*\[inferred\].*src\/service\.cs:12.*\[resolved\]/);
  assert.doesNotMatch(report,/src\/install\.cs:\d|^(Direct|Indirect):.*Screen\.cs/m);
  assert.match(report,/Context \(import\): src\/Screen\.cs/);
  assert.match(report,/Context \(binding\): src\/View\.xaml:2/);
});

it("protects the first three guide rows and read coordinates without spawning Git",()=>{
  const g:GuideRecommendation={intent:"save",projectRoot:"not-used",recommendedModules:[1,2,3].map(i=>({file:`src/f${i}.ts`,score:10,exports:["save"],reuseNotes:[],boundaries:[],coordinate:"save L1-2",range:{symbol:"save",start:1,end:2}})),matchingPatterns:[],relevantDocs:[],suggestedPath:[],stalePatternsWarning:[]};
  const legacy=formatGuide(g);
  const methods={execFileSync:child.execFileSync,execFile:child.execFile,spawnSync:child.spawnSync,spawn:child.spawn};
  let rendered:string;
  try {
    const reject=()=>{throw Error("Formatting attempted a subprocess");};
    Object.assign(child,{execFileSync:reject,execFile:reject,spawnSync:reject,spawn:reject});syncBuiltinESMExports();
    rendered=guidePublication(g,trace).text;
  } finally {Object.assign(child,methods);syncBuiltinESMExports();}
  assert.deepEqual(rendered.split("\n").slice(0,3),legacy.split("\n").slice(0,3));
  assert.match(rendered,/^read\(\{"path":"src\/f1.ts","offset":1,"limit":2\}\)$/m);
  assert.match(rendered,/^Checkout: feature@abcdef1.*index: cold/m);
  assert.ok(Buffer.byteLength(rendered)<=1199);
});

it("reserves checkout metadata and counts the rows left by final evidence packing",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gg-traced-pack-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:100}));
  const git=(...args:string[])=>child.execFileSync("git",args,{cwd:root,stdio:"pipe",windowsHide:true});
  git("init","-q");
  const directory="a".repeat(55);
  fs.mkdirSync(path.join(root,directory));
  const files=[1,2,3].map(i=>`${directory}/module-${i}.ts`);
  for(const file of files)fs.writeFileSync(path.join(root,file),"export const proof = true;\n");
  git("add",".");git("-c","user.name=Graph Test","-c","user.email=test@example.invalid","commit","--no-gpg-sign","-qm","fixture");
  const g:GuideRecommendation={intent:"proof",projectRoot:root,recommendedModules:files.map(file=>({file,score:1,exports:["proof"],reuseNotes:[],boundaries:[],coordinate:"proof L1-1",range:{symbol:"proof",start:1,end:1}})),matchingPatterns:[],relevantDocs:[],suggestedPath:[],stalePatternsWarning:[]};
  const publication=guidePublication(g);
  const packed=await packTracedGuideEvidence(root,publication.text,publication,trace,600);
  assert.ok(Buffer.byteLength(packed)<=600);
  assert.match(packed,/^Checkout: feature@abcdef1/m);
  assert.match(packed,/^read\(/m);
  assert.match(packed,/^GG-EVIDENCE\/1 /m);
  assert.ok(receiveEvidence(root,packed).includes(`Use read ${files[0]}`));
  const shown=packed.split("\n").filter(line=>files.some(file=>line.startsWith(`${file} `))).length;
  assert.ok(shown>0 && shown<3);
  assert.match(packed,new RegExp(`${shown}/3 · output-budget`));
});

it("reports a deterministic source-size limit and retains it on an exact cache hit",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gg-trust-size-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
  const write=(file:string,text:string)=>fs.writeFileSync(path.join(root,file),text);
  const git=(...args:string[])=>child.execFileSync("git",args,{cwd:root,stdio:"pipe",windowsHide:true});
  git("init","-q");
  write(".gitignore",".gentle-graph/\n");
  for(let i=0;i<510;i++)write(`unrelated-${i}.ts`,"export const boundedImpactNoise = true;\n");
  write("owner.ts","export function boundedImpactOperation(){return 1;}\n");
  write("consumer.ts",'import {boundedImpactOperation} from "./owner";\nexport function smallConsumer(){return boundedImpactOperation();}\n');
  write("oversized.ts",'import {boundedImpactOperation} from "./owner";\n/*'+"x".repeat(256*1024)+'*/\nexport function oversizedConsumer(){return boundedImpactOperation();}\n');
  git("add",".");git("-c","user.name=Graph Test","-c","user.email=test@example.invalid","commit","--no-gpg-sign","-qm","fixture");
  try{
    const query={kind:"impact" as const,root,term:"boundedImpactOperation"};
    const first=await sessionQueryDetails(query);
    assert.deepEqual(first.trace?.partialReasons,["source-size-limit"]);
    assert.equal(first.partial,true);
    assert.match(first.text,/consumer\.ts:\d+#smallConsumer/);
    assert.doesNotMatch(first.text,/^Partial/);
    const repeat=await sessionQueryDetails(query);
    assert.equal(repeat.cacheHit,true);
    assert.equal(repeat.text,first.text);
    assert.deepEqual(repeat.trace?.partialReasons,["source-size-limit"]);
    const result=repeat.result;
    assert.ok(result && "target" in result);
    assert.match(formatDetailedImpact(result,repeat.trace),/cache-hit[\s\S]*total unknown · analysis-partial: source-size-limit/);
  } finally{await closeQuerySessions();}
});

function setup(t: TestContext, git = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gg-trust-query-"));
  t.after(() => { clearMemoryCache(root); fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); });
  const write = (file: string, source: string) => fs.writeFileSync(path.join(root, file), source);
  write("Operation.cs", "// Operation.Apply\npublic static class Operation {\n  public static void Apply() {}\n}\n");
  if (git) {
    child.execFileSync("git", ["init", "-q"], { cwd: root, windowsHide: true });
    for (let i = 0; i < 500; i++) write(`Pad${i}.cs`, "");
  }
  return { projectRoot: root, write };
}

function observeGit(t: TestContext, before: (args: readonly string[]) => void) {
  const exec = child.execFileSync;
  const stub = t.mock.method(child, "execFileSync", function (...args: Parameters<typeof exec>) {
    before(args[1] ?? []);
    return exec(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
}

it("starts the synchronous inspect search deadline after scope setup", t => {
  const opts = setup(t);
  let now = 0, searched = false;
  t.mock.method(performance, "now", () => now);
  observeGit(t, args => { if (args[0] === "grep") searched = true; else now = 2000; });
  const [result] = graphInspect("Operation.Apply", opts);
  assert.equal(searched, true);
  assert.equal(result.symbol.id, "Operation.cs#Operation.Apply");
  assert.deepEqual(result.trace?.partialReasons ?? [], []);
});

it("keeps legacy partial when only initial bare impact discovery fails", t => {
  const opts = setup(t);
  t.mock.method(performance, "now", () => 0);
  let searches = 0;
  observeGit(t, args => {
    if (args[0] === "grep" && ++searches === 1) throw Object.assign(new Error("Git failure"), { status: 128 });
  });
  opts.write("Bridge.cs", "public static class Bridge {\n  public static void Run() {\n    global::Operation.Apply();\n  }\n}\n");
  const result = graphImpact("Operation.Apply", opts);
  assert(searches > 1);
  assert.deepEqual(result.trace?.partialReasons, ["git-error"]);
  assert.equal(result.partial, true);
  assert.deepEqual(result.directCallers, [{ name: "Bridge.Run", file: "Bridge.cs", line: 2, hop: 1 }]);
});

it("reports the shared Git frontier's existing 256 KiB source exclusion", t => {
  const opts = setup(t);
  t.mock.method(performance, "now", () => 0);
  let fallback = false;
  observeGit(t, args => { if (args[0] === "grep" && args[1] === "-i") fallback = true; });
  opts.write("Oversized.cs", "// operation.apply " + " ".repeat(256 * 1024));
  const [result] = graphInspect("operation.apply", opts);
  assert.equal(fallback, true);
  assert.equal(result.symbol.id, "Operation.cs#Operation.Apply");
  assert.deepEqual(result.trace?.partialReasons, ["source-size-limit"]);
  assert.deepEqual(result.relationships?.paths, []);
});

it("preserves source exclusion for full indexing without coverage", t => {
  const opts = setup(t, false);
  opts.write("Oversized.cs", "public static class Oversized {}\n//" + " ".repeat(256 * 1024));
  assert.deepEqual(graphInspect("Oversized", opts), []);
  assert.deepEqual(graphInspect("Operation.Apply", opts).map(r => [r.symbol.id, r.trace?.partialReasons ?? []]),
    [["Operation.cs#Operation.Apply", []]]);
});
