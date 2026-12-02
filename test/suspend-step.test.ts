import { describe, test, expect, deferred } from "#test-runner";
import { c, Status, Mode } from "#anod";
import { Defect } from "#anod-internal";
import type { Channel, Compute, Post, RootContext, Signal, Spawn, SpawnReader, Task } from "#anod";
import type { Deferred } from "#test-runner";

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};


/** A task that loads until the returned resolve/reject is called. */
function gate<T = unknown>(r: RootContext) {
	let d = deferred<T>();
	const task = r.task((cx) => cx.suspend(d.promise));
	return {
		task,
		resolve: (v: T) => d.resolve(v),
		reject: (e: unknown) => d.reject(e),
	};
}

/** A gate on a number, as these tests use. */
type Gate = ReturnType<typeof gate<number>>;

/** A task that has settled with value. */
function done<T>(r: RootContext, value: T) {
	return r.task((cx) => cx.suspend<T>((resolve) => resolve(value)));
}

describe("steps: a suspend in a callback continues the run", () => {
	test("settled steps run in the same run, and the run settles with the last result", () => {
		let t!: Task<void>;
		const seen: void[] = [];
		const r = c.root((r) => {
			const a = done(r, 1);
			const b = done(r, 2);
			t = r.task((cx) => {
				cx.suspend(a, (x) => {
					cx.suspend(b, (y) => x + y);
				});
			});
			r.effect(t, (v) => {
				seen.push(v);
			});
		});
		expect(t.is(Status.Loading)).toBe(false);
		expect(c.peek(t)).toBe(3);
		expect(seen).toEqual([3]);
		c.dispose(r);
	});

	test("a loading step keeps the run loading, and it settles once, with the last result", async () => {
		let t!: Task<void>, g!: Gate;
		const seen: unknown[] = [];
		const r = c.root((r) => {
			const a = done(r, 1);
			g = gate<number>(r);
			t = r.task((cx) => {
				cx.suspend(a, (x) => {
					cx.suspend(g.task, (y) => x + y);
				});
			});
			r.effect((cx) => {
				if (!cx.loading(t)) {
					seen.push(cx.get(t));
				}
			});
		});
		expect(t.is(Status.Loading)).toBe(true);
		g.resolve(2);
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		expect(c.peek(t)).toBe(3);
		expect(seen).toEqual([3]);
		c.dispose(r);
	});

	test("a step after a loading step continues the run", async () => {
		let t!: Task<void>, g!: Gate;
		const r = c.root((r) => {
			g = gate<number>(r);
			const b = done(r, 10);
			t = r.task((cx) => {
				cx.suspend(g.task, (x) => {
					cx.suspend(b, (y) => x + y);
				});
			});
		});
		expect(t.is(Status.Loading)).toBe(true);
		g.resolve(1);
		await settle();
		expect(t.is(Status.Error)).toBe(false);
		expect(c.peek(t)).toBe(11);
		c.dispose(r);
	});

	test("two loading steps settle the run with the last result", async () => {
		let t!: Task<void>, g!: Gate, h!: Gate;
		const r = c.root((r) => {
			g = gate<number>(r);
			h = gate<number>(r);
			t = r.task((cx) => {
				cx.suspend(g.task, (x) => {
					cx.suspend([h.task], ([y]) => x * y);
				});
			});
		});
		g.resolve(3);
		await settle();
		expect(t.is(Status.Loading)).toBe(true);
		h.resolve(4);
		await settle();
		expect(c.peek(t)).toBe(12);
		c.dispose(r);
	});

	test("a long chain of settled steps runs in constant stack", () => {
		let t!: Task<number | undefined>;
		const r = c.root((r) => {
			const a = done(r, 1);
			t = r.task((cx) => {
				const loop = (i: number, sum: number): number | undefined => {
					if (i === 20000) {
						return sum;
					}
					cx.suspend(a, (x) => loop(i + 1, sum + x));
				};
				return loop(0, 0);
			});
		});
		expect(c.peek(t)).toBe(20000);
		c.dispose(r);
	});

	test("a step whose callback returns without suspending ends the chain", () => {
		let t!: Task<number | undefined>;
		const r = c.root((r) => {
			const xs = [done(r, 1), done(r, 2), done(r, 3)];
			t = r.task((cx) => {
				let sum = 0;
				const loop = (i: number): number | undefined => {
					if (i === xs.length) {
						return sum;
					}
					cx.suspend(xs[i], (x) => {
						sum += x;
						return loop(i + 1);
					});
				};
				return loop(0);
			});
		});
		expect(c.peek(t)).toBe(6);
		c.dispose(r);
	});

	test("a re-run drops the steps the old run hadn't reached", async () => {
		const s = c.signal("a");
		const got: string[] = [];
		let g!: Gate, h!: Gate;
		const r = c.root((r) => {
			g = gate<number>(r);
			h = gate<number>(r);
			r.spawn((cx) => {
				const tag = cx.get(s);
				cx.suspend(g.task, (x) => {
					cx.suspend(h.task, (y) => {
						got.push(tag + x + y);
					});
				});
			});
		});
		g.resolve(1);
		await settle();
		c.set(s, "b");
		h.resolve(2);
		await settle();
		expect(got).toEqual(["b12"]);
		c.dispose(r);
	});

	test("disposing the node drops the steps it hadn't reached", async () => {
		const got: unknown[] = [];
		let g!: Gate, h!: Gate, t;
		const r = c.root((r) => {
			g = gate<number>(r);
			h = gate<number>(r);
			t = r.task((cx) => {
				cx.suspend(g.task, (x) => {
					cx.suspend(h.task, (y) => {
						got.push(x + y);
						return x + y;
					});
				});
			});
		});
		g.resolve(1);
		await settle();
		c.dispose(t);
		h.resolve(2);
		await settle();
		expect(got).toEqual([]);
		c.dispose(r);
	});

	test("an error in a step's senders goes to that step's onReject", async () => {
		let t!: Task<void>, g!: Gate;
		const r = c.root((r) => {
			const a = done(r, 1);
			g = gate<number>(r);
			t = r.task((cx) => {
				cx.suspend(a, (x) => {
					cx.suspend(
						g.task,
						(y) => x + y,
						(err) => "fallback:" + err.error
					);
				});
			});
		});
		g.reject("boom");
		await settle();
		expect(t.is(Status.Error)).toBe(false);
		expect(c.peek(t)).toBe("fallback:boom");
		c.dispose(r);
	});

	test("an error in a step's senders with no onReject fails the run", async () => {
		let t!: Task<void>, g!: Gate;
		const r = c.root((r) => {
			const a = done(r, 1);
			g = gate<number>(r);
			t = r.task((cx) => {
				cx.suspend(a, (x) => {
					cx.suspend(g.task, (y) => x + y);
				});
			});
		});
		g.reject("boom");
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		expect((c.peek(t) as Defect).error).toBe("boom");
		c.dispose(r);
	});

	test("a step that throws after suspending fails the run, and its wait is dropped", async () => {
		let t!: Task<void>, g!: Gate;
		let ran = false;
		const r = c.root((r) => {
			const a = done(r, 1);
			g = gate<number>(r);
			t = r.task((cx) => {
				cx.suspend(a, () => {
					cx.suspend(g.task, () => {
						ran = true;
						return "late";
					});
					throw new Error("step");
				});
			});
		});
		expect(t.is(Status.Error)).toBe(true);
		g.resolve(2);
		await settle();
		expect(ran).toBe(false);
		expect(t.is(Status.Error)).toBe(true);
		c.dispose(r);
	});

	test("two suspends in the same step throw", () => {
		let caught;
		const r = c.root((r) => {
			const a = done(r, 1);
			const b = done(r, 2);
			r.task((cx) => {
				cx.suspend(a, () => {
					cx.suspend(b, () => {});
					try {
						cx.suspend(b, () => {});
					} catch (err) {
						caught = err;
					}
				});
			});
		});
		expect(caught).toBeInstanceOf(Error);
		c.dispose(r);
	});

	test("reads in a later step are tracked", async () => {
		const s = c.signal(10);
		let t!: Task<void>, g!: Gate;
		const r = c.root((r) => {
			g = gate<number>(r);
			t = r.task((cx) => {
				cx.suspend(g.task, (x) => {
					cx.suspend(g.task, (y) => x + y + cx.get(s));
				});
			});
		});
		g.resolve(1);
		await settle();
		expect(c.peek(t)).toBe(12);
		c.set(s, 20);
		await settle();
		expect(c.peek(t)).toBe(22);
		c.dispose(r);
	});

	/** One read before the step makes a single dep; the compute read in
	 *  the step is tracked all the same, though its change only marks the
	 *  task pending. */
	test("a compute read in a step, after one read in the fn, is tracked", async () => {
		const a = c.signal(1);
		const s = c.signal(1);
		const xc = c.compute((cx) => cx.get(s) * 100);
		const t = c.task((cx) => {
			const v = cx.get(a);
			cx.suspend(Promise.resolve(), () => v + cx.get(xc));
		});
		const seen: (string | void)[] = [];
		const app = c.root((r) => {
			r.effect((cx) => {
				seen.push(cx.loading(t) ? "loading" : cx.get(t));
			});
		});
		await settle();
		expect(seen).toEqual(["loading", 101]);
		c.set(s, 2);
		await settle();
		expect(seen[seen.length - 1]).toBe(201);
		c.dispose(app);
		c.dispose(t);
		c.dispose(xc);
	});

	test("a dep read in the fn in one run and in the step in the next stays tracked", async () => {
		const flag = c.signal(true);
		const x = c.signal(0);
		let runs = 0;
		const t = c.task(
			(cx) => {
				runs++;
				const f = cx.get(flag);
				if (f) {
					cx.get(x);
				}
				return cx.suspend(Promise.resolve(), () => {
					if (!f) {
						cx.get(x);
					}
					return runs;
				});
			},
			void 0,
			Mode.Eager
		);
		await settle();
		c.set(flag, false);
		await settle();
		expect(runs).toBe(2);
		c.set(x, 1);
		await settle();
		expect(runs).toBe(3);
		c.dispose(t);
	});

	test("the task runs again correctly after a chain with a loading step", async () => {
		const s = c.signal(1);
		let t!: Task<void>, g!: Gate;
		const r = c.root((r) => {
			const a = done(r, 100);
			g = gate<number>(r);
			t = r.task((cx) => {
				const k = cx.get(s);
				cx.suspend(a, (x) => {
					cx.suspend(g.task, (y) => x + y + k);
				});
			});
		});
		g.resolve(10);
		await settle();
		expect(c.peek(t)).toBe(111);
		c.set(s, 2);
		await settle();
		expect(c.peek(t)).toBe(112);
		c.dispose(r);
	});

	test("a spawn runs its steps in order, and ends after the last one", async () => {
		const log: string[] = [];
		let g!: Gate, h!: Gate, sp!: Spawn;
		const r = c.root((r) => {
			g = gate<number>(r);
			h = gate<number>(r);
			sp = r.spawn((cx) => {
				cx.defer(() => log.push("defer"));
				cx.suspend(g.task, (saved) => {
					log.push("saved " + saved);
					cx.suspend(h.task, (receipt) => {
						log.push("receipt " + receipt);
					});
				});
			});
		});
		g.resolve(1);
		await settle();
		expect(sp.is(Status.Loading)).toBe(true);
		h.resolve(2);
		await settle();
		expect(sp.is(Status.Loading)).toBe(false);
		expect(log).toEqual(["saved 1", "receipt 2", "defer"]);
		c.dispose(r);
	});
});

