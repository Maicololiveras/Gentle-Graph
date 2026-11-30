import assert from "node:assert/strict";

export function verifyDelegation(records,parentSessionId,cwd){
  const tasks=records.filter(t=>t.parentSessionId===parentSessionId).sort((a,b)=>a.startedAt-b.startedAt);
  assert.deepEqual(tasks.map(t=>t.agent.replace(/^gentle-ai-/,"")),["explore","worker","verify"]);
  let end=0;
  for(const t of tasks){
    assert.equal(t.status,"completed",t.agent);
    assert.equal(t.cwd,cwd,t.agent);
    assert.ok(t.turns>0 && t.toolCalls>0 && t.startedAt>=end && t.endedAt>=t.startedAt,t.agent);
    end=t.endedAt;
  }
}
