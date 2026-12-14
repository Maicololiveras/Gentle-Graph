import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {test} from "node:test";
import {reportABC} from "../scripts/bench-shell/abc-report.mjs";

test("ABC compares only complete valid rounds and preserves missing edit timings",t=>{
  const out=fs.mkdtempSync(path.join(os.tmpdir(),"gg-abc-report-"));
  t.after(()=>fs.rmSync(out,{recursive:true,force:true}));
  const orders=["ABC","BCA","CAB"];
  const rows=orders.flatMap((order,i)=>[...order].map(arm=>({
    round:i+1,arm,folder:out,valid:i!==1 || arm!=="B",tokens:{A:120,B:150,C:90}[arm],
    costUSD:1,elapsedMs:10,firstEditMs:arm==="B" && i===2?null:2,
    tools:arm==="C"?{codemode:1,graph_inspect:1}:{read:1},nested:arm==="C"?{graph_inspect:1}:{}
  })));
  const manifest={out,orders,rows};
  reportABC(manifest);
  assert.deepEqual(manifest.validRounds,[1,3]);
  assert.equal(manifest.consolidated.tokens.CvsA,25);
  assert.equal(manifest.consolidated.tokens.CvsB,40);
  assert.equal(manifest.consolidated.firstEditMs.B.sum,null);
  assert.equal(manifest.consolidated.firstEditMs.CvsB,null);
  assert.match(fs.readFileSync(path.join(out,"informe-abc.md"),"utf8"),/1 \(1 anidadas\)/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out,"summary.json"))).rows.length,9);
});

test("ABC resolves the bundled executable and unbundled runtime from one pinned package",async t=>{
  const {resolvePiRuntime}=await import("../scripts/bench-shell/abc.mjs");
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"gg-abc-pi-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const metadata={name:"@earendil-works/pi-coding-agent",version:"1.6.0",main:"./dist/index.js",bin:{pi:"dist/bundle/cli.js"}};
  const manifest=path.join(root,"package.json");
  fs.writeFileSync(manifest,JSON.stringify(metadata));
  for(const name of [metadata.bin.pi,"dist/cli.js","dist/cli/setup.js","dist/main.js","dist/core/auth-storage.js","dist/core/model-runtime.js"]){
    const file=path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,name===metadata.bin.pi?'console.log("1.6.0")':"");
  }
  assert.deepEqual(resolvePiRuntime(root),{pkg:root,bin:path.join(root,metadata.bin.pi),cli:path.join(root,"dist/cli.js"),pi:"1.6.0"});
  fs.writeFileSync(manifest,JSON.stringify({...metadata,version:"0.85.1"}));
  assert.throws(()=>resolvePiRuntime(root),/1\.6\.0/);
});

test("ABC loads the Codex import-only provider from the selected Pi installation",async t=>{
  const {loadCodexOAuth}=await import("../scripts/bench-shell/abc-auth.mjs");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gg-abc-oauth-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const pkg=path.join(root,"node_modules","@earendil-works","pi-ai");
  fs.mkdirSync(pkg,{recursive:true});
  fs.writeFileSync(path.join(pkg,"package.json"),JSON.stringify({
    name:"@earendil-works/pi-ai",version:"1.6.0",type:"module",
    exports:{"./providers/*":{import:"./*.js"}},
  }));
  fs.writeFileSync(path.join(pkg,"openai-codex.js"),'export const openaiCodexProvider=()=>({auth:{oauth:{name:"fixture"}}})');
  assert.equal((await loadCodexOAuth(path.join(root,"cli.js"))).name,"fixture");
});

test("captures tracked and new files around ignored modules without changing the real index",async t=>{
  const {execFileSync}=await import("node:child_process");
  const {capturePatch}=await import("../scripts/bench-shell/abc-worktree.mjs");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"abc-patch-test-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync("git",args,{cwd:root,stdio:["ignore","pipe","pipe"]});
  git("init","-q");
  fs.writeFileSync(path.join(root,".gitignore"),"node_modules/\n*.ignored\n");
  fs.writeFileSync(path.join(root,"old"),"old\n");
  git("add",".");
  git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","fixture");
  for(const name of ["node_modules",".codegraph",".gentle-graph"]){
    fs.mkdirSync(path.join(root,name));
    fs.writeFileSync(path.join(root,name,"noise"),"ignored engine output");
  }
  assert.equal(capturePatch(root).length,0);
  fs.unlinkSync(path.join(root,"old"));
  fs.writeFileSync(path.join(root,"new [feature]"),Buffer.from([0,1,2,3]));
  fs.writeFileSync(path.join(root,"other.ignored"),"excluded");
  const status=git("status","--porcelain=v1","-z");
  const files=[];
  const patch=capturePatch(root,files).toString();
  assert.deepEqual(files,[{file:"new [feature]",before:null,after:""}]);
  assert.match(patch,/deleted file mode/);
  assert.match(patch,/new \[feature\]/);
  assert.match(patch,/GIT binary patch/);
  assert.doesNotMatch(patch,/node_modules|\.codegraph|\.gentle-graph|other\.ignored/);
  assert.deepEqual(git("status","--porcelain=v1","-z"),status);
});

test("cleanup retries locked worktrees and continues after a persistent error",async t=>{
  const {cleanWorktrees}=await import("../scripts/bench-shell/abc-worktree.mjs");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"abc-retry-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const [good,busy,preserve]=["good","busy","preserve"].map(name=>path.join(dir,name));
  const calls=[];
  const errors=await cleanWorktrees([["repo",good],["repo",busy],["repo",preserve]],(_root,cwd)=>{
    calls.push(cwd);
    if(cwd===busy)throw Error("locked");
  },new Set([preserve]),()=>true);
  assert.deepEqual(calls,[busy,busy,busy,busy,good]);
  assert.deepEqual(errors,[{cwd:busy,error:"Error: locked"}]);
});

