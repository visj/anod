import { root, channel, c } from "anod";

export function mount({ api, show }) {
	/** Starts as the list the page was rendered with. */
	const todos = channel(["a"]);
	const app = root((c) => {
		c.effect(todos, (list) => show(list.join(", ")));
	});

	/**
	 * A refetch is a post that guesses nothing: the server's list is
	 * written at its own place, under the writes posted since, so the old
	 * snapshot never overwrites them.
	 */
	const refetch = (c) => {
		c.suspend(() => api.list(), (list) => {
			c.set(todos, list);
		});
	};

	/**
	 * A post: its write is shown at once, on top of the list. Its request
	 * is sent after the refetch's, and the server's list replaces the
	 * guess when the save answers.
	 */
	const add = (c, text) => {
		c.set(todos, (list) => [...list, text]);
		c.suspend(() => api.add(text), (list) => {
			c.set(todos, list);
		});
	};

	return {
		refetch: () => c.post(todos, refetch),
		add: (text) => c.post(todos, add, text),
		unmount: () => c.dispose(app)
	};
}
