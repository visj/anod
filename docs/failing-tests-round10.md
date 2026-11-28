# Break-it round 10 (2026-11-26)

Round 10 ran in two phases. First, an analysis of where bugs were likely:
the code added since round 9 (generator runs, guarded writes, writable
tasks and posts, a context per activation, the last refactor) and the
boundary where async steps run sync code. The sync core, fuzzed clean for
nine rounds, was left out. Then six hunters took one area each, and three
skeptics tried to kill every finding: they reproduced each one alone,
checked it against the README, the guide and the code comments, and tried
the proposed fixes on a copy of the repo against the full suite.

Tests: `test/round10/{boundary,guard,generators,contexts,posts,async-runtime}.test.js`.
49 fail, 82 pass. Each failing test carries the hunter's `VERDICT` and the
skeptic's `SKEPTIC` line in its JSDoc. The passing ones pin promises that
nothing tested before.

Overall: the last refactor (4b7dc44) held up; none of the findings comes
from it. Most bugs need two things to coincide, and all are on cold paths.
14 confirmed bugs, 13 decisions.

## Status (fix/round10)

Fixed: B1, B4–B14. All four suites
are green apart from the open items; dist gzip went from 14,450 to 14,653
(B1 is ~150 of that).

- B11's `dispose(true)` form: `dispose()` took the forced path only when
  the node itself had `FLAG_SHIELD | FLAG_HOLD`, so a root whose child was
  held fell back to a plain disposal that waited for the hold. Every
  `dispose(true)` now goes through `forceDispose`. The fatal form:
  `isStep()` throws ENDED for a swept node in a killed tree.
