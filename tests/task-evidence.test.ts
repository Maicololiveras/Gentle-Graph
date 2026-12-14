import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {it} from "node:test";
import {packEvidence,receiveEvidence} from "../lib/gentle-graph/task-evidence.ts";
it("transports evidence through task context and checks receiver bytes at identical HEAD",async t=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),"evidence-"));t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
 const root=path.join(base,"src"),child=path.join(base,"child");fs.mkdirSync(root);
 const git=(...args:string[])=>execFileSync("git",args,{cwd:root});
 git("init","-q");fs.writeFileSync(path.join(root,"a.ts"),"export function run(){}");
 git("add",".");git("-c","user.name=Test","-c","user.email=t@example.invalid","commit","-qm","base");git("worktree","add","--detach","-q",child,"HEAD");
 assert.equal(await packEvidence(root,"a.ts run L1-1",20),"");
 const context="Implement\n\n## Context\n"+await packEvidence(root,"a.ts run L1-1");
 assert.equal(receiveEvidence(child,context),"Use read a.ts offset=1 limit=1");
 fs.appendFileSync(path.join(child,"a.ts"),"\n// changed");assert.equal(receiveEvidence(child,context),"Revalidate a.ts");
 assert.equal(receiveEvidence(child,context.replace('"a.ts"','"../src/a.ts"')),"");
});
