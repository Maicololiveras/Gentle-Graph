import type { GuideSource, GuideRecommendation, ImpactResult, InspectResult, PatternEntry, QueryRelationships, QueryTrace, SymbolRef } from "./types.ts";

type DisplayRow = {text:string; counted:boolean};
const row = (text:string, counted=true):DisplayRow => ({text,counted});
const coverageText=(shown:number,total:number,reasons:readonly string[])=>reasons.length
  ? `${shown} detected · total unknown · analysis-partial: ${reasons.join(", ")}`
  : `${shown}/${total} · output-budget`;

export function formatQueryTrace(trace:QueryTrace):string {
  const checkout=trace.checkout;
  const identity=checkout?.kind==="branch" ? `${checkout.branch}@${checkout.head.slice(0,7)}`
    : checkout?.kind==="detached" ? `detached@${checkout.head.slice(0,7)}`
    : checkout?.kind ?? "unknown";
  const dirty=checkout && "dirty" in checkout
    ? ` [${checkout.dirty==="unknown" ? "dirty: unknown" : checkout.dirty}]` : "";
  return [`Checkout: ${identity}${dirty}`,trace.index ? `index: ${trace.index}` : "",trace.cacheHit ? "cache-hit" : ""].filter(Boolean).join(" · ");
}

/** Count only records actually admitted; diagnostic/header rows do not count. */
function publish(prefix:string[], rows:DisplayRow[], budget:number, trace:QueryTrace, shown=0, omitted=0, suffix="", clipped=false):string {
  const bytes=(text:string)=>Buffer.byteLength(text);
  const allowance=budget-(suffix?bytes(suffix)+1:0);
  const visible:string[]=[];
  let size=0;
  for(const line of prefix.filter(Boolean)){
    const cost=bytes(line)+Number(visible.length>0);
    if(size+cost>allowance){clipped=true;continue;}
    visible.push(line);size+=cost;
  }
  const material=rows.filter(r=>r.text);
  const total=shown+omitted+material.reduce((n,r)=>n+Number(r.counted),0);
  const all=[...visible,...material.map(r=>r.text),suffix].filter(Boolean).join("\n");
  const reasons=[...new Set(trace.partialReasons ?? [])];
  if(!reasons.length && !omitted && !clipped && bytes(all)<=budget)return all;
  const coverage=(count:number)=>coverageText(count,total,reasons);
  const reserve=bytes(coverage(total))+1;
  for(const r of material){
    const cost=bytes(r.text)+Number(visible.length>0);
    if(size+cost+reserve>allowance)break;
    visible.push(r.text);size+=cost;shown+=Number(r.counted);
  }
  const footer=coverage(shown);
  if(size+bytes(footer)+Number(visible.length>0)<=allowance)visible.push(footer);
  return [...visible,suffix].filter(Boolean).join("\n");
}

function compact(lines: string[], limit: number): string {
  const text = lines.filter(Boolean).join("\n");
  if(Buffer.byteLength(text)<=limit)return text;
  const marker="…";
  let remaining=limit-Buffer.byteLength("\n"+marker);
  const complete:string[]=[];
  for(const line of text.split("\n")){
    const bytes=Buffer.byteLength(line)+(complete.length?1:0);
    if(bytes>remaining)break;
    complete.push(line);
    remaining-=bytes;
  }
  return [...complete,marker].join("\n");
}

function field(label: string, values: string[]): string {
  if(!values.length)return "";
  // Give long lists safe line boundaries so a large dependency set cannot
  // displace its entire field when the final UTF-8 cap is applied.
  const lines:string[]=[];
  let line=label+": "+values[0];
  for(const value of values.slice(1)){
    if(line.length+value.length>160){
      lines.push(line);
      line="  "+value;
    }else line+=", "+value;
  }
  lines.push(line);
  return lines.join("\n");
}

function refs(values: SymbolRef[]): string[] {
  return values.map(r => r.file ? `${r.file}:${r.line}#${r.name}` : r.name);
}

function withTail(header:string,tail:string[],budget:number){
  if(!header)return compact(tail,budget);
  const remaining=budget-Buffer.byteLength(header)-1;
  const rest=remaining>=3?compact(tail,remaining):"";
  return rest?`${header}\n${rest}`:header;
}

