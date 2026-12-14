import {createRequire} from "node:module";
import {provisionControlled, reviewAdditions} from "./controlled-reuse.mjs";
import {provisionProfile} from "./delegated/profile.mjs";
import {confirmedEdits,replayGuides,transcriptEvents} from "./guide-replay.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync, spawnSync} from "node:child_process";
import {deviceSession, runJobChild, runPi} from "./abc-auth.mjs";
import {sessionMetrics} from "./session-metrics.mjs";
import {capturePatch, cleanWorktrees} from "./abc-worktree.mjs";
import {openWindowsJob} from "./abc-job.mjs";
import {defaultRoute,checkTools,isNativeCodeGraph as isCG} from "./abc-loadout.mjs";
import {canonicalPath,codegraphReleaseGuard,codegraphVersion,piCodegraphPin,platformEnvironment,prepareCodegraphIndex,resolvePiCodegraph,resolveCodegraphCli,verifyCodegraphPath} from "./abc-codegraph.mjs";
import {collectTelemetry} from "./abc-telemetry.mjs";
import {reportABC} from "./abc-report.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const graphRepo = path.resolve(here, "../..");
export {historicalGraph as graphSHA};
const historicalGraph = "19b599242e80eb370958122159f46c69138914d9";
const shellSHA = "c9b59eab57a56224c76b99e1caa9bb94cb113dc8";
const model = process.env.GENTLE_BENCH_MODEL || defaultRoute.model;
const thinking = process.env.GENTLE_BENCH_THINKING || defaultRoute.thinking;
const route = {model,thinking};
const orders = ["ABC","BCA","CAB"];
const names = {A:"gs-base", B:"gs-codegraph", C:"gs-gentle-graph"};
const read = file => JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,""));
const save = (file,value) => fs.writeFileSync(file,JSON.stringify(value,null,2));
export function savePreflight(folder,evidence,setupArgv=null){
  save(path.join(folder,"preflight.json"),{...evidence,setupArgv});
}
const git = (root,...args) => execFileSync("git",["-C",root,...args],{windowsHide:true,encoding:"utf8",maxBuffer:64*1024*1024});
const run = (bin,args,options={}) => execFileSync(bin,args,{windowsHide:true,encoding:"utf8",...options}).trim();
const ps = (script,env=process.env) => run("powershell.exe",["-NoProfile","-NonInteractive","-Command",script],{env});
const isGG = n => n.startsWith("graph_");

export function parentEnvironment(profile,env){
  return profile==="delegated" ? {...env,GENTLE_PI_ORCHESTRATOR_MODE:"full-delegation"} : env;
}

export function profileArgs(argv){
  const args=[...argv],i=args.indexOf("--profile");
  const profile=i===-1?"default":args[i+1];
  if(!["default","multilayer","delegated","controlled-reuse"].includes(profile))throw Error("Use --profile default, multilayer, delegated or controlled-reuse.");
  if(i!==-1)args.splice(i,2);
  const base=profile==="default" || profile==="controlled-reuse"?here:path.join(here,profile);
  return {profile,args,taskFile:path.join(base,"task.txt"),verifier:path.join(base,"verify.mjs")};
}
function verify(cwd,env,args,file){
  const p=spawnSync(process.execPath,args,{cwd,env,windowsHide:true,encoding:"utf8",maxBuffer:64*1024*1024});
  fs.writeFileSync(file,[p.stdout,p.stderr,p.error].filter(Boolean).join("\n"));
  return p.status;
}

export function resolvePiRuntime(packagePath){
  const pkg=fs.realpathSync(packagePath);
  const metadata=read(path.join(pkg,"package.json"));
  if(metadata.name!=="@earendil-works/pi-coding-agent" || metadata.version!=="1.6.0")
    throw Error("Set GENTLE_ABC_PI_PACKAGE to the isolated @earendil-works/pi-coding-agent 1.6.0 package directory.");
  const bin=path.resolve(pkg,metadata.bin.pi);
  // The published CLI lives in dist/bundle. The OAuth wrapper needs the
  // unbundled modules alongside the SDK entry, independent of the bin layout.
  const dist=path.dirname(path.resolve(pkg,metadata.main));
  const cli=path.join(dist,"cli.js");
  for(const name of ["cli.js","cli/setup.js","main.js","core/auth-storage.js","core/model-runtime.js"])
    fs.accessSync(path.join(dist,name),fs.constants.R_OK);
  const pi=run(process.execPath,[bin,"--version"]);
  if(pi!=="1.6.0")throw Error("Unexpected Pi CLI version: "+pi);
  return {pkg,bin,cli,pi};
}

