# The reactive graph

How the graph evaluates, and the helpers and options that control it: `c.equal()`, `c.cleanup()`, `c.refresh()`, `c.loading()` and `c.error()`, the `Mode` options and `is()`.

## Eager creation, lazy pull

When a compute or task is created, it runs immediately to establish its initial value and subscribe to its dependencies. After that first run, it becomes lazy: it only re-evaluates when something reads it. This means a compute with no subscribers accumulates staleness markers but does no actual work until someone reads it, with `c.peek()` or through `c.get()` in a run.

Effects and spawns are different: they are always push-based. When their dependencies change, they are enqueued into the flush loop and re-run automatically, without anyone needing to pull them.

## Dependency tracking

Dependencies are tracked dynamically at runtime. When your callback calls `c.get(sender)` , a bidirectional link is created between the sender and the receiver. On re-run, anod reconciles the dependency list: new deps are added, stale deps are removed, reused deps are kept in place. This all happens in a single pass.

The bound signature `compute(dep, fn)` skips dependency tracking entirely. The single dependency is fixed at creation time. This is significantly faster for the common single-dep case and avoids all reconciliation overhead.

Anod's internal dependency reconciliation algorithm is designed to avoid allocation pressure in the update path. For nodes that read the same dependencies every run, they are re-used, and no additional objects are allocated.

## Contextual helpers

### `c.equal()`

Lets you control whether downstream subscribers are notified after a compute re-runs. By default, anod uses `!==` — if the new value is a different reference, subscribers are notified. `c.equal()` gives you full control: you perform the comparison yourself and tell anod the result.

* `c.equal()` or `c.equal(true)` — "my result is equal to the previous one, don't notify subscribers"
* `c.equal(false)` — "my result changed, always notify subscribers" (even if `===` would say otherwise)

It applies to a task's settle too, from a step: whether the value it settles with changed, for the readers of its value. A reader of `c.loading()` runs when the load ends whatever `c.equal()` says, as the loading changed. It belongs to the run: called from anywhere else, a cleanup or a listener, it throws `"Cannot use a context outside its run"`.

```ts
import { c } from "anod";
import { deepEqual } from "some-util";

c.root((c) => {
	const userId = c.signal(1);
	const profile = c.compute((c, prev) => {
		const data = fetchProfileSync(c.get(userId));
		c.equal(deepEqual(data, prev));
		return data;
	}, null);
});
```

### `c.cleanup()`

Runs a cleanup method every time the node updates, and finally when it disposes. Multiple cleanups run in reverse registration order, mirroring how destructors and `defer` statements unwind a stack — resources acquired later are released first. To get an 'on disposed' callback, register the cleanup in the scope above.

The nodes an effect or root created are disposed before its own cleanups run, both on re-run and on dispose. A child was created after the parent acquired what it uses, so it lets go of it first. A cleanup that needs the value of a compute the node created keeps that value in a plain variable: by the time the cleanup runs, the compute is disposed, and reading it throws.

Teardown always runs in the same order, on re-run and on dispose: the revoke hooks of a task's or spawn's run still in flight run (`c.revoke()`), then its deferred fns, the children are disposed, and then the node's own cleanups run. A compute has no children, so it revokes a task's run still in flight and runs its deferred fns, and then runs its cleanups. A cleanup, deferred fn or revoke hook registered during the teardown, by a cleanup for example, runs at once: it belongs to the run that is ending, never to the next one.

A cleanup that throws doesn't stop the rest: every other cleanup still runs, and every child is still disposed. Once the teardown has finished, the first error is a panic, handled like any other, and the caller gets the others after it (see [What the caller gets](errors.md#what-the-caller-gets)):

