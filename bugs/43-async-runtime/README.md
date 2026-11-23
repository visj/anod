# 43: The async runtime review: error walks, leaks, a wrapper per promise, a shared block bit and a stale step

Found on `fix/round5`, 2026-11-22: parts 1–6 by the async runtime review (`docs/async-review.md`), and parts 7–9 while benchmarking it against Solid and reflex (`bench/async`). Tests are in `test/temp8`: `review.test.js` for parts 1–6, and `async.test.js` for parts 7–9.

| Part | What breaks | Status |
|---|---|---|
| 1 | A replay that throws after a handler took the run's error throws a raw `TypeError` | fixed in `2920548` |
| 2 | The owners never see the error a late handler threw in place of a declined creation error | fixed in `2920548` |
| 3 | A handler registered during a walk is asked once, twice or never, depending on the owner's handler count | fixed in `2920548` |
| 4 | An optimistic save at idle calls a function value as an updater | fixed in `2920548` |
| 5 | Each finished await leaves a null slot in the awaiter's responds | fixed in `2920548` |
| 6 | A looping array await of promises gains a dep per member per round | fixed in `2920548` |
| 7 | A callback suspend on a promise makes a resource per step, and gains a dep per step | fixed: a reaction on the promise; arrays without a node use `Promise.all` |
| 8 | Two array awaits in flight share `FLAG_BLOCKED` | fixed: a second suspend in flight throws SUSPEND_TWICE |
| 9 | A step's continuation resumes after its run was replaced | fixed: the hold is a bit on the node, cleared where the step ends |

## 1. A replay that throws after a handler took the error

`endRun` asks the owners about a run's error with `bubble()`, which returns null when a handler takes it. If `replay(owner)` then throws, `addError(list, null)` reads `null.inner`: a raw `TypeError` escapes anod, in place of the replay's own error.

**Fix:** with no error left, the replay's error is the error.

## 2. A late handler's own error skips the owners

A creation error declined by every handler is rethrown to the creator. If the node then registers a handler that throws a new error E2 in its place, `bubble(owner, E2, rethrown)` still passes `rethrown`. The owners skip the handlers that already declined, so they never see E2.

**Fix:** `bubble(node._owner, err, rethrown && err === error)`.

## 3. A handler registered during the walk

`checkRecover` asked a handler registered during the walk, on the owner being walked, only when `_recover` was already a list, not when it was a single fn. In the list case, a creation error's rethrow asked it twice.

**Fix:** the walk reads the handlers once, when it reaches the owner.

## 4. An optimistic save at idle resolves the updater twice

`r.set(() => f, save)` at idle resolved the updater in `set`, then resolved its result again in `asyncAssign`, so a function value `f` was called as an updater. A queued write resolved it once.

**Fix:** `optimistic(node, value, fn)` takes the resolved value.

## 5. Null slots in an awaiter's responds

`clearRespond` nulled the awaiter's entry instead of removing it, and `send` always pushed. A spawn looping `await c.suspend([p1, p2, p3])` ended with 2000 null slots after 1000 rounds, and each `clearRespond` scanned them all.

**Fix:** `unlist()`.

## 6. An array await subscribed to its promises

A promise or plain value in an array became a resource nothing else reached, which never changes once settled. `subscribeArray` still subscribed the awaiter to it: 1999 deps after 1000 rounds, each keeping its resource alive.

**Fix:** `FLAG_ANON` marks them, and `subscribeArray` skips it.

## 7. A callback suspend on a promise makes a resource per step

**What breaks:** `c.suspend(promise, onResolve)` wrapped the promise in an unowned `Resource` (`toSender`, added for bug 41), and so did every promise or plain value in an array await. Each step paid for:
- a node, two channels and a waiters array;
- `resolvePromise`'s closures;
- a full `settleNotify` when the promise settled.

Part 6 kept arrays from subscribing to the wrapper, but the single form still did: `settleNotify` pass 2 subscribes every waiter that tracks. A spawn stepping through 100 promises held 101 deps until it re-ran. A spawn that loops forever, `c.suspend(fetch(...), next)` after `c.suspend(fetch(...), next)`, gained deps without bound.

**Cost:** the callback form lost to `await c.suspend()` in the waterfall and errors rows of `bench/async`, where it should be cheaper.

**Fix:** the promise is waited on through a reaction (`waitPromise`), with no node or member around it.
- **Settling:** the reaction hands the value or the error to the step in a transaction, as a task's waiter gets it.
- **Dropping:** it checks that the run is still live and still waits (`FLAG_SUSPEND`). A re-run or a disposal fails the first check; a fn that throws after `c.suspend(p, cb)` clears the bit (`dropStep`), and fails the second. The test "a fn that throws after it" pins that.
- **Arrays:** one without a node in it waits on `Promise.all`, as there is nothing to subscribe to and nothing that reloads; a rejection still arrives as a `Defect`. Plain values alone are settled already. Only an array that mixes nodes with promises makes a `Member` per promise, which the scan reads like a task.