test("cleanup removes an unregistered CodeGraph directory and preserves sibling worktrees",async t=>{
  const {execFileSync}=await import("node:child_process");
  const {cleanWorktrees}=await import("../scripts/bench-shell/abc-worktree.mjs");
  const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"abc-orphan-")));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,"repo"), arm=path.join(temp,"r3-gs-codegraph"), sibling=path.join(temp,"historical");
  fs.mkdirSync(root);
  const git=(...args)=>execFileSync("git",args,{cwd:root,windowsHide:true,stdio:"pipe"});
  git("init","-q");
  git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","--allow-empty","-qm","fixture");
  for(const dir of [arm,sibling])git("worktree","add","--detach",dir,"HEAD");
  let attempts=0;
  const errors=await cleanWorktrees([[root,arm]],()=>{
    attempts++;
    git("worktree","remove","--force",arm);
    fs.mkdirSync(path.join(arm,".codegraph"),{recursive:true});
    fs.writeFileSync(path.join(arm,".codegraph","index"),"residue");
    throw Error("Invalid argument");
  });
  assert.deepEqual(errors,[]);
  assert.equal(attempts,1);
  assert.equal(fs.existsSync(arm),false);
  assert.ok(fs.existsSync(path.join(sibling,".git")));
  assert.ok(git("worktree","list","--porcelain").toString().includes("historical"));
});

test("Windows job releases an orphan that holds a CodeGraph worktree open",{skip:process.platform!=="win32",timeout:30000},async t=>{
  const {openWindowsJob}=await import("../scripts/bench-shell/abc-job.mjs");
  const {runJobChild}=await import("../scripts/bench-shell/abc-auth.mjs");
  const {setTimeout:delay}=await import("node:timers/promises");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"abc-job-test-"));
  const arm=path.join(root,"r1-gs-codegraph");
  fs.mkdirSync(arm);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:200}));
  const worker=path.join(root,"mcp.cjs");
  fs.writeFileSync(worker,`process.once("message",()=>{
    process.disconnect();
    const p=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
    require("node:fs").writeFileSync("pid",String(p.pid));
    p.unref();
  })`);
  const job=await openWindowsJob();
  try {
    assert.equal(await runJobChild([worker],arm,process.env,path.join(root,"session.log"),"start",false,job),0);
    const pid=Number(fs.readFileSync(path.join(arm,"pid")));
    let stopped=false;
    for(let i=0;i<50 && !stopped;i++){
      try{process.kill(pid,0);}catch(error){if(error.code!=="ESRCH")throw error;stopped=true;}
      if(!stopped)await delay(100);
    }
    assert.ok(stopped,"MCP descendant should exit on job release");
    fs.rmSync(arm,{recursive:true});
  } finally {await job.close();}
});

test("B requires native bare CodeGraph; A and C reject both native and legacy CodeGraph",async()=>{
  const {checkTools,waitForLoadout}=await import("../scripts/bench-shell/abc-loadout.mjs");
  const tool="codegraph";
  const initial={active:["read"],registered:["gentle_shell",tool],model:"openai-codex/gpt-6.2-sol",thinking:"high"};
  let polls=0;
  const ready=await waitForLoadout(()=>++polls===1?initial:{...initial,active:["read",tool]},"B",{interval:1,timeout:3000});
  assert(checkTools(ready,"B"));
  const timeout=await waitForLoadout(()=>initial,"B",{timeout:0});
  assert(!checkTools(timeout,"B"));
  assert(!checkTools(timeout,"B",[{tool,success:false}]));
  assert(checkTools(timeout,"B",[{tool,success:true}]));
  assert(!checkTools({...timeout,thinking:"low"},"B",[{tool,success:true}]));
  assert(!checkTools(ready,"A"));
  const base={...initial,registered:["gentle_shell"]};
  const graph=["graph_guide","graph_inspect","graph_impact","graph_register_pattern"];
  const gentleGraph={...base,active:["read","graph_guide"],registered:[...base.registered,...graph]};
  assert(checkTools(base,"A"));
  assert(checkTools(gentleGraph,"C"));
  for(const legacy of ["mcp__codegraph__codegraph_explore","codegraph_explore"]){
    const wrong={...initial,active:[legacy],registered:[...base.registered,legacy]};
    assert(!checkTools(wrong,"B",[{tool:legacy,success:true}]));
  }
  for(const leaked of [tool,"mcp__codegraph__codegraph_explore","codegraph_explore"]){
    assert(!checkTools({...base,registered:[...base.registered,leaked]},"A"));
    assert(!checkTools({...gentleGraph,registered:[...gentleGraph.registered,leaked]},"C"));
  }
});

