# Runtime Performance & Correctness Design (`internal.js` — Sync & Async)

## 1. Purpose & Constraints

This document combines the correctness bugs and inefficiencies found in the **sync propagation/flush core** with the remaining **V8 IC and allocation optimizations** in the **async runtime** (evaluated against the updated `internal.js` after the first optimization pass).

### Hard Constraints (Must Preserve)

1. **Sync Benchmark Neutrality:** Do not add instance fields to `Signal`, `Compute`, `Effect`, or `Subscribe`, and do not regress Kairo diamond/triangle benchmarks.
2. **V8 Smi-Safe Flags:** Keep all bitmasks within bits `0..29` (`FLAG_VISIT = 1 << 29`).
3. **Closure Compiler Compatibility:** Keep JSDoc annotations accurate and avoid dynamic property copying or polymorphic object shapes.
4. **Exact Semantics:** Preserve all transaction, disposal, `c.fatal()` (`KILLED`/`UNWIND`), `c.guard()`, and `c.shield()` invariants.

---

## 2. Executive Summary

| Priority | Category | Issue | Impact | Target Functions |
| :--- | :--- | :--- | :--- | :--- |
| **P0 (Bug)** | Sync Flush | Missing `FENCE = SEED` in `COMPUTES` drain | Spurious `VSTACK` spilling on every eager compute / awaited task | `flush` |
| **P0 (Bug)** | Sync Flush | Swept computes (`FLAG_DISPOSING`) not skipped in `COMPUTES` drain | Swept eager computes still execute during flush | `flush` |
| **P0 (Bug)** | Sync Flush | `DISPOSER_COUNT` can invoke `_dispose()` twice on the same node | Duplicate teardown when a node is disposed twice or with its parent in one batch | `flush` |
| **P1** | Sync Flush | `SCOPE_COUNT` scans empty levels and triggers a phantom extra flush pass | Redundant $O(D)$ level scans + wasted `TIME++` flush cycle | `flush` |
| **P1** | Sync Tracking | `DSTACK` cleanup clears odd Smi `0` slots; redundant `sender._flag` load in `val()` | Extra loop iterations and memory load on the hottest read path | `ComputeProto._update`, `EffectProto._update`, `val` |
| **P1** | Async V8 IC | `nodeOf()` / `liveOf()` is megamorphic across 6 hidden classes | Deopted `c.get()` / `c.set()` dispatch inside every task and spawn | `TaskContextProto`, `SpawnContextProto` |
| **P1** | Async Alloc | `runPost()` unconditionally allocates `[]` and queues `landPost` | Avoidable array + `LATERS` entry on write-free posts | `runPost`, `PostProto.set`, `landPost` |
| **P1** | Async Alloc | `settleNotify()` pushes/pops `WSEQS` even for the common 1-waiter case | Unnecessary stack writes on single-waiter settles | `settleNotify` |
| **P2** | Async Alloc | `ArrayWait` reallocates `_tasks` and `_bound` whenever `input.length` changes | Repeated array allocations for dynamic-length `c.suspend(list)` | `ArrayWait`, `suspendArray`, `scanArray`, `bindWait`, `settleSlot`, `endWait`, `linkArray`, `clearTasks` |
| **P2** | Async Alloc | `aborted()` allocates a fresh `AbortController` on every call (optional) | Repeated allocations if stale listeners poll `c.controller()` | `aborted` |

---

## 3. P0: Correctness & Flush Bug Fixes

### 3.1 Missing `FENCE = SEED` in `flush()`'s `COMPUTES` Loop

#### Root Cause
`flushEffects()`, `flushSubscribes()`, `readCompute()`, and `needsUpdate()` all reset `FENCE = SEED` before running a top-level `_update()` or `_refresh()`. However, `flush()`'s `COMPUTE_COUNT` loop calls `node._update()` directly when `node._flag & FLAG_STALE` is set without resetting `FENCE = SEED`.

When `write()` at `IDLE` calls `flush()` directly, `FENCE` remains at an old value from a prior transaction (or from an earlier compute in the same `COMPUTES` pass). Every dynamic eager compute (or task with waiters) then sees `dep._stamp > FENCE` inside `sweepDeps()` and `_read()`, needlessly saving and restoring all of its dependencies onto `VSTACK`.

