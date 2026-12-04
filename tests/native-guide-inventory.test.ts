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
function fixture(t:TestContext,extraTracked: string[] = []) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gg-native-guide-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
  const repo=path.join(root,"repo"), linked=path.join(root,"linked");
  fs.mkdirSync(repo);
  git(repo,"init","-q","--object-format=sha1");
  git(repo,"config","core.autocrlf","false");
  git(repo,"config","index.version","2");
  for(let i=0;i<510;i++)put(repo,`fixtures/file-${i}.txt`,"");
  for (const file of extraTracked) put(repo,file,"");
  put(repo,".gitignore","ignored/\n.gentle-graph/\n");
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

function probe(root:string,term?:string,replace?:{index:string;replacement:string},traceFlags=false) {
  const trace=path.join(path.dirname(root),"git-trace.jsonl");
  fs.rmSync(trace,{force:true});
  const run=spawnSync(process.execPath,["-"],{
    input:`import childProcess from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const {GG_FIXTURE:root,GG_TERM:term,GG_INDEX:index,GG_REPLACEMENT:replacement,GG_TRACE_FLAGS:traceFlags}=process.env;
let flagReads=0;
if (traceFlags) {
  const read=Buffer.prototype.readUInt16BE;
  Buffer.prototype.readUInt16BE=function(...args){
    if (new Error().stack?.includes('git-index-paths.ts:')) flagReads++;
    return Reflect.apply(read,this,args);
  };
}
if (replacement) {
  // Replace the real index after the first real Git status, before the caller
  // can validate the snapshot. No fabricated Git output or wall-clock race.
  const exec=childProcess.execFileSync;
  let replaced=false;
  childProcess.execFileSync=(command,args,options)=>{
    const result=exec(command,args,options);
    if (!replaced && args.includes('status')) {
      fs.renameSync(replacement,index);
      replaced=true;
    }
    return result;
  };
  syncBuiltinESMExports();
}
if (term) {
  const {graphGuide}=await import('./lib/gentle-graph/index.ts');
  const guide=graphGuide(term,{projectRoot:root});
  console.log(JSON.stringify({modules:guide.recommendedModules.map(x=>x.file)}));
} else {
  const {gitWorkspaceInventory}=await import('./lib/gentle-graph/git-scope.ts');
  console.log(JSON.stringify({inventory:gitWorkspaceInventory(root),flagReads}));
}`,
    cwd:fileURLToPath(new URL("../",import.meta.url)),encoding:"utf8",windowsHide:true,
    env:{...process.env,GG_FIXTURE:root,GG_TERM:term??"",GG_INDEX:replace?.index??"",
      GG_REPLACEMENT:replace?.replacement??"",GG_TRACE_FLAGS:traceFlags?"1":"",
      GIT_TRACE2_EVENT:trace,GIT_OPTIONAL_LOCKS:"1"},
  });
  assert.ifError(run.error);
  assert.equal(run.status,0,run.stderr);
  const result=JSON.parse(run.stdout);
  const commands:string[][]=fs.readFileSync(trace,"utf8").trim().split(/\r?\n/)
    .map(line=>JSON.parse(line)).filter(event=>event.event==="start").map(event=>event.argv.slice(1));
  const inventoryCommands=commands.flatMap(args=>{
    if (args.includes("status")) return [args.find(arg=>arg.startsWith("--untracked-files="))??"status"];
    if (args.includes("ls-files")) return ["ls-files"];
    return [];
  });
  return {...result,inventoryCommands,commands};
}

function fingerprint(index:string) {
  const {dev,ino,size,ctimeNs,mtimeNs}=fs.statSync(index,{bigint:true});
  return {dev,ino,size,ctimeNs,mtimeNs};
}

