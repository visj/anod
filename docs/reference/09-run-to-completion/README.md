# 09. Async work that must run to completion

Most async work should be cancelled when its inputs change, but some must not be: saving a list of items one by one, a multi-step commit, a transaction. If the list changes mid-save, the save in progress has to finish, and then one more save runs with the latest list; the lists in between are skipped. In ember-concurrency's vocabulary this is a `keepLatest` task. Unmounting should wait for the save in progress too, then report that the shutdown is complete.

**Scenario.** The app saves `["a", "b"]`, one item per 20ms. The list changes to `["c"]` at 10ms and to `["d"]` at 15ms. The app unmounts at 50ms, while `"d"` is being saved.

- **Expected events:** `saved a`, `saved b`, `batch done`, `saved d`, `batch done`, `shutdown complete`.

## anod

```js
const saving = c.channel(null);

function saveList(c, list) {
	const save = (i) => {
		if (i < list.length) {
			c.suspend(() => api.save(list[i]), () => save(i + 1));
		} else {
			api.done();
		}
	};
	/** Its turn comes once the save before it has finished. */
	c.suspend((resolve) => resolve(), () => {
		if (list === c.peek(items)) {
			save(0);
		}
	});
}

const app = c.root((c) => {
	c.effect(items, (list, c) => c.post(saving, saveList, list));
});

function unmount() {
	c.dispose(app);
	c.spawn((c) => {
		c.suspend(saving, () => {
			api.shutdown();
			c.dispose();
		});
	});
}
```

Each save is a post to the `saving` channel:

- a post runs to completion: nothing re-runs or disposes it;
- the posts to a channel take turns, so a save starts once the one before it has finished, and the gate step skips a list that is no longer the latest;
- the channel is loading while any save is in flight, so `unmount` disposes the tree and waits on the channel before it reports the shutdown.

There is no queue: the channel is one.

## React + TanStack Query: workaround

```jsx
useEffect(() => {
	next.current = items;
	running.current ??= (async () => {
		while (next.current !== null && mounted.current) {
			const list = next.current;
			next.current = null;
			for (const item of list) await api.save(item);
			api.done();
		}
		running.current = null;
	})();
}, [items]);
```

React has no task model. A `useMutation` with a `scope` runs mutations one at a time, but it queues *every* list (it would save `"c"`) and can't make unmounting wait. So this is a hand-written keepLatest queue. The unmount cleanup can't block, so it chains `shutdown()` onto the save in progress.

- **Naive:** an async loop per change interleaves: `saved a`, `saved c`, `saved d`, `saved b`.

## Solid 2.0: workaround

The same hand-written queue. The effect hands each list to it, and `unmount` disposes, awaits the queue, then shuts down. Solid has no run-to-completion primitive, and disposal is synchronous.

## Jotai: workaround

The same hand-written queue, driven from a `useEffect`. React can't wait in a cleanup, so `unmount` awaits the save itself.

## Svelte 5: workaround

The same hand-written queue, in an `$effect`. Unmounting can't wait, so the shutdown is chained onto the save in progress.

## Verdict

**anod is the only one with the queue built in.**

- **anod:** a post runs to completion, the posts to a channel take turns, and the channel tells when they have all landed. Keep-latest is one check in the post's first step.
- **Everyone else:** about 15 lines of queue code, written outside the framework. The framework only serves as a trigger, and the unmount awaits the queue by hand.

Without the gate step, the posts are `enqueue`: every change is saved, in order. `c.shield()` on a spawn is `keepLatest` without the teardown: disposal ends the run. See [../README.md](../README.md#amendments).

| | keepLatest | Teardown waits |
|---|---|---|
| anod | posts to a channel | the unmount waits on the channel |
| React + TanStack Query | hand-written (`scope` queues every change) | no, chained by hand |
| Solid 2.0 | hand-written | no, awaited by hand |
| Jotai | hand-written | no, awaited by hand |
| Svelte 5 | hand-written | no, chained by hand |