describe("steps: a promise a callback returns is adopted", () => {
	test("a returned promise keeps the task loading, and it settles with its value", async () => {
		let t!: Task<void>;
		const d = deferred<number>();
		const r = c.root((r) => {
			const a = done(r, 1);
			t = r.task((cx) => {
				cx.suspend(a, (x) => d.promise.then((y) => x + y));
			});
		});
		expect(t.is(Status.Loading)).toBe(true);
		d.resolve(2);
		await settle();
		expect(c.peek(t)).toBe(3);
		c.dispose(r);
	});

	test("a returned promise that rejects fails the task", async () => {
		let t!: Task<void>;
		const r = c.root((r) => {
			const a = done(r, 1);
			t = r.task((cx) => {
				cx.suspend(a, () => Promise.reject("boom"));
			});
		});
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		expect((c.peek(t) as Defect).error).toBe("boom");
		c.dispose(r);
	});

	test("a returned task or signal is the run's value, as the fn's would be", () => {
		let fromStep!: Task<void>, fromFn!: Task<Task<number>>, fromRes!: Task<void>;
		const res = c.signal(0);
		let a!: Task<number>;
		const r = c.root((r) => {
			a = done(r, 1);
			fromStep = r.task((cx) => {
				cx.suspend(a, () => a);
			});
			fromFn = r.task(() => a);
			fromRes = r.task((cx) => {
				cx.suspend(a, () => res);
			});
		});
		expect(fromStep.is(Status.Loading)).toBe(false);
		expect(c.peek(fromStep)).toBe(a);
		expect(c.peek(fromFn)).toBe(a);
		expect(c.peek(fromRes)).toBe(res);
		c.dispose(r);
	});

	test("a callback follows the task it picks by suspending on it", async () => {
		let t!: Task<void>, g!: ReturnType<typeof gate<string>>;
		const r = c.root((r) => {
			const plan = done(r, false);
			const quick = done(r, "quick");
			g = gate<string>(r);
			t = r.task((cx) => {
				cx.suspend(plan, (fast) => {
					cx.suspend(fast ? quick : g.task, (v) => v);
				});
			});
		});
		expect(t.is(Status.Loading)).toBe(true);
		g.resolve("slow");
		await settle();
		expect(c.peek(t)).toBe("slow");
		c.dispose(r);
	});

	test("a promise returned by a stale run is dropped", async () => {
		const s = c.signal(1);
		const first = deferred();
		let t!: Task<void>;
		const r = c.root((r) => {
			const a = done(r, 0);
			t = r.task((cx) => {
				const k = cx.get(s);
				cx.suspend(a, () => (k === 1 ? first.promise : Promise.resolve("second")));
			});
			r.effect(t, () => {});
		});
		c.set(s, 2);
		await settle();
		first.resolve("first");
		await settle();
		expect(c.peek(t)).toBe("second");
		c.dispose(r);
	});

	test("a spawn stays loading until the promise its callback returns settles", async () => {
		const d = deferred();
		let sp!: Spawn;
		const r = c.root((r) => {
			const a = done(r, 1);
			sp = r.spawn((cx) => {
				cx.suspend(a, () => d.promise);
			});
		});
		expect(sp.is(Status.Loading)).toBe(true);
		d.resolve();
		await settle();
		expect(sp.is(Status.Loading)).toBe(false);
		c.dispose(r);
	});
});

