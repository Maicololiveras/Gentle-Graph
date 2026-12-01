import fs from "node:fs";
import path from "node:path";

export function replayGuides(events, start, verifiedEdits = new Set()) {
  const reports = [];
  const ordered = events.filter(e => Number.isFinite(e.time)).sort((a,b)=>a.time-b.time);
  for (const guide of ordered.filter(e=>e.tool==="graph_guide" && e.phase==="end" && !e.error)) {
    const next = ordered.filter(e=>e.session===guide.session && e.time>guide.time && e.phase==="start");
    const read = next.find(e=>e.tool==="read");
    const edit = next.find(e=>e.tool==="edit" && verifiedEdits.has(e.session+"/"+e.id));
    const suggestions = guide.ranges ?? null;
    const bounded = read && Number.isInteger(read.offset) && Number.isInteger(read.limit);
    const earlier = ordered.filter(e=>e.session===guide.session && e.time<=guide.time && e.searchKey);
    const searches = next.filter(e=>e.searchKey && (!edit || e.time<edit.time));
    const seen = new Set(earlier.map(e=>e.searchKey));
    let repeated = 0;
    for (const e of searches) { if(seen.has(e.searchKey))repeated++; seen.add(e.searchKey); }
    reports.push({session:guide.session,id:guide.id,suggestions,nextRead:read?.file??null,
      offset:read?.offset??null,limit:read?.limit??null,
      usedRange:read && suggestions ? Boolean(bounded && suggestions.some(s=>s.file===read.file &&
        read.offset<=s.end && read.offset+read.limit-1>=s.start)) : null,
      exactRange:read && suggestions ? Boolean(bounded && suggestions.some(s=>s.file===read.file &&
        read.offset===s.start && read.limit===s.end-s.start+1)) : null,
      requestedLines:Number.isInteger(read?.limit)?read.limit:null,
      repeatedSearches:repeated,firstVerifiedEditMs:edit && Number.isFinite(start)?edit.time-start:null});
  }
  return reports;
}

export function ranges(text) {
  return String(text??"").split("\n").slice(0,3).flatMap(line=>{
    const m=/^(.+?\.[\w]+)\s+.*?\bL(\d+)-(\d+)\b/.exec(line);
    return m?[{file:m[1],start:Number(m[2]),end:Number(m[3])}]:[];
  });
}

// Historical Pi transcripts identify the start batch and the result separately.
// Parallel siblings are launched together; only later turns can use a guide result.
export function transcriptEvents(dir) {
  if(!fs.existsSync(dir))return [];
  const events=[];
  for(const ent of fs.readdirSync(dir,{withFileTypes:true})){
    const file=path.join(dir,ent.name);
    if(ent.isDirectory()){events.push(...transcriptEvents(file));continue;}
    if(!ent.name.endsWith(".jsonl"))continue;
    let session=file;
    const calls=new Map();
    for(const line of fs.readFileSync(file,"utf8").split(/\r?\n/).filter(Boolean)){
      let row;try{row=JSON.parse(line);}catch{continue;}
      if(row.type==="session")session=row.id??session;
      const m=row.message;if(!m)continue;
      const time=Date.parse(row.timestamp) || m.timestamp;
      if(m.role==="assistant")for(const call of Array.isArray(m.content)?m.content:[]){
        if(call.type!=="toolCall")continue;
        calls.set(call.id,time);
        const a=call.arguments??{};
        events.push({session,time,id:call.id,tool:call.name,phase:"start",file:a.path,offset:a.offset,limit:a.limit,
          searchKey:searchKey(call.name,a)});
      }
      if(m.role==="toolResult")for(const nested of m.nestedCalls?.calls??[]){
        if(nested.name==="graph_guide" && nested.status==="ok")
          events.push({session,time,id:nested.id,parent:m.toolCallId,tool:nested.name,phase:"end"});
        const launch=calls.get(m.toolCallId);
        if(!Number.isFinite(launch))continue;
        const a=nested.arguments??{};
        events.push({session,time:launch,id:nested.id,parent:m.toolCallId,tool:nested.name,phase:"start",
          file:a.path,offset:a.offset,limit:a.limit,searchKey:nested.arguments && searchKey(nested.name,a)});
      }
      if(m.role==="toolResult" && m.toolName==="graph_guide")events.push({session,time,id:m.toolCallId,
        tool:m.toolName,phase:"end",error:m.isError,ranges:ranges(m.content?.find(c=>c.type==="text")?.text)});
    }
  }
  return events;
}
export function searchKey(tool,args) {
  if(["grep","rg","find"].includes(tool))return tool+" "+JSON.stringify(args);
  if(["bash","powershell"].includes(tool) && /\b(rg|grep|findstr|Select-String)\b/i.test(args.command??""))return tool+" "+args.command.trim();
}
