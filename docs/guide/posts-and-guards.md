# Posts and guards

Two writes with rules of their own. A post is a write to a channel that takes time: a guess shown at once, kept or dropped when the server answers. A guard is a write that doesn't run the node that made it again.

## Channels and posts: `c.channel()`, `c.post()`

A channel holds its last value, as a signal does, and it is what posts write to: state the page keeps in step with a server, such as a count the page was rendered with or a cart.

```ts
import { c } from "anod";

const cart = c.channel([]);
```

Like a signal, a channel has no owner and is not created through a `c`: it lives until nothing references it. Read it with `c.get()`, and write it with `c.set()`.

**A plain write**, made through any `c` but a post's, is the channel's value from now on, as a message pushed by the server or a cached answer is. It never touches a post: while posts are unsettled, a plain write joins their order, settled already, and shows at once (see the table below). An updater, `c.set(cart, (list) => next)`, runs when the write lands, even from outside any run, where a signal's runs at the call.

**A post's write** is a guess. `c.post(cart, fn, arg)` runs `fn(c, arg)` now, with the post as `c`, and a `c.set(cart, value)` made through that `c` doesn't replace the channel's value. The channel keeps the value it had, and next to it a list of the writes made since, each with the post that made it. What the channel shows is its value with those writes applied in order.

* When a post settles, its writes become part of the channel's value.
* When a post fails, its writes are taken out of the list, and the ones after them are applied again. A failure takes back its own writes and nothing else.

A cart that holds 1, two clicks on plus, each a post that writes `(q) => q + 1`, sends a request and writes the answer:

| Event | The channel's value | Writes since | Shown |
| :-- | --: | :-- | --: |
| Click A | 1 | A: +1 | 2 |
| Click B | 1 | A: +1, B: +1 | 3 |
| A's request answers 2 | 1 | A: +1, A: 2, B: +1 | 3 |
| A settles | 2 | B: +1 | 3 |
| B's request fails | 2 | | 2, with B's error |

A's answer went next to A's guess, under B's write, so the page kept showing 3. A plain `c.set(cart, 10)` at any point goes to the end of the list as a write that is settled already: the page shows 10, and A and B go on as before.

**A failed post leaves its error on the channel:** `is(Status.Error)` is true and `c.error(cart)` returns the `Defect`, while `c.get(cart)` keeps giving the value, with the failed writes taken back, so the page can show both. Unlike a failed task, which has no value to show, a channel always has one. A node that waits on the channel with `c.suspend()` gets the error in `onReject`. The error stays until the channel is written again, by a plain write or by a post: the next click's `(q) => q + 1` gets 2 and the page shows 3. A post that has only started doesn't clear it, nor does an older post that settles without writing. So a failure is never missed, even when other posts are still in flight, and even a post that wrote nothing leaves its error. Nothing else hears of it: a failure doesn't go to `c.recover()` handlers, and the flush doesn't throw it.

The same thing with a list of todos:

```ts
import { c } from "anod";

const todos = c.channel([]);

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

c.root((c) => {
	c.effect((c) => {
		const error = c.error(todos);
		console.log(
			c.get(todos).map((t) => t.text).join(", "),
			c.loading(todos) ? "(saving)" : error !== null ? "(couldn't save: " + error.error + ")" : ""
		);
	});
});

fetch("/api/todos").then((res) => res.json()).then((list) => c.set(todos, list));
document.querySelector("#add").onclick = () => c.post(todos, add, { id: crypto.randomUUID(), text: "Milk" });
document.querySelector("#clear").onclick = () => c.post(todos, remove, c.peek(todos)[0].id);
```

`c.post()` is on the global `c`, on roots, effects and spawns, and on a post's own `c`. A post ends with what its fn does:

* **Nothing:** it settles in the tick it started in.
* **`c.suspend(request)`:** `request(resolve, reject)` is the post's request, and a thenable it returns is adopted. The request's answer ends the post.
* **`c.suspend(request, onResolve, onReject)`:** the answer runs `onResolve`, or `onReject` with a `Defect`, as the post's next step. What the step writes is the post's, and is dropped if the post fails. A `c.suspend()` it makes is the next request, and its return ends the post; a throw fails it. An `onReject` that returns handles the failure: the post settles, and the channel keeps no error.
* **A thenable it returns:** the post ends when it settles. Its `then` reaction is not a step: a write made there is a write from outside, not the post's.

```ts
function setQuantity(c, n) {
	c.set(qty, n);
	c.suspend(() => api.putQuantity(n), (answer) => {
		c.set(qty, answer.quantity);
	});
}

c.post(qty, setQuantity, 3);
```

* **Requests are sent in order.** A request passed to `c.suspend()` as a function is called when it is the post's turn: the posts to a channel send one at a time, in the order they started. Three clicks on a plus button send three requests, one after the other, while the count shows the last click at once. Posts to different channels send at once. A thenable passed to `c.suspend()` is a request already sent, which nothing can order: its answer is taken in the post's turn.
* **An answer lands in its own post's place.** A write a post makes when its request is answered goes where its first write went: under the writes that other posts made since. The answer to the first click never overwrites the third.
* **Values and updaters.** A value, `c.set(cart, 4)`, is what the channel shows until a later write. An updater, `c.set(cart, (v) => v + 1)`, is kept and replayed when the writes before it change: when an earlier post fails, or its answer differs from its guess.
* **The channel is loading meanwhile.** From the time the tick that started the post lands, with its first writes, until the post settles, `is(Status.Loading)` is true, `c.loading(cart)` sees it, and a node that waits on the channel waits for the value the posts leave, or for their error.
* **A plain updater written while posts are unsettled** is replayed like a post's, so a message the server pushes meanwhile is applied over a post's answer, not over its guess.
* **Nothing sees half a tick.** A post's request is sent, and its failure handled, once every write of the tick that started it has landed.
* **A post runs to completion.** Nothing re-runs or disposes it, and it has no owner: the component that posted may unmount, and the post still lands on its channel.
* **A throw while `c.post()` runs** is thrown to its caller, as a throw in an updater of `c.set()` is. Its writes to the channel are dropped, its request is never sent, and the channel never sees it: it doesn't load, and keeps no error. Its plain writes made before the throw land, as in `c.batch()`.
* **Other writes are plain.** A post writes signals, computes, tasks and other channels as any run does: a plain write, which a failure doesn't undo. Only its own channel's writes are guesses.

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
* **A throw keeps the writes made before it**, as in `c.batch()`. An effect's or a spawn's error goes to its owners' `c.recover()` handlers, and what none takes the flush throws, as it does an effect's error. A compute or a task has no owner to raise to, so the flush throws its guard's error, as it does an updater's.
* **Async derivations aren't covered.** If a task reads `draft`, it loads again, and its settle later reaches the spawn as a change of its own.
* **A post inside `fn` is a plain post.** Its first write is made while `fn` runs, so it is guarded, but its answer and its rollback land later, unguarded. Guards are for sync writes.

`c.guard()` is on the contexts of computes, tasks, effects and spawns. A root and the global `c` read nothing, so they have none.
