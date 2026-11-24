import { describe, describeSrc, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR, DEFER, STABLE } from "#anod";

const tick = () => Promise.resolve();
const settle = async () => {
	for (let i = 0; i < 10; i++) {
		await tick();
	}
};

/** A promise settled from outside, to script the order requests answer in. */
function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** A thenable that calls back at once, inside then(). */
function syncThenable(value) {
	return { then(res) { res(value); } };
}

describe("a node awaiting a loading resource", () => {
	test("a load ended synchronously resumes its waiter with the value, and the load's late answer is dropped", async () => {
		const ways = [
			["a plain write", 4, (r) => r.set(4)],
			["an equal plain write", 0, (r) => r.set(0)],
			["two batched plain writes ending on the value", 0, (r) => batch(() => { r.set(5); r.set(0); })],
			["a sync save", 4, (r) => r.set(() => 4)],
			["an equal sync save in a batch", 0, (r) => batch(() => { r.set(() => 0); })],
			["a refresh with a sync loader", 4, (r, mode) => { mode.sync = 4; r.refresh(); }],
			["a refresh with a sync thenable", 4, (r, mode) => { mode.thenable = 4; r.refresh(); }],
			["a refresh made inside an effect", 4, (r, mode) => {
				const go = signal(false);
				c.effect((c) => {
					if (c.val(go)) {
						mode.sync = 4;
						r.refresh();
					}
				});
				c.set(go, true);
			}]
		];
		for (const [name, want, end] of ways) {
			const d = deferred();
			const mode = { sync: null, thenable: null };
			const r = resource(0, () => {
				if (mode.sync !== null) {
					return mode.sync;
				}
				if (mode.thenable !== null) {
					return syncThenable(mode.thenable);
				}
				return d.promise;
			});
			const got = [];
			c.spawn(async (c) => {
				got.push(await c.suspend(r));
			});
			end(r, mode);
			expect([name, r.is(LOADING)]).toEqual([name, false]);
			await settle();
			expect([name, got]).toEqual([name, [want]]);
			d.resolve(9);
			await settle();
			expect([name, got, r.get()]).toEqual([name, [want], want]);
		}
	});

	test("a save that throws at once ends the load, and resumes its waiter with the server's value", async () => {
		const d = deferred();
		let ctrl;
		const r = resource(0, (c) => {
			ctrl = c.controller();
			return d.promise;
		});
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		r.set(1, () => {
			throw "x";
		});
		expect(ctrl.signal.aborted).toBe(true);
		expect(r.is(ERROR)).toBe(true);
		await settle();
		expect(got).toEqual([0]);
		d.resolve(5);
		await settle();
		expect(got).toEqual([0]);
		expect(r.get()).toBe(0);
	});

	test("a waiter on a load or save that a newer async activation replaces waits for the newer one", async () => {
		const load = deferred();
		const save = deferred();
		const r = resource(0, () => load.promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		r.set(1, () => save.promise);
		const newer = deferred();
		r.set(2, () => newer.promise);
		load.resolve(50);
		save.resolve(10);
		await settle();
		expect(got).toEqual([]);
		newer.resolve(20);
		await settle();
		expect(got).toEqual([20]);
	});

	test("a spawn awaiting a load that is refreshed twice resumes once, with the last load", async () => {
		const ds = [];
		const r = resource(0, () => {
			const d = deferred();
			ds.push(d);
			return d.promise;
		});
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		r.refresh();
		r.refresh();
		ds[0].resolve(1);
		ds[1].resolve(2);
		await settle();
		expect(got).toEqual([]);
		ds[2].resolve(3);
		await settle();
		expect(got).toEqual([3]);
	});

	test("a spawn awaiting a resource resumes once per load, in order", async () => {
		const ds = [deferred(), deferred(), deferred()];
		let n = 0;
		const r = resource(0, () => ds[n++].promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		ds[0].resolve(1);
		await settle();
		r.refresh();
		ds[1].resolve(2);
		await settle();
		r.refresh();
		ds[2].resolve(3);
		await settle();
		expect(got).toEqual([1, 2, 3]);
	});

	test("a spawn awaiting a resource sees the loaded and saved values, never the optimistic guess", async () => {
		const load = deferred();
		const save = deferred();
		const todos = resource([], () => load.promise);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend(todos));
			});
		});
		load.resolve(["a"]);
		await settle();
		todos.set((l) => [...l, "b?"], async (c) => await c.suspend(save.promise));
		await settle();
		save.resolve(["a", "b"]);
		await settle();
		expect(got).toEqual([["a"], ["a", "b"]]);
	});

	test("a task deriving from a resource follows its load, a refresh and an optimistic save", async () => {
		const loads = [];
		const r = resource([], (c) => {
			const d = deferred();
			loads.push(d);
			return c.suspend(d.promise);
		});
		const seen = [];
		root((c) => {
			const shown = c.task(async (c) => (await c.suspend(r)).map((x) => x.toUpperCase()));
			c.effect((c) => {
				seen.push([c.val(shown), c.pending(shown)]);
			});
		});
		loads[0].resolve(["a"]);
		await settle();
		r.refresh();
		loads[1].resolve(["a", "b"]);
		await settle();
		const save = deferred();
		r.set((l) => [...l, "c"], () => save.promise);
		save.resolve();
		await settle();
		expect(seen).toEqual([
			[void 0, true],
			[["A"], false],
			[["A"], true],
			[["A", "B"], false],
			[["A", "B"], true],
			[["A", "B", "C"], false]
		]);
	});
});

