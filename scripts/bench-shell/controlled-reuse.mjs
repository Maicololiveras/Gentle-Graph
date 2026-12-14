import fs from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";

const active = "abc-controlled";

export function provisionControlled(home) {
  fs.mkdirSync(home, {recursive:true});
  fs.writeFileSync(path.join(home, "profiles.json"), JSON.stringify({
    kind:"gentle-pi.agent_model_profiles", version:1, active,
    profiles:{[active]:{}},
    workflow:{[active]:{orchestratorMode:"organic", controlledEngineering:true}}
  }), {flag:"wx"});
}

export async function controlledState(cwd, configHome, sessionId) {
  const policy = pathToFileURL(path.join(cwd, "lib/orchestrator-mode-policy.ts"));
  const {resolveOrchestratorMode} = await import(policy.href);
  const state = resolveOrchestratorMode({cwd, configHome, sessionId});
  return state.profileName === active && state.mode === "organic" && state.controlledEngineering === true;
}

// Count references only in the changed production files. These are review
// candidates, never an assertion of dead code or a correctness gate.
export function reviewAdditions(ts, files, claim) {
  const references = new Map(), bodies = new Map(), declarations = [];
  for (const {file, before, after} of files) {
    if (!/\.[cm]?tsx?$/.test(file) || /(^|\/)(tests?|__tests__)\/|\.(spec|test)\./.test(file)) continue;
    const existing = new Set();
    function scan(source, prior) {
      const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      function visit(node) {
        if (!prior && ts.isIdentifier(node)) references.set(node.text, (references.get(node.text) ?? 0) + 1);
        const name = node.name?.text;
        const fn = ts.isVariableDeclaration(node) ? node.initializer : node;
        const callable = fn && (ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn));
        if (name && (ts.isInterfaceDeclaration(node) || (callable && fn.body))) {
          const key = file + "#" + name;
          if (prior) existing.add(name);
          const body = callable && fn.body;
          const expression = body && ts.isBlock(body)
            ? body.statements.length === 1 && ts.isReturnStatement(body.statements[0]) && body.statements[0].expression
            : body;
          if (!prior && !existing.has(name)) {
            declarations.push({key, name, kind: !body ? "interface" : expression && ts.isCallExpression(expression) ? "wrapper" : "helper"});
          }
          if (!prior && body && (!ts.isBlock(body) || body.statements.length)) {
            const signature = body.getText(tree);
            if (!bodies.has(signature)) bodies.set(signature, new Set());
            bodies.get(signature).add(key);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(tree);
    }
    if (before !== null) scan(before, true);
    scan(after, false);
  }
  const newFiles = files.filter(f => f.before === null).map(f => f.file);
  const added = new Set(declarations.map(d => d.key));
  const duplicates = [...bodies.values()].filter(keys => keys.size > 1 && [...keys].some(k => added.has(k))).map(keys => [...keys]);
  const singleUse = declarations.filter(d => d.kind !== "helper" && references.get(d.name) === 2).map(d => d.key);
  return {claim, newFiles, singleUse, duplicates, declarations:[...added],
    reviewNone:claim === "none" && (newFiles.length > 0 || added.size > 0)};
}
