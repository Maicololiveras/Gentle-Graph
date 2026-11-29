import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {it} from "node:test";
import {graphGuide,graphInspect,graphImpact} from "../lib/gentle-graph/index.ts";
import {formatGuide} from "../lib/gentle-graph/format.ts";
import {resolveImport} from "../lib/gentle-graph/languages/registry.ts";
import {sessionQueryDetails,closeQuerySessions} from "../lib/gentle-graph/query-session.ts";
import {syncGraphIndex} from "../lib/gentle-graph/indexer.ts";
import {clearMemoryCache} from "../lib/gentle-graph/store.ts";

function fixture(t,files:Record<string,string>){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"graph-monorepo-"));
  for(const [file,source] of Object.entries(files)){
    fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});
    fs.writeFileSync(path.join(root,file),source);
  }
  t.after(async()=>{await closeQuerySessions();clearMemoryCache(root);fs.rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:100});});
  return root;
}
it("scopes the index to a package plus its first dependency hop",t=>{
  const projectRoot=fixture(t,{
    "app/ui.ts":'import {helper} from "@shared/helper";\nexport function render(){return helper()}',
    "tsconfig.json":'{"compilerOptions":{"paths":{"@shared/*":["shared/*"]}}}',
    "shared/helper.ts":'import {deep} from "./deep";\nexport function helper(){return deep()}',
    "shared/deep.ts":"export function deep(){return 1}",
    "app2/ui.ts":"export function render(){return 2}"
  });
  const opts={projectRoot,scope:"app"};
  assert.deepEqual(syncGraphIndex(projectRoot,opts).knownFiles.sort(),["app/ui.ts","shared/helper.ts"]);
  assert(graphImpact("helper",opts).affectedFiles.includes("app/ui.ts"));
  assert(graphInspect("helper",{projectRoot})[0].callers.some(c=>c.file==="app/ui.ts"));
  assert(!formatGuide(graphGuide("render ui",opts)).includes("app2"));
  assert.throws(()=>graphGuide("render",{projectRoot,scope:"../escape"}));
});
it("reads literal Svelte aliases safely and refreshes after a config edit in a live worker",async t=>{
  const config=(target:string)=>'throw Error("never execute"); export default {kit:{alias:{"$components":"'+target+'"}}}';
  const root=fixture(t,{"svelte.config.mjs":config("first"),"first/Card.svelte":"<p>first</p>",
    "second/Card.svelte":"<p>second</p>","ui/Page.svelte":'<script>import Card from "$components/Card.svelte";</script><Card/>',
    "ui/neighbor.ts":"export function neighbor(){}"});
  const ask=()=>sessionQueryDetails({kind:"guide",root,term:"Card",scope:"ui"});
  assert.match((await ask()).text,/first\/Card/);
  fs.writeFileSync(path.join(root,"svelte.config.mjs"),config("second"));
  const next=await ask();
  assert.equal(next.bootMs,0);
  assert.match(next.text,/second\/Card/);
  assert.doesNotMatch(next.text,/first\/Card/);
  const scope=syncGraphIndex(root,{scope:"ui"});
  assert.equal(resolveImport("ui/Page.svelte","./neighbor",scope.paths,root),"ui/neighbor.ts");
  for(const spec of ["$unknown/Card","$components/Missing.svelte","$app/state","$env/static/private","$service-worker"])
    assert.equal(resolveImport("ui/Page.svelte",spec,scope.paths,root),null);
  assert(graphInspect("second/Card.svelte#Card",{projectRoot:root})[0].callers.some(c=>c.file==="ui/Page.svelte"));
  assert(!graphInspect("first/Card.svelte#Card",{projectRoot:root})[0].callers.some(c=>c.file==="ui/Page.svelte"));
  assert(!graphImpact("first/Card.svelte",{projectRoot:root}).affectedFiles.includes("ui/Page.svelte"));
  assert(graphImpact("second/Card.svelte",{projectRoot:root}).affectedFiles.includes("ui/Page.svelte"));
});

