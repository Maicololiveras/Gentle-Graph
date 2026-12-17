import {refreshAliases,isAliasConfig} from "./path-aliases.ts";
import {invalidateLookup} from "./store.ts";
import {existingBackend} from "./sqlite-backend.ts";
import { isManifest } from "./arch-detector.ts";
import { checkoutAtRoot,coldTrackedPaths,gitPathsSync,GitScopeError,gitDirtyFilesSync, gitInventory, gitWorkspaceInventory, inventoryCheckout } from "./git-scope.ts";
import {isUtf8} from "node:buffer";
import {workerData} from "node:worker_threads";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { languageForExtension, isTestFile, isIndexableFile, parseSourceFile, resolveImport } from "./languages/registry.ts";
import { patchLookup, loadArchGuide, loadGraphIndex, updateArchGuide, saveGraphIndex } from "./store.ts";
import type { ArchGuideStore, CheckoutContext, FileNode, GraphIndex, IndexOmission, IndexOmissions, QueryTrace, SyncStats } from "./types.ts";
import {gitPartialReason,mergeTrace} from "./checkout-context.ts";
import {sourceSurfaceRevision} from "./source-surface.ts";

export const SYNC_TTL_MS = 2000;
const profileIndex = process.env.GENTLE_GRAPH_PROFILE === "1" && workerData?.kind === "inspect";
const MAX_SOURCE_BYTES = 256 * 1024;

const IGNORED_DIRS = new Set([
  ".git",
  ".gentle-graph",
  "node_modules", "bin", "obj", ".vs", "TestResults",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  "vendor",
  "target", ".gradle", ".svelte-kit", ".dart_tool", "Pods", ".build", "out",
  "__pycache__"
]);

const ignoredFolder = new RegExp("(?:^|/)(?:" + [...IGNORED_DIRS]
  .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")/");

function isNugetFolder(root:string, folder:string, cache:Map<string,boolean>) {
  const match=/(?:^|\/)packages\/(?:([^/]+)\/)?/.exec(folder);
  if(!match)return false;
  const base=folder.slice(0,match.index)+match[0].split("packages/")[0]+"packages/";
  for(const dir of [base,...(match[1]?[base+match[1]+"/"]:[])]){
    if(!cache.has(dir)){
      let entries:fs.Dirent[]=[];
      try { entries=fs.readdirSync(path.join(root,dir),{withFileTypes:true}); }
      catch(error){if(!["ENOENT","ENOTDIR","EACCES"].includes((error as NodeJS.ErrnoException).code??""))throw error;}
      cache.set(dir,!!entries?.some(entry=>entry.isFile() &&
        (dir===base && entry.name==="repositories.config" || /\.(?:nupkg|nuspec)$/i.test(entry.name))));
    }
    if(cache.get(dir))return true;
  }
  return false;
}

