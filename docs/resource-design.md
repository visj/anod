# The resource problem: optimistic writes, saves and composition

A context dump for a fresh reviewer (2026-11-24). It collects everything
discussed so far about how anod's resource should handle writes to a
server: what the problem is, what anod already has, the constraints, the
designs we tried and why each was rejected. Nothing here is decided. The
goal is new angles.

The question, in Vilhelm's words: what is the breakthrough data
structure or architecture of the resource? The Channel was that moment
for async reads: it made signals async-native instead of hiding the
async machinery. We are looking for the equivalent for async writes, and
we haven't found it.

---

## 1. Background: what anod has

### 1.1 The sync graph

- Senders (Signal, Resource, Compute, Task) and receivers (Compute,
  Task, Effect, Spawn) are linked in both directions with slots:
  `_dep1`/`_dep1slot`/`_deps` on the receiver, `_sub1`/`_subs` on the
  sender. Each side knows its index in the other's list, so unlinking is
  O(1).
- `notify` marks subscribers, and `needsUpdate`/`checkRun` pull.
  Propagation is push-pull and glitch-free.
- **Snapshot rules (feat/snapshot):** every write goes through
  `c.set()`. It is queued in the signal's `_pending` and committed when
  the tick commits. A run sees one snapshot. An async step (one resume
  after a suspend) is one tick. `transact(fn, ...)` runs fn as a tick:
  IDLE, `TIME++`, then flush.
- There are no equality functions. Readers compare with `===`, and a
  compute can say `c.equal(true)` to keep its old reference.

### 1.2 The async model and the Channel

This is what makes anod different from Solid 2.0, reflex and the
others. Solid aims for colorless async: the graph behaves as if it were
sync, and transitions hide the real machinery. anod makes the waiting
itself part of the graph.

- A task's fn can return a promise, call `c.suspend(x)` (a promise, a
  task, an array of them, or a callback `(resolve, reject) => ...`),
  be a generator, or return an async iterable.
- **The Channel** (`_chan`) is a node's async state, created lazily:
  - `_waiters`: 3-stride `[awaiter, resolve, reject]`, the nodes waiting
    on this one;
  - `_res1`/`_responds`: the nodes this one waits on;
  - `_controller`, `_defers`, `_stream`.

  `send(awaiter, task, resolve, reject)` and `respond()` link both
  sides, exactly as dep1/sub1 do. `awaits(task, node)` is the cycle
  check.
- **Settling** (`settleNotify`) runs four passes. Pass 4,
  `transact(resumeWaiters)`, resumes every waiter in one tick.
  Disposal and re-runs unlink waits through the two-way links, so
  nothing leaks and no promise escapes into user land.
- **Versions:** every activation (run) has a `_time`, and `c.version()`
  returns it, or -1 when disposed. A task's newer run supersedes an
  older one: its result is dropped and its controller aborted.
- **Pending:** `FLAG_LOADING`. `c.pending(x)` reads the flag, and
  `c.pending()` with no argument scans the deps this run read
  (`depsLoading`), one level only. When a task starts loading,
  `startedLoading` bumps `_ctime`. That re-runs every reader of its
  value, even though the value didn't change, just so readers of
  `c.pending()` can see the flag. **anod doesn't distinguish "value
  changed" from "started loading".** You can't subscribe to loading by
  itself. You subscribe to the value and write `if (c.pending(t))
  return;`.

### 1.3 The resource today

```js
function Resource(value, flag, loader) {
	this._flag; this._value; this._stamp; this._sub1; this._subs;
	this._time;     // the current activation (load, save or write)
	this._chan;     // waiters, the load's controller
	this._svalue;   // the server's value
	this._stime;    // the activation that confirmed it
	this._loader;   // what refresh() runs
}
```

- `resource(value, loader, opts)`. A loader is optional (a value
  shipped with the page). `refresh()` re-runs it.
