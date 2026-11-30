# Windows benchmark board

Use the launcher from this branch with Node 24, Pi 1.6.0, TypeScript 5.9.3 and CodeGraph 1.6.4. Shell is fixed at c9b59ea and arm C uses 1c6dbb5. The CLI records the complete engine, host and harness commits. Keep the existing isolated module path and CodeGraph stdio configuration.

| Profile | Outcome | Evidence required |
| --- | --- | --- |
| default | Implement the original agent-tool-overlay task | Original verifier and TypeScript |
| multilayer | Implement the original Desktop RPC usage summary | Original RPC contract tests and TypeScript |
| delegated | Deliver that feature through explore, worker and verify | Same behavior oracle, TypeScript and three completed host task records from the same parent and checkout in chronological order |

Run the deterministic rehearsal in PowerShell from the launcher checkout. Set the shell path to the existing clone.

```powershell
$shellRepo = 'D:\Dev\Gentleman\gentle-shell'
foreach ($profile in 'default','multilayer','delegated') {
  node scripts/bench-gentle-shell.mjs --abc $shellRepo --profile $profile --cleanup-check
  if ($LASTEXITCODE -ne 0) { throw "Failed preflight for $profile" }
}
```

Each rehearsal checks nine isolated RPC environments and writes a fresh summary under Documents/Gentle-Graph/benchmarks. The delegated profile also exercises three Pi child loadouts in the first C worktree. The explorer invokes the guide directly, the worker opens a verified range, and the verifier resolves a symbol through codemode. These probes use local fixtures and record no model usage. They do not predict when a model will edit correctly.

The paid matrix is a separate operation requiring operator authorization. It rotates ABC, BCA and CAB for each profile. Review the parent and child transcripts, verification-tests.txt, verification-tsc.txt, patch, guide replay and cleanup inventory. Count each child transcript once. Report a missing correctness timestamp as N/D. Publish the raw per-round rows as well as valid-round totals.

To replay archived navigation without Pi, run `node scripts/bench-shell/replay-folder.mjs <arm-directory>`. An optional second argument points to a JSON array of independently verified `sessionId/editCallId` values. JSON null displays as N/D. Historical codemode summaries preserve nested call names and bounded arguments. When the guide text is missing its suggested ranges are unknown. Calls inside a parallel batch are never used as evidence that a sibling followed the guide.
