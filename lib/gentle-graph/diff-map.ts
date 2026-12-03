import fs from "node:fs";
import path from "node:path";
import {gitStrictGrepFilesSync,gitTextSync} from "./git-scope.ts";
import {isIndexableFile,isTestFile,parseSourceFile,resolveImport} from "./languages/registry.ts";
import {stripCommentsAndStrings} from "./languages/lexer-core.ts";
import {workspaceCompiler} from "./languages/typescript.ts";
import type * as TS from "typescript";
import type {ParsedFile} from "./languages/types.ts";
import {getLookup,symbolNames} from "./store.ts";
import type {CodeSymbol,GraphIndex} from "./types.ts";

export const sourceLimit=256*1024;
export const mapFileLimit=12;
const candidateLimit=24, targetLimit=12, symbolLimit=2048, mapBudget=1200, patchBudgetMs=1500;
export type Source={body:string;node:ParsedFile};
type Range=[start:number,end:number];
type LocalFile=(root:string,file:string)=>fs.Stats|undefined;

export function safeGitPath(file:string){
  // POSIX permits literal backslashes, but on Windows they would change path traversal.
  return !path.isAbsolute(file) && !file.includes("\0") &&
    (process.platform!=="win32" || !/[:\\]/.test(file)) &&
    file.split("/").every(part=>part && part!=="." && part!=="..");
}

function patchRanges(root:string,file:string,lines:string[],reasons:Set<string>,deadline:number):Range[]{
  const timeout=Math.floor(deadline-performance.now());
  const expired=()=>{reasons.add("worktree patch deadline reached");return [];};
  if(timeout<1)return expired(); // A zero Git timeout would be unlimited.
  let patch:string|null|undefined;
  try {
    // NUL-delimited inventories supply the path. A literal, single-file pathspec
    // avoids interpreting Git's quoted patch headers or pathspec metacharacters.
    patch=gitTextSync(root,["diff","--relative","--no-renames","--no-ext-diff","--no-textconv",
      "--no-color","--word-diff=none","--submodule=short","--output-indicator-new=+","--output-indicator-old=-",
      "--unified=0","--inter-hunk-context=0","HEAD","--",`:(literal)${file}`],undefined,timeout,512*1024);
  }catch{/* Report failed, timed-out and oversized patches below. */}
  if(performance.now()>=deadline)return expired();
  if(patch==null){reasons.add("worktree patch unavailable");return [];}
  const rows=patch.split("\n");
  const invalid=()=>{reasons.add("worktree patch does not match source");return [];};
  if(rows.filter(row=>row.startsWith("diff --git ")).length>1)return invalid();
  const ranges:Range[]=[];
  let sawHunk=false, lastEnd=0;
  for(let i=0;i<rows.length;i++){
    if(!rows[i].startsWith("@@"))continue;
    const m=rows[i].match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/);
    if(!m)return invalid();
    sawHunk=true;
    const start=Number(m[2]),added=Number(m[3]??1),end=start+added-1;
    let old=Number(m[1]??1),line=start;
    if(!Number.isSafeInteger(end) || !Number.isSafeInteger(old) || start<lastEnd ||
       added && (start<=lastEnd || end>lines.length) || old+added>rows.length-i-1)return invalid();
    while(old || line<=end){
      const row=rows[++i];
      if(row==="\\ No newline at end of file")continue;
      if(row?.[0]==="-" && old){old--;continue;}
      if(row?.[0]==="+" && line<=end && row.slice(1).replace(/\r$/,"")===lines[line-1]){line++;continue;}
      return invalid();
    }
    if(added){ranges.push([start,end]);lastEnd=end;}
    else reasons.add("deletion-only hunk has no current range");
  }
  if(!sawHunk)reasons.add("patch has no text ranges");
  return ranges;
}

const display=(text:string)=>text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,c=>`\\u{${c.codePointAt(0)!.toString(16)}}`);
const label=(s:CodeSymbol)=>`${display(s.file)}#${display(s.name)} L${s.line}-${s.endLine}`;

