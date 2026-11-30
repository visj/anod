# Async

A task is an async compute and a spawn is an async effect. Each can wait on thenables and on each other, and only they can: `c.suspend()` in a compute or an effect throws. They share one rule: when a node runs again or is disposed, whatever its previous run was waiting on is dropped. A write has an async counterpart too: `c.post()`, a write to a channel that takes time ([Posts and guards](posts-and-guards.md)).

anod takes callbacks and thenables, anything with a `then` method. It never returns a promise, never awaits, and queues no microtasks of its own.

## Task

A task is an async compute. Like a compute, it runs when it is created, and after that only when it is read after a dependency changed.

```ts
import { c } from "anod";

const userId = c.signal(1);

c.root((c) => {
	/**
	 * A task's fn returns a thenable. While it loads, reads give
	 * the previous value: the seed, or undefined, on the first run.
	 * When it settles, its readers are told.
	 */
	const user = c.task(userId, (id, c) =>
		fetch(`/api/users/${id}`, { signal: c.controller().signal }).then((res) => res.json())
	);

	/**
	 * A spawn waits on a task through c.suspend(). While the task
	 * loads, the spawn waits, and its step runs with the value.
	 */
	c.spawn((c) => {
		c.suspend(user, (data) => console.log(data.name));
	});
});

/**
 * The task fetches again, and the response of the old request is
 * dropped if it is still on its way. A spawn that is waiting on
 * the task keeps waiting, and its step runs with the new user: it prints once.
 */
c.set(userId, 2);
```

Readers of a task run when it starts loading again, while it keeps its old value, so `c.loading(task)` sees the reload. They run again when it settles, even to an equal value. A task that re-runs while it is still loading doesn't tell them twice.

`c.set(task, value)` is the task's value from now on, as a message pushed by the server or a cached answer is:

* It takes the place of the task's own load, if the fn is loading at that moment. That load started before the write, so it can only bring older data: its controller is aborted, and what it delivers later is dropped. Nodes waiting on the task resume with the written value.
* It never runs the task. A task whose dependency has changed still loads when it is next read, and gets the written value as `prev`.
* An updater, `c.set(task, (value) => next)`, runs when the write lands, as a signal's does in a run, and from outside any run too.

