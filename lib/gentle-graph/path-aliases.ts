import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";

const posix = path.posix;
const configs = ["tsconfig.json","jsconfig.json","svelte.config.js","svelte.config.mjs","svelte.config.ts","go.mod","Cargo.toml"];
const roots = new Map<string, Profile>();
type Rule = {owner:string; pattern:string; targets:string[]; language:"js"|"go"|"rust"};
type Profile = {stamp:string; configs:string[]; rules:Rule[]};
export function currentAliasStamp(root:string){return roots.get(root)?.stamp??"[]";}
export function isAliasConfig(file:string) { return configs.includes(posix.basename(file)); }
export function profileData(root:string) {
  try {
    const file=path.join(root,".gentle-graph/profile.json");
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat?.isFile() || stat.size>1024*1024)return {};
    const data=JSON.parse(fs.readFileSync(file,"utf8"));
    return data && typeof data==="object" && !Array.isArray(data)?data:{};
  } catch { return {}; }
}
function rulesFor(file:string, content:string):Rule[] {
  const dir=posix.dirname(file);
  const rules:Rule[]=[];
  function add(pattern:string,targets:string[], language:Rule["language"]="js", owner=dir) {
    rules.push({owner,pattern,targets:targets.map(t=>posix.join(dir,t)),language});
  }
  if (file.endsWith(".json")) {
    const clean=content.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,m=>m.startsWith("/")?" ":m)
      .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g,m=>m===","?"":m);
    try {
      const opts=JSON.parse(clean).compilerOptions;
      for (const [key,targets] of Object.entries(opts?.paths??{}))
        if(Array.isArray(targets))add(key,targets.filter(t=>typeof t==="string").map(t=>posix.join(opts.baseUrl??".",t)));
      if(typeof opts?.baseUrl==="string")add("*",[posix.join(opts.baseUrl,"*")]);
    } catch {}
  } else if(file.includes("svelte.config.")) {
    // Read literal kit.alias entries. Computed expressions remain unresolved.
    const tokens=content.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[$\w-]+|[^\s]/g)?.filter(t=>!t.startsWith("//")&&!t.startsWith("/*"))??[];
    const stack:string[]=[];
    for(let i=0;i<tokens.length;i++){
      if(tokens[i]==="{")stack.push(tokens[i-1]===":"?tokens[i-2]:"");
      else if(tokens[i]==="}")stack.pop();
      else if(stack.at(-1)==="alias" && stack.at(-2)==="kit" && [",","{"].includes(tokens[i-1]) && tokens[i+1]===":" && /^(['"])[^'"]+\1$/.test(tokens[i+2]) && [",","}"].includes(tokens[i+3])){
        const k=tokens[i].replace(/^['"]|['"]$/g,""), v=tokens[i+2].slice(1,-1);
        add(k,[v]);if(!k.includes("*"))add(k+"/*",[v+"/*"]);
      }
    }
  } else if(file.endsWith("go.mod")){
    const mod=content.match(/^\s*module\s+"?([^"\s]+)/m)?.[1];
    if(mod)add(mod+"/*",["*"],"go",".");
  } else {
    const pkg=content.match(/^\s*\[package\]\s*([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m)?.[1];
    const name=pkg?.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1]?.replaceAll("-","_");
    if(name){add(name,["src/lib.rs"],"rust",".");add(name+"::*",["src/*","src/lib.rs"],"rust",".");}
  }
  return rules;
}

