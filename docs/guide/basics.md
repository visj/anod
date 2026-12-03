# Basics

The sync half of anod: the context `c`, signals, computes, drafts, effects and subscriptions, and when a write lands. Async nodes build on all of it ([Async](async.md)).

anod has these primitives:

| Sync | Async | Role |
| --- | --- | --- |
| Signal | Channel | A value you write. A channel is written by posts too, and holds their error if one fails. |
| Compute | Task | A derived value. It runs when created, then only when read after a dependency changed. Only its fn sets it. |
| Draft | | A compute you may also write: the write stands until a dependency changes. |
| Effect | Spawn | A side effect. It runs again whenever what it reads changes, and owns the nodes it creates. |
| Subscribe | | The slimmest node: it passes one dependency's value to a function, for small writes like setting a DOM property. |
| `c.set()` | `c.post()` | A write. A post is a write to a channel that takes time: what it writes there is shown at once, and confirmed or dropped later. |

A **root** owns the nodes created inside it and disposes them together.

## The context `c`

Every callback that anod calls gets a context as `c`. Whatever depends on who is asking goes through it:

| | |
| --- | --- |
| `c.get(x)` | Reads `x`, and subscribes this node to it. |
| `c.peek(x)` | Reads `x` without subscribing. |
| `c.set(x, value)` | Writes `x`. |
| `c.touch(x, fn)` | Changes `x` in place, and tells its subscribers. |
| `c.batch(fn)` | Makes the writes in `fn` one tick. |
| `c.signal()`, `c.channel()`, `c.root()` | Create a node that nothing owns: a signal or a channel is collected when nothing reads it, and a root is a tree of its own. On every context. |
| `c.compute()`, `c.task()`, `c.effect()`, `c.spawn()`, `c.subscribe()` | Create a node. A root, effect or spawn owns the nodes it creates, and disposes them when it runs again or is disposed. |
| `c.cleanup()`, `c.recover()`, `c.defer()`, ... | Register what this run needs done later. |

Every node is made through a `c`, and every read and write goes through one; a node has no `get()` of its own. `c.get()` subscribes on the contexts of nodes that track what they read. `c.peek()` is on every context, and reads the same value without subscribing.

anod exports a global `c`, for code that runs outside any callback: top-level code, event handlers, timers. It reads with `c.peek()`, writes with `c.set()` and posts with `c.post()`. The global `c` and a root's `c` track nothing, so on them `c.get()`, `c.error()` and `c.loading()` read without subscribing: code that takes a context, such as a component, can read through them whether it is given an effect's `c`, a root's or the global one. It can create nodes too, but nothing owns them: they live until they are garbage collected, or until you dispose them.

Inside a callback, use the callback's own `c`. Naming the parameter `c` in every callback, as the examples here do, shadows the outer one, so the nearest context is always the one in reach.

The examples below use the global `c` where they can, to stay short. An app creates its nodes inside a `c.root()`.

## Root

A root owns everything created through its `c`, and handles the errors that nothing below it handled.

```ts
import { c, type RootContext } from "anod";

const app = c.root((c: RootContext) => {
	// Create signals, computes and effects here
});
// Later, when you're done with it
c.dispose(app);
```

What `c.root()` returns is a handle, not a context: check it with `is()`, and end it with `c.dispose()`. Its context is the `c` its fn is given, for the code in its tree.

A root made in another root's fn, or in an effect's or a spawn's run, is still a tree of its own: its maker's re-run or disposal leaves it alone, and whoever made it disposes it. But the errors it doesn't handle go on to its maker's `c.recover()` handlers, and up from there. A root made on the global `c`, or in a compute's run, has no one above it. In the development build, a root's `c` used from a run of another tree throws.

Create nodes in the run of their owner: the root's fn, or an effect's. A root's or an effect's `c` kept past its run and used to create nodes later, from an event handler or a timer, is not supported: each node it creates belongs to the owner until the owner runs again or is disposed. A compute stays in the owner's list until then, even one disposed on its own, so an owner that lives long collects every one of them. For nodes made on demand, create an effect for them, or use the global `c`, whose nodes nothing owns.

## Signal

A signal holds a value. `c.peek(signal)` returns it, `c.get(signal)` returns it and subscribes, and `c.set(signal, value)` writes it.

A write notifies subscribers when the new value is not `===` the current one. For an object you change in place, `c.touch(signal, fn)` changes it and notifies (see below).

There is no custom equality function. To react only when part of an object changes, read that part through a compute: `c.compute(user, (u) => u.name)` re-runs its readers only when the name changes. Different readers can care about different parts, and `c.equal()` covers anything more custom.

```ts
import { c } from "anod";

const name = c.signal("Vilhelm");
const shape = c.signal({ job: "dev", hobby: "fidology" });

/** c.peek() returns the current value, and subscribes to nothing. */
console.log(c.peek(name));

c.effect((c) => {
	/** c.get() reads and subscribes: the effect runs again when either changes. */
	console.log(c.get(name), c.get(shape));
});

/** Written from outside any run: the effect has run again when c.set() returns. */
c.set(name, "Leif");

/** An updater gets the current value. */
c.set(name, (prev) => prev + " Eriksson");

/** c.touch() changes an object in place: the same object, and every subscriber is told. */
c.touch(shape, (s) => {
	s.job = "self-employed";
});
```

