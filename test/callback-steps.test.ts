import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import type { Spawn, Step } from "#anod";

/**
 * Callback steps, c.suspend(x, onResolve, onReject), in a task and in a
 * spawn: a long chain of settled steps, a bound task's step, a disposal
 * and a throw from inside a step. Ported from the generator tests, which
 * pinned this behaviour when runs could be generators.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

describe("a task with callback steps", () => {
	test("a long run of settled value steps runs in constant stack", () => {
		const t = c.task((c) => {
			const loop = (i: number, n: number): number | Step<number> => {
				if (i === 100000) {
					return n;
				}
				return c.suspend(1, (x) => loop(i + 1, n + x));
			};
			return loop(0, 0);
		});
		expect(c.peek(t)).toBe(100000);
		c.dispose(t);
	});

	test("a long run of settled task and array steps runs in constant stack", () => {
		const done = c.task(() => 1);
		const s = c.signal(1);
		c.peek(done);
		const t = c.task((c) => {
			const loop = (i: number, n: number): number | Step<number> => {
				if (i === 20000) {
					return n;
				}
				return c.suspend(done, (x) => c.suspend([done, s], (xs) => loop(i + 1, n + x + xs[1])));
			};
			return loop(0, 0);
		});
		expect(c.peek(t)).toBe(40000);
		c.dispose(t);
		c.dispose(done);
	});

	test("a bound task's step gets the dep's value", async () => {
		const s = c.signal(2);
		const t = c.task(s, (val, c) => c.suspend(Promise.resolve(val), (x) => x * 10));
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe(20);
		c.set(s, 3);
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe(30);
		c.dispose(t);
	});

	test("a plain iterator a task fn returns is its value, not driven", () => {
		const it = new Map([[1, 1]]).values();
		const u = c.task(() => it);
		expect(c.peek(u)).toBe(it);
		c.dispose(u);
	});

	test("a suspend whose argument runs another task's steps synchronously keeps both values apart", async () => {
		const s = c.signal(1);
		const inner = c.task((c) => c.suspend(c.get(s) * 10, (v) => c.suspend(v + 1, (w) => w)));
		const outer = c.task((c) =>
			/** Pulling inner (stale) runs its steps, and their suspends,
			 *  while this suspend's argument is evaluated. */
			c.suspend(c.get(inner), (a) => c.suspend([inner, Promise.resolve("p")], (b) => a + ":" + b.join(",")))
		);
		c.peek(outer);
		await settle();
		expect(c.peek(outer)).toBe("11:11,p");
		c.set(s, 2);
		c.peek(outer);
		await settle();
		expect(c.peek(outer)).toBe("21:21,p");
		c.dispose(outer);
		c.dispose(inner);
	});
});

describe("a spawn with callback steps", () => {
	test("a disposal from inside a step lands when the step returns, as a write does: the settled step after it never runs", async () => {
		const log: string[] = [];
		let sp!: Spawn;
		const r = c.root((r) => {
			sp = r.spawn((c) => {
				c.cleanup(() => log.push("finally"));
				c.suspend(Promise.resolve(), () => {
					c.dispose(sp);
					log.push("disposed");
					return c.suspend(2, () => {
						log.push("settled step");
						return c.suspend(new Promise(() => {}), () => {
							log.push("after");
						});
					});
				});
			});
		});
		await settle();
		expect(sp.is(Status.Disposed)).toBe(true);
		expect(log).toEqual(["disposed", "finally"]);
		c.dispose(r);
	});

	test("a step's throw goes to c.recover()", async () => {
		const errors: string[] = [];
		const r = c.root((r) => {
			r.recover((err) => {
				errors.push((err.error as Error).message);
				return true;
			});
			r.spawn((c) => {
				c.suspend(Promise.resolve(), () => {
					throw new Error("step threw");
				});
			});
		});
		await settle();
		expect(errors).toEqual(["step threw"]);
		c.dispose(r);
	});
});
