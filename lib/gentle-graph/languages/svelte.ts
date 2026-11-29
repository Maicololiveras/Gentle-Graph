import path from "node:path";
// The TypeScript adapter is injected by the registry, never imported: the
// registry loads adapters with require(), and a static import here would make
// svelte.ts depend on a sibling that require() may still be finishing. The same
// pattern the registry already uses to hand `lexicalTS` to parseSourceFile.
type TSAdapter = (typeof import("./typescript.ts"))["typescript"];
let injected: TSAdapter | undefined;
export function useTypeScriptAdapter(adapter: TSAdapter) { injected = adapter; }
function ts(): TSAdapter {
  if (!injected) throw new Error("The Svelte adapter needs the TypeScript adapter; the registry must call useTypeScriptAdapter first.");
  return injected;
}
import { extractCalls, stripCommentsAndStrings, sourceFile } from "./lexer-core.ts";
import { routeNamespace } from "./svelte-routes.ts";
import type { CodeSymbol, SymbolKind } from "../types.ts";
import type { LanguageAdapter } from "./types.ts";

// A runes module (.svelte.ts / .svelte.js) shares the Svelte reactive semantics
// but has no template. Route files, components and those modules are the three
// shapes this adapter must keep apart.
const runesModule = /\.svelte\.[cm]?[jt]s$/i;
// SvelteKit virtual modules are generated at build time. They never exist in the
// checkout, so resolving them would fabricate an edge to a file nobody can open.
const virtualModule = /^\$(?:app|env|service-worker)(?:\/|$)/;

