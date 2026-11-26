<!-- omit in toc -->
# anod

anod is a fast signal library where async work is part of the reactive graph. A value that loads is a node, a side effect that awaits is a node, and a write to a server is a write.

```sh
npm install anod
```

```ts
import { c, signal } from "anod";

const price = signal(10);
const quantity = signal(2);
const total = c.compute((c) => c.val(price) * c.val(quantity));

c.effect((c) => console.log("Total:", c.val(total)));
// Total: 20
c.set(quantity, 3);
// Total: 30
```

Every callback gets a context, `c`, and does its reading, writing and creating through it: `c.val()`, `c.set()`, `c.effect()`. The `c` you import is the global one, for code outside any callback. Reads are tracked through `c` instead of a global listener, which is what lets the graph follow a run across an `await`.

<!-- omit in toc -->
## What sets anod apart

<!-- omit in toc -->
### Async reads without races

A task is an async compute. When something it reads changes, it runs again, and the run it replaces is dropped: its `AbortController` is aborted, and a response that arrives anyway never lands.

A profile panel, where each click on a list loads that user:

```ts
import { c, root, signal } from "anod";

const userId = signal(1);

root((c) => {
	const user = c.task(userId, async (id, c) => {
		const res = await c.suspend(
			fetch(`/api/users/${id}`, { signal: c.controller().signal })
		);
		return await c.suspend(res.json());
	});

	c.effect((c) => {
		if (c.loading(user)) {
			console.log("Loading...");
		} else {
			console.log("Showing user", c.val(user).id);
		}
	});
});

c.set(userId, 2);
c.set(userId, 3);
// Loading...
// Showing user 3
```

There is no request id to compare and no `isMounted` flag to check. The requests for users 1 and 2 are aborted, and a response that arrived after the abort would be dropped too: user 1 can never show up in user 3's panel.

