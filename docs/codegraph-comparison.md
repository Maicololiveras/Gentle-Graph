# Choosing a code graph for Gentle Shell

This comparison pins CodeGraph 1.6.4, Gentle Graph `a691e39` and Gentle Shell `c9b59ea`. Choose CodeGraph for a CLI and a local MCP server usable across clients. Choose Gentle Graph for worktree-local architecture guidance, reusable project patterns and a native Pi extension. Both graph arms allow the agent to choose its tools. At this pin, Gentle Graph explicitly asks the agent to call `graph_guide` first when locating code, callers or tests; CodeGraph uses its configured MCP descriptions.

| Workflow | CodeGraph 1.6.4 | Gentle Graph at a691e39 |
| --- | --- | --- |
| Prepare a checkout | `codegraph init --yes --local-only` creates its local index. | Install the extension in Pi. The first query builds a worktree-local index on demand. |
| Expose to the agent | Run `codegraph serve --mcp` with direct tool exposure. Inspect the actual MCP inventory in the preflight evidence. | Direct `graph_guide`; `graph_inspect` and `graph_impact` are callable via codemode when present. |
| Find an implementation | Ask `codegraph_explore` for the relevant source and call path. | `graph_guide({intent,scope})` returns ranked modules and line ranges. Use bounded reads at those coordinates. |
| Inspect a symbol or assess a refactor | Ask `codegraph_explore` for a named symbol, callers or blast radius. The registry can expose additional tools through CodeGraph configuration. | `graph_inspect({symbol})` follows callers and callees; `graph_impact({target,scope})` reports affected paths, test evidence and partial results. |
| Share an architecture convention or verify tracked changes | The benchmark exercises the default exploration tool. | `graph_register_pattern` records a convention. The verify overlay exposes `graph_guard_diff` for tracked changes. |

CodeGraph command and tool names refer to the pinned release. [CodeGraph 1.6.4 reference](https://github.com/colbymchenry/codegraph/blob/v1.6.4/README.md)

## Gentle Graph coverage at the engine pin

- **Source coverage:** 13 source adapter families — TypeScript/JavaScript, Python, Go, Rust, C#, Java, PHP, Ruby, Svelte/SvelteKit, C/C++, Kotlin, Swift and Dart. WPF XAML adds bindings, DataContext, commands and code-behind evidence. Individual adapters differ in resolution depth.
- **Architecture labels:** Clean, Hexagonal, Onion, Vertical Slice, Modular Monolith, Repository (including Unit of Work), CQRS, .NET DI, MVC, WPF MVVM/MVP/code-behind, Feature-Sliced Design, Component UI, NestJS modules, SvelteKit, FastAPI routers, Django apps, Go standard layout, Rust workspaces, Android MVVM and SwiftUI MVVM. Framework signals include CommunityToolkit.Mvvm, Prism, ReactiveUI, Caliburn.Micro, MediatR, EF Core, React, Next.js, Angular, NestJS, Svelte/SvelteKit, FastAPI, Django, Spring Boot, Laravel, Symfony, Rails, Ktor, Android, SwiftUI, Flutter, BLoC and Riverpod.
- **Storage and scope:** progressive JIT above 500 Git paths; SQLite WAL and FTS5 above 2,000 indexed files, with JSON support. Scope narrows monorepo queries. Static aliases cover TS/JS configuration, SvelteKit, Go modules and Cargo workspaces. Dynamic configuration and virtual modules can remain unresolved.
- **Evidence:** `CO-CHANGED` labels repeated shared commits separately from static edges. `EXAMPLE` recommends a short canonical file for creation tasks. `graph_guard_diff` checks layer boundaries, project references and registered patterns.
- **Baseline:** zero new runtime dependencies; Node 24; 125/125 engine tests passed in the activation PR. [Engine CI](https://github.com/Maicololiveras/Gentle-Graph/actions/runs/46307716163)

## A/B/C results on Windows

The operator reported 18/18 valid sessions on an 8 GiB Windows PC. Both profiles used harness `dad34fc`, Gentle Graph `a691e39`, Gentle Shell `c9b59ea`, CodeGraph 1.6.4 and `openai-codex/gpt-6.2-sol` with high reasoning. A ran stock Shell, B added CodeGraph and C added Gentle Graph with zero external runtime dependencies. Each profile ran ABC, BCA and CAB. Savings compare sums across the three valid rounds within a profile: `100 × (baseline − C) / baseline`.

| Profile and comparator | Valid rounds | Total tokens | Estimated USD | Total agent time | Time to first edit |
| --- | ---: | ---: | ---: | ---: | ---: |
| Default, C vs A | 3/3 | +8.71% | +3.31% | Unreported | Unreported |
| Default, C vs B | 3/3 | +3.52% | +0.85% | Unreported | +14.51% |
| Multilayer, C vs A | 3/3 | Higher | Higher | Longer | Later |
| Multilayer, C vs B | 3/3 | Higher | Higher | Longer | Later |

Default measured an agent tool overlay change. The first-edit improvement against CodeGraph measures when editing started. End-to-end implementation time is a separate measurement.

### Why multilayer exploration missed the dispatcher

The Desktop RPC task crosses the transport, router, usage contract, bridge and owner-side status projection. The identifier `get_subscription_usage` is a protocol string. The production handler compares it at lines 125 and 131 of `lib/desktop-usage-service.ts`; the contract lists it in `lib/desktop-rpc-usage.ts`. The operator reported that test files occupied production recommendation slots and unrelated review-integration contracts appeared under `BOUNDARIES:`. Three code paths explain those results:

- The guide splits the literal at underscores. When inspection finds no declared symbol by that name after its frontier search, JIT requests the entire known-file set and still returns symbol matches.
- Guide candidate selection and module ranking admit tests into the three primary slots, reducing space for the handler and its contract.
- Boundary selection accepts a single matching basename token, or the only eligible contract, and takes the first two before ranking their relevance.

These mechanisms explain the missed guidance. The benchmark does not isolate how many tokens or milliseconds each mechanism contributed. [Pinned dispatcher](https://github.com/Gentleman-Programming/gentle-shell/blob/c9b59ea/lib/desktop-usage-service.ts#L124-L133) · [Deterministic follow-up #32](https://github.com/Maicololiveras/Gentle-Graph/issues/32)

### Evidence

The operator reported 10/10 telemetry records matched by call ID and temporary directories left by agents during the multilayer run. The two run manifests are pending attachment. On the original machine, locate the completed runs by their manifest fields:

```powershell
$root = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Gentle-Graph\benchmarks\abc-a691e39-c9b59ea'
Get-ChildItem $root -Filter summary.json -Recurse | ForEach-Object {
    $run = Get-Content $_.FullName -Raw | ConvertFrom-Json
    if ($run.harnessSHA -eq 'dad34fcc8e9c484a005aaff14d2a74ff5070cb39' -and
        $run.rows.Count -eq 9 -and $run.validRounds.Count -eq 3) {
        [pscustomobject]@{ Profile = $run.profile; Path = $_.FullName; SHA256 = (Get-FileHash $_.FullName).Hash }
    }
}
```

Each manifest contains per-arm rows and the four consolidated metrics. The per-round C telemetry records identify matched calls, boot and work times, cache hits and worktrees. [Windows prerequisites and launcher](benchmarks.md#windows-abc-experiment)
