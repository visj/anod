import { describe, describeSrc, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR, DEFER, STABLE, PANIC } from "#anod";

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

/** A thenable that rejects at once, inside then(). */
function syncRejecting(err) {
	return { then(_, rej) { rej(err); } };
}

describe("resource loader", () => {
	test("loads at creation: the seed while loading, then what it returns", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		expect(r.get()).toBe(0);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(5);
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a sync loader sets the value at once", () => {
		const r = resource(0, () => 3);
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("refresh() runs the loader again, and readers see it load", async () => {
		let server = 1;
		const r = resource(0, async (c) => await c.suspend(Promise.resolve(server)));
		const seen = [];
		c.effect((c) => {
			const v = c.val(r);
			seen.push(c.pending() ? "loading" : v);
		});
		await settle();
		server = 2;
		r.refresh();
		await settle();
		expect(seen).toEqual(["loading", 1, "loading", 2]);
	});

	test("refresh() aborts the load it replaces, and drops its result", async () => {
		const aborted = [];
		const requests = [];
		const r = resource(0, (c) => {
			const n = requests.length + 1;
			const d = deferred();
			requests.push(d);
			c.controller().signal.addEventListener("abort", () => aborted.push(n));
			return c.suspend(d.promise);
		});
		r.refresh();
		requests[0].resolve(1);
		requests[1].resolve(2);
		await settle();
		expect(aborted).toEqual([1]);
		expect(r.get()).toBe(2);
	});

	test("a save aborts the load in flight", async () => {
		const aborted = [];
		const load = deferred();
		const r = resource(["a"], (c) => {
			c.controller().signal.addEventListener("abort", () => aborted.push("load"));
			return c.suspend(load.promise);
		});
		r.set((list) => [...list, "b"], async () => ["a", "b"]);
		load.resolve(["a"]);
		await settle();
		expect(aborted).toEqual(["load"]);
		expect(r.get()).toEqual(["a", "b"]);
	});

	test("refresh() on a resource without a loader is ignored", () => {
		const r = resource(1);
		r.refresh();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a failed load is an error: reading throws, and a refresh recovers", async () => {
		let fail = true;
		const r = resource(0, async (c) => {
			await c.suspend(tick());
			if (fail) {
				throw new Error("down");
			}
			return 7;
		});
		await settle();
		expect(r.is(ERROR)).toBe(true);
		expect(() => c.effect((c) => c.val(r))).toThrow();
		fail = false;
		r.refresh();
		await settle();
		expect(r.is(ERROR)).toBe(false);
		expect(r.get()).toBe(7);
	});

	test("after a failed load, a loader that returns nothing keeps the server's value", () => {
		let fail = true;
		let prev;
		const r = resource(1, (c, current) => {
			prev = current;
			if (fail) {
				throw new Error("down");
			}
		});
		expect(r.is(ERROR)).toBe(true);
		fail = false;
		r.refresh();
		expect(prev).toBe(1);
		expect(r.is(ERROR)).toBe(false);
		expect(r.get()).toBe(1);
	});

	test("after a failed load, a save that returns nothing confirms the server's value", async () => {
		const r = resource(1, () => { throw new Error("down"); });
		let prev;
		r.set(async (c, current) => {
			prev = current;
		});
		await settle();
		expect(prev).toBe(1);
		expect(r.is(ERROR)).toBe(false);
		expect(r.get()).toBe(1);
	});

	test("refresh() in a batch loads when the batch ends", () => {
		let runs = 0;
		const r = resource(0, () => ++runs);
		batch(() => {
			r.refresh();
			expect(runs).toBe(1);
		});
		expect(runs).toBe(2);
		expect(r.get()).toBe(2);
	});

	test("a resource made in a root loads, and its readers see it loading", async () => {
		const seen = [];
		root((r) => {
			const data = resource(0, async (c) => await c.suspend(Promise.resolve(1)));
			r.effect((c) => {
				const v = c.val(data);
				seen.push(c.pending(data) ? "loading" : v);
			});
		});
		await settle();
		expect(seen[seen.length - 1]).toBe(1);
		expect(seen).toContain("loading");
	});

	test("false in place of a loader is ignored: a resource is never mutable", () => {
		const obj = { n: 1 };
		const r = resource(obj, false);
		expect(r.set(obj)).toBe(false);
	});
});

describe("resource loader: context and activations", () => {
	test("the loader gets the resource as its context and the current value as prev", () => {
		let ctx;
		const prevs = [];
		const r = resource(1, (c, prev) => {
			ctx = c;
			prevs.push(prev);
			return prev + 1;
		});
		expect(ctx).toBe(r);
		r.refresh();
		r.refresh();
		expect(prevs).toEqual([1, 2, 3]);
		expect(r.get()).toBe(4);
	});

	test("a loader doesn't track: a signal or compute it reads with get() doesn't re-run it", () => {
		const s = signal(1);
		let calls = 0;
		let doubled;
		root((c) => {
			doubled = c.compute((c) => c.val(s) * 2);
		});
		const r = resource(0, () => {
			calls++;
			return s.get() + doubled.get();
		});
		expect(r.get()).toBe(3);
		c.set(s, 2);
		expect(calls).toBe(1);
		expect(r.get()).toBe(3);
		r.refresh();
		expect(r.get()).toBe(6);
	});

	test("c.controller() is one controller per load; a refresh aborts the old load's only", () => {
		const ctrls = [];
		const r = resource(0, (c) => {
			ctrls.push(c.controller(), c.controller());
			return new Promise(() => {});
		});
		r.refresh();
		expect(ctrls[0]).toBe(ctrls[1]);
		expect(ctrls[2]).toBe(ctrls[3]);
		expect(ctrls[2]).not.toBe(ctrls[0]);
		expect(ctrls[0].signal.aborted).toBe(true);
		expect(ctrls[2].signal.aborted).toBe(false);
	});

	test("a controller the loader aborted itself is replaced, and the replacement is aborted by a refresh", () => {
		let first;
		let second;
		let n = 0;
		const r = resource(0, (c) => {
			if (++n === 1) {
				first = c.controller();
				first.abort();
				second = c.controller();
				return new Promise(() => {});
			}
			return 1;
		});
		expect(second).not.toBe(first);
		expect(second.signal.aborted).toBe(false);
		r.refresh();
		expect(second.signal.aborted).toBe(true);
		expect(r.get()).toBe(1);
	});

	test("c.version() in a loader is r.version() while the load is current; a plain write during the load moves it on", async () => {
		let inner;
		let after;
		const d = deferred();
		const r = resource(0, async (c) => {
			inner = c.version();
			await c.suspend(d.promise);
			after = c.version();
			return 1;
		});
		expect(inner).toBe(r.version());
		d.resolve();
		await settle();
		expect(after).toBe(inner);
		expect(r.version()).toBe(inner);
		const seen = [];
		const r2 = resource(0, async (c) => {
			const v = c.version();
			await tick();
			await tick();
			seen.push(c.version() === v);
			return 1;
		});
		r2.set(2);
		await settle();
		expect(seen).toEqual([false]);
		expect(r2.get()).toBe(2);
	});

	test("version() advances once per load, save and plain write, queued in a batch too; notify() and a loaderless refresh() don't", () => {
		const r = resource(0, () => 1, DEFER);
		const v0 = r.version();
		r.refresh();
		r.set(3);
		r.set(4, () => {});
		expect(r.version()).toBe(v0 + 3);
		batch(() => {
			r.set(1);
			r.refresh();
			r.set(2, () => 3);
			r.set(() => 4);
		});
		expect(r.version()).toBe(v0 + 7);
		expect(r.get()).toBe(4);
		const plain = resource(0);
		const v = plain.version();
		plain.refresh();
		plain.notify();
		expect(plain.version()).toBe(v);
	});

	test("an older load answering after the newer one settled is dropped, a rejection too", async () => {
		for (const late of ["resolve", "reject"]) {
			const ds = [deferred(), deferred()];
			let n = 0;
			const r = resource(0, () => ds[n++].promise);
			r.refresh();
			ds[1].resolve(2);
			await settle();
			if (late === "resolve") {
				ds[0].resolve(1);
			} else {
				ds[0].reject(new Error("old"));
			}
			await settle();
			expect(r.get()).toBe(2);
			expect(r.is(LOADING)).toBe(false);
			expect(r.is(ERROR)).toBe(false);
		}
	});

	test("two refreshes in one batch: both loads start, the first is aborted, the second wins", async () => {
		const loads = [];
		const r = resource(0, (c) => {
			const d = deferred();
			loads.push({ d, ctrl: c.controller() });
			return d.promise;
		}, DEFER);
		batch(() => {
			r.refresh();
			r.refresh();
		});
		expect(loads.length).toBe(2);
		expect(loads[0].ctrl.signal.aborted).toBe(true);
		loads[1].d.resolve(2);
		loads[0].d.resolve(1);
		await settle();
		expect(r.get()).toBe(2);
	});

	test("a refresh while already loading doesn't tell readers again", () => {
		const r = resource(0, () => new Promise(() => {}));
		let runs = 0;
		c.effect((c) => {
			c.pending(r);
			runs++;
		});
		r.refresh();
		r.refresh();
		expect(runs).toBe(1);
	});

	test("equal answers: an async save and an async refresh run readers for the loading flip; a sync refresh runs none", async () => {
		let mode = "async";
		const r = resource(1, () => (mode === "async" ? Promise.resolve(1) : 1), DEFER);
		let runs = 0;
		root((c) => {
			c.effect((c) => {
				c.val(r);
				runs++;
			});
		});
		r.set(1, async () => 1);
		await settle();
		expect(runs).toBe(3);
		r.refresh();
		await settle();
		expect(runs).toBe(5);
		mode = "sync";
		r.refresh();
		expect(runs).toBe(5);
	});
});

describe("resource loader: re-entrant loaders", () => {
	test("a loader that calls refresh() on itself: the queued second load wins", () => {
		let n = 0;
		const r = resource(0, (c) => {
			n++;
			if (n === 1) {
				c.refresh();
				return new Promise(() => {});
			}
			return 7;
		});
		expect(n).toBe(2);
		expect(r.get()).toBe(7);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a loader that starts a save on itself: the save runs after the load, aborts it, and is newest", async () => {
		const l = deferred();
		const s = deferred();
		let ctrl;
		const r = resource(0, (c) => {
			ctrl = c.controller();
			c.set(1, () => s.promise);
			return l.promise;
		});
		expect(ctrl.signal.aborted).toBe(true);
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		l.resolve(50);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		s.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a loader that writes another signal: readers see the load and the write together", () => {
		const other = signal(0);
		const r = resource(0, () => {
			c.set(other, 1);
			return 5;
		}, DEFER);
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(r), c.val(other)]);
		});
		r.refresh();
		expect(seen).toEqual([[0, 0], [5, 1]]);
	});

	test("a loader that writes the resource is superseded by its own write: what it returns, throws or resolves later is dropped", async () => {
		const forms = {
			"a value": () => 9,
			"a throw": () => {
				throw new Error("late");
			},
			"a promise that resolves": () => Promise.resolve(9),
			"a promise that rejects": () => Promise.reject(new Error("late")),
			"a callback resolved later": (c) => {
				c.suspend((res) => setTimeout(() => res(9), 0));
			}
		};
		for (const name in forms) {
			let r;
			r = resource(0, (c) => {
				r.set(5);
				return forms[name](c);
			}, DEFER);
			r.refresh();
			expect([name, r.get(), r.is(LOADING)]).toEqual([name, 5, false]);
			await new Promise((ok) => setTimeout(ok, 5));
			expect([name, r.get(), r.is(LOADING), r.is(ERROR)]).toEqual([name, 5, false, false]);
		}
	});

	test("a spawn awaiting a resource whose loader wrote it, then returned a promise, resumes with the write", async () => {
		const d = deferred();
		let r;
		r = resource(0, () => {
			r.set(5);
			return d.promise;
		}, DEFER);
		r.refresh();
		let got = "none";
		c.spawn(async (c) => {
			got = await c.suspend(r);
		});
		d.resolve(9);
		await settle();
		expect(got).toBe(5);
	});

	test("an async loader that writes the resource after an await: the write wins, its return is dropped", async () => {
		const d = deferred();
		const r = resource(0, async (c) => {
			await c.suspend(d.promise);
			c.set(3);
			return 4;
		});
		d.resolve();
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a loader that resolves through a callback, then starts a save: the save settles the value, and the next refresh settles too", async () => {
		let n = 0;
		const d = deferred();
		const r = resource(0, (c) => {
			if (n++ === 0) {
				c.suspend((res) => res("stale"));
				r.set(1, () => d.promise);
				return;
			}
			c.suspend((res) => res("fresh"));
		}, DEFER);
		r.refresh();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		r.refresh();
		expect(r.get()).toBe("fresh");
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("resource loader: superseded by a plain write", () => {
	test("a plain write aborts the load's controller and drops its continuation", async () => {
		const d = deferred();
		let aborted = false;
		let after = false;
		const r = resource(0, async (c) => {
			c.controller().signal.addEventListener("abort", () => {
				aborted = true;
			});
			const v = await c.suspend(d.promise);
			after = true;
			return v;
		});
		r.set(3);
		expect(aborted).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(7);
		await settle();
		expect(after).toBe(false);
		expect(r.get()).toBe(3);
	});

	test("a plain write equal to the value while loading ends loading and runs readers", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(r), c.pending(r)]);
		});
		r.set(0);
		expect(r.is(LOADING)).toBe(false);
		expect(seen).toEqual([[0, true], [0, false]]);
		d.resolve(1);
		await settle();
		expect(r.get()).toBe(0);
		expect(seen.length).toBe(2);
	});

	test("a load's late rejection after a plain write is dropped", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		r.set(5);
		d.reject("late");
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(ERROR)).toBe(false);
	});

	test("in a batch, the load in flight is aborted only when the batch ends", () => {
		let ctrl;
		const r = resource(0, (c) => {
			ctrl = c.controller();
			return new Promise(() => {});
		});
		batch(() => {
			r.set(3);
			expect(ctrl.signal.aborted).toBe(false);
			expect(r.is(LOADING)).toBe(true);
		});
		expect(ctrl.signal.aborted).toBe(true);
		expect(r.is(LOADING)).toBe(false);
	});

	test("an abort listener's write to the resource comes after the write that aborted, and wins", () => {
		for (const batched of [false, true]) {
			let n = 0;
			let r;
			r = resource(0, (c) => {
				if (n++ === 0) {
					return 0;
				}
				c.controller().signal.addEventListener("abort", () => r.set(9));
				return new Promise(() => {});
			});
			r.refresh();
			if (batched) {
				batch(() => {
					r.set(5);
				});
			} else {
				r.set(5);
			}
			expect([batched, r.get()]).toEqual([batched, 9]);
		}
	});

	test("an abort listener's write to a signal lands with the write that aborted: readers never see one without the other", () => {
		const s = signal(0);
		let n = 0;
		const r = resource(0, (lc) => {
			if (n++ === 0) {
				return 0;
			}
			lc.controller().signal.addEventListener("abort", () => c.set(s, 1));
			return new Promise(() => {});
		});
		r.refresh();
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(r), c.pending(r), c.val(s)]);
		});
		const mark = seen.length;
		r.set(5);
		expect(seen.slice(mark)).toEqual([[5, false, 1]]);
	});

	test("a save an abort listener starts is newest, so the resource stays loading for it", () => {
		const d = deferred();
		let n = 0;
		let r;
		r = resource(0, (c) => {
			if (n++ === 0) {
				return 0;
			}
			c.controller().signal.addEventListener("abort", () => r.set(7, () => d.promise));
			return new Promise(() => {});
		});
		r.refresh();
		r.set(5);
		expect(r.get()).toBe(7);
		expect(r.is(LOADING)).toBe(true);
	});
});

