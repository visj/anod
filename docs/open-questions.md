# Open questions after round 7 (2026-11-23)

What is left of the ten tests that failed after the flag cleanup
(47bbfb4). Three are fixed on `fix/open-questions` (on top of 6e88f33,
uncommitted), one is the other session's question for you, and six are open. Each
has what happens, why, and the fix I propose.

| # | Test | State |
|---|---|---|
| 1 | Two saves, the newer fails: is(ERROR) depends on order | **gone** (2026-11-25): the Resource and its saves are replaced by tasks and posts, where a failed post drops its own writes and its error goes to its owner (docs/1.0-api.md §10) |
| 2 | A task continuation let through before its re-run links its reads into the new run | **fixed** (2026-11-24): tasks are held for their step as effects are; a re-run that waited drops the step's result (docs/1.0-api.md §2) |
| 3 | resolve(promise) in the callback form | **fixed**: resolve() adopts a promise |
| 4 | A stream task re-run while its old stream is idle | **fixed**: the old iterator's return() runs at the re-run or disposal |
| 5 | get() returns a value its own flush made stale | proposal below, held |
| 6 | A stable node whose first run throws | **fixed**: it stays in setup until a run completes |
| 7 | A root handler asked twice about one failure | proposal below |
| 8 | A throwing updater in a continuation: PANIC or the raw value | proposal below |
| 9 | Teardown errors of two roots come out interleaved | proposal below |
| 10 | c.fatal() reached through a write in a root's fn | proposal below |

## The three fixes

### 3. resolve(promise) adopts the promise

`c.suspend((resolve, reject) => resolve(fetch(url)))` used to settle the
task with the Promise object itself. Now `resolve` does what a promise's
own `resolve` does: it waits for the promise, and the task settles with
its value, or fails if it rejects. The node must still be waiting on that
callback form when the promise answers, and a re-run in between makes
the answer stale, as with any late `resolve`.

Where: `resolvePromise`, in the callback form's `resolve` only. The
promise form (`c.suspend(promise)`, a returned promise) already adopts.

### 4. A task's stream closes at its re-run or disposal

A task whose fn returns an async iterable (a generator, a feed) used to
close the old iterator only when it next yielded. A feed that goes quiet
never yields, so the old one stayed open, holding its socket, timer or
listener, until it happened to produce something. Now its `return()` is
called as part of the run's teardown: after the controller's abort, with
the cleanups.

Where: `resolveIterator` returns a `close` fn (at most once, and not
after the stream ended or failed), and `startAsync` registers it as a
cleanup on tasks.

Two limits:

- An async generator suspended on an `await` inside its body only sees
  the `return()` when that await finishes: that is how generators work.
  Pass `c.controller().signal` to what it awaits, so the abort ends it
  first. Worth a sentence in the README pass, which has no section on
  streams yet.
- A resource has no cleanups, so a resource loader's stream still closes
  at its next yield after a write or a refresh. The same fix there would
  call `close` from the write and refresh paths. A follow-up if you want
  it.

### 6. A stable node stays in setup until a run completes

A `STABLE` node freezes its deps after its first run. If that run threw
halfway, it froze only the reads before the throw, and a read after it
was never linked. Now a run that throws (or an async activation that
fails) doesn't end setup: the next run tracks from scratch
(`restartSetup`), and the first one that completes sets the deps for
good. Applies to computes, tasks, effects, spawns and actions.

Where: the setup branches of the three `_update`s, the sync-result tail
of a task, and both `_settle`s (keep `FLAG_SETUP` when the activation
failed). One older test (`test/temp4/lifecycle.test.js`) asserted the
old behaviour and now expects the run after the throw to link `b`.

**Hot path:** the effect and action tracking branch gets one local
(`threw = true` before the fn, `false` after it), with no `catch`, so a
dynamic effect pays two register writes per run. Computes already had
the catch, so they pay nothing new. Benchmarked against 6e88f33 (one
round): geomean 1.00x for the unbound API, and the effect suite 0.90x
both before and after. No regression.

