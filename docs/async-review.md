# The async runtime in internal.js: review

Status on `fix/round5`, 2026-11-22, on top of the one-clock change (H1). Nothing in the repo has changed yet.

This review covers everything from the context methods (`is`, `cleanup`, …) to the end of the file. That's about 4,000 lines: resources, `c.suspend()`, settling, callback steps, channels, ownership, shields, errors and the drain. Five agents each took one area, prototyped their changes in their own copy, and ran the full suite after every step. They also broke each risky change on purpose to confirm a test notices, and claimed a speedup only where they measured one. There is no async benchmark in `bench/`, so they wrote micro-benchmarks, run under node with several separate processes and the median taken.

**All five diffs stack.** Applied together to the current file, the full four-way suite (bun and node, each against src and dist) fails the same 11 known tests, plus the known deep-chain flake on node src. They also stack with `docs/cold-globals.md`. The only conflict is one line in `countOff` (see Merging).

## The short version

| Area | Lines | Gzip |
|---|---|---|
| Context methods and resources | −38 | −35 |
| Awaiting (`c.suspend`) | +63 (+33 without W4) | +100 (+74 without W4) |
| Settling, steps, channels | ±0 | +1 |
| Ownership, teardown, shields | +32 | +57 |
| Errors | +16 | +40 |
| **All together** | **+60** | **+158** |

The file grows a little. **This round is about bugs and speed, not size.** The growth comes from:
- the bug fixes;
- the disposal fast paths (O4–O6, about +54 B);
- W4, which is optional and buys no speed.

With `cold-globals.md` applied as well, the total is 12487 B against 12417 B today.

What it buys:
- **Seven bugs fixed**, three of them leaks or crashes.
- **Disposing effects is 24–38% faster.** These are hot-path changes that need your sign-off.
- **The cold async paths are 2–14× faster** where something was quadratic, and 6–20% faster per operation elsewhere.

## Part A: bugs (fix whatever else is decided)

| id | Where | Bug | Fix |
|---|---|---|---|
| E1 | `endRun`, the `replay` catch | `bubble()` returns null when a handler takes the error. If `replay(owner)` then throws, `addError(list, null)` reads `null.inner`, and a raw **TypeError escapes anod**. | If `error === null`, the replay's error becomes the error; otherwise join the two as now. The catch variable is renamed `thrown` so it doesn't shadow anything. |
| E2 | `endRun` | Say the node's own handler throws a new error E2 in place of a declined creation error. `bubble(owner, E2, rethrown)` still passes `rethrown`, so the owners skip the handlers recorded in `UNHANDLED`, and **never see E2**. | `bubble(node._owner, err, rethrown && err === error)`. |
| E3 | `checkRecover` | A handler registered during the walk, on the owner being walked, is asked in that walk only if `_recover` was already a list, not if it was a single fn. On a creation-error rethrow, the list case **asks it twice**. | Read `single` and `count` once at entry and loop `i < count`. As a side effect, the per-ask `[recover]` allocation goes, and handlers get `this === undefined` instead of the internal array. |
| R5 | `ResourceProto.set` at idle, `asyncAssign` | An optimistic save at idle resolved the updater twice: once in `set`, then again in `asyncAssign`. So `r.set(() => f, save)` with a function `f` **called `f` as an updater** at idle, but not when queued. | Split out `optimistic(node, value, fn)`, which takes a resolved value. `set` calls `transact(optimistic, this, resolveStart(this, value), asyncFn)`, which also drops the payload allocation. `asyncAssign` becomes a one-line drain handler; `guardedAssign` still uses it. |
| S2 | `clearRespond`, `send` | `clearRespond` nulls the `_responds` entry instead of removing it, and `send` always pushes. **Leak and O(n²):** a spawn looping `await c.suspend([p1, p2, p3])` ends with 2000 null slots after 1000 rounds, and each `clearRespond` scans them all. | Use `unlist()` (swap with last). Nothing depends on the order. The null checks in `awaits` and `clearChannel` go, and `_responds` becomes `Array<AsyncSender>`. Measured with 4 promises × 5000 rounds: **56.5 → 3.9 ms**, and nothing left over. |
| W2 | `toSender`, `subscribeArray` | A promise or plain value in an array becomes a Resource nothing else can reach, and it never changes once settled. `subscribeArray` still subscribed the awaiter to it, so a looping array await **grew one dep per member per round**: 1999 deps after 1000 rounds, each keeping its Resource alive. | `toSender` marks it `FLAG_ANON` (**bit 24**), and `subscribeArray` excludes that bit. 3 signals and 1 promise: −11%. |

