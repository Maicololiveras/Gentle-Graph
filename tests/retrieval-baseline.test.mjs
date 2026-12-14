import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { captureShortlist, groupMetrics, scoreCase, validateCorpus } from "../scripts/bench-retrieval.mjs";

const script = fileURLToPath(new URL("../scripts/bench-retrieval.mjs", import.meta.url));
const runCli = (...args) => {
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  assert.ifError(error);
  return { status, stdout: stdout.replaceAll("\r\n", "\n"), stderr: stderr.replaceAll("\r\n", "\n") };
};

const cleanScratch = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

function scratchEngine(t) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const scratch = fs.mkdtempSync(path.join(temp, "retrieval-cli-engine-"));
  t.after(() => fs.rmSync(scratch, cleanScratch));
  const root = path.join(scratch, "engine");
  fs.mkdirSync(root);
  // Copy the running worktree, including new engine modules, without its Git history or dependencies.
  for (const input of ["lib", "package.json"]) {
    fs.cpSync(fileURLToPath(new URL(`../${input}`, import.meta.url)), path.join(root, input), { recursive: true });
  }
  const config = path.join(scratch, "empty.gitconfig");
  fs.writeFileSync(config, "", { flag: "wx" });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: config, GIT_CONFIG_GLOBAL: config,
    GIT_ATTR_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: temp,
    GIT_AUTHOR_NAME: "Retrieval Smoke Test", GIT_COMMITTER_NAME: "Retrieval Smoke Test",
    GIT_AUTHOR_EMAIL: "retrieval-smoke@example.invalid", GIT_COMMITTER_EMAIL: "retrieval-smoke@example.invalid",
  });
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git("init", "-q", "--template=", "--object-format=sha1", "--initial-branch=retrieval-smoke");
  git("-c", "core.autocrlf=false", "add", "--", "lib/", "package.json");
  git("-c", "gc.auto=0", "commit", "--no-gpg-sign", "-qm", "Smoke engine from worktree bytes");
  const [engineCommit, engineTree, engineLibTree, enginePackageBlob] =
    git("rev-parse", "HEAD", "HEAD^{tree}", "HEAD:lib", "HEAD:package.json").split(/\r?\n/);
  return { root, engineCommit, engineTree, engineLibTree, enginePackageBlob };
}

// Public named references apply only when both input objects match exactly.
const namedReferences = new Map([
  ["f5c0959b7a067195ab5c2cc9eee50dc20bb30b3f:91cabbd6b406f3e15c1a06ea094fda231167975e", "62505ac066f1f90266c89401dee094a1d5738012"],
  ["f8fe57f30b249bb85b7e4ebe6e0b29b74ee4c017:91cabbd6b406f3e15c1a06ea094fda231167975e", "ece28e8b54737b2b21843b1be42e921473bf8334"],
]);

function assertEngineIdentity(report, engine) {
  const { engineCommit, engineTree, engineLibTree, enginePackageBlob } = engine;
  assert.equal(report.engineSelection, "explicit-head");
  assert.equal(report.engineCommit, engineCommit);
  assert.equal(report.engineTree, engineTree);
  assert.equal(report.engineLibTree, engineLibTree);
  assert.equal(report.enginePackageBlob, enginePackageBlob);
  assert.equal(report.engineReferenceCommit, namedReferences.get(`${engineLibTree}:${enginePackageBlob}`) ?? engineCommit);
}

const help = "Usage: node scripts/bench-retrieval.mjs [--engine-root <worktree>] [--engine-commit <full-oid>] " +
  "[--mode <json-cold|sqlite-current|sqlite-no-fts|sqlite-rrf|phase2>] <retrieval-cases.json>\n\n" +
  "Offline guide retrieval report (JSON). Requires Node >=24 and a supported engine checkout.\n" +
  "--engine-root selects an existing Git worktree (default: this script's worktree).\n" +
  "--engine-commit requires an exact HEAD OID and unchanged engine inputs.\n" +
  "--mode defaults to json-cold; phase2 runs all four cohorts serially with one SQLite seed.\n";

test("CLI documents the controls and preserves the missing worktree and corpus errors", () => {
  assert.deepEqual(runCli("--help"), { status: 0, stdout: help, stderr: "" });
  assert.deepEqual(runCli("--engine-root"), { status: 1, stdout: "", stderr: help });
  assert.deepEqual(runCli("--engine-root", "engine"), { status: 1, stdout: "", stderr: help });
});

test("CLI rejects unknown modes and abbreviated engine identities without opening the corpus", () => {
  assert.deepEqual(runCli("--mode", "sqlite", "unused.json"), { status: 1, stdout: "", stderr: help });
  assert.deepEqual(runCli("--engine-commit", "049fa71", "unused.json"), {
    status: 1, stdout: "", stderr: "--engine-commit requires a full lowercase Git OID\n",
  });
});

