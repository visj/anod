# The 21 failing tests: review

Status on `fix/round5`, 2026-11-21. All four runs (Bun/Node × src/dist) fail the same 21 tests.

**Update 2026-11-22:** tiers 1 and 2 are done, as recommended:
- 2.3's test was dropped.
- 2.7 was settled in the README; its test now pins that `dispose()` throws.

Size is 13213 B (+109). All four runs now fail only the 9 tier-3 tests.

**Update 2026-11-22, tier 3:**
- 3.1/3.2, 3.5 and 3.9: decided as recommended, and their tests were dropped.
- 3.3, 3.4, 3.6 and 3.7: fixed.
- 3.6 means `c.suspend(x)` without callbacks always returns a guarded promise. Misuse (a disposed member, the node itself, a cycle) still throws at once.

Size is 13313 B (+100). Only 3.8 still fails; it waits for the save-failure discussion.

Nothing in the repo was changed. To check a fix idea, I applied it to a scratch copy of the repo and ran the full suite there. The **Tried** line in each entry says what happened. Sizes are gzip deltas of `dist/internal.js` from a fresh `mangle.json` (base 13104 B).

Line numbers refer to `src/internal.js` as it stands now.

| Tier | Tests | What it means |
|---|---|---|
| 1. Core | 5 | Normal code gives a wrong value, or a correct program throws |
| 2. Edge cases | 7 | Real bugs, but only in unusual code, misuse guards or error ordering |
| 3. Unclear | 9 | Not sure it is a bug: the docs disagree, or it needs a decision |

Applied together, the recommended fixes from tiers 1–2 plus the cheap tier-3 ones (dedupe, REFUSE) make **12 of the 21 pass, with no regressions, for +131 B gzip**. The other 9 need a decision from you, a doc change, or dropping the test.

---

## Tier 1: core (done 2026-11-22)

### 1.1 A cycle reached through a pending compute is not detected; the reader gets a stale value
`temp6/core` › *cycles › a cycle closed while the running compute is pending is reported, not read stale*

**What happens.** In `X = F ? Y + 1 : 0` and `Y = X + 1`, flipping F closes the cycle. Nothing reports it. X and Y end up inconsistent (Y reads 1 while X is 2), and there is no error.

**Why.** `ComputeProto._update` (3143) clears `FLAG_STALE` when a run starts, but it leaves `FLAG_PENDING` set until the run ends. X was reached through a compute (F), not a signal, so it is still PENDING while it runs. When X reads Y, the walk (`checkRun` 5113, `checkSingle` 5084, `needsUpdate` 5025) tests `FLAG_PENDING` before `FLAG_RUNNING`. So it treats the running X as an ordinary pending dep and clears X's flags mid-run. The `throw new Error(CYCLE)` branch is never reached.

**Fix.** Add `FLAG_PENDING` to the start mask in `ComputeProto._update`, so a running compute is never PENDING and the walk reaches its RUNNING branch. The mask is a constant, so this adds no instructions. PENDING is cleared again at the end of the run anyway, so nothing that relied on it during the run is lost. Moving the RUNNING test ahead of PENDING in every walk branch would also work, but it adds a test per dep on the pull path.
- **Hot path:** yes, `ComputeProto._update`, but only a constant changes. It needs your OK.
- **Tried:** passes; full suite has no regressions. +23 B together with 1.2 and 2.1.

### 1.2 After a cycle is found deep in a nested walk, a compute over the failed node is left stale
`temp6/core` › *cycles › after a cycle is detected in a nested walk, a compute over the failed node is not left stale*

**What happens.** P holds the cycle's error, but Y = P + s2 keeps its old value 1 and never re-runs.

**Why.** `checkRun`'s two `throw new Error(CYCLE)` sites throw with `CTOP` still above the walk's `base`; only `checkCycle` cleans up before it throws. A nested walk runs inside a compute's fn, and that compute's `try/catch` turns the error into its value. The outer walk then carries on, and its ascend loop pops the nested walk's leftover frames as if they were its own parents. It clears their flags, so a node whose dep changed is marked clean.

