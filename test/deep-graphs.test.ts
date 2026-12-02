import { describe, test, expect } from "#test-runner";
import { c, Mode } from "#anod";
import type { Compute, RootContext, Signal, ReadonlySignal } from "#anod";

/* Deep graphs: the engine's own walks keep their place on stacks of   */
/* their own, so a chain far deeper than the call stack still works.   */
/* A user fn that reads a dep that never ran still recurses: that is   */
/* the caller's stack, not the engine's.                               */

const DEPTH = 50000;

describe("a deep chain of computes", () => {
	test("a write marks every compute of a chain with two deps each", () => {
		const s = c.signal(0);
		const k = c.signal(1);
		let prev: ReadonlySignal<number> = s;
		for (let i = 0; i < DEPTH; i++) {
			const p = prev;
			prev = c.compute((c) => c.get(p) + c.get(k));
		}
		const last = prev;
		let seen = -1;
		const r = c.root((r) => {
			r.effect((c) => {
				seen = c.get(last);
			});
		});
		expect(seen).toBe(DEPTH);
		c.set(s, 1);
		expect(seen).toBe(DEPTH + 1);
		c.dispose(r);
	});

	test("a read pulls a chain of computes with one dep each", () => {
		const s = c.signal(0);
		let prev: ReadonlySignal<number> = s;
		for (let i = 0; i < DEPTH; i++) {
			const p = prev;
			prev = c.compute((c) => c.get(p) + 1);
		}
		const last = prev;
		expect(c.peek(last)).toBe(DEPTH);
		c.set(s, 1);
		expect(c.peek(last)).toBe(DEPTH + 1);
	});

	test("a chain whose head recomputes to the same value is checked, not re-run, and passes the next change on", () => {
		const s = c.signal(0);
		let runs = 0;
		let prev = c.compute((c) => c.get(s) % 2);
		for (let i = 0; i < DEPTH; i++) {
			const p = prev;
			prev = c.compute((c) => {
				runs++;
				return c.get(p) + 1;
			});
		}
		const last = prev;
		const seen: number[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				seen.push(c.get(last));
			});
		});
		runs = 0;
		c.set(s, 2);
		expect(seen).toEqual([DEPTH]);
		expect(runs).toBe(0);
		c.set(s, 3);
		expect(seen).toEqual([DEPTH, DEPTH + 1]);
		expect(runs).toBe(DEPTH);
		c.dispose(r);
	});
});

describe("a deep walk wakes in the order a shallow one does", () => {
	/** Past a depth, notify walks on a stack of its own: the effects it
	 *  queues must come out in the same order as below it. */
	function order(depth: number) {
		const s = c.signal(0);
		let prev: ReadonlySignal<number> = s;
		for (let i = 0; i < depth; i++) {
			const p = prev;
			prev = c.compute((c) => c.get(p) + 1);
		}
		const x = prev;
		const log: string[] = [];
		const r = c.root((r) => {
			const a = r.compute((c) => c.get(x) + 1);
			const b = r.compute((c) => c.get(x) + 2);
			const aa = r.compute((c) => c.get(a) + 1);
			r.effect((c) => { c.get(aa); log.push("aa"); });
			r.effect((c) => { c.get(a); log.push("a"); });
			r.effect((c) => { c.get(x); log.push("x"); });
			r.effect((c) => { c.get(b); log.push("b"); });
			r.effect((c) => { c.get(x); c.get(b); log.push("xb"); });
		});
		log.length = 0;
		c.set(s, 1);
		c.dispose(r);
		return log;
	}

	test("the effects under a fan-out run in the same order", () => {
		const shallow = order(3);
		expect(shallow.length).toBe(5);
		expect(order(1000)).toEqual(shallow);
	});
});

describe("a deep walk reaches async nodes and eager computes as a shallow one does", () => {
	/** Past NOTIFY_DEPTH, a change still runs a task with a waiter again,
	 *  leaves a lazy task loading until a read, and runs an eager compute,
	 *  in the same order as five deep. */
	test("a task with a waiter, a lazy loading task and an eager compute, at 5 and 400 deep", async () => {
		const settle = async () => {
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		};
		const run = async (depth: number) => {
			const s = c.signal(1);
			const log: string[] = [];
			const answers: (() => void)[] = [];
			const r = c.root((r) => {
				let p: Signal<number> | Compute<number> = s;
				for (let i = 0; i < depth; i++) {
					const q: Signal<number> | Compute<number> = p;
					p = r.compute((c): number => c.get(q));
				}
				const end = p;
				const t = r.task((c) => {
					const v = c.get(end);
					log.push("t " + v);
					return c.suspend((resolve: (x: number) => void) => {
						answers.push(() => resolve(v * 10));
					});
				});
				r.spawn((c) => {
					c.suspend(t, (v: number) => {
						log.push("waiter got " + v);
					});
				});
				r.task((c) => {
					const v = c.get(end);
					log.push("lazy " + v);
					return c.suspend((resolve: (x: number) => void) => {
						answers.push(() => resolve(v));
					});
				});
				r.compute((c) => {
					log.push("eager " + c.get(end));
				}, void 0, Mode.Eager);
			});
			log.push("set");
			c.set(s, 2);
			log.push("answer");
			for (const f of answers.splice(0)) {
				f();
			}
			await settle();
			c.dispose(r);
			return log;
		};
		const shallow = await run(5);
		expect(shallow).toEqual(["t 1", "lazy 1", "eager 1", "set", "t 2", "eager 2", "answer", "waiter got 20"]);
		expect(await run(400)).toEqual(shallow);
	});
});
