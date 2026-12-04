import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { graphImpact, graphInspect } from "../lib/gentle-graph/index.ts";
import { clearMemoryCache } from "../lib/gentle-graph/store.ts";
process.env.GIT_CEILING_DIRECTORIES = path.resolve(os.tmpdir());
await import("./fixtures/trust-relationship-cases.ts");

function setup(t: TestContext, git = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gg-trust-query-"));
  t.after(() => { clearMemoryCache(root); fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); });
  const write = (file: string, source: string) => fs.writeFileSync(path.join(root, file), source);
  write("Operation.cs", "// Operation.Apply\npublic static class Operation {\n  public static void Apply() {}\n}\n");
  if (git) {
    childProcess.execFileSync("git", ["init", "-q"], { cwd: root, windowsHide: true });
    for (let i = 0; i < 500; i++) write(`Pad${i}.cs`, "");
  }
  return { projectRoot: root, write };
}

function observeGit(t: TestContext, before: (args: readonly string[]) => void) {
  const exec = childProcess.execFileSync;
  const stub = t.mock.method(childProcess, "execFileSync", function (...args: Parameters<typeof exec>) {
    before(args[1] ?? []);
    return exec(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
}

it("starts the synchronous inspect search deadline after scope setup", t => {
  const opts = setup(t);
  let now = 0, searched = false;
  t.mock.method(performance, "now", () => now);
  observeGit(t, args => { if (args[0] === "grep") searched = true; else now = 2000; });
  const [result] = graphInspect("Operation.Apply", opts);
  assert.equal(searched, true);
  assert.equal(result.symbol.id, "Operation.cs#Operation.Apply");
  assert.deepEqual(result.trace?.partialReasons ?? [], []);
});

it("keeps legacy partial when only initial bare impact discovery fails", t => {
  const opts = setup(t);
  t.mock.method(performance, "now", () => 0);
  let searches = 0;
  observeGit(t, args => {
    if (args[0] === "grep" && ++searches === 1) throw Object.assign(new Error("Git failure"), { status: 128 });
  });
  opts.write("Bridge.cs", "public static class Bridge {\n  public static void Run() {\n    global::Operation.Apply();\n  }\n}\n");
  const result = graphImpact("Operation.Apply", opts);
  assert(searches > 1);
  assert.deepEqual(result.trace?.partialReasons, ["git-error"]);
  assert.equal(result.partial, true);
  assert.deepEqual(result.directCallers, [{ name: "Bridge.Run", file: "Bridge.cs", line: 2, hop: 1 }]);
});

it("reports the shared Git frontier's existing 256 KiB source exclusion", t => {
  const opts = setup(t);
  t.mock.method(performance, "now", () => 0);
  let fallback = false;
  observeGit(t, args => { if (args[0] === "grep" && args[1] === "-i") fallback = true; });
  opts.write("Oversized.cs", "// operation.apply " + " ".repeat(256 * 1024));
  const [result] = graphInspect("operation.apply", opts);
  assert.equal(fallback, true);
  assert.equal(result.symbol.id, "Operation.cs#Operation.Apply");
  assert.deepEqual(result.trace?.partialReasons, ["source-size-limit"]);
  assert.deepEqual(result.relationships?.paths, []);
});

it("preserves source exclusion for full indexing without coverage", t => {
  const opts = setup(t, false);
  opts.write("Oversized.cs", "public static class Oversized {}\n//" + " ".repeat(256 * 1024));
  assert.deepEqual(graphInspect("Oversized", opts), []);
  assert.deepEqual(graphInspect("Operation.Apply", opts).map(r => [r.symbol.id, r.trace?.partialReasons ?? []]),
    [["Operation.cs#Operation.Apply", []]]);
});
