# One write queue

Status: built on fix/round11 (2026-12-01): e9659cd (the queue), b0a3927 (failures), 0fbedd8 (runaway). Supersedes LATERS and the LATER marker.

## The problem

anod has two write queues:

- **SENDERS**, in the core: signal writes, updaters, touches, and settles made while anod is busy (`postSettle`). Each entry is a node, a handler and a payload.
- **LATERS**, in `_async.js`: task and channel writes, every stage of a post, settles queued from inside a run, and waiter rejections. It reaches the flush through LATER, a fake `Signal` that sits on SENDERS for the whole of LATERS. `runLater` moves LATER to the back while sync writes follow it, and again after any entry that queued a sync write.

Three kinds of round 11 bug come from this.

1. **Order depends on the queue, not the call.** All of LATERS lands after all of SENDERS, so one tick that writes to both lands out of order:
   - **H4-1**: `set(task, x); touch(task, fn)`. `fn` changes the old value, and the write then replaces it.
   - **H4-5**: a signal updater written after a task write doesn't see that write.
   - **H2-4**: `set(ch, 5); post(ch, …)`. The post takes its log place at the call, the plain write only when LATERS reaches it.
2. **The flush can't see LATERS.**
   - **H3-2**: the runaway stop clears the marker but keeps LATERS, which is then orphaned.
   - **H3-1**: the same branch drops STEPS outright.
3. **A failure waits behind its own writes.** **H5-7**: `relay` queues a step's failure behind the writes that step made. Those writes make the run stale, and `settleIf` drops the error.

## What LATERS is for

Every `later()` call site, and the guarantee it relies on:

| Call site | Queues | Guarantee |
|---|---|---|
| `writeTask` | `commitTask` | A task write lands in order with the task's other writes, and its updater runs on the value at landing. |
| `runPost` | `landPost` | The channel starts loading when the tick that started the post lands. |
| `PostProto.set` | `landPost` | A post's first write to its channel joins the log when the tick lands. |
| `runPost` end, `endPost` | `settlePost` | The settle lands in the same tick as the post's last writes, so no reader sees the answer apart from its commit. |
| `PostProto.suspend` | `sendPost` | The request is sent once every write of the tick has landed. |
| `sendPost` | `sendPost` | It waits again while the post still has writes pending. |
| `settlePost`, `wakeLog` | `sendPost` | The next post's request is sent after the front settles. |
| `queueSettle` (`settleOrQueue`, `relay`) | `settleIf` | A settle made while busy, or after a step's writes, lands after those writes. Dropped if the run went stale meanwhile. |
| `rejectLater` | `rejectLater` | A disposed task's waiters are rejected once the teardown that disposed it has finished. |

Two kinds of entry are mixed in that table:

- **State changes**: `commitTask`'s value, a post taking its place in the log, `landPost`, `settlePost`'s fold or removal, a settle's new value and flags. The only user code they run is an updater, which sees only `prev`.
- **Reactions** that run arbitrary user code:
  - waiters resumed by a settle (`settleNotify` → `wake` → `deliverWait` → `relay` → `runStep` calls the callback synchronously);
  - a post's request (`sendPost`);
  - a waiter's `onReject` (`rejectLater`).

LATERS runs both kinds after every sync write. That's how a reaction gets to "see the whole tick", and it's why task writes land after signal writes: the queue can't delay a reaction without delaying the state change that triggered it.

## The proposal

Split state changes from reactions, as the sync engine already does: a write marks its readers, and effects run after the writes.

1. **One write queue: SENDERS, in call order.**
   - `commitTask`, `enterPost` (S2's fix: a post's place is queued, not taken at the call), `landPost`, `settlePost` and a settle's value all go on SENDERS through `postSettle(node, handler, payload)`.
   - They land in the order they were made, interleaved with signal writes, updaters and touches. H4-1, H4-5 and H2-4 are fixed by that ordering alone.
2. **Reactions run after the write phase, like effects.** A state change that would resume a waiter, send a request or reject a waiter queues that reaction instead of running it. Reactions run once the pass's writes have landed, so each one sees a whole tick. A reaction's own writes go on SENDERS and land in the next pass, as an effect's do: a later reaction in the same pass sees the earlier tick, still a whole one.
3. **The core owns every queue.** LATERS, LATER, `runLater`, `lastSender()` and the CHAIN counter all go. The runaway stop, `queued()` and the cycle count see writes, reactions and steps directly. H3-1 and H3-2 become one decision in one place, and you've chosen "land" over "drop" as not worth the complexity.
4. **A failure settles at once.** Only a success waits behind the step's writes; a failure reaches its handler even if those writes made the run stale. A sync effect that writes what it reads and then throws already behaves this way. This fixes H5-7.

