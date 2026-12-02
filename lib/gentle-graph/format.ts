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

export function formatGuide(g: GuideRecommendation): string {
  return guidePublication(g).text;
}

export function guidePublication(g: GuideRecommendation) {
  const top=g.recommendedModules.slice(0,3);
  const rows=top.map(m=>[m.file,m.coordinate,m.caller && "<- "+m.caller,m.associatedTest && "test "+m.associatedTest].filter(Boolean).join(" "));
  const first=top.find(m=>m.range);
  const read=first?.range ? "read("+JSON.stringify({path:first.file,offset:first.range.start,limit:first.range.end-first.range.start+1})+")" : "";
  const guide = compact([
    ...rows, read,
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
  ], g.subgraph?.length ? 780 : 1199);
  const lines=guide.split("\n");
  const sources:GuideSource[]=top.flatMap((m,i)=>m.range && lines[i]===rows[i] ? [{file:m.file,...m.range,associatedTest:m.associatedTest}] : []);
  const headerLines=Math.min(lines.length,rows.length+Number(Boolean(read)));
  if (!g.subgraph?.length) return {text:guide,sources,headerLines};
  const blocks = g.subgraph.map(m => compact([
    m.symbol.id + ":" + m.symbol.line,
    ...[["Calls", m.callees], ["Called by", m.callers], ["Implemented by", m.implementations ?? []]].map(([label, items]: [string, SymbolRef[]]) =>
      compact([field(label, refs(items).slice(0, 3))],115)),
    m.snippet.split("\n").slice(0,10).join("\n")
  ], 730));
  return {text:compact([guide, ...blocks], 3000),sources,headerLines};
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