// The non-Git fallback never follows links and visits at most 64 directory levels.
const MAX_WALK_DEPTH = 64;
function walkSourceFiles(root: string, current: string, acc: string[], depth = 0, nuget = new Map<string,boolean>()): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const relative=path.relative(root,path.join(current,entry.name)).split(path.sep).join("/")+"/";
      if (depth < MAX_WALK_DEPTH && !IGNORED_DIRS.has(entry.name) && !isNugetFolder(root,relative,nuget)) {
        walkSourceFiles(root, path.join(current, entry.name), acc, depth + 1,nuget);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    const full = path.join(current, entry.name);
    const rel = path.relative(root, full).split(path.sep).join("/");
    acc.push(rel);
  }
}

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function reconcilePatternsWithIndex(projectRoot: string, index: GraphIndex, guide: ArchGuideStore): number {
  if (guide.patterns.length === 0) return 0;

  const revisions = new Map<string, string>();
  let staleCount = 0;

  for (const pattern of guide.patterns) {
    const [entryFile, entrySymbol] = pattern.entry.split("#");
    let stale = false;
    let reason: string | undefined;

    if (entryFile && !index.files[entryFile] && fs.existsSync(path.join(projectRoot, entryFile))) continue;
    if (entryFile && !index.files[entryFile]) {
      stale = true;
      reason = `Archivo no encontrado en el índice: ${entryFile}`;
    } else if (entryFile && entrySymbol) {
      const node = index.files[entryFile];
      const exists = node?.symbols.some((s) => s.name === entrySymbol);
      if (!exists) {
        stale = true;
        reason = `Símbolo "${entrySymbol}" no encontrado en ${entryFile}`;
      }
    }

    if (pattern.stale !== stale || pattern.staleReason !== reason) {
      pattern.stale = stale;
      pattern.staleReason = reason;
      revisions.set(pattern.id, pattern.updatedAt);
    }
    if (stale) staleCount++;
  }

  if (revisions.size) {
    try { updateArchGuide(projectRoot, current => {
      for (const checked of guide.patterns) {
        if (!revisions.has(checked.id)) continue;
        const live = current.patterns.find(p => p.id === checked.id && p.updatedAt === checked.updatedAt);
        if (live) { live.stale = checked.stale; live.staleReason = checked.staleReason; }
      }
    }); } catch { /* A read-only guide can still be queried. */ }
  }
  return staleCount;
}

function eligible(file: string): boolean {
  return !ignoredFolder.test(file) &&
    !/\.(min|bundle)\.[cm]?[jt]sx?$/i.test(file);
}

export function countIndexOmissions(entries: Iterable<IndexOmission>): IndexOmissions | undefined {
  const totals: IndexOmissions={};
  for(const reason of entries)totals[reason]=(totals[reason]??0)+1;
  return Object.keys(totals).length?totals:undefined;
}

// Count recognizably source-like files, not images, prose or data files.
const uncoveredSource = /\.(?:sql|ps1|sh|bash|zsh|lua|scala|clj[sc]?|fsx?|vb|zig|exs?|groovy|pl|r)$/i;

const isContract = (file: string) => /(?:^|\/)contracts\/.*\.(?:md|txt|ya?ml|json)$/i.test(file);

