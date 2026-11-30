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