// Bind one bounded source without loading imports or a project program.
function jsEvidence(root:string,file:string,body:string,paths:Set<string>){
  const ts=workspaceCompiler(root) as typeof TS|undefined;
  if(!ts)return;
  const sf=ts.createSourceFile(file,body,ts.ScriptTarget.Latest,true);
  const options:TS.CompilerOptions={allowJs:true,noLib:true,noResolve:true,types:[]};
  const program=ts.createProgram([file],options,{...ts.createCompilerHost(options),
    getSourceFile:name=>name===file?sf:undefined,fileExists:()=>false,readFile:()=>undefined});
  const checker=program.getTypeChecker();
  const line=(offset:number)=>sf.getLineAndCharacterOfPosition(offset).line+1;
  function declaration(name:TS.Identifier){
    const declarations=checker.getSymbolAtLocation(name)?.declarations;
    return declarations?.length===1?declarations[0]:undefined;
  }
  function binding(name:TS.Identifier,typeOnlyAllowed=false){
    const d=declaration(name);
    if(!d)return;
    if(ts!.isImportSpecifier(d)){
      const clause=d.parent.parent, spec=clause.parent.moduleSpecifier;
      if((!typeOnlyAllowed && (d.isTypeOnly || clause.isTypeOnly)) || !ts!.isStringLiteral(spec))return;
      return {file:resolveImport(file,spec.text,paths,root),name:(d.propertyName??d.name).text,line:undefined};
    }
    if(ts!.isFunctionDeclaration(d) || ts!.isVariableDeclaration(d) || ts!.isClassDeclaration(d) ||
        ts!.isInterfaceDeclaration(d) || ts!.isTypeAliasDeclaration(d))
      return {file,name:name.text,line:line(d.getStart(sf))};
  }
  function constValue(d:TS.Declaration|undefined){
    if(d && ts!.isVariableDeclaration(d) && (d.parent.flags&ts!.NodeFlags.Const))return d.initializer;
  }
  function classMember(owner:TS.Identifier,member:string,typeOnlyAllowed=false){
    const ref=binding(owner,typeOnlyAllowed);
    if(!ref)return;
    if(ref.line===undefined)return {...ref,name:`${ref.name}.${member}`,contains:undefined};
    const d=declaration(owner);
    if(d && ts!.isClassDeclaration(d))return {file,name:`${ref.name}.${member}`,line:undefined,
      contains:[ref.line,line(d.end-1)] as Range};
  }
  function methodBinding(call:TS.PropertyAccessExpression){
    const receiver=call.expression;
    if(receiver.kind===ts!.SyntaxKind.ThisKeyword){
      for(let n:TS.Node|undefined=call.parent;n;n=n.parent){
        if(ts!.isFunctionExpression(n) || ts!.isFunctionDeclaration(n))return;
        if(ts!.isClassDeclaration(n) && n.name)return classMember(n.name,call.name.text);
      }
      return;
    }
    const d=ts!.isIdentifier(receiver)?declaration(receiver):undefined;
    if(d && ts!.isNamespaceImport(d)){
      const clause=d.parent, spec=clause.parent.moduleSpecifier;
      if(clause.isTypeOnly || !ts!.isStringLiteral(spec))return;
      return {file:resolveImport(file,spec.text,paths,root),name:call.name.text,line:undefined};
    }
    const value=constValue(d)??receiver;
    if(ts!.isNewExpression(value) && ts!.isIdentifier(value.expression))return classMember(value.expression,call.name.text);
    if(d && (ts!.isParameter(d) || ts!.isVariableDeclaration(d)) && d.type &&
       ts!.isTypeReferenceNode(d.type) && ts!.isIdentifier(d.type.typeName))
      return classMember(d.type.typeName,call.name.text,true);
    if(d && ts!.isClassDeclaration(d) && ts!.isIdentifier(receiver))return classMember(receiver,call.name.text);
    if(d && ts!.isImportSpecifier(d) && ts!.isIdentifier(receiver))return classMember(receiver,call.name.text);
  }
  function callable(expr:TS.Expression|undefined){
    while(expr && ts!.isParenthesizedExpression(expr))expr=expr.expression;
    if(!expr)return;
    if(ts!.isArrowFunction(expr) || ts!.isFunctionExpression(expr))return expr;
    if(!ts!.isIdentifier(expr))return;
    const d=declaration(expr);
    if(d && ts!.isFunctionDeclaration(d))return d;
    const init=constValue(d);
    if(init && (ts!.isArrowFunction(init)||ts!.isFunctionExpression(init)))return init;
  }
  function unwrap(expr:TS.Expression){
    while(ts!.isParenthesizedExpression(expr))expr=expr.expression;
    return expr;
  }
  function writesSkip(prop:TS.ObjectLiteralElementLike):boolean|undefined{
    const name=prop.name;
    if(!name)return; // A spread may write any key.
    if(ts!.isComputedPropertyName(name)){
      const key=unwrap(name.expression);
      if(ts!.isStringLiteralLike(key))return key.text==="skip";
      if(ts!.isNumericLiteral(key))return false;
      return; // An unknown computed key may also overwrite skip.
    }
    return (ts!.isIdentifier(name) || ts!.isStringLiteral(name)) && name.text==="skip";
  }
  function skipsNodeRegistration(args:readonly TS.Expression[]){
    const options=args.find(ts!.isObjectLiteralExpression);
    const flag=options?.properties.findLast(prop=>writesSkip(prop)!==false);
    if(!flag || writesSkip(flag)!==true || !ts!.isPropertyAssignment(flag))return false;
    const value=flag.initializer;
    return value.kind===ts!.SyntaxKind.TrueKeyword || (ts!.isStringLiteralLike(value) && value.text.length>0);
  }
  function framework(call:TS.CallExpression){
    const callee=call.expression;
    const modifier=ts!.isPropertyAccessExpression(callee) && /^(only|skip|todo)$/.test(callee.name.text)?callee.name.text:undefined;
    if(modifier && modifier!=="only")return;
    const expr=modifier && ts!.isPropertyAccessExpression(callee)?callee.expression:callee;
    const member=ts!.isPropertyAccessExpression(expr)?expr.name.text:undefined;
    const base=ts!.isPropertyAccessExpression(expr)?expr.expression:expr;
    if(!ts!.isIdentifier(base))return;
    const d=declaration(base);
    let name=base.text, moduleName:string|undefined;
    for(let n:TS.Node|undefined=d;n && !ts!.isSourceFile(n);n=n.parent){
      if(!ts!.isImportDeclaration(n) || !ts!.isStringLiteral(n.moduleSpecifier))continue;
      if(n.importClause?.isTypeOnly || (d && ts!.isImportSpecifier(d) && d.isTypeOnly))return;
      moduleName=n.moduleSpecifier.text;
      if(d && ts!.isImportSpecifier(d))name=(d.propertyName??d.name).text;
      break;
    }
    if(checker.getSymbolAtLocation(base) && !moduleName)return;
    if(!modifier && moduleName && /^(?:node:)?assert(?:\/strict)?$/.test(moduleName) &&
       (member || (d && ts!.isImportSpecifier(d))) && /^(throws|doesNotThrow|rejects|doesNotReject)$/.test(member??name))
      return {kind:"assert",callback:callable(call.arguments[0])};
    if(member){
      if(!d || !ts!.isNamespaceImport(d))return;
      name=member;
    }
    if(moduleName && !["node:test","vitest","@jest/globals","mocha"].includes(moduleName))return;
    if(moduleName==="node:test" && skipsNodeRegistration(call.arguments))return;
    if(/^(describe|suite|it|test)$/.test(name))
      return {kind:/^(describe|suite)$/.test(name)?"suite":"test",callback:call.arguments.map(callable).findLast(Boolean)};
  }
  function constantCondition(expr:TS.Expression):boolean|undefined{
    const value=unwrap(expr);
    if(value.kind===ts!.SyntaxKind.TrueKeyword)return true;
    if(value.kind===ts!.SyntaxKind.FalseKeyword || value.kind===ts!.SyntaxKind.NullKeyword)return false;
    if(ts!.isStringLiteralLike(value))return value.text.length>0;
    if(ts!.isNumericLiteral(value))return Number(value.text)!==0;
    if(ts!.isPrefixUnaryExpression(value) && value.operator===ts!.SyntaxKind.ExclamationToken){
      const operand=constantCondition(value.operand);
      if(operand!==undefined)return !operand;
    }
  }
  // Follow registered callbacks and direct local calls, but not dead arms of
  // known conditionals. Nonconstant conditions still need ordinary traversal.
  function executed(node:TS.Node,observe:(call:TS.CallExpression)=>true|void,seen=new Set<TS.Node>()):true|undefined{
    if(ts!.isFunctionLike(node) || ts!.isClassLike(node))return;
    if(ts!.isIfStatement(node) || ts!.isConditionalExpression(node)){
      const statement=ts!.isIfStatement(node);
      const known=constantCondition(statement?node.expression:node.condition);
      if(known!==undefined){
        const [yes,no]=statement?[node.thenStatement,node.elseStatement]:[node.whenTrue,node.whenFalse];
        const arm=known?yes:no;
        return arm?executed(arm,observe,seen):undefined;
      }
    }
    if(ts!.isCallExpression(node)){
      if(observe(node))return true;
      const callback=framework(node)?.callback??callable(node.expression);
      if(callback?.body && !seen.has(callback)){
        seen.add(callback);
        if(executed(callback.body,observe,seen))return true;
      }
    }
    return ts!.forEachChild(node,child=>executed(child,observe,seen));
  }
  function usesBinding(node:TS.Node,target:CodeSymbol){
    return executed(node,({expression})=>{
      if(ts!.isIdentifier(expression)){
        const ref=binding(expression);
        if(ref?.file===target.file && ref.name===target.name && (ref.line===undefined || ref.line===target.line))return true;
      }else if(ts!.isPropertyAccessExpression(expression)){
        const ref=methodBinding(expression);
        if(ref?.file===target.file && ref.name===target.name &&
          (!("contains" in ref) || !ref.contains || (ref.contains[0]<=target.line && target.line<=ref.contains[1])))return true;
      }
    });
  }
  function tests(target:CodeSymbol):Range[]{
    const ranges:Range[]=[];
    executed(sf,node=>{
      const run=framework(node);
      if(run?.kind==="test" && run.callback?.body && usesBinding(run.callback.body,target))
        ranges.push([line(node.getStart(sf)),line(node.end-1)]);
    });
    return ranges;
  }
  function calls(caller:CodeSymbol,target:CodeSymbol):boolean {
    const name=symbolNames(caller.name).at(-1);
    function visit(node:TS.Node):true|undefined {
      if((ts!.isFunctionDeclaration(node)||ts!.isMethodDeclaration(node)) && node.name?.getText(sf)===name &&
         line(node.getStart(sf))===caller.line && node.body)return usesBinding(node.body,target);
      return ts!.forEachChild(node,visit);
    }
    return !!visit(sf);
  }
  function contracts(owner:CodeSymbol){
    const cls=sf.statements.find(node=>ts!.isClassDeclaration(node) && node.name?.text===owner.name && line(node.getStart(sf))===owner.line);
    if(!cls || !ts!.isClassDeclaration(cls))return [];
    return (cls.heritageClauses??[]).flatMap(clause=>clause.types.flatMap(({expression})=>{
      if(!ts!.isIdentifier(expression))return [];
      const ref=binding(expression,true);
      return ref?[ref]:[];
    }));
  }
  return {tests,calls,contracts};
}