Size: +139 B gzip for all three (12830 → 12969).

## 1. Two saves, the newer one fails

**Gone with the Resource (2026-11-25).** Kept for the record: with posts, each click is a post, the first one's answer is written under the second's guess, and the second's failure removes only its own write. The order the answers arrive in can't matter, since the requests are sent one at a time.

**The case.** A like button clicked twice: `r.set(1, save)`, then
`r.set(2, save)`. The first save succeeds with 1, the second fails.

**What happens.** The value ends on 1 either way, as the README promises
("end on the count the first one returned"). But whether the resource
still reports the failure depends on which answer arrives first:

- The older save answers first. It confirms 1 as the server's value, but
  the newer save is still in flight, so the value stays at the
  optimistic 2. Then the newer one fails: the value falls back to 1, and
  `is(ERROR)` is true.
- The newer save fails first. The value falls back to 0, what the server
  held before either click, and `is(ERROR)` is true. Then the older one
  answers 1: nothing newer is in flight, so the value follows it to 1,
  and `settleSave` clears the error with it.

**Why.** The branch in `settleSave` where an older save confirms a value
after the newer write failed stores the value with both `FLAG_ERROR` and
`FLAG_REJECTED` cleared.

**Proposal.** Keep `FLAG_REJECTED` there (and so `_fault`): the value
moves to what the older save confirmed, and the failure stays reported.
That is what the README says: "The next write or refresh clears the
error", and an older save that answers is neither. The user's last
intent, the second click, did fail, whatever an older request confirmed.
A failed *load* (`FLAG_ERROR`, the value is the Defect) is still cleared
by a later successful save, as today ("the next successful load, save or
write replaces the error").

One line in `settleSave`: `store(node, node._flag & ~FLAG_ERROR, value)`.
Cold path.

## 5. get() returns a value its own flush made stale (held)

**The case.** `D` reads `src` and writes `s = src * 100`. `K` reads `D`
and `s`. Nothing subscribes to `K`. After `src.set(2)`, `K.get()`
returns 102, and a second `K.get()` returns 202.

**What happens.** `get()` at idle pulls `K`: `D` runs and queues its
write to `s`, and `K` runs on the old `s` (2 + 100). Then `get()`
flushes the queued write, which marks `K` stale. But `K` has no readers,
so the flush doesn't run it again: `get()` returns `_value`, which is
still 102.

**Proposal.** After the flush, if the node is stale or pending again,
pull and flush again, until it is fresh. In the case above, the second
pull finds `D` unchanged, so there are no new writes, and `K` gives 202.
A compute that writes a new value to something it reads on every run
would loop for good, but that is a cycle a flush already loops on today,
and the same applies to an effect doing it.

Cost: one flag test, only inside `get()`'s `if (queued())` branch, so a
`get()` whose pull wrote nothing pays nothing.

## 7. A root handler asked twice about one failure

**The case.** A root with a handler that logs and declines
(`throw err`), an effect that throws "eff" when `s` is 1, and a spawn
whose continuation does `c.set(s, 1)`.

**What happens.** The continuation's write flushes at once (it runs at
idle, as a transaction). The effect throws, its owners are asked, and
the root's handler declines: the flush throws "eff" to its starter, the
continuation's `c.set()`. The continuation doesn't catch it, so the
spawn fails with the same Defect, and its owners are asked again: the
root's handler logs "eff" a second time. Then it is an unhandled
rejection.

