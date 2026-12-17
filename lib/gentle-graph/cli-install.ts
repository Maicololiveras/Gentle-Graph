import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GRAPH_DIR, graphDir } from "./graph-dir.ts";
import { syncGraphIndex } from "./indexer.ts";
import { loadArchGuide } from "./store.ts";

export const SUPPORTED_TARGETS = [
  "claude",
  "cursor",
  "codex",
  "gemini",
  "opencode",
  "kiro",
  "antigravity",
  "hermes",
  "copilot-cli",
  "pi"
] as const;

export type AgentTarget = (typeof SUPPORTED_TARGETS)[number];

export interface InstallTargetResult {
  target: AgentTarget;
  path: string;
  changed: boolean;
}

export interface InitProjectResult {
  projectRoot: string;
  graphDir: string;
  indexedFiles: number;
  totalSymbols: number;
  registeredPatterns: number;
  stalePatterns: number;
  excludedInGit: boolean;
  warning?: string;
}

const SERVER_NAME = "gentle-graph";
const DEFAULT_ARGS = ["serve", "--mcp"];

export function isSupportedTarget(value: string): value is AgentTarget {
  return (SUPPORTED_TARGETS as readonly string[]).includes(value);
}

export function parseTargetList(raw: string): AgentTarget[] {
  const items = raw
    .split(",")
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  if (items.length === 0) throw new Error("At least one target must be provided with --target.");
  const invalid = items.filter(item => !isSupportedTarget(item));
  if (invalid.length > 0) {
    throw new Error(`Unsupported target(s): ${invalid.join(", ")}. Supported: ${SUPPORTED_TARGETS.join(", ")}`);
  }
  return [...new Set(items)] as AgentTarget[];
}

function configHome(homeDir: string, env: NodeJS.ProcessEnv): string {
  return env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config");
}

function resolveAntigravityMcpPath(homeDir: string): string {
  const unifiedDir = path.join(homeDir, ".gemini", "config");
  const unifiedPath = path.join(unifiedDir, "mcp_config.json");
  if (fs.existsSync(path.join(unifiedDir, ".migrated")) || fs.existsSync(unifiedPath)) {
    return unifiedPath;
  }
  return path.join(homeDir, ".gemini", "antigravity", "mcp_config.json");
}

function resolveOpenCodeConfigPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  const dir = path.join(configHome(homeDir, env), "opencode");
  const jsonPath = path.join(dir, "opencode.json");
  return jsonPath;
}

function resolveCodexConfigPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  const dir = env.CODEX_HOME?.trim() || path.join(homeDir, ".codex");
  return path.join(dir, "config.toml");
}

function resolveHermesConfigPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  const dir = env.HERMES_HOME?.trim() || path.join(homeDir, ".hermes");
  return path.join(dir, "config.yaml");
}

function resolveCopilotCliMcpPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  const dir = env.COPILOT_HOME?.trim() || path.join(homeDir, ".copilot");
  return path.join(dir, "mcp-config.json");
}

export function mcpConfigPathForTarget(
  target: AgentTarget,
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): string {
  switch (target) {
    case "claude": return path.join(homeDir, ".claude.json");
    case "cursor": return path.join(homeDir, ".cursor", "mcp.json");
    case "gemini": return path.join(homeDir, ".gemini", "settings.json");
    case "antigravity": return resolveAntigravityMcpPath(homeDir);
    case "kiro": return path.join(homeDir, ".kiro", "settings", "mcp.json");
    case "copilot-cli": return resolveCopilotCliMcpPath(homeDir, env);
    case "pi": return path.join(homeDir, ".pi", "agent", "mcp.json");
    case "opencode": return resolveOpenCodeConfigPath(homeDir, env);
    case "codex": return resolveCodexConfigPath(homeDir, env);
    case "hermes": return resolveHermesConfigPath(homeDir, env);
  }
}

