# Break-it round 9 (2026-11-24)

Round 9 tested anod's promises to its users, not its internals. The sources were the README intro (async without races, tracking that survives `await`, errors and lifecycles you can reason about), `docs/1.0-api.md` and the scenarios in `docs/reference/`. Five hunters each took one angle: sync, async, errors and lifecycles, symmetry, and real applications. Three verifiers then tried to disprove every BUG and UNCLEAR finding. They re-ran each test with 20+ ticks, checked the quoted doc in context, searched the design docs, git log and pinned tests for a decision, and found the root cause.

Tests: `test/round9/{sync,async,errors-lifecycle,symmetry,scenarios}.test.js`. 29 fail, 10 pass. The passing ones sit under "uncovered guarantees (passing)" and pin README guarantees the main suite lacked. Each failing test has its verdict and reasoning in the JSDoc above it.

Overall, the engine held up well. Glitch freedom, lazy pull, stale-result dropping, controllers, tracking after `await`, `c.shield()`, teardown order, exactly-once cleanups, error identity, and growth over 1,000-iteration sessions found nothing. What's left: 4 confirmed bugs, all on cold paths. 7 decisions for you. And a README that no longer matches the snapshot model.

## Status (2026-11-25)

The README was rewritten for the snapshot model, so the DOC tests now pin what it says: a signal has no `set()`, the counter loop, the dropped write guard, updaters at the call, finalizers before handlers, and the narrower Limitations sentence (the last two README sentences were fixed with this update). The verifiers' duplicates were deleted, and so was the interceptor test (same dropped guard). B2 and U4 were superseded by the task-write decision of 2026-11-25 and flipped to pin it. Fixed since: **B1** (startRoot disposes the root when its tick's flush throws), **B3** (an array await is a waiter of every task in it while it is live, so a settled one reloads at once), and **U3**, decided: a held child whose owner moved on is a stale run, so its error goes to its own handlers and no further, and is dropped if they decline it. **U2**, decided: a lazy task whose run goes stale while loading has its request aborted in the drain (`abortStale`); a pending notice still leaves it alone. The autosave finding was removed: an effect that posts to a task and reads its state in one run is a loop of its own making; the bound-effect pattern that replaces it is pinned. Still failing, 1 test:

- **B4**: the confirmed bug below, to be discussed with a context object per activation.
- Not a failing test, but open: a task updater that throws in a continuation is an unhandled rejection, even when the spawn's root has a recover handler (pinned in symmetry).

## Confirmed bugs (4)

| # | Test | What happens | Root cause | Hot path |
|---|---|---|---|---|
| B1 | errors-lifecycle: "a root fn whose write fails a child unhandled: root() throws and the tree is torn down", and "a finalizer error that makes root() throw" | `root()` throws an error from its fn's tick but leaves the tree alive. The caller never gets the handle, the root's cleanup never runs, and its effects keep running on later writes. When the fn itself throws, or a child fails at creation, the tree is torn down, as `test/root.test.js` pins. | `startRoot`, idle branch: only a throw from `fn` disposes; a throw from the `flush()` after it doesn't. Tried on a scratch copy: wrapping that flush to dispose and rethrow passes both tests and changes nothing in `test/*.test.js`. | No |
| B2 | symmetry: "c.set(resource, updater) at idle whose updater throws throws its own value, as for a signal" | Throws a PANIC Defect. `c.set(signal, …)`, `r.set(updater, fn)` and `c.set(r, updater, fn)` all throw the raw value, as the README says ("An updater that throws at idle … throws its own value"). | `clockSet`, idle resource branch: `transact(writeResource, …)` runs the updater inside the transaction. `ResourceProto.set`'s save branch already resolves it first (docs/failing-tests.md 2.4). Fix: `transact(writeResource, sender, resolveStart(sender, value))`, checked on a scratch copy. | No |
| B3 | scenarios: "switching user while a joined page waits on one of its two queries starts both requests at once" | `c.suspend([user, posts])` where posts already answered and user is still loading. On the next id change, only user is requested; posts is requested once user answers, so the requests run one after the other. The value is right; the requests are serialized. README: "Array: awaits multiple tasks, resources and promises concurrently." | `waitArray`: `bind()` runs only from `onSettle`. A settled member is unbound, and `settleNotify` clears its FLAG_WAITER while the blocked spawn isn't its sub yet, so it goes lazy. Fix: keep a settled member eager while the await is live. | No |
| B4 | scenarios: "a message handler writing through its spawn's c while the spawn waits reads its write back" | A listener a spawn registered writes through the spawn's `c` while the spawn waits in `c.suspend()`. The write lands two microtasks later, so the handler reads it back stale. `sp.refresh()`, `sp.dispose()` and the global `c.set()` from the same handler are immediate. Snapshot-plan rule 1 and 1.0-api §2: a handler at idle writes at once. | `contextSet`: `IDLE && isActive(this)` is true for any LOADING node, so the write is queued as a step's write. Fix: a "waiting at a suspend" bit set by `c.suspend()` and cleared at delivery, tested only in the IDLE branch. | No |

