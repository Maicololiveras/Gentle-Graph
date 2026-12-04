import fs from "node:fs";
import path from "node:path";
import {stripCommentsAndStrings} from "./languages/lexer-core.ts";
import {tokenizeIntent} from "./arch-guide.ts";
import {literalSites} from "./protocol-literal.ts";
import {protocolLiterals} from "./protocol-name.ts";
import type {GuideRange} from "./types.ts";

type Token={text:string;start:number;end:number;value?:string;open?:number;close?:number};
type Span=[start:number,end:number];
const identifier=/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u;
const runners=new Set(["it","test","describe","suite"]);
const declarations=new Set(["const","let","var","class","function"]);
const blockHead=new Set(["if","for","while","switch","catch","with"]);
const regexPrefix=new Set(["(","[","{","}","=","=>",";",",",":","?","!","&","|","^","~","+","-","*","/","%","<",">",
  "return","throw","case","yield","await","typeof","void","delete","in","of","else","do"]);

function startsRegex(tokens:Token[]){
  const previous=tokens.at(-1);
  if(!previous)return true;
  if(previous.text===")" && previous.open!==undefined)return blockHead.has(tokens[previous.open-1]?.text);
  const before=tokens.at(-2);
  if((previous.text==="+" || previous.text==="-") && before?.text===previous.text && before.end===previous.start)return false;
  return regexPrefix.has(previous.text);
}

function readSource(root:string,file:string){
  if(!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file))return;
  try {
    const base=fs.realpathSync.native(root),target=fs.realpathSync.native(path.join(base,file));
    if(!target.startsWith(base+path.sep))return;
    const stat=fs.statSync(target);
    if(stat.isFile() && stat.size<=256*1024)return fs.readFileSync(target,"utf8");
  } catch { /* Unsupported or concurrently edited files stay path-only. */ }
}

function literalValue(raw:string){
  const quote=raw[0];
  if(raw.length<2 || raw.at(-1)!==quote || (quote==="`" && raw.includes("${")))return;
  if(!raw.includes("\\"))return raw.slice(1,-1);
  if(quote==='"')try{return JSON.parse(raw) as string;}catch{return;}
  // Do not guess the value of escape sequences we do not decode.
}

function regexEnd(source:string,start:number){
  let inClass=false;
  for(let i=start+1;i<source.length;i++){
    const c=source[i];
    if(c==="\n" || c==="\r")return;
    if(c==="\\")i++;
    else if(c==="[")inClass=true;
    else if(c==="]")inClass=false;
    else if(c==="/" && !inClass)return i+1;
  }
}

function lex(source:string){
  const strings:Token[]=[];
  const mask=stripCommentsAndStrings(source,"typescript",(start,end)=>
    strings.push({text:"",start,end,value:literalValue(source.slice(start,end))}));
  const tokens:Token[]=[],groups:number[]=[];
  const pattern=/[^\x00-\x7f]/.test(mask)
    ? /[$_\p{ID_Start}][$\p{ID_Continue}]*|\d[\w]*|=>|\S/gu
    : /[A-Za-z_$][\w$]*|\d[\w]*|=>|\S/g;
  let index=0;
  for(let m;(m=pattern.exec(mask));){
    const start=m.index,text=m[0];
    while(index<strings.length && strings[index].start<start)tokens.push(strings[index++]);
    if(text==="/" && startsRegex(tokens)){
      // Skip regex bodies only where an expression or statement can start.
      const end=regexEnd(source,start);
      if(end!==undefined){
        while(index<strings.length && strings[index].start<end)index++;
        let flags=end;
        while(/[a-z]/i.test(source[flags]??""))flags++;
        tokens.push({text:"",start,end:flags});
        pattern.lastIndex=flags;
        continue;
      }
    }
    if(text==="(" || text==="[" || text==="{")groups.push(tokens.length);
    let open:number|undefined;
    if(text===")" || text==="]" || text==="}"){
      open=groups.pop();
      if(open===undefined || tokens[open].text!==({")":"(","]":"[","}":"{"} as const)[text])return;
      tokens[open].close=tokens.length;
    }
    tokens.push({text,start,end:start+text.length,open});
  }
  if(groups.length)return;
  while(index<strings.length)tokens.push(strings[index++]);
  return tokens;
}

function guideSyntax(root:string,file:string){
  const source=readSource(root,file);
  const tokens=source===undefined?undefined:lex(source);
  if(source===undefined || !tokens)return;
  const line=(offset:number)=>1+(source.slice(0,offset).match(/\r\n|[\r\n\u2028\u2029]/g)?.length??0);
  return {source,tokens,range:(symbol:string,start:number,end:number):GuideRange=>
    ({symbol,start:line(tokens[start].start),end:line(tokens[end].end-1)})};
}

function separated(tokens:Token[],start:number,end:number){
  const items:Span[]=[];
  for(let i=start;i<end;i=(tokens[i].close??i)+1)if(tokens[i].text===","){
    if(i>start)items.push([start,i]);
    start=i+1;
  }
  if(start<end)items.push([start,end]);
  return items;
}

