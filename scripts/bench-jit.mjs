import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectArchitecture } from "../lib/gentle-graph/arch-detector.ts";
import { python } from "../lib/gentle-graph/languages/python.ts";
import { listWorkspaceFiles } from "../lib/gentle-graph/indexer.ts";
import { graphGuide } from "../lib/gentle-graph/index.ts";
import { loadGraphIndex } from "../lib/gentle-graph/store.ts";

if (process.argv[2] === "--sample") {
  const root = process.argv[3];
  const profile = globalThis.jitPhase;
  const endGuide = profile?.begin("guide");
  const start = performance.now();
  const result = graphGuide("billing", { projectRoot: root });
  const ms = performance.now() - start;
  endGuide?.();
  if (!result.recommendedModules.some(m => m.file === "billing.ts")) throw new Error("Missing billing module");
  const endInventory = profile?.begin("inventory-after-guide");
  const { knownFiles, manifests } = listWorkspaceFiles(root);
  endInventory?.();
  fs.rmSync(path.join(root, ".gentle-graph/profile.json"), { force: true });
  const endArch = profile?.begin("arch");
  const archStart = performance.now();
  detectArchitecture(root, knownFiles, manifests);
  const architectureMs = performance.now() - archStart;
  endArch?.();
  const source = "from .repo import load_user\nclass Service:\n    def load(self):\n        return load_user()\n";
  const pythonStart = performance.now();
  for (let i = 0; i < 100; i++) python.parse(root, "service.py", source);
  const output = { indexed: Object.keys(loadGraphIndex(root).files).length, coldGuideMs: ms, architectureMs, pythonMsPerFile: (performance.now()-pythonStart)/100 };
  if (profile) {
    // graphGuide returns a recommendation object; rendering is not gated.
    const { formatGuide } = await import("../lib/gentle-graph/format.ts");
    output.formattedChars = profile.measure("format",()=>formatGuide(result)).length;
    output.phases = profile.phases;
    output.fsCalls = Object.fromEntries(["readdirSync","statSync","lstatSync"].map(key=>[key,
      Object.entries(profile.phases).filter(([name])=>name.endsWith("/"+key)).reduce((sum,[,row])=>sum+row.count,0)]));
  }
  console.log(JSON.stringify(output));
  process.exit(0);
}

function gitTrace(file) {
  const commands = new Map();
  if (!fs.existsSync(file)) return [];
  for (const line of fs.readFileSync(file,"utf8").trim().split(/\r?\n/)) {
    if (!line) continue;
    const e = JSON.parse(line);
    if (e.event === "cmd_name") commands.set(e.sid,{ command:e.name, regions:{} });
    const entry = commands.get(e.sid);
    if (entry && e.event === "exit") entry.ms = e.t_abs*1000;
    if (entry && e.event === "region_leave" && Number.isFinite(e.t_rel)) {
      const name = `${e.category}:${e.label}`;
      entry.regions[name] = (entry.regions[name]??0)+e.t_rel*1000;
    }
  }
  return [...commands.values()];
}

const repetitions = Number(process.argv.slice(3).find(a => !a.startsWith("--")) ?? 7);
if (!Number.isSafeInteger(repetitions) || repetitions < 1) throw new Error("Expected a positive repetition count");
const count = Number(process.argv[2] ?? 5000);
if (!Number.isSafeInteger(count) || count < 2) throw new Error("Expected a file count >= 2");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "gentle-jit-bench-"));
try {
  for (let i = 1; i < count; i++) {
    const dir = path.join(root, String(Math.floor(i / 250)));
    if (i === 1 || i % 250 === 0) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `mod-${i}.ts`), "export function unrelated() {}\n");
  }
  fs.writeFileSync(path.join(root, "billing.ts"), "export function billing() {}\n");
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe", windowsHide:true });
  git("init", "-q");
  git("config", "gc.auto", "0");
  git("config", "core.autocrlf", "false");
  git("add", ".");
  git("-c", "user.name=Benchmark", "-c", "user.email=bench@example.invalid", "commit", "-qm", "fixture");
  const runs = [];
  function sample(prefix=[],env=process.env) {
    fs.rmSync(path.join(root, ".gentle-graph"), { recursive: true, force: true, maxRetries:8, retryDelay:200 });
    return JSON.parse(execFileSync(process.execPath, [...prefix,fileURLToPath(import.meta.url), "--sample", root],
      { encoding: "utf8", windowsHide:true,env }));
  }
  for (let i = 0; i < repetitions; i++) runs.push(sample());
  const limits = { coldGuideMs: 150, architectureMs: 15, pythonMsPerFile: 2 };
  const summary = {};
  for (const [key, limit] of Object.entries(limits)) {
    const samples = runs.map(run => run[key]).sort((a,b) => a-b);
    const percentile = p => samples[Math.ceil(samples.length*p)-1];
    summary[key] = { median: percentile(.5), p95: percentile(.95), limit, pass: percentile(.95) < limit };
  }
  const result = { count, node: process.version, platform: process.platform, runs, summary };
  const profileRequested = process.env.GENTLE_GRAPH_JIT_PROFILE === "1" ||
    (process.env.GITHUB_ACTIONS === "true" && process.argv.includes("--check"));
  if (profileRequested) {
    // The diagnostic series runs after the gate series. Keeping the trace
    // outside the fixture also keeps it out of the inventory.
    const phaseProfile = {mode:"separate-replay",samples:[]};
    result.phaseProfile = phaseProfile;
    let trace;
    try {
      trace = fs.mkdtempSync(path.join(os.tmpdir(),"gentle-jit-trace-"));
      const hook = new URL("./jit-phase-hook.mjs",import.meta.url).href;
      for (let i = 0; i < repetitions; i++) {
        const traceFile = path.join(trace,`${i}.json`);
        const diagnostic = sample(["--import",hook],{...process.env,GIT_TRACE2_EVENT:traceFile});
        phaseProfile.samples.push({...diagnostic,gitTrace:gitTrace(traceFile)});
      }
    } catch (error) {
      phaseProfile.error = String(error);
    } finally {
      if (trace) {
        try {
          fs.rmSync(trace,{recursive:true,force:true,maxRetries:8,retryDelay:200});
        } catch (error) {
          const message = `Trace cleanup: ${String(error)}`;
          phaseProfile.error = phaseProfile.error ? `${phaseProfile.error}; ${message}` : message;
        }
      }
    }
  }
  console.log(JSON.stringify(result, null, 2));
  if (process.argv.includes("--check") && Object.values(summary).some(metric => !metric.pass)) process.exitCode = 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries:8, retryDelay:200 });
}
