import { describe, test, expect, deferred } from "#test-runner";
import { c, Status } from "#anod";
import type { Compute, Spawn, Task } from "#anod";
import type { Deferred } from "#test-runner";

/**
 * What readers and waiters see when a task settles: a settle inside a
 * run or a pull, a settle that makes its readers stale, and the
 * snapshot a waiter is resumed with.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};


describe("glitch freedom across async settles", () => {
	test("a diamond of computes over a task runs its effect once per settle with a consistent pair", async () => {
		const id = c.signal(1);
		const t = c.task((c) => {
			const v = c.get(id);
			return c.suspend(tick(), () => v);
		}, 0);
		const double = c.compute((c) => c.get(t) * 2);
		const neg = c.compute((c) => -c.get(t));
		const seen: number[][] = [];
		c.effect((c) => {
			seen.push([c.get(double), c.get(neg)]);
		});
		await settle();
		c.set(id, 2);
		await settle();
		expect(seen).toEqual([
			[0, -0],
			[2, -1],
			[4, -2]
		]);
	});

	test("a compute over the awaited task, read in the step, is fresh", async () => {
		const s = c.signal(1);
		const t = c.task(s, (v, c) => c.suspend(tick(), () => v));
		const doubled = c.compute(t, (v) => v * 2);
		const seen: number[][] = [];
		c.spawn((c) => {
			c.suspend(t, (v) => {
				seen.push([v, c.get(doubled)]);
			});
		});
		await settle();
		c.set(s, 2);
		await settle();
		expect(seen).toEqual([
			[1, 2],
			[2, 4]
		]);
	});

	test("a callback waiter reading a reader of the task while that reader is being pulled sees the settled value", () => {
		const s = c.signal(0);
		const t = c.task((c) => {
			const v = c.get(s);
			if (v === 0) {
				return c.suspend(new Promise(() => {}));
			}
			return v;
		}, "seed");
		const R = c.compute((c) => "R" + c.get(t));
		const w = c.task((c) => c.suspend(t, (v) => v + "/" + c.get(R)));
		const seen: string[] = [];
		c.effect((c) => {
			seen.push(c.get(R));
		});
		expect(seen).toEqual(["Rseed"]);
		c.set(s, 1);
		expect(seen).toEqual(["Rseed", "R1"]);
		expect(c.peek(w)).toBe("1/R1");
	});

	test("an array waiter resumed by a sync settle during a pull gets a consistent snapshot", async () => {
		const s = c.signal(0);
		const t = c.task((c) => {
			const v = c.get(s);
			if (v === 0) {
				return c.suspend(new Promise(() => {}));
			}
			return v;
		}, "seed");
		const R = c.compute((c) => "R" + c.get(t));
		const got: [string, string][] = [];
		c.spawn((c) => {
			c.suspend([t, R], (pair) => {
				got.push(pair);
			});
		});
		c.effect((c) => {
			c.get(R);
		});
		c.set(s, 1);
		await settle();
		expect(got).toEqual([[1, "R1"]]);
	});

	test("a task step that writes and returns lands the write and the settle in one tick", async () => {
		const s = c.signal(0);
		const d = deferred();
		const seen: ((string | number)[])[] = [];
		const r = c.root((c) => {
			const t = c.task((c) => c.suspend(d.promise, () => {
				c.set(s, 1);
				return "done";
			}));
			c.effect((c) => {
				seen.push([c.get(s), c.get(t)]);
			});
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([[0, void 0], [1, "done"]]);
		c.dispose(r);
	});

	test("a task step that writes and throws lands the write and the error in one tick", async () => {
		const s = c.signal(0);
		const d = deferred();
		const seen: ((number | boolean)[])[] = [];
		const r = c.root((c) => {
			const t = c.task((c) => c.suspend(d.promise, () => {
				c.set(s, 1);
				throw new Error("x");
			}));
			c.recover(() => {});
			c.effect((c) => {
				seen.push([c.get(s), t.is(Status.Error)]);
				c.get(t);
			});
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([[0, false], [1, true]]);
		c.dispose(r);
	});

	test("a compute over a task and the signal its step writes is never torn", async () => {
		const s = c.signal(0);
		const d = deferred();
		const seen: string[] = [];
		const r = c.root((c) => {
			const t = c.task((c) => c.suspend(d.promise, (v) => {
				c.set(s, v);
				return v;
			}), 0);
			const both = c.compute((c) => c.get(s) + "," + c.get(t));
			c.effect((c) => {
				seen.push(c.get(both));
			});
		});
		d.resolve(5);
		await settle();
		expect(seen).toEqual(["0,0", "5,5"]);
		c.dispose(r);
	});
});

describe("a step that settles a task whose dep changed in the same settle", () => {
	test("a task waiting on it sees the value the re-run gives, not the stale read", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise), "seed");
		const t1 = c.compute((c) => "t1:" + c.get(t0));
		const t2 = c.task((c) => c.suspend(t1, (a) => c.suspend(t0, (b) => a + "|" + b)));
		const t3 = c.task((c) => c.suspend(t2, (x) => [x, c.get(t2)]));
		d.resolve("new");
		await settle();
		expect(c.peek(t2)).toBe("t1:new|new");
		expect(c.peek(t3)).toEqual(["t1:new|new", "t1:new|new"]);
	});

	test("a spawn's step never pairs a read the settle made stale with the settled value", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise), "seed");
		const t1 = c.compute((c) => "t1:" + c.get(t0));
		const log: string[] = [];
		c.spawn((c) => {
			c.suspend(t1, (a) => c.suspend(t0, (b) => {
				log.push(a + "|" + b);
			}));
		});
		d.resolve("new");
		await settle();
		expect(log).toEqual(["t1:new|new"]);
	});

	test("an effect that writes a dep of a loading task in the flush of the task's settle drops the old settle", () => {
		const s = c.signal(0);
		const resolvers: (() => void)[] = [];
		const t = c.task((c) => {
			const v = c.get(s);
			c.suspend((resolve) => {
				resolvers.push(() => resolve(v));
			});
		}, -1);
		const seen: ((number | boolean)[])[] = [];
		c.effect((c) => {
			seen.push([c.loading(t), c.get(t)]);
		});
		const go = c.signal(0);
		c.effect((c) => {
			if (c.get(go)) {
				resolvers[0]();
				c.set(s, 1);
			}
		});
		seen.length = 0;
		c.set(go, 1);
		expect(t.is(Status.Loading)).toBe(true);
		resolvers[resolvers.length - 1]();
		expect(c.peek(t)).toBe(1);
		expect(t.is(Status.Loading)).toBe(false);
		expect(seen[seen.length - 1]).toEqual([false, 1]);
		expect(seen.some(([p, v]) => !p && v === 0)).toBe(false);
	});

	test("a step that re-runs its own task through a pull does not settle the new activation", async () => {
		const s = c.signal(0);
		let resolveOther!: (value: number | PromiseLike<number>) => void;
		const other = c.task((c) => c.suspend((res) => { resolveOther = res; }), 0);
		const runs: (number | string)[] = [];
		let m!: Compute<string>;
		const t = c.task((c) => {
			const v = c.get(s);
			runs.push(v);
			if (v > 0) {
				return c.suspend(new Promise(() => {}));
			}
			return c.suspend(other, () => {
				runs.push("cb " + c.peek(m));
				return "old";
			});
		}, "seed");
		m = c.compute((c) => (c.loading(t) ? "loading" : c.get(t)));
		c.effect((c) => {
			c.get(m);
		});
		c.batch(() => {
			c.set(s, 1);
			resolveOther(5);
		});
		await settle();
		/** The batch made the run stale before other settled: its step is dropped. */
		expect(runs).toEqual([0, 1]);
		expect(t.is(Status.Loading)).toBe(true);
		expect(c.peek(t)).toBe("seed");
	});

	test("a task re-run nested inside its own step callback adopts the promise it returns", async () => {
		const s = c.signal(0);
		let resolveOther!: (value: number | PromiseLike<number>) => void;
		const other = c.task((c) => c.suspend((res) => { resolveOther = res; }), 0);
		let m!: Compute<string>;
		const t = c.task((c) => {
			if (c.get(s) > 0) {
				return c.suspend(Promise.resolve(7));
			}
			return c.suspend(other, () => {
				c.peek(m);
				return "old";
			});
		}, "seed");
		m = c.compute((c) => (c.loading(t) ? "loading" : c.get(t)));
		c.effect((c) => {
			c.get(m);
		});
		c.batch(() => {
			c.set(s, 1);
			resolveOther(5);
		});
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		expect(c.peek(t)).toBe(7);
	});
});