// A module-level import alone cannot establish which Python callable is used.
function pythonImportCalls(root:string,file:string,body:string,paths:Set<string>){
  const clean=stripCommentsAndStrings(body,"python").split(/\r?\n/);
  type Import={file:string|null;name:string;local:string};
  const imports:Import[]=[];
  for(const line of clean){
    const from=/^\s*from +([\w.]+) +import +(.+)$/.exec(line);
    const module=/^\s*import +(.+)$/.exec(line);
    const clause=from?.[2]??module?.[1];
    if(!clause)continue;
    const topLevel=/^\S/.test(line);
    for(const specifier of clause.trim().replace(/^\((.*)\)$/,"$1").split(",")){
      const spec=/^([\w.]+)(?: +as +(\w+))?$/.exec(specifier.trim());
      if(!specifier.trim())continue;
      if(!spec)return; // Unknown import form may bind the apparent callee.
      const [,name,alias]=spec;
      imports.push({file:topLevel?resolveImport(file,from?.[1]??name,paths,root):null,name:from?name:"",local:alias??name});
    }
  }
  return (caller:CodeSymbol,target:CodeSymbol)=>{
    if(!/^\w+$/.test(target.name))return false;
    const lines=clean.slice(caller.line,caller.endLine).join("\n");
    return imports.some(({file,name,local})=>{
      if(file!==target.file || (name && name!==target.name) || !/^\w+$/.test(local) ||
         imports.filter(ref=>ref.local===local).length!==1)return false;
      // Reject obvious local shadows rather than treating a bare spelling as a binding.
      const signature=clean[caller.line-1]?.split("(")[1]?.split(")")[0]??"";
      const rebinding=new RegExp(`(?:^|[,\\s])${local}\\s*(?=[:,)=]|$)`);
      if(rebinding.test(signature) || new RegExp(`^\\s*${local}\\s*[:=]`,"m").test(lines))return false;
      const callee=name?local:`${local}\\s*\\.\\s*${target.name}`;
      return new RegExp(`(?<![.\\w])${callee}\\s*\\(`).test(lines);
    });
  };
}

