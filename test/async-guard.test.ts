import { describe, test, expect, msg, deferred } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Root, Spawn, SpawnReader, Task } from "#anod";
import type { Deferred } from "#test-runner";

/**
 * The guard c.suspend() puts on a step: a run that re-runs or is
 * disposed before the step is delivered never runs it, a step that is
 * delivered runs as current, and what it writes, refreshes or disposes
 * lands when the step ends.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};



describe("a step is guarded: a stale run never runs it", () => {
	test("a settled task's step runs before the run ends, and a task settling through it settles at once", async () => {
		let p = null;
		let t2!: Task<number>;
		const r = c.root((r) => {
			const t = r.task(() => 5);
			r.spawn((c) => {
				c.suspend(t, (v) => {
					p = v;
				});
			});
			t2 = r.task((c) => c.suspend(t, (v) => v));
		});
		expect(p).toBe(5);
		expect(t2.is(Status.Loading)).toBe(false);
		expect(c.peek(t2)).toBe(5);
		c.dispose(r);
	});

	test("a run that re-runs or is disposed before a resolved source is delivered never runs its step", async () => {
		const n = c.signal(1);
		const got: string[] = [];
		let after = false;
		const r = c.root((r) => {
			const t = r.task(n, (v) => Promise.resolve("T" + v));
			const a = r.task(() => Promise.resolve(1));
			r.spawn((c) => {
				const i = c.get(n);
				c.suspend(t, (v) => {
					got.push(i + ":" + v);
				});
			});
			r.spawn((c) => {
				const i = c.get(n);
				c.suspend([a, 3], ([x]) => {
					got.push(i + ":" + x);
				});
			});
		});
		const gone = c.root((r) => {
			r.spawn((c) => {
				c.suspend(Promise.resolve(42), () => {
					after = true;
				});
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

	test("a task that fails fails the waiting run, and a stale run never reports it", async () => {
		const n = c.signal(1);
		const log: string[] = [];
		let threwSync = false;
		const r = c.root((r) => {
			const t = r.task(() => Promise.reject(new Error("bad")));
			r.spawn((c) => {
				const i = c.get(n);
				c.recover((e) => {
					log.push("recover " + i + " " + msg(e));
				});
				try {
					c.suspend(t, () => {
						log.push("after " + i);
					});
				} catch (e) {
					threwSync = true;
				}
			});
		});
		c.set(n, 2);
		await settle();
		expect(threwSync).toBe(false);
		expect(log).toEqual(["recover 2 bad"]);
		c.dispose(r);
	});

	test("misuse throws at the call: a disposed task, alone or in an array", () => {
		const threw: string[] = [];
		const u = c.task(() => 2);
		c.dispose(u);
		const r = c.root((r) => {
			const t = r.task(() => 1);
			r.spawn((c) => {
				try {
					c.suspend(u, () => {});
				} catch (e) {
					threw.push("task");
				}
			});
			r.spawn((c) => {
				try {
					c.suspend([t, u], () => {});
				} catch (e) {
					threw.push("array");
				}
			});
		});
		expect(threw).toEqual(["task", "array"]);
		c.dispose(r);
	});

	test("a step that disposes its own run, or a run that re-ran, never runs its next step", async () => {
		const log: string[] = [];
		const s = c.signal(0);
		const ds = [deferred<number>(), deferred<number>()];
		let r1!: Root;
		r1 = c.root((r) => {
			r.spawn((c) => {
				c.suspend(tick(), () => {
					/** Disposed while the step runs: its next step must not run. */
					c.dispose(r1);
					c.suspend(Promise.resolve(1), (x) => {
						log.push("resumed:" + (x + 1));
					});
				});
			});
		});
		const r2 = c.root((r) => {
			r.spawn((c) => {
				const n = c.get(s);
				c.suspend(ds[n].promise, (x) => {
					log.push(n + ":" + (x + 1));
				});
			});
		});
		c.set(s, 1);
		ds[0].resolve(10);
		ds[1].resolve(20);
		await settle();
		expect(log).toEqual(["1:21"]);
		c.dispose(r2);
	});

	test("a spawn disposed by its own write in a step does not run its next step on a loading source", async () => {
		const show = c.signal(true);
		const log: ((string | boolean)[] | string)[] = [];
		c.effect((c) => {
			if (!c.get(show)) {
				return;
			}
			c.spawn((c) => {
				c.suspend(tick(), () => {
					c.set(show, false);
					/** Held: the step's own disposal waits until the step ends. */
					log.push(["disposed", c.is(Status.Disposed)]);
					c.suspend(Promise.resolve(1), () => {
						log.push("resumed");
					});
				});
			});
		});
		await settle();
		expect(log).toEqual([["disposed", false]]);
	});

	// CALLBACK BUG: a step whose own write disposes its spawn (the write
	// lands "when the step returns") still runs its next step when that
	// step waits on a settled task: runStep() runs the held settled step in
	// its loop before the first step's writes land, so the disposal comes
	// after. Expected log [["disposed", false]], actual
	// [["disposed", false], "resumed"]. With an await, the settled task
	// resumed a microtask later, after the disposal. Possibly by design
	// (a settled step "runs before the run ends"); needs a decision.
	test("a spawn disposed by its own write in a step does not run its next step on a settled task", async () => {
		const show = c.signal(true);
		const log: ((string | boolean)[] | string)[] = [];
		const settled = c.task(() => 1, 0);
		c.effect((c) => {
			if (!c.get(show)) {
				return;
			}
			c.spawn((c) => {
				c.suspend(tick(), () => {
					c.set(show, false);
					/** Held: the step's own disposal waits until the step ends. */
					log.push(["disposed", c.is(Status.Disposed)]);
					c.suspend(settled, () => {
						log.push("resumed");
					});
				});
			});
		});
		await settle();
		expect(log).toEqual([["disposed", false]]);
	});
});

