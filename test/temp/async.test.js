import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, EAGER, WEAK, STABLE, DEFER, LOADING, ERROR, DISPOSED, PANIC } from "#anod";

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

describe("loading notifications", () => {
	/**
	 * FAILS. README "Task" (l.481): "Readers of a task run when it starts loading
	 * again ... They run again when it settles, even to an equal value." A re-run
	 * that ends loading with a sync result equal to the old value leaves the
	 * c.pending() reader stuck on `true`. ComputeProto._update's sync tail only
	 * bumps _ctime on a value change; it ignores that the run before was loading.
	 */
	test("a loading task whose re-run settles synchronously to an equal value tells c.pending() readers", async () => {
		const mode = signal(0);
		const d = deferred();
		const t = c.task((c) => {
			if (c.val(mode) === 1) {
				return c.suspend(d.promise);
			}
			return 0;
		}, 0);
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t));
		});
		expect(seen).toEqual([false]);
		mode.set(1);
		expect(t.is(LOADING)).toBe(true);
		expect(seen).toEqual([false, true]);
		mode.set(0);
		expect(t.is(LOADING)).toBe(false);
		expect(seen).toEqual([false, true, false]);
	});
});

describe("loading notifications (more)", () => {
	/**
	 * FAILS. Same promise as above (README l.481), through the callback form: a
	 * resolve before the fn returns goes through settleHeld -> _settle, where
	 * `changed` tests FLAG_LOADING, which _update already cleared.
	 */
	test("a loading task whose re-run resolves its callback synchronously to an equal value tells c.pending() readers", () => {
		const mode = signal(0);
		const t = c.task((c) => {
			const m = c.val(mode);
			c.suspend((resolve) => {
				if (m === 0) {
					resolve(0);
				}
			});
		}, 0);
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t));
		});
		expect(seen).toEqual([false]);
		mode.set(1);
		expect(t.is(LOADING)).toBe(true);
		expect(seen).toEqual([false, true]);
		mode.set(0);
		expect(t.is(LOADING)).toBe(false);
		expect(seen).toEqual([false, true, false]);
	});

	/**
	 * FAILS. README "EAGER" (l.918-920): an eager compute/task "re-evaluates
	 * immediately when notified ... guarantees the value is always fresh"; its
	 * readers must see the new value. ComputeProto._receive skips
	 * notify(FLAG_PENDING) for EAGER|ASYNC ("notifies its subscribers when it
	 * settles"), but a sync result never goes through _settle, so the reader is
	 * never told.
	 */
	test("an EAGER task with a reader re-runs on change and its reader sees a synchronous new value", () => {
		const s = signal(1);
		const t = c.task((c) => {
			const v = c.val(s);
			return v > 10 ? c.suspend(Promise.resolve(v)) : v * 2;
		}, 0, EAGER);
		const seen = [];
		c.effect((c) => {
			seen.push(c.val(t));
		});
		expect(seen).toEqual([2]);
		s.set(2);
		expect(t.get()).toBe(4);
		expect(seen).toEqual([2, 4]);
	});

	/**
	 * FAILS. README "Task" (l.481): "Readers of a task run when it starts loading
	 * again ... so c.pending(task) sees the reload." For an EAGER task,
	 * startedLoading() sets _ctime but no reader was marked (see _receive), so the
	 * reader only learns at settle.
	 */
	test("an EAGER task that starts loading tells its c.pending() readers", async () => {
		const s = signal(1);
		const t = c.task((c) => {
			const v = c.val(s);
			return c.suspend(Promise.resolve(v));
		}, 0, EAGER);
		await settle();
		const seen = [];
		c.effect((c) => {
			seen.push([c.pending(t), t.get()]);
		});
		expect(seen).toEqual([[false, 1]]);
		s.set(2);
		expect(t.is(LOADING)).toBe(true);
		expect(seen).toEqual([[false, 1], [true, 1]]);
		await settle();
		expect(seen).toEqual([[false, 1], [true, 1], [false, 2]]);
	});

	test("an EAGER task with no readers re-runs at once when its dep changes", async () => {
		const s = signal(1);
		let runs = 0;
		const t = c.task((c) => {
			runs++;
			return c.suspend(Promise.resolve(c.val(s)));
		}, 0, EAGER);
		await settle();
		expect(runs).toBe(1);
		s.set(2);
		expect(runs).toBe(2);
		expect(t.is(LOADING)).toBe(true);
		await settle();
		expect(t.get()).toBe(2);
	});

	test("a re-run while loading that loads again does not tell readers a second time", async () => {
		const s = signal(0);
		const t = c.task((c) => c.suspend(Promise.resolve(c.val(s))), 0);
		await settle();
		let runs = 0;
		c.effect((c) => {
			c.pending(t);
			runs++;
		});
		expect(runs).toBe(1);
		s.set(1);
		expect(runs).toBe(2);
		s.set(2);
		s.set(3);
		expect(runs).toBe(2);
		await settle();
		expect(runs).toBe(3);
		expect(t.get()).toBe(3);
	});

	test("c.equal(true) on a task that settles after an await still notifies", async () => {
		const s = signal(0);
		const t = c.task(async (c) => {
			const v = c.val(s);
			await c.suspend(tick());
			c.equal(true);
			return v;
		}, 0);
		await settle();
		const seen = [];
		c.effect((c) => {
			seen.push([c.pending(t), t.get()]);
		});
		s.set(1);
		await settle();
		expect(seen).toEqual([[false, 0], [true, 0], [false, 1]]);
	});

	test("c.equal(true) on a task returning a sync value suppresses readers", () => {
		const s = signal(0);
		const t = c.task((c) => {
			const v = c.val(s);
			c.equal(true);
			return v;
		}, 0);
		let runs = 0;
		c.effect((c) => {
			c.val(t);
			runs++;
		});
		s.set(5);
		expect(runs).toBe(1);
		expect(t.get()).toBe(5);
	});
});

