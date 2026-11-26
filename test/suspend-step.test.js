import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";
import { Defect } from "#anod-internal";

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

/** A task that loads until the returned resolve/reject is called. */
function gate(r) {
	let d = deferred();
	const task = r.task((cx) => cx.suspend(d.promise));
	return {
		task,
		resolve: (v) => d.resolve(v),
		reject: (e) => d.reject(e),
	};
}

/** A task that has settled with value. */
function done(r, value) {
	return r.task((cx) => cx.suspend((resolve) => resolve(value)));
}

describe("steps: a suspend in a callback continues the run", () => {
	test("settled steps run in the same run, and the run settles with the last result", () => {
		let t;
		const seen = [];
		const r = root((r) => {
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
		r.dispose();
	});

	test("a loading step keeps the run loading, and it settles once, with the last result", async () => {
		let t, g;
		const seen = [];
		const r = root((r) => {
			const a = done(r, 1);
			g = gate(r);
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
		r.dispose();
	});

	test("a step after a loading step continues the run", async () => {
		let t, g;
		const r = root((r) => {
			g = gate(r);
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
		r.dispose();
	});

	test("two loading steps settle the run with the last result", async () => {
		let t, g, h;
		const r = root((r) => {
			g = gate(r);
			h = gate(r);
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
		r.dispose();
	});

	test("a long chain of settled steps runs in constant stack", () => {
		let t;
		const r = root((r) => {
			const a = done(r, 1);
			t = r.task((cx) => {
				const loop = (i, sum) => {
					if (i === 20000) {
						return sum;
					}
					cx.suspend(a, (x) => loop(i + 1, sum + x));
				};
				return loop(0, 0);
			});
		});
		expect(c.peek(t)).toBe(20000);
		r.dispose();
	});

	test("a step whose callback returns without suspending ends the chain", () => {
		let t;
		const r = root((r) => {
			const xs = [done(r, 1), done(r, 2), done(r, 3)];
			t = r.task((cx) => {
				let sum = 0;
				const loop = (i) => {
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
		r.dispose();
	});

	test("a re-run drops the steps the old run hadn't reached", async () => {
		const s = signal("a");
		const got = [];
		let g, h;
		const r = root((r) => {
			g = gate(r);
			h = gate(r);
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
		r.dispose();
	});

	test("disposing the node drops the steps it hadn't reached", async () => {
		const got = [];
		let g, h, t;
		const r = root((r) => {
			g = gate(r);
			h = gate(r);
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
		t.dispose();
		h.resolve(2);
		await settle();
		expect(got).toEqual([]);
		r.dispose();
	});

	test("an error in a step's senders goes to that step's onReject", async () => {
		let t, g;
		const r = root((r) => {
			const a = done(r, 1);
			g = gate(r);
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
		r.dispose();
	});

	test("an error in a step's senders with no onReject fails the run", async () => {
		let t, g;
		const r = root((r) => {
			const a = done(r, 1);
			g = gate(r);
			t = r.task((cx) => {
				cx.suspend(a, (x) => {
					cx.suspend(g.task, (y) => x + y);
				});
			});
		});
		g.reject("boom");
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		expect(c.peek(t).error).toBe("boom");
		r.dispose();
	});

	test("a step that throws after suspending fails the run, and its wait is dropped", async () => {
		let t, g;
		let ran = false;
		const r = root((r) => {
			const a = done(r, 1);
			g = gate(r);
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
		r.dispose();
	});

	test("two suspends in the same step throw", () => {
		let caught;
		const r = root((r) => {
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
		r.dispose();
	});

	test("reads in a later step are tracked", async () => {
		const s = signal(10);
		let t, g;
		const r = root((r) => {
			g = gate(r);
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
		r.dispose();
	});

	test("the task runs again correctly after a chain with a loading step", async () => {
		const s = signal(1);
		let t, g;
		const r = root((r) => {
			const a = done(r, 100);
			g = gate(r);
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
		r.dispose();
	});

	test("a spawn runs its steps in order, and ends after the last one", async () => {
		const log = [];
		let g, h, sp;
		const r = root((r) => {
			g = gate(r);
			h = gate(r);
			sp = r.spawn((cx) => {
				cx.finalize(() => log.push("finalize"));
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
		expect(log).toEqual(["saved 1", "receipt 2", "finalize"]);
		r.dispose();
	});
});

describe("steps: a promise a callback returns is adopted", () => {
	test("a returned promise keeps the task loading, and it settles with its value", async () => {
		let t;
		const d = deferred();
		const r = root((r) => {
			const a = done(r, 1);
			t = r.task((cx) => {
				cx.suspend(a, (x) => d.promise.then((y) => x + y));
			});
		});
		expect(t.is(Status.Loading)).toBe(true);
		d.resolve(2);
		await settle();
		expect(c.peek(t)).toBe(3);
		r.dispose();
	});

	test("a returned promise that rejects fails the task", async () => {
		let t;
		const r = root((r) => {
			const a = done(r, 1);
			t = r.task((cx) => {
				cx.suspend(a, () => Promise.reject("boom"));
			});
		});
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		expect(c.peek(t).error).toBe("boom");
		r.dispose();
	});

	test("a returned task or signal is the run's value, as the fn's would be", () => {
		let fromStep, fromFn, fromRes;
		const res = signal(0);
		let a;
		const r = root((r) => {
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
		r.dispose();
	});

	test("a callback follows the task it picks by suspending on it", async () => {
		let t, g;
		const r = root((r) => {
			const plan = done(r, false);
			const quick = done(r, "quick");
			g = gate(r);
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
		r.dispose();
	});

	test("an async callback is adopted, and its awaits are its own", async () => {
		let t, g;
		const r = root((r) => {
			const a = done(r, 1);
			g = gate(r);
			t = r.task((cx) => {
				cx.suspend(a, async (x) => {
					const y = await cx.suspend(g.task);
					return x + y;
				});
			});
		});
		g.resolve(2);
		await settle();
		expect(c.peek(t)).toBe(3);
		r.dispose();
	});

	test("a promise returned by a stale run is dropped", async () => {
		const s = signal(1);
		const first = deferred();
		let t;
		const r = root((r) => {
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
		r.dispose();
	});

	test("a spawn stays loading until the promise its callback returns settles", async () => {
		const d = deferred();
		let sp;
		const r = root((r) => {
			const a = done(r, 1);
			sp = r.spawn((cx) => {
				cx.suspend(a, () => d.promise);
			});
		});
		expect(sp.is(Status.Loading)).toBe(true);
		d.resolve();
		await settle();
		expect(sp.is(Status.Loading)).toBe(false);
		r.dispose();
	});

	test("a sync compute keeps a returned promise as its value, as its fn would", async () => {
		let cmp;
		const p = Promise.resolve(1);
		const g = deferred();
		const r = root((r) => {
			const t = r.task((cx) => cx.suspend(g.promise));
			cmp = r.compute((cx) => {
				cx.suspend(t, () => p);
			});
		});
		g.resolve(0);
		await settle();
		expect(c.peek(cmp)).toBe(p);
		r.dispose();
	});
});

describe("callbacks and a promise in one run fail it", () => {
	test("an async fn that suspends with callbacks and then awaits fails, and its callback never runs", async () => {
		let t;
		const log = [];
		const r = root((r) => {
			const a = done(r, 1);
			t = r.task(async (cx) => {
				cx.suspend(a, (v) => {
					log.push("callback");
					return v;
				});
				await tick();
				log.push("after await");
			});
		});
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		expect(c.peek(t).type).toBe(Defect.Panic);
		expect(log).toEqual(["after await"]);
		r.dispose();
	});

	test("an async callback that suspends with callbacks fails the run, as an async fn does", async () => {
		let t;
		const log = [];
		const r = root((r) => {
			const a = done(r, 1);
			t = r.task((cx) =>
				cx.suspend(a, async () => {
					cx.suspend(a, (v) => {
						log.push("next step");
						return v + 10;
					});
					await tick();
					log.push("after await");
				})
			);
		});
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		expect(c.peek(t).type).toBe(Defect.Panic);
		expect(log).toEqual(["after await"]);
		r.dispose();
	});

	test("a spawn's async callback that suspends with callbacks fails it, and its context is closed after", async () => {
		const log = [];
		const r = root((r) => {
			const a = done(r, 1);
			r.spawn((cx) => {
				cx.recover((e) => {
					log.push(e.error.message);
					return true;
				});
				return cx.suspend(a, async () => {
					cx.suspend(a, () => {});
					await tick();
					try {
						cx.get(a);
					} catch (e) {
						log.push(e.message);
					}
				});
			});
		});
		await settle();
		expect(log).toEqual([
			"Cannot suspend() with callbacks in an async fn",
			"Cannot use a context outside its run",
		]);
		r.dispose();
	});

	test("an async fn whose only work is a callback suspend fails too, as does a sync fn that returns a promise after one", async () => {
		const MIX = "Cannot suspend() with callbacks in an async fn";
		const d = deferred();
		const a = c.task((c) => c.suspend(d.promise));
		const ready = c.task(() => "a");
		const asyncFn = c.task(async (c) => c.suspend(a, (v) => "cb:" + v));
		const syncFn = c.task((c) => {
			c.suspend(ready, (v) => "cb:" + v);
			return Promise.resolve("p");
		});
		expect(asyncFn.is(Status.Error)).toBe(true);
		expect(syncFn.is(Status.Error)).toBe(true);
		d.resolve("x");
		await settle();
		expect(c.peek(asyncFn).error.message).toBe(MIX);
		expect(c.peek(asyncFn).type).toBe(Defect.Panic);
	});

	test("a setup suspend after a plain await throws: the run fails once, and its setup's resolve never settles it", async () => {
		const seen = [];
		const errs = [];
		const log = [];
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				await tick();
				cx.suspend((res) => res(5));
				return 1;
			});
			r.effect((cx) => {
				seen.push(cx.error(t) ? "err" : cx.get(t));
			});
			r.spawn(async (cx) => {
				cx.recover((e) => {
					errs.push(e.error.message);
				});
				cx.finalize(() => log.push("finalize"));
				await tick();
				try {
					cx.suspend((res) => res());
				} catch (err) {
					log.push("threw");
					throw err;
				}
				log.push("after");
			});
		});
		await settle();
		expect(seen).toEqual([void 0, "err"]);
		expect(t.is(Status.Error)).toBe(true);
		expect(log[0]).toBe("threw");
		expect(log).not.toContain("after");
		expect(errs.length).toBe(1);
		r.dispose();
	});
});

describe("promises and plain values in suspend", () => {
	test("the callback form takes a single promise", async () => {
		let t;
		const r = root((r) => {
			t = r.task((cx) => {
				cx.suspend(Promise.resolve(3), (x) => x * 2);
			});
		});
		expect(t.is(Status.Loading)).toBe(true);
		await settle();
		expect(c.peek(t)).toBe(6);
		r.dispose();
	});

	test("a rejected promise calls onReject with a Defect", async () => {
		let t, seen;
		const r = root((r) => {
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
		r.dispose();
	});

	test("the callback form takes an array of promises", async () => {
		let t;
		const r = root((r) => {
			t = r.task((cx) => {
				cx.suspend([Promise.resolve(1), Promise.resolve(2)], ([a, b]) => a + b);
			});
		});
		await settle();
		expect(c.peek(t)).toBe(3);
		r.dispose();
	});

	test("the callback form takes tasks and promises together", async () => {
		let t, g;
		const r = root((r) => {
			g = gate(r);
			t = r.task((cx) => {
				cx.suspend([g.task, Promise.resolve(2), done(r, 3)], ([a, b, c]) => a + b + c);
			});
		});
		await settle();
		expect(t.is(Status.Loading)).toBe(true);
		g.resolve(1);
		await settle();
		expect(c.peek(t)).toBe(6);
		r.dispose();
	});

	test("the await form takes an array of promises", async () => {
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				const [a, b] = await cx.suspend([Promise.resolve(1), Promise.resolve(2)]);
				return a + b;
			});
		});
		await settle();
		expect(c.peek(t)).toBe(3);
		r.dispose();
	});

	test("the await form takes a loading task and a promise together", async () => {
		let t, g;
		const r = root((r) => {
			g = gate(r);
			t = r.task(async (cx) => {
				const [a, b] = await cx.suspend([g.task, Promise.resolve(2)]);
				return a + b;
			});
		});
		await settle();
		expect(t.is(Status.Loading)).toBe(true);
		g.resolve(1);
		await settle();
		expect(c.peek(t)).toBe(3);
		r.dispose();
	});

	test("a rejected promise in an array fails the await", async () => {
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				return await cx.suspend([Promise.resolve(1), Promise.reject("boom")]);
			});
		});
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		r.dispose();
	});

	test("plain values pass through, alone or in an array", async () => {
		let t1, t2, t3;
		const r = root((r) => {
			t1 = r.task(async (cx) => await cx.suspend(5));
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
		r.dispose();
	});

	test("an array with a promise waits at least a microtask, even if it has resolved", async () => {
		let t;
		const r = root((r) => {
			const a = done(r, 1);
			const p = Promise.resolve(2);
			t = r.task((cx) => {
				cx.suspend([a, p], ([x, y]) => x + y);
			});
		});
		expect(t.is(Status.Loading)).toBe(true);
		await settle();
		expect(c.peek(t)).toBe(3);
		r.dispose();
	});

	test("a promise's answer to a stale run never reaches its callback", async () => {
		const s = signal(1);
		const first = deferred();
		const got = [];
		const r = root((r) => {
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
		r.dispose();
	});

	test("the caller's array is left as it was", async () => {
		const p = Promise.resolve(1);
		const input = [p, 2];
		const r = root((r) => {
			r.task((cx) => {
				cx.suspend(input, (values) => values);
			});
		});
		await settle();
		expect(input[0]).toBe(p);
		expect(input[1]).toBe(2);
		r.dispose();
	});
});

describe("a post tells readers the task is loading", () => {
	test("a post that awaits a promise makes c.loading(t) true for its readers", async () => {
		const res = c.task(() => 1);
		const d = deferred();
		const seen = [];
		const r = root((r) => {
			r.effect((cx) => {
				seen.push(cx.loading(res));
			});
		});
		c.post(async (cx) => {
			cx.set(res, 1);
			cx.set(res, await d.promise);
		});
		expect(seen).toEqual([false, true]);
		d.resolve(5);
		await settle();
		expect(seen).toEqual([false, true, false]);
		expect(c.peek(res)).toBe(5);
		r.dispose();
	});

	test("a post with a callback request makes c.loading(t) true for its readers", async () => {
		const res = c.task(() => 1);
		let finish;
		const seen = [];
		const r = root((r) => {
			r.effect((cx) => {
				seen.push(cx.loading(res));
			});
		});
		c.post((cx) => {
			cx.set(res, 1);
			cx.suspend((resolve) => {
				finish = (v) => {
					cx.set(res, v);
					resolve();
				};
			});
		});
		expect(seen).toEqual([false, true]);
		finish(5);
		await settle();
		expect(seen).toEqual([false, true, false]);
		expect(c.peek(res)).toBe(5);
		r.dispose();
	});

	test("a post on a task that is already loading for a post doesn't tell its readers again", async () => {
		const res = c.task(() => 1);
		const d1 = deferred();
		const d2 = deferred();
		let runs = 0;
		const r = root((r) => {
			r.effect((cx) => {
				cx.loading(res);
				runs++;
			});
		});
		const write = async (cx, d) => {
			cx.set(res, 1);
			cx.set(res, await d.promise);
		};
		c.post(write, d1);
		expect(runs).toBe(2);
		c.post(write, d2);
		expect(runs).toBe(2);
		d1.resolve(1);
		d2.resolve(1);
		await settle();
		expect(runs).toBe(3);
		r.dispose();
	});

	test("a post made in a batch tells readers when the batch ends", async () => {
		const res = c.task(() => 1);
		const d = deferred();
		const seen = [];
		const r = root((r) => {
			r.effect((cx) => {
				seen.push(cx.loading(res));
			});
		});
		c.batch(() => {
			c.post(async (cx) => {
				cx.set(res, 1);
				cx.set(res, await d.promise);
			});
		});
		expect(seen).toEqual([false, true]);
		d.resolve(5);
		await settle();
		expect(seen).toEqual([false, true, false]);
		r.dispose();
	});

	test("a post with no request leaves the task not loading", () => {
		const res = c.task(() => 1);
		let runs = 0;
		const r = root((r) => {
			r.effect((cx) => {
				cx.loading(res);
				cx.get(res);
				runs++;
			});
		});
		c.post((cx) => {
			cx.set(res, 2);
		});
		expect(res.is(Status.Loading)).toBe(false);
		expect(c.peek(res)).toBe(2);
		expect(runs).toBe(2);
		r.dispose();
	});
});

/** One suspend per callback, as per fn (round 10, B10): a callback
 *  suspend after a promise await in the same callback throws. */
describe("a step that awaits a task as a promise before its callback suspend", () => {
	test("the callback suspend throws, and the run fails", async () => {
		const log = [];
		const da = deferred();
		const db = deferred();
		root((r) => {
			r.recover((err) => {
				log.push(err.error.message);
				return true;
			});
			const settled = r.task(() => 1);
			const t1 = r.task((cx) => cx.suspend(da.promise));
			const t2 = r.task((cx) => cx.suspend(db.promise));
			r.spawn((cx) => {
				cx.finalize(() => log.push("end"));
				cx.suspend(settled, () => {
					cx.suspend(t1).then((v) => log.push("await " + v));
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
		let t;
		root((r) => {
			const settled = r.task(() => 1);
			const t1 = r.task((cx) => cx.suspend(da.promise));
			const t2 = r.task((cx) => cx.suspend(db.promise));
			t = r.task((cx) => cx.suspend(settled, () => {
				cx.suspend(t1).then(() => { });
				return cx.suspend(t2, (v) => "got " + v);
			}));
		});
		da.resolve("a");
		await settle();
		db.resolve("b");
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		expect(c.peek(c.compute((cx) => cx.error(t))).error.message).toBe("Cannot call suspend() on a node that is already suspended");
	});
});

describe("a callback continues the run: what it writes, refreshes or disposes waits until it returns", () => {
	test("a write in a task's step callback lands once the callback returns, and the task re-runs after", async () => {
		const s = signal(0);
		const d = deferred();
		const log = [];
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

	test("a spawn's step chain goes on after a write in its callback, and the write lands after the chain", async () => {
		const s = signal(0);
		const d = deferred();
		const log = [];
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
		expect(log).toEqual([["run", 0], ["step2 of run", 0], ["run", 1]]);
	});

	test("two writes in a step callback run their common reader once, whatever delivered the callback", async () => {
		const deliveries = {
			promise: (r, d) => d.resolve(5),
			"plain write to the task": (r) => c.set(r, 5),
			"refresh with a sync result": (r) => r.refresh(),
			"a post with no request": (r) => c.post((cx) => cx.set(r, 5))
		};
		for (const name in deliveries) {
			let first = true;
			const d = deferred();
			const res = c.task((c) => {
				if (first) {
					first = false;
					return c.suspend(d.promise);
				}
				return 5;
			});
			const a = signal(0);
			const b = signal(0);
			const seen = [];
			const r = root((r) => {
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
			r.dispose();
		}
	});

	test("a step callback that writes its own task's dep re-runs the task, and the old run's result is dropped", async () => {
		const s = signal(0);
		const d = deferred();
		const runs = [];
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
		expect(c.peek(t)).toBe("seed");
	});

	test("disposing a task in a step callback rejects its other waiters after the step", async () => {
		let t;
		const owner = root((c) => {
			t = c.task((c) => c.suspend(new Promise(() => {})));
		});
		const order = [];
		const w = c.task((c) =>
			c.suspend(t, (v) => v, (e) => {
				order.push("w-reject");
				return "x";
			})
		);
		const d = deferred();
		c.spawn((c) => {
			c.suspend(d.promise, () => {
				owner.dispose();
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
		const seen = [];
		c.spawn((c) => {
			const a = c.task(() => "a");
			c.suspend(a, () => {
				const b = c.task((c) => c.suspend(d.promise));
				const step = c.suspend(b, () => seen.push("resolved"), (e) => seen.push(e.type + ":" + e.error.message));
				b.dispose();
				return step;
			});
		});
		await settle();
		expect(seen).toEqual([Defect.Panic + ":Awaited task was disposed"]);
	});

	test("a shielded spawn force-disposed in a step callback runs its next settled step before it goes", async () => {
		const d = deferred();
		const log = [];
		const r = root((c) => {
			c.spawn((c) => {
				c.shield();
				c.suspend(d.promise, () => {
					log.push("step1");
					r.dispose(true);
					return c.suspend(1, () => {
						log.push("step2");
					});
				});
			});
		});
		d.resolve(1);
		await settle();
		expect(log).toEqual(["step1", "step2"]);
	});
});

describe("steps and shields", () => {
	test("a shielded spawn's chain of steps finishes before a change re-runs it", async () => {
		const s = signal(0);
		const d1 = deferred();
		const d2 = deferred();
		const log = [];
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

	test("a shield taken in a step callback holds the owner's disposal until the chain delivers", async () => {
		const d = deferred();
		const d2 = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const log = [];
		const r = root((c) => {
			c.cleanup(() => log.push("root cleanup"));
			c.spawn((c) => {
				c.suspend(t, (v) => {
					c.shield();
					return c.suspend(d2.promise, (w) => {
						log.push("done " + v + w);
					});
				});
			});
		});
		d.resolve("a");
		await settle();
		r.dispose();
		expect(log).toEqual([]);
		d2.resolve("b");
		await settle();
		expect(log).toEqual(["done ab", "root cleanup"]);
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
				return "ignored";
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
		const s = signal(1);
		const a = c.task(() => "a");
		const d = deferred();
		const ds = [];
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
		const seen = { waits: [], adopts: [], ends: [] };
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
		const s = signal(1);
		const ds = [];
		const t = c.task((c) =>
			c.suspend(c.get(s), (v) => {
				const d = deferred();
				ds.push(d);
				return c.suspend(d.promise, () => v * 10);
			})
		);
		const seen = [];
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
		const m = signal(0);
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
