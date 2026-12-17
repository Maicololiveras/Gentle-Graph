<p align="center"><img src="assets/gentle-graph.png" width="640" alt="Gentle Graph"></p>

# Gentle Graph

Gentle Graph gives Gentle Shell agents a code map for each Git worktree. Ask where a feature belongs, open the exact lines of an existing implementation, or trace a symbol to its callers and related tests. The index updates on demand. The engine has no declared npm dependencies and runs without a separate indexing service.

## Install in Gentle Shell

```sh
gentle-shell install git:github.com/Maicololiveras/Gentle-Graph
```

Open a fresh Gentle Shell session in the project you want to explore and ask a code question, such as “Where is this feature implemented, and which tests cover it?” Once the active Gentle Shell host confirms its configuration directory, the first session configures its tools for the explore, worker and verify subagents. The graph index updates when queried. You can skip the manual clone, per-project init and JSON setup.

To check which tools a child actually used, follow the [subagent verification guide](docs/gentle-graph-integration.md#verify-the-installation).

## Use from other MCP clients

Agents outside Gentle Shell can call the same tools through a stdio MCP server. It needs Node.js 24 or later and no npm packages. To register it in Claude Code:

```sh
claude mcp add gentle-graph -- node /path/to/Gentle-Graph/bin/gentle-graph-mcp.ts
```

The server resolves the worktree from `projectRoot`, then `GENTLE_WORKTREE_ROOT`, then its working directory.

## Try the standalone engine

With Git and Node.js 24 or later, run this command from the repository root. The standalone engine works before you install the Pi extension.

```sh
node --input-type=module -e "import { graphInspect } from './lib/gentle-graph/index.ts'; console.log(graphInspect('syncGraphIndex'))"
```

This command inspects the current checkout. To inspect another project, pass `{ projectRoot: '/path/to/project' }` as the second argument.

- [Run benchmarks, replay a saved pair and interpret results](docs/benchmarks.md)
- [Compare CodeGraph and Gentle Graph for Gentle Shell](docs/codegraph-comparison.md)
- [Contribute a language adapter and run CI checks](CONTRIBUTING.md)
- [Agent usage instructions](skills/gentle-graph/SKILL.md) · [Contributor instructions for agents](skills/gentle-graph-contributor/SKILL.md)

## Tool reference

All four tools accept an optional `projectRoot`. Each example below shows a Pi tool name and its JSON arguments.

| Tool | Example arguments | What to look for |
| --- | --- | --- |
| `graph_guide` | `{"intent":"find where agent tool overlays are loaded"}` | Up to three module recommendations with symbol ranges and available caller or test evidence. Use `read` with `offset` and `limit` on the returned lines. Optional `limit` accepts 1–20. |
| `graph_inspect` | `{"symbol":"loadToolOverlays","depth":1}` | Definition, callers and callees. Use a qualified name such as `Store.Get` to narrow an ambiguous match. Depth accepts 1–3. |
| `graph_impact` | `{"target":"loadToolOverlays"}` | Dependent files, related tests and affected patterns for a symbol or file. Check the partial-result flag on broad queries. |
| `graph_register_pattern` | `{"domain":"agents","entry":"lib/agent-tool-overlay.ts","guidance":"Reuse the existing overlay loader."}` | Writes a confirmed reuse rule to the worktree guide. The optional `files` array records associated paths. |

If you already know the range, read it directly. Otherwise use the first suggested read and check registered reuse guidance before adding a helper. When Pi still has an identical answer in the last 12 entries of this turn and worktree, a complete cache hit can return just the checkout, a reminder and the primary read. Child evidence, partial answers and changed results retain their full format.

Ordinary guide output is capped at 1,199 characters. Set `includeSnippets: true` to include short excerpts and available caller, callee and implementation relationships for up to three symbols in 3,000 characters. Inspection and impact have limits of 3,000 and 2,000 characters respectively.

## Language and architecture support

| Ecosystem | Examples of indexed evidence |
| --- | --- |
| TypeScript / JavaScript | Functions, class methods, imports and re-exports. The host TypeScript parser is used when available. |
| Python, Go and Rust | Python classes and methods, Go receiver methods, Rust traits and implementations, and language-specific test paths. Qualified names include `Store.Get` and `Client::fetch`. |
| C# / WPF | Interfaces, consumers, XAML bindings, code-behind and ViewModel commands. Try `graph_impact` on a Toolkit method such as `SaveOrderAsync` and inspect its bound view. |
| Java, PHP and Ruby | Types, inheritance, implementations and mixins as applicable. Manifests supply evidence for Spring Boot, Laravel, Symfony or Rails. Laravel also supports narrow static HTTP route evidence. |
| Svelte / SvelteKit | Imported components, template uses, route files and the standard `$lib` alias. Svelte 5 runes (`$props`, `$state`, `$derived`, `$effect`, `$inspect`, `$bindable`) are recorded per family and per binding with real source lines, `$props()` destructuring yields one `Component.prop.<name>` symbol each, snippets (`{#snippet}`), `{@render}` and `<slot>` produce symbols, and event handlers from `on:click` and `onclick` count as call evidence. Route files report a normalized namespace such as `routes/shop/:id`, where route groups are transparent and `[param]`, `[[optional]]` and `[...rest]` segments normalize to `:param`, `param?` and `*param`. Runes modules (`*.svelte.ts`, `*.svelte.js`) are parsed as TypeScript plus their rune families. |
| C / C++ | Local includes, functions, qualified methods and base classes. |
| Kotlin, Swift and Dart | Interfaces, protocols, actors, extensions or mixins as applicable. Framework signals include Android MVVM, Ktor, SwiftUI, Flutter, BLoC and Riverpod. |

The architecture guide combines directories, manifests and indexed symbols. In .NET solutions it also reads project and package references from `.csproj` files. Project contracts and registered patterns take precedence over inferred boundaries. In SvelteKit, a `@sveltejs/kit` or `svelte` dependency and the `+page`, `+layout`, `+server` or `+error` route conventions both supply evidence, and the guide records the `src/routes` / `src/lib` boundary instead of the generic component label. In WPF, follow the binding through its DataContext and command registration. A test that calls a calculation helper gives evidence about that helper. Verify the command's own execution, enablement and binding separately.

**Laravel HTTP guide pilot:** ask `GET /api/invoices`. In a package with a Laravel Composer manifest and a PSR-4 mapping, `graph_guide` can point to a literal, top-level `Route::get('/api/invoices', [InvoiceController::class, 'index']);` declaration in `routes/web.php`, the locally resolved controller method, and a matching `globalThis.fetch('/api/invoices')` under that package's `resources/js/`. A direct request can also specify a single literal `method` option. These are source coordinates, not runtime dispatch or test execution. The pilot does not guess `routes/api.php` prefixes, route groups, generated routes, external URLs or cross-package client routing.

SvelteKit limitations: virtual modules (`$app/*`, `$env/*`, `$service-worker`) resolve to nothing because they do not exist in the checkout, and computed aliases in Svelte configuration cannot be resolved statically. Components used only through `<svelte:component>` or a dynamic `this` expression cannot be inferred statically.

### Architecture evidence

A guide or impact response can include one `CO-CHANGED` path when two files changed together in at least two of the last 30 commits. The engine skips bulk changes involving more than 64 paths. The count describes historical edits; static callers and dependencies are reported separately. For a creation request, `EXAMPLE` identifies a short registered or reuse-annotated file in the requested scope.

The `gentle-ai-verify` overlay includes `graph_guard_diff`. It compares tracked worktree and staged changes to HEAD, checks domain imports and .NET project references, and looks for helpers that coincide with registered patterns or patterns whose files disappeared. It returns at most three findings. The post-edit map connects changed lines to symbols, callers, contracts, and tests. Regular untracked source files are mapped without staging; ignored files are excluded. Pass `graph_guard_diff({paths: ["src/billing.ts", "tests/billing.test.ts"]})` to review only those exact project-relative files (use `/`). Omit `paths` for all changes. An empty list selects nothing. Related callers and tests may be outside the selection. The guard is hidden from the regular orchestrator declaration list and can be invoked through codemode.

## Indexing and storage

Small repositories and directories outside Git use a full incremental sync. Above 500 indexable paths in Git, the guide selects up to 15 candidates by intent and follows relative imports one hop. Changed paths and registered patterns also inform indexing. Symbol queries can expand the search as needed. A two-second session cache means a new file or edit may take that long to appear. The engine checks modification times and hashes changed content, skipping files over 256 KiB and minified bundles.

TS/JS impact analysis follows relative imports and re-exports. Other adapters can search by name. Dynamic calls and duplicate names can make results ambiguous. If expansion exceeds its 1,500 ms budget, impact reports a partial result. Suggested tests are starting points for verification.

| Worktree file | Purpose |
| --- | --- |
| `.gentle-graph/index.json` | Regenerable index for small indexed sets. |
| `.gentle-graph/index.sqlite` | SQLite WAL storage above 2,000 **indexed files**. An existing database is reused. Schema v2 supports transactional migration, indexed edges and FTS5 search over paths, tags and symbols. |
| `.gentle-graph/profile.json` | Generated architecture profile. |
| `.gentle-graph/guide.json` | Human-readable reuse patterns. Commit this file to share decisions with the team. |

Set `GENTLE_GRAPH_DIR` to an absolute path to keep these files outside the worktree, for example in a repository where you cannot add files or edit `.gitignore`. Each worktree gets its own subdirectory there. Use a directory that only you can write, because the index and guide are read back from it. A `.gentle-graph/guide.json` already in the worktree is still read and updated in place. Otherwise the guide lives next to the external index.

Set `GENTLE_GRAPH_STORE=json` for NFS or mounted SMB storage. UNC paths select JSON automatically. Set `GENTLE_GRAPH_TRUST_WORKSPACE_TYPESCRIPT=1` to allow the compiler from a trusted workspace, or `GENTLE_GRAPH_DISABLE_TOOLCHAINS=1` to use lexical parsing only.

### Audit adoption and latency

Every graph result carries per-call metadata in `details.gentleGraph`. The model sees the same compact text. Set `GENTLE_GRAPH_TELEMETRY=1` to also keep local JSONL in each queried worktree, or in its directory under `GENTLE_GRAPH_DIR`. The A/B trace and ABC benchmark environments enable recording automatically. A background writer drains at session shutdown, serializes writers across processes, and rotates at 5 MiB to `telemetry.prev.jsonl` in the same directory. Ignore both logs in the host repository. Logs contain local paths and identifiers; query text, snippets and exception messages are omitted.

```sh
node scripts/audit-gentle-graph.mjs /path/to/gentle-agents/sessions --out ./graph-audit
node scripts/bench-telemetry.mjs
```

The audit emits JSON to stdout and writes `audit.json` and `audit.md` with `--out`. It joins Pi session IDs and tool call IDs across transcripts, result details and active/rotated logs. Use repeatable `--telemetry <file>` for archived worktrees. Copy logs before deleting a disposable worktree. Child roles are joined from Gentle Shell's sibling `tasks/*.json` by session path. A launcher that knows a child's role can also set `GENTLE_GRAPH_ACTOR_ROLE`. Missing roles or parent-call evidence remain unknown. Registered tools alone do not imply use. A warm worker can miss the query cache. Root comparisons require a session cwd and may differ for explicit projectRoot overrides. Scope records the explicit query scope when available; otherwise it is null.

### Monorepo queries

Pass a project-relative `scope` (for example `packages/billing`) to
`graph_guide` or `graph_impact` to include that subtree and its direct
imports. Use an unscoped impact query for workspace-wide consumers.

The resolver reads literal TypeScript and JavaScript path mappings, SvelteKit
aliases, Go module names and Cargo workspace members. Config files are read
as text. Their timestamps and sizes are checked between queries, so a running
worker can pick up remapped imports. SvelteKit virtual modules remain unresolved.