describe("a node re-run inside an idle settle", () => {
	test("an effect reading a task pulled by an array step during the settle sees it settle", async () => {
		const s = c.signal(0);
		let d!: (value: unknown) => void;
		const t1 = c.task((c) => {
			if (c.get(s) === 0) {
				return "a";
			}
			return c.suspend(new Promise((r) => (d = r)));
		});
		const u0 = c.task((c) => {
			const v = c.get(t1);
			if (c.loading()) {
				return c.suspend(new Promise(() => {}));
			}
			return v + "0";
		});
		const seen: unknown[] = [];
		c.effect((c) => {
			seen.push(c.loading(u0) ? "loading" : c.get(u0));
		});
		const got: [unknown, unknown][] = [];
		c.spawn((c) => {
			c.suspend([t1, u0], (v) => {
				got.push(v);
			});
		});
		c.set(s, 1);
		d("b");
		await settle();
		/** Settled members deliver before the first run ends: ["a", "a0"].
		 *  The exact log is pinned by the skipped test below. */
		expect(got[0]).toEqual(["a", "a0"]);
		expect(got[got.length - 1]).toEqual(["b", "b0"]);
		expect(c.peek(u0)).toBe("b0");
		expect(seen).toEqual(["a0", "loading", "b0"]);
	});

	// CALLBACK BUG: c.suspend([t1, u0], cb), where u0 is loading on t1 and
	// t1 settles, runs cb twice in the same activation. Expected one
	// delivery of ["b", "b0"] per activation (got: [["a", "a0"], ["b", "b0"]]),
	// actual: [["a", "a0"], ["b", "b0"], ["b", "b0"]]. The await form
	// resolved once.
	test("an array step whose member re-runs during the settle runs once", async () => {
		const s = c.signal(0);
		let d!: (value: unknown) => void;
		const t1 = c.task((c) => {
			if (c.get(s) === 0) {
				return "a";
			}
			return c.suspend(new Promise((r) => (d = r)));
		});
		const u0 = c.task((c) => {
			const v = c.get(t1);
			if (c.loading()) {
				return c.suspend(new Promise(() => {}));
			}
			return v + "0";
		});
		const got: [unknown, unknown][] = [];
		c.spawn((c) => {
			c.suspend([t1, u0], (v) => {
				got.push(v);
			});
		});
		c.set(s, 1);
		d("b");
		await settle();
		expect(got).toEqual([["a", "a0"], ["b", "b0"]]);
	});

	test("a spawn that reads and waits on a task pulled during the settle gets its value", async () => {
		const s = c.signal(0);
		let d!: (value: unknown) => void;
		const t1 = c.task((c) => {
			if (c.get(s) === 0) {
				return "a";
			}
			return c.suspend(new Promise((r) => (d = r)));
		});
		const u0 = c.task((c) => {
			const v = c.get(t1);
			if (c.loading()) {
				return c.suspend(new Promise(() => {}));
			}
			return v + "0";
		});
		const log: unknown[] = [];
		const sp = c.spawn((c) => {
			c.get(u0);
			c.suspend(u0, (v) => log.push(v));
		});
		c.spawn((c) => {
			c.suspend(t1, () => {
				c.get(u0);
			});
		});
		c.set(s, 1);
		d("b");
		await settle();
		expect(sp.is(Status.Loading)).toBe(false);
		expect(log).toEqual(["a0", "b0"]);
	});

	test("it is a new activation, so the old one's result is dropped", async () => {
		const s = c.signal(0);
		let du!: (value: unknown) => void;
		const u = c.task((c) => (c.get(s) === 0 ? "u0" : c.suspend(new Promise((r) => (du = r)))));
		const ds: Deferred<unknown>[] = [];
		const versions: number[] = [];
		/** k starts X's second load while u reloads: u's loading alone
		 *  doesn't run X, as it changes no value. */
		const k = c.signal(0);
		const X = c.task((c) => {
			c.get(k);
			const v = c.get(u);
			versions.push(c.version());
			const d = deferred();
			ds.push(d);
			return c.suspend(d.promise, () => "X:" + v);
		});
		const seen: string[] = [];
		c.effect((c) => {
			seen.push(c.loading(X) ? "loading" : c.get(X));
		});
		c.spawn((c) => {
			c.suspend(u, () => {
				c.get(X);
			});
		});
		ds[0].resolve();
		await settle();
		c.batch(() => {
			c.set(s, 1);
			c.set(k, 1);
		});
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

describe("a spawn blocked on an array", () => {
	test("a settle of another task it reads, while it is blocked, re-runs it", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const t1 = c.task((c) => c.suspend(d1.promise));
		const t2 = c.task((c) => c.suspend(d2.promise));
		const x = c.signal(0);
		c.spawn((c) => {
			c.suspend(t2, () => {});
		});
		const log: unknown[][] = [];
		c.spawn((c) => {
			const v2 = c.get(t2);
			const vx = c.get(x);
			c.suspend([t1], ([v1]) => log.push([v1, v2, vx]));
		});
		d2.resolve("B");
		await settle();
		d1.resolve("A");
		await settle();
		expect(log[log.length - 1]).toEqual(["A", "B", 0]);
		c.set(x, 1);
		await settle();
		expect(log[log.length - 1]).toEqual(["A", "B", 1]);
	});

	test("a member that reloads while the array waits on a slower one does not re-run it", async () => {
		const sb = c.signal(1);
		const slow = deferred();
		let runs = 0;
		let got = null;
		c.root((r) => {
			const c2 = r.task((c) => c.suspend(slow.promise, (v) => v));
			const b = r.task((c) => c.suspend(Promise.resolve(c.get(sb)), (v) => v));
			r.spawn((c) => {
				runs++;
				c.suspend([c2, b], (v) => {
					got = v;
				});
			});
		});
		await settle(5);
		c.set(sb, 2);
		await settle(5);
		slow.resolve("c");
		await settle();
		expect({ runs, got }).toEqual({ runs: 1, got: ["c", 2] });
	});

	/** The re-run drops the array wait; its single-task wait then
	 *  subscribes as usual, so a later change to the task re-runs it. */
	test("a spawn that re-runs out of a blocked array wait subscribes to the task it waits on next", async () => {
		const mode = c.signal(0);
		const tv = c.signal(1);
		const log: number[] = [];
		const r = c.root((r) => {
			const slow = r.task(() => new Promise(() => {}));
			const t = r.task((c) => {
				const v = c.get(tv);
				return c.suspend(tick(), () => v);
			});
			r.spawn((c) => {
				if (c.get(mode) === 0) {
					c.suspend([slow], () => {});
					return;
				}
				c.suspend(t, (v) => {
					log.push(v);
				});
			});
		});
		await settle();
		c.batch(() => {
			c.set(mode, 1);
			c.set(tv, 2);
		});
		await settle();
		expect(log).toEqual([2]);
		c.set(tv, 3);
		await settle();
		expect(log).toEqual([2, 3]);
		c.dispose(r);
	});
});

describe("a write whose change is absorbed", () => {
	test("a keystroke in the same tick as the response, absorbed by a compute, does not drop the response", async () => {
		const reqs: Deferred<unknown>[] = [];
		const query = c.signal("abc");
		const shown: unknown[] = [];
		const r = c.root((r) => {
			const normalized = r.compute((c) => c.get(query).trim());
			const t = r.task((c) => {
				const d = deferred();
				reqs.push(d);
				c.get(normalized);
				return c.suspend(d.promise, (v) => v);
			});
			r.effect((c) => {
				if (!c.loading(t)) {
					shown.push(c.get(t));
				}
			});
		});
		reqs[0].resolve("R");
		c.batch(() => {
			c.set(query, "abc ");
		});
		await settle();
		expect(reqs.length).toBe(1);
		expect(shown).toEqual(["R"]);
		c.dispose(r);
	});

	/** A compute that re-evaluates to the same value leaves a spawn that
	 *  reads it waiting: it stays loading and resumes when the task settles. */
	test("a spawn waiting on a loading task survives an upstream change a compute absorbs", async () => {
		const s = c.signal(1);
		const d = deferred();
		const got: unknown[] = [];
		let sp!: Spawn;
		const r = c.root((r) => {
			const sign = r.compute(s, (v) => v > 0);
			const t = r.task((c) => c.suspend(d.promise, (v) => v));
			sp = r.spawn((c) => {
				c.get(sign);
				c.suspend(t, (v) => {
					got.push(v);
				});
			});
		});
		c.set(s, 2);
		const loadingAfterChange = sp.is(Status.Loading);
		d.resolve("ok");
		await settle();
		expect(got).toEqual(["ok"]);
		expect(loadingAfterChange).toBe(true);
		c.dispose(r);
	});

	/** A reader's update check walks into the loading task, finds its
	 *  dep unchanged, and leaves the activation in flight to settle. */
	test("a loading task can still settle after a subscriber pulls it through an absorbed change", async () => {
		const s = c.signal(1);
		const d = deferred();
		let t!: Task<unknown>;
		const r = c.root((r) => {
			const sign = r.compute(s, (v) => v > 0);
			t = r.task(sign, (v, c) => c.suspend(d.promise, (x) => x));
			r.effect((c) => {
				c.get(t);
			});
		});
		c.set(s, 2);
		d.resolve("done");
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		expect(c.peek(t)).toBe("done");
		c.dispose(r);
	});
});

/**
 * A callback suspend's resolve() called from inside another node's
 * run: the settle is queued like a write, so the running node keeps
 * its deps and its readers see the settle once the run has ended.
 */
describe("a settle made inside another node's run", () => {
	test("a compute keeps a dep it read before resolving a task", () => {
		const s = c.signal(1);
		const u = c.signal(100);
		const k = c.signal(0);
		const w = c.signal(7);
		let resolveT: (() => void) | null = null;
		c.task((cx) => {
			const v = cx.get(s) + cx.get(u);
			cx.suspend((resolve) => {
				resolveT = () => resolve(v * 10);
			});
		});
		const outer = c.compute((cx) => {
			const kv = cx.get(k);
			const sv = cx.get(s);
			if (kv > 0 && resolveT !== null) {
				const resolve = resolveT;
				resolveT = null;
				resolve();
			}
			return sv + (kv > 0 ? cx.get(w) : 0);
		});
		const r = c.root((r) => {
			r.effect((cx) => {
				cx.get(outer);
			});
		});
		c.set(k, 1);
		expect(c.peek(outer)).toBe(8);
		c.set(s, 2);
		expect(c.peek(outer)).toBe(9);
		c.dispose(r);
	});

	/** Same in an effect, as when a transport's send() answers at once. */
	test("an effect keeps a dep it read before resolving a task", () => {
		const s = c.signal(1);
		const u = c.signal(100);
		const k = c.signal(0);
		const w = c.signal(7);
		let resolveT: (() => void) | null = null;
		c.task((cx) => {
			const v = cx.get(s) + cx.get(u);
			cx.suspend((resolve) => {
				resolveT = () => resolve(v * 10);
			});
		});
		const transport = {
			send() {
				if (resolveT !== null) {
					const resolve = resolveT;
					resolveT = null;
					resolve();
				}
			}
		};
		const seen: number[] = [];
		const r = c.root((r) => {
			r.effect((cx) => {
				const kv = cx.get(k);
				const sv = cx.get(s);
				if (kv > 0) {
					transport.send();
				}
				seen.push(sv + (kv > 0 ? cx.get(w) : 0));
			});
		});
		c.set(k, 1);
		c.set(s, 2);
		expect(seen).toEqual([1, 8, 9]);
		c.dispose(r);
	});

	/** The task still loads for the rest of the run, and fails after it. */
	test("a task rejected in another node's run errors after it", () => {
		const k = c.signal(0);
		let rejectT = null as ((error: unknown) => void) | null;
		const t = c.task((cx) => {
			cx.suspend((resolve, reject) => {
				rejectT = reject;
			});
		});
		const seen: (string | boolean)[] = [];
		const r = c.root((r) => {
			r.effect((cx) => {
				const kv = cx.get(k);
				seen.push(cx.loading(t) ? "loading" : t.is(Status.Error) ? "error" : "value");
				if (kv > 0 && rejectT !== null) {
					const reject = rejectT;
					rejectT = null;
					reject(new Error("boom"));
					seen.push(t.is(Status.Loading));
				}
			});
		});
		c.set(k, 1);
		expect(seen).toEqual(["loading", "loading", true, "error"]);
		c.dispose(r);
	});

	/** `C` reads the task and is a dep of `outer`, which resolves the
	 *  task after reading `C`: `C` re-runs with the value, and the next
	 *  settle reaches `outer` through it as well. */
	test("a subscriber of the task is not left stale", async () => {
		const k = c.signal(0);
		const w = c.signal(7);
		const base = c.signal(1);
		let resolveT = null as ((value: number) => void) | null;
		const t = c.task((cx) => {
			cx.get(base);
			cx.suspend((resolve) => {
				resolveT = resolve;
			});
		});
		const C = c.compute((cx) => (cx.loading(t) ? -1 : cx.get(t)));
		let outer!: Compute<number>;
		const r = c.root((r) => {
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
		expect(c.peek(outer)).toBe(12);
		c.set(k, 0);
		c.set(base, 2);
		resolveT!(9);
		await settle();
		expect(c.peek(outer)).toBe(9);
		c.dispose(r);
	});

	/** A settle queued in a batch reaches `C` when the batch ends; after
	 *  a reload, a settle to the same value keeps `C` at 5. */
	test("a settle in a drain does not leave its readers a tick behind", async () => {
		const base = c.signal(1);
		let resolveT!: (value: number) => void;
		const t = c.task((cx) => {
			cx.get(base);
			cx.suspend((resolve) => {
				resolveT = resolve;
			});
		});
		const C = c.compute((cx) => (cx.loading(t) ? -1 : cx.get(t)));
		const r = c.root((r) => {
			r.effect((cx) => {
				cx.get(C);
			});
		});
		c.batch(() => resolveT(5));
		expect(c.peek(C)).toBe(5);
		c.set(base, 2);
		resolveT(5);
		await settle();
		expect(c.peek(C)).toBe(5);
		c.dispose(r);
	});

	test("a settle from an effect's run does not leave its readers a tick behind", async () => {
		const base = c.signal(1);
		const go = c.signal(0);
		let resolveT = null as ((value: number) => void) | null;
		const t = c.task((cx) => {
			cx.get(base);
			cx.suspend((resolve) => {
				resolveT = resolve;
			});
		});
		const C = c.compute((cx) => (cx.loading(t) ? -1 : cx.get(t)));
		const r = c.root((r) => {
			r.effect((cx) => {
				cx.get(C);
			});
			r.effect((cx) => {
				if (cx.get(go) > 0 && resolveT !== null) {
					const resolve = resolveT;
					resolveT = null;
					resolve(5);
				}
			});
		});
		c.set(go, 1);
		expect(c.peek(C)).toBe(5);
		c.set(base, 2);
		resolveT!(5);
		await settle();
		expect(c.peek(C)).toBe(5);
		c.dispose(r);
	});
});

describe("nodes made in a settle's flush", () => {
	test("an effect that reacts to a settle by creating a task and spawns over the settled task gets the settled value in each", async () => {
		const d = deferred<number>();
		const out: (number | string)[] = [];
		const r = c.root((c) => {
			const t = c.task((c) => c.suspend(d.promise, (x) => x), 0);
			c.effect((c) => {
				if (c.get(t) === 1) {
					const t2 = c.task((c) => c.suspend(t, (v) => v * 10));
					c.spawn((c) => {
						c.suspend(t2, (v) => {
							out.push(v);
						});
					});
					c.spawn((c) => {
						c.suspend(t, (v) => {
							out.push("t" + v);
						});
					});
				}
			});
		});
		d.resolve(1);
		await settle();
		expect(out.slice().sort()).toEqual([10, "t1"].sort());
		c.dispose(r);
	});
});

describe("a write and a late answer to the load in one batch", () => {
	/** The write is made first: it takes the place of the load, and the
	 *  waiter resumes with it, whichever callback form the load has. The
	 *  plain setup form is pinned in post.test.ts. */
	for (const form of ["setup with callbacks", "thenable with callbacks"]) {
		test(`the write wins, and the waiter resumes with it: ${form}`, async () => {
			const log: unknown[] = [];
			let answer!: (v: number) => void;
			let t!: Task<number>;
			const r = c.root((r) => {
				t = r.task<number>((c) => {
					if (form === "setup with callbacks") {
						return c.suspend((res: (v: number) => void) => {
							answer = res;
						}, (v) => v);
					}
					return c.suspend({
						then(f: (v: number) => void) {
							answer = f;
						}
					} as PromiseLike<number>, (v) => v);
				});
				r.spawn((c) => {
					c.suspend(t, (v) => {
						log.push(v);
					});
				});
			});
			c.batch(() => {
				c.set(t, 5);
				answer(9);
			});
			await settle();
			expect(log).toEqual([5]);
			expect(c.peek(t)).toBe(5);
			c.dispose(r);
		});
	}
});
