import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, EAGER, WEAK, STABLE, DEFER, LOADING, ERROR, DISPOSED, PANIC, REFUSE } from "#anod";

/**
 * Round 3 exploratory suite: async. Line numbers in the FAILS comments are
 * src/internal.js as of cbeeb7d. "Pre-existing" means the same failure on
 * a9865f8 (checked by importing `git show a9865f8:src/internal.js`).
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

describe("array awaits", () => {
	test("a loading member that re-runs while the array waits gives only its new value", async () => {
		const s = signal(1);
		const ds = [deferred(), deferred()];
		const t = c.task(s, (v, c) => c.suspend(ds[v - 1].promise));
		const ready = c.task(() => "ready");
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([ready, t, Promise.resolve("p")]));
		});
		s.set(2);
		ds[0].resolve("old");
		await settle();
		expect(got).toEqual([]);
		ds[1].resolve("new");
		await settle();
		expect(got).toEqual([["ready", "new", "p"]]);
	});

	test("a spawn disposed while its array waits never resumes and leaves no waiters", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const t1 = c.task((c) => c.suspend(d1.promise));
		const t2 = c.task((c) => c.suspend(d2.promise));
		const got = [];
		const sp = c.spawn(async (c) => {
			got.push(await c.suspend([t1, t2]));
		});
		sp.dispose();
		d1.resolve(1);
		d2.resolve(2);
		await settle();
		expect(got).toEqual([]);
		expect(t1._chan === null || t1._chan._waiters === null).toBe(true);
		expect(t2._chan === null || t2._chan._waiters === null).toBe(true);
	});

	test("a failing member behind a loading one fails the array once the loading one settles", async () => {
		const d = deferred();
		const loading = c.task((c) => c.suspend(d.promise));
		const failing = c.task(() => {
			throw new Error("bad");
		});
		const errs = [];
		c.spawn(async (c) => {
			c.recover((e) => {
				errs.push(e.error.message);
			});
			await c.suspend([loading, failing]);
			errs.push("resumed");
		});
		d.resolve(1);
		await settle();
		expect(errs).toEqual(["bad"]);
	});

	test("an array with callbacks in a task settles with what onResolve returns", async () => {
		const d = deferred();
		const a = c.task((c) => c.suspend(d.promise));
		const b = c.task(() => 2);
		const sum = c.task((c) => c.suspend([a, b, 3], ([x, y, z]) => x + y + z));
		expect(sum.is(LOADING)).toBe(true);
		d.resolve(1);
		await settle();
		expect(sum.get()).toBe(6);
	});

	test("an array whose member re-settles after the array resolved re-runs the spawn", async () => {
		const s = signal(1);
		const t = c.task(s, async (v, c) => {
			await c.suspend(tick());
			return v;
		});
		const got = [];
		c.spawn(async (c) => {
			const [v] = await c.suspend([t]);
			got.push(v);
		});
		await settle();
		expect(got).toEqual([1]);
		s.set(2);
		await settle();
		expect(got).toEqual([1, 2]);
	});

	test("the same promise twice in an array gives its value twice", async () => {
		const p = Promise.resolve("x");
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([p, p]));
		});
		await settle();
		expect(got).toEqual([["x", "x"]]);
	});

	test("an array task disposed while waiting leaves its members' waiter lists empty", async () => {
		const d = deferred();
		const t1 = c.task((c) => c.suspend(d.promise));
		const r = root((c) => {
			c.task((c) => c.suspend([t1]));
		});
		r.dispose();
		expect(t1._chan._waiters).toBe(null);
		d.resolve(1);
		await settle();
		expect(t1.get()).toBe(1);
	});
});

describe("step chains", () => {
	test("a chain of ten thousand settled steps finishes in one run without overflowing", () => {
		const N = 10000;
		const t = c.task((c) => {
			let step = (v) => (v >= N ? v : c.suspend(v + 1, step));
			return c.suspend(0, step);
		});
		expect(t.is(LOADING)).toBe(false);
		expect(t.get()).toBe(N);
	});

	test("a chain mixing a promise step and a task step settles with the last value", async () => {
		const d = deferred();
		const inner = c.task((c) => c.suspend(d.promise));
		const t = c.task((c) =>
			c.suspend(Promise.resolve(1), (a) => c.suspend(inner, (b) => c.suspend([a, b], ([x, y]) => x + y)))
		);
		await settle();
		expect(t.is(LOADING)).toBe(true);
		d.resolve(10);
		await settle();
		expect(t.is(LOADING)).toBe(false);
		expect(t.get()).toBe(11);
	});

	test("a re-run mid-chain drops the old chain's later steps", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const step2 = deferred();
		const log = [];
		const t = c.task(s, (v, c) =>
			c.suspend(ds[v].promise, (a) => {
				log.push("step1 run" + v);
				return c.suspend(v === 0 ? step2.promise : a, () => {
					log.push("step2 run" + v);
					return a;
				});
			})
		);
		ds[0].resolve("a");
		await settle();
		expect(log).toEqual(["step1 run0"]);
		s.set(1);
		t.get();
		step2.resolve();
		await settle();
		ds[1].resolve("b");
		await settle();
		expect(log).toEqual(["step1 run0", "step1 run1", "step2 run1"]);
		expect(t.get()).toBe("b");
	});

	test("onResolve that throws does not call onReject, and fails the task", () => {
		const src = c.task(() => 1);
		const calls = [];
		const t = c.task((c) =>
			c.suspend(
				src,
				() => {
					throw new Error("in resolve");
				},
				(e) => {
					calls.push("reject");
					return "fallback";
				}
			)
		);
		expect(calls).toEqual([]);
		expect(t.is(ERROR)).toBe(true);
		expect(c.task((c) => c.rejected(t).error.message).get()).toBe("in resolve");
	});

	test("onReject's return value settles a task after a loading member fails later", async () => {
		const d = deferred();
		const src = c.task((c) => c.suspend(d.promise));
		const t = c.task((c) => c.suspend(src, (v) => "ok" + v, (e) => "caught:" + e.error.message));
		d.reject(new Error("late"));
		await settle();
		expect(t.get()).toBe("caught:late");
		expect(t.is(ERROR)).toBe(false);
	});

	test("a step chain in a spawn reaches recover when a later step's task fails", async () => {
		const d = deferred();
		const failing = c.task((c) => c.suspend(d.promise));
		const errs = [];
		c.spawn((c) => {
			c.recover((e) => {
				errs.push(e.error.message);
			});
			c.suspend(1, () => c.suspend(failing, () => errs.push("resolved")));
		});
		d.reject(new Error("step2 failed"));
		await settle();
		expect(errs).toEqual(["step2 failed"]);
	});
});

describe("refused tasks reaching effects", () => {
	test("a spawn awaiting a refused task gets a PANIC in its recover", async () => {
		const d = deferred();
		const t = c.task(async (c) => {
			await c.suspend(d.promise);
			return c.refuse("nope");
		});
		const seen = [];
		c.spawn(async (c) => {
			c.recover((e) => {
				seen.push([e.type, e.error]);
			});
			await c.suspend(t);
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([[PANIC, "nope"]]);
	});

	test("a spawn's callback suspend on a refused task without onReject gets a PANIC in its recover", async () => {
		const d = deferred();
		const t = c.task(async (c) => {
			await c.suspend(d.promise);
			return c.refuse("nope");
		});
		const seen = [];
		c.spawn((c) => {
			c.recover((e) => {
				seen.push([e.type, e.error]);
			});
			c.suspend(t, () => seen.push("resolved"));
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([[PANIC, "nope"]]);
	});

	test("a task awaiting a refused task fails with the same Defect", async () => {
		const d = deferred();
		const t = c.task(async (c) => {
			await c.suspend(d.promise);
			return c.refuse("nope");
		});
		const w = c.task(async (c) => await c.suspend(t));
		d.resolve();
		await settle();
		const reader = c.compute((c) => c.rejected(w));
		expect(reader.get().error).toBe("nope");
		expect(reader.get()).toBe(c.compute((c) => c.rejected(t)).get());
	});

	test("an onReject given a refused task gets its Defect with type REFUSE", async () => {
		const t = c.task(async (c) => {
			await c.suspend(tick());
			return c.refuse("nope");
		});
		const seen = [];
		c.spawn((c) => {
			c.suspend(t, () => {}, (e) => {
				seen.push([e.type, e.error]);
			});
		});
		await settle();
		expect(seen).toEqual([[REFUSE, "nope"]]);
	});
});

describe("shields with async work", () => {
	test("disposing a root waits for a shielded spawn awaiting a sibling task, which still settles", async () => {
		const d = deferred();
		const log = [];
		const r = root((c) => {
			c.cleanup(() => log.push("root cleanup"));
			const t = c.task((c) => c.suspend(d.promise));
			c.spawn(async (c) => {
				c.shield();
				const v = await c.suspend(t);
				log.push("got " + v);
			});
		});
		r.dispose();
		expect(log).toEqual([]);
		d.resolve(5);
		await settle();
		expect(log).toEqual(["got 5", "root cleanup"]);
	});

	test("a shielded spawn's changes during an await re-run it once afterwards with the latest value", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred(), deferred()];
		const log = [];
		c.spawn(async (c) => {
			const v = c.val(s);
			c.shield();
			log.push("start " + v);
			await c.suspend(ds[v].promise);
			log.push("end " + v);
		});
		s.set(1);
		s.set(2);
		ds[0].resolve();
		await settle();
		expect(log).toEqual(["start 0", "end 0", "start 2"]);
	});

	test("dispose(true) of a shielded spawn waiting on a task removes it from the task's waiters", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const log = [];
		const r = root((c) => {
			c.spawn(async (c) => {
				c.shield();
				log.push(await c.suspend(t));
			});
		});
		r.dispose(true);
		expect(t._chan._waiters).toBe(null);
		d.resolve(1);
		await settle();
		expect(log).toEqual([]);
	});

	test("a shielded spawn using the setup form holds its owner's re-run until resolve", async () => {
		const s = signal(0);
		const log = [];
		let res;
		c.effect((c) => {
			const v = c.val(s);
			log.push("owner " + v);
			c.spawn((c) => {
				c.shield();
				c.suspend((resolve) => {
					res = resolve;
				});
			});
		});
		s.set(1);
		expect(log).toEqual(["owner 0"]);
		res();
		expect(log).toEqual(["owner 0", "owner 1"]);
	});

	test("a shielded spawn awaiting a task that its owner's teardown disposes is told, and completes", async () => {
		const d = deferred();
		const log = [];
		const r = root((c) => {
			c.effect((c) => {
				const t = c.task((c) => c.suspend(d.promise));
				c.spawn(async (c) => {
					c.shield();
					c.recover((e) => {
						log.push("recover " + e.error.message);
					});
					log.push("got " + (await c.suspend(t)));
				});
			});
		});
		r.dispose();
		d.resolve(1);
		await settle();
		expect(log).toEqual(["got 1"]);
	});
});

describe("controllers", () => {
	test("disposing a task mid-await aborts its controller before its cleanups", async () => {
		const log = [];
		const r = root((c) => {
			c.task(async (c) => {
				const ctrl = c.controller();
				ctrl.signal.addEventListener("abort", () => log.push("abort"));
				c.cleanup(() => log.push("cleanup " + ctrl.signal.aborted));
				await c.suspend(new Promise(() => {}));
			});
		});
		r.dispose();
		expect(log).toEqual(["abort", "cleanup true"]);
	});

	test("a completed spawn's controller is not aborted until the spawn re-runs", async () => {
		const s = signal(0);
		const ctrls = [];
		c.spawn(async (c) => {
			c.val(s);
			ctrls.push(c.controller());
			await c.suspend(tick());
		});
		await settle();
		expect(ctrls[0].signal.aborted).toBe(false);
		s.set(1);
		expect(ctrls[0].signal.aborted).toBe(true);
		expect(ctrls[1].signal.aborted).toBe(false);
	});

	test("a controller taken in a step callback is aborted when the spawn is disposed", async () => {
		const d = deferred();
		let ctrl;
		const r = root((c) => {
			c.spawn((c) => {
				c.suspend(d.promise, () => {
					ctrl = c.controller();
					return c.suspend(new Promise(() => {}), () => {});
				});
			});
		});
		d.resolve();
		await settle();
		expect(ctrl.signal.aborted).toBe(false);
		r.dispose();
		expect(ctrl.signal.aborted).toBe(true);
	});

	test("a generator task re-run mid-iteration has its iterator closed", async () => {
		const s = signal(0);
		const log = [];
		const gates = [deferred(), deferred()];
		const t = c.task(s, (v, c) =>
			(async function* () {
				try {
					yield v * 10;
					await gates[v].promise;
					yield v * 10 + 1;
				} finally {
					log.push("closed " + v);
				}
			})()
		);
		c.effect((c) => {
			c.val(t);
		});
		await settle();
		expect(t.get()).toBe(0);
		s.set(1);
		gates[0].resolve();
		await settle();
		expect(log).toEqual(["closed 0"]);
		expect(t.get()).toBe(10);
		gates[1].resolve();
		await settle();
		expect(t.get()).toBe(11);
		expect(log).toEqual(["closed 0", "closed 1"]);
	});
});

describe("defer", () => {
	test("a spawn's deferred dep changed during an await re-runs it after its run ends", async () => {
		const tok = signal("a");
		const log = [];
		const d = [deferred(), deferred()];
		let n = 0;
		c.spawn(async (c) => {
			const k = n++;
			const v = c.defer(tok);
			log.push("start " + v);
			await c.suspend(d[k].promise);
			log.push("end " + v);
		});
		tok.set("b");
		expect(log).toEqual(["start a"]);
		d[0].resolve();
		await settle();
		expect(log).toEqual(["start a", "end a", "start b"]);
	});

	/** A spawn its own handler recovers survives, and subscribes its
	 *  deferred deps at settle, as a failed task does. */
	test("a deferred dep of a spawn that failed and recovered is subscribed", async () => {
		const tok = signal("a");
		let runs = 0;
		c.spawn(async (c) => {
			runs++;
			c.recover(() => {});
			c.defer(tok);
			await c.suspend(tick());
			throw new Error("x");
		});
		await settle();
		expect(runs).toBe(1);
		tok.set("b");
		await settle();
		expect(runs).toBe(2);
	});
});