- **Write forms:**
  - **Plain `c.set(r, v)`** (`writeResource`): the truth now. It
    supersedes the activation in flight and aborts the load
    (`beginWrite`).
  - **`r.set(v, fn)` / `c.set(r, v, fn)`:** writes `v` optimistically,
    then runs `fn` as a save (`runSave`), with a `Save` context
    (`_node`, `_time`, `_value`, `_flag`).
  - **`r.set(fn)`:** an async run with no optimistic value.
- **`settleSave`** is a case table:
  - The newest save settles the value.
  - An older save only moves `_svalue`, and the value too if nothing
    newer is in flight.
  - The newest save failing falls back to `_svalue`, with
    `FLAG_REJECTED` and a Fault until the next write.
  - An older save failing changes nothing.
- **Open question 1** (`docs/open-questions.md`): two saves where the
  newer one fails. `is(ERROR)` depends on the order the answers arrive
  in. It's still held.
- Every pair of events (a load against a save, an older save against a
  newer one, a write against a load in flight) needs its own rule. Most
  rounds of async bugs came from there.

### 1.4 The 1.0 API (docs/1.0-api.md §1)

- **Writes go through the context:** `c.get`, `c.peek`, `c.set(s, v |
  fn)`, `c.touch`. `s.set` is dropped. `c.peek(self)` throws
  ILLEGAL_READ, and a run gets `prev` instead.
- **Contexts:** a loader gets its own LoaderContext (get, peek, set,
  touch, suspend, controller, version). `Save` stays its own context.
  `ResourceProto` keeps only `is` and `refresh`.
- **Errors:** one shape, `Defect{error, type, inner}`. `c.rejected(x)`
  returns a task's or resource's error, Go-style.
- **Generator runs ship in 1.0:** `yield x` = `c.suspend(x)`, and
  `c.wait(x)` is the typed form.

### 1.5 House rules that constrain any design

- Discuss every change to the sync hot path. Cold paths (all of
  async, all of the resource) are free to change.
- **Sane input:** no runtime throws for bad flags or types. Mask or
  ignore, and catch misuse with branded TypeScript types.
- Plain ES3-style JS: plain fields, flat arrays with strides instead
  of entry objects, no getters, no iterators. Write `void 0`.
- **Taste: it must feel like anod.** Two-way links, local
  bookkeeping, coherence between structures (dep1 ↔ sub1, waiter ↔
  responder), no central coordinator, and few concepts.

---

## 2. The problem, stated generally

The client holds a copy of a value the server owns, and the user
changes that copy before the server agrees. So at every moment there
are two pieces of state:

- **base:** what the server last said.
- **pending:** what the user asked for that the server hasn't
  confirmed.

What's shown has to be derived from both. Every classic bug comes from
storing them as one mutable value:

- **Flicker:** the guess is removed before the truth arrives.
- **Rollback clobbers a later edit:** undoing A restores a snapshot
  taken before B.
- **A stale refetch overwrites an edit:** a load that started before
  the save landed returns afterwards.
- **Out-of-order answers:** the older answer lands last and wins.
- **Half-done composites:** one request of a group fails.
- **Temp ids:** a second edit refers to an item the server hasn't named
  yet.
- **Double application:** a replayed `count + 1` that the server's
  answer already contains.

Requirements:

1. Show the change at once.
2. Replace the guess with the answer without flicker.
3. A failure removes only its own effect.
4. Answers and refetches arrive in any order and still converge on the
   server's truth.
5. Write the prediction once, not at every call site.
6. Several values changed by one user action move together, with
   honesty about what "together" means on the server.
7. Expose status (saving, failed) as reactive values.

### 2.1 Facts that hold whatever the design

- **Atomicity across several endpoints is impossible on the client.**
  An answer that landed is truth: the server applied it. A client
  "rollback" after a partial failure only reverts what's shown. Real
  all-or-nothing needs one request (one endpoint that changes several
  values) or server-side compensation.
