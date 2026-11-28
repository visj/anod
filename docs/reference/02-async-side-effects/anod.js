import { c, root, signal } from "anod";

export function mount({ api }) {
	const selected = signal(1);

	const app = root((c) => {
		/**
		 * A spawn is an async effect. When selected changes, the run in
		 * flight is aborted, and the step after the c.suspend() it is
		 * waiting on never runs, whichever step that is.
		 */
		c.spawn(selected, (id, c) => {
			c.suspend(api.load(id, c.controller().signal), (bytes) => {
				c.suspend(api.decode(bytes), (image) => {
					api.draw(image);
				});
			});
		});
	});

	return {
		select: (id) => c.set(selected, id),
		unmount: () => c.dispose(app)
	};
}