**Why.** For an error rethrown from a node's creation, the engine
already avoids asking owners again (the UNHANDLED marker, keyed on the
creator's run). A flush error thrown into a continuation has no such
mark, and by the time the spawn fails (a microtask later, through the
async fn's rejection) the flush has ended.

**Proposal.** The rule "a handler is asked about a failure once". A
Defect that leaves a flush unhandled carries the owners that declined
it, in a hidden field on the Defect (it keeps its identity wherever it
travels, so the mark travels with it). When a node fails with that same
Defect, `checkRecover` asks its own handlers and the owners that have
not seen it, and skips the ones that declined. In the case above, the
spawn has no handler of its own and the root declined already, so it
goes straight to the unhandled rejection.

That generalises the creation path's UNHANDLED marker, which is the same
rule for one case. Worth doing together, so there is one mechanism.
Cold path: only failures pay.

## 8. A throwing updater in a continuation

**The case.** In a spawn's continuation, after an await:
`try { c.set(s, () => { throw "upd"; }) } catch (e) { ... }`.

**What happens.** The catch gets a PANIC Defect wrapping "upd". The same
call from an event handler, on the same kept `c`, gets the raw "upd".

**Why.** A continuation's `c.set()` runs as a transaction, to guard the
node for its own write: the write is queued and drained at once, and the
updater runs inside the drain. An error thrown inside a drain is
collected and comes out as a PANIC, as errors from others' code in a
flush do.

**Proposal.** The raw value. The updater runs synchronously inside the
caller's own `c.set()` call, and nothing else is queued: its throw is
the caller's own error, exactly as in an event handler. The PANIC is for
errors that come out of a drain, where the code that threw isn't the
caller's. So `contextSet`, idle and inside the node's activation, runs a
signal's updater before it opens the transaction, as `set()` does at
idle, and writes the result. A resource keeps its own updater rules
(`r.set(fn)` is a save).

Cold path (a continuation's write).

## 9. Teardown errors of two roots come out interleaved

**The case.** Two roots, each with two cleanups that throw, disposed in
one batch. Root `a` throws a1 then a2, root `b` throws b1 then b2.

**What happens.** The batch throws one Defect whose errors are
`[a1, b1, a2, b2]`.

**Why.** Each teardown's first error goes to `ERRORS`, and the rest to
`SUPPRESSED` (they happened while the first was being dealt with).
`throwCollected` puts all of `ERRORS` before all of `SUPPRESSED`. Within
one teardown that is the order things happened in, but across two it
interleaves them.

**Proposal.** The order they happened in, `[a1, a2, b1, b2]`, as the
rule from this round says ("teardown errors reach the caller in the
order they happened"), and as the README says of `inner` ("in order").
One list in the order of occurrence, where a suppressed error is marked
as such (no handler is asked about it) instead of being kept in a second
list. The main error is still the first of the highest type, and the
`inner` list keeps the rest in order. `firstAt`, which already splices
suppressed errors into place within one teardown, does the same in the
one list. Applies to nodes re-run in one flush too.

Cold path (errors only).

## 10. c.fatal() reached through a write in a root's fn

**The case.**

```js
c.root((c) => {
	c.cleanup(() => log("root cleanup"));
	c.effect((c) => { if (c.val(s) === 1) c.fatal("F"); });
	try { s.set(1); } catch (e) { log("write threw"); }
	log("fn end");
});
```

**What happens.** The write flushes at once, the effect calls
`c.fatal()`, and the tree is torn down right there, while the root's fn
is still running. The write throws the FATAL, the fn catches it and goes
on in a tree that is already gone, and `c.root()` returns normally, giving
back a dead root.

**Why.** A `c.fatal()` called in the fn itself waits for the fn to
unwind, and then `c.root()` throws it. But a flush started by a write
inside the fn treats the write as the flush's starter, and tears down
then.

**Proposal.** Treat it as the fn's own `c.fatal()`. The README rule is
explicit: "Its tree is torn down, once the code running in it has
unwound: the outermost root() above it". The root's fn is code running
in the tree.

- The tree is frozen at once: nothing in it runs again.
- The write returns. The code that called `c.fatal()`, the effect, is
  what was stopped, not the fn.
- When the fn returns, `c.root()` tears the tree down and throws the
  FATAL, to the one caller that holds the root.

That gives `["fn end", "root cleanup"]` and a FATAL from `c.root()`, which
is what the test asks for, and the FATAL is delivered once instead of to
both the write and `c.root()`. The engine can tell the fn is running from
`FLAG_RUNNING` on the top node, which replaced `ROOTING`. Cold path.
