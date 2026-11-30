import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {sessionQueryDetails,closeQuerySessions} from "../lib/gentle-graph/query-session.ts";

const repository = path.resolve(process.argv[2]);
const temp = fs.mkdtempSync(path.join(path.dirname(repository), "rpc-literal-"));
const root = path.join(temp,"checkout");
const git = (...args) => execFileSync("git",args,{cwd:repository,windowsHide:true,stdio:"pipe"});
const method = "get_subscription_usage";
const task = fs.readFileSync(new URL("./bench-shell/multilayer/task.txt",import.meta.url),"utf8");
let added = false;
try {
  git("worktree","add","--detach","--quiet",root,"c9b59eab57a56224c76b99e1caa9bb94cb113dc8");
  added = true;
  const inspect = await sessionQueryDetails({kind:"inspect",root,term:method});
  console.log(JSON.stringify({coldInspectMs:inspect.engineMs,indexed:inspect.indexed}));
  assert.match(inspect.text,/lib\/desktop-usage-service\.ts:131 in DesktopUsageBridge\.handle L124-133/);
  assert(inspect.indexed < 40 && inspect.engineMs < 400,"Cold literal lookup exceeded its file or time budget");
  for (const term of [method,task]) {
    const guide = await sessionQueryDetails({kind:"guide",root,term});
    const top = guide.text.split("\n").slice(0,3);
    assert.match(top[0],/^lib\/desktop-usage-service\.ts DesktopUsageBridge\.handle L124-133 get_subscription_usage @131/);
    assert(top.some(line=>line.startsWith("lib/desktop-rpc-usage.ts ")),guide.text);
    assert(!top.some(line=>line.startsWith("tests/")),guide.text);
    assert.doesNotMatch(guide.text,/BOUNDARIES:.*contracts\/review-integration\//);
  }
} finally {
  await closeQuerySessions();
  if (added) git("worktree","remove","--force",root);
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:200});
}