describe("tracking across awaits", () => {
	test("a spawn re-runs when a dep read after its first await changes during its second await", async () => {
		const s = signal(0);
		const log = [];
		c.spawn(async (c) => {
			await c.suspend(tick());
			const v = c.val(s);
			log.push("read " + v);
			await c.suspend(new Promise((r) => setTimeout(r, 5)));
			log.push("done " + v);
		});
		await settle();
		s.set(1);
		await new Promise((r) => setTimeout(r, 20));
		expect(log).toEqual(["read 0", "read 1", "done 1"]);
	});

	test("a compute over the awaited task read after the await is fresh", async () => {
		const s = signal(1);
		const t = c.task(s, async (v, c) => {
			await c.suspend(tick());
			return v;
		});
		const doubled = c.compute(t, (v) => v * 2);
		const seen = [];
		c.spawn(async (c) => {
			const v = await c.suspend(t);
			seen.push([v, c.val(doubled)]);
		});
		await settle();
		s.set(2);
		await settle();
		expect(seen).toEqual([
			[1, 2],
			[2, 4]
		]);
	});

	test("a spawn waiting on a second task re-runs when the first one re-settles", async () => {
		const s = signal(1);
		const t1 = c.task(s, async (v, c) => {
			await c.suspend(tick());
			return v;
		});
		const d = deferred();
		const t2 = c.task((c) => c.suspend(d.promise));
		const log = [];
		c.spawn(async (c) => {
			const a = await c.suspend(t1);
			log.push("t1 " + a);
			const b = await c.suspend(t2);
			log.push("t2 " + a + b);
		});
		await settle();
		s.set(2);
		await settle();
		d.resolve("x");
		await settle();
		expect(log).toEqual(["t1 1", "t1 2", "t2 2x"]);
	});

	test("a cleanup registered after an await runs on the next re-run", async () => {
		const s = signal(0);
		const log = [];
		c.spawn(async (c) => {
			const v = c.val(s);
			await c.suspend(tick());
			c.cleanup(() => log.push("cleanup " + v));
		});
		await settle();
		s.set(1);
		expect(log).toEqual(["cleanup 0"]);
	});

	test("a finalizer registered after an await runs when the run ends", async () => {
		const log = [];
		c.spawn(async (c) => {
			await c.suspend(tick());
			c.finalize(() => log.push("finalize"));
			log.push("body end");
		});
		await settle();
		expect(log).toEqual(["body end", "finalize"]);
	});
});

