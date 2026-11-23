import { describe, test, expect, describeSrc } from "#test-runner";
import { signal, root, c } from "#anod";

/**
 * Decided 2026-11-24: an array await with tasks and promises keeps the
 * promises in one Promise.all. A promise is not a dep: the first failure
 * of either kind fails the await. A task's failure rules out the tasks
 * after it (it holds its failure until it re-runs); a promise rejection
 * rules out none, so a change of any task re-runs the node.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** How many senders a node is linked to. */
function depCount(node) {
	return (node._dep1 !== null ? 1 : 0) + (node._deps !== null ? node._deps.length / 2 : 0);
}

describe("an array await of tasks, promises and plain values", () => {
	test("each value lands in its own slot", async () => {
		const a = signal(1);
		const b = signal(2);
		const p1 = deferred();
		const p2 = deferred();
		let got = null;
		root((r) => {
			const t1 = r.task(async (c) => c.val(a) * 10);
			const t2 = r.task(async (c) => c.val(b) * 10);
			r.spawn(async (c) => {
				got = await c.suspend([t1, p1.promise, "x", t2, p2.promise]);
			});
		});
		await settle();
		expect(got).toBe(null);
		p2.resolve("p2");
		p1.resolve("p1");
		await settle();
		expect(got).toEqual([10, "p1", "x", 20, "p2"]);
	});

	test("the callback form gets the same snapshot", async () => {
		const a = signal(1);
		let got = null;
		root((r) => {
			const t = r.task(async (c) => c.val(a) + 1);
			r.spawn((c) => {
				c.suspend([Promise.resolve("p"), t, 3], (v) => {
					got = v;
				});
			});
		});
		await settle();
		expect(got).toEqual(["p", 2, 3]);
	});

	test("a promise rejection fails the await at once, while a task still loads", async () => {
		const gate = deferred();
		const p = deferred();
		let err = null;
		root((r) => {
			const slow = r.task(async (c) => c.suspend(gate.promise));
			r.spawn(async (c) => {
				try {
					await c.suspend([slow, p.promise]);
				} catch (e) {
					err = e;
				}
			});
		});
		await settle();
		p.reject("bad");
		await settle();
		expect(err && err.error).toBe("bad");
		gate.resolve(1);
		await settle();
	});

	test("after a promise rejection, a change of any task re-runs the node", async () => {
		const a = signal(1);
		const b = signal(1);
		let runs = 0;
		root((r) => {
			const t1 = r.task(async (c) => c.val(a));
			const t2 = r.task(async (c) => c.val(b));
			r.spawn(async (c) => {
				runs++;
				const p = runs === 1 ? Promise.reject("bad") : Promise.resolve(0);
				try {
					await c.suspend([t1, p, t2]);
				} catch (e) { }
			});
		});
		await settle();
		expect(runs).toBe(1);
		c.set(b, 2);
		await settle();
		expect(runs).toBe(2);
	});

	test("a task's failure rules out the tasks after it, and drops a later rejection", async () => {
		const a = signal(1);
		const late = signal(1);
		const p = deferred();
		let runs = 0;
		let err = null;
		let node = null;
		root((r) => {
			const bad = r.task(async (c) => {
				c.val(a);
				throw new Error("task");
			});
			const after = r.task(async (c) => c.val(late));
			node = r.spawn(async (c) => {
				runs++;
				try {
					await c.suspend([bad, p.promise, after]);
				} catch (e) {
					err = e;
				}
			});
		});
		await settle();
		expect(err.error.message).toBe("task");
		p.reject("ignored");
		await settle();
		expect(err.error.message).toBe("task");
		c.set(late, 2);
		await settle();
		expect(runs).toBe(1);
		c.set(a, 2);
		await settle();
		expect(runs).toBe(2);
	});

	test("a re-run during the wait drops the old await's promises", async () => {
		const s = signal(0);
		const first = deferred();
		const seen = [];
		root((r) => {
			const t = r.task(async (c) => c.val(s));
			r.spawn(async (c) => {
				const v = c.val(s);
				const p = v === 0 ? first.promise : Promise.resolve("second");
				const got = await c.suspend([t, p]);
				seen.push(got[1]);
			});
		});
		await settle();
		c.set(s, 1);
		await settle();
		first.resolve("first");
		await settle();
		expect(seen).toEqual(["second"]);
	});
});

describeSrc("an array await's promises link nothing", () => {
	test("a resolved await is linked to its tasks only", async () => {
		const a = signal(1);
		let node = null;
		root((r) => {
			const t = r.task(async (c) => c.val(a));
			node = r.spawn(async (c) => {
				await c.suspend([t, Promise.resolve(1), 2]);
			});
		});
		await settle();
		expect(depCount(node)).toBe(1);
	});
});
