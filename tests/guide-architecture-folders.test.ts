import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {it} from "node:test";
import {graphGuide} from "../lib/gentle-graph/index.ts";
import {listWorkspaceFiles} from "../lib/gentle-graph/indexer.ts";
import {detectArchitecture, type ArchitectureCache} from "../lib/gentle-graph/arch-detector.ts";

it("keeps folder and source classification across nested, root and unordered path runs",()=>{
  const files=[".ts","root.ts","app/.ts","app/.hidden.ts","app/a.spec.ts","app/features/pay/a.ts",
    "app/features/pay/domain/b.ts","app/features/payments/c.ts","app/dist/x.ts","app/dist/sub/y.ts",
    "app/modules/gen/x.g.cs","app/modules/gen/x.min.js","contracts/api.yaml","tsconfig.json",
    "main.go","app/InvoiceTests.cs","app/package.json"];
  const inventory=listWorkspaceFiles(".",{files,untracked:[]});
  assert.deepEqual(inventory.knownFiles,["root.ts","app/.hidden.ts","app/a.spec.ts","app/features/pay/a.ts",
    "app/features/pay/domain/b.ts","app/features/payments/c.ts","main.go","app/InvoiceTests.cs"]);
  assert.deepEqual(inventory.tests,["app/a.spec.ts","app/InvoiceTests.cs"]);
  assert.deepEqual(inventory.contracts,["contracts/api.yaml"]);
  assert.deepEqual(inventory.aliasConfigs,["tsconfig.json"]);
  assert.deepEqual(inventory.manifests,["app/package.json"]);
  assert.deepEqual([...inventory.folders],["","app/","app/features/pay/","app/features/pay/domain/",
    "app/features/payments/","app/modules/gen/","contracts/"]);
  assert.deepEqual([...inventory.sourceFolders],["app","app/features/pay","app/features/pay/domain","app/features/payments"]);
  const derived:ArchitectureCache={}, reused:ArchitectureCache={};
  detectArchitecture(".",inventory.knownFiles,[],[],derived);
  detectArchitecture(".",inventory.knownFiles,[],[],reused,inventory.sourceFolders);
  assert.deepEqual(derived,reused);
  assert.deepEqual(derived.profile?.slices,["app/features/pay","app/features/payments"]);
  assert.deepEqual(derived.profile?.layers,["Domain"]);
});

it("uses classified source folders for guide architecture without walking the paths again",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gg-guide-folders-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:100}));
  const git=(...args:string[])=>execFileSync("git",args,{cwd:root,stdio:"pipe",windowsHide:true});
  const write=(file:string,body:string)=>{
    const target=path.join(root,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,body);
  };
  git("init","-q");
  write(".gitignore",".gentle-graph/\napp/modules/ignored/\n");
  const sources=["app/Domain/invoice.ts","app/Application/service.ts","app/Infrastructure/store.ts",
    "app/features/invoice/routes/+page.ts"];
  for(const file of sources)write(file,"export function folderProjectionInvoice(){return 1}");
  write("app/modules/manifest-only/package.json","{}");
  write("app/api/ports/readme.txt","not a source");
  write("app/adapters/generated.min.js","const generated = true;");
  write("app/modules/ignored/ignored.ts","export const folderProjectionIgnored = true;");
  git("add",".");
  git("-c","user.name=Graph Test","-c","user.email=test@example.invalid","commit","-qm","fixture");
  const original=String.prototype.lastIndexOf;
  let repeated=0;
  String.prototype.lastIndexOf=function(this:string,search,position){
    if(search==="/" && sources.includes(String(this)) && new Error().stack?.includes("detectArchitecture"))repeated++;
    return original.call(this,search,position);
  };
  let architecture;
  try{ architecture=graphGuide("invoice",{projectRoot:root}).architecture; }
  finally{ String.prototype.lastIndexOf=original; }
  assert.equal(architecture,"Clean Architecture + Vertical Slice + SvelteKit | layers: Domain, Application, Infrastructure");
  assert.equal(repeated,0);
  const scoped=graphGuide("invoice",{projectRoot:root,scope:"app/Domain"});
  assert.deepEqual(scoped.recommendedModules.map(m=>m.file),["app/Domain/invoice.ts"]);
  assert.doesNotMatch(scoped.architecture??"",/Clean Architecture|Vertical Slice|SvelteKit/);
  write("app/modules/refunds/refund.ts","export function folderProjectionRefund(){return 1}");
  // A fresh query must discover the untracked source regardless of the small
  // workspace's in-process scope TTL.
  const api=new URL("../lib/gentle-graph/index.ts",import.meta.url).href;
  const updated=execFileSync(process.execPath,["--input-type=module","-e",
    `import {graphGuide} from ${JSON.stringify(api)};
    console.log(graphGuide('refund',{projectRoot:process.argv[1]}).architecture ?? '');`,root],
    {encoding:"utf8",windowsHide:true});
  assert.match(updated,/Modular Monolith/);
});