**Found but not fixed: two array awaits in flight at once share one `FLAG_BLOCKED` bit.** Take `let p1 = c.suspend([a]); let p2 = c.suspend([c2, b]);`:
- When p1 ends, it clears the bit while p2 still waits.
- `settleNotify` pass 2 then subscribes the spawn to `b`.
- When `b` reloads, the spawn re-runs and abandons p2. A lone array await would have rescanned instead.

The repro is in the awaiting agent's scratch copy (`benchb/blocked.mjs`). A fix needs either a counter on `Channel`, which `resetChannel` and `dropStep` would reset, or a way to mark array waiters in `settleNotify`. This needs a design decision.

## Part B: cold performance

| id | Where | Change | Measured |
|---|---|---|---|
| S1 | `awaits` | Return false at once unless `node` has `FLAG_WAITER`: only a node others wait on can be reached. One list serves as both the queue and the unmark list, instead of `stack` + `seen`. This relies on an invariant settle already depends on: a back-ref to X implies X has `FLAG_WAITER`. | Chain of 200 tasks awaiting each other: 57 → 9.4 ms (bun), 48 → 9.1 ms (node). It was 56% of that profile. |
| O1 | `countOff` | Today each release clears its path, then relocks the path of **every** remaining shield up to the top: O(shields × depth) per release, O(N²·d) for N siblings releasing one by one. Now the released path is marked with `FLAG_VISIT` (the existing scratch bit; no user code runs in between). Each remaining shield's walk skips nodes off the path, relocks nodes on it, and stops at the first one already relocked. No new field or bit. | 1000 sibling spawns: depth 1 4.48 → 3.18 ms, depth 5 9.73 → 3.28 ms, depth 20 30.0 → 3.45 ms. Separate roots, the worst case: unchanged. |
| W1 | `settled` | An await of a settled task, a plain value or an all-settled array built `Promise.resolve/reject(v)` plus a `.then` with 2 closures. Now the guard chains on a shared `RESOLVED = Promise.resolve()` with one closure that returns or throws the value. A thenable value still goes through `Promise.resolve` first. Same tick count. | Settled task −9%, plain value −8%, all-settled array of 4 −6%. |
| S3 | `dropHeld` | `HELD.splice(i, 3)` allocated the removed entries on every held delivery. Now the entries move down by hand, then three `pop()`s. `length = n` was no faster on node. | 50 callback waiters: −11% (bun), −18% (node). |
| W3 | `suspendTo` | `c.suspend(plainValue, cb)` allocated a Resource and tracked a dep on it. Now a plain value is passed straight through. | One Resource and one dep fewer per call. |
| O3 | `callAll` | `firstAt(error, err, SUPPRESSED.length)` with the mark taken after the call meant `splice` + `concat`, two allocations, just to append. Now it's `error === null ? error = err : suppress(err)`, in the same order. | Allocation only. |
| E4 | `throwCollected` | `ERRORS.concat(SUPPRESSED)` plus two new arrays. Now `ERRORS` is taken over and the suppressed errors are pushed onto it. **Optional:** saves 2 allocations per throwing flush. E4 and E5 together cost +15 B. | Allocation only. |
| E5 | `firstAt` | `SUPPRESSED.concat(tail)` copied the whole list on every insert. Now the tail is pushed back in place. **Optional.** Fewer calls reach it anyway once O3, O5 and O6 land. | Allocation only. |

