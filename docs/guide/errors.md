# Errors

Every failure in anod is a `Defect`, and every one reaches someone: a handler, or the code that started the work. This page covers the error types, `c.recover()`, `c.defer()`, and what the caller of a write gets.

## c.recover() and Defect types

A node that can't produce a value, or can't finish its run, fails with a `Defect`: an object with an `error` field (the value, anything you like) and a `type` field: `Defect.Reject` for a compute that can't produce a value, and `Defect.Panic` for a run that failed. What a node can do depends on its context, as everything else it does goes through `c`:

| Context | Can do |
| --- | --- |
| compute, task | `return c.reject(x)`, or `throw` |
| root, effect, spawn | `throw` |
| subscription | `throw` |
| the global `c` | nothing: wrap your app in a `c.root()` for error handling |

* **`c.reject(x)`**: a compute can't produce a value. It doesn't throw, so `return c.reject(x)` costs no `try`/`catch`. The call decides: what the fn returns after it is dropped.
* **`throw`**: the run fails with a panic. An engine error and a rejected thenable are panics too.

Expected errors that are part of your data are better as plain values, such as `{ ok: true, value } | { ok: false, error }`: anod never looks inside a returned value.

Roots, effects and spawns take `c.recover()` handlers. A handler that returns has handled the error. One that throws passes what it throws on: `throw err` passes the same error to the next handler and up the owners, and `throw x` a new one. An effect has no value to reject, so a reject that reaches it, by reading a rejected compute, becomes a panic with the same error: a handler only ever sees panic.

```ts
import { c } from "anod";

/** Plain I/O: a status that isn't ok is thrown, as a network error is. */
async function getJSON(url) {
	const res = await fetch(url);
	if (!res.ok) {
		throw "Server returned " + res.status;
	}
	return res.json();
}

c.root((c) => {
	// Root-level handler: report what nothing below handled
	c.recover((err) => {
		console.error("Unhandled:", err.error);
	});

	const url = c.signal("/api/data");
	c.spawn((c) => {
		c.recover((err) => {
			if (!(err.error instanceof TypeError)) {
				throw err; // not ours: pass it on to the root
			}
			console.warn("Network error, retrying on next change");
		});
		c.suspend(getJSON(c.get(url)), (data) => console.log(data));
	});
});
```

## c.defer()

Effects, spawns, computes and tasks support `c.defer()` for guaranteed cleanup at the end of the current activation, regardless of whether it succeeded or threw. `cleanup` runs at the start of the _next_ run. `recover` handles errors, and `defer` runs at the end of _this_ run. Together, `recover` and `defer` work like a `try/catch/finally` clause, with one difference in order: a failed run's deferred fns run before its `recover` handlers, so a handler sees the run already closed.

The primary use case is spawns that acquire resources in a step and need guaranteed release. Without `defer` , you'd have to duplicate cleanup logic in both the normal path and `recover` .

```ts
import { c } from "anod";
import { openDB } from "idb"; // IndexedDB with promises

c.root((c) => {
	const record = c.signal({ id: 1, name: "Ada" });
	c.spawn((c) => {
		c.shield(); // A change waits until we commit
		c.suspend(openDB("mydb"), (db) => {
			const tx = db.transaction("store", "readwrite");
			const store = tx.objectStore("store");
			/**
			 * try:     insert the record (may throw on duplicate key)
			 * catch:   recover aborts the transaction, keeps the effect alive
			 * finally: defer always closes the database handle
			 */
			c.defer(() => db.close());
			c.recover((err) => {
				tx.abort();
				console.warn("Write failed, rolled back:", err.error);
			});
			/** The last step: the run ends with the transaction's outcome. */
			c.suspend(store.add(c.get(record)).then(() => tx.done));
		});
	});
});
```

A few things to note:

* Multiple `defer` calls accumulate and run last registered first, as Go's `defer` does
* A deferred fn that throws fails the run with a panic, as a cleanup does (see [`c.cleanup()`](graph.md#ccleanup)), but it never replaces the run's own error, unlike a throw inside a JS `finally`: it reaches the caller after it (see [What the caller gets](#what-the-caller-gets))
* `defer` does not bubble to parent effects, it's scoped to the activation it was registered in
* When a re-run or dispose interrupts an activation still in flight, its deferred fns run right after its revoke hooks, before its children are disposed and its cleanups run. A run that completes has run them already, so they always come before the teardown of the same activation
* A task's deferred fns run when its run settles, before its readers see the value; one that throws fails the task with a panic. On a sync compute, they run when the fn returns
* `cleanup` runs in the same order, but at the start of the next run or at disposal; `defer` runs when this run ends

## Error recovery in depth

anod's error model is Go's, adapted to a graph. Errors that are data are plain values you return. Failures are a `Defect`, with the value in `error` and the category in `type`:

| `type` | Meaning | How it's created |
| ------ | ------- | ---------------- |
| `Defect.Reject` | A compute can't produce a value | `return c.reject(x)` |
| `Defect.Panic` | The run failed, a handler can stop it | `throw` |

The types are static members of `Defect`, so a check needs no other import: `err.type === Defect.Reject`. `err instanceof Defect` tells a Defect from anything else. A `c.recover()` handler only ever gets panics.

**`c.reject(x)`** is available on computes and tasks. It fails the run without throwing, and returns nothing: the call decides, and what the fn returns after it is dropped, so end the run there, as with `return c.reject(x)`. A later `c.reject()` in the same run replaces the `Defect`, and a throw fails the run instead. On a task, the run ends when its fn or the step that rejected returns: what it waited on, or the promise it returned, is let go. Readers see its previous value until then. Given a `Defect`, it keeps it rather than wrapping it again, so a compute can pass a failure it checked on: `return c.reject(c.error(input))`. It belongs to the run, as `c.equal()` does: called from a cleanup or a listener, it throws `"Cannot use a context outside its run"`.

**`throw`** fails the current run with a panic, holding what was thrown. A thrown `Defect` passes on as it is, so `throw c.error(x)` passes a reject on as a reject; `throw c.error(x).error` makes a panic of it. An engine error such as `"Cycle detected"` and a rejected thenable are panics too. anod uses them as well: when a task is disposed while a node waits on it, the waiter is rejected with a panic (see [Stale activation safety](async.md#stale-activation-safety)).

A `Defect` holds any value: a string when a message is enough, `c.reject(new Error("…"))` when you want a stack, or an object with fields. It keeps its identity wherever it travels: through reads, waits, owner chains, and your own `try`/`catch` that rethrows it. A reader of a failed compute either checks it, with `c.error(x)`, which returns the `Defect` or `null` without throwing, or passes it on, with `c.get(x)`, which throws the same `Defect`. A helper without a context fails by throwing, which is a panic, or by returning a value its compute passes to `c.reject()`:

```ts
import { c } from "anod";

function parseAge(text: string): number | string {
	const age = Number(text);
	if (Number.isNaN(age)) return "not a number";
	if (age < 0) throw new RangeError("negative age"); // a bug upstream: a panic
	return age;
}

const input = c.signal("42");
const age = c.compute((c) => {
	const result = parseAge(c.get(input));
	return typeof result === "string" ? c.reject(result) : result;
});
// c.peek(age) is 42, or a Defect: a reject, or a panic
```

`c.error()` returns a `Defect` or `null`, so a check narrows it. There is no need to create a `Defect` yourself: `c.reject()` and `throw` make them.

### Recovery

`c.recover()` intercepts errors before they dispose the node. A handler that returns has handled the error, whatever it returns. If you register several, they run in registration order. A handler that throws passes what it throws on, to the next handler and then to the owner above: `throw err` the same error, `throw x` a new one, as a panic in a Go deferred call replaces the one being recovered. Handled by the node's own handler, the node survives; by an owner's, it is disposed and the error swallowed. A root's `recover()` is the last line of defense. What no handler takes is thrown to whoever started the flush: the write, the creation or the `dispose()`. In a step, the settle that ran it started the flush: the error goes to whoever called a setup's `resolve` or `reject`, or out of a thenable's `then` reaction, where it is an unhandled rejection.

This lets you build layered error handling: effects handle the errors they expect, and the root reports the rest. What the root doesn't take either reaches the caller, as below.

```ts
import { c } from "anod";
c.root((c) => {
	// Root: report anything nothing below handled
	c.recover((err) => {
		reportToSentry(err.error);
	});

	// Compute uses reject() for validation, just return error
	const price = c.signal(100);
	const discount = c.compute(price, (val, c) => {
		if (val <= 0) {
			return c.reject("Price must be positive");
		}
		return val * 0.9;
	});

	// Spawn throws when the token has expired
	const token = c.signal("abc123");
	c.spawn((c) => {
		c.recover((err) => {
			if (err.error !== "Token expired") {
				throw err; // not ours: pass it on to the root
			}
			console.warn("Auth issue, will retry:", err.error);
			// returned: handled, stays alive, retries on the next token change
		});
		const request = fetch("/api/me", {
			headers: { Authorization: c.get(token) }
		});
		c.suspend(request, (res) => {
			if (res.status === 401) {
				throw "Token expired";
			}
		});
	});
});
```

### What the caller gets

The code outside anod that started the flush, with a write, `c.root()`, `c.batch()`, `dispose()` or the creation of a node, gets one `Defect`, however many errors the flush had. You catch it and check `type` and `error`, as for a single error. When there were several, `inner` holds the others:

* **The main error is the first one.** Every error that leaves anod is a panic, so the first that happened is the main one.
* **`inner` holds every other error, in order**, each a `Defect` of its own with `inner` set to `null`. It is `null` when there was only one error, and then the thrown `Defect` is that error itself, the same object a node failed with.
* **Nothing is dropped.** Errors that happened while another was being handled reach the caller too, without asking a handler: a teardown's errors after its first, and a cleanup or deferred fn that throws in a node that has failed already.
* **Everything is a `Defect`.** A `c.batch()` or `c.root()` fn that throws, a `c.set()` updater that throws inside one, and `"Cycle detected"` reach the caller as a panic holding the value thrown, and a reject thrown there becomes a panic with the same error, as in an effect. An updater that throws in a write from outside any run throws its own value, before anything is written. A channel's updater runs when its write lands even from outside any run: one that throws reaches the caller as a panic, and the channel keeps its value. A `c.batch()` inside another batch or a run, or a `c.root()` inside a run, is not where errors leave anod: what its fn throws passes to the code around it as it is.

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