**Fix.** Replace the two throw sites in `checkRun` with a cold helper:
```js
function cycleAt(base) {
	for (let j = base; j < CTOP; j++) {
		CSTACK[j] = null;
	}
	CTOP = base;
	throw new Error(CYCLE);
}
```
- **Hot path:** no; only the throw sites change.
- **Tried:** passes; no regressions.

### 1.3 Random graphs with back edges hold values their deps no longer give
`temp6/core` › *fuzz: gated cycles › 300 graphs with back edges*

**What happens.** In six of the 300 seeds, a compute ends up holding a value its fn would not give, with no Defect.

**Why.** It has no cause of its own: it is 1.1 and 1.2 together.

**Fix.** 1.1 + 1.2.
- **Tried:** passes; I also ran it with 5000 seeds and all passed.

### 1.4 Creating a resource inside `batch()` flushes the batch's writes early
`temp6/resource` › *creation and options › creating a resource inside a batch doesn't flush the batch's queued writes early*

**What happens.** Inside `batch(() => { s.set(1); resource(0, () => 5); … })`, effects run mid-batch and see 1 and 2. They should see only the final 3. This breaks batch's guarantee that effects only see the end state.

**Why.** `resource()` (1614) runs the loader at once when not idle. The loader's sync result goes through `ResourceProto._settle` (2680), and a promise goes through `startLoading` (1378). Both call `flush()` unconditionally. `flush()` only bails when `FLUSHING`, and a batch's `transact()` doesn't set that, so the batch's whole queue drains in the middle of its fn. Tasks don't have the problem; I checked that a task created in a batch doesn't flush early.

**Fix.** In those two places, write `if (IDLE) flush();`. When not idle we are inside a flush, a `transact()` or a `get()`, and each of those flushes when it ends. Doing this for every flush site, for example by making `flush()` itself return when `!IDLE`, would be cleaner, but there are 22 call sites to check, so I'd keep this narrow for now.
- **Hot path:** no.
- **Tried:** passes; no regressions. +13 B together with 2.4.

### 1.5 A spawn that read a settled task with `c.suspend(task)` can't use a callback suspend in its next run
`temp6/async` › *flags across runs and arrays that fail › a spawn that read a settled task through c.suspend() can suspend with callbacks in its next run*

**What happens.** In run 1 the spawn reads `c.suspend(t)` synchronously; t is settled, so the value comes back at once. In run 2 it calls `c.suspend(t, cb)`, which throws "Cannot call suspend() with callbacks after a previous suspend()". The earlier suspend belonged to the finished run. This is normal, correct code, and it throws.

**Why.** A sync spawn run leaves `FLAG_SUSPEND` set. `EffectProto._update` (3391) clears it only when the previous run was still loading. The sync-result tail of an async run (3498) clears only `FLAG_SETUP`. Computes don't have the bug, because their start mask clears `FLAG_SUSPEND`.

**Fix.** In the async branch of `EffectProto._update`'s tail, write `this._flag &= ~(FLAG_SETUP | FLAG_SUSPEND);`. That branch is only entered by async, callback, shielded or swept effects. A run that throws may leave the bit set the same way; `abortRun` is the place to check for that.
- **Hot path:** no; a sync effect never enters that branch.
- **Tried:** passes; no regressions. +8 B together with 2.2.

---

## Tier 2: edge cases (done 2026-11-22)

### 2.1 `c.rejected()` / `c.pending()` of a running compute neither throws nor sees its result
`temp6/core` › *cycles › c.rejected() of a compute that is running throws like c.val(), or sees its result*

**What happens.** An effect created during X's run calls `rejected(X)`. It subscribes and gets X's old state. It is never told when X then gets its value, so the effect keeps a stale observation.

**Why.** `rejected()` (2606) checks DISPOSED and self, but not `FLAG_RUNNING`. `val()` checks RUNNING and throws "Cycle detected".

