import { describe, test, expect, describeSrc } from "#test-runner";
import { signal, root, ERROR, c } from "#anod";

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

/** Bug 43.7: c.suspend(promise, cb) waited on an unowned Resource per step, and subscribed to it. */
describeSrc("a callback suspend on a promise links nothing", () => {
	test("a spawn stepping through 100 promises keeps only the signal it read", async () => {
		const s = signal(0);
		let node = null;
		let done = false;
		function steps(c, v, n) {
			if (n === 0) {
				done = true;
				return;
			}
			c.suspend(Promise.resolve(v + 1), (w) => steps(c, w, n - 1));
		}
		root((r) => {
			node = r.spawn((c) => {
				steps(c, c.val(s), 100);
			});
		});
		await settle(400);
		expect(done).toBe(true);
		expect(depCount(node)).toBe(1);
	});

	test("a task stepping through promises keeps only the signal it read, and settles with the last step", async () => {
		const s = signal(1);
		let node = null;
		root((r) => {
			node = r.task((c) => c.suspend(Promise.resolve(c.val(s)), (v) => c.suspend(Promise.resolve(v * 10), (w) => w + 1)));
		});
		await settle(20);
		expect(node.get()).toBe(11);
		expect(depCount(node)).toBe(1);
	});
});

/** Bug 43.7: a promise's wait is dropped with the node's other waits. */
describe("a callback suspend on a promise is dropped with the run", () => {
	test("a fn that throws after it: the callback never runs", async () => {
		const p = deferred();
		let ran = false;
		let task = null;
		root((r) => {
			task = r.task((c) => {
				c.suspend(p.promise, () => {
					ran = true;
				});
				throw new Error("after");
			});
		});
		p.resolve(1);
		await settle();
		expect(ran).toBe(false);
		expect(task.is(ERROR)).toBe(true);
	});

	test("a step's callback that throws after its own suspend: the next callback never runs", async () => {
		const p = deferred();
		let ran = false;
		root((r) => {
			r.recover(() => {});
			r.spawn((c) => {
				c.suspend(Promise.resolve(1), () => {
					c.suspend(p.promise, () => {
						ran = true;
					});
					throw new Error("in step");
				});
			});
		});
		await settle();
		p.resolve(2);
		await settle();
		expect(ran).toBe(false);
	});

	test("a re-run before the promise settles: only the new run's callback runs", async () => {
		const s = signal(0);
		const first = deferred();
		const seen = [];
		root((r) => {
			r.spawn((c) => {
				const run = c.val(s);
				c.suspend(run === 0 ? first.promise : Promise.resolve("second"), (v) => {
					seen.push(run + ":" + v);
				});
			});
		});
		c.set(s, 1);
		first.resolve("first");
		await settle();
		expect(seen).toEqual(["1:second"]);
	});

	test("a re-run before an array's promise settles: only the new run's callback runs", async () => {
		const s = signal(0);
		const first = deferred();
		const seen = [];
		root((r) => {
			r.spawn((c) => {
				const run = c.val(s);
				c.suspend([run === 0 ? first.promise : Promise.resolve("second"), 5], (values) => {
					seen.push(run + ":" + values.join(","));
				});
			});
		});
		c.set(s, 1);
		first.resolve("first");
		await settle();
		expect(seen).toEqual(["1:second,5"]);
	});

	test("an array's rejected promise reaches onReject as a Defect", async () => {
		let got = null;
		root((r) => {
			r.spawn((c) => {
				c.suspend([Promise.resolve(1), Promise.reject("no")], () => {}, (err) => {
					got = err.error;
				});
			});
		});
		await settle();
		expect(got).toBe("no");
	});
});

/** Bug 43.8: two array awaits in flight shared FLAG_BLOCKED. A node
 *  waits on one thing at a time, so the second throws SUSPEND_TWICE. */