#### Fix
Set `FENCE = SEED;` immediately before `node._update();` in the `COMPUTE_COUNT` loop in `flush()`.

---

### 3.2 Swept Computes (`FLAG_DISPOSING`) Still Run in `flush()`

#### Root Cause
`sweep()` intentionally leaves `FLAG_STALE` set on computes so a manual read can evaluate them once. `flushEffects()` and `flushSubscribes()` check `(node._flag & (FLAG_STALE | FLAG_DISPOSING)) === FLAG_STALE` to skip swept nodes, but the `COMPUTE_COUNT` loop in `flush()` only checks `node._flag & FLAG_STALE`. A swept eager compute (or task with waiters) already queued in `COMPUTES` will therefore still execute during flush.

#### Fix
Guard the top of the `COMPUTE_COUNT` loop in `flush()` (right after `COMPUTES[i] = null;`):

```js
if (COMPUTE_COUNT > 0) {
	let count = COMPUTE_COUNT;
	for (let i = 0; i < count; i++) {
		let node = COMPUTES[i];
		COMPUTES[i] = null;
		let flag = node._flag;
		if (flag & (FLAG_DISPOSING | FLAG_DISPOSED)) {
			continue;
		}
		/** A lazy task whose run went stale while loading: only
		 *  its request is aborted, and it waits for a read. A
		 *  soft shield's run goes on. */
		if ((flag & (FLAG_EAGER | FLAG_LOADING | FLAG_STALE | FLAG_SOFT)) === (FLAG_LOADING | FLAG_STALE) && !hasWaiters(node)) {
			abortCtrl(node);
			continue;
		}
		try {
			if (
				flag & FLAG_STALE ||
				(flag & FLAG_PENDING && needsUpdate(node))
			) {
				FENCE = SEED;
				node._update();
			} else {
				node._flag &= ~(FLAG_STALE | FLAG_PENDING);
			}
		} catch (err) {
			node._flag &= ~(FLAG_STALE | FLAG_PENDING);
			collect(err);
		}
	}
	COMPUTE_COUNT = COMPUTE_COUNT > count ? requeue(COMPUTES, count, COMPUTE_COUNT) : 0;
}
```

---

### 3.3 Double-Disposal in `DISPOSER_COUNT`

#### Root Cause
`disposeNode()` checks `!(node._flag & FLAG_DISPOSED)`, which is only set when `flush()` drains `DISPOSES`. If `c.dispose(node)` is called twice in the same batch, or both an owner and its child are queued in `DISPOSES` (so disposing the owner disposes the child first), `node._dispose()` is invoked a second time on an already-disposed node.

#### Invariant Check (`killTree`)
`killTree()` queues `top` onto `DISPOSES` even when already disposed solely so `queued()` returns `true` and `flush()` runs to throw the collected `FATAL`. Skipping `node._dispose()` for an already-disposed node in `DISPOSER_COUNT` preserves this behavior completely because `ERRORS` already holds the `FATAL` and `flush()`'s `finally` block throws it.

#### Fix
In `flush()`'s `DISPOSER_COUNT` loop:

```js
for (; i < count; i++) {
	let node = DISPOSES[i];
	if (node._flag & FLAG_DISPOSED) {
		DISPOSES[i] = null;
		continue;
	}
	let owner = node._owner;
	let err = node._dispose();
	DISPOSES[i] = owner;
	if (owner !== null && owner._type & TYPE_OWNER) {
		owner._flag |= FLAG_PURGE;
	}
	if (err !== null) {
		raise(owner, err);
	}
}
```

---

## 4. P1: Sync Propagation & Flush Optimizations

### 4.1 `SCOPE_COUNT` Empty-Level Scanning & Phantom Extra Pass

#### Root Cause
1. In `flush()`, the `SCOPE_COUNT` block loops `for (let i = 0; i < levels; i++)` and unconditionally calls `flushEffects(SCOPES[i], count)` even when `count === 0`. Once any tree reaches depth $D$, every scoped flush pays $D$ iterations and empty calls.
2. `SCOPE_COUNT` is reset to `0` *before* the loop. If an effect at level `i` synchronously enqueues a scoped effect at a deeper level `j > i` (e.g., via `unshield()` $\to$ `replay()`), `SCOPE_COUNT` is incremented, and `SCOPES[j]` is drained in the **same** loop—leaving `SCOPE_COUNT > 0` even though every level is now empty. This triggers a phantom extra pass of the outer `do-while` loop (incrementing `TIME` and re-scanning all levels).

