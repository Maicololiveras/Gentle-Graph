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
const pinnedInputs = new Map([
  [baselineCommit, "f5c0959b7a067195ab5c2cc9eee50dc20bb30b3f\n91cabbd6b406f3e15c1a06ea094fda231167975e"],
  [mergedCommit, "f8fe57f30b249bb85b7e4ebe6e0b29b74ee4c017\n91cabbd6b406f3e15c1a06ea094fda231167975e"],
]);
const script = fileURLToPath(import.meta.url);
const repo = path.resolve(path.dirname(script), "..");
const fixturePrefix = "gentle-retrieval-";
const shortlistLimit = 15;
const sqliteThreshold = 2000;
const promotionFolder = "benchmark-sqlite-promotion";
const graphDir = ".gentle-graph";
const sqliteFile = "index.sqlite";
const cleanScratch = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };
const fusion = Object.freeze({ k: 60, lexicalDepth: 15, bm25Depth: 15, tieBreak: "path-code-unit-ascending" });
const modes = ["json-cold", "sqlite-current", "sqlite-no-fts", "sqlite-rrf"];
const isWarm = mode => mode !== "json-cold";
const isVariant = mode => mode === "sqlite-no-fts" || mode === "sqlite-rrf";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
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

const hitLandmark = "    const hits=searchIndexedFiles(resolved,intent);";
const sqlGuideLandmark = "    sqlGuide=hits!==undefined;";
const rankLandmark = "    const ranked=rankGuidePaths(scope.knownFiles,words,referenced,new Set(scope.dirty),new Set(hits),testsOnly(intent),priorities);";
const rankWithShadowsLandmark = rankLandmark.replace("priorities);", "priorities,shadows);");

function replaceLandmark(source, original, replacement, name) {
  const index = source.indexOf(original);
  assert(index !== -1 && index === source.lastIndexOf(original), `Expected one exact ${name} landmark`);
  return source.slice(0, index) + replacement + source.slice(index + original.length);
}

function fuseGuidePaths(lexical, bm25, eligible) {
  const lane = (files, depth) => [...new Set(files.filter(eligible))].slice(0, depth);
  const lexicalOrder = lane(lexical.map(row => row.file), fusion.lexicalDepth);
  const bm25Order = lane(bm25, fusion.bm25Depth);
  const scores = new Map();
  for (const order of [lexicalOrder, bm25Order]) {
    order.forEach((file, i) => scores.set(file, (scores.get(file) ?? 0) + 1 / (fusion.k + i + 1)));
  }
  const ranked = [...scores].map(([file, score]) => ({ file, score }))
    .sort((a, b) => b.score - a.score || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .slice(0, shortlistLimit);
  return { ranked, lexicalOrder, bm25Order };
}

// Instrument exact landmarks in the benchmark child only. A changed engine
// must not silently run a different experiment.
function installProbe(guideUrl, mode, probe) {
  const key = Symbol.for(probeKey);
  const access = `globalThis[Symbol.for(${JSON.stringify(probeKey)})]`;
  assert(!Object.hasOwn(globalThis, key), "Shortlist probe already installed");
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== guideUrl) return result;
      assert(result.source != null, "Cannot load source for the retrieval probe");
      let source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
      const eol = source.includes("\r\n") ? "\r\n" : "\n";
      source = replaceLandmark(source, landmark.join(eol), [
        ...landmark.slice(0, 2), `    ${access}.shortlist(candidates);`, landmark[2],
      ].join(eol), "guide shortlist");
      if (isWarm(mode)) {
        const declaration = mode === "sqlite-no-fts" ? hitLandmark.replace("const hits", "let hits") : hitLandmark;
        source = replaceLandmark(source, hitLandmark,
          [declaration, `    ${access}.hits(hits);`].join(eol), "ordered FTS hits");
      }
      if (mode === "sqlite-no-fts") {
        // Preserve sqlGuide and every SQLite hydration path; suppress only
        // the membership boost after observing the real SQL results.
        source = replaceLandmark(source, sqlGuideLandmark,
          [sqlGuideLandmark, "    hits=[];"].join(eol), "SQLite guide gate");
      } else if (mode === "sqlite-rrf") {
        const landmarks = [rankLandmark, rankWithShadowsLandmark].filter(line => source.includes(line));
        assert.equal(landmarks.length, 1, "Expected one known rankGuidePaths signature");
        const [ranking] = landmarks;
        source = replaceLandmark(source, ranking, [
          "    const onlyTests=testsOnly(intent);",
          ranking.replace("const ranked=", "const lexical=").replace("new Set(hits)", "new Set()").replace("testsOnly(intent)", "onlyTests"),
          `    const ranked=${access}.fuse(lexical,hits, file=>scope.paths.has(file) && guideTest(file)===onlyTests);`,
        ].join(eol), "rankGuidePaths");
      }
      return { ...result, source };
    },
  });
  globalThis[key] = probe;
  return () => {
    hooks.deregister();
    delete globalThis[key];
  };
}

