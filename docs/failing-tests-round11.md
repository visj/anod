# Break-it round 11 (2026-11-30)

Round 11 targeted the code written since round 10's fixes (9548714). That is most of the engine:
callbacks only, channels and posts, the async queue rewrite (LATERS, STEPS/GUARD_STEPS, waiter
lists, ArrayWait reuse), bound tasks that wait, the core/async split, cursor dependency tracking,
the bounded notify walks, the write payload queue, `touch(compute, fn)`, Scope, Subscribe and
tree-scoped fatals. anod/dom and anod/vdom were out of scope.

Six hunters each took one area and pinned what they found as failing tests: waits, posts, graph,
writes, lifecycle and contexts. Three skeptics then re-ran every finding alone, ten times or more
for async ones and under Node too, and read the guide passage in context. They grepped the tests
and earlier rounds for a pinned decision, and tried the fixes together on scratch copies. Each
failing test carries the hunter's `VERDICT` and the skeptic's `SKEPTIC` line in its JSDoc.

Tests are in `test/round11/`:

- **Hand-written:** `{waits,posts,graph,writes,lifecycle,contexts}.test.ts`.
- **Fuzzers:**
  - `graph-fuzz`: dynamic dependencies, and deep graphs checked against shallow ones.
  - `writes-fuzz`: values, updaters and touches in every kind of tick.
  - `waits-fuzz`: array waits.
  - `lifecycle-fuzz`: ownership, teardown, shields, fatal, scopes and error routing.

On master, `test/round11` gives 44 pass and 65 fail. `bun test test/*.test.ts` stays at 2064 pass.

**Overall.** The sync engine's new internals held up: cursor tracking, the walks past
NOTIFY_DEPTH, the payload queue's order and the dynamic-graph model checks. Two fuzzers ran clean
(graph-fuzz up to 30× its budget, writes-fuzz at 3000 seeds), and they're kept as regression
guards.

The bugs sit where two mechanisms meet, all on cold paths:

- array waits against settles and disposal;
- the flush's runaway stop against queued steps;
- posts against plain writes and guards;
- fatal and teardown against scopes;
- a step's failure against its own writes.

There are 28 confirmed bugs, 6 decisions and 3 doc fixes. None of the fixes touches the sync hot
path. lifecycle-fuzz and waits-fuzz found real bugs; every failure category of both maps to a
filed finding.

**All fixes together.** The fixes are saved in `docs/round11-fixes/`, and patch with `patch -p0`
from the repo root:

- `waits-runaway.diff`: H1 and the runaway fix. It contains `runaway-only.diff`, so apply one or
  the other, not both.
- `posts-writes.diff`: H2 and H4.
- `lifecycle-contexts.diff`: H5 and H6, with the owner-side scope list.

Applied in that order on one copy:

- `bun test test/*.test.ts` gives 2064 pass, 0 fail.
- `test/round11` gives 103 pass and 6 fail. The 6 are the decision and doc tests H1-8, H2-5,
  H2-6, H4-5, H6-7 and H6-8.
- tsc is clean.

One hunk of `posts-writes.diff` doesn't apply after `waits-runaway.diff`: the
`GUARD_REFRESH = false;` reset in flush's runaway branch, which the runaway fix rewrote. Add it
by hand into `stopSteps`'s drop-everything path. Separately, S3 ran the H5 and H6 fixes on dist,
closure, the dev build and anod/dom: green.

## Confirmed bugs (28)

Severity: **high** is a hang, data loss, a silently lost error or a crash in plausible code.

### Waits (H1)

