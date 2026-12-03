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
    const sf=ts.createSourceFile(file,fs.readFileSync(target,"utf8"),ts.ScriptTarget.Latest,true);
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

function testBindings(ts:typeof TS,sf:TS.SourceFile,root:string,symbols:string[],importsOwner:(specifier:string)=>boolean){
  const file=sf.fileName;
  const wantedImports=new Set(symbols.map(name=>name.split(".")[0]));
  const imports=new Map<TS.Declaration,string>();
  for(const node of sf.statements){
    if(!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier))continue;
    const clause=node.importClause, bindings=clause?.namedBindings;
    if(!bindings || clause?.isTypeOnly || !ts.isNamedImports(bindings))continue;
    const matching=bindings.elements.filter(spec=>!spec.isTypeOnly && wantedImports.has((spec.propertyName??spec.name).text));
    if(matching.length && importsOwner(node.moduleSpecifier.text))
      for(const spec of matching)imports.set(spec,(spec.propertyName??spec.name).text);
  }
  if(!imports.size)return;

  // Bind only the already bounded test file. Module identity comes from the
  // indexed workspace paths, not a compiler walk of imports or configuration.
  const checker=ts.createProgram([file],{allowJs:true,noLib:true,noResolve:true,types:[]},{
    getSourceFile:name=>name===file?sf:undefined,
    fileExists:name=>name===file, readFile:()=>undefined, writeFile:()=>{},
    getDefaultLibFileName:()=>"", getCurrentDirectory:()=>root, getDirectories:()=>[],
    getCanonicalFileName:name=>name, useCaseSensitiveFileNames:()=>true, getNewLine:()=>"\n",
  }).getTypeChecker();
  return (expr:TS.Expression)=>{
    if(!ts.isIdentifier(expr))return;
    const declarations=checker.getSymbolAtLocation(expr)?.declarations;
    if(declarations?.length===1)return imports.get(declarations[0]);
  };
}

export function guideTestRange(root:string,file:string,symbols:string[],
  {literals,constant}:{literals:string[];constant:boolean},importsOwner:(specifier:string)=>boolean):GuideRange|undefined{
  const syntax=guideSyntax(root,file);
  if(!syntax)return;
  const {ts,sf,range}=syntax;
  const binding=testBindings(ts,sf,root,symbols,importsOwner);
  if(!binding)return;
  const names=new Set(symbols);
  const needles=new Set(literals.length?literals:names);

  function invoked(node:TS.CallExpression|TS.NewExpression){
    const expr=node.expression;
    if(!ts.isPropertyAccessExpression(expr))return constant?undefined:binding(expr);
    const receiver=expr.expression;
    if(constant){
      const arg=node.arguments?.[0];
      if(ts.isCallExpression(node) && expr.name.text==="includes" && arg && ts.isStringLiteralLike(arg))return binding(receiver);
      return;
    }
    if(ts.isNewExpression(receiver)){
      const owner=binding(receiver.expression);
      if(owner)return `${owner}.${expr.name.text}`;
    }
  }
  type Block={node:TS.CallExpression; title:string; hits:Set<string>; suite:boolean};
  const stack:Block[]=[], candidates:Block[]=[];
  function visit(node:TS.Node){
    if(ts.isFunctionLike(node) || ts.isClassLike(node))return;
    if(ts.isCallExpression(node)){
      const expr=node.expression;
      const callee=ts.isPropertyAccessExpression(expr)?expr.expression:expr;
      const runner=ts.isIdentifier(callee)?callee.text:"";
      const title=node.arguments[0];
      const callback=node.arguments.find(a=>ts.isArrowFunction(a)||ts.isFunctionExpression(a));
      if(/^(?:describe|suite|test|it)$/.test(runner) && title && ts.isStringLiteralLike(title) && callback){
        const block={node,title:title.text,hits:new Set<string>(),suite:/^(?:describe|suite)$/.test(runner)};
        stack.push(block);
        visit(callback.body);
        stack.pop();
        if(block.hits.size===needles.size)candidates.push(block);
        return;
      }
    }
    if((ts.isCallExpression(node) || ts.isNewExpression(node)) && stack.some(block=>!block.suite)){
      const name=invoked(node);
      if(name && names.has(name)){
        const args=(constant?node.arguments?.slice(0,1):node.arguments)??[];
        const hits=literals.length?args.flatMap(arg=>ts.isStringLiteralLike(arg) && needles.has(arg.text)?[arg.text]:[]):[name];
        for(const block of stack)for(const hit of hits)block.hits.add(hit);
      }
    }
    ts.forEachChild(node,visit);
  }
  visit(sf);
  // A uniquely named contract suite is stronger than repeated uses of
  // that contract across its individual cases.
  const titled=constant || !literals.length?candidates.filter(block=>block.suite && names.size===1 && names.has(block.title)):[];
  if(titled.length===1)return range(titled[0].node,titled[0].title);
  const cases=candidates.filter(block=>!block.suite);
  const best=cases.length?cases:candidates.filter(block=>!candidates.some(other=>other.node.pos>block.node.pos && other.node.end<block.node.end));
  if(best.length===1)return range(best[0].node,best[0].title || "test");
}