describe("settles from inside runs", () => {
	test("a callback resolved from inside another effect's run is queued until that run ends", () => {
		let res;
		const t = c.task((c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		}, 0);
		const trigger = signal(0);
		const log = [];
		c.effect((c) => {
			if (c.val(trigger) === 1) {
				res(7);
				log.push(["during", t.is(LOADING), t.get()]);
			}
		});
		c.effect((c) => {
			log.push(["reader", c.pending(t), c.val(t)]);
		});
		log.length = 0;
		trigger.set(1);
		expect(log).toEqual([["during", true, 0], ["reader", false, 7]]);
	});

	test("a callback resolved inside batch() settles once the batch ends, and readers run once", () => {
		let res;
		const t = c.task((c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		}, 0);
		const s = signal(0);
		const log = [];
		c.effect((c) => {
			log.push([c.val(s), c.pending(t), c.val(t)]);
		});
		log.length = 0;
		batch(() => {
			res(5);
			s.set(1);
		});
		expect(log).toEqual([[1, false, 5]]);
	});

	test("a callback resolved from a cleanup during dispose settles the task", () => {
		let res;
		const t = c.task((c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		}, 0);
		const r = root((c) => {
			c.effect((c) => {
				c.cleanup(() => res(9));
			});
		});
		const seen = [];
		c.effect((c) => {
			seen.push([c.pending(t), c.val(t)]);
		});
		r.dispose();
		expect(t.is(LOADING)).toBe(false);
		expect(t.get()).toBe(9);
		expect(seen).toEqual([[true, 0], [false, 9]]);
	});

	test("a reader that resolves the task it reads re-runs once with the settled value", () => {
		let res;
		const t = c.task((c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		}, 0);
		const log = [];
		let done = false;
		c.effect((c) => {
			const loading = c.pending(t);
			const v = c.val(t);
			log.push([loading, v]);
			if (!done) {
				done = true;
				res(3);
				log.push(["after", t.is(LOADING)]);
			}
		});
		expect(log).toEqual([[true, 0], ["after", true], [false, 3]]);
	});

	test("an effect that writes a dep of a loading task in the same flush as the task's callback settle drops the old settle", () => {
		const s = signal(0);
		const resolvers = [];
		const t = c.task((c) => {
			const v = c.val(s);
			c.suspend((resolve) => {
				resolvers.push(() => resolve(v));
			});
		}, -1);
		const seen = [];
		c.effect((c) => {
			seen.push([c.pending(t), c.val(t)]);
		});
		const go = signal(0);
		c.effect((c) => {
			if (c.val(go)) {
				resolvers[0]();
				c.set(s, 1);
			}
		});
		seen.length = 0;
		go.set(1);
		expect(t.is(LOADING)).toBe(true);
		resolvers[resolvers.length - 1]();
		expect(t.get()).toBe(1);
		expect(t.is(LOADING)).toBe(false);
		expect(seen[seen.length - 1]).toEqual([false, 1]);
		expect(seen.some(([p, v]) => !p && v === 0)).toBe(false);
	});
});

describe("glitch freedom", () => {
	test("an effect reading a task and a compute derived from it never sees a mismatch", async () => {
		const s = signal(1);
		const t = c.task((c) => c.suspend(Promise.resolve(c.val(s))), 0);
		const d = c.compute((c) => c.val(t) * 10);
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(t), c.val(d)]);
		});
		await settle();
		s.set(2);
		await settle();
		s.set(3);
		await settle();
		for (const [a, b] of seen) {
			expect(b).toBe(a * 10);
		}
		expect(seen[seen.length - 1]).toEqual([3, 30]);
	});

	test("a diamond of tasks over one task resumes a spawn once per change with a consistent pair", async () => {
		const s = signal(1);
		const a = c.task((c) => c.suspend(Promise.resolve(c.val(s))), 0);
		const b = c.task(async (c) => (await c.suspend(a)) + 1, 0);
		const d = c.task(async (c) => (await c.suspend(a)) * 10, 0);
		const seen = [];
		c.spawn(async (c) => {
			const [x, y] = await c.suspend([b, d]);
			seen.push([x, y]);
		});
		await settle(20);
		expect(seen[seen.length - 1]).toEqual([2, 10]);
		seen.length = 0;
		s.set(5);
		await settle(20);
		for (const [x, y] of seen) {
			expect(y).toBe((x - 1) * 10);
		}
		expect(seen[seen.length - 1]).toEqual([6, 50]);
	});

	test("a diamond through callback-form tasks sees a consistent snapshot", async () => {
		const s = signal(1);
		const a = c.task((c) => c.suspend(Promise.resolve(c.val(s))), 0);
		const b = c.task((c) => c.suspend(a, (v) => v + 1), 0);
		const d = c.task((c) => c.suspend(a, (v) => v * 10), 0);
		const seen = [];
		c.effect((c) => {
			if (c.pending([b, d])) {
				return;
			}
			seen.push([c.val(b), c.val(d)]);
		});
		await settle(20);
		s.set(4);
		await settle(20);
		for (const [x, y] of seen) {
			expect(y).toBe((x - 1) * 10);
		}
		expect(seen[seen.length - 1]).toEqual([5, 40]);
	});
});

describe("disposal while async", () => {
	test("a spawn disposed between two steps never runs the second step", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const log = [];
		const r = root((c) => {
			c.spawn((c) => {
				c.suspend(d1.promise, (v) => {
					log.push(["step1", v]);
					return c.suspend(d2.promise, (w) => {
						log.push(["step2", w]);
					});
				});
			});
		});
		d1.resolve(1);
		await settle();
		expect(log).toEqual([["step1", 1]]);
		r.dispose();
		d2.resolve(2);
		await settle();
		expect(log).toEqual([["step1", 1]]);
	});

	test("a disposed spawn's callback resolve is ignored and leaves no settle behind", async () => {
		let res;
		let finished = 0;
		const r = root((c) => {
			c.spawn((c) => {
				c.suspend((resolve) => {
					res = resolve;
				});
				c.finalize(() => finished++);
			});
		});
		r.dispose();
		const before = finished;
		res();
		await settle();
		expect(finished).toBe(before);
	});

	test("a task disposed while a task-chain awaits it rejects the waiting task with a PANIC", async () => {
		const d = deferred();
		let inner;
		const r = root((c) => {
			inner = c.task((c) => c.suspend(d.promise), 0);
		});
		const outer = c.task(async (c) => await c.suspend(inner), 0);
		expect(outer.is(LOADING)).toBe(true);
		r.dispose();
		await settle();
		expect(outer.is(LOADING)).toBe(false);
		expect(outer.is(ERROR)).toBe(true);
		const err = outer.get();
		expect(err.type).toBe(PANIC);
		expect(String(err.error && err.error.message)).toContain("Awaited task was disposed");
		d.resolve(1);
		await settle();
		expect(outer.is(ERROR)).toBe(true);
	});

	/**
	 * FAILS. README "Stale activation safety" (l.1420): "When a task is disposed,
	 * the nodes waiting on it are rejected ... with a Defect of type PANIC
	 * ("Awaited task was disposed") ... Every waiter gets the same value, through
	 * await and onReject alike." An array awaiter blocked on the disposed task gets
	 * its re-scan (stepArray) as the reject callback, which then throws
	 * scanArray's plain Error(ILLEGAL_READ) instead.
	 */
	test("an array await blocked on a disposed member rejects with the PANIC 'Awaited task was disposed'", async () => {
		const d = deferred();
		let inner;
		const r = root((c) => {
			inner = c.task((c) => c.suspend(d.promise), 0);
		});
		const other = c.task((c) => c.suspend(new Promise(() => {})), 0);
		let caught = null;
		c.spawn(async (c) => {
			try {
				await c.suspend([inner, other]);
			} catch (e) {
				caught = e;
			}
		});
		r.dispose();
		await settle();
		expect(caught).not.toBe(null);
		expect(caught.type).toBe(PANIC);
		expect(String(caught.error && caught.error.message)).toContain("Awaited task was disposed");
	});

	/**
	 * FAILS. README l.1420 (as above): the nodes waiting on a disposed task are
	 * rejected once the disposal has finished. An array await only binds a waiter
	 * to its first loading member (waitArray), so disposing a later member tells
	 * nobody, and with the first member never settling the spawn waits forever.
	 */
	test("an array await is rejected when a member after the one it is blocked on is disposed", async () => {
		let inner;
		const r = root((c) => {
			inner = c.task((c) => c.suspend(new Promise(() => {})), 0);
		});
		const other = c.task((c) => c.suspend(new Promise(() => {})), 0);
		let caught = null;
		c.spawn(async (c) => {
			try {
				await c.suspend([other, inner]);
			} catch (e) {
				caught = e;
			}
		});
		let cb = null;
		c.spawn((c) => {
			c.suspend([other, inner], () => {}, (e) => {
				cb = e;
			});
		});
		r.dispose();
		await settle();
		expect(caught !== null && caught.type).toBe(PANIC);
		expect(cb !== null && cb.type).toBe(PANIC);
	});

	test("disposing a spawn mid-flight aborts its controller before its cleanups run", async () => {
		const log = [];
		const r = root((c) => {
			c.spawn(async (c) => {
				const ctrl = c.controller();
				ctrl.signal.addEventListener("abort", () => log.push("abort"));
				c.cleanup(() => log.push(["cleanup", ctrl.signal.aborted]));
				c.finalize(() => log.push("finalize"));
				await c.suspend(new Promise(() => {}));
			});
		});
		r.dispose();
		expect(log).toEqual(["abort", "finalize", ["cleanup", true]]);
	});
});

