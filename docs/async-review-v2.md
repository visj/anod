# Async Runtime Performance Analysis & Optimization Design (`internal.js`)

## 1. Purpose & Architectural Constraints

This document analyzes performance bottlenecks, algorithmic inefficiencies, and allocation hotspots in the async runtime of `internal.js` and provides concrete, implementation-ready solutions.

### Hard Constraints (Must Preserve)

1. **Sync Hot-Path Neutrality:** Do not regress sync benchmarks (e.g., Kairo diamond/triangle). Do not add fields to `Signal`, `Compute`, `Effect`, or `Subscribe` instances.

2. **V8 Smi-Safe Bitmasks:** All node flags must remain within bits `0..29` (`1 << 29` is `FLAG_VISIT`). Bits `7, 16, 21, 22` are currently free.

3. **Closure Compiler / Minifier Compatibility:** Preserve JSDoc annotations and avoid dynamic property copying or polymorphic object shapes.

4. **Exact Semantics:** Preserve all transaction, guard (`GUARD`), shield (`FLAG_SHIELD` / `FLAG_SOFT`), disposal, and snapshot-consistency invariants documented below.

## 2. Executive Summary

| Priority | Area | Current Issue | Impact | Target Functions | 
| ----- | ----- | ----- | ----- | ----- | 
| **P0** | Dependency Deduplication | `settleDeps()` runs 2 full passes over `_deps` on every async settle even when `link()` never risked duplicates | Unnecessary $O(D)$ work on every promise settle | `link`, `settleDeps`, `ComputeProto._settle`, `EffectProto._settle`, `_update` | 
| **P0** | Later Queue Scheduling | `LATER` dummy signal ping-pongs on `SENDERS` queue; float division in `CHAIN` | Extra queue cycles, flag toggling, and branching in `flush()` | `later`, `runLater`, `flush`, `queued`, `LATER` | 
| **P0** | Channel Post Log | `landPost()` splices and refolds per write ($O(K(M+K))$); `settleLog()` splices in a loop ($O(M^2)$); `wakeLog()` wakes blocked posts | Quadratic scaling & redundant notifications on multi-write channels | `landPost`, `guess`, `settleLog`, `wakeLog`, `settlePost` | 
| **P1** | `ArrayWait` Rescanning | `settleSlot()` calls full `bindWait()` on every non-blocked settle | $O(N^2)$ scans on staggered task completions | `settleSlot`, `bindWait`, `scanWait`, `ArrayWait` | 
| **P1** | Polymorphic `waiters` Array | `settleNotify()` appends numeric `_wseq` values onto `Array<AsyncReceiver>` | Backing-store reallocation + V8 elements-kind deopt | `settleNotify`, `resumeWaiters` | 
| **P1** | Closure & Scratch Allocations | `runPost`, `stepPost`, `listenSlot`, `sendPost` allocate redundant closures; `waitsOn` allocates a queue array | Steady GC churn on async operations | `runPost`, `stepPost`, `listenSlot`, `sendPost`, `waitsOn` | 
| **P2** | Waiter List Removal | `removeWaiter()` and `clearRespond()` use linear scans | $O(W^2)$ on mass disposal/cancellation of waiters on a shared task | `send`, `removeWaiter`, `clearRespond`, `clearFiber` | 
| **P2** | Shield Unlocking | `unlock()` splices `LOCKS` and calls `lockAll()` over all active shields | $O(L \cdot D)$ per shield release | `lock`, `unlock`, `freeLock`, `lockAll`, `endShields` | 

## 3. Tier 1 Optimizations (High Impact, Low Risk)

### 3.1 Gate `settleDeps()` with a `FLAG_LINKED` Bit

#### Problem & Root Cause

`ComputeProto._settle`, `EffectProto._settle`, `ComputeProto._update`, and `EffectProto._update` unconditionally call `settleDeps(this)` whenever `this._deps !== null` (and `deps.length > 2`). `settleDeps()` performs two full scans over `_deps` (marking `FLAG_VISIT` + `unmarkDeps()`).