| # | Test | What happens | Cause | Fix | Sev |
|---|---|---|---|---|---|
| H1-1 | waits: soft shield, "runs its step when the task re-runs to a value at once…" (2) | A task or spawn under a soft `c.shield()` that waits on a task re-running to an immediate value loads forever. async.md: the run settles, then runs again. | `waitOf` (`_async.js:2896`) drops the wait of a stale sub unless SHIELD or DISPOSING. `_update` never re-runs a node that is SOFT and LOADING. | Add `FLAG_SOFT` to the mask. Hard shields are unchanged. | high |
| H1-2 | waits: "the array waiter gets the disposal's PANIC…" | `batch(dispose(t); set(x))`: the array waiter `[x, t]` fails with ILLEGAL_READ, while a single waiter gets "Awaited task was disposed". The guide says every waiter gets the same value. | The rejections queue behind `commitTask(x)`, and the rescan's `pullTask` throws. | In `scanArray`, a disposed task whose slot is still bound blocks the scan. | low |
| H1-3 | waits: "a settled member's disposal rejects…", "a settled member reloads as soon as its dep changes…" | An array wait blocked only on thenables waits on none of its tasks. A disposal tells it nothing, and a member doesn't reload until the thenable answers, against round 9's B3 rule. | `suspendArray`/`scanWait` call `bindWait` only when `blocked !== -1`. | Bind whenever the wait goes on. | med |
| H1-4 | waits: "runs again when a write changes that task while the array waits on another" | A spawn reads settled `t`, then waits on `[x, t]`. After `c.set(t, 2)` it never runs again, and its step pairs the fn's read (1) with the snapshot's 2. | `commitTask` → `settleNotify(t, !changed)`: `waitOf` unmarks it as a waiter, so it is never notified. | Pass "was not loading" from `commitTask` so `waitOf` keeps those marked. | low |
| H1-5 | waits: "lets go of the tasks it waited on" (describeSrc) | An ended array wait keeps its tasks (disposed ones too) and results until the node's next array wait. A leak. | `clearFiber` (`:3537`) never clears the `ArrayWait`. | Clear `_tasks`/`_results` there. | low |
| H1-7 | waits: "onReject gets Cycle detected at the suspend…" | A cycle through an array (`[x, b]`, with `b` waiting on the waiter) is reported only once `x` settles, and never if `x` hangs. async.md: the suspend that closes the cycle throws, "the same goes for an array". | `bindWait` binds the tasks after the blocked one without `waitsOn`. | Check `waitsOn` for those and end with CYCLE. | low |

### The runaway stop (H3)

| # | Test | What happens | Cause | Fix | Sev |
|---|---|---|---|---|---|
| H3-1 (= H1-6) | graph: "a runaway in the same tick leaves an unrelated task with a ready step loading for good", "a step that loops on itself is stopped…" (added by S1); waits: "the task still settles" | When an effect runs away, an unrelated task whose step was queued behind its writes stays loading forever. A step that loops on itself also stays loading instead of failing. | The runaway branch of `flush()` (`_core.js:5277-5279`) resets STEPS and GUARD_STEPS. The deliveries stay held on the fibers. | S1's bounded fix (`runaway-only.diff`). On the first stop of a flush, cut-off steps fail with "Cycle detected" (basics.md) and LATERS is posted again; a second stop drops everything, as today. H3's proposal, resetting the counter at every stop, **hangs**. | med |

### Posts (H2)

| # | Test | What happens | Cause | Fix | Sev |
|---|---|---|---|---|---|
| H2-1 | posts: "rejecting while it waits behind an older post is no unhandled rejection…", "fn throws after suspend(thenable)…" | A thenable passed to a post's `c.suspend()` has no handler until its turn. If it rejects while an older post is in flight, Node exits with code 1 before `onReject` runs. | `PostProto.suspend` (`_async.js:1395`) only stores it; `sendPost` attaches the handlers in turn. | `quiet(request)` when it is a thenable. | high |
| H2-2 | posts: "c.suspend(request, undefined, onReject) in a post" (2) | With `onResolve` left out, `onReject` is ignored and the post fails. The types allow the call, and a spawn honours it. | `deliverPost` ends the post whenever `onResolve === null`. | Branch on the callback actually called. | med |
| H2-3 | posts: "an updater that throws while the channel holds an error" (2) | A throwing updater writes nothing but ends the channel's error, and only when some post is in flight. §10 rules out such two-mode behaviour. | `commitTask`/`guess` clear FLAG_ERROR before `refold`. | Fold first; end the error only if the entry isn't `keep`. | low |
| H2-4 | posts: "a plain write made before a post starts, in the same tick" (3) | `c.set(ch, 5)` then `c.post(ch, …9)` in one batch shows 5, and updaters apply out of order. With no request, the post's write is lost for good. | `enterPost` takes its place in the log when `c.post()` runs; the earlier plain write takes its place only when it commits. | S2's simpler fix: queue `enterPost` with `later()`, so every place is taken in the order made (`leavePost` and `NO_WRITES` go). | high |
| H2-7 | posts: "a post made in a guard whose request answers at once" (2) | Its answer or rollback lands while the guard is still active, so the writer never sees the answer or the error. posts-and-guards.md: they "land later, unguarded". | `landGuard` keeps GUARD set while LATERS drains. | Defer a guarded `sendPost`, and a failing `settlePost`, to a guard step (time -1). S2's version is complete; the hunter's missed a post that fails synchronously. | med |

