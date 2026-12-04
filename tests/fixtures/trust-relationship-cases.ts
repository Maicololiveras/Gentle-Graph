import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { graphImpact, graphInspect } from "../../lib/gentle-graph/index.ts";
import { clearMemoryCache } from "../../lib/gentle-graph/store.ts";

for (const braced of [false, true]) it(braced ? "retains a braced bridge and its convergent entry as inferred" :
  "publishes independent executable paths, exact sites, and separate C# import context", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gg-trust-rel-"));
  t.after(() => { clearMemoryCache(root); fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); });
  const files = {
    "Operation.cs": "namespace Work;\npublic static class Operation {\n  public static void Apply() {}\n  public static object ApplyCommand { get; }\n}\n",
    "Panel.cs": "namespace UI;\npublic static class Panel {\n  public static void Open() {\n    global::UI.Bridge.FromPanel();\n  }\n}\n",
    "Installer.cs": "namespace Setup;\npublic static class Installer {\n  public static void Install() {\n    global::UI.Bridge.FromInstaller();\n  }\n}\n",
    "Bridge.cs": "namespace UI;\npublic static class Bridge {\n  public static void FromPanel() {\n" +
      (braced ? "    if (true) {\n      global::Work.Operation.Apply();\n    }\n" : "    global::Work.Operation.Apply();\n") + "  }\n  public static void FromInstaller() {\n    global::Work.Operation.Apply();\n  }\n}\n",
    "Factory.cs": "namespace UI;\npublic class Factory {\n  private dynamic Operation;\n  public void TryApply() {\n    Operation.Apply();\n  }\n}\n",
    "Typed.cs": "namespace Work;\npublic class Typed {\n  public void TryApply() {\n    Operation.Apply();\n  }\n}\n",
    "Wrong.cs": "namespace Other;\npublic static class Wrong {\n  public static void Run() {\n    System.Action Apply = () => {};\n    Apply();\n  }\n}\n",
    "Decoy.cs": 'namespace UI;\npublic class Decoy {\n  public void Fake() {\n    if (true) {\n      static void Apply() {\n        global::Work.Operation.Apply();\n      }\n      // global::Work.Operation.Apply();\n      var label = "global::Work.Operation.Apply();";\n    }\n  }\n}\n',
    "Binding.xaml": '<Button Command="{Binding ApplyCommand}" />',
    "Screen.cs": "using Work;\nnamespace UI;\npublic class Screen {}\n",
    "Overload.cs": "namespace Work;\npublic static class Overload {\n  public static void Run(int n) {}\n  public static void Run(string s) {}\n}\n",
    "Request.cs": "namespace Work;\npublic static class Request {\n  public static void Send() {\n    global::Work.Overload.Run(0);\n  }\n}\n",
  };
  for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(root, file), source);
  const opts = { projectRoot: root, depth: 2 };
  const target = "Operation.cs#Operation.Apply";
  const link = (caller: string, file: string, line: number, callee: string, targetFile: string) =>
    ({ caller, file, line, callee, targetFile, evidence: "resolved" });
  const panel = braced ? { caller: "Bridge.FromPanel", file: "Bridge.cs", callee: "Operation.Apply", evidence: "inferred" }
    : link("Bridge.FromPanel", "Bridge.cs", 4, "Operation.Apply", "Operation.cs");
  const installer = link("Bridge.FromInstaller", "Bridge.cs", braced ? 9 : 7, "Operation.Apply", "Operation.cs");
  const expected = [
    [panel], [installer],
    [link("Panel.Open", "Panel.cs", 4, "Bridge.FromPanel", "Bridge.cs"), panel],
    [link("Installer.Install", "Installer.cs", 4, "Bridge.FromInstaller", "Bridge.cs"), installer],
    [{ caller: "Typed.TryApply", file: "Typed.cs", callee: "Operation.Apply", evidence: "inferred" }],
  ];
  const sorted = <T extends {caller:string}>(paths: T[][]) => [...paths].sort((a, b) => a[0].caller.localeCompare(b[0].caller));
  for (const result of [graphInspect(target, opts)[0], graphImpact(target, opts)]) {
    assert.deepEqual(sorted(result.relationships?.paths ?? []), sorted(expected));
    assert.deepEqual(result.relationships?.context, [{ kind: "import", file: "Screen.cs" }]);
  }
  const binding = graphInspect("Operation.cs#ApplyCommand", opts)[0];
  assert.deepEqual(binding.relationships?.paths, []);
  assert(binding.relationships?.context.some(site=>site.kind === "binding" && site.file === "Binding.xaml" && site.line === 1));
  const ambiguous = graphInspect("Overload.Run", opts);
  assert.equal(ambiguous.length, 2);
  for (const alternative of ambiguous) assert.deepEqual(alternative.relationships?.paths, []);

  const expired = graphImpact(target, { projectRoot: root, budgetMs: 0 });
  assert.equal(expired.partial, true);
  assert.deepEqual(expired.relationships?.paths, []);
  assert.deepEqual(expired.trace?.partialReasons, ["deadline"]);
});