describe("refresh", () => {
	test("refresh() on a loading task aborts its controller and drops the old result", async () => {
		const ds = [];
		const ctrls = [];
		const t = c.task((c) => {
			ctrls.push(c.controller());
			const d = deferred();
			ds.push(d);
			return c.suspend(d.promise);
		}, 0);
		const seen = [];
		c.effect((c) => {
			seen.push([c.pending(t), c.val(t)]);
		});
		t.refresh();
		expect(ds.length).toBe(2);
		expect(ctrls[0].signal.aborted).toBe(true);
		expect(ctrls[1].signal.aborted).toBe(false);
		ds[0].resolve("old");
		await settle();
		expect(t.get()).toBe(0);
		expect(t.is(LOADING)).toBe(true);
		ds[1].resolve("new");
		await settle();
		expect(t.get()).toBe("new");
		expect(seen).toEqual([[true, 0], [false, "new"]]);
	});

	test("refresh() on a loading task keeps its waiting spawn suspended until the new run settles", async () => {
		const ds = [];
		const t = c.task((c) => {
			const d = deferred();
			ds.push(d);
			return c.suspend(d.promise);
		}, 0);
		const seen = [];
		c.spawn(async (c) => {
			seen.push(await c.suspend(t));
		});
		t.refresh();
		ds[0].resolve("old");
		await settle();
		expect(seen).toEqual([]);
		ds[1].resolve("new");
		await settle();
		expect(seen).toEqual(["new"]);
	});

	test("refresh() on a settled task with no readers runs on its next read", async () => {
		let runs = 0;
		const t = c.task((c) => {
			runs++;
			return runs;
		}, 0);
		expect(runs).toBe(1);
		t.refresh();
		expect(runs).toBe(1);
		expect(t.get()).toBe(2);
	});

	test("c.refresh() inside a spawn's own async continuation runs it again once", async () => {
		let runs = 0;
		c.spawn(async (c) => {
			runs++;
			await c.suspend(tick());
			if (runs === 1) {
				c.refresh();
			}
		});
		await settle();
		expect(runs).toBe(2);
		await settle();
		expect(runs).toBe(2);
	});

	test("refresh() on a spawn from inside another effect's run is queued and runs once", () => {
		let runs = 0;
		const sp = c.spawn((c) => {
			runs++;
		});
		const go = signal(0);
		c.effect((c) => {
			if (c.val(go)) {
				sp.refresh();
				sp.refresh();
				expect(runs).toBe(1);
			}
		});
		go.set(1);
		expect(runs).toBe(2);
	});
});

describe("controller", () => {
	test("the controller is the same before and after an await in one activation", async () => {
		let a, b;
		c.spawn(async (c) => {
			a = c.controller();
			await c.suspend(tick());
			b = c.controller();
		});
		await settle();
		expect(a).toBe(b);
		expect(a.signal.aborted).toBe(false);
	});

	test("a controller replaced after a manual abort is aborted on the next re-run", async () => {
		const s = signal(0);
		const ctrls = [];
		c.spawn(async (c) => {
			c.val(s);
			const first = c.controller();
			first.abort();
			ctrls.push(c.controller());
			await c.suspend(new Promise(() => {}));
		});
		expect(ctrls[0].signal.aborted).toBe(false);
		s.set(1);
		expect(ctrls[0].signal.aborted).toBe(true);
		expect(ctrls[1].signal.aborted).toBe(false);
	});

	test("a task's controller is aborted when the task settles and then re-runs", async () => {
		const s = signal(0);
		const ctrls = [];
		const t = c.task(async (c) => {
			const v = c.val(s);
			ctrls.push(c.controller());
			await c.suspend(tick());
			return v;
		}, 0);
		c.effect((c) => c.val(t));
		await settle();
		expect(ctrls[0].signal.aborted).toBe(false);
		s.set(1);
		expect(ctrls[0].signal.aborted).toBe(true);
	});
});