type Inventory=NonNullable<ReturnType<typeof gitInventory>>;
const inventories=new WeakMap<Inventory,ReturnType<typeof classifyFiles>>();
export function listWorkspaceFiles(root:string,tracked=gitInventory(root)){
  const cached=tracked && inventories.get(tracked);
  if(cached)return cached;
  const result=classifyFiles(root,tracked);
  if(tracked)inventories.set(tracked,result);
  return result;
}
function classifyFiles(root:string,tracked:Inventory|null){
  const knownFiles = tracked?.files ?? [];
  if (!tracked) walkSourceFiles(root, root, knownFiles);
  const files: string[] = [], manifests: string[] = [], contracts: string[] = [], tests: string[] = [];
  const aliasConfigs:string[]=[];
  const omissions=new Map<string,IndexOmission>();
  const folders = new Set<string>([""]);
  const sourceFolders = new Set<string>();
  let lastSourceFolder = "";
  // Git emits adjacent files from the same directory. Reuse its exclusion decision.
  const nuget=new Map<string,boolean>();
  let folder = "", skipFolder = false, contractFolder = false;
  let lastExtension = "", adapter: ReturnType<typeof languageForExtension>, isCSharp = false;
  for (const file of knownFiles) {
    // Check the trailing-slash prefix and rule out descendants before slicing.
    if (file.indexOf(folder) !== 0 || file.indexOf("/", folder.length) !== -1) {
      folder = file.slice(0, file.lastIndexOf("/") + 1);
      skipFolder = !eligible(folder) || isNugetFolder(root,folder,nuget);
      contractFolder = /(?:^|\/)contracts\//.test(folder.toLowerCase());
      if (!skipFolder) folders.add(folder);
    }
    if (skipFolder) {
      if(isIndexableFile(file) || uncoveredSource.test(file))omissions.set(file,"generated");
      continue;
    }
    const dot = file.lastIndexOf(".");
    const extension = dot > folder.length ? file.slice(dot) : "";
    // Resolve the language once per extension run. Generated C# exclusions
    // depend on the whole filename and must still go through the registry.
    if (extension !== lastExtension) {
      lastExtension = extension;
      adapter = extension ? languageForExtension(extension) : undefined;
      isCSharp = extension.toLowerCase() === ".cs";
    }
    if ((!adapter || file.includes("svelte.config.")) && isAliasConfig(file))aliasConfigs.push(file);
    if (adapter) {
      if (file.indexOf(".", folder.length) !== dot && /\.(?:min|bundle)\.[cm]?[jt]sx?$/i.test(file)) { omissions.set(file,"minified"); continue; }
      if (isCSharp && !isIndexableFile(file)) { omissions.set(file,"generated"); continue; }
      files.push(file);
      // Unlike the TTL's folder set, architecture sees only accepted sources.
      if (folder && folder !== lastSourceFolder) {
        sourceFolders.add(folder.slice(0, -1));
        lastSourceFolder = folder;
      }
      if (file.includes(".svelte") ? isTestFile(file) : adapter.test?.test(file)) tests.push(file);
      if (file.endsWith("build.gradle.kts") || file.endsWith("Package.swift")) manifests.push(file);
    } else if (isManifest(file)) manifests.push(file);
    else if (uncoveredSource.test(file)) omissions.set(file,"unsupported-extension");
    if (contractFolder && isContract(file)) contracts.push(file);
  }
  return { aliasConfigs, omissions, knownFiles: files, tests, manifests, contracts, folders, sourceFolders, git: tracked !== null, untracked: tracked?.untracked };
}

type Scope = { trace:QueryTrace; git:boolean; tests: string[]; manifests: string[]; contracts: string[]; knownFiles: string[]; sourceFolders?: ReadonlySet<string>; paths: Set<string>; mode: "full" | "jit"; dirty: string[] };
type CachedScope = { scope: Scope; time: number; discoveredAt: number; folders: Set<string>; stalePatterns: number };
const scopes = new WeakMap<GraphIndex, CachedScope>();

function currentJitScope(root: string, index: GraphIndex, cached: CachedScope): boolean {
  // A path can be created, renamed or removed within the TTL. Directory mtimes
  // let synchronous consumers notice these changes without starting Git.
  for (const folder of cached.folders) {
    const stat = fs.statSync(path.join(root, folder), {throwIfNoEntry:false});
    if (!stat || stat.mtimeMs >= cached.discoveredAt) return false;
  }
  for (const file of Object.keys(index.files)) {
    if (fs.lstatSync(path.join(root,file), {throwIfNoEntry:false})?.mtimeMs !== (existingBackend()?.storedMtime(index,file) ?? index.files[file].mtimeMs)) return false;
  }
  return true;
}

// Every line of at least 8 KiB crosses a 4 KiB boundary. Probe only those
// boundaries, preserving the threshold even after a multiline license banner.
function likelyMinified(content: string): boolean {
  if (content.length < 8192) return false;
  for (let probe = 4095; probe < content.length; probe += 4096) {
    const start = content.lastIndexOf("\n", probe) + 1;
    const newline = content.indexOf("\n", probe + 1);
    const end = newline < 0 ? content.length : newline - Number(content.charCodeAt(newline - 1) === 13);
    if (end - start >= 8192) return true;
  }
  return false;
}

