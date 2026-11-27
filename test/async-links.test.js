import { describeSrc, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/**
 * The links and waiter entries async nodes leave behind: reads across
 * awaits keep one link per sender, and a waiter that re-runs, settles
 * or is disposed leaves the task's waiter list.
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

/** How many times `receiver` sits in `sender`'s subscriber list. */
function subCount(sender, receiver) {
	let n = sender._sub1 === receiver ? 1 : 0;
	if (sender._subs !== null) {
		for (let i = 0; i < sender._subs.length; i += 2) {
			if (sender._subs[i] === receiver) {
				n++;
			}
		}
	}
	return n;
}

/** How many waiter entries a node holds. */
function waiterCount(node) {
	return node._chan === null || node._chan._waiters === null ? 0 : node._chan._waiters.length / 2;
}

describeSrc("reads across awaits keep one link", () => {
	test("a spawn reading a signal before and after its await keeps one link to it across runs", async () => {
		const x = signal(0);
		const sp = c.spawn(async (c) => {
			c.get(x);
			await c.suspend(tick());
			c.get(x);
		});
		for (let i = 1; i <= 5; i++) {
			await settle();
			c.set(x, i);
		}
		await settle();
		expect(depCount(sp)).toBe(1);
		expect(subCount(x, sp)).toBe(1);
	});

	test("a spawn re-run after its continuation read, before its run settled, does not pile up links", async () => {
		const x = signal(0);
		let sp;
		const r = root((r) => {
			sp = r.spawn(async (c) => {
				const v = c.get(x);
				await c.suspend(Promise.resolve(v));
				c.get(x);
			});
		});
		/** Each write lands after the continuation's read, before the
		 *  run's promise settles, which would drop the duplicates. */
		for (let i = 1; i <= 50; i++) {
			c.set(x, i);
			await Promise.resolve();
			await Promise.resolve();
		}
		/** At most the duplicate of the run in flight. */
		expect(subCount(x, sp)).toBeLessThanOrEqual(2);
		await settle();
		expect(depCount(sp)).toBe(1);
		expect(subCount(x, sp)).toBe(1);
		c.dispose(r);
	});

	test("a sync spawn reading a signal in its fn and in its step callback keeps one link to it", () => {
		const x = signal(0);
		const t = c.task(() => 1);
		const sp = c.spawn((c) => {
			c.get(x);
			c.suspend(t, () => {
				c.get(x);
			});
		});
		for (let i = 1; i <= 5; i++) {
			c.set(x, i);
		}
		expect(subCount(x, sp)).toBe(1);
		expect(depCount(sp)).toBe(2);
	});

	test("a spawn waiting on a task through many reloads keeps one link each way and no waiter, whatever the form", async () => {
		const forms = [
			async (c, t) => {
				await c.suspend(t);
			},
			async (c, t) => {
				if (c.loading(t)) {
					await c.suspend(t);
				}
				await c.suspend(t);
			},
			(c, t) => {
				c.suspend(t, () => {});
			}
		];
		for (const form of forms) {
			const id = signal(0);
			let t, s;
			const r = root((r) => {
				t = r.task(id, async (i, c) => await c.suspend(Promise.resolve(i)));
				s = r.spawn((c) => form(c, t));
			});
			for (let i = 1; i <= 20; i++) {
				await settle();
				c.set(id, i);
			}
			await settle();
			expect(depCount(s)).toBe(1);
			expect(subCount(t, s)).toBe(1);
			expect(waiterCount(t)).toBe(0);
			c.dispose(r);
		}
	});

	test("a callback suspend on a promise links nothing: a spawn stepping through 100 promises keeps only what it read", async () => {
		const s = signal(0);
		let node = null;
		let task = null;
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
				steps(c, c.get(s), 100);
			});
			task = r.task((c) => c.suspend(Promise.resolve(c.get(s)), (v) => c.suspend(Promise.resolve(v * 10), (w) => w + 1)));
		});
		await settle(400);
		expect(done).toBe(true);
		expect(depCount(node)).toBe(1);
		expect(c.peek(task)).toBe(1);
		expect(depCount(task)).toBe(1);
	});

	test("a spawn looping array awaits of promises keeps no deps and no responder slots", async () => {
		let node = null;
		let rounds = 0;
		root((r) => {
			node = r.spawn(async (cx) => {
				for (let i = 0; i < 200; i++) {
					await cx.suspend([Promise.resolve(i), Promise.resolve(i + 1), Promise.resolve(i + 2)]);
					rounds++;
				}
			});
		});
		await settle(2000);
		expect(rounds).toBe(200);
		expect(node._deps === null || node._deps.length === 0).toBe(true);
		expect(node._chan === null || node._chan._responds === null || node._chan._responds.length === 0).toBe(true);
	});
});