describe("resource loader: the callback form", () => {
	test("resolved inside the loader it settles at once; rejected inside, the load fails", () => {
		const ok = resource(0, (c) => {
			c.suspend((resolve) => resolve(4));
		});
		expect(ok.get()).toBe(4);
		expect(ok.is(LOADING)).toBe(false);
		const bad = resource(0, (c) => {
			c.suspend((_, reject) => reject("bad"));
		});
		expect(bad.is(ERROR)).toBe(true);
		expect(bad.is(LOADING)).toBe(false);
	});

	test("resolved later it settles; a refresh or a plain write drops the old load's resolve and reject, and aborts it", async () => {
		const loads = [];
		const r = resource(0, (c) => {
			const load = { ctrl: c.controller() };
			c.suspend((res, rej) => {
				load.res = res;
				load.rej = rej;
			});
			loads.push(load);
		});
		expect(r.is(LOADING)).toBe(true);
		loads[0].res(1);
		expect(r.get()).toBe(1);
		r.refresh();
		r.refresh();
		expect(loads[1].ctrl.signal.aborted).toBe(true);
		loads[1].res(5);
		loads[1].rej(new Error("stale"));
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		r.set(3);
		expect(loads[2].ctrl.signal.aborted).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		loads[2].res(9);
		await settle();
		expect(r.get()).toBe(3);
		r.refresh();
		loads[3].res(4);
		expect(r.get()).toBe(4);
		expect(r.is(ERROR)).toBe(false);
	});

	test("the first of resolve and reject wins", async () => {
		let res;
		let rej;
		const r = resource(0, (c) => {
			c.suspend((a, b) => {
				res = a;
				rej = b;
			});
		});
		res(1);
		rej(new Error("late"));
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a loader that throws after suspending, or suspends twice, fails: a later resolve doesn't settle it", async () => {
		const forms = {
			"throws": (c) => {
				throw new Error("boom");
			},
			"suspends twice": (c) => {
				c.suspend(() => {});
			}
		};
		for (const name in forms) {
			const resolvers = [];
			let fail = true;
			const r = resource(0, (c) => {
				c.suspend((resolve) => {
					resolvers.push(resolve);
				});
				if (fail) {
					forms[name](c);
				}
			});
			expect([name, r.is(ERROR)]).toEqual([name, true]);
			resolvers[0](5);
			await settle();
			let err = null;
			let thrown = null;
			c.effect((c) => {
				err = c.rejected(r);
				try {
					c.val(r);
				} catch (e) {
					thrown = e;
				}
			});
			expect([name, r.is(ERROR), r.is(LOADING)]).toEqual([name, true, false]);
			expect(err).not.toBe(5);
			expect(thrown).toBe(err);
			if (name === "throws") {
				expect(err.error.message).toBe("boom");
			}
			fail = false;
			r.refresh();
			resolvers[1](4);
			expect([name, r.get(), r.is(ERROR)]).toEqual([name, 4, false]);
		}
	});

	test("a callback setup that throws fails the load", () => {
		const r = resource(0, (c) => {
			c.suspend(() => {
				throw "setup";
			});
		});
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		expect(r.get().error).toBe("setup");
	});

	test("a loader that suspends with callbacks and returns a promise fails with a PANIC; the callback no longer counts", async () => {
		let res = null;
		const r = resource(0, async (c) => {
			c.suspend((a) => {
				res = a;
			});
			return 7;
		});
		await settle();
		expect(r.is(ERROR)).toBe(true);
		expect(r.get().type).toBe(PANIC);
		res(5);
		await settle();
		expect(r.is(ERROR)).toBe(true);
	});

	test("a callback suspend after an await throws, and fails the load", async () => {
		let threw = null;
		let res = null;
		const r = resource(0, async (c) => {
			await c.suspend(tick());
			try {
				c.suspend((a) => {
					res = a;
				});
			} catch (e) {
				threw = e;
				throw e;
			}
		});
		await settle();
		expect(threw).not.toBe(null);
		expect(res).toBe(null);
		expect(r.is(ERROR)).toBe(true);
	});

	test("a superseded loader's callback suspend after an await throws, and doesn't leak into the next load", async () => {
		const gate = deferred();
		let mode = 1;
		let threw = null;
		let resolveLater;
		const r = resource(0, (c) => {
			if (mode === 1) {
				return (async () => {
					await gate.promise;
					try {
						c.suspend((res) => res(99));
					} catch (e) {
						threw = e;
					}
					return 1;
				})();
			}
			c.suspend((res) => {
				resolveLater = res;
			});
		});
		r.set(5);
		gate.resolve();
		await settle();
		expect(r.get()).toBe(5);
		expect(threw).not.toBe(null);
		mode = 2;
		r.refresh();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(true);
		resolveLater(7);
		await settle();
		expect(r.get()).toBe(7);
	});

	test("a callback resolved from inside a reader's run settles after the run, in the same flush", () => {
		let resolveIt = null;
		const r = resource(0, (c) => {
			c.suspend((res) => {
				resolveIt = res;
			});
		}, DEFER);
		const seen = [];
		const inRun = [];
		root((c) => {
			c.effect((c) => {
				const v = c.val(r);
				const l = c.pending(r);
				seen.push([v, l]);
				if (l && resolveIt !== null) {
					const f = resolveIt;
					resolveIt = null;
					f(7);
					inRun.push([r.get(), r.is(LOADING)]);
				}
			});
		});
		r.refresh();
		expect(inRun).toEqual([[0, true]]);
		expect(seen).toEqual([[0, false], [0, true], [7, false]]);
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("resource loader: thenables", () => {
	test("a thenable that answers inside then() settles at once: at creation, on refresh, in a batch, from an effect", () => {
		let n = 0;
		const r = resource(0, () => syncThenable(++n));
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(false);
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(r), c.pending(r)]);
		});
		r.refresh();
		expect(seen).toEqual([[1, false], [2, false]]);
		batch(() => {
			r.refresh();
		});
		expect(r.get()).toBe(3);
		const go = signal(false);
		c.effect((c) => {
			if (c.val(go)) {
				r.refresh();
			}
		});
		c.set(go, true);
		expect(r.get()).toBe(4);
		expect(r.is(LOADING)).toBe(false);
		let inBatch;
		batch(() => {
			inBatch = resource(0, () => syncThenable(5));
		});
		expect(inBatch.get()).toBe(5);
		expect(inBatch.is(LOADING)).toBe(false);
	});

	test("a thenable that rejects inside then() fails the load at once, and the server's value is kept", () => {
		let n = 0;
		const r = resource(0, () => (++n === 1 ? 1 : syncRejecting(new Error("x" + n))));
		const seen = [];
		c.effect((c) => {
			const err = c.rejected(r);
			seen.push([err === null ? c.val(r) : "E", c.pending(r)]);
		});
		r.refresh();
		expect(seen).toEqual([[1, false], ["E", false]]);
		r.refresh();
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		r.set(9, () => {
			throw new Error("save");
		});
		expect(r.get()).toBe(1);
	});

	test("a save whose thenable answers inside then() settles at once, and a later async save works", async () => {
		const r = resource(0);
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(r), c.pending(r)]);
		});
		r.set(1, () => syncThenable(2));
		expect(seen).toEqual([[0, false], [2, false]]);
		const d = deferred();
		r.set(3, () => d.promise);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(4);
		await settle();
		expect(r.get()).toBe(4);
		expect(r.is(LOADING)).toBe(false);
	});

	test("in a batch, a thenable that answers inside then() settles before the next queued op", async () => {
		const prevs = [];
		const a = resource(0, () => syncThenable(5), DEFER);
		batch(() => {
			a.refresh();
			a.set((c, prev) => {
				prevs.push(prev);
			});
		});
		expect(a.get()).toBe(5);
		const d = deferred();
		const b = resource(0, (c, prev) => {
			prevs.push(prev);
			return d.promise;
		}, DEFER);
		batch(() => {
			b.set(1, () => syncThenable(2));
			b.refresh();
		});
		expect(prevs).toEqual([5, 2]);
		d.resolve(void 0);
		await settle();
		expect(b.get()).toBe(2);
	});

	test("c.suspend() in a loader passes a plain value through; a then() that throws fails the load", async () => {
		const ok = resource(0, async (c) => (await c.suspend(5)) + 1);
		expect(ok.is(LOADING)).toBe(true);
		const bad = resource(0, async (c) => {
			await c.suspend({
				then() {
					throw "bad then";
				}
			});
			return 1;
		});
		await settle();
		expect(ok.get()).toBe(6);
		expect(ok.is(LOADING)).toBe(false);
		expect(bad.is(ERROR)).toBe(true);
		expect(bad.is(LOADING)).toBe(false);
	});
});