export function indexSpecificFiles(projectRoot: string, files: Iterable<string>, options: { index?:GraphIndex; prepared?:Record<string,FileNode>; followImports?: number; paths?: Set<string>; preview?: boolean; fullParseFiles?: Set<string>; deferSave?: Set<string>; deadline?:number; onSourceSizeLimit?: () => void; onOmission?: (file:string,reason:IndexOmission) => void } = {}) {
  const root = path.resolve(projectRoot);
  const index = options.index ?? loadGraphIndex(root);
  const paths = options.paths ?? new Set(listWorkspaceFiles(root).knownFiles);
  const stats: SyncStats = { scanned: 0, updated: 0, removed: 0, durationMs: 0, stalePatterns: 0 };
  const start = performance.now();
  const visited = new Set<string>();
  const changed = new Set<string>();
  const omitted=new Map<string,IndexOmission>();
  function skip(file:string,reason:IndexOmission){
    omitted.set(file,reason); options.onOmission?.(file,reason);
    return undefined;
  }
  function visit(file: string) {
    const cached = index.files[file];
    if (!paths.has(file)) return;
    const abs = path.join(root, file);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat?.isFile()) return;
    if (stat.size > MAX_SOURCE_BYTES) { options.onSourceSizeLimit?.(); return skip(file,"source-size-limit"); }
    const preview = options.preview && !options.fullParseFiles?.has(file);
    const surfaceRevision = sourceSurfaceRevision(file);
    const reusable = cached && cached.sha256.startsWith(surfaceRevision) && (!cached.preview || preview);
    if (reusable && cached.mtimeMs === stat.mtimeMs) return cached;
    const bytes=fs.readFileSync(abs);
    if(bytes.includes(0) || !isUtf8(bytes))return skip(file,"encoding");
    const content=bytes.toString("utf8");
    const hash = surfaceRevision + sha256(content);
    if (reusable && cached.sha256 === hash) {
      cached.mtimeMs = stat.mtimeMs;
      return cached;
    }
    // Generated single-line JS occasionally ships without a .min.js suffix.
    if (/\.[cm]?jsx?$/i.test(file) && likelyMinified(content)) return skip(file,"minified");
    const parseStart = profileIndex ? performance.now() : 0;
    const prepared=preview ? options.prepared?.[file] : undefined;
    const parsed = prepared?.sha256===hash ? prepared : parseSourceFile(root, file, content, preview);
    if (profileIndex) console.error(JSON.stringify({graphProfile:"parse",file,start:parseStart,end:performance.now()}));
    changed.add(file);
    stats.updated++;
    return index.files[file] = { ...parsed, ...(preview ? { preview: true } : {}), path: file, sha256: hash, mtimeMs: stat.mtimeMs };
  }
  let frontier = new Set(files);
  for (let depth = 0; frontier.size; depth++) {
    const next = new Set<string>();
    for (const file of frontier) {
      if(options.deadline!==undefined && performance.now()>=options.deadline) break;
      if (visited.has(file)) continue;
      visited.add(file);
      stats.scanned++;
      let node;
      try { node = visit(file); } catch (error) {
        if(!["ENOENT","ENOTDIR"].includes((error as NodeJS.ErrnoException).code??""))skip(file,"unreadable");
      }
      if (!node && Object.hasOwn(index.files, file)) {
        delete index.files[file];
        changed.add(file);
        stats.removed++;
      }
      if (node && depth < (options.followImports ?? 0)) {
        for (const source of node.imports) {
          const target = resolveImport(file, source, paths,root);
          if (target) next.add(target);
        }
      }
    }
    frontier = next;
  }
  if (stats.updated || stats.removed) patchLookup(index,changed);
  if (options.deferSave) {
    for (const file of changed) options.deferSave.add(file);
  } else if (changed.size) {
    const saveStart = profileIndex ? performance.now() : 0;
    try { saveGraphIndex(root, index, changed); } catch { /* Keep read-only worktrees usable. */ }
    if (profileIndex) console.error(JSON.stringify({graphProfile:"save",start:saveStart,end:performance.now()}));
  }
  stats.omissions=countIndexOmissions(omitted.values());
  stats.durationMs = performance.now() - start;
  return { index, stats };
}