function contractOwners(target:CodeSymbol,source?:Source){
  return source?.node.symbols.filter(owner=>owner.contracts?.length && (owner===target ||
    owner.kind==="class" && target.name===`${owner.name}.${symbolNames(target.name).at(-1)}`))??[];
}

function candidateGraph(root:string,targets:CodeSymbol[],sources:Map<string,Source>,localFile:LocalFile,reasons:Set<string>){
  const files:GraphIndex["files"]=Object.create(null);
  const index:GraphIndex={projectRoot:root,files,version:0,updatedAt:""};
  const terms=new Set<string>();
  for(const s of targets){
    const contracts=contractOwners(s,sources.get(s.file)).flatMap(owner=>owner.contracts??[]);
    for(const term of [...symbolNames(s.name),path.posix.parse(s.file).name,...contracts]){
      if(term.length<=120 && !/[\r\n\0]/.test(term))terms.add(term);
      else reasons.add("graph search term skipped");
    }
  }
  let hits:string[]|undefined;
  try {
    const result=terms.size?gitStrictGrepFilesSync(root,[...terms],candidateLimit+1,1800):null;
    if(result?.malformed)reasons.add("unrepresentable Git path");
    hits=result?.paths;
  }catch{/* Report missing graph evidence below. */}
  if(!hits)reasons.add("graph search unavailable");
  if((hits?.length??0)>candidateLimit)reasons.add("graph candidate limit reached");
  const read=new Map<string,Source>();
  for(const file of new Set([...targets.map(s=>s.file),...(hits??[]).slice(0,candidateLimit)])){
    try {
      const stat=safeGitPath(file)?localFile(root,file):undefined;
      if(!stat || stat.size>sourceLimit)throw new Error("candidate unavailable");
      const cached=sources.get(file);
      const body=cached?.body??fs.readFileSync(path.join(root,file),"utf8");
      const node=cached?.node??parseSourceFile(root,file,body,true);
      if(!mappable({body,node}))throw new Error("candidate exceeds graph limits");
      files[file]={...node,path:file,mtimeMs:stat.mtimeMs,sha256:""};
      read.set(file,{body,node});
    }catch{reasons.add("graph candidate skipped");}
  }
  return {files,read,graph:getLookup(index)};
}

