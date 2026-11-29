# Why we shipped bugs: a root-cause analysis

**Purpose.** Four defects reached a pull request after 83 passing tests. This document
asks where each came from, because the answer is what prevents the next one. It is not
a list of what broke; it is an account of the conditions that allowed it.

Prepared by CODY, Senior Architect (_00_ team). Based on the review of PR #23 by
Maicololiveras and Sourcery, and on the rebase onto `main` that followed.

---

## The classification that matters

Bugs have three very different origins, and the fix is different for each:

| Origin | Meaning | Preventable by |
| --- | --- | --- |
| **Context divergence** | The code was correct when written; the world moved | Rebase discipline, not review |
| **Incomplete mental model** | The code was wrong about how the system works | Reading the mechanism, not the API |
| **Insufficient test shape** | The tests could not see the defect | Adversarial tests, not more tests |

Three of the ten findings are category 1. Three are category 2. Four are category 3.
The distribution is the finding: **40% of what escaped was invisible to the test suite
I wrote, not misunderstood.**

---

## Category 1 — Context divergence (2 findings)

### 1.1 The circular import `typescript.ts` ↔ `svelte.ts`

**What happened.** `typescript.ts` imported `routeFileNamespace` from `svelte.ts`, and
`svelte.ts` imported `{ typescript }` from `typescript.ts`.

