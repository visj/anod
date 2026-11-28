import { c, root, signal } from "anod";

export function mount({ api, show }) {
	const userId = signal(1);

	const app = root((c) => {
		const user = c.task(userId, (id, c) => api.user(id, c.controller().signal));
		const posts = c.task(userId, (id, c) => api.posts(id, c.controller().signal));

		/**
		 * Waits for both, so it only ever holds a pair from the same
		 * user. While the next pair loads, it keeps the last one.
		 */
		const page = c.task((c) => {
			c.suspend([user, posts], ([name, list]) => `${name} | ${list.join(", ")}`);
		});

		c.effect(page, (text) => show(text ?? "loading"));
	});

	return {
		selectUser: (id) => c.set(userId, id),
		unmount: () => c.dispose(app)
	};
}
