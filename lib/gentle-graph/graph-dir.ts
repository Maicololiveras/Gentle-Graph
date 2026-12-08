import {createHash} from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const GRAPH_DIR = ".gentle-graph";
export const GUIDE_FILE = "guide.json";

// GENTLE_GRAPH_DIR keeps derived files outside the worktree, in one folder per
// worktree. The real path lets a junction and its target share that folder.
export function graphDir(root:string):string{
  const base=process.env.GENTLE_GRAPH_DIR;
  if(!base)return path.join(root,GRAPH_DIR);
  let worktree=path.resolve(root);
  try{worktree=fs.realpathSync.native(worktree);}catch{/* A missing worktree keeps its resolved path. */}
  const key=createHash("sha256").update(worktree).digest("hex").slice(0,16);
  return path.join(path.resolve(worktree,base),path.basename(worktree)+"-"+key);
}

// A guide committed to the worktree is shared knowledge and wins over the external one.
export function guideFile(root:string):string{
  const shared=path.join(root,GRAPH_DIR,GUIDE_FILE);
  return !process.env.GENTLE_GRAPH_DIR || fs.existsSync(shared)?shared:path.join(graphDir(root),GUIDE_FILE);
}