it("uses one cache-compatible status and no ls-files in a fresh public guide without writing the index",t=>{
  const {linked}=fixture(t);
  git(linked,"config","core.untrackedCache","true");
  const expected=git(linked,"ls-files","-z","--cached").split("\0").filter(Boolean);
  git(linked,"status","--porcelain=v1","--untracked-files=normal");
  const index=padIndex(linked), before=fs.readFileSync(index), stats=fingerprint(index);
  // Force a tracked stat mismatch without changing the file content.
  fs.utimesSync(path.join(linked,"fresh.ts"),1_700_000_000,1_700_000_000);
  const guide=probe(linked,"freshToken");
  assert.ok(guide.modules.includes("fresh.ts"));
  assert.deepEqual(fingerprint(index),stats);
  assert.deepEqual(fs.readFileSync(index),before);
  assert.deepEqual(guide.inventoryCommands,["--untracked-files=normal"]);
  assert.deepEqual(guide.commands.find((args:string[])=>args.includes("status")),
    ["status","--porcelain=v1","-z","--no-renames","--untracked-files=normal"]);
  const {inventory,inventoryCommands}=probe(linked);
  assert.deepEqual(inventory,{files:expected,untracked:[],dirty:[]});
  assert.deepEqual(inventoryCommands,["--untracked-files=normal"]);
});

it("reads only the necessary bytes of validated index entries and preserves Git paths",t=>{
  const {linked}=fixture(t,["layout/with space.ts","layout/copiá 字.ts",`layout/${"ñ".repeat(47)}.ts`]);
  const expected=git(linked,"ls-files","-z","--cached").split("\0").filter(Boolean);
  const index=padIndex(linked), before=fs.readFileSync(index);
  const {inventory,inventoryCommands,flagReads}=probe(linked,undefined,undefined,true);
  assert.deepEqual(inventory,{files:expected,untracked:[],dirty:[]});
  assert.deepEqual(inventoryCommands,["--untracked-files=normal"]);
  assert.deepEqual(fs.readFileSync(index),before);
  assert.equal(flagReads,0);
});

it("only expands status for collapsed untracked directories and preserves staged and unstaged paths",t=>{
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
  const {inventory,inventoryCommands}=probe(linked);
  assert.deepEqual(inventory.files,gitPaths);
  assert.deepEqual(inventory.untracked,["deleted.ts","extra/nested/local-evidence.ts"]);
  assert.deepEqual(inventory.dirty,["deleted.ts","staged.ts","unstaged.ts","extra/nested/local-evidence.ts"]);
  assert.deepEqual(inventoryCommands,["--untracked-files=normal","--untracked-files=all"]);
  const guide=probe(linked,"evidence");
  assert.ok(guide.modules.includes("extra/nested/local-evidence.ts"));
  assert.ok(!guide.modules.some((file:string)=>file.startsWith("ignored/")));
  assert.deepEqual(guide.inventoryCommands,inventoryCommands);
  assert.deepEqual(fs.readFileSync(index),before);
  assert.equal(git(repo,"--no-optional-locks","status","--porcelain=v1","--untracked-files=all"),"");
});

it("uses the new tracked inventory when the worktree index is replaced during status",t=>{
  const {linked}=fixture(t);
  const tracked=git(linked,"ls-files","--cached","-z").split("\0").filter(Boolean);
  assert.ok(tracked.includes("fresh.ts"));
  const index=padIndex(linked), replacement=index+".replacement";
  fs.copyFileSync(index,replacement);
  fs.unlinkSync(path.join(linked,"fresh.ts"));
  execFileSync("git",["update-index","--force-remove","fresh.ts"],{
    cwd:linked,stdio:"pipe",windowsHide:true,env:{...process.env,GIT_INDEX_FILE:replacement},
  });
  const bytes=fs.readFileSync(replacement);
  const {inventory,inventoryCommands}=probe(linked,undefined,{index,replacement});
  assert.deepEqual(inventory.files,tracked.filter(file=>file!=="fresh.ts"));
  assert.deepEqual(inventory.untracked,[]);
  assert.deepEqual(inventoryCommands,process.platform==="linux"
    ? ["--untracked-files=normal","ls-files","--untracked-files=no"]
    : ["--untracked-files=normal","ls-files"]);
  assert.deepEqual(fs.readFileSync(index),bytes);
});