R5 (Part A) also makes a sync optimistic save at idle 20% faster.

## Part C: hot performance (needs your sign-off)

Disposal is on the mount/unmount path, so these three need a `run.js` comparison before they merge.

| id | Where | Change |
|---|---|---|
| O4 | `EffectProto._dispose` | `clearRun` runs even with nothing to tear down. Guard it the way `_update` does: `if (this._cleanup !== null \|\| this._owned !== null \|\| this._finalize !== null)`, with `_cleanup` first, since `_finalize` first measured 2% slower on the cleanup case. Add `_recover` to the null chain. A disposed node's `clearRun` can't return UNWIND, since `_flag` was just reset. |
| O5 | `clearOwned` | Reads `SUPPRESSED.length` and calls `firstAt` for every child. Now a child whose sibling teardowns have raised no error yet just does `error = owned.pop()._dispose()`. |
| O6 | `clearRun` | Same mark juggling per stage. On top, `clearCleanup` sets and restores `CLEANING` again inside `clearRun`, which has set it already. Now each stage takes the null branch until an error exists, and the cleanup stage takes `_cleanup` off itself and calls `callAll` directly. |

Measured on node with 1000 effects, combined against today:

| Case | Today | After O4–O6 | Change |
|---|---|---|---|
| Plain | 13.2 µs | 8.2 µs | −38% |
| One cleanup each | 19.2 µs | 12.9 µs | −33% |
| Two cleanups each | 30.1 µs | 25.8 µs | −14% |
| Nested, with cleanups | 60 µs | 45 µs | −24% |

Bun shows the same direction. Cost: about +54 B gzip.

## Part D: code quality

| id | Where | Change | Lines |
|---|---|---|---|
| O2 | `replay` | 45 lines tracking `top`, `disposed`, a `reruns` array, `swept` and a `disposed === top` special case become three plain walks: find the topmost HELD node in the unlocked bottom; check the locked part for a HELD node; after `disposeHeld`, queue each STALE or PENDING node above. No allocation. | −9, −36 B |
| R4 | `ResourceProto.set`, `refresh`, `load`, `scheduleResource` | The busy and idle paths dispatched the same three forms twice. `load()` was a hand-written `runOrPost`, and `schedule()` set `FLAG_SCHEDULED` on resources, where nothing ever reads it. Now `set` dispatches once per form through `postSettle`/`transact`/`runOrPost`, `refresh` is `runOrPost(this, null, runLoad)`, and `load` and `scheduleResource` go. | about −29 |
| R3 | `runSave`, `saveLater`, `settleSave` | `saveLater` existed only so `settleSave` could take a `flag`, which matters only for a sync save. The sync tail calls `settleSave(node, save)` or `settleWrite` directly, and `settleSave` becomes the drain handler itself. | −8 |
| R2 | `SaveProto.version` | Same body as the shared `version`: joins the shared assignment. | −9 |
| R1 | `EffectProto.shield` | The first check, `(flag & (DISPOSED\|SHIELD)) === DISPOSED`, is covered by the next one, `!(flag & (RUNNING\|LOADING))`: a disposed node's flag is exactly `FLAG_DISPOSED`, plus CLEANING at most. Instrumented over the suite, DISPOSED+SHIELD never occurs. | −3 |
| W5 | `suspend` | `Array.isArray` is computed once instead of twice. The doc stops repeating `guardAwait`'s explanation and its own first bullet. | −7 |
| W6 | `suspendArray` comments | "Allocating one Promise at most" was wrong. "FLAG_BLOCKED keeps settleNotify from subscribing **or waking**" contradicts `notifyMarked`: the flag only skips the pass-2 subscribe. Both are rewritten to match the code. | −5 |
| S4 | `resolveIterator` | Three arrow functions become `function` expressions. None uses `this`. simplify-review Part G noted this. | ±0 |
| S5 | `notifyMarked` | Its wake mask lacks `FLAG_SHIELD`, which `notify()` has. Added: same behaviour, one call fewer. | ±0 |
| R6 | `_channel` comment, `asyncRun` doc | Stale: a resource uses `_controller` too, and `asyncRun` also runs at idle. | ±0 |
| W4 | `waitArray` | The `end` and `bind` closures become free functions `endArray`/`bindArray`. **Optional:** +26 B, no measurable speedup, mostly extra JSDoc. I'd leave it out. | +30 |

