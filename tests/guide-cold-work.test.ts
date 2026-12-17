import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {it} from "node:test";
import {syncGraphIndex} from "../lib/gentle-graph/indexer.ts";
import {guideFromScope,previewTrackedGuide} from "../lib/gentle-graph/query-guide.ts";

it("ranks an identical cold guide inventory once but reranks a changed inventory",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gg-guide-work-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:100}));
  const intent="invoice payment";
  const tracked=["invoice.ts",...Array.from({length:500},(_,i)=>`other-${i}.ts`)];
  fs.writeFileSync(path.join(root,"invoice.ts"),"export function invoice() {return 1}");
  const run=(files:string[])=>{
    const prepared=previewTrackedGuide(root,intent,tracked);
    assert.ok(prepared);
    const scope=syncGraphIndex(root,{inventory:{files,untracked:[]},dirty:[],checkout:{kind:"no-git"}});
    return guideFromScope(intent,{},root,scope,{},prepared).recommendedModules.map(m=>m.file);
  };
  // Observe one non-candidate near the end of the path scan, not wall time.
  const includes=String.prototype.includes;
  let probes=0;
  String.prototype.includes=function(this:string,search,position){
    if(search==="invoice" && String(this)==="other-499.ts")probes++;
    return includes.call(this,search,position);
  };
  let result:string[];
  try{result=run([...tracked]);}finally{String.prototype.includes=includes;}
  assert.deepEqual(result,["invoice.ts"]);
  assert.equal(probes,1);
  fs.writeFileSync(path.join(root,"invoice-payment.ts"),"export function invoicePayment() {return 2}");
  assert.equal(run(["invoice-payment.ts",...tracked.slice(1)])[0],"invoice-payment.ts");
});
