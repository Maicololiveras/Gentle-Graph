import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const baselineCommit = "62505ac066f1f90266c89401dee094a1d5738012";
const mergedCommit = "ece28e8b54737b2b21843b1be42e921473bf8334";
const mergedTree = "18066c0812224976bbac47adb38b96633970f14a";
const supportedTrees = new Map([
  [baselineCommit, "6156b0023d4b47f8f59bb7771072e1c268e81497"],
  [mergedCommit, mergedTree],
  ["134465ea074d6bc37188915dd46d04a3bd430cec", mergedTree],
]);
const script = fileURLToPath(import.meta.url);
const repo = path.resolve(path.dirname(script), "..");
const fixturePrefix = "gentle-retrieval-";
const shortlistLimit = 15;
const categories = new Set(["open", "exact", "http-express", "http-csharp", "semantic-gap"]);
const verbs = new Set(["GET", "POST", "PUT", "DELETE"]);
const metricNames = ["recall@15", "hit@1", "hit@3"];
const probeKey = "gentle-graph.offline-retrieval-benchmark.shortlist";
const landmark = [
  "    const candidates=ranked.map(row=>row.file);",
  "    const singlePass=candidates.length<=3;",
  "    indexSpecificFiles(resolved,candidates,singlePass ? {...batch,followImports:1} : batch);",
];

const nonempty = value => typeof value === "string" && value.trim().length > 0;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const repoRelative = file => typeof file === "string" && file.split("/").every(part =>
  part && part !== "." && part !== ".." && !/[\\:*?"<>|\x00-\x1f]|[. ]$/.test(part) &&
  !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));

function paddingPaths({ count, folder }) {
  return Array.from({ length: count }, (_, i) => `${folder}/neutral-${String(i + 1).padStart(4, "0")}.ts`);
}

function validateFixture(files, padding) {
  assert(record(files) && Object.keys(files).length, "Expected a nonempty files map");
  assert(record(padding) && padding.count === 520 && padding.folder === "archive" && nonempty(padding.source),
    "Expected padding with count: 520, folder: archive and nonempty source");
  const filePaths = new Set();
  const dirs = new Set();
  for (const file of [...Object.keys(files), ...paddingPaths(padding)]) {
    assert(repoRelative(file) && !file.split("/").some(part => part.startsWith(".")), `Invalid fixture path: ${file}`);
    const lower = file.toLowerCase();
    assert(!filePaths.has(lower) && !dirs.has(lower), `Conflicting fixture path: ${file}`);
    filePaths.add(lower);
    for (let dir = path.posix.dirname(lower); dir !== "."; dir = path.posix.dirname(dir)) {
      assert(!filePaths.has(dir), `Conflicting fixture path: ${file}`);
      dirs.add(dir);
    }
  }
  for (const [file, source] of Object.entries(files)) assert(typeof source === "string", `Expected source text: ${file}`);
}

function validateReferences(files, list, id, label) {
  assert(Array.isArray(list) && new Set(list).size === list.length, `${id}: expected unique ${label}`);
  for (const file of list) {
    assert(typeof file === "string" && Object.hasOwn(files, file), `${id}: unknown fixture file in ${label}: ${file}`);
  }
}

export function validateCorpus(corpus) {
  assert(record(corpus) && corpus.schema === 1, "Expected retrieval corpus schema: 1");
  const { files, padding, cases } = corpus;
  validateFixture(files, padding);
  assert(Array.isArray(cases) && cases.length > 0, "Expected nonempty cases");
  const ids = new Set();
  for (const row of cases) {
    assert(record(row) && nonempty(row.id), "Expected a case with a nonempty ID");
    const { id, pair, language, category, query, relevantFiles, distractorFiles, targetSymbol, verb } = row;
    assert(!ids.has(id), `Duplicate case ID: ${id}`);
    ids.add(id);
    assert(nonempty(pair) && nonempty(query), `${id}: expected a nonempty pair and query`);
    assert(language === "en" || language === "es", `${id}: invalid language`);
    assert(categories.has(category), `${id}: invalid category`);
    assert(Array.isArray(relevantFiles) && relevantFiles.length > 0, `${id}: expected nonempty relevantFiles`);
    validateReferences(files, relevantFiles, id, "relevantFiles");
    if (distractorFiles !== undefined) {
      validateReferences(files, distractorFiles, id, "distractorFiles");
      assert(!distractorFiles.some(file => relevantFiles.includes(file)), `${id}: distractorFiles overlap relevantFiles`);
    }
    assert(targetSymbol === undefined || nonempty(targetSymbol), `${id}: invalid targetSymbol`);
    assert(verb === undefined || verbs.has(verb), `${id}: invalid verb`);
  }
  return corpus;
}