**Fix.** Make `rejected()` throw on a running sender the way `val()` does: `if (sender._flag & FLAG_RUNNING) throw new Error(CYCLE);`.
- **Tried:** passes; no regressions. Included in the +23 B of 1.1.

### 2.2 A callback suspend followed by a task await in the same sync fn doesn't throw
`temp6/async` › *one suspend per step › a callback suspend followed by a task await in the same sync task fn fails the run*

**What happens.** `cx.suspend(a, cb); cx.suspend(b)` goes on, and the run settles with the callback. The README says a second suspend in the same fn throws.

**Why.** `suspend()` (1981) checks for an earlier suspend only on the callback paths (`suspendTo` and `suspendWith`). The task and array paths just set `FLAG_SUSPEND`.

**Fix.** Before the array and task branches in `suspend()`, add `if (isHolding(this)) throw new Error(SUSPEND_TWICE);`. `isHolding` means a callback suspend has been made in this fn or step. It must not go before the promise branch: temp4 pins that `await c.suspend(p)` after a callback suspend still resumes, and the run fails when the fn ends. I tried it there first and it broke that test. As a result, a sync fn that makes a promise suspend after a callback suspend and never awaits it still isn't caught.
- **Tried:** passes; no regressions.

### 2.3 A promise suspend followed by a callback suspend in a sync step callback doesn't throw
`temp6/async` › *one suspend per step › a promise suspend followed by a callback suspend in a sync step callback fails the run, as in the fn*

**What happens.** Inside a step callback, `cx.suspend(Promise.resolve(5)); return cx.suspend(a, cb)` goes on with the callback and leaves the promise dangling. The same pair in the fn throws.

**Why.** Inside a step, a promise suspend deliberately doesn't set `FLAG_SUSPEND`. An async callback's `await` is the callback's own, and `runStep` would otherwise take the promise it returns as a second suspend. So the callback suspend that follows sees nothing before it.

**Fix.** To tell "this step already made a promise suspend" apart from an async callback's own await, the engine has to remember the promise suspend somewhere. That means one flag bit, or a check against the step's node, so it's a new flag to discuss.
- **Recommendation:** drop this test. It only catches misuse (two suspends in one sync callback), and the cost is a new bit.
- **Tried:** not tried.

### 2.4 `r.set(updater, fn)` at idle: a throwing updater reaches the caller as a PANIC, not its own value
`temp6/resource` › *errors leaving anod › r.set(updater, fn) at idle whose updater throws*

**What happens.** The caller gets `Defect{ "upd", PANIC }`. The README says an updater that throws at idle, before anything is written, throws its own value. `signal.set` does that.

**Why.** `ResourceProto.set` (2817) runs `saveNow` inside `transact()`, and the updater runs inside it. `commitThrow` then wraps the throw as the flush's Defect.

**Fix.** Resolve the updater before the transaction:
```js
if (typeof value === "function") {
	value = value(startValue(this));
}
```
It has to be `startValue`, not `_value`: two temp5 tests pin that after a failed load the updater gets the server's value. My first try used `_value` and broke them.
- **Tried:** passes; no regressions. Included in the +13 B of 1.4.

### 2.5 A root fn that catches its own `c.fatal()` at idle: the teardown happens inside the fn
`temp6/errors` › *c.fatal() inside a root fn at idle › … the cleanup runs after the fn, root() throws the FATAL*

**What happens.** In `root(r => { try { r.fatal("F") } catch {} … })` at idle, the root's cleanups run before the catch. The catch swallows the FATAL, and `root()` returns normally. The README says the tree is torn down once the code running in it has unwound, and that catching changes nothing. If nothing catches it, the behaviour is already correct.

**Why.** `RootProto.fatal` (1929) flushes whenever `IDLE`. A root fn runs at idle, so the flush runs inside the fn.