describe("errors after awaits", () => {
	test("a spawn that throws after an await and recovers stays alive and re-runs on change", async () => {
		const s = signal(0);
		const log = [];
		const sp = c.spawn(async (c) => {
			const v = c.val(s);
			c.recover((e) => {
				log.push("recover " + e.error);
			});
			await c.suspend(tick());
			throw "boom" + v;
		});
		await settle();
		s.set(1);
		await settle();
		expect(log).toEqual(["recover boom0", "recover boom1"]);
		expect(sp.is(DISPOSED)).toBe(false);
	});

	test("a spawn that throws after an await with no recover goes to its owner's and is disposed", async () => {
		const log = [];
		let sp;
		root((c) => {
			c.recover((e) => {
				log.push("root " + e.error);
			});
			sp = c.spawn(async (c) => {
				await c.suspend(tick());
				throw "boom";
			});
		});
		await settle();
		expect(log).toEqual(["root boom"]);
		expect(sp.is(DISPOSED)).toBe(true);
	});

	test("a task that refuses after an await has a REFUSE Defect", async () => {
		const t = c.task(async (c) => {
			await c.suspend(tick());
			return c.refuse("no");
		});
		await settle();
		const err = c.compute((c) => c.rejected(t)).get();
		expect(err.type).toBe(REFUSE);
		expect(err.error).toBe("no");
	});
});

describe("setup form", () => {
	test("resolve called inside setup runs the code after suspend first and settles in the same run", () => {
		const log = [];
		const sp = c.spawn((c) => {
			c.suspend((resolve) => {
				resolve();
				log.push("after resolve");
			});
			log.push("after suspend");
		});
		expect(log).toEqual(["after resolve", "after suspend"]);
		expect(sp.is(LOADING)).toBe(false);
	});

	test("a task's setup reject later fails it with a PANIC", async () => {
		let rej;
		const t = c.task((c) =>
			c.suspend((_, reject) => {
				rej = reject;
			})
		);
		expect(t.is(LOADING)).toBe(true);
		rej("bad");
		const err = c.compute((c) => c.rejected(t)).get();
		expect(t.is(ERROR)).toBe(true);
		expect(err.type).toBe(PANIC);
		expect(err.error).toBe("bad");
	});

	test("a setup resolve from a re-run's predecessor is ignored", () => {
		const s = signal(0);
		const resolvers = [];
		const t = c.task(s, (v, c) =>
			c.suspend((resolve) => {
				resolvers.push(resolve);
			})
		);
		s.set(1);
		t.get();
		resolvers[0]("old");
		expect(t.is(LOADING)).toBe(true);
		resolvers[1]("new");
		expect(t.get()).toBe("new");
	});
});

describe("disposed tasks", () => {
	test("a spawn awaiting a task its owner's re-run disposed gets the PANIC", async () => {
		const s = signal(0);
		const holder = [];
		const errs = [];
		root((c) => {
			c.effect((c) => {
				c.val(s);
				holder.push(c.task((c) => c.suspend(new Promise(() => {}))));
			});
			c.spawn(async (c) => {
				c.recover((e) => {
					errs.push(e.error.message);
				});
				await c.suspend(holder[0]);
			});
		});
		s.set(1);
		await settle();
		expect(errs).toEqual(["Awaited task was disposed"]);
	});
});

