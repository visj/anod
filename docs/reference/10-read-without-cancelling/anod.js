import { c, root, signal } from "anod";

export function mount({ api, show }) {
	const token = signal("t1");

	const app = root((c) => {
		const data = c.task(async (c) => {
			const t = c.get(token);
			/**
			 * From here on, a change in flight doesn't cancel the run, but
			 * runs it again once it is done.
			 */
			c.shield();
			return await c.suspend(api.data(t, c.controller().signal));
		});

		c.effect(data, (text) => show(text ?? "loading"));
	});

	return {
		setToken: (t) => c.set(token, t),
		unmount: () => c.dispose(app)
	};
}