export function armSettings({cwd,engine,piCodegraph,profile,arm}){
  return {packages:[cwd,...(arm==="B"?[piCodegraph]:arm==="C" && profile==="delegated"?[engine]:[])]};
}

export function armEnvironment({cwd,home,agent,profile,arm,folder,binDir,cleanupCheck,inherited=process.env}){
  const env=platformEnvironment(inherited);
  const tmp=path.join(home,"tmp");
  Object.assign(env,{HOME:home,USERPROFILE:home,HOMEDRIVE:path.parse(home).root.slice(0,2),HOMEPATH:home.slice(2),TEMP:tmp,TMP:tmp,
    GIT_CEILING_DIRECTORIES:path.dirname(cwd),APPDATA:path.join(home,"Roaming"),LOCALAPPDATA:path.join(home,"Local"),
    PI_CODING_AGENT_DIR:agent,GENTLE_PI_AGENT_HOME:agent,
    GENTLE_SHELL_HOME:agent,GENTLE_PI_CONFIG_HOME:path.join(home,".pi","gentle-ai"),
    XDG_CONFIG_HOME:path.join(home,"config"),XDG_DATA_HOME:path.join(home,"data"),XDG_CACHE_HOME:path.join(home,"cache"),
    NPM_CONFIG_PREFIX:path.join(home,"npm"),NPM_CONFIG_CACHE:path.join(home,"npm-cache"),NPM_CONFIG_OFFLINE:"true",
    NPM_CONFIG_USERCONFIG:path.join(home,"npm-user.conf"),NPM_CONFIG_GLOBALCONFIG:path.join(home,"npm-global.conf"),
    GENTLE_WORKTREE_ROOT:cwd,GENTLE_BENCH_THINKING:thinking,GENTLE_ABC_PROFILE:profile,GENTLE_ABC_ARM:arm,GENTLE_ABC_EVIDENCE:folder,
    GENTLE_GRAPH_TELEMETRY:arm==="C"?"1":"0"});
  if(arm==="B")Object.assign(env,{PATH:[binDir,env.PATH].filter(Boolean).join(path.delimiter),
    CODEGRAPH_NO_UPDATE_CHECK:"1",CODEGRAPH_TELEMETRY:"0"});
  // The pinned extension skips registry work when offline, including in paid B sessions.
  if(cleanupCheck || arm==="B")env.PI_OFFLINE="1";
  return parentEnvironment(profile,env);
}

function checkIndex(cgDir,arm){
  if(arm!=="B" && fs.existsSync(cgDir))throw Error("Unexpected CodeGraph index in arm "+arm+": "+cgDir);
}