Dropping the old run is the default, not the only policy. A search box on a slow connection wants the request in flight to finish and show, and then one more search for what was typed meanwhile. That is a spawn with [`c.shield()`](#running-to-completion-with-cshield).

<!-- omit in toc -->
### Async writes that stay in order

A post is a write that takes time. What it writes to a task is shown at once. When the server answers, the write is kept, and if the request fails, it is dropped. Posts that write the same task send their requests one at a time, in the order they started.

Three fast clicks on a plus button, against a server that has 3 in stock:

```ts
import { root } from "anod";

/** A server that takes 100 ms to answer, and has 3 in stock. */
let stock = 3, stored = 1, sent = 0;
const api = {
	add: (n) => new Promise((resolve, reject) => {
		const id = ++sent;
		console.log(`  request ${id} sent`);
		setTimeout(() => {
			if (stored + n > stock) {
				console.log(`  request ${id} failed`);
				reject(new Error("Out of stock"));
			} else {
				console.log(`  request ${id} answered: ${stored + n}`);
				resolve({ quantity: (stored += n) });
			}
		}, 100);
	})
};

let plus;

root((c) => {
	c.recover((err) => console.log("Failed:", err.error.message));

	/** A task holds a value that lives on the server: here, the 1 the page was rendered with. */
	const quantity = c.task(() => 1);

	function add(c, n) {
		/** The guess: shown at once. */
		c.set(quantity, (q) => q + n);
		/** The request: sent once the clicks before it are answered. */
		c.suspend(() => api.add(n).then((cart) => {
			/** The answer: it takes the place of this click's guess. */
			c.set(quantity, cart.quantity);
		}));
	}

	c.effect((c) => {
		console.log(`Quantity: ${c.val(quantity)}${c.loading(quantity) ? " (saving)" : ""}`);
	});

	plus = () => c.post(add, 1);
});

plus();
plus();
plus();
// Quantity: 1
//   request 1 sent
// Quantity: 2 (saving)
// Quantity: 3 (saving)
// Quantity: 4 (saving)
//   request 1 answered: 2
//   request 2 sent
//   request 2 answered: 3
//   request 3 sent
//   request 3 failed
// Failed: Out of stock
// Quantity: 3
```

The first answer says 2 while the page shows 4, and the page keeps showing 4: an answer lands in its own post's place, under the clicks made since. The third request fails, and only the third click is taken back. There is no rollback code, no request queue and no version counter.

<!-- omit in toc -->
### Tracking that survives `await`

Most signal libraries track reads through a global "current listener", which is gone after the first `await`. anod tracks through `c`, so a read after an `await` subscribes like one before it, and a node created there is owned like any other.

```ts
c.spawn(async (c) => {
	const user = await c.suspend(fetchUser(c.val(userId)));
	/** Read after the await, and tracked: a change of theme runs the spawn again. */
	document.title = `${user.name} (${c.val(theme)})`;
	/** Created after the await, and owned: disposed when the spawn runs again. */
	c.effect(unread, (n) => setBadge(n));
});
```

<!-- omit in toc -->
### One snapshot per run

While code runs, the graph holds still. A write made by a run lands when the run ends, in one tick with every other write the run made, so nothing ever reads half of a change. That holds after an `await` too: what a continuation writes before its next suspend lands together.

```ts
import { c, signal } from "anod";

const fetchUser = (id) => Promise.resolve({ name: "Ada", email: "ada@example.com" });

const userId = signal(1);
const name = signal("?");
const email = signal("?");

c.effect((c) => console.log(`${c.val(name)} <${c.val(email)}>`));

c.spawn(async (c) => {
	const user = await c.suspend(fetchUser(c.val(userId)));
	c.set(name, user.name);
	c.set(email, user.email);
});
// ? <?>
// Ada <ada@example.com>
```

The effect never prints `Ada <?>`, and the spawn needed no `batch()`.

A write from outside any run, such as an event handler's, goes the other way: it has landed, with every effect run, when `c.set()` returns. The handler can read the result on its next line.

<!-- omit in toc -->
### Derived state you can write

A compute can be written, as a signal can. The write overrides what the compute derived until a dependency changes, and the fn then gets the written value as `prev`, so it decides whether to keep it. That covers state that is derived but that the user can also edit: a selection, a form field that starts from a server value.

```ts
import { c, signal } from "anod";

const items = signal(["a", "b", "c"]);
const selected = c.compute((c, prev) => {
	const list = c.val(items);
	return list.includes(prev) ? prev : list[0];
});

c.set(selected, "c"); // the user picks "c"
c.set(items, ["b", "c", "d"]); // still "c"
c.set(items, ["x", "y"]); // "c" is gone: "x"
```

<!-- omit in toc -->
### Failure and teardown are part of the model

* **One error shape.** Every failure is a `Defect` with an `error` and a `type`: `REFUSE` when a compute can't produce a value, `PANIC` when a run fails, `FATAL` when a whole tree ends. A compute refuses with `return c.refuse(x)`, which costs no `try`/`catch`.
* **`catch` and `finally` for a run.** `c.recover()` and `c.finalize()` work on async runs as on sync ones. An error that nothing handles walks up the owners, and none is dropped: when one flush has several, the caller gets all of them.
* **Teardown in a fixed order.** When a node runs again or is disposed, its controller is aborted, its children are disposed, and its `c.cleanup()` functions run, in that order every time.
* **Run to completion.** `c.shield()` lets an async side effect finish: a re-run, and the disposal of every owner above it, wait until it's done. A run that inserts a parent row and then its children is never cut off between the two.
* **Read without cancelling.** `c.defer()` reads a value for async work without letting a change to it restart the work in flight.

<!-- omit in toc -->
### Fast

In a benchmark shaped like a real list view (1,000 rows, each with its own signals, computes and DOM writes), anod takes 9–69% less time than [alien-signals](https://github.com/stackblitz/alien-signals) and 68–92% less than Solid 2.0's signals, and never allocates more than either. The full tables are under [Benchmarks](#benchmarks).

| Scenario | alien-signals | Solid 2.0 | anod |
| :-- | --: | --: | --: |
| Mount and unmount 1,000 rows | 1.16 ms | 7.19 ms | 1.06 ms |
| Edit one row | 239 ns | 1,889 ns | 191 ns |
| Toggle one row | 23.2 µs | 61.9 µs | 7.2 µs |
| Change theme | 139 µs | 1.03 ms | 90.9 µs |

* A write only marks what depends on it, and a compute runs when something reads it. A node that reads the same dependencies on every run allocates nothing to track them.
* A node with one dependency has a bound form, `c.compute(dep, fn)`, that skips tracking altogether, and `c.on(dep, fn)` is a 7-field node for the commonest job in a UI: writing one value to the DOM. The numbers above use neither.
* The async forms have callback variants that settle in the same tick, with no promise and no microtask.

<!-- omit in toc -->
### How it compares

[docs/reference](docs/reference/README.md) solves fourteen async problems in five ways: anod, React with TanStack Query, Solid 2.0, React with Jotai, and Svelte 5. Every version runs, and a harness checks that all five show the same thing. It is written to be fair, so it also says where anod is behind.

The short version: the others are strongest where async produces a value to display, in queries, reloads, transitions and boundaries. anod is strongest where async *does* something: side effects, writes, transactions and shutdown.

| Problem | anod | Elsewhere |
| :-- | :-- | :-- |
| An async side effect whose stale run must stop | `c.spawn()`, guarded like a task | Solid by splitting it into memos, the rest by hand |
| A read after an `await` that must be tracked | any `c.val()` | Jotai's `get` also does it; Svelte in the expression only; Solid doesn't |
| Overlapping optimistic writes | `c.post()`, no rollback code | Solid's `createOptimistic` is as good; TanStack's official recipe is wrong under overlap |
| A save that must finish before the next starts, or before teardown | `c.shield()` | a hand-written queue |
| A value read for a request, without restarting on its change | `c.defer()` | shadow the value by hand |
| Two async values shown from the same moment | an explicit join, `c.suspend([a, b])` | Solid and Svelte do it by default |
| Loading and error boundaries | none: check `c.loading()` and `c.error()` | Solid and Svelte have them |

<!-- omit in toc -->
## Table of contents

- [Basic usage](#basic-usage)
	- [The context `c`](#the-context-c)
	- [Sync reactivity](#sync-reactivity)
		- [Root](#root)
		- [Signal](#signal)
		- [Writing: `c.set()` and ticks](#writing-cset-and-ticks)
		- [Compute](#compute)
		- [Effect](#effect)
		- [Action](#action)
		- [Batching](#batching)
	- [Async reactivity](#async-reactivity)
		- [Task](#task)
		- [Spawn](#spawn)
		- [Writing to a task: `c.post()`](#writing-to-a-task-cpost)
		- [`c.suspend()`](#csuspend)
	- [Error handling](#error-handling)
		- [c.recover(), REFUSE, PANIC, c.fatal()](#crecover-refuse-panic-cfatal)
		- [c.finalize()](#cfinalize)
- [Bundling](#bundling)
- [The reactive graph in depth](#the-reactive-graph-in-depth)
	- [Eager creation, lazy pull](#eager-creation-lazy-pull)
	- [Dependency tracking](#dependency-tracking)
	- [Contextual helpers](#contextual-helpers)
		- [`c.equal()`](#cequal)
		- [`c.cleanup()`](#ccleanup)
		- [`c.refresh()`](#crefresh)
	- [Async state checks: `c.loading()` / `c.error()`](#async-state-checks-cloading--cerror)
	- [Evaluation helpers](#evaluation-helpers)
		- [`STABLE`](#stable)
		- [`EAGER`](#eager)
		- [`is()`](#is)
	- [Error recovery in depth](#error-recovery-in-depth)
		- [Recovery](#recovery)
		- [What the caller gets](#what-the-caller-gets)
		- [Fatal errors](#fatal-errors)
- [Async reactivity in depth](#async-reactivity-in-depth)
	- [The five delivery paths](#the-five-delivery-paths)
		- [1. Sync check with `c.loading()`](#1-sync-check-with-cloading)
		- [2. Await with `c.suspend()`](#2-await-with-csuspend)
		- [3. Callback (resolve, reject)](#3-callback-resolve-reject)
		- [4. Task callbacks with `c.suspend(task, onResolve, onReject)`](#4-task-callbacks-with-csuspendtask-onresolve-onreject)
		- [5. Generators: `yield`](#5-generators-yield)
	- [Deferred dependencies with `c.defer()`](#deferred-dependencies-with-cdefer)
	- [Abort controller with `c.controller()`](#abort-controller-with-ccontroller)
	- [Running to completion with `c.shield()`](#running-to-completion-with-cshield)
	- [Stale activation safety](#stale-activation-safety)
	- [A task's or spawn's `c` belongs to one run](#a-tasks-or-spawns-c-belongs-to-one-run)
	- [Manual versioning with `c.version()`](#manual-versioning-with-cversion)
- [Limitations](#limitations)
- [Benchmarks](#benchmarks)
	- [anod vs alien-signals by Stackblitz (Vue-js internal engine)](#anod-vs-alien-signals-by-stackblitz-vue-js-internal-engine)
	- [anod vs @solidjs/signals (Solid 2.0 beta)](#anod-vs-solidjssignals-solid-20-beta)
- [Status](#status)
- [Acknowledgements](#acknowledgements)
- [Contributing](#contributing)
- [License](#license)

## Basic usage

anod has these primitives:

| Sync | Async | Role |
| --- | --- | --- |
| Signal | | A value you write. |
| Compute | Task | A derived value. It runs when created, then only when read after a dependency changed. Both can be written too. |
| Effect | Spawn | A side effect. It runs again whenever what it reads changes, and owns the nodes it creates. |
| Action | | The slimmest node: it passes one dependency's value to a function, for small writes like setting a DOM property. |
| `c.set()` | `c.post()` | A write. A post is a write that takes time: what it writes to a task is shown at once, and confirmed or dropped later. |

A **root** owns the nodes created inside it and disposes them together.

### The context `c`

Every callback that anod calls gets a context as `c`. Whatever depends on who is asking goes through it:

| | |
| --- | --- |
| `c.val(x)` | Reads `x`, and subscribes this node to it. |
| `c.set(x, value)` | Writes `x`. |
| `c.compute()`, `c.task()`, `c.effect()`, `c.spawn()`, `c.on()` | Create a node. A root, effect or spawn owns the nodes it creates, and disposes them when it runs again or is disposed. |
| `c.cleanup()`, `c.recover()`, `c.finalize()`, ... | Register what this run needs done later. |

Reading without subscribing needs no context: `x.get()` returns the current value from anywhere.

anod also exports a global `c`, for code that runs outside any callback: top-level code, event handlers, timers. It writes with `c.set()` and posts with `c.post()`. It can create nodes too, but nothing owns them: they live until they are garbage collected, or until you dispose them.

Inside a callback, use the callback's own `c`. Naming the parameter `c` in every callback, as the examples here do, shadows the outer one, so the nearest context is always the one in reach.

The examples below use the global `c` where they can, to stay short. An app creates its nodes inside a `root()`.

### Sync reactivity

#### Root

A root owns everything created through its `c`, and handles the errors that nothing below it handled.

```ts
import { root, type RootContext } from "anod";

const app = root((c: RootContext) => {
	// Create signals, computes and effects here
});
// Later, when you're done with it
app.dispose();
```

#### Signal

A signal holds a value. `signal.get()` returns it, `c.val(signal)` returns it and subscribes, and `c.set(signal, value)` writes it.

A write notifies subscribers when the new value is not `===` the current one. Pass `false`, `signal(value, false)`, for an object that you change in place. Such a signal notifies on every write, without comparing, and its updater may return nothing to keep the same object.

There is no custom equality function. To react only when part of an object changes, read that part through a compute: `c.compute(user, (u) => u.name)` re-runs its readers only when the name changes. Different readers can care about different parts, and `c.equal()` covers anything more custom.

```ts
import { c, signal } from "anod";

const name = signal("Vilhelm");
const shape = signal({ job: "dev", hobby: "fidology" }, false);

/** get() returns the current value, and subscribes to nothing. */
console.log(name.get());

c.effect((c) => {
	/** c.val() reads and subscribes: the effect runs again when either changes. */
	console.log(c.val(name), c.val(shape));
});

/** Written from outside any run: the effect has run again when c.set() returns. */
c.set(name, "Leif");

/** An updater gets the current value. */
c.set(name, (prev) => prev + " Eriksson");

/**
 * A mutable signal is convenient for a structure you change in place.
 * Returning nothing keeps the same object, and still tells every subscriber.
 */
c.set(shape, (s) => {
	s.job = "self-employed";
});
```

`c.touch(x)` tells the subscribers of a signal or a compute that it changed, without writing it: for a value changed in place. It lands as `c.set()` does.

#### Writing: `c.set()` and ticks

`c.set(x, value)` is the only way to write, and it writes a signal, a compute or a task. `value` can be an updater, `(prev) => next`.

When the write lands depends on where it is made:

* **From outside any run**, such as an event handler, a timer or top-level code, the write is a tick of its own. Everything that depends on it is up to date when `c.set()` returns, effects included.
* **From a run**, the write is queued. It lands when the run ends, in one tick with every other write queued by then. A run is any code that anod calls: the fn of a compute, an effect, a root or a `batch()`, a cleanup, a handler. Until the run ends the graph holds still, so a read after your own write still gives the old value.

```ts
import { c, signal } from "anod";

const celsius = signal(20);
const fahrenheit = signal(68);

c.effect(fahrenheit, (f) => console.log("fahrenheit:", f));
c.effect((c) => {
	c.set(fahrenheit, c.val(celsius) * 1.8 + 32);
	/** Not landed yet: this run still sees the graph it started with. */
	console.log("during the run:", fahrenheit.get());
});

c.set(celsius, 30);
console.log("after the write:", fahrenheit.get());
// fahrenheit: 68
// during the run: 68
// during the run: 68
// fahrenheit: 86
// after the write: 86
```

A few rules follow from this:

* **Nothing reads half of a change.** Computes and effects run only once a tick's writes have all landed.
* **An updater runs at the call**, on the value that the writes queued before it will leave. Two updaters in one tick both count. A task's updater is the exception: it runs when its write lands (see [Writing to a task](#writing-to-a-task-cpost)).
* **A node that writes what it reads runs again** in the next tick. One that never stops is stopped with a `"Cycle detected"` error.
* **After an `await`, the code up to the next `c.suspend()` is one run.** Its writes land together when it ends. Write through the node's own `c` there: the global `c` can't know that it is inside a run after an `await`, so each of its writes would be a tick of its own.
* **`dispose()` and `refresh()` follow the same rule**: called from a run, they take effect when the run ends.

#### Compute

A compute is a derived value. It subscribes to the signals and computes it reads, and is out of date when any of them changes.

```ts
import { c, signal, LAZY } from "anod";

const temp = signal(10);

/**
 * A compute runs when it is created: this prints at once. After
 * that, it runs only when it is read after a dependency changed.
 */
const feelsCold = c.compute((c) => {
	console.log("Evaluating weather");
	return c.val(temp) < 0;
});

/** LAZY skips the first run too: this one runs when it is first read. */
const shiver = c.compute((c) => (c.val(feelsCold) ? "Brr" : ""), "", LAZY);

c.set(temp, 15); // nothing reads feelsCold, so nothing prints

c.effect((c) => {
	/**
	 * feelsCold is out of date here, so reading it runs it first:
	 * the console prints 'Evaluating weather', then 'Not too bad'.
	 */
	console.log(c.val(feelsCold) ? "Feels cold" : "Not too bad", c.val(shiver));
});

c.set(temp, 5); // evaluates, but it is still not cold: the effect doesn't run
c.set(temp, -10); // from warm to cold: the effect prints 'Feels cold Brr'
```

Every node also has a single-dependency form: `c.compute(dep, (value, c) => ...)`. It is bound to that one dependency for good and tracks nothing else, which makes it both faster and simpler. Prefer it whenever a node reads one thing.

```ts
import { c, signal } from "anod";

const name = signal("Vilhelm");
const isSelf = c.compute(name, (val) => val === "Vilhelm");
c.effect(isSelf, (self) => console.log(`Is it me? ${self}`));
```

A compute can be written with `c.set()`, as a signal can. The write overrides what the fn derived, until a dependency changes: the fn then runs again, and gets the written value as `prev`, so it can keep it. This is derived state that the user can also edit, such as an input that starts from a server value, or a selection that survives while its item is still in the list:

```ts
import { c, signal } from "anod";

const items = signal(["a", "b", "c"]);
const selected = c.compute((c, prev) => {
	const list = c.val(items);
	return list.includes(prev) ? prev : list[0];
});

c.set(selected, "c"); // the user picks "c"
c.set(items, ["b", "c", "d"]); // still "c"
c.set(items, ["x", "y"]); // "c" is gone: "x"
```

* A compute is brought up to date before it is written, as for a read: one that is out of date runs once, and the write then overrides it. A compute with a reader is always up to date, so nothing runs.
* A dependency that changes after the write runs the fn again. So does one that changes in the same tick, whichever was written first.
* The write replaces an error. An updater, `c.set(node, (value) => next)`, runs at the call, as a signal's does.

#### Effect

An effect is a side effect that runs again when what it reads changes.

```ts
import { c, signal } from "anod";

const counter = signal(0);
c.effect(counter, (val) => {
	console.log(`Val is ${val}`);
});

/**
 * Each write from outside a run is a tick of its own,
 * so this prints 10 more times, once for each write.
 */
for (let i = 0; i < 10; i++) {
	c.set(counter, (n) => n + 1);
}
```

An effect owns the nodes it creates. When it runs again or is disposed, they are disposed first.

```ts
import { c, root, signal } from "anod";

const allow = signal(false);
const message = signal("hello");

root((c) => {
	c.effect(allow, (allowed, c) => {
		if (allowed) {
			c.cleanup(() => {
				console.log("disposing logger");
			});
			c.effect(message, (mess) => {
				console.log(mess);
			});
		}
	});
});

c.set(allow, true); // inner effect created, prints "hello"
c.set(message, "world"); // inner effect runs again, prints "world"
c.set(allow, false); // prints "disposing logger", inner effect disposed
c.set(message, "ignored"); // nothing happens: no inner effect exists
```

#### Action

An action is the slimmest node, for the most common job in a UI: passing one value to the DOM. `c.on(dep, fn, args)` calls `fn(value, args)` with the dependency's value now, and again each time it changes. That's all it does.

```ts
import { root, signal } from "anod";
root((c) => {
	const name = signal("anod");
	const el = document.createElement("span");
	c.on(name, (val) => {
		el.textContent = val;
	});
});
```

`fn` gets no context, and its reads aren't tracked: the action is bound to its one dependency for good. `args` is passed as `fn`'s second argument, so one shared function can serve many actions without a closure for each:

```ts
function setTitle(val, el) {
	el.title = val;
}
for (const el of rows) {
	c.on(title, setTitle, el);
}
```

An action has no cleanups, children or async variant, and takes no options. That makes it much smaller than an effect: 7 fields instead of 12. The root or effect that creates it disposes it and recovers its errors: an error in its function, or in a compute it is bound to, goes to its owner's `c.recover()` handlers, and the action is disposed, as an effect would be. In each pass of the flush, actions run after the effects. The node has `dispose()`, `is()` and `refresh()`.

Use an effect for anything that reads more than one value, or needs cleanups, children of its own or async work.

#### Batching

`batch(fn)` makes the writes in `fn` one tick. Without it, each `c.set()` from outside a run is a tick of its own.

```ts
import { c, signal, batch } from "anod";

const first = signal("Ada");
const last = signal("Lovelace");
c.effect((c) => {
	console.log(`${c.val(first)} ${c.val(last)}`);
});

/**
 * Without batch: two ticks, and the effect runs twice.
 * With batch: one tick, and the effect runs once, with both values.
 */
batch(() => {
	c.set(first, "Grace");
	c.set(last, "Hopper");
});
```

A run never needs `batch()`: its writes are one tick already (see [Writing](#writing-cset-and-ticks)).

### Async reactivity

A task is an async compute and a spawn is an async effect. Each can wait on promises and on each other, and they share one guard: when a node runs again or is disposed, whatever its previous run was waiting on is dropped. A write has an async counterpart too: `c.post()`, a write that takes time.

#### Task

A task is an async compute. Like a compute, it runs when it is created, and after that only when it is read after a dependency changed.

```ts
import { c, root, signal } from "anod";

const userId = signal(1);

root((c) => {
	/**
	 * A task's fn returns a promise. While it loads, .get() returns
	 * the previous value: the seed, or undefined, on the first run.
	 * When it settles, its readers are told.
	 */
	const user = c.task(userId, async (id, c) => {
		const res = await c.suspend(fetch(`/api/users/${id}`));
		return res.json();
	});

	/**
	 * A spawn awaits a task through c.suspend(). While the
	 * task loads, the spawn waits, and it resumes with the value.
	 */
	c.spawn(async (c) => {
		const data = await c.suspend(user);
		console.log(data.name);
	});
});

/**
 * The task fetches again, and the response of the old request is
 * dropped if it is still on its way. A spawn that is waiting on
 * the task keeps waiting, and resumes with the new user: it prints once.
 */
c.set(userId, 2);
```

Readers of a task run when it starts loading again, while it keeps its old value, so `c.loading(task)` sees the reload. They run again when it settles, even to an equal value. A task that re-runs while it is still loading doesn't tell them twice.

#### Spawn

A spawn is an async effect. It runs when created, runs again when what it reads changes, and can await promises and tasks. When it runs again, whatever its previous run was waiting on is dropped: `c.suspend()` never resumes it.

```ts
import { c, root, signal } from "anod";

const url = signal("/api/data");

root((c) => {
	c.spawn(async (c) => {
		const endpoint = c.val(url);
		c.cleanup(() => {
			console.log("previous run cleaned up");
		});
		const res = await c.suspend(fetch(endpoint));
		const data = await c.suspend(res.json());
		console.log(data);
	});
});

/**
 * The first run is waiting for its fetch. The write runs the
 * spawn again: the cleanup runs, and the old run's c.suspend()
 * never resumes, whenever its fetch comes back.
 */
c.set(url, "/api/other");
```

#### Writing to a task: `c.post()`

A task holds a value that comes from elsewhere, usually a server. Its fn loads the value, and `c.set(task, value)` writes it. What the write means depends on whose `c` makes it.

**A plain write**, made through any `c` but a post's, is the task's value from now on, as a message pushed by the server or a cached answer is.

* It never touches a post. While posts are unsettled, a plain write joins their order: it shows at once, and no post or request is dropped (see the table below).
* It takes the place of the task's own load, if the fn is loading at that moment. That load started before the write, so it can only bring older data: its controller is aborted, and what it delivers later is dropped. Nodes waiting on the task resume with the written value.
* It never runs the task. A task whose dependency has changed still loads when it is next read, and gets the written value as `prev`.
* An updater, `c.set(task, (value) => next)`, runs when the write lands, not at the call as a signal's does.

**A post's write** is a guess. `c.post(fn, arg)` runs `fn(c, arg)` now, with the post as `c`, and a `c.set(task, value)` made through that `c` doesn't replace the task's value. The task keeps the value it had, and next to it a list of the writes made since, each with the post that made it. What the task shows is its value with those writes applied in order.

* When a post settles, its writes become part of the task's value.
* When a post fails, its writes are taken out of the list, and the ones after them are applied again. A failure takes back its own writes and nothing else.

A cart that holds 1, two clicks on plus, each a post that writes `(q) => q + 1`, sends a request and writes the answer:

| Event | The task's value | Writes since | Shown |
| :-- | --: | :-- | --: |
| Click A | 1 | A: +1 | 2 |
| Click B | 1 | A: +1, B: +1 | 3 |
| A's request answers 2 | 1 | A: +1, A: 2, B: +1 | 3 |
| A settles | 2 | B: +1 | 3 |
| B's request fails | 2 | | 2 |

A's answer went next to A's guess, under B's write, so the page kept showing 3. A plain `c.set(cart, 10)` at any point goes to the end of the list as a write that is settled already: the page shows 10, and A and B go on as before.

The same thing with a list of todos:

```ts
import { root } from "anod";

root((c) => {
	const todos = c.task(async (c) => {
		const res = await c.suspend(fetch("/api/todos", { signal: c.controller().signal }));
		return res.json();
	}, []);

	/** One function per endpoint: its guess, its request, and the answer. */
	function add(c, todo) {
		c.set(todos, (list) => [...list, todo]);
		c.suspend(() =>
			fetch("/api/todos", { method: "POST", body: JSON.stringify(todo) })
				.then((res) => res.json())
				.then((saved) => {
					c.set(todos, (list) => list.map((t) => (t === todo ? saved : t)));
				})
		);
	}

	function remove(c, id) {
		c.set(todos, (list) => list.filter((t) => t.id !== id));
		c.suspend(() => fetch("/api/todos/" + id, { method: "DELETE" }));
	}

	c.effect((c) => {
		console.log(c.val(todos).map((t) => t.text).join(", "), c.loading(todos) ? "(saving)" : "");
	});

	document.querySelector("#add").onclick = () => c.post(add, { id: crypto.randomUUID(), text: "Milk" });
	document.querySelector("#clear").onclick = () => c.post(remove, todos.get()[0].id);
	document.querySelector("#reload").onclick = () => todos.refresh();
});
```

`c.post()` is on the global `c`, on roots, effects and spawns, and on a post's own `c`. A post ends with what its fn does:

* **Nothing:** it settles in the tick it started in.
* **`c.suspend(request)`:** `request(resolve, reject)` is the post's request, and a promise it returns is adopted. In a fn that returns no promise, the request's outcome ends the post.
* **A promise it returns,** as an async fn does: the post ends when it settles. Inside it, `await c.suspend(request)` gives the request's answer.

```ts
async function setQuantity(c, n) {
	c.set(qty, n);
	const answer = await c.suspend(() => api.putQuantity(n));
	c.set(qty, answer.quantity);
}
```

* **Requests are sent in order.** A request passed to `c.suspend()` as a function is called when it is the post's turn: posts that write the same task send one at a time, in the order they started. Three clicks on a plus button send three requests, one after the other, while the count shows the last click at once. Posts that write different tasks send at once. A promise passed to `c.suspend()` is a request already sent, which nothing can order, so it is returned as it is.
* **An answer lands in its own post's place.** A write a post makes when its request is answered goes where its first write went: under the writes that other posts made since. The answer to the first click never overwrites the third.
* **Values and updaters.** A value, `c.set(task, 4)`, is what the task shows until a later write. An updater, `c.set(task, (v) => v + 1)`, is kept and replayed when the writes before it change: when an earlier post fails, or its answer differs from its guess.
* **One request, several tasks.** A post can write any number of tasks. Its writes land in one tick, and are kept or dropped together. A post that makes two requests in sequence keeps its writes shown until both are done.
* **The task is loading meanwhile.** While a post that wrote a task is unsettled, `is(LOADING)` is true, `c.loading(task)` sees it, and a node that awaits the task waits for the value the posts leave. The task doesn't run its own fn until they have settled: a load in flight when the first write lands is dropped, since nothing can tell whether it read the server before or after the post, and the task loads again afterwards. So do a dependency that changed and a `refresh()` made meanwhile.
* **A plain updater written while posts are unsettled** is replayed like a post's, so a message the server pushes meanwhile is applied over a post's answer, not over its guess.
* **Nothing sees half a tick.** A post's request is sent, and its failure handled, once every write of the tick that started it has landed.
* **A post runs to completion.** Nothing re-runs or disposes it, not even the disposal of the owner that posted.
* **A failed post** goes to the `c.recover()` handlers of the owner that posted, as a `PANIC`. With none, the flush throws it: to the caller of `reject()`, or as an unhandled rejection.
* **Signals and computes** are written by a post as by any run: a plain write, which a failure doesn't undo.

#### `c.suspend()`

`c.suspend()` guards an `await`: if the node has run again or been disposed since the suspend was issued, the continuation never resumes. A stale async result can't write to state that has moved on.

It is the easiest way to handle staleness, not the only one. When you need the stale continuation to run, you can check `c.version()` yourself (see [Manual versioning](#manual-versioning-with-cversion)).

```ts
import { c, root, signal } from "anod";

const load = (url) => new Promise((r) => setTimeout(() => r(`data from ${url}`), 100));
const url = signal("/a");

root((c) => {
	/** A plain await: nothing stops the stale run once its promise resolves. */
	c.spawn(async (c) => {
		const data = await load(c.val(url));
		console.log("await:  ", data);
	});

	/** A suspended await: the stale run never continues past it. */
	c.spawn(async (c) => {
		const data = await c.suspend(load(c.val(url)));
		console.log("suspend:", data);
	});
});

c.set(url, "/b");
// await:   data from /a   <- the run that the write replaced still finishes
// await:   data from /b
// suspend: data from /b
```

The code between two suspends is a step, and a step is one run: what it writes lands when it ends, in one tick (see [Writing](#writing-cset-and-ticks)). A step ends at its next `c.suspend()`, or when the fn returns or throws. One that ends in a plain `await` instead has its writes land shortly after, from a microtask.

While the run waits at `c.suspend()`, no step is open: a write through its `c` from a listener the run registered, such as a socket's message handler, is a write from outside, and has landed when `c.set()` returns. anod can't see a run wait at a plain `await`, so a listener's write then is taken for the step's, and lands from a microtask too. Wait with `c.suspend()` where a listener writes meanwhile.

A continuation that the guard lets through runs as current. Between the guard's check and the continuation, other jobs already in the microtask queue run, such as a second fetch finishing in the same tick. A re-run or disposal of that node they cause waits until the step ends, and follows then. Only the node waits: its owners re-run or tear down at once. A raw `await` of an unguarded promise is no step end, so the node stays held across it. A step that ends the run, by returning or throwing, ends it first: its value settles, or its error reaches the run's handlers, before the re-run starts.

This holds for `await c.suspend(x)`. Chaining after the guard, as `await c.suspend(p).then(f)` or `await Promise.all([c.suspend(a), c.suspend(b)])`, is not supported: the step ends before the continuation resumes. Chain inside it instead: `c.suspend(p.then(f))`, `c.suspend([a, b])`.

### Error handling

#### c.recover(), REFUSE, PANIC, c.fatal()

A node that can't produce a value, or can't finish its run, fails with a `Defect`: an object with an `error` field (the value, anything you like) and a `type` field, `REFUSE` or `PANIC`, and `FATAL` for a tree that ended. An owner can also end its whole tree with `c.fatal(x)`. What a node can do depends on its context, as everything else it does goes through `c`:

| Context | Can do |
| --- | --- |
| compute, task | `return c.refuse(x)`, or `c.panic(x)` |
| root, effect, spawn | `c.panic(x)`, or `c.fatal(x)` |
| action | any `throw` |
| the global `c` | nothing: wrap your app in a `root()` for error handling |
| anywhere | any other `throw` is a `PANIC` |

* **`c.refuse(x)`**: a compute can't produce a value. It doesn't throw, so `return c.refuse(x)` costs no `try`/`catch`.
* **`c.panic(x)`**: the run fails. A thrown error, an engine error and a rejected promise are panics too.
* **`c.fatal(x)`**: the tree can't go on. It ends the tree at once: no handler is asked, the tree is torn down, and the flush throws a `Defect` with type `FATAL`.

Expected errors that are part of your data are better as plain values, such as `{ ok: true, value } | { ok: false, error }`: anod never looks inside a returned value.

Roots, effects and spawns take `c.recover()` handlers. A handler that returns has handled the error. One that throws passes what it throws on: `throw err` passes the same error to the next handler and up the owners, `c.panic(x)` a new one, and `c.fatal(err)` escalates it. An effect has no value to refuse, so a `REFUSE` that reaches it, by reading a refused compute, becomes a `PANIC` with the same error: a handler only ever sees `PANIC`.

```ts
import { root, signal } from "anod";
root((c) => {
	// Root-level handler: report what nothing below handled
	c.recover((err) => {
		console.error("Unhandled:", err.error);
	});

	const url = signal("/api/data");
	c.spawn(async (c) => {
		c.recover((err) => {
			if (!(err.error instanceof TypeError)) {
				throw err; // not ours: pass it on to the root
			}
			console.warn("Network error, retrying on next change");
		});
		const res = await c.suspend(fetch(c.val(url)));
		if (!res.ok) {
			c.panic("Server returned " + res.status);
		}
		console.log(await c.suspend(res.json()));
	});
});
```

#### c.finalize()

Effects, spawns, computes and tasks support `c.finalize()` for guaranteed cleanup at the end of the current activation, regardless of whether it succeeded or threw. `cleanup` runs at the start of the _next_ run. `recover` handles errors, and `finalize` runs at the end of _this_ run. Together, `recover` and `finalize` work like a `try/catch/finally` clause, with one difference in order: a failed run's finalizers run before its `recover` handlers, so a handler sees the run already closed.

The primary use case is async effects that acquire resources mid-activation and need guaranteed release. Without `finalize` , you'd have to duplicate cleanup logic in both the normal path and `recover` .

```ts
import { root, signal } from "anod";
import { openDB } from "idb"; // IndexedDB with promises

root((c) => {
	const record = signal({ id: 1, name: "Ada" });
	c.spawn(async (c) => {
		c.shield(); // Run to completion: updates and disposal wait until we commit
		const db = await c.suspend(openDB("mydb"));
		const tx = db.transaction("store", "readwrite");
		const store = tx.objectStore("store");
		/**
		 * try:     insert the record (may throw on duplicate key)
		 * catch:   recover aborts the transaction, keeps the effect alive
		 * finally: finalize always closes the database handle
		 */
		c.finalize(() => db.close());
		c.recover((err) => {
			tx.abort();
			console.warn("Write failed, rolled back:", err.error);
		});
		await c.suspend(store.add(c.val(record)));
		await c.suspend(tx.done);
	});
});
```

A few things to note:

* Multiple `finalize` calls accumulate and run forward in registration order
* A finalizer that throws fails the run with a `PANIC`, as a cleanup does (see [`c.cleanup()`](#ccleanup)), but it never replaces the run's own error, unlike a throw inside a JS `finally`: it reaches the caller after it (see [What the caller gets](#what-the-caller-gets))
* `finalize` does not bubble to parent effects, it's scoped to the activation it was registered in
* When a re-run or dispose interrupts an activation still in flight, its finalizers run right after its controller is aborted, before its children are disposed and its cleanups run. A run that completes has run them already, so they always come before the teardown of the same activation
* A task's finalizers run when its run settles, before its readers see the value; one that throws fails the task with a `PANIC`. On a sync compute, they run when the fn returns
* This differs from `cleanup`, which runs in reverse order (stack unwinding). Finalize is sequential post-completion work, not resource teardown

## Bundling

anod is written in plain JavaScript with JSDoc types, so one source serves two type systems: TypeScript, through the shipped `.d.ts` files, and Google's Closure Compiler, with which it is safe to use ADVANCED_OPTIMIZATIONS. Closure once had experimental TypeScript support, but it was discontinued, and it reads JSDoc types only.

The npm package ships both the minified build, in `dist/`, and the raw source, in `src/`. Bundlers pick the build by default, and the `src` export condition picks the source.

The context `c` is the node itself, and its methods live on prototypes. Ordinary bundlers can't tree-shake methods out of a prototype, so they keep all of anod, which is about 14 kB minified and gzipped; to my knowledge, only Closure Compiler can drop the methods you don't call. The build mangles anod's internal property names, and the name map ships as `anod/mangle.json`, so a library that extends anod can minify its own code with the same names.

## The reactive graph in depth

This section covers the internal evaluation model and the context helper methods that control it.

### Eager creation, lazy pull

When a compute or task is created, it runs immediately to establish its initial value and subscribe to its dependencies. After that first run, it becomes lazy: it only re-evaluates when something reads it. This means a compute with no subscribers accumulates staleness markers but does no actual work until someone calls `.get()` or reads it through `c.val()` .

Effects and spawns are different: they are always push-based. When their dependencies change, they are enqueued into the flush loop and re-run automatically, without anyone needing to pull them.

### Dependency tracking

Dependencies are tracked dynamically at runtime. When your callback calls `c.val(sender)` , a bidirectional link is created between the sender and the receiver. On re-run, anod reconciles the dependency list: new deps are added, stale deps are removed, reused deps are kept in place. This all happens in a single pass.

The bound signature `compute(dep, fn)` skips dependency tracking entirely. The single dependency is fixed at creation time. This is significantly faster for the common single-dep case and avoids all reconciliation overhead.

Anod's internal dependency reconciliation algorithm is designed to avoid allocation pressure in the update path. For nodes that read the same dependencies every run, they are re-used, and no additional objects are allocated.

### Contextual helpers

#### `c.equal()`

Lets you control whether downstream subscribers are notified after a compute re-runs. By default, anod uses `!==` — if the new value is a different reference, subscribers are notified. `c.equal()` gives you full control: you perform the comparison yourself and tell anod the result.

* `c.equal()` or `c.equal(true)` — "my result is equal to the previous one, don't notify subscribers"
* `c.equal(false)` — "my result changed, always notify subscribers" (even if `===` would say otherwise)

It applies to a result returned synchronously. A task that settles after an `await` always notifies, since its subscribers were told it started loading and must see it end.

```ts
import { root, signal } from "anod";
import { deepEqual } from "some-util";

root((c) => {
	const userId = signal(1);
	const profile = c.compute((c, prev) => {
		const data = fetchProfileSync(c.val(userId));
		c.equal(deepEqual(data, prev));
		return data;
	}, null);
});
```

#### `c.cleanup()`

Runs a cleanup method every time the node updates, and finally when it disposes. Multiple cleanups run in reverse registration order, mirroring how destructors and `defer` statements unwind a stack — resources acquired later are released first. To get an 'on disposed' callback, register the cleanup in the scope above.

The nodes an effect or root created are disposed before its own cleanups run, both on re-run and on dispose. A child was created after the parent acquired what it uses, so it lets go of it first. A cleanup that needs the value of a compute the node created keeps that value in a plain variable: by the time the cleanup runs, the compute is disposed, and reading it throws.

Teardown always runs in the same order, on re-run and on dispose: the node's controller is aborted, the finalizers of a run still in flight run, the children are disposed, and then the node's own cleanups run. A cleanup always sees `c.controller().signal.aborted` as `true`. A compute has no children, so it aborts, runs the finalizers of a task's run still in flight, and then its cleanups.

A cleanup that throws doesn't stop the rest: every other cleanup still runs, and every child is still disposed. Once the teardown has finished, the first error is a `PANIC`, handled like any other, and the caller gets the others after it (see [What the caller gets](#what-the-caller-gets)):

* On a re-run, it goes to the `recover` handlers of the run the cleanup belonged to, which are dropped only after the cleanups. Handled there, the node re-runs. Otherwise it goes up the owners, and the node is disposed, as for any unhandled panic.
* On dispose, it goes to the node's own handlers, then to the owners above it. Unhandled, `dispose()` or the write that caused it throws it, once the disposal has finished.
* A compute has no handlers: its re-run fails with the error before its fn is called, and keeps its dependencies, so the next change runs it again. Disposed with its owner, the error goes to the owner's handlers, as a child's would. A compute doesn't know its owner, so disposed on its own, `dispose()` throws the error.

It never replaces an error: if the node is failing already, the first error is the one handled, and no handler is asked about the cleanup's, which the caller gets after it. A bug in a cleanup can't hide the failure that caused the teardown, and isn't lost either. A `c.fatal()` in a cleanup ends the tree, as it does anywhere else.

```ts
import { c, root, signal } from "anod";

const url = signal("ws://localhost:8080");

root((c) => {
	c.effect(url, (addr, c) => {
		const socket = new WebSocket(addr);
		/**
		 * The cleanup closes the old socket whenever the effect
		 * runs again (url changed), and when the effect is disposed.
		 */
		c.cleanup(() => socket.close());
		socket.addEventListener("open", () => {
			socket.send("Hello from " + addr);
		});
	});
});

/** The cleanup closes the old socket, and a new one opens to the new url. */
c.set(url, "ws://localhost:9090");
```

#### `c.refresh()`

Runs a compute, task, effect, spawn or action again, as if one of its dependencies had changed. Call it on the node, `node.refresh()`, or as `c.refresh()` from inside its run (an action has no `c`: call it on the node). It is for a value the node derives from outside the graph, such as storage or a server, which the graph can't see change.

* Only the node runs. Its readers run only if its value changes. `c.touch()` is different: everything that reads the signal runs.
* A compute with no readers goes stale and runs on its next read.
* While the engine is busy, the node's own run included, the refresh is queued like a write, and runs once the current work is done.
* A task or spawn in flight is replaced, as on any re-run: its controller is aborted and its result dropped. A shielded one runs again once its run ends.

```ts
import { root } from "anod";
root((c) => {
	const theme = c.compute((c) => {
		const onStorage = () => c.refresh();
		window.addEventListener("storage", onStorage);
		c.cleanup(() => window.removeEventListener("storage", onStorage));
		return localStorage.getItem("theme") ?? "light";
	});
	c.effect(theme, (t) => document.body.dataset.theme = t);

	const user = c.task(async (c) => {
		return await c.suspend(fetch("/api/user").then((r) => r.json()));
	});
	// A retry: runs the task again, with nothing it reads changed.
	document.querySelector("#retry").onclick = () => user.refresh();
});
```

### Async state checks: `c.loading()` / `c.error()`

`c.loading(sender)` subscribes to a sender and returns `true` if it is loading. It works with tasks, or any sender, and accepts an array of senders, returning `true` if any of them is loading.

`c.loading()` with no argument asks "am I pending?": whether anything the node has read so far in this run is loading, a read through `c.defer()` included. It doesn't subscribe to anything new. Read first, then ask:

```ts
c.effect((c) => {
	const u = c.val(user);
	const p = c.val(posts);
	if (c.loading()) return console.log("Loading...");
	console.log(u.name, p.length);
});
```

`c.error(sender)` subscribes to a sender and returns its error if it has failed, or `null` otherwise. Unlike `c.val()` , it does not throw on error — this is the safe way to check error state reactively.

```ts
import { root } from "anod";
root((c) => {
	const data = c.task(async (c) => {
		return await c.suspend(fetch("/api/data").then((r) => r.json()));
	});
	c.effect((c) => {
		if (c.loading(data)) return console.log("Loading...");
		const err = c.error(data);
		if (err) return console.log("Error:", err.error);
		console.log("Data:", c.val(data));
	});
});
```

### Evaluation helpers

Options change how a node evaluates. They are passed in the `opts` argument of the factory that creates the node, and they are fixed from then on: a node cannot become stable or eager later, or stop being one.

```ts
c.compute(fn, seed, opts);
c.task(fn, seed, opts);
c.effect(fn, opts, args);
c.spawn(fn, opts, args);
c.compute(dep, fn, seed, opts); // bound
c.effect(dep, fn, opts); // bound
```

The options are `STABLE` and `EAGER` below, and `LAZY`, which skips a node's first run: a compute or task then runs when it is first read (see [Compute](#compute)), and a bound effect or spawn when its dependency first changes. `EAGER` only applies to computes and tasks, and `LAZY` doesn't apply to an unbound effect or spawn, which has no dependency before its first run. In TypeScript, `opts` takes one option. JavaScript can combine options with `|`.

#### `STABLE`

A stable node tracks its dependencies on its first run, and freezes them in place. Later runs read through `c.val()` without subscribing, so they skip the reconcile machinery that handles dynamic dependencies. For an async node, the first run is its whole first activation: what it reads, awaits or defers until that settles. After it, nothing links it again, not an `await` of a task, nor `c.defer()`. A first run that throws, or an activation that fails, doesn't count: the node stays in setup, and its next run tracks from scratch, so a read the failed run never reached is still linked. This is useful for a compute or effect that reads a long array of signals that never changes. A bound node (`c.compute(dep, fn)`) is always stable.

```ts
import { c, signal, STABLE } from "anod";

const signals = [];
for (let i = 0; i < 100; i++) {
	signals[i] = signal(i);
}
/**
 * We know this node reads the same 100 signals
 * every time, so we create it stable and avoid
 * the subscription overhead.
 */
const formatted = c.compute(
	(c) => signals.map((i) => `Item: ${c.val(i)}`),
	void 0,
	STABLE
);

const first = signal(false);
const second = signal(2);
const wrong = c.compute(
	(c) => {
		if (c.val(first)) {
			return c.val(second);
		}
	},
	void 0,
	STABLE
);

/**
 * Since the node is stable, it doesn't track new
 * dependencies when it runs again. It reads second
 * through c.val() now, but doesn't listen to it.
 */
c.set(first, true);
console.log(wrong.get()); // 2
c.set(second, 3);
console.log(wrong.get()); // still 2
```

#### `EAGER`

Makes a compute push-based instead of pull-based. An eager compute re-evaluates immediately when notified, rather than waiting to be pulled. Use sparingly: this removes the laziness optimization but guarantees the value is always fresh.

#### `is()`

`node.is(flag)` tells whether a node has an option or a state set. The option it reads is `EAGER`. The states are `DISPOSED`, `LOADING`, `ERROR` and `TRACKING`. It works on every node, and on `c` inside a node's callback. `LAZY` only applies when the node is created, so `is()` doesn't read it back.

`TRACKING` means the node registers the dependencies it reads. A node created with `STABLE` is not tracking, nor is a bound node, which only listens to its one dependency, nor a disposed one. `STABLE` is the creation option, `TRACKING` the state you read back: the two share a bit, so `is(STABLE)` is a compile error in TypeScript, and reads as `is(TRACKING)` in JavaScript.

```ts
import { c, LOADING, ERROR, DISPOSED, STABLE, TRACKING } from "anod";

const user = c.task(async (c) => fetchUser(), void 0, STABLE);
user.is(TRACKING); // false
user.is(LOADING); // true while the fetch is in flight
user.is(ERROR); // true if the fetch failed
user.dispose();
user.is(DISPOSED); // true
```

Any flag that is not an option or a state reads as `false`. In TypeScript, each group of constants has its own type, so `is(REFUSE)`, or comparing `defect.type === ERROR`, is a compile error.

### Error recovery in depth

anod's error model is Go's, adapted to a graph. Errors that are data are plain values you return. Failures are a `Defect`, with the value in `error` and the category in `type`, and a tree that can't go on ends with `c.fatal(x)`:

| Constant | Value | Meaning | How it's created |
| -------- | ----- | ------- | ---------------- |
| `REFUSE` | 1 | A compute can't produce a value | `return c.refuse(x)` |
| `PANIC` | 2 | The run failed, a handler can stop it | `c.panic(x)`, or any other `throw` |
| `FATAL` | 4 | A tree ended, nothing can stop it | `c.fatal(x)` |

The values are in order of severity, so `err.type >= PANIC` reads "a panic or worse".

**`c.refuse(x)`** is available on computes and tasks. It sets the compute into an error state without throwing, and returns the `Defect` for the fn to return. A task keeps its previous value until the activation settles. Given a `Defect`, it keeps it rather than wrapping it again, so a compute can pass a failure it checked on: `return c.refuse(c.error(input))`.

**`c.panic(x)`** is available on computes, tasks, roots and effects. It throws, failing the current run. Given a `REFUSE`, it throws a `PANIC` with the same error. Anything else thrown, an engine error such as `"Cycle detected"`, and a rejected promise are panics too. anod uses it as well: when a task is disposed while a node waits on it, the waiter is rejected with a `PANIC` (see [Stale activation safety](#stale-activation-safety)).

**`c.fatal(x)`** is available on roots, effects and spawns. See [Fatal errors](#fatal-errors).

A `Defect` holds any value: a string when a message is enough, `c.refuse(new Error("…"))` when you want a stack, or an object with fields. It keeps its identity wherever it travels: through reads, awaits, owner chains, and your own `try`/`catch` that rethrows it. A reader of a failed compute either checks it, with `c.error(x)`, which returns the `Defect` or `null` without throwing, or passes it on, with `c.val(x)`, which throws the same `Defect`. A helper without a context fails by throwing, which is a `PANIC`, or by returning a value its compute passes to `c.refuse()`:

```ts
import { c, signal } from "anod";

function parseAge(text: string): number | string {
	const age = Number(text);
	if (Number.isNaN(age)) return "not a number";
	if (age < 0) throw new RangeError("negative age"); // a bug upstream: a PANIC
	return age;
}

const input = signal("42");
const age = c.compute((c) => {
	const result = parseAge(c.val(input));
	return typeof result === "string" ? c.refuse(result) : result;
});
// age.get() is 42, or a Defect with type REFUSE or PANIC
```

`Defect` is exported as a type, so `c.error()` narrows; there is no public constructor.

#### Recovery

`c.recover()` intercepts errors before they dispose the node. A handler that returns has handled the error, whatever it returns. If you register several, they run in registration order. A handler that throws passes what it throws on, to the next handler and then to the owner above: `throw err` the same error, `c.panic(x)` a new one, as a panic in a Go deferred call replaces the one being recovered. Handled by the node's own handler, the node survives; by an owner's, it is disposed and the error swallowed. A root's `recover()` is the last line of defense. What no handler takes is thrown to whoever started the flush: the write, the creation or the `dispose()`. After an `await`, the settle that ends the run started it: the error goes to whoever called the callback's `resolve` or `reject`, or otherwise into the promise chain, as an unhandled rejection, as a plain async function's would.

This lets you build layered error handling: effects handle the errors they expect, and the root reports the rest. What the root doesn't take either reaches the caller, as below.

```ts
import { root, signal } from "anod";
root((c) => {
	// Root: report anything nothing below handled
	c.recover((err) => {
		reportToSentry(err.error);
	});

	// Compute uses refuse() for validation, just return error
	const price = signal(100);
	const discount = c.compute(price, (val, c) => {
		if (val <= 0) {
			return c.refuse("Price must be positive");
		}
		return val * 0.9;
	});

	// Spawn uses panic() when the token has expired
	const token = signal("abc123");
	c.spawn(async (c) => {
		c.recover((err) => {
			if (err.error !== "Token expired") {
				throw err; // not ours: pass it on to the root
			}
			console.warn("Auth issue, will retry:", err.error);
			// returned: handled, stays alive, retries on the next token change
		});
		let res = await c.suspend(
			fetch("/api/me", {
				headers: { Authorization: c.val(token) }
			})
		);
		if (res.status === 401) {
			c.panic("Token expired");
		}
	});
});
```

#### What the caller gets

The code outside anod that started the flush, with a write, `root()`, `batch()`, `dispose()` or the creation of a node, gets one `Defect`, however many errors the flush had. You catch it and check `type` and `error`, as for a single error. When there were several, `inner` holds the others:

* **The main error is the first of the highest type.** A `FATAL` comes before any `PANIC`, and among errors of one type, the first one comes first.
* **`inner` holds every other error, in order**, each a `Defect` of its own with `inner` set to `null`. It is `null` when there was only one error, and then the thrown `Defect` is that error itself, the same object a node failed with.
* **Nothing is dropped.** Errors that happened while another was being handled reach the caller too, without asking a handler: a teardown's errors after its first, a cleanup or finalizer that throws in a node that has failed already, and the teardown errors of a tree a `c.fatal()` ended.
* **Everything is a `Defect`.** A `batch()` or `root()` fn that throws, a `c.set()` updater that throws inside one, and `"Cycle detected"` reach the caller as a `PANIC` holding the value thrown, and a `REFUSE` thrown there becomes a `PANIC` with the same error, as in an effect. An updater that throws in a write from outside any run throws its own value, before anything is written. A task's updater is the exception, as it runs when its write lands: one that throws reaches the caller as a `PANIC`, and the task keeps its value. A `batch()` inside another batch, or a `root()` inside a run, is not where errors leave anod: what its fn throws passes to the code around it as it is.

A `Defect` anod gives a node or a handler has `inner` set to `null`: the errors are joined only where they leave anod. A joined `Defect` you caught and throw back in, from a node or a handler, keeps its `inner`, and when it leaves anod again its errors are flattened into the one the caller gets. One `Defect` that failed several nodes, such as a compute's error read by two effects, is still one error there.

```ts
try {
	c.set(url, "/next");
} catch (err) {
	report(err.error);
	if (err.inner !== null) {
		err.inner.forEach((e) => report(e.error));
	}
}
```

#### Fatal errors

`c.fatal(x)` means the tree can't go on. It's on roots, effects and spawns: only an owner has a tree to tear down. It is not an error the run fails with: it ends the tree the moment it's called, wherever it's called from, a compute that closed over an owner's `c` included.

* **No handler is asked.** Nothing can handle it or stop it. It throws to stop the code that's running, but catching that changes nothing: the tree is ended already, and nothing in it runs again.
* **Its tree is torn down**, once the code running in it has unwound: the outermost `root()` above it, or the effect made directly on the global `c`. As with `dispose(true)`, shields under it are ended rather than waited for, and the teardown runs in full, so listeners, timers, sockets and pending work are released. No handler is asked about errors the teardown throws: the caller gets them after the `FATAL`.
* **Other trees are left alone.** An app that wants all of it to go puts itself in one `root()`.
* **The flush throws a `Defect` with type `FATAL`** once it ends, whose `error` is what `c.fatal(x)` was given. It comes before any other error of the flush, which are in its `inner`, a second `c.fatal()` of the same flush included (see [What the caller gets](#what-the-caller-gets)). It goes to whoever started the flush: the write, `root()`, the creation of the node, `dispose()`, or the caller of `c.fatal()` itself when nothing was running. After an `await`, it is thrown into the async function, and if that doesn't catch it, it is an unhandled rejection. A `FATAL` thrown again inside a node is a `PANIC` with the same `error` and `inner`.

anod has no policy for what happens next. Catch it where your app starts its work, or listen for the unhandled rejection, and decide: show an error page, reload, report.

```ts
import { root, FATAL } from "anod";
try {
	root((c) => {
		c.effect((c) => {
			if (!navigator.onLine) {
				c.fatal(new Error("This app needs a connection"));
			}
		});
	});
} catch (err) {
	if (err.type === FATAL) {
		showErrorPage(err.error);
	}
}
```

## Async reactivity in depth

anod provides five ways to consume async values, each suited to a different use case.

### The five delivery paths

#### 1. Sync check with `c.loading()`

`c.loading(task)` returns `true` if the task is still loading. This lets you branch synchronously without awaiting. The current node subscribes to the task for future updates but does not block.

```ts
import { root, signal } from "anod";
const fetchData = () =>
	new Promise((r) => setTimeout(() => r({ name: "anod" }), 50));

root((c) => {
	const data = c.task(async (c) => {
		return await c.suspend(fetchData());
	});
	c.effect((c) => {
		if (c.loading(data)) {
			console.log("Loading...");
			return;
		}
		console.log("Ready:", c.val(data));
	});
});
// Prints "Loading..." then after 50ms "Ready: { name: 'anod' }"
```

#### 2. Await with `c.suspend()`

`c.suspend()` is the primary async delivery mechanism. It accepts a promise, a task, or an array that mixes them. A plain value passes through, as `await value` would.

**Promise**: wraps the promise so that if the node is disposed or re-run before it resolves, the continuation is silently dropped.

```ts
import { c, root, signal } from "anod";
const fetchData = (url) => new Promise((r) => setTimeout(() => r({ url }), 50));

const url = signal("/api/data");

root((c) => {
	c.spawn(async (c) => {
		// If the spawn runs again while fetchData is pending,
		// the old run never continues past this line.
		const res = await c.suspend(fetchData(c.val(url)));
		console.log("Got:", res.url);
	});
});

c.set(url, "/api/other"); // the first run is dropped
// Got: /api/other
```

**Task**: returns a promise of the task's value. If the task is loading, it creates a two-way channel binding: the spawn suspends until the task settles, then resumes with the value. If the task has settled already, the promise has its value at once, and the await resumes a microtask later. Either way, a run that re-runs or is disposed before the await resumes never resumes. Without callbacks, `c.suspend()` always returns a promise, never sometimes the value: to read a settled task synchronously, use `c.val()`. To skip the promise and the microtask, pass callbacks instead (see [task callbacks](#4-task-callbacks-with-csuspendtask-onresolve-onreject)).

```ts
import { root, signal } from "anod";
root((c) => {
	const id = signal(1);
	const fetchTask = c.task(id, async (id, c) => {
		await c.suspend(new Promise((r) => setTimeout(r, 50)));
		return { id, name: "user_" + id };
	});
	c.spawn(async (c) => {
		// Suspends until fetchTask settles. If fetchTask re-runs,
		// the spawn is notified and re-runs too.
		const data = await c.suspend(fetchTask);
		console.log(data.name);
	});
});
```

A task that awaits a task which, directly or through other tasks, awaits it back would never settle. The await that closes such a cycle throws `"Cycle detected"` instead, so the tasks fail rather than stay loading. The same goes for an array await, and with callbacks, `onReject` receives the error.

**Array**: awaits multiple tasks and promises concurrently. Returns when all of them have settled, with the values in the same order. A plain value in the array is returned as it is. A promise is waited on like a task, so a rejection reaches you as a `Defect`. With callbacks, an array with a promise in it still takes at least a microtask, since a promise can't be read synchronously.

A node waits on one thing at a time. Calling `c.suspend()` again before the previous one has resumed throws, whatever the two are: start both, as in `Promise.all([c.suspend(a), c.suspend(b)])`, and the second throws. Wait on several things with an array instead: `c.suspend([a, b])`.

```ts
import { root } from "anod";
const delay = (val, ms) => new Promise((r) => setTimeout(() => r(val), ms));

root((c) => {
	const usersTask = c.task(async (c) => await c.suspend(delay(["Alice"], 50)));
	const postsTask = c.task(async (c) => await c.suspend(delay(["Hello"], 30)));

	c.spawn(async (c) => {
		const [users, posts] = await c.suspend([usersTask, postsTask]);
		console.log(users, posts); // ["Alice"] ["Hello"]
	});
});
```

#### 3. Callback (resolve, reject)

`c.suspend(setupFn)` accepts a setup function that receives `resolve` and `reject` callbacks. This avoids promise allocation entirely and enables natural integration with callback-based APIs like WebSockets, event emitters, and timers. The node enters a loading state when its fn returns, and settles when `resolve` or `reject` is called.

The setup function runs right away, but `resolve` and `reject` never act in the middle of your fn. Called before the fn returns, from inside the setup function or anywhere else in the body, they take effect as soon as it returns, still in the same run and without a microtask. So the code after `c.suspend()` always runs first, whether the result comes at once or later, and it reads and tracks dependencies like the code before it. A `reject` before the fn returns fails the run as a throw in the body would: in the first run the error reaches the code that created the node, in a re-run `c.recover()` gets it.

The callbacks are guarded with the same staleness protection as promises: if the node is disposed or re-run before `resolve` fires, the call is silently ignored. Like a promise, the pair settles once: the first call to `resolve` or `reject` wins, and later calls do nothing.

```ts
import { root, signal, LAZY } from "anod";
root((c) => {
	const url = signal("ws://localhost");
	const outgoing = signal("");
	const incoming = signal(null);

	c.spawn((c) => {
		const ws = new WebSocket(c.val(url));
		c.cleanup(() => ws.close());

		c.suspend((resolve, reject) => {
			ws.addEventListener("open", () => {
				ws.addEventListener("message", (e) => {
					c.set(incoming, JSON.parse(e.data));
				});
				/**
				 * Socket is open. Create a child effect that forwards
				 * outgoing messages. LAZY skips the initial run,
				 * so it only fires when outgoing actually changes.
				 * Because anod passes context explicitly, you can freely
				 * create owned effects beyond the async boundary.
				 */
				c.effect(outgoing, (msg) => ws.send(msg), LAZY);
				resolve();
			});
			ws.addEventListener("error", reject);
		});
	});

	c.effect(incoming, (msg) => console.log("received:", msg));
	document.querySelector("#send").onclick = () => c.set(outgoing, "hello server");
});
```

Note the spawn body is sync — no `async` keyword, no promise allocation. The setup function controls when the node settles. If `url` changes, the spawn re-runs: the child effect is disposed, `cleanup` closes the old websocket, and the old `resolve` becomes stale and is silently ignored. `resolve(promise)` adopts the promise, as a promise's own `resolve` does: the node settles with what it gives, or fails if it rejects.

You can only call `c.suspend()` with a setup function or with callbacks once per step: once in the fn, and once in each callback that continues the run (see [task callbacks](#4-task-callbacks-with-csuspendtask-onresolve-onreject)). Calling it twice in the same place throws an error. This prevents ambiguous double-settlement.

#### 4. Task callbacks with `c.suspend(task, onResolve, onReject)`

`c.suspend(task, onResolve, onReject)` reads a task, a promise, or an array of them, through callbacks instead of `await`. It works like `.then(onResolve, onReject)`, without the promise:

* **Settled task**: `onResolve(value)` is called as soon as your fn returns, so the code after `c.suspend()` runs first, as it does for a loading task. There is still no microtask: the node finishes in the same run. Reads inside the callback are tracked like reads after an `await`.
* **Loading task**: the callbacks are stored on the task, and the node is loading until one of them runs. When the task settles, the callback runs synchronously, in the same tick, after everything that depends on the task has been marked stale. So a read inside the callback sees the graph as it is after the settle. A task that settles while your fn is still running is treated like a settled one.
* **Tasks settle with the result**: in a task, what the callback returns becomes the task's value, and what it throws becomes its error. In a spawn, the return value is ignored.
* **A callback continues the run**: a `c.suspend()` made inside a callback is the run's next step, and the run settles with the last step's result. A promise that a task's or spawn's callback returns is adopted, as when the fn returns one: the run stays loading and settles with what it gives. A returned task is the value, as it would be from the fn; to wait for one, suspend on it. A step whose input has settled runs at once, in the same run, so a chain over settled tasks finishes without a microtask, in constant stack however long it is.
* **Promises**: a promise, alone or in an array, is waited on like a task that settles when it does. It always takes at least a microtask.
* **Errors**: a failing task calls `onReject(error)` with the anod error (a `Defect`). If `onReject` returns, a task settles with that value, as with `.then`. Without `onReject`, the error fails the node, as a throwing `await` would, so it reaches `c.recover()`.
* **Staleness**: if the node re-runs or is disposed before the task settles, the callbacks are dropped and never run.

```ts
import { root, signal } from "anod";
root((c) => {
	const id = signal(1);
	const user = c.task(id, async (id, c) => {
		const res = await c.suspend(fetch(`/api/users/${id}`));
		return await c.suspend(res.json());
	});

	/** A task built from another task: settles with what onResolve returns. */
	const greeting = c.task((c) =>
		c.suspend(user, (u) => "Hello, " + u.name, () => "Hello, guest")
	);

	/** A sync spawn: no async keyword, no promise, no microtask. */
	c.spawn((c) => {
		c.suspend([user, greeting], ([u, text]) => {
			console.log(u.id, text);
		});
	});
});
```

Whether the callback runs now or later depends on whether the task has settled, so don't rely on code after `c.suspend()` running before or after it.

A step waits for a value computed by the step before it, which `await` would do with a promise and a microtask per step:

```ts
import { root, signal } from "anod";
root((c) => {
	const order = signal({ address: "Main St 1", coupon: "SPRING" });
	const getShipping = (address) => Promise.resolve([{ id: "q1", price: 10 }]);
	const getTax = (quote) => Promise.resolve(2);
	const getDiscount = (quote, coupon) => Promise.resolve(1);

	const total = c.task((c) =>
		c.suspend(getShipping(c.val(order).address), (quotes) => {
			const quote = quotes[0];
			/** The next step: both requests start together. */
			return c.suspend(
				[getTax(quote.id), getDiscount(quote.id, c.val(order).coupon)],
				([tax, discount]) => quote.price + tax - discount
			);
		})
	);
});
```

If `order` changes, the task re-runs, and the steps the old run hadn't reached are dropped. Each step is guarded the way an `await` is: a dropped step never runs, and what it would have received is discarded.

In TypeScript, a callback-form `c.suspend()` returns a `Step<T>`, where `T` is what its callbacks settle with. It exists only for the type checker: at run time it is `undefined`, and anod ignores it. Return it from the fn and from each callback that continues the run, as above, and the task is typed from the last step: `total` is a `Task<number>`. A fn that doesn't return its step needs the type named, as in `c.task<number>((c) => { c.suspend(...); })`.

The node subscribes to the task, the same as with `await`. When the task settles again, the node re-runs and calls `c.suspend()` again.

Use one suspend per step: the fn makes the first, and each callback may make the next. A second suspend in the same fn or callback throws. Wait on several things at once with an array.

Use callbacks or `await` in a fn, not both. Callbacks settle the run in the same tick; a promise settles it a microtask later at the earliest, so a run that has both would have two ends. A fn that suspends with callbacks and returns a promise, as an async fn always does, fails its run with a `PANIC`, and its callbacks never run. A callback may still return a promise: that is the run's next step, and it is adopted. The rule holds inside a callback too: one that suspends with callbacks and returns a promise fails the run.

#### 5. Generators: `yield`

A task or a spawn whose fn is a generator function is driven by anod. `yield x` waits on `x`, as `c.suspend(x)` would: a promise, a task, an array of them, or a plain value. The yield evaluates to what `x` gives, and a failure is thrown in at the yield, as a `Defect`, so a `try/catch` around it takes it. What the generator returns settles the run.

```ts
import { root, signal } from "anod";
root((c) => {
	const id = signal(1);
	const last = signal(null);
	const user = c.task(function* (c) {
		const res = yield fetch(`/api/users/${c.val(id)}`);
		return yield res.json();
	});

	c.spawn(function* (c) {
		const socket = openSocket(yield user);
		try {
			while (true) {
				c.set(last, yield socket.next());
			}
		} finally {
			socket.close();
		}
	});
});
```

Each step is a callback step (path 4), with the same guarantees and none of the nesting:

* **No stale code**: a generator only runs when anod calls it, and anod only calls it while the run is current. If the node re-runs or is disposed, the code after the `yield` never runs, unlike the code after an `await`.
* **`finally` runs**: a re-run or a disposal returns the generator, as part of the node's teardown, so its `finally` blocks run, after the cleanups the run added. What a `finally` throws is reported as a cleanup's error is.
* **No microtask for settled values**: a yield of a settled task or a plain value continues at once, in a loop, so a long run of them takes no stack and no microtasks.
* **Reads are tracked**, as after an `await`, before the first yield too.

TypeScript gives every bare `yield` in a generator one type. `yield* c.wait(x)` is `yield x`, typed by `x`:

```ts
const user = c.task(function* (c) {
	const id = yield* c.wait(userId);           // number
	const [u, org] = yield* c.wait([fetchUser(id), orgOf(id)]);
	return u;                                   // Task<User>
});
```

`c.wait()` allocates nothing: every call returns the same object.

### Deferred dependencies with `c.defer()`

`c.defer()` reads a signal's value without subscribing during the sync body. Instead, the dependency is registered at settle time after the async work completes. A node that is not tracking, such as a bound node or a stable one after its first activation, registers nothing: `c.defer()` reads as `c.val()` does. This is useful when you need a value for async work but don't want changes to that value to cancel your in-flight operation.

```ts
import { root, signal } from "anod";
const fetchWithAuth = (token) =>
	new Promise((r) => setTimeout(() => r({ token, data: "ok" }), 50));

root((c) => {
	const authToken = signal("token_abc");
	const data = c.task(async (c) => {
		const token = c.defer(authToken); // read but don't subscribe yet
		const res = await c.suspend(fetchWithAuth(token));
		// At settle time, authToken is subscribed.
		// If it changed during the fetch, the task re-runs.
		return res;
	});
	c.spawn(async (c) => {
		const result = await c.suspend(data);
		console.log(result); // { token: "token_abc", data: "ok" }
	});
});
```

### Abort controller with `c.controller()`

`c.controller()` returns an `AbortController` that is automatically aborted when the node re-runs or is disposed, before its cleanups run. Useful for cancelling fetch requests or other abortable operations.

Every call within one activation returns the same controller, so several requests can share its signal. If you abort it yourself, the next call returns a fresh one.

```ts
import { c, root, signal } from "anod";

const url = signal("/api/data");

root((c) => {
	c.spawn(async (c) => {
		const endpoint = c.val(url);
		const ctrl = c.controller();
		// When the spawn runs again, the old fetch is aborted through
		// its controller, and c.suspend() never resumes the old run.
		// Use recover for errors in the current activation.
		c.recover((err) => {
			console.error("Fetch failed:", err.error);
		});
		const res = await c.suspend(fetch(endpoint, { signal: ctrl.signal }));
		console.log(await c.suspend(res.json()));
	});
});

// Changing url runs the spawn again, which aborts the old fetch
c.set(url, "/api/other");
```

### Running to completion with `c.shield()`

By default, when a spawn's dependencies change during async work, the spawn re-runs: the old activation is abandoned and a new one starts. Sometimes that is wrong. A run that inserts an order and then its lines, which need the order's id, must not be dropped between the two: that would leave an order with no lines.

`c.shield()` lets the current activation run to completion. Call it anywhere in the activation; it holds from then on, until the activation ends: when the function returns or throws, when its promise settles, or when a callback suspend delivers. There is no way to unshield.

- **Changes wait.** A change to a dependency still marks the node stale, but the re-run waits until the activation ends, then runs with the fresh values.
- **Owners wait.** An owner above the shielded node that would re-run (a route change, say) re-runs once the activation ends, so the old and the new run never overlap. Everything else keeps updating as usual, siblings included.
- **Disposal waits.** Disposing the node, or any owner above it, waits until the activation ends. Meanwhile, the disposed subtree is frozen: it is unlinked from what it read, so nothing in it starts a new run. A compute in it keeps its last value. One that has none, because it was stale or never ran (`LAZY`), computes once when it is read, on the values then, and keeps that value. Once the compute is disposed, reading it throws. The shielded activation keeps going, though. It can read and create children, but nothing it reads subscribes it again, and its controller is not aborted. Then the subtree is torn down, children first, so a cleanup on the root is the "shutdown finished" hook.

Only effects and spawns can shield, because they perform the side effects that must finish. A task only produces data, and a disposed task simply stops.

```ts
import { c, root, signal } from "anod";

/** A stand-in for a database: an insert takes 10 ms and returns the new row's id. */
let nextId = 1;
const insert = (table, row) =>
	new Promise((resolve) =>
		setTimeout(() => {
			const id = nextId++;
			console.log(`insert into ${table}:`, JSON.stringify({ id, ...row }));
			resolve(id);
		}, 10)
	);

const order = signal({ customer: "Ada", items: ["milk", "bread"] });

const app = root((c) => {
	c.cleanup(() => console.log("shut down"));
	c.spawn(async (c) => {
		const { customer, items } = c.val(order);
		c.shield();
		/** The parent row first: every line needs its id. */
		const orderId = await c.suspend(insert("orders", { customer }));
		/** Then its lines, together. */
		await c.suspend(items.map((item) => insert("order_lines", { orderId, item })));
		console.log(`order ${orderId} saved`);
	});
});

/**
 * Ada's order row is on its way. Without the shield, this write would
 * drop that run before it inserts the lines. With it, the write waits,
 * and the spawn runs again once Ada's order is whole.
 */
c.set(order, { customer: "Grace", items: ["tea"] });

setTimeout(() => {
	/** So does the disposal: it waits for Grace's order, then tears down. */
	app.dispose();
}, 30);
// insert into orders: {"id":1,"customer":"Ada"}
// insert into order_lines: {"id":2,"orderId":1,"item":"milk"}
// insert into order_lines: {"id":3,"orderId":1,"item":"bread"}
// order 1 saved
// insert into orders: {"id":4,"customer":"Grace"}
// insert into order_lines: {"id":5,"orderId":4,"item":"tea"}
// order 4 saved
// shut down
```

A search box is the other common case: a request in flight should finish and show its results, and one more search should follow for what was typed meanwhile. The spawn reads the query, shields, fetches, and writes the results to a signal.

`dispose(true)` doesn't wait. It ends every shield under the node, aborts their controllers, runs the cleanups, and drops each shielded continuation at its next `c.suspend()`. It also works on a disposal that is already waiting. Called while anod is busy, inside a run, a cleanup or a `batch()`, it is scheduled as `dispose()` is: the run that called it finishes first. You need it when a shielded activation waits on something that only its own teardown would deliver, such as its controller's abort, or a cleanup of its owner or of one of its children. Those waits never end on their own.

A shield waits for whatever the activation awaits, so a promise that never settles holds the node and every owner above it until `dispose(true)`. Put a timeout on the operation itself. The run then fails at the `await`, where it can roll back, and the shield ends with it:

```ts
c.spawn(async (c) => {
	c.shield();
	const signal = AbortSignal.any([c.controller().signal, AbortSignal.timeout(5000)]);
	const res = await c.suspend(fetch(url, { signal }));
	// ...
});
```

### Stale activation safety

Every call to `c.suspend()` captures the current activation timestamp. When the promise resolves, anod checks whether the node has been re-run or disposed since the suspend was issued. If it has, the resolution is silently discarded. This guarantees that stale async results never pollute the current activation, even across complex chains of awaits.

This applies to both resolve and reject: if a promise rejects after the node was invalidated, the error is also discarded. You are never notified about errors from stale activations.

The same holds for awaiting a task, and for the callback form: a node that has been disposed never resumes, whatever it waits on. When a task is disposed, the nodes waiting on it are rejected once the disposal has finished, with a `Defect` of type `PANIC` ("Awaited task was disposed"). Signals are not owned, so they are never disposed. It is a `PANIC`, which a handler can stop: what you waited on was ended by its owner, like an `AbortError` from `fetch`. Every waiter gets the same value, through `await` and `onReject` alike. A waiter that the same disposal tore down (a spawn and the task it awaits, owned by the same root) is not told; a waiter elsewhere is. A shielded node (`c.shield()`) is not disposed until its activation finishes, so it is told, and is disposed once it completes.

A dropped continuation never runs, so it can't clean up after itself either. Register what a run acquires with `c.cleanup()`, which runs when the node runs again or is disposed, and call `c.shield()` when the run must finish.

The point is that promises don't write state at unpredictable times. In the sync graph, every reader sees a consistent state the moment a write returns. The async guarantee is weaker, but of the same kind: an async run always sees a snapshot that was consistent at some point in time, though not necessarily the latest one. If a run suspends on 10 tasks, it continues once all 10 have settled, each with a valid value.

### A task's or spawn's `c` belongs to one run

A task and a spawn get a new `c` for each run. When the run ends, because the node runs again, a write takes the place of its load, or it is disposed, its `c` ends with it, once its cleanups have run: a cleanup may still write through it. Code that kept the old `c`, a continuation after a plain `await` or a listener nobody removed, can't reach the node's new run. `c.alive()` tells it so:

```ts
c.spawn(async (c) => {
	const data = await fetch(c.val(url));
	if (!c.alive()) return; // the node has run again, or was disposed
	processData(data);
});
```

Anything else it does with an ended `c` throws, `c.val()` and `c.set()` included, so stale code stops at its next use of it. In a continuation, that error goes nowhere: the run it belonged to has ended. A few methods do what stale code wants instead:

* `c.suspend()` gives an await that never resumes, as a stale await does.
* `c.controller()` gives an aborted controller.
* `c.cleanup(fn)` and `c.finalize(fn)` run `fn` at once, so a socket the stale code opened is closed, not leaked.
* `c.version()` gives `-1`.

A listener still writes through `c` after the run has settled, until the node runs again: remove it in a `c.cleanup()`. A sync compute's or effect's `c` is the node itself: nothing of its run outlives it but its cleanups. The name `alive()` is a placeholder.

### Manual versioning with `c.version()`

`c.version()` returns the current activation's sequence number. It increments every time the node re-runs, and a disposed node's is `-1`. A post's `c.version()` is the post's number: posts are numbered in the order they start, which is the order their requests are sent in.

You can also use `c.version()` without `c.suspend()` for full manual control over async flows:

```ts
c.spawn(async (c) => {
	const version = c.version();
	const data = await fetch(c.val(url));
	// Check if we've been invalidated since the fetch started
	if (c.version() !== version) return; // stale, bail out
	processData(data);
});
```

This is useful when you need the stale continuation to run (for cleanup, logging, or cancellation) rather than being silently dropped. `c.alive()` asks the same question without saving the number (see [above](#a-tasks-or-spawns-c-belongs-to-one-run)).

## Limitations

I went back and forth between a global listener and a context object, and settled on the context: a global can't follow a run across an `await`, and the async graph needs exactly that. The cost is that `c` has to be passed along, and reading through the wrong one, such as an outer `c` inside an inner callback, subscribes the wrong node while the outer run is still going, and throws once it is over. Naming the parameter `c` in every callback, as the examples here do, shadows the outer one. A lint rule, or a stronger compile-time check, could catch the rest.

A library built on anod can still offer a global listener for sync code, and hand out the context only where an async callback needs it.

anod uses the O(1) two-way slot binding that S.js uses: each link stores its index in the other node's list, so a receiver that is disposed, or that drops a dep on a re-run, is unlinked at once by moving the last entry into its slot. The cost is memory: `_subs` and `_deps` hold pairs, which doubles their length. Ownership lists are cheaper: a child disposed on its own stays in its owner's `_owned` list until the owner compacts the list, once the disposal has finished.

A write marks the computes downstream of it by recursion, one level per compute in a chain. A chain of computes that each read the previous one, deeper than about 3,500, overflows the call stack under V8 (Node, Chrome) with its default stack size; Bun handles about 20,000. Reading a deep chain is iterative when the computes in it are only pending, as when the change reached them through the one before. When each of them reads the changed signal itself, reading recurses through each fn, and overflows sooner: at about 2,000 deep under V8 and 8,000 in Bun. A real graph is rarely more than a few dozen computes deep: a list modeled as one compute per item, each reading the one before (running totals, layout offsets), is better written as one compute over the array.

## Benchmarks

Most reactivity benchmarks measure deep chains and synthetic propagation patterns that rarely occur in real apps. This benchmark (`bench/app`) instead models a typical list view: 1,000 rows, each with its own state signals, computes derived from them, and effects that write DOM values. It is the shape most application code has: many signals feeding many computes, with effects mostly writing to the DOM.

Per row, three signals (`label`, `count`, `done`) feed three computes: a text from label and count, a filter check, and a class name from selection and theme. Selection goes through each library's selector, which flips only the previous and the next row: Solid's `createProjection`, and the same small hand-written keyed selector in anod and alien-signals, which have no built-in one. Five DOM writes follow, four with a single dependency and one with two. At app level, a count over all 1,000 rows feeds a footer, and one side effect persists the filter. DOM elements are plain objects, so the numbers measure the reactive engine, not a DOM.

Every suite builds the same graph, and checks at startup that each scenario runs exactly the same number of computes and effects. Each uses its library as documented. anod builds every node with the unbound API, `c.compute(fn)` and `c.effect(fn)`, which tracks dependencies the way alien-signals and Solid do. These tables don't use the bound API for single-dependency nodes (`c.compute(dep, fn)`), which a compiler like katode emits, or the `STABLE` option, which the other libraries have no equivalent of. alien-signals uses `computed` and `effect` with one `effectScope` per row. Solid uses `createMemo`, `createRenderEffect` for DOM writes and one `createRoot` per row, ending each scenario with `flush()` as its renderer does.

| Scenario | What happens | Work per iteration |
| :-- | :-- | :-- |
| Mount + unmount 1k rows | build every row and the app, then dispose them | 3,001 computes, 5,002 effects |
| Edit one row | change one row's label | 1 compute, 2 effects |
| Toggle one row | flip one row's `done` | 1 compute (the 1,000-dep count), 2 effects |
| Select a row | change the selected id | 2 computes, 4 effects |
| Select a row, no selector | the same, with a compute per row over the selected id | 1,002 computes, 4 effects |
| Edit 10 rows in a batch | bump 10 rows' counts in one batch | 10 computes, 20 effects |
| Change filter | cycle all → done → open | 1,000 computes, up to 1,001 effects |
| Change theme | toggle light/dark | 1,000 computes, 1,000 effects |
| Remount 100 rows | dispose and rebuild 100 row components | 300 computes, 500 effects |

Time is the average per iteration, the median of 8 rounds run in rotated order. Alloc is the bytes one iteration allocates, the median across rounds, measured with V8's sampling heap profiler. It counts objects already collected, unlike mitata's heap column, which under-reports libraries that allocate a lot. Part of it is the benchmark's own strings, the same in every suite. Negative Δ = anod is faster / allocates less. Ran on an Apple M1 Pro on battery, in low power mode, with Node v26.11.1 on macOS 26.6.

### anod vs [alien-signals](https://github.com/stackblitz/alien-signals) by Stackblitz (Vue-js internal engine)

| Scenario | alien | anod | Δ time | alien | anod | Δ alloc |
| :-- | --: | --: | --: | --: | --: | --: |
| | **Time** | **Time** | | **Alloc** | **Alloc** | |
| Mount + unmount 1k rows | 1.16 ms | 1.06 ms | -9% | 3.7 MB | 3.1 MB | -18% |
| Edit one row | 239 ns | 191 ns | -20% | 177 B | 97 B | -45% |
| Toggle one row | 23.2 µs | 7,162 ns | -69% | 25 B | 25 B | 0% |
| Select a row | 567 ns | 450 ns | -21% | 97 B | 97 B | 0% |
| Select a row, no selector | 124 µs | 87.8 µs | -29% | 40.4 kB | 96 B | -100% |
| Edit 10 rows in a batch | 2,838 ns | 2,336 ns | -18% | 2.1 kB | 1.4 kB | -34% |
| Change filter | 130 µs | 91.5 µs | -29% | 26.8 kB | 21.4 kB | -20% |
| Change theme | 139 µs | 90.9 µs | -35% | 28.2 kB | 28.2 kB | 0% |
| Remount 100 rows | 102 µs | 93.5 µs | -9% | 296.0 kB | 231.7 kB | -22% |

### anod vs [@solidjs/signals](https://github.com/solidjs/solid) (Solid 2.0 beta)

| Scenario | solid | anod | Δ time | solid | anod | Δ alloc |
| :-- | --: | --: | --: | --: | --: | --: |
| | **Time** | **Time** | | **Alloc** | **Alloc** | |
| Mount + unmount 1k rows | 7.19 ms | 1.06 ms | -85% | 11.2 MB | 3.1 MB | -73% |
| Edit one row | 1,889 ns | 191 ns | -90% | 1.1 kB | 97 B | -91% |
| Toggle one row | 61.9 µs | 7,162 ns | -88% | 1.0 kB | 25 B | -98% |
| Select a row | 5,786 ns | 450 ns | -92% | 3.5 kB | 97 B | -97% |
| Select a row, no selector | 270 µs | 87.8 µs | -68% | 151.1 kB | 96 B | -100% |
| Edit 10 rows in a batch | 16.5 µs | 2,336 ns | -86% | 8.9 kB | 1.4 kB | -85% |
| Change filter | 633 µs | 91.5 µs | -86% | 389.6 kB | 21.4 kB | -95% |
| Change theme | 1.03 ms | 90.9 µs | -91% | 511.6 kB | 28.2 kB | -94% |
| Remount 100 rows | 690 µs | 93.5 µs | -86% | 991.9 kB | 231.7 kB | -77% |

Solid's projection also slows its scenarios that never touch the selection: in a run of just that scenario, a toggle is about 30% slower with it. Real Solid apps use stores throughout, so the suite keeps it; see [bench/app/README.md](bench/app/README.md).

Run them with `ANOD_API=unbound node bench/app/anod.js`, `node bench/app/alien-signals.js` and `node bench/app/solid.js` after `npm run make`. Without `ANOD_API=unbound`, `bench/app/anod.js` uses the bound API for single-dependency nodes and creates the 1,000-signal count with `STABLE`. See [bench/app/README.md](bench/app/README.md) for the full graph.

## Status

anod is a release candidate, `1.0.0-rc.1`. Some names are planned to change before 1.0, `c.val()` to `c.get()` among them. The list is in [docs/1.0-api.md](docs/1.0-api.md).

The test suite has about 1,800 tests. Its randomized tests check several thousand generated graphs and programs against a plain model of what each node should hold: the sync graph, writable computes, async settles, and posts against a fake server that answers in any order.

## Acknowledgements

I got the idea to build anod once I stumbled upon [S.js by Adam Haile](https://github.com/adamhaile/S). It has been around for a long time, and I think it has been heavily influential to the modern reactive signals space. For years I wanted to extend it, but it took almost 7 years until I finally took the time to fully implement my idea.

Then, I want to shout out to [ivi](https://github.com/localvoid/ivi), by Boris Kaul. The whole idea of the context in anod originates from ivi's elegant `component(c => {})` signature, that implements a two-phase state registration. Also, I think his library deserves more attention; it's an exceptionally well-built UI library.

## Contributing

Pull requests that are not preceded by a discussion will be closed. If you'd like to contribute a feature, bug fix, or improvement, please open a thread in the [Discussions](https://github.com/visj/anod/discussions) tab first. This ensures we align on the design before any implementation work begins.

Bug reports and questions are always welcome via [Issues](https://github.com/visj/anod/issues).

## License

MIT
