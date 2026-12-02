import { describe, test, expect, deferred } from "#test-runner";
import { c } from "#anod";
import type { Deferred } from "#test-runner";
import type { Task } from "#anod";

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

/*
 * A task's loading state and its value are two things a reader can
 * observe. A run that asks c.loading() about a task hears its loading
 * change: it starts, it ends. Every other reader hears only its value
 * change. The run is what asks: one that called c.loading() hears the
 * loading of every task it reads, and the next run starts without it.
 */

describe("a load that starts or ends", () => {
	test("a reader of the value alone doesn't run when a load starts, a reader of c.loading() does", async () => {
		const s = c.signal(1);
		const loads: Deferred<number>[] = [];
		const t = c.task<number>((c) => {
			c.get(s);
			const d = deferred<number>();
			loads.push(d);
			return c.suspend(d.promise, (x) => x);
		}, 0);
		const values: number[] = [];
		const states: boolean[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				values.push(c.get(t));
			});
			r.effect((c) => {
				states.push(c.loading(t));
			});
		});
		loads[0].resolve(5);
		await settle();
		c.set(s, 2);
		c.peek(t);
		expect(values).toEqual([0, 5]);
		expect(states).toEqual([true, false, true]);
		loads[1].resolve(6);
		await settle();
		expect(values).toEqual([0, 5, 6]);
		expect(states).toEqual([true, false, true, false]);
		c.dispose(r);
	});

	test("a load that ends on the value it had runs the readers of c.loading() alone", async () => {
		const s = c.signal(1);
		const loads: Deferred<number>[] = [];
		const t = c.task<number>((c) => {
			c.get(s);
			const d = deferred<number>();
			loads.push(d);
			return c.suspend(d.promise, (x) => x);
		}, 0);
		let valueRuns = 0;
		const states: boolean[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				c.get(t);
				valueRuns++;
			});
			r.effect((c) => {
				states.push(c.loading(t));
			});
		});
		loads[0].resolve(5);
		await settle();
		expect(valueRuns).toBe(2);
		c.set(s, 2);
		c.peek(t);
		loads[1].resolve(5);
		await settle();
		expect(valueRuns).toBe(2);
		expect(states).toEqual([true, false, true, false]);
		c.dispose(r);
	});

	test("c.equal() in a step decides whether a settle changes the value for its readers", async () => {
		const s = c.signal(1);
		const loads: Deferred<{ n: number }>[] = [];
		const t = c.task<{ n: number }>((c, prev) => {
			c.get(s);
			const d = deferred<{ n: number }>();
			loads.push(d);
			return c.suspend(d.promise, (x) => {
				c.equal(prev !== void 0 && prev.n === x.n);
				return x;
			});
		});
		let valueRuns = 0;
		const r = c.root((r) => {
			r.effect((c) => {
				c.get(t);
				valueRuns++;
			});
		});
		loads[0].resolve({ n: 1 });
		await settle();
		const runs = valueRuns;
		c.set(s, 2);
		c.peek(t);
		loads[1].resolve({ n: 1 });
		await settle();
		expect(valueRuns).toBe(runs);
		c.dispose(r);
	});

	test("a failure, and its end, reach every reader", async () => {
		const s = c.signal(1);
		const loads: Deferred<number>[] = [];
		const t = c.task<number>((c) => {
			c.get(s);
			const d = deferred<number>();
			loads.push(d);
			return c.suspend(d.promise, (x) => x);
		}, 0);
		const seen: string[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				const e = c.error(t);
				seen.push(e !== null ? "error" : String(c.get(t)));
			});
		});
		loads[0].resolve(5);
		await settle();
		c.set(s, 2);
		c.peek(t);
		loads[1].reject(new Error("down"));
		await settle();
		c.set(s, 3);
		c.peek(t);
		loads[2].resolve(5);
		await settle();
		expect(seen).toEqual(["0", "5", "error", "5"]);
		c.dispose(r);
	});
});

