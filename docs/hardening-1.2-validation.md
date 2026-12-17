# Gentle Graph 1.2 hardening: review and validation

Scope: candidate branch, compared against main 9210d99. This is not a release.
There are no declared npm runtime dependencies, no changed latency budgets, and
no paid model calls. Verify the candidate's exact SHA before comparing results.

## What this branch addresses

| Reference | Candidate change or outstanding decision |
| --- | --- |
| [#87](https://github.com/Maicololiveras/Gentle-Graph/pull/87) | The CLI used raw TypeScript entrypoints inside npm's node_modules. A built-in Node build now stages JavaScript at pack time, keeping the original TypeScript for the Gentle Shell extension. CI installs a real tarball in a clean project, executes the npm shim, and verifies both stdio entrypoints with a Git-backed tool call. This does not certify each of the ten agent UIs. |
| [#85](https://github.com/Maicololiveras/Gentle-Graph/pull/85) | Integrated the three-commit candidate: reuse adjacent folder classification and identical clean cold previews; rerank on inventory change and keep source-content revalidation. Its earlier 6/6 run was on a different head. |
| [#78](https://github.com/Maicololiveras/Gentle-Graph/pull/78) | Integrated literal Laravel web-route, PSR-4 handler and same-package frontend evidence. Tests cover explicit methods and path, duplicate routes, scoped JIT and isolation between Composer packages. The Laravel parser loads only on demand. No dynamic controller resolution, inferred API prefix or runtime trace. |
| [#61](https://github.com/Maicololiveras/Gentle-Graph/issues/61) | Inspect/impact and status report observed exclusions. UTF-16/invalid UTF-8 or binary data are not indexed as empty UTF-8 source. Counts reflect observed source-like files, not ignored directories the inventory never visited or unscanned JIT candidates. Some repeated scans are conservatively deduplicated. |
| [#86](https://github.com/Maicololiveras/Gentle-Graph/pull/86), [#80](https://github.com/Maicololiveras/Gentle-Graph/issues/80), [#72](https://github.com/Maicololiveras/Gentle-Graph/pull/72) | Already on main: TS/Rust caller isolation, lazy extension setup, bounded SQLite caches, MCP parity, worktree-specific index location and checkout provenance. The Memory Cards hint is advisory only, not a dependency. |
| [#69](https://github.com/Maicololiveras/Gentle-Graph/issues/69) | Partial/empty explanation improved; rerun the original large public corpora on the release candidate. A healthy 30k synthetic fixture does not prove coverage across Django/VS Code/Kubernetes. |
| [#81](https://github.com/Maicololiveras/Gentle-Graph/issues/81) | Tool visibility is an experiment, not a bug proven by missing calls. Compare codemode/direct with real verified work and a known-range control before changing defaults. |
| [#82](https://github.com/Maicololiveras/Gentle-Graph/issues/82) | Offline proof added in task-usage-audit.mjs: de-duplicate inherited assistant messages, report provider costs separately from actual billing, preserve unknown fields on missing child records, and merge overlapping spans rather than adding them. |
| [#83](https://github.com/Maicololiveras/Gentle-Graph/issues/83) | Two-revision fixture now covers guide, inspect and impact cold/warm, stale delegated handoff, and a Git-less archive. For a handoff, compare tool-reported HEAD with git rev-parse in both paths; rerun stale or partial results. A directory without Git cannot prove a commit. |
| [#84](https://github.com/Maicololiveras/Gentle-Graph/issues/84) | Compare Git install, local checkout, both and neither in isolated host homes. Remove only the duplicate registration, not the local checkout. Report tool-name conflicts and child startup as separate observations. |
| [#58](https://github.com/Maicololiveras/Gentle-Graph/issues/58), [#59](https://github.com/Maicololiveras/Gentle-Graph/issues/59) | Separate dependency-ordered work: SQL Server lexical/batch and symbol coverage first, explicitly resolved C#/Java procedure-call evidence second. Do not infer SQL Server semantics just because a repository has .sql files. |

## Reproduce on Windows or Linux

Use the pinned development tooling in [CONTRIBUTING.md](../CONTRIBUTING.md), then:

```sh
pnpm typecheck
pnpm test
npm run test:package
node --test tests/bench-abc.test.mjs tests/retrieval-baseline.test.mjs tests/task-usage-audit.test.mjs
node scripts/bench-monorepo.mjs
node scripts/bench-jit.mjs 30000 --check
node scripts/bench-queries.mjs PATH_TO_GENTLE_SHELL
```

The last test creates isolated worktrees of the pinned Gentle Shell commit
c9b59eab57a56224c76b99e1caa9bb94cb113dc8. Do not mix hosted and desktop timings as
a paired comparison. Collect cold and warm numbers with the same Node build,
OS, host revision and verifier. The install check uses an offline temporary npm
project and neither publishes a package nor edits a real agent profile.

Publication still requires the exact candidate's Windows/Linux CI, host smoke
on the intended installed surface(s), and verified same-version paid A/B when
authorized. Checking the core's speed is not evidence of token or cost savings.


## Offline parent and child usage

Use a selected captured parent session and explicit Unix millisecond start/end
timestamps. The session directory must have the capture's original paths or
the persisted child session references will be reported as missing.

```sh
node scripts/task-usage-audit.mjs PATH_TO_SESSIONS --root-session SESSION_ID --from-ms START_MS --to-ms END_MS
```

The report emits counts, measured arrays summarized as percentiles, and
durations only. It does not emit transcripts, paths, identifiers or secrets.
Totals describe observed provider fields, not billing. The parent observation
window is the supplied interval rather than inferred task duration. Only
linked tasks created in that window are in scope, and their execution times
are reported as a union rather than added across parallel children. Missing
provider fields and unobserved transcripts prevent a complete total.

## Diagnose cold JIT variance

The hosted Windows JIT job runs one diagnostic ABBA sequence after its existing
30k gate. To reproduce it locally:

```sh
node scripts/profile-jit-pair.mjs 9210d99bd7dd71fe90ede106c099b1253f29a9c1
```

Both arms use one fixture and fresh processes, with identically available
development dependencies. This is a diagnostic, not an additional pass or
replacement for the existing test. Synchronous Git spans are explicitly
separated; the remaining wall time includes app work, OS/CPU scheduling and
non-Git I/O. Node CPU describes the parent process only and is not added to
Git wall time. Two samples per arm surface attribution, not a p95 or a speedup
guarantee.