The first fix (`5f1487b`) made a `Member` for the single promise too, and put it on the awaiter's responds.

**Result:** callback rows of `bench/async` got 24–33% faster, for +117 B gzip.

## 8. Two array awaits in flight share `FLAG_BLOCKED`

```js
c.spawn(async (c) => {
	const p1 = c.suspend([a]);
	const p2 = c.suspend([slow, b]);
	await p1;
	await p2;
});
```

**What breaks:**
1. When `p1` ends, it clears `FLAG_BLOCKED` while `p2` still waits.
2. `b` then settles, and `settleNotify` pass 2 subscribes the spawn to it, which it skips while the node is blocked.
3. When `b` reloads, the spawn re-runs and abandons `p2`.

With `p2` alone, the spawn runs once.

**Fix:** a node waits on one thing at a time. A suspend made before the previous one resumed throws SUSPEND_TWICE, whatever the two are; the guard that lets an await resume clears `FLAG_SUSPEND`. So only one array await is ever in flight, and `FLAG_BLOCKED` is its alone. The first fix (`61a98c0`) counted the array awaits in flight on the channel (`_blocked`), which is gone.

Starting two waits at once, as `Promise.all([c.suspend(a), c.suspend(b)])`, now throws. `c.suspend([a, b])` waits on both. Seven tests that started two waits at once now expect the throw.

## 9. A step's continuation resumes after its run was replaced

```js
c.spawn(async (c) => {
	const run = c.val(s);
	await c.suspend(p1);
	const p = c.suspend(p2);
	if (run === 0) {
		Promise.resolve().then(() => s.set(1));
	}
	await p;
	log(run + " step 2");   // ran for run 0 after run 1 had started
});
```

**What breaks:** `holdStep` holds an effect from the moment a guarded await lets its continuation through, until that continuation's synchronous code has run. Its release lands two ticks after the guard. The sequence:
1. Step 2's guard runs in the tick after step 1's continuation, while step 1's hold is still up. `holdStep` found the node already held and took no hold of its own.
2. The write lands after the guard, so the hold defers the re-run.
3. Step 1's release then lands before step 2's continuation, and replays the deferred re-run.
4. Run 0's step 2 resumed after run 1 had started.

The README's promise, "if the node is disposed or re-run before it resolves, the continuation is silently dropped", didn't hold. Any job queued in that window could cause it, not only a write from the continuation itself. The bug predates this round: it reproduces on `106733b`.

**The intended behaviour:** a step the guard let through runs as current, and a change that arrives meanwhile waits for it. So run 0's step 2 runs before run 1, or not at all.

**Why a hold at all:** native `await` resumes in a microtask of its own, after the guard's reaction. Jobs already queued run in between, and one of them can re-run or dispose the node after the guard approved. The continuation then resumes stale, and no extra tick closes that window: `c` is the node, shared by every run.

**Fix:** the hold is `FLAG_HOLD` on the node, and nothing else. The first try (`_step`, `armRelease`) kept the old hold, built on the shield machinery: it pushed the node on `SHIELDS`, locked its owners up to the root and released it two ticks later through a promise per step. That cost more than any other part of the async runtime, and locked owners anod must never lock on its own.
- **Set:** by the guard, when it lets a continuation through, on a spawn's run still loading. A task isn't held, and neither is a node with a shield of its own.
- **Effect:** `_update`, `_receive` and `_dispose` treat it as a shield on that node alone: a re-run or a disposal marks the node and waits. Owners re-run and tear down at once.
- **Cleared where the step ends:**
  - **The continuation's next `c.suspend()`:** if a re-run or disposal waited, it gives REGRET and schedules what waited after the current job, so the old run's code before its `await` finishes first.
  - **The run's settle,** returned or thrown: what waited runs now.
  - **`dispose(true)`, or a `c.fatal()` that ends the tree:** waits for nothing.
- **Not covered:** a raw `await` after a guarded one isn't a step end. A disposal of the node waits for it, for good if it never settles. Code between `c.suspend()` and its `await` belongs to a run that may already be stale.

**Changed tests:**
- Two reactions chained after the guard now run inside the step.
- An owner disposed from a held step tears down at once, inside `dispose()`. The held spawn's own teardown follows its step.
- A held disposal whose run never awaits again waits, and `dispose(true)` ends it.

## Tests

`test/temp8`:
- **`review.test.js`:** parts 1–6, 7 tests.
- **`async.test.js`:** parts 7–9, 10 tests.
  - Each fix's tests fail on the commit before it, except two locks: the drop tests for part 7 (which also fail on the time-check-only variant) and the loop test for part 9.
