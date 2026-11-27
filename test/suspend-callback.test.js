import { describe, describeSrc, test, expect } from "#test-runner";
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

describe("c.suspend(task, onResolve, onReject)", () => {
	test("a settled task calls onResolve once the fn returns, without a microtask", () => {
		const got = [];
		const r = root((r) => {
			const task = r.task((cx) => cx.suspend((resolve) => resolve(3)));
			r.spawn((cx) => {
				cx.suspend(task, (v) => {
					got.push("cb:" + v);
				});
				got.push("after");
			});
		});
		expect(got).toEqual(["after", "cb:3"]);
		c.dispose(r);
	});

	test("a loading task calls onResolve once it settles, without a microtask", async () => {
		const got = [];
		let g;
		const r = root((r) => {
			g = gate(r);
			r.spawn((cx) => {
				cx.suspend(g.task, (v) => {
					got.push(v);
				});
			});
		});
		await settle();
		expect(got).toEqual([]);
		g.resolve(9);
		await settle();
		expect(got).toEqual([9]);
		c.dispose(r);
	});

	test("the callback runs in the same tick as the task settles", () => {
		const got = [];
		let resolveTask;
		const r = root((r) => {
			const task = r.task((cx) => cx.suspend((resolve) => {
				resolveTask = resolve;
			}));
			r.spawn((cx) => {
				cx.suspend(task, (v) => {
					got.push(v);
				});
			});
		});
		resolveTask(4);
		expect(got).toEqual([4]);
		c.dispose(r);
	});

	test("a task settles with what onResolve returns, and is loading until then", async () => {
		let g, doubled;
		const r = root((r) => {
			g = gate(r);
			doubled = r.task((cx) => {
				cx.suspend(g.task, (v) => v * 2);
			});
		});
		expect(doubled.is(Status.Loading)).toBe(true);
		g.resolve(21);
		await settle();
		expect(doubled.is(Status.Loading)).toBe(false);
		expect(c.peek(doubled)).toBe(42);
		c.dispose(r);
	});

	test("a task over a settled task settles with onResolve's result in the same run", () => {
		let doubled;
		const r = root((r) => {
			const task = r.task((cx) => cx.suspend((resolve) => resolve(5)));
			doubled = r.task((cx) => {
				cx.suspend(task, (v) => v * 2);
			});
		});
		expect(doubled.is(Status.Loading)).toBe(false);
		expect(c.peek(doubled)).toBe(10);
		c.dispose(r);
	});

	test("an error calls onReject with the error, and the task settles with its result", async () => {
		let g, safe, seen;
		const r = root((r) => {
			g = gate(r);
			safe = r.task((cx) => {
				cx.suspend(
					g.task,
					(v) => v,
					(err) => {
						seen = err;
						return "fallback";
					}
				);
			});
		});
		g.reject("boom");
		await settle();
		expect(seen.type).toBe(Defect.Panic);
		expect(seen.error).toBe("boom");
		expect(safe.is(Status.Error)).toBe(false);
		expect(c.peek(safe)).toBe("fallback");
		c.dispose(r);
	});

	test("an error with no onReject fails the node with the same error", async () => {
		let src, dst;
		const r = root((r) => {
			let d = deferred();
			src = r.task(async (cx) => {
				await cx.suspend(d.promise);
				throw new Defect("bad", Defect.Refuse);
			});
			dst = r.task((cx) => {
				cx.suspend(src, (v) => v);
			});
			d.resolve();
		});
		await settle();
		expect(dst.is(Status.Error)).toBe(true);
		expect(c.peek(dst)).toBe(c.peek(src));
		expect(c.peek(dst).type).toBe(Defect.Refuse);
		c.dispose(r);
	});

	test("an error with no onReject reaches the spawn's recover", async () => {
		let g;
		const errors = [];
		const r = root((r) => {
			g = gate(r);
			r.spawn((cx) => {
				cx.recover((err) => {
					errors.push(err.error);
					return true;
				});
				cx.suspend(g.task, () => {});
			});
		});
		g.reject("nope");
		await settle();
		expect(errors).toEqual(["nope"]);
		c.dispose(r);
	});

	test("a throwing onResolve fails the node as PANIC", async () => {
		let g, dst;
		const r = root((r) => {
			g = gate(r);
			dst = r.task((cx) => {
				cx.suspend(g.task, () => {
					throw new TypeError("oops");
				});
			});
		});
		g.resolve(1);
		await settle();
		expect(dst.is(Status.Error)).toBe(true);
		expect(c.peek(dst).type).toBe(Defect.Panic);
		expect(c.peek(dst).error).toBeInstanceOf(TypeError);
		c.dispose(r);
	});

	test("the node subscribes to the task and re-runs when it settles again", async () => {
		const s = signal(1);
		const got = [];
		const r = root((r) => {
			const task = r.task(async (cx) => {
				const v = cx.get(s);
				await cx.suspend(tick());
				return v;
			});
			r.spawn((cx) => {
				cx.suspend(task, (v) => {
					got.push(v);
				});
			});
		});
		await settle();
		expect(got).toEqual([1]);
		c.set(s, 2);
		await settle();
		expect(got).toEqual([1, 2]);
		c.dispose(r);
	});

	test("a re-run before the task settles drops the old callback", async () => {
		const s = signal("a");
		const got = [];
		let g;
		const r = root((r) => {
			g = gate(r);
			r.spawn((cx) => {
				const tag = cx.get(s);
				cx.suspend(g.task, (v) => {
					got.push(tag + v);
				});
			});
		});
		c.set(s, "b");
		g.resolve(1);
		await settle();
		expect(got).toEqual(["b1"]);
		c.dispose(r);
	});

	test("disposing the waiting node before the task settles drops the callback", async () => {
		const got = [];
		let g, spawn;
		const r = root((r) => {
			g = gate(r);
			spawn = r.spawn((cx) => {
				cx.suspend(g.task, (v) => {
					got.push(v);
				});
			});
		});
		c.dispose(spawn);
		g.resolve(1);
		await settle();
		expect(got).toEqual([]);
		c.dispose(r);
	});

	test("disposing the awaited task fails a waiter with no onReject", async () => {
		const errors = [];
		let inner, task;
		const r = root((r) => {
			inner = root((r2) => {
				task = r2.task((cx) => cx.suspend(new Promise(() => {})));
			});
			r.spawn((cx) => {
				cx.recover((err) => {
					errors.push(err.error.message);
					return true;
				});
				cx.suspend(task, () => {});
			});
		});
		c.dispose(inner);
		await settle();
		expect(errors).toEqual(["Awaited task was disposed"]);
		c.dispose(r);
	});

	test("disposing the awaited task calls onReject with a PANIC Defect", async () => {
		const errors = [];
		let inner, task;
		const r = root((r) => {
			inner = root((r2) => {
				task = r2.task((cx) => cx.suspend(new Promise(() => {})));
			});
			r.spawn((cx) => {
				cx.suspend(task, () => {}, (err) => {
					errors.push([err.type, err.error.message]);
				});
			});
		});
		c.dispose(inner);
		await settle();
		expect(errors).toEqual([[Defect.Panic, "Awaited task was disposed"]]);
		c.dispose(r);
	});

	test("reads in a deferred callback are tracked", async () => {
		const s = signal(1);
		const got = [];
		let g;
		const r = root((r) => {
			g = gate(r);
			r.spawn((cx) => {
				cx.suspend(g.task, (v) => {
					got.push(v + cx.get(s));
				});
			});
		});
		g.resolve(10);
		await settle();
		expect(got).toEqual([11]);
		c.set(s, 2);
		await settle();
		expect(got).toEqual([11, 12]);
		c.dispose(r);
	});

	test("a callback sees the task's dependents as updated", async () => {
		const s = signal(1);
		const got = [];
		const r = root((r) => {
			const task = r.task(async (cx) => {
				const v = cx.get(s);
				await cx.suspend(tick());
				return v;
			});
			const tenfold = r.compute(task, (v) => v * 10);
			r.spawn((cx) => {
				cx.suspend(task, (v) => {
					got.push([v, cx.get(tenfold)]);
				});
			});
		});
		await settle();
		c.set(s, 2);
		await settle();
		expect(got).toEqual([[1, 10], [2, 20]]);
		c.dispose(r);
	});

	test("a second suspend while one is pending throws", async () => {
		let g, h, caught;
		const r = root((r) => {
			g = gate(r);
			h = gate(r);
			r.spawn((cx) => {
				cx.suspend(g.task, () => {});
				try {
					cx.suspend(h.task, () => {});
				} catch (err) {
					caught = err;
				}
			});
		});
		expect(caught).toBeInstanceOf(Error);
		g.resolve(1);
		h.resolve(1);
		await settle();
		c.dispose(r);
	});

	test("a callback suspend after any other suspend in the fn throws: a promise, a settled task or a value", () => {
		const caught = [];
		const r = root((r) => {
			const done = r.task(() => 1);
			for (const first of [new Promise(() => {}), done, 5]) {
				r.spawn((cx) => {
					cx.suspend(first);
					try {
						cx.suspend(done, () => {});
					} catch (err) {
						caught.push(err.message);
					}
				});
			}
		});
		expect(caught).toEqual(Array(3).fill("Cannot call suspend() on a node that is already suspended"));
		c.dispose(r);
	});

	test("an async spawn cannot use the callback form after an await", async () => {
		let g, caught;
		const r = root((r) => {
			g = gate(r);
			r.spawn(async (cx) => {
				await cx.suspend(tick());
				try {
					cx.suspend(g.task, () => {});
				} catch (err) {
					caught = err;
				}
			});
		});
		await settle();
		expect(caught.message).toBe("Cannot suspend() with callbacks in an async fn");
		g.resolve(1);
		await settle();
		c.dispose(r);
	});
});

