import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";

export const piCodegraphPin={repo:"https://github.com/carolitascl/pi-codegraph",sha:"fbe9124d22a8b06aceada65792561e66d18acdf2",version:"0.1.0"};
export const codegraphVersion="1.6.4";
const metadata=root=>JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8"));
const run=(bin,args,options)=>execFileSync(bin,args,{encoding:"utf8",windowsHide:true,...options}).trim();
export function canonicalPath(p){
  const resolved=path.resolve(p);
  try{return fs.realpathSync.native(resolved);}
  catch(error){if(error.code==="ENOENT")return resolved;throw error;}
}

const pathKey=p=>process.platform==="win32"?p.toLowerCase():p;
const samePath=(a,b)=>pathKey(canonicalPath(a))===pathKey(canonicalPath(b));

// Do not inherit Node hooks, provider credentials, package manager or agent overrides.
export function platformEnvironment(inherited=process.env){
  const keys=["PATH","SystemRoot","WINDIR","ComSpec","PATHEXT","SystemDrive","NUMBER_OF_PROCESSORS","PROCESSOR_ARCHITECTURE","OS"];
  const source=Object.entries(inherited);
  return Object.fromEntries(keys.flatMap(key=>{
    const match=source.find(([name])=>name.toUpperCase()===key.toUpperCase());
    return match?[ [key,match[1]] ]:[];
  }));
}

function pinnedGit(root,inherited=process.env){
  const env={...platformEnvironment(inherited),GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",
    GIT_CEILING_DIRECTORIES:path.dirname(root),GIT_NO_REPLACE_OBJECTS:"1"};
  return (args,encoding="utf8")=>execFileSync("git",["-C",root,"-c","core.fsmonitor=false","-c","core.ignoreStat=false","-c","core.autocrlf=input",...args],
    {env,encoding,windowsHide:true});
}

export function assertVisibleTrackedFiles(root,inherited=process.env){
  if(pinnedGit(root,inherited)(["ls-files","-v","-z"]).split("\0").some(entry=>/^[a-zS] /.test(entry)))
    throw Error("pi-codegraph checkout has tracked files hidden by Git index flags: "+root);
}

export function resolvePiCodegraph(checkout,snapshot){
  if(!checkout)throw Error("Set GENTLE_ABC_PI_CODEGRAPH to the clean pinned pi-codegraph checkout.");
  const root=canonicalPath(checkout);
  const git=pinnedGit(root);
  const invalid=reason=>Error(`Expected a clean pi-codegraph ${piCodegraphPin.version} checkout at ${piCodegraphPin.sha}: ${root} (${reason})`);
  if(!samePath(root,git(["rev-parse","--show-toplevel"]).trim()))throw invalid("not the checkout root");
  if(git(["rev-parse","HEAD"]).trim()!==piCodegraphPin.sha)throw invalid("HEAD mismatch");
  // Status may invoke a configured clean filter.
  if(git(["config","--null","--name-only","--list"]).split("\0").some(key=>key.startsWith("filter.")))throw invalid("configured Git filters");
  if(git(["status","--porcelain=v1","--untracked-files=all","--ignored"]))throw invalid("modified or extra files");
  assertVisibleTrackedFiles(root);
  // Unlike ordinary cat-file reads, full fsck checks the commit, tree and object contents.
  try{git(["fsck","--strict","--no-reflogs","--no-dangling",piCodegraphPin.sha]);}
  catch(cause){throw Error("pi-codegraph object integrity check failed at "+root,{cause});}
  // Read the pinned tree and raw blobs, not the checkout nor an attribute-filtered archive.
  fs.mkdirSync(snapshot);
  for(const entry of git(["ls-tree","-rz",piCodegraphPin.sha]).split("\0").filter(Boolean)){
    const match=/^100(644|755) blob ([a-f0-9]+)\t(.+)$/s.exec(entry);
    if(!match)throw Error(`Unsupported pi-codegraph tree entry: ${entry}`);
    const [,mode,oid,name]=match,file=path.join(snapshot,name);
    const blob=git(["cat-file","blob",oid],"buffer");
    // Verify the exact bytes about to be written, not just the earlier fsck read.
    const actual=createHash("sha1").update(`blob ${blob.length}\0`).update(blob).digest("hex");
    if(actual!==oid)throw Error("pi-codegraph object integrity check failed for "+name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,blob,{flag:"wx",mode:parseInt(mode,8)});
  }
  if(metadata(snapshot).version!==piCodegraphPin.version)throw invalid("package version mismatch");
  return root;
}

