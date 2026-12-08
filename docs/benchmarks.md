# Benchmarking Gentle Graph

Choose the measurement that answers your question. The JIT benchmark times the engine on a generated repository. Replay checks a saved pair locally. The agent comparisons send prompts to the selected provider and measure the complete implementation task, including provider wait time.

## Cold-index performance

```sh
node scripts/bench-jit.mjs 5000
node scripts/bench-jit.mjs 30000 7 --check
```

The script creates the Git fixture once, clears the graph index and starts a fresh Node process for each sample. Cold-guide timing includes path discovery, the query and index publication performed during the query. Fixture creation and process startup are outside the timer. The OS can retain its filesystem cache. With seven repetitions the reported nearest-rank p95 is the largest sample.

The p95 gates are below 150 ms for the cold guide, 15 ms for architecture detection and 2 ms per file for the small Python parser fixture. CI also runs `node scripts/bench-queries.mjs benchmark-host` on a checkout of Gentle Shell at `c9b59ea`. These timings measure engine behavior. Use agent comparisons to measure tokens, cost and implementation time.

`bench-jit.mjs` and `bench-queries.mjs` ignore `GENTLE_GRAPH_DIR` and keep each index inside its fixture. The other benchmark and replay scripts do not support `GENTLE_GRAPH_DIR` yet, so unset it before running them.

The query job already sets `GENTLE_GRAPH_PROFILE=1`. Read its JSON lines from the `benchmark` marker for each query and attempt: `scopePhase` separates worker creation, Git layout and index, inventory proof and plan, and snapshot metadata; `git` gives each subprocess and operation; `scope` is the host interval up to sending the snapshot to the worker. Phase durations can overlap, and the plan interval can include the inventory proof, so use the final query timing for the gate rather than summing phases.

## Gentle Shell A/B v2

From Gentle Graph, provide a Gentle Shell checkout with its development dependencies, Git, Node.js 24+, an authenticated Pi installation, and the exact provider/model ID. The host checkout must precede the implementation that the task asks the agent to build. The reference revision is `c9b59ea`. Use TypeScript 5.9.3. On Windows, `PI_CLI_JS` can point to Pi's JavaScript entry point.

```powershell
node scripts/bench-gentle-shell.mjs "C:\repos\gentle-shell" "openai-codex/gpt-6.2-sol" 1 "C:\benchmarks\overlay-pilot"
```

Create the parent output directory beforehand and give the run a fresh directory name. One pair means two paid sessions. A has the standard toolset. B can choose Gentle Graph. Both start from the same commit, task and reasoning setting (`high` by default, configurable through `GENTLE_BENCH_THINKING`). The task concerns wildcard subagent tool overlays. Verification covers precedence, literal per-key API behavior, warnings and reads per file, then runs overlay tests and TypeScript.

Read `informe-ab.md`, `summary.json` and each arm's patch and verification output. A favorable pair requires both verifications to pass, complete measurements and strictly lower total tokens **and** agent time in B. One successful pair is a `pilot-pass`. Two or more successful pairs with alternating order yield `passed`. The first invalid or unimproved pair stops the run. B's `engine-times.jsonl` measures the engine. Intervals in `tool-times.jsonl` can overlap. Report actual graph use and cached tokens alongside totals.

### Replay an existing pair without model calls

```powershell
node scripts/replay-shell-pair.mjs "C:\repos\gentle-shell" "C:\benchmarks\overlay-pilot\pair-1"
```

Supply the directory containing `results.json`, `baseline` and `graph`. Replay uses the recorded host revision and the current Gentle Graph checkout. It measures the read-only graph queries from B separately with fresh indexes, then in sequence. It writes timings, character counts and indexed-file counts to `replay.json`. It also applies each saved patch in an isolated worktree and reruns verification. Edits interleaved with the original queries are outside the query replay.

## Compare your own task

Write one task in `task.txt`, choose an authenticated provider/model, and supply a verifier that succeeds in a clean worktree. Run this from Gentle Graph to use the current repository as the target:

```sh
node scripts/compare-graph.mjs . task.txt provider/model results node --test tests/gentle-graph.test.ts
```

For example, ask the agent to find Python test detection, add a regression for nested test directories and reuse the existing adapter. The comparator uses fresh sessions at the same commit and randomizes arm order. It records sessions, patches, verifier exits and Pi's reported total tokens, including reported cached context. Agent time excludes subsequent verification. Review patches blind for correctness (0 = incorrect, 1 = partial, 2 = complete), reuse and duplication. Unreviewed fields remain null.

To add CodeGraph to this generic comparator, set `CODEGRAPH_PI_EXTENSION` to its installed Pi extension. If initialization is needed, set `CODEGRAPH_PREPARE_ARGV` to a JSON array containing the executable and arguments. Configure the backend to read its assigned worktree. The comparator records preparation separately, checks the active toolset and requires additional CodeGraph tools. Record the CLI, extension and model versions with the report.

## Windows A/B/C experiment

Run the nine-session launcher from the Gentle Graph checkout. The manifest records the host, engine and harness revisions.