describe("a task that reads another task's value", () => {
	test("sends one request per reload upstream, with the value the upstream load gives", async () => {
		const s = c.signal(1);
		const ups: Deferred<number>[] = [];
		const requests: number[] = [];
		let down!: Task<number>;
		const r = c.root((r) => {
			const up = r.task<number>((c) => {
				c.get(s);
				const d = deferred<number>();
				ups.push(d);
				return c.suspend(d.promise, (x) => x);
			}, 0);
			down = r.task<number>((c) => {
				const v = c.get(up);
				requests.push(v);
				return c.suspend(Promise.resolve(v * 10), (x) => x);
			}, 0);
			r.effect((c) => {
				c.get(down);
			});
		});
		ups[0].resolve(1);
		await settle();
		expect(requests).toEqual([0, 1]);
		c.set(s, 2);
		await settle();
		/** up loads again: down doesn't send a request for the value it has. */
		expect(requests).toEqual([0, 1]);
		ups[1].resolve(2);
		await settle();
		expect(requests).toEqual([0, 1, 2]);
		expect(c.peek(down)).toBe(20);
		c.dispose(r);
	});

	test("a task bound to a channel loads once per value: the confirm of the guess it loaded for loads nothing again", async () => {
		const ch = c.channel(1);
		const loads: number[] = [];
		let t!: Task<number>;
		const r = c.root((r) => {
			t = r.task(ch, (v) => {
				loads.push(v);
				return v * 10;
			});
			r.effect((c) => {
				c.get(t);
			});
		});
		let answer!: () => void;
		c.post(ch, (p) => {
			p.set(ch, 2);
			p.suspend((res) => {
				answer = res;
			});
		});
		expect(loads).toEqual([1, 2]);
		answer();
		await settle();
		expect(c.peek(t)).toBe(20);
		expect(loads).toEqual([1, 2]);
		c.dispose(r);
	});
});

describe("what c.loading() links", () => {
	/** Loads once per change of `dep`, through a deferred the test answers. */
	function reloadable(loads: Deferred<number>[], dep: ReturnType<typeof c.signal<number>>) {
		return c.task<number>((c) => {
			c.get(dep);
			const d = deferred<number>();
			loads.push(d);
			return c.suspend(d.promise, (x) => x);
		}, 0);
	}

	test("once it asks about one task, the loading of every task the run reads", async () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const la: Deferred<number>[] = [];
		const lb: Deferred<number>[] = [];
		const A = reloadable(la, a);
		const B = reloadable(lb, b);
		let runs = 0;
		const r = c.root((r) => {
			r.effect((c) => {
				c.loading(A);
				c.get(B);
				runs++;
			});
		});
		la[0].resolve(1);
		lb[0].resolve(1);
		await settle();
		const before = runs;
		/** B loads again and ends on its value: the run asked c.loading(),
		 *  so it hears both, though it asked about A alone. */
		c.set(b, 1);
		c.peek(B);
		expect(runs).toBe(before + 1);
		lb[1].resolve(1);
		await settle();
		expect(runs).toBe(before + 2);
		/** A loads again. */
		c.set(a, 1);
		c.peek(A);
		expect(runs).toBe(before + 3);
		c.dispose(r);
	});

	test("a run that no longer asks no longer hears a load", async () => {
		const a = c.signal(0);
		const ask = c.signal(true);
		const la: Deferred<number>[] = [];
		const A = reloadable(la, a);
		let runs = 0;
		const r = c.root((r) => {
			r.effect((c) => {
				if (c.get(ask)) {
					c.loading(A);
				} else {
					c.get(A);
				}
				runs++;
			});
		});
		la[0].resolve(1);
		await settle();
		c.set(ask, false);
		const before = runs;
		/** A loads again and ends on its value: nothing this run reads. */
		c.set(a, 1);
		c.peek(A);
		la[1].resolve(1);
		await settle();
		expect(runs).toBe(before);
		c.dispose(r);
	});

	test("an array: while one loads, only it; when none does, every one", async () => {
		const deps = [c.signal(0), c.signal(0), c.signal(0)];
		const loads: Deferred<number>[][] = [[], [], []];
		const tasks = deps.map((d, i) => reloadable(loads[i], d));
		const seen: boolean[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				seen.push(c.loading(tasks));
			});
		});
		expect(seen).toEqual([true]);
		/** Walked up to the first that loads: the others aren't linked yet. */
		loads[1][0].resolve(1);
		loads[2][0].resolve(1);
		await settle();
		expect(seen).toEqual([true]);
		loads[0][0].resolve(1);
		await settle();
		expect(seen).toEqual([true, false]);
		/** None loads: the last one starting to load changes the answer. */
		c.set(deps[2], 1);
		c.peek(tasks[2]);
		expect(seen).toEqual([true, false, true]);
		c.dispose(r);
	});

	test("with no argument, the loading of every task the run has read", async () => {
		const a = c.signal(0);
		const la: Deferred<number>[] = [];
		const A = reloadable(la, a);
		const seen: boolean[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				c.get(A);
				seen.push(c.loading());
			});
		});
		la[0].resolve(1);
		await settle();
		c.set(a, 1);
		c.peek(A);
		la[1].resolve(1);
		await settle();
		expect(seen).toEqual([true, false, true, false]);
		c.dispose(r);
	});
});
