# Install Gentle Graph in Gentle Shell

These steps describe native integration with `Gentleman-Programming/gentle-shell` at `c9b59ea`. The **host checkout** loads the extension. The **project worktree** is the source tree you want agents to analyze. They can be different repositories.

1. Copy the following paths from Gentle Graph into the same locations in the host checkout. The host provides Pi, TypeBox and `lib/append-system-prompt.ts`.

   ```text
   lib/gentle-graph/
   extensions/gentle-graph.ts
   skills/gentle-graph/
   scripts/audit-gentle-graph.mjs
   tests/gentle-graph.test.ts
   ```

2. In the project worktree, merge the entries from the [tool overlay](../.pi/gentle-ai/tools.json) into `.pi/gentle-ai/tools.json`. Preserve existing agent rules. For a shared installation, place the overlay at `<configHome>/agent-overlays.d/gentle-graph.json`. Project settings have higher priority.
3. Add the following entries to the project’s `.gitignore`. Teams can track `.gentle-graph/guide.json` to share reuse patterns.

   ```gitignore
   .gentle-graph/index.json
   .gentle-graph/profile.json
   .gentle-graph/*.sqlite*
   .gentle-graph/*.lock
   .gentle-graph/*.lock.reap
   ```

4. Run `pnpm typecheck`, `pnpm run check:runtime-modules` and `pnpm test` from the host checkout. Start a fresh Gentle Shell session in the project worktree.

## Resume a shared-overlay installation on Windows

Use a Gentle Graph checkout that contains the canonical-name installer fix. The installer at `b8cdb78` copies the whole project overlay, including short aliases. A docs-only change does not fix that installer. To check your copy without changing any live settings, run this from the **Gentle Graph checkout**, not the project you want to analyze:

```powershell
$probe = Join-Path ([IO.Path]::GetTempPath()) (New-Guid).Guid
node scripts/setup-subagents.mjs --config-home $probe
if ($LASTEXITCODE -ne 0) { throw 'Probe installation failed' }
$relative = 'agent-overlays.d/gentle-graph.json'
$names = (Get-Content (Join-Path $probe $relative) -Raw | ConvertFrom-Json).PSObject.Properties.Name
$expected = 'gentle-ai-explore', 'gentle-ai-worker', 'gentle-ai-verify'
if (Compare-Object $expected $names) { throw "Stop: unexpected installer keys: $names" }
```

If the probe reports extra names such as `explore`, stop before using `--force`: get the corrected installer first. Once the probe passes, select the **active Shell profile**. For the preview installation below, run these commands in the same PowerShell session. If an existing overlay is customized, review it first: `--force` replaces that file.

```powershell
$config = Join-Path $HOME '.gentle-shell-preview/config/gentle-ai'
node scripts/setup-subagents.mjs --config-home $config --force
if ($LASTEXITCODE -ne 0) { throw 'Profile installation failed' }
$file = Join-Path $config $relative
Get-Item -LiteralPath $file | Select-Object -ExpandProperty FullName
if ((Get-FileHash $file).Hash -ne (Get-FileHash (Join-Path $probe $relative)).Hash) { throw 'Installed overlay differs from probe' }
```

Do not edit `tools.json` or `AGENTS.md` for this shared installation. Start a **new Gentle Shell session in the target project**. Ask Explore to call `graph_guide` on a familiar feature without providing the owner path, open the first suggested range, and report the checkout, caller and test. Verify the child actually called the tool. A successful call does not by itself prove the drop-in supplied it. If `overlay names unknown agent` persists, check the named key and the other project/profile overlays before changing the installer again.

## Verify the installation

In Gentle Graph's own checkout, ask an agent: “Use graph_inspect to locate syncGraphIndex and report its source path.” In another repository, substitute a symbol you know exists. Check the returned file and line range. With codemode available, `graph_guide` remains directly declared. The other graph tools can be invoked through codemode, for example as `tools.graph_inspect`. Hosts without that loadout feature can expose them directly.

| Agent role in the supplied overlay | Tools added |
| --- | --- |
| `explore`, `jd-fix-agent`, `gentle-ai-explore` | Guide, inspect, impact |
| `worker`, `gentle-ai-worker` | Guide, inspect, impact, register pattern |
| `verify`, `jd-judge-a`, `jd-judge-b`, `gentle-ai-verify` | Inspect, impact |

After the module rows, `graph_guide` suggests one executable `read` of the first published coordinate. In a child, source fingerprints take priority over related-test hints and optional guide prose within the same response byte limit.

The extension resolves the project root in this order: explicit `projectRoot`, the Pi session’s working directory, `GENTLE_WORKTREE_ROOT`, then the process working directory. If a caller or test looks unexpected, first check the active worktree and inspect the cited lines.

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
