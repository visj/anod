import { describe, test, expect, SRC } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/**
 * A compute knows the owner that adopted it, as an effect does: its
 * teardown's error goes to that owner, a task's hold locks it, and a
 * long-lived owner drops the computes disposed under it. dispose()
 * returns a promise that resolves once the node is torn down. The
 * global `c` and a root read with c.get() as with c.peek().
 */

const tick = () => Promise.resolve();
const settle = async (n = 12) => {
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

function thrown(fn) {
	try {
		fn();
	} catch (err) {
		return err;
	}
	return null;
}

describe("a compute knows its owner", () => {
	test("its teardown's error goes to the owner's handler when disposed on its own", () => {
		const errs = [];
		let k;
		root((r) => {
			r.recover((e) => errs.push(e.error));
			k = r.compute((cx) => {
				cx.cleanup(() => {
					throw "kc";
				});
				return 1;
			});
			c.peek(k);
		});
		expect(thrown(() => c.dispose(k))).toBe(null);
		expect(errs).toEqual(["kc"]);
	});

	test("an effect's compute, disposed on its own: the effect's handler takes the error, and the effect lives on", () => {
		const errs = [];
		const s = signal(0);
		let k, runs = 0;
		root((r) => {
			r.effect((cx) => {
				runs++;
				cx.get(s);
				cx.recover((e) => errs.push(e.error));
				k = cx.compute(() => {
					cx.cleanup(() => {});
					return 1;
				});
				const k2 = cx.compute((cx2) => {
					cx2.cleanup(() => {
						throw "inner";
					});
					return 2;
				});
				c.peek(k2);
				c.dispose(k2);
			});
		});
		expect(errs).toEqual(["inner"]);
		expect(runs).toBe(1);
		c.set(s, 1);
		expect(runs).toBe(2);
		expect(errs).toEqual(["inner", "inner"]);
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

	test("a task's guard fn that throws fails into the task's owner", async () => {
		const errs = [];
		const s = signal(0);
		root((r) => {
			r.recover((e) => errs.push(e.error));
			r.task(async (cx) => {
				cx.guard(() => {
					throw "guard failed";
				});
				return cx.get(s);
			});
		});
		await settle();
		expect(errs).toEqual(["guard failed"]);
	});

	test("dispose(true) of the owner ends a task's hold: the teardown runs at once", async () => {
		const log = [];
		const load = deferred();
		const app = root((r) => {
			r.cleanup(() => log.push("root cleanup"));
			r.task(async (cx) => {
				await cx.suspend(load.promise);
				log.push("continued");
				await cx.suspend(tick());
				log.push("never");
			});
		});
		load.resolve();
		Promise.resolve().then(() => c.dispose(app, true));
		await settle();
		expect(log).toEqual(["root cleanup", "continued"]);
		expect(app.is(Status.Disposed)).toBe(true);
	});
});

(SRC ? describe : describe.skip)("a compute knows its owner: bookkeeping", () => {
	test("a long-lived owner drops the computes disposed under it", () => {
		let owner;
		root((r) => {
			owner = r;
		});
		for (let i = 0; i < 100; i++) {
			c.dispose(owner.compute(() => i));
		}
		expect(owner._owned.length).toBe(0);
	});

	test("the owner is set by adoption and cleared on disposal", () => {
		let owner, k;
		root((r) => {
			owner = r;
			k = r.compute(() => 1);
		});
		expect(k._owner).toBe(owner);
		expect(c.compute(() => 1)._owner).toBe(null);
		c.dispose(k);
		expect(k._owner).toBe(null);
	});
});

describe("dispose() returns a promise", () => {
	test("at idle, the node is gone when dispose() returns, and the promise is resolved", async () => {
		const log = [];
		const app = root((r) => {
			r.cleanup(() => log.push("cleanup"));
		});
		const done = c.dispose(app);
		expect(log).toEqual(["cleanup"]);
		expect(done).toBeInstanceOf(Promise);
		await done;
		expect(c.dispose(app)).toBeInstanceOf(Promise);
	});

	test("every node's dispose() returns one", async () => {
		let k, e, a;
		const s = signal(0);
		root((r) => {
			k = r.compute((cx) => cx.get(s));
			e = r.effect(() => {});
			a = r.on(s, () => {});
		});
		await Promise.all([c.dispose(k), c.dispose(e), c.dispose(a)]);
		expect(k.is(Status.Disposed) && e.is(Status.Disposed) && a.is(Status.Disposed)).toBe(true);
	});

	test("a disposal that waits for a continuation resolves after the teardown, the last cleanup included", async () => {
		const log = [];
		const load = deferred();
		const app = root((r) => {
			r.cleanup(() => log.push("root cleanup"));
			r.spawn(async (cx) => {
				cx.cleanup(() => log.push("spawn cleanup"));
				await cx.suspend(load.promise);
				log.push("continued");
			});
		});
		load.resolve();
		Promise.resolve().then(() => {
			c.dispose(app).then(() => log.push("resolved"));
			log.push("returned");
		});
		await settle();
		expect(log).toEqual(["returned", "continued", "spawn cleanup", "root cleanup", "resolved"]);
	});

	test("a disposal that waits for a shield stays pending until the shield ends", async () => {
		const log = [];
		const done = deferred();
		const app = root((r) => {
			r.cleanup(() => log.push("root cleanup"));
			r.spawn(async (cx) => {
				cx.shield(true);
				await cx.suspend(done.promise);
				log.push("saved");
			});
		});
		c.dispose(app).then(() => log.push("resolved"));
		await settle();
		expect(log).toEqual([]);
		done.resolve();
		await settle();
		expect(log).toEqual(["saved", "root cleanup", "resolved"]);
	});

	test("dispose(true) settles a plain dispose() that was waiting", async () => {
		const log = [];
		const app = root((r) => {
			r.cleanup(() => log.push("root cleanup"));
			r.spawn(async (cx) => {
				cx.shield(true);
				await cx.suspend(new Promise(() => {}));
			});
		});
		c.dispose(app).then(() => log.push("plain resolved"));
		await settle();
		c.dispose(app, true).then(() => log.push("forced resolved"));
		await settle();
		expect(log).toEqual(["root cleanup", "forced resolved", "plain resolved"]);
	});

	test("a dispose() made inside a run resolves once the drain has disposed the node", async () => {
		const log = [];
		const s = signal(0);
		let child;
		root((r) => {
			child = r.effect((cx) => {
				cx.cleanup(() => log.push("child cleanup"));
			});
			r.effect((cx) => {
				if (cx.get(s) === 1) {
					c.dispose(child).then(() => log.push("resolved, disposed=" + child.is(Status.Disposed)));
					log.push("returned, disposed=" + child.is(Status.Disposed));
				}
			});
		});
		c.set(s, 1);
		await settle();
		expect(log).toEqual(["returned, disposed=false", "child cleanup", "resolved, disposed=true"]);
	});

	test("it never rejects: a waiting root's cleanup error goes to its handler, and the promise resolves", async () => {
		const log = [];
		const done = deferred();
		const app = root((r) => {
			r.recover((e) => log.push("handled " + e.error));
			r.cleanup(() => {
				throw "cleanup failed";
			});
			r.spawn(async (cx) => {
				cx.shield(true);
				await cx.suspend(done.promise);
			});
		});
		c.dispose(app).then(
			() => log.push("resolved"),
			() => log.push("rejected")
		);
		done.resolve();
		await settle();
		expect(log).toEqual(["handled cleanup failed", "resolved"]);
	});
});

describe("c.get() on the global c and a root", () => {
	test("reads as c.peek() does, a compute running first", () => {
		const s = signal(2);
		const k = c.compute((cx) => cx.get(s) * 10);
		expect(c.get(s)).toBe(2);
		expect(c.get(k)).toBe(20);
		c.set(s, 3);
		expect(c.get(k)).toBe(30);
		root((r) => {
			expect(r.get(s)).toBe(3);
			expect(r.get(k)).toBe(c.peek(k));
		});
	});

	test("code that takes a context reads through c.get() whichever it is given", () => {
		const name = signal("ada");
		const log = [];
		const render = (cx) => log.push("hello " + cx.get(name));
		render(c);
		root((r) => {
			render(r);
			r.effect((cx) => render(cx));
		});
		c.set(name, "grace");
		/** Only the effect subscribed: the global c and the root track nothing. */
		expect(log).toEqual(["hello ada", "hello ada", "hello ada", "hello grace"]);
	});
});