describe("a node awaiting a resource that fails", () => {
	test("after a failed save, awaiting gives the fallback; after a failed load, it rejects with the Defect", async () => {
		const bad = resource(0, () => {
			throw "bad";
		});
		const saved = resource(1);
		saved.set(2, () => {
			throw "no";
		});
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend(saved));
				try {
					await c.suspend(bad);
				} catch (e) {
					got.push(e.error);
				}
			});
		});
		await settle();
		expect(got).toEqual([1, "bad"]);
	});

	test("callbacks: a failed save calls onResolve with the fallback, in flight or already failed", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		const failed = resource(0);
		failed.set(1, () => {
			throw new Error("x");
		});
		let t1;
		let t2;
		root((rt) => {
			t1 = rt.task((c) => c.suspend(r, (v) => "ok:" + v, () => "err"));
			t2 = rt.task((c) => c.suspend(failed, (v) => "ok:" + v, () => "err"));
		});
		expect(t2.get()).toBe("ok:0");
		d.reject(new Error("x"));
		await settle();
		expect(t1.get()).toBe("ok:0");
	});

	test("callbacks: a failed load calls onReject with the Defect", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const err = new Error("x");
		let t;
		root((rt) => {
			t = rt.task((c) => c.suspend(r, () => "ok", (e) => (e.error === err ? "rejected" : "other")));
		});
		d.reject(err);
		await settle();
		expect(t.get()).toBe("rejected");
	});

	test("a task awaiting a load that fails fails too; a refresh that succeeds recovers it", async () => {
		const ds = [];
		const r = resource(0, () => {
			const d = deferred();
			ds.push(d);
			return d.promise;
		});
		let t;
		root((rt) => {
			t = rt.task(async (c) => (await c.suspend(r)) + 1);
			rt.effect((c) => {
				c.rejected(t);
				c.pending(t);
			});
		});
		ds[0].reject(new Error("x"));
		await settle();
		expect(t.is(ERROR)).toBe(true);
		r.refresh();
		ds[1].resolve(10);
		await settle();
		expect(t.is(ERROR)).toBe(false);
		expect(t.get()).toBe(11);
	});

	test("a spawn with its own recover() takes the failed load, then re-runs with the refreshed value", async () => {
		const loads = [];
		const r = resource(0, () => {
			const d = deferred();
			loads.push(d);
			return d.promise;
		});
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				c.recover((err) => {
					got.push("failed: " + err.error);
				});
				got.push(await c.suspend(r));
			});
		});
		loads[0].reject("down");
		await settle();
		r.refresh();
		loads[1].resolve(7);
		await settle();
		expect(got).toEqual(["failed: down", 7]);
	});

	test("a waiter on a save that a refresh with a throwing loader replaces gets the Defect", async () => {
		let fail = false;
		const r = resource(0, () => {
			if (fail) {
				throw "load failed";
			}
		});
		const d = deferred();
		r.set(1, () => d.promise);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				c.recover((e) => {
					got.push(["err", e.error]);
				});
				got.push(["ok", await c.suspend(r)]);
			});
		});
		fail = true;
		r.refresh();
		await settle();
		expect(got).toEqual([["err", "load failed"]]);
	});
});

