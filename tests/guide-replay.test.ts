import {it} from "node:test";
import assert from "node:assert/strict";
import {ranges,replayGuides} from "../scripts/bench-shell/guide-replay.mjs";
it("joins completed guides to later reads within one child, including nested tools",()=>{
 const guide={session:"child",id:"g",tool:"graph_guide",phase:"end",time:3,ranges:ranges("src/a.ts foo L5-9")};
 const read={session:"child",id:"r",parent:"codemode",tool:"read",phase:"start",time:4,file:"src/a.ts",offset:5,limit:3};
 const search={session:"child",id:"s",tool:"grep",phase:"start",time:2,searchKey:"foo"};
 const events=[search,guide,{...read,time:2},{...read,session:"parent"},read,{...search,time:5},{...read,tool:"edit",id:"e",time:8}];
 const [result]=replayGuides(events,1,new Set(["child/e"]));
 assert.equal(result.usedRange,true);assert.equal(result.firstVerifiedEditMs,7);assert.equal(result.repeatedSearches,1);
 for (const [offset,limit,exact] of [[5,5,true],[1,200,false],[5,3,false]] as const){
   const [r]=replayGuides([guide,{...read,offset,limit}],1);
   assert.equal(r.exactRange,exact);assert.equal(r.requestedLines,limit);assert.equal(r.usedRange,true);
 }
 const [other]=replayGuides([guide,{...read,file:"other.ts"}],1);
 assert.equal(other.usedRange,false);assert.equal(other.firstVerifiedEditMs,null);
});