export function scoreCase(relevantFiles, candidateOrder, finalOrder) {
  assert(relevantFiles.length > 0, "Cannot score a case without relevant files");
  const shortlist = new Set(candidateOrder.slice(0, shortlistLimit));
  const relevant = new Set(relevantFiles);
  return {
    "recall@15": [...relevant].filter(file => shortlist.has(file)).length / relevant.size,
    "hit@1": Number(relevant.has(finalOrder[0])),
    "hit@3": Number(finalOrder.slice(0, 3).some(file => relevant.has(file))),
  };
}

export function groupMetrics(results) {
  const byLanguage = {}, byCategory = {}, byLanguageCategory = {};
  function add(groups, key, metrics) {
    const group = groups[key] ??= { count: 0, "recall@15": 0, "hit@1": 0, "hit@3": 0 };
    group.count++;
    for (const name of metricNames) group[name] += metrics[name];
  }
  for (const { language, category, metrics } of results) {
    add(byLanguage, language, metrics);
    add(byCategory, category, metrics);
    add(byLanguageCategory[language] ??= {}, category, metrics);
  }
  for (const groups of [byLanguage, byCategory, ...Object.values(byLanguageCategory)]) {
    for (const group of Object.values(groups)) {
      for (const name of metricNames) group[name] /= group.count;
    }
  }
  return { byLanguage, byCategory, byLanguageCategory };
}

export function captureShortlist() {
  const captures = [];
  return {
    observe(candidates) {
      assert(Array.isArray(candidates) && candidates.length <= shortlistLimit, "Expected at most 15 shortlist candidates");
      const snapshot = [...candidates];
      assert(snapshot.every(repoRelative), "Expected repo-relative shortlist paths");
      assert(new Set(snapshot).size === snapshot.length, "Expected unique shortlist paths");
      captures.push(snapshot);
    },
    result() {
      assert(captures.length === 1, `Expected exactly one cold JIT shortlist capture; got ${captures.length}`);
      return captures[0];
    },
  };
}

// Offline benchmark-only observation: replace nothing in the call or its gating.
function installProbe(guideUrl, observe) {
  const key = Symbol.for(probeKey);
  assert(!Object.hasOwn(globalThis, key), "Shortlist probe already installed");
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== guideUrl) return result;
      assert(result.source != null, "Cannot load source for the cold JIT shortlist probe");
      const source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
      const eol = source.includes("\r\n") ? "\r\n" : "\n";
      const original = landmark.join(eol);
      const index = source.indexOf(original);
      assert(index !== -1 && index === source.lastIndexOf(original), "Expected one exact cold JIT shortlist landmark");
      const insertAt = index + landmark.slice(0, 2).join(eol).length + eol.length;
      const observation = `    globalThis[Symbol.for(${JSON.stringify(probeKey)})](candidates);${eol}`;
      return { ...result, source: source.slice(0, insertAt) + observation + source.slice(insertAt) };
    },
  });
  globalThis[key] = observe;
  return () => {
    hooks.deregister();
    delete globalThis[key];
  };
}