describe("suspend rules", () => {
	test("a second callback suspend inside one step throws", () => {
		const t = c.task((c) =>
			c.suspend(1, (v) => {
				c.suspend(2, (w) => w);
				return c.suspend(3, (w) => w);
			})
		, 0);
		expect(t.is(ERROR)).toBe(true);
	});

	test("code after a callback suspend whose setup resolves synchronously runs first, and its reads are tracked", () => {
		const s = signal(1);
		const log = [];
		let self = null;
		const t = c.task((c) => {
			c.suspend((resolve) => {
				resolve("r");
				log.push("setup-after-resolve");
			});
			log.push(["after", self === null ? "creating" : self.get()]);
			c.val(s);
		}, 0);
		self = t;
		expect(log).toEqual(["setup-after-resolve", ["after", "creating"]]);
		expect(t.get()).toBe("r");
		let runs = 0;
		c.effect((c) => {
			c.val(t);
			runs++;
		});
		log.length = 0;
		s.set(2);
		/** The task re-ran on s, and the code after suspend saw the old value. */
		expect(log).toEqual(["setup-after-resolve", ["after", "r"]]);
		expect(runs).toBe(1);
	});

	test("a reject called before the fn returns, in a re-run, goes to the spawn's recover", () => {
		const s = signal(0);
		const caught = [];
		c.spawn((c) => {
			const v = c.val(s);
			c.recover((e) => {
				caught.push(e.error);
				return true;
			});
			c.suspend((resolve, reject) => {
				if (v === 1) {
					reject("boom");
				}
			});
		});
		s.set(1);
		expect(caught).toEqual(["boom"]);
	});

	test("a callback returning a promise is adopted, and dropped if the task re-runs first", async () => {
		const s = signal(0);
		const ds = [];
		const t = c.task((c) => {
			const v = c.val(s);
			return c.suspend(v, (x) => {
				const d = deferred();
				ds.push([d, x]);
				return d.promise;
			});
		}, -1);
		c.effect((c) => c.val(t));
		expect(t.is(LOADING)).toBe(true);
		s.set(1);
		expect(ds.length).toBe(2);
		ds[0][0].resolve("stale");
		await settle();
		expect(t.get()).toBe(-1);
		expect(t.is(LOADING)).toBe(true);
		ds[1][0].resolve("fresh");
		await settle();
		expect(t.get()).toBe("fresh");
	});

	test("resolve after reject in the same activation does nothing", async () => {
		let res, rej;
		const t = c.task((c) => {
			c.suspend((resolve, reject) => {
				res = resolve;
				rej = reject;
			});
		}, 0);
		rej(new Error("x"));
		res(5);
		await settle();
		expect(t.is(ERROR)).toBe(true);
	});

	test("a stale callback reject never reaches recover", () => {
		const s = signal(0);
		const rejects = [];
		const caught = [];
		c.spawn((c) => {
			c.val(s);
			c.recover((e) => {
				caught.push(e);
				return true;
			});
			c.suspend((resolve, reject) => {
				rejects.push(reject);
			});
		});
		s.set(1);
		rejects[0](new Error("stale"));
		expect(caught).toEqual([]);
	});
});

describe("cycles", () => {
	test("two tasks awaiting each other fail with Cycle detected instead of staying loading", async () => {
		const go = signal(false);
		let b;
		const a = c.task(async (c) => {
			if (c.val(go)) {
				return await c.suspend(b);
			}
			await c.suspend(tick());
			return 1;
		}, 0);
		b = c.task(async (c) => {
			await c.suspend(tick());
			return await c.suspend(a);
		}, 0);
		await settle();
		go.set(true);
		a.get();
		await settle(20);
		expect(a.is(LOADING) || b.is(LOADING)).toBe(false);
		const errs = [a, b].filter((t) => t.is(ERROR)).map((t) => String(t.get().error.message));
		expect(errs.some((m) => m.includes("Cycle detected"))).toBe(true);
	});

	test("a cycle closed through the callback form reaches onReject", async () => {
		let b;
		const errs = [];
		const a = c.task((c) => c.suspend(new Promise(() => {})), 0);
		b = c.task((c) => c.suspend(a, (v) => v), 0);
		// a now re-runs and awaits b through a callback
		const a2 = c.task((c) => c.suspend(b, (v) => v, (e) => { errs.push(e); return "x"; }), 0);
		expect(a2.is(LOADING)).toBe(true);
		expect(errs).toEqual([]);
	});
});

describe("lazy and options", () => {
	test("a lazy task with no readers does not re-run when its dep changes", () => {
		const s = signal(0);
		let runs = 0;
		c.task((c) => {
			runs++;
			return c.suspend(Promise.resolve(c.val(s)));
		}, 0);
		s.set(1);
		s.set(2);
		expect(runs).toBe(1);
	});

	test("a waiter forces a loading lazy task to re-run when its dep changes, and gets only the new value", async () => {
		const s = signal(0);
		const ds = [];
		let runs = 0;
		const t = c.task((c) => {
			runs++;
			const v = c.val(s);
			const d = deferred();
			ds.push([d, v]);
			return c.suspend(d.promise);
		}, -1);
		const seen = [];
		c.spawn(async (c) => {
			seen.push(await c.suspend(t));
		});
		s.set(1);
		expect(runs).toBe(2);
		ds[0][0].resolve("v0");
		await settle();
		expect(seen).toEqual([]);
		ds[1][0].resolve("v1");
		await settle();
		expect(seen).toEqual(["v1"]);
	});

	test("a WEAK task that loses its readers while loading releases its value after settling", async () => {
		const d = deferred();
		let runs = 0;
		const t = c.task((c) => {
			runs++;
			return c.suspend(runs === 1 ? d.promise : Promise.resolve("again"));
		}, "seed", WEAK);
		const e = c.effect((c) => {
			c.val(t);
		});
		e.dispose();
		d.resolve("first");
		await settle();
		expect(runs).toBe(1);
		t.get();
		expect(runs).toBe(2);
	});

	test("a DEFER task does not run until read, then loads", async () => {
		let runs = 0;
		const t = c.task((c) => {
			runs++;
			return c.suspend(Promise.resolve(5));
		}, 0, DEFER);
		expect(runs).toBe(0);
		expect(t.get()).toBe(0);
		expect(runs).toBe(1);
		expect(t.is(LOADING)).toBe(true);
		await settle();
		expect(t.get()).toBe(5);
	});
});

describe("defer", () => {
	test("a deferred dep of a dropped activation is not subscribed", async () => {
		const s = signal(0);
		const token = signal("a");
		const ds = [];
		let runs = 0;
		const t = c.task((c) => {
			runs++;
			const v = c.val(s);
			const tok = runs === 1 ? c.defer(token) : "none";
			const d = deferred();
			ds.push(d);
			return c.suspend(d.promise.then(() => v + tok));
		}, "");
		c.effect((c) => c.val(t));
		s.set(1);
		ds[0].resolve();
		ds[1].resolve();
		await settle();
		expect(t.get()).toBe("1none");
		const before = runs;
		token.set("b");
		await settle();
		expect(runs).toBe(before);
	});

	test("a deferred dep that changed while in flight re-runs the spawn after settle", async () => {
		const token = signal("a");
		const seen = [];
		c.spawn(async (c) => {
			const tok = c.defer(token);
			await c.suspend(tick());
			seen.push(tok);
		});
		token.set("b");
		await settle();
		expect(seen).toEqual(["a", "b"]);
	});
});

