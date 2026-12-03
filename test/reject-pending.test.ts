import { describe, test, expect, deferred } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Deferred } from "#test-runner";
import type { Compute, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

/** The Defect a failed node holds. */
function defectOf(node: Compute<unknown>): Defect {
	const err = c.peek(node);
	expect(err).toBeInstanceOf(Defect);
	return err as Defect;
}

/**
 * A task whose loads the test settles by hand: each run waits on a new
 * deferred, and gives what it resolves with.
 */
function manual(seed: number) {
	const loads: Deferred<number>[] = [];
	const s = c.signal(0);
	const t = c.task<number>((c) => {
		c.get(s);
		const d = deferred<number>();
		loads.push(d);
		return c.suspend(d.promise, (x) => x);
	}, seed);
	return { t, loads, reload: () => c.set(s, (n) => n + 1) };
}

/*
 * c.reject() decides how the run ends: the run fails with what it was
 * given, and what the fn returns after it is dropped.
 */

describe("c.reject() in a compute", () => {
	test("the run fails with the rejected value, though the fn returns another", () => {
		const s = c.signal(1);
		const a = c.compute((c) => {
			c.get(s);
			c.reject("why");
			return "else";
		});
		expect(a.is(Status.Error)).toBe(true);
		expect(defectOf(a).error).toBe("why");
		expect(defectOf(a).type).toBe(Defect.Reject);
	});

	test("a reject on one branch fails the run, whichever branch returns", () => {
		const s = c.signal(1);
		const b = c.compute((c) => {
			const v = c.get(s);
			c.reject("why");
			return v > 0 ? 5 : 6;
		});
		expect(defectOf(b).error).toBe("why");
	});

	test("a bound compute, and a reject that returns nothing", () => {
		const s = c.signal(-1);
		const a = c.compute(s, (v, c) => {
			if (v < 0) {
				c.reject("negative");
				return;
			}
			return v;
		});
		expect(defectOf(a).error).toBe("negative");
		c.set(s, 3);
		expect(c.peek(a)).toBe(3);
		expect(a.is(Status.Error)).toBe(false);
	});

	test("a second reject in the run replaces the first", () => {
		const a = c.compute((c) => {
			c.reject("first");
			c.reject("second");
			return 1;
		});
		expect(defectOf(a).error).toBe("second");
	});

	test("a throw after a reject fails the run with the throw", () => {
		const a = c.compute((c) => {
			c.reject("rejected");
			throw "thrown";
		});
		expect(defectOf(a).error).toBe("thrown");
		expect(defectOf(a).type).toBe(Defect.Panic);
	});

	test("a peek of itself after a reject in its run gives the Defect", () => {
		const s = c.signal(1);
		const peeks: unknown[] = [];
		let me!: Compute<number>;
		me = c.compute((c) => {
			const v = c.get(s);
			if (v > 1) {
				c.reject("why");
				peeks.push(c.peek(me));
			}
			return v;
		});
		c.set(s, 2);
		c.peek(me);
		expect(peeks.length).toBe(1);
		expect(peeks[0]).toBeInstanceOf(Defect);
		expect((peeks[0] as Defect).error).toBe("why");
	});

	test("prev after a reject is the value from before it, though it failed twice in a row", () => {
		const s = c.signal(1);
		const prevs: unknown[] = [];
		const a = c.compute<number>((c, prev) => {
			const v = c.get(s);
			prevs.push(prev);
			if (v < 0) {
				return c.reject("neg" + v);
			}
			return v;
		}, 0);
		c.set(s, -1);
		expect(defectOf(a).error).toBe("neg-1");
		c.set(s, -2);
		expect(defectOf(a).error).toBe("neg-2");
		c.set(s, 5);
		expect(c.peek(a)).toBe(5);
		expect(prevs).toEqual([0, 1, 1, 1]);
	});

	test("its deferred fns run, and it fails with the rejected value", () => {
		const log: string[] = [];
		const a = c.compute((c) => {
			c.defer(() => log.push("defer"));
			c.reject("why");
			return 1;
		});
		expect(log).toEqual(["defer"]);
		expect(defectOf(a).error).toBe("why");
	});

	test("a reader of its value runs when it fails, and when it leaves the failure", () => {
		const s = c.signal(1);
		const a = c.compute((c) => {
			const v = c.get(s);
			if (v < 0) {
				c.reject("neg");
			}
			return v;
		});
		const seen: unknown[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				const err = c.error(a);
				seen.push(err !== null ? err.error : c.get(a));
			});
		});
		c.set(s, -1);
		c.set(s, 2);
		expect(seen).toEqual([1, "neg", 2]);
		c.dispose(r);
	});
});

