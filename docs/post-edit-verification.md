# Post-edit verification map

In Verify, when the loadout selects `graph_guard_diff`, call
`tools.graph_guard_diff({})` via codemode. The hint stays available even if the
task includes fresh `GG-EVIDENCE/1` read coordinates. The guard reports existing
boundary and registered-pattern findings first, then maps the edits to symbols,
callers, public contracts, and related tests. It does not run tests or replace
the verification runner.

Ranges refer to the current worktree: tracked hunks use the net patch against
`HEAD` and regular untracked sources use their full line ranges. When both the
index and working copy changed on the same path, the guard reports partial
evidence rather than mapping superseded staged offsets onto current code.
Deletion-only hunks have no current range. Ignored untracked files are not
examined.

Caller and contract coordinates come from a bounded graph of current source.
Follow the evidence labels (for example, import plus call or qualified call)
when choosing tests. An exact test range requires an identifiable test block;
a **path-only** candidate is not an exact test and may need a closer read.

The map reports **shown/total** rows discovered. **Partial** means some evidence
could not be located, read, mapped, or displayed within the guard's limits; the
total then need not include undiscovered evidence. The existing reviewed-path
count is not a measure of map coverage. Run the task's required checks even
when the guard reports no boundary findings.