describe("resource loader: what it returns", () => {
	test("a result that is not a promise, thenable or async iterable is the value itself", () => {
		const other = resource(4);
		const values = [null, [1, 2, 3], { then: 5 }, () => 1, other];
		for (const v of values) {
			const r = resource(0, () => v);
			expect(r.get()).toBe(v);
			expect(r.is(LOADING)).toBe(false);
		}
		const r = resource(1, () => null);
		r.set(2, () => {
			throw "no";
		});
		expect(r.get()).toBe(null);
	});

	test("a loader that is not a function is ignored: not loading, and refresh() does nothing", () => {
		for (const loader of [5, "x", {}, null, true]) {
			const r = resource(1, loader);
			expect(r.is(LOADING)).toBe(false);
			r.refresh();
			expect(r.is(LOADING)).toBe(false);
			expect(r.get()).toBe(1);
			r.set(2);
			expect(r.get()).toBe(2);
		}
	});

	test("resource() with no arguments holds undefined and is idle", () => {
		const r = resource();
		expect(r.get()).toBe(void 0);
		expect(r.is(LOADING)).toBe(false);
		expect(r.is(ERROR)).toBe(false);
		r.refresh();
		expect(r.is(LOADING)).toBe(false);
	});

	test("a promise as the seed or as a plain write is a value, not awaited", async () => {
		const p = Promise.resolve(5);
		const r = resource(p);
		expect(r.get()).toBe(p);
		expect(r.is(LOADING)).toBe(false);
		const q = Promise.resolve(6);
		r.set(q);
		expect(r.get()).toBe(q);
		expect(r.is(LOADING)).toBe(false);
		await settle();
		expect(r.get()).toBe(q);
	});
});

