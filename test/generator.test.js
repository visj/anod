import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/**
 * Generator runs are gone. What is left here is the engine behaviour the
 * generator tests pinned that has no callback test elsewhere, ported to
 * callback steps: c.suspend(x, onResolve, onReject).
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
			const loop = (i, n) => {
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

	test("a bound task's step gets the dep's value", async () => {
		const s = signal(2);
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
});

describe("a spawn with callback steps", () => {
	test("a disposal from inside a step lands when the step chain ends, as a write does, then the cleanups run", async () => {
		const log = [];
		let sp;
		const r = root((r) => {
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
		expect(log).toEqual(["disposed", "settled step", "finally"]);
		c.dispose(r);
	});

	test("a step's throw goes to c.recover()", async () => {
		const errors = [];
		const r = root((r) => {
			r.recover((err) => {
				errors.push(err.error.message);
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