describe("awaiting arrays of resources", () => {
	test("an array await over two loading resources resumes once both settle, in order", async () => {
		const a = deferred();
		const b = deferred();
		const r1 = resource(0, () => a.promise);
		const r2 = resource(0, () => b.promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([r1, r2]));
		});
		b.resolve(2);
		await settle();
		expect(got).toEqual([]);
		a.resolve(1);
		await settle();
		expect(got).toEqual([[1, 2]]);
	});

	test("an array await over a failing save and a loading resource gets the fallback, not a Defect", async () => {
		const a = resource(1);
		const load = deferred();
		const b = resource(0, () => load.promise);
		const da = deferred();
		a.set(2, () => da.promise);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend([a, b]));
			});
		});
		da.reject("x");
		await settle();
		expect(got).toEqual([]);
		load.resolve(5);
		await settle();
		expect(got).toEqual([[1, 5]]);
	});

	test("an array await with a promise, its resource superseded by a save meanwhile, waits for the save", async () => {
		const l = deferred();
		const s = deferred();
		const p = deferred();
		const r = resource(0, () => l.promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([r, p.promise]));
		});
		r.set(1, () => s.promise);
		l.resolve(9);
		p.resolve("p");
		await settle();
		expect(got).toEqual([]);
		s.resolve(2);
		await settle();
		expect(got).toEqual([[2, "p"]]);
	});

	test("an array naming the same loading resource twice resumes once with both values, awaited or with a callback", async () => {
		const d1 = deferred();
		const r1 = resource(0, () => d1.promise);
		const awaited = [];
		c.spawn(async (c) => {
			awaited.push(await c.suspend([r1, r1]));
		});
		const d2 = deferred();
		const r2 = resource(0, () => d2.promise);
		const called = [];
		c.spawn((c) => {
			c.suspend([r2, r2], (vals) => {
				called.push(vals);
			});
		});
		d1.resolve(3);
		d2.resolve(3);
		await settle();
		expect(awaited).toEqual([[3, 3]]);
		expect(called).toEqual([[3, 3]]);
		r1.set(4);
		r2.set(4);
		await settle();
		expect(awaited).toEqual([[3, 3], [4, 4]]);
		expect(called).toEqual([[3, 3], [4, 4]]);
	});
});

