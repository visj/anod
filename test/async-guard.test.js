import { describe, test, expect } from "#test-runner";
import { signal, root, c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";

/**
 * The guard c.suspend() puts on an await: a run that re-runs or is
 * disposed before the await resumes never resumes, a continuation the
 * guard lets through runs as current, and what it writes, refreshes or
 * disposes lands when its step ends.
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

/** The message of a Defect's error, or of an Error. */
function msg(err) {
	if (err === null || err === void 0) {
		return err;
	}
	const e = err.error !== void 0 ? err.error : err;
	return e instanceof Error ? e.message : e;
}

describe("c.suspend(x) without callbacks is always a guarded promise", () => {
	test("a settled task gives a promise of its value, and a task returning it settles a microtask later", async () => {
		let p = null;
		let t2;
		const r = root((r) => {
			const t = r.task(() => 5);
			r.spawn((c) => {
				p = c.suspend(t);
			});
			t2 = r.task((c) => c.suspend(t));
		});
		expect(p instanceof Promise).toBe(true);
		expect(t2.is(Status.Loading)).toBe(true);
		expect(await p).toBe(5);
		await settle();
		expect(t2.is(Status.Loading)).toBe(false);
		expect(c.peek(t2)).toBe(5);
		c.dispose(r);
	});

	test("a run that re-runs or is disposed before a settled await resumes never resumes", async () => {
		const n = signal(1);
		const got = [];
		let after = false;
		const r = root((r) => {
			const t = r.task(n, (v) => "T" + v);
			const a = r.task(() => 1);
			r.spawn(async (c) => {
				const i = c.get(n);
				got.push(i + ":" + (await c.suspend(t)));
			});
			r.spawn(async (c) => {
				const i = c.get(n);
				const [x] = await c.suspend([a, 3]);
				got.push(i + ":" + x);
			});
		});
		const gone = root((r) => {
			r.spawn(async (c) => {
				await c.suspend(42);
				after = true;
			});
		});
		c.dispose(gone);
		c.set(n, 2);
		c.set(n, 3);
		await settle();
		expect(got.sort()).toEqual(["3:1", "3:T3"]);
		expect(after).toBe(false);
		c.dispose(r);
	});

	test("a failed settled task rejects at the await, and a stale run never reports it", async () => {
		const n = signal(1);
		const log = [];
		let threwSync = false;
		const r = root((r) => {
			const t = r.task(() => {
				throw new Error("bad");
			});
			r.spawn(async (c) => {
				const i = c.get(n);
				c.recover((e) => {
					log.push("recover " + i + " " + msg(e));
				});
				let p;
				try {
					p = c.suspend(t);
				} catch (e) {
					threwSync = true;
					return;
				}
				await p;
				log.push("after " + i);
			});
		});
		c.set(n, 2);
		await settle();
		expect(threwSync).toBe(false);
		expect(log).toEqual(["recover 2 bad"]);
		c.dispose(r);
	});

	test("misuse throws at the call: a disposed task, alone or in an array", () => {
		const threw = [];
		const u = c.task(() => 2);
		c.dispose(u);
		const r = root((r) => {
			const t = r.task(() => 1);
			r.spawn((c) => {
				try {
					c.suspend(u);
				} catch (e) {
					threw.push("task");
				}
			});
			r.spawn((c) => {
				try {
					c.suspend([t, u]);
				} catch (e) {
					threw.push("array");
				}
			});
		});
		expect(threw).toEqual(["task", "array"]);
		c.dispose(r);
	});

	test("a disposed continuation that chains .then() on a suspend never resumes", async () => {
		const log = [];
		const s = signal(0);
		const ds = [deferred(), deferred()];
		let r1;
		r1 = root((r) => {
			r.spawn(async (c) => {
				await c.suspend(tick());
				/** Disposed while the continuation runs: its next suspend must stop it. */
				c.dispose(r1);
				const v = await c.suspend(Promise.resolve(1)).then((x) => x + 1);
				log.push("resumed:" + v);
			});
		});
		const r2 = root((r) => {
			r.spawn(async (c) => {
				const n = c.get(s);
				const v = await c.suspend(ds[n].promise).then((x) => x + 1);
				log.push(n + ":" + v);
			});
		});
		c.set(s, 1);
		ds[0].resolve(10);
		ds[1].resolve(20);
		await settle();
		expect(log).toEqual(["1:21"]);
		c.dispose(r2);
	});

	test("a disposed spawn's continuation gets nothing from a callback suspend, and does not throw", async () => {
		const d = deferred();
		const s1 = c.task(() => 1);
		const errs = [];
		const ran = [];
		const owner = root((c) => {
			c.recover((e) => {
				errs.push(e);
				return true;
			});
			c.spawn(async (c) => {
				await d.promise;
				c.suspend(s1, () => {
					ran.push("cb");
				});
				c.suspend((res) => res());
				ran.push("end");
			});
		});
		c.dispose(owner);
		d.resolve();
		await settle();
		expect(ran).toEqual(["end"]);
		expect(errs).toEqual([]);
	});

	test("an async spawn disposed by its own write does not resume from an await on a settled task", async () => {
		const show = signal(true);
		const log = [];
		const settled = c.task(() => 1, 0);
		c.effect((c) => {
			if (!c.get(show)) {
				return;
			}
			c.spawn(async (c) => {
				await c.suspend(tick());
				c.set(show, false);
				/** Held: the step's own disposal waits until the step ends. */
				log.push(["disposed", c.is(Status.Disposed)]);
				await c.suspend(settled);
				log.push("resumed");
			});
		});
		await settle();
		expect(log).toEqual([["disposed", false]]);
	});
});

describe("the guard's microtask window", () => {
	test("a re-run in the window between a promise guard and its continuation waits for the continuation's step", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		const r = root((r) => {
			r.spawn(async (cx) => {
				const n = cx.get(s);
				log.push("start " + n);
				cx.cleanup(() => log.push("clean " + n));
				await cx.suspend(ds[n].promise);
				log.push("run " + n + " at s=" + cx.get(s));
			});
		});
		ds[0].resolve("a");
		Promise.resolve().then(() => c.set(s, 1));
		await settle();
		ds[1].resolve("b");
		await settle();
		expect(log).toEqual(["start 0", "run 0 at s=1", "clean 0", "start 1", "run 1 at s=1"]);
		c.dispose(r);
	});

	test("a disposal in the window waits for the continuation's step, and its next suspend stops it", async () => {
		const g = deferred();
		const log = [];
		let sp;
		const r = root((r) => {
			sp = r.spawn(async (cx) => {
				cx.cleanup(() => log.push("clean"));
				const v = await cx.suspend(g.promise);
				log.push("continued " + v);
				await cx.suspend(tick());
				log.push("never");
			});
		});
		g.resolve("a");
		Promise.resolve().then(() => c.dispose(r));
		await settle();
		expect(log).toEqual(["continued a", "clean"]);
		expect(sp.is(Status.Disposed)).toBe(true);
	});

	test("a re-run in the window of a task await, whatever the microtask delay, never interleaves with the old run", async () => {
		for (let delay = 0; delay < 7; delay++) {
			const s = signal(0);
			const g = deferred();
			const log = [];
			const r = root((r) => {
				const t = r.task(async (cx) => await cx.suspend(g.promise));
				r.spawn(async (cx) => {
					const n = cx.get(s);
					log.push("start " + n);
					await cx.suspend(t);
					log.push("run " + n);
				});
			});
			g.resolve("a");
			let p = Promise.resolve();
			for (let i = 0; i < delay; i++) {
				p = p.then(() => {});
			}
			p.then(() => c.set(s, 1));
			await settle();
			const ran = log.indexOf("run 0");
			expect(ran === -1 || ran < log.indexOf("start 1")).toBe(true);
			expect(log.slice(-1)).toEqual(["run 1"]);
			c.dispose(r);
		}
	});

	/** Changed 2026-11-26: the hold lasts for the continuation's first
	 *  stretch, which a raw promise chain after c.suspend() is past: the
	 *  re-run goes first, and the chained code runs as stale code. */
	test("reactions chained after the guard are past the window: the re-run goes first", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		const r = root((r) => {
			r.spawn(async (cx) => {
				const n = cx.get(s);
				log.push("start " + n);
				/** A raw chain longer than the window. */
				let p = cx.suspend(ds[n].promise);
				for (let i = 0; i < 8; i++) {
					p = p.then((x) => x);
				}
				await p;
				log.push("run " + n);
			});
		});
		ds[0].resolve("a");
		Promise.resolve().then(() => c.set(s, 1));
		await settle();
		expect(log).toEqual(["start 0", "start 1", "run 0"]);
		c.dispose(r);
	});

	test("a shield made in a held step takes the hold over: the run goes on past its next await", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		const r = root((r) => {
			r.spawn(async (cx) => {
				const n = cx.get(s);
				await cx.suspend(ds[n].promise);
				cx.shield(true);
				await cx.suspend(tick());
				log.push("finished " + n);
			});
		});
		ds[0].resolve("a");
		Promise.resolve().then(() => c.set(s, 1));
		await settle();
		ds[1].resolve("b");
		await settle();
		expect(log).toEqual(["finished 0", "finished 1"]);
		c.dispose(r);
	});

	test("a write queued after step 2's guard, while step 1 still holds, waits for step 2", async () => {
		const s = signal(0);
		const log = [];
		root((r) => {
			r.spawn(async (c) => {
				const run = c.get(s);
				log.push(run + " start");
				await c.suspend(Promise.resolve(1));
				const p = c.suspend(Promise.resolve(2));
				if (run === 0) {
					Promise.resolve().then(() => {
						c.set(s, 1);
					});
				}
				await p;
				log.push(run + " step 2");
			});
		});
		await settle(20);
		expect(log).toEqual(["0 start", "0 step 2", "1 start", "1 step 2"]);
	});

	test("a spawn awaiting in a loop is held for each step, and a change waits for the step it arrives in", async () => {
		const s = signal(0);
		const log = [];
		root((r) => {
			r.spawn(async (c) => {
				const run = c.get(s);
				for (let k = 0; k < 4; k++) {
					const p = c.suspend(Promise.resolve(k));
					if (run === 0 && k === 2) {
						Promise.resolve().then(() => {
							c.set(s, 1);
						});
					}
					await p;
					log.push(run + ":" + k);
				}
			});
		});
		await settle(40);
		const restart = log.indexOf("1:0");
		expect(restart).toBeGreaterThan(-1);
		expect(log.slice(restart)).toEqual(["1:0", "1:1", "1:2", "1:3"]);
	});

	test("two spawns resumed in one tick: the first one's continuation disposing the second waits for the second's step", async () => {
		const dA = deferred();
		const dB = deferred();
		const log = [];
		const rB = root((r) => {
			r.spawn(async (cx) => {
				await cx.suspend(dB.promise);
				log.push("b step");
				await cx.suspend(Promise.resolve());
				log.push("b never");
			});
		});
		const rA = root((r) => {
			r.spawn(async (cx) => {
				await cx.suspend(dA.promise);
				c.dispose(rB);
				log.push("a step");
			});
		});
		dA.resolve();
		dB.resolve();
		await settle();
		expect(log).toEqual(["a step", "b step"]);
		c.dispose(rA);
	});

	test("a parent whose child's fetch lands in the same tick is held too: a change in between waits for the parent's continuation", async () => {
		const n = signal(1);
		let resolveChild, resolveParent;
		const childFetch = new Promise((res) => {
			resolveChild = res;
		});
		const parentFetch = new Promise((res) => {
			resolveParent = res;
		});
		const log = [];
		const r = root((r) => {
			r.spawn(async (c) => {
				const v = c.get(n);
				log.push("start " + v);
				if (v === 1) {
					c.spawn(async (c) => {
						await c.suspend(childFetch);
						log.push("child");
					});
					await c.suspend(parentFetch);
					log.push("continue " + v);
				}
			});
		});
		resolveChild();
		resolveParent();
		/** A job queued after both guards, before either continuation. */
		queueMicrotask(() => c.set(n, 2));
		await settle();
		expect(log).toEqual(["start 1", "child", "continue 1", "start 2"]);
		c.dispose(r);
	});

	test("a held step that throws reports its error to c.recover() before the re-run that waited", async () => {
		const n = signal(1);
		let release;
		const gate = new Promise((res) => {
			release = res;
		});
		const log = [];
		const r = root((r) => {
			r.recover((e) => {
				log.push("root " + msg(e));
			});
			r.spawn(async (c) => {
				const v = c.get(n);
				c.recover((e) => {
					log.push("recover " + v + " " + msg(e));
				});
				if (v === 1) {
					await c.suspend(gate);
					throw new Error("render failed");
				}
			});
		});
		release();
		queueMicrotask(() => c.set(n, 2));
		await settle();
		expect(log).toEqual(["recover 1 render failed"]);
		c.dispose(r);
	});

	test("a task re-run in the window waits for its step, and the step's result is dropped", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const seen = [];
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				const n = cx.get(s);
				const v = await cx.suspend(ds[n].promise);
				return v + n;
			});
			r.effect((cx) => {
				seen.push(cx.get(t));
			});
		});
		ds[0].resolve(10);
		Promise.resolve().then(() => c.set(s, 1));
		await settle();
		ds[1].resolve(20);
		await settle();
		expect(seen).not.toContain(10);
		expect(c.peek(t)).toBe(21);
		c.dispose(r);
	});

	test("a task continuation let through just before its re-run does not link its reads into the new run", async () => {
		const id = signal(1);
		const extra = signal(0);
		let release;
		const gate = new Promise((res) => {
			release = res;
		});
		let runs = 0;
		const r = root((r) => {
			const t = r.task(async (c) => {
				runs++;
				if (c.get(id) === 1) {
					await c.suspend(gate);
					c.get(extra);
					return "one";
				}
				return await c.suspend(new Promise(() => { }));
			});
			r.effect((c) => {
				c.get(t);
			});
		});
		release();
		queueMicrotask(() => c.set(id, 2));
		await settle();
		expect(runs).toBe(2);
		c.set(extra, 1);
		await settle();
		expect(runs).toBe(2);
		c.dispose(r);
	});

	test("c.refresh() from a task's own continuation waits for the step, and the old run stops at its next suspend", async () => {
		const g = deferred();
		const log = [];
		let runs = 0;
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				const n = ++runs;
				log.push("start " + n);
				if (n === 1) {
					await cx.suspend(g.promise);
					cx.refresh();
					log.push("step " + n);
					await cx.suspend(tick());
					log.push("never");
				}
				return n;
			});
			r.effect((cx) => {
				cx.get(t);
			});
		});
		g.resolve();
		await settle();
		expect(log).toEqual(["start 1", "step 1", "start 2"]);
		expect(c.peek(t)).toBe(2);
		c.dispose(r);
	});

	/** Changed 2026-11-26: a task knows its owner, so its hold locks the
	 *  owner as a spawn's does: the root's disposal waits for the
	 *  continuation's first stretch, and its next suspend stops the run. */
	test("a task's owner disposed in the window waits for its continuation, whose next suspend stops the run", async () => {
		const g = deferred();
		const log = [];
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				cx.cleanup(() => log.push("clean"));
				const v = await cx.suspend(g.promise);
				log.push("continued " + v);
				await cx.suspend(tick());
				log.push("never");
			});
		});
		g.resolve("a");
		Promise.resolve().then(() => c.dispose(r));
		await settle();
		expect(log).toEqual(["continued a", "clean"]);
		expect(t.is(Status.Disposed)).toBe(true);
	});

	test("a lazy task pulled in the window waits for its step, and with no readers re-runs on its next read", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		let runs = 0;
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				runs++;
				const n = cx.get(s);
				const v = await cx.suspend(ds[n].promise);
				return v + n;
			});
		});
		c.peek(t);
		ds[0].resolve(10);
		Promise.resolve().then(() => {
			c.set(s, 1);
			c.peek(t);
		});
		await settle();
		expect(runs).toBe(1);
		expect(t.is(Status.Loading)).toBe(true);
		c.peek(t);
		expect(runs).toBe(2);
		ds[1].resolve(20);
		await settle();
		expect(c.peek(t)).toBe(21);
		c.dispose(r);
	});

	test("a task that called c.equal() before its await is not misread as a held disposal at its step's end", async () => {
		const g = deferred();
		const log = [];
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				cx.equal();
				const v = await cx.suspend(g.promise);
				log.push("step");
				await cx.suspend(tick());
				log.push("after");
				return v;
			});
			r.effect((cx) => {
				cx.get(t);
			});
		});
		g.resolve(5);
		await settle();
		expect(log).toEqual(["step", "after"]);
		expect(c.peek(t)).toBe(5);
		c.dispose(r);
	});

	test("a task another node awaits, re-run in the window, waits for its step, and the waiter gets the new run's value", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		const got = [];
		const r = root((r) => {
			const t = r.task(async (cx) => {
				const n = cx.get(s);
				log.push("start " + n);
				const v = await cx.suspend(ds[n].promise);
				log.push("step " + n);
				return v + n;
			});
			r.spawn(async (cx) => {
				got.push(await cx.suspend(t));
			});
		});
		ds[0].resolve(10);
		Promise.resolve().then(() => c.set(s, 1));
		await settle();
		expect(log).toEqual(["start 0", "step 0", "start 1"]);
		ds[1].resolve(20);
		await settle();
		expect(got).toEqual([21]);
		c.dispose(r);
	});

	test("an EAGER task re-run in the window waits for its step, then re-runs without a read", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				const n = cx.get(s);
				log.push("start " + n);
				const v = await cx.suspend(ds[n].promise);
				log.push("step " + n);
				return v + n;
			}, void 0, Mode.Eager);
		});
		ds[0].resolve(10);
		Promise.resolve().then(() => c.set(s, 1));
		await settle();
		expect(log).toEqual(["start 0", "step 0", "start 1"]);
		ds[1].resolve(20);
		await settle();
		expect(c.peek(t)).toBe(21);
		c.dispose(r);
	});
});