describe("c.suspend(tasks, onResolve, onReject)", () => {
	test("settled tasks call onResolve once the fn returns, with every value", () => {
		const got = [];
		const r = root((r) => {
			const a = r.task((cx) => cx.suspend((resolve) => resolve(1)));
			const b = r.task((cx) => cx.suspend((resolve) => resolve(2)));
			r.spawn((cx) => {
				cx.suspend([a, b], (values) => {
					got.push(values);
				});
				got.push("after");
			});
		});
		expect(got).toEqual(["after", [1, 2]]);
		c.dispose(r);
	});

	test("loading tasks call onResolve once all have settled", async () => {
		const got = [];
		let a, b;
		const r = root((r) => {
			a = gate(r);
			b = gate(r);
			r.spawn((cx) => {
				cx.suspend([a.task, b.task], (values) => {
					got.push(values);
				});
			});
		});
		b.resolve("b");
		await settle();
		expect(got).toEqual([]);
		a.resolve("a");
		await settle();
		expect(got).toEqual([["a", "b"]]);
		c.dispose(r);
	});

	test("a task settles with what onResolve returns for the snapshot", async () => {
		let a, b, sum;
		const r = root((r) => {
			a = gate(r);
			b = gate(r);
			sum = r.task((cx) => {
				cx.suspend([a.task, b.task], ([x, y]) => x + y);
			});
		});
		a.resolve(2);
		b.resolve(3);
		await settle();
		expect(c.peek(sum)).toBe(5);
		c.dispose(r);
	});

	test("a failing member calls onReject", async () => {
		let a, b;
		const errors = [];
		const r = root((r) => {
			a = gate(r);
			b = gate(r);
			r.spawn((cx) => {
				cx.suspend(
					[a.task, b.task],
					() => {},
					(err) => {
						errors.push(err.error);
					}
				);
			});
		});
		a.reject("first");
		await settle();
		expect(errors).toEqual(["first"]);
		c.dispose(r);
	});

	test("a settled failing member calls onReject synchronously", () => {
		const errors = [];
		const r = root((r) => {
			const a = r.task((cx) => cx.suspend((resolve, reject) => reject("bad")));
			r.spawn((cx) => {
				cx.suspend([a], () => {}, (err) => {
					errors.push(err.error);
				});
			});
		});
		expect(errors).toEqual(["bad"]);
		c.dispose(r);
	});
});

