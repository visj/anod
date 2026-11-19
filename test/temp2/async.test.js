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

describe("sync-result settle of a loading task", () => {
	test("a loading task whose re-run throws synchronously rejects its awaiting spawn", async () => {
		const mode = signal(0);
		const d = deferred();
		const t = c.task((c) => {
			if (c.val(mode) === 1) {
				throw new Error("sync boom");
			}
			return c.suspend(d.promise);
		});
		const errs = [];
		const got = [];
		c.spawn(async (c) => {
			c.recover((e) => {
				errs.push(e.error.message);
				return true;
			});
			got.push(await c.suspend(t));
		});
		mode.set(1);
		await settle();
		expect(got).toEqual([]);
		expect(errs).toEqual(["sync boom"]);
		expect(t.is(LOADING)).toBe(false);
		expect(t.is(ERROR)).toBe(true);
	});

	test("a loading task whose re-run throws synchronously calls a callback waiter's onReject", () => {
		const mode = signal(0);
		const t = c.task((c) => {
			if (c.val(mode) === 1) {
				throw new Error("sync boom");
			}
			return c.suspend(new Promise(() => {}));
		});
		const w = c.task((c) =>
			c.suspend(t, (v) => "ok:" + v, (e) => "fallback:" + e.error.message)
		);
		expect(w.is(LOADING)).toBe(true);
		mode.set(1);
		expect(w.get()).toBe("fallback:sync boom");
		expect(w.is(LOADING)).toBe(false);
	});

	test("a task that failed and reloads, then re-runs to a sync value, clears the error", async () => {
		const mode = signal(0);
		const t = c.task((c) => {
			const m = c.val(mode);
			if (m === 0) {
				throw new Error("first");
			}
			if (m === 1) {
				return c.suspend(new Promise(() => {}));
			}
			return "fine";
		});
		const seen = [];
		c.effect((c) => {
			seen.push([c.pending(t), c.rejected(t) ? c.rejected(t).error.message : null]);
		});
		expect(seen).toEqual([[false, "first"]]);
		mode.set(1);
		expect(t.is(LOADING)).toBe(true);
		mode.set(2);
		expect(t.is(ERROR)).toBe(false);
		expect(t.get()).toBe("fine");
		expect(seen[seen.length - 1]).toEqual([false, null]);
	});

	test("a STABLE task whose first activation is loading, re-run to a sync value, stops tracking new reads", async () => {
		const mode = signal(0);
		const late = signal(1);
		let runs = 0;
		const t = c.task(
			(c) => {
				runs++;
				const m = c.val(mode);
				if (m === 0) {
					return c.suspend(new Promise(() => {}));
				}
				if (m === 2) {
					c.val(late);
				}
				return "sync";
			},
			void 0,
			STABLE
		);
		mode.set(1);
		expect(t.get()).toBe("sync");
		const r = runs;
		/** STABLE: a later run reads late without subscribing. */
		mode.set(2);
		t.get();
		expect(runs).toBe(r + 1);
		const r2 = runs;
		late.set(2);
		t.get();
		expect(runs).toBe(r2);
	});
});

describe("EAGER tasks", () => {
	test("an EAGER task that reloads while loading does not tell its c.pending() reader twice", async () => {
		const s = signal(0);
		const t = c.task(
			async (c) => {
				const v = c.val(s);
				await c.suspend(new Promise((r) => setTimeout(r, 1)));
				return v;
			},
			void 0,
			EAGER
		);
		await new Promise((r) => setTimeout(r, 5));
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t));
		});
		expect(seen).toEqual([false]);
		s.set(1);
		expect(seen).toEqual([false, true]);
		s.set(2);
		expect(seen).toEqual([false, true]);
		await new Promise((r) => setTimeout(r, 5));
		expect(seen).toEqual([false, true, false]);
		expect(t.get()).toBe(2);
	});

	test("an EAGER task whose sync re-run returns an equal value does not run its reader", () => {
		const s = signal(1);
		const t = c.task((c) => c.val(s) % 2, void 0, EAGER);
		let runs = 0;
		c.effect((c) => {
			runs++;
			c.val(t);
		});
		expect(runs).toBe(1);
		s.set(3);
		expect(runs).toBe(1);
		s.set(4);
		expect(runs).toBe(2);
	});

	test("an EAGER task with no readers starts loading on change without being read", async () => {
		const s = signal(0);
		let runs = 0;
		const t = c.task(
			(c) => {
				runs++;
				return c.suspend(Promise.resolve(c.val(s)));
			},
			void 0,
			EAGER
		);
		await settle();
		expect(runs).toBe(1);
		s.set(1);
		expect(runs).toBe(2);
		expect(t.is(LOADING)).toBe(true);
		await settle();
		expect(t.get()).toBe(1);
	});
});

describe("settle transactions", () => {
	test("a spawn's step callback that resolves another task's callback suspend sees that task still loading", async () => {
		let resolveB;
		const b = c.task((c) => {
			c.suspend((res) => {
				resolveB = res;
			});
		});
		const d = deferred();
		const seen = [];
		c.spawn((c) => {
			c.suspend(d.promise, () => {
				resolveB("B");
				seen.push(["in-callback", b.is(LOADING)]);
			});
		});
		const readers = [];
		c.effect((c) => {
			readers.push(c.pending(b) ? "loading" : c.val(b));
		});
		d.resolve(1);
		await settle();
		expect(seen).toEqual([["in-callback", true]]);
		expect(b.get()).toBe("B");
		expect(readers).toEqual(["loading", "B"]);
	});

	test("two signals written in one promise-delivered step callback run their common reader once", async () => {
		const a = signal(0);
		const b = signal(0);
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(a), c.val(b)]);
		});
		const d = deferred();
		c.spawn((c) => {
			c.suspend(d.promise, (v) => {
				a.set(v);
				b.set(v);
			});
		});
		d.resolve(5);
		await settle();
		expect(seen).toEqual([
			[0, 0],
			[5, 5]
		]);
	});

	test("a task's settle through a promise with readers that write signals drains every write", async () => {
		const out = signal(0);
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		c.effect((c) => {
			const v = c.val(t);
			if (v !== void 0) {
				out.set(v * 10);
			}
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.val(out));
		});
		d.resolve(3);
		await settle();
		expect(out.get()).toBe(30);
		expect(seen).toEqual([0, 30]);
	});

	test("an async generator task's yield delivers to readers that write, and the writes drain", async () => {
		const out = signal(0);
		const t = c.task(async function* (c) {
			yield 1;
			await tick();
			yield 2;
		});
		c.effect((c) => {
			const v = c.val(t);
			if (v !== void 0) {
				out.set(v);
			}
		});
		await settle();
		expect(out.get()).toBe(2);
	});
});

