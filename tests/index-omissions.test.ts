import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {formatDetailedImpact,formatDetailedInspect} from "../lib/gentle-graph/format.ts";
import {graphStatus} from "../lib/gentle-graph/index.ts";
import {closeQuerySessions,sessionQueryDetails} from "../lib/gentle-graph/query-session.ts";
import type {ImpactResult,InspectResult} from "../lib/gentle-graph/types.ts";

test("reports observed exclusions without claiming an empty result is complete",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"graph-omissions-"));
  t.after(async()=>{
    await closeQuerySessions();
    fs.rmSync(root,{force:true,recursive:true});
  });
  const git=(...args:string[])=>execFileSync("git",args,{cwd:root,windowsHide:true,stdio:"pipe"});
  git("init","-q");
  const fixture:Record<string,string|Buffer>={
    "packages/app/valid.ts":"export function invoiceTotal() { return 42; }\n",
    "packages/app/legacy.ts":Buffer.from("export function nonUtf() {}\n","utf16le"),
    "packages/app/invalid.ts":Buffer.from([0xc3,0x28]),
    "packages/app/oversized.ts":"/**"+"a".repeat(257*1024)+"*/",
    "packages/app/pretty.min.js":"export const packed = 1;",
    "packages/app/order.sql":"CREATE VIEW dbo.Orders AS SELECT 1 AS id;",
    "packages/app/Generated.g.cs":"public class Generated {}",
    "packages/app/README.md":"Documentation isn’t treated as unindexed source.",
    "packages/other/legacy.sql":"SELECT 2;"
  };
  for(const [file,bytes] of Object.entries(fixture)){
    fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});
    fs.writeFileSync(path.join(root,file),bytes);
  }
  git("add",".");
  git("-c","user.name=Test","-c","user.email=t@example.invalid","commit","-qm","fixture");
  assert.deepEqual(graphStatus(root).omissions,{
    generated:1,minified:1,"unsupported-extension":2,encoding:2,"source-size-limit":1
  });
  const inspect=await sessionQueryDetails({kind:"inspect",root,scope:"packages/app",term:"noSuchSymbol"});
  assert.equal(inspect.trace?.omissions?.["unsupported-extension"],1);
  const inspected=formatDetailedInspect(inspect.result as InspectResult[],inspect.trace);
  assert.match(inspected,/Search incomplete\. No matches in the inspected subset\./);
  assert.match(inspected,/Observed files not indexed: 1 over 256 KiB, 2 non-UTF-8 or binary, 1 minified or bundled, 1 generated or excluded directory, 1 no adapter/);
  assert.ok(Buffer.byteLength(inspected)<3000);
  const impact=await sessionQueryDetails({kind:"impact",root,scope:"packages/app",term:"noSuchSymbol"});
  assert.match(formatDetailedImpact(impact.result as ImpactResult,impact.trace),/Observed files not indexed/);
  const clean=await sessionQueryDetails({kind:"inspect",root,scope:"packages/app/valid.ts",term:"noSuchSymbol"});
  assert.doesNotMatch(formatDetailedInspect(clean.result as InspectResult[],clean.trace),/Observed files not indexed/);
});
