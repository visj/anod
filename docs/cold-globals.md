# Task: remove five cold-path globals from internal.js

Status on `fix/round5`, 2026-11-22. Nothing in the repo has changed yet.

The engine's globals fall into two groups:
- **The reactive core:** the stamps, the dep stacks, the `checkRun` stack and the queues. These stay as they are.
- **The error model and the async runtime:** these were added one fix at a time.

This task covers the second group. Five of its globals hold state that already lives on the node, or that an existing mechanism can carry. They can go:

| Global | Replaced by | New flag bit |
|---|---|---|
| `FAILED` | `FLAG_FAILED` on the owner | bit 12 |
| `HOLDS` | `FLAG_HOLD` on the effect | bit 21 |
| `STEP` | `FLAG_LOADING \| FLAG_CALLBACK` together, which only `runStep` sets | none |
| `REJECTS` | the write queue (`postSettle`), as `settleLater` already uses it | none |
| `ROOTING` | `FLAG_RUNNING` on the killed tree's top node, which `startRoot` already sets | none |

All five were prototyped together in a scratch copy:
- **Tests:** `bun test` fails the same 11 known tests as before.
- **Coverage:** every new check was broken on purpose, and some test caught it each time (see Verification).
- **Size:** −108 / +39 lines.
- **Bits:** bits 24 and 26 stay free.

Steps 1–3 and 5 are cold. Step 4 touches the flush, so benchmark it before merging. Do each step as its own commit, in this order.

## Step 1: `FAILED` → `FLAG_FAILED`

`FAILED` lists the owners whose run failed and whose disposal waits for a child's shield. It is only read by `disposeHeld(node)`, which asks whether `node` is in it. The rest of the work is cleanup: removing entries that were disposed meanwhile.

1. Replace `/* Bit 12 is free. */` with:
   ```js
   /** On an owner whose run failed and whose disposal waits for a
    *  child's shield: no handler is asked about its teardown's error
    *  then either, as endRun() asks none now. */
   const FLAG_FAILED = 1 << 12;
   ```
2. Delete `var FAILED` and its comment.
3. In `endRun`, replace `FAILED.push(node)` with `node._flag |= FLAG_FAILED;`.
4. In `disposeHeld`, read the bit before the teardown, since `_dispose` resets `_flag`:
   ```js
   let owner = node._owner;
   /** Read first: the teardown clears the flags. */
   let failed = (node._flag & FLAG_FAILED) !== 0;
   ```
   Then delete the `let failed = false;` line and the loop over `FAILED`.

**What changes.** The leak described in `test/temp5/ownership.test.js:1760` can't happen any more. That leak is a failed node, torn down through its owner's `clearOwned`, that never leaves `FAILED`. Now the bit goes when the node is disposed, so there's no list left to clean up.

## Step 2: `HOLDS` → `FLAG_HOLD`

Every hold is also on `SHIELDS`: a hold is a shield that the step's end releases. So `HOLDS` is a subset of `SHIELDS`, and one bit says which entries are holds.

1. Add, before `FLAG_SINGLE`:
   ```js
   /** On an effect: its shield is a hold for one step (holdStep), which
    *  the step's end releases, unless shield() takes it over. */
   const FLAG_HOLD = 1 << 21;
   ```
2. Delete `var HOLDS` and its comment.
3. Make these replacements:

   | Where | Old | New |
   |---|---|---|
   | `shield()`, hold takeover | `unlist(HOLDS, this);` | `this._flag &= ~FLAG_HOLD;` |
   | `holdStep` | `HOLDS.push(effect);` | `effect._flag \|= FLAG_HOLD;` |
   | `releaseHold` | `if (unlist(HOLDS, node))` | `if (node._flag & FLAG_HOLD)` |
   | `heldChange` | `if (HOLDS.indexOf(node) === -1)` | `if (!(node._flag & FLAG_HOLD))` |

4. In `countOff`, right after the `unlist(SHIELDS, node)` check, add `node._flag &= ~FLAG_HOLD;`. When the shield goes, so does the hold.

**What changes.** Today a `HOLDS` entry can outlive its shield, for example when `endShields` or `endRun` ends it through `countOff`. If the node then takes a new shield with `shield()`, the old hold's `releaseHold` still finds the entry and removes the new shield. Clearing the bit in `countOff` closes that hole. No test covers this case yet (see Follow-ups).

