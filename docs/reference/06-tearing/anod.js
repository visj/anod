import { c } from "anod";

/** A signal that aborts if the run is revoked: re-run or disposed before it settles. */
function cancel(c) {
	const ctrl = new AbortController();
	c.revoke(() => ctrl.abort());
	return ctrl.signal;
}

export function mount({ api, show }) {
	const userId = c.signal(1);

	const app = c.root((c) => {
		const user = c.task(userId, (id, c) => api.user(id, cancel(c)));
		const posts = c.task(userId, (id, c) => api.posts(id, cancel(c)));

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