describe("resource loader: failed loads", () => {
	test("a failed load, then a failed save: the value falls back to the server's, and reads don't throw", async () => {
		const r = resource(3, () => {
			throw "down";
		});
		r.set(5, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(ERROR)).toBe(true);
		let v;
		c.effect((c) => {
			v = c.val(r);
		});
		expect(v).toBe(3);
	});

	test("while a refresh or a save after a failed load is in flight, readers get the server's value, never the Defect", async () => {
		const loads = [];
		const r = resource(3, (c, prev) => {
			const d = deferred();
			loads.push({ d, prev });
			return d.promise;
		});
		loads[0].d.reject("down");
		await settle();
		const seen = [];
		c.effect((c) => {
			try {
				seen.push(c.val(r));
			} catch (e) {
				seen.push("threw");
			}
		});
		r.refresh();
		expect(loads[1].prev).toBe(3);
		loads[1].d.resolve(8);
		await settle();
		expect(seen).toEqual(["threw", 3, 8]);

		const saved = resource(1, () => {
			throw new Error("down");
		});
		const read = [];
		c.effect((c) => {
			try {
				read.push(c.val(saved));
			} catch (e) {
				read.push("threw");
			}
		});
		saved.set(() => new Promise(() => {}));
		expect(read).toEqual(["threw", 1]);
	});

	test("after a failed load, every updater starts from the server's value, not the Defect", async () => {
		const prevs = [];
		const failed = () => resource(1, () => {
			throw new Error("down");
		});
		const upd = (p) => {
			prevs.push(p);
			return p + 1;
		};
		const a = failed();
		a.set(upd, async () => {});
		const b = failed();
		batch(() => {
			b.set(upd, () => new Promise(() => {}));
		});
		const d = failed();
		const e = failed();
		const go = signal(false);
		root((rt) => {
			rt.effect(go, (g, c) => {
				if (g) {
					c.set(d, upd);
					c.set(e, upd, () => new Promise(() => {}));
				}
			});
		});
		c.set(go, true);
		const f = failed();
		c.spawn(async (c) => {
			await c.suspend(tick());
			c.set(f, upd);
		});
		await settle();
		expect(prevs).toEqual([1, 1, 1, 1, 1]);
		for (const r of [a, b, d, e, f]) {
			expect(r.get()).toBe(2);
			expect(r.is(ERROR)).toBe(false);
		}
	});

	test("after a failed load, a plain write clears the error, even an equal one, and is the server's value", () => {
		const equal = resource(3, () => {
			throw "down";
		});
		equal.set(3);
		expect(equal.is(ERROR)).toBe(false);
		expect(equal.get()).toBe(3);
		const r = resource(0, () => {
			throw "down";
		});
		r.set(3);
		expect(r.is(ERROR)).toBe(false);
		r.set(4, () => {
			throw "no";
		});
		expect(r.get()).toBe(3);
		expect(r.is(ERROR)).toBe(true);
	});

	test("an older save that answers after a newer load failed is adopted: the value is its answer, the error cleared", async () => {
		let fail = false;
		const r = resource(0, () => {
			if (fail) {
				throw new Error("down");
			}
			return 0;
		});
		const a = deferred();
		r.set(1, () => a.promise);
		fail = true;
		r.refresh();
		expect(r.is(ERROR)).toBe(true);
		a.resolve(10);
		await settle();
		expect(r.is(ERROR)).toBe(false);
		expect(r.get()).toBe(10);
	});

	test("an older save that answers while a newer load is in flight is the server's value if that load fails", async () => {
		const load = deferred();
		const save = deferred();
		const r = resource(0, () => load.promise, DEFER);
		r.set(1, () => save.promise);
		r.refresh();
		save.resolve(11);
		await settle();
		expect(r.get()).toBe(1);
		load.reject("x");
		await settle();
		expect(r.is(ERROR)).toBe(true);
		r.set(2, () => {
			throw "no";
		});
		expect(r.get()).toBe(11);
	});
});

