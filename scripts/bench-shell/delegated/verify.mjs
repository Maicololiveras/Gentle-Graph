// The behavior oracle runs against the candidate checkout. The lifecycle proof
// comes separately from the host and is archived before the isolated home closes.
import "../multilayer/verify.mjs";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import {test} from "node:test";
import {verifyDelegation} from "./proof.mjs";

test("three completed foreground roles contributed in order to this parent",()=>{
  const out=process.env.GENTLE_ABC_EVIDENCE;
  const dir=path.join(out,"child-tasks");
  const sessions=path.join(out,"sessions");
  const parents=fs.readdirSync(sessions).filter(f=>f.endsWith(".jsonl"));
  assert.equal(parents.length,1);
  const parent=JSON.parse(fs.readFileSync(path.join(sessions,parents[0]),"utf8").split(/\r?\n/)[0]);
  assert.equal(parent.type,"session");
  const records=fs.readdirSync(dir).filter(f=>f.endsWith(".json")).map(f=>JSON.parse(fs.readFileSync(path.join(dir,f),"utf8")).task);
  verifyDelegation(records,parent.id,process.cwd());
});