describe("array awaits", () => {
	test("an array await listing the same loading task twice resolves once with both values", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([t, t]));
		});
		d.resolve(7);
		await settle();
		expect(got).toEqual([[7, 7]]);
	});

	test("an array await listing the same task twice is rejected once when it is disposed", async () => {
		let t;
		const owner = root((c) => {
			t = c.task((c) => c.suspend(new Promise(() => {})));
		});
		const errs = [];
		c.spawn(async (c) => {
			c.recover((e) => {
				errs.push(e.type === PANIC ? e.error.message : "other");
				return true;
			});
			await c.suspend([t, 1, t]);
		});
		await settle();
		owner.dispose();
		await settle();
		expect(errs).toEqual(["Awaited task was disposed"]);
	});

	test("a settled member that starts loading again while the array waits is waited on again", async () => {
		const sa = signal(1);
		let da = null;
		const a = c.task((c) => {
			const v = c.val(sa);
			if (v === 1) {
				return v;
			}
			da = deferred();
			return c.suspend(da.promise);
		});
		const db = deferred();
		const b = c.task((c) => c.suspend(db.promise));
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([a, b]));
		});
		/** a is read by the spawn only through the array, so it is lazy now. */
		sa.set(2);
		db.resolve("b");
		await settle();
		/** The rescan pulled a, which started loading: the array waits for it. */
		expect(got).toEqual([]);
		da.resolve("a2");
		await settle();
		expect(got).toEqual([["a2", "b"]]);
	});

	test("a member after the blocked one that settles and reloads is waited on until the snapshot is consistent", async () => {
		const da = deferred();
		const a = c.task((c) => c.suspend(da.promise));
		const sb = signal(0);
		const dbs = [];
		const b = c.task((c) => {
			const v = c.val(sb);
			const d = deferred();
			dbs.push(d);
			return c.suspend(d.promise.then((x) => x + ":" + v));
		});
		c.effect((c) => {
			c.pending(b);
		});
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([a, b]));
		});
		dbs[0].resolve("b");
		await settle();
		sb.set(1);
		expect(b.is(LOADING)).toBe(true);
		da.resolve("a");
		await settle();
		expect(got).toEqual([]);
		dbs[1].resolve("b");
		await settle();
		expect(got).toEqual([["a", "b:1"]]);
	});

	test("an empty array with callbacks runs onResolve after the fn returns", () => {
		const order = [];
		c.spawn((c) => {
			c.suspend([], (v) => {
				order.push(["cb", v]);
			});
			order.push("after");
		});
		expect(order).toEqual(["after", ["cb", []]]);
	});

	test("an array of only plain values with callbacks gives the values in a task", () => {
		const t = c.task((c) => c.suspend([1, "x", null], (v) => v));
		expect(t.is(LOADING)).toBe(false);
		expect(t.get()).toEqual([1, "x", null]);
	});

	test("an array mixing a settled task, a promise and a value resolves in order", async () => {
		const s = c.task((c) => "settled");
		const t = c.task((c) =>
			c.suspend([s, Promise.resolve("p"), 3], ([a, b, n]) => a + b + n)
		);
		expect(t.is(LOADING)).toBe(true);
		await settle();
		expect(t.get()).toBe("settledp3");
	});

	test("a promise member's rejection reaches onReject as a Defect", async () => {
		const t = c.task((c) =>
			c.suspend(
				[Promise.reject(new Error("nope")), 1],
				() => "ok",
				(e) => "caught:" + e.error.message
			)
		);
		await settle();
		expect(t.get()).toBe("caught:nope");
	});
});

describe("cycles", () => {
	test("a three-task await cycle fails with Cycle detected instead of staying loading", async () => {
		const gate = deferred();
		let a, b, cc;
		const go = signal(false);
		a = c.task(async (c) => {
			if (!c.val(go)) return 0;
			await c.suspend(gate.promise);
			return await c.suspend(b);
		});
		b = c.task(async (c) => {
			if (!c.val(go)) return 0;
			await c.suspend(gate.promise);
			return await c.suspend(cc);
		});
		cc = c.task(async (c) => {
			if (!c.val(go)) return 0;
			await c.suspend(gate.promise);
			await tick();
			await tick();
			return await c.suspend(a);
		});
		c.effect((c) => {
			c.pending([a, b, cc]);
		});
		go.set(true);
		gate.resolve();
		await settle(30);
		expect(a.is(LOADING) || b.is(LOADING) || cc.is(LOADING)).toBe(false);
		expect(cc.is(ERROR)).toBe(true);
		expect(c.task((c) => {
			const e = c.rejected(cc);
			return e && e.error.message;
		}).get()).toBe("Cycle detected");
	});

	/**
	 * FAILS. README "Await with c.suspend()" (l.1170): "The await that closes
	 * such a cycle throws "Cycle detected" instead, so the tasks fail rather
	 * than stay loading. The same goes for an array await". The single-task
	 * form ends with both tasks failed after 2 runs each. The array form makes
	 * the two tasks subscribe to each other (subscribeArray in _suspendArray's
	 * catch, and in waitArray's end(), runs even for the CYCLE throw), so each
	 * failure re-runs the other: they ping-pong forever, loading most of the
	 * time. Pre-existing (same on a9865f8).
	 */
	test("an array await that closes a cycle fails once, as the single-task form does", async () => {
		const go = signal(false);
		let b;
		let ra = 0;
		let rb = 0;
		const a = c.task(async (c) => {
			ra++;
			if (c.val(go)) {
				return (await c.suspend([b]))[0];
			}
			await c.suspend(tick());
			return 1;
		}, 0);
		b = c.task(async (c) => {
			rb++;
			await c.suspend(tick());
			return (await c.suspend([a]))[0];
		}, 0);
		const e = c.effect((c) => {
			c.pending([a, b]);
		});
		await settle();
		go.set(true);
		await settle(200);
		const runs = [ra, rb];
		const loading = a.is(LOADING) || b.is(LOADING);
		e.dispose();
		a.dispose();
		b.dispose();
		expect(loading).toBe(false);
		expect(runs).toEqual([2, 2]);
	});

	test("control: the single-task form of the same cycle fails once", async () => {
		const go = signal(false);
		let b;
		let ra = 0;
		let rb = 0;
		const a = c.task(async (c) => {
			ra++;
			if (c.val(go)) {
				return await c.suspend(b);
			}
			await c.suspend(tick());
			return 1;
		}, 0);
		b = c.task(async (c) => {
			rb++;
			await c.suspend(tick());
			return await c.suspend(a);
		}, 0);
		const e = c.effect((c) => {
			c.pending([a, b]);
		});
		await settle();
		go.set(true);
		await settle(200);
		expect(a.is(LOADING) || b.is(LOADING)).toBe(false);
		expect([ra, rb]).toEqual([2, 2]);
		e.dispose();
		a.dispose();
		b.dispose();
	});

	test("awaiting a task that once awaited you, but has settled, is not a cycle", async () => {
		const da = deferred();
		const s = signal(0);
		const a = c.task((c) => c.suspend(da.promise));
		const b = c.task(async (c) => {
			return (await c.suspend(a)) + 1;
		});
		da.resolve(1);
		await settle();
		expect(b.get()).toBe(2);
		/** Now a awaits b, which has settled. */
		const x = c.task(async (c) => {
			c.val(s);
			return await c.suspend(b);
		});
		await settle();
		expect(x.get()).toBe(2);
		expect(x.is(ERROR)).toBe(false);
	});
});