describe("callback waiters", () => {
	test("a spawn re-run three times while waiting on a save calls only the last run's callback", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		const s = signal(0);
		const calls = [];
		c.spawn((c) => {
			const n = c.val(s);
			c.suspend(r, (v) => {
				calls.push([n, v]);
			});
		});
		c.set(s, 1);
		c.set(s, 2);
		c.set(s, 3);
		d.resolve(5);
		await settle();
		expect(calls).toEqual([[3, 5]]);
	});

	test("a task waiting on a resource through callbacks follows its saves", async () => {
		const r = resource(1);
		let t;
		root((rt) => {
			t = rt.task((c) => c.suspend(r, (v) => v * 10));
			rt.effect((c) => {
				c.val(t);
			});
		});
		expect(t.get()).toBe(10);
		const d = deferred();
		r.set(2, () => d.promise);
		expect(t.is(LOADING)).toBe(true);
		d.resolve(3);
		await settle();
		expect(t.get()).toBe(30);
		expect(t.is(LOADING)).toBe(false);
		r.set(5);
		expect(t.get()).toBe(50);
	});

	test("a callback reading a compute over the resource sees the settled value", async () => {
		const d = deferred();
		const r = resource(1, () => d.promise);
		let inCallback;
		root((c) => {
			const doubled = c.compute((c) => c.val(r) * 2);
			c.spawn((c) => {
				c.suspend(r, () => {
					inCallback = c.val(doubled);
				});
			});
		});
		d.resolve(5);
		await settle();
		expect(inCallback).toBe(10);
	});

	test("a waiter whose callback starts a save on the resource resumes again only when that settles", async () => {
		const d = deferred();
		const s = deferred();
		const r = resource(0, () => d.promise);
		const got = [];
		let saved = false;
		c.spawn((c) => {
			c.suspend(r, (v) => {
				got.push(v);
				if (!saved) {
					saved = true;
					c.set(r, v + 1, () => s.promise);
				}
			});
		});
		d.resolve(1);
		await settle();
		expect(got).toEqual([1]);
		expect(r.is(LOADING)).toBe(true);
		s.resolve(5);
		await settle();
		expect(got[got.length - 1]).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a waiter whose callback refreshes the resource resumes again with the new load", async () => {
		const ds = [deferred(), deferred()];
		let n = 0;
		const r = resource(0, () => ds[n++].promise);
		const calls = [];
		c.spawn((c) => {
			c.suspend(r, (v) => {
				calls.push(v);
				if (v === 1) {
					r.refresh();
				}
			});
		});
		ds[0].resolve(1);
		await settle();
		expect(r.is(LOADING)).toBe(true);
		ds[1].resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		expect(calls[0]).toBe(1);
		expect(calls[calls.length - 1]).toBe(2);
	});

	test("a save resolved from one waiter's callback while the others are being resumed settles", async () => {
		const l = deferred();
		const r = resource(0, () => l.promise);
		const other = resource(0);
		let resO;
		other.set(1, (c) => {
			c.suspend((res) => {
				resO = res;
			});
		});
		const log = [];
		c.spawn((c) => {
			c.suspend(r, (v) => {
				resO(v * 100);
				log.push(["a", v]);
			});
		});
		c.spawn((c) => {
			c.suspend(r, (v) => {
				log.push(["b", v]);
			});
		});
		l.resolve(2);
		await settle();
		expect(other.get()).toBe(200);
		expect(other.is(LOADING)).toBe(false);
		expect(log).toEqual([["a", 2], ["b", 2]]);
	});

	test("a spawn that waits on a save through a callback, then resolves the save in its own fn", () => {
		const r = resource(0);
		let resA;
		r.set(1, (c) => {
			c.suspend((res) => {
				resA = res;
			});
		});
		const calls = [];
		c.spawn((c) => {
			c.suspend(r, (v) => {
				calls.push(v);
			});
			resA(5);
		});
		expect(calls).toEqual([5]);
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a callback load resolved in a batch settles in queue order: its waiter sees writes queued before it", () => {
		const resolvers = [];
		const r = resource(0, (c) => {
			c.suspend((a) => {
				resolvers.push(a);
			});
		});
		const got = [];
		const s = signal(0);
		c.spawn((c) => {
			c.suspend(r, (v) => {
				got.push([v, s.get()]);
			});
		});
		batch(() => {
			resolvers[0](3);
			c.set(s, 1);
		});
		r.refresh();
		batch(() => {
			c.set(s, 2);
			resolvers[1](4);
		});
		expect(got).toEqual([[3, 0], [4, 2]]);
	});

	test("a waiter's callback that throws: the write still lands, other waiters resume, and the write throws", () => {
		let res;
		const make = () => {
			const r = resource(0, (c) => {
				c.suspend((a) => {
					res = a;
				});
			});
			const got = [];
			root((rt) => {
				rt.spawn((c) => {
					c.suspend(r, () => {
						throw new Error("cb");
					});
				});
				rt.spawn((c) => {
					c.suspend(r, (v) => {
						got.push(v);
					});
				});
			});
			return { r, got };
		};
		const idle = make();
		expect(() => idle.r.set(5)).toThrow();
		expect(idle.got).toEqual([5]);
		expect(idle.r.get()).toBe(5);
		expect(idle.r.is(LOADING)).toBe(false);
		res(9);
		expect(idle.r.get()).toBe(5);
		const batched = make();
		expect(() => batch(() => batched.r.set(5))).toThrow();
		expect(batched.got).toEqual([5]);
	});
});