describe("c.reject() in a task", () => {
	test("in the fn: the run fails with the rejected value, not the value returned", () => {
		const t = c.task((c) => {
			c.reject("why");
			return 7;
		});
		expect(t.is(Status.Error)).toBe(true);
		expect(t.is(Status.Loading)).toBe(false);
		expect(defectOf(t).error).toBe("why");
		c.dispose(t);
	});

	test("in the fn, returning a promise: the run fails at once, and the promise is let go", async () => {
		let rejected = false;
		const failing = Promise.reject(new Error("dropped")).catch((e) => {
			rejected = true;
			throw e;
		});
		const t = c.task((c) => {
			c.reject("why");
			return failing;
		});
		expect(t.is(Status.Loading)).toBe(false);
		expect(defectOf(t).error).toBe("why");
		await settle();
		expect(rejected).toBe(true);
		expect(defectOf(t).error).toBe("why");
		c.dispose(t);
	});

	test("in the fn, after a suspend on a loading task: the run fails at once, and the wait is dropped", async () => {
		const { t: src, loads } = manual(0);
		const steps: unknown[] = [];
		const t = c.task((c) => {
			const step = c.suspend(src, (v) => {
				steps.push(v);
				return v;
			});
			c.reject("why");
			return step;
		});
		expect(t.is(Status.Loading)).toBe(false);
		expect(defectOf(t).error).toBe("why");
		loads[0].resolve(5);
		await settle();
		expect(steps).toEqual([]);
		expect(defectOf(t).error).toBe("why");
		c.dispose(t);
		c.dispose(src);
	});

	test("in a step: the run fails with the rejected value, though the step returns another", async () => {
		const d = deferred<number>();
		const t = c.task((c) =>
			c.suspend(d.promise, (v) => {
				c.reject("step " + v);
				return v * 2;
			}),
		);
		c.peek(t);
		expect(t.is(Status.Loading)).toBe(true);
		d.resolve(4);
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		expect(defectOf(t).error).toBe("step 4");
		c.dispose(t);
	});

	test("in a step that suspends again: the run fails when the step returns, and the next step never runs", async () => {
		const first = deferred<number>();
		const second = deferred<number>();
		const ran: string[] = [];
		const t = c.task((c) =>
			c.suspend(first.promise, () => {
				const next = c.suspend(second.promise, (v) => {
					ran.push("second");
					return v;
				});
				c.reject("stop");
				return next;
			}),
		);
		c.peek(t);
		first.resolve(1);
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		expect(defectOf(t).error).toBe("stop");
		second.resolve(2);
		await settle();
		expect(ran).toEqual([]);
		expect(defectOf(t).error).toBe("stop");
		c.dispose(t);
	});

	test("in a step that ran in the fn: the run fails at once", () => {
		const s = c.signal(3);
		const src = c.task((c) => c.get(s));
		const t = c.task((c) =>
			c.suspend(src, (v) => {
				c.reject("got " + v);
				return v;
			}),
		);
		expect(t.is(Status.Loading)).toBe(false);
		expect(defectOf(t).error).toBe("got 3");
		c.dispose(t);
		c.dispose(src);
	});

	test("a throw after a reject fails the run with the throw", () => {
		const t = c.task((c) => {
			c.reject("rejected");
			throw "thrown";
		});
		expect(defectOf(t).error).toBe("thrown");
		expect(defectOf(t).type).toBe(Defect.Panic);
		c.dispose(t);
	});

	test("a task waiting on a task that rejects gets the rejected Defect", async () => {
		const d = deferred<number>();
		const src = c.task((c) =>
			c.suspend(d.promise, (v) => {
				c.reject("no " + v);
				return v;
			}),
		);
		const errors: unknown[] = [];
		const t = c.task((c) =>
			c.suspend(
				src,
				(v) => v,
				(err) => {
					errors.push(err.error);
					return -1;
				},
			),
		);
		c.peek(t);
		d.resolve(1);
		await settle();
		expect(errors).toEqual(["no 1"]);
		expect(c.peek(t)).toBe(-1);
		c.dispose(t);
		c.dispose(src);
	});

	test("the next run that doesn't reject leaves the failure", async () => {
		const s = c.signal(-1);
		const t = c.task((c) => {
			const v = c.get(s);
			if (v < 0) {
				return c.reject("neg");
			}
			return Promise.resolve(v);
		});
		expect(defectOf(t).error).toBe("neg");
		c.set(s, 2);
		c.peek(t);
		await settle();
		expect(t.is(Status.Error)).toBe(false);
		expect(c.peek(t)).toBe(2);
		c.dispose(t);
	});
});