However, in the most common async pattern—reading signals synchronously and returning a `Promise`—`link()` is never called, so `_deps` cannot contain duplicates. Furthermore, inspect `link(receiver, sender)`:

* `link()` checks `dep1 !== sender`.

* When `deps !== null`, it computes `stop = depslot > LINK_SCAN ? depslot - LINK_SCAN : 0` and scans backward from `depslot - 2` to `stop`.

* When `depslot <= LINK_SCAN` (`16`, i.e., 8 pairs), `stop === 0`, meaning `link()` scans the **entire** `_deps` array and already guarantees no duplicate is inserted.

Therefore, duplicate entries in `_deps` are **strictly impossible** unless `link()` pushes a dependency when `stop > 0`.

#### Proposed Solution

1. Claim free bit `7`:

   ```
   /** A dep was pushed by link() past LINK_SCAN: _deps may hold a duplicate
    *  that settleDeps() must sweep when the activation ends. */
   const FLAG_LINKED = 1 << 7;
   
   ```

2. In `link(receiver, sender)`, set `FLAG_LINKED` only when a push occurs past `LINK_SCAN`:

   ```
   let depslot = deps.length;
   let stop = depslot > LINK_SCAN ? depslot - LINK_SCAN : 0;
   for (let i = depslot - 2; i >= stop; i -= 2) {
       if (deps[i] === sender) {
           return;
       }
   }
   if (stop > 0) {
       receiver._flag |= FLAG_LINKED;
   }
   deps.push(sender, connect(sender, receiver, depslot));
   
   ```

3. Clear `FLAG_LINKED`:

   * Inside `settleDeps(node)`: `node._flag &= ~FLAG_LINKED;`

   * Inside `clearDeps(receiver)`: `receiver._flag &= ~FLAG_LINKED;`

   * Inside `ComputeProto._update` flag reset mask and `EffectProto._update` when clearing `FLAG_LOADING`.

4. Guard all `settleDeps(this)` call sites with `if (this._flag & FLAG_LINKED)` (instead of `if (this._deps !== null)`).

#### Edge Cases & Invariants

* `EffectProto._update` when replacing a loading run: check `flag & FLAG_LINKED` (using the saved `flag` before clearing) and call `settleDeps(this)` before `sweepDeps()`.

* If `link()` is called while `deps.length <= 16`, no duplicate can exist, so `settleDeps()` is skipped even for multi-step callbacks with $\le 9$ total deps (`_dep1` + 8 pairs in `_deps`).

### 3.2 Drain `LATERS` Directly in `flush()` (Remove `LATER` Dummy Signal)

#### Problem & Root Cause

Currently, `LATER` is a dummy `Signal` queued onto `SENDERS` with `runLater` as its update handler:

* Every time a write is queued after `LATER`, `runLater()` sees `SENDERS[SENDER_COUNT - 1] !== node`, re-queues itself at the end of `SENDERS`, and returns.

* Every time a step in `runLater()` queues a write, `runLater()` breaks out and re-queues itself on `SENDERS`.

* `CHAIN += (LATER_COUNT - before) / 5` performs floating-point division on every step.

#### Invariants to Preserve (CRITICAL)

1. **Write Priority:** All queued entries in `SENDERS` must commit **before** the next entry in `LATERS` runs. If a `LATER` step queues a write onto `SENDERS`, `runLater` must yield so that write commits before the subsequent `LATER` step runs.

2. **Guard Ordering (`GUARD !== null`):** Currently, `LATER` runs inside the `SENDER_COUNT` drain *before* `if (GUARD !== null) unguard()`. A guarded write to a task calls `later(commitTask, ...)`. That `commitTask` must execute while `GUARD` is still active so that the guarded writer remains masked (`FLAG_STALE`) and any resumed waiter steps are deferred to `GUARD_STEPS`.

3. **Runaway Cycle Protection:** If `LATERS` steps queue more `LATERS` steps indefinitely, `CHAIN` must still catch it and collect `new Error(CYCLE)`.

#### Proposed Solution

1. Remove `var LATER = new Signal(void 0);`.