describe("resource saves", () => {
	test("a superseded save runs to completion", async () => {
		const log = [];
		const r = resource(0);
		const first = deferred();
		r.set(1, async (c) => {
			const v = await c.suspend(first.promise);
			log.push("first done " + c.version());
			return v;
		});
		r.set(2, async () => 2);
		first.resolve(1);
		await settle();
		expect(log).toEqual(["first done 1"]);
		expect(r.get()).toBe(2);
	});

	test("an older save that answers last doesn't overwrite the newer one", async () => {
		const r = resource(0);
		const slow = deferred();
		r.set(1, () => slow.promise);
		r.set(2, async () => 2);
		await settle();
		slow.resolve(1);
		await settle();
		expect(r.get()).toBe(2);
		/** Nor is it the server's value: a newer failure falls back to 2. */
		r.set(3, async () => { throw new Error("x"); });
		await settle();
		expect(r.get()).toBe(2);
	});

	test("overlapping saves: the first succeeds, the second fails, the value ends on the first", async () => {
		let server = 0;
		const r = resource(0);
		const a = deferred();
		const b = deferred();
		r.set((n) => n + 1, async (c) => await c.suspend(a.promise));
		r.set((n) => n + 1, async (c) => await c.suspend(b.promise));
		expect(r.get()).toBe(2);
		a.resolve(++server);
		await settle();
		expect(r.get()).toBe(2);
		b.reject(new Error("Server 500"));
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(true);
	});

	test("both saves fail: the value goes back to the server's, not to the first guess", async () => {
		const r = resource(1);
		r.set((n) => n + 1, async () => { await tick(); throw new Error("a"); });
		r.set((n) => n + 1, async () => { await tick(); throw new Error("b"); });
		expect(r.get()).toBe(3);
		await settle();
		expect(r.get()).toBe(1);
	});

	test("the newest fails first, then the older succeeds: the value follows the server", async () => {
		const r = resource(0);
		const older = deferred();
		const newer = deferred();
		r.set(1, () => older.promise);
		r.set(2, () => newer.promise);
		newer.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		older.resolve(1);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(false);
	});

	test("an older success while a newer save is in flight waits for it", async () => {
		const r = resource(0);
		const older = deferred();
		const newer = deferred();
		r.set(1, () => older.promise);
		r.set(2, () => newer.promise);
		older.resolve(1);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
		newer.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(1);
	});

	test("an older save that fails changes nothing, before or after the newer one settles", async () => {
		const r = resource(0);
		const older = deferred();
		const newer = deferred();
		r.set(1, () => older.promise);
		r.set(2, () => newer.promise);
		older.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
		newer.resolve(2);
		await settle();
		const late = deferred();
		r.set(3, () => late.promise);
		r.set(4, async () => 4);
		await settle();
		late.reject(new Error("y"));
		await settle();
		expect(r.get()).toBe(4);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a save that returns nothing confirms the value it wrote", async () => {
		const r = resource(0);
		r.set(5, async () => {
			await tick();
		});
		await settle();
		expect(r.get()).toBe(5);
		r.set(6, async () => { throw new Error("x"); });
		await settle();
		expect(r.get()).toBe(5);
	});

	test("a plain write is the server's value too", async () => {
		const r = resource(0);
		r.set(5);
		r.set(6, async () => { throw new Error("x"); });
		await settle();
		expect(r.get()).toBe(5);
	});

	test("a loaded value is what a failed save falls back to", async () => {
		const r = resource(0, async (c) => await c.suspend(Promise.resolve(10)));
		await settle();
		r.set(11, async () => { throw new Error("x"); });
		await settle();
		expect(r.get()).toBe(10);
	});

	test("a failed save: is(ERROR) and c.rejected() report it, reads don't throw", async () => {
		const r = resource("a");
		const seen = [];
		c.effect((c) => {
			const err = c.rejected(r);
			seen.push(err ? `${c.val(r)} (${err.error.message})` : c.val(r));
		});
		r.set("b", async () => { throw new Error("denied"); });
		await settle();
		expect(r.get()).toBe("a");
		expect(r.is(ERROR)).toBe(true);
		expect(seen).toEqual(["a", "b", "a (denied)"]);
	});

	test("the next write clears a failed save: a plain one, or another save", async () => {
		const r = resource(0);
		r.set(1, () => { throw new Error("x"); });
		expect(r.is(ERROR)).toBe(true);
		r.set(2);
		expect(r.is(ERROR)).toBe(false);
		r.set(3, () => { throw new Error("x"); });
		expect(r.get()).toBe(2);
		const d = deferred();
		r.set(4, () => d.promise);
		expect(r.is(ERROR)).toBe(false);
		d.resolve(4);
		await settle();
		expect(r.get()).toBe(4);
	});

	test("a node awaiting a save that fails resumes with the value it fell back to", async () => {
		const r = resource(1);
		const d = deferred();
		r.set(2, () => d.promise);
		let got;
		c.spawn(async (c) => {
			got = await c.suspend(r);
		});
		d.reject(new Error("x"));
		await settle();
		expect(got).toBe(1);
	});

	test("the callback form: a late resolve still confirms the server's value", async () => {
		const r = resource(0);
		let done;
		r.set(1, (c) => {
			c.suspend((resolve) => { done = resolve; });
		});
		r.set(2, () => { throw new Error("x"); });
		expect(r.get()).toBe(0);
		done(1);
		await settle();
		expect(r.get()).toBe(1);
	});

	test("the callback form resolved while the fn runs settles once it returns", () => {
		const r = resource(0);
		r.set(1, (c) => {
			c.suspend((resolve) => resolve(9));
			expect(r.is(LOADING)).toBe(false);
		});
		expect(r.get()).toBe(9);
		expect(r.is(LOADING)).toBe(false);
	});

	test("the callback form: a save that throws ignores a later resolve", async () => {
		const r = resource(0);
		let done;
		r.set(1, (c) => {
			c.suspend((resolve) => { done = resolve; });
			throw new Error("x");
		});
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		done(1);
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
	});

	test("a contextual save that fails reverts too", async () => {
		const r = resource(0);
		const go = resource(false);
		root((root) => {
			root.effect(go, (g, c) => {
				if (g) {
					c.set(r, 1, async () => { await tick(); throw new Error("x"); });
				}
			});
		});
		go.set(true);
		expect(r.get()).toBe(1);
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
	});

	test("a save queued in a batch that fails reverts too", async () => {
		const r = resource(0);
		batch(() => {
			r.set(1, async () => { await tick(); throw new Error("x"); });
		});
		expect(r.get()).toBe(1);
		await settle();
		expect(r.get()).toBe(0);
	});
});

/** Every order of n items. */
function permutations(n) {
	if (n === 1) {
		return [[0]];
	}
	const out = [];
	for (const p of permutations(n - 1)) {
		for (let i = 0; i <= p.length; i++) {
			out.push([...p.slice(0, i), n - 1, ...p.slice(i)]);
		}
	}
	return out;
}

/** Records [value, loading] each time an effect reading r runs. */
function watch(r) {
	const seen = [];
	c.effect((c) => {
		seen.push([c.val(r), c.pending(r)]);
	});
	return seen;
}

describe("resource saves: answers in every order", () => {
	/**
	 * Only the newest save sets the value. Once the newest has started,
	 * readers only see its optimistic value or its answer, and its answer
	 * is the server's value at the end.
	 */
	for (const order of permutations(3)) {
		test(`three saves answering in order ${order.join(",")}`, async () => {
			const r = resource(0);
			const seen = watch(r);
			const ds = [deferred(), deferred(), deferred()];
			r.set(1, () => ds[0].promise);
			r.set(2, () => ds[1].promise);
			r.set(3, () => ds[2].promise);
			const mark = seen.length;
			for (const i of order) {
				ds[i].resolve(10 + i);
				await settle();
			}
			for (const [v] of seen.slice(mark - 1)) {
				expect([3, 12]).toContain(v);
			}
			expect(r.get()).toBe(12);
			expect(r.is(LOADING)).toBe(false);
			r.set(4, () => {
				throw new Error("x");
			});
			expect(r.get()).toBe(12);
		});
	}

	/** Save, refresh, save: the second save is the newest, and sets the value alone. */
	for (const order of permutations(3)) {
		test(`save, refresh, save answering in order ${order.join(",")}`, async () => {
			const ds = [deferred(), deferred(), deferred()];
			let n = 0;
			const r = resource(0, () => (n++ === 0 ? 0 : ds[1].promise));
			const seen = watch(r);
			r.set(1, () => ds[0].promise);
			r.refresh();
			r.set(3, () => ds[2].promise);
			const mark = seen.length;
			for (const i of order) {
				ds[i].resolve(10 + i);
				await settle();
			}
			for (const [v] of seen.slice(mark - 1)) {
				expect([3, 12]).toContain(v);
			}
			expect(r.get()).toBe(12);
			expect(r.is(LOADING)).toBe(false);
		});
	}
});