* On a re-run, it goes to the `recover` handlers of the run the cleanup belonged to, which are dropped only after the cleanups. Handled there, the node re-runs. Otherwise it goes up the owners, and the node is disposed, as for any unhandled panic.
* On dispose, it goes to the node's own handlers, then to the owners above it. Unhandled, `dispose()` or the write that caused it throws it, once the disposal has finished.
* A compute has no handlers: its re-run fails with the error before its fn is called, and keeps its dependencies, so the next change runs it again. Disposed with its owner, the error goes to the owner's handlers, as a child's would. A compute knows no owner of its own, though: disposed on its own, with `c.dispose(compute)`, or made on the global `c`, `dispose()` or the write that caused it throws the error.

It never replaces an error: if the node is failing already, the first error is the one handled, and no handler is asked about the cleanup's, which the caller gets after it. A bug in a cleanup can't hide the failure that caused the teardown, and isn't lost either.

```ts
import { c } from "anod";

const url = c.signal("ws://localhost:8080");

c.root((c) => {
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

### `c.refresh()`

Runs a compute, task, effect, spawn or subscription again, as if one of its dependencies had changed: `c.refresh(node)` through any context, the global `c` included, or `c.refresh()` for the node whose context it is. It is for a value the node derives from outside the graph that can't tell you it changed, such as a server you poll or a clock, or for a retry.

* Only the node runs. Its readers run only if its value changes. `c.touch()` is different: everything that reads the signal runs.
* A compute with no readers goes stale and runs on its next read.
* While the engine is busy, the node's own run included, the refresh is queued like a write, and runs once the current work is done. In a step, it waits for the step to end, as the step's writes do.
* A task or spawn in flight is replaced, as on any re-run: it is revoked and its result dropped. A shielded one runs again once its run ends.

```ts
import { c } from "anod";
c.root((c) => {
	const user = c.task(() => fetch("/api/user").then((r) => r.json()));
	// A retry: runs the task again, with nothing it reads changed.
	document.querySelector("#retry").onclick = () => c.refresh(user);

	// A source with no change event: read it again every minute.
	const status = c.task(() => fetch("/api/status").then((r) => r.json()));
	const timer = setInterval(() => c.refresh(status), 60_000);
	c.cleanup(() => clearInterval(timer));
});
```

A source that does tell you it changed, such as the `storage` event, is a signal instead: register the listener once, in the root, and write the signal from it. Refreshing a node from a listener it registers itself would remove and add the listener on every change, as each run's cleanup removes what the run added.

```ts
c.root((c) => {
	const theme = c.signal(localStorage.getItem("theme") ?? "light");
	const onStorage = (e) => {
		if (e.key === "theme") c.set(theme, e.newValue ?? "light");
	};
	window.addEventListener("storage", onStorage);
	c.cleanup(() => window.removeEventListener("storage", onStorage));
	c.effect(theme, (t) => (document.body.dataset.theme = t));
});
```

## Async state checks: `c.loading()` / `c.error()`

`c.loading(sender)` subscribes to a sender and returns `true` if it is loading. It works with tasks, or any sender, and accepts an array of senders, returning `true` if any of them is loading: it walks them in order and stops at the first that loads.

A task's loading is told apart from its value. Only a run that asks `c.loading()` runs when a load starts, or ends on an equal value; a reader of the value alone runs when the value changes. Asking is the run's, not the task's: a run that asks `c.loading()` about one task runs for the loading of every task it reads, and the next run asks again or not. `is(Status.Loading)` reads the state without subscribing: in a run, ask `c.loading()` to be told.

`c.loading()` with no argument asks "am I pending?": whether anything the node has read so far in this run is loading. The run then hears their loading, as it does with an argument. Read first, then ask:

```ts
c.effect((c) => {
	const u = c.get(user);
	const p = c.get(posts);
	if (c.loading()) return console.log("Loading...");
	console.log(u.name, p.length);
});
```

`c.error(sender)` subscribes to a sender and returns its error if it has failed, or `null` otherwise. Unlike `c.get()` , it does not throw on error — this is the safe way to check error state reactively.

```ts
import { c } from "anod";
c.root((c) => {
	const data = c.task(() => fetch("/api/data").then((r) => r.json()));
	c.effect((c) => {
		if (c.loading(data)) return console.log("Loading...");
		const err = c.error(data);
		if (err) return console.log("Error:", err.error);
		console.log("Data:", c.get(data));
	});
});
```

## Evaluation helpers

Options change how a node evaluates. They are passed in the `opts` argument of the factory that creates the node, and they are fixed from then on: a node cannot become stable or eager later, or stop being one.

```ts
c.compute(fn, seed, opts);
c.task(fn, seed, opts);
c.effect(fn, opts, args);
c.spawn(fn, opts, args);
c.compute(dep, fn, seed, opts); // bound
c.effect(dep, fn, opts, args); // bound
c.spawn(dep, fn, opts, args); // bound
```

An effect's or a spawn's `args` is passed to its fn after the context, `fn(c, args)`, or `fn(value, c, args)` when it is bound, so one shared fn can serve many nodes without a closure for each. Pass `undefined` as `opts` to give args without options.

The options are the members of `Mode`: `Mode.Stable` and `Mode.Eager` below, and `Mode.Lazy`, which skips a node's first run: a compute or task then runs when it is first read (see [Compute](basics.md#compute)), and a bound effect or spawn when its dependency first changes. `Mode.Eager` only applies to computes and tasks, and `Mode.Lazy` doesn't apply to an unbound effect or spawn, which has no dependency before its first run. Combine options with `|`: `Mode.Lazy | Mode.Stable`. TypeScript checks a single option against the factory, and types a combination as a number.

### `Mode.Stable`

A stable node tracks its dependencies on its first run, and freezes them in place. Later runs read through `c.get()` without subscribing, so they skip the reconcile machinery that handles dynamic dependencies. For an async node, the first run is its whole first activation: what its fn and its steps read or wait on until it settles. After it, nothing links it again, not even a `c.suspend()` of a task. A first run that throws, or an activation that fails, doesn't count: the node stays in setup, and its next run tracks from scratch, so a read the failed run never reached is still linked. This is useful for a compute or effect that reads a long array of signals that never changes. A bound node (`c.compute(dep, fn)`) is always stable.

```ts
import { c, Mode } from "anod";

