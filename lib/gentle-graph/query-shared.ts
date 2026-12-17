import {resolveImport} from "./languages/registry.ts";
import {aliasProjection} from "./path-aliases.ts";
import {moduleProjection,ModuleReadBatch,readModuleBatch,readModuleBatchSync} from "./impact-modules.ts";
import {projectionArgs,projectionPattern} from "./git-projection.ts";
import fs from "node:fs";
import path from "node:path";
import {gitPartialReason,mergeTrace} from "./checkout-context.ts";
import type { GraphIndex, CodeSymbol, QueryTrace, QueryPartialReason, IndexOmission } from "./types.ts";
import {queryLookup,symbolNames} from "./store.ts";
import {GitScopeError,gitGrepFiles,gitGrepFilesSync,requireGitPaths,gitPathsSync,type GitSnapshot} from "./git-scope.ts";
import {countIndexOmissions,indexSpecificFiles,syncGraphIndex} from "./indexer.ts";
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

export type QueryScope = ReturnType<typeof syncGraphIndex> & { trace?: QueryTrace };
export function failedGitScope(scope: QueryScope, error: GitScopeError): QueryScope {
  return { ...scope, trace: mergeTrace(scope.trace ?? {}, undefined, gitPartialReason(error)) };
}
export function queryCoverage(scope: QueryScope) {
  const reasons = new Set(scope.trace?.partialReasons);
  const omissions=new Map<string,IndexOmission>();
  if (scope.degraded && !reasons.size) reasons.add("scope-unavailable");
  return {
    omit(file:string,reason:IndexOmission) { omissions.set(file,reason); },
    mark(reason: QueryPartialReason) { reasons.add(reason); },
    incomplete: (except?: QueryPartialReason) => reasons.size > Number(except !== undefined && reasons.has(except)),
    trace(): QueryTrace | undefined {
      const observed=countIndexOmissions(omissions.values());
      const combined={...scope.trace?.omissions};
      for(const [reason,count] of Object.entries(observed??{}) as [IndexOmission,number][])
        combined[reason]=Math.max(combined[reason]??0,count);
      return scope.trace || reasons.size || observed ? mergeTrace({...scope.trace,...(Object.keys(combined).length?{omissions:combined}:{})}, undefined, ...reasons) : undefined;
    },
    rows(reply: QueryReply, expected = true): string[] | null {
      if (Array.isArray(reply)) return reply;
      if (reply) reasons.add(reply.reason);
      else if (expected) reasons.add("scope-unavailable");
      return null;
    }
  };
}
export type QueryCoverage = ReturnType<typeof queryCoverage>;

// A failed Git search keeps the existing index and reports incomplete evidence.
export function searchFrontier(root: string, scope: QueryScope, coverage=queryCoverage(scope), deadline=Infinity) {
  const searched = new Set<string>();
  let complete = scope.mode === "full";
  return function* (terms: Iterable<string>, paths: Iterable<string> = []):Generator<string[],boolean,QueryReply> {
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
    const reply = yield pending;
    const hits = coverage.rows(reply, scope.git);
    if (performance.now() >= deadline) {
      scope.degraded=true;
      if (!reply || Array.isArray(reply)) coverage.mark("deadline");
      return false;
    }
    if (!hits && (reply || scope.git)) { scope.degraded=true;complete = true;return false; }
    const files = new Set(hits ?? scope.knownFiles);
    const {stats} = indexSpecificFiles(root, files, { index:scope.index, paths: scope.paths, followImports: hits?.some(f=>f.endsWith(".xaml"))?1:0,
      deadline, onOmission:coverage.omit, onSourceSizeLimit:()=>coverage.mark("source-size-limit") });
    if (stats.scanned < files.size) coverage.mark("deadline");
    if (!hits) complete = true;
    return true;
  };
}


type QueryReply = string[] | null | { reason: QueryPartialReason };
export type QuerySteps<T> = Generator<string[]|typeof moduleProjection|ModuleReadBatch,T,QueryReply>;
export function runSync<T>(root:string, steps:QuerySteps<T>,deadline=Infinity):T {
  let step=steps.next();
  while(!step.done){
    const remaining=Math.min(4000,Math.ceil(deadline-performance.now()));
    let rows:QueryReply;
    try { rows=remaining<=0?{reason:"deadline"}:step.value instanceof ModuleReadBatch
      ?readModuleBatchSync(root,step.value,deadline):step.value===moduleProjection
      ?gitPathsSync(root,projectionArgs,true,projectionPattern+aliasProjection(root),remaining)
      :gitGrepFilesSync(root,step.value as string[],Infinity,remaining);
    } catch(error){if(!(error instanceof GitScopeError))throw error;rows={reason:gitPartialReason(error)};}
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
      step = steps.next({reason:"deadline"});
    } else if (step.value instanceof ModuleReadBatch) {
      step = steps.next(await readModuleBatch(root,step.value,deadline));
    } else if (step.value === moduleProjection) {
      let rows: QueryReply;
      try {
        const result = prefetched && (await prefetched)[0];
        if (result?.status === "rejected") throw result.reason;
        rows = result ? result.value : await readProjection();
      } catch (error) { if (!(error instanceof GitScopeError)) throw error; rows = {reason:gitPartialReason(error)}; }
      step = steps.next(rows);
    } else {
      const timeout = Math.max(1, Math.min(4000, Math.ceil(remaining)));
      let hits:QueryReply;
      try {hits=await gitGrepFiles(root, step.value as string[], Infinity, state, timeout);}
      catch(error){if(!(error instanceof GitScopeError))throw error;hits={reason:gitPartialReason(error)};}
      step=steps.next(hits);
    }
  }
  return step.value;
}
