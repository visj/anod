# Async benchmarks

The async counterpart of `bench/reactivity`: the same scenarios written for each library that has an async runtime.

| Suite | What it is |
|---|---|
| `anod.js` | anod with callbacks, the only async form anod has. Continuations are `c.suspend(x, onResolve, onReject)`, a sequence of requests is a chain of steps, and a load with nothing to do after its request returns the promise for the task to adopt. |
| `anod-sync.js` | anod's sync form, written line for line like `reflex.js`: tasks read their inputs before the first `await` and then await plain promises, and consumers are sync effects that check `c.loading()` and return. A task that needs a dep still loading stays loading until the dep's settle re-runs it, as reflex's `read()` and Solid's `NotReadyError` do. This is the like-for-like comparison with Solid and reflex. Compare it with `anod.js` to see what `c.suspend`'s guarantees cost. |
| `solid.js` | Solid 2.0 (`@solidjs/signals`). Async memos return promises, a read of a pending memo throws `NotReadyError` and suspends the reader, and `flush()` follows each write. |
| `reflex.js` | Reflex with `@volynets/reflex-async`. `asyncDerived` sources capture their inputs before the first `await`, and effects read their committed values. Reflex has no async effect, so a side effect after an await is an `asyncDerived` plus an `effect`. |
| `baseline.js` | The floor: seven of the shapes in plain JavaScript, with the same `io()` and gate and no framework. `FLOOR` picks how consumers and steps wait: `sync` (plain calls from one reaction, the best a sync engine can do), `then` (a reaction per consumer and step, the callback form's floor), `await` (an async function per consumer, raw awaits), `guard` (`await` plus one checking reaction per await). A library's gap to its floor is its own overhead. |

## Running

```sh
bun run make                                   # the anod suites import ../../dist/index.js
node bench/async/run.js                        # all four, 3 rounds
node bench/async/run.js --rounds 2 --filter Chain anod solid
VALIDATE=1 node bench/async/anod.js            # correctness checks only
node bench/async/anod.js                       # one suite, mitata's table
```

`run.js` uses `bench/reactivity/run.js`: one fresh process per benchmark and library, libraries shuffled per round, and the median of each process's p50. Results are saved in `bench/async/runs/` (gitignored).

**To measure a change to anod**, build it somewhere else and point a second label at that build:

```sh
node bench/async/run.js anod anod-new=anod.js?ANOD_DIST=/path/to/copy/dist/index.js
```

The ratio columns compare each library against the first one.

**The floors** run next to the libraries, on the benchmarks they share:

```sh
node bench/async/run.js "floor-sync=baseline.js?FLOOR=sync" "floor-then=baseline.js?FLOOR=then" anod anod-sync reflex
```

## How an iteration works

**I/O.** Every load awaits `io(value)`, an already-resolved promise. All libraries await the same thing, so the numbers measure each framework's overhead around an await, not the I/O.

**Completion.** A `Gate` decides when an iteration is over. The iteration arms it with the value the final consumer must see, makes its writes, and waits until the consumers have reported that value (`gate.hit`) as many times as there are consumers. A library that delivers an intermediate or stale value doesn't finish the iteration early. The gate is armed before the write, since a library that settles synchronously reports during the write itself. It opens a microtask after the last report, so a consumer that reports from an async continuation has settled before the next iteration writes; otherwise those writes land while it still runs, and an engine that defers them merges ten writes into one run.

**Validation.** Before timing, each benchmark runs three iterations. Each must finish within a second, which catches a wrong value or a hang. A consumer that reports the target again after its iteration ended is logged (it did the work twice), except under `run.js`.

## The benchmarks

**Raw overhead**

| Benchmark | What it measures |
|---|---|
| Task: update | A write, a task that loads from it, and one consumer. |
| Task: await a settled task | A consumer that re-runs on a signal and reads a task that has already settled: no load in the iteration. |
| Spawn: update | An async side effect: a write, one load, a report. |
| Spawn: 100 awaits in a row | One activation awaiting 100 times: the cost of each await. |

**Composition**

| Benchmark | What it measures |
|---|---|
| Chain: 10 dependent tasks | Each task waits for the one before, then loads from its value. |
| Waterfall: 5 requests in one task | Sequential requests inside one task, each from the last result. |
| Fan-in: await 10 tasks | Ten parallel loads and one consumer waiting for all of them. |
| Fan-out: 1 task, 50 readers | One load feeding fifty consumers. |
| Diamond: 2 async branches | A loads; B and C load from A; D combines them. |

**Steps that write**

| Benchmark | What it measures |
|---|---|
| Steps: 10 writes, each seen before a settled wait | A run writes a signal that a compute and an effect read, then waits on a task that is already settled, ten times. Each step checks that the effect saw the write before it: in anod, a step's writes land and their effects run before a settled next step does, so the step waits behind them. The cost of that guarantee. |
| Steps: 10 writes, each seen before a request | The same, with a load after each write. The writes land before the load settles, so nothing waits. |
| Post: guess, request, answer | A post writes a guess to a task, sends a request, and writes the answer in its step; a reader reports once the task is no longer loading. anod only. |

Solid, reflex and anod-sync have no run of steps: the steps are an async function that a sync effect starts. A write made in the effect's own run is not seen until it ends, so the function waits once before its first write.

**Application patterns**

| Benchmark | What it measures |
|---|---|
| Typeahead: 10 keystrokes, last wins | Ten writes in a row: only the last query's result may land. |
| Dashboard: 20 widgets reload | Twenty independent loads on a shared filter, each with its own consumer. |
| Mount: 100 rows load, then unmount | Create 100 rows that each load their data, wait for all, dispose. |
| Errors: every other load fails | A failing load and a consumer that shows a fallback. |

## Notes on the libraries

- **Solid** 2.0.4 hands an effect's `error` handler the error the memo threw (earlier builds wrapped it in a `StatusError`, with the original as its `cause`; the suite accepts both). Its effects only see settled values.
- **Reflex**:
  - `execution.read()` stops at the first pending source, so a fan-in over pending sources discovers them one at a time and re-runs as each settles. That is its documented semantics, not a shortcut.
  - Effects can report an intermediate committed value. The gate ignores it.
- **What each library guarantees.** `c.suspend` (in `anod.js`) gives more than the others do. A step never runs once its run is stale or disposed, and its writes land, with their effects run, before a settled next step. Solid and reflex drop a stale result, but a stale async fn runs on after its `await`. `anod-sync.js` gives the same as they do.
- **anod:** in `anod.js`, a continuation over a settled task runs in the same tick, so "Task: await a settled task" finishes during the write.