A disposed node loses the bit when `_dispose` resets `_flag`. That's harmless: `releaseHold` would only call `unshield`, and `countOff` already returns false for that node.

## Step 3: `STEP` → existing flags

`STEP` says "this node's step callback is running". `runStep` already sets `FLAG_LOADING | FLAG_CALLBACK` before it calls the callback, and both bits are never set together anywhere else:
- `callbackFlags` gives `FLAG_SUSPEND` alone to a node that is loading.
- The async tails of `_update` clear `FLAG_CALLBACK` when they set `FLAG_LOADING`.
- `relay`, `settleHeldEffect` and the compute tail clear `FLAG_CALLBACK` after `runStep`.

Steps:
1. Delete `var STEP` and its comment.
2. Make these replacements:

   | Where | Old | New |
   |---|---|---|
   | `suspend()`, setup form | `this._flag & FLAG_LOADING && STEP !== this` | `(this._flag & (FLAG_LOADING \| FLAG_CALLBACK)) === FLAG_LOADING` |
   | `suspend()`, before the thenable check | `if (STEP !== this)` | `if ((this._flag & (FLAG_LOADING \| FLAG_CALLBACK)) !== (FLAG_LOADING \| FLAG_CALLBACK))` |
   | `suspendTo` | `flag & FLAG_LOADING && STEP !== node` | `(flag & (FLAG_LOADING \| FLAG_CALLBACK)) === FLAG_LOADING` |

3. In `runStep`, drop the `prev`/`STEP` save, restore and try/finally. The call becomes `value = fn(value);`.
4. In `runStep`'s doc comment, change "runs as STEP, loading" to "runs loading".

The `STEP` in `types/internal.d.ts` is an unrelated type brand. Leave it.

**What changes.** The nested case. Say node A's step callback causes node B's step to run, and B's callback uses A's context. Today `STEP` is B, so A counts as having passed an await. With the flags, A still counts as in its step. That matches how a running fn is already treated: nothing checks whether it is the innermost run.

## Step 4: `REJECTS` → the write queue (benchmark first)

`rejectWaiters` queues one rejection per waiter of a disposed task or resource, and `deliverRejects` delivers them after the disposal has finished. The write queue already does both of these things:
- It drains after `DISPOSES` in each pass.
- It skips a node that was disposed after its entry was queued.
- It takes queued settles (`settleLater`) with an allocated payload.

Steps:
1. Delete `var REJECTS` and its comment.
2. In `rejectWaiters`, replace the `REJECTS.push(...)` with:
   ```js
   postSettle(waiters[i], { _value: error, _fn: waiters[i + 2], _time: waiters[i]._time }, rejectLater);
   ```
3. In `rejectWaiters`' doc comment, change "queued on REJECTS" to "queued on the write queue".
4. Replace `deliverRejects` with:
   ```js
   /**
    * Delivers one rejection queued by rejectWaiters(), once the teardown
    * that queued it has finished: the drain skips a waiter that it
    * disposed, and one that ran again since never sees it.
    * @param {AsyncReceiver} awaiter
    * @param {{ _value: Defect, _fn: Function, _time: number }} payload
    * @returns {void}
    */
   function rejectLater(awaiter, payload) {
   	if (awaiter._time === payload._time) {
   		deliver(awaiter, payload._fn, payload._value, true);
   	}
   }
   ```
   The drain's own `try` around each updater already calls `collect(err)`, as `deliverRejects` did.
5. In `flush`, delete the `REJECTS.length !== 0` block, which includes its `TIME++`.
6. Delete `REJECTS.length !== 0 ||` from four places:
   - the flush's `while` condition;
   - the flush's `finally` check;
   - `queued()`;
   - and delete `REJECTS = [];` from `dropQueues`.
7. Update the comments that name `REJECTS` in `test/explore/dispose-waiters.test.js` and `test/temp2/async.test.js`.

**What changes:**
- **Phase:** rejections go out in the write phase instead of their own phase just before it. They run in queue order with writes that cleanups queued during the same disposal.
- **Time:** the `TIME++` that followed the rejections is gone. Rejections now run at the same time as the pass's writes. The tests don't notice, but check that this is intended.
- **Disposed waiters:** the drain skips a `FLAG_DISPOSED` waiter. `deliver` also lets a node that is DISPOSED and SHIELD at the same time through. I found no path that sets both, so this should make no difference.
- **Allocation:** one payload object per rejected waiter. This is cold.
- **Hot path:** this removes `REJECTS.length` from four checks: the flush loop condition, the flush's `finally`, `dropQueues` and `queued()`. The `finally` and `queued()` run on every idle `set()`. It's a removal, but the drain loop has moved 2–5% on minimal edits before (see the benchmarking notes). Measure with `bench/reactivity/run.js` on two rounds, both bound and unbound (`anod-ref.js`), against the commit before this step.