test("ABC gives only B the pinned package and scopes all agent homes and package manager state",async()=>{
  const {armSettings,armEnvironment}=await import("../scripts/bench-shell/abc.mjs");
  const root=path.resolve(os.tmpdir(),"abc-arm-fixture");
  const cwd=path.join(root,"host"),engine=path.join(root,"graph"),piCodegraph=path.join(root,"pi-codegraph");
  const binDir=path.join(root,"local","node_modules",".bin");
  for(const profile of ["default","multilayer","delegated"]){
    for(const arm of ["A","B","C"]){
      const home=path.join(root,profile,arm),agent=path.join(home,".pi","agent");
      assert.deepEqual(armSettings({cwd,engine,piCodegraph,profile,arm}),{
        packages:[cwd,...(arm==="B"?[piCodegraph]:arm==="C" && profile==="delegated"?[engine]:[])]
      });
      const inherited={Path:"ambient-path",SystemRoot:"windows-root",HOME:"ambient-home",GENTLE_SHELL_HOME:"ambient-shell",
        npm_config_prefix:"ambient-prefix",NODE_OPTIONS:"ambient-node-options",NODE_PATH:"ambient-modules",NODE_V8_COVERAGE:"ambient-coverage",
        GENTLE_PI_AGENTS_CHILD:"1",GENTLE_ABC_CONTROL_ROLE:"worker",GENTLE_ABC_KEEP_HOST_IPC:"1",CODEGRAPH_DIR:"ambient-db",
        GIT_DIR:"ambient-repo",TEMP:"ambient-temp",TMP:"ambient-tmp",NODE_EXTRA_CA_CERTS:"fixture-ca.pem",
        NODE_USE_SYSTEM_CA:"1",NODE_USE_ENV_PROXY:"1",HTTP_PROXY:"fixture-http",HTTPS_PROXY:"fixture-https",NO_PROXY:"fixture-exclusion"};
      const env=armEnvironment({cwd,home,agent,profile,arm,folder:root,binDir,cleanupCheck:true,inherited});
      for(const name of ["NODE_OPTIONS","NODE_PATH","NODE_V8_COVERAGE","GENTLE_PI_AGENTS_CHILD","GENTLE_ABC_CONTROL_ROLE",
        "GENTLE_ABC_KEEP_HOST_IPC","CODEGRAPH_DIR","GIT_DIR","NODE_EXTRA_CA_CERTS","NODE_USE_SYSTEM_CA","NODE_USE_ENV_PROXY","HTTP_PROXY","HTTPS_PROXY","NO_PROXY"])
        assert.equal(env[name],undefined,name);
      assert.equal(env.SystemRoot,"windows-root");
      assert.equal(env.GENTLE_PI_ORCHESTRATOR_MODE,profile==="delegated"?"full-delegation":undefined);
      assert.equal(env.TEMP,path.join(home,"tmp"));
      assert.equal(env.TMP,env.TEMP);
      for(const name of ["PI_CODING_AGENT_DIR","GENTLE_PI_AGENT_HOME","GENTLE_SHELL_HOME"])assert.equal(env[name],agent);
      assert.equal(env.HOME,home);
      assert.equal(env.PI_OFFLINE,"1");
      assert.equal(env.npm_config_prefix,undefined);
      assert.equal(env.NPM_CONFIG_PREFIX,path.join(home,"npm"));
      assert.equal(env.PATH,arm==="B"?[binDir,"ambient-path"].join(path.delimiter):"ambient-path");
      assert.deepEqual(Object.keys(env).filter(k=>k.toUpperCase()==="PATH"),["PATH"]);
    }
  }
});

test("pinned competitor rejects Git index flags that hide content from checkout validation",async t=>{
  const {execFileSync}=await import("node:child_process");
  const {assertVisibleTrackedFiles}=await import("../scripts/bench-shell/abc-codegraph.mjs");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"abc-competitor-index-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync("git",["-C",root,...args],{windowsHide:true,stdio:"ignore"});
  git("init","-q");
  const file="file.ts";
  fs.writeFileSync(path.join(root,file),"// tracked CodeGraph fixture\n");
  git("add",file);
  const invalid=path.join(root,"invalid-fixture");
  assertVisibleTrackedFiles(root,{...process.env,GIT_DIR:invalid,GIT_WORK_TREE:invalid,GIT_INDEX_FILE:invalid});
  for(const flag of ["assume-unchanged","skip-worktree"]){
    git("update-index","--"+flag,file);
    assert.throws(()=>assertVisibleTrackedFiles(root),/tracked files hidden by Git index flags/);
    git("update-index","--no-"+flag,file);
  }
});