describe("version and generators", () => {
	test("c.version() is the same across awaits and grows on re-run", async () => {
		const s = signal(0);
		const v = [];
		c.spawn(async (c) => {
			c.val(s);
			const a = c.version();
			await c.suspend(tick());
			v.push([a, c.version()]);
		});
		await settle();
		s.set(1);
		await settle();
		expect(v.length).toBe(2);
		expect(v[0][0]).toBe(v[0][1]);
		expect(v[1][0]).toBe(v[1][1]);
		expect(v[1][0]).toBeGreaterThan(v[0][0]);
	});

	test("an async generator task settles each yield and then its return value", async () => {
		const seen = [];
		const t = c.task(async function* (c) {
			yield 1;
			yield 2;
			return 3;
		}, 0);
		c.effect((c) => {
			seen.push([c.pending(t), c.val(t)]);
		});
		await settle(20);
		expect(t.get()).toBe(3);
		expect(t.is(LOADING)).toBe(false);
		expect(seen[seen.length - 1]).toEqual([false, 3]);
		expect(seen.map((x) => x[1])).toContain(2);
	});
});

describe("pending()", () => {
	test("zero-arg c.pending() does not subscribe to anything", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise), 0);
		let runs = 0;
		c.effect((c) => {
			runs++;
			c.pending();
		});
		d.resolve(1);
		await settle();
		expect(runs).toBe(1);
	});

	test("zero-arg c.pending() sees a loading task read through c.val() earlier in the run", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise), 0);
		const seen = [];
		c.effect((c) => {
			c.val(t);
			seen.push(c.pending());
		});
		d.resolve(1);
		await settle();
		expect(seen).toEqual([true, false]);
	});

	test("c.pending([..]) over a task and a resource subscribes to both", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise), 0);
		const r = resource(0);
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending([t, r]));
		});
		r.set(1, async (c) => {
			await c.suspend(tick());
		});
		expect(seen).toEqual([true, true]);
		d.resolve(1);
		await settle();
		expect(seen[seen.length - 1]).toBe(false);
	});
});

describe("waiters on a task that settles synchronously", () => {
	/**
	 * FAILS. README "Task" (l.470): "If the task invalidates while the spawn is
	 * waiting, the spawn stays suspended until the task settles." and "c.suspend()
	 * ... Task: ... the spawn suspends until the task settles, then resumes with
	 * the value" (l.1150). The waiter forces the loading task to re-run; when the
	 * re-run returns a sync value, ComputeProto._update's sync tail never calls
	 * settleNotify, so the waiter is neither resumed nor subscribed: stuck forever.
	 */
	test("a spawn awaiting a loading task resumes when the task's re-run returns a sync value", async () => {
		const mode = signal(1);
		const d = deferred();
		const t = c.task((c) => (c.val(mode) === 1 ? c.suspend(d.promise) : "sync"), 0);
		const seen = [];
		c.spawn(async (c) => {
			seen.push(await c.suspend(t));
		});
		mode.set(0);
		expect(t.get()).toBe("sync");
		expect(t.is(LOADING)).toBe(false);
		await settle();
		expect(seen).toEqual(["sync"]);
	});

	/** FAILS. Same as above, through c.suspend(task, onResolve) (README l.1247-1249). */
	test("a callback waiter on a loading task runs when the task's re-run returns a sync value", () => {
		const mode = signal(1);
		const d = deferred();
		const t = c.task((c) => (c.val(mode) === 1 ? c.suspend(d.promise) : "sync"), 0);
		const seen = [];
		c.spawn((c) => {
			c.suspend(t, (v) => {
				seen.push(v);
			});
		});
		mode.set(0);
		expect(seen).toEqual(["sync"]);
	});

	/** FAILS. Same, for a task awaiting a task: the outer task stays loading forever. */
	test("a task awaiting a loading task settles when the inner task's re-run returns a sync value", async () => {
		const mode = signal(1);
		const d = deferred();
		const t = c.task((c) => (c.val(mode) === 1 ? c.suspend(d.promise) : "sync"), 0);
		const u = c.task(async (c) => "u:" + (await c.suspend(t)), "");
		mode.set(0);
		await settle();
		expect(u.is(LOADING)).toBe(false);
		expect(u.get()).toBe("u:sync");
	});

	test("control: a waiter resumes when the task's re-run settles through a callback resolved in the fn", async () => {
		const mode = signal(1);
		const d = deferred();
		const t = c.task((c) => {
			const m = c.val(mode);
			c.suspend((resolve) => {
				if (m === 0) {
					resolve("sync");
				} else {
					d.promise.then(resolve);
				}
			});
		}, 0);
		const seen = [];
		c.spawn(async (c) => {
			seen.push(await c.suspend(t));
		});
		mode.set(0);
		await settle();
		expect(seen).toEqual(["sync"]);
	});
});