const aliasRevisions=new WeakMap<GraphIndex,string>();
function indexProvenance(index:GraphIndex):"cold"|"warm" {
  return scopes.has(index) || index.updatedAt!=="1970-01-01T00:00:00.000Z" ? "warm" : "cold";
}
function traceOmissions(trace:QueryTrace, found:Iterable<IndexOmission>, stats:SyncStats) {
  const combined=countIndexOmissions(found)??{};
  for(const [reason,count] of Object.entries(stats.omissions??{}) as [IndexOmission,number][])
    combined[reason]=(combined[reason]??0)+count;
  if(Object.keys(combined).length){stats.omissions=combined;trace.omissions=combined;}
}
function discoverScope(projectRoot: string, options: boolean | { scope?:string; guidePreview?:boolean; fullSync?: boolean; inventory?: ReturnType<typeof gitInventory>; dirty?: string[]; refresh?: boolean; checkout?:CheckoutContext } = {}) {
  const root = path.resolve(projectRoot);
  const index = loadGraphIndex(root);
  const requested=typeof options==="object"?options.scope:undefined;
  const previous = scopes.get(index);
  const force = options === true || (typeof options === "object" && options.fullSync);
  const refresh = typeof options === "object" && (options.refresh || options.inventory !== undefined || options.dirty !== undefined);
  if (!requested && !refresh && !force && previous && aliasRevisions.get(index)===refreshAliases(root) && performance.now() - previous.time < SYNC_TTL_MS &&
      (previous.scope.mode === "jit" ? currentJitScope(root, index, previous) : previous.scope.knownFiles.length <= 500)) {
    return { index, ...previous.scope, trace:{...previous.scope.trace,index:"warm" as const}, stats: { scanned: 0, updated: 0, removed: 0, durationMs: 0, stalePatterns: previous.stalePatterns, omissions:previous.scope.trace.omissions } };
  }
  const discoveredAt = Date.now();
  const provided = typeof options === "object" ? options.inventory : undefined;
  const inventory = provided === undefined ? (force ? gitInventory(root) : gitWorkspaceInventory(root)) : provided;
  const { aliasConfigs, knownFiles, tests, git, contracts, manifests, folders, sourceFolders, untracked, omissions } = listWorkspaceFiles(root, inventory);
  const trace:QueryTrace={
    checkout:(typeof options==="object" ? options.checkout : undefined) ?? inventoryCheckout(inventory) ?? (git ? checkoutAtRoot(root) : {kind:"no-git"}),
    index:requested ? "cold" : indexProvenance(index),
  };
  const revision=refreshAliases(root,aliasConfigs);
  if(aliasRevisions.get(index)!==revision){invalidateLookup(index);aliasRevisions.set(index,revision);}
  if(requested){
    const prefix=path.posix.normalize(requested.replaceAll("\\","/")).replace(/\/$/,"");
    if(prefix===".." || prefix.startsWith("../") || path.win32.isAbsolute(prefix))throw new Error("Scope must be inside the project");
    const inside=(file:string)=>prefix==="." || file===prefix || file.startsWith(prefix+"/");
    const local:GraphIndex={version:index.version,projectRoot:root,updatedAt:"",files:Object.create(null)};
    const {stats}=indexSpecificFiles(root,knownFiles.filter(inside),{index:local,paths:new Set(knownFiles),preview:typeof options==="object"&&options.guidePreview,followImports:1,deferSave:new Set()});
    traceOmissions(trace,[...omissions].filter(([file])=>inside(file)).map(([,reason])=>reason),stats);
    const paths=new Set(Object.keys(local.files));
    return {trace,git,index:local,paths,knownFiles:[...paths],sourceFolders:undefined,tests:tests.filter(f=>paths.has(f)),contracts:contracts.filter(inside),
      manifests:manifests.filter(inside),dirty:[],mode:"full" as const,stats};
  }
  const dirty = git && !force && knownFiles.length > 500 ? ((typeof options==="object" ? options.dirty : undefined) ?? inventory?.dirty ?? gitDirtyFilesSync(root, untracked)) : null;
  const scope: Scope = { trace, git, knownFiles, tests, manifests, contracts, sourceFolders, paths: new Set(knownFiles), mode: dirty === null ? "full" : "jit", dirty: dirty ?? [] };
  const guide = loadArchGuide(root);
  const patterns = new Set(guide.patterns.map(p => p.entry.split("#")[0]));
  const indexed=scope.mode==="full"?Object.keys(index.files).filter(f=>!scope.paths.has(f)):Object.keys(index.files).filter(file=>{
    const time=existingBackend()?.storedMtime(index,file);
    return time===undefined || !scope.paths.has(file) || fs.statSync(path.join(root,file),{throwIfNoEntry:false})?.mtimeMs!==time;
  });
  const db=existingBackend();
  const sources=scope.mode==="jit"?[...scope.dirty,...patterns]:db?.isSqlIndex(index)?knownFiles.filter(file=>{
    const mtime=db.storedMtime(index,file);
    return mtime===undefined || mtime!==fs.lstatSync(path.join(root,file),{throwIfNoEntry:false})?.mtimeMs;
  }):knownFiles;
  const files = [...indexed,...sources];
  const { stats } = indexSpecificFiles(root, files, { index, paths: scope.paths, preview: scope.mode === "jit", fullParseFiles: patterns });
  traceOmissions(trace,omissions.values(),stats);
  stats.stalePatterns = reconcilePatternsWithIndex(root, index, guide);
  scopes.set(index, { scope, discoveredAt, folders, time: performance.now(), stalePatterns: stats.stalePatterns });
  return { index, ...scope, stats };
}


