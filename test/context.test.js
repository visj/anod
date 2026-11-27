import { describe, test, expect, expectCollected } from "#test-runner";
import { signal, root, c, Mode } from "#anod";

/**
 * The context of a task or a spawn belongs to one activation. It ends
 * when the node runs again, when a write takes the place of its load, or
 * when the node is disposed: once its teardown is done. An ended context
 * throws, except for the methods whose fallback is what stale code
 * wants: current(), peek(), suspend(), controller(), cleanup(), finalize() and
 * version(). A sync compute or effect gets the node itself.
 */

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

const ENDED = /run that has ended/;

/** Records unhandled rejections while fn's promise and a few ticks run. */
async function unhandledDuring(fn) {
	const seen = [];
	const handler = (err) => {
		seen.push(err);
	};
	process.on("unhandledRejection", handler);
	try {
		await fn();
		await settle(20);
	} finally {
		process.off("unhandledRejection", handler);
	}
	return seen;
}

describe("a context belongs to one activation", () => {
	test("a spawn's context ends when it runs again, and the new run gets a new one", () => {
		const s = signal(0);
		const ctxs = [];
		const sp = c.spawn((c) => {
			c.get(s);
			ctxs.push(c);
		});
		expect(ctxs[0]).not.toBe(sp);
		expect(ctxs[0].current()).toBe(true);
		c.set(s, 1);
		expect(ctxs.length).toBe(2);
		expect(ctxs[0].current()).toBe(false);
		expect(ctxs[1].current()).toBe(true);
		c.dispose(sp);
		expect(ctxs[1].current()).toBe(false);
	});

	test("a task's context ends when a write takes the place of its load", () => {
		const d = deferred();
		let ctx;
		const t = c.task((c) => {
			ctx = c;
			return c.suspend(d.promise);
		}, 0);
		c.peek(t);
		expect(ctx.current()).toBe(true);
		c.set(t, 5);
		expect(c.peek(t)).toBe(5);
		expect(ctx.current()).toBe(false);
	});

	test("a bound task's and a bound spawn's context end too", () => {
		const s = signal(0);
		const ctxs = [];
		const t = c.task(s, (val, c) => {
			ctxs.push(c);
			return val;
		}, 0, Mode.Eager);
		const sp = c.spawn(s, (val, c) => {
			ctxs.push(c);
		});
		expect(ctxs.length).toBe(2);
		c.set(s, 1);
		expect(ctxs.length).toBe(4);
		expect(ctxs[0].current()).toBe(false);
		expect(ctxs[1].current()).toBe(false);
		expect(ctxs[2].current() && ctxs[3].current()).toBe(true);
		c.dispose(t);
		c.dispose(sp);
	});

	test("a sync compute and a sync effect get the node itself", () => {
		let fromCompute, fromEffect;
		const cm = c.compute((c) => {
			fromCompute = c;
			return 1;
		});
		c.peek(cm);
		const ef = c.effect((c) => {
			fromEffect = c;
		});
		expect(fromCompute).toBe(cm);
		expect(fromEffect).toBe(ef);
		c.dispose(ef);
	});

	test("a spawn's cleanup writes through the context during the teardown, at a re-run and at disposal", () => {
		const s = signal(0);
		const open = signal(false);
		const sp = c.spawn((c) => {
			c.get(s);
			c.set(open, true);
			c.cleanup(() => {
				c.set(open, false);
			});
		});
		expect(c.peek(open)).toBe(true);
		c.set(s, 1);
		expect(c.peek(open)).toBe(true);
		c.dispose(sp);
		expect(c.peek(open)).toBe(false);
	});

	test("a shielded spawn's context lasts until its teardown", async () => {
		const s = signal(0);
		const d = deferred();
		const ctxs = [];
		const ef = c.effect((c) => {
			c.get(s);
			c.spawn(async (cx) => {
				cx.shield(true);
				ctxs.push(cx);
				if (ctxs.length === 1) {
					await cx.suspend(d.promise);
				}
			});
		});
		c.set(s, 1);
		expect(ctxs[0].current()).toBe(true);
		d.resolve();
		await settle();
		expect(ctxs[0].current()).toBe(false);
		expect(ctxs[ctxs.length - 1].current()).toBe(true);
		c.dispose(ef);
	});
});

