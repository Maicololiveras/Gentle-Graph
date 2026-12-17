import type {QueryReply} from "../lib/gentle-graph/query-session.ts";
import type {GraphTool} from "../lib/gentle-graph/telemetry.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import path from "node:path";
import { Type } from "typebox";
import { appendSystemPromptOnce } from "../lib/append-system-prompt.ts";
import { activeShellConfigHome, installSubagentOverlay } from "../lib/subagent-overlay.mjs";
import { formatDetailedImpact, formatDetailedInspect, formatPackedGuide, formatPattern, formatQueryTrace, guideRead } from "../lib/gentle-graph/format.ts";

const GRAPH_PROMPT_HINT = "Known range: read directly. Otherwise locate with graph_guide(intent), read offset/limit, reuse existing code.";

// Only shorten a complete, repeated answer still visible in this turn.
export function repeatGuide(session: ExtensionContext["sessionManager"], root: string, reply: QueryReply, text: string) {
  const owner = reply.publication?.sources[0];
  if (!reply.cacheHit || reply.partial || !reply.trace || !owner || !session?.getLeafId || !session.getEntry) return text;
  const trace = formatQueryTrace(reply.trace);
  const summary = [trace, "Same guide. Reuse the previous results.", guideRead(owner)].join("\n");
  if (summary.length >= text.length || !text.includes(guideRead(owner))) return text;
  const cold = text.replace(trace, () => formatQueryTrace({...reply.trace, cacheHit:false}));
  let id = session.getLeafId();
  for (let i = 0; id && i < 12; i++) {
    const entry = session.getEntry(id);
    if (entry?.type !== "message" || entry.message.role === "user") break;
    id = entry.parentId;
    const message = entry.message;
    if (message.role !== "toolResult" || message.toolName !== "graph_guide" || message.isError) continue;
    const details = message.details as {gentleGraph?: {worktreeRoot?: string}};
    if (details?.gentleGraph?.worktreeRoot !== path.resolve(root)) continue;
    const previous = message.content?.[0];
    if (previous?.type === "text" && (previous.text === text || previous.text === cold)) return summary;
  }
  return text;
}

export function graphHint(selected: readonly string[] = []) {
  const hints:string[] = [];
  if(selected.includes("graph_guide")) hints.push(selected.includes("read") ? GRAPH_PROMPT_HINT : "Use graph_guide to locate relevant code.");
  if(selected.includes("codemode")){
    for(const name of ["graph_inspect","graph_impact","graph_register_pattern"])
      if(selected.includes(name)) hints.push("Use tools."+name+" via codemode.");
  } else {
    if(selected.includes("graph_inspect"))hints.push("Inspect symbols with graph_inspect.");
    if(selected.includes("graph_impact"))hints.push("Trace dependencies with graph_impact.");
    if(selected.includes("graph_register_pattern"))hints.push("Record reusable helpers with graph_register_pattern.");
  }
  return hints.join(" ");
}

function resolveRoot(explicitRoot?: string, ctxCwd?: string): string {
	return explicitRoot || ctxCwd || process.env.GENTLE_WORKTREE_ROOT || process.cwd();
}

