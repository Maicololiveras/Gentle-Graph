import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { graphGuide, graphRegisterPattern, graphStatus } from "../lib/gentle-graph/index.ts";
import { graphDir } from "../lib/gentle-graph/graph-dir.ts";
import { clearMemoryCache, jsonOnly } from "../lib/gentle-graph/store.ts";

function sandbox(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "gentle-graph-dir-"));
  const external = path.join(base, "cache");
  const roots: string[] = [];
  const previous = process.env.GENTLE_GRAPH_DIR;
  process.env.GENTLE_GRAPH_DIR = external;
  t.after(() => {
    if (previous === undefined) delete process.env.GENTLE_GRAPH_DIR;
    else process.env.GENTLE_GRAPH_DIR = previous;
    for (const root of roots) clearMemoryCache(root);
    fs.rmSync(base, { recursive: true, force: true });
  });
  return {
    external,
    worktree(name: string) {
      const root = path.join(base, name, "app");
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
      fs.writeFileSync(path.join(root, "src", "auth.ts"), "export function verifyToken(token: string): boolean {\n  return token.length > 0;\n}\n");
      roots.push(root);
      return root;
    }
  };
}

function writeGuide(file: string, entry: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const pattern = { id: "auth:" + entry, domain: "auth", entry, guidance: "Validate tokens with verifyToken.", files: ["src/auth.ts"], updatedAt: "2026-01-01T00:00:00.000Z", stale: false };
  fs.writeFileSync(file, JSON.stringify({ version: 1, patterns: [pattern] }, null, 2));
}

const matching = (root: string) => graphGuide("validate a token", { projectRoot: root }).matchingPatterns.map(p => p.entry);

it("keeps each worktree's index and guide in its own folder under GENTLE_GRAPH_DIR", t => {
  const { external, worktree } = sandbox(t);
  const left = worktree("left"), right = worktree("right");
  graphRegisterPattern("auth", "src/auth.ts", "Validate tokens with verifyToken.", ["src/auth.ts"], left);
  assert.equal(graphStatus(left).registeredPatterns, 1);
  assert.equal(graphStatus(right).registeredPatterns, 0);
  assert.deepEqual(fs.readdirSync(left), ["src"]);
  assert.deepEqual(fs.readdirSync(right), ["src"]);
  assert.deepEqual(fs.readdirSync(external).sort(), [graphDir(left), graphDir(right)].map(dir => path.basename(dir)).sort());
  assert.notEqual(graphDir(left), graphDir(right));
  assert.ok(fs.existsSync(path.join(graphDir(left), "guide.json")));
  assert.ok(fs.existsSync(path.join(graphDir(left), "index.json")));
  assert.ok(fs.existsSync(path.join(graphDir(right), "index.json")));
});

it("resolves a relative GENTLE_GRAPH_DIR against the worktree", t => {
  const { worktree } = sandbox(t);
  const root = worktree("relative");
  process.env.GENTLE_GRAPH_DIR = path.join("..", "cache");
  assert.equal(path.dirname(graphDir(root)), path.join(fs.realpathSync.native(root), "..", "cache"));
});

it("keeps the index out of SQLite when GENTLE_GRAPH_DIR is a UNC share", { skip: process.platform !== "win32" }, t => {
  const { worktree } = sandbox(t);
  const root = worktree("network");
  assert.equal(jsonOnly(root), false);
  process.env.GENTLE_GRAPH_DIR = String.raw`\\server\share\cache`;
  assert.equal(jsonOnly(root), true);
});

it("reads and updates a worktree guide even when an external guide exists", t => {
  const { worktree } = sandbox(t);
  const root = worktree("shared");
  const shared = path.join(root, ".gentle-graph", "guide.json");
  const external = path.join(graphDir(root), "guide.json");
  writeGuide(shared, "src/auth.ts#verifyToken");
  writeGuide(external, "src/auth.ts#external");
  const before = fs.readFileSync(external, "utf8");
  assert.deepEqual(matching(root), ["src/auth.ts#verifyToken"]);
  graphRegisterPattern("auth", "src/auth.ts", "Keep token checks in src/auth.ts.", ["src/auth.ts"], root);
  assert.deepEqual(JSON.parse(fs.readFileSync(shared, "utf8")).patterns.map((p: { entry: string }) => p.entry), ["src/auth.ts#verifyToken", "src/auth.ts"]);
  assert.equal(fs.readFileSync(external, "utf8"), before);
  assert.deepEqual(fs.readdirSync(path.dirname(shared)), ["guide.json"]);
});

it("serves queries from a read-only worktree guide and reports a failed pattern write", { skip: process.getuid?.() === 0 && "root ignores file permissions" }, t => {
  const { worktree } = sandbox(t);
  const root = worktree("readonly");
  const dir = path.join(root, ".gentle-graph"), shared = path.join(dir, "guide.json");
  writeGuide(shared, "src/auth.ts#verifyToken");
  fs.chmodSync(shared, 0o444);
  fs.chmodSync(dir, 0o555);
  try {
    assert.deepEqual(matching(root), ["src/auth.ts#verifyToken"]);
    assert.throws(() => graphRegisterPattern("auth", "src/auth.ts", "Keep token checks in src/auth.ts.", ["src/auth.ts"], root),
      process.platform === "win32" ? { message: "Guide is read-only: " + shared } : { code: "EACCES" });
  } finally {
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(shared, 0o644);
  }
  assert.equal(JSON.parse(fs.readFileSync(shared, "utf8")).patterns.length, 1);
  assert.equal(fs.existsSync(path.join(graphDir(root), "guide.json")), false);
  assert.deepEqual(fs.readdirSync(dir), ["guide.json"]);
});

it("keeps a read-only worktree guide unchanged in a writable directory", { skip: process.getuid?.() === 0 && "root ignores file permissions" }, t => {
  const { worktree } = sandbox(t);
  const root = worktree("readonly-file");
  const dir = path.join(root, ".gentle-graph"), shared = path.join(dir, "guide.json");
  writeGuide(shared, "src/auth.ts#verifyToken");
  const guide = JSON.parse(fs.readFileSync(shared, "utf8"));
  guide.patterns.push({ ...guide.patterns[0], id: "auth:src/auth.ts#revokeToken", entry: "src/auth.ts#revokeToken" });
  fs.writeFileSync(shared, JSON.stringify(guide, null, 2));
  fs.chmodSync(shared, 0o444);
  const before = fs.readFileSync(shared);
  try {
    assert.ok(matching(root).includes("src/auth.ts#verifyToken"));
    assert.deepEqual(fs.readFileSync(shared), before);
    assert.throws(() => graphRegisterPattern("auth", "src/auth.ts", "Keep token checks in src/auth.ts.", ["src/auth.ts"], root),
      { message: "Guide is read-only: " + shared });
    assert.deepEqual(fs.readFileSync(shared), before);
  } finally {
    fs.chmodSync(shared, 0o644);
  }
  assert.equal(fs.existsSync(path.join(graphDir(root), "guide.json")), false);
  assert.deepEqual(fs.readdirSync(dir), ["guide.json"]);
});
