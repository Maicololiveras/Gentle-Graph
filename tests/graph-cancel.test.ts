import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {it} from "node:test";
import {closeQuerySessions,sessionQueryDetails} from "../lib/gentle-graph/query-session.ts";
it("aborts queued and shared subscribers independently and releases worktrees",async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"graph-cancel-"));
 try{
  fs.writeFileSync(path.join(root,"foo.ts"),"export function foo(){}");
  const q={root,kind:"guide" as const,term:"foo"};
  const a=new AbortController(),b=new AbortController();
  const first=sessionQueryDetails(q,a.signal);
  const survivor=sessionQueryDetails(q);
  const queued=sessionQueryDetails({...q,term:"never"},b.signal);
  a.abort();b.abort();
  await Promise.all([assert.rejects(first,{name:"AbortError"}),assert.rejects(queued,{name:"AbortError"})]);
  const result=await survivor;
  assert.match(result.text,/foo.ts/);assert(result.queueMs>=0 && result.engineMs>=result.queueMs);
 }finally{await closeQuerySessions();fs.rmSync(root,{recursive:true,force:true});}
});