- B1 changed one pinned test (async-guard, "a stale compute pulled after
  an await…"): the compute's write now lands when the step ends.

- B10: the root cause was an exemption in `suspend()`: in a callback
  step, a suspend without callbacks neither checked nor set
  `FLAG_SUSPEND`, because `runStep` read that bit as "the callback made
  its next step with callbacks". Now it sets `FLAG_SUSPEND` and clears
  `FLAG_CALLBACK` (it waits as after an await), and `runStep` tells a
  callback step by both bits (`isHolding`). One suspend per fn or
  callback, always: `yield c.suspend(p)` and `c.suspend(c.suspend(p), cb)`
  throw SUSPEND_TWICE. Two pinned tests in suspend-step.test.js that made
  a second suspend in one callback now expect the throw. 0 bytes.

- B14: when an owner's teardown (re-run or disposal) defers a held
  child's disposal, `EffectProto._dispose` marks the child `FLAG_FAILED`
  (the owner is `FLAG_CLEANING` then), so `disposeHeld` hands its
  teardown error to the caller, an unhandled rejection, as a stale run's
  error goes nowhere else. A direct `dispose()` of a held node still
  raises to its owner.

- D1: `holdStep()` drops the continuation of a task that is stale and
  not swept or shielded (no reader re-ran it): it never resumes.
- D6 tried and reverted: on a post, a write while parked at its request
  is how the request's answer handler writes the server's answer, which
  must land with the settle (post.test.js, "the server's answer and the
  settle reach a reader in one run"). A stray listener's write can't be
  told from it.

- D11: `addHook()` runs a hook at once when its node is `FLAG_CLEANING`
  (teardown or abort), on a re-run too: it never joins the next run. The
  B6 helper `hookOf` is gone. Two pinned tests flipped (cleanup-order,
  finalize). -7 bytes.

- D14, and the hole behind B14 (feat/implicit-shield, 2026-11-26): a
  continuation the guard lets through locks its owners, as `c.shield()`
  does: an effect from itself, a task from its owner, which a compute now
  knows (`_owner`, set in `addOwned`). A re-run or disposal of the node
  or an owner waits until the first stretch has run: the next suspend,
  the settle, or three microtasks after the guard (a raw await). Then the
  old run takes no further step. `dispose()` returns a promise that
  resolves after the teardown. Shields and holds share one lock list.
  Tests: test/implicit-shield.test.js, test/owner-dispose.test.js.

- D2 (2026-11-27): `refresh()` and `dispose()` moved to the context:
  `c.refresh(node?)` and `c.dispose(node?, force?)`, on every context and
  the global `c`. The node methods are gone (`is()` stays). In a step
  they go through `inStep`, so they land with the step's writes, and an
  ended context throws. `root()` in a step still opens a transaction of
  its own. Every caller moved by a TypeScript-AST codemod. +50 bytes.

- D12 (2026-11-28): the compute's and effect's `_update()` stamp `_time`
  and `_run` once the previous run's teardown is done (`stamp()`), so a
  cleanup's `c.version()` is its own run's, sync nodes included. A task's
  or a spawn's context keeps its activation's time (`_run`): its cleanup
  gets it on disposal too, and an ended context -1. A failed teardown
  carries runStart's declined mark to the new run (`failTeardown()`).

- D13 (2026-11-28): startGen's step takes a yielded WAIT as its input
  (`yield c.wait(x)` without the star), and clears `WAIT._input`. A
  finally that yields is cut off, as JS's IteratorClose does, and the
  teardown reports it as a cleanup's error (FINALLY_YIELD); the guide
  says a finally must not yield.

Open: D3–D5, D6 (keep, document?). D7 decided 2026-11-28: route to the live owners above (the post takes the owners above its owner when it starts, and lets them go when it settles). Superseded the same day by the channel redesign (`feat/channel`): a post has no owner, and its failure is the error of the channel it posts to.

**The guard, settled (2026-11-27, uncommitted on fix/guard-time):**
- **B2 fixed.** `_time` means what a node has seen its deps up to, and
  `unguard()` moves it to now. The activation moved to `Channel._run`,
  read through `runOf(node)`, which every continuation check uses.
- **B3 fixed.** A callback step that the guard's write resumes during its
  commit waits in `GUARD_STEPS` and runs after `unguard()`, as an await
  does.
- **D8 fixed by a redesign:** guards land on the flush, not a microtask.
  Once a flush has drained, each writer's guards land in turn, in a
  commit of their own, before the write that started the flush returns.
  A guard is dropped when its writer has run again since (`_time`
  recorded at `c.guard()`) or its task's or spawn's context has ended. A
  guard made in a guard fn joins it. At idle a guard lands at once; in a
  step, when the step's tick ends.
- **D9:** passes now (its guard lands before anything can leave the
  writer pending); the behaviour for a writer that is pending when its
  guard lands is kept.
- **D10:** the guide changed: fn reads through the writer's c, which on a
  waiting task or spawn tracks, as after an await. The test pins that.
- Also: `c.suspend()` in a compute or an effect throws; only tasks and
  spawns wait.

## Confirmed bugs (14)

| # | File: test | What happens | Cause | Fix (tried on a copy?) |
|---|---|---|---|---|
| B1 | boundary: "a step that reads a stale compute between two writes…", "…creates a child between two writes…", and the 12 "a step still reads its own write as the old value after X" | In an async fn's step, anything that opens a transaction (a pull of a stale compute through `c.get`/`c.peek`/`c.defer`/`c.loading`, creating a child, `c.post`, `c.refresh`) lands the step's queued writes in the middle of the step. Readers see half the change. basics.md: a step is one run, "nothing reads half of a change". | Only `contextSet`, `contextTouch` and `batchOn` wrap themselves in `inStep()`; the other Task/SpawnContext forwarders reach `transact()` at IDLE, whose trailing flush drains the held writes. A generator step doesn't tear (it runs inside anod's transaction). | Wrap the forwarders in `inStep(IDLE && isStep(node), …)`; `peek` needs its own check. Side effect: an effect created in a step runs when the step ends, as in a sync run. (not tried) |
| B2 | guard: "a no-op notice through a compute after the guard doesn't run the writer" | After a guard, a notice that changes nothing re-runs the writer. The guide's own save example saves twice. | `unguard()` refreshes the writer's compute deps, stamping their `_ctime` past the writer's `_time`. | In `unguard()`; bumping `_time` would change a task's `version()`. (not tried) |
| B3 | guard: "a callback step that the guarded write resumes writes as from elsewhere…", "a writer waiting through a callback on the task its guard writes resumes" | A callback step that resumes synchronously inside the guard's commit either has its write hidden from the writer, or (the writer's own step) is dropped: the writer stays loading for good. | The guard borrows `FLAG_STALE`; `isCurrent()` reads it as a dead run, the walk skips it, `unguard()` clears it. `await` resumes after `unguard()` and is fine. | A mark of its own for the guard, or teach relay/isCurrent the difference. (not tried) |
| B4 | guard: "a guard still lands when the writes its step queued before it fail" | When the step's queued writes, landed first, fail unhandled, the guard is dropped silently. | `landGuard()`'s pre-flush is outside its try. | try/catch around the pre-flush, rethrow after. (tried, no regressions) |
| B5 | guard: "a cleanup write caused by fn's dispose is guarded whether or not fn wrote anything" | A guard fn that only disposes is not guarded; add any write and it is. | `runGuards()` marks only when `SENDER_COUNT > 0`. | `\|\| DISPOSER_COUNT > 0`. (tried, no regressions) |
| B6 | contexts: "a cleanup registered by a task's cleanup during its re-run runs at once…"; generators: "a cleanup made in a generator's finally during a re-run belongs to the run that ended" | A cleanup or finalizer registered through a task's/spawn's `c` during its re-run's teardown joins the new run, and fires a run late. On disposal it runs at once. | `addHook()` checks `FLAG_DISPOSED` only; the activation context is still live during the teardown. | Not in `addHook` (that breaks two pinned sync tests): in `TaskContext/SpawnContextProto.cleanup/finalize`, pass null when the node is `FLAG_CLEANING`. (tried, no regressions) |
| B7 | contexts: "resolve() of a thenable whose then throws fails the task", "a thenable returned by a task fn is adopted all the way…" (low) | A non-native thenable whose `then` throws hangs the task and throws into the caller of `resolve`; a thenable fulfilling with a thenable settles with the inner thenable. | `resolvePromise()` calls `val.then` unguarded, and adopts one level. | `Promise.resolve(val)` in both paths. (tried, no regressions) |
| B8 | generators: "a thenable that calls back twice does not answer the next yield", "…resolves and then rejects does not throw into the next yield" | A thenable's second callback answers the generator's next yield (and runs a callback twice). `await c.suspend(thenable)` takes only the first. | `waitPromise()`'s reaction is guarded by `FLAG_SUSPEND` and the activation time, which the next yield passes. | A once-flag in `waitPromise`. (tried, no regressions) |
| B9 | generators: "a write that takes the place of the load never resumes the generator from a cleanup" | `c.set(task, v)` while a generator task waits on a thenable a cleanup answers (the guide's socket pattern): the generator resumes inside its own teardown and its write lands. | `supersede()` runs `clearHooks()` before it clears `FLAG_SUSPEND` and bumps `_time`; `_update` does it the other way round. | Clear `FLAG_SUSPEND\|FLAG_CALLBACK` before `clearHooks()`. (tried, no regressions) |
| B10 | async-runtime: "a generator task that yields c.suspend(promise) settles…", "a callback step that waits with callbacks on c.suspend(promise) settles…" | `yield c.suspend(p)` (and `c.suspend(c.suspend(p), cb)`) hangs: loading for good, and `FLAG_HOLD` left set stops any later re-run. The fn form throws SUSPEND_TWICE. | In a step, `suspend()` returns a guardAwait promise; `holdStep()` clears `FLAG_SUSPEND` first, so `waitPromise`'s reaction never fires. | Throw SUSPEND_TWICE there (gating on time would lose dropStep's guard). (not tried) |
| B11 | async-runtime: "after c.fatal() in one waiter's callback, a sibling waiter…", "after c.fatal() in a step, a sibling's guarded continuation… does not write", "a continuation released before its root's dispose(true) does not write after the teardown" | After `c.fatal()` (or a `dispose(true)`), a sibling of the killed tree still runs its callback, or a continuation already let through writes, and the write lands after the tree's teardown; `c.set` doesn't throw ENDED. errors.md: nothing in it runs again. | `deliver()` doesn't check `isKilled()`; a released continuation's context isn't ended by the forced teardown, and its queued write isn't dropped. | `!isKilled(awaiter)` in `deliver()` fixes the callback form (tried, no regressions); the other two need the context ended or the write dropped. |
| B12 | posts: "a promise is a value: c.task(promise) holds it…", "an async iterable is a value: c.task(response.body)…" | `c.task(promise)` loads it; `c.task(stream)` drains the stream. `keepPrev`'s comment and the types say a value task never loads. | The value branch runs `keepPrev` as a task fn, and `startAsync` adopts what it returns. | Seed the value without running it through `startAsync`. (not tried) |
| B13 | posts: "a disposed root's or effect's c.post() throws, and fn never runs" | On a disposed root's or effect's `c`, `post()` runs and its writes land; set/touch/batch throw ENDED. | `post()` → `nodeOf()`, which doesn't check disposal. | An ENDED check as `isStep` does. (not tried) |
| B14 | async-runtime: "a held spawn disposed by its owner's re-run: its cleanup's error…" (low) | Held for a guarded step, a spawn's cleanup error goes to its owner's new run's handler; not held, to the old one's. Breaks the U3 rule. | `disposeHeld()` → `raise(node._owner, …)`. | Route as the stale-run errors are. (not tried) |

