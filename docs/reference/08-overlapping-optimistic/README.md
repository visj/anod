# 08. Overlapping optimistic mutations

A like button shows +1 at once and saves in the background. With one click at a time, a failed save rolls back to the value before the click. With two quick clicks, that value was itself an unconfirmed guess, and rolling back to it leaves the counter wrong. This is the hard case of optimistic UI.

**Scenario.** The server count starts at 0.

- **Round 1:** two quick clicks. The first save succeeds (server: 1), the second fails.
- **Round 2:** two quick clicks, and both fail.

**Expected:** `0`, `1 (saving)`, `2 (saving)`, `1`, `2 (saving)`, `3 (saving)`, `1`. Each round ends on what the server holds, and `(saving)` shows while any save is in flight.

## anod

```js
const likes = c.channel(0);

const like = (c, count) => {
	c.set(likes, count);
	c.suspend(() => api.like(), (server) => {
		c.set(likes, server);
	});
};

like: () => c.post(likes, like, c.peek(likes) + 1),
```

The count is a channel, and each click is a post to it. What a post writes to its channel is shown at once, on top of the channel's value, and is kept when the post settles or dropped if it fails. The server's count is written at its own post's place, under the clicks made since, so an answer never overwrites a newer click. The posts to a channel send one at a time, in order. `(saving)` is `c.loading(likes)`. A failed post leaves its error on the channel, for `c.error(likes)`, until the next write, while `c.get(likes)` shows the value with the failed write taken back.

- **Round 1:** the first like returns 1 while the second waits, so the channel's value is 1 under the second click's 2. The second fails, its write is dropped, and the count is 1.
- **Round 2:** both fail. Each takes back its own write, and the count is 1, not the first click's guess.

There is no rollback code and no extra request.

- **Values and updaters:** the clicks write the count they expect, so a failed click's number stays hidden under the next click's until that one settles too. Written as an updater, `(n) => n + 1`, each failure would take its own +1 back at once: `3 (saving)`, `2 (saving)`, `1`.
- **The caveat:** the count is only as good as what a save returns. Here `api.like()` returns the count. A post that writes no answer keeps its guess, which is right for one writer but not when other users change the count too. For those, a post that only fetches the count, `c.suspend(() => api.count(), (n) => c.set(likes, n))`, gets the real value in its turn.

## React + TanStack Query

```jsx
const like = useMutation({
	mutationKey: likeKey,
	mutationFn: () => api.like(),
	onMutate: async () => {
		await queryClient.cancelQueries({ queryKey: countKey });
		queryClient.setQueryData(countKey, (n) => n + 1);
	},
	onSettled: () => {
		if (queryClient.isMutating({ mutationKey: likeKey }) === 1) {
			return queryClient.invalidateQueries({ queryKey: countKey });
		}
	}
});
```

This is [TkDodo's concurrent optimistic updates](https://tkdodo.eu/blog/concurrent-optimistic-updates-in-react-query) pattern: no snapshot rollback, and only the last mutation to settle refetches. Returning the invalidation promise keeps the state "saving" until the server's count has arrived.

- **Naive:** the official guide's snapshot-and-rollback recipe rolls back to the stale guess and shows `1 (saving)`, `2 (saving)` out of order.
- **Naive:** TkDodo's pattern without returning the promise flickers to `3` before `1`.

## Solid 2.0

```js
const server = createMemo((prev) => (prev === void 0 ? 0 : api.count()));
const [likes, setLikes] = createOptimistic(() => server());
const like = action(function* () {
	setLikes((n) => n + 1);
	try {
		yield api.like();
	} catch {}
	refresh(server);
});
```

**Best in class.** Optimistic writes are layers over the server value. Overlapping actions merge into one transition, and every layer is dropped when it ends. There is no rollback code at all, and round 2 ends on 1 by construction. The `catch` is only there because a throwing action rejects its promise.

## Jotai: workaround

Write atoms plus a sequence number, so that only the latest write sets the count, to a `confirmed` value recorded by every save that succeeds. A `saving` counter atom drives `(saving)`.

## Svelte 5: workaround

A `saving` counter and a `confirmed` value in `$state`. When the last save settles, the count goes back to `confirmed`.

- **Naive:** Svelte's docs show the pattern `likes += 1; try … catch { likes -= 1 }`. It ends on the right value, but shows an extra `2 (saving)`.

## Verdict

**anod and Solid:** a failed write reverts by itself, with no code.

- **anod** keeps each post's writes apart from the task's value, and drops the ones of a post that fails. It needs no extra request.
- **Solid** layers the optimistic writes over the server value, and drops them when the actions end; it refetches the server value with `refresh`.
- **TanStack Query's** official recipe is wrong under overlap. The correct one is a non-obvious pattern from a blog post.
- **Jotai and Svelte** need hand-written bookkeeping.

| | Rollback code | Naive recipe correct |
|---|---|---|
| anod | none | yes |
| React + TanStack Query | invalidate when last | no (official recipe is wrong) |
| Solid 2.0 | none | yes |
| Jotai | sequence number + confirmed | no |
| Svelte 5 | counter + confirmed | no |
