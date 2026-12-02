import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {it,type TestContext} from "node:test";
import {fileURLToPath} from "node:url";

function git(root:string,...args:string[]) {
  return execFileSync("git",args,{cwd:root,encoding:"utf8",windowsHide:true});
}
function put(root:string,file:string,text:string) {
  const absolute=path.join(root,file);
  fs.mkdirSync(path.dirname(absolute),{recursive:true});
  fs.writeFileSync(absolute,text);
}
function fixture(t:TestContext) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gg-native-guide-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
  const repo=path.join(root,"repo"), linked=path.join(root,"linked");
  fs.mkdirSync(repo);
  git(repo,"init","-q","--object-format=sha1");
  git(repo,"config","core.autocrlf","false");
  git(repo,"config","index.version","2");
  for(let i=0;i<510;i++)put(repo,`fixtures/file-${i}.txt`,"");
  put(repo,".gitignore","ignored/\n");
  for(const file of ["fresh", "staged", "unstaged", "deleted"])
    put(repo,`${file}.ts`,`export function ${file}Token() { return true; }\n`);
  git(repo,"add",".");
  git(repo,"-c","user.name=Graph Test","-c","user.email=test@example.invalid","commit","-qm","fixture");
  git(repo,"worktree","add","--quiet","--detach",linked,"HEAD");
  return {repo,linked};
}

function padIndex(root:string) {
  // A legal optional extension crosses the large-index branch without
  // slowing the unit suite by materializing another 30,000 files.
  const file=git(root,"rev-parse","--path-format=absolute","--git-path","index").trim();
  const current=fs.readFileSync(file);
  assert.equal(current.readUInt32BE(4),2);
  const extra=Buffer.alloc(1_001_008);
  extra.write("GGEX");
  extra.writeUInt32BE(extra.length-8,4);
  const payload=Buffer.concat([current.subarray(0,-20),extra]);
  fs.writeFileSync(file,Buffer.concat([payload,createHash("sha1").update(payload).digest()]));
  return file;
}

function probe(root:string,term:string) {
  const run=spawnSync(process.execPath,["-"],{
    input:`import {gitWorkspaceInventory} from './lib/gentle-graph/git-scope.ts';
import {graphGuide} from './lib/gentle-graph/index.ts';
const {GG_FIXTURE:root,GG_TERM:term}=process.env;
const inventory=gitWorkspaceInventory(root);
console.error('GUIDE_START');
const guide=graphGuide(term,{projectRoot:root});
console.log(JSON.stringify({inventory,modules:guide.recommendedModules.map(x=>x.file),mode:guide.mode}));`,
    cwd:fileURLToPath(new URL("../",import.meta.url)),encoding:"utf8",windowsHide:true,
    env:{...process.env,GG_FIXTURE:root,GG_TERM:term,GENTLE_GRAPH_PROFILE:"1"},
  });
  assert.ifError(run.error);
  assert.equal(run.status,0,run.stderr);
  const result=JSON.parse(run.stdout);
  const beforeGuide=run.stderr.split("GUIDE_START")[0];
  const commands=beforeGuide.split(/\r?\n/).filter(line=>line.startsWith('{"graphProfile":"git"')).map(line=>JSON.parse(line).command);
  return {...result,commands};
}

it("reads a large linked worktree index with one status on the cold guide inventory path",t=>{
  const {linked}=fixture(t);
  const expected=git(linked,"ls-files","-z","--cached").split("\0").filter(Boolean);
  const index=padIndex(linked), before=fs.readFileSync(index);
  const {inventory,modules,commands}=probe(linked,"freshToken");
  assert.deepEqual(inventory,{files:expected,untracked:[],dirty:[]});
  assert.ok(modules.includes("fresh.ts"));
  assert.deepEqual(commands,["status"]);
  assert.deepEqual(fs.readFileSync(index),before);
});

it("collects staged, unstaged and nested untracked paths from one Git status",t=>{
  const {repo,linked}=fixture(t);
  put(linked,"staged.ts","export function stagedEvidence() { return true; }\n");
  git(linked,"add","staged.ts");
  put(linked,"unstaged.ts","export function unstagedEvidence() { return true; }\n");
  git(linked,"rm","--quiet","deleted.ts");
  // Git reports this path both as a staged deletion and as untracked.
  put(linked,"deleted.ts","export function recreatedToken() { return false; }\n");
  put(linked,"extra/nested/local-evidence.ts","export function localEvidence() { return true; }\n");
  put(linked,"ignored/noise-evidence.ts","export function ignoredEvidence() { return false; }\n");
  const gitPaths=git(linked,"ls-files","--cached","--others","--exclude-standard","--deduplicate","-z").split("\0").filter(Boolean);
  const originalStatus=git(linked,"--no-optional-locks","status","--porcelain=v1","--no-renames","--untracked-files=all","-z");
  assert.deepEqual(new Set(originalStatus.split("\0").filter(Boolean).map(x=>x.slice(3))),
    new Set(["deleted.ts","staged.ts","unstaged.ts","extra/nested/local-evidence.ts"]));
  const index=padIndex(linked), before=fs.readFileSync(index);
  const {inventory,modules,commands}=probe(linked,"evidence");
  assert.deepEqual(inventory.files,gitPaths);
  assert.deepEqual(inventory.untracked,["deleted.ts","extra/nested/local-evidence.ts"]);
  assert.deepEqual(inventory.dirty,["deleted.ts","staged.ts","unstaged.ts","extra/nested/local-evidence.ts"]);
  assert.ok(modules.includes("extra/nested/local-evidence.ts"));
  assert.ok(!modules.some((file:string)=>file.startsWith("ignored/")));
  assert.deepEqual(commands,["status"]);
  assert.deepEqual(fs.readFileSync(index),before);
  assert.equal(git(repo,"--no-optional-locks","status","--porcelain=v1","--untracked-files=all"),"");
});