function related(root:string,targets:CodeSymbol[],sources:Map<string,Source>,localFile:LocalFile,reasons:Set<string>){
  if(!targets.length)return [];
  const {files,read,graph}=candidateGraph(root,targets,sources,localFile,reasons);
  const paths={has:(file:string)=>!!localFile(root,file)} as Set<string>;
  const cache=new Map<string,ReturnType<typeof jsEvidence>>();
  const pythonCalls=new Map<string,ReturnType<typeof pythonImportCalls>>();
  const isJs=(file:string)=>["typescript","javascript"].includes(files[file]?.language);
  const sameLanguage=(a:string,b:string)=>files[a]?.language===files[b]?.language;
  function evidence(file:string){
    if(!cache.has(file)){
      const source=read.get(file);
      cache.set(file,source && isJs(file)?jsEvidence(root,file,source.body,paths):undefined);
    }
    return cache.get(file);
  }
  function contractCandidates(name:string,file:string){
    return (graph.symbolByName.get(name)??[]).filter(c=>sameLanguage(c.file,file) &&
      ["class","interface","trait","type"].includes(c.kind));
  }
  const result=new Set<string>();
  const add=(row:string)=>{
    if(result.size<256)result.add(row);
    else reasons.add("related evidence row limit reached");
  };
  for(const s of targets){
    const names=symbolNames(s.name);
    const imported=graph.importers.get(s.file)??new Set<string>();
    const calls=new Set(names.flatMap(name=>graph.callersByName.get(name)??[]));
    const unique=graph.symbolByName.get(s.name)?.length===1;
    const uniqueCall=names.every(name=>graph.symbolByName.get(name)?.length===1);
    const testPaths=new Set([...imported].filter(isTestFile));
    const ranges=new Set<string>();
    if(!uniqueCall && (calls.size || testPaths.size))reasons.add("call target is ambiguous");
    for(const caller of calls){
      if(caller.id===s.id)continue;
      const site=caller.sites?.find(site=>site.qualified===s.name && site.role==="Test call");
      const qualified=unique && caller.qualifiedCalls?.includes(s.name);
      let provenance:string|undefined;
      if(qualified)provenance="qualified call";
      else if(uniqueCall && caller.file===s.file)provenance="local call";
      else if(uniqueCall && imported.has(caller.file))provenance="import + call";
      if(!isTestFile(caller.file) && isJs(caller.file)){
        if((provenance || imported.has(caller.file) || caller.file===s.file) && evidence(caller.file)?.calls(caller,s))
          add(`Caller ${label(caller)} (${provenance??"bound call"} → ${display(s.name)})`);
        else if(provenance)reasons.add("caller binding not verified");
        continue;
      }
      if(!provenance)continue;
      if(!isTestFile(caller.file)){
        if(!sameLanguage(caller.file,s.file))continue;
        if(provenance==="import + call" && files[caller.file].language==="python"){
          if(!pythonCalls.has(caller.file))pythonCalls.set(caller.file,pythonImportCalls(root,caller.file,read.get(caller.file)!.body,paths));
          if(!pythonCalls.get(caller.file)?.(caller,s)){
            reasons.add("caller binding not verified");
            continue;
          }
        }
        add(`Caller ${label(caller)} (${provenance} → ${display(s.name)})`);
      }else if(site && unique && site.line>=caller.line && site.line<=caller.endLine){
        ranges.add(caller.file);
        add(`Test ${display(caller.file)} L${caller.line}-${caller.endLine} (qualified call → ${display(s.name)})`);
      }else testPaths.add(caller.file);
    }
    for(const file of testPaths){
      if(ranges.has(file))continue;
      const blocks=uniqueCall && imported.has(file)?evidence(file)?.tests(s)??[]:[];
      if(blocks.length){
        for(const [start,end] of blocks)add(`Test ${display(file)} L${start}-${end} (import + call → ${display(s.name)})`);
      }else{
        reasons.add("exact test range unavailable for path-only evidence");
        add(`Test candidate ${display(file)} (path only; ${imported.has(file)?"imports changed module":"graph call"} → ${display(s.name)})`);
      }
    }
    for(const owner of contractOwners(s,sources.get(s.file))){
      const emit=(candidates:CodeSymbol[])=>{
        if(candidates.length!==1)reasons.add("public contract range unavailable or ambiguous");
        else if(candidates[0].exported)add(`Contract ${label(candidates[0])} (implements: ${display(owner.name)})`);
      };
      if(!isJs(owner.file)){
        for(const name of owner.contracts??[])emit(contractCandidates(name,owner.file));
        continue;
      }
      const refs=evidence(owner.file)?.contracts(owner)??[];
      if(refs.length<(owner.contracts?.length??0))reasons.add("public contract binding unavailable");
      for(const ref of refs)emit((graph.symbolByName.get(ref.name)??[]).filter(c=>c.file===ref.file &&
        (ref.line===undefined || c.line===ref.line) && ["class","interface","trait","type"].includes(c.kind)));
    }
    if(s.exported)for(const implementation of graph.implementationsByContract.get(s.name)??[]){
      if(isJs(implementation.file)?unique && evidence(implementation.file)?.contracts(implementation).some(ref=>
        ref.file===s.file && ref.name===s.name && (ref.line===undefined || ref.line===s.line)):
        !isJs(s.file) && contractCandidates(s.name,implementation.file).length===1 &&
        contractCandidates(s.name,implementation.file)[0].id===s.id)
        add(`Implementation ${label(implementation)} (contract: ${display(s.name)})`);
      else reasons.add("implementation binding not verified");
    }
  }
  return [...result];
}