describe("writes from a continuation", () => {
	test("a write after an await lands when the step ends, after the code that follows it", async () => {
		const user = signal(null);
		const log = [];
		const r = root((r) => {
			r.effect((c) => {
				log.push("render " + c.get(user));
			});
			r.spawn(async (c) => {
				const u = await c.suspend(Promise.resolve("ada"));
				c.set(user, u);
				log.push("after set");
			});
		});
		await settle();
		expect(log).toEqual(["render null", "after set", "render ada"]);
		c.dispose(r);
	});

	test("a spawn's write to a signal it read re-runs it once, after the step, and the old run stops at its next suspend", async () => {
		const n = signal(0);
		const log = [];
		const r = root((r) => {
			r.spawn(async (c) => {
				const v = c.get(n);
				log.push("start " + v);
				await c.suspend(Promise.resolve());
				if (v === 0) {
					c.set(n, 1);
					log.push("wrote");
				}
				await c.suspend(Promise.resolve());
				log.push("end " + v);
			});
		});
		await settle();
		expect(log).toEqual(["start 0", "wrote", "start 1", "end 1"]);
		c.dispose(r);
	});

	test("a write that disposes the spawn's own root stops the spawn at its next suspend", async () => {
		const kill = signal(false);
		const log = [];
		let r;
		r = root((r) => {
			r.effect((cx) => {
				if (cx.get(kill)) {
					c.dispose(r);
				}
			});
			r.spawn(async (cx) => {
				await cx.suspend(Promise.resolve());
				cx.set(kill, true);
				log.push("same step");
				await cx.suspend(Promise.resolve());
				log.push("never");
			});
		});
		await settle();
		expect(log).toEqual(["same step"]);
	});

	test("a task continuation that writes its own dep re-runs the task, and the old run's result is dropped", async () => {
		const s = signal(0);
		const runs = [];
		const t = c.task(async (c) => {
			const v = c.get(s);
			runs.push(v);
			if (v > 0) {
				return await c.suspend(new Promise(() => {}));
			}
			await c.suspend(tick());
			c.set(s, 1);
			return "old";
		}, "seed");
		c.effect((c) => {
			c.loading(t);
			c.get(t);
		});
		await settle();
		expect(runs).toEqual([0, 1]);
		expect(t.is(Status.Loading)).toBe(true);
		expect(c.peek(t)).toBe("seed");
	});

	test("a setup's resolve called from a continuation settles the waiting task at once", async () => {
		let resolve;
		let t;
		let seenAfter;
		const r = root((r) => {
			t = r.task((cx) => {
				cx.suspend((res) => {
					resolve = res;
				});
			});
			r.spawn(async (cx) => {
				await cx.suspend(Promise.resolve());
				resolve(9);
				seenAfter = c.peek(t);
			});
		});
		await settle();
		expect(seenAfter).toBe(9);
		c.dispose(r);
	});

	/** A step is one run: the writes a pull makes in it land with the
	 *  step's, when it ends, as in a sync run (round 10, B1). */
	test("a stale compute pulled after an await queues the writes its fn makes until the step ends", async () => {
		const s = signal(1);
		const other = signal(0);
		const log = [];
		const g = deferred();
		const r = root((r) => {
			const X = r.compute((cx) => {
				const v = cx.get(s);
				cx.set(other, v);
				return v * 10;
			});
			r.effect((cx) => {
				const o = cx.get(other);
				if (o === 2) {
					log.push("E other=" + o + " X=" + cx.get(X));
				}
			});
			r.spawn(async (cx) => {
				await cx.suspend(g.promise);
				log.push("W X=" + cx.get(X));
			});
		});
		/** X has no reader that pulls it now: it stays stale. */
		c.set(s, 2);
		g.resolve();
		await settle();
		expect(log).toEqual(["W X=20", "E other=2 X=20"]);
		c.dispose(r);
	});
});