2. Simplify `later(fn, node, a, b, c)`:

   ```
   function later(fn, node, a, b, c) {
       let n = LATER_COUNT;
       LATERS[n] = fn;
       LATERS[n + 1] = node;
       LATERS[n + 2] = a;
       LATERS[n + 3] = b;
       LATERS[n + 4] = c;
       LATER_COUNT = n + 5;
   }
   
   ```

3. Rewrite `runLater()` (no parameters):

   ```
   function runLater() {
       let laters = LATERS;
       let i = LATER_HEAD;
       while (i < LATER_COUNT) {
           let fn = laters[i];
           let a = laters[i + 1];
           let b = laters[i + 2];
           let c = laters[i + 3];
           let d = laters[i + 4];
           laters[i] = laters[i + 1] = laters[i + 2] = laters[i + 3] = laters[i + 4] = null;
           LATER_HEAD = i += 5;
           let before = LATER_COUNT;
           try {
               fn(a, b, c, d);
           } catch (err) {
               collect(err);
           }
           CHAIN += LATER_COUNT - before;
           TIME++;
           if (CHAIN > 5e5) {
               for (; i < LATER_COUNT; i++) {
                   laters[i] = null;
               }
               LATER_HEAD = LATER_COUNT = CHAIN = 0;
               collect(new Error(CYCLE));
               return;
           }
           if (SENDER_COUNT > 0) {
               return;
           }
       }
       LATER_HEAD = LATER_COUNT = CHAIN = 0;
   }
   
   ```

4. Update `flush()` to interleave `SENDERS` and `LATERS` before `unguard()`:

   ```
   if (SENDER_COUNT > 0 || LATER_COUNT > 0) {
       do {
           if (SENDER_COUNT > 0) {
               let count = 0;
               let i = 0;
               do {
                   count = SENDER_COUNT;
                   for (; i < count; i++) {
                       let node = SENDERS[i];
                       if (!(node._flag & FLAG_DISPOSED)) {
                           try {
                               UPDATES[i](node);
                           } catch (err) {
                               collect(err);
                           }
                       }
                   }
               } while (SENDER_COUNT > count && ++cycle < 1e5);
               count = SENDER_COUNT;
               for (let j = 0; j < count; j++) {
                   SENDERS[j]._flag &= ~FLAG_SCHEDULED;
                   SENDERS[j] = UPDATES[j] = null;
               }
               SENDER_COUNT = 0;
           }
           if (LATER_COUNT > 0) {
               runLater();
           }
       } while ((SENDER_COUNT > 0 || LATER_COUNT > 0) && ++cycle < 1e5);
       if (GUARD !== null) {
           unguard();
       }
   }
   
   ```

5. Update `queued()` and the `flush()` inner `do ... while (...)` condition to include `LATER_COUNT > 0`.

6. In `flush()`'s `cycle++ >= 1e5` runaway handler, also clear `LATERS`:

   ```
   for (let i = LATER_HEAD; i < LATER_COUNT; i++) {
       LATERS[i] = null;
   }
   LATER_HEAD = LATER_COUNT = CHAIN = 0;
   
   ```

### 3.3 Channel Post Log Batching & Compaction

#### Problem & Root Cause

1. **`landPost()` + `guess()`:** `landPost()` loops over `writes` and calls `guess()` for each write. Each `guess()` scans `log`, executes `log.splice(i, 0, node, write)` ($O(M)$), and immediately calls `refold()` ($O(M)$ fold + `notify()`). Writing $K$ times in a tick causes $O(K(M + K))$ work and up to $K$ redundant notifications.

2. **`settleLog()` on failure:** Calls `log.splice(i, 2)` inside a backward loop for every write belonging to the failed post ($O(M^2)$ worst case).

3. **`wakeLog()`:** Queues `later(sendPost, node, null)` for every unsettled post in the log, even though `canSend(node)` only permits `log[1]` to send while the log is live.

#### Proposed Solution

