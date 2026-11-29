import { describe, test, expect, SRC } from "#test-runner";
import { c, Status } from "#anod";
import type { Compute } from "#anod";

/**
 * A compute has no owner to raise to (2026-11-28): it only stores its
 * errors. Its owner disposes it, and what its teardown throws then goes
 * to the owner's handlers; disposed on its own, or when its guard
 * throws, the flush throws the error. dispose() returns nothing. The
 * global `c` and a root read with c.get() as with c.peek().
 */

const tick = () => Promise.resolve();
const settle = async (n = 12) => {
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

function thrown(fn: any) {
	try {
		fn();
	} catch (err) {
		return err;
	}
	return null;
}

describe("a compute has no owner to raise to", () => {
	test("disposed on its own, its teardown's error is thrown by the flush, and the owner's handler is not asked", () => {
		const errs: any[] = [];
		let k: any;
		c.root((r) => {
			r.recover((e) => errs.push(e.error));
			k = r.compute((cx) => {
				cx.cleanup(() => {
					throw "kc";
				});
				return 1;
			});
			c.peek(k);
		});
		expect(thrown(() => c.dispose(k)).error).toBe("kc");
		expect(errs).toEqual([]);
	});

	test("an effect's compute, disposed on its own in the effect's run: the flush throws its teardown's error, and the effect lives on", () => {
		const errs: any[] = [];
		const s = c.signal(0);
		let runs = 0;
		c.root((r) => {
			r.effect((cx) => {
				runs++;
				const n = cx.get(s);
				cx.recover((e) => errs.push(e.error));
				const k2 = cx.compute((cx2) => {
					cx2.cleanup(() => {
						if (n > 0) {
							throw "inner " + n;
						}
					});
					return 2;
				});
				c.peek(k2);
				c.dispose(k2);
			});
		});
		expect(runs).toBe(1);
		expect(thrown(() => c.set(s, 1)).error).toBe("inner 1");
		expect(runs).toBe(2);
		expect(thrown(() => c.set(s, 2)).error).toBe("inner 2");
		expect(runs).toBe(3);
		expect(errs).toEqual([]);
	});

	test("a compute made on the global c has no owner: dispose() throws its teardown's error", () => {
		const k = c.compute((cx) => {
			cx.cleanup(() => {
				throw "alone";
			});
			return 1;
		});
		c.peek(k);
		const err = thrown(() => c.dispose(k));
		expect(err.error).toBe("alone");
	});

	test("a task's guard fn that throws is thrown by the flush, and the owner's handler is not asked", async () => {
		const errs: any[] = [];
		const s = c.signal(0);
		let t: any;
		c.root((r) => {
			r.recover((e) => errs.push(e.error));
			t = r.task((cx) => {
				const n = cx.get(s);
				if (n > 0) {
					cx.guard(() => {
						throw "guard failed";
					});
				}
				return Promise.resolve(n);
			});
			r.effect((cx) => {
				cx.get(t);
			});
		});
		await settle();
		expect(thrown(() => c.set(s, 1)).error).toBe("guard failed");
		await settle();
		expect(errs).toEqual([]);
		expect(c.peek(t)).toBe(1);
	});
});

describe("dispose() returns nothing: a cleanup tells when the teardown is done", () => {
	test("at idle, the node is gone when dispose() returns", () => {
		const log: any[] = [];
		const app = c.root((r) => {
			r.cleanup(() => log.push("cleanup"));
		});
		expect(c.dispose(app)).toBe(undefined);
		expect(log).toEqual(["cleanup"]);
		expect(c.dispose(app)).toBe(undefined);
		expect(log).toEqual(["cleanup"]);
	});

	test("every node's dispose() disposes it at once at idle", () => {
		let k!: Compute<number>, e: any, a: any;
		const s = c.signal(0);
		c.root((r) => {
			k = r.compute((cx) => cx.get(s));
			e = r.effect(() => {});
			a = r.subscribe(s, () => {});
		});
		c.dispose(k);
		c.dispose(e);
		c.dispose(a);
		expect(k.is(Status.Disposed) && e.is(Status.Disposed) && a.is(Status.Disposed)).toBe(true);
	});

	test("a disposal made in a step waits for the step, and its cleanups run after it", async () => {
		const log: any[] = [];
		const load = deferred();
		let app: any;
		app = c.root((r) => {
			r.cleanup(() => log.push("root cleanup"));
			r.spawn((cx) => {
				cx.cleanup(() => log.push("spawn cleanup"));
				cx.suspend(load.promise, () => {
					c.dispose(app);
					log.push("returned");
					log.push("continued");
				});
			});
		});
		load.resolve();
		await settle();
		expect(log).toEqual(["returned", "continued", "spawn cleanup", "root cleanup"]);
	});

	test("a disposal that waits for a shield runs the cleanups once the shield ends", async () => {
		const log: any[] = [];
		const done = deferred();
		const app = c.root((r) => {
			r.cleanup(() => log.push("root cleanup"));
			r.spawn((cx) => {
				cx.shield(true);
				cx.suspend(done.promise, () => {
					log.push("saved");
				});
			});
		});
		c.dispose(app);
		await settle();
		expect(log).toEqual([]);
		done.resolve();
		await settle();
		expect(log).toEqual(["saved", "root cleanup"]);
	});

	test("dispose(true) tears down a node a plain dispose() was waiting on", async () => {
		const log: any[] = [];
		const app = c.root((r) => {
			r.cleanup(() => log.push("root cleanup"));
			r.spawn((cx) => {
				cx.shield(true);
				cx.suspend(new Promise(() => {}), () => {});
			});
		});
		c.dispose(app);
		await settle();
		expect(log).toEqual([]);
		c.dispose(app, true);
		expect(log).toEqual(["root cleanup"]);
		expect(app.is(Status.Disposed)).toBe(true);
	});

	test("a dispose() made inside a run lands once the drain has disposed the node", () => {
		const log: any[] = [];
		const s = c.signal(0);
		let child: any;
		c.root((r) => {
			child = r.effect((cx) => {
				cx.cleanup(() => log.push("child cleanup, disposed=" + child.is(Status.Disposed)));
			});
			r.effect((cx) => {
				if (cx.get(s) === 1) {
					c.dispose(child);
					log.push("returned, disposed=" + child.is(Status.Disposed));
				}
			});
		});
		c.set(s, 1);
		expect(log).toEqual(["returned, disposed=false", "child cleanup, disposed=true"]);
	});

	test("a waiting root's cleanup error goes to its handler", async () => {
		const log: any[] = [];
		const done = deferred();
		const app = c.root((r) => {
			r.recover((e) => log.push("handled " + e.error));
			r.cleanup(() => {
				throw "cleanup failed";
			});
			r.spawn((cx) => {
				cx.shield(true);
				cx.suspend(done.promise, () => {});
			});
		});
		c.dispose(app);
		done.resolve();
		await settle();
		expect(log).toEqual(["handled cleanup failed"]);
	});
});

describe("c.get() on the global c and a root", () => {
	test("reads as c.peek() does, a compute running first", () => {
		const s = c.signal(2);
		const k = c.compute((cx) => cx.get(s) * 10);
		expect(c.get(s)).toBe(2);
		expect(c.get(k)).toBe(20);
		c.set(s, 3);
		expect(c.get(k)).toBe(30);
		c.root((r) => {
			expect(r.get(s)).toBe(3);
			expect(r.get(k)).toBe(c.peek(k));
		});
	});

	test("code that takes a context reads through c.get() whichever it is given", () => {
		const name = c.signal("ada");
		const log: any[] = [];
		const render = (cx: any) => log.push("hello " + cx.get(name));
		render(c);
		c.root((r) => {
			render(r);
			r.effect((cx) => render(cx));
		});
		c.set(name, "grace");
		/** Only the effect subscribed: the global c and the root track nothing. */
		expect(log).toEqual(["hello ada", "hello ada", "hello ada", "hello grace"]);
	});
});
