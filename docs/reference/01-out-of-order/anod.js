import { c } from "anod";

/** A signal that aborts if the run is revoked: re-run or disposed before it settles. */
function cancel(c) {
	const ctrl = new AbortController();
	c.revoke(() => ctrl.abort());
	return ctrl.signal;
}

export function mount({ api, show }) {
	const query = c.signal("a");

	const app = c.root((c) => {
		/** A re-run aborts the previous request and drops its response. */
		const results = c.task(query, (q, c) => api.search(q, cancel(c)));

		c.effect((c) => {
			if (c.loading(results)) {
				show("searching");
			} else {
				const { q, items } = c.get(results);
				show(`${items.length} results for ${q}`);
			}
		});
	});

	return {
		type: (q) => c.set(query, q),
		unmount: () => c.dispose(app)
	};
}