// A returned [] is not itself evidence that SQLite ran MATCH. Observe the
// actual production statement's execution and compare its ordered rows.
async function observeSqlSearch(executions) {
  const { DatabaseSync } = await import("node:sqlite");
  const prototype = DatabaseSync.prototype;
  const prepare = prototype.prepare;
  prototype.prepare = function (sql, ...args) {
    const statement = prepare.call(this, sql, ...args);
    if (/\bFROM files_fts WHERE files_fts MATCH \? ORDER BY bm25\(files_fts,/i.test(sql)) {
      const all = statement.all;
      statement.all = function (...bindings) {
        const rows = all.apply(this, bindings);
        executions.push(rows.map(row => String(row.path)));
        return rows;
      };
    }
    return statement;
  };
  return () => { prototype.prepare = prepare; };
}

function isolatedEnv(temp, configFile) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|NODE_|GENTLE_)/i.test(key)));
  return Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: configFile, GIT_ATTR_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
    GIT_CEILING_DIRECTORIES: temp, LC_ALL: "C", NODE_DISABLE_COMPILE_CACHE: "1",
  });
}

function command(program, args, cwd, env, input) {
  return execFileSync(program, args, { cwd, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

function verifyEngine(root, env, requestedCommit) {
  const git = (...args) => command("git", args, root, env).trim();
  assert.equal(fs.realpathSync.native(git("rev-parse", "--show-toplevel")), root, "Expected a Git worktree root");
  const engineCommit = git("rev-parse", "HEAD");
  const engineTree = git("rev-parse", "HEAD^{tree}");
  if (requestedCommit && engineCommit !== requestedCommit) {
    throw new Error(`Engine HEAD does not match --engine-commit: expected ${requestedCommit}, got ${engineCommit}`);
  }
  const pin = supportedTrees.get(engineCommit);
  if (pin) assert.equal(engineTree, pin, `Unexpected engine tree: ${engineCommit} ${engineTree}`);
  const inputs = git("rev-parse", "HEAD:lib", "HEAD:package.json");
  const equivalent = [...pinnedInputs].find(([, expected]) => expected === inputs)?.[0];
  assert(requestedCommit || pin || (root === fs.realpathSync.native(repo) && equivalent),
    `Unsupported engine commit/tree: ${engineCommit} ${engineTree}`);
  assert.equal(git("status", "--porcelain", "--untracked-files=all", "--ignored=matching", "--", "lib/", "package.json"), "",
    "Engine sources and package.json must be unchanged");
  assert(git("ls-files", "-v", "--", "lib/", "package.json").split(/\r?\n/).every(line => line.startsWith("H ")),
    "Engine inputs must not be marked skip-worktree or assume-unchanged");
  const [engineLibTree, enginePackageBlob] = inputs.split(/\r?\n/);
  return { engineCommit, engineTree, engineLibTree, enginePackageBlob,
    engineReferenceCommit: pin ? (engineTree === mergedTree ? mergedCommit : baselineCommit) : equivalent ?? engineCommit,
    engineSelection: requestedCommit ? "explicit-head" : pin ? "pinned-tree" : "default-equivalent-inputs" };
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

function assertClosedSnapshot(dir, pristine = true) {
  const files = fs.readdirSync(dir);
  assert(files.includes(sqliteFile) && !["-wal", "-shm", "-journal"].some(suffix => files.includes(sqliteFile + suffix)),
    `Expected a closed SQLite artifact without sidecars; found ${files.join(", ")}`);
  if (pristine) assert.deepEqual(files, [sqliteFile], "Expected no other graph state in the SQLite seed");
}

function fixtureInventory(root, files) {
  return [...files].sort().map(file => {
    const source = path.join(root, file);
    return { file, sha256: sha256(fs.readFileSync(source)), mtimeMs: fs.statSync(source).mtimeMs };
  });
}

async function inspectSnapshot(root, inventory) {
  const dir = path.join(root, graphDir);
  assertClosedSnapshot(dir);
  const { DatabaseSync } = await import("node:sqlite");
  // A read-only WAL connection can leave its newly created sidecars behind.
  // Use a writable connection for sidecar lifecycle, but execute only SELECTs.
  const db = new DatabaseSync(path.join(dir, sqliteFile));
  let stats;
  try {
    const files = db.prepare("SELECT path, sha256, mtime_ms, preview FROM files").all();
    const fts = db.prepare("SELECT path FROM files_fts").all();
    const joined = db.prepare("SELECT files.path FROM files JOIN files_fts ON files_fts.rowid=files.rowid AND files_fts.path=files.path").all();
    const expected = inventory.map(entry => entry.file);
    for (const [table, rows] of [["files", files], ["files_fts", fts], ["matched files/FTS rowids", joined]]) {
      assert.deepEqual(rows.map(row => row.path).sort(), expected, `Unexpected ${table} snapshot inventory`);
    }
    const byPath = new Map(files.map(row => [row.path, row]));
    for (const entry of inventory) {
      const row = byPath.get(entry.file);
      assert(row.sha256.endsWith(entry.sha256) && row.mtime_ms === entry.mtimeMs && !row.preview,
        `SQLite file is stale or only partially indexed: ${entry.file}`);
    }
    stats = { fileRows: files.length, ftsRows: fts.length, schemaVersion: db.prepare("PRAGMA user_version").get().user_version };
  } finally {
    db.close();
  }
  assertClosedSnapshot(dir);
  return stats;
}

async function runChild() {
  const root = fs.realpathSync.native(process.cwd());
  const temp = fs.realpathSync.native(os.tmpdir());
  assert(path.dirname(root) === temp && path.basename(root).startsWith(fixturePrefix), "Expected an isolated retrieval fixture");
  assert.equal(process.env.GIT_CEILING_DIRECTORIES, temp);
  const { action, query, observe, engineRoot, mode, inventory } = JSON.parse(fs.readFileSync(0, "utf8"));
  assert(path.isAbsolute(engineRoot) && modes.includes(mode), "Invalid retrieval child input");
  const warm = isWarm(mode);
  const dir = path.join(root, graphDir);
  assert.equal(process.env.GENTLE_GRAPH_STORE, warm ? undefined : "json");
  const engineUrl = pathToFileURL(path.join(engineRoot, "lib", "gentle-graph", "index.ts"));
  const closeStore = async () => {
    const { clearMemoryCache } = await import(new URL("./store.ts", engineUrl).href);
    clearMemoryCache(root);
  };
  const result = action === "promote" || action === "prune"
    ? await seedChild(action, { warm, inventory, root, dir, engineUrl, closeStore })
    : await measureChild({ action, query, observe, mode, warm, root, dir, engineUrl, closeStore });
  console.log(JSON.stringify(result));
}

async function seedChild(action, { warm, inventory, root, dir, engineUrl, closeStore }) {
  assert(warm && Array.isArray(inventory), "Invalid SQLite seed input");
  const { graphStatus } = await import(engineUrl.href);
  let indexedFiles;
  try {
    ({ indexedFiles } = graphStatus(root));
  } finally {
    await closeStore();
  }
  assertClosedSnapshot(dir);
  const stats = action === "prune" ? await inspectSnapshot(root, inventory) : {};
  return { indexedFiles, ...stats };
}

async function measureChild({ action, query, observe, mode, warm, root, dir, engineUrl, closeStore }) {
  assert(action === "measure" && nonempty(query) && typeof observe === "boolean", "Invalid retrieval child input");
  if (warm) assertClosedSnapshot(dir);
  else assert(!fs.existsSync(dir), "Expected no persisted graph state");
  const capture = captureShortlist();
  const executions = [], returned = [], fused = [];
  const uninstallSql = warm && observe ? await observeSqlSearch(executions) : undefined;
  const uninstall = observe ? installProbe(new URL("./query-guide.ts", engineUrl).href, mode, {
    shortlist: capture.observe,
    hits(hits) {
      assert(Array.isArray(hits), "Expected SQLite ordered FTS hits, not JSON fallback");
      returned.push([...hits]);
    },
    fuse(lexical, hits, eligible) {
      const result = fuseGuidePaths(lexical, hits, eligible);
      fused.push(result);
      return result.ranked;
    },
  }) : undefined;
  let result;
  try {
    const { graphGuide } = await import(engineUrl.href);
    const finalOrder = graphGuide(query, { projectRoot: root }).recommendedModules.map(m => m.file);
    result = observe ? { finalOrder, candidateOrder: capture.result() } : { finalOrder };
    if (warm && observe) {
      assert.equal(executions.length, 1, "Expected one executed SQLite files_fts MATCH ordered by BM25");
      assert.deepEqual(returned, executions, "Guide BM25 hits differ from actual SQLite rows");
      assert(executions[0].length <= fusion.bm25Depth && new Set(executions[0]).size === executions[0].length,
        "Expected distinct BM25 hits within the lane depth");
      Object.assign(result, { ftsExecuted: true, bm25Order: returned[0] });
    }
    if (mode === "sqlite-rrf") {
      assert.equal(fused.length, 1, "Expected one FTS fusion");
      const { lexicalOrder, bm25Order, ranked } = fused[0];
      assert.deepEqual(result.candidateOrder, ranked.map(row => row.file), "Guide shortlist differs from fused ranking");
      Object.assign(result, { lexicalOrder, eligibleBm25Order: bm25Order });
    }
  } finally {
    uninstall?.();
    uninstallSql?.();
    if (warm) await closeStore();
  }
  // A query can write profile.json; it is never copied into the seed.
  if (warm) assertClosedSnapshot(dir, false);
  return result;
}

function seedSnapshot(root, inventory, runChild) {
  const dir = path.join(root, graphDir);
  const padding = path.join(root, promotionFolder);
  const count = Math.max(0, sqliteThreshold + 16 - inventory.length);
  const owned = [];
  if (count) fs.mkdirSync(padding); // Fail instead of touching a corpus path with this name.
  let promoted;
  try {
    for (let i = 0; i < count; i++) {
      const file = path.join(padding, `padding-${i}.ts`);
      fs.writeFileSync(file, "export const qqzzbenchpadding = 0;\n", { flag: "wx" });
      owned.push(file);
    }
    promoted = runChild("sqlite-current", { action: "promote", inventory });
  } finally {
    for (const file of owned) fs.unlinkSync(file);
    if (count) fs.rmdirSync(padding);
  }
  assert.equal(promoted.indexedFiles, inventory.length + count, "SQLite promotion did not index the full temporary inventory");
  const { indexedFiles, ...verified } = runChild("sqlite-current", { action: "prune", inventory });
  assert.equal(indexedFiles, inventory.length, "SQLite pruning did not restore the frozen file count");
  assertClosedSnapshot(dir);
  const bytes = fs.readFileSync(path.join(dir, sqliteFile));
  const stats = { sha256: sha256(bytes), bytes: bytes.length, promotedFiles: promoted.indexedFiles,
    temporaryFiles: count, ...verified, closedWithoutSidecars: true };
  return { bytes, stats };
}

function measureCohort(lane, rows, measure, fixturePaths, snapshot) {
  const warm = isWarm(lane);
  const variant = isVariant(lane);
  const cases = rows.map(row => {
    try {
      const first = measure(lane, row.query, variant);
      const result = measure(lane, row.query, true);
      if (variant) assert.deepEqual(result, first, "Counterfactual replay changed ordered results");
      else assert.deepEqual(result.finalOrder, first.finalOrder, "Probe changed the public recommendedModules order");
      const { candidateOrder, finalOrder, bm25Order = [] } = result;
      assert([...candidateOrder, ...finalOrder, ...bm25Order].every(file => fixturePaths.has(file)),
        "Guide or FTS returned a path outside the fixture inventory");
      return { ...row, ...result, metrics: scoreCase(row.relevantFiles, candidateOrder, finalOrder) };
    } catch (error) {
      throw new Error(`${lane}/${row.id}: ${error.message}`, { cause: error });
    }
  });
  return {
    mode: warm ? lane : "cold-unscoped-jit-json",
    probe: variant ? "benchmark-only ranking; deterministic replay verified per case"
      : "in-memory shortlist observation; hook-off/on final order verified per case",
    ...(warm ? { snapshotSha256: snapshot.stats.sha256, bm25Depth: fusion.bm25Depth } : {}),
    ...(lane === "sqlite-rrf" ? { fusion } : {}),
    caseCount: cases.length, groups: groupMetrics(cases), cases,
  };
}

function runBenchmark(corpusPath, { enginePath = repo, engineCommit, mode }) {
  // Normalize only the JSON transport; escaped fixture line endings are unchanged.
  const source = fs.readFileSync(corpusPath, "utf8").replaceAll("\r\n", "\n");
  const corpus = validateCorpus(JSON.parse(source));
  const engineRoot = fs.realpathSync.native(enginePath);
  const temp = fs.realpathSync.native(os.tmpdir());
  for (const worktree of [fs.realpathSync.native(repo), engineRoot]) {
    const relativeTemp = path.relative(worktree, temp);
    assert(relativeTemp === ".." || relativeTemp.startsWith(`..${path.sep}`) || path.isAbsolute(relativeTemp),
      "The OS temp directory must be outside both worktrees");
  }
  const root = fs.mkdtempSync(path.join(temp, fixturePrefix));
  try {
    // A real, empty config in scratch works on Git for Windows as well.
    const configFile = path.join(root, ".git", "offline-empty-config");
    fs.mkdirSync(path.dirname(configFile));
    fs.writeFileSync(configFile, "", { flag: "wx" });
    const env = isolatedEnv(temp, configFile);
    const engine = verifyEngine(engineRoot, env, engineCommit);
    const fixtureEnv = { ...env, GIT_AUTHOR_NAME: "Retrieval Benchmark", GIT_COMMITTER_NAME: "Retrieval Benchmark",
      GIT_AUTHOR_EMAIL: "retrieval@example.invalid", GIT_COMMITTER_EMAIL: "retrieval@example.invalid",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
    const git = (...args) => command("git", args, root, fixtureEnv);
    const fixtureCommit = createFixture(root, corpus, git);
    const fixturePaths = new Set([...Object.keys(corpus.files), ...paddingPaths(corpus.padding)]);
    const inventory = fixtureInventory(root, fixturePaths);
    const dir = path.join(root, graphDir);
    const assertClean = () => {
      assert.equal(git("status", "--porcelain", "--untracked-files=all").trim(), "", "Expected a clean fixture");
      assert.equal(git("rev-parse", "HEAD").trim(), fixtureCommit, "Expected the original fixture commit");
    };
    const run = (lane, data) => {
      const childEnv = isWarm(lane) ? env : { ...env, GENTLE_GRAPH_STORE: "json" };
      const input = JSON.stringify({ ...data, mode: lane, engineRoot });
      try {
        return JSON.parse(command(process.execPath, [script, "--retrieval-child"], root, childEnv, input));
      } catch (error) {
        throw new Error(`${data.action}: ${error.message}`, { cause: error });
      }
    };
    let snapshot;
    const measure = (lane, query, observe) => {
      fs.rmSync(dir, cleanScratch);
      assertClean();
      if (isWarm(lane)) {
        fs.mkdirSync(dir);
        const file = path.join(dir, sqliteFile);
        fs.writeFileSync(file, snapshot.bytes, { flag: "wx" });
        assertClosedSnapshot(dir);
        assert.equal(sha256(fs.readFileSync(file)), snapshot.stats.sha256, "SQLite snapshot restore changed bytes");
      }
      return run(lane, { action: "measure", query, observe });
    };
    const cohorts = {};
    for (const lane of mode === "phase2" ? modes : [mode]) {
      if (isWarm(lane) && !snapshot) {
        fs.rmSync(dir, cleanScratch);
        snapshot = seedSnapshot(root, inventory, run);
        assertClean();
        assert.deepEqual(fixtureInventory(root, fixturePaths), inventory, "SQLite seeding changed frozen source bytes or mtimes");
      }
      cohorts[lane] = measureCohort(lane, corpus.cases, measure, fixturePaths, snapshot);
    }
    assertClean();
    assert.deepEqual(fixtureInventory(root, fixturePaths), inventory, "Query runs changed frozen source bytes or mtimes");
    console.log(JSON.stringify({
      baselineCommit, ...engine, fixtureCommit, platform: process.platform, arch: process.arch, node: process.version,
      corpusSha256: sha256(source),
      inventory: { fileCount: inventory.length, sha256: sha256(JSON.stringify(inventory.map(({ file, sha256 }) => [file, sha256]))) },
      ...(snapshot ? { sqliteSnapshot: snapshot.stats } : {}),
      ...(mode === "phase2" ? { mode, cohorts } : cohorts[mode]),
    }, null, 2));
  } finally {
    fs.rmSync(root, cleanScratch);
  }
}

const usage = "Usage: node scripts/bench-retrieval.mjs [--engine-root <worktree>] [--engine-commit <full-oid>] " +
  "[--mode <json-cold|sqlite-current|sqlite-no-fts|sqlite-rrf|phase2>] <retrieval-cases.json>\n\n" +
  "Offline guide retrieval report (JSON). Requires Node >=24 and a supported engine checkout.\n" +
  "--engine-root selects an existing Git worktree (default: this script's worktree).\n" +
  "--engine-commit requires an exact HEAD OID and unchanged engine inputs.\n" +
  "--mode defaults to json-cold; phase2 runs all four cohorts serially with one SQLite seed.\n";

function parseArgs(args) {
  const options = {};
  const flags = new Map([["--engine-root", "enginePath"], ["--engine-commit", "engineCommit"], ["--mode", "mode"]]);
  const validValue = arg => arg && !arg.startsWith("-");
  for (let i = 0; i < args.length - 1; i += 2) {
    const key = flags.get(args[i]);
    assert(key && !Object.hasOwn(options, key) && validValue(args[i + 1]), usage.trimEnd());
    options[key] = args[i + 1];
  }
  const corpusPath = args.at(-1);
  assert(args.length % 2 === 1 && validValue(corpusPath), usage.trimEnd());
  options.mode ??= "json-cold";
  assert(options.mode === "phase2" || modes.includes(options.mode), usage.trimEnd());
  assert(options.engineCommit === undefined || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(options.engineCommit),
    "--engine-commit requires a full lowercase Git OID");
  return [corpusPath, options];
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    assert(Number(process.versions.node.split(".")[0]) >= 24, "Node >=24 is required");
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--retrieval-child") await runChild();
    else if (args.length === 1 && args[0] === "--help") process.stdout.write(usage);
    else runBenchmark(...parseArgs(args));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