describe("work done inside an idle settle", () => {
	/**
	 * FAILS. README "Task" (l.482): "Readers of a task run when it starts loading
	 * again ... They run again when it settles", and "4. Task callbacks" (l.1247):
	 * "the callback runs synchronously ... after everything that depends on the
	 * task has been marked stale. So a read inside the callback sees the graph as
	 * it is after the settle." An array await (or a step callback) resumed by t1's
	 * settle pulls u0, which depends on t1. The pull runs u0 at TIME, the time of
	 * the flush that started t1 loading, before the settle's own flush bumps it:
	 * ComputeProto._settle stamps t1 itself with TIME + 1 (internal.js l.2991,
	 * `_ctime = FLUSHING ? TIME : TIME + 1`; the settle runs in the transact()
	 * of settleOrQueue(), l.5110, which does not advance TIME), but u0 is pulled through _refresh() -> _update(TIME) from
	 * waitArray's onSettle -> scanArray (or runStep's callback -> val), and gets
	 * _ctime === TIME. The effect that read u0 in that same flush has _time ===
	 * TIME, so needsUpdate()'s strict `_ctime > _time` never sees the change: it
	 * stays on "loading" for good, though u0 has settled to "b0".
	 * Pre-existing: same result on a9865f8.
	 */
	test("an effect reading a task pulled by an array await during an idle settle sees it settle", async () => {
		const s = signal(0);
		let d;
		const t1 = c.task((c) => {
			if (c.val(s) === 0) {
				return "a";
			}
			return c.suspend(new Promise((r) => (d = r)));
		});
		const u0 = c.task((c) => {
			const v = c.val(t1);
			if (c.pending()) {
				return c.suspend(new Promise(() => {}));
			}
			return v + "0";
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(u0) ? "loading" : c.val(u0));
		});
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([t1, u0]));
		});
		s.set(1);
		d("b");
		await settle();
		expect(got).toEqual([
			["a", "a0"],
			["b", "b0"]
		]);
		expect(u0.get()).toBe("b0");
		expect(seen).toEqual(["a0", "loading", "b0"]);
	});

	/**
	 * FAILS. Same culprit as above, through a step callback that reads u0 (README
	 * l.1247 allows exactly that read), with a task u3 over u0 that a spawn waits
	 * on. u0 re-runs at the stale TIME inside t1's settle, u3 (which ran at that
	 * TIME and saw u0 loading) is queued by its waiter but needsUpdate() finds no
	 * newer dep, so u3 stays loading forever and the spawn never gets "b03";
	 * even u3.get() returns the old value without running. Pre-existing on
	 * a9865f8.
	 */
	test("a task over a task pulled by a step callback during an idle settle does not stay loading", async () => {
		const s = signal(0);
		let d;
		const t1 = c.task((c) => {
			if (c.val(s) === 0) {
				return "a";
			}
			return c.suspend(new Promise((r) => (d = r)));
		});
		const u0 = c.task((c) => {
			const v = c.val(t1);
			if (c.pending()) {
				return c.suspend(new Promise(() => {}));
			}
			return v + "0";
		});
		const u3 = c.task((c) => {
			const v = c.val(u0);
			if (c.pending()) {
				return c.suspend(new Promise(() => {}));
			}
			return v + "3";
		});
		const log = [];
		c.spawn((c) => {
			c.suspend(u3, (v) => log.push(v));
		});
		c.spawn((c) => {
			c.suspend(t1, () => {
				c.val(u0);
			});
		});
		s.set(1);
		d("b");
		await settle();
		expect(u3.is(LOADING)).toBe(false);
		expect(log).toEqual(["a03", "b03"]);
	});

	/**
	 * FAILS. Same culprit, made worse by settleNotify()'s `rerun` mode (cb5d94e):
	 * the spawn both reads u0 and waits on it. u0's sync re-run at the stale TIME
	 * skips resuming the spawn, expecting its re-run to take over, but
	 * needsUpdate() sees no change and the spawn never re-runs either: it stays
	 * loading, and its callback never gets "b0". Pre-existing on a9865f8 (stuck
	 * there too).
	 */
	test("a spawn that reads and waits on a task pulled during an idle settle gets its value", async () => {
		const s = signal(0);
		let d;
		const t1 = c.task((c) => {
			if (c.val(s) === 0) {
				return "a";
			}
			return c.suspend(new Promise((r) => (d = r)));
		});
		const u0 = c.task((c) => {
			const v = c.val(t1);
			if (c.pending()) {
				return c.suspend(new Promise(() => {}));
			}
			return v + "0";
		});
		const log = [];
		const sp = c.spawn((c) => {
			c.val(u0);
			c.suspend(u0, (v) => log.push(v));
		});
		c.spawn((c) => {
			c.suspend(t1, () => {
				c.val(u0);
			});
		});
		s.set(1);
		d("b");
		await settle();
		expect(sp.is(LOADING)).toBe(false);
		expect(log).toEqual(["a0", "b0"]);
	});
	/**
	 * FAILS. README "Stale activation safety" (l.1418): "When the promise
	 * resolves, anod checks whether the node has been re-run or disposed since
	 * the suspend was issued. If it has, the resolution is silently discarded",
	 * and "c.version()" (l.1432): "It increments every time the node re-runs."
	 * Same culprit as above: X runs at TIME T in the flush that starts u loading,
	 * then the step callback resumed by u's idle settle pulls X again, also at T
	 * (no flush has bumped TIME yet). Both activations have _time === T (c.version()
	 * is 3 for both), so the superseded one's promise passes isCurrent() and its
	 * "X:u0", read while u was loading, settles X and is shown as X's value.
	 * Pre-existing on a9865f8.
	 */
	test("a task re-run inside an idle settle is a new activation, so the old one's result is dropped", async () => {
		const s = signal(0);
		let du;
		const u = c.task((c) => (c.val(s) === 0 ? "u0" : c.suspend(new Promise((r) => (du = r)))));
		const ds = [];
		const versions = [];
		const X = c.task(async (c) => {
			const v = c.val(u);
			versions.push(c.version());
			const d = deferred();
			ds.push(d);
			await c.suspend(d.promise);
			return "X:" + v;
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(X) ? "loading" : c.val(X));
		});
		c.spawn((c) => {
			c.suspend(u, () => {
				c.val(X);
			});
		});
		ds[0].resolve();
		await settle();
		s.set(1);
		du("u1");
		await settle();
		expect(ds.length).toBe(3);
		ds[1].resolve();
		await settle();
		ds[2].resolve();
		await settle();
		expect(seen).toEqual(["loading", "X:u0", "loading", "X:u1"]);
		expect(versions[2]).not.toBe(versions[1]);
	});
});

describe("deferred re-runs", () => {
	/**
	 * FAILS. README "Task" (l.482): "Readers of a task run when it starts loading
	 * again, while it keeps its old value, so c.pending(task) sees the reload."
	 * and "c.defer()" (l.1311): "If it changed during the fetch, the task
	 * re-runs." When a deferred dep changed during the fetch, ComputeProto._settle
	 * re-runs the task through `this._flag |= FLAG_STALE; COMPUTES[...] = this;
	 * flush()` (internal.js l.3015) without notifying its subscribers (markStale
	 * -> _receive would notify them PENDING). The re-run starts loading, but the
	 * reader is never told, so it never sees [true, "a"]. Pre-existing on a9865f8.
	 */
	test("a reader sees a task start loading again when its deferred dep changed during the fetch", async () => {
		const tok = signal("a");
		const ds = [];
		const t = c.task(async (c) => {
			const v = c.defer(tok);
			const d = deferred();
			ds.push(d);
			await c.suspend(d.promise);
			return v;
		});
		const seen = [];
		c.effect((c) => {
			seen.push([c.pending(t), c.val(t)]);
		});
		tok.set("b");
		ds[0].resolve();
		await settle();
		expect(t.is(LOADING)).toBe(true);
		ds[1].resolve();
		await settle();
		expect(seen).toEqual([
			[true, void 0],
			[false, "a"],
			[true, "a"],
			[false, "b"]
		]);
	});

	/**
	 * FAILS. Same culprit as above, with a worse outcome: a task that awaited t
	 * (and so subscribed to it) and awaits it again later reads "a" then "b".
	 * Since t's deferred re-run never tells its readers, `pair` is never marked,
	 * settles with the mixed [1, 2] and keeps it for good, though the value it
	 * read first changed while it was in flight (a reload that notified its
	 * readers would mark pair, whose settle isCurrent() then drops for a re-run).
	 * Pre-existing on a9865f8.
	 */
	test("a task that read a task before its deferred re-run is not left with the old read", async () => {
		const tok = signal(1);
		const ds = [];
		const t = c.task(async (c) => {
			const v = c.defer(tok);
			const d = deferred();
			ds.push(d);
			await c.suspend(d.promise);
			return v;
		});
		const pair = c.task(async (c) => {
			const x = await c.suspend(t);
			await c.suspend(tick());
			const y = await c.suspend(t);
			return [x, y];
		});
		const log = [];
		c.effect((c) => {
			if (!c.pending(pair)) {
				log.push(c.val(pair));
			}
		});
		tok.set(2);
		ds[0].resolve();
		await settle();
		ds[1].resolve();
		await settle();
		expect(t.get()).toBe(2);
		expect(log[log.length - 1]).toEqual([2, 2]);
	});
});

