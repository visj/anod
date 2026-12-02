import { describe, test, expect, describeSrc, deferred } from "#test-runner";
import { c, Defect, Status } from "#anod";
import type { Spawn, Task } from "#anod";
import type { ReceiverFields } from "#anod-internal";

/**
 * Decided 2026-11-24: an array wait with tasks and promises listens to
 * each promise, and resolves once every task has settled and every
 * promise has resolved. A promise is not a dep: the first failure of
 * either kind fails the wait. A task's failure rules out the tasks after
 * it (it holds its failure until it re-runs); a promise rejection rules
 * out none, so a change of any task re-runs the node.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};
const delay = <T = void>(ms: number, v?: T) => new Promise<T>((r) => setTimeout(() => r(v as T), ms));


/** How many senders a node is linked to. */
function depCount(node: ReceiverFields) {
	return (node._dep1 !== null ? 1 : 0) + (node._deps !== null ? node._deps.length / 2 : 0);
}

describe("an array wait of tasks, promises and plain values", () => {
	test("each value lands in its own slot", async () => {
		const a = c.signal(1);
		const b = c.signal(2);
		const p1 = deferred();
		const p2 = deferred();
		let got = null;
		c.root((r) => {
			const t1 = r.task((c) => Promise.resolve(c.get(a) * 10));
			const t2 = r.task((c) => Promise.resolve(c.get(b) * 10));
			r.spawn((c) => {
				c.suspend([t1, p1.promise, "x", t2, p2.promise], (v) => {
					got = v;
				});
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
		const a = c.signal(1);
		let got = null;
		c.root((r) => {
			const t = r.task((c) => Promise.resolve(c.get(a) + 1));
			r.spawn((c) => {
				c.suspend([Promise.resolve("p"), t, 3], (v) => {
					got = v;
				});
			});
		});
		await settle();
		expect(got).toEqual(["p", 2, 3]);
	});

	test("a promise rejection fails the wait at once, while a task still loads", async () => {
		const gate = deferred();
		const p = deferred();
		let err = null as Defect<unknown> | null;
		c.root((r) => {
			const slow = r.task((c) => c.suspend(gate.promise, (v) => v));
			r.spawn((c) => {
				c.suspend([slow, p.promise], () => { }, (e) => {
					err = e;
				});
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
		const a = c.signal(1);
		const b = c.signal(1);
		let runs = 0;
		c.root((r) => {
			const t1 = r.task((c) => Promise.resolve(c.get(a)));
			const t2 = r.task((c) => Promise.resolve(c.get(b)));
			r.spawn((c) => {
				runs++;
				const p = runs === 1 ? Promise.reject("bad") : Promise.resolve(0);
				c.suspend([t1, p, t2], () => { }, (e) => { });
			});
		});
		await settle();
		expect(runs).toBe(1);
		c.set(b, 2);
		await settle();
		expect(runs).toBe(2);
	});

	test("a task's failure rules out the tasks after it, and drops a later rejection", async () => {
		const a = c.signal(1);
		const late = c.signal(1);
		const p = deferred();
		let runs = 0;
		let err = null;
		let node!: Spawn;
		c.root((r) => {
			const bad = r.task((c) => {
				c.get(a);
				return Promise.reject(new Error("task"));
			});
			const after = r.task((c) => Promise.resolve(c.get(late)));
			node = r.spawn((c) => {
				runs++;
				c.suspend([bad, p.promise, after], () => { }, (e) => {
					err = e;
				});
			});
		});
		await settle();
		expect(err!.error.message).toBe("task");
		p.reject("ignored");
		await settle();
		expect(err!.error.message).toBe("task");
		c.set(late, 2);
		await settle();
		expect(runs).toBe(1);
		c.set(a, 2);
		await settle();
		expect(runs).toBe(2);
	});

	test("a re-run during the wait drops the old wait's promises", async () => {
		const s = c.signal(0);
		const first = deferred();
		const seen: unknown[] = [];
		c.root((r) => {
			const t = r.task((c) => Promise.resolve(c.get(s)));
			r.spawn((c) => {
				const v = c.get(s);
				const p = v === 0 ? first.promise : Promise.resolve("second");
				c.suspend([t, p], (got) => {
					seen.push(got[1]);
				});
			});
		});
		await settle();
		c.set(s, 1);
		await settle();
		first.resolve("first");
		await settle();
		expect(seen).toEqual(["second"]);
	});

	test("an array of a channel a post is writing and a loading task resolves once both settle", async () => {
		const res = c.channel("r0");
		const dr = deferred();
		let out = null;
		c.post(res, (cx) => {
			cx.set(res, "r0");
			cx.suspend(dr.promise, (v) => {
				cx.set(res, v);
			});
		});
		const r = c.root((r) => {
			const t = r.task((c) => c.suspend(delay(5), () => "T"));
			r.spawn((c) => {
				c.suspend([res, t], (v) => {
					out = v;
				});
			});
		});
		await delay(15);
		expect(out).toBeNull();
		dr.resolve("R");
		await settle();
		expect(out).toEqual(["R", "T"]);
		c.dispose(r);
	});

	test("the same promise in two slots fills both, the first of two rejections wins, and a then() that throws rejects as a Defect", async () => {
		const d = deferred(), d1 = deferred(), d2 = deferred();
		const bad = { then() { throw new Error("bad then"); } };
		const got: unknown[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				c.suspend([d.promise, d.promise], (v) => {
					got.push(v);
					c.suspend([d1.promise, d2.promise], () => { }, (e) => {
						got.push(e.error);
						c.suspend([bad, 1], () => { }, (e) => {
							got.push(e instanceof Defect && (e.error as Error).message);
						});
					});
				});
			});
		});
		d.resolve(3);
		await settle();
		d2.reject("two");
		await settle();
		d1.reject("one");
		await settle();
		expect(got).toEqual([[3, 3], "two", "bad then"]);
		c.dispose(r);
	});
});

describeSrc("an array wait's promises link nothing", () => {
	test("a resolved wait is linked to its tasks only", async () => {
		const a = c.signal(1);
		let node!: Spawn;
		c.root((r) => {
			const t = r.task((c) => Promise.resolve(c.get(a)));
			node = r.spawn((c) => {
				c.suspend([t, Promise.resolve(1), 2], () => { });
			});
		});
		await settle();
		expect(depCount(node)).toBe(1);
	});
});

describe("an array wait blocked on a slow task", () => {
	test("a fast task that settles, reloads and settles again shows its last value, in both its places", async () => {
		const n = c.signal(1);
		const slow = deferred();
		const log: unknown[][] = [];
		c.root((r) => {
			const s = r.task((c) => c.suspend(slow.promise));
			const f = r.task((c) => c.suspend(Promise.resolve(c.get(n) * 10)));
			r.spawn((c) => {
				c.suspend([s, f, f], (xs) => log.push(xs));
			});
		});
		await settle();
		c.set(n, 2);
		await settle();
		c.set(n, 3);
		await settle();
		slow.resolve("s");
		await settle();
		expect(log).toEqual([["s", 30, 30]]);
	});
});

describeSrc("a task in two slots of an array wait", () => {
	test("lists the waiter once per slot, however often it settles", async () => {
		const n = c.signal(1);
		const slow = deferred();
		const log: unknown[][] = [];
		let f!: Task<number>;
		c.root((r) => {
			const s = r.task((c) => c.suspend(slow.promise));
			f = r.task((c) => c.suspend(Promise.resolve(c.get(n))));
			r.spawn((c) => {
				c.suspend([s, f, f], (xs) => log.push(xs));
			});
		});
		const count = () => {
			const fib = f._fib!;
			return (fib._wait1 !== null ? 1 : 0) + (fib._waiters === null ? 0 : fib._waiters.length);
		};
		await settle();
		expect(count()).toBe(2);
		for (let i = 2; i < 6; i++) {
			c.set(n, i);
			await settle();
		}
		expect(count()).toBe(2);
		slow.resolve("s");
		await settle();
		expect(log).toEqual([["s", 5, 5]]);
		expect(count()).toBe(0);
	});
});

describe("an array wait that ends during its own scan", () => {
	/** A rescan pulls a stale task, whose settle resumes the wait from
	 *  inside the scan: the nested scan ends it, and its callback starts
	 *  a new wait on the same node. The outer scan must leave that one
	 *  alone. */
	test("a rescan that a nested settle ended never ends the next wait", async () => {
		const never = new Promise<never>(() => { });
		const s = c.signal(0);
		const log: [string, unknown[]][] = [];
		let t1!: Task<unknown>;
		let settle1!: (v: unknown) => void;
		c.root((r) => {
			t1 = r.task((c) => c.suspend((ok: (v: unknown) => void) => { settle1 = ok; }));
			const t2 = r.task((c) => c.get(s));
			const t3 = r.task((c) => c.suspend(never));
			r.spawn((c) => {
				c.suspend([t1, t2], (v1) => {
					log.push(["first", v1]);
					c.suspend([t3, t2], (v2) => {
						log.push(["second", v2]);
					});
				});
			});
		});
		await settle();
		c.batch(() => {
			c.set(s, 1);
			settle1("a");
		});
		await settle();
		expect(log).toEqual([["first", ["a", 1]]]);
	});
});

describeSrc("an array wait that ends while it binds its tasks", () => {
	/** bindWait pulls a stale task after the blocked one, whose settle
	 *  settles the blocked one: the nested scan ends the wait, and its
	 *  callback starts a new one. The outer bind must not make the node a
	 *  waiter of a task the new wait never named. */
	test("binds no task to a wait that ended meanwhile", async () => {
		const never = new Promise<never>(() => { });
		const s = c.signal(0);
		const so = c.signal(0);
		const log: [string, unknown[]][] = [];
		let ti!: Task<number, undefined>, sp!: Spawn;
		c.root((r) => {
			const old = r.task((c) => (c.get(so) === 0 ? c.suspend(never) : "a"));
			ti = r.task<number>((c) => {
				const v = c.get(s);
				return v === 0 ? c.suspend(never) : v;
			});
			const tb = r.task((c) => c.suspend(ti, (v) => v));
			const t3 = r.task((c) => c.suspend(never));
			sp = r.spawn((c) => {
				c.suspend([old, tb, ti], (v1) => {
					log.push(["first", v1]);
					c.suspend([t3], (v2) => {
						log.push(["second", v2]);
					});
				});
			});
		});
		await settle();
		c.batch(() => {
			c.set(so, 1);
			c.set(s, 1);
		});
		await settle();
		expect(log).toEqual([["first", ["a", 1, 1]]]);
		const fib = ti._fib;
		const waiters = fib === null ? [] : [fib._wait1, ...(fib._waiters || [])];
		expect(waiters.includes(sp)).toBe(false);
	});
});

describeSrc("an array wait dropped by a re-run", () => {
	/** A re-run ends the wait: it lets go of its tasks and partial
	 *  results then, not at the node's next array wait, which may never
	 *  come. */
	test("lets go of the tasks it waited on", async () => {
		const never = new Promise<never>(() => { });
		const s = c.signal(0);
		const k = c.signal(0);
		let tasks: Task<number, undefined>[] = [];
		let sp!: Spawn;
		c.root((r) => {
			r.effect((c) => {
				c.get(k);
				tasks = [c.task<number>(() => never), c.task<number>(() => never)];
			});
			sp = r.spawn((c) => {
				if (c.get(s) === 0) {
					c.suspend(tasks, () => { });
				}
			});
		});
		const old = tasks[0];
		c.set(s, 1);
		c.set(k, 1);
		await settle();
		expect(old.is(Status.Disposed)).toBe(true);
		expect((sp._fib!._arr!._tasks || []).includes(old)).toBe(false);
	});
});
