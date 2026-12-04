import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {it} from "node:test";

it("resolves bounded guide evidence without loading the TypeScript compiler",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"graph-lexical-evidence-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:100}));
  fs.writeFileSync(path.join(root,"owner.ts"),[
    "export const HANDLER_KEYS = [",'  "order_dispatch_state",',"] as const;",
    'export const loadOrder=()=>1;',
  ].join("\n"));
  fs.writeFileSync(path.join(root,"dispatch.ts"),[
    'export function dispatch(method:string){',
    '  if (method === "order_dispatch_state") return loadOrder();',
    '}',
  ].join("\n"));
  fs.writeFileSync(path.join(root,"owner.test.ts"),[
    'import {loadOrder as persist} from "./owner.ts";',
    'describe("orders",()=>{',
    '  it("bound",()=>persist());',
    '  it("shadowed",()=>{ persist(); const persist=()=>0; });',
    '  it("second binder",()=>{ const x=0,persist=()=>0; persist(); });',
    '  it("parameter",(persist)=>persist());',
    '  it("catch binding",()=>{ try {} catch (persist) { persist(); } });',
    '  it("nested",()=>{function unused(){persist();}});',
    '  it("method definition",()=>{const holder={ unused(){persist();} };});',
    '  it("typed arrow definition",()=>{const unused=(value:string):void=>{persist();};});',
    '  it("regex and comment",()=>{ /persist()/.test(""); /* persist() */ });',
    '});',
  ].join("\n"));
  const script=path.join(root,"probe.mjs");
  fs.writeFileSync(script,`
    import {createRequire} from "node:module";
    import {guideTestRange,inferredDispatchSite,namedGuideConstant} from ${JSON.stringify(new URL("../lib/gentle-graph/guide-test-range.ts",import.meta.url).href)};
    const root=process.argv[2];
    const range=guideTestRange(root,"owner.test.ts",["loadOrder"],{literals:[],constant:false},spec=>spec==="./owner.ts");
    const constant=namedGuideConstant(root,"owner.ts",new Set(["HANDLER_KEYS"]));
    const dispatch=inferredDispatchSite(root,"dispatch.ts",["order","dispatch","state"]);
    const compilerLoaded=Object.keys(createRequire(import.meta.url).cache).some(file=>/[\\\\/]typescript[\\\\/]lib[\\\\/]typescript\\.js$/i.test(file));
    console.log(JSON.stringify({range,constant,dispatch,compilerLoaded}));
  `);
  const actual=execFileSync(process.execPath,[script,root],{encoding:"utf8",windowsHide:true});
  assert.deepEqual(JSON.parse(actual),{
    range:{symbol:"bound",start:3,end:3},
    constant:{symbol:"HANDLER_KEYS",start:1,end:3},
    dispatch:{file:"dispatch.ts",line:2,literal:"order_dispatch_state",role:"dispatch",weight:4},
    compilerLoaded:false,
  });
});
