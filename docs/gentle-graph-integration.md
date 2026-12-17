# Install Gentle Graph in Gentle Shell

Install the package once:

```sh
gentle-shell install git:github.com/Maicololiveras/Gentle-Graph
```

Open a fresh Gentle Shell session in the repository you want to explore. On first load, the extension creates `<configHome>/agent-overlays.d/gentle-graph.json` if it is missing. Projects using the same Shell configuration share this overlay. This also applies to gp-p and stable when both use the same directory. Separate configuration directories have independent overlays.

An existing overlay is preserved, and project rules in `.pi/gentle-ai/tools.json` take precedence. Create project rules only when a project needs an override. The shared overlay grants tools by subagent role. Model routing belongs in `profiles.json`. Workflow phases such as `exploring` and `checking` require a separate host contract.

## Verify the installation

In Gentle Graph's own checkout, ask an agent: “Use graph_inspect to locate syncGraphIndex and report its source path.” In another repository, substitute a symbol you know exists. Check the returned file and line range. With codemode available, `graph_guide` remains directly declared. The other graph tools can be invoked through codemode, for example as `tools.graph_inspect`. Hosts without that loadout feature can expose them directly.

The shared overlay adds the following tools on a fresh installation.

| Subagent | Tools added |
| --- | --- |
| `gentle-ai-explore` | `graph_guide`, `graph_inspect`, `graph_impact` |
| `gentle-ai-worker` | `graph_guide`, `graph_inspect`, `graph_impact`, `graph_register_pattern` |
| `gentle-ai-verify` | `graph_inspect`, `graph_impact`, `graph_guard_diff` |

To verify delegation, ask Gentle Shell to delegate the symbol lookup to explore. In the child transcript, look for the `graph_inspect` call (directly or through codemode) and its returned source location. A tool declaration alone shows availability.

After the module rows, `graph_guide` suggests one executable `read` of the first published coordinate. In a child, source fingerprints take priority over related-test hints and optional guide prose within the same response byte limit.

The extension resolves the project root in this order: explicit `projectRoot`, the Pi session’s working directory, `GENTLE_WORKTREE_ROOT`, then the process working directory. If a caller or test looks unexpected, first check the active worktree and inspect the cited lines.

## Troubleshoot missing subagent tools

Automatic setup uses the configuration directory resolved by the installed Gentle Shell package that registered the session’s dispatch tool. In plain Pi or when that host cannot be identified, use the manual setup command with an explicit absolute configuration directory.

If a fresh session reports “Gentle Graph could not configure subagent tools”, check that the active Shell config home is writable. If the shared file already exists, inspect its role entries and any project overrides. For manual repair, run `node scripts/setup-subagents.mjs` from the installed Gentle Graph package directory. Use `--config-home <dir>` to target a specific home. Use `--force` only when you intend to replace a customized shared file with the package defaults.

## Manual host-checkout integration

These steps describe native integration with `Gentleman-Programming/gentle-shell` at `c9b59ea`. The **host checkout** loads the extension. The **project worktree** is the source tree you want agents to analyze. They can be different repositories.

1. Copy the following paths from Gentle Graph into the same locations in the host checkout. The host provides Pi, TypeBox and `lib/append-system-prompt.ts`.

   ```text
   .pi/gentle-ai/tools.json
   lib/subagent-overlay.mjs
   lib/gentle-graph/
   extensions/gentle-graph.ts
   skills/gentle-graph/
   scripts/audit-gentle-graph.mjs
   tests/gentle-graph.test.ts
   ```

2. The extension installs the shared overlay on load. To customize a single project, edit its `.pi/gentle-ai/tools.json`.
3. Add the following entries to the project’s `.gitignore`. Teams can track `.gentle-graph/guide.json` to share reuse patterns. Skip this step when `GENTLE_GRAPH_DIR` keeps the index outside the worktree.

   ```gitignore
   .gentle-graph/index.json
   .gentle-graph/profile.json
   .gentle-graph/*.sqlite*
   .gentle-graph/*.lock
   .gentle-graph/*.lock.reap
   ```

4. Run `pnpm typecheck`, `pnpm run check:runtime-modules` and `pnpm test` from the host checkout. Start a fresh Gentle Shell session in the project worktree.

## Audit subagent use

Dispatch an exploration task that needs a symbol and its dependents. Inspect the child session transcript, then point the auditor at the directory containing the session JSONL files:

```sh
node scripts/audit-gentle-graph.mjs gentle-agents/sessions
```

The audit summarizes observed tool availability and calls. Measuring duplicate code requires comparing actual changes across equivalent tasks.

## Check isolation across two worktrees

1. Create two worktrees at the same commit. Add `probeAlpha.ts` exporting `probeAlpha` in one and `probeBeta.ts` exporting `probeBeta` in the other.
2. In each worktree dispatch `explore`, `worker`, `verify`, `jd-fix-agent`, `jd-judge-a` and `jd-judge-b`. Start each matching pair concurrently. Ask each agent to inspect its local symbol without passing `projectRoot` and return the file path.
3. Save the twelve distinct child transcripts. Create `matrix.json` as a two-element array. Each entry has `root` (absolute worktree path), `symbol`, `marker` (local filename) and `sessions` (an object mapping each of the six roles to its JSONL path).
4. Run `node scripts/verify-graph-roles.mjs matrix.json`. The verifier checks distinct sessions, overlapping runs for each pair, the working directory and a tool result containing the local marker.

[Tool reference and storage](../README.md) · [Benchmark guide](benchmarks.md)

`Docs:` can show a Markdown heading range and up to two local link destinations within that section. Only selected documents (at most two) are read; Markdown files are not code modules. Ask for documentation explicitly to consider a document even without a filename match.
