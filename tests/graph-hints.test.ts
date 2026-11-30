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