test("B rejects replacement checkout content and snapshots the original pinned blobs",async t=>{
  const {execFileSync}=await import("node:child_process");
  const {resolvePiCodegraph,piCodegraphPin,platformEnvironment}=await import("../scripts/bench-shell/abc-codegraph.mjs");
  const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"abc-package-pin-")));
  const root=path.join(temp,"repo"),snapshot=path.join(temp,"snapshot"),file=path.join(root,"extension.ts");
  const saved=piCodegraphPin.sha;
  t.after(()=>{piCodegraphPin.sha=saved;fs.rmSync(temp,{recursive:true,force:true});});
  const env={...platformEnvironment(),GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",GIT_CEILING_DIRECTORIES:temp};
  execFileSync("git",["init","-q","--template=",root],{env});
  const git=(...args)=>execFileSync("git",["-C",root,"-c","core.autocrlf=input",
    "-c","user.name=Test","-c","user.email=test@example.invalid",...args],{env,encoding:"utf8"}).trim();
  fs.writeFileSync(path.join(root,"package.json"),JSON.stringify({version:piCodegraphPin.version}));
  const pinned=Buffer.from("// pinned source\n");
  fs.writeFileSync(file,pinned);
  git("add",".");
  piCodegraphPin.sha=git("commit-tree",git("write-tree"),"-m","original");
  git("update-ref","HEAD",piCodegraphPin.sha);
  fs.writeFileSync(file,"// replacement source\n");
  git("add","extension.ts");
  git("replace",piCodegraphPin.sha,git("commit-tree",git("write-tree"),"-m","replacement"));
  assert.equal(git("status","--porcelain"),"");
  assert.throws(()=>resolvePiCodegraph(root,snapshot),/modified or extra files/);
  assert(!fs.existsSync(snapshot));
  fs.writeFileSync(file,pinned);
  git("add","extension.ts");
  const hook=path.join(root,".git","hooks","post-index-change"),marker=path.join(root,".git","abc-hook-marker");
  fs.mkdirSync(path.dirname(hook),{recursive:true});
  fs.writeFileSync(hook,"#!/bin/sh\n: > .git/abc-hook-marker\n",{mode:0o755});
  fs.utimesSync(file,new Date(2000,0,1),new Date(2000,0,1));
  const index=path.join(root,".git","index"),before=fs.readFileSync(index);
  assert.equal(resolvePiCodegraph(root,snapshot),fs.realpathSync.native(root));
  assert.equal(fs.existsSync(marker),false);
  assert.deepEqual(fs.readFileSync(index),before);
  fs.writeFileSync(file,"// post-validation edit\n");
  assert.deepEqual(fs.readFileSync(path.join(snapshot,"extension.ts")),pinned);

  const {deflateSync}=await import("node:zlib");
  fs.writeFileSync(file,pinned);
  const remote=path.join(temp,"fixture-remote.git");
  git("clone","--bare","--no-hardlinks","-q",root,remote);
  const corrupt=(type,oid)=>{
    const loose=path.join(root,".git","objects",oid.slice(0,2),oid.slice(2));
    const previous=fs.readFileSync(loose), header=Buffer.from(`${type} 0\0`);
    fs.chmodSync(loose,0o600);
    fs.writeFileSync(loose,deflateSync(header));
    return ()=>fs.writeFileSync(loose,previous);
  };
  const unrelated=path.join(temp,"unrelated.txt");
  fs.writeFileSync(unrelated,"unreachable object\n");
  corrupt("blob",git("hash-object","-w",unrelated));
  const valid=path.join(temp,"valid-with-unrelated-corruption");
  assert.equal(resolvePiCodegraph(root,valid),fs.realpathSync.native(root));
  assert.deepEqual(fs.readFileSync(path.join(valid,"extension.ts")),pinned);

  const rejected=path.join(temp,"rejected-snapshot");
  const objects=[["commit",piCodegraphPin.sha],["tree",git("write-tree")],["blob",git("rev-parse",":extension.ts")]];
  for(const [type,oid] of objects){
    const restore=corrupt(type,oid);
    try{
      assert.throws(()=>resolvePiCodegraph(root,rejected),/pi-codegraph object integrity check failed/,type);
      assert(!fs.existsSync(rejected),type);
    }finally{restore();}
  }
  git("config","remote.origin.url",remote);
  git("config","remote.origin.promisor","true");
  const missing=objects[2][1],loose=path.join(root,".git","objects",missing.slice(0,2),missing.slice(2));
  fs.unlinkSync(loose);
  assert.throws(()=>resolvePiCodegraph(root,rejected),/pi-codegraph object integrity check failed for blob/);
  assert(!fs.existsSync(rejected));
  assert(!fs.existsSync(loose));
  assert(!fs.existsSync(path.join(root,".git","objects","pack")) ||
    fs.readdirSync(path.join(root,".git","objects","pack")).length===0,"did not retrieve the missing object");
});

test("ABC rejects a legacy preparation command before setup",async()=>{
  const {spawnSync}=await import("node:child_process");
  const p=spawnSync(process.execPath,["scripts/bench-gentle-shell.mjs","--abc","--cleanup-check"],{
    encoding:"utf8",env:{SystemRoot:process.env.SystemRoot,CODEGRAPH_PREPARE_ARGV:'["custom-init"]',
      GENTLE_ABC_PI_CODEGRAPH:"fixture-checkout",GENTLE_ABC_CODEGRAPH_PREFIX:"fixture-prefix"}
  });
  assert.equal(p.status,1);
  assert.equal(p.stdout,"");
  assert.match(p.stderr,/Error: Unset CODEGRAPH_PREPARE_ARGV; ABC initializes CodeGraph from GENTLE_ABC_CODEGRAPH_PREFIX\./);
});

test("ABC rejects a legacy MCP configuration before setup",async()=>{
  const {spawnSync}=await import("node:child_process");
  const p=spawnSync(process.execPath,["scripts/bench-gentle-shell.mjs","--abc","--cleanup-check"],{
    encoding:"utf8",env:{SystemRoot:process.env.SystemRoot,GENTLE_ABC_MCP_CONFIG:"fixture-mcp.json",
      GENTLE_ABC_PI_CODEGRAPH:"fixture-checkout",GENTLE_ABC_CODEGRAPH_PREFIX:"fixture-prefix"}
  });
  assert.equal(p.status,1);
  assert.equal(p.stdout,"");
  assert.match(p.stderr,/Error: Unset GENTLE_ABC_MCP_CONFIG; ABC loads the pinned native pi-codegraph package in arm B\./);
});

test("timed-out child is terminated and its job released even when writing the timeout log fails",async t=>{
  const {runJobChild}=await import("../scripts/bench-shell/abc-auth.mjs");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"abc-timeout-")),log=path.join(root,"probe.log");
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=fs.writeSync,jobEvents=[];
  let writes=0;
  t.mock.method(fs,"writeSync",(...args)=>{
    if(typeof args[1]==="string" && args[1].includes("Benchmark child exceeded")){writes++;throw Error("fixture ENOSPC");}
    return write(...args);
  });
  const job={attach:()=>jobEvents.push("attach"),release:()=>jobEvents.push("release")};
  assert.equal(await runJobChild(["-e","setTimeout(()=>process.exit(0),1000)"],root,{},log,"start",true,job,150),1);
  assert.deepEqual(jobEvents,["attach","release"]);
  assert.equal(writes,1);
});