const inferredApply = (caller: string) => ({ caller, file: "Entry.cs", callee: "Operation.Apply", evidence: "inferred" });

function applyRelationships(t: TestContext, entry: string, staticTarget = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gg-trust-receivers-"));
  t.after(() => { clearMemoryCache(root); fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); });
  const modifier = staticTarget ? "static " : "";
  fs.writeFileSync(path.join(root, "Operation.cs"), `namespace Work;\npublic ${modifier}class Operation {\n  public ${modifier}int Apply() => 2;\n}\n`);
  fs.writeFileSync(path.join(root, "Entry.cs"), `namespace Work;\n${entry}`);
  const target = "Operation.cs#Operation.Apply", opts = { projectRoot: root };
  return [graphInspect(target, opts)[0].relationships?.paths, graphImpact(target, opts).relationships?.paths];
}

it("scopes dynamic receivers to their declaring method or type", t => {
  const paths = applyRelationships(t, `public class Entry {
  public void LateBound(dynamic Operation) {
    Operation.Apply();
  }
  public void StaticCall() {
    Operation.Apply();
  }
  public void Local() {
    dynamic operation = null;
    operation.Apply();
  }
  public void ExactCall() {
    global::Work.Operation.Apply();
  }
}
public class Factory {
  private dynamic Operation;
  public void LateBound() {
    Operation.Apply();
  }
}
`, true);
  for (const result of paths) assert.deepEqual(result?.slice().sort((a, b) => a[0].caller.localeCompare(b[0].caller)), [
    [{ ...inferredApply("Entry.ExactCall"), evidence: "resolved", line: 14, targetFile: "Operation.cs" }],
    [inferredApply("Entry.StaticCall")],
  ]);
});

it("infers an untyped deconstructed receiver but rejects a conflicting hint", t => {
  const paths = applyRelationships(t, `public class Entry {
  public void Deconstructed() {
    var (operation, value) = (new Operation(), 2);
    operation.Apply();
  }
  public void Conflicting(Other operation) {
    var typed = new Operation();
    var ignored = typed.Apply();
    operation.Apply();
  }
}
`);
  for (const result of paths) assert.deepEqual(result, [[inferredApply("Entry.Deconstructed")]]);
});

it("does not infer calls through subsequent dynamic declarators", t => {
  const paths = applyRelationships(t, `public class Entry {
  private dynamic field = null, fieldReceiver = null;
  public void Field() {
    fieldReceiver.Apply();
  }
  public void Local() {
    dynamic first = System.Tuple.Create(1, 2), operation = null;
    operation.Apply();
  }
}
`);
  assert.deepEqual(paths, [[], []]);
});

it("keeps legacy JS caller coordinates without publishing declaration lines as callsites", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gg-trust-js-"));
  t.after(() => { clearMemoryCache(root); fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); });
  fs.writeFileSync(path.join(root, "operation.ts"), "export function operation() {}\n");
  fs.writeFileSync(path.join(root, "entry.ts"), 'import { operation } from "./operation";\nexport function discoverAgentsIn() {\n  operation();\n}\n');
  fs.writeFileSync(path.join(root, "decoy.ts"), 'import { operation } from "./operation";\n');
  const opts = { projectRoot: root };
  const inspect = graphInspect("operation", opts)[0];
  const impact = graphImpact("operation", opts);
  for (const callers of [inspect.callers, impact.directCallers]) {
    assert.deepEqual(callers.find(c => c.file === "entry.ts"), { file: "entry.ts", name: "discoverAgentsIn", line: 2, hop: 1 });
  }
  for (const result of [inspect, impact]) {
    assert.deepEqual(result.relationships?.paths, [[{ caller: "discoverAgentsIn", file: "entry.ts", callee: "operation", evidence: "inferred" }]]);
    assert(result.relationships?.context.some(c => c.kind === "import" && c.file === "decoy.ts"));
  }
});
