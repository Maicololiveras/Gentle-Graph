import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {test, type TestContext} from "node:test";
import {syncGraphIndex, syncSymbolIndex} from "../../lib/gentle-graph/indexer.ts";
import {closeQuerySessions, sessionQuery, sessionQueryDetails} from "../../lib/gentle-graph/query-session.ts";

function git(root:string,...args:string[]) {
  return execFileSync("git",args,{cwd:root,encoding:"utf8",windowsHide:true}).trim();
}
function fixture(t:TestContext) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gg-trust-checkout-"));
  t.after(async()=>{
    await closeQuerySessions();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100});
  });
  return root;
}
function init(root:string) {
  git(root,"init","-qb","trace-fixture");
  git(root,"config","user.name","Graph Test");
  git(root,"config","user.email","graph@example.invalid");
  git(root,"config","core.autocrlf","false");
  git(root,"config","index.version","2");
  fs.writeFileSync(path.join(root,".gitignore"),".gentle-graph/\n");
}
function commit(root:string) {
  fs.writeFileSync(path.join(root,"entry.ts"),"export function traceEntry() { return true; }\n");
  git(root,"add",".");
  git(root,"commit","-qm","fixture");
  return git(root,"rev-parse","HEAD");
}

test("guide keeps checkout and index provenance across publication and reply caching",async t=>{
  const root=fixture(t);
  init(root);
  const head=commit(root);
  const query={kind:"guide",term:"traceEntry",root} as const;
  const cold=await sessionQueryDetails(query);
  assert.deepEqual(cold.trace,{checkout:{kind:"branch",branch:"trace-fixture",head,dirty:"clean"},index:"cold",cacheHit:false});
  assert.ok(cold.publication?.sources.length);
  assert.equal(cold.partial,false);
  const cached=await sessionQueryDetails(query);
  assert.deepEqual(cached.trace,{...cold.trace,cacheHit:true});
  assert.deepEqual(cached.publication,cold.publication);
  assert.deepEqual(cached.result,cold.result);
  assert.equal(cached.text,cold.text);
  assert.equal(await sessionQuery(query),cold.text);
  const warm=await sessionQueryDetails({...query,limit:1});
  assert.deepEqual(warm.trace,{...cold.trace,index:"warm"});
  // Staged non-source edits invalidate the snapshot immediately and prove dirty.
  fs.writeFileSync(path.join(root,"notes.txt"),"changed\n");
  git(root,"add","notes.txt");
  const dirty=await sessionQueryDetails(query);
  assert.deepEqual(dirty.trace,{checkout:{kind:"branch",branch:"trace-fixture",head,dirty:"dirty"},index:"warm",cacheHit:false});
});

for(const kind of ["inspect","impact"] as const) {
  test(`cold ${kind} searches do not certify cleanliness`,async t=>{
    const root=fixture(t);
    init(root);
    // The cold native index reader intentionally delegates small indexes to status.
    fs.mkdirSync(path.join(root,"tracked"));
    for(let i=0;i<510;i++)fs.writeFileSync(path.join(root,"tracked",`entry-${i}.txt`),"");
    const head=commit(root);
    git(root,"checkout","-q","--detach",head);
    const query={kind,term:"traceEntry",root};
    const result=await sessionQueryDetails(query);
    assert.deepEqual(result.trace?.checkout,{kind:"detached",head,dirty:"unknown"});
    assert.equal(result.trace?.index,"cold");
    assert.equal(result.trace?.cacheHit,false);
    assert.equal(result.partial,Boolean(result.trace?.partialReasons?.length));
    assert.ok(result.result);
  });
}

test("unborn and non-Git distinguish absence from an incomplete observation",async t=>{
  const root=fixture(t);
  const query={kind:"guide",term:"traceEntry",root} as const;
  // The system temp directory can itself sit inside a containing checkout.
  const previous=process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES=path.dirname(root).replaceAll("\\","/");
  t.after(()=>{
    if(previous===undefined)delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES=previous;
  });
  assert.deepEqual(syncGraphIndex(root).trace?.checkout,{kind:"no-git"});
  const plain=await sessionQueryDetails(query);
  assert.deepEqual(plain.trace?.checkout,{kind:"no-git"});
  await closeQuerySessions();
  git(root,"init","-qb","trace-fixture");
  const unborn=await sessionQueryDetails(query);
  assert.deepEqual(unborn.trace?.checkout,{kind:"unborn",branch:"trace-fixture",dirty:"clean"});
});

test("synchronous search scope carries native identity without certifying a cold search",t=>{
  const root=fixture(t);
  init(root);
  const head=commit(root);
  assert.deepEqual(syncSymbolIndex(root).trace,{checkout:{kind:"branch",branch:"trace-fixture",head,dirty:"unknown"},index:"cold"});
});

test("a Git scope failure returns a structured partial reply, not a deadline or completed analysis",t=>{
  const root=fixture(t);
  init(root);
  commit(root);
  fs.writeFileSync(path.join(root,".git","index"),"invalid index");
  const run=spawnSync(process.execPath,["-"],{
    input:`import {sessionQueryDetails, closeQuerySessions} from './lib/gentle-graph/query-session.ts';
try { console.log(JSON.stringify(await sessionQueryDetails({kind:'guide',term:'traceEntry',root:process.env.GG_TEST_ROOT}))); }
finally { await closeQuerySessions(); }`,
    cwd:fileURLToPath(new URL("../../",import.meta.url)),encoding:"utf8",windowsHide:true,
    env:{...process.env,GG_TEST_ROOT:root},
  });
  assert.ifError(run.error);
  assert.equal(run.status,0,run.stderr);
  assert.equal(run.stderr,"");
  const reply=JSON.parse(run.stdout);
  assert.equal(reply.partial,true);
  assert.deepEqual(reply.trace?.partialReasons,["git-error"]);
  assert.equal(reply.trace?.cacheHit,false);
  assert.ok(reply.result);
});
