import fs from 'node:fs';
import path from 'node:path';

/** Read one selected document, never follow links to discover more files. */
export function markdownSection(root:string,file:string,tokens:string[],tokenize:(title:string)=>string[]):string {
  let lines:string[];
  try {
    const base=fs.realpathSync(root), target=fs.realpathSync(path.join(base,file));
    if(target!==path.resolve(base,file) || !fs.statSync(target).isFile())return file;
    lines=fs.readFileSync(target,'utf8').split(/\r?\n/);
  }catch{return file;}
  if(lines.at(-1)==='')lines.pop();
  let bestScore=-1,start=0,end=0,level=0,fence='';
  const links=new Set<string>();
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    const marker=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if(marker){
      if(!fence)fence=marker[1];
      else if(marker[1].startsWith(fence) && !marker[2].trim())fence='';
      continue;
    }
    if(fence)continue;
    const heading=/^ {0,3}(#{1,3})(?:\s+|$)(.*)/.exec(line);
    if(heading){
      const depth=heading[1].length;
      if(start && !end && depth<=level)end=i;
      const score=tokenize(heading[2]).filter(word=>tokens.includes(word)).length;
      if(score>bestScore){bestScore=score;start=i+1;end=0;level=depth;links.clear();}
    }
    if(start && !end && links.size<2){
      for(const match of line.matchAll(/\[[^\]]*\]\(([^\s()]+)\)/g)){
        const href=match[1];
        if(!/^(?:[a-z][a-z\d+.-]*:|\/\/|\\)/i.test(href))links.add(href);
        if(links.size===2)break;
      }
    }
  }
  return start ? `${file} L${start}-${end||lines.length}`+(links.size?' → '+[...links].join(', '):'') : file;
}
