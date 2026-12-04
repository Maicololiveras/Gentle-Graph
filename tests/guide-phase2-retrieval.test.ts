import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {it,type TestContext} from "node:test";
import {graphGuide} from "../lib/gentle-graph/query-guide.ts";
import {clearMemoryCache} from "../lib/gentle-graph/store.ts";

function workspace(t:TestContext,files:Record<string,string>,mode?:"git"|"sqlite"){
  const projectRoot=fs.mkdtempSync(path.join(os.tmpdir(),"guide-phase2-"));
  t.after(()=>{
    clearMemoryCache(projectRoot);
    fs.rmSync(projectRoot,{recursive:true,force:true,maxRetries:6,retryDelay:100});
  });
  if(mode==="git")execFileSync("git",["init","-q"],{cwd:projectRoot,windowsHide:true});
  if(mode==="sqlite"){
    const storage=path.join(projectRoot,".gentle-graph");
    fs.mkdirSync(storage);
    new DatabaseSync(path.join(storage,"index.sqlite")).close();
  }
  for(const [name,source] of Object.entries(files)){
    const file=path.join(projectRoot,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,source);
  }
  return (intent:string,scope?:string)=>graphGuide(intent,{projectRoot,scope}).recommendedModules;
}

const expressRoute=(method:string,pathname:string)=>[
  'import express from "express";',
  'const app = express();',
  `app.${method}("${pathname}", (req, res) => res.send("ok"));`,
].join("\n");

it("finds exact HTTP evidence before the JIT shortlist and anchors it at the source line",t=>{
  const files:Record<string,string>={};
  for(let n=0;n<18;n++)files[`notes-${String(n).padStart(2,"0")}.ts`]=expressRoute("post","/notes");
  for(let n=0;n<500;n++)files[`extra/unit-${n}.ts`]="export const value = 1;";
  files["zz-controller.cs"]='public class MemoController {\n  [Route("notes")]\n  public int Read() => 1;\n}';
  files["zz-entry.ts"]=expressRoute("get","/notes");
  files["parent.ts"]=expressRoute("get","/");
  const guide=workspace(t,files,"git");
  const [exact,neutral,...others]=guide("GET /notes");
  assert.deepEqual([exact?.file,exact?.range?.start,exact?.range?.end,exact?.caller],["zz-entry.ts",3,3,undefined]);
  assert.equal(neutral?.file,"zz-controller.cs");
  assert.match(neutral?.coordinate??"",/\/notes (?:@2|L2-2)$/);
  assert.ok(!neutral?.coordinate?.includes("GET /notes"));
  assert.ok(others.every(module=>module.file!=="parent.ts" && !module.coordinate?.includes("GET /notes")));
});

it("ranks a wrong verb below a comparable file with no route evidence",t=>{
  const wrong="aa-notes.ts", noEvidence="zz-notes.ts";
  const source=(pathname:string)=>`${expressRoute("post",pathname)}\nexport function anchor() { return 1; }`;
  const guide=workspace(t,{[wrong]:source("/notes"),[noEvidence]:source("/unrelated")});
  const legacy=guide("notes");
  assert.deepEqual(legacy.map(module=>module.file),[wrong,noEvidence]);
  assert.equal(legacy[0].score,legacy[1].score);

  const ranked=guide("GET /notes");
  assert.deepEqual(ranked.map(module=>module.file),[noEvidence,wrong]);
  assert.ok(ranked[1].score<ranked[0].score);
  assert.deepEqual(ranked.map(module=>[module.coordinate,module.caller]),[
    ["anchor L4-4",undefined], ["anchor L4-4",undefined],
  ]);
});

it("penalizes the wrong verb before choosing the SQLite shortlist",t=>{
  const files:Record<string,string>={
    "aanotes.ts":`${expressRoute("post","/notes")}\nexport function listnotes() { return 1; }`,
  };
  // These substrings match lexically but not as SQLite FTS token prefixes.
  for(let n=0;n<15;n++)files[`zznotes-${String(n).padStart(2,"0")}.ts`]="export const value = 1;";
  const guide=workspace(t,files,"sqlite");
  // Its extra symbol match would lead the final rank if it made the Top 15.
  assert.deepEqual(guide("GET /notes").map(module=>module.file),[
    "zznotes-00.ts","zznotes-01.ts","zznotes-02.ts","zznotes-03.ts","zznotes-04.ts",
  ]);
});

it("uses bounded scoped route fallback, not client calls or parent routes",t=>{
  const guide=workspace(t,{
    "src/a-client.ts":'export function notes() { return fetch("/notes"); }',
    "src/a-parent.ts":expressRoute("get","/"),
    "src/z-origin.cs":'public class Handler {\n  [HttpGet("notes")]\n  public int Read() => 1;\n}',
    "outside/a-entry.ts":expressRoute("get","/notes"),
  });
  const [lead,...others]=guide("GET /notes","src");
  assert.equal(lead?.file,"src/z-origin.cs");
  assert.match(lead?.coordinate??"",/GET \/notes (?:@2|L2-2)$/);
  assert.equal(lead?.caller,undefined);
  assert.ok(others.every(module=>module.file.startsWith("src/") && !module.coordinate?.includes("GET /notes")));
  assert.ok(guide("show /notes","src").every(module=>!module.coordinate?.includes("/notes")));
});

it("recovers ES open misses using secondary lexemes below a direct literal",t=>{
  const files={"receipt.ts":"export function issueReceipt() { return 1; }","noise.ts":"export const unrelated = 1;"};
  const cold=workspace(t,files);
  assert.deepEqual(cold("emitir comprobante").map(module=>module.file),["receipt.ts"]);
  const literal=workspace(t,{...files,"comprobante.ts":"export function comprobante() { return 1; }"});
  assert.deepEqual(literal("emitir comprobante").map(module=>module.file),["comprobante.ts","receipt.ts"]);
  assert.deepEqual(literal("comprobante").map(module=>module.file),["comprobante.ts"]);
  assert.deepEqual(literal("emitir `comprobante`").map(module=>module.file),["comprobante.ts"]);
  assert.deepEqual(literal("emitir comprobante()").map(module=>module.file),["comprobante.ts"]);
});

it("prefers confirmed calls over import-only peers for open Guide, but does not change explicit intent",t=>{
  const guide=workspace(t,{
    "aa-orders.ts":`import { writeOrders } from './yy-orders.ts';
export function traceOrders() { return 0; }`,
    "yy-orders.ts":"export function writeOrders() { return 1; }",
    "zz-orders.ts":`import { writeOrders as persist } from './yy-orders.ts';
export function listOrders() { return persist(); }`,
  });
  const open=guide("locate orders workflow");
  assert.notEqual(open[0]?.file,"aa-orders.ts");
  assert.ok(open.findIndex(module=>module.file==="zz-orders.ts")<open.findIndex(module=>module.file==="aa-orders.ts"));
  assert.deepEqual(guide("locate `traceOrders` workflow").slice(0,1).map(module=>[module.file,module.range?.symbol]),[["aa-orders.ts","traceOrders"]]);
});