describe("a body that goes on after its run was replaced", () => {
	test("after a plain await in a replaced run, c.version() tells the stale body apart, and c.controller() is an aborted one, not the new run's", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		const ctrls = [];
		const r = root((r) => {
			r.spawn(async (cx) => {
				const n = cx.get(s);
				const v = cx.version();
				if (n === 1) {
					ctrls.push(cx.controller());
				}
				await ds[n].promise;
				log.push(n + (cx.version() === v ? ":current" : ":stale"));
				if (n === 0) {
					ctrls.push(cx.controller());
				}
			});
		});
		c.set(s, 1);
		ds[0].resolve();
		ds[1].resolve();
		await settle();
		expect(log).toEqual(["0:stale", "1:current"]);
		/** The stale body's context has ended: an aborted controller of
		 *  its own, never the new run's. */
		expect(ctrls[1]).not.toBe(ctrls[0]);
		expect(ctrls[1].signal.aborted).toBe(true);
		expect(ctrls[0].signal.aborted).toBe(false);
		c.dispose(r);
	});

	test("a spawn's catch-block await is dropped when the failed task it caught reloads", async () => {
		const s = signal(0);
		const d = deferred();
		const log = [];
		const r = root((r) => {
			const t = r.task((cx) => {
				if (cx.get(s) === 0) {
					throw new Error("first");
				}
				return "ok";
			});
			r.spawn(async (cx) => {
				try {
					log.push(await cx.suspend(t));
				} catch (err) {
					await cx.suspend(d.promise);
					log.push("stale catch");
				}
			});
		});
		c.set(s, 1);
		d.resolve();
		await settle();
		expect(log).toEqual(["ok"]);
		c.dispose(r);
	});

	test("a context outside its run throws: kept past the settle, in a cleanup, in a finalizer", async () => {
		const s = signal(0);
		const s2 = signal(1);
		let ctx;
		const res = [];
		const r = root((r) => {
			r.effect((cx) => {
				cx.get(s);
			});
			r.spawn(async (cx) => {
				cx.get(s2);
				ctx = cx;
				cx.cleanup(() => {
					try {
						cx.get(s);
						res.push("cleanup ok");
					} catch (err) {
						res.push("cleanup threw");
					}
				});
				cx.finalize(() => {
					try {
						cx.suspend(Promise.resolve(1));
						res.push("finalize ok");
					} catch (err) {
						res.push("finalize threw");
					}
				});
				await cx.suspend(tick());
			});
		});
		await settle();
		expect(() => ctx.get(s)).toThrow("Cannot use a context outside its run");
		/** The kept read left no half-linked dep: the re-run does not crash. */
		expect(() => c.set(s2, 2)).not.toThrow();
		expect(res).toEqual(["finalize threw", "cleanup threw"]);
		c.dispose(r);
	});
});