describe("resource saves: orderings", () => {
	test("three saves: B succeeds, A succeeds late, C fails: the value falls back to B", async () => {
		const r = resource(0);
		const a = deferred();
		const b = deferred();
		const cc = deferred();
		r.set(1, () => a.promise);
		r.set(2, () => b.promise);
		r.set(3, () => cc.promise);
		b.resolve(20);
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(true);
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(3);
		cc.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(20);
		expect(r.is(ERROR)).toBe(true);
	});

	test("the newest fails first, then an older one fails: still rejected with the newest's error", async () => {
		const r = resource(0);
		const a = deferred();
		const b = deferred();
		r.set(1, () => a.promise);
		r.set(2, () => b.promise);
		const errB = new Error("b");
		b.reject(errB);
		await settle();
		let seen;
		c.effect((c) => {
			seen = c.rejected(r);
		});
		a.reject(new Error("a"));
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		expect(seen.error).toBe(errB);
	});

	test("a save that resolves undefined after a newer save failed adopts the optimistic value it wrote", async () => {
		const a = deferred();
		const b = deferred();
		const r = resource(0);
		r.set(1, () => a.promise);
		r.set(2, () => b.promise);
		b.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(0);
		a.resolve(void 0);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(false);
	});

	test("an older save adopted after a newer failure re-runs readers and waiters with its answer", async () => {
		const a = deferred();
		const b = deferred();
		const r = resource(0);
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(r), c.pending(r), c.rejected(r) !== null]);
		});
		r.set(1, () => a.promise);
		r.set(2, () => b.promise);
		const got = [];
		root((rt) => {
			rt.spawn(async (c) => {
				got.push(await c.suspend(r));
			});
		});
		b.reject(new Error("x"));
		await settle();
		expect(got).toEqual([0]);
		a.resolve(10);
		await settle();
		expect(got).toEqual([0, 10]);
		expect(seen).toEqual([[0, false, false], [1, true, false], [2, true, false], [0, false, true], [10, false, false]]);
	});

	test("a sync save that throws while an older save is in flight: rejected and not loading; the older answer is then adopted", async () => {
		const r = resource(0);
		const a = deferred();
		r.set(1, () => a.promise);
		r.set(2, () => {
			throw new Error("x");
		});
		expect(r.is(LOADING)).toBe(false);
		expect(r.is(ERROR)).toBe(true);
		expect(r.get()).toBe(0);
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(10);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a newer sync save settles at once; the older one answering later, a value or nothing, changes nothing", async () => {
		for (const answer of [10, void 0]) {
			const r = resource(0);
			const a = deferred();
			r.set(1, () => a.promise);
			r.set(2, () => 20);
			expect(r.get()).toBe(20);
			expect(r.is(LOADING)).toBe(false);
			a.resolve(answer);
			await settle();
			expect(r.get()).toBe(20);
		}
	});

	test("a save-only that fails while an optimistic save is in flight drops to the server's value; the older answer is then adopted", async () => {
		const r = resource(0);
		const a = deferred();
		r.set(1, () => a.promise);
		const b = deferred();
		r.set(() => b.promise);
		expect(r.get()).toBe(1);
		b.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		a.resolve(1);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(false);
	});

	test("version() in a save is its own activation, also after newer writes", () => {
		const r = resource(0);
		let ctx;
		r.set(1, (c) => {
			ctx = c;
			return new Promise(() => {});
		});
		const v = ctx.version();
		r.set(2);
		r.refresh();
		r.set(3, () => new Promise(() => {}));
		expect(ctx.version()).toBe(v);
		expect(r.version()).toBeGreaterThan(v);
	});

	/**
	 * Open decision, on hold: skipped until it is settled. Whether the newest
	 * save's failure stays reported once an older save is adopted depends on
	 * the order they answer in. Older first keeps is(ERROR); newer first, then
	 * older, clears it through adopt(). The README says "The next write or
	 * refresh clears the error", and an older save answering is neither. This
	 * asserts the order-independent result (ERROR kept); today the second
	 * order gives [1, false].
	 */
	test.skip("first save succeeds, second fails: is(ERROR) is the same whichever answers first", async () => {
		const results = [];
		for (const order of [[0, 1], [1, 0]]) {
			const r = resource(0);
			const a = deferred();
			const b = deferred();
			r.set(1, () => a.promise);
			r.set(2, () => b.promise);
			for (const i of order) {
				if (i === 0) {
					a.resolve(1);
				} else {
					b.reject("no");
				}
				await settle();
			}
			results.push([r.get(), r.is(ERROR)]);
		}
		expect(results).toEqual([[1, true], [1, true]]);
	});
});

describe("resource saves: superseded by a plain write", () => {
	test("its continuation still runs; a later success moves neither the value nor the server's, a later failure doesn't reject", async () => {
		for (const outcome of ["resolve", "reject"]) {
			const r = resource(0);
			const a = deferred();
			const ran = [];
			r.set(1, async (c) => {
				const v = await c.suspend(a.promise);
				ran.push(v);
				return v;
			});
			r.set(2);
			expect(r.is(LOADING)).toBe(false);
			if (outcome === "resolve") {
				a.resolve(1);
			} else {
				a.reject(new Error("x"));
			}
			await settle();
			expect(ran).toEqual(outcome === "resolve" ? [1] : []);
			expect(r.get()).toBe(2);
			expect(r.is(ERROR)).toBe(false);
			r.set(3, () => {
				throw new Error("x");
			});
			expect(r.get()).toBe(2);
		}
	});

	test("save A, a plain write, save B: A answers late, B fails: the value falls back to the write", async () => {
		const r = resource(0);
		const a = deferred();
		const b = deferred();
		r.set(1, () => a.promise);
		r.set(5);
		r.set(6, () => b.promise);
		a.resolve(1);
		await settle();
		expect(r.get()).toBe(6);
		b.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(5);
	});

	test("a save superseded by a plain write it makes itself: neither its answer nor its failure counts", async () => {
		const forms = {
			"in its fn, then a promise that rejects": (r) => () => {
				r.set(7);
				return Promise.reject(new Error("x"));
			},
			"in its fn, then a throw": (r) => () => {
				r.set(7);
				throw new Error("x");
			},
			"in its continuation": (r) => async () => {
				await tick();
				r.set(7);
				return 10;
			}
		};
		for (const name in forms) {
			const r = resource(0);
			r.set(1, forms[name](r));
			await settle();
			expect([name, r.get(), r.is(LOADING), r.is(ERROR)]).toEqual([name, 7, false, false]);
			r.set(8, () => {
				throw new Error("y");
			});
			expect([name, r.get()]).toEqual([name, 7]);
		}
	});
});

describe("resource saves: started from a save", () => {
	test("a save made in a save's fn is newer: it runs after, and wins", async () => {
		const r = resource(0);
		const d1 = deferred();
		const d2 = deferred();
		let prev2;
		r.set(1, () => {
			r.set(2, (c, p) => {
				prev2 = p;
				return d2.promise;
			});
			return d1.promise;
		});
		expect(prev2).toBe(2);
		expect(r.get()).toBe(2);
		d1.resolve(10);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
		d2.resolve(20);
		await settle();
		expect(r.get()).toBe(20);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a retry save started from a failing save's continuation is the newest, and wins", async () => {
		const r = resource(0);
		r.set(1, async () => {
			await tick();
			r.set(2, async () => {
				await tick();
				return 20;
			});
			throw "first failed";
		});
		await settle();
		expect(r.get()).toBe(20);
		expect(r.is(ERROR)).toBe(false);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a refresh made in a save's fn runs after it, from the optimistic value, and the load wins", async () => {
		const loads = [];
		const r = resource(0, (c, prev) => {
			const d = deferred();
			loads.push({ d, prev });
			return d.promise;
		}, DEFER);
		const save = deferred();
		r.set(1, () => {
			r.refresh();
			return save.promise;
		});
		expect(loads.length).toBe(1);
		expect(loads[0].prev).toBe(1);
		save.resolve(10);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		loads[0].d.resolve(20);
		await settle();
		expect(r.get()).toBe(20);
		expect(r.is(LOADING)).toBe(false);
	});

	test("an optimistic delete whose save refreshes the list when done", async () => {
		const loads = [];
		const r = resource([], () => {
			const d = deferred();
			loads.push(d);
			return d.promise;
		});
		const seen = watch(r);
		loads[0].resolve(["a", "b"]);
		await settle();
		const del = deferred();
		r.set((l) => l.filter((x) => x !== "a"), async (c) => {
			await c.suspend(del.promise);
			r.refresh();
		});
		del.resolve();
		await settle();
		expect(r.is(LOADING)).toBe(true);
		loads[1].resolve(["b", "c"]);
		await settle();
		expect(seen).toEqual([[[], true], [["a", "b"], false], [["b"], true], [["b", "c"], false]]);
	});
});

