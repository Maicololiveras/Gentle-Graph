#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {setImmediate as nextTurn} from "node:timers/promises";
import type { QueryReply } from "../lib/gentle-graph/query-session.ts";
import type { GraphTool } from "../lib/gentle-graph/telemetry.ts";

interface Schema {
  type: string;
  description?: string;
  minimum?: number;
  maximum?: number;
  items?: Schema;
  required?: string[];
  properties?: Record<string, Schema>;
}

type ToolArgs = {
  intent: string;
  symbol: string;
  target: string;
  domain: string;
  entry: string;
  guidance: string;
  scope?: string;
  includeSnippets?: boolean;
  limit?: number;
  depth?: number;
  files?: string[];
  paths?: string[];
  projectRoot?: string;
};

interface Message {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown; protocolVersion?: string; requestId?: unknown };
}

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2024-11-05"];
const VERSION: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const SESSION_ID = randomUUID();
const projectRoot: Schema = { type: "string", description: "Optional absolute path to the target project or git worktree root." };

const TOOLS: { name: GraphTool; description: string; inputSchema: Schema }[] = [
  {
    name: "graph_guide",
    description: "PRIMARY EXPLORATION TOOL — call FIRST before grep/read when locating code, callers, or tests. Returns exact paths, L<start>-<end> ranges, callers, architecture, and tests in ~300 chars.",
    inputSchema: {
      type: "object",
      required: ["intent"],
      properties: {
        intent: { type: "string", description: "What you want to locate, change, or implement (feature, symbol, HTTP route, or bug symptom)." },
        scope: { type: "string", description: "Optional project-relative subdirectory to narrow indexing and ranking (e.g. 'packages/api')." },
        includeSnippets: { type: "boolean", description: "Include compact symbol subgraph and code snippets (expands output budget to 3,000 chars)." },
        projectRoot,
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum candidate modules to rank (1-20, default 5)." }
      }
    }
  },
  {
    name: "graph_inspect",
    description: "Inspect a specific symbol's signature, bounded source snippet, callers, callees, and implementations. Use after graph_guide when you need exact call-graph edges.",
    inputSchema: {
      type: "object",
      required: ["symbol"],
      properties: {
        symbol: { type: "string", description: "Symbol name or disambiguated 'relative/path.ts#symbolName' identifier." },
        depth: { type: "integer", minimum: 1, maximum: 3, description: "Call-graph traversal depth (1-3, default 1)." },
        projectRoot
      }
    }
  },
  {
    name: "graph_impact",
    description: "Blast-radius analysis before editing a symbol or file: lists direct/indirect callers, dependent files, affected patterns, and related tests.",
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        target: { type: "string", description: "Symbol name, 'relative/path.ts#symbolName', or project-relative file path to analyze." },
        scope: { type: "string", description: "Optional project-relative subdirectory to scope impact analysis." },
        projectRoot
      }
    }
  },
  {
    name: "graph_register_pattern",
    description: "Record a confirmed reusable helper, boundary, or architectural pattern in .gentle-graph/guide.json so future turns reuse it instead of duplicating code.",
    inputSchema: {
      type: "object",
      required: ["domain", "entry", "guidance"],
      properties: {
        domain: { type: "string", description: "Short domain or area name (e.g. 'auth', 'billing', 'api')." },
        entry: { type: "string", description: "Canonical file or 'file#symbol' entry point to reuse (e.g. 'src/auth.ts#verifyToken')." },
        guidance: { type: "string", description: "Concise rule explaining when and how agents must reuse this entry point." },
        files: { type: "array", items: { type: "string" }, description: "Optional related project-relative file paths covered by this pattern." },
        projectRoot
      }
    }
  },
  {
    name: "graph_guard_diff",
    description: "Check worktree edits for architectural findings and map changed symbols to callers, public contracts, and relevant test ranges without running tests. Optional paths select exact project-relative files using /.",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, description: "Optional exact project-relative file paths (using '/') to check instead of the full diff." },
        projectRoot
      }
    }
  }
];