### Writes (H4)

| # | Test | What happens | Cause | Fix | Sev |
|---|---|---|---|---|---|
| H4-1 | writes: "a touch queued after a write to a task or a channel" (3) | `c.set(t, x); c.touch(t, fn)` in one tick: `fn` changes the old value, which the write then replaces. The in-place change is lost. §10 promises order among a task's writes. | `clockTouch` queues on SENDERS; task and channel writes go through `later()`. | Route a busy touch of an async node through `later()`. | med |
| H4-2 | writes: "c.touch(task, fn) on a failed task" | `fn` gets the Defect at idle, but the value from before the failure in a batch. | `clockTouch`'s idle branch uses `_peek()`; `poke` unwraps the Fault. | Unwrap at idle too. | low |
| H4-3 | writes: "c.refresh() of the writer from its own guard fn" | The refresh is dropped silently, even when `fn` writes nothing. graph.md says a queued refresh runs. This has the same root as round 10's B3: the guard borrows FLAG_STALE. | `landGuard` marks the writer STALE; `markStale` then wakes nothing, and `unguard` clears it. | `markStale` records a refresh of `GUARD`; `unguard` re-marks after clearing. Filed as a DECISION; S2 upgraded it. | low |

### Lifecycle (H5)

| # | Test | What happens | Cause | Fix | Sev |
|---|---|---|---|---|---|
| H5-2 | lifecycle: "a fatal from the creator's handler…", "…from a cleanup of the failed child's teardown" | A `c.fatal()` from a handler or a cleanup during a child's first run doesn't unwind the creator, which goes on making children in the dead tree. `c.recover(err => c.fatal(err))` is the guide's own escalation pattern. | `runStart` (`_core.js:4953`) rethrows UNWIND only when `error === UNWIND`. | `if (runsIn(killedTop(creator))) throw UNWIND` for any error. | med |
| H5-3 | lifecycle: "its cleanups run, and its effect stops" | A scope whose fn is cut short by `c.fatal()` is never disposed, and its effects keep running. | `startScope` skips disposal on UNWIND, and nothing else reaches the scope. | Owner-side scope list, below. | med |
| H5-4 | lifecycle: "the tree walks skip scopes" (3) | A scope's effect runs after a fatal elsewhere in its tree; a disposal waiting on a hard shield doesn't freeze a scope's nodes; a creator inside a scope goes on after its child's fatal. | `sweepTree` and `runsIn` walk `_owned` only, and scopes are never in it. `runsIn`'s comment records the gap, but 1d04ec7 and the guide's "frozen" promise otherwise. | **Not** the hunter's LIVE_SCOPES list: disposing 50k scopes went from 2.7 ms to 131 ms. S3's owner-side list (`_scopes` on Root/Effect, `_slot` on Scope) has no slowdown, and the owner's teardown disposing what is left in it also covers H5-3 and H5-6. | med |
| H5-5 | lifecycle: "dispose(owner) whose child's cleanup calls c.fatal(): the whole tree ends" | A fatal in the cleanup of a node torn down with its owner ends only that subtree. The caller gets a Fatal, but the root runs on. | `killTree` stops at an owner that is mid-teardown (DISPOSED is set before its children go). | Keep climbing through DISPOSED and CLEANING owners. | med |
| H5-6 | lifecycle: "once the shielded run ends, the scope and its spawn are torn down" | A scope whose fn throws while a hard shield under it is in flight is never torn down, not even by `dispose(true)`. makeScope's doc says "If fn throws, the scope is disposed". | `disposeNow` defers; `replay`/`forceShield` dispose only the top held node. | The owner-side list (H5-4). | low |
| H5-7 | lifecycle: "its error reaches its recover handler", "with no handler, the caller of resolve gets it" | A step that writes something its own node reads, then throws, loses the error: no handler and no caller sees it. The same code in a sync effect, or writing an unrelated signal, reaches them. | `relay` (`_async.js:3169`) queues the failure behind the writes; `settleIf` then sees the run as stale and drops it. | Queue only a success; settle a failure at once. | **high** |
| H5-8 | lifecycle: "an effect's: the cleanup runs at once…", "a spawn's, through the ending run's c…" | A cleanup or finalizer registered by a handler handling a re-run's teardown error joins the next run. This is round 10's B6 again, through the handler. | `clearRun` asks the handlers after `clearHooks` has cleared FLAG_CLEANING. | Keep CLEANING set while they run. S3: no conflict with round 10's D11, which was later settled as "never joins the next run". | low |