## Part E: follow-ups, not prototyped

**The biggest async cost left is `holdStep`.** Two agents flagged it independently.
- **What it costs:** every guarded resume of an effect pushes to `SHIELDS`, walks `lockPath`, and allocates a release closure plus two promises (`promise.then(NOOP).then(release, release)`). An await in a spawn costs about 120 ns against 55 ns in a task.
- **What profiling shows:** 50 spawns awaiting one task spend 25% in `isOwner`, `lockPath`, `countOff` and `unlist`, plus 22% in GC. O1 removes the quadratic part of `countOff`.
- **What's left:** the per-step allocations and the O(N) `SHIELDS.indexOf`/`unlist`, which can't go without a node field. This needs its own design pass.

Smaller items:
- **`settleNotify` pass 2, single-promise callback form:** `c.suspend(promise, cb)` still subscribes the awaiter to its anonymous resource. Adding `!(node._flag & FLAG_ANON)` to that condition finishes W2.
- **`subscribe` never dedupes,** and neither do `_readAsync` or `suspendTask`'s fast path. A spawn looping `await c.suspend(task)` grows `_deps` and the task's `_subs` by one per round until the task settles. An O(1) "already the last dep" check passes the suite, but showed no measurable speedup.
- **The dead DISPOSED/SHIELD test in three more places:** `suspend`, `isLive` and `deliver` test `(flag & (DISPOSED | SHIELD)) ==/!= DISPOSED`. On R1's proof, each can be `flag & FLAG_DISPOSED`; instrumented, 0 hits. The `deliver` change also makes the drain's DISPOSED skip in cold-globals step 4 exactly equivalent.
- **`scheduleGuarded`:** a contextual write to a resource still sets the dead `FLAG_SCHEDULED`. Fix it only if the code is touched anyway.
- **`runLoad` vs `runSave`, equal sync answers:** a load's held callback success always notifies (`_settle`), while a save stays quiet when nothing changed (`settleWrite`). This is simplify-review Part G's open question, and it needs your call.
- **`runSave`'s promise path:** wraps `result.then` in a setup closure just to reuse `SaveProto.suspend`. Worth 1 closure per async save. Judged not worth the code.
- **`endShields`:** could be one pass. It's cold, and O1 removes the worst term.
- **`cleanupRun`:** has the same double `CLEANING` as O6. It's on `ComputeProto._update`'s path, so it's hot, and it only matters for computes with cleanups.
- **`dropQueues` after a runaway:** it doesn't null the COMPUTES, SCOPES, RECEIVERS or DISPOSES slots, and an effect dropped with `FLAG_STALE` can't be queued again. This only happens after 1e5 cycles, so documenting it is enough.
- **`UNHANDLED`:** keeps the declined error's owner chain alive until the next creation error. By design, but worth a line in its comment.

## Part F: untested behaviour found

These behaviours are reachable, but nothing catches them when broken, before or after the changes. Tests to add:
- **E1:** the null path of the `endRun` replay catch. The repro is `async-e/probes/nullerr.js`.
- **E2:** a handler that replaces a declined creation error; the owners must see the new one. Repro: `async-e/probes/replaced.js`.
- **E3:** a handler registered during a walk is asked at most once. Repro: `async-e/probes/snap2.js`.
- **W1:** the thenable branch of `settled`, for a signal or task whose value is a promise.
- **W2:** a looping array await of promises leaves `_deps` empty. This is a `describeSrc` test.
- **O2:** `replay`'s `swept` branch and its `flush()`.
- **O6:** `clearRun` ordering when a finalizer error is followed by a child's error.

