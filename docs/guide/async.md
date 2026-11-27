# Async

A task is an async compute and a spawn is an async effect. Each can wait on promises and on each other, and only they can: `c.suspend()` in a compute or an effect throws. They share one rule: when a node runs again or is disposed, whatever its previous run was waiting on is dropped. A write has an async counterpart too: `c.post()`, a write that takes time ([Posts and guards](posts-and-guards.md)).

## Task

A task is an async compute. Like a compute, it runs when it is created, and after that only when it is read after a dependency changed.

```ts
import { c, root, signal } from "anod";

const userId = signal(1);

root((c) => {
	/**
	 * A task's fn returns a promise. While it loads, reads give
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

## Spawn

A spawn is an async effect. It runs when created, runs again when what it reads changes, and can await promises and tasks. When it runs again, whatever its previous run was waiting on is dropped: `c.suspend()` never resumes it.

```ts
import { c, root, signal } from "anod";

const url = signal("/api/data");

root((c) => {
	c.spawn(async (c) => {
		const endpoint = c.get(url);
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

## `c.suspend()`

`c.suspend()` guards an `await`: if the node has run again or been disposed since the suspend was issued, the continuation never resumes. A stale async result can't write to state that has moved on.

It is the easiest way to handle staleness, not the only one. When you need the stale continuation to run, you can check `c.version()` yourself (see [Manual versioning](#manual-versioning-with-cversion)).

```ts
import { c, root, signal } from "anod";

const load = (url) => new Promise((r) => setTimeout(() => r(`data from ${url}`), 100));
const url = signal("/a");

root((c) => {
	/** A plain await: nothing stops the stale run once its promise resolves. */
	c.spawn(async (c) => {
		const data = await load(c.get(url));
		console.log("await:  ", data);
	});

	/** A suspended await: the stale run never continues past it. */
	c.spawn(async (c) => {
		const data = await c.suspend(load(c.get(url)));
		console.log("suspend:", data);
	});
});

c.set(url, "/b");
// await:   data from /a   <- the run that the write replaced still finishes
// await:   data from /b
// suspend: data from /b
```

The code between two suspends is a step, and a step is one run: what it writes lands when it ends, in one tick (see [Writing](basics.md#writing-cset-and-ticks)). A step ends at its next `c.suspend()`, or when the fn returns or throws. One that ends in a plain `await` instead has its writes land shortly after, from a microtask.

While the run waits at `c.suspend()`, no step is open: a write through its `c` from a listener the run registered, such as a socket's message handler, is a write from outside, and has landed when `c.set()` returns. anod can't see a run wait at a plain `await`, so a listener's write then is taken for the step's, and lands from a microtask too. Wait with `c.suspend()` where a listener writes meanwhile.

A continuation that the guard lets through runs as current: it runs before anything that would make it stale takes effect. Between the guard's check and the continuation, other jobs already in the microtask queue run, such as a second fetch finishing in the same tick. A re-run or disposal they cause, of the node or of any owner above it, waits as it would for `c.shield(true)`, until the continuation's first stretch has run: up to its next `c.suspend()`, its return or throw, or a raw `await`. It follows then, and the old run takes no further step: its next `c.suspend()` never resumes, and a task's result is dropped. Siblings don't wait, and neither do `dispose(true)` and `c.fatal()`. Code after a raw `await` is past the stretch: if the owner has moved on by then, it runs as dead code, and its `c` has ended. A step that ends the run, by returning or throwing, ends it first: its value settles, or its error reaches the run's handlers, before the re-run starts.

This holds for `await c.suspend(x)`. Chaining after the guard, as `await c.suspend(p).then(f)` or `await Promise.all([c.suspend(a), c.suspend(b)])`, is not supported: the step ends before the continuation resumes. Chain inside it instead: `c.suspend(p.then(f))`, `c.suspend([a, b])`.

anod provides five ways to consume async values, each suited to a different use case.

## The five delivery paths

### 1. Sync check with `c.loading()`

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
		console.log("Ready:", c.get(data));
	});
});
// Prints "Loading..." then after 50ms "Ready: { name: 'anod' }"
```

### 2. Await with `c.suspend()`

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
		const res = await c.suspend(fetchData(c.get(url)));
		console.log("Got:", res.url);
	});
});

c.set(url, "/api/other"); // the first run is dropped
// Got: /api/other
```

**Task**: returns a promise of the task's value. If the task is loading, it creates a two-way channel binding: the spawn suspends until the task settles, then resumes with the value. If the task has settled already, the promise has its value at once, and the await resumes a microtask later. Either way, a run that re-runs or is disposed before the await resumes never resumes. Without callbacks, `c.suspend()` always returns a promise, never sometimes the value: to read a settled task synchronously, use `c.get()`. To skip the promise and the microtask, pass callbacks instead (see [task callbacks](#4-task-callbacks-with-csuspendtask-onresolve-onreject)).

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

### 3. Callback (resolve, reject)

`c.suspend(setupFn)` accepts a setup function that receives `resolve` and `reject` callbacks. This avoids promise allocation entirely and enables natural integration with callback-based APIs like WebSockets, event emitters, and timers. The node enters a loading state when its fn returns, and settles when `resolve` or `reject` is called.

The setup function runs right away, but `resolve` and `reject` never act in the middle of your fn. Called before the fn returns, from inside the setup function or anywhere else in the body, they take effect as soon as it returns, still in the same run and without a microtask. So the code after `c.suspend()` always runs first, whether the result comes at once or later, and it reads and tracks dependencies like the code before it. A `reject` before the fn returns fails the run as a throw in the body would: in the first run the error reaches the code that created the node, in a re-run `c.recover()` gets it.

The callbacks are guarded with the same staleness protection as promises: if the node is disposed or re-run before `resolve` fires, the call is silently ignored. Like a promise, the pair settles once: the first call to `resolve` or `reject` wins, and later calls do nothing.

```ts
import { root, signal, Mode } from "anod";
root((c) => {
	const url = signal("ws://localhost");
	const outgoing = signal("");
	const incoming = signal(null);

	c.spawn((c) => {
		const ws = new WebSocket(c.get(url));
		c.cleanup(() => ws.close());

		c.suspend((resolve, reject) => {
			ws.addEventListener("open", () => {
				ws.addEventListener("message", (e) => {
					c.set(incoming, JSON.parse(e.data));
				});
				/**
				 * Socket is open. Create a child effect that forwards
				 * outgoing messages. Mode.Lazy skips the initial run,
				 * so it only fires when outgoing actually changes.
				 * Because anod passes context explicitly, you can freely
				 * create owned effects beyond the async boundary.
				 */
				c.effect(outgoing, (msg) => ws.send(msg), Mode.Lazy);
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

### 4. Task callbacks with `c.suspend(task, onResolve, onReject)`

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
		c.suspend(getShipping(c.get(order).address), (quotes) => {
			const quote = quotes[0];
			/** The next step: both requests start together. */
			return c.suspend(
				[getTax(quote.id), getDiscount(quote.id, c.get(order).coupon)],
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

Use callbacks or `await` in a fn, not both. Callbacks settle the run in the same tick; a promise settles it a microtask later at the earliest, so a run that has both would have two ends. A fn that suspends with callbacks and returns a promise, as an async fn always does, fails its run with a panic, and its callbacks never run. A callback may still return a promise: that is the run's next step, and it is adopted. The rule holds inside a callback too: one that suspends with callbacks and returns a promise fails the run.

### 5. Generators: `yield`

A task or a spawn whose fn is a generator function is driven by anod. `yield x` waits on `x`, as `c.suspend(x)` would: a promise, a task, an array of them, or a plain value. The yield evaluates to what `x` gives, and a failure is thrown in at the yield, as a `Defect`, so a `try/catch` around it takes it. What the generator returns settles the run. Wait with `yield`, not `c.suspend()`: a yield after a suspend is a second suspend, and throws.

```ts
import { root, signal } from "anod";
root((c) => {
	const id = signal(1);
	const last = signal(null);
	const user = c.task(function* (c) {
		const res = yield fetch(`/api/users/${c.get(id)}`);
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
* **`finally` runs**: a re-run or a disposal returns the generator, as part of the node's teardown, so its `finally` blocks run, after the cleanups the run added. What a `finally` throws is reported as a cleanup's error is. A `finally` must not yield: the teardown can't wait for it, so it is cut off at the `yield`, as a `for...of` loop's `break` cuts one off, and that is reported as a cleanup's error too.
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

## Letting the run in flight finish with `c.shield()`

By default, a change to a dependency while a task or spawn waits ends the run: its controller is aborted, and the node runs again on the new value. Sometimes the request in flight is still worth having. A refreshed auth token doesn't make a request made with the old one wrong, and aborting a save that has been sent doesn't take it back.

`c.shield()` marks the point from which the current run is committed. A change before it ends the run as usual. From the call on, while the run loads:

- **A change waits.** It doesn't abort the run. The run settles as it would, and its readers and waiters see what it landed. Then the node runs once more on the latest values, however many changes came in meanwhile.
- **A failure still runs it again.** A task that fails holds its error, and then runs again. A spawn whose own `c.recover()` takes the error runs again too; one that nothing in it handles is disposed, as always.
- **Disposal doesn't wait.** Disposing the node, or an owner above it that runs again, ends the run at once: its controller is aborted, and its continuation never resumes. To make those wait too, use `c.shield(true)`, below.

Tasks and spawns both take it, from the call on until the run ends: there is no way to unshield. A run that never loads has nothing to hold back.

```ts
import { c, root, signal } from "anod";
const fetchWithAuth = (token) =>
	new Promise((r) => setTimeout(() => r({ token, data: "ok" }), 50));

const authToken = signal("token_abc");
root((c) => {
	const data = c.task(async (c) => {
		const token = c.get(authToken);
		/** From here on, a new token doesn't abort the request. */
		c.shield();
		return await c.suspend(fetchWithAuth(token));
	});
	c.effect((c) => {
		console.log(c.loading(data) ? "loading" : c.get(data).token);
	});
});
setTimeout(() => c.set(authToken, "token_def"), 10);
// loading
// token_abc
// loading
// token_def
```

The token changes while the first request is in flight. That request lands, and its result is shown. Then the task loads again with the new token.

## Abort controller with `c.controller()`

`c.controller()` returns an `AbortController` that is automatically aborted when the node re-runs or is disposed, before its cleanups run. Useful for cancelling fetch requests or other abortable operations.

Every call within one activation returns the same controller, so several requests can share its signal. If you abort it yourself, the next call returns a fresh one.

```ts
import { c, root, signal } from "anod";

const url = signal("/api/data");

root((c) => {
	c.spawn(async (c) => {
		const endpoint = c.get(url);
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

## Running to completion with `c.shield(true)`

By default, when a spawn's dependencies change during async work, the spawn re-runs: the old activation is abandoned and a new one starts. Sometimes that is wrong. A run that inserts an order and then its lines, which need the order's id, must not be dropped between the two: that would leave an order with no lines.

`c.shield(true)` lets the current activation run to completion. Call it anywhere in the activation; it holds from then on, until the activation ends: when the function returns or throws, when its promise settles, or when a callback suspend delivers. There is no way to unshield. It is `c.shield()` and more:

- **Changes wait.** A change to a dependency still marks the node stale, but the re-run waits until the activation ends, then runs with the fresh values.
- **Owners wait.** An owner above the shielded node that would re-run (a route change, say) re-runs once the activation ends, so the old and the new run never overlap. Everything else keeps updating as usual, siblings included.
- **Disposal waits.** Disposing the node, or any owner above it, waits until the activation ends. Meanwhile, the disposed subtree is frozen: it is unlinked from what it read, so nothing in it starts a new run. A compute in it keeps its last value. One that has none, because it was stale or never ran (`Mode.Lazy`), computes once when it is read, on the values then, and keeps that value. Once the compute is disposed, reading it throws. The shielded activation keeps going, though. It can read and create children, but nothing it reads subscribes it again, and its controller is not aborted. Then the subtree is torn down, children first, so a cleanup on the root is the "shutdown finished" hook.

Only effects and spawns take it, because they perform the side effects that must finish. A task only produces data: its `c.shield(true)` is a soft `c.shield()`, and a disposed task simply stops. `c.shield(true)` after a `c.shield()` in the same run makes it a full shield.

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
		const { customer, items } = c.get(order);
		c.shield(true);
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
	c.dispose(app);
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

A search box needs less. The request in flight should finish and show its results, and one more search should follow for what was typed meanwhile, but leaving the page shouldn't wait for it: that is a soft `c.shield()`.

`c.dispose(node, true)` doesn't wait. It ends every shield under the node, aborts their controllers, runs the cleanups, and drops each shielded continuation at its next `c.suspend()`. It also works on a disposal that is already waiting. Called while anod is busy, inside a run, a cleanup or a `batch()`, it is scheduled as `c.dispose(node)` is: the run that called it finishes first. You need it when a shielded activation waits on something that only its own teardown would deliver, such as its controller's abort, or a cleanup of its owner or of one of its children. Those waits never end on their own.

A disposal that waits is not done when `c.dispose()` returns. The promise it returns resolves once the teardown has run, its last cleanup included, so await it before reusing what the tree held, such as mounting a new tree into the same element: `await c.dispose(app)`. It resolves at once when nothing waits, and never rejects: a teardown's error goes where it would without it.

A shield waits for whatever the activation awaits, so a promise that never settles holds the node and every owner above it until `dispose(true)`. Put a timeout on the operation itself. The run then fails at the `await`, where it can roll back, and the shield ends with it:

```ts
c.spawn(async (c) => {
	c.shield(true);
	const signal = AbortSignal.any([c.controller().signal, AbortSignal.timeout(5000)]);
	const res = await c.suspend(fetch(url, { signal }));
	// ...
});
```

## Stale activation safety

Every call to `c.suspend()` captures the current activation timestamp. When the promise resolves, anod checks whether the node has been re-run or disposed since the suspend was issued. If it has, the resolution is silently discarded. This guarantees that stale async results never pollute the current activation, even across complex chains of awaits.

This applies to both resolve and reject: if a promise rejects after the node was invalidated, the error is also discarded. You are never notified about errors from stale activations.

The same holds for awaiting a task, and for the callback form: a node that has been disposed never resumes, whatever it waits on. When a task is disposed, the nodes waiting on it are rejected once the disposal has finished, with a `Defect` of type panic ("Awaited task was disposed"). Signals are not owned, so they are never disposed. It is a panic, which a handler can stop: what you waited on was ended by its owner, like an `AbortError` from `fetch`. Every waiter gets the same value, through `await` and `onReject` alike. A waiter that the same disposal tore down (a spawn and the task it awaits, owned by the same root) is not told; a waiter elsewhere is. A shielded node (`c.shield(true)`) is not disposed until its activation finishes, so it is told, and is disposed once it completes.

A dropped continuation never runs, so it can't clean up after itself either. Register what a run acquires with `c.cleanup()`, which runs when the node runs again or is disposed, and call `c.shield()` to let the run finish, or `c.shield(true)` when its disposal must wait for it too.

The point is that promises don't write state at unpredictable times. In the sync graph, every reader sees a consistent state the moment a write returns. The async guarantee is weaker, but of the same kind: an async run always sees a snapshot that was consistent at some point in time, though not necessarily the latest one. If a run suspends on 10 tasks, it continues once all 10 have settled, each with a valid value.

## A task's or spawn's `c` belongs to one run

A task and a spawn get a new `c` for each run. When the run ends, because the node runs again, a write takes the place of its load, or it is disposed, its `c` ends with it, once its cleanups have run: a cleanup may still write through it. Code that kept the old `c`, a continuation after a plain `await` or a listener nobody removed, can't reach the node's new run. `c.current()` tells it so:

```ts
c.spawn(async (c) => {
	const data = await fetch(c.get(url));
	if (!c.current()) return; // the node has run again, or was disposed
	processData(data);
});
```

Anything else it does with an ended `c` throws, `c.get()` and `c.set()` included, so stale code stops at its next use of it. In a continuation, that error goes nowhere: the run it belonged to has ended. A few methods do what stale code wants instead:

* `c.suspend()` gives an await that never resumes, as a stale await does.
* `c.controller()` gives an aborted controller.
* `c.cleanup(fn)` and `c.finalize(fn)` run `fn` at once, so a socket the stale code opened is closed, not leaked.
* `c.version()` gives `-1`.
* `c.peek()` reads as it does anywhere: it never touches the run.

A listener still writes through `c` after the run has settled, until the node runs again: remove it in a `c.cleanup()`. A sync compute's or effect's `c` is the node itself: nothing of its run outlives it but its cleanups.

## Manual versioning with `c.version()`

`c.version()` returns a number for the current run: a new one each time the node runs, larger than the last, though not by one. A cleanup gets the number of the run it belongs to, whether a re-run or a disposal tears that run down. An ended `c`, and a disposed compute's or effect's, gives `-1`. Use it to tag a request, a log line or a cache key with the run that made it. A post's `c.version()` is the post's number: posts are numbered in the order they start, which is the order their requests are sent in.

You can also use `c.version()` without `c.suspend()` for full manual control over async flows:

```ts
c.spawn(async (c) => {
	const version = c.version();
	const data = await fetch(c.get(url));
	// Check if we've been invalidated since the fetch started
	if (c.version() !== version) return; // stale, bail out
	processData(data);
});
```

This is useful when you need the stale continuation to run (for cleanup, logging, or cancellation) rather than being silently dropped. `c.current()` asks the same question without saving the number (see [above](#a-tasks-or-spawns-c-belongs-to-one-run)).
