import fs from "node:fs";
import path from "node:path";
import { languageForExtension, guideTest } from "./languages/registry.ts";
import { stripCommentsAndStrings } from "./languages/lexer-core.ts";
import type { CodeSymbol } from "./types.ts";

export type LiteralSite = { file: string; line: number; weight: number; literal:string; role:string };

// Only complete quoted values are evidence. Comments and substring matches in
// e.g. a proposed sibling method must not turn into a dispatcher or contract.
export function literalSites(root: string, files: Iterable<string>, literal: string, identifiers?: Set<string>) {
  const sites: LiteralSite[] = [];
  for (const file of files) {
    const location = path.join(root, file);
    let source: string;
    try {
      const stat = fs.lstatSync(location);
      if (!stat.isFile() || stat.size > 256 * 1024) continue;
      source = fs.readFileSync(location, "utf8");
    } catch { continue; }
    if (!source.includes(literal)) continue;
    let line = 1, lineStart = 0;
    const offsets: number[] = [];
    const style = languageForExtension(path.extname(file))?.id ?? "";
    const clean = stripCommentsAndStrings(source, style, (start, end) => {
      if (source.slice(start + 1, end - 1) === literal) offsets.push(start);
    });
    if (identifiers && clean.includes(literal)) identifiers.add(file);
    for (const start of offsets) {
      let newline = source.indexOf("\n", lineStart);
      while (newline >= 0 && newline < start) {
        line++; lineStart = newline + 1;
        newline = source.indexOf("\n", lineStart);
      }
      const before = clean.slice(lineStart, start).trimEnd();
      const after = clean.slice(start + literal.length + 2, newline < 0 ? clean.length : newline).trimStart();
      // An affirmative equality/case selects a handler. A negative guard only
      // establishes membership; an exported constant lists the protocol.
      const equal = /(?:\bcase|(?<!!)===?)$/.test(before) || /^===?\s*\w/.test(after);
      const guard = /!={1,2}$/.test(before) || /^!={1,2}/.test(after);
      const declaration = /\b(?:const|let|var|static)\s+\w+[^;()]*=\s*\[[^;()]*$/.test(before);
      const table = /(?:^|[,{])\s*$/.test(before) && /^:\s*(?:[\w$.]+\s*[,}]|(?:async\s*)?\([^)]*\)\s*=>)/.test(after);
      const branch = equal && /(?:\bif\s*\(|\bcase\s*$)/.test(before);
      const tail = clean.slice(start+literal.length+2,start+literal.length+242);
      const invokes = branch && /^[^;{}]*?(?:\)|:)\s*\{?\s*(?:return\s+)?(?:await\s+)?[\w$.]+\s*\(/.test(tail);
      const role = table ? "handler-table" : invokes ? "dispatch" : guard ? "guard" :
        declaration ? "contract" : equal ? "predicate" : "consumer";
      const weights = {"handler-table":4,dispatch:4,contract:3,guard:2,predicate:1,consumer:1};
      sites.push({file,line,literal,role,weight:guideTest(file)?0:weights[role]});
    }
  }
  return sites.sort((a,b) => b.weight-a.weight || a.file.localeCompare(b.file) || a.line-b.line);
}

export function containingSymbol(symbols: CodeSymbol[], line: number) {
  return symbols.filter(s => s.line <= line && line <= s.endLine)
    .sort((a,b) => (a.endLine-a.line)-(b.endLine-b.line))[0];
}