## Open questions

- **Reactions vs STEPS.** STEPS already holds "a settled step that waits behind its run's writes", run after the whole drain. Reactions could be STEPS, run per pass instead of per drain, or a queue of their own. Reads pull, so a step reads correct values whether or not effects have run first. I haven't found anything that depends on steps running after effects; to be checked while building.
- **Payload size.** `later()` takes five slots (fn, node and three arguments). SENDERS takes a payload. `settleIf` needs value, time and failed; `rejectLater` needs error, task and seq. Options: one more parallel array on SENDERS, or packing into an object only on these cold paths. To measure.
- **Hot path.** The SENDERS loop doesn't change: it already calls a handler per entry. The flush gains one check per pass for the reaction queue, or none if reactions reuse STEPS. To be discussed before landing, per the hot-path rule.
- **Same-tick order between two settles of one task.** Today LATERS keeps a write and a queued settle of the same task in call order. SENDERS keeps that too, so no change is expected, but the tests to rely on are the async-links and posts suites.
- **What gets simpler.** `NO_WRITES` and `leavePost` go with S2's queued `enterPost`. The "moves to the back" comments in `runLater` and `relay` go. `queuedWork()` becomes `pendingWork()`.

## Bugs this closes

H2-4, H3-1, H3-2 (as "land"), H4-1, H4-5 (by construction: no exception left to document), H5-7. The others in round 11 are independent of the queues, and get their own fixes after this lands.

## As built

- **Reactions are STEPS, run in the write phase.** Its entries are generic `[fn, node, a, b, c]` fives that the core drains itself (`runSteps`). They first ran after the whole drain, after effects. That made a settle caused by a write reach an effect in two runs (the settle, then the waiter's writes), where a settle caused by a resolve reached it in one. It also left the resolve path resuming waiters nested in the settle, so a chain of 5,000 waiting tasks overflowed the stack (H1-8). Now the write phase of each pass loops: drain the writes, then run the steps, whose writes drain in the same phase, until neither is left. Only then do computes and effects run. Every delivery is queued, whichever way the task settled: one rule, no nesting, and an effect sees a settle and its waiters' writes in one run. Each step round counts toward the runaway limit, so a step that loops on itself is still stopped.
- **LATE** holds what must wait for effects: a run's own next step, held behind the writes it made ("its writes land, and their effects run, before a settled next step"), and a soft-shielded task's held re-run when it settles inside a drain, so that its readers see the value that landed before it loads again. LATE joins STEPS once the drain is otherwise empty, where steps used to run.
- **LANDING** first marked a state change landing, so that only those deliveries were queued. With every delivery queued, it went, with its `land*` wrappers.
- **A superseded load's hooks are a reaction too.** `supersede` ends the activation at landing (new run number, waits dropped), but moves its cleanups, revoke and deferred fns, with the context they end after, to a husk that `clearHusk` tears down after the drain. The test that pinned "the cleanups of a load that a write takes the place of read the whole batch" kept passing only this way.
- **Payloads.** Only a queued settle needs more than one value: it packs `[value, time, failed]` into an array, on a cold path. Reactions use the five slots.
- **Failures** settle at once in `relay`; values still wait behind the step's writes.
- **The runaway stop** follows one rule: *the writes made by the dead pass are dropped; work already in flight finishes once.* On its first stop in a flush it hands the queues to the async runtime (`ART._cutOff`):
  - every write the last pass queued is dropped, a task's as well as a signal's or a compute's, so there's no seam between them;
  - a post's place, writes and settle, and a queued run settle, are queued again after the reset, so no channel or run stays loading for good. Each ends once, so they can't loop on their own;
  - relay steps on STEPS become `failStep`: the run fails with the cycle, which also ends a step that loops on itself;
  - the cycle count resets once, and a second stop drops everything, which guarantees the flush ends.

  The queue can't tell the runaway's own writes from unrelated ones made in the same pass, so all of the pass's writes go. With the core alone, the stop is as before. This costs about 135 B gzipped.
- **An array wait's scan is a reaction too.** A member that settles while a write lands ends the wait only after the drain (`scanStep`), so that the snapshot its step gets is taken once the tick's writes have landed. Ending it at once held results that a later write in the same drain could change or reload. The array-wait fuzz caught this (`test/suspend-array-fuzz.test.ts`); the suite didn't.
- **Gone:** LATERS, LATER, `later()`, `runLater`, CHAIN, NO_WRITES, `leavePost`, `lastSender`, the `_queuedWork` and `_drainSteps` hooks.