test("delegated child loadout requires native callable CodeGraph only in B",async()=>{
  const {checkChildCodegraph}=await import("../scripts/bench-shell/delegated/control.mjs");
  assert.doesNotThrow(()=>checkChildCodegraph({active:[],callable:["codegraph"]},"B"));
  assert.throws(()=>checkChildCodegraph({active:["codegraph"],callable:["mcp__codegraph__codegraph_explore"]},"B"),/native callable codegraph/);
  for(const arm of ["A","C"]){
    assert.doesNotThrow(()=>checkChildCodegraph({active:["read"],callable:["read"]},arm));
    assert.throws(()=>checkChildCodegraph({active:[],callable:["codegraph"]},arm),/Unexpected CodeGraph/);
  }
});

test("zero-model evidence records the exact pi-codegraph pin in both formats",t=>{
  const out=fs.mkdtempSync(path.join(os.tmpdir(),"gg-abc-pinned-report-"));
  t.after(()=>fs.rmSync(out,{recursive:true,force:true}));
  const pin={sha:"fbe9124d22a8b06aceada65792561e66d18acdf2",version:"0.1.0"};
  reportABC({out,orders:["ABC"],rows:[],preflight:"passed",probeOnlyCredentials:true,preflightCount:3,piCodegraph:pin});
  const summary=JSON.parse(fs.readFileSync(path.join(out,"summary.json"),"utf8"));
  assert.deepEqual(summary.piCodegraph,pin);
  assert.deepEqual(summary.rows,[]);
  const markdown=fs.readFileSync(path.join(out,"informe-abc.md"),"utf8");
  assert.match(markdown,/pi-codegraph[^\n]*0\.1\.0[^\n]*fbe9124d22a8b06aceada65792561e66d18acdf2/);
  assert.match(markdown,/0 model sessions/);
});

test("CodeGraph preflight prepares a nonempty local index through the pinned Node launcher",async t=>{
  const {prepareCodegraphIndex}=await import("../scripts/bench-shell/abc-codegraph.mjs");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"abc-codegraph-index-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const entry=path.join(root,"npm-shim.js"),dir=path.join(root,".codegraph");
  const expected=[process.execPath,entry,"init","--yes","--local-only"];
  await assert.rejects(async()=>prepareCodegraphIndex({entry},root,async()=>1),/CodeGraph initialization failed/);
  await assert.rejects(async()=>prepareCodegraphIndex({entry},root,async()=>0),/nonempty CodeGraph index/);
  const setupArgv=await prepareCodegraphIndex({entry},root,async argv=>{
    assert.deepEqual(argv,expected);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir,"codegraph.db"),"fixture");
    return 0;
  });
  assert.deepEqual(setupArgv,expected);
  const {savePreflight}=await import("../scripts/bench-shell/abc.mjs");
  for(const arm of ["A","B","C"]){
    const evidence={arm,packages:[root],cleanTypecheck:0};
    savePreflight(root,evidence,arm==="B"?setupArgv:undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,"preflight.json"),"utf8")),
      {...evidence,setupArgv:arm==="B"?expected:null});
  }
});

test("a Windows short-path alias and the long root identify the same daemon",async t=>{
  const {createHash}=await import("node:crypto");
  const {canonicalPath,observeDaemon,waitForDaemonExit}=await import("../scripts/bench-shell/abc-codegraph.mjs");
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),"abc-short-path-"));
  t.after(()=>fs.rmSync(scratch,{recursive:true,force:true}));
  let alias=path.join(scratch,"runneradmin fixture");
  fs.mkdirSync(alias);
  const root=fs.realpathSync.native(alias);
  if(alias.toLowerCase()===root.toLowerCase()){
    alias=path.join(scratch,"RUNNER~1");
    // If the volume did not generate this short name, exercise a directory alias instead.
    if(!fs.existsSync(alias))fs.symlinkSync(root,alias,process.platform==="win32"?"junction":"dir");
    else t.diagnostic("Using the real NTFS short name RUNNER~1");
  }
  assert.equal(fs.realpathSync.native(alias),root);
  const missing=path.join(root,"missing");
  assert.equal(canonicalPath(missing),path.resolve(missing));
  const home=path.join(root,"home"),registry=path.join(home,".codegraph","daemons");
  const key=createHash("sha256").update(process.platform==="win32"?root.toLowerCase():root).digest("hex").slice(0,16);
  const record={root:alias,pid:100,version:"1.6.4",socketPath:"fixture",startedAt:1};
  fs.mkdirSync(registry,{recursive:true});
  fs.writeFileSync(path.join(registry,key+".json"),JSON.stringify(record));
  assert.deepEqual(await observeDaemon(alias,home,{timeout:0,isAlive:()=>true}),{...record,root});
  assert.deepEqual(await waitForDaemonExit(root,home,record,{timeout:0,isAlive:()=>false}),{gone:true,pids:[100],livePids:[]});
});