## Decisions for you (13)

| # | Test | The question | Recommended |
|---|---|---|---|
| D1 | async-runtime: "a lazy task whose run went stale while loading does not resume past its await, nor write" | Follow-up to U2: the controller is aborted, but the continuation runs, `c.current()` is true and its writes land. | Treat it as dropped: `holdStep()` returns false for a STALE task (tried, no regressions); `c.current()` false too. |
| D2 | boundary: "a step that disposes another node keeps its writes and the disposal for the step's end" | Node methods (`dispose()`, `refresh()`, `root()`) in a step take effect at once and land the step's writes; the engine can't see the step. | Doc caveat, as for the global `c`. |
| D3 | boundary: "a second continuation of the same promise sees the writes of a first that returned" | A step that ends by returning lands its writes from a microtask, after jobs already queued: an increment is lost. Not fixable. | Doc: as for a plain await; use the updater form. |
| D4 | posts: "a request it never awaits is sent even when it waits behind an older post" | An unawaited `c.suspend(request)` behind an older post is dropped, and the post still succeeds. | Decide: send it, or fail the post. |
| D5 | posts: "an async fn that throws after c.suspend() before its first await sends no request" | The request goes out though the post failed; a fix delays every async post's request. | Keep; document. |
| D6 | posts: "a listener's write through a parked post's c lands at once…" | B4's rule (a listener's write while parked lands at once) isn't applied to posts. | Apply it (`PostProto.set` honours `FLAG_SUSPEND`). |
| D7 | posts: "a post whose effect was disposed fails to the live root above it" | A post outlives its owner, but its failure doesn't reach a live ancestor's handler. | Route to the nearest live owner. **Done 2026-11-28**, then superseded by channels: the failure is the channel's error. |
| D8 | guard: "a sync effect's guard from a run that has run again is dropped" | A sync node's `c` is the node, so an old run's guard lands after a re-run and can overwrite the user's newer write. | Record `node._time` at queue time and compare. |
| D9 | guard: "a pending lazy writer whose deps didn't change isn't run by its own guard" | Deliberate per landGuard's comment; only a reader-less lazy compute; the value is right. | Keep. |
| D10 | guard: "a read in fn on a parked spawn's context isn't tracked" | The guide says fn's reads aren't tracked; on a parked spawn they are. | Fix the guide (matches the listener-read rule). |
| D11 | contexts: "a finalizer registered by an effect's cleanup during its re-run runs at once" | For a sync node, a hook registered during a re-run's teardown belongs to the next run (pinned in finalize/cleanup-order tests). | Keep (a sync `c` is the node). |
| D12 | contexts: "a task's cleanup during a re-run sees its own run's version" | `c.version()` in a re-run's teardown is the new run's number; in a disposal's, -1. | Keep the run's own time on the context, or document. |
| D13 | generators: "yield c.wait(x) without the star…"; generators/async-runtime: "a generator's finally that yields…" | A forgotten star gives the WAIT object and keeps x alive; a finally that yields is cut off (as JS's IteratorClose does). | Mask `=== WAIT` in startGen's step (one compare, cold); document that a finally must not yield, optionally report it. |

| D14 | (no test yet) | The hold lasts until the step's next `c.suspend()`: across a raw `await sleep()`, a held node lingers after its owner moved on. A `guarded.then(release)` registered in the guard runs right after the continuation's first synchronous stretch, so the hold could end there. Code after a later raw await would then find the node disposed (ENDED), as stale code after a raw await does today. | Discuss. |

## Hot path

None of the findings or fixes touch the sync hot path.
