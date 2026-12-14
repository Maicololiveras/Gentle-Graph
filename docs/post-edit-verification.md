# Post-edit verification map

In Verify, when the loadout selects `graph_guard_diff`, call
`tools.graph_guard_diff({paths: ["src/billing.ts"]})` via codemode when you know
the full list of edited files. Use exact project-relative paths with forward slashes.
For an unknown scope, call `tools.graph_guard_diff({})` to include all changes.
The guard maps tracked edits first and can still find related tests outside the selection.
The hint stays available even if the
task includes fresh `GG-EVIDENCE/1` read coordinates. The guard reports existing
boundary and registered-pattern findings first, then maps the edits to symbols,
callers, public contracts, and related tests. It does not run tests or replace
the verification runner.

Ranges refer to the current worktree: tracked hunks use the net patch against
`HEAD` and regular untracked sources use their full line ranges. When both the
index and working copy changed on the same path, the guard reports partial
evidence rather than mapping superseded staged offsets onto current code.
Deletion-only hunks have no current range. Ignored untracked files are not
examined. The tracked patch reads share a 1.5 s deadline. If it expires, the
map is partial; already-detected boundary findings still appear.

Caller and contract coordinates come from a bounded graph of current source.
Malformed UTF-8 paths from Git are skipped and make the review partial;
valid paths containing U+FFFD or a leading U+FEFF are retained.
Follow the evidence labels (for example, import plus call or qualified call)
when choosing tests. For JavaScript and TypeScript, a method row requires a
statically identified receiver; it does not prove runtime dispatch. The guard
can follow recognized suite, test, and assertion callbacks and direct local
helper calls. A helper definition alone does not establish an exact test
range. Other languages use their graph adapters' call and contract evidence.
A **path-only** candidate may need a closer read.

The map reports **shown/total** rows discovered. **Partial** means some evidence
could not be located, read, mapped, or displayed within the guard's limits; the
total then need not include undiscovered evidence. The existing reviewed-path
count is not a measure of map coverage. Run the task's required checks even
when the guard reports no boundary findings.
