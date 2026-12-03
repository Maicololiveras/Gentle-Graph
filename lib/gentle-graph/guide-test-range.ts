import fs from "node:fs";
import path from "node:path";
import {workspaceCompiler} from "./languages/typescript.ts";
import {tokenizeIntent} from "./arch-guide.ts";
import {literalSites} from "./protocol-literal.ts";
import {protocolLiterals} from "./protocol-name.ts";
import type {GuideRange} from "./types.ts";
import type * as TS from "typescript";

function guideSyntax(root:string,file:string){
  if(!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file))return;
  try {
    const base=fs.realpathSync(root), target=fs.realpathSync(path.join(base,file));
    if(!target.startsWith(base+path.sep))return;
    const stat=fs.statSync(target);
    if(!stat.isFile() || stat.size>256*1024)return;
    const ts=workspaceCompiler(root) as typeof TS|undefined;
    if(!ts)return;
    const sf=ts.createSourceFile(file,fs.readFileSync(target,"utf8"),ts.ScriptTarget.Latest,false);
    if((sf as TS.SourceFile & {parseDiagnostics?: readonly TS.Diagnostic[]}).parseDiagnostics?.length)return;
    return {ts,sf,range:(node:TS.Node,symbol:string):GuideRange=>({symbol,
      start:sf.getLineAndCharacterOfPosition(node.getStart(sf)).line+1,
      end:sf.getLineAndCharacterOfPosition(node.end-1).line+1})};
  } catch { /* An unsupported or concurrently edited file remains a candidate. */ }
}

// Literal registries are not indexed as callable consts. Resolve an explicitly
// named export only for a displayed module, without changing the shared parser.
export function namedGuideConstant(root:string,file:string,names:Set<string>){
  if(![...names].some(name=>/^[A-Z][A-Z0-9_]+$/.test(name)))return;
  const syntax=guideSyntax(root,file);
  if(!syntax)return;
  const {ts,sf,range}=syntax;
  for(const node of sf.statements){
    if(!ts.isVariableStatement(node) || !node.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword))continue;
    const declaration=node.declarationList.declarations.find(d=>ts.isIdentifier(d.name) && names.has(d.name.text));
    if(declaration && ts.isIdentifier(declaration.name))return range(node,declaration.name.text);
  }
}

// A prose handler query can recover a literal only when the displayed
// dispatcher's operation vocabulary uniquely matches all meaningful words of
// that literal. It does not guess a stronger match among competing methods.
export function inferredDispatchSite(root:string,file:string,words:string[]){
  const syntax=guideSyntax(root,file);
  if(!syntax)return;
  const terms=new Set<string>();
  const {sf,ts}=syntax;
  function visit(node:TS.Node){
    if(ts.isStringLiteralLike(node) && protocolLiterals(node.text)[0]===node.text){
      const tokens=tokenizeIntent(node.text);
      if(tokens.length>=2 && tokens.every(token=>words.includes(token)))terms.add(node.text);
    }
    ts.forEachChild(node,visit);
  }
  visit(sf);
  const sites=[...terms].flatMap(term=>literalSites(root,[file],term)).filter(site=>site.weight===4);
  if(sites.length===1)return sites[0];
}

export function guideTestRange(root:string,file:string,symbols:string[],literals:string[]):GuideRange|undefined{
  if(!symbols.length && !literals.length)return;
  const syntax=guideSyntax(root,file);
  if(!syntax)return;
  const {ts,sf,range}=syntax;
  const names=new Set(symbols.map(name=>name.split(/::|\./).at(-1) ?? name));
  const needles=new Set(literals.length?literals:names);
  type Block={node:TS.CallExpression; title:string; hits:Set<string>; suite:boolean};
  const stack:Block[]=[], candidates:Block[]=[];
  function visit(node:TS.Node){
    if(ts.isCallExpression(node)){
      const expr=node.expression;
      const callee=ts.isPropertyAccessExpression(expr)?expr.expression:expr;
      const runner=ts.isIdentifier(callee)?callee.text:"";
      const title=node.arguments[0];
      const callback=node.arguments.find(a=>ts.isArrowFunction(a)||ts.isFunctionExpression(a));
      if(/^(?:describe|suite|test|it)$/.test(runner) && title && ts.isStringLiteralLike(title) && callback){
        const block={node,title:title.text,hits:new Set<string>(),suite:/^(?:describe|suite)$/.test(runner)};
        stack.push(block);
        visit(title);
        visit(callback.body);
        stack.pop();
        if(block.hits.size===needles.size)candidates.push(block);
        return;
      }
    }
    if(ts.isIdentifier(node) && needles.has(node.text))for(const block of stack)block.hits.add(node.text);
    if(ts.isStringLiteralLike(node)){
      const tokens=node.text.split(/[^\p{ID_Continue}$]+/u);
      for(const token of tokens)if(needles.has(token))for(const block of stack)block.hits.add(token);
    }
    ts.forEachChild(node,visit);
  }
  visit(sf);
  // A uniquely named contract suite is stronger than repeated uses of
  // that contract across its individual cases.
  const titled=literals.length?[]:candidates.filter(block=>needles.size===1 && needles.has(block.title));
  if(titled.length===1)return range(titled[0].node,titled[0].title);
  const cases=candidates.filter(block=>!block.suite);
  const best=cases.length?cases:candidates.filter(block=>!candidates.some(other=>other.node.pos>block.node.pos && other.node.end<block.node.end));
  if(best.length===1)return range(best[0].node,best[0].title || "test");
}
