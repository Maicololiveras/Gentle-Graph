export type SymbolKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "const"
  | "method"
  | "struct"
  | "trait" | "record" | "enum" | "property" | "event";

export interface SourceSite {
  qualified?: string;
  target: string;
  role: "Execute" | "CanExecute" | "Binding" | "Test call" | "Call";
  line: number;
  text?: string;
}

export interface CodeSymbol {
  sites?: SourceSite[];
  localCallees?: string[];
  importCallees?: string[];
  qualifiedCalls?: string[];
  id: string;
  name: string;
  kind: SymbolKind;
  file: string;
  line: number;
  endLine: number;
  exported: boolean;
  signature: string;
  calls: string[];
  contracts?: string[];
  implementationName?: string;
  reuseTag?: string;
  domainTag?: string;
  boundaryTag?: string;
}

export interface FileNode {
  namespace?: string;
  dataContexts?: string[];
  preview?: boolean;
  path: string;
  language: string;
  mtimeMs: number;
  sha256: string;
  imports: string[];
  exports: string[];
  symbols: CodeSymbol[];
}

export interface GraphIndex {
  version: number;
  projectRoot: string;
  updatedAt: string;
  files: Record<string, FileNode>;
}

export interface PatternEntry {
  id: string;
  domain: string;
  entry: string;
  guidance: string;
  files: string[];
  updatedAt: string;
  stale?: boolean;
  staleReason?: string;
}

export interface ArchGuideStore {
  rules?: string[];
  boundaries?: string[];
  version: number;
  patterns: PatternEntry[];
}

export type IndexOmission = "generated" | "minified" | "source-size-limit" | "unsupported-extension" | "encoding" | "unreadable";
export type IndexOmissions = Partial<Record<IndexOmission, number>>;

export interface SyncStats {
  omissions?: IndexOmissions;
  scanned: number;
  updated: number;
  removed: number;
  durationMs: number;
  stalePatterns: number;
}

export interface SymbolRef {
  name: string;
  file?: string;
  line?: number;
  hop: number;
}

export type CheckoutDirty = "clean" | "dirty" | "unknown";
export type CheckoutContext =
  | {kind:"branch"; branch:string; head:string; dirty:CheckoutDirty}
  | {kind:"detached"; head:string; dirty:CheckoutDirty}
  | {kind:"unborn"; branch?:string; dirty:CheckoutDirty}
  | {kind:"no-git" | "unknown"};

export type QueryPartialReason =
  | "deadline" | "candidate-limit" | "source-size-limit" | "git-error" | "git-timeout" | "scope-unavailable" | "worker-error";
export interface QueryTrace {
  checkout?: CheckoutContext;
  index?: "cold" | "warm";
  cacheHit?: boolean;
  partialReasons?: QueryPartialReason[];
  /** Observed exclusions, not an estimate of unvisited files. */
  omissions?: IndexOmissions;
}

export type CallLink = {caller:string; file:string; callee:string} & (
  | {evidence:"resolved"; line:number; targetFile:string}
  | {evidence:"inferred"; line?:never; targetFile?:string}
);
export interface QueryRelationships {
  /** Each path is ordered from the outer caller to the queried operation. */
  paths: CallLink[][];
  context: {kind:"import" | "binding" | "file-level"; file:string; name?:string; line?:number}[];
}

export interface InspectResult {
  trace?: QueryTrace;
  relationships?: QueryRelationships;
  literalReference?: {name:string; line:number};
  implementations?: SymbolRef[];
  alternatives?: string[];
  evidence?: (SourceSite & { file: string; via?: string[] })[];
  symbol: CodeSymbol;
  snippet: string;
  callees: SymbolRef[];
  callers: SymbolRef[];
}

export interface ImpactResult {
  trace?: QueryTrace;
  relationships?: QueryRelationships;
  coChanged?: string;
  partial?: boolean;
  alternatives?: string[];
  dependencyTests?: string[];
  namedTests?: string[];
  target: string;
  directCallers: SymbolRef[];
  transitiveCallers: SymbolRef[];
  affectedFiles: string[];
  relatedTests: string[];
  affectedPatterns: PatternEntry[];
}

export interface GuideRange { symbol:string; start:number; end:number }
export interface GuideSource extends GuideRange { file:string; associatedTest?:string; testRange?:GuideRange }
export interface ModuleRecommendation {
  range?: GuideRange;
  testRange?: GuideRange;
  coordinate?: string;
  caller?: string;
  associatedTest?: string;
  file: string;
  score: number;
  exports: string[];
  reuseNotes: string[];
  boundaries: string[];
}

export interface GuideRecommendation {
  trace?: QueryTrace;
  coChanged?: string;
  example?: string;
  subgraph?: InspectResult[];
  architecture?: string;
  boundaries?: string[];
  slice?: string;
  intent: string;
  projectRoot: string;
  recommendedModules: ModuleRecommendation[];
  matchingPatterns: PatternEntry[];
  relevantDocs: string[];
  docSections?: string[];
  suggestedPath: string[];
  stalePatternsWarning: string[];
}

export interface GraphStatus {
  omissions?: IndexOmissions;
  projectRoot: string;
  indexedFiles: number;
  totalSymbols: number;
  registeredPatterns: number;
  stalePatterns: number;
  updatedAt: string;
}