### Contexts (H6)

| # | Test | What happens | Cause | Fix | Sev |
|---|---|---|---|---|---|
| H6-1 | contexts: "an ended task's or spawn's c.batch() runs fn when anod is busy" | An ended context's `c.batch(fn)` runs `fn` inside another run, while its `c.set()` there throws ENDED. basics.md says it throws without running `fn`. | `ClockProto.batch` calls `nodeOf()` only at idle. | Call it always; keep `if (IDLE) ended(node)`. | low |
| H6-2 (= H5-1) | contexts: "a sync effect's and compute's cleanups get -1 from c.version()…" | On disposal, a sync node's cleanup gets -1 instead of its run's number. async.md: "A cleanup gets the number of the run it belongs to, whether a re-run or a disposal tears that run down". The competing "-1 when disposed" sentence describes the node after teardown. | `version()` checks FLAG_DISPOSED, which `_dispose` sets before the cleanups. | -1 only for DISPOSED without CLEANING. | low |
| H6-3 | contexts: "a sync effect's or compute's c.version() changes when its own guard lands" | A sync node's number changes when its guard lands, though it never ran again. The guide's `c.version() !== version` stale check then bails out wrongly. | `runOf()` reads `_time`, and `unguard()` moves it. | Allocate the fiber in `unguard()` when async is loaded. **anod/core alone still has the bug**, and needs a field of its own. | low |
| H6-4 | contexts: "c.refuse() and c.equal() called outside the run…" (3) | From a listener, `refuse()` makes a loading task settle as a Refuse of its loaded value. On an idle compute, `is(Error)` turns true with no error. `equal()` in a cleanup hides the next run's value. | No `isActive` check, unlike `suspend()`. | Throw INACTIVE. A no-op would hide the misuse; S3 recommends the throw. | low |
| H6-5 | contexts: "c.suspend() through an ended context leaves a rejecting promise unhandled" | An ended context's `c.suspend(promise)` attaches nothing, so a rejection is unhandled and Node exits. It has the same shape as H2-1. | The early return in `suspend()` (`_async.js:1953`). | `quiet()` the source and each thenable in an array. | low |
| H6-6 | contexts: "in the minified and closure builds, a plain object with a short key is taken for a node" | In dist and dist/dev, `{t: 1}`, and in closure, `{h: 1}`, passed to `c.suspend` fails the run with a TypeError. src is fine, and the types allow the value. | `isNode()` checks `value._flag !== void 0`, and the builds rename `_flag`. | `instanceof Compute \|\| Signal \|\| Effect`. Green on all builds; core-only never reaches it. | low |

## Decisions for you (6)

| # | Test | The question | Recommended |
|---|---|---|---|
| H3-2 | graph: "a task write left by a runaway lands at the next, unrelated, task write", "…a resolve called in a runaway's last pass…" | A runaway drops queued signal writes but keeps task writes and settles on LATERS, which then land only at the next unrelated task write. bugs/06 calls that "the worst option"; LATER's comment keeps them on purpose. | Take S1's runaway fix: LATERS land before the flush returns, and both tests pass. Open: should a task write from the last pass land while that pass's signal writes are dropped? |
| H2-5 | posts: "an unrelated post's failure takes back a plain touch's change" | `c.touch(ch, fn)` while a post is in flight changes the shown guess in place, so the post's failure refolds and loses it. A touch also never ends the channel's error. | Refuse `touch(ch, fn)` while posts are in the log, as a post's own touch fn is refused, or document it. Decide the error question with it. |
| H2-6 | posts: "it runs its fn once per value…" | A post confirming its guess reloads a task bound to the channel with the same value, so a second identical request goes out. | Keep. async.md says task readers run again "even to an equal value", and a channel is a task. Flip the test. |
| H4-4 | writes: "a lazy writer that is pending when its guard lands" | A pending lazy writer whose deps turn out unchanged is run again by its own guard. | Already decided: round 10's D9 "keep". The hunter's fix in `posts-writes.diff` (the `unchanged(node)` branch in `landGuard`) **reverses D9**: drop that hunk if D9 stands, and flip the test. |
| H6-7 | contexts (dev build): "an abort listener's write through the global c throws only when the abort happens under another run" | The same abort listener works at idle but throws INSIDE when a reader's run pulls the node into a re-run. Production writes either way. | Treat an abort listener as outside code: save and clear RUNS and CALLS around `abort()`, as `_dev.js` already exempts subscription fns and setups. |
| H6-8 | contexts: "a disposed effect's or root's c.fatal() from a listener throws a FATAL, not ENDED" | Its other writers throw ENDED. | Already decided: `error-model.test.ts:1404` (02a33e3) pins the Fatal. Keep it, add a line to async.md's ended-context list, and flip the test. |

