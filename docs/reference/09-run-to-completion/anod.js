import { c } from "anod";

export function mount({ api }) {
	const items = c.signal(["a", "b"]);
	/** The saves: posts to a channel take turns, and run to completion. */
	const saving = c.channel(null);

	function saveList(c, list) {
		const save = (i) => {
			if (i < list.length) {
				c.suspend(() => api.save(list[i]), () => save(i + 1));
			} else {
				api.done();
			}
		};
		/**
		 * Its turn comes once the save before it has finished: a list
		 * that is no longer the latest is skipped.
		 */
		c.suspend((resolve) => resolve(), () => {
			if (list === c.peek(items)) {
				save(0);
			}
		});
	}

	const app = c.root((c) => {
		c.effect(items, (list, c) => c.post(saving, saveList, list));
	});

	return {
		setItems: (list) => c.set(items, list),
		unmount() {
			/** Nothing disposes a post: the saves go on. */
			c.dispose(app);
			/** Once every save has landed. */
			c.spawn((c) => {
				c.suspend(saving, () => {
					api.shutdown();
					c.dispose();
				});
			});
		}
	};
}
