import { describe, test, expect, deferred } from "#test-runner";
import { c } from "#anod";

/**
 * A step and the run it continues: a shield holds no owner, so an owner
 * that moves before a task's step resumes disposes the task, and the
 * step never runs. A step's own writes land when it returns, and a
 * change that makes its node stale drops the next step.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};


describe("an owner that moves before a shielded step resumes", () => {

	/** A shield holds no owner: an owner that moves before the task's
	 *  step resumes disposes the task, and the step never runs. */
	test("a task's step whose owner moved before it resumed never runs, and its result never reaches a reader", async () => {
		const route = c.signal(0);
		const log: string[] = [];
		const load = deferred();
		c.root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				const t = cx.task((cx) => {
					if (v === 0) {
						cx.shield();
						return cx.suspend(load.promise, () => {
							log.push("return t" + v);
							return "t" + v;
						});
					}
					log.push("return t" + v);
					return "t" + v;
				});
				cx.effect((cx) => {
					const val = cx.get(t);
					if (val !== void 0) {
						log.push("read " + val);
					}
				});
			});
		});
		await settle();
		log.length = 0;
		c.set(route, 1);
		load.resolve();
		await settle();
		/** The readers belong to run 0, which the re-run replaces: the
		 *  old task's value would only reach them to be torn down. */
		expect(log).toEqual(["owner 1", "return t1", "read t1"]);
	});
});

describe("a step's own writes", () => {
	test("a change the step itself made stops the run at its next suspend", async () => {
		const show = c.signal(true);
		const log: string[] = [];
		const more = deferred();
		c.root((r) => {
			r.effect((cx) => {
				if (!cx.get(show)) {
					return;
				}
				cx.spawn((cx) => {
					cx.suspend(tick(), () => {
						cx.set(show, false);
						cx.suspend(more.promise, () => {
							log.push("resumed");
						});
					});
				});
			});
		});
		await settle();
		more.resolve();
		await settle();
		expect(log).toEqual([]);
	});

});

describe("tasks", () => {
	/** A task's c.shield() holds no owner: its owner does not wait, and
	 *  its re-run disposes the task, whose step never runs. */
	test("a task's owner does not wait for the task's step: the step is dropped", async () => {
		const route = c.signal(0);
		const s = c.signal(5);
		const log: string[] = [];
		const load = deferred();
		c.root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				const t = cx.task((cx) => {
					if (v === 0) {
						cx.shield();
						return cx.suspend(load.promise, () => {
							try {
								log.push("task read " + cx.get(s));
							} catch (e) {
								log.push("task ended");
							}
							return v;
						});
					}
					return v;
				});
				cx.effect((cx) => {
					cx.get(t);
				});
			});
		});
		c.set(route, 1);
		load.resolve();
		await settle();
		expect(log).toEqual(["owner 0", "owner 1"]);
	});
});
