import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { closeQuerySessions } from "../lib/gentle-graph/query-session.ts";
import { clearMemoryCache } from "../lib/gentle-graph/store.ts";

delete process.env.GENTLE_PI_AGENTS_CHILD;
delete process.env.GENTLE_WORKTREE_ROOT;

const SERVER = fileURLToPath(new URL("../bin/gentle-graph-mcp.ts", import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const SOURCES: Record<string, string> = {
  ".gitignore": ".gentle-graph/\n",
  "src/math.ts": "export function addNumbers(a: number, b: number) {\n  return a + b;\n}\n",
  "src/invoice.ts": 'import { addNumbers } from "./math";\n\nexport function invoiceTotal(lines: number[]) {\n  let total = 0;\n  for (const line of lines) total = addNumbers(total, line);\n  return total;\n}\n',
  "tests/math.test.ts": 'import { addNumbers } from "../src/math";\n\naddNumbers(1, 2);\n'
};

const BILLING: Record<string, string> = {
  ...SOURCES,
  "src/order.ts": 'import { invoiceTotal } from "./invoice";\n\nexport function orderTotal(invoices: number[][]) {\n  let total = 0;\n  for (const lines of invoices) total += invoiceTotal(lines);\n  return total;\n}\n',
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
    `src/billing/invoice-total-${i}.ts`,
    `import { addNumbers } from "../math";\n\nexport function invoiceTotal${i}(invoiceLineAmountsInCents: number[], fixedProcessingFeeInCents: number) {\n  let runningTotalInCents = fixedProcessingFeeInCents;\n  for (const invoiceLineAmountInCents of invoiceLineAmountsInCents) {\n    runningTotalInCents = addNumbers(runningTotalInCents, invoiceLineAmountInCents);\n  }\n  const roundedTotalInCents = Math.round(runningTotalInCents * 100) / 100;\n  const totalWithSalesTaxInCents = addNumbers(roundedTotalInCents, roundedTotalInCents * 0.19);\n  return totalWithSalesTaxInCents > 1000 ? totalWithSalesTaxInCents * 0.95 : totalWithSalesTaxInCents;\n}\n`
  ]))
};

function createSandbox(t: TestContext) {
  const roots: string[] = [];
  const children: ChildProcess[] = [];
  t.after(async () => {
    await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(child => new Promise(resolve => {
      child.once("close", resolve);
      child.kill();
    })));
    await closeQuerySessions();
    for (const root of roots) {
      clearMemoryCache(root);
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  return { roots, children };
}

type Sandbox = ReturnType<typeof createSandbox>;

function git(root: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=Graph Test", "-c", "user.email=test@example.invalid", ...args], { cwd: root, stdio: "pipe", windowsHide: true });
}

function tempDir(sandbox: Sandbox) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gentle-graph-mcp-"));
  sandbox.roots.push(dir);
  return dir;
}

function project(sandbox: Sandbox, sources = SOURCES) {
  const root = tempDir(sandbox);
  for (const [file, source] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  return root;
}

function locks(root: string) {
  const dir = path.join(root, ".gentle-graph");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(file => file.endsWith(".lock") || file.endsWith(".lock.reap"));
}

function extensionTools(): Promise<Map<string, any>> {
  return import("../extensions/gentle-graph.ts").then(({ default: register }) => {
    const tools = new Map<string, any>();
    register({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => {} } as any);
    return tools;
  });
}

function startServer(sandbox: Sandbox, cwd: string, extraEnv: Record<string, string> = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.GENTLE_PI_AGENTS_CHILD;
  delete env.GENTLE_WORKTREE_ROOT;
  const child = spawn(process.execPath, [SERVER], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  sandbox.children.push(child);
  const pending = new Map<unknown, (message: any) => void>();
  const unmatched: ((message: any) => void)[] = [];
  let stderr = "";
  child.stderr!.on("data", chunk => { stderr += chunk; });
  let buffered = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    const lines = chunk.split(/\r?\n/);
    lines[0] = buffered + lines[0];
    buffered = lines.pop()!;
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line);
      const resolve = pending.get(message.id);
      if (resolve) {
        pending.delete(message.id);
        resolve(message);
      } else unmatched.shift()?.(message);
    }
  });
  const exited = new Promise<number | null>(resolve => child.once("close", code => resolve(code)));
  let nextId = 0;
  return {
    request(method: string, params?: unknown): Promise<any> {
      const id = ++nextId;
      const reply = new Promise<any>(resolve => pending.set(id, resolve));
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return reply;
    },
    send(line: string) { child.stdin!.write(line + "\n"); },
    next(): Promise<any> { return new Promise(resolve => unmatched.push(resolve)); },
    close(): Promise<number | null> {
      child.stdin!.end();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Server did not exit after stdin closed: " + stderr)), 30_000);
        exited.then(code => { clearTimeout(timer); resolve(code); });
      });
    }
  };
}

