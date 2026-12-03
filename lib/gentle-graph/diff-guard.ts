import fs from "node:fs";
import path from "node:path";
import {detectArchitecture} from "./arch-detector.ts";
import {gitStrictPathsSync} from "./git-scope.ts";
import {isIndexableFile,parseSourceFile,resolveImport} from "./languages/registry.ts";
import {loadArchGuide} from "./store.ts";
import {postEditMap,safeGitPath,sourceLimit,mapFileLimit,type Source} from "./diff-map.ts";

const domain=/(?:^|[./])(?:domain|core)(?:[./]|$)/i;
const outer=/(?:^|[./])(?:infrastructure|persistence|adapters|presentation|wpf|ui)(?:[./]|$)/i;

// Restrict reads to real files inside the checkout, including on linked paths.
function localFile(root:string,file:string){
  const absolute=path.resolve(root,file);
  try {
    const relative=path.relative(root,fs.realpathSync(absolute));
    if(relative===".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))return;
    const stat=fs.lstatSync(absolute);
    if(stat.isFile())return stat;
  }catch{/* A deletion is still considered when checking registered patterns. */}
}

export function guardDiff(projectRoot:string) {
  const root=fs.realpathSync(projectRoot);
  const reasons=new Set<string>();
  function inventory(label:string,args:string[]){
    try {
      const result=gitStrictPathsSync(root,args);
      if(result){
        if(result.malformed)reasons.add("unrepresentable Git path");
        return result.paths.filter(file=>{
          if(safeGitPath(file))return true;
          reasons.add("unrepresentable Git path");
          return false;
        });
      }
    }catch{/* Keep the other inventories available. */}
    reasons.add(`${label} unavailable`);
    return [];
  }
  const names=["--relative","--name-only","--no-renames","-z"];
  const tracked=inventory("tracked diff",["diff",...names,"HEAD","--","."]);
  const untracked=new Set(inventory("untracked inventory",["ls-files","--others","--exclude-standard","-z","--","."]));
  const touched=new Set([...tracked,...untracked]);
  const changed=[...touched];
  const sources=new Map<string,Source>();
  let reviewedCount=0;
  const findings=new Set<string>();
  const rules=loadArchGuide(root);

  const projects=changed.filter(f=>f.endsWith(".csproj") && localFile(root,f));
  const profile=detectArchitecture(root,changed,projects,[],{});
  for(const project of profile.projects){
    if(domain.test(project.file))for(const target of project.references){
      if(outer.test(target))findings.add(`Boundary: ${project.file} -> ${target}`);
    }
  }
  const paths={has:(file:string)=>!!localFile(root,file)} as Set<string>;
  for(const file of changed){
    if(!isIndexableFile(file)){reviewedCount++;continue;}
    const stat=localFile(root,file);
    if(!stat){if(fs.existsSync(path.join(root,file)))reasons.add("non-regular or outside checkout");else reviewedCount++;continue;}
    if(stat.size>sourceLimit){reasons.add("source exceeds 256 KiB");continue;}
    let node:Source["node"];
    try {
      const body=fs.readFileSync(path.join(root,file),"utf8");
      node=parseSourceFile(root,file,body,true);
      if(sources.size<mapFileLimit)sources.set(file,{body,node});
    }
    catch{reasons.add("source unreadable");continue;}
    reviewedCount++;
    for(const spec of node.imports){
      if(!domain.test(file))continue;
      const target=resolveImport(file,spec,paths,root);
      if(target && outer.test(target) || node.language==="csharp" && outer.test(spec))
        findings.add(`Boundary: ${file} -> ${target??spec}`);
    }
    for(const pattern of rules.patterns){
      const [canonical,symbol]=pattern.entry.split("#");
      if(!symbol || pattern.stale || canonical===file)continue;
      if(node.symbols.some(s=>s.name===symbol && (s.domainTag===pattern.domain || path.posix.dirname(file)===path.posix.dirname(canonical))))
        findings.add(`Possible duplicate: ${file}#${symbol}; see ${pattern.entry}`);
    }
  }
  for(const pattern of rules.patterns){
    const files=[pattern.entry.split("#")[0],...pattern.files];
    if(files.some(f=>touched.has(f)) && (pattern.stale || files.some(f=>!localFile(root,f))))
      findings.add(`Stale pattern: ${pattern.entry}`);
  }
  const lines=[...findings].slice(0,3).map(line=>line.replace(/[\r\n]/g," "));
  const staged=inventory("staged inventory",["diff","--cached",...names,"--","."]);
  let mapOverlap=false;
  if(staged.length){
    const unstaged=new Set(inventory("unstaged inventory",["diff",...names,"--","."]));
    mapOverlap=staged.some(file=>unstaged.has(file) || untracked.has(file) || !touched.has(file));
  }
  // Inventory failures still qualify the boundary verdict; overlap only qualifies the map.
  if(!lines.length && changed.length && !reasons.size)lines.push("No boundary findings in changed files.");
  if(mapOverlap)reasons.add("staged and unstaged edits may overlap; net worktree ranges only");
  if(changed.some(isIndexableFile) || reasons.size)lines.push(...postEditMap(root,changed,untracked,sources,localFile,reasons));
  if(reasons.size)lines.push(`Partial review: ${reviewedCount}/${changed.length} known paths; ${[...reasons].join(", ")}.`);
  return {text:lines.join("\n") || "No changes.",
    partial:reasons.size>0,reviewedCount};
}