export function detectInstalledTargets(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): AgentTarget[] {
  const checks: [AgentTarget, string[]][] = [
    ["claude", [path.join(homeDir, ".claude"), path.join(homeDir, ".claude.json")]],
    ["cursor", [path.join(homeDir, ".cursor")]],
    ["codex", [env.CODEX_HOME?.trim() || path.join(homeDir, ".codex")]],
    ["gemini", [path.join(homeDir, ".gemini", "settings.json"), path.join(homeDir, ".gemini", "GEMINI.md")]],
    ["opencode", [path.join(configHome(homeDir, env), "opencode")]],
    ["kiro", [path.join(homeDir, ".kiro")]],
    ["antigravity", [path.join(homeDir, ".gemini", "antigravity"), path.join(homeDir, ".gemini", "config")]],
    ["hermes", [env.HERMES_HOME?.trim() || path.join(homeDir, ".hermes")]],
    ["copilot-cli", [env.COPILOT_HOME?.trim() || path.join(homeDir, ".copilot")]],
    ["pi", [path.join(homeDir, ".pi", "agent")]]
  ];
  return checks.filter(([, paths]) => paths.some(p => fs.existsSync(p))).map(([target]) => target);
}

function writeAtomicText(filePath: string, content: string): void {
  let targetPath = filePath;
  let mode: number | undefined;
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      targetPath = fs.realpathSync.native(filePath);
    }
    mode = fs.statSync(targetPath).mode & 0o777;
  } catch {
    // New file: default permissions apply.
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: mode ?? 0o600 });
    if (mode !== undefined) fs.chmodSync(tempPath, mode);
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch { /* preserve original error */ }
    throw error;
  }
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function upsertStandardMcpJson(filePath: string, command: string, args: string[]): boolean {
  const root = readJsonObject(filePath);
  const currentServers =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? { ...(root.mcpServers as Record<string, unknown>) }
      : {};
  const desired = { command, args };
  const prev = currentServers[SERVER_NAME];
  if (JSON.stringify(prev) === JSON.stringify(desired)) return false;
  currentServers[SERVER_NAME] = desired;
  root.mcpServers = currentServers;
  writeAtomicText(filePath, JSON.stringify(root, null, 2) + "\n");
  return true;
}

function removeStandardMcpJson(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const root = readJsonObject(filePath);
  if (!root.mcpServers || typeof root.mcpServers !== "object" || Array.isArray(root.mcpServers)) return false;
  const servers = root.mcpServers as Record<string, unknown>;
  if (!(SERVER_NAME in servers)) return false;
  delete servers[SERVER_NAME];
  writeAtomicText(filePath, JSON.stringify(root, null, 2) + "\n");
  return true;
}

function upsertOpenCodeJson(filePath: string, command: string, args: string[]): boolean {
  const root = readJsonObject(filePath);
  const currentMcp =
    root.mcp && typeof root.mcp === "object" && !Array.isArray(root.mcp)
      ? { ...(root.mcp as Record<string, unknown>) }
      : {};
  const desired = { type: "local", command: [command, ...args], enabled: true };
  const prev = currentMcp[SERVER_NAME];
  if (JSON.stringify(prev) === JSON.stringify(desired)) return false;
  currentMcp[SERVER_NAME] = desired;
  root.mcp = currentMcp;
  writeAtomicText(filePath, JSON.stringify(root, null, 2) + "\n");
  return true;
}

function removeOpenCodeJson(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const root = readJsonObject(filePath);
  if (!root.mcp || typeof root.mcp !== "object" || Array.isArray(root.mcp)) return false;
  const mcp = root.mcp as Record<string, unknown>;
  if (!(SERVER_NAME in mcp)) return false;
  delete mcp[SERVER_NAME];
  writeAtomicText(filePath, JSON.stringify(root, null, 2) + "\n");
  return true;
}

function escapeTomlString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"");
}

function normalizeTomlHeader(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return null;
  const close = trimmed.indexOf("]");
  if (close === -1) return null;
  const trailing = trimmed.slice(close + 1).trim();
  if (trailing && !trailing.startsWith("#")) return null;
  const inner = trimmed.slice(1, close).trim().replaceAll('"', "").replaceAll("'", "");
  return `[${inner}]`;
}

