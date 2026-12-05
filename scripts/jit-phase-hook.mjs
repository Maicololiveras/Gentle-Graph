// Diagnostic child only. Never loaded in a --check gate sample.
import fs from "node:fs";
import child from "node:child_process";
import {registerHooks,syncBuiltinESMExports} from "node:module";

const stack=[], phases=Object.create(null);
function begin(label){
  const parent=stack.at(-1), entry={path:parent?`${parent.path}/${label}`:label,children:0};
  const start=performance.now();
  stack.push(entry);
  return ()=>{
    const ms=performance.now()-start;
    if(stack.pop()!==entry)throw Error(`Unbalanced JIT profile span: ${entry.path}`);
    const row=phases[entry.path]??={count:0,ms:0,selfMs:0};
    row.count++;
    row.ms+=ms;
    row.selfMs+=Math.max(0,ms-entry.children);
    if(parent)parent.children+=ms;
  };
}
function measure(name,fn){const end=begin(name);try{return fn();}finally{end();}}
globalThis.jitPhase={begin,measure,phases};

// Aggregate calls without per-call output. Outside active phases, use the
// original bindings directly. Proxy preserves built-in properties such as native.
function wrap(target,key,label=()=>key){
  target[key]=new Proxy(target[key],{apply(fn,self,args){
    return stack.length?measure(label(args),()=>Reflect.apply(fn,self,args)):Reflect.apply(fn,self,args);
  }});
}
for(const key of ["readdirSync","statSync","lstatSync","existsSync","readFileSync","writeFileSync","openSync","mkdirSync","renameSync","linkSync","unlinkSync"]){
  wrap(fs,key);
}
wrap(child,"execFileSync",([file,args=[]])=>{
  if(file!=="git" && !/(?:^|[/\\])git\.exe$/i.test(file))return "execFileSync";
  const command=args[0];
  if(command==="status")return `git:status:${args.find(a=>a.startsWith("--untracked-files="))?.split("=")[1]??"default"}`;
  return `git:${command}`;
});
syncBuiltinESMExports();

// Use explicit source landmarks as in guide-trace-hook.mjs. Fail rather than
// silently reporting a zero if an engine function moves or changes shape.
function at(source,needle,from=0){
  const index=source.indexOf(needle,from);
  if(index<0)throw Error(`Missing JIT phase landmark: ${needle}`);
  return index;
}
function instrument(source,name,phase,first,splits=[]){
  const signature=at(source,`function ${name}(`);
  const start=at(source,`\n${first}`,signature)+1;
  const tail=at(source,"\n}",signature);
  if(start>=tail)throw Error(`JIT phase is outside ${name}`);
  let body=source.slice(start,tail);
  for(const [landmark,label] of splits){
    body=body.replace(landmark,()=>`part();part=globalThis.jitPhase.begin(${JSON.stringify(label)});\n${landmark}`);
    if(!body.includes(`part=globalThis.jitPhase.begin(${JSON.stringify(label)})`))throw Error(`Missing ${name} subphase: ${label}`);
  }
  return source.slice(0,start)+`const endJitPhase=globalThis.jitPhase.begin(${JSON.stringify(phase)});let part=()=>{};try{\n`+
    body+`\n}finally{part();endJitPhase();}`+source.slice(tail);
}

registerHooks({load(url,context,next){
  const loaded=next(url,context);
  if(!url.includes("/lib/gentle-graph/") || !url.endsWith(".ts") || !loaded.source)return loaded;
  let source=String(loaded.source).replaceAll("\r\n","\n");
  switch(url.split("/").at(-1)){
    case "git-scope.ts":
      source=instrument(source,"gitWorkspaceInventory","inventory","  const layout = rootLayout(root);");
      source=instrument(source,"gitInventory","gitInventory","  const rows=gitTextSync");
      break;
    case "git-index-paths.ts":
      source=instrument(source,"readTrackedIndexPaths","decodeIndex","  if (layout?.prefix) return;");
      break;
    case "indexer.ts": {
      source=instrument(source,"discoverScope","scope","  const root = path.resolve(projectRoot);");
      source=instrument(source,"classifyFiles","classify","  const knownFiles = tracked?.files ?? [];");
      source=instrument(source,"indexSpecificFiles","jitIndex","  const root = path.resolve(projectRoot);");
      const parse="parseSourceFile(root, file, content, preview)";
      at(source,parse);
      source=source.replace(parse,()=>`globalThis.jitPhase.measure("parse",()=>${parse})`);
      break;
    }
    case "query-guide.ts":
      source=instrument(source,"rankGuidePaths","rankGuidePaths","    if (onlyTests && !words.length)");
      source=instrument(source,"guideFromScope","recommendation","  let index = scope.index;");
      break;
    case "arch-guide.ts": {
      const landmark="  const tokens = tokenizeIntent(intent);";
      source=instrument(source,"recommendPath","recommendPath",landmark);
      break;
    }
    case "arch-detector.ts":
      source=instrument(source,"detectArchitecture","detectArchitecture","  const inventory = knownFiles.join",[
        ["  const inventory = knownFiles.join","fingerprint"],
        ["  if(session?.fingerprint","readProfile"],
        ["  const profile: ArchitectureProfile","foldersAndLayers"],
        ["  const packages = new Set<string>();","manifestsAndFrameworks"],
        ["  const svelteRouteConvention =","svelteConvention"],
        ["  if (/\\.xaml$/im.test(inventory))","xamlConvention"],
        ["  if (has(\"repositories\")","repositoryAndCqrs"],
        ["  if (signals.includes(\"DI\")","dependencyInjection"],
        ["  const webEvidence =","otherConventions"],
        ["  updateProfile(root,{fingerprint,profile});","writeProfile"],
      ]);
      break;
    case "store.ts":
      source=instrument(source,"persistIndex","publishIndex","  const root=path.resolve(projectRoot),dir=");
      break;
    case "history.ts":
      source=instrument(source,"coChanged","history","  if(!anchor)return;");
      break;
    default:return loaded;
  }
  return {...loaded,source};
}});
