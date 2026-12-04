# Guide coordinates

`graph_guide` displays up to three source rows. Explicit symbols and recognized protocol dispatch sites take precedence over small helpers. A real import and call can also identify the implementation behind a discovery entry point. A protocol literal outside all symbols keeps its own line unless an explicit constant or multi-symbol match takes precedence. The separate module candidate ranking still selects the candidate set.

A row can end in `test tests/example.test.ts L12-20` when a unique case or enclosing suite in the associated JavaScript/TypeScript file proves a call through a named value import (including aliases) from the source row's module. Dispatch literals must appear as arguments to the bound operation; constant contracts can be anchored by an explicit membership check on the imported constant. Titles, strings or comments alone, and calls inside nested function definitions are not proof. Ranges are one-based and inclusive. Without a unique provable match, the row still shows the legacy `test tests/example.test.ts` candidate without a range. Test resolution reads only candidates for the three displayed source rows.

Child guide output reserves room for the primary source row and its exact `read(...)` before optional rows and snippets. `GG-EVIDENCE/1` shares the 1,199-byte cap (3,000 with snippets). It carries the primary source and can also carry a verified exact test range when the relevant entries fit; files that changed since publication require revalidation. If the primary row, read, and minimum evidence envelope cannot all fit (for example, with a very long multibyte path), the guide remains bounded and does not emit a partial envelope.

`tests/fixtures/guide-owner-replays.json` preserves all 13 observed intents and transcript coordinates. The offline replay tests reconstruct the relevant source and test shapes; they don't require the original worktrees or model calls.

## Read checkout and coverage together

| Output | What it establishes |
| --- | --- |
| `feature@abc1234 [dirty]` | This checkout has observed changes. It is not necessarily the checkout used in a merge request. |
| `detached@abc1234`, `unborn`, `no-git` | The checkout is detached, has no first commit, or is not a Git checkout. `dirty: unknown` means cleanliness was not established, including when a cold symbol query only searched for the symbol. |
| `index: cold` / `index: warm` | Index state of the analysis, distinct from `cache-hit`, which says that response was reused. A deterministic `source-size-limit` can still appear on a cache hit. |
| `3/8 · output-budget` | The query found eight records; only three fit in the published response. |
| `3 detected · total unknown · analysis-partial: deadline` | Three records were published, but the analysis stopped before establishing a total. A narrower query may help. |

`graph_inspect` and `graph_impact` distinguish `Direct` (one hop) and `Indirect` (more than one hop). Read each call in a chain: `resolved` requires both the matched destination and a real callsite line; `inferred` does not claim a callsite. Imports and XAML binding sites are context, not executable callers. An entry only belongs to a shared chain when that chain reaches the same operation.

If the Top 3 does not connect a symptom to an entry point and a concrete operation, refine by path, event, or symbol and read the reported lines. External `.vbs` or `.bat` execution and Windows Registry entries are outside the static graph; their absence does not prove they do not run.