describe("stale results are dropped", () => {
	test("an abort listener that rejects the old request at once does not fail the new run, nor does a late stale rejection", async () => {
		const query = signal("a");
		const reqs = [];
		let results;
		const r = root((r) => {
			results = r.task(query, async (q, c) => {
				const d = deferred();
				if (q === "a") {
					c.controller().signal.addEventListener("abort", () => d.reject(new Error("aborted " + q)));
				}
				reqs.push(d);
				return await c.suspend(d.promise);
			});
			r.effect((c) => {
				c.error(results);
			});
		});
		c.set(query, "b");
		c.set(query, "c");
		reqs[1].reject(new Error("AbortError"));
		await settle();
		expect(results.is(Status.Error)).toBe(false);
		expect(results.is(Status.Loading)).toBe(true);
		reqs[2].resolve("C");
		await settle();
		expect(c.peek(results)).toBe("C");
		c.dispose(r);
	});

	test("a callback waiter with no onReject whose run went stale in the same settle does not report the rejection", async () => {
		for (const array of [false, true]) {
			const g = deferred();
			const log = [];
			const r = root((r) => {
				const T = r.task(async (cx) => await cx.suspend(g.promise));
				const U = r.task(() => 1);
				const X = r.compute((cx) => (cx.error(T) ? "failed" : "ok"));
				r.spawn((cx) => {
					cx.recover((e) => {
						log.push("recover:" + e.error.message);
					});
					if (cx.get(X) === "failed") {
						log.push("fallback");
						return;
					}
					if (array) {
						cx.suspend([T, U], (v) => log.push("v:" + v));
					} else {
						cx.suspend(T, (v) => log.push("v:" + v));
					}
				});
			});
			g.reject(new Error("E"));
			await settle();
			expect(log).toEqual(["fallback"]);
			c.dispose(r);
		}
	});

	test("a stale onReject from a disposed task never runs in the waiter's new run", async () => {
		const go = signal(0);
		let t;
		const log = [];
		c.effect((c) => {
			c.get(go);
			t = c.task((c) => c.suspend(new Promise(() => {})));
		});
		const t2 = c.task((c) => c.suspend(new Promise(() => {})));
		const firstT = t;
		let n = 0;
		const W = c.spawn((c) => {
			const k = ++n;
			c.get(go);
			if (k === 1) {
				c.suspend(firstT, () => log.push("onRes1"), () => log.push("onRej1"));
			} else {
				c.suspend(t2, () => log.push("onRes2"), () => log.push("onRej2"));
			}
		});
		c.set(go, 1);
		await settle();
		expect(n).toBe(2);
		expect(log).toEqual([]);
		expect(W.is(Status.Loading)).toBe(true);
	});

	test("a stale array rejection does not drop the waiter's new array await", async () => {
		const go = signal(0);
		let t;
		const log = [];
		c.effect((c) => {
			c.get(go);
			t = c.task((c) => c.suspend(new Promise(() => {})));
		});
		const d2 = deferred();
		const t2 = c.task((c) => c.suspend(d2.promise));
		const firstT = t;
		let n = 0;
		const W = c.spawn(async (c) => {
			const k = ++n;
			c.get(go);
			c.recover((e) => {
				log.push("recover" + k);
				return true;
			});
			if (k === 1) {
				await c.suspend([firstT, 1]);
				log.push("resumed1");
			} else {
				const [v] = await c.suspend([t2, 2]);
				log.push("resumed2:" + v);
			}
		});
		c.set(go, 1);
		await settle();
		d2.resolve("T2");
		await settle();
		expect(log).toEqual(["resumed2:T2"]);
		expect(W.is(Status.Loading)).toBe(false);
	});

	test("an abort listener that calls the old run's setup resolve does not settle the new run", () => {
		const s = signal(0);
		const seen = [];
		let t;
		const r = root((r) => {
			t = r.task((cx) => {
				const n = cx.get(s);
				cx.suspend((res) => {
					if (n === 0) {
						cx.controller().signal.addEventListener("abort", () => res("old"));
					}
				});
			});
			r.effect((cx) => {
				seen.push(cx.get(t));
			});
		});
		c.set(s, 1);
		expect(t.is(Status.Loading)).toBe(true);
		expect(seen.includes("old")).toBe(false);
		c.dispose(r);
	});
});

