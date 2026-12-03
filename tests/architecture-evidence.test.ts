import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {it,type TestContext} from "node:test";
import {gitPathsSync} from "../lib/gentle-graph/git-scope.ts";
import {coChanged} from "../lib/gentle-graph/history.ts";
import {guardDiff} from "../lib/gentle-graph/diff-guard.ts";
import {graphGuide,graphImpact,graphRegisterPattern} from "../lib/gentle-graph/index.ts";
import {formatGuide,formatImpact} from "../lib/gentle-graph/format.ts";
import extension from "../extensions/gentle-graph.ts";

function fixture(t:TestContext){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"graph-evidence-"));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true,maxRetries:6,retryDelay:100}));
  const git=(...args:string[])=>execFileSync("git",args,{cwd:root,stdio:"pipe",windowsHide:true});
  const write=(file:string,body:string)=>{
    fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});
    fs.writeFileSync(path.join(root,file),body);
  };
  git("init","-q");
  git("config","user.email","test@example.invalid");
  git("config","user.name","Test");
  write(".gitignore",".gentle-graph/\n");
  const commit=()=>{git("add",".");git("commit","-qm","fixture");};
  commit();
  return {root,git,write,commit};
}

it("updates history at HEAD and keeps temporal evidence separate from static callers",t=>{
  const {root,write,commit}=fixture(t);
  for(let i=1;i<=2;i++){
    write("billing.ts","export function billing(){return "+i+"}");
    write("docs/billing notes.md","revision "+i);
    commit();
    const start=performance.now();
    const match=coChanged(root,"billing.ts");
    t.diagnostic("history lookup "+(performance.now()-start).toFixed(2)+" ms");
    assert.equal(match,i===1?undefined:"docs/billing notes.md (2 commits)");
  }
  const impact=graphImpact("billing",{projectRoot:root});
  assert(!impact.affectedFiles.includes("docs/billing notes.md"));
  assert.match(formatImpact(impact),/^CO-CHANGED: docs\/billing notes.md/m);
  assert.match(formatGuide(graphGuide("billing",{projectRoot:root})),/^CO-CHANGED: docs\/billing notes.md/m);
  assert.equal(coChanged(root,"billing.ts","other"),undefined);
});

it("reuses the stored HEAD from a fresh process with no Git executable",t=>{
  const {root,git,write,commit}=fixture(t);
  const profile=path.join(root,".gentle-graph/profile.json");
  const start=performance.now();
  gitPathsSync(root,["--version"]);
  t.diagnostic("Git process baseline: "+(performance.now()-start).toFixed(2)+" ms");
  write(".gentle-graph/profile.json",JSON.stringify({aliases:{stamp:"fixture"}}));
  for(const revision of ["one","two"]){
    write("billing.ts",revision);
    write("notes.md",revision);
    commit();
  }
  const lookup=new URL("../lib/gentle-graph/history.ts",import.meta.url).href;
  function probe(){
    const script=`import {coChanged} from ${JSON.stringify(lookup)};
      const start=performance.now();
      const match=coChanged(process.cwd(),"billing.ts");
      console.log(JSON.stringify({match,ms:performance.now()-start}));`;
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toLowerCase()!=="path"));
    return JSON.parse(execFileSync(process.execPath,["--input-type=module","-e",script],{
      cwd:root,env:{...env,PATH:path.join(root,"empty-path")},windowsHide:true,encoding:"utf8"
    }));
  }
  assert.equal(coChanged(root,"billing.ts"),"notes.md (2 commits)");
  assert.equal(JSON.parse(fs.readFileSync(profile,"utf8")).aliases.stamp,"fixture");
  git("pack-refs","--all");
  const warm=probe();
  assert.equal(warm.match,"notes.md (2 commits)");
  t.diagnostic("persisted history lookup, fresh process: "+warm.ms.toFixed(2)+" ms");
  write("other.ts","changed");
  commit();
  assert.equal(probe().match,undefined);
  assert.equal(coChanged(root,"billing.ts"),"notes.md (2 commits)");
  assert.equal(JSON.parse(fs.readFileSync(profile,"utf8")).history.headSha,git("rev-parse","HEAD").toString().trim());
});

it("shows one short registered example only for a creation intent in the requested package",t=>{
  const {root,write}=fixture(t);
  write("shop/billing.ts","export function billing(){}");
  write("other/billing.ts","export function billing(){}");
  graphRegisterPattern("billing","shop/billing.ts#billing","Use for billing",[],root);
  const guide=(intent:string,scope:string)=>formatGuide(graphGuide(intent,{projectRoot:root,scope}));
  assert.match(guide("add billing","shop"),/^EXAMPLE: shop\/billing.ts$/m);
  assert.doesNotMatch(guide("inspect billing","shop"),/^EXAMPLE:/m);
  assert.doesNotMatch(guide("add billing","other"),/^EXAMPLE:/m);
});