describe("callbacks and a returned promise in one run fail it", () => {
	test("a fn that returns a promise after a callback suspend fails", async () => {
		const ready = c.task(() => "a");
		const syncFn = c.task((c) => {
			c.suspend(ready, (v) => "cb:" + v);
			return Promise.resolve("p");
		});
		expect(syncFn.is(Status.Error)).toBe(true);
		await settle();
		expect(syncFn.is(Status.Error)).toBe(true);
	});
});

describe("promises and plain values in suspend", () => {
	test("the callback form takes a single promise", async () => {
		let t!: Task<void>;
		const r = c.root((r) => {
			t = r.task((cx) => {
				cx.suspend(Promise.resolve(3), (x) => x * 2);
			});
		});
		expect(t.is(Status.Loading)).toBe(true);
		await settle();
		expect(c.peek(t)).toBe(6);
		c.dispose(r);
	});

	test("a rejected promise calls onReject with a Defect", async () => {
		let t!: Task<void>, seen!: Defect<unknown>;
		const r = c.root((r) => {
			t = r.task((cx) => {
				cx.suspend(Promise.reject("boom"), (x) => x, (err) => {
					seen = err;
					return "fallback";
				});
			});
		});
		await settle();
		expect(seen.type).toBe(Defect.Panic);
		expect(seen.error).toBe("boom");
		expect(c.peek(t)).toBe("fallback");
		c.dispose(r);
	});

	test("the callback form takes an array of promises", async () => {
		let t!: Task<void>;
		const r = c.root((r) => {
			t = r.task((cx) => {
				cx.suspend([Promise.resolve(1), Promise.resolve(2)], ([a, b]) => a + b);
			});
		});
		await settle();
		expect(c.peek(t)).toBe(3);
		c.dispose(r);
	});

	test("the callback form takes tasks and promises together", async () => {
		let t!: Task<void>, g!: Gate;
		const r = c.root((r) => {
			g = gate<number>(r);
			t = r.task((cx) => {
				cx.suspend([g.task, Promise.resolve(2), done(r, 3)], ([a, b, c]) => a + b + c);
			});
		});
		await settle();
		expect(t.is(Status.Loading)).toBe(true);
		g.resolve(1);
		await settle();
		expect(c.peek(t)).toBe(6);
		c.dispose(r);
	});

	test("a rejected promise in an array with no onReject fails the run", async () => {
		let t!: Task<[number, never]>;
		const r = c.root((r) => {
			t = r.task((cx) => {
				return cx.suspend([Promise.resolve(1), Promise.reject("boom")], (v) => v);
			});
		});
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		c.dispose(r);
	});

	test("plain values pass through, alone or in an array", async () => {
		let t1!: Task<unknown>, t2!: Task<void>, t3!: Task<void>;
		const r = c.root((r) => {
			t1 = r.task((cx) => cx.suspend(5, (x) => x));
			t2 = r.task((cx) => {
				cx.suspend([1, null, "x"], (values) => values);
			});
			t3 = r.task((cx) => {
				cx.suspend(7, (x) => x + 1);
			});
		});
		expect(c.peek(t2)).toEqual([1, null, "x"]);
		expect(c.peek(t3)).toBe(8);
		await settle();
		expect(c.peek(t1)).toBe(5);
		c.dispose(r);
	});

	test("an array with a promise waits at least a microtask, even if it has resolved", async () => {
		let t!: Task<void>;
		const r = c.root((r) => {
			const a = done(r, 1);
			const p = Promise.resolve(2);
			t = r.task((cx) => {
				cx.suspend([a, p], ([x, y]) => x + y);
			});
		});
		expect(t.is(Status.Loading)).toBe(true);
		await settle();
		expect(c.peek(t)).toBe(3);
		c.dispose(r);
	});

	test("a promise's answer to a stale run never reaches its callback", async () => {
		const s = c.signal(1);
		const first = deferred();
		const got: unknown[] = [];
		const r = c.root((r) => {
			r.spawn((cx) => {
				const k = cx.get(s);
				cx.suspend([k === 1 ? first.promise : Promise.resolve("second")], ([v]) => {
					got.push(v);
				});
			});
		});
		c.set(s, 2);
		await settle();
		first.resolve("first");
		await settle();
		expect(got).toEqual(["second"]);
		c.dispose(r);
	});

	test("the caller's array is left as it was", async () => {
		const p = Promise.resolve(1);
		const input = [p, 2];
		const r = c.root((r) => {
			r.task((cx) => {
				cx.suspend(input, (values) => values);
			});
		});
		await settle();
		expect(input[0]).toBe(p);
		expect(input[1]).toBe(2);
		c.dispose(r);
	});
});