function mappable({body,node}:Source){
  return !body.includes("\0") && !body.includes("\ufffd") && node.symbols.length<=symbolLimit;
}

export function postEditMap(root:string,changed:string[],untracked:Set<string>,sources:Map<string,Source>,localFile:LocalFile,reasons:Set<string>){
  const targets:CodeSymbol[]=[];
  const sourcePaths=changed.filter(isIndexableFile);
  if(sourcePaths.length>mapFileLimit)reasons.add("changed source map limit reached");
  const patchDeadline=performance.now()+patchBudgetMs;
  for(const file of sourcePaths.slice(0,mapFileLimit)){
    const source=sources.get(file);
    if(!source){
      reasons.add(fs.existsSync(path.join(root,file))?"worktree source range unavailable":"deleted or missing source has no current range");
      continue;
    }
    if(!mappable(source)){reasons.add("source cannot be mapped within parser limits");continue;}
    const lines=source.body.split(/\r?\n/);
    if(lines.at(-1)==="")lines.pop();
    let ranges:Range[];
    if(untracked.has(file))ranges=lines.length?[[1,lines.length]]:[];
    else ranges=patchRanges(root,file,lines,reasons,patchDeadline);
    // Prefix counts avoid scanning every hunk for every symbol.
    const covered=new Uint32Array(lines.length+1);
    for(const [start,end] of ranges)covered.fill(1,start,end+1);
    for(let i=1;i<covered.length;i++)covered[i]+=covered[i-1];
    const mapped=source.node.symbols.filter(s=>s.line>0 && s.endLine>=s.line && s.line<=lines.length &&
      covered[Math.min(s.endLine,lines.length)]>covered[s.line-1]).sort((a,b)=>a.line-b.line);
    let span=0;
    for(const [start,end] of ranges){
      while(span<mapped.length && mapped[span].endLine<start)span++;
      if(span===mapped.length || mapped[span].line>end){
        reasons.add("some hunks have no indexed symbol range");
        break;
      }
    }
    targets.push(...mapped);
  }
  if(targets.length>targetLimit)reasons.add("related evidence target limit reached");
  let edges:string[]=[];
  try {edges=related(root,targets.slice(0,targetLimit),sources,localFile,reasons);}
  catch{reasons.add("graph evidence unavailable");}
  const rows=[...new Set([...targets.map(s=>`Changed ${label(s)}${s.exported?" (public)":""}`),...edges])];
  const shown:string[]=[];
  let remaining=mapBudget;
  for(const row of rows){
    const bytes=Buffer.byteLength(row)+1;
    if(bytes>remaining)continue;
    remaining-=bytes;
    shown.push(row);
  }
  if(shown.length<rows.length)reasons.add("map output budget reached");
  return [`Post-edit map: ${shown.length}/${rows.length} shown/total${reasons.size?" (partial)":""}.`,...shown];
}
