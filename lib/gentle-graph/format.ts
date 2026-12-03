import type { GuideSource, GuideRecommendation, ImpactResult, InspectResult, PatternEntry, SymbolRef } from "./types.ts";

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

export function formatGuide(g: GuideRecommendation): string {
  return guidePublication(g).text;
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

export function guidePublication(g: GuideRecommendation) {
  const {top,rows,kept,read,headerBudget,fullBudget,head}=planGuideHeader(g);
  const guide = withTail(head,[
    g.example ? "EXAMPLE: "+g.example : "",
    g.coChanged ? "CO-CHANGED: "+g.coChanged : "",
    ...g.matchingPatterns.map(p => `Reuse ${p.entry} — ${p.guidance}`),
    field("Docs", g.docSections ?? g.relevantDocs),
    g.architecture ? "ARCH: " + g.architecture : "",
    field("BOUNDARIES", g.boundaries ?? []),
    g.slice ?? "",
    ...g.recommendedModules.flatMap(m => [...m.reuseNotes, ...m.boundaries]),
    field("Stale", g.stalePatternsWarning),
    ...(!g.matchingPatterns.length && !g.recommendedModules.length ? g.suggestedPath : [])
  ], headerBudget);
  const lines=guide.split("\n");
  const sources:GuideSource[]=kept.flatMap((i,j)=>{
    const m=top[i];
    return m.range && lines[j]===rows[i] ? [{file:m.file,...m.range,associatedTest:m.associatedTest,testRange:m.testRange}] : [];
  });
  const headerLines=Math.min(lines.length,kept.length+Number(Boolean(read)));
  if (!g.subgraph?.length) return {text:guide,sources,headerLines};
  const blocks = g.subgraph.map(m => compact([
    m.symbol.id + ":" + m.symbol.line,
    ...[["Calls", m.callees], ["Called by", m.callers], ["Implemented by", m.implementations ?? []]].map(([label, items]: [string, SymbolRef[]]) =>
      compact([field(label, refs(items).slice(0, 3))],115)),
    m.snippet.split("\n").slice(0,10).join("\n")
  ], 730));
  return {text:withTail(guide,blocks,fullBudget),sources,headerLines};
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