export async function runABC(argv){
  if(argv.includes("--help")){
    console.log("node scripts/bench-gentle-shell.mjs --abc SHELL_REPO [--profile default|multilayer|delegated|controlled-reuse] [--preflight-only | --cleanup-check]\nRequires Windows, Node 24, installed Shell node_modules and Pi 1.6.0 (GENTLE_ABC_PI_PACKAGE overrides the package directory).\nSet GENTLE_ABC_PI_CODEGRAPH to the clean pinned pi-codegraph checkout and GENTLE_ABC_CODEGRAPH_PREFIX to the local npm prefix for CodeGraph 1.6.4. Optionally set GENTLE_ABC_OUTPUT_DIR to the evidence parent directory.\nUnset GENTLE_ABC_MCP_CONFIG and CODEGRAPH_PREPARE_ARGV: ABC uses the pinned native pi-codegraph package and CLI initializer. NODE_EXTRA_CA_CERTS, NODE_USE_SYSTEM_CA and Node environment proxy settings are passed to measured Pi sessions only.\nUse --cleanup-check for offline RPC checks with no OAuth or model sessions. Other runs, including --preflight-only, require interactive Codex device authorization.");
    return;
  }
  if(process.env.CODEGRAPH_PREPARE_ARGV!==undefined)
    throw Error("Unset CODEGRAPH_PREPARE_ARGV; ABC initializes CodeGraph from GENTLE_ABC_CODEGRAPH_PREFIX.");
  if(process.env.GENTLE_ABC_MCP_CONFIG!==undefined)
    throw Error("Unset GENTLE_ABC_MCP_CONFIG; ABC loads the pinned native pi-codegraph package in arm B.");
  const cleanupCheck=argv.includes("--cleanup-check");
  const only=cleanupCheck || argv.includes("--preflight-only");
  const {profile,args:profiledArgs,taskFile,verifier}=profileArgs(argv);
  const harnessSHA=git(graphRepo,"rev-parse","HEAD").trim();
  const graphSHA=profile==="controlled-reuse" ? harnessSHA : historicalGraph;
  const positional=profiledArgs.filter(a=>a!=="--preflight-only" && a!=="--cleanup-check");
  if(positional.length!==1 || process.platform!=="win32" || process.versions.node.split(".")[0]!=="24")
    throw Error("ABC requires Windows, Node 24 and the path to the Gentle Shell checkout; use --abc --help.");
  const repo=fs.realpathSync(positional[0]);
  for(const [root,sha] of [[repo,shellSHA],[graphRepo,graphSHA]]) git(root,"cat-file","-e",sha+"^{commit}");
  const modules=fs.realpathSync(process.env.GENTLE_ABC_MODULES || path.join(repo,"node_modules"));
  const ts=read(path.join(modules,"typescript/package.json")).version;
  if(ts!=="5.9.3")throw Error("Expected TypeScript 5.9.3 in "+modules);
  const {pkg,bin,cli,pi}=resolvePiRuntime(process.env.GENTLE_ABC_PI_PACKAGE || path.join(modules,"@earendil-works/pi-coding-agent"));
  const codegraph=resolveCodegraphCli(process.env.GENTLE_ABC_CODEGRAPH_PREFIX);
  let parent=process.env.GENTLE_ABC_OUTPUT_DIR;
  if(!parent){
    const documents=ps("[Environment]::GetFolderPath('MyDocuments')");
    if(!documents)throw Error("Windows Documents folder unavailable; set GENTLE_ABC_OUTPUT_DIR.");
    parent=path.join(documents,"Gentle-Graph","benchmarks",`abc-${graphSHA.slice(0,7)}-${shellSHA.slice(0,7)}`);
  }
  parent=path.resolve(parent);
  fs.mkdirSync(parent,{recursive:true});
  const out=fs.mkdtempSync(path.join(parent,new Date().toISOString().replace(/[:.]/g,"-")+"-"));
  console.log("ABC evidence:",out);
  const temp=canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(),"gentle-abc-")));
  const piCodegraph=path.join(temp,"pi-codegraph");
  const worktrees=[];
  function checkout(root,dest,sha){
    git(root,"worktree","add","--detach","--quiet",dest,sha);
    worktrees.push([root,dest]);
    if(git(dest,"rev-parse","HEAD").trim()!==sha)throw Error("Unexpected HEAD at "+dest);
    fs.symlinkSync(modules,path.join(dest,"node_modules"),"junction");
  }
  const manifest={out,profile,graphSHA,shellSHA,harnessSHA,model,thinking,
    os:os.version()+" "+os.release()+" "+os.arch(),node:process.version,pi,piPackage:pkg,piBin:bin,piRuntime:cli,modules,typescript:ts,
    piCodegraph:{...piCodegraphPin},codegraph:codegraphVersion,binary:codegraph.binary,orders,arms:names,rows:[]};
  const environments=[];
  const retained=new Set();
  const homes=[];
  let job;
  try{
    manifest.piCodegraph.path=resolvePiCodegraph(process.env.GENTLE_ABC_PI_CODEGRAPH,piCodegraph);
    job=await openWindowsJob();
    const engine=path.join(temp,"engine");
    checkout(graphRepo,engine,graphSHA);
    const accessForPi=cleanupCheck ? ()=>({access:"local-cleanup-probe",expires:Date.now()+3600000}) : await deviceSession(cli);
    const task=fs.readFileSync(taskFile,"utf8");
    fs.writeFileSync(path.join(out,"task.txt"),task);
    for(const [r,order] of orders.entries())for(const arm of order){
      const id="r"+(r+1)+"-"+names[arm],cwd=path.join(temp,id);
      const folder=path.join(out,id),home=path.join(temp,id+"-home"),agent=path.join(home,".pi","agent");
      const sessions=path.join(folder,"sessions");
      fs.mkdirSync(sessions,{recursive:true});
      homes.push(home);
      fs.mkdirSync(agent,{recursive:true});
      checkout(repo,cwd,shellSHA);
      const settings=armSettings({cwd,engine,piCodegraph,profile,arm});
      save(path.join(agent,"settings.json"),settings);
      const env=armEnvironment({cwd,home,agent,profile,arm,folder,binDir:codegraph.binDir,cleanupCheck});
      fs.mkdirSync(env.TEMP,{recursive:true});
      if(profile==="controlled-reuse")provisionControlled(env.GENTLE_PI_CONFIG_HOME);
      const verifiedCodegraph=arm==="B"?verifyCodegraphPath(codegraph,cwd,env):undefined;
      if(profile==="delegated"){
        provisionProfile(env.GENTLE_PI_CONFIG_HOME,route);
        const roleDir=path.join(agent,"agents");
        fs.mkdirSync(roleDir,{recursive:true});
        for(const role of ["explore","worker","verify"]){
          const file="gentle-ai-"+role+".md";
          fs.copyFileSync(path.join(cwd,"assets","agents",file),path.join(roleDir,file));
        }
        if(arm==="B"){
          const overlays=path.join(env.GENTLE_PI_CONFIG_HOME,"agent-overlays.d");
          fs.mkdirSync(overlays,{recursive:true});
          save(path.join(overlays,"codegraph.json"),Object.fromEntries(["explore","worker","verify"].map(role=>[
            "gentle-ai-"+role,{add:["codegraph"],remove:[]}
          ])));
        }
        if(arm==="C"){
          const overlays=path.join(env.GENTLE_PI_CONFIG_HOME,"agent-overlays.d");
          fs.mkdirSync(overlays,{recursive:true});
          fs.copyFileSync(path.join(engine,".pi/gentle-ai/tools.json"),path.join(overlays,"gentle-graph.json"));
        }
      }
      if(fs.existsSync(path.join(cwd,".pi/mcp.json")))throw Error("Unexpected project MCP config at "+cwd);
      const args=["--model",model,"--thinking",thinking,"--session-dir",sessions,"-e",path.join(here,"abc-capture.mjs")];
      if(arm==="C" && profile!=="delegated")args.push("-e",path.join(engine,"extensions/gentle-graph.ts"));
      const clean=verify(cwd,env,["scripts/check-types.mjs"],path.join(folder,"clean-typecheck.txt"));
      if(clean!==0)throw Error("Clean typecheck failed in "+folder);
      if(capturePatch(cwd).length)throw Error("Expected an empty patch during preflight at "+cwd);
      const cgDir=path.join(cwd,".codegraph");
      const setup=performance.now();
      checkIndex(cgDir,arm);
      const runInArm=arm==="B"?codegraphReleaseGuard({cwd,home,folder}):(_phase,run)=>run();
      let setupArgv=null;
      if(arm==="B"){
        setupArgv=await prepareCodegraphIndex(codegraph,cwd,argv=>runInArm("index",()=>runJobChild(
          [path.join(here,"abc-prepare.mjs"),...argv],cwd,env,path.join(folder,"prepare.log"),"start",false,job,600_000)));
        if(capturePatch(cwd).length)throw Error("CodeGraph preparation changed the benchmark patch at "+cwd);
      }
      const status=await runInArm("preflight",async()=>runPi(cli,[...args,"--mode","rpc","--no-session"],cwd,
        {...env,GENTLE_ABC_PROBE:"1"},path.join(folder,"preflight.log"),await accessForPi(),true,job,arm==="B"?240_000:undefined),{expectWitness:true});
      if(status!==0)throw Error("Pi preflight failed at "+folder);
      const state=read(path.join(folder,"preflight-tools.json"));
      if(profile==="controlled-reuse" && !state.controlled)throw Error("Controlled Engineering inactive at "+folder);
      if(!state.available || !checkTools(state,arm,[],route))throw Error("Invalid model, reasoning, host or graph loadout at "+folder);
      if(profile==="delegated" && r===0){
        const {checkRoles}=await import("./delegated/preflight.mjs");
        await checkRoles({route,args,cwd,env,folder,engine,cli,access:{access:"offline-routing-probe",expires:Date.now()+3600000},job,runInArm});
        fs.rmSync(path.join(cwd,".gentle-graph"),{recursive:true,force:true});
      }
      checkIndex(cgDir,arm);
      savePreflight(folder,{sha:shellSHA,typescript:ts,cleanTypecheck:clean,arm,round:r+1,
        indexAfterPreflight:fs.existsSync(cgDir),packages:settings.packages,codegraphCli:verifiedCodegraph},setupArgv);
      environments.push({r:r+1,arm,cwd,folder,env,args,sessions,cgDir,runInArm,initialized:fs.existsSync(cgDir),setupMs:performance.now()-setup});
    }
    manifest.preflight="passed";
    manifest.probeOnlyCredentials=cleanupCheck;
    manifest.preflightCount=environments.length;
    reportABC(manifest);
    if(only)return;
    for(const e of environments){
      const access=await accessForPi();
      await runMeasuredArm(e,{profile,manifest,modules,verifier,retained},({cwd,env,folder,args})=>
        e.runInArm("measured",()=>runPi(cli,[...args,"-p",task],cwd,{...env,GENTLE_ABC_PROBE:"0"},
          path.join(folder,"agent-output.txt"),access,false,job)));
    }
    if(manifest.rows.some(row=>!row.valid))process.exitCode=1;
  }catch(error){
    manifest.error=String(error);
    reportABC(manifest);
    throw error;
  }finally{
    const controllerErrors=[];
    try {await job?.close();} catch(error){controllerErrors.push({cwd:temp,error:String(error)});}
    const errors=await cleanWorktrees(worktrees,(root,cwd)=>git(root,"worktree","remove","--force",cwd),retained);
    errors.push(...controllerErrors);
    for(const home of homes){
      try {fs.rmSync(home,{recursive:true,force:true,maxRetries:6,retryDelay:200});}
      catch(error){errors.push({cwd:home,error:String(error)});}
    }
    if(!errors.length && !retained.size){
      try {fs.rmSync(temp,{recursive:true,force:true,maxRetries:6,retryDelay:200});}
      catch(error){errors.push({cwd:temp,error:String(error)});}
    }
    if(errors.length || retained.size){
      const cleanup={temp,retained:[...retained],errors};
      console.error("Benchmark cleanup:",cleanup);
      save(path.join(out,"cleanup.json"),cleanup);
      process.exitCode=1;
    }
  }
}