describe("two array awaits in flight", () => {
	test("the second throws SUSPEND_TWICE", async () => {
		let caught = null;
		root((r) => {
			const a = r.task(async (c) => await c.suspend(new Promise(() => {})));
			r.spawn(async (c) => {
				const p = c.suspend([a]);
				try {
					c.suspend([a]);
				} catch (err) {
					caught = err.message;
				}
				await p;
			});
		});
		await settle();
		expect(caught).toBe("Cannot call suspend() on a node that is already suspended");
	});

	test("a member reloading while the array waits on a slower one does not re-run the node", async () => {
		const sb = signal(1);
		const slow = deferred();
		let runs = 0;
		let got = null;
		root((r) => {
			const c2 = r.task(async (c) => await c.suspend(slow.promise));
			const b = r.task(async (c) => await c.suspend(Promise.resolve(c.val(sb))));
			r.spawn(async (c) => {
				runs++;
				got = await c.suspend([c2, b]);
			});
		});
		await settle(5);
		c.set(sb, 2);
		await settle(5);
		slow.resolve("c");
		await settle();
		expect({ runs, got }).toEqual({ runs: 1, got: ["c", 2] });
	});
});

/**
 * Bug 43.9: step 2's guard ran while step 1's hold was still up, so it
 * took no hold of its own, and step 1's release landed between step 2's
 * guard and its continuation. A write that arrived in that window was
 * replayed there: the spawn re-ran, and the old run's step 2 resumed
 * after the new run had started. A step the guard let through runs as
 * current, before the change that waited for it, or not at all.
 */
describe("a guarded await's continuation", () => {
	test("a write queued after step 2's guard, before step 1's release, waits for step 2", async () => {
		const s = signal(0);
		const log = [];
		root((r) => {
			r.spawn(async (c) => {
				const run = c.val(s);
				log.push(run + " start");
				await c.suspend(Promise.resolve(1));
				const p = c.suspend(Promise.resolve(2));
				if (run === 0) {
					Promise.resolve().then(() => {
						c.set(s, 1);
					});
				}
				await p;
				log.push(run + " step 2");
			});
		});
		await settle(20);
		expect(log).toEqual(["0 start", "0 step 2", "1 start", "1 step 2"]);
	});

	test("a spawn awaiting in a loop is held for each step, and a change waits for the step it arrives in", async () => {
		const s = signal(0);
		const log = [];
		root((r) => {
			r.spawn(async (c) => {
				const run = c.val(s);
				for (let k = 0; k < 4; k++) {
					const p = c.suspend(Promise.resolve(k));
					if (run === 0 && k === 2) {
						Promise.resolve().then(() => {
							c.set(s, 1);
						});
					}
					await p;
					log.push(run + ":" + k);
				}
			});
		});
		await settle(40);
		const restart = log.indexOf("1:0");
		expect(restart).toBeGreaterThan(-1);
		expect(log.slice(restart).every((e) => e.startsWith("1:"))).toBe(true);
		expect(log.slice(restart)).toEqual(["1:0", "1:1", "1:2", "1:3"]);
	});
});

/** An array without a node in it waits on Promise.all: nothing in it
 *  reloads, and there is nothing to subscribe to. */
describe("array awaits of promises and plain values", () => {
	test("an await gives the values in order, and a rejection as a Defect", async () => {
		const log = [];
		root((r) => {
			r.spawn(async (c) => {
				log.push(await c.suspend([Promise.resolve(1), 2, tick().then(() => 3)]));
				try {
					await c.suspend([Promise.resolve(1), Promise.reject("no")]);
				} catch (err) {
					log.push(err.error);
				}
			});
		});
		await settle();
		expect(log).toEqual([[1, 2, 3], "no"]);
	});

	test("with callbacks, plain values alone are settled already, and the callback runs in the same run", () => {
		const log = [];
		root((r) => {
			r.spawn((c) => {
				c.suspend([1, 2], (values) => {
					log.push(values);
				});
				log.push("after");
			});
		});
		expect(log).toEqual(["after", [1, 2]]);
	});

	test("with callbacks, a re-run before the promises settle drops the old run's callback", async () => {
		const s = signal(0);
		const first = deferred();
		const seen = [];
		root((r) => {
			r.spawn((c) => {
				const run = c.val(s);
				c.suspend([run === 0 ? first.promise : Promise.resolve("b")], ([v]) => {
					seen.push(run + ":" + v);
				});
			});
		});
		c.set(s, 1);
		first.resolve("a");
		await settle();
		expect(seen).toEqual(["1:b"]);
	});
});
