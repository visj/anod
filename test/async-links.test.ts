import { describeSrc, test, expect, deferred } from "#test-runner";
import { c, Status, Defect } from "#anod";
import type { Compute, Root, Signal, Spawn, SpawnContext, SpawnReader, Step, Task } from "#anod";
import type { ReceiverFields, SenderFields } from "#anod-internal";
import type { Deferred } from "#test-runner";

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
/** Lets every microtask and one macrotask run. */
const idle = () => new Promise<void>((r) => setTimeout(r, 0));

/** How many senders a node is linked to. */
function depCount(node: ReceiverFields) {
	return (node._dep1 !== null ? 1 : 0) + (node._deps !== null ? node._deps.length / 2 : 0);
}

/** The senders a node is linked to, `_dep1` first. */
function depsOf(node: ReceiverFields) {
	const out: SenderFields[] = [];
	if (node._dep1 !== null) {
		out.push(node._dep1);
	}
	if (node._deps !== null) {
		for (let i = 0; i < node._deps.length; i += 2) {
			out.push(node._deps[i] as SenderFields);
		}
	}
	return out;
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
function waiterCount(node: Pick<SenderFields, "_fib">) {
	return node._fib === null ? 0 : (node._fib._wait1 !== null ? 1 : 0) + (node._fib._waiters === null ? 0 : node._fib._waiters.length);
}

/** How many responder entries a node holds. */
function responderCount(node: Pick<SenderFields, "_fib">) {
	return node._fib === null ? 0 : (node._fib._res1 !== null ? 1 : 0) + (node._fib._responds === null ? 0 : node._fib._responds.length);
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
		/** c.loading(t) links t's loading state too, a sender of its own. */
		const links = [1, 2, 1];
		for (let f = 0; f < forms.length; f++) {
			const form = forms[f];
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
			expect(depCount(s)).toBe(links[f]);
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
		function steps(c: SpawnReader, v: number, n: number): void {
			if (n === 0) {
				done = true;
				return;
			}
			c.suspend(Promise.resolve(v + 1), (w) => steps(c, w, n - 1));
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
				function loop(i: number): void {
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
		const ds: Deferred<unknown>[] = [];
		let t!: Task<unknown>;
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

	test("disposing the waiters empties the task's waiter list, a shielded one included", async () => {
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
		const log: unknown[] = [];
		const r2 = c.root((r) => {
			r.spawn((c) => {
				c.shield();
				c.suspend(t, (v) => {
					log.push(v);
				});
			});
		});
		c.dispose(r1);
		c.dispose(r2);
		expect(waiterCount(t)).toBe(0);
		expect(t.is(Status.Loading)).toBe(true);
		d.resolve(1);
		await settle();
		expect(log).toEqual([]);
	});

	test("a disposed spawn that waited on a task in another root leaves no link or entry on it", async () => {
		let t!: Task<unknown>;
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

	test("1,000 re-runs or remounts of a waiter on a task stuck loading leave at most one waiter", async () => {
		const n = c.signal(0);
		const show = c.signal(true);
		const r = c.task((c) => c.suspend(new Promise(() => {})), 0);
		const tasks: Task<void>[] = [];
		c.root((c) => {
			const viaStep = c.task((c) => c.suspend(new Promise(() => {}), () => {}));
			const viaCallback = c.task((c) => c.suspend(new Promise(() => {}), () => {}));
			const viaMount = c.task((c) => c.suspend(new Promise(() => {}), () => {}));
			tasks.push(viaStep, viaCallback, viaMount);
			/** Waits on the task from a step, not from the fn. */
			c.spawn((c) => {
				c.get(n);
				c.suspend(Promise.resolve(), () => {
					c.suspend(viaStep, () => {});
				});
			});
			c.spawn((c) => {
				c.get(n);
				c.suspend(r, () => {});
			});
			c.spawn((c) => {
				c.get(n);
				c.suspend(viaCallback, () => {});
			});
			c.effect(show, (on, c) => {
				if (on) {
					c.spawn((c) => {
						c.suspend(viaMount, () => {});
					});
				}
			});
		});
		for (let i = 1; i <= 1000; i++) {
			c.set(n, i);
			c.set(show, i % 2 === 0);
		}
		await idle();
		expect(tasks.map(waiterCount).concat(waiterCount(r))).toEqual([1, 1, 1, 1]);
	});

	test("300 re-runs of tasks that wait on arrays and promises, with a spawn waiting on them, leave no waiter, responder or hook behind", async () => {
		const s = c.signal(0);
		let t!: Task<number>, sp!: Spawn, u!: Task<number>;
		const r = c.root((c) => {
			u = c.task(s, (v, c) => c.suspend(Promise.resolve(), () => v));
			t = c.task((c) => {
				const v = c.get(s);
				return c.suspend([u, Promise.resolve(1)], ([a]) => {
					c.cleanup(() => { });
					return a + v;
				});
			});
			sp = c.spawn((c) => {
				c.suspend(t, (x) => {
					c.cleanup(() => { });
					c.revoke(() => { });
					return x;
				});
			});
		});
		/** Most writes land while the previous loads are in flight. */
		for (let i = 1; i <= 300; i++) {
			c.set(s, i);
			if (i % 3 === 0) {
				await settle(4);
			}
		}
		await settle(40);
		expect(c.peek(t)).toBe(600);
		expect(u._fib!._wait1).toBe(null);
		expect(t._fib!._wait1).toBe(null);
		expect(t._fib!._responds === null || t._fib!._responds.length === 0).toBe(true);
		expect(sp._fib!._responds === null || sp._fib!._responds.length === 0).toBe(true);
		/** One cleanup is held as a plain function, not a list. */
		expect(typeof t._hooks).toBe("function");
		/** The spawn's revoke hook is dropped when its step settles the
		 *  run: the one cleanup left is a plain function again. */
		expect(typeof sp._hooks).toBe("function");
		expect((s._subs ? s._subs.length / 2 : 0) + (s._sub1 ? 1 : 0)).toBe(2);
		c.dispose(r);
	});
});

/** They hold one responder in `_res1` and spill to `_responds` only for several at once. */
describeSrc("responder slots", () => {
	test("one wait at a time keeps its responder in _res1, and allocates no array", async () => {
		const d1 = deferred(), d2 = deferred();
		let t1!: Task<unknown>, t2!: Task<unknown>, sp!: Spawn;
		const r = c.root((r) => {
			t1 = r.task((c) => c.suspend(d1.promise, (x) => x));
			t2 = r.task((c) => c.suspend(d2.promise, (x) => x));
			sp = r.spawn((c) => {
				c.suspend(t1, () => {
					c.suspend(t2, () => { });
				});
			});
		});
		expect([sp._fib!._res1 === t1, sp._fib!._responds]).toEqual([true, null]);
		d1.resolve(1);
		await idle();
		expect([sp._fib!._res1 === t2, sp._fib!._responds]).toEqual([true, null]);
		d2.resolve(2);
		await idle();
		expect([sp._fib!._res1, sp._fib!._responds]).toEqual([null, null]);
		c.dispose(r);
	});

	test("one of two waited tasks disposed: onReject gets the panic, and no responder or waiter entry is left", async () => {
		const d1 = deferred(), d2 = deferred();
		let t1!: Task<unknown>, t2!: Task<unknown>, sp!: Spawn, got: unknown, inner!: Root;
		const r = c.root((r) => {
			t2 = r.task((c) => c.suspend(d2.promise, (x) => x));
			inner = r.root((r2) => { t1 = r2.task((c) => c.suspend(d1.promise, (x) => x)); });
			sp = r.spawn((c) => {
				c.suspend([t1, t2], () => { }, (e) => { got = e; });
			});
		});
		c.dispose(inner);
		await idle();
		expect(got instanceof Defect && got.type).toBe(Defect.Panic);
		expect((got as Defect<Error>).error.message).toBe("Awaited task was disposed");
		expect([responderCount(sp), waiterCount(t2)]).toEqual([0, 0]);
		c.dispose(r);
	});

	test("many waits in one activation, single and array, leave no responders", async () => {
		const ds: Deferred<unknown>[] = [];
		const tasks: Task<unknown>[] = [];
		let sp!: Spawn;
		let done = false;
		function steps(c: SpawnReader, i: number): Step<void> {
			if (i === tasks.length) {
				return c.suspend(tasks, () => { done = true; });
			}
			return c.suspend(tasks[i], () => steps(c, i + 1));
		}
		const r = c.root((r) => {
			for (let i = 0; i < 4; i++) {
				const d = deferred();
				ds.push(d);
				tasks.push(r.task((c) => c.suspend(d.promise, (x) => x)));
			}
			sp = r.spawn((c) => {
				steps(c, 0);
			});
		});
		for (const d of ds) {
			d.resolve(1);
			await settle(5);
		}
		await idle();
		expect(done).toBe(true);
		expect(responderCount(sp)).toBe(0);
		for (const t of tasks) {
			expect(waiterCount(t)).toBe(0);
		}
		c.dispose(r);
	});
});

/**
 * Reads made in the fn after a callback suspend on a loading task link
 * like any other read: one entry per sender, dropped at disposal, and a
 * change re-runs the node.
 */
describeSrc("reads after a callback suspend in the fn", () => {
	/** Disposing a spawn that read `b` after its suspend leaves the other readers of `a2` subscribed. */
	test("reading after c.suspend(task, onResolve) does not deafen an unrelated effect", () => {
		const t = c.task((cx) => cx.suspend(new Promise(() => {}), (v) => v));
		const a = c.signal(0);
		const a2 = c.signal(0);
		const b = c.signal(0);
		const log: string[] = [];
		c.effect((cx) => {
			cx.get(a2);
			log.push("r1");
		});
		c.effect((cx) => {
			cx.get(a2);
			log.push("r2");
		});
		c.effect((cx) => {
			cx.get(b);
		});
		const o2 = c.effect((cx) => {
			cx.get(b);
		});
		const e = c.spawn((cx) => {
			cx.get(a);
			cx.get(a2);
			cx.suspend(t, () => {});
			cx.get(b);
		});
		c.dispose(o2);
		c.dispose(e);
		log.length = 0;
		c.set(a2, 1);
		expect(log).toEqual(["r1", "r2"]);
	});

	/** The same with the setup-function form. */
	test("reading after c.suspend(setupFn) in a spawn does not deafen an unrelated effect", () => {
		const a = c.signal(0);
		const a2 = c.signal(0);
		const b = c.signal(0);
		const log: string[] = [];
		c.effect((cx) => {
			cx.get(a2);
			log.push("r1");
		});
		c.effect((cx) => {
			cx.get(a2);
			log.push("r2");
		});
		c.effect((cx) => {
			cx.get(b);
		});
		const o2 = c.effect((cx) => {
			cx.get(b);
		});
		const e = c.spawn((cx) => {
			cx.get(a);
			cx.get(a2);
			cx.suspend(() => {});
			cx.get(b);
		});
		c.dispose(o2);
		c.dispose(e);
		log.length = 0;
		c.set(a2, 1);
		expect(log).toEqual(["r1", "r2"]);
	});

	/** The same with c.loading() as the read after the suspend, in a task. */
	test("c.loading() after c.suspend(setupFn) in a task does not deafen an unrelated effect", () => {
		const a = c.signal(0);
		const a2 = c.signal(0);
		const b = c.signal(0);
		const log: string[] = [];
		c.effect((cx) => {
			cx.get(a2);
			log.push("r1");
		});
		c.effect((cx) => {
			cx.get(a2);
			log.push("r2");
		});
		c.effect((cx) => {
			cx.get(b);
		});
		const o2 = c.effect((cx) => {
			cx.get(b);
		});
		const t = c.task((cx) => {
			cx.get(a);
			cx.get(a2);
			cx.suspend(() => {});
			cx.loading(b);
		});
		c.dispose(o2);
		c.dispose(t);
		log.length = 0;
		c.set(a2, 1);
		expect(log).toEqual(["r1", "r2"]);
	});

	/** With one dep read before the suspend, a pull still checks the compute read after it. */
	test("a task re-runs when a compute it read after a loading callback suspend changes", async () => {
		const a = c.signal(1);
		const s = c.signal(1);
		const cmp = c.compute((cx) => cx.get(s) * 10);
		let runs = 0;
		let resolve!: (value?: unknown) => void;
		const t = c.task((cx) => {
			runs++;
			cx.get(a);
			cx.suspend((res) => {
				resolve = res;
			});
			cx.get(cmp);
		});
		resolve("v1");
		await settle();
		c.effect((cx) => {
			cx.get(t);
		});
		expect(runs).toBe(1);
		c.set(s, 2);
		expect(runs).toBe(2);
		expect(t.is(Status.Loading)).toBe(true);
	});

	test("a disposed spawn is not left in the subscribers of a sender it read after a loading suspend", () => {
		const t = c.task((cx) => cx.suspend(new Promise(() => {}), (v) => v));
		const a = c.signal(1);
		const b = c.signal(2);
		const x = c.signal(3);
		const e = c.spawn((cx) => {
			cx.get(a);
			cx.get(b);
			cx.suspend(t, () => {});
			cx.get(x);
		});
		expect(depsOf(e).includes(x)).toBe(true);
		c.dispose(e);
		expect(subCount(x, e)).toBe(0);
	});

	test("re-runs do not pile up subscriptions to a sender read after a loading suspend", () => {
		const t = c.task((cx) => cx.suspend(new Promise(() => {}), (v) => v));
		const a = c.signal(0);
		const b = c.signal(0);
		c.effect((cx) => {
			cx.get(b);
		});
		const e = c.spawn((cx) => {
			cx.get(a);
			cx.suspend(t, () => {});
			cx.get(b);
		});
		for (let i = 1; i <= 3; i++) {
			c.set(a, i);
		}
		expect(subCount(b, e)).toBe(1);
	});
});

/** A write from a node's own run flushes other nodes, which read some of the same senders. */
describeSrc("a run that writes a signal keeps its deps", () => {
	test("a shielded spawn that runs again once its run settles keeps its deps when its body writes a signal", async () => {
		const s = c.signal(1);
		const mode = c.signal(false);
		const extra = c.signal(0);
		const busy = c.signal(0);
		const resolvers: ((value: unknown) => void)[] = [];
		let runs = 0;
		const sp = c.spawn((cx) => {
			runs++;
			cx.get(s);
			cx.shield();
			cx.set(busy, runs);
			if (cx.get(mode)) {
				cx.get(extra);
			}
			cx.suspend(new Promise((r) => resolvers.push(r)), () => { });
		});
		c.effect((cx) => {
			cx.get(busy);
			cx.get(s);
		});
		resolvers.shift()!(1);
		await settle();
		c.set(s, 2);
		c.set(mode, true);
		resolvers.shift()!(2);
		await settle();
		expect(runs).toBe(3);
		expect(depsOf(sp).includes(s)).toBe(true);
		resolvers.forEach((r) => r(3));
		await settle();
		const before = runs;
		c.set(s, 10);
		expect(runs).toBe(before + 1);
	});

	test("a task re-run for a dep a soft shield held back keeps its deps when its body writes a signal", async () => {
		const s = c.signal(1);
		const token = c.signal("a");
		const mode = c.signal(false);
		const extra = c.signal(0);
		const busy = c.signal(0);
		const resolvers: ((value: unknown) => void)[] = [];
		let runs = 0;
		const t = c.task((cx) => {
			runs++;
			const v = cx.get(s);
			const tok = cx.get(token);
			cx.shield();
			cx.set(busy, runs);
			if (cx.get(mode)) {
				cx.get(extra);
			}
			return cx.suspend(new Promise((r) => resolvers.push(r)), () => v + tok);
		});
		c.effect((cx) => {
			cx.get(busy);
			cx.get(s);
		});
		resolvers.shift()!(1);
		await settle();
		c.set(mode, true);
		c.peek(t);
		c.set(token, "b");
		resolvers.shift()!(2);
		await settle();
		expect(runs).toBe(3);
		expect(depsOf(t).includes(s)).toBe(true);
	});

	/**
	 * The task settles before the step's write lands. The write makes `k`
	 * stale, and `k` runs again on the task's next read, with no effect
	 * running inside its fn.
	 */
	test("a write from a task's step does not run a dep compute in the middle of its fn", async () => {
		const s = c.signal(1);
		const trig = c.signal(0);
		const busy = c.signal(0);
		let kRuns = 0;
		let eRuns = 0;
		let nested = 0;
		const k = c.compute((cx) => {
			kRuns++;
			const v = cx.get(s);
			cx.get(trig);
			const before = eRuns;
			cx.set(busy, kRuns);
			if (eRuns !== before) {
				nested++;
			}
			return v;
		});
		c.effect((cx) => {
			eRuns++;
			cx.get(busy);
			cx.get(s);
		});
		const t = c.task((cx) => {
			cx.get(k);
			return cx.suspend(tick(), () => {
				cx.set(trig, 1);
			});
		});
		c.peek(t);
		await settle();
		/** The step settled the run before its write landed: the task,
		 *  which nothing reads, runs again on its next read. */
		expect(kRuns).toBe(1);
		c.peek(t);
		expect(kRuns).toBe(2);
		expect(nested).toBe(0);
		expect(depsOf(k).includes(s)).toBe(true);
	});
});

/** A task resolved from inside another node's run settles there, while that run is still reading. */
describeSrc("a settle made inside another node's run", () => {
	test("a task resolved before the outer node reads a shared dep is not subscribed twice", () => {
		const s = c.signal(1);
		const u = c.signal(100);
		const k = c.signal(0);
		let resolveT: (() => void) | null = null;
		const t = c.task((cx) => {
			const v = cx.get(s) + cx.get(u);
			cx.suspend((resolve) => {
				resolveT = () => resolve(v * 10);
			});
		});
		let runs = 0;
		const outer = c.compute((cx) => {
			runs++;
			if (cx.get(k) > 0 && resolveT !== null) {
				const resolve = resolveT;
				resolveT = null;
				resolve();
			}
			return cx.get(s);
		});
		c.root((r) => {
			r.effect((cx) => {
				cx.get(outer);
			});
		});
		c.set(k, 1);
		expect(c.peek(t)).toBe(1010);
		expect(subCount(s, outer)).toBe(1);
		runs = 0;
		c.set(s, 2);
		expect(c.peek(outer)).toBe(2);
		expect(runs).toBe(1);
	});

	/** `C` reads the task, and `outer` read `C` before resolving the task. */
	test("a compute keeps a subscriber of the task it resolves", async () => {
		const k = c.signal(0);
		const w = c.signal(7);
		let resolveT: ((value: number | PromiseLike<number>) => void) | null = null;
		const t = c.task((cx) => {
			cx.suspend<number>((resolve) => {
				resolveT = resolve;
			});
		});
		const C = c.compute((cx) => (cx.loading(t) ? -1 : cx.get(t)));
		let outer!: Compute<number>;
		c.root((r) => {
			r.spawn((cx) => {
				cx.suspend(t, () => { });
			});
			outer = r.compute((cx) => {
				const kv = cx.get(k);
				const cv = cx.get(C);
				if (kv > 0 && resolveT !== null) {
					const resolve = resolveT;
					resolveT = null;
					resolve(5);
				}
				return (cv as number) + (kv > 0 ? cx.get(w) : 0);
			});
			r.effect((cx) => {
				cx.get(outer);
			});
		});
		c.set(k, 1);
		await settle();
		expect(depsOf(outer)).toEqual([k, C, w]);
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
				const step = (i: number): void => {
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
		const sigs: Signal<number>[] = [];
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
		const sigs: Signal<number>[] = [];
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
		const sigs: Signal<number>[] = [];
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