test("daemon evidence binds the live registry record to B and checks both witnessed and newly discovered PIDs after release",async t=>{
  const {createHash}=await import("node:crypto");
  const {codegraphReleaseGuard,observeDaemon,waitForDaemonExit}=await import("../scripts/bench-shell/abc-codegraph.mjs");
  const temp=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"abc-daemon-evidence-")));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,"Arm-B"),home=path.join(temp,"home-b");
  const registry=path.join(home,".codegraph","daemons"),index=path.join(root,".codegraph");
  const canonical=process.platform==="win32"?root.toLowerCase():root;
  const key=createHash("sha256").update(canonical).digest("hex").slice(0,16);
  const registryFile=path.join(registry,key+".json"),lockFile=path.join(index,"daemon.pid");
  fs.mkdirSync(registry,{recursive:true});
  fs.mkdirSync(index,{recursive:true});
  const record={pid:100,version:"1.6.4",socketPath:"codegraph-test",startedAt:1};
  const live=new Set([100,101,102]);
  const options={timeout:0,isAlive:pid=>live.has(pid)};
  const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data));
  write(registryFile,{...record,root:path.join(temp,"unrelated")});
  write(lockFile,record);
  await assert.rejects(observeDaemon(root,home,options),/matching live CodeGraph registry record/);
  write(registryFile,{...record,root});
  live.delete(100);
  await assert.rejects(observeDaemon(root,home,options),/matching live CodeGraph registry record/);
  live.add(100);
  const witness=await observeDaemon(root,home,options);
  assert.deepEqual(witness,{...record,root});
  // Registry may be removed or replaced at shutdown. The previous witness still matters.
  write(registryFile,{...record,root:path.join(temp,"unrelated"),pid:102});
  write(lockFile,{...record,pid:101});
  assert.deepEqual(await waitForDaemonExit(root,home,witness,options),{gone:false,pids:[100,101],livePids:[100,101]});
  live.delete(100);
  assert.deepEqual(await waitForDaemonExit(root,home,witness,options),{gone:false,pids:[100,101],livePids:[101]});
  live.delete(101);
  assert.deepEqual(await waitForDaemonExit(root,home,witness,options),{gone:true,pids:[100,101],livePids:[]});
  assert(live.has(102),"unrelated PID is never stopped");
  write(registryFile,{...record,root,pid:103});
  live.add(103);
  assert.deepEqual(await waitForDaemonExit(root,home,witness,options),{gone:false,pids:[100,103,101],livePids:[103]});

  // Unreadable root-bound cleanup data fails closed and keeps probe error evidence.
  fs.writeFileSync(lockFile,"{");
  const guard=codegraphReleaseGuard({cwd:root,home,folder:temp});
  await assert.rejects(guard("preflight",async()=>{throw Error("fixture Pi failure");}),/codegraph-daemon\.json.*fixture Pi failure/);
  const evidence=JSON.parse(fs.readFileSync(path.join(temp,"codegraph-daemon.json"),"utf8"));
  assert.equal(evidence.root,root);
  assert.equal(evidence.checks[0].gone,false);
  assert.equal(evidence.checks[0].runError,"Error: fixture Pi failure");

  const observation=path.join(temp,"codegraph-daemon-observed.json");
  write(lockFile,witness);write(registryFile,witness);write(observation,{record:witness});
  t.mock.method(process,"kill",(pid,signal)=>{
    assert.equal(signal,0);
    if(!live.has(pid))throw Object.assign(Error("fixture exited"),{code:"ESRCH"});
    return true;
  });
  const released=codegraphReleaseGuard({cwd:root,home,folder:temp});
  assert.equal(await released("preflight",async()=>0,{expectWitness:true}),0);
  live.add(witness.pid); // Unrelated process reuses the released PID.
  assert.equal(await released("role",async()=>0),0);
  const report=JSON.parse(fs.readFileSync(path.join(temp,"codegraph-daemon.json"),"utf8"));
  assert.deepEqual(report.observed,witness);
  assert.deepEqual(report.checks.map(({gone,pids})=>[gone,pids]),[[true,[100]],[true,[]]]);
  write(registryFile,{...witness,startedAt:2});
  await assert.rejects(released("measured",async()=>0),/daemon still live.*100/);
});

test("profile contracts keep default assets identical and select a separate multilayer acceptance suite",async()=>{
  const {createHash}=await import("node:crypto");
  const {profileArgs}=await import("../scripts/bench-shell/abc.mjs");
  const original=profileArgs(["shell"]),multi=profileArgs(["--profile","multilayer","shell","--cleanup-check"]);
  assert.deepEqual(profileArgs(["shell","--profile","default"]),original);
  const digest=file=>createHash("sha256").update(fs.readFileSync(file,"utf8").replaceAll("\r\n","\n")).digest("hex");
  assert.equal(digest(original.taskFile),"7a41dd9fa69493dd602ef1d0ce2089e779e8e13eaed67a4c04d299fe8e58b5e3");
  assert.equal(digest(original.verifier),"171e9b467c4d37cd27fad6c5ff06122866abe54dcd555231960d3a2938d9ab45");
  assert.equal(multi.profile,"multilayer");assert.deepEqual(multi.args,["shell","--cleanup-check"]);
  assert.notEqual(multi.verifier,original.verifier);
  assert.match(fs.readFileSync(multi.taskFile,"utf8"),/get_subscription_usage_summary/);
  assert.match(fs.readFileSync(multi.verifier,"utf8"),/get_subscription_usage_summary/);
  assert.throws(()=>profileArgs(["--profile","typo"]));
});

test("archives rotated C telemetry and reconciles direct, nested and missing calls",async t=>{
  const {collectTelemetry}=await import("../scripts/bench-shell/abc-telemetry.mjs");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"graph-abc-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,".gentle-graph");fs.mkdirSync(dir);
  const row={sessionId:"session",callId:"a",tool:"graph_guide",worktreeRoot:root,viaCodemode:false,bootMs:5,workMs:7,cacheHit:false};
  fs.writeFileSync(path.join(dir,"telemetry.prev.jsonl"),JSON.stringify(row));
  fs.writeFileSync(path.join(dir,"telemetry.jsonl"),[row,{...row,callId:"b",viaCodemode:true,cacheHit:true}].map(x=>JSON.stringify(x)).join("\n"));
  const result=collectTelemetry(root,root,["a","c"].map(id=>({id,tool:row.tool})));
  assert.deepEqual(result.calls.map(e=>[e.callId,e.linked,e.viaCodemode,e.cacheHit]),[["a",true,false,false],["b",false,true,true]]);
  assert.equal(result.missing,1);assert.equal(result.malformed,0);
  assert(fs.existsSync(path.join(root,"telemetry.prev.jsonl")));
});