describe("settle order", () => {
	/**
	 * A task's waiters resume after its subscribers are marked stale, so
	 * an array await whose members depend on each other gets a snapshot
	 * from one moment.
	 */
	test("an array await over dependent tasks sees one consistent snapshot", async () => {
		const s = signal(1);
		const seen = [];
		const r = root((r) => {
			const t = r.task(async (cx) => {
				const v = cx.get(s);
				await cx.suspend(new Promise((res) => setTimeout(res, 1)));
				return v;
			});
			const d = r.task(async (cx) => cx.get(t) * 10);
			r.spawn(async (cx) => {
				const [a, b] = await cx.suspend([t, d]);
				seen.push([a, b]);
			});
		});
		await new Promise((res) => setTimeout(res, 20));
		expect(seen).toEqual([[1, 10]]);
		c.set(s, 2);
		await new Promise((res) => setTimeout(res, 20));
		expect(seen).toEqual([[1, 10], [2, 20]]);
		c.dispose(r);
	});

	test("the callback form over dependent tasks sees one consistent snapshot", async () => {
		const s = signal(1);
		const seen = [];
		const r = root((r) => {
			const t = r.task(async (cx) => {
				const v = cx.get(s);
				await cx.suspend(new Promise((res) => setTimeout(res, 1)));
				return v;
			});
			const d = r.task(async (cx) => cx.get(t) * 10);
			r.spawn((cx) => {
				cx.suspend([t, d], (values) => {
					seen.push(values);
				});
			});
		});
		await new Promise((res) => setTimeout(res, 20));
		expect(seen).toEqual([[1, 10]]);
		c.set(s, 2);
		await new Promise((res) => setTimeout(res, 20));
		expect(seen).toEqual([[1, 10], [2, 20]]);
		c.dispose(r);
	});
});