describe("a fn that throws after a callback suspend on a loading input", () => {
	/**
	 * FAILS. README "c.panic()" (l.1010): "It throws, failing the current run",
	 * and "4. Task callbacks" (l.1255): "Staleness: ... the callbacks are dropped
	 * and never run" once the run is over; the step form already drops the next
	 * step's waits on a throw (dropStep: "Drops what a step that threw had
	 * started: a delivery held for it, and its waits on the senders of its next
	 * step"), and _update says "A throw wins over a callback that already
	 * settled". When the fn itself throws after c.suspend(loadingTask, cb), the
	 * catch in ComputeProto._update (internal.js l.3106 / l.3141) only calls
	 * unhold(): the waiter bound by send() and FLAG_RELAY stay. When src settles,
	 * relay() runs cb on the failed run and _settle() writes its result while
	 * FLAG_ERROR stays set: t.get() returns "cb:1", is(ERROR) is true, and
	 * c.rejected(t) returns "cb:1" as if it were the Defect. Pre-existing on
	 * a9865f8.
	 */
	test("a task's callback on a loading task never runs after its fn threw", async () => {
		const d = deferred();
		const src = c.task((c) => c.suspend(d.promise));
		const log = [];
		const t = c.task((c) => {
			c.suspend(src, (v) => {
				log.push("cb " + v);
				return "cb:" + v;
			});
			throw new Error("boom");
		});
		expect(t.is(ERROR)).toBe(true);
		d.resolve(1);
		await settle();
		expect(log).toEqual([]);
		expect(t.is(ERROR)).toBe(true);
		expect(c.compute((c) => c.rejected(t).error.message).get()).toBe("boom");
	});

	/**
	 * FAILS. Same gap for an effect: abortRun() (internal.js l.6474) only
	 * unholds, so a spawn whose fn threw after c.suspend(loadingTask, cb), and
	 * whose recover handler kept it alive, still runs cb when the task settles,
	 * as part of a run that has already ended. Pre-existing on a9865f8.
	 */
	test("a recovered spawn's callback on a loading task never runs after its fn threw", async () => {
		const d = deferred();
		const src = c.task((c) => c.suspend(d.promise));
		const log = [];
		const sp = c.spawn((c) => {
			c.recover((e) => {
				log.push("recover " + e.error.message);
			});
			c.suspend(src, (v) => {
				log.push("cb " + v);
			});
			throw new Error("boom");
		});
		d.resolve(2);
		await settle();
		expect(log).toEqual(["recover boom"]);
		expect(sp.is(LOADING)).toBe(false);
	});

	/**
	 * FAILS. Same culprit as the callback form above, through the setup form:
	 * the fn throws after c.suspend(setup), and a later resolve() still settles
	 * the failed run (settleIf finds the activation current). The task keeps
	 * FLAG_ERROR with "late" as its value. Pre-existing on a9865f8.
	 */
	test("a task's setup resolve called after its fn threw does not settle it", () => {
		let res;
		const t = c.task((c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
			throw new Error("boom");
		});
		expect(t.is(ERROR)).toBe(true);
		res("late");
		expect(t.is(ERROR)).toBe(true);
		expect(c.compute((c) => c.rejected(t).error.message).get()).toBe("boom");
	});

	test("control: a task's callback on a settled task never runs after its fn threw", () => {
		const src = c.task(() => 1);
		const log = [];
		const t = c.task((c) => {
			c.suspend(src, (v) => {
				log.push("cb " + v);
				return "cb";
			});
			throw new Error("boom");
		});
		expect(log).toEqual([]);
		expect(t.is(ERROR)).toBe(true);
	});
});

describe("shields, finalizers and recover across awaits", () => {
	test("a shielded spawn that fails after an await releases its owner's deferred re-run", async () => {
		const s = signal(0);
		const d = deferred();
		const log = [];
		root((c) => {
			c.recover(() => {});
			c.effect((c) => {
				const v = c.val(s);
				log.push("owner " + v);
				if (v > 0) {
					return;
				}
				c.spawn(async (c) => {
					c.shield();
					c.recover((e) => {
						log.push("recover " + e.error);
					});
					await c.suspend(d.promise);
					throw "late";
				});
			});
		});
		s.set(1);
		expect(log).toEqual(["owner 0"]);
		d.resolve();
		await settle();
		expect(log).toEqual(["owner 0", "recover late", "owner 1"]);
	});

	test("a sibling of a shielded spawn keeps updating while the owner waits", async () => {
		const s = signal(0);
		const other = signal(0);
		const d = deferred();
		const log = [];
		c.effect((c) => {
			log.push("owner " + c.val(s));
			c.spawn(async (c) => {
				c.shield();
				await c.suspend(d.promise);
			});
			c.effect((c) => {
				log.push("sibling " + c.val(other));
			});
		});
		s.set(1);
		other.set(1);
		expect(log).toEqual(["owner 0", "sibling 0", "sibling 1"]);
		d.resolve();
		await settle();
		expect(log).toEqual(["owner 0", "sibling 0", "sibling 1", "owner 1", "sibling 1"]);
	});

	test("dispose(true) mid-await drops the shielded continuation", async () => {
		const d = deferred();
		const log = [];
		const r = root((c) => {
			c.spawn(async (c) => {
				c.shield();
				log.push("start");
				await c.suspend(d.promise);
				log.push("after");
			});
		});
		r.dispose(true);
		d.resolve();
		await settle();
		expect(log).toEqual(["start"]);
	});

	test("a re-run interrupting an async run aborts, finalizes, disposes children, then cleans up", async () => {
		const s = signal(0);
		const log = [];
		c.spawn(async (c) => {
			const v = c.val(s);
			const ctrl = c.controller();
			ctrl.signal.addEventListener("abort", () => log.push("abort " + v));
			c.cleanup(() => log.push("cleanup " + v));
			c.effect((c) => {
				c.cleanup(() => log.push("child " + v));
			});
			c.finalize(() => log.push("finalize " + v));
			await c.suspend(new Promise(() => {}));
		});
		s.set(1);
		expect(log).toEqual(["abort 0", "finalize 0", "child 0", "cleanup 0"]);
	});

	test("a recover registered after an await does not outlive its run", async () => {
		const s = signal(0);
		const log = [];
		root((c) => {
			c.recover((e) => {
				log.push("root " + e.error);
			});
			c.spawn(async (c) => {
				const v = c.val(s);
				if (v === 1) {
					throw "sync" + v;
				}
				await c.suspend(tick());
				c.recover((e) => {
					log.push("own " + e.error);
				});
			});
		});
		await settle();
		s.set(1);
		await settle();
		expect(log).toEqual(["root sync1"]);
	});

	test("a step callback that force-disposes the root of a task it waits on gets the PANIC in onReject", async () => {
		const d = deferred();
		const log = [];
		let tasks;
		tasks = root((c) => {
			c.task((c) => c.suspend(new Promise(() => {})));
		});
		const t = tasks._owned[0];
		const w = c.task((c) =>
			c.suspend(d.promise, () => {
				const step = c.suspend(t, () => "resolved", (e) => "rejected:" + e.error.message);
				tasks.dispose(true);
				return step;
			})
		);
		d.resolve();
		await settle();
		expect(w.get()).toBe("rejected:Awaited task was disposed");
	});
});

