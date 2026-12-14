import fs from "node:fs";
import path from "node:path";
import {detectArchitecture} from "./arch-detector.ts";
import {rootLayout} from "./clean-index.ts";
import {gitStrictPathsSync,gitTextSync} from "./git-scope.ts";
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

function inventory(root:string, requested:string[]|undefined, reasons:Set<string>){
  const scope=requested && new Set(requested);
  const tracked=new Set<string>();
  const untracked=new Set<string>();
  const mixed=new Set<string>();
  try {
    const status=gitStrictPathsSync(root,["-c","core.fsmonitor=false","status","--porcelain=v1","-z",
      "--no-renames","--untracked-files=all","--","."]);
    // Porcelain always uses checkout-relative paths, even for a nested project.
    const prefix=rootLayout(root)?.prefix ?? gitTextSync(root,["rev-parse","--show-prefix"])?.replace(/\n$/,"");
    if(!status || prefix===undefined)throw new Error("Git inventory unavailable");
    if(status.malformed)reasons.add("unrepresentable Git path");
    for(const row of status.paths){
      const name=row.slice(3);
      const file=name.slice(prefix.length);
      if(row[2]!==" " || !name.startsWith(prefix) || !safeGitPath(file)){
        reasons.add("unrepresentable Git path");
        continue;
      }
      if(scope && !scope.has(file))continue;
      if(row.startsWith("?? ")){
        untracked.add(file);
      }else{
        tracked.add(file);
        if(row[0]!==" " && row[1]!==" ")mixed.add(file);
      }
    }
    // Status alone cannot distinguish a staged edit reverted in the worktree.
    if(mixed.size){
      const net=gitStrictPathsSync(root,["diff","--relative","--name-only","--no-renames","-z","HEAD","--","."]);
      if(!net || net.malformed)reasons.add("net worktree diff unavailable");
      else{
        const changed=new Set(net.paths);
        for(const file of mixed)if(!changed.has(file))tracked.delete(file);
      }
    }
  }catch{
    reasons.add(mixed.size?"net worktree diff unavailable":"tracked diff unavailable and untracked inventory unavailable");
  }
  // A staged deletion can reappear as an untracked file at the same path.
  const touched=new Set([...tracked,...untracked]);
  return {touched,untracked,overlap:mixed.size>0 || touched.size<tracked.size+untracked.size};
}

export function guardDiff(projectRoot:string, requestedPaths?:string[]) {
  const root=fs.realpathSync(projectRoot);
  const reasons=new Set<string>();
  const {touched,untracked,overlap}=inventory(root,requestedPaths,reasons);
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
  if(!lines.length && changed.length && !reasons.size)lines.push("No boundary findings in changed files.");
  if(overlap)reasons.add("staged and unstaged edits may overlap; net worktree ranges only");
  if(changed.some(isIndexableFile) || reasons.size)lines.push(...postEditMap(root,changed,untracked,sources,localFile,reasons));
  if(reasons.size)lines.push(`Partial review: ${reviewedCount}/${changed.length} known paths; ${[...reasons].join(", ")}.`);
  if(requestedPaths)lines.unshift(`Scoped review: ${changed.length} changed paths matched.`);
  return {text:lines.join("\n") || "No changes.",
    partial:reasons.size>0,reviewedCount};
}