#### Fix
Skip empty levels and decrement `SCOPE_COUNT` by each drained level's `count`:

```js
if (SCOPE_COUNT > 0) {
	let levels = LEVELS.length;
	for (let i = 0; i < levels; i++) {
		let count = LEVELS[i];
		if (count === 0) {
			continue;
		}
		SCOPE_COUNT -= count;
		flushEffects(SCOPES[i], count);
		LEVELS[i] = LEVELS[i] > count ? requeue(SCOPES[i], count, LEVELS[i]) : 0;
	}
}
```

*Invariant:* `flushEffects()` catches all errors internally, so `SCOPE_COUNT -= count` always matches the exact number of drained nodes. Any node enqueued during `flushEffects()` at level $\le i$ stays counted in `SCOPE_COUNT` (triggering the next pass), while any node enqueued at level $j > i$ is drained when the loop reaches `j` and subtracted there.

---

### 4.2 Halve `DSTACK` Cleanup Loop Iterations

#### Root Cause
In `ComputeProto._update` and `EffectProto._update` (inside `if (flag & FLAG_SETUP)`):

```js
for (let i = DBASE; i < DCOUNT; i++) {
	stack[i] = null;
}
```

Odd indices in `DSTACK` only ever store the Smi `0` (pushed by `_read`). Clearing them to `null` doubles the loop iterations and writes `null` over Smi slots.

#### Fix
Step by `i += 2` in both `ComputeProto._update` and `EffectProto._update`, matching the `VSTACK` cleanup loop right below it:

```js
for (let i = DBASE; i < DCOUNT; i += 2) {
	stack[i] = null;
}
```

---

### 4.3 Eliminate Redundant `sender._flag` Memory Load in `val()`

#### Root Cause
On the dynamic tracking hot path of `val(sender)`, `state` already caches `sender._flag`. When `state & (FLAG_STALE | FLAG_PENDING)` is false (every signal read and every clean compute read), `val()` still reloads `sender._flag` from memory at the `FLAG_ERROR` check.

#### Fix
Refresh `state` only when `sender._refresh()` runs (matching the stable path just above it):

```js
if (state & (FLAG_STALE | FLAG_PENDING)) {
	sender._refresh();
	state = sender._flag;
}
let stamp = sender._stamp;
sender._stamp = version;
if (stamp === version - 1) {
	REUSED++;
} else {
	this._read(sender, stamp);
}
if (state & FLAG_ERROR) {
	return failed(sender);
}
return sender._value;
```

---

## 5. P1/P2: Async Runtime V8 IC & Allocation Optimizations

### 5.1 De-Megamorphize `nodeOf()` on `TaskContext` and `SpawnContext`

#### Root Cause
Every method on `TaskContextProto` and `SpawnContextProto` (`get`, `set`, `is`, `loading`, `refresh`, `dispose`, `equal`, `refuse`, `recover`, etc.) calls `nodeOf(this)` $\to$ `liveOf(this)`:

```js
function liveOf(ctx) {
	let node = ctx._node;
	return node === void 0 ? ctx : node;
}
```

Because `liveOf()` is also called from `Clock`, `Root`, `Compute`, and `Effect` (via shared methods like `shield`, `controller`, `suspend`, `batch`, `guard`, `post`), the `ctx._node` load becomes **megamorphic** across 6 hidden classes.

#### Fix
Add a dedicated bimorphic helper for `TaskContext` and `SpawnContext`, where `_node` is always an own property (`Compute | Effect | null`):

```js
/**
 * The node of a TaskContext or SpawnContext whose activation lasts.
 * Throws ENDED once the activation has ended (_node === null).
 * @param {Context} ctx
 * @returns {?}
 */
function unwrapCtx(ctx) {
	let node = ctx._node;
	if (node === null) {
		throw new Error(ENDED);
	}
	return node;
}
```

