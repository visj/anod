import { describe, test, expect, SRC } from "#test-runner";
import { signal, root, c, Mode, Status, Defect } from "#anod";
import { spawnSync } from "node:child_process";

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

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function msg(err) {
	if (err === null || err === void 0) {
		return err;
	}
	const e = err.error !== void 0 ? err.error : err;
	return e instanceof Error ? e.message : e;
}

/** Runs body in a fresh process, for an unhandled rejection anod throws by design. Prints JSON. */
function runIsolated(body) {
	const src = new URL("../../src/index.js", import.meta.url).href;
	const script =
		`import { root, signal, c, Status, Defect } from ${JSON.stringify(src)};\n` +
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
	 * VERDICT: BUG. A generator that does `yield c.suspend(p)` (the
	 * mechanical translation of `await c.suspend(p)`) never resumes: the
	 * task stays loading for good, with no error. The same hang happens in
	 * a callback step: `c.suspend(c.suspend(p), cb)`. In the fn itself the
	 * same code throws SUSPEND_TWICE and fails the run, so the step forms
	 * disagree with the fn. async.md §2: "Calling c.suspend() again before
	 * the previous one has resumed throws, whatever the two are"; §5:
	 * `yield x` waits on x, "a promise, a task, an array of them". A silent
	 * forever-loading node is the worst outcome either way.
	 * Root cause: in a step (FLAG_LOADING | FLAG_CALLBACK) suspend() skips
	 * the FLAG_SUSPEND bookkeeping for a suspend without callbacks (meant
	 * for "the callback's own await", which is adopted) and returns a
	 * guardAwait promise. The yield then waits on it with callbacks
	 * (waitPromise, which sets FLAG_SUSPEND). When p resolves, the guard
	 * runs first: holdStep() clears FLAG_SUSPEND (and sets FLAG_HOLD), so
	 * waitPromise's reaction, gated on `node._flag & FLAG_SUSPEND`, drops
	 * the step. Any guarded promise created in a step while the step waits
	 * on a promise with callbacks does the same. Fix: throw SUSPEND_TWICE
	 * when a callback suspend waits on a promise while a guardAwait of the
	 * same step is outstanding, or gate waitPromise on the step's time
	 * (stepOf already checks isLive) rather than on FLAG_SUSPEND.
	 * Hot path? no (suspend's callback branch, waitPromise, holdStep).
	 * SKEPTIC: CONFIRMED — reproduced, and worse than stated: holdStep also leaves FLAG_HOLD set for a step that never comes, so a later dep change never re-runs the task (checked: still loading, 1 run). The test accepts either outcome (settles, or fails with SUSPEND_TWICE as the fn does). Note the second fix option (gate waitPromise on time, not FLAG_SUSPEND) would lose dropStep's guard; prefer not letting the guard of a suspend that did not set FLAG_SUSPEND clear it.
	 */
	test("a generator task that yields c.suspend(promise) fails instead of loading forever", async () => {
		const id = signal(1);
		let t, runs = 0;
		const r = root((c) => {
			t = c.task(function* (c) {
				runs++;
				return yield c.suspend(Promise.resolve(c.get(id)));
			});
			c.effect((c) => { c.error(t); });
		});
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		expect(c.peek(c.compute((c) => c.error(t))).error.message).toBe("Cannot call suspend() on a node that is already suspended");
		/** It isn't wedged: a change runs it again. */
		c.set(id, 2);
		await settle();
		expect(runs).toBe(2);
		c.dispose(r);
	});

	/** VERDICT: BUG. The callback-step form of the hang above (same root cause: holdStep() clears the FLAG_SUSPEND that waitPromise's reaction needs). Hot path? no
	 *  SKEPTIC: CONFIRMED — same cause; in the fn the same expression throws SUSPEND_TWICE (suspend sets FLAG_SUSPEND there), so only the step form hangs. */
	test("a callback step that waits with callbacks on c.suspend(promise) fails instead of loading forever", async () => {
		let t;
		const r = root((c) => {
			const u = c.task(2);
			t = c.task((c) => c.suspend(u, (v) => c.suspend(c.suspend(Promise.resolve(v)), (x) => x + 1)));
		});
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		c.dispose(r);
	});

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
		let resolveT, t;
		const out = signal(0);
		const log = [];
		root((c) => {
			t = c.task((c) => {
				c.suspend((res) => {
					resolveT = res;
				});
			});
			c.effect((c) => {
				log.push("out " + c.get(out));
			});
		});
		root((c) => {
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
	 */
	test("after c.fatal() in a step, a sibling's guarded continuation of the same tree does not write", () => {
		const res = runIsolated(`
			const out = signal(0);
			const log = [];
			const rejected = [];
			process.on("unhandledRejection", (e) => rejected.push(e && e.type));
			const dA = deferred(), dB = deferred();
			root((c) => { c.effect((c) => log.push("out " + c.get(out))); });
			root((c) => {
				c.cleanup(() => log.push("root cleanup"));
				c.spawn(async (c) => {
					await c.suspend(dA.promise);
					try { c.fatal("stop"); } catch (e) {}
				});
				c.spawn(async (c) => {
					await c.suspend(dB.promise);
					log.push("sibling continued");
					c.set(out, 1);
				});
			});
			dA.resolve();
			dB.resolve();
			setTimeout(() => console.log(JSON.stringify({ log, rejected })), 20);
		`);
		expect(res.rejected).toEqual([Defect.Fatal]);
		/** The sibling's guard let it through before the fatal, so its
		 *  continuation runs (JS can't stop it); its write must not land. */
		expect(res.log.filter((x) => x !== "sibling continued")).toEqual(["out 0", "root cleanup"]);
	});

	/**
	 * BY DESIGN (D2, 2026-11-27). Was a bug when node.dispose(true) ran at
	 * once in a step. c.dispose() in a step lands when the step ends, with
	 * its writes, so a step queued in the same tick, released before that,
	 * runs on a live root: its write is made before the disposal lands, and
	 * lands in the same flush, after it, as two steps' writes do.
	 */
	test("a continuation released before a step's dispose(true) lands writes in the same flush", async () => {
		const out = signal(0);
		const log = [];
		const dA = deferred(), dB = deferred();
		const r0 = root((c) => { c.effect((c) => { log.push("out " + c.get(out)); }); });
		let rb;
		const ra = root((c) => {
			c.spawn(async (c) => {
				await c.suspend(dA.promise);
				c.dispose(rb, true);
			});
		});
		rb = root((c) => {
			c.cleanup(() => log.push("rootB cleanup"));
			c.spawn(async (c) => {
				await c.suspend(dB.promise);
				try { c.set(out, 1); } catch (e) { log.push("set threw"); }
			});
		});
		dA.resolve();
		dB.resolve();
		await new Promise((r) => setTimeout(r, 20));
		expect(log).toEqual(["out 0", "rootB cleanup", "out 1"]);
		c.dispose(ra);
		c.dispose(r0);
	});

	test("a continuation released after a step's dispose(true) has landed never runs", async () => {
		const out = signal(0);
		const log = [];
		const dA = deferred(), dB = deferred();
		const r0 = root((c) => { c.effect((c) => { log.push("out " + c.get(out)); }); });
		let rb;
		const ra = root((c) => {
			c.spawn(async (c) => {
				await c.suspend(dA.promise);
				c.dispose(rb, true);
			});
		});
		rb = root((c) => {
			c.cleanup(() => log.push("rootB cleanup"));
			c.spawn(async (c) => {
				await c.suspend(dB.promise);
				try { c.set(out, 1); } catch (e) { log.push("set threw"); }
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
	 * VERDICT: UNCLEAR. A lazy task (no reader pulling it) whose dep
	 * changes while it loads has its run dropped and its controller
	 * aborted (round 9 U2), yet the continuation after
	 * `await c.suspend(p)` still runs when p resolves: c.current() says
	 * true, and its writes through c land. Only its return value is
	 * dropped (isCurrent at the settle). README §Async is a node: "When
	 * what it reads changes, the run in flight is dropped"; async.md
	 * §c.suspend(): "A stale async result can't write to state that has
	 * moved on." The letter of async.md ("if the node has run again or
	 * been disposed") allows it: the lazy task has not run again.
	 * Root cause: guardAwait -> holdStep() checks isLive() (time and
	 * DISPOSED) but not the STALE rule isCurrent() applies, and
	 * TaskContextProto.current() only checks that the context has not
	 * ended. Options: (a) holdStep() returns false for a task that is
	 * STALE and not DISPOSING, as isCurrent() does (cold: the guard's
	 * reaction), and the drain's abortCtrl branch for a stale lazy task
	 * ends its context too, so current() is false; (b) document that a
	 * lazy task's dropped run keeps running to its next suspend.
	 * Hot path? no.
	 * SKEPTIC: CONFIRMED (lean; a U2 follow-up for the user) — U2 deliberately only aborts in the drain, but an aborted controller means the run is dropped by anod's own definition, and README "the run in flight is dropped" plus "a stale async result can't write" then cover the continuation. Option (a) in holdStep (task, STALE, not DISPOSING/SHIELD → false) passes the full suite; current() would still need endContext.
	 */
	test("a lazy task whose run went stale while loading does not resume past its await, nor write", async () => {
		const s = signal(1);
		const out = signal("none");
		const d = deferred();
		const log = [];
		let ctrl;
		const r = root((c) => {
			c.task(async (c) => {
				const v = c.get(s);
				ctrl = c.controller();
				const x = await c.suspend(d.promise);
				log.push("continued, current=" + c.current());
				c.set(out, x + v);
				return x;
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
	 *  is disposed in the owner's own teardown: run 0's handler is asked. */
	test("a held spawn disposed by its owner's re-run: its cleanup's error does not reach the owner's new run's handler", () => {
		const res = runIsolated(`
			const route = signal(0);
			const log = [];
			const rejected = [];
			process.on("unhandledRejection", (e) => rejected.push(e && e.error));
			let res, go;
			const q = new Promise((r) => (go = r));
			/** Queued after the guard's check, before the continuation: re-runs the owner while the spawn is held. */
			q.then(() => c.set(route, 1));
			root((r) => {
				r.recover((err) => { log.push("root " + err.error); });
				r.effect((cx) => {
					const v = cx.get(route);
					cx.recover((err) => { log.push("owner" + v + " " + err.error); });
					cx.spawn(async (cx) => {
						cx.cleanup(() => {
							throw "cleanup" + v;
						});
						if (v === 0) {
							await cx.suspend(new Promise((r) => (res = r)));
							log.push("continued");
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

	/**
	 * FIXED (D13, 2026-11-28): option (b) and (c). The teardown hook checks
	 * what it.return() gives, and a finally that yielded is reported as a
	 * cleanup's error; the guide says a finally must not yield. Originally:
	 * VERDICT: DESIGN-QUESTION. A generator's finally that yields (say,
	 * to wait for an async close) is cut off at that yield when a re-run
	 * or a disposal returns the generator: the rest of the finally never
	 * runs, and nothing is reported. async.md §5: "`finally` runs: a
	 * re-run or a disposal returns the generator ... What a finally throws
	 * is reported as a cleanup's error is." Root cause: startGen's teardown
	 * hook calls it.return() once and ignores a result with done: false.
	 * Options: (a) drive the generator to its end with next(undefined)
	 * (the yielded values are not waited on); (b) report a finally that
	 * yields as the teardown's error; (c) document that a finally must not
	 * yield. Hot path? no.
	 * SKEPTIC: DESIGN-QUESTION (agree; one opinion for both files) — this is JS IteratorClose behavior (for-of break also ignores a return() with done: false), and option (a) would run the rest of the finally with undefined in place of what it yielded, after teardown, which is worse. Recommend (c) document, optionally (b) report it as a cleanup error (one `done` check in startGen's hook, cold).
	 */
	test("a generator's finally that yields is not silently cut off by a re-run", async () => {
		const s = signal(1);
		const log = [];
		const r = root((c) => {
			c.spawn(function* (c) {
				const v = c.get(s);
				try {
					yield new Promise(() => {});
				} finally {
					log.push("finally start " + v);
					yield Promise.resolve();
					log.push("finally end " + v);
				}
			});
		});
		let reported = null;
		try {
			c.set(s, 2);
		} catch (e) {
			reported = e;
		}
		await settle();
		expect(log).toEqual(["finally start 1"]);
		expect(reported instanceof Defect).toBe(true);
		expect(String(reported.error.message)).toMatch(/finally can't yield/);
		try {
			c.dispose(r, true);
		} catch (e) { }
	});
});

describe("pinned (passing)", () => {
	test("a reader parked at an await of a task that rejects gets the error once; after the task reloads, its next run gets the value", async () => {
		const s = signal(1);
		const ds = [];
		const got = [];
		const r = root((c) => {
			c.recover(() => { });
			const t = c.task(s, async (v, c) => {
				const d = deferred();
				ds.push(d);
				return await c.suspend(d.promise);
			});
			c.spawn(async (c) => {
				try {
					got.push(["ok", await c.suspend(t)]);
				} catch (e) {
					got.push(["err", msg(e)]);
				}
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
		const s = signal(1);
		const ds = [];
		const got = [];
		let t;
		const r = root((c) => {
			t = c.task(s, async (v, c) => {
				const d = deferred();
				ds.push(d);
				return await c.suspend(d.promise);
			});
		});
		ds[0].reject(new Error("boom"));
		await settle();
		c.set(s, 2);
		const r2 = root((c) => {
			c.spawn(async (c) => {
				try {
					got.push(["ok", await c.suspend(t)]);
				} catch (e) {
					got.push(["err", msg(e)]);
				}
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
		const d = deferred();
		let t;
		const r = root((c) => {
			t = c.task(async (c) => await c.suspend(d.promise));
		});
		const r2 = root((c) => {
			c.spawn(async (c) => {
				await c.suspend(t);
			});
		});
		expect(t._chan._waiters.length).toBe(2);
		c.dispose(r2);
		expect(t._chan._waiters).toBe(null);
		d.resolve(1);
		await settle();
		expect(c.peek(t)).toBe(1);
		c.dispose(r);
	});

	test("a chain: a callback suspend on a loading task whose callback suspends on a promise settles once both have", async () => {
		const d = deferred();
		const d2 = deferred();
		let t;
		const r = root((c) => {
			const u = c.task(async (c) => await c.suspend(d.promise));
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
	(SRC ? test : test.skip)("growth: 300 re-runs of tasks that await arrays and promises, with a spawn awaiting them, leave no growth", async () => {
		const s = signal(0);
		let t, sp, u;
		const r = root((c) => {
			u = c.task(s, async (v, c) => {
				await c.suspend(Promise.resolve());
				return v;
			});
			t = c.task(async (c) => {
				const v = c.get(s);
				const [a] = await c.suspend([u, Promise.resolve(1)]);
				c.cleanup(() => { });
				return a + v;
			});
			sp = c.spawn(async (c) => {
				const x = await c.suspend(t);
				c.cleanup(() => { });
				c.controller();
				return x;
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
		expect(u._chan._waiters).toBe(null);
		expect(t._chan._waiters).toBe(null);
		expect(t._chan._responds === null || t._chan._responds.length === 0).toBe(true);
		expect(sp._chan._responds === null || sp._chan._responds.length === 0).toBe(true);
		expect(typeof t._hooks).toBe("function");
		expect(typeof sp._hooks).toBe("function");
		expect((s._subs ? s._subs.length / 2 : 0) + (s._sub1 ? 1 : 0)).toBe(2);
		c.dispose(r);
	});

	test("a shielded spawn awaiting a child task it owns while its root's disposal waits: the task settles, the spawn finishes, then teardown", async () => {
		const d = deferred();
		const log = [];
		const r = root((c) => {
			c.cleanup(() => log.push("root cleanup"));
			c.spawn(async (c) => {
				c.shield(true);
				const t = c.task(async (c) => {
					c.cleanup(() => log.push("task cleanup"));
					return await c.suspend(d.promise);
				});
				c.cleanup(() => log.push("spawn cleanup"));
				const v = await c.suspend(t);
				log.push("got " + v);
			});
		});
		c.dispose(r);
		expect(log).toEqual([]);
		d.resolve(5);
		await settle();
		expect(log).toEqual(["got 5", "task cleanup", "spawn cleanup", "root cleanup"]);
	});

	test("an owner's re-run that waited for a shielded child runs once, with the last value", async () => {
		const s = signal(1);
		const ds = [];
		const log = [];
		const r = root((c) => {
			c.effect((c) => {
				const v = c.get(s);
				log.push("owner " + v);
				c.spawn(async (c) => {
					c.shield(true);
					const d = deferred();
					ds.push(d);
					c.cleanup(() => log.push("cleanup " + v));
					await c.suspend(d.promise);
					log.push("done " + v);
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
		const s = signal(1);
		const ds = [];
		const log = [];
		const r = root((c) => {
			c.spawn(async (c) => {
				const v = c.get(s);
				c.shield(true);
				log.push("outer " + v);
				c.spawn(async (c) => {
					c.shield(true);
					const d = deferred();
					ds.push(d);
					await c.suspend(d.promise);
					log.push("inner done " + v);
				});
				await c.suspend(Promise.resolve());
				log.push("outer done " + v);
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
		let t;
		const r = root((c) => {
			t = c.task(async (c) => await c.suspend(d.promise));
			c.spawn(async (c) => {
				await c.suspend(gate.promise);
				c.set(t, "w");
				d.resolve("answer");
				await new Promise(() => { });
			});
		});
		gate.resolve();
		await settle();
		expect(c.peek(t)).toBe("w");
		expect(t.is(Status.Loading)).toBe(false);
		c.dispose(r);
	});

	test("an eager task with a parked reader: two dep changes, the reader resumes once with the last value", async () => {
		const s = signal(1);
		const ds = [];
		const got = [];
		const r = root((c) => {
			const t = c.task(
				s,
				async (v, c) => {
					const d = deferred();
					ds.push([v, d]);
					return v + ":" + (await c.suspend(d.promise));
				},
				Mode.Eager
			);
			c.spawn(async (c) => {
				got.push(await c.suspend(t));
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
		let res;
		root((c) => {
			const t = c.task((c) => {
				c.suspend((resolve) => {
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

	test("dispose(true) while one spawn is held for a guarded step and a sibling is shielded: both torn down, the held one stops at its next suspend", async () => {
		const d = deferred();
		const d2 = deferred();
		const log = [];
		const r = root((c) => {
			c.cleanup(() => log.push("root"));
			c.spawn(async (c) => {
				c.cleanup(() => log.push("held"));
				await c.suspend(d.promise);
				log.push("held step");
				await new Promise((res) => setTimeout(res, 0));
				log.push("held after raw await");
				await c.suspend(Promise.resolve());
				log.push("held never");
			});
			c.spawn(async (c) => {
				c.shield(true);
				c.cleanup(() => log.push("shielded"));
				await c.suspend(d2.promise);
				log.push("shielded never");
			});
		});
		d.resolve();
		await settle();
		expect(log).toEqual(["held step"]);
		c.dispose(r, true);
		expect(log).toEqual(["held step", "shielded", "held", "root"]);
		await new Promise((res) => setTimeout(res, 0));
		await settle();
		d2.resolve();
		await settle();
		expect(log).toEqual(["held step", "shielded", "held", "root", "held after raw await"]);
	});

	test("a shielded spawn that throws after its root's disposal began waiting: the root's handler gets it, then teardown", async () => {
		const d = deferred();
		const log = [];
		const r = root((c) => {
			c.recover((e) => log.push("root handler " + e.error));
			c.cleanup(() => log.push("root cleanup"));
			c.spawn(async (c) => {
				c.shield(true);
				c.cleanup(() => log.push("spawn cleanup"));
				await c.suspend(d.promise);
				throw "late";
			});
		});
		c.dispose(r);
		d.resolve();
		await settle();
		expect(log).toEqual(["root handler late", "spawn cleanup", "root cleanup"]);
	});

	test("a write to a task in the same microtask as its answer, with a reader parked: the reader gets the write", async () => {
		const d = deferred();
		const got = [];
		let t;
		const r = root((c) => {
			t = c.task(async (c) => await c.suspend(d.promise));
			c.spawn(async (c) => {
				got.push(await c.suspend(t));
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
		const s = signal(1);
		const ds = [];
		const got = [];
		const r = root((c) => {
			const t = c.task(s, async (v, c) => {
				const d = deferred();
				ds.push(d);
				return v + (await c.suspend(d.promise));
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
		let resolveT, t;
		const log = [];
		root((c) => {
			t = c.task((c) => {
				c.suspend((res) => {
					resolveT = res;
				});
			});
		});
		let r2;
		root((c) => {
			const w1 = c.task((c) => c.suspend(t, (v) => "w1:" + v));
			c.effect((c) => {
				if (c.get(w1) !== void 0) {
					log.push("dispose r2");
					c.dispose(r2);
				}
			});
		});
		r2 = root((c) => {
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
