import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  SUPPORTED_TARGETS,
  detectInstalledTargets,
  initProject,
  installTargets,
  mcpConfigPathForTarget,
  parseTargetList,
  uninstallTargets
} from "../lib/gentle-graph/cli-install.ts";

const CLI = fileURLToPath(new URL("../bin/gentle-graph.ts", import.meta.url));
const VERSION: string = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")
).version;

function tempDir(t: test.TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("CLI --version and --help match gentle-ai version probe contract", () => {
  const versionOut = execFileSync(process.execPath, [CLI, "--version"], { encoding: "utf8" });
  assert.equal(versionOut.trim(), `gentle-graph v${VERSION}`);
  assert.match(versionOut, /\d+(?:\.\d+)+/);

  const helpOut = execFileSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /gentle-graph serve --mcp/);
  assert.match(helpOut, /gentle-graph install/);
});

test("CLI serve --mcp responds to initialize and tools/list", async () => {
  const child = spawn(process.execPath, [CLI, "serve", "--mcp"], {
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => { stdout += chunk; });

  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }) + "\n" +
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n"
  );
  child.stdin.end();

  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve();
      else reject(new Error(`serve --mcp exited with ${code}`));
    });
  });

  const replies = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(replies.length, 2);
  assert.equal(replies[0].result.serverInfo.name, "gentle-graph");
  assert.equal(replies[0].result.serverInfo.version, VERSION);
  const toolNames = replies[1].result.tools.map((tool: { name: string }) => tool.name);
  assert.deepEqual(toolNames, ["graph_guide", "graph_inspect", "graph_impact", "graph_register_pattern", "graph_guard_diff"]);
});

test("installTargets wires all 10 gentle-ai targets idempotently and preserves user configs", t => {
  const home = tempDir(t, "gg-cli-home-");
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    CODEX_HOME: path.join(home, ".codex"),
    HERMES_HOME: path.join(home, ".hermes"),
    COPILOT_HOME: path.join(home, ".copilot")
  };

  // Seed existing user configs to verify preservation.
  fs.writeFileSync(
    path.join(home, ".claude.json"),
    JSON.stringify({ mcpServers: { engram: { command: "engram", args: ["mcp"] } } }, null, 2)
  );
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".codex", "config.toml"),
    'model = "gpt-5"\n\n[mcp_servers.engram]\ncommand = "engram"\nargs = ["mcp"]\n'
  );
  fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".hermes", "config.yaml"),
    "theme: dark\nmcp_servers:\n  engram:\n    command: engram\n    args:\n      - mcp\n"
  );

  const first = installTargets({ targets: [...SUPPORTED_TARGETS], homeDir: home, env });
  assert.equal(first.length, SUPPORTED_TARGETS.length);
  assert.ok(first.every(item => item.changed));

  // Verify Claude preserves engram and adds gentle-graph.
  const claude = JSON.parse(fs.readFileSync(mcpConfigPathForTarget("claude", home, env), "utf8"));
  assert.deepEqual(claude.mcpServers.engram, { command: "engram", args: ["mcp"] });
  assert.deepEqual(claude.mcpServers["gentle-graph"], { command: "gentle-graph", args: ["serve", "--mcp"] });

  // Verify OpenCode uses native local MCP format.
  const opencode = JSON.parse(fs.readFileSync(mcpConfigPathForTarget("opencode", home, env), "utf8"));
  assert.deepEqual(opencode.mcp["gentle-graph"], {
    type: "local",
    command: ["gentle-graph", "serve", "--mcp"],
    enabled: true
  });

  // Verify Codex TOML preserves existing sections and adds [mcp_servers.gentle-graph].
  const codexToml = fs.readFileSync(mcpConfigPathForTarget("codex", home, env), "utf8");
  assert.match(codexToml, /\[mcp_servers\.engram\]/);
  assert.match(codexToml, /\[mcp_servers\.gentle-graph\]\ncommand = "gentle-graph"\nargs = \["serve", "--mcp"\]/);

  // Verify Hermes YAML preserves existing servers and adds gentle-graph.
  const hermesYaml = fs.readFileSync(mcpConfigPathForTarget("hermes", home, env), "utf8");
  assert.match(hermesYaml, /theme: dark/);
  assert.match(hermesYaml, /  engram:/);
  assert.match(hermesYaml, /  gentle-graph:\n    command: gentle-graph\n    args:\n      - serve\n      - --mcp/);

  // Second run must be completely idempotent.
  const second = installTargets({ targets: [...SUPPORTED_TARGETS], homeDir: home, env });
  assert.ok(second.every(item => !item.changed));

  // Detection finds all installed targets.
  const detected = detectInstalledTargets(home, env);
  assert.equal(detected.length, SUPPORTED_TARGETS.length);

  // Uninstall removes gentle-graph cleanly while preserving other servers.
  const removed = uninstallTargets({ targets: [...SUPPORTED_TARGETS], homeDir: home, env });
  assert.ok(removed.every(item => item.changed));
  const claudeAfter = JSON.parse(fs.readFileSync(mcpConfigPathForTarget("claude", home, env), "utf8"));
  assert.equal("gentle-graph" in claudeAfter.mcpServers, false);
  assert.ok("engram" in claudeAfter.mcpServers);
});

test("parseTargetList rejects unknown targets strictly", () => {
  assert.deepEqual(parseTargetList("claude, opencode, claude"), ["claude", "opencode"]);
  assert.throws(() => parseTargetList("claude,unknown-agent"), /Unsupported target/);
});

test("initProject indexes a git repo, adds .gentle-graph/ to .git/info/exclude, and blocks unsafe roots", t => {
  const repo = tempDir(t, "gg-cli-repo-");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "math.ts"), "export function add(a: number, b: number) { return a + b; }\n");

  const res = initProject(repo);
  assert.equal(res.indexedFiles, 1);
  assert.ok(res.totalSymbols >= 1);
  assert.equal(res.excludedInGit, true);
  assert.equal(fs.existsSync(path.join(repo, ".gitignore")), false);

  const excludeContent = fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
  assert.match(excludeContent, /^\.gentle-graph\/$/m);

  // Refuses unsafe roots like HOME or tmpdir.
  assert.throws(() => initProject(os.homedir()), /unsafe root/i);
  assert.throws(() => initProject(os.tmpdir()), /unsafe root/i);

  // CLI init/sync/status smoke check.
  const statusOut = execFileSync(process.execPath, [CLI, "status", "--cwd", repo, "--json"], { encoding: "utf8" });
  const parsed = JSON.parse(statusOut);
  assert.equal(parsed.indexedFiles, 1);
});