export function refreshAliases(root:string, inventory?:string[]) {
  const old=roots.get(root);
  const files=inventory?Array.from(new Set(inventory.filter(isAliasConfig))).sort():old?.configs??configs;
  const manifests=files.flatMap(configPath=>{
    const stat=fs.lstatSync(path.join(root,configPath),{throwIfNoEntry:false});
    return stat?.isFile() && stat.size<=262144?[{configPath,mtimeMs:stat.mtimeMs,size:stat.size}]:[];
  });
  const stamp=JSON.stringify(manifests);
  if(old?.stamp===stamp){old.configs=files;return stamp;}
  const saved=manifests.length || old?.rules.length ? profileData(root) : {};
  const validRule=(r:Rule)=>r && typeof r.owner==="string" && typeof r.pattern==="string" &&
    ["js","go","rust"].includes(r.language) && Array.isArray(r.targets) && r.targets.every(t=>typeof t==="string");
  const rules:Rule[]=saved.aliases?.stamp===stamp && Array.isArray(saved.aliases.rules) && saved.aliases.rules.every(validRule)?saved.aliases.rules:readRules(root,manifests);
  function readRules(root:string,entries:typeof manifests){
    const members=new Set<string>();
    const cargo=entries.filter(e=>e.configPath.endsWith("Cargo.toml"));
    for(const m of cargo){
      const dir=posix.dirname(m.configPath);
      let content:string;try{content=fs.readFileSync(path.join(root,m.configPath),"utf8");}catch{continue;}
      const section=content.split(/^\s*\[workspace\]\s*$/m)[1]?.split(/^\s*\[\w/m)[0];
      const list=section?.match(/\bmembers\s*=\s*\[([^\]]*)\]/)?.[1];
      if(!list)continue;
      for(const member of list.matchAll(/["']([^"']+)["']/g)){
        const pattern=posix.join(dir,member[1],"Cargo.toml");
        for(const candidate of cargo)if(path.matchesGlob(candidate.configPath,pattern))members.add(candidate.configPath);
      }
    }
    return entries.flatMap(m=>{
    if(cargo.length>1 && m.configPath.endsWith("Cargo.toml") && !members.has(m.configPath))return [];
    try{return rulesFor(m.configPath,fs.readFileSync(path.join(root,m.configPath),"utf8"));}catch{return [];}
  });
  }
  if(roots.size>=3&&!old)roots.delete(roots.keys().next().value);
  roots.set(root,{rules,configs:files,stamp});
  if(saved.aliases?.stamp!==stamp && (rules.length || saved.aliases)){
    const dest=path.join(root,".gentle-graph/profile.json"),tmp=dest+"."+randomUUID()+".tmp";
    try{fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(tmp,JSON.stringify({...saved,aliases:{stamp,manifests,rules}}));fs.renameSync(tmp,dest);}
    catch{}finally{try{fs.rmSync(tmp,{force:true});}catch{}}
  }
  return stamp;
}
export function resolveAlias(root:string,file:string,spec:string,files:Set<string>) {
  const language=file.endsWith(".go")?"go":file.endsWith(".rs")?"rust":/\.(?:[cm]?[jt]sx?|svelte)$/.test(file)?"js":undefined;
  if(!language)return;
  const rules=roots.get(root)?.rules??[];
  let best:Rule|undefined;
  for(const rule of rules){
    if(rule.language!==language || (rule.owner!=="."&&!file.startsWith(rule.owner+"/")))continue;
    const [pre,post]=rule.pattern.split("*");
    if(post===undefined?spec!==pre:!spec.startsWith(pre)||!spec.endsWith(post)||spec.length<pre.length+post.length)continue;
    if(!best||rule.owner.length>best.owner.length||rule.owner===best.owner&&rule.pattern.replace("*","").length>best.pattern.replace("*","").length)best=rule;
  }
  if(!best)return;
  const [pre,post]=best.pattern.split("*");
  const part=post===undefined?"":spec.slice(pre.length,spec.length-post.length);
  for(const target of best.targets){
    const base=posix.normalize(target.replace("*",language==="rust"?part.replaceAll("::","/"):part));
    if(base.startsWith("../")||posix.isAbsolute(base))continue;
    for(const suffix of ["",".ts",".tsx",".js",".jsx",".svelte",".rs","/mod.rs","/index.ts","/index.js","/index.svelte"])
      if(files.has(base+suffix))return base+suffix;
    if(language==="go" && files[Symbol.iterator])for(const f of files)if(posix.dirname(f)===base && f.endsWith(".go")&&!f.endsWith("_test.go"))return f;
  }
  return null;
}

// The normal projection is deliberately narrow. Only projects declaring JS
// aliases need a second pattern, and Git receives patterns through stdin.
export function aliasProjection(root:string){
  const prefixes=new Set((roots.get(root)?.rules??[]).filter(r=>r.language==="js").map(r=>r.pattern.split("*")[0]));
  if(!prefixes.size)return "";
  const quote=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  return [...prefixes].map(prefix=>`["']${quote(prefix)}[A-Za-z0-9_@$/#.+-]*["']\n`).join("");
}