function verifyIntervals(folder,sessions,events){
  const dir=path.join(folder,'child-tasks');
  const parents=fs.existsSync(sessions)?fs.readdirSync(sessions).filter(f=>f.endsWith('.jsonl')):[];
  if(!fs.existsSync(dir) || parents.length!==1)return null;
  const sessionId=file=>{
    if(!fs.existsSync(file))return null;
    const first=fs.readFileSync(file,'utf8').split('\n',1)[0];
    const header=first && JSON.parse(first);
    return header?.type==='session'?header.id:null;
  };
  const parent=sessionId(path.join(sessions,parents[0]));
  if(!parent)return null;
  return fs.readdirSync(dir).filter(f=>f.endsWith('.json')).map(f=>read(path.join(dir,f)).task)
    .filter(t=>t?.agent==='gentle-ai-verify' && t.parentSessionId===parent).map(t=>{
      const {id,startedAt,endedAt}=t;
      const durationMs=Number.isFinite(startedAt)&&Number.isFinite(endedAt)&&endedAt>=startedAt?endedAt-startedAt:null;
      const session=t.sessionPath && sessionId(path.join(sessions,'children',path.win32.basename(t.sessionPath)));
      const calls=durationMs!==null && session ? events.filter(e=>e.session===session && e.phase==='start' && e.time>=startedAt && e.time<=endedAt):[];
      const count=pred=>calls.length?calls.filter(pred).length:null;
      return {id,startedAt,endedAt,durationMs,guardCalls:count(e=>e.tool==='graph_guard_diff'),reads:count(e=>e.tool==='read'),searches:count(e=>e.searchKey || ['grep','rg','find'].includes(e.tool))};
    });
}