const signals = [];
for (let i = 0; i < 100; i++) {
	signals[i] = c.signal(i);
}
/**
 * We know this node reads the same 100 signals
 * every time, so we create it stable and avoid
 * the subscription overhead.
 */
const formatted = c.compute(
	(c) => signals.map((i) => `Item: ${c.get(i)}`),
	void 0,
	Mode.Stable
);

const first = c.signal(false);
const second = c.signal(2);
const wrong = c.compute(
	(c) => {
		if (c.get(first)) {
			return c.get(second);
		}
	},
	void 0,
	Mode.Stable
);

/**
 * Since the node is stable, it doesn't track new
 * dependencies when it runs again. It reads second
 * through c.get() now, but doesn't listen to it.
 */
c.set(first, true);
console.log(c.peek(wrong)); // 2
c.set(second, 3);
console.log(c.peek(wrong)); // still 2
```

### `Mode.Eager`

Makes a compute push-based instead of pull-based. An eager compute re-evaluates immediately when notified, rather than waiting to be pulled. Use sparingly: this removes the laziness optimization but guarantees the value is always fresh.

### `is()`

`node.is(status)` tells whether a node is in a state: `Status.Disposed`, `Status.Loading` or `Status.Error`. It works on every node, and on `c` inside a node's callback. The creation options aren't states, so `is()` doesn't read them back.

```ts
import { c, Status } from "anod";

const user = c.task(() => fetchUser());
user.is(Status.Loading); // true while the fetch is in flight
user.is(Status.Error); // true if the fetch failed
c.dispose(user);
user.is(Status.Disposed); // true
```

Any value that is not a state reads as `false`. In TypeScript, `Mode`, `Status` and the Defect types each have their own type, so `is(Mode.Lazy)`, or comparing `defect.type === Status.Error`, is a compile error.