describe("a post tells readers the channel is loading", () => {
	test("a post that waits on a promise makes c.loading(channel) true for its readers", async () => {
		const res = c.channel(1);
		const d = deferred();
		const seen: boolean[] = [];
		const r = c.root((r) => {
			r.effect((cx) => {
				seen.push(cx.loading(res));
			});
		});
		c.post(res, (cx) => {
			cx.set(res, 1);
			cx.suspend(d.promise, (v) => {
				cx.set(res, v);
			});
		});
		expect(seen).toEqual([false, true]);
		d.resolve(5);
		await settle();
		expect(seen).toEqual([false, true, false]);
		expect(c.peek(res)).toBe(5);
		c.dispose(r);
	});

	test("a post with a callback request makes c.loading(channel) true for its readers", async () => {
		const res = c.channel(1);
		let finish!: (value: number | PromiseLike<number>) => void;
		const seen: boolean[] = [];
		const r = c.root((r) => {
			r.effect((cx) => {
				seen.push(cx.loading(res));
			});
		});
		c.post(res, (cx) => {
			cx.set(res, 1);
			cx.suspend<number>((resolve) => {
				finish = resolve;
			}, (v) => {
				cx.set(res, v);
			});
		});
		expect(seen).toEqual([false, true]);
		finish(5);
		await settle();
		expect(seen).toEqual([false, true, false]);
		expect(c.peek(res)).toBe(5);
		c.dispose(r);
	});

	test("a post on a channel that is already loading for a post doesn't tell its readers again", async () => {
		const res = c.channel(1);
		const d1 = deferred<number>();
		const d2 = deferred<number>();
		let runs = 0;
		const r = c.root((r) => {
			r.effect((cx) => {
				cx.loading(res);
				runs++;
			});
		});
		const write = (cx: Post, d: Deferred<number>) => {
			cx.set(res, 1);
			cx.suspend(d.promise, (v) => {
				cx.set(res, v);
			});
		};
		c.post(res, write, d1);
		expect(runs).toBe(2);
		c.post(res, write, d2);
		expect(runs).toBe(2);
		d1.resolve(1);
		d2.resolve(1);
		await settle();
		expect(runs).toBe(3);
		c.dispose(r);
	});

	test("a post made in a batch tells readers when the batch ends", async () => {
		const res = c.channel(1);
		const d = deferred();
		const seen: boolean[] = [];
		const r = c.root((r) => {
			r.effect((cx) => {
				seen.push(cx.loading(res));
			});
		});
		c.batch(() => {
			c.post(res, (cx) => {
				cx.set(res, 1);
				cx.suspend(d.promise, (v) => {
					cx.set(res, v);
				});
			});
		});
		expect(seen).toEqual([false, true]);
		d.resolve(5);
		await settle();
		expect(seen).toEqual([false, true, false]);
		c.dispose(r);
	});

	test("a post with no request leaves the channel not loading", () => {
		const res = c.channel(1);
		let runs = 0;
		const r = c.root((r) => {
			r.effect((cx) => {
				cx.loading(res);
				cx.get(res);
				runs++;
			});
		});
		c.post(res, (cx) => {
			cx.set(res, 2);
		});
		expect(res.is(Status.Loading)).toBe(false);
		expect(c.peek(res)).toBe(2);
		expect(runs).toBe(2);
		c.dispose(r);
	});
});

/** One suspend per callback, as per fn (round 10, B10): a callback
 *  suspend after a suspend without callbacks in the same callback throws. */
describe("a step that suspends on a task without callbacks before its callback suspend", () => {
	test("the callback suspend throws, and the run fails", async () => {
		const log: string[] = [];
		const da = deferred();
		const db = deferred();
		c.root((r) => {
			r.recover((err) => {
				log.push((err.error as Error).message);
				return true;
			});
			const settled = r.task(() => 1);
			const t1 = r.task((cx) => cx.suspend(da.promise));
			const t2 = r.task((cx) => cx.suspend(db.promise));
			r.spawn((cx) => {
				cx.defer(() => log.push("end"));
				cx.suspend(settled, () => {
					cx.suspend(t1);
					return cx.suspend(t2, (v) => log.push("step " + v));
				});
			});
		});
		da.resolve("a");
		await settle();
		db.resolve("b");
		await settle();
		expect(log).toEqual(["end", "Cannot call suspend() on a node that is already suspended"]);
	});

	test("a task's step fails with SUSPEND_TWICE", async () => {
		const da = deferred();
		const db = deferred();
		let t!: Task<string>;
		c.root((r) => {
			const settled = r.task(() => 1);
			const t1 = r.task((cx) => cx.suspend(da.promise));
			const t2 = r.task((cx) => cx.suspend(db.promise));
			t = r.task((cx) => cx.suspend(settled, () => {
				cx.suspend(t1);
				return cx.suspend(t2, (v) => "got " + v);
			}));
		});
		da.resolve("a");
		await settle();
		db.resolve("b");
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		expect((c.peek(c.compute((cx) => cx.error(t)))!.error as Error).message).toBe("Cannot call suspend() on a node that is already suspended");
	});
});