describe("cycles", () => {
	test("a cycle closed in a later step fails both tasks, and they recover once it is broken", async () => {
		const link = signal(true);
		let b;
		const a = c.task((c) => c.suspend(tick(), () => c.suspend(b, (v) => "a:" + v)));
		b = c.task((c) => {
			if (c.val(link)) {
				return c.suspend(tick(), () => c.suspend(a, (v) => "b:" + v));
			}
			return "b";
		});
		await settle();
		expect(a.is(LOADING)).toBe(false);
		expect(b.is(LOADING)).toBe(false);
		expect(a.is(ERROR) && b.is(ERROR)).toBe(true);
		link.set(false);
		await settle();
		a.get();
		await settle();
		expect(b.get()).toBe("b");
		expect(a.get()).toBe("a:b");
	});

	/**
	 * QUESTION (passes, documents current behaviour). The same cycle, but here
	 * a's step is the await that closes it (a re-ran, so b's step waits on a
	 * first). a fails with "Cycle detected" and, by design (subscribeArray: "A
	 * member that waits on it closed a cycle, which the single-task form does
	 * not subscribe to either"), is not subscribed to b. b, which got a's error
	 * as a waiter, is subscribed to a. Once the cycle is broken, b recovers but a
	 * is never told: it keeps "Cycle detected" for good, even on a.get(). Whether
	 * a node failed by a cycle should be re-run when the cycle goes away is not
	 * specified; recovery depends on which side closed it.
	 */
	test("the task whose own await closed the cycle stays failed after it is broken", async () => {
		const link = signal(true);
		let b;
		const a = c.task((c) => c.suspend(tick(), () => c.suspend(b, (v) => "a:" + v)));
		b = c.task((c) => {
			if (c.val(link)) {
				return c.suspend(tick(), () => c.suspend(a, (v) => "b:" + v));
			}
			return "b";
		});
		a.refresh();
		await settle();
		expect(a.is(ERROR) && b.is(ERROR)).toBe(true);
		link.set(false);
		await settle();
		a.get();
		await settle();
		expect(b.get()).toBe("b");
		expect(a.is(ERROR)).toBe(true);
		expect(a.get().error.message).toBe("Cycle detected");
	});

	test("an array awaiting itself throws, and the task fails instead of loading", () => {
		let t;
		t = c.task((c) => (t ? c.suspend([t]) : 0));
		t.refresh();
		t.get();
		expect(t.is(LOADING)).toBe(false);
		expect(t.is(ERROR)).toBe(true);
	});
});

describe("equal and sync settles", () => {
	test("c.equal(true) on a loading task's sync re-run still tells its c.pending() reader it ended", () => {
		const s = signal(0);
		const t = c.task((c) => {
			if (c.val(s) === 0) {
				return c.suspend(new Promise(() => {}));
			}
			c.equal(true);
			return void 0;
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t));
		});
		s.set(1);
		expect(seen).toEqual([true, false]);
	});

	test("a WEAK task kept only by a callback waiter releases its value when the waiter is disposed", async () => {
		const d = deferred();
		const log = [];
		const t = c.task(
			(c) => {
				c.cleanup(() => log.push("released"));
				return c.suspend(d.promise);
			},
			void 0,
			WEAK
		);
		const r = root((c) => {
			c.spawn((c) => {
				c.suspend(t, (v) => log.push("got " + v));
			});
		});
		d.resolve(1);
		await settle();
		expect(log).toEqual(["got 1"]);
		r.dispose();
		expect(log).toEqual(["got 1", "released"]);
	});
});

describe("awaiting resources", () => {
	test("a spawn awaiting a resource whose newest save fails resumes with the server's value", async () => {
		const r = resource(1);
		const d = deferred();
		r.set(2, async (c) => {
			await c.suspend(d.promise);
		});
		const got = [];
		const errs = [];
		c.spawn(async (c) => {
			c.recover((e) => {
				errs.push(e);
			});
			got.push(await c.suspend(r));
		});
		expect(got).toEqual([]);
		d.reject(new Error("nope"));
		await settle();
		expect(errs).toEqual([]);
		expect(got).toEqual([1]);
	});

	test("a callback waiter on a resource being saved gets the save's result", async () => {
		const r = resource(1);
		const d = deferred();
		r.set(2, async (c) => {
			await c.suspend(d.promise);
			return 3;
		});
		const t = c.task((c) => c.suspend(r, (v) => "v" + v));
		expect(t.is(LOADING)).toBe(true);
		d.resolve();
		await settle();
		expect(t.get()).toBe("v3");
	});
});

describe("what a callback returns", () => {
	test("a step callback returning an async generator settles with each yield", async () => {
		const seen = [];
		const t = c.task((c) =>
			c.suspend(1, (v) =>
				(async function* () {
					yield v + 1;
					await tick();
					yield v + 2;
				})()
			)
		);
		c.effect((c) => {
			if (!c.pending(t)) {
				seen.push(c.val(t));
			}
		});
		await settle();
		expect(seen).toEqual([2, 3]);
	});

	test("a step callback returning a task makes the task the value", () => {
		const inner = c.task(() => 5);
		const t = c.task((c) => c.suspend(1, () => inner));
		expect(t.get()).toBe(inner);
	});

	test("a task fn returning a non-promise thenable adopts it", async () => {
		const thenable = {
			then(res) {
				setTimeout(() => res(9), 1);
			}
		};
		const t = c.task(() => thenable);
		expect(t.is(LOADING)).toBe(true);
		await new Promise((r) => setTimeout(r, 10));
		expect(t.get()).toBe(9);
	});

	test("c.suspend() of a non-promise thenable in a spawn resumes with its value", async () => {
		const got = [];
		c.spawn(async (c) => {
			got.push(
				await c.suspend({
					then(res) {
						res(4);
					}
				})
			);
		});
		await settle();
		expect(got).toEqual([4]);
	});
});