export function guideRead({file,start,end}:GuideSource){
  return `read(${JSON.stringify({path:file,offset:start,limit:end-start+1})})`;
}

export function formatGuide(g: GuideRecommendation, trace?:QueryTrace): string {
  return guidePublication(g,trace).text;
}

export function planGuideHeader(g: GuideRecommendation) {
  const top=g.recommendedModules.slice(0,3);
  const suffix=top.map(m=>m.testRange?` L${m.testRange.start}-${m.testRange.end}`:"");
  const rows=top.map((m,i)=>[m.file,m.coordinate,m.caller && `<- ${m.caller}`,
    m.associatedTest && `test ${m.associatedTest}${suffix[i]}`].filter(Boolean).join(" "));
  // A test source is at most 256 KiB, so two six-digit bounds suffice.
  // Reserve this space before I/O so a late exact range cannot evict a row.
  const slack=top.map((m,i)=>m.range && m.associatedTest ? Math.max(0," L999999-999999".length-suffix[i].length) : 0);
  const first=top.findIndex(m=>m.range);
  const owner=top[first];
  const read=owner?.range ? guideRead({file:owner.file,...owner.range}) : "";
  const fullBudget=g.subgraph?.length ? 3000 : 1199;
  const ownerBytes=()=>read?Buffer.byteLength(`${rows[first]}\n${read}`)+slack[first]:0;
  const bareOwner=ownerBytes()>fullBudget;
  if(bareOwner){
    rows[first]=`${owner.file} ${owner.coordinate}`;
    slack[first]=0;
  }
  const headerBudget=Math.min(fullBudget,Math.max(g.subgraph?.length?780:1199,ownerBytes()+4));
  const kept=rows.map((_,i)=>i);
  const header=()=>[...kept.map(i=>rows[i]),read].filter(Boolean).join("\n");
  while(Buffer.byteLength(header())+kept.reduce((n,i)=>n+slack[i],0)>headerBudget){
    const lastOptional=kept.findLastIndex(i=>i!==first);
    if(lastOptional<0)break;
    kept.splice(lastOptional,1);
  }
  const head=header();
  const fits=Buffer.byteLength(head)<=headerBudget;
  const testRows=fits?kept.filter(i=>(!bareOwner || i!==first) && top[i].range && top[i].associatedTest):[];
  return {top,rows,kept,read,headerBudget,fullBudget,testRows,head:fits?head:""};
}

export interface GuidePublication {
  sources:GuideSource[];
  headerLines:number;
  detectedRows?:number;
}

export function guideTraceReserve(text:string, publication:GuidePublication, trace:QueryTrace):number {
  const count=publication.detectedRows ?? text.split("\n").length;
  const footer=coverageText(count,count,[...new Set(trace.partialReasons ?? [])]);
  return Buffer.byteLength(`${formatQueryTrace(trace)}\n${footer}\n`);
}

/** Add traceability after the legacy evidence packer decided which coordinates fit. */
export function formatPackedGuide(original:string, packed:string, publication:GuidePublication|undefined, trace:QueryTrace, budget:number):string {
  const originalRows=original.split("\n");
  const packedRows=packed.split("\n");
  const expectedHead=publication?.headerLines ?? 0;
  const readIndex=publication?.sources[0] ? packedRows.indexOf(guideRead(publication.sources[0])) : -1;
  const haveHead=readIndex>=0?readIndex+1:Math.min(expectedHead,packedRows.length);
  const evidence=packedRows.find(line=>line.startsWith("GG-EVIDENCE/1 ")) ?? "";
  const content=(line:string)=>Boolean(line && line!=="…" && !line.startsWith("GG-EVIDENCE/1 ") && !line.startsWith("read("));
  const header=packedRows.slice(0,haveHead);
  const shown=header.filter(content).length;
  const tail=packedRows.slice(haveHead).filter(content);
  const omitted=Math.max(0, (publication?.detectedRows ?? originalRows.filter(content).length)-shown-tail.length);
  return publish([...header,formatQueryTrace(trace)],tail.map(line=>row(line)),budget,trace,shown,omitted,evidence,
    originalRows.includes("…") || packedRows.includes("…"));
}