## Step 5: `ROOTING` → `FLAG_RUNNING` on the killed root

`ROOTING` counts root fns running at idle, so that a `c.fatal()` in a node they create waits for the fn to unwind. `waits(owner)` is `ROOTING > 0 && isKilled(owner)`. The root it waits for is the top of the killed tree, and `startRoot` already marks it with `FLAG_RUNNING` for the length of the fn.

`waits()` and the `startEffect` check only run in the idle branch. There no transaction is open, so no root that was created while busy can still be in its fn.

Steps:
1. Delete `var ROOTING` and its comment.
2. In `startRoot`, delete the `ROOTING++` and `ROOTING--` blocks. The `FLAG_RUNNING` set and clear stay.
3. Rewrite `waits`:
   ```js
   function waits(owner) {
   	if (KILLED.length !== 0) {
   		for (let next = owner; next !== null; next = next._owner) {
   			if (KILLED.indexOf(next) !== -1) {
   				return (next._flag & FLAG_RUNNING) !== 0;
   			}
   		}
   	}
   	return false;
   }
   ```
4. In `startEffect`, replace `err === UNWIND && ROOTING > 0` with `err === UNWIND && waits(owner)`. `owner` is already read before the run.

**What changes.** Take an effect of a finished tree B that is created inside root A's fn, and B gets a `c.fatal()`:
- **Today:** any running root fn defers B's flush, and the `UNWIND` is rethrown into A's fn, which unwinds even though A's tree is alive.
- **After:** B's flush runs at once, and A's fn goes on.

The new behaviour matches the doc comment on `waits()`: "One of another tree flushes now."

## Verification

After each step:
- Run `bun test` and compare the failing set with the 11 known failures, ignoring timings.
- Run `bun run test:all` before merging, for Node and dist.

The prototype also broke each new check on purpose, to confirm a test notices:

| Mutation | Tests failing |
|---|---|
| `disposeHeld`: `failed` always false | 2 ("a failing node whose disposal waits for a child's shield") |
| `releaseHold`: always unshield | 1 |
| The three step checks: step never recognised | 65 |
| `rejectLater`: never delivers | 54 |
| `rejectLater`: `_time` guard removed | **0** (it was 0 for `deliverRejects` too) |
| `waits`: always true / always false | 2 / 4 |

When you're done, delete the double blank lines left where the globals were. The prototype left two.

## Follow-ups

- **`_time` guard test:** add a test for step 4's `_time` guard. A waiter that runs again between the disposal and the delivery must not get the rejection. No test covers this today, before or after the change.
- **Stale hold test:** add a test for step 2's stale hold. A hold whose shield ended through `countOff`, followed by a new `shield()`, then the old hold's release: the new shield must stay.
- **Other-tree test:** add a test for step 5's other-tree case, so the new behaviour is pinned.
- **`TIME++`:** decide whether dropping the `TIME++` after the rejections is intended (step 4).

## Out of scope

These were looked at and stay:
- **`SHIELDS`:** dropping it without adding a node field means scanning `_owned` up the path on each release. That's quadratic for a large list of shielded rows.
- **`HELD`:** a delivery has to be stored while the fn runs, and nested runs each hold one. Two `Channel` fields could hold it, but that grows every channel and allocates channels that aren't needed today.
- **`KILLED`:** a bit doesn't work. Root and Effect `_dispose` reset `_flag` before `clearRun` asks `isKilled(owner)`, and keeping the bit alive would touch disposal, which is hot.
- **`ERRORS` and `SUPPRESSED`:** both are needed. Suppressed errors must come after the others, so a suppressed error is never the main error, and `firstAt` inserts at saved marks.
- **`UNHANDLED`:** it is already a single global record. It could only be simpler by dropping the rule that a handler registered after a decline is still asked.
- **The reactive core's globals** (`DBASE`, `FENCE`, `LEVELS`, `SCOPES`, the stacks and the queues): kept by decision.
