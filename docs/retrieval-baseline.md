# Offline retrieval baseline (#58)

From the runner worktree, with Node 24+ and Git:

```sh
node scripts/bench-retrieval.mjs tests/fixtures/retrieval-cases.json
node scripts/bench-retrieval.mjs --engine-root /path/to/engine-worktree tests/fixtures/retrieval-cases.json
```

The default worktree must have the exact `lib/` tree and `package.json` from pre-merge baseline `62505ac066f1f90266c89401dee094a1d5738012`; it can include the benchmark commit. Use `--engine-root` to select a separate, existing worktree for current `main`: merged #57 commit `ece28e8b54737b2b21843b1be42e921473bf8334` or #57 head `134465ea074d6bc37188915dd46d04a3bd430cec`, both with tree `18066c0812224976bbac47adb38b96633970f14a`. The runner verifies the selected identity, rejects worktree edits under `lib/` or to `package.json`, and does not fetch. The report records the actual checkout as `engineCommit` and `engineTree`, and the pinned version it represents as `engineReferenceCommit`.

The runner builds a clean temporary Git fixture from the checked-in synthetic corpus and 520 neutral files. It clears fixture graph state before each run and calls the unscoped `graphGuide` in fresh processes with the JSON store, without a daemon. An offline Node module hook observes a copy of the real cold JIT shortlist immediately before indexing. It changes no source file, and the run fails unless every case produces exactly one capture and the ordered `recommendedModules` file list matches with the hook off and on. An observed empty shortlist is valid; a missing capture is not.

The JSON report includes each case's gold and observed candidate and final order, the corpus SHA-256, the generated fixture commit, Node/platform information and the mode. Metrics are per case:

- **`recall@15`**: distinct gold files present in the JIT shortlist, divided by all gold files for the case.
- **`hit@1` / `hit@3`**: 1 if any gold file appears in the first one or three public recommendations, respectively; 0 otherwise.

Each language, category, and language × category group reports its case count and averages cases equally. These are cold file-retrieval metrics, not warm `files_fts` retrieval, symbol recall, formatter/output packaging, or timing measurements.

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
- **Controls:** all six exact-name queries put the expected implementation first. Use these as preservation checks when comparing future variants. A warm `files_fts` / BM25 experiment needs its own persisted-index baseline; this cold baseline does not establish a symbol FTS5 benefit or isolate call cohesion.