test("delegated archives child evidence and persists the measured arm",async t=>{
  const {runMeasuredArm}=await import("../scripts/bench-shell/abc.mjs");
  const {execFileSync}=await import("node:child_process");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gg-delegated-arm-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const cwd=path.join(root,"repo"), folder=path.join(root,"arm"), sessions=path.join(folder,"sessions");
  const agent=path.join(root,"agent"), modules=path.join(root,"modules");
  const verifier=path.join(root,"verify.mjs"), tsc=path.join(modules,"typescript/bin/tsc");
  for(const dir of [cwd,sessions,path.dirname(tsc)]) fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(verifier,"export {};\n");
  fs.writeFileSync(tsc,"process.exit(0);\n");
  const git=(...args)=>execFileSync("git",args,{cwd});
  git("init","-q");
  fs.writeFileSync(path.join(cwd,"source.txt"),"before\n");
  git("add","source.txt");
  git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","fixture");
  const manifest={out:root,orders:["ABC"],profile:"delegated",rows:[]};
  const env={...process.env,PI_CODING_AGENT_DIR:agent};
  const arm={r:1,arm:"C",cwd,folder,sessions,env,cgDir:path.join(cwd,".codegraph")};
  const readJSON=file=>JSON.parse(fs.readFileSync(file,"utf8"));
  const proxy={NODE_USE_ENV_PROXY:"1",HTTP_PROXY:"http://proxy.test:8080",HTTPS_PROXY:"http://proxy.test:8443",NO_PROXY:"localhost"};
  const inherited={node_extra_ca_certs:"fixture-ca.pem",node_use_system_ca:"1",NODE_OPTIONS:"fixture-hook",...proxy};
  for(const name of Object.keys(proxy))delete env[name];
  delete env.NODE_EXTRA_CA_CERTS;
  delete env.NODE_USE_SYSTEM_CA;
  delete env.NODE_OPTIONS;
  delete env.node_extra_ca_certs;
  await runMeasuredArm(arm,{profile:"delegated",manifest,modules,verifier,retained:new Set(),inherited},async ({env:piEnv})=>{
    assert.equal(piEnv.NODE_EXTRA_CA_CERTS,"fixture-ca.pem");
    assert.equal(piEnv.NODE_USE_SYSTEM_CA,"1");
    assert.equal(env.NODE_USE_SYSTEM_CA,undefined);
    for(const [name,value] of Object.entries(proxy))assert.equal(piEnv[name],value,name);
    assert.equal(piEnv.NODE_OPTIONS,undefined);
    assert.equal(env.NODE_EXTRA_CA_CERTS,undefined);
    const child=path.join(agent,"gentle-agents");
    for(const dir of ["tasks","sessions"]) fs.mkdirSync(path.join(child,dir),{recursive:true});
    fs.writeFileSync(path.join(child,"tasks","worker.json"),JSON.stringify({role:"worker"}));
    const transcript=tokens=>JSON.stringify({message:{role:"assistant",provider:"openai-codex",
      model:"gpt-6.2-sol",usage:{totalTokens:tokens}}})+"\n";
    fs.writeFileSync(path.join(child,"sessions","worker.jsonl"),transcript(7));
    fs.writeFileSync(path.join(sessions,"parent.jsonl"),JSON.stringify({type:'session',id:'parent'})+'\n'+transcript(11));
    const at=Date.now();
    fs.writeFileSync(path.join(child,'tasks','verify.json'),JSON.stringify({task:{id:'v',parentSessionId:'parent',agent:'gentle-ai-verify',startedAt:at,endedAt:at+5,sessionPath:'/isolated/verify.jsonl'}}));
    fs.writeFileSync(path.join(child,'sessions','verify.jsonl'),JSON.stringify({type:'session',id:'verify'}));
    const nav=[{time:at-2,phase:'end',session:'parent',id:'g',tool:'graph_guide'},
      {time:at-1,phase:'start',session:'parent',id:'failed',tool:'edit'},
      {time:at,phase:'end',session:'parent',id:'failed',tool:'edit',error:true},
      {time:at,phase:'start',session:'parent',id:'ok',tool:'edit'},
      {time:at+1,phase:'end',session:'parent',id:'ok',tool:'edit',error:false},
      ...['graph_guard_diff','read','grep'].map((tool,i)=>({time:at+i,session:'verify',tool,phase:'start',id:tool})),
      {time:at,phase:'start',session:'parent',id:'other',tool:'read'}];
    fs.writeFileSync(path.join(folder,'navigation.jsonl'),nav.map(e=>JSON.stringify(e)).join('\n'));
    fs.writeFileSync(path.join(folder,'calls.jsonl'),nav.filter(e=>e.phase==='start').map(e=>JSON.stringify(e)).join('\n'));
    fs.writeFileSync(path.join(folder,"active-tools.json"),JSON.stringify({model:"openai-codex/gpt-6.2-sol",
      thinking:"high",active:["gentle_task","graph_guide"],registered:["gentle_task","graph_guide","graph_inspect","graph_impact","graph_register_pattern"]}));
    fs.writeFileSync(path.join(cwd,"source.txt"),"after\n");
    return 0;
  });
  assert.deepEqual(readJSON(path.join(folder,"child-tasks","worker.json")),{role:"worker"});
  const row=readJSON(path.join(folder,"results.json"));
  assert.equal(row.valid,true);
  assert.equal(row.firstVerifiedEditMs,row.firstEditMs+1);
  assert.equal(row.guideReplay[0].firstVerifiedEditMs,row.firstVerifiedEditMs);
  assert.equal(row.postEditMs,row.elapsedMs-row.firstEditMs);
  assert.deepEqual(row.verifyIntervals.map(v=>[v.id,v.durationMs,v.guardCalls,v.reads,v.searches]),[['v',5,1,1,1]]);
  assert.equal(row.turns,2);
  assert.equal(row.tokens,18);
  assert.ok(row.patchBytes>0);
  assert.deepEqual(readJSON(path.join(root,"summary.json")).rows,[row]);
});

