import fs from "node:fs";
import path from "node:path";

const fields=["tokens","input","cacheRead","cacheWrite","output","costUSD","elapsedMs","firstEditMs","firstVerifiedEditMs","postEditMs","turns","patchBytes"];
const table=(headers,rows)=>[headers,headers.map(()=>"---"),...rows].map(row=>"| "+row.map(v=>v??"N/D").join(" | ")+" |").join("\n");

export function reportABC(manifest){
  const {out,rows}=manifest;
  const valid=manifest.orders.map((_,i)=>i+1).filter(round=>{
    const group=rows.filter(row=>row.round===round);
    return group.length===3 && group.every(row=>row.valid);
  });
  const totals={};
  for(const key of ["tokens","costUSD","elapsedMs","firstEditMs"]){
    const item={};
    for(const arm of ["A","B","C"]){
      const values=rows.filter(row=>valid.includes(row.round) && row.arm===arm).map(row=>row[key]);
      const sum=values.length && values.every(Number.isFinite)?values.reduce((a,b)=>a+b,0):null;
      item[arm]={sum,average:sum===null?null:sum/values.length};
    }
    for(const other of ["A","B"])item["Cvs"+other]=item[other].sum>0 && item.C.sum!==null?100*(item[other].sum-item.C.sum)/item[other].sum:null;
    totals[key]=item;
  }
  Object.assign(manifest,{validRounds:valid,consolidated:totals});
  const lines=["# Benchmark A/B/C","",out,"","Profile: "+(manifest.profile??"default"),"",manifest.error??("Rondas válidas: "+(valid.join(", ")||"ninguna"))];
  if(manifest.graphSHA)lines.push("","Gentle Graph: `"+manifest.graphSHA+"`");
  if(manifest.shellSHA)lines.push("","Gentle Shell: `"+manifest.shellSHA+"`");
  if(manifest.piCodegraph)lines.push("","pi-codegraph "+manifest.piCodegraph.version+" (`"+manifest.piCodegraph.sha+"`)");
  if(manifest.codegraph)lines.push("","CodeGraph CLI: "+manifest.codegraph);
  if(manifest.probeOnlyCredentials && manifest.preflight==="passed")
    lines.push("","Cleanup check: "+manifest.preflightCount+" RPC loadouts, 0 model sessions.");
  for(const [i,order] of manifest.orders.entries()){
    const group=rows.filter(row=>row.round===i+1);
    lines.push("","## Ronda "+(i+1)+" · "+order,"",table(["Brazo","Tests","TS",...fields],group.map(row=>[row.arm,row.tests,row.typecheck,...fields.map(k=>row[k])])),"");
    const tools=[...new Set(["read","bash","edit","codemode",...group.flatMap(row=>Object.keys(row.tools))])].sort();
    lines.push(table(["Herramienta",...group.map(r=>r.arm)],[
      ...tools.map(t=>[t,...group.map(r=>String(r.tools[t]??0)+" ("+(r.nested[t]??0)+" anidadas)")]),
      ["Búsquedas",...group.map(r=>r.searches)],["Uso del grafo",...group.map(r=>r.graphUsed?"sí":"no")]
    ]));
    if(manifest.profile==="controlled-reuse")lines.push("",table(
      ["Brazo","Additions","Archivos nuevos","Declaraciones","Uso único","Cuerpos iguales","Revisar none"],
      group.map(({arm,reuse:r})=>[arm,r?.claim,r?.newFiles.length,r?.declarations.length,r?.singleUse.length,r?.duplicates.length,r && (r.reviewNone?"sí":"—")])
    ));
    if(manifest.profile==='delegated')for(const row of group){
      lines.push('',`Verify (${row.arm})`,row.verifyIntervals?.length?table(['Tarea','Inicio','Fin','Duración (ms)','graph_guard_diff','read','Búsquedas'],row.verifyIntervals.map(v=>[v.id,v.startedAt,v.endedAt,v.durationMs,v.guardCalls,v.reads,v.searches])):'No medido');
    }
    for(const row of group)for(const guide of row.guideReplay??[]){
      lines.push("", "Guide "+guide.id+" ("+row.arm+")", table(["Suggested ranges","Next read","Offset","Limit","Used range","Exact range","Requested lines","Exact owner","Exact test","Broad read","Repeated searches","First verified edit (ms)"],[
        [guide.suggestions?.map(s=>s.file+" L"+s.start+"-"+s.end).join(", "),guide.nextRead,guide.offset,guide.limit,guide.usedRange,guide.exactRange,guide.requestedLines,guide.exactOwnerRead,guide.exactTestRead,guide.broadRead,guide.repeatedSearches,guide.firstVerifiedEditMs]
      ]));
    }
    const telem=group.find(r=>r.arm==="C")?.telemetry;
    if(telem){
      lines.push("","### Gentle Graph telemetry","",table(["Tool","Route","Boot ms","Work ms","Cache hit","Worktree","Matched call"],telem.calls.map(e=>[
        e.tool,e.viaCodemode===null?"unknown":e.viaCodemode?"codemode":"direct",e.bootMs,e.workMs,e.cacheHit,e.worktreeRoot,e.linked
      ])), "Unmatched captured calls: "+telem.missing+"; malformed rows: "+telem.malformed);
    }
  }
  lines.push("","## Consolidado","","firstEditMs: primer intento. firstVerifiedEditMs: inicio del primer edit con resultado exitoso de la herramienta, no prueba de corrección funcional. postEditMs: primer intento → cierre del agente, no tiempo exclusivo de verificación. Tiempos en milisegundos. Un importe o una primera edición sin medición se conserva como N/D.","",
    table(["Métrica","Σ A","Media A","Σ B","Media B","Σ C","Media C","Ahorro C/A %","Ahorro C/B %"],
      Object.entries(totals).map(([key,v])=>[key,...["A","B","C"].flatMap(arm=>[v[arm].sum,v[arm].average]),v.CvsA,v.CvsB])));
  lines.push("","## Evidencia","",...rows.map(row=>"- "+row.folder+" (sessions/, calls.jsonl, verification-tests.txt, verification-tsc.txt, changes.patch, results.json)"));
  fs.writeFileSync(path.join(out,"informe-abc.md"),lines.join("\n")+"\n");
  fs.writeFileSync(path.join(out,"summary.json"),JSON.stringify(manifest,null,2));
}
