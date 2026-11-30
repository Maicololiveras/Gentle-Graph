import {resolveImport} from "./languages/registry.ts";
import {aliasProjection} from "./path-aliases.ts";
import {moduleProjection,ModuleReadBatch,readModuleBatch,readModuleBatchSync} from "./impact-modules.ts";
import {projectionArgs,projectionPattern} from "./git-projection.ts";
import fs from "node:fs";
import path from "node:path";
import type { GraphIndex, CodeSymbol } from "./types.ts";
import {queryLookup,symbolNames} from "./store.ts";
import {GitScopeError,gitGrepFiles,gitGrepFilesSync,requireGitPaths,gitPathsSync,type GitSnapshot} from "./git-scope.ts";
import {indexSpecificFiles,syncGraphIndex} from "./indexer.ts";
export function componentMatches(index:GraphIndex,paths:Set<string>,caller:CodeSymbol,target:CodeSymbol){
  if(!caller.file.endsWith(".svelte") || !target.file.endsWith(".svelte") || caller.file===target.file)return true;
  const name=path.posix.basename(target.file);
  const imports=index.files[caller.file]?.imports.filter(spec=>path.posix.basename(spec)===name)??[];
  return !imports.length || imports.some(spec=>resolveImport(caller.file,spec,paths,index.projectRoot)===target.file);
}
export function bindingMatches(index: GraphIndex, view: CodeSymbol, target: CodeSymbol) {
  if (!view.file.endsWith(".xaml") || target.kind !== "property") return true;
  const owners = queryLookup(index).symbolByName.get(target.name)?.filter(s => s.kind === "property") ?? [];
  const contexts = index.files[view.file + ".cs"]?.dataContexts ?? [];
  if (!contexts.length) return owners.length === 1;
  const containsContext = (s: CodeSymbol) => index.files[s.file]?.symbols.some(type =>
    type.kind === "class" && contexts.includes(type.name) && type.line <= s.line && type.endLine >= s.line);
  return owners.filter(containsContext).length === 1 && containsContext(target);
}

export function readBoundedSnippet(projectRoot: string, relFile: string, startLine: number, endLine: number, maxLines = 25): string {
  try {
    const abs = path.join(projectRoot, relFile);
    const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/);
    const from = Math.max(0, startLine - 1);
    const to = Math.min(lines.length, Math.min(endLine, startLine - 1 + maxLines));
    return lines
      .slice(from, to)
      .map((line, idx) => `${from + idx + 1}: ${line}`)
      .join("\n");
  } catch {
    return "";
  }
}

// A failed Git search keeps the existing index and reports incomplete evidence.
export function searchFrontier(root: string, scope: ReturnType<typeof syncGraphIndex>, deadline=Infinity) {
  const searched = new Set<string>();
  let complete = scope.mode === "full";
  return function* (terms: Iterable<string>, paths: Iterable<string> = []):Generator<string[],boolean,string[]|null> {
    if (complete) return false;
    const literals = new Set<string>(paths);
    for (const term of terms) {
      for (const name of symbolNames(term)) {
        literals.add(name);
        if (name.endsWith("Command")) literals.add(name.slice(0, -7));
        if (/^[A-Z]/.test(name)) literals.add(name[0].toLowerCase() + name.slice(1));
      }
    }
    const pending = [...literals].filter(term => term && !searched.has(term));
    if (!pending.length) return false;
    for (const term of pending) searched.add(term);
    // git reads literals on stdin, so large frontiers also fit the Windows command-line limit.
    const hits = yield pending;
    if(performance.now()>=deadline){scope.degraded=true;return false;}
    if (!hits && scope.git){scope.degraded=true;complete=true;return false;}
    if (!hits) {
      indexSpecificFiles(root, scope.knownFiles, { index:scope.index, paths: scope.paths, deadline });
      complete = true;
    } else if (hits.length) indexSpecificFiles(root, hits, { index:scope.index, paths: scope.paths, followImports: hits.some(f=>f.endsWith(".xaml"))?1:0,deadline });
    return true;
  };
}


export type QuerySteps<T> = Generator<string[]|typeof moduleProjection|ModuleReadBatch,T,string[]|null>;
export function runSync<T>(root:string, steps:QuerySteps<T>,deadline=Infinity):T {
  let step=steps.next();
  while(!step.done){
    const remaining=Math.min(4000,Math.ceil(deadline-performance.now()));
    let rows:string[]|null;
    try { rows=remaining<=0?null:step.value instanceof ModuleReadBatch
      ?readModuleBatchSync(root,step.value.files,deadline):step.value===moduleProjection
      ?gitPathsSync(root,projectionArgs,true,projectionPattern+aliasProjection(root),remaining)
      :gitGrepFilesSync(root,step.value as string[],Infinity,remaining);
    } catch(error){if(!(error instanceof GitScopeError) || !Array.isArray(step.value))throw error;rows=null;}
    step=steps.next(rows);
  }
  return step.value;
}
const projections=new WeakMap<GitSnapshot,string[]>();
export async function runAsync<T>(
  root: string, steps: QuerySteps<T>, state: GitSnapshot | null,
  deadline = Infinity, prefetchModuleImports = false
): Promise<T> {
  async function readProjection() {
    const extra=aliasProjection(root);
    const cached = !extra && state && (state.projection ?? projections.get(state));
    if (cached) return cached;
    const remaining = Math.max(1, Math.min(4000, Math.ceil(deadline - performance.now())));
    const rows = await requireGitPaths(root, projectionArgs, projectionPattern+extra, remaining);
    if (!extra && state && rows) projections.set(state, rows);
    return rows;
  }

  // Root declaration lookup and discovery of module specifiers are independent.
  // Observe failures even when the resolved root uses another language adapter.
  const prefetched = prefetchModuleImports ? Promise.allSettled([readProjection()]) : undefined;
  let step = steps.next();
  while (!step.done) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      step = steps.next(null);
    } else if (step.value instanceof ModuleReadBatch) {
      step = steps.next(await readModuleBatch(root,step.value.files,deadline));
    } else if (step.value === moduleProjection) {
      const result = prefetched && (await prefetched)[0];
      if (result?.status === "rejected") throw result.reason;
      step = steps.next(result ? result.value : await readProjection());
    } else {
      const timeout = Math.max(1, Math.min(4000, Math.ceil(remaining)));
      let hits:string[]|null;
      try {hits=await gitGrepFiles(root, step.value as string[], Infinity, state, timeout);}
      catch(error){if(!(error instanceof GitScopeError))throw error;hits=null;}
      step=steps.next(hits);
    }
  }
  return step.value;
}
