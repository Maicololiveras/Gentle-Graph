import assert from "node:assert/strict";
import {it} from "node:test";
import {graphHint} from "../extensions/gentle-graph.ts";
for(const [role,tools] of Object.entries({
 orchestrator:["read","graph_guide","graph_inspect","graph_impact"],explore:["read","graph_guide","graph_inspect"],
 worker:["read","graph_guide","graph_impact"],verify:["read","graph_inspect","graph_impact","graph_guard_diff"]
}))it("only advertises available tools for "+role,()=>{
 for(const mode of [[],["codemode"]])for(const revoked of ["","graph_guide","graph_inspect","graph_impact","read","grep"]){
   const selected=[...tools,...mode].filter(n=>n!==revoked);
   const hint=graphHint(selected);
   for(const token of hint.match(/graph_\w+|\bread\b|\bgrep\b|codemode/g)??[])assert(selected.includes(token),hint);
   assert.equal(hint.includes("graph_guide"),selected.includes("graph_guide"));
 }
 assert.equal(graphHint([]),"");
});

it("only compresses an identical guide from the current turn in the same worktree",async()=>{
  const {repeatGuide}=await import("../extensions/gentle-graph.ts");
  const {guideRead}=await import("../lib/gentle-graph/format.ts");
  const source={file:"src/tax.ts",symbol:"tax",start:4,end:8};
  const reply={
    cacheHit:true,partial:false,trace:{cacheHit:true},mode:"jit",indexed:1,workMs:0,engineMs:0,bootMs:0,
    publication:{sources:[source],headerLines:2},text:""
  };
  const original=["src/tax.ts tax L4-8",guideRead(source),"Checkout: unknown",
    "Reuse src/tax.ts#tax — share the invoice calculation across billing and checkout."].join("\n");
  const current=original.replace("unknown","unknown · cache-hit");
  const previous={type:"message",parentId:null,message:{
    role:"toolResult",toolName:"graph_guide",details:{gentleGraph:{worktreeRoot:process.cwd()}},
    content:[{type:"text",text:original}]
  }};
  const session={getLeafId:()=>"last",getEntry:()=>previous} as unknown as Parameters<typeof repeatGuide>[0];
  const compact=repeatGuide(session,process.cwd(),reply,current);
  assert.ok(compact.length<current.length);
  assert.ok(compact.includes(guideRead(source)));
  assert.match(compact,/cache-hit/);
  assert.equal(repeatGuide(session,"other",reply,current),current);
  assert.equal(repeatGuide(session,".",{...reply,partial:true},current),current);
  assert.equal(repeatGuide(session,".",{...reply,cacheHit:false},current),current);
  const changed=current.replace("invoice","payment");
  assert.equal(repeatGuide(session,".",reply,changed),changed);
  previous.message.role="user";
  assert.equal(repeatGuide(session,".",reply,current),current);
  previous.type="compaction";
  assert.equal(repeatGuide(session,".",reply,current),current);
});