async function initialize(server: ReturnType<typeof startServer>, protocolVersion = "2025-11-25") {
  const reply = await server.request("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "0" } });
  server.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  return reply;
}

function callTool(server: ReturnType<typeof startServer>, name: string, args: Record<string, unknown>) {
  return server.request("tools/call", { name, arguments: args });
}

it("negotiates each protocol version in a fresh server and rejects malformed requests", { timeout: 60_000 }, async t => {
  const sandbox = createSandbox(t);
  const root = project(sandbox);
  for (const [requested, negotiated] of [
    ["2025-11-25", "2025-11-25"],
    ["2025-06-18", "2025-06-18"],
    ["2024-11-05", "2024-11-05"],
    ["2099-01-01", "2025-11-25"],
    ["2025-03-26", "2024-11-05"]
  ]) {
    const fresh = startServer(sandbox, root);
    const reply = await initialize(fresh, requested);
    assert.equal(reply.result.protocolVersion, negotiated, requested);
    assert.deepEqual(reply.result.capabilities, { tools: {} });
    assert.deepEqual(reply.result.serverInfo, { name: "gentle-graph", version: VERSION });
    assert.equal(await fresh.close(), 0);
  }
  const server = startServer(sandbox, root);
  await initialize(server);
  assert.deepEqual((await server.request("ping")).result, {});
  assert.equal((await server.request("server/discover")).error.code, -32601);
  const parseError = server.next();
  server.send("{not json");
  assert.deepEqual(await parseError, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  const missingVersion = server.next();
  server.send(JSON.stringify({ id: 50, method: "ping" }));
  assert.deepEqual(await missingVersion, { jsonrpc: "2.0", id: 50, error: { code: -32600, message: "Invalid Request" } });
  for (const id of [null, 1.5, { n: 1 }]) {
    const invalidId = server.next();
    server.send(JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }));
    assert.deepEqual(await invalidId, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, JSON.stringify(id));
  }
  assert.equal(await server.close(), 0);
});

it("lists the extension's tools with the same schemas and descriptions", { timeout: 60_000 }, async t => {
  const sandbox = createSandbox(t);
  const tools = await extensionTools();
  const server = startServer(sandbox, project(sandbox));
  await initialize(server);
  const listed = (await server.request("tools/list")).result.tools;
  assert.deepEqual(listed.map((tool: any) => tool.name).sort(), [...tools.keys()].sort());
  for (const tool of listed) {
    const original = tools.get(tool.name);
    assert.equal(tool.description, original.description, tool.name);
    assert.deepEqual(tool.inputSchema, JSON.parse(JSON.stringify(original.parameters)), tool.name);
  }
  assert.equal(await server.close(), 0);
});

it("answers tools/call with the extension's output", { timeout: 120_000 }, async t => {
  const sandbox = createSandbox(t);
  const tools = await extensionTools();
  const server = startServer(sandbox, project(sandbox));
  await initialize(server);
  const billing = project(sandbox, BILLING);
  const edited = () => {
    const root = tempDir(sandbox);
    fs.cpSync(billing, root, { recursive: true });
    fs.writeFileSync(path.join(root, "src/math.ts"), "export function addNumbers(a: number, b: number) {\n  return b + a;\n}\n");
    return root;
  };
  for (const [name, args] of [
    ["graph_guide", { intent: "add numbers for an invoice total" }],
    ["graph_inspect", { symbol: "addNumbers" }],
    ["graph_impact", { target: "addNumbers" }],
    ["graph_guard_diff", {}],
    ["graph_guard_diff", { paths: ["src/math.ts"] }],
    ["graph_register_pattern", { domain: "billing", entry: "src/math.ts", guidance: "Reuse addNumbers for totals." }],
    ["graph_guide", { intent: "add numbers for an invoice total", includeSnippets: true }],
    ["graph_guide", { intent: "add numbers for an invoice total", includeSnippets: true, limit: 1, scope: "src" }],
    ["graph_inspect", { symbol: "addNumbers", depth: 3 }],
    ["graph_impact", { target: "addNumbers", scope: "src" }],
    ["graph_register_pattern", { domain: "billing", entry: "src/invoice.ts", guidance: "Total invoices with invoiceTotal. Add the fee first.", files: ["src/invoice.ts", "src/math.ts"] }]
  ] as const) {
    const root = edited();
    const expected = await tools.get(name).execute("extension", { ...args, projectRoot: edited() });
    const reply = await callTool(server, name, { ...args, projectRoot: root });
    assert.equal(reply.result.isError, undefined, reply.result.content[0].text);
    assert.equal(reply.result.content[0].text, expected.content[0].text, name);
    if ("guidance" in args) assert.ok(fs.readFileSync(path.join(root, ".gentle-graph", "guide.json"), "utf8").includes(args.guidance), name);
  }
  assert.equal(await server.close(), 0);
});

