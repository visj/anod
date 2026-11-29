import { describe, test, expect, SRC, msg, deferred } from "#test-runner";
import { c, Mode, Status, Defect } from "#anod";
import { spawnSync } from "node:child_process";
import type { Root, Spawn, Task } from "#anod";
import type { Deferred } from "#test-runner";

/**
 * Round 10, the async runtime itself: interleavings where two things
 * coincide in one microtask, one settle or one pass of resumeWaiters.
 */

const tick = () => Promise.resolve();
const settle = async (n = 20) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};



/** Runs body in a fresh process, for an unhandled rejection anod throws by design. Prints JSON. */
/** T is the shape of what the body prints. */
function runIsolated<T = unknown>(body: string): T {
	const src = new URL("../../src/index.js", import.meta.url).href;
	const script =
		`import { c, Status, Defect } from ${JSON.stringify(src)};\n` +
		`function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }\n` +
		body;
	const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
	const out = spawnSync(process.execPath, args, { encoding: "utf8" });
	try {
		return JSON.parse(out.stdout.trim());
	} catch (e) {
		throw new Error("isolated run failed: " + out.stdout + out.stderr);
	}
}

describe("findings", () => {
	/**
	 * VERDICT: BUG. After a spawn calls c.fatal() in its callback step,
	 * a sibling spawn of the same tree that waits on the same task still
	 * runs its callback, in the same pass, and its write to a signal of
	 * another tree lands. errors.md §Fatal errors: "It ends the tree the
	 * moment it's called ... the tree is ended already, and nothing in it
	 * runs again." In the sync graph the sibling is skipped (sweepTree
	 * clears its STALE bit and flushEffects skips FLAG_DISPOSING).
	 * Root cause: settleNotify pass 4 (resumeWaiters -> deliver ->
	 * stepOf -> runDelivery -> relay) checks only FLAG_DISPOSED (deliver,
	 * isLive) and isCurrent(), which treats a swept (FLAG_DISPOSING) node
	 * as still running its own run. killTree swept the sibling, but the
	 * disposal waits for the transaction's flush, after resumeWaiters.
	 * Fix: deliver()/relay() skip a node with isKilled(node) (KILLED is
	 * non-empty only until the flush ends). Hot path? no.
	 * SKEPTIC: CONFIRMED — matches the sync graph's skip and errors.md "nothing in it runs again"; adding `!isKilled(awaiter)` to deliver() makes it pass with no other test changing.
	 */
	test("after c.fatal() in one waiter's callback, a sibling waiter of the same tree does not run its callback", () => {
		let resolveT!: (value: number) => void, t!: Task<number>;
		const out = c.signal(0);
		const log: string[] = [];
		c.root((c) => {
			t = c.task<number>((c) => {
				c.suspend<number>((res) => {
					resolveT = res;
				});
			});
			c.effect((c) => {
				log.push("out " + c.get(out));
			});
		});
		c.root((c) => {
			c.spawn((c) => {
				c.suspend(t, () => {
					c.fatal("stop");
				});
			});
			c.spawn((c) => {
				c.suspend(t, (v) => {
					log.push("sibling ran");
					c.set(out, v);
				});
			});
		});
		let thrown;
		try {
			resolveT(1);
		} catch (e) {
			thrown = e;
		}
		expect(thrown.type).toBe(Defect.Fatal);
		expect(log).toEqual(["out 0"]);
	});

	/**
	 * VERDICT: BUG. The await form: a spawn calls c.fatal() in a step
	 * after an await; a sibling spawn of the same tree whose promise
	 * resolved in the same tick still runs its continuation (the guard
	 * lets it through), and its write lands after the root's cleanup.
	 * errors.md: "After an await ... the tree is torn down when the step
	 * ends", but also "nothing in it runs again". Root cause: guardAwait
	 * -> holdStep() checks isLive() only; the sibling is swept
	 * (FLAG_DISPOSING) and in KILLED, but not DISPOSED until endTick's
	 * flush. Fix: holdStep() returns false for a node in a killed tree
	 * (isKilled). Hot path? no (the guard's reaction).
	 * SKEPTIC: TEST WRONG (bug behind it, fixed the test) — the sibling's guard ran before A's continuation called c.fatal(), so the continuation was already let through and no engine can stop it ("sibling continued" is unavoidable; the proposed holdStep isKilled check does not help, tried). The real bug: its write is queued in the same tick and lands AFTER the killed tree's teardown ("root cleanup", then "out 1"). The test now asserts only that the write doesn't land. Related lead: a held continuation let through before a dispose(true) also writes after its root's cleanup, and c.set() does not throw ENDED.
	 * PORTED to callbacks (2026-11-28). With callback steps there is no
	 * guard window: the sibling's step is checked when its promise resolves,
	 * after the fatal ended the tree, so it never runs.
	 */
	test("after c.fatal() in a step, a sibling's step of the same tree does not run nor write", () => {
		const res = runIsolated<{ log: string[]; rejected: unknown[] }>(`
			const out = c.signal(0);
			const log = [];
			const rejected = [];
			process.on("unhandledRejection", (e) => rejected.push(e && e.type));
			const dA = deferred(), dB = deferred();
			c.root((c) => { c.effect((c) => log.push("out " + c.get(out))); });
			c.root((c) => {
				c.cleanup(() => log.push("root cleanup"));
				c.spawn((c) => {
					c.suspend(dA.promise, () => {
						try { c.fatal("stop"); } catch (e) {}
					});
				});
				c.spawn((c) => {
					c.suspend(dB.promise, () => {
						log.push("sibling continued");
						c.set(out, 1);
					});
				});
			});
			dA.resolve();
			dB.resolve();
			setTimeout(() => console.log(JSON.stringify({ log, rejected })), 20);
		`);
		expect(res.rejected).toEqual([Defect.Fatal]);
		expect(res.log).toEqual(["out 0", "root cleanup"]);
	});

	/**
	 * BY DESIGN (D2, 2026-11-27). Was a bug when node.dispose(true) ran at
	 * once in a step. c.dispose() in a step lands when the step ends, with
	 * its writes, so a step queued in the same tick, released before that,
	 * runs on a live root: its write is made before the disposal lands, and
	 * lands in the same flush, after it, as two steps' writes do.
	 * PORTED to callbacks (2026-11-28). With callback steps nothing is
	 * released ahead of time: a step resolved in the same tick, after the
	 * dispose's step returned, finds its root disposed and never runs.
	 */
	test("a step resolved in the same tick, after a step's dispose(true) landed, never runs", async () => {
		const out = c.signal(0);
		const log: string[] = [];
		const dA = deferred(), dB = deferred();
		const r0 = c.root((c) => { c.effect((c) => { log.push("out " + c.get(out)); }); });
		let rb!: Root;
		const ra = c.root((c) => {
			c.spawn((c) => {
				c.suspend(dA.promise, () => {
					c.dispose(rb, true);
				});
			});
		});
		rb = c.root((c) => {
			c.cleanup(() => log.push("rootB cleanup"));
			c.spawn((c) => {
				c.suspend(dB.promise, () => {
					try { c.set(out, 1); } catch (e) { log.push("set threw"); }
				});
			});
		});
		dA.resolve();
		dB.resolve();
		await new Promise((r) => setTimeout(r, 20));
		expect(log).toEqual(["out 0", "rootB cleanup"]);
		c.dispose(ra);
		c.dispose(r0);
	});

	test("a step resolved after a step's dispose(true) has landed never runs", async () => {
		const out = c.signal(0);
		const log: string[] = [];
		const dA = deferred(), dB = deferred();
		const r0 = c.root((c) => { c.effect((c) => { log.push("out " + c.get(out)); }); });
		let rb!: Root;
		const ra = c.root((c) => {
			c.spawn((c) => {
				c.suspend(dA.promise, () => {
					c.dispose(rb, true);
				});
			});
		});
		rb = c.root((c) => {
			c.cleanup(() => log.push("rootB cleanup"));
			c.spawn((c) => {
				c.suspend(dB.promise, () => {
					try { c.set(out, 1); } catch (e) { log.push("set threw"); }
				});
			});
		});
		dA.resolve();
		await new Promise((r) => setTimeout(r, 0));
		expect(log).toEqual(["out 0", "rootB cleanup"]);
		dB.resolve();
		await new Promise((r) => setTimeout(r, 20));
		expect(log).toEqual(["out 0", "rootB cleanup"]);
		c.dispose(ra);
		c.dispose(r0);
	});

	/**
	 * Was unclear: a lazy task (no reader pulling it) whose dep changes
	 * while it loads has its run dropped and its controller aborted
	 * (round 9 U2), yet the code after its wait on p still ran when p
	 * resolved: c.current() said true, and its writes through c landed.
	 * Only its return value was dropped (isCurrent at the settle).
	 * README §Async is a node: "When what it reads changes, the run in
	 * flight is dropped"; async.md: "A stale async result can't write to
	 * state that has moved on." Now the step is run through relay(),
	 * which asks isCurrent(): a run that went stale never runs its step.
	 * Hot path? no.
	 */
	test("a lazy task whose run went stale while loading does not run its step, nor write", async () => {
		const s = c.signal(1);
		const out = c.signal("none");
		const d = deferred<string>();
		const log: string[] = [];
		let ctrl!: AbortController;
		const r = c.root((c) => {
			c.task((c) => {
				const v = c.get(s);
				ctrl = c.controller();
				return c.suspend(d.promise, (x) => {
					log.push("continued, current=" + c.current());
					c.set(out, x + v);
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

	/**
	 * VERDICT: UNCLEAR. A spawn held for a guarded step (FLAG_HOLD) when
	 * its owner effect re-runs is disposed once the step ends. Its
	 * cleanup's error then goes to the handler of the owner's NEW run.
	 * Without the hold (the owner re-runs while the spawn waits), the same
	 * error goes to the owner's OLD run's handler (clearRun asks the
	 * handlers before takeHooks drops them). Decided U3 (round 9; pinned
	 * in test/error-async.test.js "a held continuation that throws after
	 * its owner re-ran: its own handler is asked, and the owner's new run
	 * is not") and the comment in EffectProto._settle ("the owner's
	 * handlers are now those of a run it does not belong to") rule out the
	 * new run's handlers for the run's error; the teardown's error takes a
	 * path that ignores that rule. Root cause: replayHold -> disposeHeld()
	 * -> raise(owner, error) with node._owner, the live owner that has
	 * re-run. Options: (a) a held child whose owner moved on raises its
	 * teardown error past the owner (bubble from owner._owner) or to the
	 * caller (collect); (b) accept and document. Hot path? no.
	 * SKEPTIC: CONFIRMED — reproduced both paths (no hold: "owner0 cleanup0"; held: "owner1 cleanup0"); the U3 rule is exactly "an error must not land in the handler of a run it does not belong to", and disposeHeld's raise(owner) ignores it. Low severity (teardown errors only); relies on the documented guard-to-continuation window, so it is deterministic.
	 */
	/** Since 2026-11-26 the owner waits for the continuation, so the spawn
	 *  is disposed in the owner's own teardown: run 0's handler is asked.
	 *  PORTED to callbacks (2026-11-28). There is no held window: the step
	 *  runs, then the owner re-runs and disposes the spawn in its teardown. */
	test("a spawn whose step ran, disposed by its owner's re-run: its cleanup's error does not reach the owner's new run's handler", () => {
		const res = runIsolated<{ log: string[]; rejected: unknown[] }>(`
			const route = c.signal(0);
			const log = [];
			const rejected = [];
			process.on("unhandledRejection", (e) => rejected.push(e && e.error));
			let res, go;
			const q = new Promise((r) => (go = r));
			/** Queued after the guard's check, before the continuation: re-runs the owner while the spawn is held. */
			q.then(() => c.set(route, 1));
			c.root((r) => {
				r.recover((err) => { log.push("root " + err.error); });
				r.effect((cx) => {
					const v = cx.get(route);
					cx.recover((err) => { log.push("owner" + v + " " + err.error); });
					cx.spawn((cx) => {
						cx.cleanup(() => {
							throw "cleanup" + v;
						});
						if (v === 0) {
							cx.suspend(new Promise((r) => (res = r)), () => {
								log.push("continued");
							});
						}
					});
				});
			});
			res();
			go();
			setTimeout(() => console.log(JSON.stringify({ log, rejected })), 20);
		`);
		expect(res.log).toEqual(["continued", "owner0 cleanup0"]);
		expect(res.rejected).toEqual([]);
	});

});

describe("pinned (passing)", () => {
	test("a reader parked on a task that rejects gets the error once; after the task reloads, its next run gets the value", async () => {
		const s = c.signal(1);
		const ds: Deferred<unknown>[] = [];
		const got: unknown[][] = [];
		const r = c.root((c) => {
			c.recover(() => { });
			const t = c.task(s, (v, c) => {
				const d = deferred();
				ds.push(d);
				return c.suspend(d.promise, (x) => x);
			});
			c.spawn((c) => {
				c.suspend(t, (v) => {
					got.push(["ok", v]);
				}, (e) => {
					got.push(["err", msg(e)]);
				});
			});
		});
		ds[0].reject(new Error("boom"));
		await settle();
		expect(got).toEqual([["err", "boom"]]);
		c.set(s, 2);
		await settle();
		ds[1].resolve(5);
		await settle();
		expect(got).toEqual([["err", "boom"], ["ok", 5]]);
		c.dispose(r);
	});

	test("a reader that parks on a failed task while it reloads gets the reload's value, not the old error", async () => {
		const s = c.signal(1);
		const ds: Deferred<unknown>[] = [];
		const got: unknown[] = [];
		let t!: Task<unknown>;
		const r = c.root((c) => {
			t = c.task(s, (v, c) => {
				const d = deferred();
				ds.push(d);
				return c.suspend(d.promise, (x) => x);
			});
		});
		ds[0].reject(new Error("boom"));
		await settle();
		c.set(s, 2);
		const r2 = c.root((c) => {
			c.spawn((c) => {
				c.suspend(t, (v) => {
					got.push(["ok", v]);
				}, (e) => {
					got.push(["err", msg(e)]);
				});
			});
		});
		await settle();
		ds[1].resolve(7);
		await settle();
		expect(got).toEqual([["ok", 7]]);
		c.dispose(r);
		c.dispose(r2);
	});

	/** Reads engine fields, which the dist build renames. */
	(SRC ? test : test.skip)("a waiter disposed before the task settles leaves the task's waiter list", async () => {
		const d = deferred<number>();
		let t!: Task<number>;
		const r = c.root((c) => {
			t = c.task((c) => c.suspend(d.promise, (x) => x));
		});
		const r2 = c.root((c) => {
			c.spawn((c) => {
				c.suspend(t, () => { });
			});
		});
		expect((t._fib!._wait1 !== null ? 1 : 0) + (t._fib!._waiters === null ? 0 : t._fib!._waiters.length)).toBe(1);
		c.dispose(r2);
		expect(t._fib!._wait1).toBe(null);
		d.resolve(1);
		await settle();
		expect(c.peek(t)).toBe(1);
		c.dispose(r);
	});

	test("a chain: a callback suspend on a loading task whose callback suspends on a promise settles once both have", async () => {
		const d = deferred<number>();
		const d2 = deferred<number>();
		let t!: Task<number>;
		const r = c.root((c) => {
			const u = c.task((c) => c.suspend(d.promise, (x) => x));
			t = c.task((c) => c.suspend(u, (a) => c.suspend(d2.promise, (b) => a + b)));
		});
		expect(t.is(Status.Loading)).toBe(true);
		d.resolve(1);
		await settle();
		expect(t.is(Status.Loading)).toBe(true);
		d2.resolve(2);
		await settle();
		expect(c.peek(t)).toBe(3);
		expect(t.is(Status.Loading)).toBe(false);
		c.dispose(r);
	});

	/** Reads engine fields, which the dist build renames. */
	(SRC ? test : test.skip)("growth: 300 re-runs of tasks that wait on arrays and promises, with a spawn waiting on them, leave no growth", async () => {
		const s = c.signal(0);
		let t!: Task<number>, sp!: Spawn, u!: Task<number>;
		const r = c.root((c) => {
			u = c.task(s, (v, c) => c.suspend(Promise.resolve(), () => v));
			t = c.task((c) => {
				const v = c.get(s);
				return c.suspend([u, Promise.resolve(1)], ([a]) => {
					c.cleanup(() => { });
					return a + v;
				});
			});
			sp = c.spawn((c) => {
				c.suspend(t, (x) => {
					c.cleanup(() => { });
					c.controller();
					return x;
				});
			});
		});
		for (let i = 1; i <= 300; i++) {
			c.set(s, i);
			if (i % 3 === 0) {
				await settle(4);
			}
		}
		await settle(40);
		expect(c.peek(t)).toBe(600);
		expect(u._fib!._wait1).toBe(null);
		expect(t._fib!._wait1).toBe(null);
		expect(t._fib!._responds === null || t._fib!._responds.length === 0).toBe(true);
		expect(sp._fib!._responds === null || sp._fib!._responds.length === 0).toBe(true);
		expect(typeof t._hooks).toBe("function");
		expect(typeof sp._hooks).toBe("function");
		expect((s._subs ? s._subs.length / 2 : 0) + (s._sub1 ? 1 : 0)).toBe(2);
		c.dispose(r);
	});

	test("a shielded spawn waiting on a child task it owns while its root's disposal waits: the task settles, the spawn finishes, then teardown", async () => {
		const d = deferred();
		const log: string[] = [];
		const r = c.root((c) => {
			c.cleanup(() => log.push("root cleanup"));
			c.spawn((c) => {
				c.shield(true);
				const t = c.task((c) => {
					c.cleanup(() => log.push("task cleanup"));
					return c.suspend(d.promise, (x) => x);
				});
				c.cleanup(() => log.push("spawn cleanup"));
				c.suspend(t, (v) => {
					log.push("got " + v);
				});
			});
		});
		c.dispose(r);
		expect(log).toEqual([]);
		d.resolve(5);
		await settle();
		expect(log).toEqual(["got 5", "task cleanup", "spawn cleanup", "root cleanup"]);
	});

	test("an owner's re-run that waited for a shielded child runs once, with the last value", async () => {
		const s = c.signal(1);
		const ds: Deferred<unknown>[] = [];
		const log: string[] = [];
		const r = c.root((c) => {
			c.effect((c) => {
				const v = c.get(s);
				log.push("owner " + v);
				c.spawn((c) => {
					c.shield(true);
					const d = deferred();
					ds.push(d);
					c.cleanup(() => log.push("cleanup " + v));
					c.suspend(d.promise, () => {
						log.push("done " + v);
					});
				});
			});
		});
		c.set(s, 2);
		c.set(s, 3);
		expect(log).toEqual(["owner 1"]);
		ds[0].resolve();
		await settle();
		expect(log).toEqual(["owner 1", "done 1", "cleanup 1", "owner 3"]);
		expect(ds.length).toBe(2);
		c.dispose(r, true);
	});

	test("nested shields: the outer ends first, its change waits for the inner shield, then it re-runs once", async () => {
		const s = c.signal(1);
		const ds: Deferred<unknown>[] = [];
		const log: string[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				const v = c.get(s);
				c.shield(true);
				log.push("outer " + v);
				c.spawn((c) => {
					c.shield(true);
					const d = deferred();
					ds.push(d);
					c.suspend(d.promise, () => {
						log.push("inner done " + v);
					});
				});
				c.suspend(Promise.resolve(), () => {
					log.push("outer done " + v);
				});
			});
		});
		await settle();
		c.set(s, 2);
		await settle();
		expect(log).toEqual(["outer 1", "outer done 1"]);
		ds[0].resolve();
		await settle();
		expect(log).toEqual(["outer 1", "outer done 1", "inner done 1", "outer 2", "outer done 2"]);
		c.dispose(r, true);
	});

	test("another spawn's step writes a loading task and its answer comes a microtask later: the write wins", async () => {
		const d = deferred();
		const gate = deferred();
		let t!: Task<unknown>;
		const r = c.root((c) => {
			t = c.task((c) => c.suspend(d.promise, (x) => x));
			c.spawn((c) => {
				c.suspend(gate.promise, () => {
					c.set(t, "w");
					d.resolve("answer");
					c.suspend(new Promise(() => { }), () => { });
				});
			});
		});
		gate.resolve();
		await settle();
		expect(c.peek(t)).toBe("w");
		expect(t.is(Status.Loading)).toBe(false);
		c.dispose(r);
	});

	test("an eager task with a parked reader: two dep changes, the reader resumes once with the last value", async () => {
		const s = c.signal(1);
		const ds: [number, Deferred<unknown>][] = [];
		const got: (string | Mode)[] = [];
		const r = c.root((c) => {
			const t = c.task(
				s,
				(v, c) => {
					const d = deferred();
					ds.push([v, d]);
					return c.suspend(d.promise, (x) => v + ":" + x);
				},
				Mode.Eager
			);
			c.spawn((c) => {
				c.suspend(t, (v) => {
					got.push(v);
				});
			});
		});
		c.set(s, 2);
		c.set(s, 3);
		expect(ds.map((x) => x[0])).toEqual([1, 2, 3]);
		ds[0][1].resolve("a");
		ds[1][1].resolve("b");
		await settle();
		expect(got).toEqual([]);
		ds[2][1].resolve("c");
		await settle();
		expect(got).toEqual(["3:c"]);
		c.dispose(r);
	});

	test("a callback resolve whose settle makes an effect throw, unhandled: the resolve call throws the Defect", () => {
		let res!: (value: number) => void;
		c.root((c) => {
			const t = c.task<number>((c) => {
				c.suspend<number>((resolve) => {
					res = resolve;
				});
			});
			c.effect((c) => {
				if (c.get(t) === 1) {
					throw "bad";
				}
			});
		});
		let thrown;
		try {
			res(1);
		} catch (e) {
			thrown = e;
		}
		expect(thrown.error).toBe("bad");
		expect(thrown.type).toBe(Defect.Panic);
	});

	test("dispose(true) while one spawn waits in a later step and a sibling is shielded: both torn down, neither step runs", async () => {
		const d = deferred();
		const d2 = deferred();
		const log: string[] = [];
		const r = c.root((c) => {
			c.cleanup(() => log.push("root"));
			c.spawn((c) => {
				c.cleanup(() => log.push("held"));
				c.suspend(d.promise, () => {
					log.push("held step");
					c.suspend(new Promise<void>((res) => setTimeout(res, 0)), () => {
						log.push("held never");
					});
				});
			});
			c.spawn((c) => {
				c.shield(true);
				c.cleanup(() => log.push("shielded"));
				c.suspend(d2.promise, () => {
					log.push("shielded never");
				});
			});
		});
		d.resolve();
		await settle();
		expect(log).toEqual(["held step"]);
		c.dispose(r, true);
		expect(log).toEqual(["held step", "shielded", "held", "root"]);
		await new Promise<void>((res) => setTimeout(res, 0));
		await settle();
		d2.resolve();
		await settle();
		expect(log).toEqual(["held step", "shielded", "held", "root"]);
	});

	test("a shielded spawn that throws after its root's disposal began waiting: the root's handler gets it, then teardown", async () => {
		const d = deferred();
		const log: string[] = [];
		const r = c.root((c) => {
			c.recover((e) => log.push("root handler " + e.error));
			c.cleanup(() => log.push("root cleanup"));
			c.spawn((c) => {
				c.shield(true);
				c.cleanup(() => log.push("spawn cleanup"));
				c.suspend(d.promise, () => {
					throw "late";
				});
			});
		});
		c.dispose(r);
		d.resolve();
		await settle();
		expect(log).toEqual(["root handler late", "spawn cleanup", "root cleanup"]);
	});

	test("a write to a task in the same microtask as its answer, with a reader parked: the reader gets the write", async () => {
		const d = deferred();
		const got: unknown[] = [];
		let t!: Task<unknown>;
		const r = c.root((c) => {
			t = c.task((c) => c.suspend(d.promise, (x) => x));
			c.spawn((c) => {
				c.suspend(t, (v) => {
					got.push(v);
				});
			});
		});
		d.resolve("answer");
		c.set(t, "w");
		await settle();
		expect(got).toEqual(["w"]);
		expect(c.peek(t)).toBe("w");
		c.dispose(r);
	});

	test("two callback waiters: the first one's write re-runs the task; the second ends with the reload's value", async () => {
		const s = c.signal(1);
		const ds: Deferred<string>[] = [];
		const got: string[] = [];
		const r = c.root((c) => {
			const t = c.task(s, (v, c) => {
				const d = deferred<string>();
				ds.push(d);
				return c.suspend(d.promise, (x) => v + x);
			});
			const a = c.task((c) =>
				c.suspend(t, (v) => {
					c.set(s, 2);
					return "a" + v;
				})
			);
			c.spawn((c) => {
				c.suspend(t, (v) => {
					got.push("b" + v);
				});
			});
			c.effect((c) => {
				c.get(a);
			});
		});
		ds[0].resolve("x");
		await settle();
		ds[1].resolve("y");
		await settle();
		expect(got[got.length - 1]).toBe("b2y");
		c.dispose(r);
	});

	test("an earlier waiter's settle flush disposes a later waiter in the same pass: the later one's callback never runs", () => {
		let resolveT!: (value: unknown) => void, t!: Task<void>;
		const log: string[] = [];
		c.root((c) => {
			t = c.task((c) => {
				c.suspend((res) => {
					resolveT = res;
				});
			});
		});
		let r2!: Root;
		c.root((c) => {
			const w1 = c.task((c) => c.suspend(t, (v) => "w1:" + v));
			c.effect((c) => {
				if (c.get(w1) !== void 0) {
					log.push("dispose r2");
					c.dispose(r2);
				}
			});
		});
		r2 = c.root((c) => {
			c.spawn((c) => {
				c.suspend(t, (v) => {
					log.push("w2 " + v);
				});
			});
		});
		resolveT(1);
		expect(log).toEqual(["dispose r2"]);
	});
});