export async function runMeasuredArm(e,{profile,manifest,modules,verifier,retained,inherited=process.env},runSession){
  const {cwd,env,folder,arm}=e;
  const transportKeys=["NODE_EXTRA_CA_CERTS","NODE_USE_SYSTEM_CA","NODE_USE_ENV_PROXY","HTTP_PROXY","HTTPS_PROXY","NO_PROXY"];
  const transport=Object.fromEntries(Object.entries(inherited).map(([name,value])=>[name.toUpperCase(),value])
    .filter(([name])=>transportKeys.includes(name)));
  console.log("Round",e.r,names[arm]);
  const start=Date.now(),begin=performance.now();
  const exit=await runSession({...e,env:{...env,...transport}});
  const elapsedMs=performance.now()-begin;
  retained.add(cwd);
  save(path.join(folder,"agent-timing.json"),{start,elapsedMs,agentExit:exit,cwd});
  if(profile==="delegated"){
    const agentDir=path.join(env.PI_CODING_AGENT_DIR,"gentle-agents");
    for(const [source,destination] of [["tasks",path.join(folder,"child-tasks")],["sessions",path.join(e.sessions,"children")]]){
      const dir=path.join(agentDir,source);
      if(fs.existsSync(dir))fs.cpSync(dir,destination,{recursive:true});
    }
  }
  const metric=sessionMetrics(e.sessions);
  const eventsFile=path.join(folder,"calls.jsonl");
  const events=fs.existsSync(eventsFile)?fs.readFileSync(eventsFile,"utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse):[];
  const tools={},nested={};
  for(const event of events){
    tools[event.tool]=(tools[event.tool]??0)+1;
    if(event.parent)nested[event.tool]=(nested[event.tool]??0)+1;
  }
  const activeFile=path.join(folder,"active-tools.json");
  const state=fs.existsSync(activeFile)?read(activeFile):null;
  checkIndex(e.cgDir,arm);
  const initializedAfter=fs.existsSync(e.cgDir);
  const tests=verify(cwd,env,["--test",verifier],path.join(folder,"verification-tests.txt"));
  const typecheck=verify(cwd,env,[path.join(modules,"typescript/bin/tsc"),"--noEmit","-p","tsconfig.json"],path.join(folder,"verification-tsc.txt"));
  const evidenceFile=path.join(folder,"codegraph-success.jsonl");
  const successes=fs.existsSync(evidenceFile)?fs.readFileSync(evidenceFile,"utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse):[];
  const telemetry=arm==="C"?collectTelemetry(cwd,folder,events):undefined;
  for(const call of telemetry?.calls??[]){
    if(call.linked || path.relative(cwd,call.worktreeRoot??"")!=="")continue;
    tools[call.tool]=(tools[call.tool]??0)+1;
    if(call.viaCodemode===true)nested[call.tool]=(nested[call.tool]??0)+1;
  }
  const firstEdit=events.find(v=>v.tool==="edit");
  const row={round:e.r,arm,folder,tests,typecheck,agentExit:exit,elapsedMs,firstEditMs:firstEdit?firstEdit.time-start:null,
    patchBytes:null,turns:metric.turns,tokens:metric.measuredTurns===metric.turns && metric.turns?metric.tokens:null,
    ...metric.totals,tools,nested,telemetry,searches:events.filter(v=>v.search||["grep","rg","find"].includes(v.tool)).length,
    graphUsed:Object.keys(tools).some(arm==="B"?isCG:isGG),setupMs:e.setupMs,codegraphBefore:e.initialized,codegraphAfter:initializedAfter,
    models:[...metric.models],thinking:state?.thinking};
  const navigation=path.join(folder,"navigation.jsonl");
  const nav=fs.existsSync(navigation)?fs.readFileSync(navigation,"utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse):transcriptEvents(e.sessions);
  const verified=confirmedEdits(nav);
  const confirmed=nav.filter(v=>v.phase==='start' && v.tool==='edit' && verified.has(v.session+'/'+v.id) && Number.isFinite(v.time));
  row.firstVerifiedEditMs=confirmed.length?Math.min(...confirmed.map(v=>v.time))-start:null;
  row.postEditMs=row.firstEditMs===null?null:elapsedMs-row.firstEditMs;
  row.guideReplay=replayGuides(nav,start,verified);
  if(profile==='delegated')row.verifyIntervals=verifyIntervals(folder,e.sessions,nav);
  row.valid=false;
  manifest.rows.push(row);
  save(path.join(folder,"results.json"),row);
  reportABC(manifest);
  const files=profile==="controlled-reuse" ? [] : undefined;
  const patch=capturePatch(cwd,files);
  fs.writeFileSync(path.join(folder,"changes.patch"),patch);
  row.patchBytes=patch.length;
  if(files){
    const ts=createRequire(import.meta.url)(path.join(modules,"typescript"));
    row.reuse=reviewAdditions(ts,files,metric.additions);
  }
  row.valid=(!files || state?.controlled===true) && exit===0 && tests===0 && typecheck===0 && !!state && checkTools(state,arm,[...events,...successes],route) &&
    !metric.failedTurn && metric.models.size===1 && metric.models.has(model) && row.tokens>0;
  save(path.join(folder,"results.json"),row);
  reportABC(manifest);
  retained.delete(cwd);
}