**Fix.** Make `killTree` return the top of the tree. `startRoot` sets `FLAG_RUNNING` on the root while its fn runs (roots don't otherwise use that bit, so this isn't a new flag). `fatal` then flushes only when `IDLE && !(top._flag & FLAG_RUNNING)`; otherwise `startRoot`'s existing "a c.fatal() waited for the fn" flush takes over. This replaces my earlier attempt with `waits()`, which also held back the fatal of *another* root and broke a test. With the bit on the root, only the root's own tree waits.
- **Hot path:** `startRoot` does two bit operations per root creation, which is negligible.
- **Tried:** passes; no regressions. +20 B.

### 2.6 Teardown errors come out in the wrong order when an earlier stage also failed
`temp6/errors` › *teardown errors, in order › dispose() of a root whose child's cleanup and two own cleanups throw*

**What happens.** The errors happen in the order child, rc2, rc1, but the caller gets child, rc1, rc2.

**Why.** Inside a stage, `callAll` keeps the first error (rc2) and suppresses the later ones (rc1) right away. `clearRun` (4431) then calls `first(owned, cleaned)`, which suppresses rc2 *after* them. `clearOwned` (4405) does the same for each child whose own teardown suppressed errors.

**Fix.** When a later stage's first error is suppressed, insert it at the point where that stage started, not at the end:
```js
function firstAt(error, err, mark) {
	if (error === null) {
		return err;
	}
	if (err !== null && err !== UNWIND) {
		let tail = SUPPRESSED.splice(mark, SUPPRESSED.length - mark);
		addError(SUPPRESSED, err);
		SUPPRESSED = SUPPRESSED.concat(tail);
	}
	return error;
}
```
`clearRun` takes `mark = SUPPRESSED.length` before each stage, and `clearOwned` takes one before each child.
- **Cost:** +51 B. The loop in `clearOwned` also reads `SUPPRESSED.length` once per child, on every owner re-run with children.
- **Recommendation:** this only fixes the order of `inner`, so it's low value for the bytes. Fix it, or relax the docs to say errors are in order within a stage.
- **Tried:** passes; no regressions.

### 2.7 A compute disposed directly sends its cleanup's error to the caller, not to its owner's handlers
`temp6/ownership` › *teardown errors leave anod as one Defect › a compute disposed directly whose cleanup throws*

**What happens.** `k.dispose()` throws "kc". The root's `recover` handler is never asked. If the root itself is disposed, the same error does reach the root's handler.

**Why.** Computes have no `_owner` (`ComputeProto._owner = null`, 1676), so the dispose drain calls `raise(null, err)`. That is by design: it keeps a field off every compute.

**Fix:** pick one of two.
- **(a) Change the docs (my recommendation).** "A compute has no handlers of its own; disposed directly, its cleanup's error goes to the caller of `dispose()`." No code change.
- **(b) Give computes an `_owner`.** This costs one field per compute and a write in the constructor.
- **Tried:** not tried.

---

## Tier 3: unclear (decided 2026-11-22, except 3.8)

### 3.1 + 3.2 A joined Defect thrown back into anod keeps its `inner`: two tests, one decision
- `temp6/errors` › *joined Defects that come back into nodes › a handler that rethrows a joined Defect: the next handler sees a single Defect*
- `temp6/resource` › *errors leaving anod › a loader or save that rethrows a joined Defect: c.rejected() gets a Defect with inner null* (labelled BUG, but it is the same question)

**What happens.** A Defect with `inner`, caught from an earlier write and thrown back in, keeps `inner` in the node, the handler or `c.rejected()`.

**Why.** `defect()` (4481) and `failure()` (4501) pass a PANIC Defect through unchanged.

**The conflict.** The two docs disagree:
- README: "A Defect a node or a handler sees always has inner set to null".
- docs/1.0-api.md §4: "becomes a PANIC with the same error and inner".

There is also a *passing* temp6 test, "an effect that throws a joined Defect, unhandled, with another failure: the writer gets one flat Defect", which pins the 1.0-api reading. I tried stripping `inner` in `defect()` and `failure()`: the two tests above pass, and that one fails.

**Recommendation:** keep `inner`, as 1.0-api says, change the README, and delete these two tests. The inner errors are real errors; dropping them silently loses information. They come out flat at the exit anyway.

