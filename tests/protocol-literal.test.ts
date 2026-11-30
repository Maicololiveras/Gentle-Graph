import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {it} from "node:test";
import {execFileSync} from "node:child_process";
import {graphGuide,graphInspect} from "../lib/gentle-graph/index.ts";
import {formatInspect} from "../lib/gentle-graph/format.ts";
import {loadGraphIndex} from "../lib/gentle-graph/store.ts";

it("guides and inspects exact protocol sites on a cold JIT worktree", t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"graph-protocol-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  function write(file:string,source:string){
    fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});
    fs.writeFileSync(path.join(root,file),source);
  }
  const opts={projectRoot:root};
  write("bridge.ts",'export function dispatch(method:string){\n if(method !== "get_item_count") return;\n if(method === "get_item_count") return read();\n}');
  write("contract.ts",'export const methods = ["get_item_count"];');
  write("tests/dispatch.test.ts",'export function test_dispatch(){ return call("get_item_count") }');
  write("fake.ts",'/* if (req === "get_item_count_summary") {} */\nexport function example(){return "get_item_count_extra"}');
  write("contracts/review/review-protocol.schema.json","{}");
  write("metrics.ts","export function count_items_total(){return 2}");
  for(let i=0;i<505;i++)write("other/"+i+".ts","export const other=1;");
  execFileSync("git",["init","-q"],{cwd:root});
  execFileSync("git",["add","."],{cwd:root});
  const result=formatInspect(graphInspect("get_item_count",opts));
  assert.match(result,/bridge\.ts:3 in dispatch L1-4/);
  assert.doesNotMatch(result,/fake\.ts/);
  assert(Object.keys(loadGraphIndex(root).files).length<10);
  assert.equal(graphInspect("count_items_total",opts)[0].symbol.name,"count_items_total");
  for(const intent of ["locate exact get_item_count protocol tests","implement get_item_count_summary"]){
    const guide=graphGuide(intent,opts);
    assert.deepEqual(guide.recommendedModules.slice(0,2).map(m=>m.file),["bridge.ts","contract.ts"]);
    assert.match(guide.recommendedModules[0].coordinate,/get_item_count @3/);
    assert(!guide.recommendedModules.some(m=>m.file.startsWith("tests/")));
    assert(!guide.boundaries.some(b=>b.includes("review-protocol")));
  }
  assert.equal(graphGuide("only tests for dispatch",opts).recommendedModules[0]?.file,"tests/dispatch.test.ts");
  assert.equal(graphInspect("no_such_method",opts).length,0);
});

it("ranks handler calls and table entries above an alphabetically earlier UI predicate",t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"graph-routes-"));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const files={"a-ui.ts":'export function badge(method:string){return method === "get_item_count"}',
  "y-map.ts":'export const handlers = {"set_item_count": applyCount};',
  "z-route.ts":'export function route(method:string){\n if(method === "get_item_count") return readCount();\n}',
  "contract.ts":'export const methods = ["get_item_count","set_item_count"];'};
 for(const [name,body] of Object.entries(files))fs.writeFileSync(path.join(root,name),body);
 const top=graphGuide("get_item_count and set_item_count",{projectRoot:root}).recommendedModules.slice(0,3).map(m=>m.file);
 assert.deepEqual(new Set(top),new Set(["z-route.ts","y-map.ts","contract.ts"]));assert.notEqual(top[0],"contract.ts");
});