async function importEngine() {
  const [session, telemetry, format] = await Promise.all([
    import("../lib/gentle-graph/query-session.ts"),
    import("../lib/gentle-graph/telemetry.ts"),
    import("../lib/gentle-graph/format.ts")
  ]);
  return { ...session, ...format, queryEvent: telemetry.queryEvent, writer: telemetry.telemetryWriter() };
}

type Engine = Awaited<ReturnType<typeof importEngine>>;
let engine: Promise<Engine> | undefined;
const cancels = new Map<unknown, AbortController>();

function matches(schema: Schema, value: unknown): boolean {
  if (schema.type === "array") return Array.isArray(value) && value.every(item => matches(schema.items!, item));
  if (schema.type === "integer") return Number.isInteger(value) && (value as number) >= schema.minimum! && (value as number) <= schema.maximum!;
  return typeof value === schema.type;
}

function expected(schema: Schema): string {
  if (schema.type === "array") return "an array of " + schema.items!.type + "s";
  if (schema.type === "integer") return "an integer from " + schema.minimum + " to " + schema.maximum;
  return "a " + schema.type;
}

function readArguments(schema: Schema, input: unknown): ToolArgs {
  const args = (input ?? {}) as Record<string, unknown>;
  const values: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(schema.properties!)) {
    let value = args[key];
    if (value === null || value === undefined) continue;
    if (property.type === "integer" && typeof value === "string" && value.trim() !== "") value = Number(value);
    if (property.type === "array" && !Array.isArray(value)) value = [value];
    if (!matches(property, value)) throw new Error(key + " must be " + expected(property));
    values[key] = value;
  }
  for (const key of schema.required ?? []) if (!(key in values)) throw new Error(key + " is required");
  return values as ToolArgs;
}

function displayText(graph: Engine, tool: GraphTool, reply: QueryReply): string {
  const { result, trace } = reply;
  if (tool === "graph_inspect" && Array.isArray(result)) return graph.formatDetailedInspect(result, trace);
  if (tool === "graph_impact" && result && "target" in result) return graph.formatDetailedImpact(result, trace);
  return reply.text;
}

async function query(graph: Engine, tool: GraphTool, args: ToolArgs, root: string, signal: AbortSignal): Promise<QueryReply> {
  if (tool === "graph_guide") {
    const reply = await graph.sessionQueryDetails({ kind: "guide", term: args.intent, root, scope: args.scope, limit: args.limit, includeSnippets: args.includeSnippets }, signal);
    if (!reply.trace) return reply;
    return { ...reply, text: graph.formatPackedGuide(reply.text, reply.text, reply.publication, reply.trace, args.includeSnippets ? 3000 : 1199) };
  }
  if (tool === "graph_inspect") return graph.sessionQueryDetails({ kind: "inspect", term: args.symbol, root, depth: args.depth }, signal);
  if (tool === "graph_impact") return graph.sessionQueryDetails({ kind: "impact", term: args.target, scope: args.scope, root }, signal);
  if (tool === "graph_register_pattern") {
    const { graphRegisterPattern } = await import("../lib/gentle-graph/index.ts");
    // Let queued stdin cancellations run before the synchronous write.
    await nextTurn();
    signal.throwIfAborted();
    const start = performance.now();
    const text = graph.formatPattern(graphRegisterPattern(args.domain, args.entry, args.guidance, args.files ?? [], root));
    const workMs = performance.now() - start;
    return { text, mode: "register", cacheHit: null, indexed: 0, partial: false, engineMs: workMs, bootMs: 0, workMs };
  }
  const start = performance.now();
  const { guardDiff } = await import("../lib/gentle-graph/diff-guard.ts");
  signal.throwIfAborted();
  const { text, partial, reviewedCount } = guardDiff(root, args.paths);
  const workMs = performance.now() - start;
  return { text, mode: "diff", partial, cacheHit: null, indexed: reviewedCount, engineMs: workMs, bootMs: 0, workMs };
}

