# Snapshot model: plan (2026-11-23)

anod is built on S.js's idea of synchronicity: while code runs, the
graph holds still. A write or a disposal made by running code doesn't
take effect where it is made. It is queued, and it lands in the next
tick, together with everything else queued in this one.

Inside a flush, anod already works this way: a write made by a compute
or an effect is applied in the next pass. Code that runs "at idle" but
belongs to a node does not: a root's fn, an async continuation, or a
`dispose(true)` from inside a step. There, the write or teardown happens
before the call returns. The audit of the temp tests and the engine's
history (below) found that this goes back to 0.9. Every bug it caused
since was patched where it surfaced: by wrapping the path in
`transact()`, by rethrowing errors into whoever wrote, by `waits()` and
`KILLED`, and by the step holds.

This plan makes the model hold everywhere, and removes the patches.

## The rules

### 1. Everything that runs is a run

Writes (`c.set`), refreshes, `dispose()` and `dispose(true)` made by
running code are queued. Running code includes:

- a compute's, a task's or an effect's fn;
- a cleanup, a finalizer and a recover handler;
- **a root's fn**: its writes and disposals land when it returns, as one
  tick. Writing inside a root and reading the result back on the next
  line is not a real use case;
- **an async continuation's step**, from one suspend to the next (rule 4);
- a callback step (`c.suspend(x, onResolve, onReject)`).

Reads made by that code see the snapshot, so a read after your own
write still sees the old value.

Only a caller outside any run writes at once: an event handler, a timer,
or top-level code. Its write is a tick of its own, and it flushes before
returning, as today.

### 2. Creation is immediate

`c.effect()`, `c.compute()`, `c.task()`, `c.spawn()`, `c.on()` and
`root()` create the node right where they are called, and an eager node
runs its first run there, as S runs a child inline. An unhandled error
from that first run reaches the creator synchronously.

### 3. Writes to one signal in one tick (decided)

`c.set()` is the only way to write: `s.set()` is gone, and the global
`c` and every root have `c.set()`. A signal keeps one pending value,
`_pending` (its sixth field). A write in a tick stores into it, and an
updater runs at the call, on the pending value, so two updaters in one
tick both count, and one that throws throws to the caller, raw, having
written nothing (bug 8). The queue holds the signal once; the tick
commits `_pending` and notifies if it changed. Reads in an updater see
the snapshot.

The contextual-write guard is dropped for now: a node that writes a
signal it reads runs again in the next tick. It may come back later.
Resources keep their current write path.

### 4. An async step ends at its next suspend, its settle, or a microtask

A continuation's step is the code between two suspends. Its writes and
disposals are queued, and they all land in one tick when the step ends.
The writes go into the ordinary `SENDERS` queue, but nothing flushes
them inline.

The step's tick runs at the first of:

- **its next `c.suspend()`**. That call is the step's last expression, so
  anod has control exactly at the step's end. `endStep` already sits
  there;
- **its settle**. A `return` or `throw` reaches anod one job later,
  through the reaction `resolvePromise` attached to the fn's promise.
  The queued writes and the settle land in the same flush;
- **a backstop microtask**, queued at the step's first deferred write,
  for a step that ends in a plain `await`. It re-queues itself once
  before flushing. In `c.set(…); return v;` it was queued during the
  step, ahead of the settle reaction (microtasks run first in, first
  out). The extra hop puts it behind the reaction, so the settle takes
  the writes, and the backstop finds nothing left to do;
- anything else that opens a transaction first, such as an event
  handler's write or another node's settle. It carries the queued
  writes into its own tick. That is still one tick.

What each form gets, with a task that writes `lastFetched` and returns
`u`, and an effect that reads both:

| Form | Where anod gets control back | Result |
|---|---|---|
| callback | anod calls the step (`waitPromise` → `transact(runDelivery)` → `relay` → `runStep`), then settles, then flushes once | one render of the new state, always (already so today) |
| generator (1.0) | anod calls `it.next(v)` in a transaction. The step runs to its next `yield` (suspend) or `return` (settle), then one flush. A sync generator cannot `await`, so there is no gap | one render, always |
| async fn | the guard (before the step, too early), `c.*` calls (inside the step), and `suspend()` or the settle reaction (at or after the step's end) | one render when the step ends in `await c.suspend()`, `return v` or `throw`. A step that ends in a plain `await`, or in `return promise` (which takes extra hops to adopt), flushes by the backstop: one extra tick |

The README states this: the async form gets one tick per step when the
step ends in anod, and one extra tick otherwise. The generator form is
the one that always holds.

### 5. `c.fatal()` freezes now, tears down at the tick boundary

`c.fatal(x)` throws, to stop the code that called it, and freezes the
tree at once (it is swept, so nothing in it runs again). The teardown
runs at the tick boundary:

- in a root's fn, when the outermost `root()` above it returns. Then
  `root()` throws the FATAL;
- in a run, when the flush ends;
- in a step, when the step ends.

### 6. Errors go to owners, never back to the writer (decided)

An error from a tick that ran deferred writes is not thrown back into
the code that made them. Under rule 1 that code had already moved on.
It goes to the failing node's owners. If none takes it, it goes to the
global unhandled channel, an unhandled rejection after an `await`.

Only the two synchronous paths still throw to a caller:

- an outside caller whose write, `dispose()` or `batch()` started the
  flush;
- `root()`, for its fn's tick;
- the creator, for a node's first run (rule 2).

The "whoever started the flush" sentences in the README become "the
caller outside anod, or the node's owners".

## What changes in the engine

| Where | Today | After |
|---|---|---|
| `startRoot` | The fn runs with `IDLE` true. Writes flush at once, and every node created inside flushes by itself | The fn runs as a transaction. One flush when it returns. A FATAL waits for it |
| `contextSet` (`:2288`) | In a continuation, `transact(scheduleGuarded)` flushes before returning. Same for the resource branch | Queue the write, arm the backstop. No flush |
| `set` / `_notify` | Write, notify and flush at idle, also when reached from a root fn or a continuation | Unchanged for outside callers. `s.set` itself goes in 1.0 |
| `dispose` (`:5810`), `forceDispose` | At idle: queue and flush at once. `dispose(true)` tears down synchronously from a step | Queued from any run or step. Lands at the tick boundary |
| `EffectProto.fatal` / `RootProto.fatal` | `killTree`, then flush at idle (unless `waits()`), then throw | Sweep, queue the teardown, throw. No flush |
| `runOrPost` (`:2135`) | At idle `transact(fn)`, otherwise `postSettle` | Inside a step: post, and land with the step |
| `settleOrQueue` (`:4858`) | A `resolve()` called from another node's step settles and flushes at once | Queued with that step |
| `ComputeProto.get`, `pull` | A stale read at idle runs the compute, then flushes what it wrote | Inside a step: run it, and add its writes to the step's queue. No flush |
| `ComputeProto._settle`, `EffectProto._settle`, `endRun` | Flush inline, merging that flush's error into the run's | Flush only at the tick boundary. No merging |
| `suspend` (`:4014`), `endStep` | Ends a held step | Ends any step: flush its queue |
| `transact` (`:7496`) | Every idle path's flush-on-return | Kept for outside callers, root fns, settles and the backstop |

### What becomes unnecessary

About 300–450 lines, around half of them comments:

- **The rethrows into writers:**
  - the FATAL rethrow in `settleIf` ("thrown into a continuation… it has no other caller");
  - the root branch of `throwCollected` for errors from writes made in the fn;
  - the error merging in `endRun` and `_settle`.
- **`UNHANDLED` and `declined`:** shrink to the creation path (rule 2), or
  become the general "a handler is asked once" mark.
- **`waits()`, `KILLED`, and `FLAG_RUNNING` on a root:** everything there
  to stop a flush under a root fn still on the stack. `isKilled` scoping
  stays.
- **Most of the step holds** (`holdStep` / `endStep` / `replayHold` /
  `endHolds` and the `FLAG_HOLD` checks). A step's own writes and
  disposals are queued anyway. What remains is the gap between the
  guard's microtask and the step, where another job can re-run the
  node (bug 2). REGRET for disposed or re-run nodes stays.
- **The per-write `TIME` in `unguard`** and the "re-run its writer"
  fixes. Whether the per-pass `TIME` steps in `flush()` stay depends on
  rule 3.

### What stays

- The write guard (`scheduleGuarded` / `guardedAssign`): a node is not
  re-run by its own write.
- `c.shield()`.
- REGRET.
- Tree scoping for `c.fatal()`.

## The seven open bugs under this model

| Bug | Under the model |
|---|---|
| 1. Two saves, the newer fails | Independent. The `settleSave` one-liner stands |
| 2. A task continuation let through before its re-run | Remains: it is the guard gap. Tasks need what effects get from the hold |
| 5. `get()` returns a value its own flush made stale | Correct as is: the compute's write lands in the next tick. The test changes to expect 102 |
| 7. A root handler asked twice | Goes away: the flush error is no longer thrown into the continuation (rule 6) |
| 8. A throwing updater in a continuation | Decided with rule 3 |
| 9. Teardown errors interleaved | Independent. The one ordered list stands |
| 10. `c.fatal()` reached through a write in a root's fn | Fixed by rules 1 and 5: `["fn end", "root cleanup"]`, and `root()` throws |

## Order of work

On a branch off master. Each step ends with the test run, size, and a
list of which tests changed and why.

1. **Root fn as a run** (rules 1 and 5 for roots). `startRoot` as a
   transaction. Drop `waits()` / `KILLED`. Fixes bug 10.
2. **Disposals from runs and steps are queued.** `dispose()`,
   `dispose(true)`, and `c.fatal()`'s teardown.
3. **The async step boundary** (rule 4). Writes queued in `contextSet`,
   `settleOrQueue`, `runOrPost` and `pull` while a step is open. Flush at
   `suspend` and at settle. The one-hop backstop.
4. **Error routing** (rule 6). Remove the rethrows into writers and
   shrink `UNHANDLED`. Bug 7 goes.
5. **Slim the holds** down to the guard gap, and fix bug 2 in that
   smaller form.
6. **Rule 3** (once decided).
7. **Tests and docs.** Rewrite the tests below, the README examples and
   error paragraphs, and `docs/1.0-api.md` section 2.
8. **Size and benchmarks** against master (unbound, run.js).

**Hot path.** A write from outside a run, the path the benchmarks
measure, stays as it is. If a step needs to touch `set()`, `flush()` or
`_update`, it gets discussed and benchmarked before it lands.

## Tests that encode the immediate model (26)

These expect a write, disposal or FATAL made by running code to land
before the call returns, or its error to come back into the writer.
They get rewritten to the model.

- **A continuation is treated as idle:**
  - temp4/resource:767
  - temp6/async:1512, 1615
  - temp7/async:1280
  - temp5/ownership:1967
  - temp7/errors:2238 (also rule 3)
- **A root fn is not a run:**
  - temp6/core:730
  - temp6/ownership:495, 508
  - temp6/errors:416, 742
  - temp7/errors:2503
  - temp5/errors:1936
- **The README examples:** temp7/core:1149 (weather), 1168 (nested
  effect), 1188 (counter loop: `[0, 1]`, not `[0..10]`).
- **`dispose(true)` tears down inside the step:**
  - temp/lifecycle:1229
  - temp4/lifecycle:427, 537
  - temp5/ownership:615, 1372
  - temp6/ownership:1797 (the bug 43.9 change), 1891
- **Errors come back into the writer:**
  - temp4/error-model:1546, 1659
  - temp6/errors:835

### Ambiguous, settled by this plan

- **When a step's last write lands relative to its own settle:**
  temp/async:1079, 1210; temp2/async:651. Rule 4 says the same tick.
- **`c.set(r, v, fn)` then `c.suspend(r)` in one step:**
  temp2/resource:1047. It flushes at the suspend.
- **Bug 5:** temp7/core:1335.
- **Bug 7's framing:** temp7/errors:1853.
- **A frozen tree runs no fn:** temp4/error-model:1698 (rule 5).
- **`c.fatal()` in a root created in an effect:** temp4/error-model:1731.
  The FATAL stops the effect.
- **Loading at creation inside a running node:** temp5/resource:79, 95,
  110, 143 (rule 2). The infinite loops in 95 and 110 are bugs either
  way.
- **Pulls between a batch's writes:** temp7/core:714, 742, 758, 792 and
  1989. Settled with rule 3.

## Docs that state the immediate model

- **README:**
  - 362 ("each `.set()` immediately flushes": true only outside a run)
  - 551 (the hold model)
  - 571 ("ends the tree at once")
  - 704
  - 956, 1001 and 1028 ("whoever started the flush")
  - the Compute, nested Effect and counter examples
- **docs/1.0-api.md:**
  - 77–79 (`c.get` at idle flushes)
  - 88 ("at idle it runs as a transaction")
  - 142–143 ("`c.set()` from outside, at idle, is a plain write")
  - 266–267 and 287–288 (errors to the caller, into an async fn)
  - 464

## Open

- The global `c` inside an async fn writes as from outside (at once).
  anod can't know a step is open there: write through the fn's context.
- A `dispose()` made from a step is not deferred either: it is a node
  method, and anod can't tell who calls it.
- The contextual-write guard: whether and how it comes back.
- Bug 1 (save semantics, 3.8) stays on hold.