describe("resource saves and loads together", () => {
	test("an older save answering while a newer load is in flight confirms the server's value but doesn't move the value", async () => {
		const loads = [];
		const r = resource(0, (c, prev) => {
			const d = deferred();
			loads.push({ d, prev });
			return d.promise;
		}, DEFER);
		const save = deferred();
		r.set(1, () => save.promise);
		r.refresh();
		expect(loads[0].prev).toBe(1);
		const seen = watch(r);
		save.resolve(10);
		await settle();
		expect(seen).toEqual([[1, true]]);
		loads[0].d.resolve(20);
		await settle();
		expect(r.get()).toBe(20);
		r.set(99, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(20);
	});

	test("an older save failing while a newer load is in flight changes nothing", async () => {
		const save = deferred();
		const load = deferred();
		const r = resource(0, () => load.promise, DEFER);
		r.set(1, () => save.promise);
		r.refresh();
		save.reject(new Error("x"));
		await settle();
		expect(r.is(ERROR)).toBe(false);
		expect(r.is(LOADING)).toBe(true);
		load.resolve(5);
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("an older save answering after a newer load settled is ignored, a success or a failure", async () => {
		for (const outcome of ["resolve", "reject"]) {
			const save = deferred();
			const load = deferred();
			const r = resource(0, () => load.promise, DEFER);
			r.set(1, () => save.promise);
			r.refresh();
			load.resolve(50);
			await settle();
			const seen = watch(r);
			if (outcome === "resolve") {
				save.resolve(10);
			} else {
				save.reject(new Error("x"));
			}
			await settle();
			expect([outcome, r.get(), r.is(LOADING), r.is(ERROR)]).toEqual([outcome, 50, false, false]);
			expect(seen).toEqual([[50, false]]);
			r.set(2, () => {
				throw new Error("x");
			});
			expect(r.get()).toBe(50);
		}
	});

	test("a sync refresh while a save is in flight wins over the save's late answer", async () => {
		const save = deferred();
		let server = 10;
		const r = resource(0, () => server);
		r.set(1, () => save.promise);
		server = 20;
		r.refresh();
		expect(r.get()).toBe(20);
		expect(r.is(LOADING)).toBe(false);
		save.resolve(1);
		await settle();
		expect(r.get()).toBe(20);
		r.set(30, () => {
			throw new Error("x");
		});
		expect(r.get()).toBe(20);
	});

	test("save A, refresh L, save B: L is dropped, A answers, B fails: the value falls back to A", async () => {
		const a = deferred();
		const l = deferred();
		const b = deferred();
		const r = resource(0, () => l.promise, DEFER);
		r.set(1, () => a.promise);
		r.refresh();
		r.set(2, () => b.promise);
		l.resolve(50);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(2);
		b.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(10);
		expect(r.is(ERROR)).toBe(true);
	});

	test("save A, refresh L, a save that throws: reverts at once; A's late answer is adopted, L's dropped", async () => {
		const a = deferred();
		const loads = [];
		const r = resource(0, (c) => {
			const d = deferred();
			loads.push({ d, ctrl: c.controller() });
			return d.promise;
		}, DEFER);
		r.set(1, () => a.promise);
		r.refresh();
		r.set(2, () => {
			throw "x";
		});
		expect(loads[0].ctrl.signal.aborted).toBe(true);
		expect(r.get()).toBe(0);
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(10);
		loads[0].d.resolve(99);
		await settle();
		expect(r.get()).toBe(10);
	});

	test("a refresh clears a failed save's error at once, and readers see it even when the load answers the same value", async () => {
		const l = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : l.promise));
		r.set(1, () => Promise.reject(new Error("x")));
		await settle();
		expect(r.is(ERROR)).toBe(true);
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(r), c.pending(r), c.rejected(r) !== null]);
		});
		r.refresh();
		expect(r.is(ERROR)).toBe(false);
		l.resolve(0);
		await settle();
		expect(seen).toEqual([[0, false, true], [0, true, false], [0, false, false]]);
		const sync = resource(1, () => 1);
		sync.set(2, () => {
			throw new Error("x");
		});
		let err;
		c.effect((c) => {
			err = c.rejected(sync);
		});
		sync.refresh();
		expect(sync.is(ERROR)).toBe(false);
		expect(err).toBe(null);
	});

	test("refresh() while an optimistic save is in flight starts from the optimistic value; after a failed save, from the server's", () => {
		const prevs = [];
		const a = resource(0, (c, prev) => {
			prevs.push(prev);
			return new Promise(() => {});
		}, DEFER);
		a.set(1, () => new Promise(() => {}));
		a.refresh();
		const b = resource(0, (c, prev) => {
			prevs.push(prev);
			return new Promise(() => {});
		}, DEFER);
		b.set(1, () => {
			throw new Error("x");
		});
		b.refresh();
		expect(prevs).toEqual([1, 0]);
	});
});

describe("resource saves: an older save answering while a newer activation starts", () => {
	/**
	 * Only the newest save sets the value. An API may answer an earlier
	 * request while the next one is being sent: here the older save's
	 * callback resolves from inside the newer activation's fn.
	 */
	test("resolved from inside a newer save's fn, at idle, in a batch or from a contextual save, it doesn't set the value", async () => {
		const starts = {
			"at idle": (r, fn) => r.set(2, fn),
			"in a batch": (r, fn) => batch(() => {
				r.set(2, fn);
			}),
			"from c.set() after an await": (r, fn) => {
				c.spawn(async (c) => {
					await c.suspend(tick());
					c.set(r, 2, fn);
				});
			}
		};
		for (const name in starts) {
			const r = resource(0);
			let resA;
			r.set(1, (c) => {
				c.suspend((res) => {
					resA = res;
				});
			});
			const seen = watch(r);
			starts[name](r, () => {
				resA(10);
				return new Promise(() => {});
			});
			await settle();
			expect([name, r.get(), r.is(LOADING)]).toEqual([name, 2, true]);
			expect(seen.map(([v]) => v)).not.toContain(10);
		}
	});

	test("resolved from inside a loader, at idle or in a batch, it doesn't set the value while the load runs", () => {
		for (const batched of [false, true]) {
			let resA;
			let n = 0;
			const r = resource(0, () => {
				if (n++ === 0) {
					return 0;
				}
				resA(10);
				return new Promise(() => {});
			});
			r.set(1, (c) => {
				c.suspend((res) => {
					resA = res;
				});
			});
			const seen = watch(r);
			if (batched) {
				batch(() => r.refresh());
			} else {
				r.refresh();
			}
			expect(seen).not.toContainEqual([10, false]);
			expect(r.get()).toBe(1);
			expect(r.is(LOADING)).toBe(true);
		}
	});

	test("resolved from inside a reader's run while a newer save is in flight, it doesn't set the value", () => {
		const r = resource(0);
		let resA;
		r.set(1, (c) => {
			c.suspend((res) => {
				resA = res;
			});
		});
		r.set(2, () => new Promise(() => {}));
		const go = signal(false);
		c.effect((c) => {
			if (c.val(go)) {
				resA(10);
			}
		});
		c.set(go, true);
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
	});

	test("a callback load resolved from inside a save's fn is dropped", () => {
		let res;
		const r = resource(0, (c) => {
			c.suspend((a) => {
				res = a;
			});
		});
		r.set(1, () => {
			res(50);
			return new Promise(() => {});
		});
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
	});
});