describe("a run that ends before its callbacks run", () => {
	test("a fn that throws after a callback suspend fails with its own error, and the callback never runs", async () => {
		const d = deferred();
		const p = deferred();
		const src = c.task((c) => c.suspend(d.promise));
		const log = [];
		let res;
		const onTask = c.task((c) => {
			c.suspend(src, (v) => {
				log.push("task cb " + v);
				return "cb:" + v;
			});
			throw new Error("boom");
		});
		const onPromise = c.task((c) => {
			c.suspend(p.promise, () => {
				log.push("promise cb");
			});
			throw new Error("boom");
		});
		const onSetup = c.task((c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
			throw new Error("boom");
		});
		const sp = c.spawn((c) => {
			c.recover((e) => {
				log.push("recover " + e.error.message);
			});
			c.suspend(src, (v) => {
				log.push("spawn cb " + v);
			});
			throw new Error("boom");
		});
		d.resolve(1);
		p.resolve(2);
		res("late");
		await settle();
		expect(log).toEqual(["recover boom"]);
		for (const t of [onTask, onPromise, onSetup]) {
			expect(t.is(Status.Error)).toBe(true);
			expect(c.peek(t).error.message).toBe("boom");
		}
		expect(sp.is(Status.Loading)).toBe(false);
	});

	test("a throwing onResolve does not call onReject, and a throwing onReject fails the task with what it threw", async () => {
		const calls = [];
		const r = root((r) => {
			const ok = r.task(() => 1);
			const bad = r.task(() => {
				throw new Error("first");
			});
			const a = r.task((cx) =>
				cx.suspend(
					ok,
					() => {
						throw new Error("in resolve");
					},
					() => {
						calls.push("reject");
						return "fallback";
					}
				)
			);
			const b = r.task((cx) =>
				cx.suspend(
					bad,
					() => 1,
					() => {
						throw new Error("second");
					}
				)
			);
			expect(calls).toEqual([]);
			expect(c.peek(a).error.message).toBe("in resolve");
			expect(c.peek(b).error.message).toBe("second");
		});
		c.dispose(r);
	});

	test("a promise onReject returns is adopted, and the task settles with what it gives", async () => {
		let t;
		const r = root((r) => {
			const bad = r.task(async (cx) => {
				await cx.suspend(tick());
				throw new Error("bad");
			});
			t = r.task((cx) =>
				cx.suspend(
					bad,
					(v) => v,
					(e) => Promise.resolve("recovered:" + e.error.message)
				)
			);
			r.effect((cx) => cx.get(t));
		});
		await settle();
		expect(c.peek(t)).toBe("recovered:bad");
		expect(t.is(Status.Loading)).toBe(false);
		c.dispose(r);
	});

	test("a refused task hands onReject its REFUSE Defect; without one, a spawn's recover gets a PANIC and a task fails with the same Defect", async () => {
		const d = deferred();
		const t = c.task(async (c) => {
			await c.suspend(d.promise);
			return c.refuse("nope");
		});
		const seen = [];
		c.spawn((c) => {
			c.suspend(t, () => {}, (e) => {
				seen.push(["onReject", e.type, e.error]);
			});
		});
		c.spawn((c) => {
			c.recover((e) => {
				seen.push(["recover", e.type, e.error]);
			});
			c.suspend(t, () => seen.push("resolved"));
		});
		const w = c.task(async (c) => await c.suspend(t));
		d.resolve();
		await settle();
		expect(seen).toEqual([["onReject", Defect.Refuse, "nope"], ["recover", Defect.Panic, "nope"]]);
		expect(c.peek(w)).toBe(c.peek(t));
	});
});