Replace `nodeOf(this)` with `unwrapCtx(this)` in all methods defined exclusively on `TaskContextProto` and `SpawnContextProto` (`get`, `is`, `refresh`, `loading`, `equal`, `refuse`, `recover`, `set`, `touch`, `compute`, `task`, `effect`, `spawn`, `subscribe`, `dispose`). Keep `nodeOf()`/`liveOf()` for the shared methods installed on both node prototypes and context prototypes (`batch`, `guard`, `post`, `shield`, `controller`, `suspend`, `fatal`).

---

### 5.2 Eliminate Unconditional `[]` Allocation in `runPost()`

#### Root Cause
In `runPost()`:

```js
if (target !== null) {
	enterPost(node, target);
	node._pending = [];
	later(landPost, node, null);
}
```

Every `c.post()` allocates a fresh `[]` for `node._pending` and queues `landPost` on `LATERS`, even when `fn` makes no synchronous writes to the channel.

#### Fix
1. Define a shared read-only sentinel:
   ```js
   /** @const @type {Array} */
   var NO_WRITES = [];
   ```
2. In `runPost()`:
   ```js
   if (target !== null) {
   	enterPost(node, target);
   	if (!(target._flag & FLAG_LOADING)) {
   		node._pending = NO_WRITES;
   		later(landPost, node, null);
   	}
   }
   ```
   *(If `target` is already `FLAG_LOADING`, `landPost` is only needed if `PostProto.set` actually writes to the channel. If `target` is not yet loading, `NO_WRITES` schedules `landPost` without allocating an array so `FLAG_LOADING` flips when the tick commits.)*
3. In `PostProto.set`:
   ```js
   PostProto.set = function (sender, value) {
   	if (this._flag & FLAG_RUNNING && sender === this._target) {
   		if (this._pending === null) {
   			this._pending = [value];
   			later(landPost, this, null);
   		} else if (this._pending === NO_WRITES) {
   			this._pending = [value];
   		} else {
   			this._pending.push(value);
   		}
   	} else {
   		clockSet(sender, value);
   	}
   };
   ```

*Invariant check:* `sendPost()` checks `if (node._pending !== null)` to ensure channel writes land before the request sends. When `node._pending === NO_WRITES`, `landPost` was already queued before `fn()` ran, so `landPost` runs first, sets `node._pending = null` and `target._flag |= FLAG_LOADING`, and `sendPost` then proceeds normally. When `target` is already loading and `fn()` makes no writes, `node._pending` is `null` and `sendPost` runs directly without an extra `landPost` step.

---

### 5.3 Skip `WSEQS` Stack on Single-Waiter `settleNotify()`

#### Root Cause
`Fiber._wait1` avoids allocating `_waiters` for the common 1-waiter case, but `settleNotify()` still pushes `wait1`'s sequence onto `WSEQS` and pops `WSEQ_TOP` in `resumeWaiters()`.

#### Fix
In `settleNotify()`, bypass `WSEQS` when `waiters === null` and invoke `resume` directly through `transact` (which already supports 5 arguments):

```js
/** Pass 2 */
let seq1 = waitOf(node, wait1, rerun);
let base = WSEQ_TOP;
if (waiters !== null) {
	WSEQS[WSEQ_TOP++] = seq1;
	for (let i = 0; i < count; i++) {
		WSEQS[WSEQ_TOP++] = waitOf(node, /** @type {Array<AsyncReceiver>} */(waiters)[i], rerun);
	}
}

/** Pass 3 (unchanged) ... */

/** Pass 4 */
if (waiters === null) {
	transact(resume, wait1, seq1, node, value, isError);
} else {
	transact(resumeWaiters, node, value, isError, wait1, waiters, base);
}
```

---

### 5.4 Avoid `ArrayWait` Reallocations on Varying Lengths

#### Root Cause
In `suspendArray()`:

```js
if (tasks === null || tasks.length !== count) {
	tasks = wait._tasks = new Array(count);
	wait._bound = new Array(count);
}
```

When a task or spawn suspends on an array whose length varies between runs, both `_tasks` and `_bound` are reallocated every time. Additionally, `promises.length / 2` performs a float division.

