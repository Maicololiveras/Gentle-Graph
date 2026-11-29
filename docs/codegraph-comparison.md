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

## A/B/C results

**Pending execution on engine a691e39.** A is stock Shell, B adds CodeGraph, and C adds Gentle Graph. Each profile runs three independent rounds in ABC, BCA and CAB order. Failures stay in the report. Savings use only complete valid rounds within the same profile.

| Profile | Valid rounds | C vs A tokens / time / USD | C vs B tokens / time / USD |
| --- | --- | --- | --- |
| Default · agent tool overlays | Pending | Pending | Pending |
| Multilayer · Desktop RPC usage summary | Pending | Pending | Pending |

The multilayer task crosses the Desktop command transport, router, usage contract, bridge and owner-side status projection. The external verifier exercises these boundaries with a local owner fixture and checks runtime reuse of the shared status policy. Both profiles also run the pinned host TypeScript check. Retain the full per-arm report, including first-edit time, patch size, verifier status and direct/nested calls. C's raw telemetry and joined records distinguish engine boot time from work time and expose unmatched calls.

[Windows prerequisites and launcher](benchmarks.md#windows-abc-experiment)
