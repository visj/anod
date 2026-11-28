import { c, root, signal } from "anod";

export function mount({ api }) {
	const items = signal(["a", "b"]);

	const app = root((c) => {
		/** Runs once the tree below has been torn down. */
		c.cleanup(() => api.shutdown());

		c.spawn(items, (list, c) => {
			/**
			 * Changes wait for this run to end, then run it once with the
			 * latest list. Disposal waits too.
			 */
			c.shield(true);
			const save = (i) => {
				if (i < list.length) {
					c.suspend(api.save(list[i]), () => save(i + 1));
				} else {
					api.done();
				}
			};
			save(0);
		});
	});

	return {
		setItems: (list) => c.set(items, list),
		unmount: () => c.dispose(app)
	};
}
