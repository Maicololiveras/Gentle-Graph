# Offline retrieval baseline (#58)

From the runner worktree, with Node 24+ and Git:

```sh
node scripts/bench-retrieval.mjs tests/fixtures/retrieval-cases.json
node scripts/bench-retrieval.mjs --mode phase2 tests/fixtures/retrieval-cases.json
node scripts/bench-retrieval.mjs --engine-root /path/to/engine-worktree tests/fixtures/retrieval-cases.json
node scripts/bench-retrieval.mjs --engine-root /path/to/engine-worktree --engine-commit <full-oid> --mode phase2 tests/fixtures/retrieval-cases.json
```

The default worktree must match the exact `lib/` and `package.json` Git objects of pre-merge baseline `62505ac066f1f90266c89401dee094a1d5738012` or merged #57 `ece28e8b54737b2b21843b1be42e921473bf8334`. It can contain non-engine commits. `--engine-root` also accepts the existing named engine pins, including #57 head `134465ea074d6bc37188915dd46d04a3bd430cec` (same tree as merged #57, `18066c0812224976bbac47adb38b96633970f14a`). To evaluate new engine code, explicitly provide its full lowercase Git OID with `--engine-commit`; it must be the selected worktree's actual HEAD. The runner rejects changed, untracked, or ignored inputs under `lib/` or at `package.json` and never fetches. The report identifies the actual HEAD and tree, the engine input tree/blob, and the named reference commit if equivalent (otherwise the explicit HEAD).

## Phase 2 measurement

| `--mode` | Treatment |
|---|---|
| `json-cold` (default) | No graph state before the child; force JSON. This preserves the original flat report and `cold-unscoped-jit-json` mode label. |
| `sqlite-current` | Restore SQLite; use stock lexical/path ranking with its +4 membership boost for BM25 hits. |
| `sqlite-no-fts` | Restore the same SQLite state, observe the real search, then discard hits before ranking. This removes the FTS ranking signal, **not** the query cost, persisted rows, or SQLite hydration. |
| `sqlite-rrf` | Restore SQLite; replace only the shortlist calculation with RRF. Take up to 15 distinct eligible files per lane (stock lexical rank with the FTS boost removed, and the returned BM25 order). Each lane contributes `1 / (60 + one-based rank)`; sum contributions, break score ties by ascending path (code units), and keep at most 15. Apply the guide's inventory and test-class checks to both lanes. Downstream recommendations are still produced by the engine, not by sorting the final output with RRF. |
| `phase2` | Run all four cohorts serially on one fixture with a single SQLite seed. The JSON report has shared identity fields and the four results under `cohorts`. Use this mode for matched baseline comparisons. |

The temporary Git fixture uses only the checked-in corpus and its 520 neutral files for measurement. Because the frozen fixture has just 548 files and current SQLite promotion requires more than 2,000 indexed files, seeding temporarily adds untracked neutral TypeScript files in a reserved directory. A seed child calls `graphStatus` to promote, closes the store, then the runner removes only the files it added. A second seed child calls `graphStatus` to prune and closes the store. Before measuring, the runner verifies exact file and FTS inventories, matching row IDs, full-index flags, source hashes and mtimes, and the absence of SQLite WAL/SHM/journal sidecars. This temporary setup is not a larger measured corpus and does not run any guide queries. Seeding fails closed if the selected engine cannot produce the expected SQLite state.

Every query runs unscoped via public `graphGuide` in a fresh process, with no daemon or reused process caches. Warm here means **persisted index**, not a reused SQLite connection or a controlled filesystem page cache. The runner restores and verifies the byte-identical snapshot before every warm child; graph state a child writes is discarded before the next one. A snapshot digest identifies an artifact within a run, not a reproducible digest across invocations (source mtimes and index metadata can differ); compare the fixture commit, corpus SHA-256 and inventory digest across runs.

The Node child hook copies the real shortlist immediately before indexing. For SQLite it also checks that the production `files_fts MATCH … ORDER BY bm25` statement executed and returned the reported hits, including when it returned `[]`. The two counterfactuals modify only the child-loaded source in memory. Stock cohorts compare the public recommendation order with the hook off/on; counterfactuals check replay equality and RRF shortlist shape instead. An observed empty shortlist is valid; a missing capture or a silent FTS fallback is not. Source landmarks are checked exactly: a changed engine that moves them may require a matching benchmark-only probe update before measurement.

The report includes the ordered shortlist, ordered public recommendations, and (SQLite only) original BM25 hits for each case, plus snapshot verification counts/digest, lane depths, and the run identities. Metrics are per case:

- **`recall@15`**: distinct gold files present in the shortlist, divided by all gold files for the case.
- **`hit@1` / `hit@3`**: 1 if any gold file appears in the first one or three public recommendations, respectively; 0 otherwise.

Each language, category, and language × category group reports its case count and averages cases equally. The historical cold results below do not establish a warm or symbol-level FTS benefit. These commands do not measure latency or replace the official JIT checks.

## Frozen baseline

