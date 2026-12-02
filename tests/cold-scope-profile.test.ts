import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {it,type TestContext} from "node:test";

function git(root:string,...args:string[]) {
  return execFileSync("git",args,{cwd:root,encoding:"utf8",windowsHide:true});
}

function fixture(t:TestContext) {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"gg-cold-scope-"));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
  const root=path.join(temp,"parent"), linked=path.join(temp,"linked");
  fs.mkdirSync(root);
  git(root,"init","-q");
  git(root,"config","user.name","Graph Test");
  git(root,"config","user.email","graph@example.invalid");
  git(root,"config","index.version","2");
  git(root,"config","core.autocrlf","false");
  // Exercise the native index reader rather than its small-index fallback.
  fs.mkdirSync(path.join(root,"fixtures"));
  for(let i=0;i<510;i++)fs.writeFileSync(path.join(root,"fixtures",`entry-${i}.txt`),"");
  fs.writeFileSync(path.join(root,".gitignore"),"node_modules/\n");
  fs.writeFileSync(path.join(root,"auth.ts"),"export function verifyToken() { return true; }\n");
  git(root,"add",".");
  git(root,"commit","-qm","fixture");
  git(root,"worktree","add","--quiet","--detach",linked,"HEAD");
  return {root,linked};
}

function query(root:string,kind:"inspect"|"guide",term:string) {
  const run=spawnSync(process.execPath,["-"],{
    input:`import {sessionQueryDetails,closeQuerySessions} from './lib/gentle-graph/query-session.ts';
const q=JSON.parse(process.env.GRAPH_TEST_QUERY);
try {
  console.log(JSON.stringify(await sessionQueryDetails(q)));
  console.log(JSON.stringify(await sessionQueryDetails(q)));
} finally { await closeQuerySessions(); }`,
    cwd:fileURLToPath(new URL("../",import.meta.url)),windowsHide:true,encoding:"utf8",
    env:{...process.env,GENTLE_GRAPH_PROFILE:"1",GRAPH_TEST_QUERY:JSON.stringify({root,kind,term})},
  });
  assert.ifError(run.error);
  assert.equal(run.status,0,run.stderr);
  const replies=run.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
  assert.equal(replies.length,2);
  const [cold,repeat]=replies;
  assert.equal(cold.partial,false);
  assert.equal(repeat.partial,false);
  assert.equal(cold.text,repeat.text);
  const events=run.stderr.split(/\r?\n/).filter(line=>line.startsWith('{"graphProfile":')).map(line=>JSON.parse(line));
  const boundary=events.findIndex(e=>e.graphProfile==="scope" && e.cold);
  assert.notEqual(boundary,-1,run.stderr);
  return {text:cold.text,scopeEvents:events.slice(0,boundary)};
}

it("runs one native status and no staged diff when Windows cold guide rejects the quick proof", {skip:process.platform!=="win32"},t=>{
  const {linked}=fixture(t);
  fs.mkdirSync(path.join(linked,"node_modules"));
  fs.writeFileSync(path.join(linked,"node_modules","noise.ts"),"export function ignoredToken() { return false; }\n");
  fs.writeFileSync(path.join(linked,"session.ts"),"export function createSession() { return true; }\n");
  git(linked,"add","session.ts");
  fs.writeFileSync(path.join(linked,"caller.ts"),'import { createSession } from "./session";\nexport function openSession() { return createSession(); }\n');
  const {text,scopeEvents}=query(linked,"guide","createSession openSession");
  assert.match(text,/session\.ts/);
  assert.match(text,/caller\.ts/);
  assert.doesNotMatch(text,/node_modules|ignoredToken/);
  assert.deepEqual(scopeEvents.filter(e=>e.graphProfile==="git").map(e=>e.command),["status"]);
  assert.ok(scopeEvents.some(e=>e.phase==="plan" && e.detail==="guide-status"));
});