async function callTool(id: unknown, params: Message["params"]) {
  const tool = TOOLS.find(candidate => candidate.name === params?.name);
  if (!tool) return failure(id, -32602, "Unknown tool: " + params?.name);
  const input = params.arguments;
  if (input !== undefined && input !== null && (typeof input !== "object" || Array.isArray(input))) return failure(id, -32602, "Invalid arguments for " + tool.name + ": arguments must be an object");
  let args: ToolArgs;
  try {
    args = readArguments(tool.inputSchema, input);
  } catch (error) {
    return success(id, { content: [{ type: "text", text: "Invalid arguments for " + tool.name + ": " + (error as Error).message }], isError: true });
  }
  const root: string = args.projectRoot || process.env.GENTLE_WORKTREE_ROOT || process.cwd();
  const controller = new AbortController();
  cancels.set(id, controller);
  try {
    const graph = await (engine ??= importEngine());
    const callId = "mcp:" + JSON.stringify(id);
    const start = performance.now();
    try {
      const reply = await query(graph, tool.name, args, root, controller.signal);
      controller.signal.throwIfAborted();
      const text = displayText(graph, tool.name, reply);
      graph.writer.record(graph.queryEvent(tool.name, callId, root, SESSION_ID, null, performance.now() - start, { ...reply, text }));
      return success(id, { content: [{ type: "text", text }] });
    } catch (error) {
      graph.writer.record(graph.queryEvent(tool.name, callId, root, SESSION_ID, null, performance.now() - start, undefined, error instanceof Error ? error.name : "Error"));
      if (controller.signal.aborted) return undefined;
      return success(id, { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true });
    }
  } finally {
    cancels.delete(id);
  }
}

function success(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function failure(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function handle(line: string) {
  let message: Message;
  try {
    message = JSON.parse(line);
  } catch {
    return failure(null, -32700, "Parse error");
  }
  if (!message || typeof message !== "object" || Array.isArray(message)) return failure(null, -32600, "Invalid Request");
  const validId = typeof message.id === "string" || Number.isInteger(message.id);
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || ("id" in message && !validId)) return failure(validId ? message.id : null, -32600, "Invalid Request");
  if (!("id" in message)) {
    if (message.method === "notifications/cancelled") cancels.get(message.params?.requestId)?.abort();
    return undefined;
  }
  const { id, method, params } = message;
  try {
    switch (method) {
      case "initialize": return success(id, {
        protocolVersion: PROTOCOL_VERSIONS.find(version => version <= params?.protocolVersion) ?? PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "gentle-graph", version: VERSION }
      });
      case "ping": return success(id, {});
      case "tools/list": return success(id, { tools: TOOLS });
      case "tools/call": return await callTool(id, params);
      default: return failure(id, -32601, "Method not found: " + method);
    }
  } catch (error) {
    return failure(id, -32603, error instanceof Error ? error.message : String(error));
  }
}

const inFlight = new Set<Promise<void>>();
process.stdout.on("error", () => {});

function receive(line: string) {
  if (!line.trim()) return;
  const task: Promise<void> = handle(line)
    .then(reply => { if (reply) process.stdout.write(JSON.stringify(reply) + "\n"); })
    .finally(() => inFlight.delete(task));
  inFlight.add(task);
}

let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  const lines = chunk.split(/\r?\n/);
  lines[0] = buffered + lines[0];
  buffered = lines.pop()!;
  for (const line of lines) receive(line);
});
process.stdin.once("end", async () => {
  receive(buffered);
  await Promise.allSettled(inFlight);
  const graph = await engine?.catch(() => undefined);
  if (!graph) return;
  await graph.closeQuerySessions();
  await graph.writer.close();
});