The 38-case corpus has 19 aligned ES/EN pairs, 28 authored source files and 520 neutral padding files. Both engines (pre-merge `62505ac` and the current `main` tree at `ece28e8`, executed from identical tree `134465e`) returned identical candidate lists and final recommendation order in all 38 cases. The hook-off/on comparison also passed for every case in both runs. Results below are identical on those two engine trees. Measured with Node `v24.13.1` on Windows x64; no paid sessions or model calls.

| Group | Cases | Recall@15 | Hit@1 | Hit@3 |
|---|---:|---:|---:|---:|
| All | 38 | 78.95% | 42.11% | 65.79% |
| ES | 19 | 68.42% | 21.05% | 42.11% |
| EN | 19 | 89.47% | 63.16% | 89.47% |
| Open | 8 | 25% | 25% | 25% |
| Exact name | 6 | 100% | 100% | 100% |
| Semantic gap | 4 | 50% | 50% | 50% |
| Express HTTP | 10 | 100% | 30% | 80% |
| C# HTTP | 10 | 100% | 30% | 70% |

| Category | Cases per language | ES R@15 / H@1 / H@3 | EN R@15 / H@1 / H@3 |
|---|---:|---:|---:|
| Open | 4 | 0% / 0% / 0% | 50% / 50% / 50% |
| Exact name | 3 | 100% / 100% / 100% | 100% / 100% / 100% |
| Semantic gap | 2 | 0% / 0% / 0% | 100% / 100% / 100% |
| Express HTTP | 5 | 100% / 20% / 60% | 100% / 40% / 100% |
| C# HTTP | 5 | 100% / 0% / 40% | 100% / 60% / 100% |

Fixture commit: `7f325ba3e5127cce36fb870c769c30b7560c9199`. Corpus SHA-256 (JSON transport normalized to LF): `9a8836977644f30a7e898633531a1a07ca0a4c708019cd973cac35f7917b8990`. The commands above regenerate the full candidate and recommendation orders for each case.

## What the baseline separates

- **Candidate coverage:** the four Spanish open queries and both Spanish semantic-gap queries produced empty shortlists. `payment-receipt-es` missed `issueReceipt.ts`; its English pair ranked it first. Reordering existing candidates cannot fix these cases. Two open English cases also had empty shortlists.
- **HTTP ranking:** all 20 endpoint cases retrieved the gold file, but only 6/20 ranked it first. `delivery-read-es` found `readDelivery.ts` at candidate position 6; its first recommendation was `addDeliveryNote.ts`, a different verb and path. `work-order-open-es` found `OpenWorkOrderController.cs` at candidate position 3 but excluded it from the final top three. Measure verb and path matching separately from candidate coverage.
- **Controls:** all six exact-name queries put the expected implementation first. Use these as preservation checks when comparing future variants. Neither the cold baseline nor the persisted experiment isolates the benefit of symbol FTS5 or call cohesion.

## Persisted SQLite baseline before Phase 2

Unmodified `ece28e8` engine inputs, Windows x64 and Node v24.13.1. The fixture briefly held 2,016 files for SQLite promotion, then the 1,468 temporary files were removed. Checked SQLite counts: **548 tracked source documents, 548 `files_fts` rows**, with no busy WAL sidecars. All warm cohorts restored the same closed snapshot, SHA-256 `7176d64dba8dceec799b56dcac6d84662215554804d0aad0a4bc0dcddd07d773`. Each cohort used a fresh process per query. `files_fts` was actually called on all warm cases. This is persisted-index behavior, not a comparison of OS-cache or process-warm latency.

| Cohort (38 cases each) | Recall@15 | Hit@1 | Hit@3 | Exact top 1 |
|---|---:|---:|---:|---:|
| JSON, cold | 78.95% | 42.11% | 65.79% | 6/6 |
| Persisted SQLite, stock | 81.58% | 42.11% | 65.79% | 6/6 |
| Persisted SQLite, ignore FTS results | 78.95% | 42.11% | 65.79% | 6/6 |
| Persisted SQLite, RRF `k=60` probe | 81.58% | 50.00% | 63.16% | 6/6 |

Stock FTS adds one correctly retrieved file without changing overall hits. RRF raises Hit@1 on this corpus but loses Hit@3 (Spanish 42.11% → 36.84%; Express 80% → 70%) without adding Recall@15. **RRF is not a product change.** The no-FTS counterfactual still executes the SQL search and suppresses only its ranking contribution; do not read its timings as the savings of removing SQLite work.

## Phase 2 ranking evidence

- HTTP intents use an explicit verb and a complete literal route to rank supported Express declarations and C# attributes before the shortlist. Route evidence names the source line, not an inferred client-to-handler binding. Dynamic paths and unresolved mount prefixes are not evidence.
- Open intents can promote a call chain within the first 15 candidates. Imports can corroborate a statically identifiable invocation but do not count as calls; an ambiguous call contributes nothing.
- Technical Spanish prose can add bounded English shadow tokens, below a literal match. Exact identifiers keep the original ranking lane; the SQLite query still uses the original intent.