describe("disposed tasks reject their waiters", () => {
	test("a callback waiter's onReject receives the PANIC and its task settles with what it returns", async () => {
		let t;
		const owner = root((c) => {
			t = c.task((c) => c.suspend(new Promise(() => {})));
		});
		const w = c.task((c) => c.suspend(t, (v) => v, (e) => (e.type === PANIC ? "gone:" + e.error.message : "other")));
		expect(w.is(LOADING)).toBe(true);
		owner.dispose();
		expect(w.is(LOADING)).toBe(false);
		expect(w.get()).toBe("gone:Awaited task was disposed");
	});

	test("a spawn awaiting a disposed task gets the PANIC in its recover handler, and is not re-run by the dispose", async () => {
		let t;
		const owner = root((c) => {
			t = c.task((c) => c.suspend(new Promise(() => {})));
		});
		const errs = [];
		let runs = 0;
		c.spawn(async (c) => {
			runs++;
			c.recover((e) => {
				errs.push([e.type === PANIC, e.error.message]);
				return true;
			});
			await c.suspend(t);
		});
		owner.dispose();
		await settle();
		expect(errs).toEqual([[true, "Awaited task was disposed"]]);
		expect(runs).toBe(1);
	});

	test("a step waiting on a disposed task without onReject fails its task with the PANIC", async () => {
		let t;
		const owner = root((c) => {
			t = c.task((c) => c.suspend(new Promise(() => {})));
		});
		const w = c.task((c) => c.suspend(Promise.resolve(1), () => c.suspend(t, (v) => v)));
		await settle();
		expect(w.is(LOADING)).toBe(true);
		owner.dispose();
		expect(w.is(ERROR)).toBe(true);
		const err = c.task((c) => c.rejected(w)).get();
		expect(err.type).toBe(PANIC);
		expect(err.error.message).toBe("Awaited task was disposed");
	});

	test("disposing a task inside a spawn's step callback rejects the other waiters after the step delivers", async () => {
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
		expect(w.get()).toBe("x");
	});
});

describe("refresh", () => {
	test("refresh() on a loading task with a c.pending() reader does not tell the reader twice", async () => {
		let n = 0;
		const ds = [];
		const t = c.task((c) => {
			n++;
			const d = deferred();
			ds.push(d);
			return c.suspend(d.promise);
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t));
		});
		expect(seen).toEqual([true]);
		t.refresh();
		expect(n).toBe(2);
		expect(seen).toEqual([true]);
		ds[0].resolve("old");
		await settle();
		expect(seen).toEqual([true]);
		ds[1].resolve("new");
		await settle();
		expect(seen).toEqual([true, false]);
		expect(t.get()).toBe("new");
	});

	test("c.refresh() in a task's own sync run is queued and re-runs it once after", () => {
		let n = 0;
		const t = c.task((c) => {
			n++;
			if (n === 1) {
				c.refresh();
			}
			return n;
		});
		c.effect((c) => {
			c.val(t);
		});
		expect(n).toBe(2);
		expect(t.get()).toBe(2);
	});

	test("c.refresh() after an await in a task replaces its own run, and the task settles with the new run", async () => {
		let n = 0;
		const t = c.task(async (c) => {
			const k = ++n;
			await c.suspend(tick());
			if (k === 1) {
				c.refresh();
			}
			return "run" + k;
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t) ? "loading" : c.val(t));
		});
		await settle();
		expect(n).toBe(2);
		expect(t.get()).toBe("run2");
		expect(seen).toEqual(["loading", "run2"]);
	});

	test("refresh() on a shielded spawn in flight runs it again once its run ends", async () => {
		let n = 0;
		const ds = [];
		const sp = c.spawn(async (c) => {
			n++;
			c.shield();
			const d = deferred();
			ds.push(d);
			await c.suspend(d.promise);
		});
		sp.refresh();
		sp.refresh();
		expect(n).toBe(1);
		ds[0].resolve();
		await settle();
		expect(n).toBe(2);
	});

	test("refresh() on an idle settled task with a reader re-runs it, and an equal settle still notifies once", async () => {
		let n = 0;
		const t = c.task(async (c) => {
			n++;
			await c.suspend(tick());
			return "same";
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t) ? "loading" : c.val(t));
		});
		await settle();
		t.refresh();
		await settle();
		expect(n).toBe(2);
		expect(seen).toEqual(["loading", "same", "loading", "same"]);
	});
});