describe("callback waiters across the task's re-runs", () => {
	test("a spawn that read a settled task through c.suspend() can suspend with callbacks in its next run", async () => {
		const s = signal(0);
		const log = [];
		const errs = [];
		let t2;
		const r = root((r) => {
			const t = r.task(() => 7);
			r.spawn((cx) => {
				cx.recover((e) => {
					errs.push(e.error);
				});
				if (cx.get(s) === 0) {
					cx.suspend(t);
					log.push("sync");
				} else {
					cx.suspend(t, (v) => {
						log.push("cb " + v);
					});
				}
			});
			t2 = r.task((cx) => (cx.get(s) === 0 ? cx.suspend(t) : cx.suspend(t, (v) => v + 1)));
			r.effect((cx) => cx.get(t2));
		});
		c.set(s, 1);
		await settle();
		expect(errs).toEqual([]);
		expect(log).toEqual(["sync", "cb 7"]);
		expect(t2.is(Status.Error)).toBe(false);
		expect(c.peek(t2)).toBe(8);
		c.dispose(r);
	});

	test("a callback waiter that writes the task's dep moves the other waiters on to the new value", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				const n = cx.get(s);
				return await cx.suspend(ds[n].promise);
			});
			r.spawn(async (cx) => {
				log.push("A" + (await cx.suspend(t)));
			});
			r.spawn((cx) => {
				cx.suspend(t, (v) => {
					log.push("B" + v);
					if (v === "x") {
						cx.set(s, 1);
					}
				});
			});
			r.spawn(async (cx) => {
				log.push("C" + (await cx.suspend(t)));
			});
		});
		ds[0].resolve("x");
		await settle();
		expect(log).toEqual(["Bx"]);
		expect(t.is(Status.Loading)).toBe(true);
		ds[1].resolve("y");
		await settle();
		expect(log.slice().sort()).toEqual(["Ay", "Bx", "By", "Cy"]);
		c.dispose(r);
	});

	test("a waiter that also reads the task runs its callback once per settle, however the task ends loading", async () => {
		const shapes = [
			(c, v) => v,
			(c, v, src) => c.suspend(src, (x) => x + v)
		];
		for (const shape of shapes) {
			const s = signal(0);
			const src = c.task(() => "src");
			const t = c.task((c) => {
				const v = c.get(s);
				if (v === 0) {
					return c.suspend(new Promise(() => {}));
				}
				return shape(c, v, src);
			}, "seed");
			const log = [];
			c.spawn((c) => {
				const p = c.loading(t);
				c.suspend(t, (v) => {
					log.push([p, v]);
				});
			});
			c.set(s, 1);
			await settle();
			expect(log.length).toBe(1);
		}
	});
});

describeSrc("links a callback step leaves", () => {
	/** How many links a sender's subscriber lists hold. */
	const links = (s) => (s._sub1 !== null ? 1 : 0) + (s._subs !== null ? s._subs.length / 2 : 0);

	test("a dep read by the fn and by its step's callback is linked once, however often the node runs", () => {
		const s = signal(0);
		const done = c.task(() => 5);
		c.peek(done);
		let seen = 0;
		const sp = c.spawn((cx) => {
			cx.get(s);
			cx.suspend(done, (v) => {
				seen = cx.get(s) + v;
			});
		});
		const t = c.task((cx) => {
			cx.get(s);
			return cx.suspend(done, (v) => cx.get(s) + v);
		});
		const ef = c.effect((cx) => {
			cx.get(t);
		});
		const first = links(s);
		for (let i = 1; i <= 5; i++) {
			c.set(s, i);
		}
		expect(seen).toBe(10);
		expect(c.peek(t)).toBe(10);
		expect(links(s)).toBe(first);
		expect(first).toBe(2);
		c.dispose(ef);
		c.dispose(sp);
	});
});
