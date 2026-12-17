import {readdirSync, readFileSync, mkdirSync, writeFileSync, chmodSync, existsSync, renameSync, rmSync, mkdtempSync} from "node:fs";
import {stripTypeScriptTypes} from "node:module";
import path from "node:path";
import {fileURLToPath} from "node:url";

const root = fileURLToPath(new URL("../",import.meta.url));
const stage = mkdtempSync(path.join(root, ".dist-build-"));
const dist = path.join(root,"dist");

function emitTree(relative) {
  for (const entry of readdirSync(path.join(root,relative),{withFileTypes:true})) {
    const input = path.join(relative,entry.name);
    if(entry.isDirectory()) {
      emitTree(input);
      continue;
    }
    if(!entry.isFile() || !input.endsWith(".ts") || input.endsWith(".d.ts"))continue;
    const source=readFileSync(path.join(root,input),"utf8");
    const transpiled=stripTypeScriptTypes(source,{mode:"strip"});
    // In this source tree static, dynamic and worker module paths all use
    // relative string literals; leave queried TypeScript paths and suffixes alone.
    const js=transpiled.replace(/(["'])(\.\.?\/[^"'\n]*?\.ts)\1/g,(match,quote,specifier)=>{
      const resolved=path.resolve(root,path.dirname(input),specifier);
      return resolved.startsWith(root) && existsSync(resolved)
        ? quote+specifier.slice(0,-3)+".js"+quote : match;
    });
    const output=path.join(stage,input.slice(0,-3)+".js");
    mkdirSync(path.dirname(output),{recursive:true});
    writeFileSync(output,js);
    if(input.startsWith("bin"+path.sep))chmodSync(output,0o755);
  }
}

try {
  emitTree("bin");
  emitTree("lib");
  const {version}=JSON.parse(readFileSync(path.join(root,"package.json"),"utf8"));
  writeFileSync(path.join(stage,"package.json"),JSON.stringify({type:"module",version})+"\n");
  rmSync(dist,{force:true,recursive:true});
  renameSync(stage,dist);
} finally {
  rmSync(stage,{force:true,recursive:true});
}