export function resolveCodegraphCli(prefix){
  if(!prefix)throw Error("Set GENTLE_ABC_CODEGRAPH_PREFIX to the local npm prefix for CodeGraph "+codegraphVersion+".");
  const modules=path.join(canonicalPath(prefix),"node_modules");
  const packageRoot=path.join(modules,"@colbymchenry","codegraph");
  const pkg=metadata(packageRoot);
  if(pkg.name!=="@colbymchenry/codegraph" || pkg.version!==codegraphVersion)
    throw Error("Expected local @colbymchenry/codegraph "+codegraphVersion+" at "+modules);
  const binDir=canonicalPath(path.join(modules,".bin"));
  const binary=canonicalPath(path.join(binDir,"codegraph.cmd")),entry=canonicalPath(path.join(packageRoot,pkg.bin.codegraph));
  fs.accessSync(binary,fs.constants.R_OK);
  fs.accessSync(entry,fs.constants.R_OK);
  return {binDir,binary,entry};
}

export async function prepareCodegraphIndex({entry},cwd,runInJob){
  const exit=await runInJob([process.execPath,entry,"init","--yes","--local-only"]);
  if(exit!==0)throw Error("CodeGraph initialization failed at "+cwd+" (exit "+exit+")");
  const db=fs.statSync(path.join(cwd,".codegraph","codegraph.db"),{throwIfNoEntry:false});
  if(!db?.isFile() || !db.size)throw Error("Expected a nonempty CodeGraph index at "+cwd);
}