const commentBlock = /<!--[\s\S]*?-->/g;
const scriptBlock = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
const styleBlock = /<style\b[^>]*>[\s\S]*?<\/style>/gi;
// Capitalized tags are components; dotted names are namespaced components.
// Lowercase HTML elements and `<svelte:head>` never match.
const componentTag = /<([A-Z]\w*(?:\.\w+)*)\b/g;
const snippetOpen = /\{#snippet\s+([\w$]+)/g;
const renderTag = /\{@render\s+([\w$]+)/g;
const namedSlot = /<slot\b[^>]*?\bname\s*=\s*["']([^"']+)["'][^>]*>/g;
const defaultSlot = /<slot\b(?![^>]*?\bname\s*=)[^>]*>/g;
// Scan attributes only at tag level; quoted text and balanced expressions
// can contain both angle brackets and text that looks like another attribute.
function readTags(template:string){
  const tags:{name:string;attrs:{key:string;value:string}[]}[]=[];
  const tag=/<([A-Za-z][\w.:$-]*)/g;
  const attribute=/[^\s=/>{"']+/y;
  for(let m; (m=tag.exec(template));){
    let i=tag.lastIndex;
    const attrs:{key:string;value:string}[]=[];
    function value(){
      const start=i, first=template[i++];
      let depth=Number(first==="{"), quote=depth?"":first;
      while(i<template.length){
        const ch=template[i++];
        if(quote){if(ch==="\\")i++;else if(ch===quote){quote="";if(!depth)break;}continue;}
        if(ch==="'"||ch==='"'||ch.charCodeAt(0)===96)quote=ch;
        else if(ch==="{")depth++;
        else if(ch==="}"&&!--depth)break;
      }
      return template.slice(start+1,i-1);
    }
    while(i<template.length){
      const c=template[i];
      if(c===">"){i++;break;}
      if(c==="<")break;
      if(c==="{"){const key=value().trim();if(/^[\w$]+$/.test(key))attrs.push({key,value:key});continue;}
      attribute.lastIndex=i;
      const key=attribute.exec(template)?.[0];
      if(!key){i++;continue;}
      i=attribute.lastIndex;
      while(/\s/.test(template[i]??""))i++;
      let expression="";
      if(template[i]==="="){
        i++;while(/\s/.test(template[i]??""))i++;
        if(["{","'",'"'].includes(template[i]))expression=value();
        else while(i<template.length&&!/[\s>]/.test(template[i]))i++;
      }
      attrs.push({key,value:expression});
    }
    tags.push({name:m[1],attrs});tag.lastIndex=i;
  }
  return tags;
}

// One group per rune family, first occurrence wins for the aggregate symbol.
const runeFamilies = ["props", "state", "derived", "effect", "inspect", "bindable", "host"] as const;
const runeCall = new RegExp("\\$(" + runeFamilies.join("|") + ")(?:\\.(\\w+))?\\s*\\(", "g");
const propsDecl = /(?:let|const|var)\s+\{([^}]*)\}\s*(?::[^=]+)?=\s*\$props\s*\(/;
const bindingDecl = new RegExp("(?:\\b(?:let|const|var)\\s+|,\\s*)(\\w+)\\s*(?::[^=]+)?=\\s*\\$(" + runeFamilies.join("|") + ")", "g");

export function componentName(file: string): string {
  return path.posix.basename(file).replace(runesModule, "").replace(/\.svelte$/i, "");
}

function lineAt(text: string, index: number): number {
  let line = 0;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function lastContentLine(content: string): number {
  const lines = content.split(/\r?\n/);
  let end = 0;
  for (let i = 0; i < lines.length; i++) if (lines[i].trim()) end = i;
  return end;
}

// Blank a match without moving any later offset.
const mask = (m: string) => m.replace(/[^\n]/g, " ");

export const svelte: LanguageAdapter = {
  id: "svelte",
  extensions: [".svelte"],
  isTestFile: file => /\.(?:test|spec)\.svelte(?:\.[cm]?[jt]s)?$/i.test(file) || /(?:^|\/)(?:tests|__tests__)\/[^/]+\.svelte$/i.test(file),
  resolveRelativeImport(file, spec, files) {
    if (virtualModule.test(spec)) return null;
    // `$lib` follows the standard SvelteKit layout through the TypeScript
    // resolver. Custom `svelte.config.js` aliases stay unresolved because this
    // hook receives no project root; see README limitations.
    return ts().resolveRelativeImport?.(file, spec, files) ?? null;
  },
  parse(root, file, content) {
    const { result, add } = sourceFile(file, content, "svelte");
    const name = componentName(file);
    const commented = content.replace(commentBlock, mask);

    // A runes module has no template and no `<script>` tag: its whole body is
    // TypeScript. Handled before the script loop, or a string literal containing
    // `<script>` in that module would be parsed twice.
    if (runesModule.test(file)) {
      const parsed = ts().parse(root, file + ".ts", content);
      result.imports.push(...parsed.imports);
      result.exports.push(...parsed.exports);
      for (const symbol of parsed.symbols) result.symbols.push({ ...symbol, file, id: file + "#" + symbol.name });
      recordRunes(add,name,content,false);
      return result;
    }

    const withoutStyles = commented.replace(styleBlock, mask);
    const template = withoutStyles.replace(scriptBlock, mask);

    for (const match of withoutStyles.matchAll(scriptBlock)) {
      const start = (match.index ?? 0) + match[0].indexOf(">") + 1;
      const padding = "\n".repeat(lineAt(withoutStyles, start));
      recordRunes(add,name,padding+match[1],true);
      const parsed = ts().parse(root, file + ".ts", padding + match[1]);
      result.imports.push(...parsed.imports);
      result.exports.push(...parsed.exports);
      for (const symbol of parsed.symbols) result.symbols.push({ ...symbol, file, id: file + "#" + symbol.name });
    }

    const tags=readTags(template);
    const edges=new Set<string>();
    const aliases=componentAliases(commented,template);
    for(const {name:tag,attrs} of tags){
      const component=/^[A-Z]/.test(tag)?aliases.get(tag)??tag:undefined;
      if(component)edges.add(component);
      for(const {key,value} of attrs){
        if(/^on(?::|[a-z])/.test(key)){
          const body=stripCommentsAndStrings(value,"typescript").trim();
          const direct=body.match(/^(?:[\w$]+\.)*([\w$]+)$/);
          if(direct)edges.add(direct[1]);
          for(const call of extractCalls(body,""))edges.add(call);
        }
        if(!component)continue;
        if(key.startsWith("on:"))edges.add(component+".event."+key.slice(3).split("|")[0]);
        else if(key.startsWith("bind:")&&key!=="bind:this")edges.add(component+".prop."+key.slice(5));
        else if(!key.includes(":"))edges.add(component+".prop."+key);
      }
    }
    const calls=[...edges];
    addRenders(template,calls);
    addSnippets(template,calls,file,result.symbols);
    addSlots(template,name,add);
    const namespace = routeNamespace(file);
    result.namespace = namespace;
    const end = lastContentLine(content);
    add(name, "class", 0, end, true, calls);
    // The route itself becomes addressable, so a page, its layout and its server
    // module all resolve to one queryable node instead of three unrelated files.
    // The route is a queryable identity, not a source-level export: a module's
    // exports describe what it publishes, and a route publishes nothing.
    if (namespace) add(namespace, "class", 0, end, false, []);
    return result;
  }
};

function addRenders(template: string, calls: string[]) {
  for (const match of template.matchAll(renderTag)) if (!calls.includes(match[1])) calls.push(match[1]);
}

function addSnippets(template: string, calls: string[], file: string, symbols: CodeSymbol[]) {
  const stack:{name:string;start:number;line:number;calls:Set<string>}[]=[];
  const tokens=/\{#snippet\s+([\w$]+)[^}]*\}|\{\/snippet\}|([\w$]+)\s*\(/g;
  let offset=0,line=1;
  for(const m of template.matchAll(tokens)){
    while(offset<m.index){if(template.charCodeAt(offset++)===10)line++;}
    if(m[1])stack.push({name:m[1],start:m.index,line,calls:new Set()});
    else if(m[2])stack.at(-1)?.calls.add(m[2]);
    else {
      const node=stack.pop();if(!node)continue;
      symbols.push({id:file+"#"+node.name,name:node.name,kind:"function",file,exported:false,line:node.line,endLine:line,
        signature:template.slice(node.start,Math.min(node.start+160,m.index)).split("\n")[0],calls:[...node.calls]});
    }
  }
}

function addSlots(template: string, component: string, add: (name: string, kind: SymbolKind, line: number, end: number, exported: boolean, calls?: string[]) => unknown) {
  for (const match of template.matchAll(namedSlot)) {
    const line = lineAt(template, match.index ?? 0);
    add(component + ".slot." + match[1], "property", line, line, true, []);
  }
  for (const match of template.matchAll(defaultSlot)) {
    const line = lineAt(template, match.index ?? 0);
    add(component + ".slot.default", "property", line, line, true, []);
  }
}

// Svelte 5 runes carry the reactive contract of a component. They are recorded
// per family plus one symbol per binding, all with real source lines.
function recordRunes(add: (name: string, kind: SymbolKind, line: number, end: number, exported: boolean, calls?: string[]) => unknown, component: string, original: string, isComponent:boolean) {
  const scannable=stripCommentsAndStrings(original,"typescript");
  const offsets=[0];
  for(let i=0;i<original.length;i++)if(original.charCodeAt(i)===10)offsets.push(i+1);
  const lineFor=(offset:number)=>{
    let lo=0,hi=offsets.length;
    while(lo+1<hi){const mid=(lo+hi)>>>1;if(offsets[mid]<=offset)lo=mid;else hi=mid;}
    return lo;
  };
  const firstLine = new Map<string, number>();
  for (const match of scannable.matchAll(runeCall)) {
    const family = match[1];
    if (!firstLine.has(family)) firstLine.set(family, lineFor(match.index));
  }
  const props=isComponent && /(?:let|const|var)\s+\{/.exec(scannable);
  const keys:string[]=[];
  if(props){
    let depth=0,start=props.index+props[0].length;
    for(let i=start;i<scannable.length;i++){
      const c=scannable[i];
      if(!depth&&(c===","||c==="}")){
        const key=scannable.slice(start,i).trim().match(/^([\w$]+)/)?.[1];
        if(key)keys.push(key);
        start=i+1;
        if(c==="}"){if(!/^\s*(?::[^=;]+)?=\s*\$props\s*\(/.test(scannable.slice(i+1)))keys.length=0;break;}
      }else if("([{".includes(c))depth++;
      else if(")]}".includes(c))depth--;
    }
  }
  for (const [family, line] of firstLine) {
    if (family === "bindable" && !props) continue;
    add(component + "." + family, family === "props" || family === "bindable" ? "property" : "const", line, line, family === "props" || family === "bindable", []);
  }
  if(props)for(const key of keys)add(component+".prop."+key,"property",lineFor(props.index),lineFor(props.index),true,[]);
  for (const match of scannable.matchAll(bindingDecl)) {
    const family = match[2];
    if (family === "bindable") continue;
    const line = lineFor(match.index);
    add(component + "." + family + "." + match[1], "const", line, line, false, []);
  }
  if(!isComponent)return;
  for(const m of scannable.matchAll(/^\s*export\s+let\s+([\w$]+)/gm))
    add(component+".prop."+m[1],"property",lineFor(m.index+m[0].indexOf("export")),lineFor(m.index+m[0].indexOf("export")),true,[]);
  const factories=new Set<string>();
  for(const m of original.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']svelte["']/g)){
    if(scannable.slice(m.index,m.index+6)!=="import")continue;
    for(const item of m[1].split(",")){const f=item.trim().match(/^createEventDispatcher(?:\s+as\s+(\w+))?$/);if(f)factories.add(f[1]??"createEventDispatcher");}
  }
  const dispatchers=new Set<string>();
  for(const m of scannable.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*(\w+)(?:<[^>]+>)?\s*\(/g))if(factories.has(m[2]))dispatchers.add(m[1]);
  for(const m of scannable.matchAll(/(?<![.\w])([\w$]+)\s*\(/g)){
    if(!dispatchers.has(m[1]))continue;
    const event=original.slice(m.index+m[0].length).match(/^\s*["']([\w$-]+)["']/);
    if(event)add(component+".event."+event[1],"event",lineFor(m.index),lineFor(m.index),true,[]);
  }
}

// `import Local from "./Card.svelte"` binds `Local` to the component whose
// declared symbols live under `Card`. Only Svelte component imports are mapped:
// a `.ts` import is a different kind of edge.
function componentAliases(script: string, template: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const used = new Set([...template.matchAll(componentTag)].map(m => m[1].split(".")[0]));
  for (const match of script.matchAll(/import\s+([A-Z]\w*)\s*(?:,\s*\{[^}]*\})?\s+from\s+["']([^"']+\.svelte)["']/g)) {
    const [, local, specifier] = match;
    if (!used.has(local)) continue;
    const declared = path.posix.basename(specifier).replace(/\.svelte$/i, "");
    if (declared && declared !== local) aliases.set(local, declared);
  }
  return aliases;
}
