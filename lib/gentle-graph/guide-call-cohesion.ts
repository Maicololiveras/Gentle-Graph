import fs from "node:fs";
import path from "node:path";
import {stripCommentsAndStrings} from "./languages/lexer-core.ts";
import {isIndexableFile,resolveImport} from "./languages/registry.ts";
import type {CodeSymbol,FileNode,GraphIndex} from "./types.ts";

const SHORTLIST_LIMIT=15, SOURCE_LIMIT=64*1024, SYMBOL_LIMIT=256, MAX_HOPS=3;
const generic=new Set(["apply","call","execute","get","handle","init","log","main","process","read","render","run","save","set","test","update","write"]);
const noise=new Set(["and","code","como","del","does","file","find","for","from","how","implementation","logic","module","para","que","src","the","what","when","where","which","with","donde"]);
const identifier=/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u;
const plainJs=/\.[cm]?[jt]s$/i;
const jsDeclaration=/\.d\.[cm]?ts$/i;
const closing=new Map([["}","{"],["]","["],[")","("]]);
const importLiteral=(raw:string)=>/^(['"])([^'"\\\r\n]+)\1$/.exec(raw)?.[2];
const callable=(s:CodeSymbol)=>s.kind==="function" || s.kind==="const" || s.kind==="method";
const parts=(s:string)=>s.replace(/([A-Z])([A-Z][a-z])/g,"$1 $2").replace(/([a-z\d])([A-Z])/g,"$1 $2")
  .toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").split(/[^a-z\d]+/);
const singular=(word:string)=>word.length>4 && word.endsWith("s") && !word.endsWith("ss")?word.slice(0,-1):word;

type Token={text:string;line:number;end?:number;parent?:number;literal?:string};

// A deliberately small lexical subset. Decline unmasked slashes and interpolated
// templates rather than treating regular-expression or template content as code.
function jsTokens(source:string){
  if(source.includes("`") && source.includes("${"))return;
  const strings:{start:number;raw:string}[]=[];
  const mask=stripCommentsAndStrings(source,"typescript",(start,end)=>strings.push({start,raw:source.slice(start,end)}));
  if(mask.includes("/"))return;
  const tokens:Token[]=[],stack:number[]=[];
  let line=1,last=0,stringIndex=0;
  function sourceLine(offset:number){
    for(;last<offset;last++)if(source[last]==="\n")line++;
    return line;
  }
  for(const match of mask.matchAll(/[$_\p{ID_Start}][$\p{ID_Continue}]*|=>|\?\.|\S/gu)){
    while(stringIndex<strings.length && strings[stringIndex].start<match.index){
      const {start,raw}=strings[stringIndex++];
      tokens.push({text:"",line:sourceLine(start),parent:stack.at(-1),literal:importLiteral(raw)});
    }
    const text=match[0];
    const expected=closing.get(text);
    if(expected){
      const open=stack.pop();
      if(open===undefined || tokens[open].text!==expected)return;
      tokens[open].end=tokens.length;
    }
    const parent=stack.at(-1);
    if(text==="(" || text==="[" || text==="{")stack.push(tokens.length);
    tokens.push({text,line:sourceLine(match.index),parent});
  }
  if(stack.length)return;
  // A semicolon is optional after a final import specifier.
  while(stringIndex<strings.length){
    const {start,raw}=strings[stringIndex++];
    tokens.push({text:"",line:sourceLine(start),literal:importLiteral(raw)});
  }
  return tokens;
}

function jsExports(node:FileNode){
  const out=new Map<string,CodeSymbol|null>();
  for(const symbol of node.symbols){
    if(symbol.kind!=="function" && symbol.kind!=="const")continue;
    const {name}=symbol;
    if(!identifier.test(name) || generic.has(name.toLowerCase()) || !symbol.exported || !node.exports.includes(name)
      || !/^export\s+(?:(?:async\s+)?function\b|const\b)/.test(symbol.signature))continue;
    // Two declarations (for example overloads) do not establish one target.
    out.set(name,out.has(name)?null:symbol);
  }
  return out;
}

type Body={symbol:CodeSymbol;start:number;end:number;block?:number};

function jsBodyStart(tokens:Token[],head:number,isArrow:boolean){
  let i=head+1;
  if(tokens[i]?.text!==(isArrow?"=":"("))return;
  if(!isArrow){
    i=(tokens[i].end??i)+1;
    // Accept a simple named return type, not object type/declaration bodies.
    if(tokens[i]?.text===":" && identifier.test(tokens[i+1]?.text??"")){
      i+=2;
      while(tokens[i]?.text==="[" && tokens[i].end===i+1)i+=2;
    }
    return i;
  }
  i++;
  if(tokens[i]?.text==="async")i++;
  if(tokens[i]?.text==="(")i=(tokens[i].end??i)+1;
  else if(identifier.test(tokens[i]?.text??""))i++;
  else return;
  if(tokens[i]?.text==="=>")return i+1;
}

function jsBodies(tokens:Token[],symbols:CodeSymbol[]){
  const byLine=new Map<number,number[]>();
  tokens.forEach(({line},i)=>{
    const lineTokens=byLine.get(line);
    if(lineTokens)lineTokens.push(i); else byLine.set(line,[i]);
  });
  const result:Body[]=[];
  for(const symbol of symbols){
    if(!callable(symbol))continue;
    const leaf=symbol.name.split(".").at(-1);
    const matching=byLine.get(symbol.line)?.filter(i=>tokens[i].text===leaf && (symbol.kind==="method"?
      tokens[i+1]?.text==="(" && tokens[tokens[i].parent??-1]?.text==="{":
      tokens[i-1]?.text===symbol.kind && tokens[i].parent===undefined));
    if(matching?.length!==1)continue;
    const i=jsBodyStart(tokens,matching[0],symbol.kind==="const");
    if(i===undefined)continue;
    if(tokens[i]?.text==="{"){
      const end=tokens[i].end;
      if(end!==undefined && tokens[end].line<=symbol.endLine)result.push({symbol,start:i+1,end,block:i});
    }else if(symbol.kind==="const" && tokens[i]){
      let end=i;
      while(end<tokens.length && tokens[end].line===tokens[i].line && ![";",","].includes(tokens[end].text))
        end=(tokens[end].end??end)+1;
      result.push({symbol,start:i,end});
    }
  }
  return result;
}

const expressionPrefix=new Set(["return","await","yield","throw","=","(","[",",","!","?","=>"]);

type BindTarget=(specifier:string,name:string)=>CodeSymbol|null|undefined;

function jsBindings(tokens:Token[],target:BindTarget){
  const bindings=new Map<string,{declaration:number;callee:CodeSymbol}|null>();
  for(let i=0;i<tokens.length;i++){
    if(tokens[i].parent!==undefined || tokens[i].text!=="import" || tokens[i-1]?.text===".")continue;
    // Only ESM named value bindings, optionally with the ordinary `as` rename.
    let open=i+1;
    if(identifier.test(tokens[open]?.text??"") && tokens[open+1]?.text===",")open+=2;
    const close=tokens[open]?.end;
    if(tokens[open]?.text!=="{" || close===undefined || tokens[close+1]?.text!=="from")continue;
    const specifier=tokens[close+2]?.literal;
    if(!specifier?.startsWith("."))continue;
    for(let j=open+1;j<close;){
      let end=j;
      while(end<close && tokens[end].text!==",")end++;
      const name=tokens[j].text;
      const local=end-j===3 && tokens[j+1].text==="as"?j+2:end-j===1?j:-1;
      if(local>=0 && identifier.test(name) && identifier.test(tokens[local].text)){
        const callee=target(specifier,name), alias=tokens[local].text;
        bindings.set(alias,bindings.has(alias) || !callee?null:{declaration:local,callee});
      }
      j=end+1;
    }
  }
  return bindings;
}

function jsCalls(node:FileNode,tokens:Token[],target:BindTarget,add:(caller:CodeSymbol,callee:CodeSymbol)=>void){
  const bindings=jsBindings(tokens,target);
  if(![...bindings.values()].some(Boolean))return;
  const bodies=jsBodies(tokens,node.symbols.filter(s=>s.calls.length));
  const uses=new Map<string,Set<CodeSymbol>>();
  for(let i=0;i<tokens.length;i++){
    const name=tokens[i].text, binding=bindings.get(name);
    if(!binding || binding.declaration===i)continue;
    const before=tokens[i-1]?.text, open=tokens[i+1], end=open?.end;
    const after=end===undefined?undefined:tokens[end+1]?.text;
    if(open?.text!=="(" || end===undefined || after==="{" || after===":" || after==="=>"){
      // Anything that might redeclare, shadow, or alias the import is withheld.
      bindings.set(name,null);
      continue;
    }
    const owner=bodies.reduce<Body|undefined>((best,body)=>body.start<=i && i<body.end &&
      (!best || body.end-body.start<best.end-best.start)?body:best,undefined);
    const bare=owner?.block!==undefined && tokens[i].parent===owner.block && (before==="{" || before===";");
    const first=owner?.start===i && owner.block===undefined;
    if(!owner || !owner.symbol.calls.includes(name) || (!expressionPrefix.has(before) && !bare && !first)){
      bindings.set(name,null);
      continue;
    }
    const callers=uses.get(name);
    if(callers)callers.add(owner.symbol); else uses.set(name,new Set([owner.symbol]));
  }
  for(const [name,callers] of uses){
    const binding=bindings.get(name);
    if(binding)for(const caller of callers)add(caller,binding.callee);
  }
}

function exactCsharpTarget(node:FileNode,symbol:CodeSymbol,source:string|undefined){
  if(!source || /^\s*#/m.test(source) || /"""|\$@?"|@\$"/.test(source))return false;
  const [owner,leaf]=symbol.name.split(".");
  if(!/^\w+$/.test(leaf) || !/^\s*public\s+static\s/.test(symbol.signature))return false;
  const types=node.symbols.filter(s=>["class","struct","record","interface","enum"].includes(s.kind) && s.line<=symbol.line && s.endLine>=symbol.line);
  if(types.length!==1 || types[0].name!==owner || !/^\s*public\s+static\s+class\s+\w+\s*(?:\{|$)/.test(types[0].signature))return false;
  const clean=stripCommentsAndStrings(source,"csharp");
  const namespaces=[...clean.matchAll(/\bnamespace\s+([\w.]+)\s*([;{])/g)];
  if(node.namespace ? namespaces.length!==1 || namespaces[0][1]!==node.namespace || namespaces[0][2]!==";" : namespaces.length!==0)return false;
  // Check the body and rule out overloads the line-based adapter may miss.
  const declaration=clean.split(/\r?\n/).slice(symbol.line-1,symbol.endLine).join("\n");
  return new RegExp(`\\b${leaf}\\s*\\(\\s*\\)\\s*(?:\\{|=>)`).test(declaration) &&
    [...clean.matchAll(new RegExp(`\\b${leaf}\\s*(?:<[^<>]*>)?\\s*\\(`,"g"))].length===1;
}

function candidateNodes(paths:Set<string>,index:GraphIndex,shortlist:readonly string[]){
  const seen=new Set<string>(),nodes=new Map<string,FileNode>();
  for(const file of shortlist){
    if(seen.has(file) || !isIndexableFile(file))continue;
    seen.add(file);
    const node=paths.has(file)?index.files[file]:undefined;
    if(node?.path===file && node.symbols.length<=SYMBOL_LIMIT)nodes.set(file,node);
    if(seen.size===SHORTLIST_LIMIT)break;
  }
  return nodes;
}

function readCandidate(absolute:string,mtime:number|undefined){
  const fd=fs.openSync(absolute,"r");
  try{
    const stat=fs.fstatSync(fd);
    if(!stat.isFile() || stat.size>SOURCE_LIMIT || stat.mtimeMs!==mtime)return;
    const bytes=Buffer.allocUnsafe(stat.size+1);
    const count=fs.readSync(fd,bytes,0,bytes.length,null);
    if(count===stat.size && fs.fstatSync(fd).mtimeMs===mtime)return bytes.toString("utf8",0,count);
  }finally{fs.closeSync(fd);}
}

function candidateSources(root:string,nodes:Map<string,FileNode>){
  let base:string|undefined;
  const sources=new Map<string,string|undefined>();
  return (file:string)=>{
    if(!sources.has(file)){
      let content:string|undefined;
      try{
        base??=fs.realpathSync.native(root);
        const absolute=fs.realpathSync.native(path.join(base,file));
        const relative=path.relative(base,absolute);
        if(relative && relative!==".." && !relative.startsWith(".."+path.sep) && !path.isAbsolute(relative) && fs.lstatSync(absolute).isFile())
          content=readCandidate(absolute,nodes.get(file)?.mtimeMs);
      }catch{ /* Missing or concurrently edited source means no evidence. */ }
      sources.set(file,content);
    }
    return sources.get(file);
  };
}

type AddCall=(caller:CodeSymbol,callee:CodeSymbol)=>void;
type CandidateSource=ReturnType<typeof candidateSources>;

function collectJs(root:string,paths:Set<string>,nodes:Map<string,FileNode>,source:CandidateSource,add:AddCall){
  const js=new Map<string,ReturnType<typeof jsExports>>();
  for(const [file,node] of nodes)if(plainJs.test(file) && !jsDeclaration.test(file) && ["typescript","javascript"].includes(node.language))
    js.set(file,jsExports(node));
  const jsTargets=[...js.values()].filter(exports=>exports.size).length;
  if(!jsTargets)return;
  const syntax=new Map<string,Token[]|undefined>();
  const bodies=new Map<string,Set<CodeSymbol>>();
  function tokens(file:string){
    if(!syntax.has(file)){
      const text=source(file);
      syntax.set(file,text===undefined?undefined:jsTokens(text));
    }
    return syntax.get(file);
  }
  function provenExport(target:CodeSymbol){
    const file=target.file;
    if(!bodies.has(file)){
      const lexical=tokens(file), node=nodes.get(file);
      bodies.set(file,new Set(lexical && node ? jsBodies(lexical,node.symbols).map(body=>body.symbol) : []));
    }
    return bodies.get(file)?.has(target) ?? false;
  }
  for(const [file,exports] of js){
    const node=nodes.get(file);
    if(!node || jsTargets<=Number(Boolean(exports.size)) || !node.symbols.some(s=>callable(s) && s.calls.length))continue;
    const lexical=tokens(file);
    if(!lexical)continue;
    const imports=new Map<string,string|null>();
    jsCalls(node,lexical,(specifier,name)=>{
      if(!imports.has(specifier))imports.set(specifier,resolveImport(file,specifier,paths,root));
      const imported=imports.get(specifier);
      const target=imported && imported!==file?js.get(imported)?.get(name):undefined;
      return target && provenExport(target)?target:undefined;
    },add);
  }
}

function collectCsharp(nodes:Map<string,FileNode>,source:CandidateSource,add:AddCall){
  const cs=new Map<string,CodeSymbol|null>();
  for(const node of nodes.values())if(node.language==="csharp")for(const s of node.symbols){
    const [,member]=s.name.split(".");
    if(s.kind!=="method" || !/^\w+\.\w+$/.test(s.name) || generic.has(member.toLowerCase()))continue;
    const identity=`global::${node.namespace?node.namespace+".":""}${s.name}`;
    cs.set(identity,cs.has(identity)?null:s);
  }
  if(!cs.size)return;
  const csTargets=new Map<CodeSymbol,boolean>();
  for(const [file,node] of nodes){
    if(node.language!=="csharp")continue;
    for(const caller of node.symbols)if(caller.kind==="method")for(const site of caller.sites??[]){
      if(site.role!=="Call" || !site.qualified?.startsWith("global::") || site.line<=caller.line || site.line>caller.endLine)continue;
      const target=cs.get(site.qualified);
      if(!target || target.file===file || !target.name.endsWith("."+site.target) || source(file)===undefined)continue;
      const targetNode=nodes.get(target.file);
      if(targetNode && !csTargets.has(target))csTargets.set(target,exactCsharpTarget(targetNode,target,source(target.file)));
      if(csTargets.get(target))add(caller,target);
    }
  }
}

type Links=Map<CodeSymbol,Set<CodeSymbol>>;
function link(links:Links,from:CodeSymbol,to:CodeSymbol){
  const adjacent=links.get(from);
  if(adjacent)adjacent.add(to); else links.set(from,new Set([to]));
}

function scoreChains(edges:Links,anchors:CodeSymbol[],scores:Map<string,number>){
  const queue=anchors.map(symbol=>({symbol,distance:0})),visited=new Set(anchors);
  for(let i=0;i<queue.length;i++){
    const {symbol,distance}=queue[i];
    const bonus=distance===0?3:distance===1?2:1;
    scores.set(symbol.file,Math.max(scores.get(symbol.file)??0,bonus));
    if(distance<MAX_HOPS)for(const peer of edges.get(symbol)??[])if(!visited.has(peer)){
      queue.push({symbol:peer,distance:distance+1});
      visited.add(peer);
    }
  }
}

function intentAnchors(nodes:Map<string,FileNode>,intent:Set<string>){
  const anchors:CodeSymbol[]=[];
  const matches=(value:string)=>parts(value).some(word=>intent.has(singular(word)));
  for(const [file,node] of nodes){
    const matchPath=matches(file.slice(0,file.length-path.posix.extname(file).length));
    for(const symbol of node.symbols)if(callable(symbol) && (matchPath || matches(symbol.name)))anchors.push(symbol);
  }
  return anchors;
}

/** For open Guide intents: small bonuses, never additional candidates. */
export function guideCallCohesion(root:string,paths:Set<string>,index:GraphIndex,
  shortlist:readonly string[],words:readonly string[]):Map<string,number>{
  const scores=new Map<string,number>();
  const intent=new Set(words.flatMap(parts).filter(word=>word.length>=3 && !noise.has(word) && !generic.has(word)).map(singular));
  if(!intent.size)return scores;
  const nodes=candidateNodes(paths,index,shortlist);
  if(nodes.size<2)return scores;
  const possibleAnchors=intentAnchors(nodes,intent);
  if(!possibleAnchors.length)return scores;
  const source=candidateSources(root,nodes),incoming:Links=new Map(),outgoing:Links=new Map();
  const add=(caller:CodeSymbol,callee:CodeSymbol)=>{
    link(outgoing,caller,callee);
    link(incoming,callee,caller);
  };
  collectJs(root,paths,nodes,source,add);
  collectCsharp(nodes,source,add);
  const anchors=possibleAnchors.filter(symbol=>incoming.has(symbol) || outgoing.has(symbol));
  // Follow calls in a single direction at a time. A shared caller or callee
  // cannot join unrelated branches, and degree never increases the score.
  scoreChains(outgoing,anchors,scores);
  scoreChains(incoming,anchors,scores);
  return scores;
}
