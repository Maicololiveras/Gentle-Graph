---
name: gentle-graph
description: Find reusable code, callers and dependents when the location or impact of a change is uncertain.
---

# Gentle Graph

Call `graph_guide(intent)` first, before grep or read, when locating code, callers or tests. Use `graph_inspect` for more detail on a symbol and its callers, or `graph_impact` for dependents and related tests.

After `graph_guide`, use `read` with `offset` and `limit` on the reported `L<start>-<end>` ranges. Widen the range if you need more context.

When you already know the file, read the relevant range directly. Use `rg` or `grep` for a literal match. Reuse evidence from earlier calls.

Keep queries in the assigned worktree. Use `graph_register_pattern` to record confirmed reuse decisions that should guide future work.
