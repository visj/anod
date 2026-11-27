import { root, c } from "anod";

export function mount({ api, show }) {
	let post;
	/** Seeded with the count the page was rendered with. */
	let likes;

	const app = root((c) => {
		likes = c.task(0);
		c.effect((c) => {
			const n = c.get(likes);
			show(c.loading(likes) ? `${n} (saving)` : String(n));
		});
		/** A failed like is dropped by anod: nothing to do here. */
		c.recover(() => {});
		post = (fn, arg) => c.post(fn, arg);
	});

	/**
	 * A post: the new count is shown at once, on top of the task's value.
	 * What api.like() returns is the server's count, written at this
	 * post's place, under the clicks made since. A post that fails takes
	 * back its own write and nothing else.
	 */
	const like = (c, count) => {
		c.set(likes, count);
		c.suspend(() => api.like().then((server) => {
			c.set(likes, server);
		}));
	};

	return {
		like: () => post(like, c.peek(likes) + 1),
		unmount: () => c.dispose(app)
	};
}
