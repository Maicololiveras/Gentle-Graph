#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const VERSION: string = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")
).version;

const HELP = `gentle-graph v${VERSION} — Code graph, architecture guide & MCP server

USAGE
  gentle-graph --version
  gentle-graph serve --mcp
  gentle-graph init [project-root] [--cwd <dir>] [--json]
  gentle-graph sync [project-root] [--cwd <dir>] [-q|--quiet] [--json]
  gentle-graph status [project-root] [--cwd <dir>] [--json]
  gentle-graph install [--target <agents>] [--location global] [--yes] [--command <bin>]
  gentle-graph uninstall [--target <agents>]

TARGETS
  claude, cursor, codex, gemini, opencode, kiro, antigravity, hermes, copilot-cli, pi
`;

function extractRootArg(args: string[]): { root: string; json: boolean; quiet: boolean } {
  let root = process.cwd();
  let json = false;
  let quiet = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "-q" || arg === "--quiet") {
      quiet = true;
    } else if (arg === "--cwd") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for --cwd");
      root = value;
      i++;
    } else if (arg.startsWith("--cwd=")) {
      const value = arg.slice("--cwd=".length).trim();
      if (!value) throw new Error("Missing value for --cwd");
      root = value;
    } else if (!arg.startsWith("-")) {
      root = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { root: path.resolve(root), json, quiet };
}

function parseInstallArgs(args: string[]): {
  targetRaw?: string;
  location: string;
  command?: string;
  json: boolean;
} {
  let targetRaw: string | undefined;
  let location = "global";
  let command: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--yes" || arg === "-y") {
      continue;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--target") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for --target");
      targetRaw = value;
      i++;
    } else if (arg.startsWith("--target=")) {
      const value = arg.slice("--target=".length).trim();
      if (!value) throw new Error("Missing value for --target");
      targetRaw = value;
    } else if (arg === "--location") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for --location");
      location = value;
      i++;
    } else if (arg.startsWith("--location=")) {
      location = arg.slice("--location=".length);
    } else if (arg === "--command") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for --command");
      command = value;
      i++;
    } else if (arg.startsWith("--command=")) {
      command = arg.slice("--command=".length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (location !== "global") {
    throw new Error(`Unsupported location "${location}". Only --location global is supported.`);
  }
  return { targetRaw, location, command, json };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    process.stdout.write(`gentle-graph v${VERSION}\n`);
    return;
  }

  if (cmd === "serve") {
    const rest = args.slice(1);
    const hasMcp = rest.includes("--mcp");
    const unknown = rest.filter(flag => flag !== "--mcp" && flag !== "--no-watch");
    if (!hasMcp || unknown.length > 0) {
      throw new Error("Usage: gentle-graph serve --mcp");
    }
    await import("./gentle-graph-mcp.ts");
    return;
  }

  if (cmd === "init" || cmd === "sync") {
    const { root, json, quiet } = extractRootArg(args.slice(1));
    const { initProject } = await import("../lib/gentle-graph/cli-install.ts");
    const result = initProject(root);
    if (result.warning && !quiet) {
      process.stderr.write(`WARNING: ${result.warning}\n`);
    }
    if (json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } else if (!quiet) {
      const label = cmd === "init" ? "Gentle Graph initialized" : "Gentle Graph synced";
      process.stdout.write(
        `${label}: ${result.projectRoot} (${result.indexedFiles} files, ${result.totalSymbols} symbols, ${result.registeredPatterns} patterns)\n`
      );
    }
    return;
  }

  if (cmd === "status") {
    const { root, json } = extractRootArg(args.slice(1));
    const { isUnsafeProjectRoot } = await import("../lib/gentle-graph/cli-install.ts");
    if (isUnsafeProjectRoot(root)) {
      throw new Error(`Refusing to inspect Gentle Graph in unsafe root directory: ${root}`);
    }
    const { graphStatus } = await import("../lib/gentle-graph/index.ts");
    const status = graphStatus(root);
    if (json) {
      process.stdout.write(JSON.stringify(status, null, 2) + "\n");
    } else {
      process.stdout.write(
        `Gentle Graph status: ${status.projectRoot} (${status.indexedFiles} files, ${status.totalSymbols} symbols, ${status.registeredPatterns} patterns, updated ${status.updatedAt})\n`
      );
    }
    return;
  }

  if (cmd === "install" || cmd === "uninstall") {
    const { targetRaw, command, json } = parseInstallArgs(args.slice(1));
    const cli = await import("../lib/gentle-graph/cli-install.ts");
    const targets = targetRaw ? cli.parseTargetList(targetRaw) : cli.detectInstalledTargets();
    const results =
      cmd === "install"
        ? cli.installTargets({ targets, command })
        : cli.uninstallTargets({ targets });
    if (json) {
      process.stdout.write(JSON.stringify({ action: cmd, targets: results }, null, 2) + "\n");
    } else if (results.length === 0) {
      process.stdout.write(`No supported agents detected. Pass --target ${cli.SUPPORTED_TARGETS.join(",")}\n`);
    } else {
      for (const item of results) {
        const verb = cmd === "install" ? (item.changed ? "configured" : "up-to-date") : (item.changed ? "removed" : "not-present");
        process.stdout.write(`${item.target}: ${verb} (${item.path})\n`);
      }
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run "gentle-graph --help" for usage.`);
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