describe("a settle delivered to a callback waiter continues its run", () => {
	/**
	 * A callback continues the run: a c.suspend() made inside a callback is
	 * the run's next step. A settle at idle is a transaction, so a write in
	 * the step callback is queued until the callback returns and the next
	 * step has run, whichever way the resource settled.
	 */
	test("however the resource settles at idle, a write in the callback waits for the run's next step", async () => {
		const ways = {
			"a load's promise": () => {
				const d = deferred();
				return [resource(0, () => d.promise), () => d.resolve(1)];
			},
			"an async save's promise": () => {
				const d = deferred();
				const r = resource(0);
				r.set(1, () => d.promise);
				return [r, () => d.resolve(2)];
			},
			"an async save that fails": () => {
				const d = deferred();
				const r = resource(0);
				r.set(1, () => d.promise);
				return [r, () => d.reject(new Error("x"))];
			},
			"a callback save resolved later": () => {
				let res;
				const r = resource(0);
				r.set(1, (c) => {
					c.suspend((resolve) => {
						res = resolve;
					});
				});
				return [r, () => res(2)];
			},
			"a plain write that ends a load": () => {
				const r = resource(0, () => new Promise(() => {}));
				return [r, () => r.set(5)];
			},
			"a sync save that ends a load": () => {
				const r = resource(0, () => new Promise(() => {}));
				return [r, () => r.set(() => 5)];
			},
			"a sync refresh that ends a load": () => {
				let n = 0;
				const r = resource(0, () => (n++ === 0 ? new Promise(() => {}) : 5));
				return [r, () => r.refresh()];
			}
		};
		for (const name in ways) {
			const [r, end] = ways[name]();
			const log = [];
			const s = signal(0);
			c.spawn((c) => {
				const v = c.val(s);
				log.push(["run", v]);
				if (v > 0) {
					return;
				}
				c.suspend(r, () => {
					c.set(s, 1);
					return c.suspend(1, () => {
						log.push(["step2 of run", v]);
					});
				});
			});
			end();
			await settle();
			expect([name, log]).toEqual([name, [["run", 0], ["step2 of run", 0], ["run", 1]]]);
		}
	});
});

describe("nodes that write a resource and then await it", () => {
	test("a spawn that starts a save at idle and awaits it resumes once with the answer, without re-running", async () => {
		const r = resource(0);
		const d = deferred();
		const log = [];
		c.spawn(async (c) => {
			log.push("run");
			await c.suspend(Promise.resolve());
			c.set(r, 1, () => d.promise);
			const v = await c.suspend(r);
			log.push(v);
		});
		await settle();
		d.resolve(5);
		await settle();
		expect(log).toEqual(["run", 5]);
	});

	test("a spawn that reads, writes and awaits a loading resource resumes once with its own write", async () => {
		let ctrl;
		const r = resource(0, (c) => {
			ctrl = c.controller();
			return new Promise(() => {});
		});
		const got = [];
		let runs = 0;
		root((c) => {
			c.spawn(async (c) => {
				runs++;
				c.val(r);
				if (runs === 1) {
					c.set(r, 5);
				}
				got.push(await c.suspend(r));
			});
		});
		await settle();
		expect(got).toEqual([5]);
		expect(runs).toBe(1);
		expect(ctrl.signal.aborted).toBe(true);
	});
});

describe("re-runs and disposal of waiters", () => {
	test("a spawn re-run or disposed before `await c.suspend(settledResource)` resumes never resumes the old run", async () => {
		const r = resource(0);
		const log = [];
		let run = 0;
		const app = root((c) => {
			c.spawn(async (c) => {
				const me = ++run;
				const v = await c.suspend(r);
				log.push(me + ":" + v);
			});
		});
		r.set(1);
		r.set(2);
		await settle();
		expect(log).toEqual(["3:2"]);
		r.set(3);
		app.dispose();
		await settle();
		expect(log).toEqual(["3:2"]);
	});

	test("a task re-run before `await c.suspend(settledResource)` resumes: only the new run settles it", async () => {
		const r = resource(10);
		const k = signal(1);
		const ran = [];
		let t;
		root((c) => {
			t = c.task(async (c) => {
				const n = c.val(k);
				const v = await c.suspend(r);
				ran.push(n);
				return n * 100 + v;
			});
			c.effect((c) => {
				c.val(t);
			});
		});
		c.set(k, 2);
		await settle();
		expect(ran).toEqual([2]);
		expect(t.get()).toBe(210);
	});

	test("a task disposed while waiting doesn't run when the load settles; the resource still settles", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		let runs = 0;
		const rt = root((rt) => {
			rt.task(async (c) => {
				await c.suspend(r);
				runs++;
			});
		});
		rt.dispose();
		d.resolve(1);
		await settle();
		expect(runs).toBe(0);
		expect(r.get()).toBe(1);
	});

	test("a waiter disposed in the same batch as the write that would resume it isn't resumed", async () => {
		const r = resource(0, () => new Promise(() => {}));
		let resumed = 0;
		const app = root((c) => {
			c.spawn((c) => {
				c.suspend(r, () => {
					resumed++;
				});
			});
		});
		batch(() => {
			app.dispose();
			r.set(5);
		});
		await settle();
		expect(resumed).toBe(0);
		expect(r.get()).toBe(5);
	});

	test("a stable spawn that awaits a loading resource on its first run tracks it, and what it reads after", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const s = signal("a");
		const got = [];
		c.spawn(async (c) => {
			const v = await c.suspend(r);
			got.push(v + c.val(s));
		}, STABLE);
		d.resolve(1);
		await settle();
		expect(got).toEqual(["1a"]);
		r.set(2);
		await settle();
		expect(got).toEqual(["1a", "2a"]);
		c.set(s, "b");
		await settle();
		expect(got).toEqual(["1a", "2a", "2b"]);
	});

	test("a stable spawn re-run before the resource settles resumes once, and is subscribed once", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const s = signal(0);
		const got = [];
		c.spawn(async (c) => {
			const n = c.val(s);
			const v = await c.suspend(r);
			got.push([n, v]);
		}, STABLE);
		c.set(s, 1);
		d.resolve(5);
		await settle();
		expect(got).toEqual([[1, 5]]);
		r.set(6);
		await settle();
		expect(got).toEqual([[1, 5], [1, 6]]);
	});
});