describe("resource saves: the callback form", () => {
	test("the first call wins: a second resolve, or a reject after a resolve, is ignored", async () => {
		const r = resource(0);
		let res;
		let rej;
		r.set(1, (c) => {
			c.suspend((a, b) => {
				res = a;
				rej = b;
			});
		});
		expect(r.is(LOADING)).toBe(true);
		res(5);
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
		res(6);
		rej(new Error("x"));
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(ERROR)).toBe(false);
		const twice = resource(0);
		twice.set(1, (c) => {
			c.suspend((res) => {
				res(2);
				res(3);
			});
		});
		expect(twice.get()).toBe(2);
		expect(twice.is(LOADING)).toBe(false);
	});

	test("a reject, called at once or later, reverts to the server's value", async () => {
		const now = resource(0);
		now.set(1, (c) => {
			c.suspend((_, reject) => reject("no"));
		});
		expect(now.get()).toBe(0);
		expect(now.is(ERROR)).toBe(true);
		expect(now.is(LOADING)).toBe(false);
		const later = resource(0);
		let rej;
		later.set(1, (c) => {
			c.suspend((_, reject) => {
				rej = reject;
			});
		});
		expect(later.is(LOADING)).toBe(true);
		rej(new Error("x"));
		await settle();
		expect(later.get()).toBe(0);
		expect(later.is(ERROR)).toBe(true);
		expect(later.is(LOADING)).toBe(false);
	});

	test("a second callback suspend, or a setup that throws, fails the save; a later resolve is ignored", async () => {
		const forms = {
			"a second suspend": (c, keep) => {
				c.suspend(keep);
				c.suspend(() => {});
			},
			"a setup that throws": (c, keep) => {
				c.suspend((res) => {
					keep(res);
					throw "setup";
				});
			}
		};
		for (const name in forms) {
			const r = resource(0);
			let res;
			r.set(1, (c) => forms[name](c, (a) => {
				res = a;
			}));
			expect([name, r.get(), r.is(ERROR), r.is(LOADING)]).toEqual([name, 0, true, false]);
			res(5);
			await settle();
			expect([name, r.get()]).toEqual([name, 0]);
		}
	});

	test("a save that suspends with callbacks and returns a promise fails with a PANIC and reverts; the callback is ignored", async () => {
		let res = null;
		const r = resource(0);
		r.set(1, async (c) => {
			c.suspend((a) => {
				res = a;
			});
			return 9;
		});
		expect(r.is(ERROR)).toBe(true);
		expect(r.get()).toBe(0);
		let err;
		c.effect((c) => {
			err = c.rejected(r);
		});
		expect(err.type).toBe(PANIC);
		expect(String(err.error.message)).toContain("callbacks");
		res(5);
		await settle();
		expect(r.get()).toBe(0);
	});

	test("a callback suspend after an await throws, and the save fails", async () => {
		let threw = null;
		const r = resource(0);
		r.set(1, async (c) => {
			await tick();
			try {
				c.suspend((resolve) => resolve(9));
			} catch (e) {
				threw = e;
				throw e;
			}
		});
		await settle();
		expect(threw).not.toBe(null);
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
	});

	test("a resolve called from inside another node's run is applied after the run", () => {
		const r = resource(0);
		let done;
		r.set(1, (c) => {
			c.suspend((resolve) => {
				done = resolve;
			});
		});
		const s = signal(0);
		const seen = [];
		root((rt) => {
			rt.effect(s, (v) => {
				if (v === 1) {
					done(9);
					seen.push([r.get(), r.is(LOADING)]);
				}
			});
		});
		c.set(s, 1);
		expect(seen).toEqual([[1, true]]);
		expect(r.get()).toBe(9);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a reader that resolves the save's callback when it sees it loading: settles in the same flush", () => {
		let saveRes = null;
		const r = resource(0);
		const seen = [];
		root((c) => {
			c.effect((c) => {
				const v = c.val(r);
				const l = c.pending(r);
				seen.push([v, l]);
				if (l && saveRes !== null) {
					const f = saveRes;
					saveRes = null;
					f(8);
				}
			});
		});
		r.set(1, (c) => {
			c.suspend((res) => {
				saveRes = res;
			});
		});
		expect(seen).toEqual([[0, false], [1, true], [8, false]]);
		expect(r.is(LOADING)).toBe(false);
	});

	test("c.suspend(promise) inside a save returns the promise as it is", async () => {
		const r = resource(0);
		const p = Promise.resolve(1);
		let got;
		r.set(1, (c) => {
			got = c.suspend(p);
			return got;
		});
		expect(got).toBe(p);
		await settle();
		expect(r.get()).toBe(1);
	});

	test("set() returns true for a save, and for a plain write whether it changed anything", () => {
		const r = resource(1);
		expect(r.set(1)).toBe(false);
		expect(r.set(2)).toBe(true);
		expect(r.set(2, () => {})).toBe(true);
		expect(r.set(() => {})).toBe(true);
	});
});

describe("resource: undefined from a load or a save keeps the value", () => {
	/** A load or a save that gives nothing keeps the value it started from, in every form. Only r.set(void 0) writes undefined. */
	test("a load that gives nothing keeps the value: sync, async, a callback resolved at once or later", async () => {
		let n = 0;
		let later;
		const r = resource(1, (c) => {
			n++;
			if (n === 1) {
				return 7;
			}
			if (n === 2) {
				return void 0;
			}
			if (n === 3) {
				return Promise.resolve(void 0);
			}
			c.suspend((res) => {
				if (n === 4) {
					res(void 0);
				} else {
					later = res;
				}
			});
		});
		expect(r.get()).toBe(7);
		r.refresh();
		expect(r.get()).toBe(7);
		r.refresh();
		await settle();
		expect(r.get()).toBe(7);
		r.refresh();
		expect(r.get()).toBe(7);
		r.set(8);
		r.refresh();
		later(void 0);
		await settle();
		expect(r.get()).toBe(8);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a save that gives nothing confirms the value: sync, async, a callback, and the save-only forms", async () => {
		const r = resource(0);
		r.set(1, () => {});
		expect(r.get()).toBe(1);
		r.set(2, () => Promise.resolve(void 0));
		await settle();
		expect(r.get()).toBe(2);
		let done;
		r.set(3, (c) => {
			c.suspend((res) => {
				done = res;
			});
		});
		done();
		r.set(() => Promise.resolve());
		expect(r.is(LOADING)).toBe(true);
		await settle();
		expect(r.get()).toBe(3);
		r.set((c) => {
			c.suspend((res) => setTimeout(() => res(void 0), 0));
		});
		await new Promise((ok) => setTimeout(ok, 5));
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
		r.set(4, async () => {
			throw new Error("x");
		});
		await settle();
		expect(r.get()).toBe(3);
	});

	test("a plain write of undefined writes it", async () => {
		const r = resource(1, async () => {
			await tick();
		});
		await settle();
		expect(r.get()).toBe(1);
		r.set(void 0);
		expect(r.get()).toBe(void 0);
	});
});

describe("resource DEFER", () => {
	test("the seed is the server's value until the first refresh()", async () => {
		let loads = 0;
		const r = resource(1, async (c) => {
			loads++;
			return await c.suspend(Promise.resolve(2));
		}, DEFER);
		expect(loads).toBe(0);
		expect(r.is(LOADING)).toBe(false);
		r.set(5, async () => { throw new Error("x"); });
		await settle();
		expect(r.get()).toBe(1);
		r.refresh();
		expect(loads).toBe(1);
		await settle();
		expect(r.get()).toBe(2);
	});

	test("reading a deferred resource doesn't load it; a spawn awaiting it gets the seed at once, then the first load", async () => {
		let loads = 0;
		const d = deferred();
		const r = resource("seed", () => {
			loads++;
			return d.promise;
		}, DEFER);
		let pending;
		c.effect((c) => {
			c.val(r);
			pending = c.pending(r);
		});
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		await settle();
		expect(pending).toBe(false);
		expect(loads).toBe(0);
		expect(got).toEqual(["seed"]);
		r.refresh();
		d.resolve("loaded");
		await settle();
		expect(got).toEqual(["seed", "loaded"]);
	});

	test("when the first load fails, a failing save falls back to the seed", async () => {
		const d = deferred();
		const r = resource("seed", () => d.promise, DEFER);
		r.refresh();
		d.reject(new Error("x"));
		await settle();
		expect(r.is(ERROR)).toBe(true);
		r.set("opt", () => Promise.reject(new Error("y")));
		await settle();
		expect(r.get()).toBe("seed");
	});

	test("DEFER only applies at creation: is() doesn't read it back", () => {
		const r = resource(1, () => 2, DEFER);
		expect(r.is(DEFER)).toBe(false);
		r.refresh();
		expect(r.get()).toBe(2);
		expect(r.is(DEFER)).toBe(false);
	});

	test("other options are ignored on a resource", () => {
		const r = resource(0, () => 1, STABLE);
		expect(r.get()).toBe(1);
		expect(r.is(STABLE)).toBe(false);
	});
});

describeSrc("resource engine state", () => {
	test("a plain write clears the aborted load's controller from the channel", () => {
		let ctrl;
		const r = resource(0, (c) => {
			ctrl = c.controller();
			return new Promise(() => {});
		});
		r.set(1);
		expect(ctrl.signal.aborted).toBe(true);
		expect(r._chan._controller).toBe(null);
	});

	test("a failed save leaves no fault behind once a plain write clears it", () => {
		const r = resource(0);
		r.set(1, () => {
			throw "no";
		});
		expect(r._svalue._err.error).toBe("no");
		expect(r._svalue._val).toBe(0);
		r.set(2);
		expect(r._svalue).toBe(2);
		expect(r.is(ERROR)).toBe(false);
	});
});