// Resolve the explicitly named export without parsing a project or its imports.
export function namedGuideConstant(root:string,file:string,names:Set<string>){
  if(![...names].some(name=>/^[A-Z][A-Z0-9_]+$/.test(name)))return;
  const syntax=guideSyntax(root,file);
  if(!syntax)return;
  const {source,tokens,range}=syntax;
  for(let i=0;i<tokens.length;i=(tokens[i].close??i)+1){
    if(tokens[i].text!=="export" || !/^(const|let|var)$/.test(tokens[i+1]?.text))continue;
    let end=i+2,last=i+1;
    while(end<tokens.length && tokens[end].text!==";"){
      const prev=tokens[last],next=tokens[end];
      if(end>i+2 && source.slice(prev.end,next.start).includes("\n") &&
         !/[=,:]$/.test(prev.text) && next.text!=="as" && next.text!=="satisfies")break;
      last=tokens[end].close??end;
      end=last+1;
    }
    for(const [start] of separated(tokens,i+2,end)){
      const name=tokens[start].text;
      if(names.has(name))return range(name,i,tokens[end]?.text===";"?end:last);
    }
    i=tokens[end]?.text===";"?end:last;
  }
}

// Keep the protocol site's existing role and uniqueness rules.
export function inferredDispatchSite(root:string,file:string,words:string[]){
  const syntax=guideSyntax(root,file);
  if(!syntax)return;
  const terms=new Set<string>();
  for(const {value} of syntax.tokens)if(value && protocolLiterals(value)[0]===value){
    const wordsInLiteral=tokenizeIntent(value);
    if(wordsInLiteral.length>=2 && wordsInLiteral.every(word=>words.includes(word)))terms.add(value);
  }
  const sites=[...terms].flatMap(term=>literalSites(root,[file],term)).filter(site=>site.weight===4);
  if(sites.length===1)return sites[0];
}

function testBindings(tokens:Token[],symbols:string[],importsOwner:(specifier:string)=>boolean){
  const wanted=new Set(symbols.map(name=>name.split(".")[0]));
  const bindings=new Map<string,string>();
  for(let i=0;i<tokens.length;i=(tokens[i].close??i)+1){
    if(tokens[i].text!=="import" || tokens[i+1]?.text==="type")continue;
    const start=tokens[i+2]?.text===","?i+3:i+1;
    const end=tokens[start]?.close;
    if(tokens[start]?.text!=="{" || end===undefined || tokens[end+1]?.text!=="from")continue;
    const specifier=tokens[end+2]?.value;
    if(!specifier || !importsOwner(specifier))continue;
    for(const [a,b] of separated(tokens,start+1,end)){
      const name=tokens[a].text;
      if(!wanted.has(name))continue;
      if(b-a===1)bindings.set(name,name);
      else if(b-a===3 && tokens[a+1].text==="as" && identifier.test(tokens[a+2].text))bindings.set(tokens[a+2].text,name);
    }
  }
  return bindings;
}

// Inline, single-argument callbacks; a mismatched or unsupported function is
// never entered as if it were an executed test case.
function callback(tokens:Token[],start:number,end:number){
  if(tokens[start]?.text==="async")start++;
  const fn=tokens[start]?.text==="function";
  if(fn){
    start++;
    if(tokens[start]?.text==="*")start++;
    if(identifier.test(tokens[start]?.text??""))start++;
  }
  const paramsEnd=tokens[start]?.text==="("?tokens[start].close:undefined;
  if(fn && paramsEnd===undefined)return;
  const after=(paramsEnd??start)+1;
  if(fn?tokens[after]?.text!=="{":tokens[after]?.text!=="=>")return;
  const body=fn?after:after+1;
  if(body>=end)return;
  return {params:[paramsEnd===undefined?start:start+1,paramsEnd??start+1] as Span,body,end};
}