describe("a callback continues the run: what it writes, refreshes or disposes waits until it returns", () => {
	test("a write in a task's step callback lands once the callback returns, and the task re-runs after", async () => {
		const s = c.signal(0);
		const d = deferred();
		const log: string[] = [];
		const t = c.task((c) => {
			const v = c.get(s);
			log.push("run " + v);
			if (v > 0) {
				return v;
			}
			return c.suspend(d.promise, () => {
				c.set(s, 1);
				log.push("after set");
				return "old";
			});
		}, "seed");
		c.effect((c) => {
			if (!c.loading(t)) {
				log.push("read " + c.get(t));
			}
		});
		d.resolve(1);
		await settle();
		expect(log).toEqual(["run 0", "after set", "run 1", "read 1"]);
	});

	test("a step's write lands before a settled next step runs: the re-run it causes drops that step", async () => {
		const s = c.signal(0);
		const d = deferred();
		const log: ((string | number)[])[] = [];
		c.spawn((c) => {
			const v = c.get(s);
			log.push(["run", v]);
			if (v > 0) {
				return;
			}
			c.suspend(d.promise, () => {
				c.set(s, 1);
				return c.suspend(1, () => {
					log.push(["step2 of run", v]);
				});
			});
		});
		d.resolve(1);
		await settle();
		expect(log).toEqual([["run", 0], ["run", 1]]);
	});

	test("two writes in a step callback run their common reader once, whatever delivered the callback", async () => {
		const deliveries: Record<string, (r: Task<number>, d: Deferred<number>) => void> = {
			promise: (r, d) => d.resolve(5),
			"plain write to the task": (r) => c.set(r, 5),
			"refresh with a sync result": (r) => c.refresh(r),
			"a post to the task, which is no channel, so its write is plain": (r) =>
				// @ts-expect-error: c.post() takes a channel; a task's post is a plain write.
				c.post(r, (cx) => cx.set(r, 5))
		};
		for (const name in deliveries) {
			let first = true;
			const d = deferred<number>();
			const res = c.task((c) => {
				if (first) {
					first = false;
					return c.suspend(d.promise);
				}
				return 5;
			});
			const a = c.signal(0);
			const b = c.signal(0);
			const seen: number[][] = [];
			const r = c.root((r) => {
				r.effect((c) => {
					seen.push([c.get(a), c.get(b)]);
				});
				r.spawn((c) => {
					c.suspend(res, (v) => {
						c.set(a, v);
						c.set(b, v);
					});
				});
			});
			deliveries[name](res, d);
			await settle();
			expect([name, seen]).toEqual([name, [[0, 0], [5, 5]]]);
			c.dispose(r);
		}
	});

	test("a step callback that writes its own task's dep settles the run with its result, then re-runs the task", async () => {
		const s = c.signal(0);
		const d = deferred();
		const runs: number[] = [];
		const t = c.task((c) => {
			const v = c.get(s);
			runs.push(v);
			if (v > 0) {
				return c.suspend(new Promise(() => {}));
			}
			return c.suspend(d.promise, () => {
				c.set(s, 1);
				return "old";
			});
		}, "seed");
		c.effect((c) => {
			c.loading(t);
			c.get(t);
		});
		d.resolve(1);
		await settle();
		expect(runs).toEqual([0, 1]);
		expect(t.is(Status.Loading)).toBe(true);
		expect(c.peek(t)).toBe("old");
	});

	test("disposing a task in a step callback rejects its other waiters after the step", async () => {
		let t!: Task<unknown>;
		const owner = c.root((c) => {
			t = c.task((c) => c.suspend(new Promise(() => {})));
		});
		const order: string[] = [];
		const w = c.task((c) =>
			c.suspend(t, (v) => v, (e) => {
				order.push("w-reject");
				return "x";
			})
		);
		const d = deferred();
		c.spawn((c) => {
			c.suspend(d.promise, () => {
				c.dispose(owner);
				order.push("step-end");
			});
		});
		d.resolve();
		await settle();
		expect(order).toEqual(["step-end", "w-reject"]);
		expect(c.peek(w)).toBe("x");
	});

	test("a step that waits on a task and then disposes it gets the PANIC in its onReject", async () => {
		const d = deferred();
		const seen: string[] = [];
		c.spawn((c) => {
			const a = c.task(() => "a");
			c.suspend(a, () => {
				const b = c.task((c) => c.suspend(d.promise));
				const step = c.suspend(b, () => seen.push("resolved"), (e) => seen.push(e.type + ":" + (e.error as Error).message));
				c.dispose(b);
				return step;
			});
		});
		await settle();
		expect(seen).toEqual([Defect.Panic + ":Awaited task was disposed"]);
	});

	test("a shielded spawn disposed in a step callback goes when the step returns: its next settled step never runs", async () => {
		const d = deferred();
		const log: string[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				c.shield();
				c.suspend(d.promise, () => {
					log.push("step1");
					c.dispose(r);
					return c.suspend(1, () => {
						log.push("step2");
					});
				});
			});
		});
		d.resolve(1);
		await settle();
		expect(log).toEqual(["step1"]);
	});

	test("a step that reads a stale compute between two writes lands both writes together", async () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const x = c.signal(0);
		const seen: number[][] = [];
		const d = deferred();
		const r = c.root((r) => {
			const lazy = r.compute((cx) => cx.get(x), 0, Mode.Lazy);
			r.effect((cx) => {
				seen.push([cx.get(a), cx.get(b)]);
			});
			r.spawn((cx) => {
				cx.suspend(d.promise, () => {
					cx.set(a, 1);
					cx.get(lazy);
					cx.set(b, 1);
				});
			});
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([[0, 0], [1, 1]]);
		c.dispose(r);
	});

	test("a step that creates a child between two writes lands both writes together", async () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const seen: number[][] = [];
		const d = deferred();
		const r = c.root((r) => {
			r.effect((cx) => {
				seen.push([cx.get(a), cx.get(b)]);
			});
			r.spawn((cx) => {
				cx.suspend(d.promise, () => {
					cx.set(a, 1);
					cx.effect(() => {});
					cx.set(b, 1);
				});
			});
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([[0, 0], [1, 1]]);
		c.dispose(r);
	});

	/** Until a step returns the graph holds still: whatever it calls on
	 *  its context after a write, a read back still gives the old value. */
	interface Env { x: Signal<number>; ch: Channel<number>; lazy: Compute<number>; task: Task<number> }
	const entries: [string, (cx: SpawnReader, e: Env) => unknown][] = [
		["c.get(a stale compute)", (cx, e) => cx.get(e.lazy)],
		["c.peek(a stale compute)", (cx, e) => cx.peek(e.lazy)],
		["c.loading(a lazy task)", (cx, e) => cx.loading(e.task)],
		["c.compute(fn)", (cx, e) => cx.compute((cx) => cx.get(e.x))],
		["c.effect(fn)", (cx, e) => cx.effect((cx) => cx.get(e.x))],
		["c.task(fn)", (cx, e) => cx.task((cx) => Promise.resolve(cx.get(e.x)))],
		["c.spawn(fn)", (cx, e) => cx.spawn((cx) => { cx.get(e.x); })],
		["c.subscribe(dep, fn)", (cx, e) => cx.subscribe(e.x, () => {})],
		["channel(value)", (cx) => cx.channel(5)],
		["c.post(channel, fn)", (cx, e) => cx.post(e.ch, () => {})],
		["c.refresh()", (cx) => cx.refresh()],
		["c.suspend(promise)", (cx) => cx.suspend(new Promise(() => {}), () => {})],
	];
	for (const [name, action] of entries) {
		test("a step still reads its own write as the old value after " + name, async () => {
			const a = c.signal(0);
			const d = deferred();
			const log: number[] = [];
			/** Stops the spawn's own re-run (from c.refresh()) from waiting again. */
			let first = true;
			const r = c.root((r) => {
				const x = r.signal(0);
				const e: Env = {
					x,
					ch: r.channel(0),
					lazy: r.compute((cx) => cx.get(x), 0, Mode.Lazy),
					task: r.task((cx) => Promise.resolve(cx.get(x)), 0, Mode.Lazy),
				};
				r.spawn((cx) => {
					if (!first) {
						return;
					}
					first = false;
					cx.suspend(d.promise, () => {
						cx.set(a, 1);
						action(cx, e);
						log.push(cx.peek(a));
					});
				});
			});
			d.resolve();
			await settle();
			expect(log).toEqual([0]);
			expect(c.peek(a)).toBe(1);
			c.dispose(r);
		});
	}

	test("a step that disposes another node keeps its writes and the disposal for the step's end", async () => {
		const a = c.signal(0);
		const d = deferred();
		const log: string[] = [];
		const r = c.root((r) => {
			const other = r.effect((cx) => {
				cx.cleanup(() => log.push("cleanup"));
			});
			r.spawn((cx) => {
				cx.suspend(d.promise, () => {
					cx.set(a, 1);
					cx.dispose(other);
					log.push("a=" + cx.peek(a));
				});
			});
		});
		d.resolve();
		await settle();
		expect(log).toEqual(["a=0", "cleanup"]);
		expect(c.peek(a)).toBe(1);
		c.dispose(r);
	});
});