describe("c.defer() on a resource", () => {
	test("a task re-runs when a resource it deferred changed while it waited", async () => {
		const p = deferred();
		const r = resource(1);
		let runs = 0;
		const t = c.task(async (c) => {
			runs++;
			const v = c.defer(r);
			await c.suspend(runs === 1 ? p.promise : Promise.resolve());
			return v;
		});
		c.effect((c) => {
			c.val(t);
		});
		r.set(2);
		expect(runs).toBe(1);
		p.resolve();
		await settle();
		expect(runs).toBe(2);
		expect(t.get()).toBe(2);
	});

	test("a task doesn't re-run when a resource it deferred only started loading meanwhile", async () => {
		const p = deferred();
		const r = resource(1, () => new Promise(() => {}), DEFER);
		let runs = 0;
		const t = c.task(async (c) => {
			runs++;
			const v = c.defer(r);
			await c.suspend(p.promise);
			return v;
		});
		c.effect((c) => {
			c.val(t);
		});
		r.refresh();
		p.resolve();
		await settle();
		expect(runs).toBe(1);
		expect(t.get()).toBe(1);
	});
});

describeSrc("waiter lists", () => {
	const waiters = (r) => (r._chan === null || r._chan._waiters === null ? 0 : r._chan._waiters.length);

	test("a spawn re-run many times while waiting keeps one waiter entry: awaited, through callbacks, or in an array", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		const s = signal(0);
		c.spawn((c) => {
			c.val(s);
			c.suspend(r, () => {});
		});
		c.spawn(async (c) => {
			c.val(s);
			await c.suspend(r);
		});
		c.spawn(async (c) => {
			c.val(s);
			await c.suspend([r, 1]);
		});
		const three = waiters(r);
		for (let i = 1; i <= 50; i++) {
			c.set(s, i);
		}
		expect(waiters(r)).toBe(three);
		d.resolve(2);
		await settle();
		expect(waiters(r)).toBe(0);
	});

	test("waiters are unlisted when they resume: by a plain write, a revert, or a settle", async () => {
		for (const end of ["write", "revert", "settle"]) {
			const d = deferred();
			const r = resource(0, () => new Promise(() => {}));
			r.set(1, () => d.promise);
			root((rt) => {
				rt.spawn(async (c) => {
					await c.suspend(r);
				});
				rt.task((c) => c.suspend(r, (v) => v));
			});
			expect(waiters(r)).toBeGreaterThan(0);
			if (end === "write") {
				r.set(2);
			} else if (end === "revert") {
				d.reject(new Error("x"));
			} else {
				d.resolve(2);
			}
			await settle();
			expect([end, waiters(r)]).toEqual([end, 0]);
		}
	});

	test("disposed waiters and readers are unlisted at once, and never run when the resource settles", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		let ran = 0;
		const apps = [];
		for (let i = 0; i < 5; i++) {
			apps.push(root((c) => {
				c.spawn(async (c) => {
					await c.suspend(r);
					ran++;
				});
				c.spawn((c) => {
					c.suspend(r, () => {
						ran++;
					});
				});
				c.task(async (c) => await c.suspend(r));
				c.effect((c) => {
					c.val(r);
				});
			}));
		}
		for (const app of apps) {
			app.dispose();
		}
		expect(waiters(r)).toBe(0);
		d.resolve(1);
		await settle();
		expect(ran).toBe(0);
		expect(r._sub1).toBe(null);
		expect(r._subs === null || r._subs.length === 0).toBe(true);
	});
});