export function verifyCodegraphPath({binary},cwd,env){
  const {SystemRoot="C:\\Windows"}=process.env;
  const where=path.join(SystemRoot,"System32","where.exe");
  const first=run(where,["codegraph"],{cwd,env}).split(/\r?\n/).find(p=>/\.(exe|cmd|bat|com)$/i.test(p));
  if(!first || !samePath(first,binary))
    throw Error("codegraph on PATH must resolve to the pinned local shim: "+binary);
  const version=run(path.join(SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe"),
    ["-NoProfile","-NonInteractive","-Command","& $env:GENTLE_ABC_VERSION_BIN --version; exit $LASTEXITCODE"],
    {cwd,env:{...env,GENTLE_ABC_VERSION_BIN:binary}});
  if(!new RegExp(`^(?:codegraph\\s+)?v?${codegraphVersion.replaceAll(".","\\.")}$`,"i").test(version))
    throw Error("Expected CodeGraph "+codegraphVersion+", got "+version);
  return version;
}

export const daemonObservationFile="codegraph-daemon-observed.json";

function readOptional(file){
  try{return JSON.parse(fs.readFileSync(file,"utf8"));}
  catch(error){if(error.code!=="ENOENT")throw error;}
}

function daemonPaths(cwd,home){
  const root=canonicalPath(cwd);
  // CodeGraph 1.6.4 hashes canonicalProjectRoot, which folds Windows path casing.
  const key=createHash("sha256").update(pathKey(root)).digest("hex").slice(0,16);
  return {root,registry:path.join(canonicalPath(home),".codegraph","daemons",key+".json"),lock:path.join(root,".codegraph","daemon.pid")};
}

const validPid=pid=>Number.isInteger(pid) && pid>0 && pid<=0x7fffffff;
const validIdentity=record=>validPid(record?.pid) && typeof record.version==="string" &&
  typeof record.socketPath==="string" && record.socketPath.length>0 && Number.isFinite(record.startedAt);
const matchesRoot=(record,root)=>typeof record?.root==="string" && path.isAbsolute(record.root) && samePath(record.root,root);

function isProcessAlive(pid){
  try{process.kill(pid,0);return true;}
  catch(error){if(error.code==="ESRCH")return false;if(error.code==="EPERM")return true;throw error;}
}

export async function observeDaemon(cwd,home,{timeout=120_000,interval=100,isAlive=isProcessAlive}={}){
  const {root,registry}=daemonPaths(cwd,home);
  const deadline=performance.now()+timeout;
  for(;;){
    let record;
    try{record=readOptional(registry);}
    catch(error){if(!(error instanceof SyntaxError))throw error;} // A concurrent write can be incomplete.
    // The pinned CLI publishes the registry after binding the Windows pipe.
    // The worktree lock alone may exist before bind and is not a readiness witness.
    if(matchesRoot(record,root) && validIdentity(record) && record.version===codegraphVersion && isAlive(record.pid))
      return {...record,root};
    if(performance.now()>=deadline)throw Error("No matching live CodeGraph registry record for "+root+" at "+registry);
    await delay(interval);
  }
}

export async function waitForDaemonExit(cwd,home,witness,{timeout=5000,interval=100,isAlive=isProcessAlive,retired=new Set()}={}){
  const {root,registry,lock}=daemonPaths(cwd,home);
  const pids=new Set(),identities=new Set();
  const track=record=>{
    if(validIdentity(record)){
      const identity=JSON.stringify([record.pid,record.version,record.startedAt,record.socketPath]);
      if(retired.has(identity))return;
      identities.add(identity);
    }
    pids.add(record.pid);
  };
  if(witness){
    if(!matchesRoot(witness,root) || !validIdentity(witness))throw Error("Invalid CodeGraph daemon witness for "+root);
    track(witness);
  }
  const deadline=performance.now()+timeout;
  for(;;){
    const registered=readOptional(registry),locked=readOptional(lock);
    for(const [record,file] of [[matchesRoot(registered,root)?registered:undefined,registry],[locked,lock]]){
      if(record===undefined)continue;
      if(!validPid(record?.pid))throw Error("No valid CodeGraph PID in "+file);
      track(record);
    }
    const livePids=[...pids].filter(isAlive);
    if(!livePids.length)for(const identity of identities)retired.add(identity);
    if(!livePids.length || performance.now()>=deadline)return {gone:!livePids.length,pids:[...pids],livePids};
    await delay(interval);
  }
}

// Runs after runPi's private Windows job has been released, even on a probe error.
// Never send a signal to a recorded PID: evidence outside the job may be stale.
export function codegraphReleaseGuard({cwd,home,folder}){
  const root=canonicalPath(cwd),file=path.join(folder,"codegraph-daemon.json");
  const evidence={root,observed:null,checks:[]},retired=new Set();
  return async (phase,run,{expectWitness=false}={})=>{
    let result, runError;
    try{result=await run();}catch(error){runError=error;}
    const check={phase,gone:false};
    evidence.checks.push(check);
    if(runError)check.runError=String(runError);
    else check.exitCode=result;
    try{
      const observation=readOptional(path.join(folder,daemonObservationFile));
      if(observation?.record)evidence.observed=observation.record;
      if(observation?.error)check.observationError=observation.error;
      Object.assign(check,await waitForDaemonExit(root,home,evidence.observed,{retired}));
      if(!check.gone)throw Error("CodeGraph daemon still live for "+root+": "+check.livePids.join(", "));
      if(expectWitness && !evidence.observed)throw Error(check.observationError??"Missing live CodeGraph daemon witness for "+root);
    }catch(error){
      check.error=String(error);
      throw Error(check.error+" (see "+file+")"+(runError?"; Pi: "+runError:""));
    }finally{fs.writeFileSync(file,JSON.stringify(evidence,null,2));}
    if(runError)throw runError;
    return result;
  };
}