describe("what a continuation registers belongs to its run", () => {
	test("a cleanup and a child effect made after an await are torn down on the re-run and on dispose", async () => {
		const url = signal("a");
		const msgIn = signal(0);
		const log = [];
		const r = root((r) => {
			r.spawn(async (c) => {
				const u = c.get(url);
				await c.suspend(Promise.resolve());
				log.push("open " + u);
				c.cleanup(() => log.push("close " + u));
				c.effect((c) => {
					log.push(u + ":" + c.get(msgIn));
				});
			});
		});
		await settle();
		c.set(msgIn, 1);
		c.set(url, "b");
		await settle();
		c.set(msgIn, 2);
		c.dispose(r);
		c.set(msgIn, 3);
		expect(log).toEqual(["open a", "a:0", "a:1", "close a", "open b", "b:1", "b:2", "close b"]);
	});

	test("a cleanup made in a step callback runs on the next re-run", async () => {
		const id = signal(1);
		const log = [];
		const r = root((r) => {
			const t = r.task(id, async (i, c) => await c.suspend(Promise.resolve(i)));
			r.spawn((c) => {
				c.suspend(t, (v) => {
					log.push("got " + v);
					c.cleanup(() => log.push("clean " + v));
				});
			});
		});
		await settle();
		c.set(id, 2);
		await settle();
		expect(log).toEqual(["got 1", "clean 1", "got 2"]);
		c.dispose(r);
	});

	test("a c.recover() made after the first await catches a failure at the second, but does not outlive its run", async () => {
		const s = signal(0);
		const log = [];
		let sp;
		root((c) => {
			c.recover((e) => {
				log.push("root " + msg(e));
			});
			sp = c.spawn(async (c) => {
				const v = c.get(s);
				if (v === 1) {
					throw "sync" + v;
				}
				await c.suspend(tick());
				c.recover((e) => {
					log.push("own " + msg(e));
				});
				await c.suspend(Promise.reject(new Error("second")));
			});
		});
		await settle();
		expect(log).toEqual(["own second"]);
		expect(sp.is(Status.Disposed)).toBe(false);
		c.set(s, 1);
		await settle();
		expect(log).toEqual(["own second", "root sync1"]);
	});

	test("a finalizer made after an await runs when the run completes", async () => {
		const log = [];
		const r = root((r) => {
			r.spawn(async (c) => {
				await c.suspend(Promise.resolve());
				c.finalize(() => log.push("fin"));
				await c.suspend(Promise.resolve());
				log.push("body end");
			});
		});
		await settle();
		expect(log).toEqual(["body end", "fin"]);
		c.dispose(r);
	});
});