1. **Batch writes in `landPost(node)` (remove `guess()`):**

   * Check `failed = (target._flag & FLAG_ERROR) !== 0` once; if `writes.length > 0 && failed`, unwrap `target._value = target._value._val` and clear `FLAG_ERROR`.

   * Find insertion index `idx` once:

     ```
     let log = target._pending;
     let count = writes.length;
     if (count === 0) {
         return;
     }
     let failed = (target._flag & FLAG_ERROR) !== 0;
     if (failed) {
         target._value = target._value._val;
         target._flag &= ~FLAG_ERROR;
     }
     let oldLen = log.length;
     let idx = oldLen;
     while (log[idx - 2] !== node) {
         idx -= 2;
     }
     let shift = count * 2;
     log.length = oldLen + shift;
     for (let j = oldLen - 1; j >= idx; j--) {
         log[j + shift] = log[j];
     }
     for (let k = 0; k < count; k++) {
         log[idx + k * 2] = node;
         log[idx + k * 2 + 1] = writes[k];
     }
     refold(target, log, failed);
     
     ```

2. **In-place compaction in `settleLog()` on failure:**
   Replace the backward `log.splice(i, 2)` loop with a single $O(M)$ two-pointer compaction:

   ```
   if (failed) {
       let write = 1;
       let len = log.length;
       for (let read = 1; read < len; read += 2) {
           if (log[read] !== node) {
               if (write !== read) {
                   log[write] = log[read];
                   log[write + 1] = log[read + 1];
               }
               write += 2;
           }
       }
       if (write < len) {
           log.length = write;
           refold(task, log, false);
       }
   } else {
       for (let i = log.length - 2; i > 0; i -= 2) {
           if (log[i] === node) {
               log[i] = null;
           }
       }
   }
   
   ```