## Measured with bench/async

**Setup:** `node bench/async/run.js`, 3 rounds, M1 Pro, node 26. Raw results are in `bench/async/runs/compare-2026-11-22-20-37.json`. Two builds came from the same source snapshot:
- **base:** today's `src/internal.js`.
- **new:** all five areas above plus `docs/cold-globals.md`, which includes the hot disposal changes O4–O6.

Both builds pass the suite's correctness checks in both styles. "Promises" is `anod-ref.js` (`await c.suspend`); "callbacks" is `anod.js` (`c.suspend(x, onResolve)`).

**Base → new.** Each cell is the median of per-process p50s, with the range of the per-round new/base ratios in brackets. Every round agrees on every row, except the two that didn't move.

| Benchmark | Promises | Change | Callbacks | Change |
|---|---|---|---|---|
| Task: update | 500 → 484 ns | −3% (0.96–0.99) | 265 → 234 ns | **−12%** (0.88–0.89) |
| Task: await a settled task | 308 → 308 ns | ±0 (0.99–1.02) | 158 → 133 ns | **−16%** (0.84–0.85) |
| Spawn: update | 291 → 283 ns | −3% (0.97–0.97) | 251 → 230 ns | −8% (0.90–0.92) |
| Spawn: 100 awaits in a row | 10.67 → 10.67 µs | ±0 (0.99–1.00) | 14.08 → 11.71 µs | **−17%** (0.82–0.83) |
| Chain: 10 dependent tasks | 3.28 → 2.94 µs | **−11%** (0.89–0.91) | 2.26 → 1.66 µs | **−26%** (0.74–0.76) |
| Waterfall: 5 requests in one task | 780 → 779 ns | ±0 (0.98–1.02) | 1.05 µs → 892 ns | **−15%** (0.84–0.87) |
| Fan-in: await 10 tasks | 4.13 → 3.99 µs | −3% (0.96–0.97) | 2.84 → 2.71 µs | −5% (0.94–0.97) |
| Fan-out: 1 task, 50 readers | 21.71 → 19.50 µs | **−10%** (0.90–0.91) | 5.79 → 4.54 µs | **−22%** (0.76–0.80) |
| Diamond: 2 async branches | 1.59 → 1.50 µs | −5% (0.93–0.95) | 1.08 µs → 892 ns | **−17%** (0.83–0.83) |
| Typeahead: 10 keystrokes, last wins | 640 → 622 ns | −3% (0.96–0.97) | 980 → 919 ns | −6% (0.94–0.95) |
| Dashboard: 20 widgets reload | 10.22 → 9.82 µs | −4% (0.96–0.97) | 4.07 → 3.53 µs | **−13%** (0.81–0.87) |
| Mount: 100 rows load, then unmount | 87.08 → 77.50 µs | **−11%** (0.88–0.89) | 23.21 → 20.17 µs | **−13%** (0.85–0.89) |
| Errors: every other load fails | 1.10 → 1.09 µs | ±0 (0.99–1.00) | 1.76 → 1.62 µs | −8% (0.92–0.93) |
| **Geometric mean** | | **−4%** | | **−14%** |

**Against Solid and reflex.** Each cell says how many times faster anod is, before → after. Below 1 means the other library is faster.