describe("steps", () => {
	test("a callback setup in a step callback is the run's next step", async () => {
		const t = c.task((c) =>
			c.suspend(Promise.resolve(2), (v) => {
				c.suspend((resolve) => {
					setTimeout(() => resolve(v * 10), 1);
				});
			})
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(t.is(LOADING)).toBe(false);
		expect(t.get()).toBe(20);
	});

	test("a callback setup resolved synchronously inside a step callback settles the run with its value", async () => {
		const t = c.task((c) =>
			c.suspend(Promise.resolve(2), (v) => {
				c.suspend((resolve) => resolve(v + 1));
				return "ignored";
			})
		);
		await settle();
		expect(t.get()).toBe(3);
	});

	test("code after a callback suspend inside a step callback runs before the next step's callback", async () => {
		const s1 = c.task(() => 1);
		const order = [];
		c.spawn((c) => {
			c.suspend(Promise.resolve(0), () => {
				c.suspend(s1, (v) => {
					order.push("cb2:" + v);
				});
				order.push("after2");
			});
		});
		await settle();
		expect(order).toEqual(["after2", "cb2:1"]);
	});

	test("a callback suspend after an await in an async spawn throws, and the spawn's recover gets it", async () => {
		const s1 = c.task(() => 1);
		const errs = [];
		c.spawn(async (c) => {
			c.recover((e) => {
				errs.push(e.error.message);
				return true;
			});
			await c.suspend(tick());
			c.suspend(s1, () => {});
		});
		await settle();
		expect(errs).toEqual(["Cannot call suspend() with callbacks after a previous suspend()"]);
	});

	test("an async step callback's awaits are its own, and the task settles with its return", async () => {
		const t = c.task((c) =>
			c.suspend(Promise.resolve(1), async (v) => {
				const a = await c.suspend(Promise.resolve(10));
				const b = await c.suspend(Promise.resolve(100));
				return v + a + b;
			})
		);
		await settle();
		expect(t.get()).toBe(111);
	});

	test("a spawn's step callback returning a promise that rejects reaches the spawn's recover", async () => {
		const errs = [];
		const sp = c.spawn((c) => {
			c.recover((e) => {
				errs.push(e.error.message);
				return true;
			});
			c.suspend(Promise.resolve(1), () => Promise.reject(new Error("adopted")));
		});
		await settle();
		expect(errs).toEqual(["adopted"]);
		expect(sp.is(LOADING)).toBe(false);
	});

	test("a spawn stays loading while its step callback's adopted promise is in flight", async () => {
		const d = deferred();
		const sp = c.spawn((c) => {
			c.suspend(Promise.resolve(1), () => d.promise);
		});
		await settle();
		expect(sp.is(LOADING)).toBe(true);
		d.resolve();
		await settle();
		expect(sp.is(LOADING)).toBe(false);
	});

	test("a step callback returning undefined settles a task to undefined", () => {
		const s1 = c.task(() => 1);
		const t = c.task((c) => c.suspend(s1, () => {}), "seed");
		expect(t.get()).toBe(undefined);
	});

	test("a step callback that throws after making the next suspend fails the task, and the held step never runs", () => {
		const s1 = c.task(() => 1);
		const s2 = c.task(() => 2);
		const ran = [];
		const t = c.task((c) =>
			c.suspend(s1, () => {
				c.suspend(s2, () => {
					ran.push("second");
					return "no";
				});
				throw new Error("after");
			})
		);
		expect(ran).toEqual([]);
		expect(t.is(ERROR)).toBe(true);
	});

	test("c.version() in a step callback is the activation's version", async () => {
		const s = signal(0);
		const pairs = [];
		const t = c.task((c) => {
			c.val(s);
			const v = c.version();
			return c.suspend(Promise.resolve(), () => {
				pairs.push([v, c.version()]);
			});
		});
		c.effect((c) => {
			c.pending(t);
		});
		await settle();
		s.set(1);
		await settle();
		expect(pairs.length).toBe(2);
		expect(pairs[0][0]).toBe(pairs[0][1]);
		expect(pairs[1][0]).toBe(pairs[1][1]);
		expect(pairs[1][0]).toBeGreaterThan(pairs[0][0]);
	});

	test("c.controller() in a step callback is the fn's controller, and is aborted when the task re-runs", async () => {
		const s = signal(0);
		const ctrls = [];
		const t = c.task((c) => {
			c.val(s);
			const a = c.controller();
			return c.suspend(Promise.resolve(), () => {
				ctrls.push([a, c.controller()]);
				return c.suspend(new Promise(() => {}), () => {});
			});
		});
		c.effect((c) => {
			c.pending(t);
		});
		await settle();
		expect(ctrls[0][0]).toBe(ctrls[0][1]);
		expect(ctrls[0][0].signal.aborted).toBe(false);
		s.set(1);
		expect(ctrls[0][0].signal.aborted).toBe(true);
	});
});

describe("defer", () => {
	test("a task's deferred dep that changed while in flight re-runs the task after it settles", async () => {
		const token = signal("t1");
		const ds = [];
		let n = 0;
		const t = c.task(async (c) => {
			n++;
			const tok = c.defer(token);
			const d = deferred();
			ds.push(d);
			return tok + ":" + (await c.suspend(d.promise));
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t) ? "loading" : c.val(t));
		});
		token.set("t2");
		/** Not subscribed yet: the run in flight goes on. */
		expect(n).toBe(1);
		ds[0].resolve("a");
		await settle();
		expect(n).toBe(2);
		ds[1].resolve("b");
		await settle();
		expect(t.get()).toBe("t2:b");
	});

	test("a deferred dep read in a step callback is subscribed once the task settles", async () => {
		const s = signal(1);
		let n = 0;
		const t = c.task((c) => {
			n++;
			return c.suspend(Promise.resolve(10), (v) => v + c.defer(s));
		});
		c.effect((c) => {
			c.val(t);
		});
		await settle();
		expect(t.get()).toBe(11);
		s.set(2);
		await settle();
		expect(n).toBe(2);
		expect(t.get()).toBe(12);
	});

	test("a deferred dep of a task whose re-run returns synchronously while loading is subscribed", async () => {
		const mode = signal(0);
		const s = signal("x");
		let n = 0;
		const t = c.task((c) => {
			n++;
			const v = c.defer(s);
			if (c.val(mode) === 0) {
				return c.suspend(new Promise(() => {}));
			}
			return v;
		});
		c.effect((c) => {
			c.val(t);
		});
		mode.set(1);
		expect(t.get()).toBe("x");
		const r = n;
		s.set("y");
		expect(n).toBe(r + 1);
		expect(t.get()).toBe("y");
	});
});