export function cachedScope(root:string){
  const index=loadGraphIndex(root);
  const knownFiles=Object.keys(index.files);
  const previous=scopes.get(index)?.scope;
  const inventory=previous??listWorkspaceFiles(root,{files:knownFiles,untracked:[]});
  const trace:QueryTrace={checkout:checkoutAtRoot(root),index:indexProvenance(index),partialReasons:["scope-unavailable"]};
  return {trace,git:false,index,knownFiles,sourceFolders:undefined,paths:new Set(knownFiles),dirty:[] as string[],tests:inventory.tests,
    contracts:inventory.contracts,manifests:inventory.manifests,mode:"full" as const,degraded:true,
    stats:{scanned:0,updated:0,removed:0,durationMs:0,stalePatterns:0,omissions:undefined}};
}
export function syncGraphIndex(root:string,options?:Parameters<typeof discoverScope>[1]){
  try{return {...discoverScope(root,options),degraded:false};}
  catch(error){
    if(!(error instanceof GitScopeError))throw error;
    const cached=cachedScope(root);
    const checkout=typeof options==="object" ? options.checkout??cached.trace.checkout : cached.trace.checkout;
    const reason=gitPartialReason(error);
    if(typeof options==="object" && options.scope){
      const scoped=discoverScope(root,{scope:options.scope,inventory:{files:cached.knownFiles,untracked:[]},dirty:[],checkout});
      return {...scoped,trace:mergeTrace(scoped.trace,undefined,reason),degraded:true};
    }
    return {...cached,trace:{...cached.trace,checkout,partialReasons:[reason]}};
  }
}

// Standalone synchronous symbol queries use the same path-only scope as the
// extension. Preserve untracked import targets even when they omit the symbol.
export function syncSymbolIndex(root:string){
  const tracked=coldTrackedPaths(root);
  if(tracked){
    const untracked=gitPathsSync(root,["ls-files","--others","--exclude-standard","-z","--","."]);
    if(untracked)return syncGraphIndex(root,{inventory:{files:tracked.concat(untracked),untracked},dirty:[]});
  }
  return syncGraphIndex(root);
}