| Benchmark | Solid ÷ promises | Solid ÷ callbacks | reflex ÷ promises | reflex ÷ callbacks |
|---|---|---|---|---|
| Task: update | 6.47 → 6.68× | 12.20 → 13.81× | 1.08 → 1.11× | 2.03 → 2.30× |
| Task: await a settled task | 1.01 → 1.01× | 1.98 → 2.34× | 1.36 → 1.36× | 2.66 → 3.15× |
| Spawn: update | 10.97 → 11.29× | 12.71 → 13.87× | 1.83 → 1.89× | 2.12 → 2.32× |
| Spawn: 100 awaits in a row | 0.59 → 0.59× | 0.45 → 0.54× | 0.34 → 0.34× | 0.26 → 0.31× |
| Chain: 10 dependent tasks | 10.77 → 12.05× | 15.66 → 21.26× | 83.41 → 93.34× | 121.30 → 164.66× |
| Waterfall: 5 requests in one task | 4.29 → 4.30× | 3.18 → 3.76× | 0.86 → 0.87× | 0.64 → 0.76× |
| Fan-in: await 10 tasks | 12.20 → 12.64× | 17.74 → 18.60× | 11.30 → 11.71× | 16.43 → 17.23× |
| Fan-out: 1 task, 50 readers | 0.85 → 0.95× | 3.20 → 4.08× | 0.09 → 0.11× | 0.35 → 0.45× |
| Diamond: 2 async branches | 6.15 → 6.50× | 9.07 → 10.95× | 16.35 → 17.28× | 24.11 → 29.10× |
| Typeahead: 10 keystrokes, last wins | 40.63 → 41.81× | 26.53 → 28.29× | 41.23 → 42.43× | 26.92 → 28.70× |
| Dashboard: 20 widgets reload | 5.98 → 6.22× | 15.01 → 17.28× | 0.88 → 0.92× | 2.22 → 2.56× |
| Mount: 100 rows load, then unmount | 3.73 → 4.19× | 13.98 → 16.09× | 1.11 → 1.25× | 4.17 → 4.80× |
| Errors: every other load fails | 4.59 → 4.61× | 2.86 → 3.11× | 0.98 → 0.98× | 0.61 → 0.66× |
| **Geometric mean** | **4.68 → 4.89×** | **6.71 → 7.79×** | **2.28 → 2.38×** | **3.27 → 3.80×** |

What the numbers say:
- **The callback paths gained the most** (−14% geometric mean), as expected: W1, W3, S1, S3, O1 and the cold-globals steps all sit on them.
- **The promise path barely moves where a guarded await dominates:** 100 awaits, waterfall, errors. The guard itself (`guardAwait`, plus `holdStep` in a spawn) is untouched by these proposals.
- **Reflex still wins:**
  - 100 awaits: about 3×, because its awaits are bare and unguarded.
  - The waterfall.
  - Fan-out: its effects read committed values synchronously.
  - Errors, against callbacks.

  That's where `holdStep` (Part E) is the next target.
- **The run's absolute times are about 25% lower than the first `bench/async` run.** Load on the machine differed, and ratios within one run are what count.

## Merging

The diffs are in the scratchpad, `/private/tmp/claude-501/-Users-visj-Projects-anod/71532662-6366-43f2-8f38-cef0927f8ea5/scratchpad/`. That folder is temporary, so apply them or copy them out soon.

| File | What it is |
|---|---|
| `async-merged.diff` | All five areas against the current `src/internal.js` |
| `async-a/area.diff` | Context methods and resources (R) |
| `merge/b-own.diff` | Awaiting (W). Use this one, not `async-b/area.diff`: that one was taken against the file after H1 landed mid-run, and 26 of its 41 hunks undo H1. |
| `async-c/area.diff` | Settling, steps, channels (S) |
| `async-d/area.diff` | Ownership, teardown, shields (O) |
| `async-e/area.diff` | Errors (E) |

Things to watch when merging:
- **The `countOff` conflict with cold-globals:** step 2's `node._flag &= ~FLAG_HOLD;` goes right after the `unlist(SHIELDS, node)` check in O1's rewritten `countOff`.
- **Flag bits:** W2 takes bit 24, and cold-globals takes 12 and 21. Only bit 26 stays free.
- **Suggested order:**
  1. Part A (bugs).
  2. Parts B and D (cold).
  3. cold-globals.
  4. Part C (hot) last, after a `run.js` comparison on two rounds, bound and unbound.
