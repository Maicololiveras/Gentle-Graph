import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {it,type TestContext} from "node:test";
import {guideCallCohesion} from "../lib/gentle-graph/guide-call-cohesion.ts";
import {parseSourceFile} from "../lib/gentle-graph/languages/registry.ts";
import {createHash} from "node:crypto";
import type {GraphIndex} from "../lib/gentle-graph/types.ts";

function corpus(t:TestContext,sources:Record<string,string>){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"graph-call-cohesion-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:100}));
  const shortlist=Object.keys(sources), paths=new Set(shortlist);
  const index:GraphIndex={version:1,updatedAt:"",projectRoot:root,files:Object.create(null)};
  for(const [file,source] of Object.entries(sources)){
    const abs=path.join(root,file);
    fs.mkdirSync(path.dirname(abs),{recursive:true});
    fs.writeFileSync(abs,source);
    index.files[file]={path:file,mtimeMs:fs.statSync(abs).mtimeMs,sha256:createHash("sha256").update(source).digest("hex"),preview:true,
      ...parseSourceFile(root,file,source,true)};
  }
  return {index,paths,shortlist,score:(words:string[], candidates=shortlist)=>guideCallCohesion(root,paths,index,candidates,words)};
}

it("promotes a named invocation chain, but not a disconnected symbol in the same module",t=>{
  const {score}=corpus(t,{
    "orders.ts":`import {
  readLedger as fetchLedger
} from './ledger.js';
export function submitOrder(rows: number[]): number[] {
  return rows.filter((row) => {
    if (!fetchLedger()) return false;
    return row > 0;
  });
}`,
    "ledger.js":`import { decodeEntry } from './decode.js';
import { traceAudit } from './audit.js';
import { reconcileBatch } from './batch.js';
export function readLedger() { reconcileBatch(); return decodeEntry(); }
export function otherEntry() { return traceAudit(); }`,
    "decode.js":"export const decodeEntry = () => 1;",
    "audit.js":"export function traceAudit() { return 1; }",
    "batch.js":"export function reconcileBatch() { return 1; }",
  });
  const scores=score(["orders"]);
  assert.deepEqual(new Set(scores.keys()),new Set(["orders.ts","ledger.js","decode.js","batch.js"]));
  assert.ok(scores.get("orders.ts")!>=scores.get("ledger.js")!);
  assert.ok(scores.get("ledger.js")!>=scores.get("decode.js")!);
  assert.deepEqual(new Set(score(["decode"]).keys()),new Set(["decode.js","ledger.js","orders.ts"]));
  assert.deepEqual(score(["module","where"]),new Map());
});

it("withholds import-only, type-only, declaration, member, shadowed or textual call clues",t=>{
  const {score}=corpus(t,{
    "receipt.ts":"export function issueReceipt() { return 1; }",
    "receiptScreen.ts":"import { issueReceipt } from './receipt';",
    "receiptType.ts":`import { type issueReceipt } from './receipt';
export function receiptType() { return issueReceipt(); }`,
    "receiptTypeClause.ts":`import type { issueReceipt } from './receipt';
export function receiptTypeClause() { return issueReceipt(); }`,
    "receiptText.ts":`import { issueReceipt } from './receipt';
export function receiptText() {
  const example = "issueReceipt()";
  // issueReceipt();
  /* issueReceipt(); */
  return example;
}`,
    "receiptRegex.ts":`import { issueReceipt } from './receipt';
export function receiptRegex() { return /issueReceipt()/.test(''); }`,
    "receiptDeclaration.ts":`import { issueReceipt } from './receipt';
export function receiptDeclaration() {
  interface Local { issueReceipt(): number; }
  class LocalClass { issueReceipt() { return 1; } }
  return 1;
}`,
    "receiptMember.ts":`import { issueReceipt } from './receipt';
export function receiptMember(other) { return other.issueReceipt(); }`,
    "receiptShadow.ts":`import { issueReceipt } from './receipt';
export function receiptShadow(issueReceipt) { return issueReceipt(); }`,
    "receiptUnknown.ts":`import { unrelated } from './receipt';
export function receiptUnknown() { return issueReceipt(); }`,
    "receiptHub.ts":`import { process } from './hub';
export function receiptHub() { return process(); }`,
    "hub.ts":"export function process() { return 1; }",
    "receiptAmbient.ts":`import { routeReceipt } from './ambient.d.ts';
export function receiptAmbient() { return routeReceipt(); }`,
    "ambient.d.ts":"export function routeReceipt(): number;",
  });
  assert.deepEqual(score(["receipt"]),new Map());
});

it("does not substitute the in-shortlist export when the named import resolves out of band",t=>{
  const {score,shortlist}=corpus(t,{
    "receipt.ts":`import { issueReceipt } from './billing';
export function receipt() { return issueReceipt(); }`,
    "other.ts":"export function issueReceipt() { return 2; }",
    "billing.ts":"export function issueReceipt() { return 1; }",
  });
  assert.deepEqual(score(["receipt"],shortlist.slice(0,2)),new Map());
  assert.deepEqual(new Set(score(["receipt"]).keys()),new Set(["receipt.ts","billing.ts"]));
});

it("never extends the first 15 unique code paths to fill unavailable nodes",t=>{
  const padding=Object.fromEntries(Array.from({length:14},(_,i)=>[`empty${i}.ts`,"export const marker = 1;"]));
  const {score,index,shortlist}=corpus(t,{
    "receipt.ts":`import { issueReceipt } from './billing';
export function receipt() { return issueReceipt(); }`,
    ...padding,
    "billing.ts":"export function issueReceipt() { return 1; }",
  });
  for(const empty of Object.keys(padding))delete index.files[empty];
  assert.deepEqual(score(["receipt"]),new Map());
  assert.deepEqual(score(["receipt"],shortlist.slice(0,1)),new Map());
  const candidates=[shortlist[0],shortlist[0],"notes.md",...shortlist.slice(1,14),shortlist[15]];
  assert.deepEqual(new Set(score(["receipt"],candidates).keys()),new Set(["receipt.ts","billing.ts"]));
});

it("uses only exact qualified C# call sites, withholding an ambiguous identity",t=>{
  const {score,shortlist}=corpus(t,{
    "Orders.cs":`namespace Billing;
public class Orders
{
    public int SubmitOrder()
    {
        return global::Billing.Ledger.ReadLedger();
    }
}`,
    "Ledger.cs":`namespace Billing;
public static class Ledger
{
    public static int ReadLedger()
    {
        return 1;
    }
}`,
    "Unqualified.cs":`namespace Billing;
public class Unqualified
{
    public int SubmitOrder()
    {
        return Ledger.ReadLedger();
    }
}`,
    "Duplicate.cs":`namespace Billing;
public static class Ledger
{
    public static int ReadLedger()
    {
        return 2;
    }
}`,
  });
  assert.deepEqual(new Set(score(["order"],shortlist.slice(0,3)).keys()),new Set(["Orders.cs","Ledger.cs"]));
  assert.deepEqual(score(["order"]),new Map());
});