describe("options on tasks", () => {
	test("a DEFER task awaited by a spawn runs then, and the spawn resumes with its value", async () => {
		let n = 0;
		const t = c.task(
			async (c) => {
				n++;
				await c.suspend(tick());
				return "lazy";
			},
			void 0,
			DEFER
		);
		expect(n).toBe(0);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(t));
		});
		expect(n).toBe(1);
		await settle();
		expect(got).toEqual(["lazy"]);
	});

	test("c.pending() on a DEFER task that has not run starts it and reports it loading", async () => {
		let n = 0;
		const t = c.task((c) => {
			n++;
			return c.suspend(new Promise(() => {}));
		}, void 0, DEFER);
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t));
		});
		expect(n).toBe(1);
		expect(seen).toEqual([true]);
	});

	test("a WEAK task released after losing readers loads again from undefined on its next read", async () => {
		const prevs = [];
		const t = c.task(
			async (c, prev) => {
				prevs.push(prev);
				await c.suspend(tick());
				return (prev ?? 0) + 1;
			},
			100,
			WEAK
		);
		const e = c.effect((c) => {
			c.val(t);
		});
		await settle();
		expect(t.get()).toBe(101);
		e.dispose();
		const e2 = c.effect((c) => {
			c.val(t);
		});
		await settle();
		expect(prevs).toEqual([100, undefined]);
		expect(t.get()).toBe(1);
		e2.dispose();
	});

	test("a STABLE task does not track a dep first read after an await on a later run", async () => {
		const mode = signal(0);
		const late = signal(0);
		let n = 0;
		const t = c.task(
			async (c) => {
				n++;
				const m = c.val(mode);
				await c.suspend(tick());
				if (m === 1) {
					c.val(late);
				}
				return m;
			},
			void 0,
			STABLE
		);
		c.effect((c) => {
			c.val(t);
		});
		await settle();
		mode.set(1);
		await settle();
		const r = n;
		late.set(1);
		await settle();
		expect(n).toBe(r);
	});
});

describe("async generators", () => {
	test("a generator that yields again after its task re-ran is closed and its yield dropped", async () => {
		const s = signal(0);
		const gates = [];
		const closed = [];
		const t = c.task(async function* (c) {
			const v = c.val(s);
			try {
				yield v + ":a";
				const d = deferred();
				gates.push(d);
				await d.promise;
				yield v + ":b";
			} finally {
				closed.push(v);
			}
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.val(t));
		});
		await settle();
		s.set(1);
		await settle();
		gates[0].resolve();
		await settle();
		expect(closed).toContain(0);
		expect(seen).not.toContain("0:b");
		expect(t.get()).toBe("1:a");
	});

	test("a spawn awaiting a generator task resumes at its first yield", async () => {
		const t = c.task(async function* () {
			await tick();
			yield "first";
			await new Promise(() => {});
		});
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(t));
		});
		await settle();
		expect(got).toEqual(["first"]);
	});

	test("a generator that throws after a yield fails the task, and c.rejected sees it", async () => {
		const t = c.task(async function* () {
			yield 1;
			await tick();
			throw new Error("gen");
		});
		const seen = [];
		c.effect((c) => {
			const e = c.rejected(t);
			seen.push(e ? e.error.message : c.val(t));
		});
		await settle();
		expect(seen).toEqual([undefined, 1, "gen"]);
	});

	test("a generator task that failed and reloads, then finishes with no yield, is not left with the old error", async () => {
		const mode = signal(0);
		const t = c.task(async function* (c) {
			if (c.val(mode) === 0) {
				throw new Error("first");
			}
			await tick();
		});
		c.effect((c) => {
			c.rejected(t);
		});
		await settle();
		expect(t.is(ERROR)).toBe(true);
		mode.set(1);
		expect(t.is(LOADING)).toBe(true);
		await settle();
		expect(t.is(LOADING)).toBe(false);
		expect(t.is(ERROR)).toBe(false);
	});
});

describe("a callback continues the run, whatever settles it", () => {
	/**
	 * Builds a spawn that reads `s` and waits on resource `r` through a
	 * callback that writes `s`: the write re-runs the spawn, which must wait
	 * until the callback has returned (e462413: "what a callback writes,
	 * refreshes or disposes is queued as in the fn, and drains once it has
	 * returned").
	 */
	function setup() {
		let first = true;
		let dres;
		const r = resource(0, (c) => {
			if (first) {
				first = false;
				return c.suspend(new Promise((res) => {
					dres = res;
				}));
			}
			return 7;
		});
		const s = signal(0);
		const log = [];
		c.effect((c) => {
			log.push("E:" + c.val(s));
		});
		let n = 0;
		c.spawn((c) => {
			const k = ++n;
			c.val(s);
			c.suspend(r, (v) => {
				log.push("cb" + k + "-start:" + v);
				s.set(v);
				log.push("cb" + k + "-end");
			});
		});
		return { r, log, resolve: (v) => dres(v) };
	}

	test("control: a resource load settled by its promise delivers the callback as a transaction", async () => {
		const { log, resolve } = setup();
		resolve(5);
		await settle();
		expect(log).toEqual(["E:0", "cb1-start:5", "cb1-end", "E:5", "cb2-start:5", "cb2-end"]);
	});

	/**
	 * FAILS. README "Task callbacks" (l.1250): "A callback continues the run",
	 * and e462413 queues what a step callback writes until the settle has
	 * delivered. A plain write r.set(v) at idle to a loading resource delivers
	 * to the waiter's callback through writeResource -> settleNotify -> relay
	 * with IDLE still true, so the callback's own write flushes at once: the
	 * reader runs mid-callback and the spawn re-runs inside its own callback
	 * (cb2 nests inside cb1). Same for refresh() with a sync loader and for a
	 * save with a sync result (runLoad/settleWrite at idle). Gap left by
	 * e462413, which only wrapped settleIdle.
	 */
	test("a plain write to a loading resource delivers the callback as a transaction", () => {
		const { r, log } = setup();
		r.set(5);
		expect(log).toEqual(["E:0", "cb1-start:5", "cb1-end", "E:5", "cb2-start:5", "cb2-end"]);
	});

	/** FAILS. Same as above, through refresh() with a sync loader result. */
	test("a refresh with a sync loader result delivers the callback as a transaction", () => {
		const { r, log } = setup();
		r.refresh();
		expect(log).toEqual(["E:0", "cb1-start:7", "cb1-end", "E:7", "cb2-start:7", "cb2-end"]);
	});

	/** FAILS. Same as above, through a save that returns synchronously. */
	test("a save with a sync result delivers the callback as a transaction", () => {
		const { r, log } = setup();
		r.set(() => 9);
		expect(log).toEqual(["E:0", "cb1-start:9", "cb1-end", "E:9", "cb2-start:9", "cb2-end"]);
	});
	/**
	 * FAILS. The same gap without any self re-run: two writes in a step
	 * callback delivered by a plain resource write are not batched, so their
	 * common reader runs twice and sees [5, 0], a state no settle produced.
	 * The promise-delivered version passes ("settle transactions" above).
	 */
	test("two signals written in a step callback delivered by a plain resource write run their reader once", () => {
		const r = resource(0, (c) => c.suspend(new Promise(() => {})));
		const a = signal(0);
		const b = signal(0);
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(a), c.val(b)]);
		});
		c.spawn((c) => {
			c.suspend(r, (v) => {
				a.set(v);
				b.set(v);
			});
		});
		r.set(5);
		expect(seen).toEqual([
			[0, 0],
			[5, 5]
		]);
	});
});