it("checks staged and unstaged C# references, relative imports and registered helpers",t=>{
  const {root,write,commit,git}=fixture(t);
  const project="Domain/Billing.Domain.csproj",view="WPF/Billing.Wpf.csproj";
  write(project,"<Project/>");
  write(view,"<Project/>");
  write("Domain/model.ts","export function model(){}");
  write("Infrastructure/db.ts","export function connect(){}");
  write("Domain/money.ts","export function money(){}");
  commit();
  graphRegisterPattern("billing","Domain/money.ts#money","canonical",[],root);
  write(project,'<Project><ProjectReference Include="../WPF/Billing.Wpf.csproj"/></Project>');
  git("add",project);
  write("Domain/model.ts",'import {connect} from "../Infrastructure/db";\nexport function money(){return connect()}');
  const start=performance.now();
  const report=guardDiff(root).text;
  t.diagnostic("diff guard "+(performance.now()-start).toFixed(2)+" ms");
  assert.deepEqual(report.split("\n").slice(0,3),[
    "Boundary: Domain/Billing.Domain.csproj -> WPF/Billing.Wpf.csproj",
    "Boundary: Domain/model.ts -> Infrastructure/db.ts",
    "Possible duplicate: Domain/model.ts#money; see Domain/money.ts#money"
  ]);
  git("restore","--staged",project);
  git("restore",project,"Domain/model.ts");
  fs.unlinkSync(path.join(root,"Domain/money.ts"));
  assert.match(guardDiff(root).text,/^Stale pattern:/);
});

it("hides the diff guard declaration in the orchestrator's regular loadout",()=>{
  const tools=new Map();
  extension({on(){},registerTool(tool){tools.set(tool.name,tool);}} as any);
  const guard=tools.get("graph_guard_diff");
  for(const declared of [["graph_guard_diff"],["graph_guard_diff","codemode"]])
    assert.deepEqual(guard.prepareLoadout({declared}),{hiddenDeclarations:["graph_guard_diff"]});
});


for(const useGit of [true,false])it("scopes packages/billing with Git="+useGit,t=>{
  const {root,write,git}=fixture(t);
  if(!useGit)fs.rmSync(path.join(root,".git"),{recursive:true,force:true});
  for(const folder of ["billing","billing-other","Old.1.0"]){
    write("packages/"+folder+"/invoice.ts","export function calculateInvoice(){return 42;}");
  }
  write("packages/Old.1.0/Old.nuspec","<package/>");
  if(useGit)git("add",".");
  const modules=(scope:string)=>graphGuide("calculateInvoice",{projectRoot:root,scope}).recommendedModules.map(m=>m.file);
  assert.deepEqual(modules("packages/billing"),["packages/billing/invoice.ts"]);
  assert.deepEqual(modules("packages/Old.1.0"),[]);
  write("packages/repositories.config","<repositories/>");
  assert.deepEqual(modules("packages/billing"),[]);
});

it("reviews an untracked boundary violation and skips ignored files",t=>{
  const {root,write,commit}=fixture(t);
  write("Infrastructure/db.ts","export const db=1;");
  write(".gitignore",".gentle-graph/\nignored.ts\n");
  commit();
  write("Domain/model.ts",'import {db} from "../Infrastructure/db"; export const model=db;');
  write("ignored.ts","export const ignored=1;");
  const result=guardDiff(root);
  assert.equal(result.reviewedCount,1);
  assert.equal(result.partial,true); // The lexical index has no range for the scalar constant.
  assert.match(result.text,/Boundary: Domain\/model.ts -> Infrastructure\/db.ts/);
  assert.match(result.text,/some hunks have no indexed symbol range/);
  assert.doesNotMatch(result.text,/ignored\.ts/);
});

it("reports unavailable Git evidence as partial",t=>{
  const {root}=fixture(t);
  fs.rmSync(path.join(root,".git"),{recursive:true,force:true});
  const ceiling=process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES=path.dirname(root);
  t.after(()=>{
    if(ceiling===undefined){delete process.env.GIT_CEILING_DIRECTORIES;}
    else{process.env.GIT_CEILING_DIRECTORIES=ceiling;}
  });
  const result=guardDiff(root);
  assert.equal(result.partial,true);
  assert.equal(result.reviewedCount,0);
  assert.match(result.text,/tracked diff unavailable/);
});

it("keeps the indexed frontier on a failed Git search and bounds partial-name candidates",async t=>{
  const {root,write,git}=fixture(t);
  for(let i=0;i<510;i++)write("candidate"+i+".ts","export function unrelated(){}");
  git("add",".");
  const {syncGraphIndex}=await import("../lib/gentle-graph/indexer.ts");
  const {inspectSteps}=await import("../lib/gentle-graph/query-inspect.ts");
  const {searchFrontier}=await import("../lib/gentle-graph/query-shared.ts");
  const scope=syncGraphIndex(root,{dirty:[]});
  assert.equal(scope.mode,"jit");
  const before=Object.keys(scope.index.files);
  const search=searchFrontier(root,scope)(["missing"]);
  search.next();
  search.next(null);
  assert.equal(scope.degraded,true);
  assert.deepEqual(Object.keys(scope.index.files),before);
  scope.degraded=false;
  const inspect=inspectSteps("candidate",{},root,scope);
  let step=inspect.next();
  while(!step.done)step=inspect.next([]);
  assert.equal(scope.degraded,true);
  assert.ok(Object.keys(scope.index.files).length<=before.length+80);
});