**Where it came from.** When I wrote it, `registry.ts` loaded every adapter statically at
module scope. A cycle between two modules is tolerable there: Node resolves it, one side
sees a partial namespace, and nobody notices. Then `main` gained lazy adapter loading
(`8d1d360`, PR #16), which changed the contract: `require()` of an ESM mid-load throws
`ERR_REQUIRE_ESM_RACE_CONDITION`. The cycle was always there; it became fatal when the
loader changed.

**Why review caught it and tests could not.** My 83 tests exercised behaviour, and the
behaviour was correct. The cycle was an architectural property invisible to any assertion
about symbols or routes. Maico caught it because he knew which PR had changed the loader.

**Signature of the class.** The bug is in the *shape* of the module graph, and shape is
not asserted by tests that call functions.

**Prevention.** Rebase before claiming green, and treat "does this import cross an adapter
boundary" as a reviewable property. The repository already had the answer:
no adapter imports another (`csharp`/`xaml` share a file precisely because of this). I
broke a convention that existed and was not written down.

### 1.2 The `run-tests.mjs` entry point

**What happened.** My suite loaded itself through `import "./svelte.test.ts"` in
`languages.test.ts`, and I ran everything with `node --test <files>`.

**Where it came from.** `main` had moved to `scripts/run-tests.mjs` with auto-discovery
(`6a71def`, PR #14) while my branch still carried the old mental model. Running
`node --test` directly happened to work for the three files I named, which hid the
divergence: **my green was produced by a command the repository no longer uses.**

**The general failure, and the sharpest lesson of this document:** *a passing test run is
only evidence if it is the run the project actually performs.* I verified with a command
of my own construction and reported the number as if it were the project's.

---

## Category 2 — Incomplete mental model (3 findings)

### 2.0 The `<script>` loop ran before the runes-module branch

**What happened.** `runesModule` was detected *after* the `<script>` extraction loop, so a
runes module containing the literal string `<script>` inside a string literal was parsed
twice.

**Where it came from.** I wrote the runes-module path by adding a branch to an existing
function, and placed it where it read well rather than where it had to run. The invariant —
*a runes module has no template, so it must not enter the template pipeline at all* — was
in my head and not in the control flow.

**Signature.** Ordering bugs are invisible to assertions about outputs that happen to be
correct for the common input. This one needed an input containing the literal `<script>`
inside a string.

**Prevention.** When adding an early-exit branch to a pipeline, place it before the first
stage it must skip, and say so in a comment (which the fix now does).

### 2.1 Masking strings when I meant to mask comments

**What happened.** To stop `// $state(0)` from registering a rune family, I applied the
repository's `stripCommentsAndStrings`. It masks strings too — and `dispatch("choose")`
stores the event name *in a string*. Every event symbol vanished.

**Where it came from.** I reached for the existing helper because it had the right name
for half of what I needed. Its name says what it masks; I read the first word.

**Signature.** The tests that broke were mine, and they broke loudly. This one was caught
by the suite, because I had already written a test asserting that a dispatched event is
addressable. **The test existed because a real project (`gentle-companion`) had already
shown me the feature mattered.**

**Prevention.** Prefer the narrowest existing helper, and when a helper's name contains
"and", check both halves.

### 2.2 The `require()` injection I designed while fixing 2.1

**What happened.** My first attempt at the adapter cycle was to have `svelte.ts` call
`requireAdapter("./typescript.ts")` itself early. That produced a *new*
`ERR_REQUIRE_ESM_RACE_CONDITION` on `typescript.ts` — I moved the race instead of removing
it.

**Where it came from.** I was optimising for "make the import lazy" instead of asking what
the registry already did for the same problem. `main` already solved it: it hands
`lexicalTS` to `parseSourceFile` as a module-level variable after loading. The pattern
existed three lines from where I was editing.

**Prevention.** Before inventing a mechanism, read the neighbouring mechanism. In a file
you did not write, the answer is usually already in it.

---

## Category 3 — Insufficient test shape (4 findings)

These are the ones that hurt, because the suite was green and could not have been
otherwise. None of them is a wrong assertion; each is a **missing shape**.

### 3.1 `{...rest}` produced a prop named `rest`

**Shape missing:** a negative case. Every test asserted a prop that *should* exist. None
asserted that something that must *not* be a prop isn't.

### 3.2 `{session}` shorthand and bare `highlighted` produced no edge

**Shape missing:** the shape real code uses. My fixtures wrote `<Card title={x} />`
because that is what the documentation shows. Two real projects used `{session}` on the
majority of their call sites.

**This is the most consequential finding of the whole document.** I wrote the fixtures, so
the fixtures shared my blind spots. The adapter was correct for the syntax I imagined and
silent for the syntax people write.

### 3.3 Multiple uses of one component collapsed into one

Revealed by Sourcery. `propsByComponent.set(component, props)` replaces rather than
merges, so a file rendering `<Card>` twice kept only the last. **Shape missing:** repetition
of the same subject within one fixture.

### 3.4 Component aliases broke contract edges

Revealed by Sourcery. Importing `Card as Tarjeta` records `Tarjeta.prop.title` while the
component declares `Card.prop.title`. **Shape missing:** the same symbol under two names,
which is the most common reason to write an alias at all.

### 3.5 `isTestFile` for `.svelte.ts` matched `tests/` but not `a.test.svelte.ts`

**Where it came from.** My first regex was written for the `.svelte` case and adapted by
hand for the new extension; I tested it against the pattern I had in mind, not against the
naming convention SvelteKit actually uses.

---

## What the distribution says

```
context divergence   2    fixed by rebasing, not by review
mental model         3    fixed by reading the mechanism
test shape           4    fixed by writing the case you do not believe in
```

**Forty per cent of the escaped defects were invisible to a green suite.** They were not caused by
insufficient effort on tests — 83 of them existed. They were caused by **the tests sharing
the author's model of the input space.**

That is why the two findings from *real projects* (`gentle-companion`, `open-webui`)
produced three of the five test-shape bugs, and why the two Sourcery found were about
shapes no fixture of mine contained: an alias and a repetition.

---

## Rules worth keeping

1. **A passing run is evidence only if it is the project's run.** Running a command you
   constructed yourself proves your code and the project may disagree.
2. **Rebase before claiming green.** Divergence does not announce itself; it turns a
   correct decision into a fatal one when the surrounding contract changes.
3. **Tests share the author's blind spots.** One fixture written by someone else, or one
   real project, is worth ten of your own.
4. **When a helper's name has "and" in it, read both halves.**
5. **In a file you did not write, the mechanism you need is usually already in it.**
6. **Ask what shape your test cannot express**, not what assertion is missing. "I pass a
   prop" is a shape. "I pass the same prop twice under an alias, in a file with a comment
   that looks like a rune" is a shape.

---

## What will not be repeated, concretely

For this adapter, and for the next one:

- A negative test per positive test that introduces a *new symbol kind*.
- One fixture with an aliased import and one with repeated component use, always.
- A `run-tests.mjs` run in the acceptance checklist, not `node --test`.
- A rebase onto `main` before the first "all green" claim.

None of these is a new tool. All of them are shapes the suite was missing.