const GuideParams = Type.Object({
	intent: Type.String({ description: "What you want to locate, change, or implement (feature, symbol, HTTP route, or bug symptom)." }),
  scope: Type.Optional(Type.String({ description: "Optional project-relative subdirectory to narrow indexing and ranking (e.g. 'packages/api')." })),
	includeSnippets: Type.Optional(Type.Boolean({ description: "Include compact symbol subgraph and code snippets (expands output budget to 3,000 chars)." })),
	projectRoot: Type.Optional(Type.String({ description: "Optional absolute path to the target project or git worktree root." })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Maximum candidate modules to rank (1-20, default 5)." })),
});

const InspectParams = Type.Object({
	symbol: Type.String({ description: "Symbol name or disambiguated 'relative/path.ts#symbolName' identifier." }),
	depth: Type.Optional(Type.Integer({ minimum: 1, maximum: 3, description: "Call-graph traversal depth (1-3, default 1)." })),
	projectRoot: Type.Optional(Type.String({ description: "Optional absolute path to the target project or git worktree root." })),
});

const ImpactParams = Type.Object({
	target: Type.String({ description: "Symbol name, 'relative/path.ts#symbolName', or project-relative file path to analyze." }),
  scope: Type.Optional(Type.String({ description: "Optional project-relative subdirectory to scope impact analysis." })),
	projectRoot: Type.Optional(Type.String({ description: "Optional absolute path to the target project or git worktree root." })),
});

const RegisterPatternParams = Type.Object({
	domain: Type.String({ description: "Short domain or area name (e.g. 'auth', 'billing', 'api')." }),
	entry: Type.String({ description: "Canonical file or 'file#symbol' entry point to reuse (e.g. 'src/auth.ts#verifyToken')." }),
	guidance: Type.String({ description: "Concise rule explaining when and how agents must reuse this entry point." }),
	files: Type.Optional(Type.Array(Type.String(), { description: "Optional related project-relative file paths covered by this pattern." })),
	projectRoot: Type.Optional(Type.String({ description: "Optional absolute path to the target project or git worktree root." })),
});

export function graphLoadout(name:string){
  return {prepareLoadout(loadout:{declared:readonly (string|{name:string})[]}){
    const names=loadout.declared.map(tool=>typeof tool==="string"?tool:tool.name);
    if(names.includes("codemode") && names.includes(name))return {hiddenDeclarations:[name]};
  }};
}

export default function gentleGraphExtension(pi: ExtensionAPI) {
  pi.on("session_start", () => {
    if (process.env.GENTLE_PI_AGENTS_CHILD === "1") return;
    try {
      const configHome = activeShellConfigHome(pi.getAllTools());
      if (configHome) installSubagentOverlay({configHome, automatic:true});
    } catch (error) {
      console.warn("Gentle Graph could not configure subagent tools:", error instanceof Error ? error.message : String(error));
    }
  });
  let storeLoaded = false;
  let sessionModule: Promise<typeof import("../lib/gentle-graph/query-session.ts")> | undefined;
  let telemetryModule: Promise<{queryEvent: typeof import("../lib/gentle-graph/telemetry.ts").queryEvent; writer: ReturnType<typeof import("../lib/gentle-graph/telemetry.ts").telemetryWriter>}> | undefined;
  const loadSession = () => (sessionModule ??= import("../lib/gentle-graph/query-session.ts"));
  const loadTelemetry = () => (telemetryModule ??= import("../lib/gentle-graph/telemetry.ts").then(m => ({queryEvent: m.queryEvent, writer: m.telemetryWriter()})));
  const routes = new Map<string, {name:string; via:boolean | null}>();
  pi.on("tool_execution_start", event => {
    const parent = event.parentToolCallId ? routes.get(event.parentToolCallId) : undefined;
    const via = event.parentToolCallId ? (parent ? parent.name === "codemode" || parent.via : null) : false;
    routes.set(event.toolCallId,{name:event.toolName,via});
  });
  pi.on("tool_execution_end", event => { routes.delete(event.toolCallId); });

  function displayText(tool:GraphTool,reply:QueryReply):string {
    const {result,trace}=reply;
    if(tool==="graph_inspect" && Array.isArray(result))return formatDetailedInspect(result,trace);
    if(tool==="graph_impact" && result && "target" in result)return formatDetailedImpact(result,trace);
    return reply.text;
  }

  async function timedQuery(id:string, tool:GraphTool, root:string, sessionId:string | undefined, query:() => Promise<QueryReply>) {
    const start = performance.now();
    const via = routes.get(id)?.via ?? null;
    const {queryEvent, writer} = await loadTelemetry();
    try {
      const reply = await query();
      const text=displayText(tool,reply);
      const event = queryEvent(tool,id,root,sessionId,via,performance.now()-start,{...reply,text});
      writer.record(event);
      return {content:[{type:"text" as const,text}],details:{gentleGraph:event}};
    } catch (error) {
      writer.record(queryEvent(tool,id,root,sessionId,via,performance.now()-start,undefined,
        error instanceof Error ? error.name : "Error"));
      throw error;
    }
  }

	pi.registerTool({
		name: "graph_guide",
		label: "Gentle Graph guide",
		description: "PRIMARY EXPLORATION TOOL — call FIRST before grep/read when locating code, callers, or tests. Returns exact paths, L<start>-<end> ranges, callers, architecture, and tests in ~300 chars.",
		parameters: GuideParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { intent, scope, projectRoot, limit, includeSnippets } = params as {
				intent: string; scope?:string;
				projectRoot?: string;
				limit?: number;
				includeSnippets?: boolean;
			};
			const root = resolveRoot(projectRoot,ctx?.cwd);
			return timedQuery(_toolCallId, "graph_guide", root, ctx?.sessionManager?.getSessionId?.(), async () => {
      const {sessionQueryDetails}=await loadSession();
      const reply=await sessionQueryDetails({kind:"guide",term:intent,root,scope, limit, includeSnippets},_signal);
      const budget=includeSnippets ? 3000 : 1199;
      if(!reply.trace)return reply;
      if(process.env.GENTLE_PI_AGENTS_CHILD==="1" && reply.publication){
        const {packTracedGuideEvidence}=await import("../lib/gentle-graph/task-evidence.ts");
        return {...reply,text:await packTracedGuideEvidence(root,reply.text,reply.publication,reply.trace,budget)};
      }
      const text = formatPackedGuide(reply.text,reply.text,reply.publication,reply.trace,budget);
      return {...reply,text:repeatGuide(ctx?.sessionManager,root,reply,text)};
      });
		},
	});

	pi.registerTool({
		name: "graph_inspect",
        ...graphLoadout("graph_inspect"),
		label: "Gentle Graph inspect",
		description: "Inspect a specific symbol's signature, bounded source snippet, callers, callees, and implementations. Use after graph_guide when you need exact call-graph edges.",
		parameters: InspectParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { symbol, depth, projectRoot } = params as {
				symbol: string;
				depth?: number;
				projectRoot?: string;
			};
			const root = resolveRoot(projectRoot,ctx?.cwd);
			return timedQuery(_toolCallId, "graph_inspect", root, ctx?.sessionManager?.getSessionId?.(), async () => (await loadSession()).sessionQueryDetails({kind:"inspect",term:symbol,root, depth},_signal));
		},
	});

	pi.registerTool({
		name: "graph_impact",
        ...graphLoadout("graph_impact"),
		label: "Gentle Graph impact",
		description: "Blast-radius analysis before editing a symbol or file: lists direct/indirect callers, dependent files, affected patterns, and related tests.",
		parameters: ImpactParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { target, scope, projectRoot } = params as { target: string; scope?:string; projectRoot?: string };
			const root = resolveRoot(projectRoot,ctx?.cwd);
			return timedQuery(_toolCallId, "graph_impact", root, ctx?.sessionManager?.getSessionId?.(), async () => (await loadSession()).sessionQueryDetails({kind:"impact",term:target,scope,root},_signal));
		},
	});

	pi.registerTool({
		name: "graph_register_pattern",
		...graphLoadout("graph_register_pattern"),
		label: "Gentle Graph register pattern",
		description: "Record a confirmed reusable helper, boundary, or architectural pattern in .gentle-graph/guide.json so future turns reuse it instead of duplicating code.",
		parameters: RegisterPatternParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { domain, entry, guidance, files, projectRoot } = params as {
				domain: string;
				entry: string;
				guidance: string;
				files?: string[];
				projectRoot?: string;
			};
			const root = resolveRoot(projectRoot,ctx?.cwd);
			return timedQuery(_toolCallId, "graph_register_pattern", root, ctx?.sessionManager?.getSessionId?.(),async () => {
        const start = performance.now();
        const {graphRegisterPattern} = await import("../lib/gentle-graph/index.ts");
        storeLoaded = true;
        const text = formatPattern(graphRegisterPattern(domain,entry,guidance,files??[],root));
        const workMs = performance.now() - start;
        return {text, mode:"register", cacheHit:null, indexed:0, partial:false, engineMs:workMs, bootMs:0, workMs};
      });
		},
	});

  pi.registerTool({
    name:"graph_guard_diff",
    label:"Gentle Graph diff guard",
    description:"Check worktree edits for architectural findings and map changed symbols to callers, public contracts, and relevant test ranges without running tests. Optional paths select exact project-relative files using /.",
    parameters:Type.Object({
      projectRoot:Type.Optional(Type.String({ description: "Optional absolute path to the target project or git worktree root." })),
      paths:Type.Optional(Type.Array(Type.String(), { description: "Optional exact project-relative file paths (using '/') to check instead of the full diff." }))
    }),
    prepareLoadout(loadout){
      const role=process.env.GENTLE_GRAPH_ACTOR_ROLE;
      // The verify overlay selects the guard even when the host omits a role label.
      if(process.env.GENTLE_PI_AGENTS_CHILD==="1" && (!role || role==="verify" || role==="gentle-ai-verify"))
        return graphLoadout("graph_guard_diff").prepareLoadout(loadout);
      return {hiddenDeclarations:["graph_guard_diff"]};
    },
    async execute(id,params,_signal,_update,ctx){
      const root=resolveRoot((params as {projectRoot?:string}).projectRoot,ctx?.cwd);
      return timedQuery(id,"graph_guard_diff",root,ctx?.sessionManager?.getSessionId?.(),async()=>{
        const start=performance.now();
        const {guardDiff}=await import("../lib/gentle-graph/diff-guard.ts");
        storeLoaded = true;
        const {text,partial,reviewedCount}=guardDiff(root,(params as {paths?:string[]}).paths);
        const workMs=performance.now()-start;
        return {text,mode:"diff",partial,cacheHit:null,indexed:reviewedCount,engineMs:workMs,bootMs:0,workMs};
      });
    }
  });

	pi.on("before_agent_start", async (event,ctx) => {
		const options=event.systemPromptOptions;
        const {selectedTools}=options??{};
        if(selectedTools?.includes("graph_guard_diff"))appendSystemPromptOnce(options,"tools.graph_guard_diff({paths}) for known task files, otherwise tools.graph_guard_diff({})");
        const prompt = "prompt" in event && typeof event.prompt === "string" ? event.prompt : "";
        if(process.env.GENTLE_PI_AGENTS_CHILD==="1" && selectedTools?.includes("read") && prompt.includes("GG-EVIDENCE/1 ")){
          const {receiveEvidence}=await import("../lib/gentle-graph/task-evidence.ts");
          const received=receiveEvidence(ctx.cwd,prompt);
          if(received){
            appendSystemPromptOnce(options,received);
            if(/^Use read /m.test(received) && !/^Revalidate /m.test(received))return;
          }
        }
        const hint=graphHint(selectedTools);
        if(hint)appendSystemPromptOnce(options,hint);
		return undefined;
	});

	pi.on("session_shutdown", async () => {
		if (sessionModule) await (await sessionModule).closeQuerySessions();
        if (telemetryModule) await (await telemetryModule).writer.close();
        routes.clear();
		if (storeLoaded) (await import("../lib/gentle-graph/store.ts")).clearMemoryCache();
	});
}