it("reports invalid arguments and engine failures as tool errors", { timeout: 60_000 }, async t => {
  const sandbox = createSandbox(t);
  const root = project(sandbox);
  const server = startServer(sandbox, root);
  await initialize(server);
  const outOfRange = await callTool(server, "graph_guide", { intent: "totals", limit: 50 });
  assert.equal(outOfRange.result.isError, true);
  assert.match(outOfRange.result.content[0].text, /limit/);
  const missing = await callTool(server, "graph_inspect", {});
  assert.equal(missing.result.isError, true);
  assert.match(missing.result.content[0].text, /symbol/);
  for (const value of ["projectRoot", []]) {
    const notAnObject = await server.request("tools/call", { name: "graph_guard_diff", arguments: value });
    assert.deepEqual(notAnObject.error, { code: -32602, message: "Invalid arguments for graph_guard_diff: arguments must be an object" }, JSON.stringify(value));
  }
  const failed = await callTool(server, "graph_guard_diff", { projectRoot: path.join(root, "missing") });
  assert.equal(failed.result.isError, true);
  assert.equal((await callTool(server, "graph_unknown", {})).error.code, -32602);
  const coerced = await callTool(server, "graph_guide", { intent: "add numbers", limit: "5", scope: null });
  assert.equal(coerced.result.isError, undefined, coerced.result.content[0].text);
  assert.equal(await server.close(), 0);
});

it("finishes in-flight requests and publishes the index when stdin ends", { timeout: 120_000 }, async t => {
  const sandbox = createSandbox(t);
  const root = project(sandbox);
  for (let i = 0; i < 550; i++) fs.writeFileSync(path.join(root, `f${i}.ts`), `export function f${i}() {}\n`);
  git(root, "add", ".");
  git(root, "commit", "-qm", "filler");
  const server = startServer(sandbox, root);
  await initialize(server);
  const inFlight = callTool(server, "graph_guide", { intent: "add numbers for an invoice total" });
  assert.equal(await server.close(), 0);
  const cold = await inFlight;
  assert.equal(cold.result.isError, undefined, cold.result.content[0].text);
  assert.match(cold.result.content[0].text, /index: cold/);
  assert.deepEqual(locks(root), []);
  const restarted = startServer(sandbox, root);
  await initialize(restarted);
  assert.match((await callTool(restarted, "graph_guide", { intent: "add numbers for an invoice total" })).result.content[0].text, /index: warm/);
  assert.equal(await restarted.close(), 0);
});

