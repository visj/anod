import { describe, test, expect } from "#test-runner";
import { c } from "#anod";
import type { RootContext, Signal } from "#anod";

/* Deep graphs: the engine's own walks keep their place on stacks of   */
/* their own, so a chain far deeper than the call stack still works.   */
/* A user fn that reads a dep that never ran still recurses: that is   */
/* the caller's stack, not the engine's.                               */

const DEPTH = 50000;

describe("a deep chain of computes", () => {
	test("a write marks every compute of a chain with two deps each", () => {
		const s = c.signal(0);
		const k = c.signal(1);
		let prev = s;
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
		let prev = s;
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
		let prev = s;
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

describe("a deep owner tree", () => {
	test("a disposal held for a shield sweeps every level", () => {
		const never = new Promise(() => { });
		const deep = c.signal(false);
		let leaf!: Signal<boolean>;
		const grow = (c: RootContext, d: number) => {
			const s = c.signal(false);
			leaf = s;
			c.effect((c) => {
				if (c.get(s)) {
					grow(c, d + 1);
				} else if (d === DEPTH && c.get(deep)) {
					c.spawn((c) => {
						c.shield(true);
						c.suspend(never);
					});
				}
			});
		};
		/** Grown one level per flush, so no run nests in another. */
		const r = c.root((r) => grow(r, 0));
		for (let i = 0; i < DEPTH; i++) {
			c.set(leaf, true);
		}
		c.set(deep, true);
		expect(() => c.dispose(r)).not.toThrow();
	});
});
