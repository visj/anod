<!-- omit in toc -->
# anod

**Async JavaScript as a reactive graph.**

In anod, a value that loads is a node, a side effect that waits is a node, and a save is a write. They are dropped, aborted, ordered and torn down by the same rules as everything else in the graph, so the naive version of your async code is the correct one.

```sh
npm install anod
```

About 15 kB minified and gzipped, with no dependencies.

```ts
import { c } from "anod";

const price = c.signal(10);
const quantity = c.signal(2);
const total = c.compute((c) => c.get(price) * c.get(quantity));

c.effect((c) => console.log("Total:", c.get(total)));
// Total: 20
c.set(quantity, 3);
// Total: 30
```

Every callback gets a context, `c`, and reads, writes and creates through it. The `c` you import is the global one, for code outside any callback. Tracking through `c` instead of a global listener is what lets the graph follow a run into the steps it takes after a wait.

## Async is a node

A task is an async compute. When what it reads changes, the run in flight is dropped: its request is aborted, and a response that arrives anyway never lands.

```ts
import { c } from "anod";

const query = c.signal("");

c.root((c) => {
	const results = c.task(query, (q, c) =>
		fetch(`/search?q=${q}`, { signal: c.controller().signal }).then((res) => res.json())
	);

	c.effect((c) => {
		list.textContent = c.loading(results) ? "Searching..." : c.get(results).join(", ");
	});
});

input.oninput = () => c.set(query, input.value);
```

There is no request id to compare and no `isMounted` flag. Type fast, and every request but the last is aborted.

Most modern libraries get this far. The rest of this page is what they leave you to write by hand.

## Hard elsewhere, a few lines here

<!-- omit in toc -->
### Two quick clicks, and the second save fails

A like button shows +1 at once and saves in the background. A channel holds the count, and a post is a write to it that takes time: its guess is shown now, and kept or dropped when the server answers.