it("leaves a worktree without a guide untouched when GENTLE_GRAPH_DIR is set", { timeout: 120_000 }, async t => {
  const sandbox = createSandbox(t);
  const { ".gitignore": _, ...sources } = SOURCES;
  const root = project(sandbox, sources);
  const external = tempDir(sandbox);
  const server = startServer(sandbox, root, { GENTLE_GRAPH_DIR: external });
  await initialize(server);
  const guide = async () => (await callTool(server, "graph_guide", { intent: "add numbers for an invoice total" })).result.content[0].text;
  assert.doesNotMatch(await guide(), /Reuse addNumbers for totals/);
  for (const [name, args, output] of [
    ["graph_inspect", { symbol: "addNumbers" }, /invoiceTotal/],
    ["graph_impact", { target: "addNumbers" }, /tests\/math\.test\.ts/],
    ["graph_guard_diff", {}, /No changes/],
    ["graph_register_pattern", { domain: "billing", entry: "src/math.ts", guidance: "Reuse addNumbers for totals." }, /billing/]
  ] as const) {
    const reply = await callTool(server, name, args);
    assert.equal(reply.result.isError, undefined, reply.result.content[0].text);
    assert.match(reply.result.content[0].text, output);
  }
  assert.match(await guide(), /Reuse addNumbers for totals/);
  assert.equal(await server.close(), 0);
  const restarted = startServer(sandbox, root, { GENTLE_GRAPH_DIR: external });
  await initialize(restarted);
  assert.match((await callTool(restarted, "graph_guide", { intent: "add numbers for an invoice total" })).result.content[0].text, /index: warm/);
  assert.equal(await restarted.close(), 0);
  assert.equal(execFileSync("git", ["status", "--porcelain", "--ignored", "--untracked-files=all"], { cwd: root, encoding: "utf8", windowsHide: true }), "");
  const [folder, ...others] = fs.readdirSync(external);
  assert.deepEqual(others, []);
  const files = fs.readdirSync(path.join(external, folder));
  assert.ok(files.includes("guide.json"), files.join());
  assert.ok(files.includes("index.json") || files.includes("index.sqlite"), files.join());
});

it("serves two instances on the same worktree at once", { timeout: 60_000 }, async t => {
  const sandbox = createSandbox(t);
  const root = project(sandbox);
  const servers = [startServer(sandbox, root, { GENTLE_GRAPH_TELEMETRY: "1" }), startServer(sandbox, root, { GENTLE_GRAPH_TELEMETRY: "1" })];
  await Promise.all(servers.map(server => initialize(server)));
  const replies = await Promise.all(servers.map(server => callTool(server, "graph_guide", { intent: "add numbers for an invoice total" })));
  replies.push(...await Promise.all(servers.map(server => {
    const reply = server.next();
    server.send(JSON.stringify({ jsonrpc: "2.0", id: "2", method: "tools/call", params: { name: "graph_guide", arguments: { intent: "add numbers for an invoice total" } } }));
    return reply;
  })));
  for (const reply of replies) {
    assert.equal(reply.result.isError, undefined, reply.result.content[0].text);
    assert.match(reply.result.content[0].text, /src\/(math|invoice)\.ts/);
  }
  assert.deepEqual(await Promise.all(servers.map(server => server.close())), [0, 0]);
  assert.deepEqual(locks(root), []);
  const events = fs.readFileSync(path.join(root, ".gentle-graph", "telemetry.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  assert.equal(events.length, 4);
  assert.equal(new Set(events.map(event => JSON.stringify([event.sessionId, event.callId]))).size, 4);
  assert.ok(events.every(event => event.sessionId));
  assert.equal(new Set(events.map(event => event.sessionId)).size, 2);
});

it("stops a cancelled call and sends no reply for it", { timeout: 60_000 }, async t => {
  const sandbox = createSandbox(t);
  const root = project(sandbox);
  const server = startServer(sandbox, root, { GENTLE_GRAPH_TELEMETRY: "1" });
  await initialize(server);
  let stray: unknown;
  server.next().then(message => { stray = message; });
  const calls = [
    ["graph_guide", { intent: "add numbers for an invoice total" }],
    ["graph_inspect", { symbol: "addNumbers" }],
    ["graph_impact", { target: "addNumbers" }],
    ["graph_register_pattern", { domain: "billing", entry: "src/math.ts", guidance: "Cancelled pattern." }]
  ] as const;
  for (const [name, args] of calls) {
    // Queue both frames together. Separate writes let the client get
    // descheduled until after a synchronous registration has committed.
    const request = { jsonrpc: "2.0", id: "cancel-" + name, method: "tools/call", params: { name, arguments: args } };
    const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: request.id, reason: "test" } };
    server.send(JSON.stringify(request) + "\n" + JSON.stringify(cancel));
  }
  const after = await callTool(server, "graph_guide", { intent: "add numbers for an invoice total" });
  assert.equal(after.result.isError, undefined, after.result.content[0].text);
  assert.equal(await server.close(), 0);
  assert.equal(stray, undefined);
  const events = fs.readFileSync(path.join(root, ".gentle-graph", "telemetry.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  for (const [name] of calls) assert.equal(events.find(event => event.callId === `mcp:"cancel-${name}"`)?.error, "AbortError", name);
  const guide = path.join(root, ".gentle-graph", "guide.json");
  assert.ok(!fs.existsSync(guide) || !fs.readFileSync(guide, "utf8").includes("Cancelled pattern."));
});
