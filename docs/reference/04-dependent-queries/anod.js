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

		/** Bound to a task, it waits for the user: no enabled flag, and no undefined to handle. */
		const projects = c.task(user, ({ team }, c) => api.projects(team, cancel(c)));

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