#### Fix
1. Add `this._count = 0;` to `ArrayWait`.
2. In `suspendArray()`:
   * Only reallocate when `tasks === null || count > tasks.length`.
   * Set `wait._count = count;` (even before `scanArray` if passing `count` explicitly).
   * Replace `promises.length / 2` with `promises.length >> 1`.
3. Update `scanArray(node, tasks, results, count)`, `clearTasks(tasks, count)`, `linkArray(node, tasks, count, sync, failed)`, `bindWait(wait)`, `settleSlot(wait, task, value, isError)`, and `endWait(wait, value, isError, failed)` to bound their loops by `count` / `wait._count` instead of `tasks.length`.

---

### 5.5 Optional: Shared Aborted `AbortController` in `aborted()`

#### Root Cause
Calling `c.controller()` on an ended or disposed context allocates a new `AbortController` and aborts it every time.

#### Fix & Trade-Off
```js
/** @type {AbortController | null} */
var ABORTED = null;

function aborted() {
	if (ABORTED === null) {
		ABORTED = new AbortController();
		ABORTED.abort();
	}
	return ABORTED;
}
```

*Trade-off note:* If user code calls `c.controller().signal.addEventListener("abort", fn)` on an ended context without ever removing the listener, sharing a global `ABORTED` instance will retain `fn` on `ABORTED.signal` for the lifetime of the process (even though the listener will never fire). Only adopt this if stale listeners are expected to check `.signal.aborted` or pass `.signal` to `fetch()` rather than attaching permanent event listeners.

---

## 6. Agent Implementation Order & Verification Checklist

### Recommended Order

1. **Section 3 (P0 Bugs):** Fix `FENCE = SEED`, `FLAG_DISPOSING | FLAG_DISPOSED` skip in `COMPUTES`, and `FLAG_DISPOSED` guard in `DISPOSER_COUNT`.
2. **Section 4 (P1 Sync):** Fix `SCOPE_COUNT` decrement + empty-level skip, `DSTACK` `i += 2` cleanup, and `val()` `state` reuse.
3. **Section 5.1, 5.2, 5.3 (P1 Async):** Add `unwrapCtx`, `NO_WRITES` sentinel in `runPost`, and single-waiter `settleNotify` fast path.
4. **Section 5.4 (P2 Async):** Add `ArrayWait._count` high-water mark.
5. **Section 5.5 (Optional):** Evaluate trade-off for shared `ABORTED` controller.

### Required Regression Tests

* **Swept eager compute:** Create an eager compute inside a root/effect. Queue a signal write that marks the compute stale, then trigger `c.fatal()` or `deferDispose()` (via a hard shield) in the same batch before flush. Verify the swept compute does **not** execute during flush.
* **Double disposal in one batch:** Inside `c.batch()`, call `c.dispose(child)` twice, and in a second test call `c.dispose(parent); c.dispose(child);`. Verify cleanups and `_dispose()` run exactly once.
* **Scoped effect enqueueing deeper level:** Inside a level-0 scoped effect, release a shield (or trigger a write) that queues a level-1 scoped effect. Verify the flush completes in a single pass with `SCOPE_COUNT === 0` and no extra `TIME` tick.
* **`FENCE = SEED` on eager compute flush:** From `IDLE`, write to a signal that triggers an eager dynamic compute. Verify `VCOUNT === 0` after flush and no stale stamps leak.
* **Write-free `c.post()` on idle vs. already-loading channel:**
  * First `c.post(ch, c => c.suspend(p))` (no `c.set`): verify `ch.is(Status.Loading)` becomes `true` on tick commit and `false` when `p` resolves.
  * Concurrent second `c.post(ch, c => c.suspend(p2))` while `ch` is already loading: verify `p2` waits for `p` to settle, then sends and settles cleanly.
* **Single-waiter vs. multi-waiter `settleNotify()`:** Verify both 1-waiter and $N$-waiter settles resume properly (including re-entrant settles) and leave `WSEQ_TOP === 0`.
* **Varying-length `ArrayWait`:** Run a task that calls `c.suspend([t1, t2, t3], ...)` on run 1, then `c.suspend([t1], ...)` on run 2, then `c.suspend([t1, t2], ...)` on run 3. Verify results array length matches input length each time and no stale entries from run 1 leak into runs 2 or 3.