describe("a re-run whose settled first step continues with a loading step", () => {
	/**
	 * FAILS. README "Task" (l.482): "Readers of a task run when it starts loading
	 * again, while it keeps its old value, so c.pending(task) sees the reload."
	 * The re-run's first step is on a plain value, so it is held and run at once
	 * by settleHeld() (internal.js l.5555); its own next step waits on a promise,
	 * runStep() returns REGRET and settleHeld() leaves the task loading, but
	 * without startedLoading(): _ctime is not stamped, so the effect that pulled
	 * the task sees no change and never runs to see [true, 10]. The path through a
	 * first step that waits (_update's `i < 0` branch) does call
	 * startedLoading(). Pre-existing on a9865f8.
	 */
	test("a reader sees the reload of a task whose re-run waits in its second step", async () => {
		const s = signal(1);
		const ds = [];
		const t = c.task((c) =>
			c.suspend(c.val(s), (v) => {
				const d = deferred();
				ds.push(d);
				return c.suspend(d.promise, () => v * 10);
			})
		);
		const seen = [];
		c.effect((c) => {
			seen.push([c.pending(t), c.val(t)]);
		});
		ds[0].resolve();
		await settle();
		s.set(2);
		expect(t.is(LOADING)).toBe(true);
		ds[1].resolve();
		await settle();
		expect(seen).toEqual([
			[true, void 0],
			[false, 10],
			[true, 10],
			[false, 20]
		]);
	});

	/**
	 * FAILS. Same culprit (settleHeld skips startedLoading), for a task that
	 * failed: startedLoading() keeps FLAG_ERROR | FLAG_REJECTED while it loads
	 * again, so c.val() throws the same Defect and c.rejected() returns it (README
	 * l.1009: "a reader of a failed compute either checks it, with c.rejected(x)
	 * ... or passes it on, with c.val(x), which throws the same Defect"). Through
	 * a held first step, the error flags are gone but _value is still the Defect:
	 * c.val() returns the Defect as a plain value and c.rejected() returns null.
	 * Pre-existing on a9865f8.
	 */
	test("a failed task reloading through a held step does not hand out its Defect as a value", () => {
		const m = signal(0);
		const t = c.task((c) => {
			const x = c.val(m);
			if (x === 0) {
				throw new Error("first");
			}
			return c.suspend(x, (v) => c.suspend(new Promise(() => {}), () => v));
		});
		m.set(1);
		t.get();
		expect(t.is(LOADING)).toBe(true);
		const probe = c.compute((c) => {
			try {
				const v = c.val(t);
				return v !== null && typeof v === "object" && "error" in v ? "defect as value" : v;
			} catch (e) {
				return "throws " + e.error.message;
			}
		});
		expect(probe.get()).toBe("throws first");
	});

	test("control: a failed task reloading through a first step that waits keeps its Defect", () => {
		const m = signal(0);
		const t = c.task((c) => {
			const x = c.val(m);
			if (x === 0) {
				throw new Error("first");
			}
			return c.suspend(new Promise(() => {}), () => x);
		});
		m.set(1);
		t.get();
		expect(t.is(LOADING)).toBe(true);
		const probe = c.compute((c) => {
			try {
				return c.val(t);
			} catch (e) {
				return "throws " + e.error.message;
			}
		});
		expect(probe.get()).toBe("throws first");
	});
});

describe("a promise suspend and a callback suspend in one fn", () => {
	/**
	 * FAILS. README "3. Callback" (l.1240): "You can only call c.suspend() with a
	 * setup function or with callbacks once per step ... Calling it twice in the
	 * same place throws", and l.1305 "A second suspend in the same fn or callback
	 * throws". Here the fn makes a promise suspend on t2, then a callback suspend
	 * on t3: suspendTo()'s guard allows it (FLAG_SUSPEND without FLAG_LOADING or
	 * FLAG_CALLBACK in the fn), and the node gets FLAG_RELAY. When t2 settles,
	 * deliver() (internal.js l.5486) sees FLAG_RELAY and relays the waiter entry
	 * of the *promise* suspend: runStep() calls the Promise's resolve function as
	 * the step and the task settles with its return value, undefined. When t3
	 * settles later, FLAG_RELAY is gone, so cb is called as a plain function and
	 * its "w:B" is dropped. Either the second suspend should throw, or w should
	 * settle with "w:B"; it does neither. Pre-existing on a9865f8.
	 */
	test("a task that awaits one task as a promise and another with callbacks does not settle with undefined", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const t2 = c.task((c) => c.suspend(d1.promise));
		const t3 = c.task((c) => c.suspend(d2.promise));
		const w = c.task((c) => {
			c.suspend(t2).then(() => {});
			return c.suspend(t3, (v) => "w:" + v);
		});
		d1.resolve("A");
		await settle();
		expect(w.is(ERROR) || w.is(LOADING)).toBe(true);
		d2.resolve("B");
		await settle();
		expect(w.is(ERROR) || w.get() === "w:B").toBe(true);
	});
});

describe("unhandled async failures", () => {
	/**
	 * Documents current behaviour. README "Recovery" (l.1037): "What no handler
	 * takes is thrown to whoever started the flush". A spawn that fails after an
	 * await at idle, with no handler anywhere, is disposed and its error goes
	 * nowhere, not even an unhandled rejection. Decided in 491b906 ("At idle,
	 * after an await, nobody did [start the flush]").
	 */
	test("a spawn failing after an await with no handler is disposed silently", async () => {
		const unhandled = [];
		const onUnhandled = (e) => unhandled.push(e);
		process.on("unhandledRejection", onUnhandled);
		let sp;
		root((c) => {
			sp = c.spawn(async (c) => {
				await c.suspend(tick());
				throw "async boom";
			});
		});
		await settle();
		await new Promise((r) => setTimeout(r, 5));
		process.off("unhandledRejection", onUnhandled);
		expect(sp.is(DISPOSED)).toBe(true);
		expect(unhandled).toEqual([]);
	});
});

describe("shielded continuations during a waiting disposal", () => {
	test("a child created after an await in a disposing shielded spawn runs once, is frozen, and is torn down", async () => {
		const s = signal(0);
		const d = deferred();
		const log = [];
		const r = root((c) => {
			c.spawn(async (c) => {
				c.shield();
				await c.suspend(d.promise);
				c.effect((c) => {
					log.push("child " + c.val(s));
					c.cleanup(() => log.push("child cleanup"));
				});
				await c.suspend(tick());
				c.set(s, 1);
				log.push("spawn end");
			});
			c.cleanup(() => log.push("root cleanup"));
		});
		r.dispose();
		d.resolve();
		await settle();
		expect(log).toEqual(["child 0", "spawn end", "child cleanup", "root cleanup"]);
	});

	test("a shielded spawn awaiting a task in another root that is disposed is told, and its owner's disposal then finishes", async () => {
		const other = root((c) => {
			c.task((c) => c.suspend(new Promise(() => {})));
		});
		const t = other._owned[0];
		const log = [];
		const r = root((c) => {
			c.spawn(async (c) => {
				c.shield();
				c.recover((e) => {
					log.push("recover " + e.error.message);
				});
				await c.suspend(t);
				log.push("resumed");
			});
			c.cleanup(() => log.push("root cleanup"));
		});
		r.dispose();
		expect(log).toEqual([]);
		other.dispose();
		await settle();
		expect(log).toEqual(["recover Awaited task was disposed", "root cleanup"]);
	});
});