describe("callback waiters resumed by a sync settle during a pull", () => {
	test("a callback waiter reading a reader of the task while that reader is being pulled sees the settled value", () => {
		const s = signal(0);
		const t = c.task((c) => {
			const v = c.val(s);
			if (v === 0) {
				return c.suspend(new Promise(() => {}));
			}
			return v;
		}, "seed");
		const R = c.compute((c) => "R" + c.val(t));
		const w = c.task((c) => c.suspend(t, (v) => v + "/" + c.val(R)));
		const seen = [];
		c.effect((c) => {
			seen.push(c.val(R));
		});
		expect(seen).toEqual(["Rseed"]);
		s.set(1);
		expect(seen).toEqual(["Rseed", "R1"]);
		expect(w.get()).toBe("1/R1");
	});

	test("an array waiter resumed by a sync settle during a pull gets a consistent snapshot", async () => {
		const s = signal(0);
		const t = c.task((c) => {
			const v = c.val(s);
			if (v === 0) {
				return c.suspend(new Promise(() => {}));
			}
			return v;
		}, "seed");
		const R = c.compute((c) => "R" + c.val(t));
		const got = [];
		c.spawn((c) => {
			c.suspend([t, R], (pair) => {
				got.push(pair);
			});
		});
		c.effect((c) => {
			c.val(R);
		});
		s.set(1);
		await settle();
		expect(got).toEqual([[1, "R1"]]);
	});
});

describe("glitch freedom across async settles", () => {
	test("a diamond of computes over a task runs its effect once per settle with a consistent pair", async () => {
		const id = signal(1);
		const t = c.task(async (c) => {
			const v = c.val(id);
			await c.suspend(tick());
			return v;
		}, 0);
		const double = c.compute((c) => c.val(t) * 2);
		const neg = c.compute((c) => -c.val(t));
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(double), c.val(neg)]);
		});
		await settle();
		id.set(2);
		await settle();
		for (const [d, n] of seen) {
			expect(d).toBe(-n * 2);
		}
		expect(seen).toEqual([
			[0, -0],
			[2, -1],
			[4, -2]
		]);
	});

	test("a spawn awaiting a task and a compute over it in an array sees a consistent pair", async () => {
		const id = signal(1);
		const t = c.task(async (c) => {
			const v = c.val(id);
			await c.suspend(tick());
			return v;
		});
		const label = c.compute((c) => "L" + c.val(t));
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([t, label]));
		});
		await settle();
		id.set(2);
		await settle();
		expect(got).toEqual([
			[1, "L1"],
			[2, "L2"]
		]);
	});

	test("a reader that is both a sub and a waiter of a task runs once per reload start and once per settle", async () => {
		const id = signal(1);
		const ds = [];
		const t = c.task((c) => {
			c.val(id);
			const d = deferred();
			ds.push(d);
			return c.suspend(d.promise);
		});
		let runs = 0;
		const got = [];
		c.spawn(async (c) => {
			runs++;
			got.push(await c.suspend(t));
		});
		ds[0].resolve("a");
		await settle();
		expect(runs).toBe(1);
		expect(got).toEqual(["a"]);
		id.set(2);
		expect(runs).toBe(2);
		ds[1].resolve("b");
		await settle();
		expect(runs).toBe(2);
		expect(got).toEqual(["a", "b"]);
	});
});

describe("stale drops", () => {
	test("a stale promise rejection does not fail the task", async () => {
		const id = signal(1);
		const ds = [];
		const t = c.task((c) => {
			c.val(id);
			const d = deferred();
			ds.push(d);
			return c.suspend(d.promise);
		});
		c.effect((c) => {
			c.pending(t);
		});
		id.set(2);
		ds[0].reject(new Error("stale"));
		ds[1].resolve("fresh");
		await settle();
		expect(t.is(ERROR)).toBe(false);
		expect(t.get()).toBe("fresh");
	});

	test("a stale spawn's promise rejection never reaches recover", async () => {
		const id = signal(1);
		const ds = [];
		const errs = [];
		c.spawn(async (c) => {
			c.recover((e) => {
				errs.push(e.error.message);
				return true;
			});
			c.val(id);
			const d = deferred();
			ds.push(d);
			await c.suspend(d.promise);
		});
		id.set(2);
		ds[0].reject(new Error("stale"));
		await settle();
		expect(errs).toEqual([]);
	});

	test("a stale step callback's value never settles the task", async () => {
		const id = signal(1);
		const ds = [];
		const t = c.task((c) => {
			const v = c.val(id);
			const d = deferred();
			ds.push(d);
			return c.suspend(d.promise, (x) => x + v);
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t) ? "loading" : c.val(t));
		});
		id.set(2);
		ds[0].resolve("old");
		await settle();
		expect(seen).toEqual(["loading"]);
		ds[1].resolve("new");
		await settle();
		expect(seen).toEqual(["loading", "new2"]);
	});
});

describe("pending()", () => {
	test("zero-arg c.pending() after an await sees a loading task read after the await", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const seen = [];
		c.spawn(async (c) => {
			await c.suspend(tick());
			c.val(t);
			seen.push(c.pending());
		});
		await settle();
		expect(seen[0]).toBe(true);
	});

	test("zero-arg c.pending() in a step callback sees a loading task read in the callback", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const seen = [];
		c.spawn((c) => {
			c.suspend(Promise.resolve(), () => {
				c.val(t);
				seen.push(c.pending());
			});
		});
		await settle();
		expect(seen).toEqual([true]);
	});

	test("zero-arg c.pending() does not count a dep the previous run read but this run did not", () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const useT = signal(true);
		const seen = [];
		c.effect((c) => {
			if (c.val(useT)) {
				c.val(t);
			}
			seen.push(c.pending());
		});
		expect(seen).toEqual([true]);
		useT.set(false);
		expect(seen).toEqual([true, false]);
	});

	test("c.pending(resource) sees a refresh start and its settle", async () => {
		const ds = [];
		const r = resource(0, (c) => {
			const d = deferred();
			ds.push(d);
			return c.suspend(d.promise);
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(r));
		});
		ds[0].resolve(1);
		await settle();
		r.refresh();
		ds[1].resolve(1);
		await settle();
		expect(seen).toEqual([true, false, true, false]);
	});
});

