import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {test,type TestContext} from "node:test";
import {formatGuide} from "../lib/gentle-graph/format.ts";
import {graphGuide} from "../lib/gentle-graph/query-guide.ts";

const pkg = JSON.stringify({require:{"laravel/framework":"^12.0"},autoload:{"psr-4":{"App\\":"app/"}}});
const routeFile = "apps/api/routes/web.php";
const controller = "apps/api/app/Http/Controllers/InvoiceController.php";
const client = "apps/api/resources/js/invoices.ts";
const routeHead = "<?php\nuse Illuminate\\Support\\Facades\\Route;\nuse App\\Http\\Controllers\\InvoiceController as Billing;\n";
const route = "Route::get('/api/invoices', [Billing::class, 'index']);\n";
const clientSource = "export function loadInvoices() {\n return globalThis.fetch('/api/invoices', {method: 'GET'});\n}\n";
function fixture(t:TestContext){
  const projectRoot=fs.mkdtempSync(path.join(os.tmpdir(),"gg-php-laravel-"));
  t.after(()=>fs.rmSync(projectRoot,{recursive:true,force:true,maxRetries:6,retryDelay:100}));
  const git=(...args:string[])=>execFileSync("git",args,{cwd:projectRoot,windowsHide:true,encoding:"utf8"});
  git("init","-q");
  const write=(file:string,content:string)=>{
    const dst=path.join(projectRoot,file);
    fs.mkdirSync(path.dirname(dst),{recursive:true});
    fs.writeFileSync(dst,content);
  };
  write("apps/api/composer.json",pkg);
  write(controller,"<?php\nnamespace App\\Http\\Controllers;\nclass InvoiceController {\n public function index() { return []; }\n}\n");
  write(routeFile,routeHead+route);
  write(client,clientSource);
  function run(intent="GET /api/invoices",scope?:string) {
    git("add",".");
    const guide=graphGuide(intent,{projectRoot,scope});
    if(intent.startsWith("Where")) assert.match(formatGuide(guide),/Laravel route/);
    return guide.recommendedModules;
  }
  return {write,run};
}
const evidence=(modules:ReturnType<ReturnType<typeof fixture>["run"]>, label:string)=>
  modules.find(module=>module.coordinate?.includes(label));

test("guides to a Laravel route, its PSR-4 controller and a same-package TypeScript caller",t=>{
  const f=fixture(t);
  for(const intent of ["Where is GET /api/invoices handled?", "¿Dónde se atiende `GET /api/invoices`?"]){
    const rows=f.run(intent);
    assert.equal(evidence(rows,"[Laravel route]")?.file,routeFile,JSON.stringify(rows));
    assert.match(evidence(rows,"[Laravel route]")?.coordinate??"",/L4-4/);
    assert.equal(evidence(rows,"[Laravel controller]")?.file,controller,JSON.stringify(rows));
    assert.match(evidence(rows,"[Laravel controller]")?.coordinate??"",/L4-4|@4/);
    assert.equal(evidence(rows,"[HTTP client]")?.file,client,JSON.stringify(rows));
    assert.match(evidence(rows,"[HTTP client]")?.coordinate??"",/L2-2|@2/);
    assert.equal(evidence(rows,"[HTTP client]")?.caller,undefined,"a contract link is not a static invocation of the backend");
  }
});

for(const [name,expr] of [
  ["foreign URL","globalThis.fetch('https://example.invalid/api/invoices')"],
  ["wrong method","globalThis.fetch('/api/invoices', {method: 'POST'})"],
  ["computed options","globalThis.fetch('/api/invoices', options)"],
  ["computed path","globalThis.fetch('/api/'+endpoint)"],
  ["shadow","const globalThis = fake; globalThis.fetch('/api/invoices')"],
  ["comment","// globalThis.fetch('/api/invoices')"],
  ["path with normalization ambiguity","globalThis.fetch('/api//invoices')"],
]){
  test("does not present an HTTP link for " + name,t=>{
    const f=fixture(t);
    f.write(client,expr+"\n");
    const rows=f.run();
    assert.equal(evidence(rows,"[Laravel controller]")?.file,controller);
    assert.equal(evidence(rows,"[HTTP client]"),undefined);
  });
}

test("does not bridge the same URL across Composer package boundaries",t=>{
  const f=fixture(t);
  f.write(client,"export const label = 'invoices';\n");
  f.write("apps/decoy/composer.json",pkg);
  f.write("apps/decoy/resources/js/invoices.ts",clientSource);
  const rows=f.run();
  assert.equal(evidence(rows,"[Laravel route]")?.file,routeFile);
  assert.equal(evidence(rows,"[HTTP client]"),undefined);
});

for(const [name,makeRoute] of [
  ["duplicate same path including non-controller handler",(r:string)=>r+"Route::get('/api/invoices', function () {});\n"],
  ["missing explicit controller method",(r:string)=>r.replace("'index'","'missing'")],
  ["conditional route",(r:string)=>"if ($enabled) {\n"+r+"}\n"],
  ["comment-only route",(r:string)=>"// "+r],
  ["opaque PHP string",(r:string)=>"$value = <<<'PHP'\n"+r+"PHP;\n"],
] as const){
  test("leaves Laravel evidence out for " + name,t=>{
    const f=fixture(t);
    f.write(routeFile,routeHead+makeRoute(route));
    const rows=f.run();
    assert.equal(evidence(rows,"[Laravel controller]"),undefined);
    assert.equal(evidence(rows,"[HTTP client]"),undefined);
  });
}

test("does not guess an implicit api.php prefix",t=>{
  const f=fixture(t);
  f.write(routeFile,routeHead);
  f.write("apps/api/routes/api.php",routeHead+route.replace("/api/invoices","/invoices"));
  const rows=f.run();
  assert.equal(evidence(rows,"[Laravel route]"),undefined);
  assert.equal(evidence(rows,"[HTTP client]"),undefined);
});



test("retains the scoped triplet when the workspace switches to JIT indexing",t=>{
  const f=fixture(t);
  for(let i=0;i<520;i++) f.write(`apps/api/resources/js/noise-${i}.ts`,"export const unrelated = true;\n");
  const rows=f.run("GET /api/invoices", "apps/api");
  assert.equal(evidence(rows,"[Laravel route]")?.file,routeFile,JSON.stringify(rows));
  assert.equal(evidence(rows,"[Laravel controller]")?.file,controller,JSON.stringify(rows));
  assert.equal(evidence(rows,"[HTTP client]")?.file,client,JSON.stringify(rows));
});
