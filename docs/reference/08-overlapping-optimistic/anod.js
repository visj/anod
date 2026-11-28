import { root, channel, c } from "anod";

export function mount({ api, show }) {
	/** Seeded with the count the page was rendered with. */
	const likes = channel(0);

	const app = root((c) => {
		c.effect((c) => {
			const n = c.get(likes);
			show(c.loading(likes) ? `${n} (saving)` : String(n));
		});
	});

	/**
	 * A post: the new count is shown at once, on top of the channel's
	 * value. What api.like() returns is the server's count, written at
	 * this post's place, under the clicks made since. A post that fails
	 * takes back its own write and nothing else.
	 */
	const like = (c, count) => {
		c.set(likes, count);
		c.suspend(() => api.like(), (server) => {
			c.set(likes, server);
		});
	};

	return {
		like: () => c.post(likes, like, c.peek(likes) + 1),
		unmount: () => c.dispose(app)
	};
}
