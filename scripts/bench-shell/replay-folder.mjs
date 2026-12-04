// Recompute navigation evidence without running Pi or modifying the original run.
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {confirmedEdits,replayGuides,transcriptEvents} from "./guide-replay.mjs";

export function replayFolder(folder,verifiedEdits){
  const file=name=>path.join(folder,name);
  const timing=file("agent-timing.json");
  const start=fs.existsSync(timing)?JSON.parse(fs.readFileSync(timing,"utf8")).start:null;
  const navigation=file("navigation.jsonl");
  const events=fs.existsSync(navigation)
    ? fs.readFileSync(navigation,"utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse)
    : transcriptEvents(file("sessions"));
  return replayGuides(events,start,verifiedEdits??confirmedEdits(events));
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [folder,oracle]=process.argv.slice(2);
  if(!folder)throw Error("Pass an archived arm directory and optionally a JSON array of verified session/edit IDs.");
  const verifiedEdits=oracle?new Set(JSON.parse(fs.readFileSync(oracle,"utf8"))):undefined;
  console.log(JSON.stringify(replayFolder(folder,verifiedEdits),null,2));
}