### 3.3 Two effects fail on the same compute's Defect, and the writer gets it twice
`temp6/errors` › *joined Defects that come back into nodes › two effects failing on the same compute's Defect*

**What happens.** The writer gets `Defect{p, inner: [p]}`: the same object as the main error and again in `inner`.

**Why.** Each failing effect collects the same Defect object, because `failure()` returns a PANIC as it is.

**Fix.** In `addError` (4536), skip a single Defect that is already in the list (`list.indexOf(error) === -1`). It's on the error path only. docs/1.0-api.md §4 says "No error appears twice"; I read one object as one error.
- **Recommendation:** fix it.
- **Tried:** passes; no regressions. +9 B.

### 3.4 A root fn that throws a REFUSE it read: `root()` throws a REFUSE, not a PANIC
`temp6/errors` › *joined Defects that come back into nodes › a root fn that throws a REFUSE it read*

**What happens.** `root(() => { throw comp.get() })` with a refusing compute throws a REFUSE. An effect's run turns the same throw into a PANIC (`failure()`), and the README says a root or batch fn's throw is "a PANIC holding the value thrown".

**Fix.** In `startRoot`'s idle catch, convert only a REFUSE:
```js
collect(error instanceof Defect && error.type === REFUSE ? panicOf(error) : toDefect(error));
```
Not `failure()`: that also turns a FATAL thrown into the root fn (one from another tree's flush) into a PANIC, which broke a test when I tried it. `commitThrow` for a batch fn could do the same; I haven't checked that.
- **Recommendation:** fix it, for consistency with effects.
- **Tried:** passes; no regressions. +15 B.

### 3.5 A nested `batch()` whose fn throws passes the raw value to the outer batch fn
`temp6/errors` › *nested transactions › a nested batch whose fn throws: its caller gets a PANIC holding the value*

**Why.** Inside a transaction, `batch()` (7436) just calls `fn()`. Its caller is still inside anod, so this is not a place where errors leave anod; the outer `batch()` throws the PANIC to *its* caller. `root()` nested in a run behaves the same way.

**Recommendation:** not a bug. Delete the test, and make the README say "the outermost `batch()`".

### 3.6 `await c.suspend(settledResource)` isn't guarded: a stale run still resumes
`temp6/resource` › *readers that await a settled resource › a spawn re-run or disposed before … never resumes the old run*

**What happens.** Two synchronous writes re-run the spawn twice, and all three runs resume and log (`1:0`, `2:1`, `3:2`). The README promises that a re-run or disposed node never resumes.

**Why.** For a settled task or resource, `_suspendTask` (2078) returns the value itself, which is the documented fast path. `await value` then resumes a microtask later, and nothing in anod can stop it. The run's next anod call is guarded, but the user's own code between the await and that call still runs.

**The decision.** Two options:
- **(a) Document it.** "A settled task's value comes back synchronously, so the guard only covers a loading await." Free.
- **(b) Return a guarded promise for a settled value as well.** Correct, but it costs a promise and a microtask or two per settled await. It also changes `cx.suspend(t)` used as a sync read; temp6 has such a test, and `c.val(t)` covers that case.

**Recommendation:** (b). Stale continuations running user code is exactly what the guard exists to prevent, and two synchronous writes are normal. It is your call, though.

### 3.7 A stream yielding a value equal to its current one re-runs the readers
`temp5/resource` › *more orderings › a stream yielding an equal value after its first yield runs no readers*

**What happens.** A resource stream past its first yield (no longer loading) yields `===` the current value, and its readers run anyway.

**Why.** `ResourceProto._settle` (2680) always notifies. `ComputeProto._settle` doesn't when the task isn't loading and the value is equal, so a *task* stream already follows the signal rule.

**Fix.** Skip the notify for an equal yield on the stream's yield path only. I tried the check in `_settle` itself: it also caught equal sync saves, refreshes and waiters, and broke six tests. So it has to go where a yield arrives, not in the shared settle.

**Recommendation:** follow the task rule, which settles the question the test raises. Not yet tried in the right place.

### 3.8 First save succeeds, second fails: whether `is(ERROR)` stays depends on which answers first
`temp5/resource` › *more orderings › first save succeeds, second fails: is(ERROR) is the same whichever answers first*

**What happens.**
- Older first, then newer fails: the error stays.
- Newer fails first, then older succeeds: `adopt()` (1360) clears the error.

**The decision.** Save-failure semantics are still on hold. `adopt()` clears the error deliberately, and about six tests pin that ("documents current behavior: failed saves …", "an older save adopted after a newer failure tells waiters and c.rejected readers", among others). I tried making `adopt()` keep the error, and all of those failed.

**Recommendation:** keep the error. The newest write failed, and an older write succeeding doesn't change that; the README says the next write or refresh clears it. That means rewriting those six tests, so it belongs with the save-semantics discussion, not this round.

### 3.9 Zero-arg `c.pending()` in a STABLE node counts a dep this run didn't read
`temp6/async` › *staleness across catch blocks … › zero-arg c.pending() in a STABLE effect after setup ignores a loading dep this run did not read*

**Why.** STABLE promises that the node reads the same deps every run, so it doesn't stamp its reads, and `depsLoading` (4005) counts every frozen dep. Its doc says so: "A stable node reads the same deps every run … so then every dep counts". The test reads `b` only in some runs, which breaks the STABLE contract.

**Recommendation:** not a bug. Delete the test.

---

## Summary of recommendations

| # | Test | Tier | Recommendation | Size | Tried |
|---|---|---|---|---|---|
| 1.1 | cycle through a pending compute | core | `FLAG_PENDING` in the start mask (hot-path constant: needs your OK) | +23 (with 1.2, 2.1) | ✅ |
| 1.2 | CSTACK leak after a nested cycle | core | `cycleAt(base)` at the throw sites | ″ | ✅ |
| 1.3 | cycle fuzz | core | 1.1 + 1.2 | – | ✅ 5000 seeds |
| 1.4 | resource created in a batch flushes | core | `if (IDLE) flush()` in two resource paths | +13 (with 2.4) | ✅ |
| 1.5 | spawn can't callback-suspend after a sync read | core | clear `FLAG_SUSPEND` in the async tail | +8 (with 2.2) | ✅ |
| 2.1 | `rejected()` of a running compute | edge | throw CYCLE like `val()` | with 1.1 | ✅ |
| 2.2 | callback suspend then task await | edge | `isHolding` check before the task/array paths | with 1.5 | ✅ |
| 2.3 | promise then callback suspend in a step | edge | needs a bit: **drop the test** | – | – |
| 2.4 | `r.set(updater, fn)` at idle | edge | resolve the updater before `transact` | with 1.4 | ✅ |
| 2.5 | root fn catches its own `c.fatal()` | edge | `FLAG_RUNNING` on the root during its fn | +20 | ✅ |
| 2.6 | teardown error order | edge | `firstAt` with marks, or relax the docs | +51 | ✅ |
| 2.7 | compute disposed directly | edge | **change the docs** (computes have no owner) | 0 | – |
| 3.1–3.2 | joined Defect thrown back in | unclear | keep `inner` (1.0-api), fix the README, **drop both tests** | 0 | tried the other way |
| 3.3 | same Defect twice | unclear | dedupe in `addError` | +9 | ✅ |
| 3.4 | REFUSE from a root fn | unclear | REFUSE → PANIC in `startRoot` | +15 | ✅ |
| 3.5 | nested batch | unclear | not a bug: **drop the test**, README "outermost" | 0 | – |
| 3.6 | settled await not guarded | unclear | **your call**: guard it (my pick) or document it | ? | – |
| 3.7 | equal stream yield | unclear | follow the task rule, on the yield path only | ? | wrong place tried |
| 3.8 | save order and `is(ERROR)` | unclear | keep the error, but in the save-semantics round | ? | conflicts with 6 tests |
| 3.9 | STABLE zero-arg `pending()` | unclear | not a bug: **drop the test** | 0 | – |
