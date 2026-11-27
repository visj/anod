import { root, c } from "anod";

export function mount({ api, show }) {
	let todos, post;
	const app = root((c) => {
		/**
		 * The list starts as the one the page was rendered with: the first
		 * run gives it back, and every later run is a refetch.
		 */
		let rendered = false;
		todos = c.task((c, list) => {
			if (!rendered) {
				rendered = true;
				return list;
			}
			return c.suspend(api.list(c.controller().signal));
		}, ["a"]);
		c.effect(todos, (list) => show(list.join(", ")));
		post = (fn, arg) => c.post(fn, arg);
	});

	/**
	 * A post: its write is shown at once, on top of the list. It drops
	 * the load in flight, whose old snapshot is never shown, and the
	 * server's list replaces the guess when the save answers.
	 */
	const add = (c, text) => {
		c.set(todos, (list) => [...list, text]);
		c.suspend(() => api.add(text).then((list) => {
			c.set(todos, list);
		}));
	};

	return {
		refetch: () => c.refresh(todos),
		add: (text) => post(add, text),
		unmount: () => c.dispose(app)
	};
}