export function guidePublication(g: GuideRecommendation, trace?:QueryTrace) {
  const {top,rows,kept,read,headerBudget,fullBudget,head}=planGuideHeader(g);
  const tail=[...new Set([
    ...g.matchingPatterns.map(p => `Reuse ${p.entry} — ${p.guidance}`),
    g.example ? "EXAMPLE: "+g.example : "",
    g.coChanged ? "CO-CHANGED: "+g.coChanged : "",
    field("Docs", g.docSections ?? g.relevantDocs),
    g.architecture ? "ARCH: " + g.architecture : "",
    field("BOUNDARIES", g.boundaries ?? []),
    g.slice ?? "",
    ...g.recommendedModules.flatMap(m => [...m.reuseNotes, ...m.boundaries]),
    field("Stale", g.stalePatternsWarning),
    ...(!g.matchingPatterns.length && !g.recommendedModules.length ? g.suggestedPath : [])
  ])];
  const guide = withTail(head,tail,headerBudget);
  const lines=guide.split("\n");
  const sources:GuideSource[]=kept.flatMap((i,j)=>{
    const m=top[i];
    return m.range && lines[j]===rows[i] ? [{file:m.file,...m.range,associatedTest:m.associatedTest,testRange:m.testRange}] : [];
  });
  const headerLines=Math.min(lines.length,kept.length+Number(Boolean(read)));
  const detail=(text:string,blocks:string[]=[])=>{
    const tailCount=[...tail,...blocks].flatMap(s=>s.split("\n")).filter(line=>line && line!=="…").length;
    const publication={sources,headerLines,detectedRows:top.length+tailCount};
    return {...publication,text:trace?formatPackedGuide(text,text,publication,trace,fullBudget):text};
  };
  if (!g.subgraph?.length) return detail(guide);
  const blocks = g.subgraph.map(m => compact([
    m.symbol.id + ":" + m.symbol.line,
    ...[["Calls", m.callees], ["Called by", m.callers], ["Implemented by", m.implementations ?? []]].map(([label, items]: [string, SymbolRef[]]) =>
      compact([field(label, refs(items).slice(0, 3))],115)),
    m.snippet.split("\n").slice(0,10).join("\n")
  ], 730));
  return detail(withTail(guide,blocks,fullBudget),blocks);
}

