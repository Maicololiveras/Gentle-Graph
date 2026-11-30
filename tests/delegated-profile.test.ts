import {test} from "node:test";
import assert from "node:assert/strict";
import {profileArgs} from "../scripts/bench-shell/abc.mjs";
import {verifyDelegation} from "../scripts/bench-shell/delegated/proof.mjs";

test("delegated selects its own oracle and requires completed, ordered tasks in the assigned checkout",()=>{
  assert.match(profileArgs(["--profile","delegated"]).verifier,/delegated[/\\]verify\.mjs$/);
  const records=["explore","worker","verify"].map((agent,i)=>({agent,parentSessionId:"p",cwd:"root",status:"completed",startedAt:i+1,endedAt:i+2,turns:1,toolCalls:1}));
  verifyDelegation(records,"p","root");
  for(const patch of [{parentSessionId:"other"},{status:"failed"},{startedAt:1},{cwd:"other"},{toolCalls:0}]){
    assert.throws(()=>verifyDelegation([records[0],{...records[1],...patch},records[2]],"p","root"));
  }
});

test("replays an archived child transcript with a parallel sibling and a subsequent codemode read",async t=>{
  const fs=await import("node:fs");const path=await import("node:path");const os=await import("node:os");
  const {replayFolder}=await import("../scripts/bench-shell/replay-folder.mjs");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"board-replay-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const sessions=path.join(root,"sessions","child");fs.mkdirSync(sessions,{recursive:true});
  const call=(id,name,args)=>({type:"toolCall",id,name,arguments:args});
  const turn=(timestamp,content)=>({message:{role:"assistant",timestamp,content}});
  const result=(timestamp,id,name,fields)=>({message:{role:"toolResult",timestamp,toolCallId:id,toolName:name,...fields}});
  const events=[{type:"session",id:"child"},turn(1,[call("g","graph_guide",{}),call("r","read",{path:"other.ts"})]),
    result(3,"g","graph_guide",{content:[{type:"text",text:"src/foo.ts foo L5-8"}]}),
    turn(4,[call("c","codemode",{})]),result(6,"c","codemode",{nestedCalls:{calls:[
      {id:"c/1",name:"read",arguments:{path:"src/foo.ts",offset:5,limit:4},status:"ok"}]}})];
  fs.writeFileSync(path.join(sessions,"events.jsonl"),events.map(e=>JSON.stringify(e)).join("\n"));
  const [row]=replayFolder(root);
  assert.equal(row.nextRead,"src/foo.ts");assert.equal(row.usedRange,true);assert.equal(row.firstVerifiedEditMs,null);
});