describe("disposed nodes", () => {
	test("a disposed async spawn's continuation gets REGRET from a callback-form suspend, without throwing", async () => {
		const d = deferred();
		const s1 = c.task(() => 1);
		const errs = [];
		const ran = [];
		const owner = root((c) => {
			c.recover((e) => {
				errs.push(e);
				return true;
			});
			c.spawn(async (c) => {
				await d.promise;
				c.suspend(s1, () => {
					ran.push("cb");
				});
				c.suspend((res) => res());
				ran.push("end");
			});
		});
		owner.dispose();
		d.resolve();
		await settle();
		expect(ran).toEqual(["end"]);
		expect(errs).toEqual([]);
	});

	test("a disposed task's continuation that awaits a settled task through suspend never resumes", async () => {
		const d = deferred();
		const s1 = c.task(() => 1);
		const ran = [];
		const owner = root((c) => {
			c.task(async (c) => {
				await d.promise;
				const v = await c.suspend(s1);
				ran.push(v);
			});
		});
		owner.dispose();
		d.resolve();
		await settle();
		expect(ran).toEqual([]);
	});
});

describe("equal on sync results", () => {
	/**
	 * FAILS. README "c.equal()" (l.667): "It applies to a result returned
	 * synchronously. A task that settles after an await always notifies, since
	 * its subscribers were told it started loading", and "Task callbacks"
	 * (l.1245): over a settled task "There is still no microtask: the node
	 * finishes in the same run." The readers were never told it was loading,
	 * yet they run on an equal value, and c.equal(true) is ignored. runStep sets
	 * FLAG_LOADING on the node before it calls the callback, and _settle (under
	 * FLAG_CALLBACK, from settleHeld) counts FLAG_LOADING as "ends loading, a
	 * change whatever the value". A setup fn resolved synchronously (held with
	 * fn undefined, so runStep never sets LOADING) compares as expected.
	 * Pre-existing (same on a9865f8).
	 */
	test("a task whose step callback over a settled task returns an equal value does not run its readers", () => {
		const s = signal(1);
		const src = c.task((c) => c.val(s));
		const t = c.task((c) => c.suspend(src, () => "same"));
		let runs = 0;
		c.effect((c) => {
			runs++;
			c.val(t);
		});
		s.set(2);
		expect(runs).toBe(1);
	});

	test("control: a task whose setup fn resolves synchronously to an equal value does not run its readers", () => {
		const s = signal(1);
		const t = c.task((c) => {
			c.val(s);
			c.suspend((res) => res("same"));
		});
		let runs = 0;
		c.effect((c) => {
			runs++;
			c.val(t);
		});
		s.set(2);
		expect(runs).toBe(1);
	});

	/** FAILS. Same root cause as above: c.equal(true) is ignored. */
	test("c.equal(true) with a step callback over a settled task suppresses readers", () => {
		const s = signal(1);
		const src = c.task((c) => c.val(s));
		const t = c.task((c) => {
			c.equal(true);
			return c.suspend(src, () => "same");
		});
		let runs = 0;
		c.effect((c) => {
			runs++;
			c.val(t);
		});
		s.set(2);
		expect(runs).toBe(1);
	});

	test("c.equal(false) on a sync task result notifies readers of an identical value", () => {
		const s = signal(1);
		const obj = {};
		const t = c.task((c) => {
			c.val(s);
			c.equal(false);
			return obj;
		});
		let runs = 0;
		c.effect((c) => {
			runs++;
			c.val(t);
		});
		s.set(2);
		expect(runs).toBe(2);
	});
});

describe("awaiting resources", () => {
	test("a spawn awaiting a loading resource resumes with a plain write's value", async () => {
		const r = resource(0, (c) => c.suspend(new Promise(() => {})));
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		r.set(42);
		await settle();
		expect(got).toEqual([42]);
	});

	test("a spawn awaiting a resource whose load fails gets the Defect in recover", async () => {
		const r = resource(0, (c) => c.suspend(Promise.reject(new Error("load"))));
		const errs = [];
		c.spawn(async (c) => {
			c.recover((e) => {
				errs.push(e.error.message);
				return true;
			});
			await c.suspend(r);
		});
		await settle();
		expect(errs).toEqual(["load"]);
	});
});

describe("a waiter that also reads the task gets one delivery per settle", () => {
	function waiter(t) {
		const log = [];
		const box = { runs: 0, log };
		c.spawn((c) => {
			box.runs++;
			const p = c.pending(t);
			c.suspend(t, (v) => {
				log.push([p, v]);
			});
		});
		return box;
	}

	test("control: a loading task settled by its promise runs the callback once, without a re-run", async () => {
		const s = signal(0);
		let res;
		const t = c.task((c) => {
			const v = c.val(s);
			if (v === 0) {
				return c.suspend(new Promise(() => {}));
			}
			return c.suspend(new Promise((r) => {
				res = () => r(v);
			}));
		}, "seed");
		const box = waiter(t);
		s.set(1);
		res();
		await settle();
		expect(box.runs).toBe(1);
		expect(box.log).toEqual([[true, 1]]);
	});

	/**
	 * FAILS. REGRESSION from 032a214 ("A loading task that re-runs to a sync
	 * result ends loading: ... waiters resume"). README "Task" (l.481): readers
	 * "run again when it settles" — once. Here one settle runs the waiter's
	 * callback twice: _update's sync tail resumes the waiter quietly
	 * (settleNotify(this, true)), so the callback of the current run runs;
	 * then the same waiter, as a reader marked PENDING by the reload, sees
	 * _ctime and re-runs, and its new run's callback runs again. Before
	 * 032a214 it ran once (the re-run's; the waiter still re-ran, unlike the
	 * promise path). The promise path (control above)
	 * unmarks a waiter that is also a sub, so it runs once.
	 */
	test("a loading task whose re-run returns synchronously runs a reading waiter's callback once", async () => {
		const s = signal(0);
		const t = c.task((c) => {
			const v = c.val(s);
			if (v === 0) {
				return c.suspend(new Promise(() => {}));
			}
			return v;
		}, "seed");
		const box = waiter(t);
		s.set(1);
		await settle();
		expect(box.log.length).toBe(1);
	});

	/**
	 * FAILS. Same root cause, pre-existing (same on a9865f8): settleHeld
	 * resumes waiters quietly (settleNotify(node, true)) while the waiter, as
	 * a reader, also re-runs on the run's _ctime.
	 */
	test("a loading task whose re-run settles through a held callback runs a reading waiter's callback once", async () => {
		const s = signal(0);
		const src = c.task(() => "src");
		const t = c.task((c) => {
			const v = c.val(s);
			if (v === 0) {
				return c.suspend(new Promise(() => {}));
			}
			return c.suspend(src, (x) => x + v);
		}, "seed");
		const box = waiter(t);
		s.set(1);
		await settle();
		expect(box.log.length).toBe(1);
	});
});