const row = {
  id: "receipt-es", pair: "receipt", language: "es", category: "semantic-gap",
  query: "emitir comprobante", relevantFiles: ["src/receipt.ts", "src/record.ts"],
};
const corpus = {
  schema: 1, files: { "src/receipt.ts": "export const receipt = 1;", "src/record.ts": "export const record = 1;" },
  padding: { count: 520, folder: "archive", source: "export const neutral = 0;" }, cases: [row],
};

test("CLI measures one cold case with isolated Git config and probe parity", t => {
  const engine = scratchEngine(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retrieval-cli-smoke-"));
  t.after(() => fs.rmSync(root, cleanScratch));
  const input = path.join(root, "corpus.json");
  const json = JSON.stringify({ ...corpus, cases: [{ ...row, query: "receipt" }] }, null, 2);
  fs.writeFileSync(input, json.replaceAll("\n", "\r\n"));
  const result = runCli("--engine-root", engine.root, "--engine-commit", engine.engineCommit, input);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assertEngineIdentity(report, engine);
  assert.equal(report.caseCount, 1);
  assert.equal(report.mode, "cold-unscoped-jit-json");
  assert.equal(report.corpusSha256, createHash("sha256").update(json).digest("hex"));
  assert.match(report.fixtureCommit, /^[0-9a-f]{40}$/);
  assert.ok(report.cases[0].candidateOrder.includes("src/receipt.ts"));
  assert.deepEqual(report.cases[0].metrics, scoreCase(row.relevantFiles,
    report.cases[0].candidateOrder, report.cases[0].finalOrder));
});


test("CLI measures the three warm treatments on one verified snapshot and retains the cold control", t => {
  const engine = scratchEngine(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retrieval-cli-phase2-"));
  t.after(() => fs.rmSync(root, cleanScratch));
  const input = path.join(root, "corpus.json");
  const json = JSON.stringify({
    ...corpus, files: { ...corpus.files,
      "src/record.ts": "export function receiptToken() { return 1; }",
      "src/fixture.test.ts": "export function receiptHelper() { return 2; }",
    }, cases: [{ ...row, query: "receipt" }],
  });
  fs.writeFileSync(input, json);
  const result = runCli("--engine-root", engine.root, "--engine-commit", engine.engineCommit, "--mode", "phase2", input);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(fs.readFileSync(input, "utf8"), json);
  assert.deepEqual(fs.readdirSync(root), ["corpus.json"]);
  const report = JSON.parse(result.stdout);
  assertEngineIdentity(report, engine);
  assert.equal(report.mode, "phase2");
  assert.equal(report.corpusSha256, createHash("sha256").update(json).digest("hex"));
  assert.equal(report.inventory.fileCount, 523);
  assert.match(report.inventory.sha256, /^[0-9a-f]{64}$/);
  assert.match(report.sqliteSnapshot.sha256, /^[0-9a-f]{64}$/);
  assert.ok(report.sqliteSnapshot.promotedFiles > 2000);
  assert.equal(report.sqliteSnapshot.fileRows, 523);
  assert.equal(report.sqliteSnapshot.ftsRows, 523);
  assert.equal(report.sqliteSnapshot.closedWithoutSidecars, true);

  const { "json-cold": cold, "sqlite-current": stock, "sqlite-no-fts": noFts, "sqlite-rrf": rrf } = report.cohorts;
  assert.equal(cold.mode, "cold-unscoped-jit-json");
  assert.equal(cold.cases[0].bm25Order, undefined);
  for (const [cohort, mode] of [[stock, "sqlite-current"], [noFts, "sqlite-no-fts"], [rrf, "sqlite-rrf"]]) {
    assert.equal(cohort.mode, mode);
    assert.equal(cohort.snapshotSha256, report.sqliteSnapshot.sha256);
    assert.equal(cohort.cases[0].ftsExecuted, true);
    assert.equal(cohort.caseCount, 1);
    const measured = cohort.cases[0];
    assert.ok(measured.bm25Order.includes("src/record.ts"));
    assert.deepEqual(measured.bm25Order, stock.cases[0].bm25Order);
    assert.deepEqual(measured.metrics, scoreCase(row.relevantFiles, measured.candidateOrder, measured.finalOrder));
    assert.deepEqual(cohort.groups, groupMetrics(cohort.cases));
  }
  assert.deepEqual(cold.cases[0].candidateOrder, ["src/receipt.ts"]);
  assert.ok(stock.cases[0].candidateOrder.includes("src/record.ts"));
  assert.deepEqual(noFts.cases[0].candidateOrder, ["src/receipt.ts"]);
  assert.deepEqual(rrf.fusion, { k: 60, lexicalDepth: 15, bm25Depth: 15, tieBreak: "path-code-unit-ascending" });
  assert.deepEqual(rrf.cases[0].lexicalOrder, ["src/receipt.ts"]);
  assert.ok(rrf.cases[0].bm25Order.includes("src/fixture.test.ts"));
  assert.deepEqual(rrf.cases[0].eligibleBm25Order, rrf.cases[0].bm25Order.filter(file => file !== "src/fixture.test.ts"));
  assert.deepEqual(rrf.cases[0].candidateOrder, ["src/receipt.ts", "src/record.ts"]);

  const wrongCommit = "0".repeat(engine.engineCommit.length);
  const mismatch = runCli("--engine-root", engine.root, "--engine-commit", wrongCommit, input);
  assert.deepEqual(mismatch, { status: 1, stdout: "",
    stderr: `Engine HEAD does not match --engine-commit: expected ${wrongCommit}, got ${engine.engineCommit}\n` });
});

test("recall divides distinct gold found by all gold; hits use final positions 1 and 3", () => {
  const distractor = "src/noise.ts";
  assert.deepEqual(scoreCase(row.relevantFiles, [row.relevantFiles[0]], [row.relevantFiles[1]]), {
    "recall@15": 0.5, "hit@1": 1, "hit@3": 1,
  });
  assert.deepEqual(scoreCase(row.relevantFiles, [row.relevantFiles[0], row.relevantFiles[0]],
    [distractor, "src/helper.ts", row.relevantFiles[0]]), { "recall@15": 0.5, "hit@1": 0, "hit@3": 1 });
  assert.deepEqual(scoreCase(row.relevantFiles, [...row.relevantFiles],
    [distractor, "src/helper.ts", "src/other.ts", row.relevantFiles[0]]), { "recall@15": 1, "hit@1": 0, "hit@3": 0 });
});

test("recall includes position 15 but ignores position 16", () => {
  const candidates = [...Array.from({ length: 14 }, (_, i) => `src/noise-${i}.ts`), ...row.relevantFiles];
  assert.deepEqual(scoreCase(row.relevantFiles, candidates, []), { "recall@15": 0.5, "hit@1": 0, "hit@3": 0 });
});

test("groups are case macro-averages with counts", () => {
  const metrics = (recall, first, third) => ({ "recall@15": recall, "hit@1": first, "hit@3": third });
  const results = [
    { language: "es", category: "open", metrics: metrics(0.5, 0, 1) },
    { language: "es", category: "open", metrics: metrics(0, 0, 0) },
    { language: "en", category: "open", metrics: metrics(1, 1, 1) },
    { language: "es", category: "exact", metrics: metrics(1, 1, 1) },
  ];
  assert.deepEqual(groupMetrics(results), {
    byLanguage: { es: { count: 3, ...metrics(0.5, 1 / 3, 2 / 3) }, en: { count: 1, ...metrics(1, 1, 1) } },
    byCategory: { open: { count: 3, ...metrics(0.5, 1 / 3, 2 / 3) }, exact: { count: 1, ...metrics(1, 1, 1) } },
    byLanguageCategory: { es: { open: { count: 2, ...metrics(0.25, 0, 0.5) }, exact: { count: 1, ...metrics(1, 1, 1) } },
      en: { open: { count: 1, ...metrics(1, 1, 1) } } },
  });
});

test("capture takes a snapshot, distinguishes empty from missing, and rejects invalid captures", () => {
  assert.throws(() => captureShortlist().result(), /expected exactly one.*got 0/i);
  const empty = captureShortlist();
  empty.observe([]);
  assert.deepEqual(empty.result(), []);
  empty.observe([]);
  assert.throws(() => empty.result(), /expected exactly one.*got 2/i);

  const capture = captureShortlist();
  const input = ["src/receipt.ts", "src/record.ts"];
  capture.observe(input);
  input.reverse();
  assert.deepEqual(capture.result(), row.relevantFiles);
  for (const [bad, reason] of [
    [Array.from({ length: 16 }, (_, i) => `src/noise-${i}.ts`), /at most 15/i],
    [["src/receipt.ts", "src/receipt.ts"], /unique/i],
    [["../outside.ts"], /repo-relative/i],
  ]) assert.throws(() => captureShortlist().observe(bad), reason);
});

test("corpus schema rejects duplicate IDs, empty gold and broken references", () => {
  assert.equal(validateCorpus(corpus), corpus);
  assert.throws(() => validateCorpus({ ...corpus, cases: [row, row] }), /duplicate case id/i);
  assert.throws(() => validateCorpus({ ...corpus, cases: [{ ...row, relevantFiles: [] }] }), /nonempty relevantFiles/i);
  assert.throws(() => validateCorpus({ ...corpus, cases: [{ ...row, relevantFiles: ["missing.ts"] }] }), /unknown fixture file/i);
  assert.throws(() => validateCorpus({ ...corpus, cases: [{ ...row, distractorFiles: ["missing.ts"] }] }), /unknown fixture file/i);
  assert.throws(() => validateCorpus({ ...corpus, files: { ".git/config": "" } }), /invalid fixture path/i);
});