it("uses the Windows cold guide metadata plan for a tracked linked checkout", {skip:process.platform!=="win32"},t=>{
  const {root,linked}=fixture(t);
  fs.writeFileSync(path.join(linked,"auth.ts"),"export function verifySession() { return false; }\n");
  git(linked,"add","auth.ts");
  const {text,scopeEvents}=query(linked,"guide","verifySession");
  assert.match(text,/verifySession/);
  assert.doesNotMatch(query(root,"guide","verifyToken").text,/verifySession/);
  assert.deepEqual(scopeEvents.filter(e=>e.graphProfile==="git").map(e=>e.command),["diff"]);
  assert.ok(scopeEvents.some(e=>e.phase==="plan" && e.detail==="guide-metadata"));
});

it("uses one native status plan for Windows cold guide with a packed branch ref", {skip:process.platform!=="win32"},t=>{
  for(const ignored of [false,true]){
    const {root}=fixture(t);
    git(root,"pack-refs","--all","--prune");
    const ref=git(root,"symbolic-ref","HEAD").trim();
    assert.equal(fs.existsSync(path.join(root,".git",ref)),false);
    if(ignored)fs.mkdirSync(path.join(root,"node_modules"));
    fs.writeFileSync(path.join(root,"auth.ts"),"export function verifyPacked() { return true; }\n");
    git(root,"add","auth.ts");
    const {text,scopeEvents}=query(root,"guide","verifyPacked");
    assert.match(text,/auth\.ts.*verifyPacked/);
    assert.deepEqual(scopeEvents.filter(e=>e.graphProfile==="git").map(e=>e.operation),["status:v2"]);
    assert.ok(scopeEvents.some(e=>e.phase==="plan" && e.detail==="guide-generic-fallback"));
  }
});

it("profiles inspect preparation without replacing working-tree or untracked matches",t=>{
  const {linked}=fixture(t);
  fs.writeFileSync(path.join(linked,"tsconfig.json"),JSON.stringify({compilerOptions:{baseUrl:".",paths:{"@scope/*":["local/*"]}}}));
  fs.mkdirSync(path.join(linked,"local"));
  fs.writeFileSync(path.join(linked,"local","mint.ts"),"export function mint() { return false; }\n");
  fs.writeFileSync(path.join(linked,"auth.ts"),'import { mint } from "@scope/mint";\nexport function verifySession() { return mint(); }\n');
  fs.writeFileSync(path.join(linked,"caller.ts"),'import { verifySession } from "./auth";\nexport function openSession() { return verifySession(); }\n');
  const {text,scopeEvents}=query(linked,"inspect","verifySession");
  assert.match(text,/auth\.ts/);
  assert.match(text,/caller\.ts/);
  assert.match(text,/local\/mint\.ts/);
  const phases=["worker-create","layout","index","plan","snapshot"];
  assert.deepEqual(scopeEvents.filter(e=>e.graphProfile==="scopePhase").map(e=>e.phase),phases);
  for(const event of scopeEvents.filter(e=>e.graphProfile==="scopePhase")) {
    assert.equal(event.kind,"inspect");
    assert.ok(Number.isFinite(event.ms) && event.ms>=0);
  }
  assert.deepEqual(scopeEvents.filter(e=>e.graphProfile==="git").map(e=>e.operation).sort(),["grep:tracked","grep:untracked","ls-files:untracked"].sort());
});

it("keeps native Git inventory when a linked checkout has an unsupported index",t=>{
  const {linked}=fixture(t);
  git(linked,"update-index","--index-version=4");
  fs.writeFileSync(path.join(linked,"extra.ts"),"export function extraToken() { return true; }\n");
  const {text,scopeEvents}=query(linked,"guide","extraToken");
  assert.match(text,/extra\.ts.*extraToken/);
  assert.ok(scopeEvents.some(e=>e.graphProfile==="git" && e.command==="status"));
  assert.ok(scopeEvents.some(e=>e.graphProfile==="git" && e.command==="ls-files"));
});
