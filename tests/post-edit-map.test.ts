import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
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
  write("consumer.ts",imports+"export function total(){return marker()+amount();}\n");
  write("consumer.test.ts",imports+'it("other amount", () => {\n  marker();\n  amount();\n});\n');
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