describe("steps and shields", () => {
	test("a shielded spawn's chain of steps finishes before a change re-runs it", async () => {
		const s = c.signal(0);
		const d1 = deferred();
		const d2 = deferred();
		const log: string[] = [];
		let n = 0;
		c.spawn((c) => {
			const k = ++n;
			const v = c.get(s);
			log.push("run" + k + ":" + v);
			if (k > 1) {
				return;
			}
			c.shield();
			c.suspend(d1.promise, () => {
				log.push("step1");
				c.suspend(d2.promise, () => {
					log.push("step2");
				});
			});
		});
		c.set(s, 1);
		d1.resolve();
		await settle();
		expect(log).toEqual(["run1:0", "step1"]);
		d2.resolve();
		await settle();
		expect(log).toEqual(["run1:0", "step1", "step2", "run2:1"]);
	});

});

describe("more step forms", () => {
	test("a setup suspend in a step callback is the run's next step, and one resolved at once settles the run with its value", async () => {
		const later = c.task((c) =>
			c.suspend(Promise.resolve(2), (v) => {
				c.suspend((resolve) => {
					setTimeout(() => resolve(v * 10), 1);
				});
			})
		);
		const now = c.task((c) =>
			c.suspend(Promise.resolve(2), (v) => {
				c.suspend((resolve) => resolve(v + 1));
			})
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(later.is(Status.Loading)).toBe(false);
		expect(c.peek(later)).toBe(20);
		expect(c.peek(now)).toBe(3);
	});

	test("a step callback that returns nothing settles the task to undefined, not its seed", () => {
		const s1 = c.task(() => 1);
		const t = c.task((c) => c.suspend(s1, () => {}), "seed");
		expect(c.peek(t)).toBe(void 0);
	});
});

describe("a loading task's re-run whose first step has settled", () => {
	test("a c.loading() reader runs once more only when the run ends loading, wherever the chain stops", async () => {
		const s = c.signal(1);
		const a = c.task(() => "a");
		const d = deferred();
		const ds: Deferred<unknown>[] = [];
		const b = c.task((c) => c.suspend(d.promise));
		const waits = c.task((c) => {
			c.get(s);
			return c.suspend(a, (av) => c.suspend(b, (bv) => av + bv));
		});
		const adopts = c.task((c) => {
			c.get(s);
			return c.suspend(a, (av) => {
				const p = deferred();
				ds.push(p);
				return p.promise.then((v) => av + v);
			});
		});
		const ends = c.task((c) =>
			c.get(s) === 1 ? c.suspend(new Promise(() => {})) : c.suspend(a, (av) => c.suspend(a, (av2) => av + av2))
		);
		const seen = { waits: [] as boolean[], adopts: [] as boolean[], ends: [] as boolean[] };
		c.effect((c) => {
			seen.waits.push(c.loading(waits));
		});
		c.effect((c) => {
			seen.adopts.push(c.loading(adopts));
		});
		c.effect((c) => {
			seen.ends.push(c.loading(ends));
		});
		c.set(s, 2);
		expect(seen).toEqual({ waits: [true], adopts: [true], ends: [true, false] });
		expect(c.peek(ends)).toBe("aa");
		d.resolve("b");
		ds[1].resolve("!");
		await settle();
		expect(seen).toEqual({ waits: [true, false], adopts: [true, false], ends: [true, false] });
		expect(c.peek(waits)).toBe("ab");
		expect(c.peek(adopts)).toBe("a!");
	});

	test("a reader sees the reload of a settled task whose re-run waits in its second step", async () => {
		const s = c.signal(1);
		const ds: Deferred<unknown>[] = [];
		const t = c.task((c) =>
			c.suspend(c.get(s), (v) => {
				const d = deferred();
				ds.push(d);
				return c.suspend(d.promise, () => v * 10);
			})
		);
		const seen: ((number | boolean)[])[] = [];
		c.effect((c) => {
			seen.push([c.loading(t), c.get(t)]);
		});
		ds[0].resolve();
		await settle();
		c.set(s, 2);
		expect(t.is(Status.Loading)).toBe(true);
		ds[1].resolve();
		await settle();
		expect(seen).toEqual([
			[true, void 0],
			[false, 10],
			[true, 10],
			[false, 20]
		]);
	});

	test("a failed task reloading through a settled first step keeps its Defect for its readers", () => {
		const m = c.signal(0);
		const t = c.task((c) => {
			const x = c.get(m);
			if (x === 0) {
				throw new Error("first");
			}
			return c.suspend(x, (v) => c.suspend(new Promise(() => {}), () => v));
		});
		c.set(m, 1);
		c.peek(t);
		expect(t.is(Status.Loading)).toBe(true);
		const probe = c.compute((c) => {
			try {
				const v = c.get(t);
				return v !== null && typeof v === "object" && "error" in v ? "defect as value" : v;
			} catch (e) {
				return "throws " + e.error.message;
			}
		});
		expect(c.peek(probe)).toBe("throws first");
	});
});

describe("what a step registers and creates belongs to the run", () => {
	test("a cleanup and a deferred fn registered in a step run for that run: the deferred fn when it ends, the cleanup before the next", async () => {
		const s = c.signal(0);
		const log: string[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				const v = c.get(s);
				c.suspend(Promise.resolve(v), (x) => {
					c.cleanup(() => log.push("cleanup " + x));
					c.defer(() => log.push("defer " + x));
				});
			});
		});
		await settle();
		c.set(s, 1);
		await settle();
		c.dispose(r);
		expect(log).toEqual(["defer 0", "cleanup 0", "defer 1", "cleanup 1"]);
	});

	test("a child effect made in a setup's step lives until the spawn runs again, or is disposed", () => {
		const url = c.signal("a");
		const out = c.signal("");
		const sent: string[] = [];
		let open!: (value?: unknown) => void;
		const r = c.root((r) => {
			r.spawn((c) => {
				const u = c.get(url);
				c.suspend((resolve) => {
					open = resolve;
				}, () => {
					c.effect(out, (msg) => sent.push(u + ":" + msg), Mode.Lazy);
				});
			});
		});
		open();
		c.set(out, "x");
		c.set(url, "b");
		c.set(out, "y");
		open();
		c.set(out, "z");
		c.dispose(r);
		c.set(out, "w");
		expect(sent).toEqual(["a:x", "b:z"]);
	});

	test("a step a thenable delivers that throws goes to c.recover()", async () => {
		const errors: string[] = [];
		const r = c.root((r) => {
			r.recover((e) => {
				errors.push((e.error as Error).message);
				return true;
			});
			r.spawn((c) => {
				c.suspend(Promise.resolve(1), () => {
					throw new Error("boom");
				});
			});
		});
		await settle();
		expect(errors).toEqual(["boom"]);
		c.dispose(r);
	});
});

