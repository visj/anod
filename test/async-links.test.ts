import { describeSrc, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import type { Spawn, SpawnContext, Task } from "#anod";
import type { ReceiverFields, SenderFields } from "#anod-internal";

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
	let resolve!: (value?: any) => void, reject!: (error?: any) => void;
	const promise = new Promise<any>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** How many senders a node is linked to. */
function depCount(node: ReceiverFields) {
	return (node._dep1 !== null ? 1 : 0) + (node._deps !== null ? node._deps.length / 2 : 0);
}

/** How many times `receiver` sits in `sender`'s subscriber list. */
function subCount(sender: SenderFields, receiver: ReceiverFields) {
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
function waiterCount(node: any) {
	return node._fib === null ? 0 : (node._fib._wait1 !== null ? 1 : 0) + (node._fib._waiters === null ? 0 : node._fib._waiters.length);
}

describeSrc("reads across steps keep one link", () => {
	test("a spawn reading a signal in its fn and in its step keeps one link to it across runs", async () => {
		const x = c.signal(0);
		const sp = c.spawn((c) => {
			c.get(x);
			c.suspend(tick(), () => {
				c.get(x);
			});
		});
		for (let i = 1; i <= 5; i++) {
			await settle();
			c.set(x, i);
		}
		await settle();
		expect(depCount(sp)).toBe(1);
		expect(subCount(x, sp)).toBe(1);
	});

	test("a spawn re-run after its step read does not pile up links", async () => {
		const x = c.signal(0);
		let sp!: Spawn;
		const r = c.root((r) => {
			sp = r.spawn((c) => {
				const v = c.get(x);
				c.suspend(Promise.resolve(v), () => {
					c.get(x);
				});
			});
		});
		/** Each write lands after the step's read. */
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
		const x = c.signal(0);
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
		const forms: ((c: SpawnContext, t: Task<number>) => void)[] = [
			(c, t) => c.suspend(t, (v) => v),
			(c, t) => {
				const second = () => {
					c.suspend(t, () => {});
				};
				if (c.loading(t)) {
					c.suspend(t, second);
				} else {
					second();
				}
			},
			(c, t) => {
				c.suspend(t, () => {});
			}
		];
		for (const form of forms) {
			const id = c.signal(0);
			let t!: Task<number>, s!: Spawn;
			const r = c.root((r) => {
				t = r.task(id, (i, c) => c.suspend(Promise.resolve(i), (v) => v));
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
		const s = c.signal(0);
		let node!: Spawn;
		let task!: Task<number>;
		let done = false;
		function steps(c: any, v: any, n: any) {
			if (n === 0) {
				done = true;
				return;
			}
			c.suspend(Promise.resolve(v + 1), (w: any) => steps(c, w, n - 1));
		}
		c.root((r) => {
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

	test("a spawn stepping through array suspends of promises keeps no deps and no responder slots", async () => {
		let node!: Spawn;
		let rounds = 0;
		c.root((r) => {
			node = r.spawn((cx) => {
				function loop(i: any) {
					if (i === 200) {
						return;
					}
					cx.suspend([Promise.resolve(i), Promise.resolve(i + 1), Promise.resolve(i + 2)], () => {
						rounds++;
						loop(i + 1);
					});
				}
				loop(0);
			});
		});
		await settle(2000);
		expect(rounds).toBe(200);
		expect(node!._deps === null || node!._deps.length === 0).toBe(true);
		expect(node!._fib === null || node!._fib._responds === null || node!._fib._responds.length === 0).toBe(true);
	});
});

describeSrc("waiter entries", () => {
	test("a waiter re-running while the task loads leaves one entry per form", () => {
		const s = c.signal(0);
		const t = c.task((c) => c.suspend(new Promise(() => {})), 0);
		c.spawn((c) => {
			c.get(s);
			c.suspend(t, () => {});
		});
		c.spawn((c) => {
			c.get(s);
			c.suspend([t, 1], () => {});
		});
		c.spawn((c) => {
			c.get(s);
			c.suspend(t, () => {}, () => {});
		});
		for (let i = 1; i < 50; i++) {
			c.set(s, i);
		}
		expect(waiterCount(t)).toBe(3);
	});

	test("a task re-run on every keystroke while a spawn waits leaves one entry, then none once it settles", async () => {
		const q = c.signal("");
		const ds: any[] = [];
		let t: any;
		const r = c.root((r) => {
			t = r.task(q, (v, c) => {
				const d = deferred();
				ds.push(d);
				return c.suspend(d.promise, (v) => v);
			});
			r.spawn((c) => {
				c.suspend(t, () => {});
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

	test("a spawn re-run while its array suspend is blocked leaves no entry on the members", () => {
		const s = c.signal(0);
		const a = c.task((c) => c.suspend(new Promise(() => {})));
		const b = c.task((c) => c.suspend(new Promise(() => {})));
		c.spawn((c) => {
			if (c.get(s) === 0) {
				c.suspend([a, b], () => {});
			}
		});
		c.set(s, 1);
		expect(waiterCount(a)).toBe(0);
		expect(waiterCount(b)).toBe(0);
	});

	test("disposing the waiters empties the task's waiter list, a forced shielded one included", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise), 0);
		const r1 = c.root((r) => {
			r.spawn((c) => {
				c.suspend(t, () => {}, () => {});
			});
			r.spawn((c) => {
				c.suspend(t, () => {});
			});
			r.spawn((c) => {
				c.suspend([t, t], () => {});
			});
		});
		const log: any[] = [];
		const r2 = c.root((r) => {
			r.spawn((c) => {
				c.shield(true);
				c.suspend(t, (v) => {
					log.push(v);
				});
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

	test("a disposed spawn that waited on a task in another root leaves no link or entry on it", async () => {
		let t: any;
		const d = deferred();
		const holder = c.root((r) => {
			t = r.task((c) => c.suspend(d.promise, (v) => v));
		});
		let s!: Spawn;
		const r = c.root((r) => {
			s = r.spawn((c) => {
				c.suspend(t, () => {
					c.suspend(new Promise(() => {}), () => {});
				});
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

describeSrc("steps that read the same signals", () => {
	test("link each signal once, however many steps read it", async () => {
		const a = c.signal(1);
		const b = c.signal(2);
		const d = c.signal(3);
		const gate = deferred();
		let node!: Spawn;
		c.root((r) => {
			node = r.spawn((c) => {
				const step = (i: any) => {
					c.get(a);
					c.get(b);
					c.get(d);
					if (i === 20) {
						c.suspend(gate.promise, () => {});
					} else {
						c.suspend(Promise.resolve(i + 1), step);
					}
				};
				c.suspend(Promise.resolve(0), step);
			});
		});
		await settle(60);
		expect(depCount(node)).toBe(3);
		gate.resolve();
		await settle();
	});
});

describeSrc("a step that reads a dep far back in _deps", () => {
	test("its copy is dropped when the run settles", async () => {
		const sigs: any[] = [];
		for (let i = 0; i < 12; i++) {
			sigs.push(c.signal(i));
		}
		let node!: Task<number>;
		c.root((r) => {
			node = r.task<number>((c) => {
				for (const s of sigs) {
					c.get(s);
				}
				c.suspend(Promise.resolve(1), (v) => {
					c.get(sigs[1]);
					return v;
				});
			});
		});
		await settle();
		expect(depCount(node)).toBe(12);
	});
});

describeSrc("a task re-run while a step that linked far back still loads", () => {
	test("drops the copy before the re-run, which ends at once", async () => {
		const sigs: any[] = [];
		for (let i = 0; i < 12; i++) {
			sigs.push(c.signal(i));
		}
		const mode = c.signal(0);
		let node!: Task<5 | undefined>;
		c.root((r) => {
			node = r.task((c) => {
				for (const s of sigs) {
					c.get(s);
				}
				if (c.get(mode) === 1) {
					return 5;
				}
				c.suspend(Promise.resolve(1), () => {
					c.get(sigs[1]);
					c.suspend(new Promise(() => {}), (v) => v);
				});
			});
		});
		await settle();
		c.set(mode, 1);
		expect(c.peek(node)).toBe(5);
		expect(depCount(node)).toBe(13);
		expect(node._flag & (1 << 7)).toBe(0);
	});

	test("a spawn too", async () => {
		const sigs: any[] = [];
		for (let i = 0; i < 12; i++) {
			sigs.push(c.signal(i));
		}
		const mode = c.signal(0);
		let node!: Spawn;
		c.root((r) => {
			node = r.spawn((c) => {
				for (const s of sigs) {
					c.get(s);
				}
				if (c.get(mode) === 1) {
					return;
				}
				c.suspend(Promise.resolve(1), () => {
					c.get(sigs[1]);
					c.suspend(new Promise(() => {}), () => {});
				});
			});
		});
		await settle();
		c.set(mode, 1);
		expect(depCount(node)).toBe(13);
	});
});
