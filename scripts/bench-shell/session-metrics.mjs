import fs from "node:fs";
import path from "node:path";

export function sessionMetrics(sessions) {
  const totals = { input:0, output:0, cacheRead:0, cacheWrite:0, costUSD:0 };
  const models = new Set();
  let additions=null;
  let failedTurn = false;
  let searchCalls = 0;
  let turns = 0, measuredTurns = 0, tokens = 0;
  const calls = {};
  for (const file of fs.readdirSync(sessions,{recursive:true}).filter(f => f.endsWith(".jsonl"))) {
    for (const line of fs.readFileSync(path.join(sessions,file),"utf8").split(/\r?\n/).filter(Boolean)) {
      const msg = JSON.parse(line).message;
      if (msg?.role !== "assistant") continue;
      turns++;
      const text=Array.isArray(msg.content) ? msg.content.filter(item=>item.type==="text").map(item=>item.text).join("\n") : String(msg.content ?? "");
      const claim=/^\s*`?Additions:[ \t]*([^\r\n`]+)`?\s*$/im.exec(text);
      additions=claim ? (/^none\.?$/i.test(claim[1].trim()) ? "none" : "listed") : null;
      if (msg.model) models.add([msg.provider,msg.model].filter(Boolean).join("/"));
      if (["error","aborted"].includes(msg.stopReason)) failedTurn = true;
      for (const key of Object.keys(totals)) {
        const value = key === "costUSD" ? msg.usage?.cost?.total : msg.usage?.[key];
        if (!Number.isFinite(value) || totals[key] === null) totals[key] = null;
        else totals[key] += value;
      }
      if (Number.isFinite(msg.usage?.totalTokens) && msg.usage.totalTokens > 0) { measuredTurns++; tokens += msg.usage.totalTokens; }
      for (const item of Array.isArray(msg.content) ? msg.content : []) {
        if (item.type !== "toolCall") continue;
        calls[item.name] = (calls[item.name] ?? 0)+1;
        if (["grep","rg","find"].includes(item.name) || (item.name === "bash" && /\b(?:rg|grep|findstr|Select-String)\b/i.test(item.arguments?.command ?? ""))) searchCalls++;
      }
    }
  }
  return {additions, totals, models, failedTurn, searchCalls, turns, measuredTurns, tokens, calls};
}
