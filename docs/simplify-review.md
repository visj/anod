# Simplifying internal.js: review

Status on `fix/round5`, 2026-11-22. Base: 7796 lines, 13407 B gzip, 11 known failures (3.8 and ten tier-3 questions).

**Update, same day:** Parts A–C and E 1–7 are merged on top of the baseline commit `106733b`.
- **Size:** 7352 lines (−444) and 12407 B gzip (−1000, −7.5%).
- **Tests:** the four-way suite fails the same 11 in every run.
- **Deep-chain flake:** "1500-deep chain" still flakes on Node now and then. It flaked on the baseline too, and the merged build handles deeper chains standalone (≈1735 against ≈1525 at Node's default stack).
- **Left out:** the `DISPOSER_COUNT` rename, because renaming a top-level var costs +7 B through the name cache.
- **Part D:**
  - **H1, one clock, applied.** It fixes A4, takes the unused TIME argument off the drain handlers, and removes `checkStale`: −18 B, and the benchmark is within noise (geomean 1.01×, 3-round recheck).
  - **H2, plain read functions, measured and left out.** Kairo unstable and Object in-place came out 4% slower, with all rounds agreeing, for 31 B.
  - H3, H4 and endSetup were skipped, as decided.
- **Size after H1:** 7356 lines and 12400 B gzip.
- **Perf fix found while merging:** a queue reset added to `flush()`'s `finally` ran on every `set()` and cost about 10% on the smallest rows. It now sits behind a "queues non-empty" check in `dropQueues()`.
- **Merged vs baseline:** geomean 1.01×.

Six agents each read one part of the file in depth:
- errors;
- async waiting;
- the sync core;
- resources and streams;
- ownership and teardown;
- the shape of the whole file: globals, flags, order and names.

Each one prototyped its changes in its own copy and ran the full suite after every step, against both the source and the minified build. **Every change listed below passes with only the 11 known failures.** Nothing in the repo has changed yet.

## The short version

| | Lines | Gzip |
|---|---|---|
| Errors | −83 | −160 |
| Async waiting | −119 | −240 |
| Resources and streams | −157 | −139 |
| Ownership | −78 | −183 |
| Whole file | −88 | −261 |
| Sync core, cold | −27 | −23 |
| **Sum** (some overlap, see Part F) | **≈ −550** | **≈ −1000** |
| Sync core, hot (benchmark first) | −31 | −67 |

After overlaps, I expect roughly **−450 lines and −800 B gzip, about 6%**:
- Two flag bits go: `FLAG_RELAY`, and `FLAG_SCHEDULED`'s role is narrowed.
- Five globals go: `RESUMING`, `PURGES`, `PURGE_COUNT`, `HELD_COUNT` and `REJECT_COUNT`, plus `UNHANDLED_OWNERS`, which merges into `UNHANDLED`.
- None are added.

The pattern was the same in every area: **fixes stacked as special cases on top of a rule that was a little wrong.** Once the rule is right, the special cases fall away. Two examples:
- A "disposed but not yet torn down" state forced three special cases.
- A node-wide flag made `deliver()` guess what kind of waiter it held, and a second global patched the wrong guesses.

Along the way the agents found **six more real bugs** (Part A).

---

## Part A: bugs found while simplifying

All six are fixed by the simplification itself, except A6, which is a one-line fix.

- **A1. A step callback that also awaits ends its run early** (async).
  - In `c.suspend(t1).then(…); return c.suspend(t2, cb)`, t1's resolve is taken for the step: the run ends with `undefined`, and `cb` runs later, outside the run.
  - The cause is `deliver()` guessing from `FLAG_RELAY`.
  - Two new regression tests fail today.
- **A2. A task recovering through a callback with `c.equal()` leaves its readers stuck on the error** (async).
  - The callback path skips the sync tail's rule: "leaving the error state is a change, whatever c.equal() says".
- **A3. `s.notify()` twice in a batch, with a read in between, misses the second** (sync core).
  - This is the same bug as round 7's 1.2, on the `notify()` path: `poke` still uses `FLAG_SCHEDULED`.
- **A4. An effect re-runs although nothing it reads changed** (sync core).
  - `_update` gets the pass's time as a parameter, but `TIME` can move on during the pass, for example after a loader runs.
  - An effect later in the pass then stamps an older time than the computes it pulled, so its next check sees a change.
  - The fix is "one clock": `_update` reads `TIME` itself. This touches the hot path, so it is in Part D.
- **A5. A REFUSE thrown out of an updater inside a batch reaches the caller as a REFUSE** (errors).
  - "Everything is a Defect" says it should be a PANIC there.
- **A6. A failed node whose disposal waits for a shield drops its cleanup error** (errors).
  - README "Nothing is dropped": "a cleanup or finalizer that throws in a node that has failed already" reaches the caller.
  - Two temp4 tests assert "dropped", from older wording. **Recommendation:** fix it with `suppress(error)` (0 B), and update those two tests.

---

## Part B: simplifications per area (not hot)

Ranked by value within each area. Each one is gzip-measured, and the delta is the agent's own measurement.

### Errors (−160 B)
1. **Errors are collected, not joined and rethrown** (−77).
   - Waiter delivery and rejection delivery each had their own "join and rethrow" accumulator. Both now just `collect(err)`.
   - This is safe because every transaction ends with "flush if anything is queued", and the error list counts as queued.
   - The rest of a settle now runs after a failed resume, instead of being skipped by the throw.
2. **One classifier** (−39). `defect`, `failure`, `toDefect`, `unrefuse` and `panicOf` become `classify(error, keep)`. A Defect whose type bit is in `keep` keeps its identity; anything else becomes a PANIC. `collect` and `collectThrown` merge too. This also fixes A5.
3. **`commitThrow` goes** (−30). A new effect's first run and `transact` collect instead. `failStart` takes over the `try` around the first run, and becomes `runStart`.
4. **Small ones** (−14): `first` folds into `firstAt`; `UNHANDLED` and `UNHANDLED_OWNERS` become one array; a dead `!IDLE`; an `endRun` tidy; stale docs.

### Async waiting (−240 B)
1. **Each callback wait gets its own closure** (−53). `FLAG_RELAY` and `RESUMING` go, along with five sites that set or clear the flag. This fixes A1.
2. **`runStep` runs the held delivery itself** (−58). It replaces three copies of "find, read, drop" for a held entry.
3. **`settleHeld` is folded into the task's sync tail** (−54). A held callback's result now goes through the same tail as a sync run, which removes a branch of `ComputeProto._settle` that existed only for it. This fixes A2.
4. **One guard** (−36). `suspend()` had an inline copy of `guardAwait`. The comment justifying it (GC retention) is disproved: the retention test passes.
5. **Small ones** (−39): `pullTask`, `isNode`, a single array-waiter callback, `countOff` returning whether there was a shield, `holdStep` checking liveness itself, and `settleOrQueue` no longer allocating its payload at idle.

### Resources and streams (−139 B)
1. **Unreachable "superseded during the loader" checks go** (−42).
   - A loader or save fn never runs at idle, so nothing can replace it before it returns.
   - The agent instrumented these branches over the full suite and they never ran.
   - One paragraph states the invariant instead.
2. **`runLoad` and `runSave` each get one failure path** (−31), instead of three or four places that cleaned up and failed.
3. **One optimistic-write path** (−24).
   - `writeValue` and `saveNow` go.
   - `MUTABLE` checks on resources were dead: `resource()` masks its options to DEFER.
   - `FLAG_ERROR` in `assign` was dead too: signals never fail.
4. **`isHolding` is checked once**, in `settleIf` (−13), instead of four copies at the top of each `_settle`.
5. **A `store(node, flag, value)` helper** (0 B, −30 lines) for four near-identical "write, then notify or resume waiters" blocks. It makes 3.8 a one-token change.
   - It also removes the `if (IDLE) flush()` lines I added in tier 2 of round 6. The agent instrumented them and they never run.
   - **I will check this by hand before merging.** They were added for a bug, so the test that pinned it must still cover the case.
6. **Small ones** (−29): a plain write uses `beginWrite`; a stream's done and yield branches share one settle; one drain handler for resolve and reject.

### Ownership (−183 B)
1. **"Disposed" always means torn down** (−45).
   - `countOff` no longer marks a waiting node DISPOSED ahead of its teardown. `FLAG_HELD` alone says "disposal waits".
   - Three special cases go: in `isOwner`, `_purge` and `replay`.
   - This replaces round 7's fix 2.6 with something simpler.
2. **Purging moves into the dispose phase** (−32).
   - `PURGES`, `PURGE_COUNT`, `purgeOwned` and the `_purge` method go.
   - The owners of disposed nodes are compacted right after the disposals.
   - It also fixes a latent issue: an owner left with a stale `FLAG_PURGE` could never be queued again.
3. **One helper for owning a new node** (−22).
   - The factories each repeated the same steps: throw for a disposed owner, connect a bound dep, add to the owner, born swept.
   - The whole-file agent found the same thing and called it `addChild`.
4. **`transact()` runs fn directly when it isn't idle** (−14). Five `if (IDLE) transact(f, x) else f(x)` sites collapse, and `batch(fn)` becomes `transact(fn)`. Three agents proposed this.
5. **Root inherits from `Clock.prototype`** (−19). This drops five method installs. It is a decision: see Part E.
6. **Small ones** (−51): `disposeHeld` uses the purge; `endShields` without a temp array; `deferEffect` reuses `startCompute`; `sweepTree` recurses uniformly; `deferDispose` without its guard.

### Sync core, cold (−23 B)
1. **`poke` notifies every time** (−5). This fixes A3. `FLAG_SCHEDULED` is left with one job: a batched `set()` with an equal value still queues, so the last write wins.
2. **`writeValue` folded into `saveNow`** (−18). This overlaps with resources item 3, which goes further, so I'd take that one.
3. Comments, and the `refresh` name that shadows a method.

---

## Part C: the shape of the file (−261 B)

**Layout:**
- **Flatten the 2,300-line `{…}` block** that holds most methods, to module level (−56). Method bodies are unchanged.
  - The diff is huge because the block loses one level of indentation, so this should land **last**, after everything else.
- **Declare the `XProto` variables right after the constructors** (−57). Methods can then live anywhere.
- **A target outline**, since the file has no section headers today:
  1. constants;
  2. engine state;
  3. classes;
  4. sync core;
  5. queue and flush;
  6. resources;
  7. async;
  8. ownership and shields;
  9. errors;
  10. exports.

  Moving single functions changes gzip by between −4 and +10 B, so the order can be chosen for readability.

**Other cross-cutting changes:**
- `runOrPost` ("transact at idle, else queue it") at four sites (−28).
- `HELD` and `REJECTS` use `push`/`splice`, which removes their counters (−23). `REJECTS` is read in `flush`'s loop condition, so that one counts as hot.
- `checkStale` and `deferEffect` go through the shared transaction helper instead of hand-written copies (−29).
  - The sync core agent rejected `deferEffect` through `pull()`: the `TIME++` would make the effect's first run spurious. The whole-file agent avoids that by stamping after the pull, and added a probe test for it.
  - **I'll take ownership's version** (reuse `startCompute`) and add the probe test.
- `twoEnds(promise)` for five copies of `then(NOOP, NOOP)` (−6).
- Stale JSDoc fixed throughout:
  - "(D10)" and "(D2)" are dropped;
  - REJECTS is described as "triples" but holds quadruples;
  - a `FLAG_CHANNEL` that no longer exists;
  - Action "takes no cleanup".

**Found, not done:**
- **The reset in `flush()`'s `finally` is inconsistent.** It zeroes some queues but not `COMPUTE_COUNT` or `LEVELS`.
  - Only the 100,000-pass runaway guard reaches it.
  - Ownership item 2 removes the worst part, the stale `FLAG_PURGE`.
  - **Recommendation:** make the rest consistent too (about +10 B). An engine left half-reset after a runaway is exactly the "very nasty bug" kind.
- **`teardown()`'s idle branch and the `TEARING` global look unreachable.** About 30 B more if confirmed. The errors agent's item 1 already relies on it.

---

## Part D: hot path (benchmark before deciding)

| Change | Gzip | Cost per operation |
|---|---|---|
| **H1 One clock**: `_update`, `needsUpdate`, `checkRun` and `flushEffects` read `TIME` instead of taking `time`. Fixes A4 | −10 | one global read per update, one argument fewer per call |
| **H2** `_read`/`_readAsync` become plain functions | −28 | one prototype load fewer per new dep. Risky: removing prototype methods once cost 10% |
| **H3** `checkRun`'s two resume branches become one | −18 | about the same. A small `checkRun` edit once cost 3.8% on triangle |
| **H4** fold `_dep1` into `checkRun`'s `_deps` loop (on top of H3) | −13 | +2 compares per dep scanned. The riskiest |
| Helpers for owning a new node (Part B) | in B | one extra call per creation, likely inlined |
| `endSetup()` in the three `_update`s (whole-file agent) | −20 | **The sync core agent rejected this one:** your notes from 2026-11-14 measured similar helpers at +5–6% |
| Drop the unused `TIME` argument to the drain handlers | −1 | strictly less work |

**Recommendation:**
- Benchmark H1 on its own: it fixes a real bug.
- Benchmark H2 and H3 separately.
- Skip H4 and `endSetup` unless the numbers surprise.

---

## Part E: decisions for you

Most of these match the README better than today's behaviour does. They are listed because they change what a user could observe.

1. **During the short unwind of a `c.fatal()`, a node whose shield was ended doesn't read as disposed** (ownership 1). README: "It is not marked disposed until then". **Recommend: take it.**
2. **Root inherits `Clock.prototype`** (ownership 5). Extensions on the base context reach roots too, which fits 1.0's "one base Context type". **Recommend: take it.**
3. **A5, REFUSE → PANIC from updaters in a batch.** This is the documented rule. **Recommend: take it.**
4. **A6, deliver a failed node's held cleanup error.** **Recommend: take it** and update the two temp4 tests.
5. **After a failed waiter resume, the rest of the settle runs** (errors 1). **Recommend: take it.**
6. **A plain object passed to `c.suspend()` after a callback suspend passes through, like a number** (async). Today it throws SUSPEND_TWICE. **Recommend: take it**, since it's one rule for plain values.
7. **Abort listeners on a plain resource write see the new state, as on a load or save** (resources). **Recommend: take it.**
8. **Renames** (whole-file agent):
   - "held" means three things: `FLAG_HELD`, the `HELD` array and `HOLDS`;
   - `check*` and `clear*` each cover several kinds of function.

   **Recommend: do these with the 1.0 renames**, not now.

## Part F: overlaps, and how I'd merge

**Overlapping proposals:**
- **`transact()` running fn when busy:** ownership, async and whole-file all proposed it. I'd take ownership's version.
- **Owning a new node:** ownership's `own()` and whole-file's `addChild()` are the same helper.
- **Merging `UNHANDLED`:** errors and whole-file both did it.
- **`writeValue`:** resources and sync core both folded it. Resources' version goes further.
- **`HELD`:** whole-file's push/splice and async's `runStep` rework touch the same code. Async goes first, then I'd redo push/splice on top.

**Merge order**, running the four-way suite after each step:
1. Errors.
2. Async.
3. Resources.
4. Ownership.
5. Sync core, cold.
6. Whole-file, non-layout.
7. A6 and the `flush()` reset.
8. Flatten and reorder, last.
9. Hot proposals, after benchmarks.

I'd commit after each area, so any one of them can be reverted alone.

## Part G: smells noted but left

- **"Keep going, report later" comes in two styles.** Errors item 1 removes one of them.
- **The `_dep1`-then-`_deps` double loop is written out 7 times.** Helpers would mean callbacks on hot paths, so they stay.
- **The `CLEANING` save/restore idiom appears 3 times.**
- **An equal value answering synchronously is handled two ways:** a load notifies, a save doesn't. A temp4 test documents today's behaviour as an open question.
- **`FLAG_SINGLE` is set on effects and actions, but only computes read it.**
- **`resolveIterator` uses arrow functions**, against the ES3 style rule.
- **`scripts/build.js` reserves the name "Fatal"** for a class that no longer exists.
- **Test comments still name removed internals**: `writeValue`, `saveNow`, `FLAG_RELAY`, `RESUMING`, `_read`. Clean these up when folding the temp tests.
- **Tier 3 left open:** the async agent's "a held step doesn't schedule a release for a second step" overlaps with round 7's 3.x questions.