function isolatedEnv(temp, configFile) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|NODE_|GENTLE_)/i.test(key)));
  return Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: configFile, GIT_ATTR_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
    GIT_CEILING_DIRECTORIES: temp, LC_ALL: "C", NODE_DISABLE_COMPILE_CACHE: "1", GENTLE_GRAPH_STORE: "json",
  });
}

function command(program, args, cwd, env, input) {
  return execFileSync(program, args, { cwd, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

function verifyEngine(root, env) {
  const git = (...args) => command("git", args, root, env).trim();
  assert.equal(fs.realpathSync(git("rev-parse", "--show-toplevel")), root, "Expected a Git worktree root");
  const engineCommit = git("rev-parse", "HEAD");
  const engineTree = git("rev-parse", "HEAD^{tree}");
  const pin = supportedTrees.get(engineCommit);
  if (pin) assert.equal(engineTree, pin, `Unexpected engine tree: ${engineCommit} ${engineTree}`);
  else {
    // The runner branch may add corpus, test and report files. Accept its
    // default engine only when the pinned engine inputs are still identical.
    assert.equal(root, fs.realpathSync(repo), `Unsupported engine commit/tree: ${engineCommit} ${engineTree}`);
    assert.equal(git("rev-parse", "HEAD:lib", "HEAD:package.json"),
      git("rev-parse", `${baselineCommit}:lib`, `${baselineCommit}:package.json`), "Default engine no longer matches the baseline");
  }
  assert.equal(git("status", "--porcelain", "--untracked-files=all", "--", "lib/", "package.json"), "",
    "Engine sources and package.json must be unchanged");
  return { engineCommit, engineTree, engineReferenceCommit: engineTree === mergedTree ? mergedCommit : baselineCommit };
}

function createFixture(root, corpus, git) {
  const write = (file, content) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { flag: "wx" });
  };
  write(".gitignore", "/.gentle-graph/\n");
  for (const [file, source] of Object.entries(corpus.files)) write(file, source);
  for (const file of paddingPaths(corpus.padding)) write(file, corpus.padding.source);
  git("init", "-q", "--template=", "--object-format=sha1", "--initial-branch=retrieval-fixture");
  git("-c", "core.autocrlf=false", "add", "--all");
  git("-c", "core.autocrlf=false", "-c", "gc.auto=0", "commit", "--no-gpg-sign", "-qm", "Offline retrieval fixture");
  return git("rev-parse", "HEAD").trim();
}

async function runChild() {
  const root = fs.realpathSync(process.cwd());
  const temp = fs.realpathSync(os.tmpdir());
  assert(path.dirname(root) === temp && path.basename(root).startsWith(fixturePrefix), "Expected an isolated retrieval fixture");
  assert.equal(process.env.GIT_CEILING_DIRECTORIES, temp);
  assert.equal(process.env.GENTLE_GRAPH_STORE, "json");
  assert(!fs.existsSync(path.join(root, ".gentle-graph")), "Expected no persisted graph state");
  const { query, observe, engineRoot } = JSON.parse(fs.readFileSync(0, "utf8"));
  assert(nonempty(query) && typeof observe === "boolean" && path.isAbsolute(engineRoot), "Invalid retrieval child input");
  const engineUrl = pathToFileURL(path.join(engineRoot, "lib", "gentle-graph", "index.ts"));
  const capture = captureShortlist();
  const uninstall = observe ? installProbe(new URL("./query-guide.ts", engineUrl).href, capture.observe) : undefined;
  try {
    const { graphGuide } = await import(engineUrl.href);
    const finalOrder = graphGuide(query, { projectRoot: root }).recommendedModules.map(m => m.file);
    const result = observe ? { finalOrder, candidateOrder: capture.result() } : { finalOrder };
    console.log(JSON.stringify(result));
  } finally {
    uninstall?.();
  }
}

function runBenchmark(corpusPath, enginePath = repo) {
  // Git may check out JSON with CRLF on Windows. Normalize only the JSON
  // transport; escaped line endings inside fixture sources are unchanged.
  const source = fs.readFileSync(corpusPath, "utf8").replaceAll("\r\n", "\n");
  const corpus = validateCorpus(JSON.parse(source));
  const engineRoot = fs.realpathSync(enginePath);
  const temp = fs.realpathSync(os.tmpdir());
  for (const worktree of [fs.realpathSync(repo), engineRoot]) {
    const relativeTemp = path.relative(worktree, temp);
    assert(relativeTemp === ".." || relativeTemp.startsWith(`..${path.sep}`) || path.isAbsolute(relativeTemp),
      "The OS temp directory must be outside both worktrees");
  }
  const root = fs.mkdtempSync(path.join(temp, fixturePrefix));
  try {
    // Git for Windows rejects Node's device path (\\\\.\\nul) here. A real,
    // empty config in scratch keeps the fixture independent of user defaults.
    const configFile = path.join(root, ".git", "offline-empty-config");
    fs.mkdirSync(path.dirname(configFile));
    fs.writeFileSync(configFile, "", { flag: "wx" });
    const env = isolatedEnv(temp, configFile);
    const engine = verifyEngine(engineRoot, env);
    const fixtureEnv = { ...env, GIT_AUTHOR_NAME: "Retrieval Benchmark", GIT_COMMITTER_NAME: "Retrieval Benchmark",
      GIT_AUTHOR_EMAIL: "retrieval@example.invalid", GIT_COMMITTER_EMAIL: "retrieval@example.invalid",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
    const git = (...args) => command("git", args, root, fixtureEnv);
    const fixtureCommit = createFixture(root, corpus, git);
    const fixturePaths = new Set([...Object.keys(corpus.files), ...paddingPaths(corpus.padding)]);
    const removeOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };
    const run = (query, observe) => {
      fs.rmSync(path.join(root, ".gentle-graph"), removeOptions);
      assert.equal(git("status", "--porcelain", "--untracked-files=all").trim(), "", "Expected a clean fixture");
      const input = JSON.stringify({ query, observe, engineRoot });
      return JSON.parse(command(process.execPath, [script, "--retrieval-child"], root, env, input));
    };
    const cases = corpus.cases.map(row => {
      const { id, query, relevantFiles } = row;
      try {
        const off = run(query, false);
        const { candidateOrder, finalOrder } = run(query, true);
        assert.deepEqual(finalOrder, off.finalOrder, "Probe changed the public recommendedModules order");
        assert([...candidateOrder, ...finalOrder].every(file => fixturePaths.has(file)), "Guide returned a path outside the fixture inventory");
        return { ...row, candidateOrder, finalOrder, metrics: scoreCase(relevantFiles, candidateOrder, finalOrder) };
      } catch (error) {
        throw new Error(`${id}: ${error.message}`, { cause: error });
      }
    });
    console.log(JSON.stringify({
      baselineCommit, ...engine, fixtureCommit, platform: process.platform, arch: process.arch, node: process.version,
      corpusSha256: createHash("sha256").update(source).digest("hex"), mode: "cold-unscoped-jit-json",
      probe: "in-memory shortlist observation; hook-off/on final order verified per case",
      caseCount: cases.length, groups: groupMetrics(cases), cases,
    }, null, 2));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const usage = "Usage: node scripts/bench-retrieval.mjs [--engine-root <worktree>] <retrieval-cases.json>\n\nOffline cold guide retrieval report (JSON). Requires Node >=24 and a supported engine checkout.\n--engine-root selects an existing Git worktree (default: this script's worktree).\n";
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    assert(Number(process.versions.node.split(".")[0]) >= 24, "Node >=24 is required");
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--retrieval-child") await runChild();
    else if (args.length === 1 && args[0] === "--help") process.stdout.write(usage);
    else if (args.length === 1 && !args[0].startsWith("-")) runBenchmark(args[0]);
    else if (args.length === 3 && args[0] === "--engine-root" && args.slice(1).every(arg => arg && !arg.startsWith("-"))) {
      runBenchmark(args[2], args[1]);
    } else throw new Error(usage.trimEnd());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
