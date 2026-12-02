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
  const patch=capturePatch(root).toString();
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

test("a delayed direct MCP declaration counts in B and successful same-session calls corroborate it",async()=>{
  const {checkTools,waitForLoadout}=await import("../scripts/bench-shell/abc-loadout.mjs");
  const tool="mcp__codegraph__codegraph_explore";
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
  const arm={r:1,arm:"A",cwd,folder,sessions,env,cgDir:path.join(cwd,".codegraph")};
  const readJSON=file=>JSON.parse(fs.readFileSync(file,"utf8"));
  await runMeasuredArm(arm,{profile:"delegated",manifest,modules,verifier,retained:new Set()},async ()=>{
    const child=path.join(agent,"gentle-agents");
    for(const dir of ["tasks","sessions"]) fs.mkdirSync(path.join(child,dir),{recursive:true});
    fs.writeFileSync(path.join(child,"tasks","worker.json"),JSON.stringify({role:"worker"}));
    const transcript=tokens=>JSON.stringify({message:{role:"assistant",provider:"openai-codex",
      model:"gpt-6.2-sol",usage:{totalTokens:tokens}}})+"\n";
    fs.writeFileSync(path.join(child,"sessions","worker.jsonl"),transcript(7));
    fs.writeFileSync(path.join(sessions,"parent.jsonl"),transcript(11));
    fs.writeFileSync(path.join(folder,"active-tools.json"),JSON.stringify({model:"openai-codex/gpt-6.2-sol",
      thinking:"high",active:["gentle_task"],registered:["gentle_task"]}));
    fs.writeFileSync(path.join(cwd,"source.txt"),"after\n");
    return 0;
  });
  assert.deepEqual(readJSON(path.join(folder,"child-tasks","worker.json")),{role:"worker"});
  const row=readJSON(path.join(folder,"results.json"));
  assert.equal(row.valid,true);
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