export function guideTestRange(root:string,file:string,symbols:string[],
  {literals,constant}:{literals:string[];constant:boolean},importsOwner:(specifier:string)=>boolean):GuideRange|undefined{
  const syntax=guideSyntax(root,file);
  if(!syntax)return;
  const {source,tokens,range}=syntax;
  const bindings=testBindings(tokens,symbols,importsOwner);
  if(!bindings.size)return;
  const names=new Set(symbols),needles=new Set(literals.length?literals:names);
  type Block={start:number;end:number;title:string;hits:Set<string>;suite:boolean};
  const stack:Block[]=[],candidates:Block[]=[];
  const text=(i:number)=>tokens[i]?.text;
  const shadow=(scope:Map<string,string>,start:number,end:number)=>{
    for(let i=start;i<end;i++)scope.delete(text(i));
  };
  function record(name:string,open:number){
    if(!names.has(name) || !stack.some(block=>!block.suite))return;
    const end=tokens[open].close;
    if(end===undefined)return;
    if(!literals.length){for(const b of stack)b.hits.add(name);return;}
    const args=separated(tokens,open+1,end);
    for(const [start,stop] of constant?args.slice(0,1):args){
      const literal=tokens[start].value;
      if(stop===start+1 && literal!==undefined && needles.has(literal))for(const b of stack)b.hits.add(literal);
    }
  }
  function shadowDeclaration(scope:Map<string,string>,keyword:number,end:number){
    const kind=text(keyword);
    for(let i=text(keyword+1)==="*"?keyword+2:keyword+1;i<end;){
      const tail=tokens[i].close??i;
      shadow(scope,i,tail+1);
      if(kind==="class" || kind==="function")return;
      // Find another declarator at the same level, not a comma inside an initializer.
      let j=tail+1;
      for(;j<end && text(j)!==",";j=(tokens[j].close??j)+1){
        if(text(j)===";" || declarations.has(text(j)) && source.slice(tokens[j-1].end,tokens[j].start).includes("\n"))return;
      }
      i=j+1;
    }
  }
  function walk(start:number,end:number,inherited:Map<string,string>,params?:Span,depth=0){
    if(depth>=64)return;
    const scope=new Map(inherited);
    if(params)shadow(scope,...params);
    // Pre-scan binders in this block so later declarations also shadow imports.
    for(let i=start;i<end && scope.size;i=(tokens[i].close??i)+1)if(text(i-1)!=="." && declarations.has(text(i)))
      shadowDeclaration(scope,i,end);
    if(!scope.size)return;
    for(let i=start;i<end;i++){
      const t=tokens[i],name=t.text;
      if(name==="function" || name==="class"){
        let j=i+1;
        while(j<end && text(j)!=="{" && text(j)!==";")j=(tokens[j].close??j)+1;
        i=j<end?(tokens[j].close??j):end;
        continue;
      }
      if(text(i-1)!=="." && runners.has(name)){
        const open=text(i+1)==="."?i+3:i+1,close=tokens[open]?.close;
        if(text(open)==="(" && close!==undefined){
          const args=separated(tokens,open+1,close),title=tokens[open+1]?.value;
          const cb=args.slice(1).map(([a,b])=>callback(tokens,a,b)).find(Boolean);
          if(title!==undefined && args[0]?.[1]===open+2 && cb){
            const block={start:i,end:close,title,hits:new Set<string>(),suite:name==="describe"||name==="suite"};
            stack.push(block);
            const body=tokens[cb.body];
            if(body.text==="{" && body.close!==undefined)walk(cb.body+1,body.close,scope,cb.params,depth+1);
            else walk(cb.body,cb.end,scope,cb.params,depth+1);
            stack.pop();
            if(block.hits.size===needles.size)candidates.push(block);
            i=close;
            continue;
          }
        }
      }
      const arrowStart=(t.text==="("?t.close:i);
      if(arrowStart!==undefined && text(arrowStart+1)==="=>"){
        const first=tokens[arrowStart+2];
        if(first?.text==="{" && first.close!==undefined)i=first.close;
        else{
          let j=arrowStart+2;
          while(j<end && !/[;,)}\]]/.test(text(j)))j=(tokens[j].close??j)+1;
          i=j-1;
        }
        continue;
      }
      const paired=tokens[i+1]?.close;
      if(text(i+1)==="(" && paired!==undefined && text(paired+1)==="{" && !blockHead.has(name) && identifier.test(name)){
        i=tokens[paired+1].close??paired+1;
        continue;
      }
      if(t.text==="{" && t.close!==undefined){
        const open=tokens[i-1]?.open;
        const catchParams:Span|undefined=open!==undefined && text(open-1)==="catch"?[open+1,i-1]:undefined;
        walk(i+1,t.close,scope,catchParams,depth+1);
        i=t.close;
        continue;
      }
      const bound=text(i-1)!=="." && scope.get(name);
      if(!bound)continue;
      if(constant){
        if(text(i+1)==="." && text(i+2)==="includes" && text(i+3)==="(" && tokens[i+4]?.value!==undefined &&
           (text(i+5)===")" || text(i+5)===","))record(bound,i+3);
      }else if(text(i+1)==="(" && paired!==undefined){
        record(bound,i+1);
        if(text(i-1)==="new" && text(paired+1)==="." && text(paired+3)==="(")record(`${bound}.${text(paired+2)}`,paired+3);
      }
    }
  }
  walk(0,tokens.length,bindings);
  const titled=constant || !literals.length?candidates.filter(block=>block.suite && names.size===1 && names.has(block.title)):[];
  if(titled.length===1)return range(titled[0].title,titled[0].start,titled[0].end);
  const cases=candidates.filter(block=>!block.suite);
  const best=cases.length?cases:candidates.filter(block=>!candidates.some(other=>other.start>block.start && other.end<block.end));
  if(best.length===1)return range(best[0].title || "test",best[0].start,best[0].end);
}