describe("an ended context", () => {
	/** A spawn's and a task's context, both ended by a re-run. */
	function ended() {
		const s = signal(0);
		let spawnCtx, taskCtx;
		const sp = c.spawn((c) => {
			if (c.get(s) === 0) {
				spawnCtx = c;
			}
		});
		const t = c.task((c) => {
			if (c.get(s) === 0) {
				taskCtx = c;
			}
			return 1;
		}, 0, Mode.Eager);
		c.set(s, 1);
		return { s, sp, t, spawnCtx, taskCtx };
	}

	test("current() is false, and version() is -1", () => {
		const { sp, t, spawnCtx, taskCtx } = ended();
		expect(spawnCtx.current()).toBe(false);
		expect(taskCtx.current()).toBe(false);
		expect(spawnCtx.version()).toBe(-1);
		expect(taskCtx.version()).toBe(-1);
		c.dispose(sp);
		c.dispose(t);
	});

	test("reads, writes, checks and refresh() throw", () => {
		const { s, sp, t, spawnCtx, taskCtx } = ended();
		for (const ctx of [spawnCtx, taskCtx]) {
			expect(() => ctx.get(s)).toThrow(ENDED);
			expect(() => ctx.set(s, 5)).toThrow(ENDED);
			expect(() => ctx.loading(s)).toThrow(ENDED);
			expect(() => ctx.error(s)).toThrow(ENDED);
			expect(() => ctx.shield()).toThrow(ENDED);
			expect(() => ctx.is(1)).toThrow(ENDED);
			expect(() => ctx.refresh()).toThrow(ENDED);
			expect(ctx.peek(s)).toBe(1);
		}
		expect(c.peek(s)).toBe(1);
		expect(() => taskCtx.equal()).toThrow(ENDED);
		expect(() => taskCtx.refuse("x")).toThrow(ENDED);
		c.dispose(sp);
		c.dispose(t);
	});

	test("a spawn's factories, post, recover, shield and fatal throw", () => {
		const { s, sp, t, spawnCtx } = ended();
		expect(() => spawnCtx.compute(() => 1)).toThrow(ENDED);
		expect(() => spawnCtx.task(() => 1)).toThrow(ENDED);
		expect(() => spawnCtx.effect(() => {})).toThrow(ENDED);
		expect(() => spawnCtx.spawn(() => {})).toThrow(ENDED);
		expect(() => spawnCtx.on(s, () => {})).toThrow(ENDED);
		expect(() => spawnCtx.post(() => {})).toThrow(ENDED);
		expect(() => spawnCtx.recover(() => {})).toThrow(ENDED);
		expect(() => spawnCtx.shield(true)).toThrow(ENDED);
		expect(() => spawnCtx.fatal("x")).toThrow(ENDED);
		c.dispose(sp);
		c.dispose(t);
	});

	test("suspend() gives an await that never resumes", async () => {
		const { sp, t, spawnCtx, taskCtx } = ended();
		let resumed = 0;
		spawnCtx.suspend(Promise.resolve(1)).then(() => resumed++);
		taskCtx.suspend(Promise.resolve(1)).then(() => resumed++);
		await settle();
		expect(resumed).toBe(0);
		c.dispose(sp);
		c.dispose(t);
	});

	test("controller() gives an aborted controller", () => {
		const { sp, t, spawnCtx, taskCtx } = ended();
		expect(spawnCtx.controller().signal.aborted).toBe(true);
		expect(taskCtx.controller().signal.aborted).toBe(true);
		c.dispose(sp);
		c.dispose(t);
	});

	test("cleanup() and finalize() run their fn at once", () => {
		const { sp, t, spawnCtx, taskCtx } = ended();
		const log = [];
		spawnCtx.cleanup(() => log.push("spawn cleanup"));
		spawnCtx.finalize(() => log.push("spawn finalize"));
		taskCtx.cleanup(() => log.push("task cleanup"));
		taskCtx.finalize(() => log.push("task finalize"));
		expect(log).toEqual(["spawn cleanup", "spawn finalize", "task cleanup", "task finalize"]);
		c.dispose(sp);
		c.dispose(t);
	});
});