/*
 * c.pending(): a compute waits for its deps. It keeps its value, and
 * only the readers of c.loading() hear it start and end.
 */

describe("c.pending()", () => {
	test("keeps the last value while a dep loads, and takes the new one when it settles", async () => {
		const { t, loads, reload } = manual(1);
		loads[0]?.resolve(1);
		c.peek(t);
		await settle();
		const doubled = c.compute((c) => {
			const v = c.get(t);
			if (c.loading()) {
				return c.pending();
			}
			return v * 2;
		});
		expect(c.peek(doubled)).toBe(2);
		reload();
		c.peek(t);
		expect(c.peek(doubled)).toBe(2);
		expect(doubled.is(Status.Loading)).toBe(true);
		loads[loads.length - 1].resolve(5);
		await settle();
		/** Lazy, as any compute: is() reads its state as of its last run. */
		expect(c.peek(doubled)).toBe(10);
		expect(doubled.is(Status.Loading)).toBe(false);
		c.dispose(t);
	});

	test("on the first run it holds the seed, or undefined without one", () => {
		const { t } = manual(0);
		const seeded = c.compute<number>((c) => {
			c.get(t);
			if (c.loading()) {
				return c.pending();
			}
			return 1;
		}, 42);
		const bare = c.compute((c) => {
			c.get(t);
			if (c.loading()) {
				return c.pending();
			}
			return 1;
		});
		expect(c.peek(seeded)).toBe(42);
		expect(seeded.is(Status.Loading)).toBe(true);
		expect(c.peek(bare)).toBe(undefined);
		expect(bare.is(Status.Loading)).toBe(true);
		c.dispose(t);
	});

	test("what the fn returns after it is dropped", () => {
		const { t } = manual(0);
		const a = c.compute((c) => {
			c.get(t);
			c.pending();
			return "ignored";
		}, "kept");
		expect(c.peek(a)).toBe("kept");
		expect(a.is(Status.Loading)).toBe(true);
		c.dispose(t);
	});

	test("a reader of its value doesn't run when it starts or stays pending; a reader of c.loading() runs once each way", async () => {
		const { t, loads, reload } = manual(1);
		loads[0].resolve(1);
		c.peek(t);
		await settle();
		const a = c.compute((c) => {
			const v = c.get(t);
			if (c.loading()) {
				return c.pending();
			}
			return v;
		});
		const values: unknown[] = [];
		const loading: boolean[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				values.push(c.get(a));
			});
			r.effect((c) => {
				loading.push(c.loading(a));
			});
		});
		reload();
		c.peek(t);
		reload();
		c.peek(t);
		expect(values).toEqual([1]);
		expect(loading).toEqual([false, true]);
		loads[loads.length - 1].resolve(3);
		await settle();
		expect(values).toEqual([1, 3]);
		expect(loading).toEqual([false, true, false]);
		c.dispose(r);
		c.dispose(t);
	});

	test("a dep that settles to its seed still ends it, though the fn never asked c.loading()", async () => {
		const { t, loads } = manual(1);
		const runs: unknown[] = [];
		const a = c.compute((c) => {
			const v = c.get(t);
			runs.push(v);
			if (t.is(Status.Loading)) {
				return c.pending();
			}
			return v;
		});
		const loading: boolean[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				loading.push(c.loading(a));
			});
		});
		expect(a.is(Status.Loading)).toBe(true);
		loads[0].resolve(1);
		await settle();
		expect(a.is(Status.Loading)).toBe(false);
		expect(runs).toEqual([1, 1]);
		expect(loading).toEqual([true, false]);
		c.dispose(r);
		c.dispose(t);
	});

	test("a run that is pending again while it loads tells the readers of c.loading() nothing", async () => {
		const { t, loads } = manual(0);
		const s = c.signal(1);
		const runs: number[] = [];
		const a = c.compute((c) => {
			const k = c.get(s);
			runs.push(k);
			const v = c.get(t);
			if (c.loading()) {
				return c.pending();
			}
			return v * k;
		});
		const loading: boolean[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				loading.push(c.loading(a));
			});
		});
		c.set(s, 2);
		c.set(s, 3);
		expect(runs).toEqual([1, 2, 3]);
		expect(loading).toEqual([true]);
		loads[0].resolve(5);
		await settle();
		expect(c.peek(a)).toBe(15);
		expect(loading).toEqual([true, false]);
		c.dispose(r);
		c.dispose(t);
	});

	test("keeps its last error: it fails and loads at once", () => {
		const s = c.signal(-1);
		const { t } = manual(0);
		const a = c.compute((c) => {
			const v = c.get(s);
			if (v < 0) {
				return c.reject("neg");
			}
			c.get(t);
			return c.pending();
		});
		expect(defectOf(a).error).toBe("neg");
		c.set(s, 1);
		expect(defectOf(a).error).toBe("neg");
		expect(a.is(Status.Loading)).toBe(true);
		expect(a.is(Status.Error)).toBe(true);
		c.dispose(t);
	});

	test("a reject in the same run wins, before it or after it", () => {
		const a = c.compute((c) => {
			c.pending();
			c.reject("after");
			return 1;
		});
		const b = c.compute((c) => {
			c.reject("before");
			c.pending();
			return 1;
		});
		for (const [node, err] of [[a, "after"], [b, "before"]] as const) {
			expect(node.is(Status.Loading)).toBe(false);
			expect(defectOf(node).error).toBe(err);
		}
	});

	test("a throw in the same run wins, and so does a deferred fn's", () => {
		const a = c.compute((c) => {
			c.pending();
			throw "thrown";
		});
		const b = c.compute((c) => {
			c.defer(() => {
				throw "deferred";
			});
			c.pending();
			return 1;
		});
		expect(a.is(Status.Loading)).toBe(false);
		expect(defectOf(a).error).toBe("thrown");
		expect(b.is(Status.Loading)).toBe(false);
		expect(defectOf(b).error).toBe("deferred");
	});

	test("a pending compute that fails tells both kinds of reader", () => {
		const s = c.signal(0);
		const a = c.compute((c) => {
			const v = c.get(s);
			if (v === 0) {
				return c.pending();
			}
			return c.reject("bad");
		}, 1);
		const log: string[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				log.push("loading " + c.loading(a));
			});
			r.effect((c) => {
				const err = c.error(a);
				log.push("error " + (err !== null ? err.error : null));
			});
		});
		c.set(s, 1);
		expect(a.is(Status.Loading)).toBe(false);
		expect(log).toEqual(["loading true", "error null", "loading false", "error bad"]);
		c.dispose(r);
	});

	test("a write to a pending draft ends it: both kinds of reader are told", () => {
		const s = c.signal(0);
		const d = c.draft((c) => {
			c.get(s);
			return c.pending();
		}, "seed");
		const log: string[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				log.push("value " + c.get(d));
			});
			r.effect((c) => {
				log.push("loading " + c.loading(d));
			});
		});
		expect(d.is(Status.Loading)).toBe(true);
		c.set(d, "written");
		expect(d.is(Status.Loading)).toBe(false);
		expect(c.peek(d)).toBe("written");
		expect(log).toEqual(["value seed", "loading true", "loading false", "value written"]);
		c.dispose(r);
	});

	test("a touch of a pending draft ends it too", () => {
		const s = c.signal(0);
		const d = c.draft<number[]>((c) => {
			c.get(s);
			return c.pending();
		}, [1]);
		const loading: boolean[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				loading.push(c.loading(d));
			});
		});
		c.touch(d, (list) => list.push(2));
		expect(d.is(Status.Loading)).toBe(false);
		expect(c.peek(d)).toEqual([1, 2]);
		expect(loading).toEqual([true, false]);
		c.dispose(r);
	});

	test("a write of the same value to a pending draft tells only the readers of c.loading()", () => {
		const s = c.signal(0);
		const d = c.draft((c) => {
			c.get(s);
			return c.pending();
		}, 1);
		const log: string[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				log.push("value " + c.get(d));
			});
			r.effect((c) => {
				log.push("loading " + c.loading(d));
			});
		});
		c.set(d, 1);
		expect(d.is(Status.Loading)).toBe(false);
		expect(log).toEqual(["value 1", "loading true", "loading false"]);
		c.dispose(r);
	});

	test("a task's c.suspend() of a pending compute waits until it ends", async () => {
		const { t, loads } = manual(0);
		const a = c.compute((c) => {
			const v = c.get(t);
			if (c.loading()) {
				return c.pending();
			}
			return v + 1;
		});
		const got: unknown[] = [];
		const w = c.task((c) =>
			c.suspend(a, (v) => {
				got.push(v);
				return v;
			}),
		);
		c.peek(w);
		expect(w.is(Status.Loading)).toBe(true);
		loads[0].resolve(9);
		await settle();
		expect(got).toEqual([10]);
		expect(c.peek(w)).toBe(10);
		c.dispose(w);
		c.dispose(t);
	});

	test("a task's c.suspend() of a pending draft resumes with a write, and its value's readers run", async () => {
		const s = c.signal(0);
		const d = c.draft((c) => {
			c.get(s);
			return c.pending();
		}, 0);
		const w = c.task((c) => c.suspend(d, (v) => v));
		const values: number[] = [];
		const r = c.root((r) => {
			r.effect(d, (v) => {
				values.push(v);
			});
		});
		c.peek(w);
		expect(w.is(Status.Loading)).toBe(true);
		c.set(d, 4);
		await settle();
		expect(w.is(Status.Loading)).toBe(false);
		expect(c.peek(w)).toBe(4);
		expect(values).toEqual([0, 4]);
		c.dispose(r);
		c.dispose(w);
	});

	test("a task's c.suspend() of a pending draft resumes with a touch", async () => {
		const s = c.signal(0);
		const d = c.draft<number[]>((c) => {
			c.get(s);
			return c.pending();
		}, []);
		const w = c.task((c) => c.suspend(d, (list) => list.length));
		c.peek(w);
		expect(w.is(Status.Loading)).toBe(true);
		c.touch(d, (list) => list.push(1, 2));
		await settle();
		expect(w.is(Status.Loading)).toBe(false);
		expect(c.peek(w)).toBe(2);
		c.dispose(w);
	});

	test("a task bound to a pending compute waits for it, as for a task", async () => {
		const { t, loads } = manual(0);
		const a = c.compute((c) => {
			const v = c.get(t);
			if (c.loading()) {
				return c.pending();
			}
			return v + 1;
		});
		const got: number[] = [];
		const w = c.task(a, (v) => {
			got.push(v);
			return v * 2;
		});
		c.peek(w);
		expect(got).toEqual([]);
		expect(w.is(Status.Loading)).toBe(true);
		loads[0].resolve(4);
		await settle();
		/** Lazy, as any task: a read runs it on the value. */
		expect(c.peek(w)).toBe(10);
		expect(got).toEqual([5]);
		c.dispose(w);
		c.dispose(t);
	});

	test("a task bound to a failed compute that is pending waits for it, rather than failing", async () => {
		const s = c.signal(-1);
		const { t, loads } = manual(0);
		const a = c.compute((c) => {
			if (c.get(s) < 0) {
				return c.reject("neg");
			}
			const v = c.get(t);
			if (c.loading()) {
				return c.pending();
			}
			return v;
		});
		c.peek(a);
		c.set(s, 1);
		c.peek(a);
		expect(a.is(Status.Error)).toBe(true);
		expect(a.is(Status.Loading)).toBe(true);
		const w = c.task(a, (v) => v * 2);
		c.peek(w);
		expect(w.is(Status.Error)).toBe(false);
		expect(w.is(Status.Loading)).toBe(true);
		loads[0].resolve(7);
		await settle();
		expect(c.peek(w)).toBe(14);
		expect(w.is(Status.Error)).toBe(false);
		c.dispose(w);
		c.dispose(t);
	});

	test("a compute bound to a pending compute runs on its value as it is", () => {
		const { t } = manual(0);
		const a = c.compute((c) => {
			c.get(t);
			return c.pending();
		}, 3);
		const b = c.compute(a, (v) => v * 2);
		expect(c.peek(b)).toBe(6);
		c.dispose(t);
	});

	test("an eager compute leaves it on its own when its dep settles", async () => {
		const { t, loads } = manual(0);
		const a = c.compute(
			(c) => {
				const v = c.get(t);
				if (c.loading()) {
					return c.pending();
				}
				return v;
			},
			-1,
			Mode.Eager,
		);
		expect(a.is(Status.Loading)).toBe(true);
		loads[0].resolve(3);
		await settle();
		expect(a.is(Status.Loading)).toBe(false);
		expect(c.peek(a)).toBe(3);
		c.dispose(t);
	});

	test("a chain of pending computes ends together", async () => {
		const { t, loads } = manual(0);
		const a = c.compute((c) => {
			const v = c.get(t);
			if (c.loading()) {
				return c.pending();
			}
			return v + 1;
		});
		const b = c.compute((c) => {
			const v = c.get(a);
			if (c.loading()) {
				return c.pending();
			}
			return v * 10;
		});
		const loading: boolean[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				loading.push(c.loading(b));
			});
		});
		expect(b.is(Status.Loading)).toBe(true);
		loads[0].resolve(4);
		await settle();
		expect(c.peek(b)).toBe(50);
		expect(loading).toEqual([true, false]);
		c.dispose(r);
		c.dispose(t);
	});

	test("outside its run it throws, and leaves the compute as it was", () => {
		let kept!: { pending(): void };
		const a = c.compute((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- what a kept context's pending() does
			kept = c;
			return 1;
		});
		expect(() => kept.pending()).toThrow();
		expect(a.is(Status.Loading)).toBe(false);
		expect(c.peek(a)).toBe(1);
	});
});

describe("c.pending() on a task's node", () => {
	test("does nothing: a task loads by its own runs", () => {
		/** The node, as production's `c`: lazy, so its first run comes
		 *  once it is assigned. */
		let t!: Task<number>;
		t = c.task(
			() => {
				(t as unknown as { pending(): void }).pending();
				return 1;
			},
			0,
			Mode.Lazy,
		);
		expect(c.peek(t)).toBe(1);
		expect(t.is(Status.Loading)).toBe(false);
		c.dispose(t);
	});
});