describe("glitch free: a step's writes land, and their effects run, before a settled next step", () => {
	test("the fn's write is seen by an effect and a compute before the step on a settled task runs", () => {
		const s = c.signal(0);
		const out = c.signal(0);
		const seen: ((number | Defect<unknown>)[])[] = [];
		const r = c.root((r) => {
			const double = r.compute((c) => c.get(out) * 2);
			let shown = 0;
			r.effect((c) => {
				shown = c.get(double);
			});
			const one = r.task(() => 1);
			r.spawn((c) => {
				const x = c.get(s);
				c.set(out, x);
				c.suspend(one, () => {
					seen.push([shown, c.peek(double)]);
				});
			});
		});
		c.set(s, 5);
		expect(seen).toEqual([[0, 0], [10, 10]]);
		c.dispose(r);
	});

	test("a chain of steps that each write and wait on a settled task sees each write landed", () => {
		const s = c.signal(0);
		const out = c.signal(0);
		const seen: number[] = [];
		const r = c.root((r) => {
			let shown = 0;
			r.effect((c) => {
				shown = c.get(out);
			});
			const one = r.task(() => 1);
			r.spawn((c) => {
				const x = c.get(s);
				const next = (k: number): void => {
					if (k > 0) {
						seen.push(shown);
					}
					if (k === 3) {
						return;
					}
					c.set(out, x * 10 + k);
					c.suspend(one, () => next(k + 1));
				};
				next(0);
			});
		});
		seen.length = 0;
		c.set(s, 1);
		expect(seen).toEqual([10, 11, 12]);
		c.dispose(r);
	});

	test("a step that waits on a plain value or a settled array after a write waits for the write too", () => {
		const out = c.signal(0);
		const seen: number[] = [];
		const r = c.root((r) => {
			let shown = 0;
			r.effect((c) => {
				shown = c.get(out);
			});
			const one = r.task(() => 1);
			r.spawn((c) => {
				c.set(out, 1);
				c.suspend(2, () => {
					seen.push(shown);
					c.set(out, 3);
					c.suspend([one, 4], () => {
						seen.push(shown);
					});
				});
			});
		});
		expect(seen).toEqual([1, 3]);
		c.dispose(r);
	});

	test("the deferred steps of two spawns run in the order they deferred, each once", () => {
		const s = c.signal(0);
		const log: string[] = [];
		const r = c.root((r) => {
			const one = r.task(() => 1);
			for (const name of ["a", "b"]) {
				const own = r.signal(0);
				r.spawn((c) => {
					const x = c.get(s);
					c.set(own, x);
					c.suspend(one, () => {
						log.push(name + c.peek(own));
					});
				});
			}
		});
		log.length = 0;
		c.set(s, 1);
		expect(log).toEqual(["a1", "b1"]);
		c.dispose(r);
	});

	test("a task's deferred step settles it with what it computed from the landed write", () => {
		const s = c.signal(1);
		const out = c.signal(0);
		let t!: Task<number>;
		const r = c.root((r) => {
			const double = r.compute((c) => c.get(out) * 2);
			t = r.task((c) => {
				const x = c.get(s);
				c.set(out, x);
				return c.suspend(0, () => (c.peek(double) as number) + 1);
			});
		});
		expect(c.peek(t)).toBe(3);
		c.set(s, 4);
		expect(c.peek(t)).toBe(9);
		c.dispose(r);
	});

	test("a deferred step's error that nothing handles is thrown to the caller of the write that started the run", () => {
		const s = c.signal(0);
		const out = c.signal(0);
		const r = c.root((r) => {
			r.spawn((c) => {
				if (c.get(s) === 0) {
					return;
				}
				c.set(out, 1);
				c.suspend(2, () => {
					throw new Error("late");
				});
			});
		});
		let caught = null;
		try {
			c.set(s, 1);
		} catch (err) {
			caught = err;
		}
		expect(caught instanceof Defect && caught.error.message).toBe("late");
		c.dispose(r);
	});

	test("a deferred step that throws fails its run, and the error goes to c.recover()", () => {
		const out = c.signal(0);
		const errors: string[] = [];
		const r = c.root((r) => {
			r.recover((e) => {
				errors.push((e.error as Error).message);
				return true;
			});
			r.spawn((c) => {
				c.set(out, 1);
				c.suspend(2, () => {
					throw new Error("late");
				});
			});
		});
		expect(errors).toEqual(["late"]);
		c.dispose(r);
	});
});