## Docs that are wrong (3)

- **H1-8**, waits: "5000 tasks settle when the head's setup resolves". A chain of tasks, each
  waiting on the one before, settled from a setup's `resolve` or a promise overflows the stack:
  - about 740 links in Node, about 2,700 in Bun;
  - the resolver gets a Defect holding the RangeError, and the tail stays loading with no error;
  - settled by `c.set(head)` the chain passes 100,000.

  Add it to notes.md's Limitations, or queue nested settles from `relay`. Flip or delete the test
  with the choice.
- **H4-5**, writes: "a write to a task lands after the tick's later writes". basics.md says
  "Each write lands on its own, in the order they were made". Task and channel writes land after
  the tick's other writes by design (§10, the `later()` comment). basics.md needs that exception.
- **notes.md Limitations is out of date** (S1). It says a compute chain overflows at about 3,500
  under V8 and 20,000 under Bun; a 100,000-deep chain wrote and read fine in both, since the
  iterative walks past NOTIFY_DEPTH.

## Shared causes

- H1-6 = H3-1, and H5-1 = H6-2.
- H5-3, H5-4 and H5-6 have one cause: an owner doesn't know its scopes.
- H2-1 and H6-5 have one shape: a thenable that anod stores or ignores without a handler.
- H4-1 and H4-5 share a mechanism (LATERS) but are different verdicts. H2-4 has its own cause.

## Leads not filed

- **Runaway cascades:**
  - A finite but long cleanup→dispose cascade (100,000 rounds or more) leaves nodes undisposed.
  - The `cycle` counter is shared across loops, so a legitimate finite step loop of more than
    100,000 turns is reported as a cycle.
  - STEPS collects dead entries during a runaway: 200,002 in S1's contrived loop. This happens on
    master too.
- **Calls through a listener:**
  - `c.loading()` with no argument from a listener returns a value instead of throwing INACTIVE.
  - `c.shield()` from a listener applies to a parked run in flight.
  - A post's `c.suspend()` after an `await` inside an async fn throws INACTIVE, where an ended
    task's gives a wait that never resumes.
- **Hooks and fatal:**
  - A finalizer registered inside a finalizer is held until the next teardown.
  - A disposed root's or effect's `c.compute()` throws ILLEGAL_READ, not ENDED.
  - After a caught `c.fatal()`, nodes created in the ended tree run once. `own()`'s comment says
    this is deliberate.
- **Steps:** a callback step resolved from inside another node's running fn runs synchronously in
  that fn, while the no-callback form queues. The guide is silent.
- **H2-1's fix** calls `then` early. A custom thenable that allows one subscriber could misbehave;
  native promises are fine.
- **Edge cases with no reproduction yet:**
  - `touch(x)` on a swept (DISPOSING) compute notifies, while `touch(x, fn)` and `set` are silent
    (`_core.js:2192`).
  - `suspendArray`'s "a pull in the bind ended the wait" (`_async.js:2182`) still has no test.
  - A subscription bound to a disposed compute does nothing until refreshed. The guide is silent.

## Notes on the tests

- graph-fuzz's deep-vs-shallow test compares the order effects run in, which the guide never
  promises. It pins an implementation intent.
- waits-fuzz checks that each slot holds the task's current value, slightly stronger than "a
  snapshot that was consistent at some point". The array paragraph backs it, and no failure rests
  on it alone.
- lifecycle-fuzz is `@ts-nocheck`, with 54 `any`s, and keeps contexts as node handles (a
  file-level oxlint disable). The other files type-check and lint clean. Retype it before it joins
  the regular suite.

## After you decide

1. Pick the decisions above, then apply the three diffs, dropping the H4-4 hunk if D9 stands.
2. Flip the decision and doc tests to pin what you chose.
3. Move the tests into the topic files they belong to, as was done for round 10. Keep the
   fuzzers as files of their own.
4. Delete `test/round11/` and `docs/round11-fixes/`.

Until then, `bun test` is red on purpose; `bun test test/*.test.ts` runs the clean suite.