## Before and after Phase 2

Engine inputs: before `049fa715ffaaf746278a6ca62ebe2b7a06fe55b3` (equivalent to `ece28e8`), after `85f773d415ca4ccdfa03c28028b9a781135d210c`. Windows x64, Node `v24.13.1`; same frozen cases, fixture commit and 548-path inventory. Each run verified 548 file rows and 548 FTS rows. The restored snapshot is identical across warm queries **within** each run; its digest can differ between runs. See the reproduction commands above.

Cells are macro-averaged `Recall@15 / Hit@1 / Hit@3`, all in percent. SQLite below is the shipping ranker, not an RRF or no-FTS probe.

| Group | Cases | JSON cold: before → after | Persisted SQLite: before → after |
|---|---:|---|---|
| All | 38 | 78.95 / 42.11 / 65.79 → **94.74 / 94.74 / 94.74** | 81.58 / 42.11 / 65.79 → **92.11 / 92.11 / 92.11** |
| ES | 19 | 68.42 / 21.05 / 42.11 → 100 / 100 / 100 | 73.68 / 21.05 / 42.11 → 94.74 / 94.74 / 94.74 |
| EN | 19 | 89.47 / 63.16 / 89.47 → 89.47 / 89.47 / 89.47 | 89.47 / 63.16 / 89.47 → 89.47 / 89.47 / 89.47 |
| Open | 8 | 25 / 25 / 25 → 75 / 75 / 75 | 37.50 / 25 / 25 → 62.50 / 62.50 / 62.50 |
| Exact name | 6 | 100 / 100 / 100 → 100 / 100 / 100 | 100 / 100 / 100 → 100 / 100 / 100 |
| Semantic gap | 4 | 50 / 50 / 50 → 100 / 100 / 100 | 50 / 50 / 50 → 100 / 100 / 100 |
| Express HTTP | 10 | 100 / 30 / 80 → 100 / 100 / 100 | 100 / 30 / 80 → 100 / 100 / 100 |
| C# HTTP | 10 | 100 / 30 / 70 → 100 / 100 / 100 | 100 / 30 / 70 → 100 / 100 / 100 |
| Open, ES | 4 | 0 / 0 / 0 → 100 / 100 / 100 | 25 / 0 / 0 → 75 / 75 / 75 |
| Open, EN | 4 | 50 / 50 / 50 → 50 / 50 / 50 | 50 / 50 / 50 → 50 / 50 / 50 |
| Exact name, ES | 3 | 100 / 100 / 100 → 100 / 100 / 100 | 100 / 100 / 100 → 100 / 100 / 100 |
| Exact name, EN | 3 | 100 / 100 / 100 → 100 / 100 / 100 | 100 / 100 / 100 → 100 / 100 / 100 |
| Semantic gap, ES | 2 | 0 / 0 / 0 → 100 / 100 / 100 | 0 / 0 / 0 → 100 / 100 / 100 |
| Semantic gap, EN | 2 | 100 / 100 / 100 → 100 / 100 / 100 | 100 / 100 / 100 → 100 / 100 / 100 |
| Express HTTP, ES | 5 | 100 / 20 / 60 → 100 / 100 / 100 | 100 / 20 / 60 → 100 / 100 / 100 |
| Express HTTP, EN | 5 | 100 / 40 / 100 → 100 / 100 / 100 | 100 / 40 / 100 → 100 / 100 / 100 |
| C# HTTP, ES | 5 | 100 / 0 / 40 → 100 / 100 / 100 | 100 / 0 / 40 → 100 / 100 / 100 |
| C# HTTP, EN | 5 | 100 / 60 / 100 → 100 / 100 / 100 | 100 / 60 / 100 → 100 / 100 / 100 |

All 20 HTTP queries now rank the relevant file first in both modes. All six exact-name controls retain 100 / 100 / 100. The two English open misses remain; `parcel-dimensions-es` is recovered in cold JSON but still misses with persisted SQLite. No case loses one of these metrics relative to its own mode's baseline. The combined experiment does not isolate the contribution of each new signal.

### Local verification

- `pnpm typecheck`: passed. `pnpm test`: 272/272. `node --test tests/bench-abc.test.mjs`: 34/34 offline. Owner replays: 13/13 and byte-identical rendered output plus the first three read coordinates against the base.
- `node scripts/bench-jit.mjs 30000 --check`: passed. Cold Guide median **129.27 ms**, p95 **141.55 ms** (<150); architecture p95 **10.99 ms** (<15); Python p95 **0.0507 ms/file** (<2). The earlier unpaired stock run failed the Guide and architecture gates (207.37 and 24.68 ms p95).
- Eight alternating stock-child pairs on the same 30,000-file fixture gave Guide median **122.93 → 124.28 ms**, p95 **126.67 → 133.42 ms**. Median paired delta **+3.65 ms** (candidate faster in 2/8). Both pass locally; the samples do not establish zero overhead or hosted stability.
- Hosted checks and any new paid A/B agent comparison are pending; the offline ABC tests do not substitute for either.
