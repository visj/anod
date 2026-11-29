import { c } from "anod";

export function mount({ api, show }) {
	const page = c.signal(1);

	const app = c.root((c) => {
		/** A task keeps its value while it loads the next one. */
		const list = c.task(page, (n, c) => api.page(n, c.controller().signal));

		c.effect((c) => {
			const data = c.get(list);
			if (data === void 0) {
				show("loading");
			} else {
				const text = `page ${data.n}: ${data.items.join(", ")}`;
				show(c.loading(list) ? `${text} (updating)` : text);
			}
		});
	});

	return {
		setPage: (n) => c.set(page, n),
		unmount: () => c.dispose(app)
	};
}
