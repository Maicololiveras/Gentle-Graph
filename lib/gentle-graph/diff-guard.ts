import fs from "node:fs";
import path from "node:path";
import {detectArchitecture} from "./arch-detector.ts";
import {gitPathsSync} from "./git-scope.ts";
import {isIndexableFile,parseSourceFile,resolveImport} from "./languages/registry.ts";
import {loadArchGuide} from "./store.ts";

const domain=/(?:^|[./])(?:domain|core)(?:[./]|$)/i;
const outer=/(?:^|[./])(?:infrastructure|persistence|adapters|presentation|wpf|ui)(?:[./]|$)/i;

// Restrict reads to real files inside the checkout, including on linked paths.
function localFile(root:string,file:string){
  const absolute=path.resolve(root,file);
  try {
    const relative=path.relative(root,fs.realpathSync(absolute));
    if(relative===".." || relative.startsWith(".."+path.sep) || path.isAbsolute(relative))return;
    const stat=fs.lstatSync(absolute);
    if(stat.isFile())return stat;
  }catch{/* A deletion is still considered when checking registered patterns. */}
}

export function guardDiff(projectRoot:string):string {
  const root=fs.realpathSync(projectRoot);
  let changed:string[]|null;
  try{changed=gitPathsSync(root,["diff","--relative","--name-only","--no-renames","-z","HEAD","--","."]);}
  catch{return "Diff unavailable.";}
  if(!changed)return "Diff unavailable.";
  if(!changed.length)return "No tracked changes.";
  const findings=new Set<string>();
  const rules=loadArchGuide(root);
  const touched=new Set(changed);
  const projects=changed.filter(f=>f.endsWith(".csproj") && localFile(root,f));
  const profile=detectArchitecture(root,changed,projects,[],{});
  for(const project of profile.projects){
    if(domain.test(project.file))for(const target of project.references){
      if(outer.test(target))findings.add("Boundary: "+project.file+" -> "+target);
    }
  }
  const paths={has:(file:string)=>!!localFile(root,file)} as Set<string>;
  for(const file of changed){
    if(findings.size>=3)break;
    if(!isIndexableFile(file))continue;
    const stat=localFile(root,file);
    if(!stat || stat.size>256*1024)continue;
    const node=parseSourceFile(root,file,fs.readFileSync(path.join(root,file),"utf8"),true);
    for(const spec of node.imports){
      if(!domain.test(file))continue;
      const target=resolveImport(file,spec,paths,root);
      if(target && outer.test(target) || node.language==="csharp" && outer.test(spec))
        findings.add("Boundary: "+file+" -> "+(target??spec));
    }
    for(const pattern of rules.patterns){
      const [canonical,symbol]=pattern.entry.split("#");
      if(!symbol || pattern.stale || canonical===file)continue;
      if(node.symbols.some(s=>s.name===symbol && (s.domainTag===pattern.domain || path.posix.dirname(file)===path.posix.dirname(canonical))))
        findings.add("Possible duplicate: "+file+"#"+symbol+"; see "+pattern.entry);
    }
  }
  for(const pattern of rules.patterns){
    const files=[pattern.entry.split("#")[0],...pattern.files];
    if(files.some(f=>touched.has(f)) && (pattern.stale || files.some(f=>!localFile(root,f))))
      findings.add("Stale pattern: "+pattern.entry);
  }
  return [...findings].slice(0,3).map(line=>line.replace(/[\r\n]/g," ")).join("\n") || "No boundary findings in tracked changes.";
}