describe("posts: request forms and a step's ends", () => {
	test("a plain value as the request is its own answer, taken in the post's turn", () => {
		const t = c.channel(0);
		c.post(t, (c) => {
			c.set(t, 1);
			c.suspend(5, (v) => {
				c.set(t, v);
			});
		});
		expect(c.peek(t)).toBe(5);
		expect(t.is(Status.Loading)).toBe(false);
	});

	test("a request that resolves with a thenable gives the step what it resolves to", async () => {
		const t = c.channel(0);
		c.post(t, (c) => {
			c.suspend<number>((resolve) => {
				resolve(Promise.resolve(7));
			}, (v) => {
				c.set(t, v);
			});
		});
		await settle();
		expect(c.peek(t)).toBe(7);
		expect(t.is(Status.Loading)).toBe(false);
	});

	test("a post step that returns a thenable ends the post once it settles", async () => {
		const t = c.channel(0);
		const d = deferred();
		c.post(t, (c) => {
			c.set(t, 1);
			c.suspend(2, (v) => {
				c.set(t, v);
				return d.promise;
			});
		});
		expect(c.peek(t)).toBe(2);
		expect(t.is(Status.Loading)).toBe(true);
		d.resolve();
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		expect(c.peek(t)).toBe(2);
	});

	/** Changed 2026-11-28 (channels): a post's failure is its channel's
	 *  error, not a c.recover() handler's. */
	test("a post step, or a post fn, that suspends and returns a thenable fails the post, on its channel", async () => {
		const errors: string[] = [];
		const t = c.channel(0);
		const u = c.channel(0);
		const r = c.root((r) => {
			r.recover((e) => {
				errors.push((e.error as Error).message);
				return true;
			});
			r.post(t, (c) => {
				c.set(t, 1);
				c.suspend(2, () => {
					c.suspend(3);
					return Promise.resolve();
				});
			});
			r.post(u, (c) => {
				c.set(u, 4);
				c.suspend(5);
				return Promise.resolve();
			});
		});
		await settle();
		expect(errors).toEqual([]);
		for (const ch of [t, u]) {
			expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, false]);
			expect((c.error(ch)!.error as Error).message).toBe("Cannot both suspend() and return a thenable");
			/** Its write is taken back: c.peek() and an updater get the value from before. */
			expect(c.peek(ch)).toBe(0);
			let under;
			c.set(ch, (v) => (under = v));
			expect(under).toBe(0);
		}
		c.dispose(r);
	});
});

describe("two ends, and setups with steps", () => {
	test("a step, or a spawn's fn, that suspends and returns a thenable fails the run", async () => {
		const errors: string[] = [];
		let t!: Task<number>;
		const r = c.root((r) => {
			r.recover((e) => {
				errors.push((e.error as Error).message);
				return true;
			});
			t = r.task((c) => c.suspend(1, () => {
				c.suspend(2);
				return Promise.resolve(3);
			}));
			r.spawn((c) => {
				c.suspend(Promise.resolve(1), () => {});
				return Promise.resolve(2);
			});
		});
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		expect((c.peek(t) as Defect<Error>).error.message).toBe("Cannot both suspend() and return a thenable");
		expect(errors).toEqual(["Cannot both suspend() and return a thenable"]);
		c.dispose(r);
	});

	test("a task's fn or step that suspends and returns a value fails the run: its step settles it", async () => {
		const MSG = "Cannot both suspend() and return a value";
		const p = () => new Promise<number>((r) => setTimeout(() => r(1), 1));
		const fails: Record<string, (c: any) => any> = {
			"fn, pending": (c) => { c.suspend(p(), (v: number) => v + 10); return 99; },
			"fn, no step": (c) => { c.suspend(p()); return 99; },
			"fn, settled": (c) => { c.suspend(5, (v: number) => v + 10); return 99; },
			"fn, null": (c) => { c.suspend(p(), (v: number) => v + 10); return null; },
			"step": (c) => c.suspend(p(), (v: number) => { c.suspend(p(), (w: number) => w); return v; }),
		};
		for (const [name, fn] of Object.entries(fails)) {
			const t = c.task(fn, 0);
			await new Promise((r) => setTimeout(r, 10));
			expect([name, t.is(Status.Error)]).toEqual([name, true]);
			expect([name, ((c.error(t) as Defect<Error>).error).message]).toEqual([name, MSG]);
			c.dispose(t);
		}
		/** Returning the step, or nothing, is how a run that suspends ends. */
		const ok: Record<string, (c: any) => any> = {
			"return the step": (c) => c.suspend(p(), (v: number) => v + 10),
			"return nothing": (c) => { c.suspend(p(), (v: number) => v + 10); },
			"a step returns the next step": (c) => c.suspend(p(), (v: number) => c.suspend(p(), (w: number) => v + w + 9)),
		};
		for (const [name, fn] of Object.entries(ok)) {
			const t = c.task(fn, 0);
			await new Promise((r) => setTimeout(r, 10));
			expect([name, c.peek(t)]).toEqual([name, 11]);
			c.dispose(t);
		}
	});

	test("a spawn's return is ignored, after a suspend too", async () => {
		let ran = 0;
		const sp = c.spawn((c) => {
			c.suspend(Promise.resolve(1), () => { ran++; });
			return 99 as any;
		});
		await settle();
		expect([ran, sp.is(Status.Error)]).toEqual([1, false]);
		c.dispose(sp);
	});

	test("a setup with a step that returns a thenable gives the step what it resolves to", async () => {
		let t!: Task<number>;
		const r = c.root((r) => {
			t = r.task((c) => c.suspend(() => Promise.resolve(4), (v) => v * 10));
		});
		await settle();
		expect(c.peek(t)).toBe(40);
		c.dispose(r);
	});
});

