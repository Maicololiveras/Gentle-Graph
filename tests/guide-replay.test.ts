import {it} from "node:test";
import assert from "node:assert/strict";
import {confirmedEdits,ranges,replayGuides} from "../scripts/bench-shell/guide-replay.mjs";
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
 const incomplete=[guide,{...read,tool:'edit',id:'e'},
   {...read,phase:'end',tool:'edit',id:'e',error:true},
   {...read,phase:'end',tool:'edit',id:'e',session:'parent',error:false}];
 assert.equal(replayGuides(incomplete,1,confirmedEdits(incomplete))[0].firstVerifiedEditMs,null);
 const [other]=replayGuides([guide,{...read,file:"other.ts"}],1);
 assert.equal(other.usedRange,false);assert.equal(other.firstVerifiedEditMs,null);
});

it("separates published owner, test and broad reads without changing historical overlap",async()=>{
 const {publishedGuide}=await import('../scripts/bench-shell/guide-replay.mjs');
 const text=['other.ts other L1-4','src.ts owner L5-9 test cases.test.ts L21-24','read({"path":"src.ts","offset":5,"limit":5})'].join('\n');
 const guide={tool:'graph_guide',phase:'end',session:'s',id:'g',time:1,...publishedGuide(text)};
 assert.deepEqual(guide.ranges[1].testRange,{file:'cases.test.ts',start:21,end:24});
 for(const [file,offset,limit,owner,test,broad,legacy] of [
  ['src.ts',5,5,true,false,false,true],['cases.test.ts',21,4,false,true,false,false],
  ['src.ts',1,200,false,false,true,false],['other.ts',1,4,false,false,false,true],
  ['src.ts',6,1,false,false,false,false]] as const){
  const [r]=replayGuides([guide,{tool:'read',phase:'start',session:'s',time:2,file,offset,limit}],0);
  assert.deepEqual([r.exactOwnerRead,r.exactTestRead,r.broadRead,r.exactRange],[owner,test,broad,legacy]);
 }
});