const samples=[
  ["ts","export function Ticket(){ return Price() }","export function Price(){return 3}","price.test.ts"],
  ["py","def Ticket():\n    return Price()","def Price():\n    return 3","test_price.py"],
  ["go","package shop\nfunc Ticket() int { return Price() }","package shop\nfunc Price() int {return 3}","price_test.go"],
  ["rs","pub fn Ticket() -> i32 { Price() }","pub fn Price() -> i32 { 3 }","price_test.rs"],
  ["cs","public class Shop {\npublic int Ticket() {return Price();}\n}","public class Billing {\npublic int Price() {return 3;}\n}","PriceTests.cs"],
  ["svelte","<script>\nexport function Ticket(){return Price()}\n</script>","<script>\nexport function Price(){return 3}\n</script>","price.test.svelte"],
];
for(const [ext,entry,helper,testFile] of samples){
  for(const intent of ["ticket price","price ticket"]){
    it("golden "+ext+" guide for "+intent,t=>{
      const testBody=entry.replaceAll("Ticket","Verify");
      const root=fixture(t,{["shop/ticket."+ext]:entry,["shop/price."+ext]:helper,["shop/"+testFile]:testBody});
      const guide=graphGuide(intent,{projectRoot:root,scope:"shop"});
      const files=guide.recommendedModules.slice(0,3).map(m=>m.file);
      const result=formatGuide(guide);
      assert.equal(files.length,3,result);
      const expected=["shop/price."+ext,"shop/ticket."+ext,"shop/"+testFile];
      if(ext==="svelte")[expected[1],expected[2]]=[expected[2],expected[1]];
      assert.deepEqual(files,expected);
      const price=guide.recommendedModules.find(m=>m.file==="shop/price."+ext);
      const line=["cs","go","svelte"].includes(ext)?2:1;
      assert.equal(price.coordinate,(ext==="cs"?"Billing.":"")+"Price L"+line+"-"+(ext==="py"?2:line));
      assert.equal(price.caller,"shop/"+testFile+":"+(ext==="py"?2:line));
      assert.equal(price.associatedTest,"shop/"+testFile);
      assert(result.length<400,result);
    });
  }
}

it("resolves the local JS, Go and Cargo packages from static manifests",t=>{
  const root=fixture(t,{
    "jsconfig.json":'{"compilerOptions":{"baseUrl":"src","paths":{"@app/*":["modules/*"]}}}',
    "src/main.js":'import {ping} from "@app/utils";',
    "src/modules/utils.js":"export function ping(){}",
    "go.mod":"module example.com/shop\n",
    "cmd/main.go":'package main\nimport "example.com/shop/tax"\nfunc Main(){}',
    "tax/rates.go":"package tax\nfunc Rate(){}",
    "Cargo.toml":'[workspace]\nmembers = ["crates/*"]',
    "crates/billing/Cargo.toml":'[package]\nname = "billing-core"\nversion = "1"',
    "crates/billing/src/lib.rs":"pub fn charge() {}",
    "crates/cart/Cargo.toml":'[package]\nname = "cart"',
    "crates/cart/src/lib.rs":"use billing_core::charge;\npub fn cart() {}",
    "excluded/Cargo.toml":'[package]\nname="extra"',
    "excluded/src/lib.rs":"pub fn absent() {}",
  });
  const {paths}=syncGraphIndex(root);
  for(const [file,spec,expected] of [
    ["src/main.js","@app/utils","src/modules/utils.js"],
    ["cmd/main.go","example.com/shop/tax","tax/rates.go"],
    ["crates/cart/src/lib.rs","billing_core::charge","crates/billing/src/lib.rs"],
    ["crates/cart/src/lib.rs","extra::absent",null]
  ])assert.equal(resolveImport(file,spec,paths,root),expected,spec);
});

it("evicts the least recently used idle worker across four worktrees",async t=>{
  const roots=Array.from({length:4},(_,i)=>fixture(t,{["module"+i+".ts"]:"export function unique(){}"}));
  const ask=(root:string)=>sessionQueryDetails({kind:"guide",term:"unique",root});
  for(const root of roots)assert((await ask(root)).bootMs>0);
  assert.equal((await ask(roots[1])).bootMs,0);
  assert((await ask(roots[0])).bootMs>0);
  await closeQuerySessions();
  for(const root of roots)fs.rmSync(root,{recursive:true,force:true});
});
