# Guide coordinates

`graph_guide` displays up to three source rows. Explicit symbols and recognized protocol dispatch sites take precedence over small helpers. A real import and call can also identify the implementation behind a discovery entry point. The separate module candidate ranking still selects the candidate set.

A row can end in `test tests/example.test.ts L12-20` when a unique case or enclosing suite in the associated JavaScript/TypeScript file matches the symbol or literal. Ranges are one-based and inclusive. If the match is ambiguous, the syntax is unsupported, or the compiler is unavailable, the row still shows the legacy `test tests/example.test.ts` candidate without a range. Test resolution reads only candidates for the three displayed source rows.

Child guide output reserves room for the primary source row and its exact `read(...)` before optional rows and snippets. `GG-EVIDENCE/1` shares the 1,199-byte cap (3,000 with snippets). It carries the primary source and can also carry a verified exact test range when the relevant entries fit; files that changed since publication require revalidation. If the primary row, read, and minimum evidence envelope cannot all fit (for example, with a very long multibyte path), the guide remains bounded and does not emit a partial envelope.

`tests/fixtures/guide-owner-replays.json` preserves all 13 observed intents and transcript coordinates. The offline replay tests reconstruct the relevant source and test shapes; they don't require the original worktrees or model calls.
