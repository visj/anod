# Round 7: review

Status on `fix/round5`, 2026-11-22.

**Update, same day: tier 1 is fixed** (1.1, 1.2, the fuzzer and 1.3). The full suite fails 22, gzip is 13332 B (+19). `guardedAssign` no longer saves and restores `FLAG_SCHEDULED`, since `assign` doesn't clear it any more. 
**Update: tier 2 is fixed too**, all of 2.1–2.11 as recommended. The full suite fails 11 in all four runs: the known 3.8 and ten tier 3 tests. Gzip is 13407 B (+94 over round 7's start). The temp5 chained-`.then` test now chains two reactions. 2.11 has no test of its own.

Five hunters wrote 570 tests in `test/temp7/`, and 25 of them fail. Every BUG and EDGE was then checked again by a separate verifier:
- run on the real source and in a standalone script;
- root cause confirmed;
- fix tried in its own scratch copy, with the full suite run and gzip measured.

I checked the stream and bound-cycle items myself. Nothing in the repo was changed. The full suite currently fails 26: these 25 plus the known 3.8.

**Convergence.** All five hunters rated this round "much harder than temp6".
- About 120 ordinary-usage tests per area passed on the first run.
- The fuzzers (about 6,000 sync writer graphs, 3,000 resource sequences, about 8,000 lifecycle seeds) found nothing outside the items below.
- Every real bug this round needs two things to coincide, for example a pull while a batch is applied, a shield plus a fatal or a refresh, or two fetches landing in the same tick.

Compared with round 6:

| | Round 6 | Round 7 |
|---|---|---|
| Plainly wrong in ordinary use | 5 | 3 |
| Edge cases | 7 | 11 |
| Open questions | 9 | 11 |

Applied together, the fixes recommended in tiers 1–2 make **16 of the 25 pass, with no regressions, for about +85 B gzip**. Base: 13313 B.

| Tier | Tests | What it means |
|---|---|---|
| 1. Core | 3 (+1 fuzz) | Ordinary code gives a wrong value or locks up |
| 2. Edge cases | 11 | Real bugs that need an unusual combination |
| 3. Unclear | 11 | Not sure it is a bug, or the docs need a decision |

---

## Tier 1: core

### 1.1 A computed value pulled while a batch is applied can stay stale for good
`temp7/core` › *an updater that reads a derived value mid-batch does not leave it stale for the writes after it*

```js
// total = price * qty, label = "$" + total
batch(() => { qty.set(2); history.set(h => h.concat([label.get()])); price.set(20); });
label.get() // "$20", should be "$40", and it stays wrong
```

**Why.** `flush()` advances `TIME` only at the start of a pass. Several kinds of user code run inside the pass and can pull a computed value at that same time:
- updaters;
- cleanups in the disposal phase;
- resource save fns and loaders;
- rejection delivery.

A later write in the same pass then re-runs that value's dep at the same time. The strict `>` checks in `checkSingle`, `checkRun` and `needsUpdate` read that as "no change", so the value is cleared without re-running. The verifier also found the save-fn and loader triggers, which the hunter missed.

**Fix.** Add `TIME++` right after user code that runs between writes, and nowhere else:
- the updater branch of `assign`;
- `resolveStart`;
- after the user fn in `runLoad` and `runSave`;
- after the disposal phase and after `deliverRejects` in `flush()`. Both are cold branches.

A plain write runs no new code. A bump in `get()` was tried and rejected: it broke five fuzzers.
- **Size:** +25 B, or +37 B if the updater bump goes in `assign` rather than in `resolveValue`. Putting it in `assign` keeps `set()`'s bytecode unchanged, which matters for its inlining budget, so I'd pick that.
- **Benchmark:** geomean 1.00x. One row (Object in-place, 0.91x) runs none of the changed code, and other verifiers were benchmarking on the same machine at the time, so I read it as noise. It should be re-measured on a quiet machine before landing.

### 1.2 A computed value pulled between two writes of the same signal misses the second
`temp7/core` › *a compute pulled between two writes of one signal in a batch catches the second write*

```js
batch(() => { s.set(7); log.set(l => l.concat([dbl.get()])); s.set(5); });
dbl.get() // 14 for good
```

**Why.** It has its own cause; the `TIME` fix doesn't cure it. Inside a batch, `assign` calls `poke`, which notifies only while `FLAG_SCHEDULED` is set, and the first changing write clears that flag. Once the pull has made `dbl` clean, the second write to `s` notifies nobody. `unguard()` refreshing a guarded receiver between writes reaches the same hole without any updater.

**Fix.** In `assign` and `asyncAssign`, call `notify(node, FLAG_STALE)` on every changing write instead of `poke(node)`. Keep `poke` for `_notify`.
- **Cost:** only batched and drained writes take this path. For one write it is less work (no flag test or clear). Two changing writes to one signal in one drain walk its subscribers twice, but subscribers already flagged are only OR-ed, not woken again.
- **Size:** included in 1.1.

The fuzzer probe (`temp7/core` › *400 graphs whose batches run updaters that pull computes between writes*) needs 1.1 and 1.2 together. With both, it passes, and so did 6,500 more graphs in scratch.

### 1.3 A retry button can lock a tree for good
`temp7/ownership` › *a retry (refresh) of a task while the root waits on a save that awaits it*

**Scenario.** A root holds task `t`, and a shielded save that does `await c.suspend(t)`. The user unmounts the root (`app.dispose()`, which waits for the shield), then retries (`t.refresh()`), then `t`'s fetch resolves. The save never resumes, and the root stays locked until `dispose(true)`.

**Why.** `markStale` sets STALE on the swept task. Correctly, it doesn't wake it. But `isCurrent` reads STALE as "a re-run replaced this run" and drops the settle. A swept node never re-runs, so the refresh is left half done: the result is dropped, and nothing replaces the run.

**Fix.** In `isCurrent`, `if ((flag & (FLAG_STALE | FLAG_DISPOSING)) === FLAG_STALE) return false;`. On a swept node, STALE only means "a read runs it again", and a read starts a new activation, which `isLive`'s time check already handles.
- The obvious alternative, "`markStale` ignores swept nodes", breaks a temp5 test.
- **Size:** +4 B. Async path only.

---

## Tier 2: edge cases

### 2.1 Two spawns whose fetches land in the same tick: a stale continuation runs after the re-run
`temp7/async` › *a parent and a child spawn whose fetches land in the same tick*

**What happens.** A parent spawn awaits a fetch, and its child spawn awaits another. Both resolve in one tick, and a write lands in between. The parent re-runs *before* its old continuation, which the guard had already let through, so the old code runs inside run 2.

**Why.** `holdStep()` skips the hold for any node with `FLAG_SHIELD`, but `lockPath()` sets that flag on every owner above a held child too.

**Fix.** Skip only when the node holds its own shield: `node._flag & FLAG_SHIELD && SHIELDS.indexOf(node) !== -1`. It also covers a child holding a real `c.shield()`.
- **Size:** +0 B, no regressions.

### 2.2 A continuation the guard let through throws, and the error is lost (two hunters found this)
- `temp7/errors` › *a held continuation that throws while a re-run waits: its own handler is asked*
- `temp7/async` › *a held step that throws reports its error to c.recover() before the re-run that waited*

**Why.** The run's end is seen through the async fn's rejected promise. That reaction lands after `releaseHold` has let the waiting re-run through, so `settleIf` drops the failure as stale. By then the re-run has also replaced the run's handlers. It happens even with no change waiting at release time, when the change arrives one level deeper.

**Rule.** A step that ends the run ends it as current, so its throw reaches the run's handlers before the re-run.

**Fix.** Release the hold one microtask later (`promise.then(NOOP).then(release, release)`). With the extra tick, a guard queued during the step could run while the node is still held. So `holdStep` returns `!heldChange(node)` for a node that is already held, and the guards refuse when it returns false.
- **Size:** +8 B. Async paths only.
- **Behaviour change:** a temp5 test pins that a `.then(f)` chained on the guard's promise runs after the hold is released. Now a single `.then` runs inside the hold, while two still run after it. That test would be updated to two `.then`s.

### 2.3 Owners asked twice about a child that fails at creation after an await
`temp7/errors` › *a spawn creating a failing effect after an await … the handler is asked once*

### 2.4 The same marker skips a sibling that fails with the same Defect
`temp7/errors` › *a parent that catches its child's creation error, then a sibling fails with the same Defect in that flush*

**Why (both).** The marker that says "these owners already declined this error" (`UNHANDLED`) is keyed only on the Defect, and cleared at flush boundaries:
- In 2.3, it is cleared before the creator's async run fails with the error.
- In 2.4, it matches a sibling that shares the compute's Defect.
- Variant: a `batch()` or `root()` fn that catches the creation error leaves it set.

**Fix.** Key the marker on the creator's run: store `creator._time` in slot 0 of the existing `UNHANDLED_OWNERS` array, and match only `node === creator && node._time === stamp`. Then neither siblings nor later runs match, and the two flush-time clears can go.
- **Size:** +18 B. No new global or flag bit; error paths only.
- A one-spot patch was +33 B and still broke when another flush ran in between.

### 2.5 A task never re-runs for its changed deferred dep when its settle's flush throws
`temp7/errors` › *a task whose deferred dep changed during its load … the task still re-runs*

**Why.** `ComputeProto._settle` calls `flush()` before its stale re-run block. A reader's *unhandled* error throws out of that flush and skips the block, so the task keeps the old value. With a root handler, it works.

**Fix.** If the flush throws and the task is stale, collect the error, queue the re-run, then flush again, which throws what was collected. This mirrors `commitThrow`.
- **Size:** included in 1.1's measurement. Async settle path only.

### 2.6 A row disposed in the same batch as its tree's `c.fatal()` never runs its teardown
`temp7/ownership` › *a saving row disposed in the same batch as its tree's c.fatal()*

**Why.** `killTree` ends the shields, and `countOff` marks the waiting row DISPOSED|DISPOSING, meaning "teardown still to come". Before that teardown runs, the purge phase drops every DISPOSED child from `_owned`, so the root's teardown never reaches the row.

**Fix.** `_purge` keeps a child that is DISPOSED and also DISPOSING: `if ((child._flag & (FLAG_DISPOSED | FLAG_DISPOSING)) !== FLAG_DISPOSED) owned[write++] = child;`.
- **Size:** +7 B.

### 2.7 A `c.shield()` after its tree's `c.fatal()` locks the ended tree again
`temp7/ownership` › *c.fatal() in a spawn's first step, then a saving sibling in the same run*

**What happens.** An async spawn's `c.fatal()` becomes a rejection, so its creator goes on and creates a sibling that calls `c.shield()`. That shield locks the ended tree again: the save resumes after the FATAL, or the tree stays locked if its promise never settles.

**Fix.** `EffectProto.shield` returns early `|| isKilled(this)`.
- **Size:** +3 B. This sits squarely in your shield-robustness bucket.

### 2.8 A resource stream yielding `undefined` after loading still runs its readers
`temp7/resource` › *a yield of undefined after loading keeps the value and runs no readers*

### 2.9 `yield 1; return 1` runs the readers for the return value
`temp7/resource` › *a generator that returns its last yielded value runs no readers for the return*

**Why (both).** Both are gaps in this week's 3.7 fix: the equal check sits only on the yield branch, and compares the raw value.

**Fix.** One `unchanged(node, value)` helper, used by both the yield and the return branch, where `undefined` also counts as no change for a resource, since it keeps the value.

### 2.10 A cycle through a bound compute isn't detected
`temp7/core` › *a cycle closed through a bound compute is detected, as through an unbound one*

**Why.** The bound branch of `_update`, in Compute, Effect and Action, checks ERROR and DISPOSED but not RUNNING. It is the bound form of last round's `c.rejected()` fix.

**Fix.** Add `FLAG_RUNNING` to that mask, and have `boundError` return a "Cycle detected" PANIC for it.
- **Hot path:** only a constant changes in the three `_update`s, as with 1.1 last round.
- **Size:** 2.8–2.10 together are +16 B, no regressions.

### 2.11 Also found: `unguard()` skips its `TIME++` for a loading receiver
No test. The cluster C verifier found this while working on 1.1: it is the same hazard as 1.1, on the guarded-write path. The fix is to always bump when refreshing, and set `receiver._time` only when the receiver is not loading. I'd fix it with 1.1.

---

## Tier 3: unclear

### Already decided in round 6
- **3.1** `temp7/core` › *EAGER passed to an effect … does it read back as EAGER?*
- **3.2** `temp7/async` › *a setup's resolve() given a promise settles the task with the promise's value*

You dropped both as niche in round 6. **Recommendation:** drop them again.

### Fix the docs, not the code
- **3.3 A task continuation let through just before its re-run links its reads into the new run** (`temp7/async`).
  - Tasks aren't held, so their stale continuation runs beside the new run: its reads link, its writes land, and `c.refresh()` re-runs at once.
  - Holding tasks too would need a check in `ComputeProto._update`, on the hot path, and well over 100 B.
  - The README ("runs as current") and docs/1.0-api.md ("tasks are not held") contradict each other.
  - **Recommendation:** narrow the README to effects and spawns, say a task should check `c.version()`, and turn the test into one that pins this.
- **3.4 A continuation's `c.set()` fails a sibling, and the shared root handler is asked again** (`temp7/errors`). That's a new failure of the spawn, not a repeat, and a temp4 test already pins "asked again". **Recommendation:** document it, and rewrite this test to expect it.
- **3.5 Reloading a resource when a filter changes needs an effect that calls `refresh()`** (`temp7/resource`; the test passes and records today's behaviour). A loader can't track signals, so without `DEFER` every page load makes two requests. **Recommendation:** show `resource(seed, loader, DEFER)` plus that effect in the README pass.

### Keep today's behaviour and flip the test
- **3.6 Two roots unmounted in one batch: the errors come out [a1, b1, a2, b2]** (`temp7/ownership`). The spec puts all first-of-teardown errors before the later, suppressed ones, and that's what happens. The "in order" rule I fixed in round 6 applies within one teardown. **Recommendation:** keep it, and flip the test.
- **3.7 `get()` of a compute whose own pull writes a signal it reads returns the value from before that write** (`temp7/core`). docs/1.0-api.md describes pull as "update, then flush", which is what happens. A compute that writes its own dep is a feedback loop. **Recommendation:** keep it, and flip or drop the test.

### Needs your decision
- **3.8 A stream closes only at its next yield** (`temp7/async`, idle feed; `temp7/resource`, a generator parked on an await whose `finally` never runs).
  - A re-run or dispose aborts the controller, but calls `iterator.return()` only when the next value arrives. An idle socket feed keeps its listener until then.
  - Calling `return()` at once helps feeds like `events.on()` and stream readers. It doesn't help an async generator parked on an `await`: that generator's `return()` waits behind the pending `next()`.
  - **Recommendation:** call `return()` at re-run and dispose (the iterator has to be kept on the channel, a few bytes), and say in the README that a generator loader closes on the controller's abort.
- **3.9 A STABLE effect whose first run throws freezes only the reads made before the throw** (`temp7/errors`). A STABLE spawn in the same situation stays in setup and tracks them on its next run. **Recommendation:** stay in setup until a run completes, as spawns do. Not tried yet.
- **3.10 `c.set(s, updater)` in a continuation whose updater throws** (`temp7/errors`): it gives a PANIC there, but the raw value from a kept context in an event handler. **Recommendation:** the raw value, the same rule as round 6's 2.4: resolve the updater before the transaction.
- **3.11 A write inside a root fn whose effect calls the root's `c.fatal()`** (`temp7/ownership`). The tree is torn down while the fn is still running, and a catch in the fn makes `root()` return normally. Round 6's 2.5 made a *direct* `c.fatal()` in the fn wait. **Recommendation:** make the teardown wait for the root fn here too, for consistency. Not tried yet.

---

## Summary

| # | Tier | Recommendation | Size |
|---|---|---|---|
| 1.1 + 1.2 + fuzz | core | `TIME++` after user code in the drain; `notify` on every batched write | +37 (with 2.5) |
| 1.3 | core | `isCurrent`: STALE on a swept node keeps the run in flight | +4 |
| 2.1 + 2.2 | edge | hold only on the node's own shield; release one tick later | +8 |
| 2.3 + 2.4 | edge | key the declined marker on the creator's run | +18 |
| 2.5 | edge | collect the settle flush's error, re-run, rethrow | in 1.1 |
| 2.6 + 2.7 | edge | `_purge` keeps a pending teardown; no shield in an ended tree | +10 |
| 2.8–2.10 | edge | shared equal check for streams; bound RUNNING check | +16 |
| 2.11 | edge | `unguard()` always bumps `TIME` | ~+3 |
| 3.1, 3.2 | unclear | drop again (decided in round 6) | 0 |
| 3.3–3.5 | unclear | docs, rewrite the tests | 0 |
| 3.6, 3.7 | unclear | keep, flip the tests | 0 |
| 3.8–3.11 | unclear | your call; recommendations above | ? |