## Decisions for you (7)

| # | Test(s) | The inconsistency | Options | Recommended |
|---|---|---|---|---|
| U1 | async: "a spawn disposed during a plain await fails the version check" (and scenarios' recipe test) | Disposal doesn't move `c.version()`, so the README's manual stale check lets an unmounted spawn's body run `processData()`. README defines version as growing "every time the node re-runs", but the recipe's own comment calls disposal an invalidation. | (a) `version()` stops matching once the node is disposed and not shielded: one branch in `version()`, cold. (b) `c.version()` throws on a disposed node. (c) Docs only. | **Done 2026-11-24:** `version()` returns -1 on a disposed node |
| U2 | async: "a loading task with no readers aborts its request when its dep changes" | A lazy loading task with no readers drops its late result when its dep changes (`isCurrent`), but its controller stays live until the next read or a disposal, so the request leaks. The intro promises "its AbortController is aborted". | (a) Abort a loading task when it is marked STALE: add FLAG_LOADING to the mask that queues it, then abort without re-running. This is a mask on the propagation path with no extra work; the rest is cold. (b) Narrow the intro. | (a) for a direct dep, plus (b)'s wording for indirect deps, which are only known dead at settle |
| U3 | errors-lifecycle: "a held child's error after an unmount in the window reaches the root's handler", "a held child of an owner's old run does not fail into the owner's new run's handler" | A continuation the guard let through runs after its owner was torn down or re-ran (decided in 9d0eebf). Its error then goes either nowhere (unhandled rejection), or to the handler the owner registered in its **new** run, an error landing in the wrong handler. | (a) If the owner moved on since the child's run began, skip the owner's handlers: the child's own handlers, then unhandled. (b) Document the current routing. | (a), one rule for both tests; cold (`endRun`/`bubble`) |
| U4 | symmetry: "in a continuation, c.set(resource, updater) whose updater throws throws to the caller, as for a signal" | In a step, a resource's updater runs at the drain, and its throw becomes an unhandled rejection. A signal's runs at the call, so the step catches the raw value. Snapshot rule 3 moved only signals' updaters to the call. | (a) Run a resource's updater at the call too, against its last queued value. (b) Keep it and document it, or route the error to the writer's owners. | (a); this also settles the matching DOC row below |
| U5 | symmetry: "await c.suspend(promise) rejects with a Defect, as an array await and onReject do" | A single `await` gets the raw reason; `[p]` and `onReject` get a PANIC Defect. No test pins either shape. | (a) Wrap in `guardAwait`, giving one shape everywhere. (b) Keep it raw and document it in README §Promise. | **Done 2026-11-24:** (a); a save's `c.suspend(p)` still returns the raw promise |
| U6 | symmetry: "a task re-run after a failure gets its last good value as prev" (and scenarios' accumulating list) | A task, like a compute, gets the Defect as `prev` after a failed run; a loader gets the server value. An accumulating list (`prev.concat`) is lost on retry. | (a) `prev` is the last good value: a new field or a branch in `ComputeProto._update`, **hot path**. (b) Document that `prev` is the Defect, and why a loader differs. | **Done 2026-11-24:** (a) without a new field: a failed node holds a `Fault { _err, _val }` in `_value`, and `_update` takes `prev` from it. A resource's `_fault` folded into a Fault in `_svalue`. |
| U7 | scenarios: "a submit that starts a save and then awaits the resource waits for that save" | `c.set(r, v, save); await c.suspend(r)` before the run's first await resumes at once with the old value; after any await the same two lines wait for the save. This follows the snapshot rules, but depends on where the first await is. | (a) Document that a run's own write is seen after its first suspend at the earliest. (b) `c.suspend(r)` waits for a save queued by the same run. | **Decided 2026-11-24: not supported.** The run already has the value it wrote; to wait for the server, await the save's own promise. Test removed. |

## Docs that are wrong (DOC)

**The README predates the snapshot refactor** (7b7970e). snapshot-plan step 7 plans this rewrite. A user copying the README today gets a TypeError, an update that never lands, or an extra run.
- `signal.set()` no longer exists. The Quick example, Signal, Compute, Effect, Batching, Task, Spawn, `c.suspend()`, `c.controller()` and `c.shield()` examples all throw. Tests: sync "a signal can be written with signal.set()" (the async and symmetry copies point to it).
- §Effect's counter loop: writes in a root's fn wait until it returns, so it prints twice and ends at 1, not 10.
- §Contextual writes promises a write guard that was dropped. The interceptor example now saves its own rollback, and an autosave that reads `c.pending(doc)` saves twice. Tests: sync "a correction written back…", plus scenarios' interceptor and autosave tests.
- Updater timing: README §Batching says "runs at drain time", which is now true only for resources. The types' `Writer` comment says "runs at once", which is true only for signals. U4 would make both say "at the call".

**Others:**
- §c.finalize() says recover and finalize "behave just like a try/catch/finally clause", but finalizers run first (pinned in `test/error-async.test.js`). Say so, or drop the comparison.
- §Limitations says "Reading a deep chain is iterative and has no such limit". That's only true when the chain is merely pending. When every link is stale itself (each also reads a shared signal), reading recurses through each fn and overflows at about 7,000 deep in Bun and about 2,000 in Node. Making it iterative would mean a hot-path change that pulls deps before the fn runs, so narrow the sentence instead.
- A loader's or save's `c.suspend()` takes only a promise or a setup fn: no task, no `onResolve`/`onReject`. That's deliberate (source comments, `ResourceContext` type), but README §Await says "the same holds for a resource's loader and for a save".
- §c.suspend(): an owner's cleanups can run before a held child's teardown (decided in 9d0eebf), which bends §c.cleanup()'s "teardown always runs in the same order". Worth one sentence.
- Types, checked with tsc and recorded in the symmetry file's header:
  - `await c.suspend([signal])` is typed as the Signal object, but returns its value.
  - A lone `c.suspend(signal)` is a type error but works.
  - Bound task, effect and spawn accept `args` at runtime, but their overloads don't.
  - §c.equal's `c.compute((c, prev) => …, null)` doesn't compile under strict.
- `flush` is still exported, against 1.0-api §6.

## Removed by verification (7)

- **Loader `c.set(signal)`, get/peek/touch on every context, generator tasks:** planned 1.0 work, not built yet.
- **Waiting on a disposed task, raw through await and a Defect through onReject:** reading a disposed node is misuse, and the split matches README's "Cycle detected" note.
- **A disposed spawn's continuation writing through `c`:** 1.0-api §2 makes it a plain write, and the README refuses only reads and child creation.
- **A reader of a disposed shared task not being told:** pinned by `test/dispose.test.js` ("a disposed compute no longer notifies its readers").
- **The root's cleanup running before a held child's teardown:** decided in 9d0eebf and pinned by `test/lifecycle-shield.test.js`.

## After you decide

Fix B1–B4 and whichever U options you pick. Then move the round 9 tests into the regular suites (dropping the duplicates the verifiers marked) and delete `test/round9/`. Until then, `bun test` is red on purpose; `bun test test/*.test.js` runs the clean suite.