For state that posts write, with guesses shown until the server answers, use a [channel](posts-and-guards.md#channels-and-posts-channel-cpost).

## Spawn

A spawn is an async effect. It runs when created, runs again when what it reads changes, and can wait on thenables and tasks. When it runs again, whatever its previous run was waiting on is dropped: the steps it had not reached never run.

```ts
import { c } from "anod";

const url = c.signal("/api/data");

c.root((c) => {
	c.spawn((c) => {
		const endpoint = c.get(url);
		c.cleanup(() => {
			console.log("previous run cleaned up");
		});
		c.suspend(fetch(endpoint).then((res) => res.json()), (data) => console.log(data));
	});
});

/**
 * The first run is waiting for its fetch. The write runs the
 * spawn again: the cleanup runs, and the old run's steps never
 * run, whenever its fetch comes back.
 */
c.set(url, "/api/other");
```

## Steps: `c.suspend()`

`c.suspend(source, onResolve, onReject)` waits on `source`, and runs `onResolve` with what it gives as the run's next step. It works like `.then(onResolve, onReject)`, for the run that made it alone: if the node has run again, a write took the place of its load, or it was disposed, the step never runs. A stale result can't write to state that has moved on.

It is the easiest way to handle staleness, not the only one. When you need the stale code to run, you can check `c.version()` yourself (see [Manual versioning](#manual-versioning-with-cversion)).

```ts
import { c } from "anod";

const load = (url) => new Promise((r) => setTimeout(() => r(`data from ${url}`), 100));
const url = c.signal("/a");

c.root((c) => {
	/** A plain then(): nothing stops the stale run's reaction. */
	c.spawn((c) => {
		load(c.get(url)).then((data) => console.log("then:   ", data));
	});

	/** A step: the stale run's never runs. */
	c.spawn((c) => {
		c.suspend(load(c.get(url)), (data) => console.log("suspend:", data));
	});
});

c.set(url, "/b");
// then:    data from /a   <- the run that the write replaced still reacts
// then:    data from /b
// suspend: data from /b
```

A step is the run, as the fn is:

* **Reads are tracked.** `c.get()` in a step subscribes, as in the fn.
* **Writes land when it returns**, in one tick (see [Writing](basics.md#writing-cset-and-ticks)).
* **A `c.suspend()` it makes is the next step.** The fn and each step may suspend once; a second throws. Wait on several things at once with an array.
* **What the last step returns settles the run.** In a task it is the value; in a spawn it is ignored. A thenable it returns is adopted in both: the run settles when it does.
* **`onReject(defect)` gets a `Defect`.** Returning handles it: a task settles with what it returns, as with `.then`. Throwing fails the run. Without `onReject`, the failure fails the run, and reaches `c.recover()`.
* **Without callbacks**, the run ends with the source's outcome: a task settles with its value, or fails with its error.

### A step's writes land first

If the fn or a step wrote anything, and its next step is ready at once, as for a settled task or a plain value, that step waits until the writes have landed and their effects have run. It runs then only if its run is still current: a write that ran the node again drops it. One that wrote nothing goes straight on. So no step sees the graph halfway through the writes before it, and the code that delivered a step, such as a setup's `resolve()` or a write that settled the task it waited on, finds the step's writes landed and their effects run when it returns.

### Only the fn and its steps are the run

While a run waits, none of its code runs. Other code that kept its `c`, such as a socket listener it registered or a `.then()` reaction chained by hand, is code from outside: a read through `c` there throws `"Cannot use a context outside its run"`, and a write is a write from outside, which has landed when `c.set()` returns. Wait with `c.suspend()` when the code after the wait reads or writes as the run.

anod provides four ways to consume async values, each suited to a different use case.

## Ways to wait

### 1. Sync check with `c.loading()`

`c.loading(task)` returns `true` if the task is still loading. This lets you branch synchronously without waiting. The current node subscribes to the task for future updates but does not block.

```ts
import { c } from "anod";
const fetchData = () =>
	new Promise((r) => setTimeout(() => r({ name: "anod" }), 50));

c.root((c) => {
	const data = c.task(() => fetchData());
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

### 2. Return a thenable

A task's or a spawn's fn may return a thenable: it is adopted. The node is loading until it settles, and a task settles with what it gives, or fails with its rejection, as a panic. This is the shortest form for a single request:

```ts
import { c } from "anod";
c.root((c) => {
	const id = c.signal(1);
	/** A re-run aborts the request in flight, and drops its response. */
	const user = c.task(id, (id, c) => api.user(id, c.controller().signal));
});
```

An async function is a function that returns a promise, so it works here too, but the code after its first `await` is not the run: a read through `c` there throws, and a write is a write from outside. To read or write after a wait, use a step (see [async/await](#asyncawait)).

A fn that calls `c.suspend()` and also returns a thenable has two ends: its run fails with `"Cannot both suspend() and return a thenable"`, and its steps never run. A step may return a thenable, as long as it made no `c.suspend()` of its own.

### async/await

A run never awaits: the fn, and each step, runs to its end. Async functions still have a place, for the I/O between waits, and anod takes their promises anywhere it takes a thenable:

```ts
/** Plain I/O: it never sees c. */
async function loadUser(id, signal) {
	const res = await fetch(`/api/users/${id}`, { signal });
	if (!res.ok) {
		throw "Server returned " + res.status;
	}
	const user = await res.json();
	signal.throwIfAborted();
	return user;
}

c.root((c) => {
	const userId = c.signal(1);
	const user = c.task(userId, (id, c) => loadUser(id, c.controller().signal));
});
```

* **Keep `c` out of async functions.** Pass in what they need, and return what they get. Code after an `await` runs outside the run: a read through a `c` it closed over throws, and a write is a write from outside, which lands at once, whatever has happened to the node since.
* **A re-run doesn't stop them.** When the node runs again or is disposed, anod drops what the old run's promise gives, but the function itself goes on to its end. Pass it `c.controller().signal`, which anod aborts first: `fetch` stops, and `signal.throwIfAborted()` after an `await` stops the rest before it does anything outside.
* **Read or write the graph after a wait in a step**, `c.suspend(promise, (value) => ...)`, or make the next value a task of its own (below). A step's reads subscribe and its writes land as the run's, and a step of a run that has moved on never runs.

### Chains of tasks

A task or a spawn bound to a task waits for it. Its fn runs on the value each load settles with, as a step of `c.suspend(dep)` would, so a value that depends on another async value is one more task, with no check for a value that isn't there yet:

```ts
import { c } from "anod";
c.root((c) => {
	const userId = c.signal(1);
	const user = c.task(userId, (id, c) => api.user(id, c.controller().signal));
	const projects = c.task(user, ({ team }, c) => api.projects(team, c.controller().signal));
});
```

While `user` loads, `projects` is loading too. When `user` settles, `projects` runs on its value; when `user` fails, `projects` fails with the same `Defect`. A change to `userId` reloads `user`, and `projects` waits for that load, then runs once, on the new user. Each link has its own loading state, error and controller, and a change re-runs only the links after it.

Only a task or a spawn waits, and only for a task. A compute or an effect bound to a task runs on its value as it is, and reads `c.loading()` to tell. Bound to a channel, a task runs on the channel's value too: what posts wrote is meant to be seen while they settle. Wait for them with `c.suspend(channel, fn)`.

### 3. Steps with `c.suspend(source, onResolve, onReject)`

`c.suspend()` is the primary way to wait. Its source is a thenable, a task, an array of them, a setup function (below), or a plain value, which is its own result.

**Thenable**: the step runs when it calls back, in that reaction: nothing is queued. If the node has run again or been disposed by then, the step is dropped.

```ts
import { c } from "anod";
const fetchData = (url) => new Promise((r) => setTimeout(() => r({ url }), 50));

const url = c.signal("/api/data");

c.root((c) => {
	c.spawn((c) => {
		// If the spawn runs again while fetchData is pending,
		// the old run's step never runs.
		c.suspend(fetchData(c.get(url)), (res) => console.log("Got:", res.url));
	});
});

c.set(url, "/api/other"); // the first run is dropped
// Got: /api/other
```

**Task**: the node subscribes to the task, as with `c.get()`, and the step gets its value:

* **Settled task**: the step runs as soon as your fn returns, so the code after `c.suspend()` runs first, as it does for a loading task. If the fn wrote nothing, it runs in the same tick; otherwise it waits for those writes to land (see [A step's writes land first](#a-steps-writes-land-first)).
* **Loading task**: the step is stored on the task, and the node is loading until it runs. When the task settles, the step runs synchronously, in the same tick, after everything that depends on the task has been marked stale. So a read inside it sees the graph as it is after the settle. A task that settles while your fn is still running is treated like a settled one.
* **Errors**: a failing task calls `onReject(error)` with its `Defect`. Without `onReject`, the error fails the node, so it reaches `c.recover()`.
* **Re-runs**: if the task settles again later, the node runs again, and calls `c.suspend()` again.

```ts
import { c } from "anod";
c.root((c) => {
	const id = c.signal(1);
	const fetchTask = c.task(id, (id) =>
		new Promise((r) => setTimeout(() => r({ id, name: "user_" + id }), 50))
	);
	c.spawn((c) => {
		// Waits until fetchTask settles. If fetchTask re-runs,
		// the spawn is notified and re-runs too.
		c.suspend(fetchTask, (data) => console.log(data.name));
	});
});
```

A task that waits on a task which, directly or through other tasks, waits on it back would never settle. The `c.suspend()` that closes such a cycle throws `"Cycle detected"` instead, so the tasks fail rather than stay loading. The same goes for an array, and with callbacks, `onReject` receives the error.

**Array**: waits on several tasks and thenables at once. The step runs when all of them have settled, with the values in the same order. A plain value in the array is passed as it is, and a signal is read when the last of the others has settled, and a write to it runs the waiting node again. A thenable is waited on like a task, so a rejection reaches you as a `Defect`. The tasks' values are a consistent snapshot: a task that loads again meanwhile is waited for again.

A node waits on one thing at a time: the fn and each step may suspend once, and a second `c.suspend()` in the same place throws. Wait on several things with an array instead: `c.suspend([a, b], ([x, y]) => ...)`.

```ts
import { c } from "anod";
const delay = (val, ms) => new Promise((r) => setTimeout(() => r(val), ms));

c.root((c) => {
	const usersTask = c.task(() => delay(["Alice"], 50));
	const postsTask = c.task(() => delay(["Hello"], 30));

	c.spawn((c) => {
		c.suspend([usersTask, postsTask], ([users, posts]) => {
			console.log(users, posts); // ["Alice"] ["Hello"]
		});
	});
});
```

A task built from other tasks settles with what its last step returns, and a step can make the next request:

```ts
import { c } from "anod";
c.root((c) => {
	const id = c.signal(1);
	const user = c.task(id, (id, c) =>
		fetch(`/api/users/${id}`, { signal: c.controller().signal }).then((res) => res.json())
	);

	/** Settles with what onResolve returns, or with what onReject returns. */
	const greeting = c.task((c) =>
		c.suspend(user, (u) => "Hello, " + u.name, () => "Hello, guest")
	);

	c.spawn((c) => {
		c.suspend([user, greeting], ([u, text]) => {
			console.log(u.id, text);
		});
	});
});
```

Whether a step runs now or later depends on whether what it waits on has settled, so don't rely on code after `c.suspend()` running before or after it: it always runs before the step.

A step that waits on a value computed by the step before it:

```ts
import { c } from "anod";
c.root((c) => {
	const order = c.signal({ address: "Main St 1", coupon: "SPRING" });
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

If `order` changes, the task re-runs, and the steps the old run hadn't reached are dropped: a dropped step never runs, and what it would have received is discarded. A step whose input has settled runs at once, in the same run, so a chain over settled tasks runs in constant stack however long it is.

In TypeScript, `c.suspend()` returns a `Step<T>`, where `T` is what the run settles with. It exists only for the type checker: at run time it is `undefined`, and anod ignores it. It is not a promise, and nothing can await it. Return it from the fn and from each step that continues the run, as above, and the task is typed from the last step: `total` is a `Task<number>`. A fn that doesn't return its step needs the type named, as in `c.task<number>((c) => { c.suspend(...); })`.

**Loops**: a step that suspends again with itself is a loop. Each turn is a step of its own, so a re-run or a disposal ends it between two turns:

```ts
c.spawn((c) => {
	c.suspend(connect(c.get(room)), (socket) => {
		c.cleanup(() => socket.close());
		const next = () => {
			c.suspend(socket.next(), (message) => {
				c.set(lastMessage, message);
				next();
			});
		};
		next();
	});
});
```

When `room` changes, the cleanup closes the old socket, and the step waiting on `socket.next()` never runs.

### 4. A setup function (resolve, reject)

`c.suspend(setupFn)` accepts a setup function that receives `resolve` and `reject` callbacks. This avoids promise allocation entirely and fits callback-based APIs like WebSockets, event emitters, and timers. The node enters a loading state when its fn returns, and settles when `resolve` or `reject` is called.

The setup function runs right away, but `resolve` and `reject` never act in the middle of your fn. Called before the fn returns, from inside the setup function or anywhere else in the body, they take effect as soon as it returns, still in the same run. So the code after `c.suspend()` always runs first, whether the result comes at once or later, and it reads and tracks dependencies like the code before it. A `reject` before the fn returns fails the run as a throw in the body would: in the first run the error reaches the code that created the node, in a re-run `c.recover()` gets it.

With callbacks, `c.suspend(setupFn, onResolve, onReject)` waits on the setup as on a thenable, and its value runs the next step.

A setup answers through `resolve` or `reject`; an async function answers by returning. So `c.suspend(async () => { ...; return value; })` waits on the promise the function returns, and in TypeScript an async function that takes `resolve` is an error: there is one way to answer. Without the types, a setup that calls `resolve` and also returns a thenable races them, and the first answer wins.

The callbacks are guarded with the same staleness protection as steps: if the node is disposed or re-run before `resolve` fires, the call is silently ignored. Like a promise, the pair settles once: the first call to `resolve` or `reject` wins, and later calls do nothing.

```ts
import { c, Mode } from "anod";
c.root((c) => {
	const url = c.signal("ws://localhost");
	const outgoing = c.signal("");
	const incoming = c.signal(null);

	c.spawn((c) => {
		const ws = new WebSocket(c.get(url));
		c.cleanup(() => ws.close());

		c.suspend((resolve, reject) => {
			ws.addEventListener("open", () => resolve());
			ws.addEventListener("error", reject);
		}, () => {
			/**
			 * Socket is open: this step is the run. Create a child
			 * effect that forwards outgoing messages. Mode.Lazy skips
			 * the initial run, so it only fires when outgoing changes.
			 */
			c.effect(outgoing, (msg) => ws.send(msg), Mode.Lazy);
			ws.addEventListener("message", (e) => {
				c.set(incoming, JSON.parse(e.data));
			});
		});
	});

	c.effect(incoming, (msg) => console.log("received:", msg));
	document.querySelector("#send").onclick = () => c.set(outgoing, "hello server");
});
```

The setup function controls when the step runs. If `url` changes, the spawn re-runs: the child effect is disposed, `cleanup` closes the old websocket, and the old `resolve` becomes stale and is silently ignored. `resolve(promise)` adopts the promise, as a promise's own `resolve` does: the node settles with what it gives, or fails if it rejects.

The message listener writes through `c` once the step has returned: that is a write from outside, which lands at once (see [Only the fn and its steps are the run](#only-the-fn-and-its-steps-are-the-run)).

A setup function counts as the step's one `c.suspend()`: calling `c.suspend()` twice in the fn, or in one step, throws.

## Letting the run in flight finish with `c.shield()`

By default, a change to a dependency while a task or spawn waits ends the run: its controller is aborted, and the node runs again on the new value. Sometimes the request in flight is still worth having. A refreshed auth token doesn't make a request made with the old one wrong, and aborting a save that has been sent doesn't take it back.

`c.shield()` marks the point from which the current run is committed. A change before it ends the run as usual. From the call on, while the run loads:

- **A change waits.** It doesn't abort the run. The run settles as it would, and its readers and waiters see what it landed. Then the node runs once more on the latest values, however many changes came in meanwhile.
- **A failure still runs it again.** A task that fails holds its error, and then runs again. A spawn whose own `c.recover()` takes the error runs again too; one that nothing in it handles is disposed, as always.
- **Disposal doesn't wait.** Disposing the node, or an owner above it that runs again, ends the run at once: its controller is aborted, and its next step never runs. To make those wait too, use `c.shield(true)`, below.

Tasks and spawns both take it, from the call on until the run ends: there is no way to unshield. A run that never loads has nothing to hold back.

```ts
import { c } from "anod";
const fetchWithAuth = (token) =>
	new Promise((r) => setTimeout(() => r({ token, data: "ok" }), 50));

const authToken = c.signal("token_abc");
c.root((c) => {
	const data = c.task((c) => {
		const token = c.get(authToken);
		/** From here on, a new token doesn't abort the request. */
		c.shield();
		return fetchWithAuth(token);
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
import { c } from "anod";

const url = c.signal("/api/data");

c.root((c) => {
	c.spawn((c) => {
		const endpoint = c.get(url);
		const ctrl = c.controller();
		// When the spawn runs again, the old fetch is aborted through
		// its controller, and the old run's steps never run.
		// Use recover for errors in the current activation.
		c.recover((err) => {
			console.error("Fetch failed:", err.error);
		});
		c.suspend(fetch(endpoint, { signal: ctrl.signal }).then((res) => res.json()), (data) => console.log(data));
	});
});

// Changing url runs the spawn again, which aborts the old fetch
c.set(url, "/api/other");
```

## Running to completion with `c.shield(true)`

By default, when a spawn's dependencies change during async work, the spawn re-runs: the old activation is abandoned and a new one starts. Sometimes that is wrong. A run that inserts an order and then its lines, which need the order's id, must not be dropped between the two: that would leave an order with no lines.

`c.shield(true)` lets the current activation run to completion. Call it anywhere in the activation; it holds from then on, until the activation ends: when its fn or its last step returns or throws, or when a thenable it returned settles. There is no way to unshield. It is `c.shield()` and more:

- **Changes wait.** A change to a dependency still marks the node stale, but the re-run waits until the activation ends, then runs with the fresh values.
- **Owners wait.** An owner above the shielded node that would re-run (a route change, say) re-runs once the activation ends, so the old and the new run never overlap. Everything else keeps updating as usual, siblings included.
- **Disposal waits.** Disposing the node, or any owner above it, waits until the activation ends. Meanwhile, the disposed subtree is frozen: it is unlinked from what it read, so nothing in it starts a new run. A compute in it keeps its last value. One that has none, because it was stale or never ran (`Mode.Lazy`), computes once when it is read, on the values then, and keeps that value. Once the compute is disposed, reading it throws. The shielded activation keeps going, though. It can read and create children, but nothing it reads subscribes it again, and its controller is not aborted. Then the subtree is torn down, children first, so a cleanup on the root is the "shutdown finished" hook.

Only effects and spawns take it, because they perform the side effects that must finish. A task only produces data: its `c.shield(true)` is a soft `c.shield()`, and a disposed task simply stops. `c.shield(true)` after a `c.shield()` in the same run makes it a full shield.

```ts
import { c } from "anod";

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

const order = c.signal({ customer: "Ada", items: ["milk", "bread"] });

const app = c.root((c) => {
	c.cleanup(() => console.log("shut down"));
	c.spawn((c) => {
		const { customer, items } = c.get(order);
		c.shield(true);
		/** The parent row first: every line needs its id. */
		c.suspend(insert("orders", { customer }), (orderId) => {
			/** Then its lines, together. */
			c.suspend(items.map((item) => insert("order_lines", { orderId, item })), () => {
				console.log(`order ${orderId} saved`);
			});
		});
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

`c.dispose(node, true)` doesn't wait. It ends every shield under the node, aborts their controllers, runs the cleanups, and drops each shielded run's next step. It also works on a disposal that is already waiting. Called while anod is busy, inside a run, a cleanup or a `batch()`, it is scheduled as `c.dispose(node)` is: the run that called it finishes first. You need it when a shielded activation waits on something that only its own teardown would deliver, such as its controller's abort, or a cleanup of its owner or of one of its children. Those waits never end on their own.

`c.dispose()` returns nothing, and a disposal that waits is not done when it returns. A cleanup on the node runs once the teardown has, children first, so register one before reusing what the tree held, such as mounting a new tree into the same element: `c.cleanup(() => mountNext())` in the root's fn.

A shield waits for whatever the activation waits on, so a thenable that never settles holds the node and every owner above it until `dispose(true)`. Put a timeout on the operation itself. The run then fails at the wait, where `onReject` can roll back, and the shield ends with it:

```ts
c.spawn((c) => {
	c.shield(true);
	const signal = AbortSignal.any([c.controller().signal, AbortSignal.timeout(5000)]);
	c.suspend(fetch(url, { signal }), (res) => {
		// ...
	});
});
```

## Stale activation safety

Every call to `c.suspend()` records the run that made it. When what it waits on settles, anod checks whether the node has been re-run or disposed since, or a write has taken the place of its load. If so, the step is silently dropped. This guarantees that stale async results never pollute the current activation, however long the chain of steps.

This applies to both resolve and reject: if a thenable rejects after the node was invalidated, the error is also discarded. You are never notified about errors from stale activations.

The same holds for waiting on a task: a node that has been disposed never resumes, whatever it waits on. When a task is disposed, the nodes waiting on it are rejected once the disposal has finished, with a `Defect` of type panic ("Awaited task was disposed"). Signals are not owned, so they are never disposed. It is a panic, which a handler can stop: what you waited on was ended by its owner, like an `AbortError` from `fetch`. Every waiter gets the same value, in `onReject`, or as its run's failure without one. A waiter that the same disposal tore down (a spawn and the task it waits on, owned by the same root) is not told; a waiter elsewhere is. A shielded node (`c.shield(true)`) is not disposed until its activation finishes, so it is told, and is disposed once it completes.

A dropped step never runs, so it can't clean up after itself either. Register what a run acquires with `c.cleanup()`, which runs when the node runs again or is disposed, and call `c.shield()` to let the run finish, or `c.shield(true)` when its disposal must wait for it too.

The point is that thenables don't write state at unpredictable times. In the sync graph, every reader sees a consistent state the moment a write returns. The async guarantee is weaker, but of the same kind: an async run always sees a snapshot that was consistent at some point in time, though not necessarily the latest one. If a run suspends on 10 tasks, it continues once all 10 have settled, each with a valid value.

## A task's or spawn's `c` belongs to one run

A task and a spawn get a new `c` for each run. When the run ends, because the node runs again, a write takes the place of its load, or it is disposed, its `c` ends with it, once its cleanups have run: a cleanup may still write through it. Code that kept the old `c`, a `.then()` reaction chained by hand or a listener nobody removed, can't reach the node's new run. `c.current()` tells it so:

```ts
c.spawn((c) => {
	fetch(c.get(url)).then((data) => {
		if (!c.current()) return; // the node has run again, or was disposed
		processData(data);
	});
});
```

Anything else it does with an ended `c` throws, `c.get()` and `c.set()` included, so stale code stops at its next use of it. That error goes to whoever called the stale code, such as the promise chain, not to the node: the run it belonged to has ended. A few methods do what stale code wants instead:

* `c.suspend()` gives a wait whose step never runs.
* `c.controller()` gives an aborted controller.
* `c.cleanup(fn)` and `c.finalize(fn)` run `fn` at once, so a socket the stale code opened is closed, not leaked.
* `c.version()` gives `-1`.
* `c.peek()` reads as it does anywhere: it never touches the run.

A listener still writes through `c` after the run has settled, until the node runs again: remove it in a `c.cleanup()`. A sync compute's or effect's `c` is the node itself: nothing of its run outlives it but its cleanups.

## Manual versioning with `c.version()`

`c.version()` returns a number for the current run: a new one each time the node runs, larger than the last, though not by one. A cleanup gets the number of the run it belongs to, whether a re-run or a disposal tears that run down. An ended `c`, and a disposed compute's or effect's, gives `-1`. Use it to tag a request, a log line or a cache key with the run that made it. A post's `c.version()` is the post's number: posts are numbered in the order they start, which is the order their requests are sent in.

You can also use `c.version()` without `c.suspend()` for full manual control over async flows:

```ts
c.spawn((c) => {
	const version = c.version();
	fetch(c.get(url)).then((data) => {
		// Check if we've been invalidated since the fetch started
		if (c.version() !== version) return; // stale, bail out
		processData(data);
	});
});
```

This is useful when you need the stale code to run (for cleanup, logging, or cancellation) rather than being silently dropped. `c.current()` asks the same question without saving the number (see [above](#a-tasks-or-spawns-c-belongs-to-one-run)).