describe("a re-run or a disposal around a step's delivery", () => {
	test("a re-run queued just after a promise resolves comes after the step it delivers, which never interleaves with it", async () => {
		const s = c.signal(0);
		const ds = [deferred<string>(), deferred<string>()];
		const log: string[] = [];
		const r = c.root((r) => {
			r.spawn((cx) => {
				const n = cx.get(s);
				log.push("start " + n);
				cx.cleanup(() => log.push("clean " + n));
				cx.suspend(ds[n].promise, () => {
					log.push("run " + n + " at s=" + cx.get(s));
				});
			});
		});
		ds[0].resolve("a");
		Promise.resolve().then(() => c.set(s, 1));
		await settle();
		ds[1].resolve("b");
		await settle();
		expect(log).toEqual(["start 0", "run 0 at s=0", "clean 0", "start 1", "run 1 at s=1"]);
		c.dispose(r);
	});

	test("a re-run made after a promise resolves but before its step is delivered drops the step", async () => {
		const s = c.signal(0);
		const ds = [deferred<string>(), deferred<string>()];
		const log: string[] = [];
		const r = c.root((r) => {
			r.spawn((cx) => {
				const n = cx.get(s);
				log.push("start " + n);
				cx.cleanup(() => log.push("clean " + n));
				cx.suspend(ds[n].promise, () => {
					log.push("run " + n + " at s=" + cx.get(s));
				});
			});
		});
		ds[0].resolve("a");
		c.set(s, 1);
		await settle();
		ds[1].resolve("b");
		await settle();
		expect(log).toEqual(["start 0", "clean 0", "start 1", "run 1 at s=1"]);
		c.dispose(r);
	});

	test("a disposal queued just after a promise resolves comes after its step, and the step's next step never runs", async () => {
		const g = deferred();
		const log: string[] = [];
		let sp!: Spawn;
		const r = c.root((r) => {
			sp = r.spawn((cx) => {
				cx.cleanup(() => log.push("clean"));
				cx.suspend(g.promise, (v) => {
					log.push("continued " + v);
					cx.suspend(tick(), () => {
						log.push("never");
					});
				});
			});
		});
		g.resolve("a");
		Promise.resolve().then(() => c.dispose(r));
		await settle();
		expect(log).toEqual(["continued a", "clean"]);
		expect(sp.is(Status.Disposed)).toBe(true);
	});

	test("a re-run around a task's settle, whatever the microtask delay, never interleaves with the old run", async () => {
		for (let delay = 0; delay < 7; delay++) {
			const s = c.signal(0);
			const g = deferred();
			const log: string[] = [];
			const r = c.root((r) => {
				const t = r.task((cx) => cx.suspend(g.promise, (v) => v));
				r.spawn((cx) => {
					const n = cx.get(s);
					log.push("start " + n);
					cx.suspend(t, () => {
						log.push("run " + n);
					});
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

	test("a shield made in a step keeps the run going past its next step when a re-run arrives", async () => {
		const s = c.signal(0);
		const ds = [deferred<string>(), deferred<string>()];
		const log: string[] = [];
		const r = c.root((r) => {
			r.spawn((cx) => {
				const n = cx.get(s);
				cx.suspend(ds[n].promise, () => {
					cx.shield(true);
					cx.suspend(tick(), () => {
						log.push("finished " + n);
					});
				});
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

	test("a write queued from step 1 after step 2's source resolved comes after step 2", async () => {
		const s = c.signal(0);
		const log: string[] = [];
		c.root((r) => {
			r.spawn((c) => {
				const run = c.get(s);
				log.push(run + " start");
				c.suspend(Promise.resolve(1), () => {
					c.suspend(Promise.resolve(2), () => {
						log.push(run + " step 2");
					});
					if (run === 0) {
						Promise.resolve().then(() => {
							c.set(s, 1);
						});
					}
				});
			});
		});
		await settle(20);
		expect(log).toEqual(["0 start", "0 step 2", "1 start", "1 step 2"]);
	});

	test("a spawn stepping through a chain of steps, and a change that arrives during it, restarts the chain once", async () => {
		const s = c.signal(0);
		const log: string[] = [];
		c.root((r) => {
			r.spawn((c) => {
				const run = c.get(s);
				function step(k: number): void {
					if (k === 4) {
						return;
					}
					c.suspend(Promise.resolve(k), () => {
						log.push(run + ":" + k);
						step(k + 1);
					});
					if (run === 0 && k === 2) {
						Promise.resolve().then(() => {
							c.set(s, 1);
						});
					}
				}
				step(0);
			});
		});
		await settle(40);
		const restart = log.indexOf("1:0");
		expect(restart).toBeGreaterThan(-1);
		expect(log.slice(restart)).toEqual(["1:0", "1:1", "1:2", "1:3"]);
	});

	test("two sources resolved in one tick: the first step disposing the second spawn drops the second's step", async () => {
		const dA = deferred();
		const dB = deferred();
		const log: string[] = [];
		const rB = c.root((r) => {
			r.spawn((cx) => {
				cx.suspend(dB.promise, () => {
					log.push("b step");
					cx.suspend(Promise.resolve(), () => {
						log.push("b never");
					});
				});
			});
		});
		const rA = c.root((r) => {
			r.spawn((cx) => {
				cx.suspend(dA.promise, () => {
					cx.dispose(rB);
					log.push("a step");
				});
			});
		});
		dA.resolve();
		dB.resolve();
		await settle();
		expect(log).toEqual(["a step"]);
		c.dispose(rA);
	});

	test("a parent whose child's fetch lands in the same tick runs its step before a change queued after both", async () => {
		const n = c.signal(1);
		let resolveChild!: () => void, resolveParent!: (value: void | PromiseLike<void>) => void;
		const childFetch = new Promise<void>((res) => {
			resolveChild = res;
		});
		const parentFetch = new Promise<void>((res) => {
			resolveParent = res;
		});
		const log: string[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				const v = c.get(n);
				log.push("start " + v);
				if (v === 1) {
					c.spawn((c) => {
						c.suspend(childFetch, () => {
							log.push("child");
						});
					});
					c.suspend(parentFetch, () => {
						log.push("continue " + v);
					});
				}
			});
		});
		resolveChild();
		resolveParent();
		/** A job queued after both resolves. */
		queueMicrotask(() => c.set(n, 2));
		await settle();
		expect(log).toEqual(["start 1", "child", "continue 1", "start 2"]);
		c.dispose(r);
	});

	test("a step that throws reports its error to c.recover() before a re-run queued after it", async () => {
		const n = c.signal(1);
		let release!: () => void;
		const gate = new Promise<void>((res) => {
			release = res;
		});
		const log: string[] = [];
		const r = c.root((r) => {
			r.recover((e) => {
				log.push("root " + msg(e));
			});
			r.spawn((c) => {
				const v = c.get(n);
				c.recover((e) => {
					log.push("recover " + v + " " + msg(e));
				});
				if (v === 1) {
					c.suspend(gate, () => {
						throw new Error("render failed");
					});
				}
			});
		});
		release();
		queueMicrotask(() => c.set(n, 2));
		await settle();
		expect(log).toEqual(["recover 1 render failed"]);
		c.dispose(r);
	});

	test("a task re-run after its source resolved but before its step is delivered drops the step's result", async () => {
		const s = c.signal(0);
		const ds = [deferred<number>(), deferred<number>()];
		const seen: unknown[] = [];
		let t!: Task<number>;
		const r = c.root((r) => {
			t = r.task((cx) => {
				const n = cx.get(s);
				return cx.suspend(ds[n].promise, (v) => v + n);
			});
			r.effect((cx) => {
				seen.push(cx.get(t));
			});
		});
		ds[0].resolve(10);
		c.set(s, 1);
		await settle();
		ds[1].resolve(20);
		await settle();
		expect(seen).not.toContain(10);
		expect(c.peek(t)).toBe(21);
		c.dispose(r);
	});

	test("a task step delivered just before its re-run does not link its reads into the new run", async () => {
		const id = c.signal(1);
		const extra = c.signal(0);
		let release!: () => void;
		const gate = new Promise<void>((res) => {
			release = res;
		});
		let runs = 0;
		const r = c.root((r) => {
			const t = r.task((c) => {
				runs++;
				if (c.get(id) === 1) {
					return c.suspend(gate, () => {
						c.get(extra);
						return "one";
					});
				}
				return c.suspend(new Promise(() => { }), (v) => v);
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

	test("c.refresh() from a task's own step waits for the step to end, and the old run's next step never runs", async () => {
		const g = deferred();
		const log: string[] = [];
		let runs = 0;
		let t!: Task<unknown>;
		const r = c.root((r) => {
			t = r.task((cx) => {
				const n = ++runs;
				log.push("start " + n);
				if (n === 1) {
					return cx.suspend(g.promise, () => {
						cx.refresh();
						log.push("step " + n);
						cx.suspend(tick(), () => {
							log.push("never");
							return n;
						});
					});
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

	test("a task's owner disposed just after its source resolves comes after its step, and the next step never runs", async () => {
		const g = deferred();
		const log: string[] = [];
		let t!: Task<void>;
		const r = c.root((r) => {
			t = r.task((cx) => {
				cx.cleanup(() => log.push("clean"));
				cx.suspend(g.promise, (v) => {
					log.push("continued " + v);
					cx.suspend(tick(), () => {
						log.push("never");
					});
				});
			});
		});
		g.resolve("a");
		Promise.resolve().then(() => c.dispose(r));
		await settle();
		expect(log).toEqual(["continued a", "clean"]);
		expect(t.is(Status.Disposed)).toBe(true);
	});

	test("a lazy task made stale with no readers while its step waits drops the step, and re-runs on its next read", async () => {
		const s = c.signal(0);
		const ds = [deferred<number>(), deferred<number>()];
		let runs = 0;
		let t!: Task<number>;
		const r = c.root((r) => {
			t = r.task((cx) => {
				runs++;
				const n = cx.get(s);
				return cx.suspend(ds[n].promise, (v) => v + n);
			});
		});
		c.peek(t);
		ds[0].resolve(10);
		c.set(s, 1);
		await settle();
		expect(runs).toBe(1);
		expect(c.peek(t)).not.toBe(10);
		expect(runs).toBe(2);
		expect(t.is(Status.Loading)).toBe(true);
		ds[1].resolve(20);
		await settle();
		expect(c.peek(t)).toBe(21);
		c.dispose(r);
	});

	/** A dep change drops the run in flight and aborts its controller: its
	 *  step never runs, so it can't write to state that has moved on. */
	test("a lazy task whose run went stale while loading does not run its step, nor write", async () => {
		const s = c.signal(1);
		const out = c.signal("none");
		const d = deferred<string>();
		const log: string[] = [];
		let ctrl!: AbortController;
		const r = c.root((r) => {
			r.task((cx) => {
				const v = cx.get(s);
				ctrl = cx.controller();
				return cx.suspend(d.promise, (x) => {
					log.push("continued, current=" + cx.current());
					cx.set(out, x + v);
					return x;
				});
			});
		});
		c.set(s, 2);
		expect(ctrl.signal.aborted).toBe(true);
		d.resolve("x");
		await settle();
		expect(log).toEqual([]);
		expect(c.peek(out)).toBe("none");
		c.dispose(r);
	});

	test("a task that called c.equal() before its first step runs its steps to the end", async () => {
		const g = deferred();
		const log: string[] = [];
		let t!: Task<unknown>;
		const r = c.root((r) => {
			t = r.task((cx) => {
				cx.equal();
				return cx.suspend(g.promise, (v) => {
					log.push("step");
					return cx.suspend(tick(), () => {
						log.push("after");
						return v;
					});
				});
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

	test("a task another node waits on, re-run before its step is delivered, drops the step, and the waiter gets the new run's value", async () => {
		const s = c.signal(0);
		const ds = [deferred<number>(), deferred<number>()];
		const log: string[] = [];
		const got: number[] = [];
		const r = c.root((r) => {
			const t = r.task((cx) => {
				const n = cx.get(s);
				log.push("start " + n);
				return cx.suspend(ds[n].promise, (v) => {
					log.push("step " + n);
					return v + n;
				});
			});
			r.spawn((cx) => {
				cx.suspend(t, (v) => {
					got.push(v);
				});
			});
		});
		ds[0].resolve(10);
		c.set(s, 1);
		await settle();
		expect(log).toEqual(["start 0", "start 1"]);
		ds[1].resolve(20);
		await settle();
		expect(got).toEqual([21]);
		c.dispose(r);
	});

	test("an EAGER task re-run before its step is delivered drops the step, and re-runs without a read", async () => {
		const s = c.signal(0);
		const ds = [deferred<number>(), deferred<number>()];
		const log: string[] = [];
		let t!: Task<number | undefined>;
		const r = c.root((r) => {
			t = r.task((cx) => {
				const n = cx.get(s);
				log.push("start " + n);
				return cx.suspend(ds[n].promise, (v) => {
					log.push("step " + n);
					return v + n;
				});
			}, void 0, Mode.Eager);
		});
		ds[0].resolve(10);
		c.set(s, 1);
		await settle();
		expect(log).toEqual(["start 0", "start 1"]);
		ds[1].resolve(20);
		await settle();
		expect(c.peek(t)).toBe(21);
		c.dispose(r);
	});
});

describe("writes from a step", () => {
	test("a write in a step lands when the step ends, after the code that follows it", async () => {
		const user = c.signal(null);
		const log: string[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				log.push("render " + c.get(user));
			});
			r.spawn((c) => {
				c.suspend(Promise.resolve("ada"), (u) => {
					c.set(user, u);
					log.push("after set");
				});
			});
		});
		await settle();
		expect(log).toEqual(["render null", "after set", "render ada"]);
		c.dispose(r);
	});

	test("a spawn's write to a signal it read re-runs it once, after the step, and the old run's next step never runs", async () => {
		const n = c.signal(0);
		const log: string[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				const v = c.get(n);
				log.push("start " + v);
				c.suspend(Promise.resolve(), () => {
					if (v === 0) {
						c.set(n, 1);
						log.push("wrote");
					}
					c.suspend(Promise.resolve(), () => {
						log.push("end " + v);
					});
				});
			});
		});
		await settle();
		expect(log).toEqual(["start 0", "wrote", "start 1", "end 1"]);
		c.dispose(r);
	});

	test("a write that disposes the spawn's own root stops the spawn before its next step", async () => {
		const kill = c.signal(false);
		const log: string[] = [];
		let r;
		r = c.root((r) => {
			r.effect((cx) => {
				if (cx.get(kill)) {
					cx.dispose(r);
				}
			});
			r.spawn((cx) => {
				cx.suspend(Promise.resolve(), () => {
					cx.set(kill, true);
					log.push("same step");
					cx.suspend(Promise.resolve(), () => {
						log.push("never");
					});
				});
			});
		});
		await settle();
		expect(log).toEqual(["same step"]);
	});

	test("a task step that writes its own dep re-runs the task, and the old run's result is dropped", async () => {
		const s = c.signal(0);
		const runs: number[] = [];
		const t = c.task((c) => {
			const v = c.get(s);
			runs.push(v);
			if (v > 0) {
				return c.suspend(new Promise(() => {}), (v) => v);
			}
			return c.suspend(tick(), () => {
				c.set(s, 1);
				return "old";
			});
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

	/** A step is a run: a resolve called in it is queued until the step
	 *  ends, as one called from another node's run is, then settles the
	 *  task in the same tick. (With an await, the continuation ran outside
	 *  any run, and the task settled at the call.) */
	test("a setup's resolve called from a step settles the waiting task when the step ends", async () => {
		let resolve!: (value: number) => void;
		let t!: Task<number>;
		let seenAfter;
		let seenNext;
		const r = c.root((r) => {
			t = r.task<number>((cx) => {
				cx.suspend<number>((res) => {
					resolve = res;
				});
			});
			r.spawn((cx) => {
				cx.suspend(Promise.resolve(), () => {
					resolve(9);
					seenAfter = t.is(Status.Loading);
					Promise.resolve().then(() => {
						seenNext = c.peek(t);
					});
				});
			});
		});
		await settle();
		expect(seenAfter).toBe(true);
		expect(seenNext).toBe(9);
		expect(c.peek(t)).toBe(9);
		c.dispose(r);
	});

	/** A step is one run: the writes a pull makes in it land with the
	 *  step's, when it ends, as in a sync run (round 10, B1). */
	test("a stale compute pulled in a step queues the writes its fn makes until the step ends", async () => {
		const s = c.signal(1);
		const other = c.signal(0);
		const log: string[] = [];
		const g = deferred();
		const r = c.root((r) => {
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
			r.spawn((cx) => {
				cx.suspend(g.promise, () => {
					log.push("W X=" + cx.get(X));
				});
			});
		});
		/** X has no reader that pulls it now: it stays stale. */
		c.set(s, 2);
		g.resolve();
		await settle();
		expect(log).toEqual(["W X=20", "E other=2 X=20"]);
		c.dispose(r);
	});

	/** Two spawns' steps resume from one promise, each a read-modify-write
	 *  of s through c.peek: each step's writes land when it ends, whether
	 *  it returns or ends at a further c.suspend(), before the second
	 *  step runs, so no increment is lost. */
	test("a second step on the same promise sees the writes of a first, whether it returned or ended at a c.suspend()", async () => {
		for (const suspends of [false, true]) {
			const s = c.signal(0);
			const d = deferred();
			const r = c.root((r) => {
				for (let i = 0; i < 2; i++) {
					r.spawn((cx) => {
						cx.suspend(d.promise, () => {
							cx.set(s, cx.peek(s) + 1);
							if (suspends) {
								cx.suspend(new Promise(() => {}), () => {});
							}
						});
					});
				}
			});
			d.resolve();
			await settle();
			expect([suspends, c.peek(s)]).toEqual([suspends, 2]);
			c.dispose(r);
		}
	});
});

describe("a body that goes on after its run was replaced", () => {
	test("in a plain promise callback of a replaced run, c.version() tells the stale code apart, and c.controller() is an aborted one, not the new run's", async () => {
		const s = c.signal(0);
		const ds = [deferred<number>(), deferred<number>()];
		const log: string[] = [];
		const ctrls: AbortController[] = [];
		const r = c.root((r) => {
			r.spawn((cx) => {
				const n = cx.get(s);
				const v = cx.version();
				if (n === 1) {
					ctrls.push(cx.controller());
				}
				/** A callback anod does not know about: it runs, stale or not. */
				ds[n].promise.then(() => {
					log.push(n + (cx.version() === v ? ":current" : ":stale"));
					if (n === 0) {
						ctrls.push(cx.controller());
					}
				});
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

	test("a spawn's onReject step is dropped when the failed task it caught reloads", async () => {
		const s = c.signal(0);
		const d = deferred();
		const log: string[] = [];
		const r = c.root((r) => {
			const t = r.task((cx) => {
				if (cx.get(s) === 0) {
					throw new Error("first");
				}
				return "ok";
			});
			r.spawn((cx) => {
				cx.suspend(
					t,
					(v) => {
						log.push(v);
					},
					(err) => {
						cx.suspend(d.promise, () => {
							log.push("stale catch");
						});
					}
				);
			});
		});
		c.set(s, 1);
		d.resolve();
		await settle();
		expect(log).toEqual(["ok"]);
		c.dispose(r);
	});

	test("a context outside its run throws: kept past the settle, in a cleanup, in a finalizer", async () => {
		const s = c.signal(0);
		const s2 = c.signal(1);
		let ctx!: SpawnReader;
		const res: string[] = [];
		const r = c.root((r) => {
			r.effect((cx) => {
				cx.get(s);
			});
			r.spawn((cx) => {
				cx.get(s2);
				// oxlint-disable-next-line anod/no-context-escape -- pins that a kept context throws outside its run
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
						cx.suspend(Promise.resolve(1), () => {});
						res.push("finalize ok");
					} catch (err) {
						res.push("finalize threw");
					}
				});
				cx.suspend(tick(), () => {});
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
		const query = c.signal("a");
		const reqs: Deferred<unknown>[] = [];
		let results!: Task<unknown>;
		const r = c.root((r) => {
			results = r.task(query, (q, c) => {
				const d = deferred();
				if (q === "a") {
					c.controller().signal.addEventListener("abort", () => d.reject(new Error("aborted " + q)));
				}
				reqs.push(d);
				return c.suspend(d.promise, (v) => v);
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
			const log: string[] = [];
			const r = c.root((r) => {
				const T = r.task((cx) => cx.suspend(g.promise, (v) => v));
				const U = r.task(() => 1);
				const X = r.compute((cx) => (cx.error(T) ? "failed" : "ok"));
				r.spawn((cx) => {
					cx.recover((e) => {
						log.push("recover:" + (e.error as Error).message);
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
		const go = c.signal(0);
		let t;
		const log: string[] = [];
		c.effect((c) => {
			c.get(go);
			t = c.task(() => new Promise(() => {}));
		});
		const t2 = c.task(() => new Promise(() => {}));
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
		const go = c.signal(0);
		let t;
		const log: string[] = [];
		c.effect((c) => {
			c.get(go);
			t = c.task(() => new Promise(() => {}));
		});
		const d2 = deferred();
		const t2 = c.task(() => d2.promise);
		const firstT = t;
		let n = 0;
		const W = c.spawn((c) => {
			const k = ++n;
			c.get(go);
			c.recover((e) => {
				log.push("recover" + k);
				return true;
			});
			if (k === 1) {
				c.suspend([firstT, 1], () => {
					log.push("resumed1");
				});
			} else {
				c.suspend([t2, 2], ([v]) => {
					log.push("resumed2:" + v);
				});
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
		const s = c.signal(0);
		const seen: unknown[] = [];
		let t!: Task<void>;
		const r = c.root((r) => {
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

describe("what a step registers belongs to its run", () => {
	test("a cleanup and a child effect made in a step are torn down on the re-run and on dispose", async () => {
		const url = c.signal("a");
		const msgIn = c.signal(0);
		const log: string[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				const u = c.get(url);
				c.suspend(Promise.resolve(), () => {
					log.push("open " + u);
					c.cleanup(() => log.push("close " + u));
					c.effect((c) => {
						log.push(u + ":" + c.get(msgIn));
					});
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
		const id = c.signal(1);
		const log: string[] = [];
		const r = c.root((r) => {
			const t = r.task(id, (i, c) => c.suspend(Promise.resolve(i), (v) => v));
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

	test("a c.recover() made in the first step catches a failure of the second, but does not outlive its run", async () => {
		const s = c.signal(0);
		const log: string[] = [];
		let sp!: Spawn;
		c.root((c) => {
			c.recover((e) => {
				log.push("root " + msg(e));
			});
			sp = c.spawn((c) => {
				const v = c.get(s);
				if (v === 1) {
					throw "sync" + v;
				}
				c.suspend(tick(), () => {
					c.recover((e) => {
						log.push("own " + msg(e));
					});
					c.suspend(Promise.reject(new Error("second")), () => {});
				});
			});
		});
		await settle();
		expect(log).toEqual(["own second"]);
		expect(sp.is(Status.Disposed)).toBe(false);
		c.set(s, 1);
		await settle();
		expect(log).toEqual(["own second", "root sync1"]);
	});

	test("a finalizer made in a step runs when the run completes", async () => {
		const log: string[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				c.suspend(Promise.resolve(), () => {
					c.finalize(() => log.push("fin"));
					c.suspend(Promise.resolve(), () => {
						log.push("body end");
					});
				});
			});
		});
		await settle();
		expect(log).toEqual(["body end", "fin"]);
		c.dispose(r);
	});
});
