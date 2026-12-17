import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";

const repo=fileURLToPath(new URL("../",import.meta.url));
const npm=process.env.npm_execpath;
assert.ok(npm,"run this check with npm run test:package");
const sandbox=mkdtempSync(path.join(os.tmpdir(),"gentle-graph-pack-"));
function run(command,args,{cwd=sandbox, input}={}) {
  const result=spawnSync(command,args,{cwd,input,timeout:60_000,encoding:"utf8",windowsHide:true});
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr+"\n"+result.stdout);
  return result.stdout.trim();
}
function npmRun(args,options){return run(process.execPath,[npm,...args],options);}

try {
  const [pack]=JSON.parse(npmRun(["pack","--json","--pack-destination",sandbox],{cwd:repo}));
  writeFileSync(path.join(sandbox,"package.json"),'{"private":true,"name":"graph-install-smoke"}');
  npmRun(["install","--offline","--ignore-scripts","--no-audit","--no-fund","--package-lock=false",path.join(sandbox,pack.filename)]);
  const packageRoot=path.join(sandbox,"node_modules","gentle-graph");
  const manifest=JSON.parse(readFileSync(path.join(packageRoot,"package.json"),"utf8"));
  assert.deepEqual(manifest.dependencies??{},{});
  const cli=path.join(packageRoot,manifest.bin["gentle-graph"]);
  const server=path.join(packageRoot,manifest.bin["gentle-graph-mcp"]);
  assert.equal(npmRun(["exec","--offline","--","gentle-graph","--version"]),"gentle-graph v"+manifest.version);
  const project=path.join(sandbox,"project");
  mkdirSync(project);
  writeFileSync(path.join(project,"service.ts"),"export function calculateInvoice() { return 42; }\n");
  run("git",["init","-q",project]);
  run("git",["-C",project,"add","service.ts"]);
  run("git",["-C",project,"-c","user.name=Smoke","-c","user.email=smoke@example.invalid","commit","-qm","fixture"]);
  function handshake(program,args) {
    const messages=[
      {id:1,method:"initialize",params:{protocolVersion:"2025-11-25"}},
      {id:2,method:"tools/list"},
      {id:3,method:"tools/call",params:{name:"graph_guide",arguments:{intent:"calculateInvoice service",projectRoot:project}}}
    ].map(msg=>JSON.stringify({jsonrpc:"2.0",...msg})).join("\n")+"\n";
    const output=run(process.execPath,[program,...args],{cwd:project,input:messages}).split(/\r?\n/).map(line=>JSON.parse(line));
    const byId=new Map(output.map(reply=>[reply.id,reply]));
    assert.equal(byId.get(1)?.result?.serverInfo?.version,manifest.version);
    assert.ok(byId.get(2)?.result?.tools?.some(tool=>tool.name==="graph_guide"));
    assert.match(JSON.stringify(byId.get(3)?.result),/service\.ts/);
    assert.equal(byId.get(3)?.result?.isError,undefined);
  }
  handshake(cli,["serve","--mcp"]);
  handshake(server,[]);
  console.log("Installed npm archive: CLI version and both MCP entrypoints worked.");
} finally {
  rmSync(sandbox,{force:true,recursive:true});
}