describe("a spawn blocked on an array that also reads another task", () => {
	/**
	 * FAILS. README "Spawn" (l.486): "It runs eagerly, re-runs when dependencies
	 * change", and "Task" (l.482): readers "run again when it settles". The spawn
	 * reads t2 (loading) and waits on the array [t1]. t2 settles while the spawn
	 * is blocked on t1, and t2 has another waiter, so its settle goes through
	 * settleNotify(); pass 3's notifyMarked() (internal.js l.5360) marks the
	 * spawn FLAG_STALE but does not wake it, because it is FLAG_BLOCKED ("its
	 * re-scan reads the value"). Only the array's members are re-scanned, and t2
	 * is not one. The spawn's callback then runs with the stale t2 read, and the
	 * FLAG_STALE left behind makes notify() skip _receive() for good: a later
	 * change to x does not re-run it either. Pre-existing on a9865f8.
	 */
	test("a settle of a task the spawn reads, while it is blocked on an array, re-runs it", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const t1 = c.task((c) => c.suspend(d1.promise));
		const t2 = c.task((c) => c.suspend(d2.promise));
		const x = signal(0);
		c.spawn((c) => {
			c.suspend(t2, () => {});
		});
		const log = [];
		c.spawn((c) => {
			const v2 = c.val(t2);
			const vx = c.val(x);
			c.suspend([t1], ([v1]) => log.push([v1, v2, vx]));
		});
		d2.resolve("B");
		await settle();
		d1.resolve("A");
		await settle();
		expect(log[log.length - 1]).toEqual(["A", "B", 0]);
		x.set(1);
		await settle();
		expect(log[log.length - 1]).toEqual(["A", "B", 1]);
	});
});

describe("awaits started together", () => {
	/**
	 * FAILS. README "2. Await with c.suspend()" (l.1134): c.suspend() of a task
	 * returns a promise guarded against staleness, and an array "awaits multiple
	 * tasks, resources and promises concurrently"; only the callback forms are
	 * limited to one per step. Starting a task await and then an array await
	 * before awaiting the first is plain JS. When the array resolves,
	 * waitArray()'s `end` (internal.js l.2237) calls clearChannel(node._chan, node), which unbinds the
	 * node from *every* responder, tA included: tA's settle then resolves no one
	 * and `await pa` never resumes. REGRESSION from c32c808 ("Reject an array
	 * await when any member it waits on is disposed"); passes on a9865f8.
	 */
	test("a task await started before an array await still resumes after the array resolves", async () => {
		const da = deferred();
		const db = deferred();
		const tA = c.task((c) => c.suspend(da.promise));
		const tB = c.task((c) => c.suspend(db.promise));
		const log = [];
		const sp = c.spawn(async (c) => {
			const pa = c.suspend(tA);
			const [b] = await c.suspend([tB]);
			log.push("b " + b);
			log.push("a " + (await pa));
		});
		db.resolve("B");
		await settle();
		da.resolve("A");
		await settle();
		expect(log).toEqual(["b B", "a A"]);
		expect(sp.is(LOADING)).toBe(false);
	});

	/**
	 * FAILS. Same culprit (waitArray's `end` clears the whole channel, and
	 * FLAG_BLOCKED is one flag for the node): two array awaits started together
	 * and joined with Promise.all. The first to resolve unbinds the other one's
	 * waiter, which then never resolves. REGRESSION from c32c808; passes on
	 * a9865f8.
	 */
	test("two array awaits started together both resolve", async () => {
		const de = deferred();
		const df = deferred();
		const tE = c.task((c) => c.suspend(de.promise));
		const tF = c.task((c) => c.suspend(df.promise));
		const log = [];
		c.spawn(async (c) => {
			const pe = c.suspend([tE]);
			const pf = c.suspend([tF]);
			log.push(await Promise.all([pe, pf]));
		});
		df.resolve("F");
		await settle();
		de.resolve("E");
		await settle();
		expect(log).toEqual([[["E"], ["F"]]]);
	});

	test("control: two task awaits started together both resolve", async () => {
		const da = deferred();
		const db = deferred();
		const tA = c.task((c) => c.suspend(da.promise));
		const tB = c.task((c) => c.suspend(db.promise));
		const log = [];
		c.spawn(async (c) => {
			const pa = c.suspend(tA);
			const pb = c.suspend(tB);
			log.push(await Promise.all([pa, pb]));
		});
		db.resolve("B");
		await settle();
		da.resolve("A");
		await settle();
		expect(log).toEqual([["A", "B"]]);
	});
});

describe("more deliveries", () => {
	test("a callback reading a compute over the settled task sees the new value", async () => {
		const s = signal(1);
		const t = c.task(s, async (v, c) => {
			await c.suspend(tick());
			return v;
		});
		const dbl = c.compute(t, (v) => (v === void 0 ? -1 : v * 2));
		const log = [];
		c.spawn((c) => {
			c.suspend(t, (v) => log.push([v, c.val(dbl)]));
		});
		await settle();
		s.set(2);
		await settle();
		expect(log).toEqual([
			[1, 2],
			[2, 4]
		]);
	});

	test("a sync compute's callback suspend settles it, and a promise it returns is its value", async () => {
		const d = deferred();
		const src = c.task((c) => c.suspend(d.promise));
		const p = Promise.resolve(1);
		const x = c.compute((c) => c.suspend(src, (v) => (v === "promise" ? p : v + "!")));
		expect(x.is(LOADING)).toBe(true);
		d.resolve("promise");
		await settle();
		expect(x.is(LOADING)).toBe(false);
		expect(x.get()).toBe(p);
	});

	test("control: a spawn blocked on an array whose members it also reads re-runs once per member settle", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const t1 = c.task((c) => c.suspend(d1.promise));
		const t2 = c.task((c) => c.suspend(d2.promise));
		const log = [];
		c.spawn((c) => {
			c.pending([t1, t2]);
			c.suspend([t1, t2], ([a, b]) => log.push([a, b]));
		});
		d2.resolve("B");
		await settle();
		d1.resolve("A");
		await settle();
		expect(log).toEqual([["A", "B"]]);
	});

	test("a spawn awaiting its own child task gets its value, and re-running disposes the child without rejecting the new run", async () => {
		const s = signal(0);
		const log = [];
		c.spawn(async (c) => {
			c.recover((e) => {
				log.push("recover " + e.error.message);
			});
			const v = c.val(s);
			const child = c.task(async (c) => {
				await c.suspend(tick());
				return v * 10;
			});
			log.push(await c.suspend(child));
		});
		await settle();
		s.set(1);
		await settle();
		expect(log).toEqual([0, 10]);
	});

	test("dispose(true) of a spawn waiting on an array of its own child tasks rejects nobody", async () => {
		const log = [];
		const r = root((c) => {
			c.spawn(async (c) => {
				c.shield();
				c.recover((e) => {
					log.push("recover " + e.error.message);
				});
				const a = c.task((c) => c.suspend(new Promise(() => {})));
				const b = c.task((c) => c.suspend(new Promise(() => {})));
				log.push(await c.suspend([a, b]));
			});
		});
		r.dispose(true);
		await settle();
		expect(log).toEqual([]);
	});
});