| Arm | Configuration |
| --- | --- |
| A | Gentle Shell at `c9b59eab57a56224c76b99e1caa9bb94cb113dc8` |
| B | Same host plus [`carolitascl/pi-codegraph`](https://github.com/carolitascl/pi-codegraph) 0.1.0 (`fbe9124d22a8b06aceada65792561e66d18acdf2`), exposing the native `codegraph` tool |
| C | Same host plus Gentle Graph at `19b599242e80eb370958122159f46c69138914d9` for the original three profiles, or the harness HEAD for controlled-reuse |

Use Windows, Node 24, Git, TypeScript 5.9.3 and Pi 1.6.0. The host and engine clones must contain their pinned commits. The launcher uses the host's installed modules by default; `GENTLE_ABC_MODULES` overrides that location. If the host supplies a different Pi version, set `GENTLE_ABC_PI_PACKAGE` to the isolated 1.6.0 **package directory containing package.json**.

Point `GENTLE_ABC_PI_CODEGRAPH` to a clean checkout of the exact arm B commit above, and `GENTLE_ABC_CODEGRAPH_PREFIX` to a disposable local npm prefix containing `@colbymchenry/codegraph@1.6.4`. Install the CLI there with `npm install --prefix <prefix> @colbymchenry/codegraph@1.6.4`, not globally. The launcher puts its `node_modules/.bin` first on B's PATH, verifies the resolved shim and version, and prepares a local index only in B before opening Pi. Each arm gets a fresh subprocess environment with its own temp directory; `GENTLE_PI_AGENT_HOME`, `PI_CODING_AGENT_DIR`, and `GENTLE_SHELL_HOME` all point to its temporary agent directory. The launcher does not load ambient MCP or Node startup settings. B disables CodeGraph updates and telemetry, and uses an isolated npm cache.

B verifies the pinned Git commit and the trees and blobs used for the disposable snapshot. Missing objects fail locally: this check does not use Git transports, inspect unrelated objects, or load files from the source checkout. Unset `GENTLE_ABC_MCP_CONFIG` and `CODEGRAPH_PREPARE_ARGV` for ABC: B now uses the native Pi package and pinned CLI initializer. The generic comparator still accepts `CODEGRAPH_PREPARE_ARGV`. For measured Pi sessions, ABC forwards Node CA settings (`NODE_EXTRA_CA_CERTS`, `NODE_USE_SYSTEM_CA`) and proxy settings (`NODE_USE_ENV_PROXY`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`). Offline probes do not inherit them.

```powershell
node scripts/bench-gentle-shell.mjs --abc "C:\repos\gentle-shell"
```

Authorize the device code in your browser when prompted. The launcher uses a dedicated in-memory OAuth session. All nine worktrees and Pi homes undergo a clean typecheck and an RPC model/tool check before the first prompt. Append `--preflight-only` if you only want those checks. Use `--cleanup-check` to exercise the same nine RPC loadouts and cleanup with a synthetic in-memory credential. This mode skips device authorization, sends no model prompts and does not verify provider access. Each invocation starts a new run. Select `--profile default` for the original overlay task, `--profile multilayer` for the Desktop RPC task, or `--profile delegated` to include subagent routing checks. Run `--cleanup-check` for each profile before considering any paid run.

The launcher uses `openai-codex/gpt-6.2-sol` with high reasoning and the selected task in orders ABC, BCA and CAB. It runs the pinned verifier and TypeScript separately. It retains verification failures and computes totals over rounds where all three arms were valid. A missing first edit is recorded as unavailable. Nested tool calls use Pi's parent call IDs.

Look under the Windows Documents folder in `Gentle-Graph\benchmarks\abc-1c6dbb5-c9b59ea`, or set `GENTLE_ABC_OUTPUT_DIR` to a separate evidence parent directory (for example, under your system temp directory for offline verification). Each run has its own evidence directory. Both reports record the `pi-codegraph` pin even when zero model sessions run. For every B arm, `codegraph-daemon.json` records the live 1.6.4 daemon witnessed in that arm's isolated home registry while Pi is running. After releasing the arm's Windows job, the launcher checks both the witnessed PID and any PID recorded for that exact worktree, and requires all of them to be gone before continuing. It does not stop unrelated daemons or read an ambient daemon registry. A and C must remain free of CodeGraph tools and `.codegraph` indexes. Read `summary.json` and `informe-abc.md` alongside per-arm transcripts, patches and verification logs. Savings are `100 × (reference − C) / reference`; positive values mean C used less. A preflight failure produces no comparable rounds.

[Project overview](../README.md) · [Contributor checks](../CONTRIBUTING.md)

In `guideReplay`, `usedRange` means the next read overlaps a suggested range in the same file. `exactRange` requires both boundaries to match; `requestedLines` is the requested limit (null if absent), not the number of lines returned.

Only `--profile delegated` sets `GENTLE_PI_ORCHESTRATOR_MODE=full-delegation` for the parent in all three arms. The other profiles leave that setting unset in their isolated environments.

## Controlled reuse

Run the offline Windows check before any measured run.

```powershell
node scripts/bench-gentle-shell.mjs --abc "C:\repos\gentle-shell" --profile controlled-reuse --cleanup-check
```

This fourth profile uses the default task and verifier. Each isolated A/B/C home activates Controlled Engineering in organic mode. Pi checks the host's resolved session policy during preflight and at agent start. Arm C checks out the recorded harness commit. Compare within a profile because the historical engine pin differs.

After each measured arm, inspect `reuse` in `results.json` and the round table in `informe-abc.md`. The existing host compiler scans changed production TypeScript files for new named functions and interfaces. It flags wrappers and interfaces with one other identifier occurrence, and identical function bodies involving a new declaration. Name counts cover changed files only and can include unrelated scopes. New files include tests. A final `Additions: none` alongside new files or declarations prompts review of the patch. Missing claims appear as N/D. These heuristics leave verifier outcomes and valid rounds independent.