function relationshipRows(relationships?:QueryRelationships):DisplayRow[] {
  if(!relationships)return [];
  const paths=relationships.paths.map(steps=>row(`${steps.length===1?"Direct":"Indirect"}: ${steps.map(link=>
    `${link.file}${link.evidence==="resolved"?`:${link.line}`:""}#${link.caller} → ${link.callee} [${link.evidence}]`).join(" ↣ ")}`));
  return [...paths,...relationships.context.map(link=>row(`Context (${link.kind}): ${link.file}${link.line===undefined?"":`:${link.line}`}${link.name?` ${link.name}`:""}`))];
}

function omissionLine(trace:QueryTrace):string {
  const categories={"source-size-limit":"over 256 KiB",encoding:"non-UTF-8 or binary",minified:"minified or bundled",generated:"generated or excluded directory","unsupported-extension":"no adapter",unreadable:"unreadable"};
  const entries=Object.entries(categories).flatMap(([reason,label])=>{
    const count=trace.omissions?.[reason as keyof typeof categories];
    return count?[count+" "+label]:[];
  });
  return entries.length?"Observed files not indexed: "+entries.join(", "):"";
}

export function formatDetailedInspect(matches:InspectResult[], trace:QueryTrace=matches[0]?.trace ?? {}):string {
  const first=matches[0];
  const prefix=[formatQueryTrace(trace)];
  if(!first){
    const message=trace.partialReasons?.length || omissionLine(trace)
      ? "Search incomplete. No matches in the inspected subset."
      : "No matching symbols.";
    return publish([...prefix,message],[],3000,trace,0,0,omissionLine(trace));
  }
  if(first.alternatives)return publish([...prefix,"Ambiguous symbol. Inspect one file#symbol:"],first.alternatives.map(x=>row(x)),3000,trace);
  const rows=matches.flatMap(m=>m.literalReference
    ? [row(`Literal ${m.literalReference.name} ${m.symbol.file}:${m.literalReference.line} in ${m.symbol.name} L${m.symbol.line}-${m.symbol.endLine}`)]
    : [row(`${m.symbol.file}:${m.symbol.line}  ${m.symbol.signature}`), ...relationshipRows(m.relationships),
        ...(m.implementations ?? []).map(x=>row(`Implemented by: ${refs([x])[0]}`)),
        ...m.callees.map(x=>row(`Callee (target): ${refs([x])[0]}`)),
        ...(m.evidence ?? []).filter(s=>s.role!=="Binding").map(s=>row(`Evidence (${s.role}): ${s.file}:${s.line} → ${[...(s.via ?? []),s.text ?? s.qualified ?? s.target].join(" → ")}`)),
        ...m.snippet.split("\n").filter((line,i)=>i!==0 || line.replace(/^\d+:\s*/, "").trim()!==m.symbol.signature).map(x=>row(x,false))]);
  return publish(prefix,rows,3000,trace,0,0,matches.some(m=>m.callers.length)?"":omissionLine(trace));
}

export function formatDetailedImpact(i:ImpactResult, trace:QueryTrace=i.trace ?? {}):string {
  const prefix=[formatQueryTrace(trace)];
  if(i.alternatives)return publish([...prefix,"Ambiguous symbol. Use one file#symbol:"],i.alternatives.map(x=>row(x)),2000,trace);
  return publish([...prefix,i.target],[...relationshipRows(i.relationships),
    ...(i.dependencyTests ?? i.relatedTests).map(x=>row(`Test dependency (static): ${x}`)),
    ...(i.namedTests ?? []).map(x=>row(`Test candidate (name only): ${x}`)),
    ...i.affectedFiles.map(x=>row(`File: ${x}`)),
    ...(i.coChanged?[row(`CO-CHANGED: ${i.coChanged}`)]:[]),
    ...i.affectedPatterns.map(x=>row(`Pattern: ${x.entry}`))],2000,trace,0,0,
    i.directCallers.length || i.transitiveCallers.length || i.relatedTests.length || i.affectedFiles.length ? "" : omissionLine(trace));
}

export function formatInspect(matches: InspectResult[]): string {
  if (!matches.length) return "No matching symbols.";
  if (matches[0].literalReference) return compact(matches.map(({symbol,literalReference: ref}) =>
    `Literal ${ref.name} ${symbol.file}:${ref.line} in ${symbol.name} L${symbol.line}-${symbol.endLine}`
  ),3000);
  if (matches[0].alternatives) return compact(["Ambiguous symbol. Inspect one file#symbol:", ...matches[0].alternatives], 3000);
  return compact(matches.flatMap(m => [
    `${m.symbol.file}:${m.symbol.line}  ${m.symbol.signature}`,
    field("Implemented by", refs(m.implementations ?? [])),
    ...(m.evidence ?? []).map(s => s.role + " " + s.file + ":" + s.line + " → " + [...(s.via ?? []), s.text ?? s.qualified ?? s.target].join(" → ")),
    field("Calls", refs(m.callees)), field("Called by", refs(m.callers)),
    // The signature and location are already in the header.
    m.snippet.split("\n").filter((line,i)=>i!==0 || line.replace(/^\d+:\s*/, "").trim()!==m.symbol.signature).join("\n")
  ]), 3000);
}

export function formatImpact(i: ImpactResult): string {
  if (i.alternatives) return compact(["Ambiguous symbol. Use one file#symbol:", ...i.alternatives], 2000);
  return compact([i.partial ? "Partial impact (time budget reached)" : "", i.target, field("Direct", refs(i.directCallers)),
    field("Test dependencies (static)", i.dependencyTests ?? i.relatedTests),
    field("Test candidates (name only)", i.namedTests ?? []), field("Files", i.affectedFiles),
    i.coChanged ? "CO-CHANGED: "+i.coChanged : "",
    field("Indirect", refs(i.transitiveCallers)),
    field("Patterns", i.affectedPatterns.map(p => p.entry))], 2000);
}

export function formatPattern(p: PatternEntry): string {
  return compact([`Saved ${p.domain}: ${p.entry}`, p.guidance, field("Files", p.files)], 1000);
}
