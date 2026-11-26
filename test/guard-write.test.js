import { describe, test, expect } from "#test-runner";
import { signal, root, c } from "#anod";

/**
 * c.guard(fn): fn runs on a microtask, in a transaction of its own, and
 * the writes it makes land together without running the node that made
 * them again: not through the senders it reads, and not through the
 * computes over them. A change from anywhere else still runs it.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

describe("a guarded write", () => {
	test("does not run its writer again: an effect that clamps what it reads runs once per change", async () => {
		const s = signal(5);
		let runs = 0;
		const r = root((r) => {
			r.effect((c) => {
				runs++;
				const v = c.get(s);
				if (v > 3) {
					c.guard(() => c.set(s, 3));
				}
			});
		});
		expect(runs).toBe(1);
		await settle();
		expect(c.peek(s)).toBe(3);
		expect(runs).toBe(1);
		c.set(s, 10);
		expect(runs).toBe(2);
		await settle();
		expect(c.peek(s)).toBe(3);
		expect(runs).toBe(2);
		r.dispose();
	});

	test("lands on a microtask, and its writes land together", async () => {
		const trigger = signal(0);
		const a = signal(0);
		const b = signal(0);
		const seen = [];
		const r = root((r) => {
			r.effect((c) => {
				if (c.get(trigger) > 0) {
					c.guard(() => {
						c.set(a, 1);
						c.set(b, 2);
					});
				}
			});
			r.effect((c) => {
				seen.push(c.get(a) + ":" + c.get(b));
			});
		});
		c.set(trigger, 1);
		expect(c.peek(a)).toBe(0);
		await tick();
		expect(c.peek(a)).toBe(1);
		expect(seen).toEqual(["0:0", "1:2"]);
		r.dispose();
	});

	test("guards the writer through the computes it reads, too", async () => {
		const s = signal(1);
		const doubled = c.compute((c) => c.get(s) * 2);
		let runs = 0;
		const r = root((r) => {
			r.effect((c) => {
				runs++;
				if (c.get(doubled) < 10) {
					c.guard(() => c.set(s, 5));
				}
			});
		});
		await settle();
		expect(c.peek(s)).toBe(5);
		expect(c.peek(doubled)).toBe(10);
		expect(runs).toBe(1);
		r.dispose();
	});

	test("a compute between them is brought up to date, so a later change through it still reaches the writer", async () => {
		const s = signal(1);
		const t = signal(0);
		const sum = c.compute((c) => c.get(s) + c.get(t));
		const seen = [];
		const r = root((r) => {
			r.effect((c) => {
				seen.push(c.get(sum));
				if (c.get(sum) === 1) {
					c.guard(() => c.set(s, 2));
				}
			});
		});
		await settle();
		expect(seen).toEqual([1]);
		c.set(t, 10);
		expect(seen).toEqual([1, 12]);
		r.dispose();
	});

	test("reaches every other reader of what it writes", async () => {
		const s = signal(0);
		const seen = [];
		const r = root((r) => {
			r.effect((c) => {
				c.get(s);
				c.guard(() => c.set(s, 1));
			});
			r.effect((c) => {
				seen.push(c.get(s));
			});
		});
		await settle();
		expect(seen).toEqual([0, 1]);
		r.dispose();
	});

	test("a writer that a change reached before the guard landed runs again, and reads its own write", async () => {
		const a = signal(1);
		const b = signal(0);
		let runs = 0;
		const w = c.compute((c) => {
			runs++;
			const x = c.get(a);
			const y = c.get(b);
			if (x !== y) {
				const next = x;
				c.guard(() => c.set(b, next));
			}
			return x + ":" + y;
		});
		expect(c.peek(w)).toBe("1:0");
		await settle();
		expect(c.peek(b)).toBe(1);
		expect(c.peek(w)).toBe("1:0");
		expect(runs).toBe(1);
		c.set(a, 5);
		expect(c.peek(w)).toBe("5:1");
		c.set(a, 7);
		await settle();
		expect(c.peek(b)).toBe(5);
		expect(c.peek(w)).toBe("7:5");
		await settle();
		expect(c.peek(b)).toBe(7);
		expect(c.peek(w)).toBe("7:5");
		w.dispose();
	});

	test("fn gets the writer's context, and a write through another c joins the guard", async () => {
		const a = signal(0);
		const b = signal(0);
		let runs = 0;
		let given = null;
		let self = null;
		const r = root((r) => {
			self = r.effect((c) => {
				runs++;
				c.get(a);
				c.get(b);
				c.guard((g) => {
					given = g;
					g.set(a, 1);
					r.set(b, 1);
				});
			});
		});
		await settle();
		expect(given).toBe(self);
		expect(c.peek(a)).toBe(1);
		expect(c.peek(b)).toBe(1);
		expect(runs).toBe(1);
		r.dispose();
	});

	test("a writer's guards made one after another land as one", async () => {
		const trigger = signal(0);
		const a = signal(0);
		const b = signal(0);
		const seen = [];
		const r = root((r) => {
			r.effect((c) => {
				if (c.get(trigger) > 0) {
					c.guard(() => c.set(a, 1));
					c.guard(() => c.set(b, 1));
				}
			});
			r.effect((c) => {
				seen.push(c.get(a) + c.get(b));
			});
		});
		c.set(trigger, 1);
		await settle();
		expect(seen).toEqual([0, 2]);
		r.dispose();
	});

	test("a guard made while guards land waits for the next microtask", async () => {
		const a = signal(0);
		const b = signal(0);
		const r = root((r) => {
			r.effect((c) => {
				c.guard((c) => {
					c.set(a, 1);
					c.guard(() => c.set(b, 1));
				});
			});
		});
		await tick();
		expect(c.peek(a)).toBe(1);
		expect(c.peek(b)).toBe(0);
		await tick();
		expect(c.peek(b)).toBe(1);
		r.dispose();
	});
});

describe("a guard that can't land", () => {
	test("is dropped when its writer is disposed first", async () => {
		const s = signal(0);
		const r = root((r) => {
			r.effect((c) => {
				c.guard(() => c.set(s, 1));
			});
		});
		r.dispose();
		await settle();
		expect(c.peek(s)).toBe(0);
	});

	test("is dropped when the run of a spawn that made it has ended", async () => {
		const n = signal(0);
		const out = signal(-1);
		const writes = [];
		const r = root((r) => {
			r.spawn((c) => {
				const v = c.get(n);
				c.guard(() => {
					writes.push(v);
					c.set(out, v);
				});
			});
		});
		c.set(n, 1);
		await settle();
		expect(writes).toEqual([1]);
		expect(c.peek(out)).toBe(1);
		r.dispose();
	});

	test("a fn that throws keeps the writes made before, and its error goes to the writer's owners", async () => {
		const a = signal(0);
		const b = signal(0);
		const errors = [];
		const r = root((r) => {
			r.recover((err) => {
				errors.push(err.error.message);
				return true;
			});
			r.effect((c) => {
				c.guard(() => {
					c.set(a, 1);
					throw new Error("guard threw");
				});
			});
		});
		await settle();
		expect(c.peek(a)).toBe(1);
		expect(c.peek(b)).toBe(0);
		expect(errors).toEqual(["guard threw"]);
		r.dispose();
	});
});

describe("a guard in an async run", () => {
	test("lands after the writes its step queued before it", async () => {
		const a = signal(0);
		const b = signal(0);
		const seen = [];
		const r = root((r) => {
			r.effect((c) => {
				seen.push(c.get(a) + ":" + c.get(b));
			});
			r.spawn(async (c) => {
				await c.suspend(Promise.resolve());
				c.set(a, 1);
				c.guard(() => c.set(b, 1));
			});
		});
		await settle();
		expect(c.peek(a)).toBe(1);
		expect(c.peek(b)).toBe(1);
		expect(seen).toEqual(["0:0", "1:0", "1:1"]);
		r.dispose();
	});

	test("does not run a task that writes what it reads again, nor abort its load", async () => {
		const saved = signal(0);
		let runs = 0;
		let aborted = 0;
		const r = root((r) => {
			const t = r.task(async (c) => {
				runs++;
				const v = c.get(saved);
				c.controller().signal.addEventListener("abort", () => aborted++);
				await c.suspend(Promise.resolve());
				c.guard((c) => c.set(saved, v + 1));
				await c.suspend(Promise.resolve());
				return v;
			});
			r.effect((c) => {
				c.get(t);
			});
		});
		await settle();
		expect(c.peek(saved)).toBe(1);
		expect(runs).toBe(1);
		expect(aborted).toBe(0);
		r.dispose();
	});

	test("works from a generator spawn", async () => {
		const s = signal(0);
		let runs = 0;
		const r = root((r) => {
			r.spawn(function* (c) {
				runs++;
				const v = c.get(s);
				yield Promise.resolve();
				c.guard((c) => c.set(s, v + 1));
			});
		});
		await settle();
		expect(c.peek(s)).toBe(1);
		expect(runs).toBe(1);
		r.dispose();
	});
});