test("delegated control requires both the active profile and exact child RPC state",async t=>{
  const {provisionProfile,verifyChild,roles}=await import("../scripts/bench-shell/delegated/profile.mjs");
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"abc-profile-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const route={model:"openrouter/anthropic/claude",thinking:"medium"};
  const state={model:{provider:"openrouter",id:"anthropic/claude"},thinkingLevel:"medium"};
  assert.throws(()=>verifyChild(home,"worker",state,route),{code:"ENOENT"});
  provisionProfile(home,route);
  for(const role of roles){
    verifyChild(home,role,state,route);
    assert.throws(()=>verifyChild(home,role,{...state,model:{...state.model,provider:"openai"}},route));
    assert.throws(()=>verifyChild(home,role,{...state,thinkingLevel:"low"},route));
  }
});

test("control blocks provider commands and requires a matching child state",async t=>{
  const {EventEmitter}=await import("node:events");
  const {PassThrough}=await import("node:stream");
  const {interceptControl}=await import("../scripts/bench-shell/delegated/runtime.mjs");
  for(const type of ["prompt","steer","follow_up"]){
    for(const order of ["missing","reply first","reply pending"]){
      await t.test(type+" / "+order,async()=>{
        const writes=[];
        const child=new EventEmitter();
        child.stdout=new PassThrough();
        child.stdin={write:line=>{writes.push(JSON.parse(line));return true;}};
        const outcome=Promise.withResolvers();
        interceptControl(child,outcome);
        const request={type:"get_state",id:"probe"};
        const state={model:{id:"test"},thinkingLevel:"low"};
        const reply=()=>child.stdout.write(JSON.stringify({type:"response",command:"get_state",
          id:"probe",success:true,data:state})+"\n");
        if(order!=="missing")child.stdin.write(JSON.stringify(request));
        if(order==="reply first")reply();
        child.stdin.write(JSON.stringify({type}));
        if(order==="reply pending")reply();
        if(order==="missing")await assert.rejects(outcome.promise,/before get_state/);
        else assert.deepEqual(await outcome.promise,state);
        assert.deepEqual(writes,order==="missing"?[]:[request]);
        child.stdout.end();
      });
    }
  }
});

test("only delegated overrides the parent orchestrator mode in every arm",async()=>{
  const {parentEnvironment}=await import("../scripts/bench-shell/abc.mjs");
  for(const arm of ["A","B","C"]) for(const inherited of [{},{GENTLE_PI_ORCHESTRATOR_MODE:"organic"}]){
    const base={...inherited,GENTLE_ABC_ARM:arm};
    assert.deepEqual(parentEnvironment("delegated",base),{...base,GENTLE_PI_ORCHESTRATOR_MODE:"full-delegation"});
    for(const profile of ["default","multilayer"])assert.deepEqual(parentEnvironment(profile,base),base);
  }
});

test("arm C pins the merged retrieval engine",async()=>{
 const {graphSHA}=await import('../scripts/bench-shell/abc.mjs');
 assert.equal(graphSHA,'19b599242e80eb370958122159f46c69138914d9');
});

test("controlled reuse preserves the default task and provisions isolated arm homes",async t=>{
  const {profileArgs}=await import("../scripts/bench-shell/abc.mjs");
  const {provisionControlled}=await import("../scripts/bench-shell/controlled-reuse.mjs");
  const original=profileArgs(["shell"]);
  const selected=profileArgs(["--profile","controlled-reuse","shell"]);
  assert.deepEqual(selected,{...original,profile:"controlled-reuse"});
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"abc-controlled-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  for(const arm of ["A","B","C"]){
    const home=path.join(root,arm);
    provisionControlled(home);
    const config=JSON.parse(fs.readFileSync(path.join(home,"profiles.json"),"utf8"));
    assert.deepEqual(config.profiles[config.active],{});
    assert.deepEqual(config.workflow[config.active],{orchestratorMode:"organic",controlledEngineering:true});
    assert.throws(()=>provisionControlled(home),{code:"EEXIST"});
  }
});

test("controlled reuse reports review candidates and reads only the final assistant claim",async t=>{
  const {default:ts}=await import("typescript");
  const {reviewAdditions}=await import("../scripts/bench-shell/controlled-reuse.mjs");
  const {sessionMetrics}=await import("../scripts/bench-shell/session-metrics.mjs");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"abc-claim-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const transcript=path.join(root,"messages.jsonl");
  const turn=text=>JSON.stringify({message:{role:"assistant",content:[{type:"text",text}]}})+"\n";
  fs.writeFileSync(transcript,turn("Additions: none")+turn("Done"));
  assert.equal(sessionMetrics(root).additions,null);
  fs.appendFileSync(transcript,turn("Done\n`Additions: none`"));
  const before="function original(){return load()}";
  const files=[
    {file:"store.ts",before,after:before+"\nfunction wrap(){return load()}\nwrap()"},
    {file:"types.ts",before:null,after:"interface Result {}\nlet x:Result;"},
    {file:"tests/store.test.ts",before:null,after:before}
  ];
  const review=reviewAdditions(ts,files,sessionMetrics(root).additions);
  assert.equal(review.reviewNone,true);
  assert.deepEqual(review.newFiles,["types.ts","tests/store.test.ts"]);
  assert.deepEqual(review.singleUse,["store.ts#wrap","types.ts#Result"]);
  assert.deepEqual(review.duplicates,[["store.ts#original","store.ts#wrap"]]);
  assert.equal(reviewAdditions(ts,files,"listed").reviewNone,false);
  assert.equal(reviewAdditions(ts,[],"none").reviewNone,false);
});