`c.touch(x, fn)` is for a value you change in place, such as an object or an array you keep. `fn` changes it, and what it returns is ignored. Then the subscribers are told, as for a write that changed the value. It lands as `c.set()` does, `fn` included: from outside any run, `fn` runs at once, on what a read gives; from a run, it is queued, and runs when the tick's writes land, on what the writes queued before it left. So no run sees an object change under it. Make several changes in one `fn`, such as a loop of pushes: they land together, and the subscribers are told once. `c.touch(x)` without `fn` only tells them. A post's `c.touch()` takes no `fn`: a failed post takes its writes back, and a change made in place can't be taken back. For the same reason a channel is never touched ([Posts](posts.md)): write it with an updater instead.

A change made in place is still the same object: anything that kept it from an earlier tick sees the change. And a compute that returns the same object passes no change on: its readers aren't told, unless it calls `c.equal(false)`.

## Writing: `c.set()` and ticks

`c.set(x, value)` is the only way to write, and it writes a signal, a channel or a draft. A compute and a task are their fn's alone. `value` can be an updater, `(prev) => next`.

When the write lands depends on where it is made:

* **From outside any run**, such as an event handler, a timer or top-level code, the write is a tick of its own. Everything that depends on it is up to date when `c.set()` returns, effects included.
* **From a run**, the write is queued. It lands when the run ends, in one tick with every other write queued by then. A run is any code that anod calls: the fn of a compute, an effect, a root or a `batch()`, a cleanup, a handler. Until the run ends the graph holds still, so a read after your own write still gives the old value.

```ts
import { c } from "anod";

const celsius = c.signal(20);
const fahrenheit = c.signal(68);

c.effect(fahrenheit, (f) => console.log("fahrenheit:", f));
c.effect((c) => {
	c.set(fahrenheit, c.get(celsius) * 1.8 + 32);
	/** Not landed yet: this run still sees the graph it started with. */
	console.log("during the run:", c.peek(fahrenheit));
});

c.set(celsius, 30);
console.log("after the write:", c.peek(fahrenheit));
// fahrenheit: 68
// during the run: 68
// during the run: 68
// fahrenheit: 86
// after the write: 86
```

A few rules follow from this:

* **Nothing reads half of a change.** Computes and effects run only once a tick's writes have all landed.
* **An updater runs when its write lands**, on the value the writes queued before it left, so two updaters in one tick both count. The run that wrote it goes on, and never sees it run. One that throws loses its own write alone, and the flush throws its error. From outside any run, the write lands at once, so the updater runs at the call. A task's or a channel's updater runs when its write lands even then (see [Channels and posts](posts.md#channels-and-posts-channel-cpost)).
* **Each write lands on its own**, in the order they were made. A write that changes the value and one that puts it back both count as changes.
* **A node that writes what it reads runs again** in the next tick. One that never stops is stopped with a `"Cycle detected"` error.
* **A step of a task or a spawn is one run too**: the callback that `c.suspend()` runs once what it waited on is ready ([Async](async.md#steps-csuspend)). Its writes land together when it returns. If its next step is ready at once, that step waits until they have landed and their effects have run.
* **`c.dispose()` and `c.refresh()` follow the same rule**: called from a run, they take effect when the run ends, and in a step, when the step ends, with its writes.

## Compute

A compute is a derived value. It subscribes to the signals and computes it reads, and is out of date when any of them changes.

```ts
import { c, Mode } from "anod";

const temp = c.signal(10);

/**
 * A compute runs when it is created: this prints at once. After
 * that, it runs only when it is read after a dependency changed.
 */
const feelsCold = c.compute((c) => {
	console.log("Evaluating weather");
	return c.get(temp) < 0;
});

/** Mode.Lazy skips the first run too: this one runs when it is first read. */
const shiver = c.compute((c) => (c.get(feelsCold) ? "Brr" : ""), "", Mode.Lazy);

c.set(temp, 15); // nothing reads feelsCold, so nothing prints

c.effect((c) => {
	/**
	 * feelsCold is out of date here, so reading it runs it first:
	 * the console prints 'Evaluating weather', then 'Not too bad'.
	 */
	console.log(c.get(feelsCold) ? "Feels cold" : "Not too bad", c.get(shiver));
});

c.set(temp, 5); // evaluates, but it is still not cold: the effect doesn't run
c.set(temp, -10); // from warm to cold: the effect prints 'Feels cold Brr'
```

Every node also has a single-dependency form: `c.compute(dep, (value, c) => ...)`. It is bound to that one dependency for good and tracks nothing else, which makes it both faster and simpler. Prefer it whenever a node reads one thing.

```ts
import { c } from "anod";

const name = c.signal("Vilhelm");
const isSelf = c.compute(name, (val) => val === "Vilhelm");
c.effect(isSelf, (self) => console.log(`Is it me? ${self}`));
```

## Draft

A compute is its fn's alone: `c.set()` on one is a type error, and the development build throws. A **draft** is a compute you may also write. `c.draft()` takes what `c.compute()` takes, bound or not, and its write overrides what the fn derived, until a dependency changes: the fn then runs again, and gets the written value as `prev`, so it can keep it. This is derived state that the user can also edit, such as an input that starts from a server value, or a selection that survives while its item is still in the list:

```ts
import { c } from "anod";

const items = c.signal(["a", "b", "c"]);
const selected = c.draft((c, prev) => {
	const list = c.get(items);
	return list.includes(prev) ? prev : list[0];
});

c.set(selected, "c"); // the user picks "c"
c.set(items, ["b", "c", "d"]); // still "c"
c.set(items, ["x", "y"]); // "c" is gone: "x"
```

* A draft is brought up to date before it is written, as for a read: one that is out of date runs once, and the write then overrides it. A draft with a reader is always up to date, so nothing runs.
* A dependency that changes after the write runs the fn again. So does one that changes in the same tick, whichever was written first.
* The write replaces an error, so a draft that starts failed, through `c.reject()`, can be set later. An updater, `c.set(node, (value) => next)`, runs when its write lands, as a signal's does. On a failed draft, it gets the value the draft had before it failed.
* `c.touch(node, fn)` is a write too, whose `fn` changes the value in place: it brings the draft up to date first, gets the value it had before it failed, and replaces the error. `c.touch(node)` without `fn` writes nothing, so it takes any compute, and leaves an error in place.
* A draft loads only while its fn says so, with `c.pending()`, as any compute may ([Async](async.md#a-compute-that-waits-cpending)). The write ends that too: the readers of `c.loading()` are told, and a task waiting on it resumes with the value. Otherwise `c.loading()` on it is false, and `c.suspend()` on it is settled at once, or fails at once with its error.

## Effect

An effect is a side effect that runs again when what it reads changes.

```ts
import { c } from "anod";

const counter = c.signal(0);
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
import { c } from "anod";

const allow = c.signal(false);
const message = c.signal("hello");

c.root((c) => {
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

## Subscribe

A subscription is the slimmest node, for the most common job in a UI: passing one value to the DOM. `c.subscribe(dep, fn, args)` calls `fn(value, args, prev)` with the dependency's value now, and again each time it changes. That's all it does.

```ts
import { c } from "anod";
c.root((c) => {
	const name = c.signal("anod");
	const el = document.createElement("span");
	c.subscribe(name, (val) => {
		el.textContent = val;
	});
});
```

`fn` gets no context, and its reads aren't tracked: the subscription is bound to its one dependency for good. `args` is passed as `fn`'s second argument, so one shared function can serve many subscriptions without a closure for each:

```ts
function setTitle(val, el) {
	el.title = val;
}
for (const el of rows) {
	c.subscribe(title, setTitle, el);
}
```

What `fn` returns is its third argument the next time, `prev` (`undefined` the first time). That keeps what a binding needs to remember, such as the class it set, in the node, so a shared function needs no closure for that either:

```ts
function setClass(name, el, prev) {
	if (prev !== undefined) {
		el.classList.remove(prev);
	}
	el.classList.add(name);
	return name;
}
for (const el of rows) {
	c.subscribe(theme, setClass, el);
}
```

A subscription has no cleanups, children or async variant, and takes no options. That makes it much smaller than an effect: 8 fields instead of 12. The root or effect that creates it disposes it and recovers its errors: an error in its function, or in a compute it is bound to, goes to its owner's `c.recover()` handlers, and the subscription is disposed, as an effect would be. In each pass of the flush, subscriptions run after the effects. The node has `is()`; `c.dispose(sub)` and `c.refresh(sub)` dispose it and run it again.

Use an effect for anything that reads more than one value, or needs cleanups, children of its own or async work.

## Batching

`c.batch(fn)` makes the writes in `fn` one tick, and returns what `fn` returns. Without it, each `c.set()` from outside a run is a tick of its own.

```ts
import { c } from "anod";

const first = c.signal("Ada");
const last = c.signal("Lovelace");
c.effect((c) => {
	console.log(`${c.get(first)} ${c.get(last)}`);
});

/**
 * Without batch: two ticks, and the effect runs twice.
 * With batch: one tick, and the effect runs once, with both values.
 */
c.batch(() => {
	c.set(first, "Grace");
	c.set(last, "Hopper");
});
```

Every context has it, and `fn` gets the context it was called on. A run never needs it: its writes are one tick already (see [Writing](#writing-cset-and-ticks)). It matters where a node's `c` is used from outside its run, as in a listener: there it is a transaction of its own. Through the `c` of a node that was disposed, or in the development build of a task's or a spawn's run that has ended (see [Code that outlives its run](async.md#code-that-outlives-its-run)), `c.batch()` throws without running `fn`, as `c.set()` does.
