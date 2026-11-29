import { describe, test, expect, expectCollected } from "#test-runner";
import { c, Mode, Status } from "#anod";
import type { SpawnReader, TaskReader } from "#anod";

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
	let resolve!: (value?: any) => void, reject!: (error?: any) => void;
	const promise = new Promise<any>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const ENDED = /run that has ended/;

describe("a context belongs to one activation", () => {
	test("a spawn's context ends when it runs again, and the new run gets a new one", () => {
		const s = c.signal(0);
		const ctxs: any[] = [];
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
		let ctx!: TaskReader;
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
		const s = c.signal(0);
		const ctxs: any[] = [];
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
		const s = c.signal(0);
		const open = c.signal(false);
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
		const s = c.signal(0);
		const d = deferred();
		const ctxs: any[] = [];
		const ef = c.effect((c) => {
			c.get(s);
			c.spawn((cx) => {
				cx.shield(true);
				ctxs.push(cx);
				if (ctxs.length === 1) {
					cx.suspend(d.promise, () => {});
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
		const s = c.signal(0);
		let spawnCtx = null as SpawnReader | null;
		let taskCtx = null as TaskReader | null;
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
		expect(spawnCtx!.current()).toBe(false);
		expect(taskCtx!.current()).toBe(false);
		expect(spawnCtx!.version()).toBe(-1);
		expect(taskCtx!.version()).toBe(-1);
		c.dispose(sp);
		c.dispose(t);
	});

	test("reads, writes, checks and refresh() throw", () => {
		const { s, sp, t, spawnCtx, taskCtx } = ended();
		for (const ctx of [spawnCtx, taskCtx]) {
			expect(() => ctx!.get(s)).toThrow(ENDED);
			expect(() => ctx!.set(s, 5)).toThrow(ENDED);
			expect(() => ctx!.loading(s)).toThrow(ENDED);
			expect(() => ctx!.error(s)).toThrow(ENDED);
			expect(() => ctx!.shield()).toThrow(ENDED);
			// @ts-expect-error: is() takes a Status; this pins what other values read
			expect(() => ctx!.is(1)).toThrow(ENDED);
			expect(() => ctx!.refresh()).toThrow(ENDED);
			expect(ctx!.peek(s)).toBe(1);
		}
		expect(c.peek(s)).toBe(1);
		expect(() => taskCtx!.equal()).toThrow(ENDED);
		expect(() => taskCtx!.refuse("x")).toThrow(ENDED);
		c.dispose(sp);
		c.dispose(t);
	});

	test("a spawn's factories, post, recover, shield and fatal throw", () => {
		const { s, sp, t, spawnCtx } = ended();
		expect(() => spawnCtx!.compute(() => 1)).toThrow(ENDED);
		expect(() => spawnCtx!.task(() => 1)).toThrow(ENDED);
		expect(() => spawnCtx!.effect(() => {})).toThrow(ENDED);
		expect(() => spawnCtx!.spawn(() => {})).toThrow(ENDED);
		expect(() => spawnCtx!.subscribe(s, () => {})).toThrow(ENDED);
		const ch = c.channel(0);
		let posted = false;
		expect(() => spawnCtx!.post(ch, () => { posted = true; })).toThrow(ENDED);
		expect([posted, ch.is(Status.Loading)]).toEqual([false, false]);
		expect(() => spawnCtx!.recover(() => {})).toThrow(ENDED);
		expect(() => spawnCtx!.shield(true)).toThrow(ENDED);
		expect(() => spawnCtx!.fatal("x")).toThrow(ENDED);
		c.dispose(sp);
		c.dispose(t);
	});

	test("suspend() never runs its step", async () => {
		const { sp, t, spawnCtx, taskCtx } = ended();
		let resumed = 0;
		spawnCtx!.suspend(Promise.resolve(1), () => resumed++, () => resumed++);
		taskCtx!.suspend(Promise.resolve(1), () => resumed++, () => resumed++);
		await settle();
		expect(resumed).toBe(0);
		c.dispose(sp);
		c.dispose(t);
	});

	test("controller() gives an aborted controller", () => {
		const { sp, t, spawnCtx, taskCtx } = ended();
		expect(spawnCtx!.controller().signal.aborted).toBe(true);
		expect(taskCtx!.controller().signal.aborted).toBe(true);
		c.dispose(sp);
		c.dispose(t);
	});

	test("cleanup() and finalize() run their fn at once", () => {
		const { sp, t, spawnCtx, taskCtx } = ended();
		const log: any[] = [];
		spawnCtx!.cleanup(() => log.push("spawn cleanup"));
		spawnCtx!.finalize(() => log.push("spawn finalize"));
		taskCtx!.cleanup(() => log.push("task cleanup"));
		taskCtx!.finalize(() => log.push("task finalize"));
		expect(log).toEqual(["spawn cleanup", "spawn finalize", "task cleanup", "task finalize"]);
		c.dispose(sp);
		c.dispose(t);
	});
});

describe("code that outlives its activation", () => {
	test("c.current() in a plain callback tells stale code to stop", async () => {
		const s = c.signal(0);
		const ds = [deferred(), deferred()];
		const log: any[] = [];
		const sp = c.spawn((c) => {
			const n = c.get(s);
			ds[n].promise.then(() => {
				log.push(n + (c.current() ? ":alive" : ":ended"));
			});
		});
		c.set(s, 1);
		ds[0].resolve();
		ds[1].resolve();
		await settle();
		expect(log).toEqual(["0:ended", "1:alive"]);
		c.dispose(sp);
	});

	test("a listener's context does not keep a disposed spawn alive", async () => {
		const listeners: any[] = [];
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
		const x = c.signal(0);
		const d = deferred();
		let listener!: (value: any) => number;
		const sp = c.spawn((c) => {
			listener = (value: any) => {
				c.set(x, value);
				return c.peek(x);
			};
			c.suspend(d.promise, () => {});
		});
		await settle();
		expect(listener(1)).toBe(1);
		d.resolve();
		await settle();
		c.dispose(sp);
	});

	test("a step's writes land together, when it returns", async () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const seen: any[] = [];
		c.effect((c) => {
			seen.push(c.get(a) + ":" + c.get(b));
		});
		let read;
		const sp = c.spawn((c) => {
			c.suspend(tick(), () => {
				c.set(a, 1);
				c.set(b, 1);
				read = c.peek(a);
			});
		});
		await settle();
		expect(read).toBe(0);
		expect(seen).toEqual(["0:0", "1:1"]);
		c.dispose(sp);
	});

	test("after the spawn settled, a listener's write lands at once", async () => {
		const x = c.signal(0);
		let listener!: (value: any) => number;
		const sp = c.spawn((c) => {
			listener = (value: any) => {
				c.set(x, value);
				return c.peek(x);
			};
			c.suspend(tick(), () => {});
		});
		await settle();
		expect(listener(2)).toBe(2);
		c.dispose(sp);
	});
});
