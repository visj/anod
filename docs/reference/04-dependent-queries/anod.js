import { c, root, signal } from "anod";

export function mount({ api, show }) {
	const userId = signal(1);

	const app = root((c) => {
		const user = c.task(userId, (id, c) => api.user(id, c.controller().signal));

		/** Bound to a task, it waits for the user: no enabled flag, and no undefined to handle. */
		const projects = c.task(user, ({ team }, c) => api.projects(team, c.controller().signal));

		c.effect((c) => {
			if (c.loading([user, projects])) {
				show("loading");
			} else {
				show(`${c.get(user).name}: ${c.get(projects).join(", ")}`);
			}
		});
	});

	return {
		selectUser: (id) => c.set(userId, id),
		unmount: () => c.dispose(app)
	};
}
