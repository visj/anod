import { c } from "anod";

/** A signal that aborts if the run is revoked: re-run or disposed before it settles. */
function cancel(c) {
	const ctrl = new AbortController();
	c.revoke(() => ctrl.abort());
	return ctrl.signal;
}

export function mount({ api, show }) {
	const token = c.signal("t1");

	const app = c.root((c) => {
		const data = c.task((c) => {
			const t = c.get(token);
			/**
			 * From here on, a change in flight doesn't cancel the run, but
			 * runs it again once it is done.
			 */
			c.shield();
			return api.data(t, cancel(c));
		});

		c.effect(data, (text) => show(text ?? "loading"));
	});

	return {
		setToken: (t) => c.set(token, t),
		unmount: () => c.dispose(app)
	};
}