describe("shields over steps", () => {
	test("a shielded spawn's chain of steps finishes before a change re-runs it", async () => {
		const s = signal(0);
		const d1 = deferred();
		const d2 = deferred();
		const log = [];
		let n = 0;
		c.spawn((c) => {
			const k = ++n;
			const v = c.val(s);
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
		s.set(1);
		d1.resolve();
		await settle();
		expect(log).toEqual(["run1:0", "step1"]);
		d2.resolve();
		await settle();
		expect(log).toEqual(["run1:0", "step1", "step2", "run2:1"]);
	});

	test("disposing a shielded spawn waits for its step chain, and its controller is not aborted meanwhile", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const log = [];
		let ctrl;
		const owner = root((c) => {
			c.cleanup(() => log.push("root-cleanup"));
			c.spawn((c) => {
				c.shield();
				ctrl = c.controller();
				c.cleanup(() => log.push("spawn-cleanup"));
				c.suspend(d1.promise, () => {
					log.push("step1:" + ctrl.signal.aborted);
					c.suspend(d2.promise, () => {
						log.push("step2:" + ctrl.signal.aborted);
					});
				});
			});
		});
		owner.dispose();
		expect(log).toEqual([]);
		d1.resolve();
		await settle();
		d2.resolve();
		await settle();
		expect(log).toEqual(["step1:false", "step2:false", "spawn-cleanup", "root-cleanup"]);
		expect(ctrl.signal.aborted).toBe(true);
	});
});

describe("lazy tasks pulled through awaits", () => {
	test("a spawn awaiting a stale settled lazy task waits for its new run instead of taking the old value", async () => {
		const id = signal(1);
		const t = c.task(async (c) => {
			const v = c.val(id);
			await c.suspend(tick());
			return "v" + v;
		});
		await settle();
		expect(t.get()).toBe("v1");
		id.set(2);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(t));
		});
		await settle();
		expect(got).toEqual(["v2"]);
	});

	test("task.get() on a stale async task starts its run and returns the previous value while it loads", async () => {
		const id = signal(1);
		const t = c.task(async (c) => {
			const v = c.val(id);
			await c.suspend(tick());
			return "v" + v;
		});
		await settle();
		id.set(2);
		expect(t.get()).toBe("v1");
		expect(t.is(LOADING)).toBe(true);
		await settle();
		expect(t.get()).toBe("v2");
	});

	test("an array await pulls a stale lazy member after the blocked one, so its snapshot is fresh", async () => {
		const id = signal(1);
		const lazy = c.task((c) => "L" + c.val(id));
		lazy.get();
		const d = deferred();
		const blocker = c.task((c) => c.suspend(d.promise));
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([blocker, lazy]));
		});
		id.set(2);
		d.resolve("B");
		await settle();
		expect(got).toEqual([["B", "L2"]]);
	});
});

describe("rejections queued for a waiter that re-ran before they were delivered", () => {
	/**
	 * FAILS. README "Task callbacks" (l.1253): "Staleness: if the node re-runs
	 * or is disposed before the task settles, the callbacks are dropped and
	 * never run", and "Stale activation safety" (l.1420): "You are never
	 * notified about errors from stale activations." Effect E owns task t and
	 * disposes it on its re-run; spawn W, waiting on t through callbacks,
	 * re-runs in the same pass and now waits on t2. rejectWaiters queued
	 * (W, onReject of run 1, PANIC) in REJECTS without W's activation time;
	 * deliverRejects -> deliver() only checks DISPOSED, and W's new run has
	 * FLAG_RELAY, so relay() runs run 1's onReject and settles run 2 with it,
	 * though t2 never settled. Pre-existing (same on a9865f8).
	 */
	test("a stale onReject from a disposed task never runs in the waiter's new run", async () => {
		const go = signal(0);
		let t;
		const log = [];
		c.effect((c) => {
			c.val(go);
			t = c.task((c) => c.suspend(new Promise(() => {})));
		});
		const t2 = c.task((c) => c.suspend(new Promise(() => {})));
		const firstT = t;
		let n = 0;
		const W = c.spawn((c) => {
			const k = ++n;
			c.val(go);
			if (k === 1) {
				c.suspend(firstT, () => log.push("onRes1"), () => log.push("onRej1"));
			} else {
				c.suspend(t2, () => log.push("onRes2"), () => log.push("onRej2"));
			}
		});
		go.set(1);
		await settle();
		expect(n).toBe(2);
		expect(log).toEqual([]);
		expect(W.is(LOADING)).toBe(true);
	});

	/**
	 * FAILS. REGRESSION from c32c808 (waitArray binds every loading member).
	 * Same setup with array awaits: run 1's onFail closure is delivered after W
	 * re-ran; it finds its disposed member and calls end(), whose
	 * clearChannel(node._chan, node) drops run 2's wait on t2. Run 2 then never
	 * resumes, though t2 settles: W stays loading for good. On a9865f8 run 2
	 * resumed with "T2". waitArray's closures need an activation check
	 * (node._time) before touching the node.
	 */
	test("a stale array rejection does not drop the waiter's new array await", async () => {
		const go = signal(0);
		let t;
		const log = [];
		c.effect((c) => {
			c.val(go);
			t = c.task((c) => c.suspend(new Promise(() => {})));
		});
		const d2 = deferred();
		const t2 = c.task((c) => c.suspend(d2.promise));
		const firstT = t;
		let n = 0;
		const W = c.spawn(async (c) => {
			const k = ++n;
			c.val(go);
			c.recover((e) => {
				log.push("recover" + k);
				return true;
			});
			if (k === 1) {
				await c.suspend([firstT, 1]);
				log.push("resumed1");
			} else {
				const [v] = await c.suspend([t2, 2]);
				log.push("resumed2:" + v);
			}
		});
		go.set(1);
		await settle();
		d2.resolve("T2");
		await settle();
		expect(log).toEqual(["resumed2:T2"]);
		expect(W.is(LOADING)).toBe(false);
	});
});
