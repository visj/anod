import { c, root, signal } from "anod";

export function mount({ api, show }) {
	const price = signal(10);
	const quantity = signal(1);
	let total;

	const app = root((c) => {
		total = c.compute((c) => c.get(price) * c.get(quantity));
		c.effect(total, (t) => show(`total ${t}`));
	});

	return {
		setQuantity(n) {
			c.set(quantity, n);
			/** The graph is up to date when set() returns. */
			api.track(c.peek(total));
		},
		unmount: () => c.dispose(app)
	};
}