3. **Only wake the front post in `settlePost()`, keep full wake on channel disposal:**

   * **Important Edge Case:** When a channel is *disposed* (`ComputeProto._dispose`), `this._pending` is set to `null` before `wakeLog(log)`. Because `canSend()` returns `true` when `log === null`, **all** waiting posts in `log` must be woken on disposal so they don't hang.

   * However, in `settlePost()` (when `log.length > 1`), `settleLog()` has already folded all settled front entries, so `log[1]` is guaranteed to be the only post that can pass `canSend()`.

   * Therefore, in `settlePost()`, replace `wakeLog(log)` with:

     ```
     let front = /** @type {Post | null} */(log[1]);
     if (front !== null && front._send !== null) {
         later(sendPost, front, null);
     }
     
     ```

   * Keep `wakeLog(log)` exclusively for `ComputeProto._dispose` (optionally skipping consecutive duplicate `node` entries via `if (node !== null && node !== prev && node._send !== null)` since a post's entries are contiguous).

## 4. Tier 2 Optimizations (Eliminating Allocations & Quadratic Scans)

### 4.1 Fix `ArrayWait` $O(N^2)$ Rescanning in `settleSlot()`

#### Problem & Root Cause

In `settleSlot(wait, task, value, isError)`:

```
if (isError && task._flag & FLAG_DISPOSED) {
    endWait(wait, value, true, true);
} else if (wait._blocked !== -1 && bound[wait._blocked]) {
    bindWait(wait);
} else {
    scanWait(wait);
}

```

Whenever a task *other* than `tasks[wait._blocked]` settles, `settleSlot` calls `bindWait(wait)`, which loops over the entire `tasks` array (checking every slot). If $N$ tasks settle in reverse order, this executes $O(N^2)$ iterations.

#### Proposed Solution

1. In `settleSlot()`, when `wait._blocked !== -1 && bound[wait._blocked]`, **only re-bind the single settled `task`** (if it is still live and async) instead of calling `bindWait(wait)`:

   ```
   let tasks = /** @type {Array<Compute | null>} */(wait._tasks);
   let bound = /** @type {Array<boolean>} */(wait._bound);
   if (isError && task._flag & FLAG_DISPOSED) {
       for (let i = 0; i < tasks.length; i++) {
           if (tasks[i] === task) {
               bound[i] = false;
           }
       }
       endWait(wait, value, true, true);
       return;
   }
   let blockedTask = wait._blocked !== -1 ? tasks[wait._blocked] : null;
   if (blockedTask !== null && blockedTask !== task && bound[wait._blocked]) {
       let rebind = (task._flag & FLAG_ASYNC) !== 0;
       for (let i = 0; i < tasks.length; i++) {
           if (tasks[i] === task) {
               if (rebind) {
                   bound[i] = true;
                   send(wait._node, task);
               } else {
                   bound[i] = false;
               }
           }
       }
   } else {
       for (let i = 0; i < tasks.length; i++) {
           if (tasks[i] === task) {
               bound[i] = false;
           }
       }
       scanWait(wait);
   }
   
   ```

   *(Note: If `task` appears at multiple indices in `tasks`, `send(wait._node, task)` matches the existing `bindWait` behavior. Even better, `rebind` can only call `send` once if `removeWaiter` in `endWait` also deduplicates—keep existing per-slot symmetry unless changing `endWait` too.)*

2. Add `this._pulled = false;` on `ArrayWait` (reset to `false` in `suspendArray` when blocking). In `bindWait(wait)`, skip the `i > wait._blocked && (FLAG_STALE | FLAG_PENDING)` pull check once `_pulled` is `true` (because all async tasks are already bound and eager while awaited, and any non-async stale dep is pulled during `scanArray`), then set `wait._pulled = true;`.

### 4.2 Zero-Allocation `WSEQ` Scratch Stack for `settleNotify()`

#### Problem & Root Cause

In `settleNotify()`, Pass 2 stores each waiter's sequence number (`number`) at the tail of the `waiters` array (`Array<AsyncReceiver>`):

```
waiters[count + i] = waitOf(node, waiters[i], rerun);

```

This forces V8 to reallocate `waiters`'s backing store (doubling its length) and transitions its elements kind from homogeneous object references to mixed objects + Smis.

#### Invariants to Preserve

`settleNotify()` is **re-entrant**: Pass 4 (`resumeWaiters`) executes user callbacks that can synchronously settle another task and re-enter `settleNotify()`.

#### Proposed Solution

Introduce a reusable module-level Smi stack (mirroring `CINDEX` / `CTOP`):

```
/** @type {Array<number>} Scratch stack for waiter sequence numbers in settleNotify(). */
var WSEQ = [];
/** @type {number} Stack pointer into WSEQ. */
var WSEQ_TOP = 0;

```

In `settleNotify()`:

```
let base = WSEQ_TOP;
let seq1 = waitOf(node, wait1, rerun);
for (let i = 0; i < count; i++) {
    WSEQ[WSEQ_TOP++] = waitOf(node, /** @type {Array<AsyncReceiver>} */(waiters)[i], rerun);
}
// ... Pass 3 ...
try {
    transact(resumeWaiters, node, value, isError, wait1, seq1, waiters, base, count);
} finally {
    WSEQ_TOP = base;
}

```

*(Note: `transact` currently accepts up to 6 extra arguments `a..f`. Passing `node, value, isError, wait1, seq1, waiters` already uses all 6! To avoid adding more arguments to `transact`, either pass `base` as a 7th arg or capture `count = waiters.length` inside `resumeWaiters`—since `waiters` is no longer doubled, `waiters.length` IS `count`, so you only need `base` as the 7th parameter `g` on `transact`, or pack `wait1` / `seq1` before `transact`.)*

Specifically, in `resumeWaiters(node, value, isError, wait1, seq1, waiters, base)`:

```
function resumeWaiters(node, value, isError, wait1, seq1, waiters, base) {
    resume(wait1, seq1, node, value, isError);
    if (waiters !== null) {
        let count = waiters.length;
        for (let i = 0; i < count; i++) {
            resume(waiters[i], WSEQ[base + i], node, value, isError);
        }
    }
}

```

Because `WSEQ` only ever stores integers (`number`), V8 keeps it as `PACKED_SMI_ELEMENTS` permanently, and no nulling is needed when popping `WSEQ_TOP = base`.

### 4.3 Eliminate Redundant Closures in `listen()` Callers & `sendPost()`

#### Problem & Root Cause

`listen(source, fn, a, b, c, d)` was designed with 4 passthrough parameters specifically to avoid allocating closures at call sites, yet several callers still pass fresh closures:

1. `runPost()`: `listen(result, function (value, failed) { endPost(node, value, failed); });`

2. `stepPost()`: `listen(result, function (value, failed) { endPost(node, value, failed); });`

3. `listenSlot()`: `listen(thenable, function (value, failed) { if (isWaiting(wait._node, seq)) { transact(fillSlot, wait, slot, value, failed); } });`

4. `sendPost()`: Manually re-implements `listen()` with 3 fresh closures (`answer`, `resolve`, `reject`).

#### Proposed Solution

Add three module-level handler functions:

```
/** @param {*} value @param {boolean} failed @param {Post} node */
function finishPost(value, failed, node) {
    endPost(node, value, failed);
}

/** @param {*} value @param {boolean} failed @param {Post} node */
function onPostAnswer(value, failed, node) {
    deliverPost(node, value, failed);
}

/** @param {*} value @param {boolean} failed @param {ArrayWait} wait @param {number} slot @param {number} seq */
function onSlot(value, failed, wait, slot, seq) {
    if (isWaiting(wait._node, seq)) {
        transact(fillSlot, wait, slot, value, failed);
    }
}

```

Update the 4 call sites:

1. `runPost()`: `listen(/** @type {!IThenable<*>} */(result), finishPost, node);`

2. `stepPost()`: `listen(result, finishPost, node);`

3. `listenSlot()`: `listen(thenable, onSlot, wait, slot, wait._seq);`

4. `sendPost()`: Replace the entire `done`/`answer`/`try { request(...) } catch` block with:

   ```
   listen(request, onPostAnswer, node);
   
   ```

### 4.4 Zero-Allocation `waitsOn()` Cycle Check

#### Problem & Root Cause

`waitsOn(task, node)` allocates `let list = [task];` on every call when `node` has waiters and `task` has active responds. `waitsOn()` executes no user code and is never re-entrant.

#### Proposed Solution

Use a module-level scratch array `var WQUEUE = [];`:

```
function waitsOn(task, node) {
    let fiber = task._fib;
    if (
        !hasWaiters(node) ||
        fiber === null ||
        (fiber._res1 === null && fiber._responds === null)
    ) {
        return false;
    }
    let found = false;
    let queue = WQUEUE;
    let len = 1;
    queue[0] = task;
    for (let i = 0; i < len; i++) {
        let next = queue[i];
        if (next === node) {
            found = true;
            break;
        }
        if (next._flag & FLAG_VISIT) {
            continue;
        }
        next._flag |= FLAG_VISIT;
        let res = next._fib._res1;
        if (res !== null) {
            queue[len++] = res;
        }
        let responds = next._fib._responds;
        if (responds !== null) {
            for (let j = 0; j < responds.length; j++) {
                queue[len++] = /** @type {Compute} */(responds[j]);
            }
        }
    }
    for (let i = 0; i < len; i++) {
        queue[i]._flag &= ~FLAG_VISIT;
        queue[i] = null;
    }
    return found;
}

```

## 5. Tier 3 Optimizations (Scale & Large Fan-Out)

Implement these if workloads involve high waiter fan-out (hundreds of spawns awaiting one shared task) or many concurrent hard shields.

### 5.1 O(1) Shield Lock/Unlock via Reference Counting

#### Problem & Root Cause

`unlock(i)` splices `LOCKS` and calls `lockAll()`, which re-walks the owner chain of every remaining active shield ($O(L \cdot D)$).

#### Proposed Solution

Maintain a module-level `var SHIELD_COUNTS = new Map();` (zero memory cost on `Root`/`Effect` instances when shields are unused):

* `lockPath(node)`: For each live owner up the chain, increment `SHIELD_COUNTS.get(next) || 0` by 1 and set `next._flag |= FLAG_SHIELD`.

* `unlockPath(node)`: For each live owner up the chain, decrement its count in `SHIELD_COUNTS`. Only when the count reaches `0` delete the key from `SHIELD_COUNTS` and clear `next._flag &= ~FLAG_SHIELD`.

* `freeLock(node)` & `endShields(node)`: Use `unlist(LOCKS, node)` (O(1) swap-with-last instead of `LOCKS.splice(i, 1)`) and remove `lockAll()` completely.

### 5.2 O(1) Waiter/Responder Unlinking

#### Problem & Root Cause

`removeWaiter()` and `clearRespond()` linearly scan `_waiters` and `_responds` ($O(W)$ per removal, $O(W^2)$ when disposing a subtree of $W$ waiters sharing one task).

#### Proposed Solution

If fan-out profiling justifies the added complexity, mirror the paired-slot design of `_subs`/`_deps`:

* Store `[waiter, resSlot]` pairs in `_waiters` and `[responder, waitSlot]` pairs in `_responds` (with `_wait1slot` / `_res1slot` on `Fiber`).

* Swap-with-last removal updates the moved element's back-slot in $O(1)$.

* Keep `_wait1` / `_res1` fast paths intact so single-waiter cases still allocate nothing.

## 6. Agent Implementation & Verification Checklist

### Recommended Implementation Order

1. **3.1 (`FLAG_LINKED`):** Smallest diff, immediate win on all promise-based tasks/spawns.

2. **4.3 (Closure removal) & 4.4 (`WQUEUE`):** Self-contained, low risk.

3. **4.2 (`WSEQ` scratch stack):** Self-contained; verify re-entrant `settleNotify`.

4. **3.3 (Channel post log):** Batching `landPost`, compacting `settleLog`, splitting `wakeLog` vs `settlePost`.

5. **3.2 (Direct `LATERS` drain):** Most interaction with `flush()` and `GUARD`; implement and test thoroughly on its own commit.

6. **4.1 (`ArrayWait` rescanning):** Verify snapshot consistency and duplicate-task arrays.

7. **5.1 / 5.2 (Optional Tier 3):** Only if needed for high-concurrency workloads.

### Required Regression Tests

Before finalizing changes, ensure the test suite covers and passes:

* **Re-entrant `settleNotify()`:** Task A settles and resumes Waiter B, whose callback synchronously settles Task C (which has multiple waiters). Verify all waiters of both A and C resume with correct values and `WSEQ_TOP === 0` after flush.

* **Guarded write to a task (`GUARD` + `LATERS`):** Effect E reads Task T and calls `c.guard(c => c.set(T, nextVal))`. Verify E does **not** re-run, and any other waiter on T resumes after `unguard()`.

* **Channel multi-write + failure + disposal:**

  * Single post writing $K > 1$ times to a channel in one tick triggers only **one** notification to subscribers.

  * Failed post with multiple writes removes all its writes without affecting subsequent posts' writes.

  * Disposing a channel while multiple posts are queued in its log still wakes and runs all pending post requests.

* **`ArrayWait` edge cases:**

  * Tasks settling in reverse order `[slow, fast1, fast2, ...]` produce the exact snapshot in original order.

  * Input array containing `[syncCompute, asyncTask]` where `syncCompute` changes while `asyncTask` is loading returns the fresh `syncCompute` value.

  * Input array containing duplicate references `[taskA, taskA]`.

  * Disposing a non-blocked task in an `ArrayWait` immediately rejects the wait.

* **`FLAG_LINKED` boundary:**

  * Async task reading $> 9$ signals across multiple `c.suspend()` steps (including re-reading the first signal in a later step) deduplicates `_deps` properly on settle.

  * Sync-read + returned-Promise task with $> 9$ signals does not set `FLAG_LINKED` and skips `settleDeps()`.

* **Runaway `LATERS` cycle:** A `commitTask` updater or post step that infinitely schedules more `later()` work still terminates with `CYCLE` error and leaves `LATER_HEAD === 0`, `LATER_COUNT === 0`, `CHAIN === 0`.