```ts
const likes = c.channel(0); // the count the page was rendered with

function like(c) {
	c.set(likes, (n) => n + 1);
	c.suspend(() => api.like(), (n) => c.set(likes, n));
}

c.root((c) => {
	c.effect((c) => {
		const n = c.get(likes);
		button.textContent = c.loading(likes) ? `${n} (saving)` : c.error(likes) ? `${n} (couldn't save)` : String(n);
	});
});
button.onclick = () => c.post(likes, like);
```

| | Shown |
| :-- | :-- |
| The page loads | 0 |
| Click | 1 (saving) |
| Click | 2 (saving) |
| The first save answers 1 | 2 (saving) |
| The second save fails | 1 (couldn't save) |
| Click | 2 (saving) |

The first answer lands in its own click's place, under the second click's +1, and the failure takes back only its own +1. The channel keeps the error until the next write, so the page can say the save failed. There's no rollback code and no request queue, and the posts to a channel send one at a time, in order.

**Elsewhere:** TanStack Query's documented snapshot-and-rollback recipe rolls back to a stale guess here. The pattern that works is a blog post and about 20 lines. Solid 2.0's `createOptimistic` gets it right too.

<!-- omit in toc -->
### A save that has to finish

Most async work should be cancelled when its inputs change. A save of a list, one item at a time, should not: it finishes, and then one more save runs with the latest list.

```ts
const app = c.root((c) => {
	c.cleanup(() => console.log("shutdown complete"));
	c.spawn(items, (list, c) => {
		c.shield(true);
		const save = (i) => {
			if (i < list.length) {
				c.suspend(api.save(list[i]), () => save(i + 1));
			}
		};
		save(0);
	});
});
```

Change the list twice mid-save, and the save in flight completes, the list in between is skipped, and the latest one is saved next. `c.dispose(app)` waits for the save too, and the root's cleanup runs once it's done.

**Elsewhere:** React, Solid, Jotai and Svelte have no run-to-completion primitive: it's a hand-written keep-latest queue, and unmounting can't wait for it.

<!-- omit in toc -->
### A loop that stops when you leave

Reading a chat room's messages is a loop. Changing the room should stop it and close its socket.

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

Each message is a step, and a step only runs while its run is current. A room change closes the socket in the cleanup at once, while `socket.next()` is still pending, and the step waiting on it never runs.

**Elsewhere:** an async function can't be stopped from outside. The old loop stays parked at `await socket.next()`, so stopping it means closing the socket from a cleanup and handling the error the loop then throws.

<!-- omit in toc -->
### Save, and keep the server's copy

An autosave writes back what the server returned, with the timestamp it added. A plain write would run the spawn again, which saves again, gets a new timestamp, writes it back, and loops forever.

```ts
c.spawn((c) => {
	c.suspend(api.save(c.get(draft)), (saved) => {
		c.guard((c) => c.set(draft, saved));
	});
});
```

`c.guard()` makes the write without running the node that made it. Everything else that reads `draft` sees the new copy, so the spawn saves once per edit. If the user types while a save is in flight, that run is dropped, and its copy never overwrites the edit.

**Elsewhere:** compare against a "last saved" copy by hand, or split the state into a local copy and a server copy.

<!-- omit in toc -->
### A read after a wait

```ts
const view = c.task((c) =>
	c.suspend(api.doc(id), (doc) =>
		doc.translatable ? translate(doc.text, c.get(language)) : doc.text
	)
);
```

`c.get(language)` is read in the step that runs once the doc has loaded, and it is tracked: change the language and the view follows.

**Elsewhere:** libraries that track through a global listener lose it at the first `await`. In Solid 2.0, `language()` read there is silently untracked, and the documented answer is to split the memo in two. Jotai's explicit `get` tracks it, as anod does.

<!-- omit in toc -->
### A read that doesn't cancel

A request is made with the current auth token, and the token is refreshed while it's in flight. The request is still valid, but the data should load again with the new token.

```ts
const data = c.task((c) => {
	const token = c.get(authToken);
	c.shield();
	return api.data(token, c.controller().signal);
});
```

`c.shield()` lets the request in flight finish: a new token doesn't abort it, and the task loads again once it has landed. `c.shield(true)`, above, also makes disposal wait.

**Elsewhere:** a shadow copy of the token, kept in sync by hand, with a refetch that waits for the request in flight.

<!-- omit in toc -->
### And the rest

* **One snapshot per run.** A run's writes land together when it ends, and so do a step's. Nothing reads half a change, and a run never needs `c.batch()`. A write from outside any run has landed, effects included, when `c.set()` returns.
* **Derived state you can write.** A compute can be written like a signal: a selection that survives while its item is still in the list, a form field that starts from a server value.
* **Failure is part of the model.** One error shape, `Defect`. `c.recover()` and `c.finalize()` are `catch` and `finally` for a run, async ones included. An error nothing handles walks up the owners, and none is dropped.
* **Teardown in a fixed order.** When a node runs again or is disposed, its controller is aborted, its children are disposed, and its cleanups run, in that order every time.
* **Callbacks and thenables, nothing else.** anod never returns a promise and never awaits. `c.suspend((resolve, reject) => ...)` wraps a callback API, and a result that comes at once settles in the same tick.

[docs/reference](docs/reference/README.md) solves fourteen async problems in anod, React with TanStack Query, Solid 2.0, React with Jotai and Svelte 5. Every version runs, and a harness checks that all five show the same thing. It also says where anod is behind: it has no loading or error boundaries, and two tasks shown together need an explicit join to come from the same moment, which Solid and Svelte give by default.

## Fast

In a benchmark shaped like a real list view (1,000 rows, each with its own signals, computes and DOM writes), anod takes 9–69% less time than [alien-signals](https://github.com/stackblitz/alien-signals) and 68–92% less than Solid 2.0's signals, and never allocates more than either.

| Scenario | alien-signals | Solid 2.0 | anod |
| :-- | --: | --: | --: |
| Mount and unmount 1,000 rows | 1.16 ms | 7.19 ms | 1.06 ms |
| Edit one row | 239 ns | 1,889 ns | 191 ns |
| Toggle one row | 23.2 µs | 61.9 µs | 7.2 µs |
| Change theme | 139 µs | 1.03 ms | 90.9 µs |

The full tables and the method are in [Benchmarks](docs/guide/benchmarks.md).

## Documentation

* **[Basics](docs/guide/basics.md)**: the context `c`, roots, signals, computes, effects and subscriptions, and when a write lands.
* **[Async](docs/guide/async.md)**: tasks and spawns, `c.suspend()` and its steps, `c.controller()`, `c.shield()`.
* **[Posts and guards](docs/guide/posts-and-guards.md)**: `c.channel()`, `c.post()` and `c.guard()`.
* **[Arrays](docs/guide/arrays.md)**: `anod/array`, which changes an array in a signal in place: `c.push()`, `c.splice()`, `c.put()` and the rest.
* **[Errors](docs/guide/errors.md)**: `Defect`, `c.recover()`, `c.finalize()`, `c.fatal()`.
* **[The reactive graph](docs/guide/graph.md)**: evaluation, `c.cleanup()`, `c.refresh()`, and the creation options.
* **[Bundling and limitations](docs/guide/notes.md)**.

## Status

anod is a release candidate, `1.0.0-rc.3`. A few names may still change before 1.0.

The test suite has about 1,900 tests. Its randomized tests check thousands of generated graphs and programs against a plain model of what each node should hold: the sync graph, writable computes, async settles, and posts against a fake server that answers in any order.

## Acknowledgements

I got the idea to build anod once I stumbled upon [S.js by Adam Haile](https://github.com/adamhaile/S). It has been around for a long time, and I think it has been heavily influential to the modern reactive signals space. For years I wanted to extend it, but it took almost 7 years until I finally took the time to fully implement my idea.

Then, I want to shout out to [ivi](https://github.com/localvoid/ivi), by Boris Kaul. The whole idea of the context in anod originates from ivi's elegant `component(c => {})` signature, that implements a two-phase state registration. Also, I think his library deserves more attention; it's an exceptionally well-built UI library.

## Contributing

Pull requests that are not preceded by a discussion will be closed. If you'd like to contribute a feature, bug fix, or improvement, please open a thread in the [Discussions](https://github.com/visj/anod/discussions) tab first. This ensures we align on the design before any implementation work begins.

Bug reports and questions are always welcome via [Issues](https://github.com/visj/anod/issues).

## License

MIT