function stripTomlSection(content: string, header: string): string {
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const normalized = normalizeTomlHeader(line);
    if (normalized !== null) {
      skipping = normalized === header;
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

export function upsertCodexTomlContent(existing: string, command: string, args: string[]): string {
  const header = `[mcp_servers.${SERVER_NAME}]`;
  const cleaned = stripTomlSection(existing, header);
  const block = [
    header,
    `command = "${escapeTomlString(command)}"`,
    `args = [${args.map(a => `"${escapeTomlString(a)}"`).join(", ")}]`
  ].join("\n");
  return cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
}

export function removeCodexTomlContent(existing: string): string {
  const cleaned = stripTomlSection(existing, `[mcp_servers.${SERVER_NAME}]`);
  return cleaned ? `${cleaned}\n` : "";
}

function upsertCodexToml(filePath: string, command: string, args: string[]): boolean {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const updated = upsertCodexTomlContent(existing, command, args);
  if (updated === existing) return false;
  writeAtomicText(filePath, updated);
  return true;
}

function removeCodexToml(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const existing = fs.readFileSync(filePath, "utf8");
  const updated = removeCodexTomlContent(existing);
  if (updated === existing) return false;
  writeAtomicText(filePath, updated);
  return true;
}

function buildHermesServerLines(command: string, args: string[]): string[] {
  return [
    `  ${SERVER_NAME}:`,
    `    command: ${command}`,
    "    args:",
    ...args.map(arg => `      - ${arg}`)
  ];
}

export function upsertHermesYamlContent(existing: string, command: string, args: string[]): string {
  const normalized = existing.replaceAll("\r\n", "\n");
  const lines = normalized ? normalized.split("\n") : [];
  const serverLines = buildHermesServerLines(command, args);
  const mcpIdx = lines.findIndex(line => !line.startsWith(" ") && line.trim().startsWith("mcp_servers:"));

  if (mcpIdx === -1) {
    const base = normalized.trimEnd();
    const block = ["mcp_servers:", ...serverLines].join("\n");
    return base ? `${base}\n\n${block}\n` : `${block}\n`;
  }

  // Normalize inline "mcp_servers: {}" to block form.
  if (lines[mcpIdx].trim() === "mcp_servers: {}") {
    lines[mcpIdx] = "mcp_servers:";
  }

  // Find extent of mcp_servers block.
  let sectionEnd = lines.length;
  for (let i = mcpIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() !== "" && !line.startsWith(" ") && !line.startsWith("#")) {
      sectionEnd = i;
      break;
    }
  }

  // Strip any existing gentle-graph entry inside mcp_servers.
  const keptSection: string[] = [];
  let skippingEntry = false;
  for (let i = mcpIdx + 1; i < sectionEnd; i++) {
    const line = lines[i];
    if (/^  [A-Za-z0-9_.-]+:/.test(line)) {
      skippingEntry = line.trimStart().startsWith(`${SERVER_NAME}:`);
    } else if (skippingEntry && line.trim() !== "" && !line.startsWith("    ")) {
      skippingEntry = false;
    }
    if (!skippingEntry) keptSection.push(line);
  }
  while (keptSection.length > 0 && keptSection[keptSection.length - 1].trim() === "") {
    keptSection.pop();
  }

  const rebuilt = [
    ...lines.slice(0, mcpIdx + 1),
    ...keptSection,
    ...serverLines,
    ...lines.slice(sectionEnd)
  ].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  return `${rebuilt}\n`;
}

export function removeHermesYamlContent(existing: string): string {
  const lines = existing.replaceAll("\r\n", "\n").split("\n");
  const mcpIdx = lines.findIndex(line => !line.startsWith(" ") && line.trim().startsWith("mcp_servers:"));
  if (mcpIdx === -1) return existing;
  let sectionEnd = lines.length;
  for (let i = mcpIdx + 1; i < lines.length; i++) {
    if (lines[i].trim() !== "" && !lines[i].startsWith(" ") && !lines[i].startsWith("#")) {
      sectionEnd = i;
      break;
    }
  }
  const keptSection: string[] = [];
  let skippingEntry = false;
  for (let i = mcpIdx + 1; i < sectionEnd; i++) {
    const line = lines[i];
    if (/^  [A-Za-z0-9_.-]+:/.test(line)) {
      skippingEntry = line.trimStart().startsWith(`${SERVER_NAME}:`);
    } else if (skippingEntry && line.trim() !== "" && !line.startsWith("    ")) {
      skippingEntry = false;
    }
    if (!skippingEntry) keptSection.push(line);
  }
  const rebuilt = [
    ...lines.slice(0, mcpIdx + 1),
    ...keptSection,
    ...lines.slice(sectionEnd)
  ].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  return rebuilt ? `${rebuilt}\n` : "";
}

function upsertHermesYaml(filePath: string, command: string, args: string[]): boolean {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const updated = upsertHermesYamlContent(existing, command, args);
  if (updated === existing) return false;
  writeAtomicText(filePath, updated);
  return true;
}

function removeHermesYaml(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const existing = fs.readFileSync(filePath, "utf8");
  const updated = removeHermesYamlContent(existing);
  if (updated === existing) return false;
  writeAtomicText(filePath, updated);
  return true;
}

export function installTargets(options: {
  targets: AgentTarget[];
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  command?: string;
  args?: string[];
}): InstallTargetResult[] {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const command = options.command?.trim() || SERVER_NAME;
  const args = options.args ?? DEFAULT_ARGS;

  return options.targets.map(target => {
    const filePath = mcpConfigPathForTarget(target, homeDir, env);
    let changed = false;
    switch (target) {
      case "opencode":
        changed = upsertOpenCodeJson(filePath, command, args);
        break;
      case "codex":
        changed = upsertCodexToml(filePath, command, args);
        break;
      case "hermes":
        changed = upsertHermesYaml(filePath, command, args);
        break;
      default:
        changed = upsertStandardMcpJson(filePath, command, args);
        break;
    }
    return { target, path: filePath, changed };
  });
}

export function uninstallTargets(options: {
  targets: AgentTarget[];
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): InstallTargetResult[] {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  return options.targets.map(target => {
    const filePath = mcpConfigPathForTarget(target, homeDir, env);
    let changed = false;
    switch (target) {
      case "opencode":
        changed = removeOpenCodeJson(filePath);
        break;
      case "codex":
        changed = removeCodexToml(filePath);
        break;
      case "hermes":
        changed = removeHermesYaml(filePath);
        break;
      default:
        changed = removeStandardMcpJson(filePath);
        break;
    }
    return { target, path: filePath, changed };
  });
}

function canonicalPath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function isUnsafeProjectRoot(
  candidate: string,
  homeDir = os.homedir(),
  tempDir = os.tmpdir()
): boolean {
  const root = canonicalPath(candidate);
  const parsed = path.parse(root);
  if (root === parsed.root) return true;
  if (homeDir && root === canonicalPath(homeDir)) return true;
  if (tempDir && root === canonicalPath(tempDir)) return true;
  return false;
}

export function excludeGraphDirLocally(projectRoot: string): { excluded: boolean; warning?: string } {
  const root = canonicalPath(projectRoot);
  try {
    const raw = execFileSync(
      "git",
      ["-C", root, "rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-path", "info/exclude"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
    const lines = raw.split(/\r?\n/);
    if (lines.length !== 3 || lines[0] !== "true") {
      return { excluded: false };
    }
    const worktreeRoot = canonicalPath(lines[1]);
    const actualGraphDir = canonicalPath(graphDir(root));
    const relGraphDir = path.relative(worktreeRoot, actualGraphDir).replaceAll("\\", "/");
    if (!relGraphDir || relGraphDir.startsWith("..") || path.isAbsolute(relGraphDir)) {
      return { excluded: true };
    }
    const excludePath = path.isAbsolute(lines[2]) ? lines[2] : path.join(root, lines[2]);
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
    const entrySet = new Set(existing.split(/\r?\n/).map(line => line.trim()));
    const variants = [relGraphDir, `${relGraphDir}/`, `/${relGraphDir}`, `/${relGraphDir}/`];
    if (variants.some(v => entrySet.has(v))) {
      return { excluded: true };
    }
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(excludePath, `${prefix}${relGraphDir}/\n`, "utf8");
    return { excluded: true };
  } catch {
    return { excluded: false };
  }
}

export function initProject(
  projectRoot: string,
  options: { allowUnsafeRoot?: boolean; homeDir?: string; tempDir?: string } = {}
): InitProjectResult {
  const resolved = canonicalPath(projectRoot);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Project root does not exist or is not a directory: ${projectRoot}`);
  }
  if (!options.allowUnsafeRoot && isUnsafeProjectRoot(resolved, options.homeDir, options.tempDir)) {
    throw new Error(`Refusing to initialize Gentle Graph in unsafe root directory: ${resolved}`);
  }
  const { index, stats } = syncGraphIndex(resolved, true);
  const guide = loadArchGuide(resolved);
  const totalSymbols = Object.values(index.files).reduce((acc, file) => acc + file.symbols.length, 0);
  const exclusion = excludeGraphDirLocally(resolved);
  return {
    projectRoot: resolved,
    graphDir: graphDir(resolved),
    indexedFiles: Object.keys(index.files).length,
    totalSymbols,
    registeredPatterns: guide.patterns.length,
    stalePatterns: stats.stalePatterns,
    excludedInGit: exclusion.excluded,
    warning: exclusion.warning
  };
}
