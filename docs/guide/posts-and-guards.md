# Posts and guards

Two writes with rules of their own. A post is a write that takes time: a guess shown at once, kept or dropped when the server answers. A guard is a write that doesn't run the node that made it again.

## Writing to a task: `c.post()`

A task holds a value that comes from elsewhere, usually a server. Its fn loads the value, and `c.set(task, value)` writes it. What the write means depends on whose `c` makes it.

A task made from a value, `c.task(0)`, has no fn: only writes change it. It is the place for state that posts write, such as a count the page was rendered with. Like any task, it is owned by the `c` that made it; one made on the global `c` has no owner, and is collected like a signal.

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
	const todos = c.task(
		(c) => fetch("/api/todos", { signal: c.controller().signal }).then((res) => res.json()),
		[]
	);

	/** One function per endpoint: its guess, its request, and the answer. */
	function add(c, todo) {
		c.set(todos, (list) => [...list, todo]);
		c.suspend(
			() =>
				fetch("/api/todos", { method: "POST", body: JSON.stringify(todo) })
					.then((res) => res.json()),
			(saved) => {
				c.set(todos, (list) => list.map((t) => (t === todo ? saved : t)));
			}
		);
	}

	function remove(c, id) {
		c.set(todos, (list) => list.filter((t) => t.id !== id));
		c.suspend(() => fetch("/api/todos/" + id, { method: "DELETE" }));
	}

	c.effect((c) => {
		console.log(c.get(todos).map((t) => t.text).join(", "), c.loading(todos) ? "(saving)" : "");
	});

	document.querySelector("#add").onclick = () => c.post(add, { id: crypto.randomUUID(), text: "Milk" });
	document.querySelector("#clear").onclick = () => c.post(remove, c.peek(todos)[0].id);
	document.querySelector("#reload").onclick = () => c.refresh(todos);
});
```

`c.post()` is on the global `c`, on roots, effects and spawns, and on a post's own `c`. A post ends with what its fn does:

* **Nothing:** it settles in the tick it started in.
* **`c.suspend(request)`:** `request(resolve, reject)` is the post's request, and a thenable it returns is adopted. The request's answer ends the post.
* **`c.suspend(request, onResolve, onReject)`:** the answer runs `onResolve`, or `onReject` with a `Defect`, as the post's next step. What the step writes is the post's, and is dropped if the post fails. A `c.suspend()` it makes is the next request, and its return ends the post; a throw fails it.
* **A thenable it returns:** the post ends when it settles. Its `then` reaction is not a step: a write made there is a write from outside, not the post's.

```ts
function setQuantity(c, n) {
	c.set(qty, n);
	c.suspend(() => api.putQuantity(n), (answer) => {
		c.set(qty, answer.quantity);
	});
}
```

* **Requests are sent in order.** A request passed to `c.suspend()` as a function is called when it is the post's turn: posts that write the same task send one at a time, in the order they started. Three clicks on a plus button send three requests, one after the other, while the count shows the last click at once. Posts that write different tasks send at once. A thenable passed to `c.suspend()` is a request already sent, which nothing can order: its answer is taken in the post's turn.
* **An answer lands in its own post's place.** A write a post makes when its request is answered goes where its first write went: under the writes that other posts made since. The answer to the first click never overwrites the third.
* **Values and updaters.** A value, `c.set(task, 4)`, is what the task shows until a later write. An updater, `c.set(task, (v) => v + 1)`, is kept and replayed when the writes before it change: when an earlier post fails, or its answer differs from its guess.
* **One request, several tasks.** A post can write any number of tasks. Its writes land in one tick, and are kept or dropped together. A post that makes two requests in sequence keeps its writes shown until both are done.
* **The task is loading meanwhile.** While a post that wrote a task is unsettled, `is(Status.Loading)` is true, `c.loading(task)` sees it, and a node that waits on the task waits for the value the posts leave. The task doesn't run its own fn until they have settled: a load in flight when the first write lands is dropped, since nothing can tell whether it read the server before or after the post, and the task loads again afterwards. So do a dependency that changed and a `refresh()` made meanwhile.
* **A plain updater written while posts are unsettled** is replayed like a post's, so a message the server pushes meanwhile is applied over a post's answer, not over its guess.
* **Nothing sees half a tick.** A post's request is sent, and its failure handled, once every write of the tick that started it has landed.
* **A post runs to completion.** Nothing re-runs or disposes it, not even the disposal of the owner that posted.
* **A failed post** goes to the `c.recover()` handlers of the owner that posted, as a panic, and on up its owners. If that owner was disposed meanwhile, as when a component posts and unmounts, the failure goes to the live owners above it. With no handler, the flush throws it: to the caller of `reject()`, or out of a thenable's reaction, as an unhandled rejection.
* **Signals and computes** are written by a post as by any run: a plain write, which a failure doesn't undo.

## Guarded writes: `c.guard()`

A node that writes what it reads runs again: its write is a change like any other. Usually that's what you want. Sometimes the write *is* the node's own result, and running again only repeats the work. The classic case is a save that writes the server's copy back, with a timestamp the server added:

```ts
c.spawn((c) => {
	c.suspend(api.save(c.get(draft)), (saved) => {
		c.set(draft, saved); // runs the spawn again: it saves again, gets a new stamp, writes it...
	});
});
```

That is an endless save loop. `c.guard(fn)` makes the write without running its writer again:

```ts
c.spawn((c) => {
	c.suspend(api.save(c.get(draft)), (saved) => {
		c.guard((c) => c.set(draft, saved)); // saved once per edit
	});
});
```

Everything else that reads `draft` sees the new copy. Only the spawn that wrote it doesn't run.

* **It lands when the flush its writer ran in has drained**, before the write that started that flush returns: everything else that flush runs has run, and only then do the writer's guards land, together, in a commit of their own. A guard made in a step lands once the flush that the step ran in has drained. What `fn` writes lands together, a guard made inside `fn` joins it, and all of a writer's guards land as one.
* **It guards the writer through computes too.** A compute over `draft` that the spawn reads doesn't run it again either. That compute is brought up to date as the guard lands, so a later change to it from anywhere else still reaches the spawn.
* **A change from anywhere else runs the writer**, and it then reads its own writes as they are. If the writer has been marked by another change by the time the guard lands, it runs again as usual.
* **Every write `fn` makes is guarded**, through whichever `c`. Writes made outside `fn` are plain writes.
* **A guard whose run has ended is dropped**, as a stale step is: if the writer ran again or was disposed before the guard lands, `fn` never runs, and the new run decides for itself. In the save above, an edit made while a save is in flight runs the spawn again, so that save's copy never overwrites the edit. An effect that clamps what it reads works the same way: if the same flush changes the value again before its guard lands, the effect runs again, and the old clamp is dropped.
* **`fn` gets the writer's context**, after its run: read with `c.peek(x)`. `c.get()` throws there, `"Cannot use a context outside its run"`, on every context: on a task or a spawn that is waiting too, since only its fn and its steps are its run.
* **A throw keeps the writes made before it**, as in `c.batch()`. The error goes to the writer's owners' `c.recover()` handlers, and what none takes the flush throws, as it does an effect's error.
* **Async derivations aren't covered.** If a task reads `draft`, it loads again, and its settle later reaches the spawn as a change of its own.
* **A post inside `fn` is a plain post.** Its first write is made while `fn` runs, so it is guarded, but its answer and its rollback land later, unguarded. Guards are for sync writes.

`c.guard()` is on the contexts of computes, tasks, effects and spawns. A root and the global `c` read nothing, so they have none.