describe("code that outlives its activation", () => {
	test("a stale continuation after a plain await stops at its first write, and nothing surfaces", async () => {
		const s = signal(0);
		const x = signal("none");
		const ds = [deferred(), deferred()];
		const handled = [];
		let r;
		const unhandled = await unhandledDuring(async () => {
			r = root((r) => {
				r.recover((err) => {
					handled.push(err);
				});
				r.spawn(async (c) => {
					const n = c.get(s);
					await ds[n].promise;
					c.set(x, "run " + n);
				});
			});
			c.set(s, 1);
			ds[0].resolve();
			await settle();
			expect(c.peek(x)).toBe("none");
			ds[1].resolve();
		});
		expect(c.peek(x)).toBe("run 1");
		expect(handled).toEqual([]);
		expect(unhandled).toEqual([]);
		c.dispose(r);
	});

	test("c.current() after an await tells a stale body to stop", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		const sp = c.spawn(async (c) => {
			const n = c.get(s);
			await ds[n].promise;
			log.push(n + (c.current() ? ":alive" : ":ended"));
		});
		c.set(s, 1);
		ds[0].resolve();
		ds[1].resolve();
		await settle();
		expect(log).toEqual(["0:ended", "1:alive"]);
		c.dispose(sp);
	});

	test("a listener's context does not keep a disposed spawn alive", async () => {
		const listeners = [];
		const ref = (() => {
			const sp = c.spawn((c) => {
				listeners.push(() => c.current());
			});
			c.dispose(sp);
			return new WeakRef(sp);
		})();
		await expectCollected([ref]);
		expect(ref.deref()).toBeUndefined();
		expect(listeners[0]()).toBe(false);
	});
});

describe("a write through the context of a run that waits", () => {
	test("while the spawn waits at c.suspend(), a listener's write lands at once", async () => {
		const x = signal(0);
		const d = deferred();
		let listener;
		const sp = c.spawn(async (c) => {
			listener = (value) => {
				c.set(x, value);
				return c.peek(x);
			};
			await c.suspend(d.promise);
		});
		await settle();
		expect(listener(1)).toBe(1);
		d.resolve();
		await settle();
		c.dispose(sp);
	});

	test("after the await resumes, the step's writes still land together", async () => {
		const a = signal(0);
		const b = signal(0);
		const seen = [];
		c.effect((c) => {
			seen.push(c.get(a) + ":" + c.get(b));
		});
		let read;
		const sp = c.spawn(async (c) => {
			await c.suspend(tick());
			c.set(a, 1);
			c.set(b, 1);
			read = c.peek(a);
		});
		await settle();
		expect(read).toBe(0);
		expect(seen).toEqual(["0:0", "1:1"]);
		c.dispose(sp);
	});

	test("while the spawn waits at a plain await, a listener's write is the step's: it lands when the step ends", async () => {
		const x = signal(0);
		const d = deferred();
		let listener;
		const sp = c.spawn(async (c) => {
			listener = (value) => {
				c.set(x, value);
				return c.peek(x);
			};
			await d.promise;
		});
		await settle();
		expect(listener(1)).toBe(0);
		await settle();
		expect(c.peek(x)).toBe(1);
		d.resolve();
		await settle();
		c.dispose(sp);
	});

	test("after the spawn settled, a listener's write lands at once", async () => {
		const x = signal(0);
		let listener;
		const sp = c.spawn(async (c) => {
			listener = (value) => {
				c.set(x, value);
				return c.peek(x);
			};
			await c.suspend(tick());
		});
		await settle();
		expect(listener(2)).toBe(2);
		c.dispose(sp);
	});
});
