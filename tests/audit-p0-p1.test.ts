import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { graphHint } from "../extensions/gentle-graph.ts";
import { graphGuide, graphInspect } from "../lib/gentle-graph/index.ts";
import { clearMemoryCache } from "../lib/gentle-graph/store.ts";

it("does not resolve TypeScript JSON.parse or string.trim to unrelated Rust functions (Bug #80)", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gg-bug80-"));
  t.after(() => {
    clearMemoryCache(root);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src", "cron.ts"),
    [
      "export function validateCron(expr: string): boolean {",
      "  return expr.length > 0;",
      "}",
      "export function parseSchedule(text: string, name: string) {",
      "  const data = JSON.parse(text);",
      "  const clean = name.trim();",
      "  return validateCron(clean) ? data : null;",
      "}",
    ].join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(root, "src", "usage.rs"),
    [
      "pub fn parse(input: &str) -> usize { input.len() }",
      "pub fn trim(input: &str) -> &str { input }",
    ].join("\n") + "\n"
  );

  // Cold and warm queries must both exclude unrelated Rust targets while keeping validateCron.
  for (const pass of ["cold", "warm"] as const) {
    const matches = graphInspect("parseSchedule", { projectRoot: root });
    assert.equal(matches.length, 1, `Expected 1 match on ${pass}`);
    const callees = matches[0].callees;
    const parseCallee = callees.find(c => c.name === "parse");
    const trimCallee = callees.find(c => c.name === "trim");
    const cronCallee = callees.find(c => c.name === "validateCron");
    assert.equal(parseCallee?.file, undefined, `parse should not resolve to Rust on ${pass}: ${JSON.stringify(parseCallee)}`);
    assert.equal(trimCallee?.file, undefined, `trim should not resolve to Rust on ${pass}: ${JSON.stringify(trimCallee)}`);
    assert.equal(cronCallee?.file, "src/cron.ts", `validateCron should resolve locally on ${pass}`);
  }
});

it("advertises graph_register_pattern under codemode and inspect/impact alongside graph_guide without codemode", () => {
  const withCodemode = graphHint(["read", "codemode", "graph_guide", "graph_inspect", "graph_impact", "graph_register_pattern"]);
  assert.match(withCodemode, /tools\.graph_inspect via codemode/);
  assert.match(withCodemode, /tools\.graph_impact via codemode/);
  assert.match(withCodemode, /tools\.graph_register_pattern via codemode/);

  const withoutCodemode = graphHint(["read", "graph_guide", "graph_inspect", "graph_impact", "graph_register_pattern"]);
  assert.match(withoutCodemode, /graph_guide/);
  assert.match(withoutCodemode, /graph_inspect/);
  assert.match(withoutCodemode, /graph_impact/);
  assert.match(withoutCodemode, /graph_register_pattern/);
});

it("surfaces core hubs, demotes migrations, and guides new projects toward Memory Cards", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gg-core-hub-"));
  t.after(() => {
    clearMemoryCache(root);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  fs.mkdirSync(path.join(root, "src", "core"), { recursive: true });
  fs.mkdirSync(path.join(root, "src", "migrations"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "core", "email.ts"), "export function validateEmail(v: string) { return v.includes('@'); }\n");
  fs.writeFileSync(path.join(root, "src", "migrations", "0001_email.ts"), "export function alterEmailColumn() { return true; }\n");
  fs.writeFileSync(path.join(root, "src", "a.ts"), "import { validateEmail } from './core/email.ts';\nexport const a = () => validateEmail('a@b.c');\n");
  fs.writeFileSync(path.join(root, "src", "b.ts"), "import { validateEmail } from './core/email.ts';\nexport const b = () => validateEmail('x@y.z');\n");

  const guide = graphGuide("validate email", { projectRoot: root });
  assert.equal(guide.recommendedModules[0]?.file, "src/core/email.ts");
  const migrationMod = guide.recommendedModules.find(m => m.file === "src/migrations/0001_email.ts");
  if (migrationMod) assert.ok(migrationMod.score < guide.recommendedModules[0].score, "Migration should score lower than core module");
  assert.ok(
    guide.recommendedModules[0]?.reuseNotes.some(n => /Core hub \(imported by 2 modules\)/.test(n)),
    JSON.stringify(guide.recommendedModules[0]?.reuseNotes)
  );

  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gg-new-proj-"));
  t.after(() => {
    clearMemoryCache(emptyRoot);
    fs.rmSync(emptyRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  const fresh = graphGuide("create billing service", { projectRoot: emptyRoot });
  assert.ok(
    fresh.suggestedPath.some(line => line.includes("Memory Cards") && line.includes("graph_register_pattern")),
    JSON.stringify(fresh.suggestedPath)
  );
});