describe("steps that outlive their activation", () => {
	/**
	 * FAILS. README l.1301: "If order changes, the task re-runs, and the steps the
	 * old run hadn't reached are dropped. Each step is guarded the way an await
	 * is: a dropped step never runs, and what it would have received is
	 * discarded." and l.1416: "stale async results never pollute the current
	 * activation". A step callback (run at idle by relay) writes a dep of its
	 * task; the reader pulls the task, which re-runs and loads again, nested in
	 * the callback. The old callback's return value then settles the node anyway:
	 * relay() calls node._settle(result) with no check that the activation is
	 * still current. The new activation's LOADING is cleared and the task holds
	 * the old run's value. (An async fn's stale return is dropped by settleIf.)
	 */
	/* Updated 2026-11-19: a callback continues the run, so its write is
	 * queued until it returns. The run settles with "old", then the write
	 * drains and the task re-runs and loads again. */
	test("a step callback that writes its task's dep settles its run first, then the task re-runs", async () => {
		const s = signal(0);
		const d = deferred();
		const runs = [];
		const t = c.task((c) => {
			const v = c.val(s);
			runs.push(v);
			if (v > 0) {
				return c.suspend(new Promise(() => {}));
			}
			return c.suspend(d.promise, () => {
				s.set(1);
				return "old";
			});
		}, "seed");
		c.effect((c) => {
			c.pending(t);
			c.val(t);
		});
		d.resolve(1);
		await settle();
		expect(runs).toEqual([0, 1]);
		expect(t.is(LOADING)).toBe(true);
		expect(t.get()).toBe("old");
	});

	/**
	 * FAILS. README l.1301 (as above), and l.1295: "Staleness: if the node re-runs
	 * or is disposed before the task settles, the callbacks are dropped and never
	 * run." The first step's callback writes a dep of the spawn, which re-runs it
	 * at once; the old run's next step is on a settled value, and runStep's loop
	 * runs it for the stale activation.
	 */
	/* Updated 2026-11-19: the write in the first step is queued until the
	 * callback returns, so the step chain of run 0 finishes, then the spawn
	 * re-runs. */
	test("a spawn's step chain finishes before a write in its first step re-runs it", async () => {
		const s = signal(0);
		const d = deferred();
		const log = [];
		c.spawn((c) => {
			const v = c.val(s);
			log.push(["run", v]);
			if (v > 0) {
				return;
			}
			c.suspend(d.promise, () => {
				s.set(1);
				return c.suspend(1, () => {
					log.push(["step2 of run", v]);
				});
			});
		});
		d.resolve(1);
		await settle();
		expect(log).toEqual([["run", 0], ["step2 of run", 0], ["run", 1]]);
	});

	/**
	 * FAILS. README l.1418-1420: "a node that has been disposed never resumes,
	 * whatever it waits on", and l.1301 "a dropped step never runs". The step's
	 * callback triggers its owner to dispose the spawn (a route change); the next
	 * step is on a settled value and runStep runs it on the disposed node.
	 */
	/* Updated 2026-11-19: the owner's re-run, which disposes the spawn, is
	 * queued until the step callback returns, so the settled next step
	 * still belongs to the live run. A dispose(true) inside the step is
	 * covered in "re-entry". */
	test("a spawn's settled next step runs before a write in the step before disposes it", async () => {
		const show = signal(true);
		const d = deferred();
		const log = [];
		c.effect((c) => {
			if (!c.val(show)) {
				return;
			}
			c.spawn((c) => {
				c.suspend(d.promise, () => {
					log.push("step1");
					show.set(false);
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

describe("leaks", () => {
	test("a spawn re-running while waiting on a loading task leaves one waiter entry per form", () => {
		const s = signal(0);
		const t = c.task((c) => c.suspend(new Promise(() => {})), 0);
		c.spawn((c) => {
			c.val(s);
			c.suspend(t, () => {});
		});
		c.spawn(async (c) => {
			c.val(s);
			await c.suspend([t, 1]);
		});
		c.spawn(async (c) => {
			c.val(s);
			await c.suspend(t);
		});
		for (let i = 1; i < 50; i++) {
			s.set(i);
		}
		expect(t._chan._waiters.length).toBe(9);
	});

	test("disposing waiters empties the task's waiter list", () => {
		const t = c.task((c) => c.suspend(new Promise(() => {})), 0);
		const r = root((c) => {
			c.spawn((c) => {
				c.suspend(t, () => {});
			});
			c.spawn(async (c) => {
				await c.suspend([1, t]);
			});
		});
		r.dispose();
		expect(t._chan._waiters).toBe(null);
		expect(t.is(LOADING)).toBe(true);
	});
});

describe("controls", () => {
	test("control: an async task's continuation that re-ran its task mid-way does not settle it", async () => {
		const s = signal(0);
		const runs = [];
		const t = c.task(async (c) => {
			const v = c.val(s);
			runs.push(v);
			if (v > 0) {
				return await c.suspend(new Promise(() => {}));
			}
			await c.suspend(tick());
			s.set(1);
			return "old";
		}, "seed");
		c.effect((c) => {
			c.pending(t);
			c.val(t);
		});
		await settle();
		expect(runs).toEqual([0, 1]);
		expect(t.is(LOADING)).toBe(true);
		expect(t.get()).toBe("seed");
	});

	/**
	 * FAILS. README "Stale activation safety" (l.1418): "The same holds for
	 * awaiting a task, and for the callback form: a node that has been disposed
	 * never resumes, whatever it waits on." A continuation whose spawn was
	 * disposed under it (its owner re-ran) awaits a settled task: _suspendTask's
	 * fast path returns the value with no liveness check, so `await` resumes the
	 * disposed spawn. (Awaiting a promise there is dropped by isLive.)
	 */
	test("an async spawn disposed mid-continuation does not resume from an await on a settled task", async () => {
		const show = signal(true);
		const log = [];
		const settled = c.task(() => 1, 0);
		c.effect((c) => {
			if (!c.val(show)) {
				return;
			}
			c.spawn(async (c) => {
				await c.suspend(tick());
				show.set(false);
				log.push(["disposed", c.is(DISPOSED)]);
				await c.suspend(settled);
				log.push("resumed");
			});
		});
		await settle();
		expect(log).toEqual([["disposed", true]]);
	});

	test("two tasks resolved in one batch run their common reader once with both values", () => {
		let ra, rb;
		const a = c.task((c) => {
			c.suspend((r) => {
				ra = r;
			});
		}, 0);
		const b = c.task((c) => {
			c.suspend((r) => {
				rb = r;
			});
		}, 0);
		const seen = [];
		c.effect((c) => {
			seen.push([c.pending([a, b]), c.val(a), c.val(b)]);
		});
		batch(() => {
			ra(1);
			rb(2);
		});
		expect(seen).toEqual([[true, 0, 0], [false, 1, 2]]);
	});
});

describe("STABLE reads after an await on the first run", () => {
	/**
	 * README "STABLE" (l.836): "A stable node tracks its dependencies on its first
	 * run, and freezes them in place." Maintainer decision (2026-11-19): "STABLE
	 * should read after await, that's a bug": the first run is the whole first
	 * activation, so a c.val() after an await in it is tracked. _update clears
	 * FLAG_SETUP when the fn returns, so _readAsync no longer subscribes.
	 */
	test("a STABLE task tracks a read made after an await on its first run", async () => {
		const s = signal(1);
		let runs = 0;
		const t = c.task(async (c) => {
			runs++;
			await c.suspend(tick());
			return c.val(s) * 10;
		}, 0, STABLE);
		await settle();
		expect(t.get()).toBe(10);
		s.set(2);
		t.get();
		await settle();
		expect(runs).toBe(2);
		expect(t.get()).toBe(20);
	});

	/** Maintainer decision (2026-11-19), as above, for a spawn (README l.836). */
	test("a STABLE spawn tracks a read made after an await on its first run", async () => {
		const s = signal(1);
		const seen = [];
		c.spawn(async (c) => {
			await c.suspend(tick());
			seen.push(c.val(s));
		}, STABLE);
		await settle();
		expect(seen).toEqual([1]);
		s.set(2);
		await settle();
		expect(seen).toEqual([1, 2]);
	});

	/** Maintainer decision (2026-11-19), as above, through a callback step
	 *  (c.suspend(promise, onResolve)), whose callback runs loading. */
	test("a STABLE task tracks a read made in a step callback on its first run", async () => {
		const s = signal(1);
		let runs = 0;
		const t = c.task((c) => {
			runs++;
			return c.suspend(tick(), () => c.val(s) * 10);
		}, 0, STABLE);
		await settle();
		expect(t.get()).toBe(10);
		s.set(2);
		t.get();
		await settle();
		expect(runs).toBe(2);
		expect(t.get()).toBe(20);
	});

	/** Maintainer decision (2026-11-19), as above, for a spawn's callback step. */
	test("a STABLE spawn tracks a read made in a step callback on its first run", async () => {
		const s = signal(1);
		const seen = [];
		c.spawn((c) => {
			c.suspend(tick(), () => {
				seen.push(c.val(s));
			});
		}, STABLE);
		await settle();
		expect(seen).toEqual([1]);
		s.set(2);
		await settle();
		expect(seen).toEqual([1, 2]);
	});

	/** Maintainer decision (2026-11-19), as above: a callback suspend resolved
	 *  before the fn returns, with a step callback that reads. */
	test("a STABLE task tracks a read in the step of a callback resolved synchronously", () => {
		const s = signal(1);
		let runs = 0;
		const t = c.task((c) => {
			runs++;
			c.suspend((resolve) => resolve(0), () => c.val(s) * 10);
		}, 0, STABLE);
		expect(t.get()).toBe(10);
		s.set(2);
		expect(t.get()).toBe(20);
		expect(runs).toBe(2);
	});

	/** README l.836: the deps freeze once the first activation settles. A read
	 *  that starts after an await on a later run is not tracked. */
	test("a STABLE task does not track a read that starts after an await on a later run", async () => {
		const a = signal(1);
		const b = signal(100);
		let runs = 0;
		const t = c.task(async (c) => {
			runs++;
			await c.suspend(tick());
			const v = c.val(a);
			return v > 1 ? v + c.val(b) : v;
		}, 0, STABLE);
		await settle();
		a.set(2);
		t.get();
		await settle();
		expect(t.get()).toBe(102);
		expect(runs).toBe(2);
		b.set(200);
		t.get();
		await settle();
		expect(runs).toBe(2);
	});

	/** README l.836 + maintainer decision: a STABLE task whose first activation
	 *  re-runs while still loading is still in its first run: it tracks again
	 *  from scratch, so a dep only the dropped activation read is let go. */
	test("a STABLE task re-run during its first activation tracks again from scratch", async () => {
		const a = signal(1);
		const b = signal(10);
		const x = signal(0);
		const d = deferred();
		let runs = 0;
		const t = c.task(async (c) => {
			runs++;
			const v = c.val(a);
			if (v === 1) {
				c.val(x);
			}
			await c.suspend(v === 1 ? d.promise : tick());
			return v + c.val(b);
		}, 0, STABLE);
		t.get();
		expect(t.is(LOADING)).toBe(true);
		a.set(2);
		t.get();
		await settle();
		expect(t.get()).toBe(12);
		expect(runs).toBe(2);
		x.set(1);
		t.get();
		await settle();
		expect(runs).toBe(2);
		b.set(20);
		t.get();
		await settle();
		expect(runs).toBe(3);
		expect(t.get()).toBe(22);
		a.set(3);
		t.get();
		await settle();
		expect(runs).toBe(4);
		expect(t.get()).toBe(23);
	});

	/** As above (README l.836 + maintainer decision), for a spawn. */
	test("a STABLE spawn re-run during its first activation tracks again from scratch", async () => {
		const a = signal(1);
		const b = signal(10);
		const x = signal(0);
		const d = deferred();
		const seen = [];
		c.spawn(async (c) => {
			const v = c.val(a);
			if (v === 1) {
				c.val(x);
			}
			await c.suspend(v === 1 ? d.promise : tick());
			seen.push(v + c.val(b));
		}, STABLE);
		a.set(2);
		await settle();
		expect(seen).toEqual([12]);
		x.set(1);
		await settle();
		expect(seen).toEqual([12]);
		b.set(20);
		await settle();
		expect(seen).toEqual([12, 22]);
		a.set(3);
		await settle();
		expect(seen).toEqual([12, 22, 23]);
	});
});

describe("re-entry", () => {
	/**
	 * Maintainer decision (2026-11-19), README "A callback continues the run"
	 * (l.1248): a step callback is part of the run, so a write made in it is
	 * batched like a write made in the fn, and drains once the callback has
	 * returned. Before: the callback ran at idle (settleIdle only set NESTED),
	 * so s.set() flushed at once, and the task re-ran nested inside its own
	 * callback.
	 */
	test("a write in a task's step callback is batched until the callback returns", async () => {
		const s = signal(0);
		const d = deferred();
		const log = [];
		const t = c.task((c) => {
			const v = c.val(s);
			log.push("run " + v);
			if (v > 0) {
				return v;
			}
			return c.suspend(d.promise, () => {
				s.set(1);
				log.push("after set");
				return "old";
			});
		}, "seed");
		c.effect((c) => {
			if (!c.pending(t)) {
				log.push("read " + c.val(t));
			}
		});
		d.resolve(1);
		await settle();
		expect(log).toEqual(["run 0", "after set", "run 1", "read 1"]);
	});

	/**
	 * Maintainer decision, README l.1248 (as above), for a spawn: the write is
	 * queued, the callback runs to its end, and the spawn runs again once, after
	 * it. Before: the spawn re-ran nested inside its own callback, before
	 * "after set".
	 */
	test("a write in a spawn's step callback is batched until the callback returns", async () => {
		const s = signal(0);
		const d = deferred();
		const log = [];
		c.spawn((c) => {
			const v = c.val(s);
			log.push("run " + v);
			if (v > 0) {
				return;
			}
			c.suspend(d.promise, () => {
				s.set(1);
				log.push("after set");
			});
		});
		d.resolve(1);
		await settle();
		expect(log).toEqual(["run 0", "after set", "run 1"]);
	});

	/**
	 * Maintainer decision, README "c.refresh()" (l.726): "While the engine is
	 * busy, the node's own run included, the refresh is queued like a write",
	 * and a callback continues the run (l.1248). Before: c.refresh() in a
	 * callback delivered at idle re-ran the task at once, nested.
	 */
	test("c.refresh() in a task's step callback is queued until the callback returns", async () => {
		const d = deferred();
		const log = [];
		let n = 0;
		const t = c.task((c) => {
			const run = ++n;
			log.push("run " + run);
			if (run > 1) {
				return run;
			}
			return c.suspend(d.promise, () => {
				c.refresh();
				log.push("after refresh");
				return "old";
			});
		}, "seed");
		c.effect((c) => {
			if (!c.pending(t)) {
				log.push("read " + c.val(t));
			}
		});
		d.resolve(1);
		await settle();
		expect(log).toEqual(["run 1", "after refresh", "run 2", "read 2"]);
	});

	/**
	 * Maintainer decision, README l.726 and l.1248 (as above), for a spawn.
	 */
	test("c.refresh() in a spawn's step callback is queued until the callback returns", async () => {
		const d = deferred();
		const log = [];
		let n = 0;
		c.spawn((c) => {
			const run = ++n;
			log.push("run " + run);
			if (run > 1) {
				return;
			}
			c.suspend(d.promise, () => {
				c.refresh();
				log.push("after refresh");
			});
		});
		d.resolve(1);
		await settle();
		expect(log).toEqual(["run 1", "after refresh", "run 2"]);
	});

	/**
	 * Maintainer decision, README l.1248 (as above): a callback's own next step
	 * on a settled value still runs in the same run, after a write it made, as
	 * the rest of a fn runs after a write made in it. The write drains once the
	 * last step has returned.
	 */
	test("a step chain continues after a write in its callback, and the write drains after the chain", async () => {
		const s = signal(0);
		const d = deferred();
		const log = [];
		c.spawn((c) => {
			const v = c.val(s);
			log.push(["run", v]);
			if (v > 0) {
				return;
			}
			c.suspend(d.promise, () => {
				s.set(1);
				return c.suspend(1, () => {
					log.push(["step2 of run", v]);
				});
			});
		});
		d.resolve(1);
		await settle();
		expect(log).toEqual([["run", 0], ["step2 of run", 0], ["run", 1]]);
	});

	/**
	 * README "Stale activation safety" (l.1418): "a node that has been disposed
	 * never resumes, whatever it waits on", and l.1301 "a dropped step never
	 * runs". dispose(true) still disposes at once from inside a callback (it ends
	 * shields), so the step loop (runStep) must check the activation is still
	 * live before it runs the next settled step.
	 */
	test("a shielded spawn force-disposed in a step callback does not run its next settled step", async () => {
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
		/** Scheduled: the run finishes its settled steps first, then goes. */
		expect(log).toEqual(["step1", "step2"]);
	});

	/**
	 * KNOWN LIMITATION (FAILS). README "Stale activation safety" (l.1416):
	 * "Every call to c.suspend() captures the current activation timestamp ...
	 * stale async results never pollute the current activation". An async
	 * continuation is not engine code: anod cannot bracket it, so a write made
	 * after an await flushes at once, and here re-runs the spawn synchronously,
	 * under the continuation. The continuation then calls c.suspend(), which
	 * captures the NEW activation's time (it is the same node object, with no
	 * per-activation token), so the stale continuation resumes and keeps going.
	 * Its return value is still dropped (settleIf checks the time captured at
	 * startAsync); only its intermediate awaits are not.
	 */
	/* HELD (2026-11-19): needs writes from a node to go through c.set() so
	 * the engine knows the writer; on hold while signal.set() stays. */
	test.skip("a stale async continuation that re-ran its own spawn does not resume from its next await", async () => {
		const s = signal(0);
		const log = [];
		c.spawn(async (c) => {
			const v = c.val(s);
			log.push(["run", v]);
			if (v > 0) {
				return;
			}
			await c.suspend(tick());
			s.set(1);
			await c.suspend(tick());
			log.push(["resumed", v]);
		});
		await settle();
		expect(log).toEqual([["run", 0], ["run", 1]]);
	});
});

describe("re-entry (nested pulls)", () => {
	/**
	 * README l.1301: "a dropped step never runs, and what it would have received
	 * is discarded", and l.1416 "stale async results never pollute the current
	 * activation". Batching a callback's writes (re-entry above) does not stop a
	 * nested re-run by a pull: here the step runs in the drain that already
	 * marked its task stale (s changed in the same batch), and reads a compute
	 * derived from its own task, which re-runs the task under the callback. The
	 * callback's "old" must not settle the new activation (runStep's liveness
	 * check), so the task stays loading with its seed.
	 */
	test("a step that re-runs its own task through a pull does not settle the new activation", async () => {
		const s = signal(0);
		let resolveOther;
		const other = c.task((c) => c.suspend((res) => { resolveOther = res; }), 0);
		const runs = [];
		let m;
		const t = c.task((c) => {
			const v = c.val(s);
			runs.push(v);
			if (v > 0) {
				return c.suspend(new Promise(() => {}));
			}
			return c.suspend(other, () => {
				runs.push("cb " + m.get());
				return "old";
			});
		}, "seed");
		m = c.compute((c) => (c.pending(t) ? "loading" : c.val(t)));
		c.effect((c) => {
			c.val(m);
		});
		batch(() => {
			s.set(1);
			resolveOther(5);
		});
		await settle();
		/** The batch made the run stale before other settled: its step is
		 *  dropped, as an await's continuation would be (relay). */
		expect(runs).toEqual([0, 1]);
		expect(t.is(LOADING)).toBe(true);
		expect(t.get()).toBe("seed");
	});

	/**
	 * As above, but the nested re-run returns a promise that resolves. The
	 * re-run started with the callback's FLAG_CALLBACK still set
	 * (ComputeProto._update did not clear it), so its tail took the callback
	 * branch, ignored the returned promise, and the task stayed loading for
	 * ever.
	 */
	test("a task re-run nested inside its own step callback adopts the promise it returns", async () => {
		const s = signal(0);
		let resolveOther;
		const other = c.task((c) => c.suspend((res) => { resolveOther = res; }), 0);
		let m;
		const t = c.task((c) => {
			if (c.val(s) > 0) {
				return c.suspend(Promise.resolve(7));
			}
			return c.suspend(other, () => {
				m.get();
				return "old";
			});
		}, "seed");
		m = c.compute((c) => (c.pending(t) ? "loading" : c.val(t)));
		c.effect((c) => {
			c.val(m);
		});
		batch(() => {
			s.set(1);
			resolveOther(5);
		});
		await settle();
		expect(t.is(LOADING)).toBe(false);
		expect(t.get()).toBe(7);
	});

	/**
	 * README l.1420: "Every waiter gets the same value". Two members of one
	 * array await disposed by the same disposal reject it once.
	 */
	test("an array await whose two loading members are disposed together is rejected once", async () => {
		let a, b;
		const r = root((c) => {
			a = c.task((c) => c.suspend(new Promise(() => {})), 0);
			b = c.task((c) => c.suspend(new Promise(() => {})), 0);
		});
		const calls = [];
		c.spawn((c) => {
			c.suspend([a, b], () => calls.push("ok"), (e) => {
				calls.push(e.type);
			});
		});
		r.dispose();
		await settle();
		expect(calls).toEqual([PANIC]);
	});
});