- **A promise is a request already sent. A callback or thunk is one
  not yet sent.** Only an unsent request can be ordered, delayed,
  batched or withdrawn. So any serial ordering needs deferred sends.
- **Value previews can't be replayed. Updater previews can.** With
  value previews, a failure in a chain needs a cascade: what do the
  later previews mean now? With updaters, a failure drops its entry and
  the rest replay over the base.
- **Replay is safe only for idempotent operations** (upsert or remove
  by id, set a field). For non-idempotent ones (`+1`) you need either:
  - one request in flight per resource, so each answer contains
    exactly the entries before it; or
  - a server watermark: the server echoes the highest version it
    applied (Replicache's `lastMutationID`).
- **The prediction runs N times and the request runs once.** The
  prediction replays on every new base; the request is sent exactly
  once. One function can't be both without magic.
- **A resource whose runs overlap can't drop an old run's answer the
  way a task does.** The server may already have applied it.
- **The server's answer comes in three shapes,** and all are common:
  - the full new value;
  - the changed row, applied as an updater to the base at settle time;
  - nothing, meaning the prediction was right.
- **Server-assigned ids** make the optimistic row and the real one look
  like different items, so keyed lists remount. The standard fix is
  ids made on the client.

---

## 3. The landscape

**React**

- **`useOptimistic(state, reducer)`:** while an action is pending,
  shows `reducer(state, update)` for each queued update, and React
  re-applies them when the base changes. The reducer is given where the
  hook is defined, and the call site passes only an arg. So React has
  the right shape.
- **Limits:**
  - The guesses retire when the transition ends, and React 19 batches
    pending async actions together.
  - The base isn't owned: the developer must deliver the answer into
    state inside the transition, or it flickers.
  - Component-local, no cache, no ordering of sends.
- **TanStack Query** (what people use in practice): `onMutate` cancels
  queries, takes a snapshot and calls `setQueryData`; `onError` restores
  the snapshot; `onSettled` invalidates.
  - The snapshot is wrong once mutations overlap.
  - You cancel queries by hand.
  - Optimistic logic is written per mutation.
  - Data and mutation are linked by string keys.

**Svelte (SvelteKit remote functions)**

- **API:** `query`, `command`, and `await cmd(arg).updates(q.withOverride(fn))`.
  The override is an updater, and single-flight lets the server return
  the refreshed query in the same response.
- **Limits:** the override is written at the call site, and its
  lifetime is that one command call. Ordering isn't addressed.

**Solid 2.0**

- **Async:** any memo can be async. `<Loading>` shows its fallback only
  on the first load, and `isPending(() => expr)` reports reloads.
- **Writes:** `createOptimistic` / `createOptimisticStore`, and
  `action(function* () { ... })`. Optimistic writes go first, then
  `yield api.call()`, then `refresh(source)`.
- **Lifetime:** optimistic writes revert when the transition completes.
  Actions that touch the same state entangle into one transition. The
  optimistic state is an override layer (a state, not operations), so
  the only safe moment to revert is when every action touching it is
  done. That's why Solid needs a center.
- **Limits:**
  - Reconciling is revert plus refetch: a round trip, unless the server
    does single-flight.
  - One slow request holds back an unrelated one.
  - The guess is written at the call site.
  - A failure reverts the whole transition.
- **Why generators:** they tie writes to the action across awaits,
  which JS can't do without AsyncContext. anod's explicit `c` already
  does that.

**Relay / Apollo:** optimistic layers over a normalized store. Removing
one layer replays the others. Correct, but needs a GraphQL schema and a
normalized store.

**Replicache / Zero:**

- The client keeps a pending mutation list and rebases it over each
  server snapshot.
- Mutators are named functions shared by client and server, and pushes
  are batched and ordered.
- `lastMutationID` tells the client which pending mutations to drop.
- Zero runs queries on the client, so one mutation shows in every view.
- Fully correct, but needs a sync server.

**The gap:** correct-but-heavy (Relay, Replicache, Zero) or
light-but-wrong-when-overlapping (`useOptimistic`, TanStack, Solid
actions). Nobody offers Replicache's guarantees at the weight of a
signal.

**What all of them still get wrong:**

1. The guess lives at the call site, duplicating server logic.
2. Its lifetime is borrowed from a transition, command or component
   instead of from its own request.
3. They reconcile by refetching.
4. They roll back by snapshot or blanket revert.
5. They leave ordering to chance.
6. They imply atomicity across endpoints.
7. They link data and mutations by keys or convention.

---

## 4. Vilhelm's constraints and taste (collected)

These came out of the rejections in §5. Quotes are his.

- **A single resource stays simple:** "Just a single value, an
  endpoint."
- **One arg type per resource:** "Just a type and arg." A resource
  taking several kinds of argument "is not really a simple resource,
  it's more like a store/action/reducer".
- **The resource decides how it updates, not the call site.**
  Otherwise "anyone anywhere can call any API endpoint, that feels like
  spaghetti". Passing an update fn at the call site was rejected.
- **The const-enum reducer style was liked at one point,** because one
  switch both applied the preview and triggered the request. Its
  problem was composition. (Later he narrowed it to one arg type, so
  multi-op reducers drift toward a store.)
- **One update function** that writes optimistically (or not) and
  posts the change. The resource tracks every call itself, through
  `version()`, "just as how tasks work".
- **It should use suspend,** in callback or promise form: "In the
  callback, you can write a preview value, and then commit."
- **Composition: a save/transaction captures resources at creation**
  and can write only to them. For example `save({lists, board},
  function (c) { c.lists.post(Op.Remove, card.id); })`, or, in another
  wording, "[prev1, prev2] -> save -> optimistic write prev1, prev2 to
  each resource, trigger their calls", and "the save itself keeps track
  of every inflight request and whether to run serial or parallel".
- **Previews in a save land in one sync batch,** a closure, so there
  are no glitches.
- **Unsolved:** "What if two separate parts of the system initiate
  their own save?" on the same node.
- **He didn't understand or want a separate `load` parameter.**
- **Should feel like the sync model and the Channel:** "The two way
  binding, the coherence between dep1 and the waiters."
- **Should improve on React and Solid meaningfully,** not mirror them.
- **Status is weak in anod today.** Subscribing to "started loading"
  separately from "value changed" isn't possible, and it's unclear what
  the ergonomic model is.
- **His idea:** make tasks writable. A Compute only needs a `_pending`
  field to extend the Signal core fully: you can write to it, it runs
  updates, and with contextual writes it can even write to itself. The
  alternative is a new primitive.

---

## 5. Designs tried and rejected, in order

### A. Group + latch + `c.act` (Solid-inspired)

- A wait group primitive (`c.group()`) shared by a `<Loading>` latch
  (loads under a boundary, revealed together) and a write transaction
  (saves inside it, committed or reverted together).
- `c.act(function* (c, ...) { c.set(lists, fn); yield api.move();
  yield c.refresh(lists); })`.
- Needs a first-load vs reload distinction.
- **Partly superseded:** the latch idea is still relevant for katode's
  `<Loading>`, but the write side moved on.

### B. `c.act` with callback steps and an automatic wait count

- No generators: the explicit `a` context ties writes to the run.
- Completion by counting: the fn, each `a.suspend` and each
  `a.refresh` add 1 and subtract 1 when done. Settle at 0.
- Entries tagged by the act are committed or reverted together.
- **Superseded by C.**

### C. Explicit transaction: `begin` / `apply` / `commit` / `rollback`

- Staged writes become visible at `apply()`. `commit()` releases the
  open ref, and it lands when the ref count reaches 0. `rollback()`
  lands at once.
- It handles ends anod can't see, like a socket ack.
- **Moved past:** too much lifecycle for the common case. The user
  wanted `t` mostly gone.

### D. Resource as base + log of entries, tagged by transaction

- `value = log.reduce((v, e) => e.fn(v), base)`.
- Entries leave when their transaction settles. The base is
  newest-request-wins, and every new base replays the pending entries.
- No center needed.
- The non-idempotent case is handled by a server watermark
  (`t.confirm(post, res.post, res.seen)`) or by a `QUEUE` policy.
- **Kept as a mechanism.** Its API (transaction tags) was dropped.

### E. The triad `c.set` / `c.post(r, op, send)` / `c.refresh`

- `c.post(r, op, send)`: an entry plus its request, written at the
  call site.
- `c.post([a, b], [opA, opB], send)` for atomic multi-resource posts.
- Default: one request at a time per resource, loads included, which is
  correct for any op without server help. `PARALLEL` is opt-in.
- **Rejected:** the send is written at the call site.

### F. Options object `{ reduce, send }` with action objects

- A Redux-style switch on `a.type`.
- Gives offline queues, batching and devtools for free.
- Dropped `c.post([a, b])`: the unit of atomicity is the resource. Two
  lists that commit together are one resource (`board`), and the lists
  are computes over it.
- **Rejected:** "drifted into Redux".

### G. `c.post(r, fn, arg)`: the function is the action type

- `resource(value, load, save)`, with `save(c, value, fn, arg)`
  dispatching on `fn === add`.
- **Moved on to** typed const enums.

### H. Typed const-enum handler, plus `c.send(thunk)`

```ts
const todos = resource<Todo[], TodoOps>(fromPage, (c, ...[type, arg]) => {
  switch (type) {
    case Op.Add: c.send(() => api.add(arg)); return list => list.concat(arg);
    ...
  }
});
c.post(todos, Op.Toggle, "a1");
```

- The handler runs once per post. It returns the replayable updater and
  hands over the request as a thunk.
- It type-checked with a numeric const enum and `(c, ...[type, arg])`
  for narrowing (`tsc` 6.0.3 `--strict`).
- **`c.equal(true)`** on the post context for "the answer is what's
  shown".
- **`keep(prev, next)`** (structural sharing) was dropped: per-row
  identity is a store's job.
- **Liked at the time,** later judged too complicated, and the user
  narrowed to one arg type.

### I. Detailed log-as-queue plan

- `_log` flat array `[stamp, updater, thunk, ...]`, `_handler`,
  `_base` (renamed `_svalue`), `_stime`.
- SERIAL by default: the log is the queue, with one index of the next
  unsent entry. Refreshes collapse into one load after the log drains.
- `p.version()`, `p.seen(n)` and `PARALLEL` for cooperating backends.
- **Estimate:** delete about 150 lines (the async write forms,
  abort-on-write, the `settleSave` table) and add about 120.

### J. (This session) Post/Request objects, WAITING state, pump, `c.act`

- **Verdict:** "over engineered. It doesn't feel like anod at all. Look
  at our sync model, look at the Channel."

### K. A save node whose writes are dep1-style links

- A `_save` chain through Channel waits (a save waits on the previous
  save), with value previews, a cascade on failure, and
  `c.set(r, v, fn | t)`.
- **Verdict:** "Ok now we're cooking." But passing the update fn at the
  call site is spaghetti, and the resource should own how it updates.
  Composition is still unsolved.

### L. Handler `(c, ...[type, arg])` returning an updater, plus a `save(handler)` box

- `c.send(thunk)`, run chains, refold and land.
- **Verdict:** "needlessly complicated".

### M. `resource<T, A>(value, fn(c, prev, arg))`

- `c.set(updater)` as the preview. A callback suspend means serial and
  a promise suspend means parallel. Refresh is a post with no arg.
- `save([todos, tags], (c, todo) => { c.post(todos, todo); c.post(tags, todo.tag); })`.
- **Verdict:** "your code examples make no sense."
- **Incoherences found afterwards:**
  - The one-arg `c.set(updater)` clashed with 1.0's
    `c.set(sender, value)`.
  - A callback wrapping a promise is awkward.
  - Refresh-as-undefined muddies the arg type.
  - It was unclear whether the resource or the save lands answers.
  - Capturing resources in `save` added nothing.

### N. A post is a run of the resource

- `resource(value, fn)`, where fn is the loader plus an arg.
  `refresh()` calls `fn(c, prev)`, and `c.post(r, arg)` calls
  `fn(c, prev, arg)` as a run with its own version.
- **Rule:** what fn returns is shown now; a promise it suspends on
  decides what stays.
- Requests run in parallel:
  - the shown value is the newest in-flight run's preview, else the
    base;
  - a full answer applies only if its run is newer than `_stime`, and a
    row (an updater) always applies;
  - a failed run falls back to the run below if that's still in flight,
    else to the base.
- Fields: `_run` (the shown run), `Run{_node, _time, _prev, _group,
  _value, _flag}`.
- **Composition:** `save(todos, tags)` is a sender, and
  `c.post(add, [todo, todo.tag])` passes one arg per resource. Previews
  land in one tick, answers land together, and a failure reverts its own
  preview.
- **Limit:** a per-item endpoint that returns the whole value while
  another request is in flight is wrong.
- **Verdict:** "still not right." Then: step back to first principles.

### O. The general, library-independent model

- base + a replayable intent log; intents owned by the remote (`apply`,
  `send`, `merge`); per-remote FIFO with batching; a base that only
  moves forward.
- **Composition comes in two kinds:**
  - a batch over several endpoints (display-atomic only);
  - a compound endpoint, meaning one intent over a tuple of remotes
    (truly atomic).
- **Verdict:** it mostly mirrors React, Solid and Replicache. "Does
  that mean there is no meaningful innovation?"
- **The answer given:** the core mechanics are Replicache's and solved.
  The one real difference from React and Solid is that a guess knows
  which answer retires it, because the resource owns the base. Room for
  something new:
  - Replicache semantics at signal weight;
  - provisional status flowing through the graph;
  - one canonical resource with derived views;
  - explicit atomicity.

### P. Guesses as waiters on the Channel

- **The mirror of the Channel:** readers wait on a node for the truth,
  and guesses wait on it to be replaced by the truth. One settle ends
  both.
- **The symmetry:** "a signal's pending writes land at the next flush;
  an async node's pending writes land at its next settle."
- Provisional means shown but not settled. Loading is its dual:
  requested but not settled.
- **Structure:** `_writes` on the Channel, 3-stride `[writer, value,
  time]`. A run started at `t` covers the writes stamped before `t`, so
  the version is the claim. Settle retires the covered writes and
  resumes their writers. Shown = base, or the newest remaining guess.
- A resource is a task that reads its own writes (`c.writes()`), and
  its runs never overlap. That gives serial order and batching for free,
  rollback without a snapshot, refresh as a run that covers nothing, and
  composition as an array await over writes.
- **Status as its own edge kind:** `c.pending(x)` subscribes to status,
  `c.get(x)` to value. Status nodes are allocated lazily, and
  `c.pending(compute)` lazily ORs its deps.
- **Open:** what retires a guess on a plain task, which never reads its
  writes.
- **Verdict:** "not quite there yet."

---

## 6. What has survived

Points no rejection has contradicted:

- Store intents or updaters, not values. That is what makes rollback
  and reordering trivial.
- The base is the server's value and only moves forward, by when the
  request started (`_stime`).
- The resource owns the prediction and the request. Call sites state an
  intent.
- One arg type per resource. Multi-op reducers belong to a store.
- Atomicity belongs to the endpoint. For all-or-nothing over several
  values, make it one resource over a tuple, with computes reading out
  the parts.
- Serial sends per resource make any operation correct without server
  help. Parallel needs idempotent ops or a server watermark.
- **Previews from one run land in one flush.** The snapshot rules
  already guarantee this.
- **`c.version()` is the tag a request carries** and the stamp the
  resource compares.
- **`c.equal(true)` on an answer** means "what's shown is right", so
  readers don't re-run.
- **Status needs its own notion,** separate from value changes. This
  also matters for katode's `<Loading>` (first load vs reload) and for
  "saving…" indicators.
- **Delete the case table:** abort-on-write, the async `r.set` forms,
  `c.set(r, v, fn)`, and the `settleSave` newest/older branches.

## 7. Why we keep failing to land it

Tensions we haven't reconciled:

1. **Simplicity of one resource vs composition.** Every model that
   makes one resource simple (one fn, one arg) leaves composition as a
   second mechanism bolted on. Every model that composes well (logs
   tagged by a transaction, wait groups, save boxes) makes a single
   resource heavy.
2. **Who owns the update vs who knows the context.** The resource
   should own predictions and requests. But a composite user action
   ("move this card") knows which resources move together, and the
   resource doesn't.
3. **Run once vs replay.** The prediction replays and the request
   doesn't. Every attempt to make "one function" do both either needs
   two returns (updater plus thunk: H, L), or gives up replay (value
   previews: K, N), which then needs cascades or fallback chains.
4. **Serial vs parallel.** Serial is correct and simple but needs
   deferred sends (thunks or runs). Parallel is what promises naturally
   are but needs server cooperation. Which one should be the natural
   reading of anod's existing suspend forms?
5. **New primitive vs extending the core.** A writable task (a Compute
   with `_pending`) unifies everything but raises: which settle retires
   a write on a node that doesn't read its writes, and do writes trigger
   runs? A new primitive is clearer, but it's another concept.
6. **Status.** Today pending piggybacks on value notifications. Any
   provisional-propagation idea needs status as a first-class edge, and
   it has to stay off the sync hot path.
7. **What "feels like anod" means concretely.** So far, roughly:
   - local clocks (versions), not global transitions;
   - two-way links that lifecycle cleans up;
   - flat strided arrays;
   - no coordinator objects;
   - reuse of the existing machinery (Channel, transact, `_pending`,
     the run/version model).

   Designs J, L and M added coordinator-ish objects or call-site
   plumbing, and lost.
8. **Innovation vs correctness.** The correct mechanics are known
   (Replicache). The breakthrough, if there is one, is probably in how
   they are expressed in a reactive graph: which edge, which field,
   which existing structure already is the log or the queue. It isn't
   in new semantics.

## 8. Threads worth pulling

Unverified hunches, offered as starting points:

- **The Channel analogy.** The Channel localized waiting-to-read. What
  localizes waiting-to-be-confirmed? Is a pending write a waiter, a
  responder, or a new edge kind? Is the writer ↔ resource link the
  write-side mirror of awaiter ↔ awaited?
- **`_pending` everywhere.** A signal's `_pending` already holds writes
  until the tick commits. Is "until the settle commits" the same field
  with a different commit point? What would the commit point be for a
  sync compute, a task, a resource?
- **Contextual writes,** meaning a run writing to its own node. A
  resource whose run consumes its own pending writes is a task with one
  extra dep. Does that make the resource disappear as a separate
  concept?
- **Status as a second output** of every async node, lazily
  materialized, so that pending flows through derivations only where
  someone reads it.
- **Composition without a box.** If writes are edges, is a "save" just
  a run that writes to several resources and awaits those writes? The
  snapshot rules already give one-flush previews. What, if anything, is
  missing for a unified rollback?
- **Two independent writers on one resource** should need no
  coordination beyond the resource's own ordering. Any design where
  they do is probably wrong.

## 9. What we'd like from you

- Your own reading of the problem. Does the framing in §2 and §7 miss
  something?
- An architecture that resolves the tensions in §7 and satisfies §4,
  ideally by reusing an existing anod structure rather than adding a
  new one.
- A concrete answer for:
  - a single resource with one endpoint (preview, request, overlapping
    calls, failure, refresh, push);
  - a composite user action over two resources (one endpoint, and two
    endpoints);
  - two unrelated parts of the app writing the same resource at once.
- What it deletes from today's resource, and whether it touches the
  sync hot path.
- Where you think the designs in §5 went wrong, if you see a pattern we
  don't.

---

## 10. What was decided (2026-11-24) and built (2026-11-25)

The resource is gone. Its two halves were different things, and each
already had a home:

- **The value** is a task. A task can be written: a plain `c.set(task,
  value)` is its value from now on, and takes the place of a load in
  flight.
- **The write** is a post: `c.post(fn, arg)` runs `fn(c, arg)` as a
  write that takes time.

One rule covers both verbs: **a write is committed when the run that
made it ends.** For any run but a post that is the tick, which
feat/snapshot built. For a post it is the post's settle: until then
what it wrote to a task is shown, then kept if the post succeeded or
dropped if it failed.

The spec is `docs/1.0-api.md`, section 10. The tests are
`test/writable*.test.js`, `test/task-write.test.js` and
`test/post*.test.js`.

### Where designs A to P went wrong

Each put the endpoint inside the value. Values and endpoints are
many-to-many: a todo list has three endpoints (add, remove, toggle),
and "move card" is one endpoint over two lists. A fused node then needs
a union arg (F, G, H) or a box around several resources (C, L, M, N).
Tensions 1 and 2 of §7 are that fusion. Tension 3 goes too: the
replayable half of a write is the updater passed to `c.set()`, which
the engine keeps, and the fn's body is the half that runs once.

### How the tensions of §7 ended

1. **One resource vs composition:** a post writes as many tasks as it
   likes. One mechanism.
2. **Who owns the update:** the post's fn: one function per endpoint,
   with its guess, its request and its answer. Call sites pass one arg.
3. **Run once vs replay:** updaters are kept in the log and replayed;
   the fn runs once.
4. **Serial vs parallel:** a request passed to `c.suspend()` as a
   function is unsent, and anod calls it in turn: one at a time per
   task, in the order the posts started. A promise is already sent.
5. **New primitive vs the core:** computes and tasks became writable
   (a `_pending` field in place of `_args`), and the post is a run, not
   a node.
6. **Status:** a task that posts have written is `LOADING`. Status as
   its own edge is still open, and still costs a reader run when
   loading ends with the same value.
7. **Feels like anod:** the log is one strided array on the Channel,
   the order of sends is the posts' own numbers, and nothing
   coordinates.

### Decisions made along the way

- **The cart is the model case.** Three clicks send three requests,
  one after the other, while the count shows the last click. An answer
  is written at its own post's place, under the later clicks.
- **A compute is brought up to date before it is written.** The plan
  was to clear the stale mark without running the fn. The break-it
  round showed that isn't safe: the compute keeps the deps of its last
  run, so it can miss a dep it reads now, or end in a cycle with a
  compute that now reads it. So a stale compute runs once at the call,
  as for a read, and a dep that changes in the same tick wins. A task
  is never run for a write: a stale one loads when next read.
- **A plain `c.set()` while posts are unsettled joins their order.**
  The earlier variant, under the guesses, made a write that read back
  as something else.
- **Guesses only on tasks.** A post's write to a signal or a sync
  compute is a plain write.
- **No node for the post.** Status and waiting go through the task. An
  error goes to the owner that posted.
- **Nothing a post runs sees half a tick.** Three break-it rounds
  found twenty-two bugs. Most came from running user code where a write
  landed: a request built its payload from half a batch, and a compute
  pulled there kept a value from a state that never was. A write to a
  task, every step of a post and a queued settle now run after the
  tick's writes have landed, in order, each at a time of its own.
- **Each write to a task is a step, and its updater runs when it
  lands.** It is replayed while posts hold writes, so a pushed message
  lands over a post's answer, not over its guess. This is the one place
  where a task differs from a signal: a signal's updater runs at the
  call.
- **Not built:** an explicit abort, parallel requests on one task,
  batching, and a task seeded until its first `refresh()`.
