import assert from "node:assert/strict";
import childProcess,{execFileSync,type ExecFileSyncOptions} from "node:child_process";
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import os from "node:os";
import path from "node:path";
import {it,type TestContext} from "node:test";
import {guardDiff} from "../lib/gentle-graph/diff-guard.ts";

function fixture(t:TestContext){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"post-edit-map-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:100}));
  const git=(...args:string[])=>execFileSync("git",args,{cwd:root,stdio:"pipe",windowsHide:true,encoding:"utf8"});
  const write=(file:string,text:string)=>fs.writeFileSync(path.join(root,file),text);
  const read=()=>guardDiff(root);
  const commit=()=>{git("add",".");git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","fixture");};
  git("init","-q");
  git("config","core.autocrlf","false");
  return {root,git,write,read,commit};
}

// Exercise the public guard at Git's byte boundary even on Windows, where an
// ill-formed UTF-8 byte sequence cannot be created as a native filename.
function interceptGit(t:TestContext,intercept:(args:readonly string[],options:ExecFileSyncOptions)=>Buffer|undefined){
  const exec=childProcess.execFileSync;
  const stub=t.mock.method(childProcess,"execFileSync",(file:string,args:readonly string[],options:ExecFileSyncOptions)=>{
    const output=intercept(args,options);
    if(output===undefined)return exec(file,args,options);
    return options.encoding==="utf8"?output.toString("utf8"):output;
  });
  syncBuiltinESMExports();
  t.after(()=>{stub.mock.restore();syncBuiltinESMExports();});
}

const malformedPath=(prefix:string)=>Buffer.concat([Buffer.from(prefix),Buffer.from([0xff]),Buffer.from(".ts\0")]);

it("maps only current hunk ranges, with caller, contract and exact test evidence",t=>{
  const {git,write,read,commit}=fixture(t);
  const file="model extraño.ts";
  const base="export function amount(){\n  return 1;\n}\nexport function untouched(){return 3;}\nexport interface Pricer {}\nexport class Calculator implements Pricer {\n  suggest(){return 8;}\n}\n";
  write(file,base);
  write("consumer.ts",'import {amount} from "./model extraño.ts";\nexport function total(){return amount();}\n');
  write("quote.test.ts",'import {amount} from "./model extraño.ts";\nit("other", () => {});\nit("amount", () => {\n  amount();\n});\n');
  write("inline.test.ts",'import {amount} from "./model extraño.ts";\nPromise.resolve().then(amount);\n');
  commit();
  write(file,base.replace("return 1","return 2"));
  git("add","--",file);
  write(file,base.replace("return 1","return 2").replace("return 8","return 9"));
  const before=git("status","--porcelain=v1","-z");
  const result=read();
  assert.equal(git("status","--porcelain=v1","-z"),before);
  assert.equal(result.reviewedCount,1);
  assert.match(result.text,/Changed .*model extraño\.ts#amount L1-3/);
  assert.match(result.text,/Changed .*model extraño\.ts#Calculator\.suggest L7-7/);
  assert.doesNotMatch(result.text,/#untouched|Changed .*#Pricer/);
  assert.match(result.text,/Caller .*consumer\.ts#total L2-2.*import/);
  assert.match(result.text,/Contract .*model extraño\.ts#Pricer L5-5.*implements/);
  assert.match(result.text,/Test .*quote\.test\.ts L3-5.*call/);
  assert.match(result.text,/Test candidate .*inline\.test\.ts.*path only/);
});

it("does not attribute a same-named call to an unrelated import",t=>{
  const {write,read,commit}=fixture(t);
  const base="export function amount(){return 1;}\nexport function marker(){return 7;}\n";
  write("changed.ts",base);
  write("other.ts","export function amount(){return 8;}\n");
  const imports='import {marker} from "./changed.ts";\nimport {amount} from "./other.ts";\n';
  write("consumer.ts",`${imports}export function total(){return marker()+amount();}\n`);
  write("consumer.test.ts",`${imports}it("other amount", () => {\n  marker();\n  amount();\n});\n`);
  commit();
  write("changed.ts",base.replace("return 1","return 2"));

  const {text,reviewedCount,partial}=read();
  assert.equal(reviewedCount,1);
  assert.match(text,/^Changed changed\.ts#amount L1-1/m);
  assert.doesNotMatch(text,/^Caller consumer\.ts#total\b/m);
  assert.doesNotMatch(text,/^Test consumer\.test\.ts L3-6\b/m);
  assert.match(text,/^Test candidate consumer\.test\.ts \(path only;/m);
  assert.match(text,/call target is ambiguous/);
  assert.equal(partial,true);
});

it("publishes exact test ranges only for calls to the changed import binding",t=>{
  const {write,read,commit}=fixture(t);
  const base="export function parse(){return 1;}\nexport function marker(){return 7;}\n";
  write("changed.ts",base);
  write("consumer.test.ts",'import {marker} from "./changed.ts";\nit("property", () => {\n  marker();\n  JSON.parse("1");\n});\n');
  write("bound.test.ts",'import {parse as readValue} from "./changed.ts";\nit("bound", () => {\n  readValue();\n});\nit("shadow", () => {\n  const readValue=()=>0;\n  readValue();\n});\n');
  commit();
  write("changed.ts",base.replace("return 1","return 2"));
  const result=read();
  assert.match(result.text,/^Test candidate consumer\.test\.ts \(path only;/m);
  assert.doesNotMatch(result.text,/^Test consumer\.test\.ts L2-5/m);
  assert.match(result.text,/^Test bound\.test\.ts L2-4/m);
  assert.doesNotMatch(result.text,/^Test bound\.test\.ts L5-8/m);
});

it("keeps a test with a never-invoked nested helper path-only",t=>{
  const {write,read,commit}=fixture(t);
  write("changed.ts","export function parse(){return 1;}\n");
  write("nested.test.ts",'import {parse} from "./changed.ts";\nit("nested", () => {\n  function helper() { parse(); }\n  const arrow = () => parse();\n  const object = { method() { parse(); } };\n});\n');
  commit();
  write("changed.ts","export function parse(){return 2;}\n");
  assert.deepEqual(read(),{
    text:["No boundary findings in changed files.","Post-edit map: 2/2 shown/total (partial).",
      "Changed changed.ts#parse L1-1 (public)","Test candidate nested.test.ts (path only; imports changed module → parse)",
      "Partial review: 1/1 known paths; exact test range unavailable for path-only evidence."].join("\n"),
    partial:true,reviewedCount:1,
  });
});

for(const inventory of [" M","??","M ","MM"]){
  it(`rejects malformed raw bytes in status "${inventory}" without attributing a boundary to a decoy`,t=>{
    const {root,git,write,read,commit}=fixture(t);
    fs.mkdirSync(path.join(root,"domain"));
    fs.mkdirSync(path.join(root,"infrastructure"));
    write("domain/decoy-\ufffd.ts",'import {load} from "../infrastructure/store.ts";\nexport function decoy(){return load();}\n');
    write("infrastructure/store.ts","export function load(){return 1;}\n");
    write("changed.ts","export function changed(){return 1;}\n");
    commit();
    write("changed.ts","export function changed(){return 2;}\n");
    git("add","changed.ts");
    const before=git("status","--porcelain=v1","-z");
    let injected=0;
    interceptGit(t,args=>{
      if(!args.includes("--untracked-files=all") || !args.includes("-z"))return;
      injected++;
      return Buffer.concat([malformedPath(inventory+" domain/decoy-"),Buffer.from("M  changed.ts\0")]);
    });
    const result=read();
    assert.equal(injected,1);
    assert.equal(git("status","--porcelain=v1","-z"),before);
    assert.deepEqual(result,{
      text:["Post-edit map: 1/1 shown/total (partial).","Changed changed.ts#changed L1-1 (public)",
        "Partial review: 1/1 known paths; unrepresentable Git path."].join("\n"),
      partial:true,reviewedCount:1,
    });
  });
}

it("does not let malformed Git grep paths alias graph candidates, and keeps valid UTF-8 records",t=>{
  const {write,read,commit}=fixture(t);
  write("changed.ts","export function parse(){return 1;}\n");
  const caller=(name:string)=>`import {parse} from "./changed.ts";\nexport function ${name}(){return parse();}\n`;
  write("decoy-\ufffd.ts",caller("decoy"));
  write("\ufffd.ts",caller("replacement"));
  write("\ufeffbom.ts",caller("bom"));
  write("bom.ts",caller("notBom"));
  commit();
  write("changed.ts","export function parse(){return 2;}\n");
  interceptGit(t,args=>args[0]==="grep"?Buffer.concat([malformedPath("decoy-"),Buffer.from("\ufeffbom.ts\0\ufffd.ts\0")]):undefined);
  const result=read();
  assert.deepEqual(result,{
    text:["No boundary findings in changed files.","Post-edit map: 3/3 shown/total (partial).",
      "Changed changed.ts#parse L1-1 (public)","Caller \\u{feff}bom.ts#bom L2-2 (import + call → parse)",
      "Caller \ufffd.ts#replacement L2-2 (import + call → parse)",
      "Partial review: 1/1 known paths; unrepresentable Git path."].join("\n"),
    partial:true,reviewedCount:1,
  });
});

it("shares one patch deadline and keeps boundary findings for files past it",t=>{
  const {root,write,read,commit}=fixture(t);
  fs.mkdirSync(path.join(root,"domain"));
  fs.mkdirSync(path.join(root,"infrastructure"));
  for(const file of ["a.ts","b.ts","domain/c.ts"])write(file,"export function old(){return 1;}\n");
  write("infrastructure/store.ts","export function load(){return 1;}\n");
  commit();
  write("a.ts","export function first(){return 2;}\n");
  write("b.ts","export function second(){return 2;}\n");
  write("domain/c.ts",'import {load} from "../infrastructure/store.ts";\nexport function third(){return load();}\n');
  let now=100;
  t.mock.method(performance,"now",()=>now);
  const calls:[string,number|undefined][]=[];
  interceptGit(t,(args,options)=>{
    const file=args.at(-1);
    if(!file?.startsWith(":(literal)"))return;
    calls.push([file.slice(10),options.timeout]);
    if(file===":(literal)a.ts"){
      now+=1000;
      return Buffer.from("@@ -1 +1 @@\n-export function old(){return 1;}\n+export function first(){return 2;}\n");
    }
    now+=options.timeout??0;
    throw Object.assign(new Error("fake patch timeout"),{code:"ETIMEDOUT"});
  });
  const result=read();
  assert.deepEqual(calls,[["a.ts",1500],["b.ts",500]]);
  assert.deepEqual(result,{
    text:["Boundary: domain/c.ts -> infrastructure/store.ts","Post-edit map: 1/1 shown/total (partial).",
      "Changed a.ts#first L1-1 (public)","Partial review: 3/3 known paths; worktree patch deadline reached."].join("\n"),
    partial:true,reviewedCount:3,
  });
});

it("keeps the boundary finding for a valid filename containing U+FFFD",t=>{
  const {root,write,read,commit}=fixture(t);
  fs.mkdirSync(path.join(root,"domain"));
  fs.mkdirSync(path.join(root,"infrastructure"));
  const file="domain/actual-\ufffd.ts";
  write(file,"export function amount(){return 0;}\n");
  write("infrastructure/store.ts","export function load(){return 1;}\n");
  commit();
  write(file,'import {load} from "../infrastructure/store.ts";\nexport function amount(){return load();}\n');
  const result=read();
  assert.equal(result.reviewedCount,1);
  assert.match(result.text,/^Boundary: domain\/actual-\ufffd\.ts -> infrastructure\/store\.ts$/m);
  assert.match(result.text,/^Changed domain\/actual-\ufffd\.ts#amount L2-2 \(public\)$/m);
});

it("does not clear a boundary review when a changed source is too large to inspect",t=>{
  const {write,read,commit}=fixture(t);
  write("changed.ts","export function amount(){return 0;}\n");
  commit();
  write("changed.ts",`// ${"x".repeat(256*1024)}\nexport function amount(){return 1;}\n`);
  const result=read();
  assert.equal(result.reviewedCount,0);
  assert.equal(result.partial,true);
  assert.match(result.text,/source exceeds 256 KiB/);
  assert.doesNotMatch(result.text,/^No boundary findings/m);
});

it("does not attribute a call to a parameter that shadows the changed import",t=>{
  const {write,read,commit}=fixture(t);
  write("changed.ts","export function parse(){return 1;}\n");
  write("consumer.ts",'import {parse} from "./changed.ts";\nexport function shadow(parse:()=>number){return parse();}\nexport function real(){return parse();}\n');
  commit();
  write("changed.ts","export function parse(){return 2;}\n");
  const {text}=read();
  assert.match(text,/^Caller consumer\.ts#real L3-3/m);
  assert.doesNotMatch(text,/^Caller consumer\.ts#shadow/m);
});

it("does not replace a private implemented contract with a public namesake",t=>{
  const {write,read,commit}=fixture(t);
  const body="interface Pricer {}\nexport class Invoice implements Pricer {\n  quote(){return 1;}\n}\n";
  write("changed.ts",body);
  write("other.ts","export interface Pricer {outside:true}\n");
  commit();
  write("changed.ts",body.replace("return 1","return 2"));
  assert.doesNotMatch(read().text,/^Contract other\.ts#Pricer/m);
  write("changed.ts",body.replace("interface Pricer {}",'import { Pricer } from "./other.ts";').replace("return 1","return 2"));
  assert.match(read().text,/^Contract other\.ts#Pricer L1-1 \(implements: Invoice\)$/m);
});

it("keeps a test inside an uninvoked registration helper path-only",t=>{
  const {write,read,commit}=fixture(t);
  write("changed.ts","export function parse(){return 1;}\n");
  write("nested.test.ts",'import {parse} from "./changed.ts";\nfunction neverInvoked(){\n  it("not registered",()=>{ parse(); });\n}\n');
  commit();
  write("changed.ts","export function parse(){return 2;}\n");
  const {text,partial}=read();
  assert.equal(partial,true);
  assert.match(text,/^Test candidate nested\.test\.ts .*path only/m);
  assert.doesNotMatch(text,/^Test nested\.test\.ts /m);
});

it("retains executed suite and assertion callbacks but not uninvoked helpers",t=>{
  const {write,read,commit}=fixture(t);
  write("changed.ts","export function parse(){return 1;}\n");
  write("suite.test.ts",[
    'import {parse} from "./changed.ts";',
    'import {describe, it, test} from "node:test";',
    'import assert,{throws} from "node:assert/strict";',
    'describe("suite",()=>{',
    '  it("throws",()=>{ assert.throws(()=>parse()); });',
    '  it("named assertion",()=>{ throws(()=>parse()); });',
    '  it("called helper",()=>{ const helper=()=>parse(); helper(); });',
    '  it("uncalled helper",()=>{ const helper=()=>parse(); });',
    '  test.only("focused",()=>parse());',
    '  test.skip("skipped",()=>parse());',
    '});',
    'const register=()=>{ it("never registered",()=>{ parse(); }); };',
  ].join("\n"));
  commit();
  write("changed.ts","export function parse(){return 2;}\n");
  const {text}=read();
  assert.deepEqual([...text.matchAll(/^Test suite\.test\.ts L(\d+)-(\d+)/gm)].map(match=>match.slice(1)),
    [["5","5"],["6","6"],["7","7"],["9","9"]]);
});

it("does not credit Node tests or suites disabled by skip options",t=>{
  const {write,read,commit}=fixture(t);
  write("changed.ts","export function parse(){return 1;}\n");
  write("options.test.ts",[
    'import {describe,it,test} from "node:test";',
    'import {parse} from "./changed.ts";',
    'test("skipped",{skip:true},()=>parse());',
    'describe("skipped suite",{skip:true},()=>{',
    '  it("skipped descendant",()=>parse());',
    '});',
    'test("enabled",{skip:false},()=>parse());',
  ].join("\n"));
  commit();
  write("changed.ts","export function parse(){return 2;}\n");
  const {text,partial,reviewedCount}=read();
  assert.equal(partial,false);
  assert.equal(reviewedCount,1);
  assert.deepEqual(text.split("\n").filter(row=>row.startsWith("Test ")),
    ["Test options.test.ts L7-7 (import + call → parse)"]);
});

it("keeps Node test evidence when a later options spread may override skip",t=>{
  const {write,read,commit}=fixture(t);
  write("changed.ts","export function parse(){return 1;}\n");
  write("spread.test.ts",[
    'import {test} from "node:test";',
    'import {parse} from "./changed.ts";',
    'test("enabled by spread",{skip:true,...{skip:false}},()=>parse());',
    'test("still skipped",{...{skip:false},skip:true},()=>parse());',
  ].join("\n"));
  commit();
  write("changed.ts","export function parse(){return 2;}\n");
  assert.deepEqual(read(),{
    text:[
      "No boundary findings in changed files.",
      "Post-edit map: 2/2 shown/total.",
      "Changed changed.ts#parse L1-1 (public)",
      "Test spread.test.ts L3-3 (import + call → parse)",
    ].join("\n"),
    partial:false,reviewedCount:1,
  });
});

it("uses the last known skip value including computed Node option keys",t=>{
  const {write,read,commit}=fixture(t);
  write("changed.ts","export function parse(){return 1;}\n");
  write("computed.test.ts",[
    'import {test} from "node:test";',
    'import {parse} from "./changed.ts";',
    'const key = "skip";',
    'test("enabled",{skip:true,["skip"]:false},()=>parse());',
    'test("disabled",{skip:false,["skip"]:true},()=>parse());',
    'test("unrelated",{skip:true,["other"]:false},()=>parse());',
    'test("possibly enabled",{skip:true,[key]:false},()=>parse());',
  ].join("\n"));
  commit();
  write("changed.ts","export function parse(){return 2;}\n");
  const {text,partial,reviewedCount}=read();
  assert.equal(partial,false);
  assert.equal(reviewedCount,1);
  assert.deepEqual(text.split("\n").filter(line=>line.startsWith("Test ")),[
    "Test computed.test.ts L4-4 (import + call → parse)",
    "Test computed.test.ts L7-7 (import + call → parse)",
  ]);
});

it("keeps tests with only unreachable branches path-only, not exact",t=>{
  const {write,read,commit}=fixture(t);
  write("changed.ts","export function parse(){return 1;}\n");
  const imports='import {test} from "node:test";\nimport {parse} from "./changed.ts";\n';
  write("dead.test.ts",imports+[
    'test("dead if",()=>{ if (false) parse(); });',
    'test("dead else",()=>{ if (true) {} else parse(); });',
    'test("dead ternary",()=>false ? parse() : undefined);',
  ].join("\n"));
  write("reachable.test.ts",imports+[
    'test("else",()=>{ if (false) {} else parse(); });',
    'test("then",()=>{ if ((true)) parse(); });',
    'test("condition",()=>{ if (parse()) {} });',
    'test("ternary",()=>false ? undefined : parse());',
  ].join("\n"));
  commit();
  write("changed.ts","export function parse(){return 2;}\n");
  const {text,partial,reviewedCount}=read();
  assert.equal(partial,true);
  assert.equal(reviewedCount,1);
  assert.match(text,/^Test candidate dead\.test\.ts \(path only;/m);
  assert.deepEqual(text.split("\n").filter(line=>/^Test \S+ L/.test(line)),
    [3,4,5,6].map(n=>`Test reachable.test.ts L${n}-${n} (import + call → parse)`));
});

it("retains a method caller on the changed receiver, not a same-named property",t=>{
  const {write,read,commit}=fixture(t);
  const body="export class Calculator {\n  quote(){return 1;}\n}\n";
  write("changed.ts",body);
  write("consumer.ts",[
    'import {Calculator as Pricing} from "./changed.ts";',
    'export function invoice(){ const obj = new Pricing(); return obj.quote(); }',
    'export function decoy(obj:{quote():number}){ return obj.quote(); }',
    'export function typed(obj:Pricing){ return obj.quote(); }',
  ].join("\n"));
  commit();
  write("changed.ts",body.replace("return 1","return 2"));
  const {text}=read();
  assert.match(text,/^Caller consumer\.ts#invoice L2-2 .*Calculator\.quote/m);
  assert.match(text,/^Caller consumer\.ts#typed L4-4 .*Calculator\.quote/m);
  assert.doesNotMatch(text,/^Caller consumer\.ts#decoy/m);
});

it("retains non-JS/TS graph-backed callers and both directions of a public contract",t=>{
  const {write,read,commit}=fixture(t);
  const contract="public interface IPricer {\n  int Quote();\n}\n";
  const implementation="public class Calculator : IPricer {\n  public int Quote(){return 1;}\n  public int Invoice(){return Quote();}\n}\n";
  write("Contract.cs",contract);
  write("Calculator.cs",implementation);
  write("pricing.py","marker = True\n\ndef amount():\n    return 1\n");
  write("other.py","def fee():\n    return 3\n");
  write("invoice.py","from pricing import amount\n\ndef total():\n    return amount()\n");
  write("decoy.py","from pricing import marker\nfrom other import fee as amount\n\ndef total():\n    return amount()\n");
  commit();
  write("pricing.py","marker = True\n\ndef amount():\n    return 2\n");
  write("Calculator.cs",implementation.replace("return 1","return 2"));
  write("Contract.cs",contract.replace("int Quote();","int Quote(int qty=0);"));
  const {text}=read();
  assert.match(text,/^Caller Calculator\.cs#Calculator\.Invoice L3-3/m);
  assert.match(text,/^Caller invoice\.py#total L3-4 \(import \+ call → amount\)$/m);
  assert.doesNotMatch(text,/^Caller decoy\.py#/m);
  assert.match(text,/^Contract Contract\.cs#.*IPricer L1-3/m);
  assert.match(text,/^Implementation Calculator\.cs#.*Calculator L1-4/m);
});

it("does not map index hunks onto worktree lines when the staged edit is overwritten",t=>{
  const {git,write,read,commit}=fixture(t);
  const base="export function staged(){return 1;}\nexport function actual(){return 3;}\n";
  write("code.ts",base);
  commit();
  write("code.ts",base.replace("return 1","return 2"));
  git("add","code.ts");
  write("code.ts",base);
  const undone=read();
  assert.equal(undone.reviewedCount,0); // Preserve the net-worktree review counter.
  assert.equal(undone.partial,true);
  assert.match(undone.text,/staged and unstaged.*net worktree/);
  assert.doesNotMatch(undone.text,/#staged|^No changes\./);
  write("code.ts",`// shift\n${base.replace("return 3","return 4")}`);
  const result=read();
  assert.equal(result.partial,true);
  assert.equal(result.reviewedCount,1);
  assert.match(result.text,/^No boundary findings in changed files\.$/m);
  assert.match(result.text,/^Partial review: 1\/1 known paths; staged and unstaged edits may overlap/m);
  assert.match(result.text,/Changed .*code\.ts#actual L3-3/);
  assert.doesNotMatch(result.text,/#staged/);
});

it("maps ranges in untracked sources and staged-only patches",t=>{
  const {git,write,read,commit}=fixture(t);
  write("tracked.ts","export function tracked(){return 1;}\n");
  commit();
  assert.deepEqual(read(),{text:"No changes.",partial:false,reviewedCount:0});
  write("tracked.ts","export function tracked(){return 2;}\n");
  git("add","tracked.ts");
  write("[new] file.ts","// new\nexport function fresh(){\n  return 1;\n}\n");
  const result=read();
  assert.equal(result.partial,false);
  assert.equal(result.reviewedCount,2);
  assert.match(result.text,/Changed .*\[new\] file\.ts#fresh L2-4/);
  assert.match(result.text,/Changed .*tracked\.ts#tracked L1-1/);
});

it("does not assign deletion-only hunks to surviving neighbors",t=>{
  const {root,write,read,commit}=fixture(t);
  const adjacent="export function neighbor(){return 1;}\n";
  write("code.ts",`export function removed(){return 1;}\n${adjacent}`);
  write("gone.ts",adjacent);
  commit();
  write("code.ts",adjacent);
  fs.unlinkSync(path.join(root,"gone.ts"));
  const result=read();
  assert.equal(result.reviewedCount,2);
  assert.equal(result.partial,true);
  assert.match(result.text,/deletion-only/);
  assert.doesNotMatch(result.text,/#neighbor|^No changes\./);
});

it("reports binary and unavailable patch evidence without claiming a clean map",t=>{
  const {write,read,commit}=fixture(t);
  write("bad.ts","export function old(){return 1;}\n");
  commit();
  write(".gitattributes","bad.ts -diff\n");
  write("bad.ts","export function old(){return 2;}\n");
  const result=read();
  assert.equal(result.reviewedCount,2);
  assert.equal(result.partial,true);
  assert.match(result.text,/patch has no text ranges/);
  assert.doesNotMatch(result.text,/#old|^No changes\./);
});

it("bounds map output and discloses how many discovered rows were omitted",t=>{
  const {write,read,commit}=fixture(t);
  write("many.ts","");
  commit();
  write("many.ts",Array.from({length:40},(_,i)=>`export function item${i}(){return 1;}`).join("\n"));
  const result=read();
  assert.equal(result.reviewedCount,1);
  assert.equal(result.partial,true);
  const shown=result.text.match(/Post-edit map: (\d+)\/40 shown\/total \(partial\)/);
  assert(shown && +shown[1]>0 && +shown[1]<40,result.text);
  assert.match(result.text,/map output budget reached/);
  assert(Buffer.byteLength(result.text)<1800,result.text);
});

it("scopes a dirty checkout before parsing, keeping tracked edits first within both map limits",t=>{
  const {root,write,git,commit,read}=fixture(t);
  write("z.ts","export function total(){return 1;}\n");
  commit();
  write("z.ts","export function total(){return 2;}\n");
  git("add","z.ts");
  fs.mkdirSync(path.join(root,"odd"));
  const suffix="x".repeat(100);
  for(let i=0;i<16;i++){
    write(`odd/${i}.ts`,`export function unrelated${i}_${suffix}(){return 0;}\n`);
  }
  write("odd/huge.ts","x".repeat(262145));
  write("new file.ts","export function added(){}\n");
  const inventories:string[]=[];
  interceptGit(t,args=>{
    if(args.includes("status") || args.includes("--name-only") || args.includes("ls-files"))inventories.push(args.join(" "));
    return undefined;
  });
  const selected=guardDiff(root,["new file.ts","z.ts","z.ts"]);
  assert.equal(inventories.length,1);
  assert.match(inventories[0],/core.fsmonitor=false status/);
  assert.equal(selected.reviewedCount,2);
  assert.match(selected.text,/Changed z.ts#total/);
  assert.match(selected.text,/Changed new file.ts#added/);
  assert.doesNotMatch(selected.text,/odd\/|256 KiB|map limit/);
  const full=read();
  assert.match(full.text,/changed source map limit reached/);
  assert.match(full.text,/map output budget reached/);
  assert.match(full.text,/Changed z.ts#total/);
  assert.equal(guardDiff(root,[]).reviewedCount,0);
});

it("resolves exact paths relative to a nested project and excludes unrelated overlap",t=>{
  const {root,write,commit,git}=fixture(t);
  fs.mkdirSync(path.join(root,"app"));
  write("app/model.ts","export function model(){return 1;}\n");
  write("app/other.ts","export function other(){return 1;}\n");
  commit();
  write("app/model.ts","export function model(){return 2;}\n");
  write("app/other.ts","export function other(){return 2;}\n");
  git("add","app/other.ts");
  write("app/other.ts","export function other(){return 3;}\n");
  const result=guardDiff(path.join(root,"app"),["model.ts"]);
  assert.equal(result.reviewedCount,1);
  assert.match(result.text,/Changed model.ts#model/);
  assert.doesNotMatch(result.text,/overlap|other.ts/);
});