describeSrc("waiter entries", () => {
	test("a waiter re-running while the task loads leaves one entry per form", () => {
		const s = signal(0);
		const t = c.task((c) => c.suspend(new Promise(() => {})), 0);
		c.spawn((c) => {
			c.get(s);
			c.suspend(t, () => {});
		});
		c.spawn(async (c) => {
			c.get(s);
			await c.suspend([t, 1]);
		});
		c.spawn(async (c) => {
			c.get(s);
			await c.suspend(t);
		});
		for (let i = 1; i < 50; i++) {
			c.set(s, i);
		}
		expect(waiterCount(t)).toBe(3);
	});

	test("a task re-run on every keystroke while a spawn waits leaves one entry, then none once it settles", async () => {
		const q = signal("");
		const ds = [];
		let t;
		const r = root((r) => {
			t = r.task(q, async (v, c) => {
				const d = deferred();
				ds.push(d);
				return await c.suspend(d.promise);
			});
			r.spawn(async (c) => {
				await c.suspend(t);
			});
		});
		for (const ch of ["a", "ab", "abc", "abcd"]) {
			c.set(q, ch);
		}
		expect(waiterCount(t)).toBe(1);
		ds[ds.length - 1].resolve("done");
		await settle();
		expect(waiterCount(t)).toBe(0);
		expect(t.is(Status.Loading)).toBe(false);
		c.dispose(r);
	});

	test("a spawn re-run while its array await is blocked leaves no entry on the members", () => {
		const s = signal(0);
		const a = c.task((c) => c.suspend(new Promise(() => {})));
		const b = c.task((c) => c.suspend(new Promise(() => {})));
		c.spawn(async (c) => {
			if (c.get(s) === 0) {
				await c.suspend([a, b]);
			}
		});
		c.set(s, 1);
		expect(waiterCount(a)).toBe(0);
		expect(waiterCount(b)).toBe(0);
	});

	test("disposing the waiters empties the task's waiter list, a forced shielded one included", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise), 0);
		const r1 = root((r) => {
			r.spawn(async (c) => {
				await c.suspend(t);
			});
			r.spawn((c) => {
				c.suspend(t, () => {});
			});
			r.spawn(async (c) => {
				await c.suspend([t, t]);
			});
		});
		const log = [];
		const r2 = root((r) => {
			r.spawn(async (c) => {
				c.shield(true);
				log.push(await c.suspend(t));
			});
		});
		c.dispose(r1);
		c.dispose(r2, true);
		expect(waiterCount(t)).toBe(0);
		expect(t.is(Status.Loading)).toBe(true);
		d.resolve(1);
		await settle();
		expect(log).toEqual([]);
	});

	test("a disposed spawn that awaited a task in another root leaves no link or entry on it", async () => {
		let t;
		const d = deferred();
		const holder = root((r) => {
			t = r.task(async (c) => await c.suspend(d.promise));
		});
		let s;
		const r = root((r) => {
			s = r.spawn(async (c) => {
				await c.suspend(t);
				await c.suspend(new Promise(() => {}));
			});
		});
		d.resolve(1);
		await settle();
		expect(subCount(t, s)).toBe(1);
		c.dispose(r);
		expect(subCount(t, s)).toBe(0);
		expect(waiterCount(t)).toBe(0);
		c.dispose(holder);
	});
});
