import { describe, test, expect } from "#test-runner";
import { signal, root, c, Mode, Status, Defect } from "#anod";

/**
 * Round 10, generator runs and c.wait(): startGen, runStep, hold, the
 * WAIT iterable. The steps of a generator are callback steps, so the
 * edges are where a callback step meets a foreign thenable, a teardown,
 * or a misuse that the types let through.
 */

const settle = async (n = 20) => {
	for (let i = 0; i < n; i++) {
		await Promise.resolve();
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

/** A thenable that keeps its callbacks, for the test to call by hand. */
function manual() {
	const calls = [];
	return {
		calls,
		thenable: {
			then(res, rej) {
				calls.push([res, rej]);
			}
		}
	};
}

/**
 * A socket whose reads are thenables that call back synchronously, as a
 * hand-rolled event thenable does: close() answers the pending read.
 */
function syncSocket() {
	let pending = null;
	return {
		next() {
			return {
				then(res) {
					pending = res;
				}
			};
		},
		close() {
			const res = pending;
			pending = null;
			if (res !== null) {
				res("closed");
			}
		}
	};
}

describe("foreign thenables", () => {
	/** VERDICT: BUG. A thenable that calls its callback a second time
	 *  (or calls resolve and then reject) has the second call delivered
	 *  into the generator's NEXT yield: `b` receives "second" although it
	 *  waits on d.promise, and the run settles with "first,second" before
	 *  d.promise ever settles. The callback form is hit the same way:
	 *  c.suspend(thenable, cb) runs cb twice. Why it is wrong: the guide
	 *  (async.md §5) says `yield x` waits on x "as c.suspend(x) would";
	 *  await and Promise adoption take only the first call of a thenable
	 *  (Promises/A+ 2.3.3.3.3: "the first call takes precedence, and any
	 *  further calls are ignored"), and suspend's own doc says the
	 *  callback "works like .then(onResolve, onReject)". Root cause:
	 *  waitPromise() calls the foreign thenable's then() directly
	 *  (onSettle), and its reaction is guarded only by FLAG_SUSPEND plus
	 *  stepOf()'s isLive(node, time), which the next step of the same
	 *  activation passes: the next yield set FLAG_SUSPEND again, and the
	 *  activation is the same. Fix: a once flag in stepOf's closure, or
	 *  adopt a non-native thenable with Promise.resolve() first. Hot
	 *  path? no (callback suspend of a promise).
	 *  SKEPTIC: CONFIRMED — the guide never names thenables, but suspend() takes any isThenable() and `await c.suspend(thenable)` already takes only the first call (Promise.resolve in settled()), so the yield/callback forms disagree with it; a `once` closure flag in waitPromise fixes both tests with no suite regressions (Promise.resolve() would not: it breaks the pinned "then() throws" test's sync delivery). Low severity. */
	test("a thenable that calls back twice does not answer the next yield", async () => {
		const { calls, thenable } = manual();
		const d = deferred();
		const seen = [];
		const t = c.task(function* () {
			const a = yield thenable;
			seen.push("a=" + a);
			const b = yield d.promise;
			seen.push("b=" + b);
			return a + "," + b;
		});
		calls[0][0]("first");
		calls[0][0]("second");
		expect(seen).toEqual(["a=first"]);
		expect(t.is(Status.Loading)).toBe(true);
		d.resolve("real");
		await settle();
		expect(seen).toEqual(["a=first", "b=real"]);
		expect(c.peek(t)).toBe("first,real");
		c.dispose(t);
	});

	/** VERDICT: BUG (same cause as the test above).
	 *  SKEPTIC: CONFIRMED — same root cause and fix as "calls back twice". */
	test("a thenable that resolves and then rejects does not throw into the next yield", async () => {
		const { calls, thenable } = manual();
		const d = deferred();
		const seen = [];
		const t = c.task(function* () {
			yield thenable;
			try {
				seen.push("b=" + (yield d.promise));
			} catch (err) {
				seen.push("caught " + err.error);
			}
			return seen.length;
		});
		calls[0][0]("first");
		calls[0][1]("late");
		expect(seen).toEqual([]);
		d.resolve("real");
		await settle();
		expect(seen).toEqual(["b=real"]);
		c.dispose(t);
	});
});

describe("teardown", () => {
	/** VERDICT: BUG. A plain write that takes the place of a generator
	 *  task's load runs the task's cleanups while the old activation is
	 *  still live; a cleanup that closes the socket answers the pending
	 *  read synchronously, and the generator RESUMES inside its own
	 *  teardown: the code after the yield runs ("stale step"), and its
	 *  c.set(last, ...) lands. The same graph torn down by a re-run or a
	 *  disposal never resumes (checked: only "cleanup", "finally").
	 *  Why it is wrong: guide async.md §5, "No stale code: ... anod only
	 *  calls it while the run is current. If the node re-runs or is
	 *  disposed, the code after the yield never runs"; posts-and-guards:
	 *  a plain write "takes the place of the task's own load ... what it
	 *  delivers later is dropped". The guide's own example is this shape
	 *  (yield socket.next(), socket.close() at teardown). Root cause:
	 *  supersede() calls resetChannel() and clearHooks() first, and only
	 *  then clears FLAG_SUSPEND and bumps node._time. During the
	 *  cleanups waitPromise()'s reaction still sees FLAG_SUSPEND, and
	 *  stepOf()/relay() see isLive/isCurrent true, so runStep() drives
	 *  the generator. ComputeProto._update sets _time and clears
	 *  FLAG_SUSPEND before cleanupRun(), which is why a re-run is safe.
	 *  Fix: clear FLAG_SUSPEND|FLAG_CALLBACK (or end the activation)
	 *  before clearHooks() in supersede(). Hot path? no.
	 *  SKEPTIC: CONFIRMED — reproduced; the guide's own socket example is this shape and §5 promises the code after a yield never runs once the run is replaced. Clearing FLAG_SUSPEND|FLAG_CALLBACK before clearHooks() in supersede() makes it pass with no other test changing. */
	test("a write that takes the place of the load never resumes the generator from a cleanup", async () => {
		const last = signal("none");
		const log = [];
		let task;
		const r = root((r) => {
			task = r.task(function* (c) {
				const socket = syncSocket();
				c.cleanup(() => {
					log.push("cleanup");
					socket.close();
				});
				try {
					while (true) {
						const v = yield socket.next();
						log.push("stale step " + v);
						c.set(last, v);
					}
				} finally {
					log.push("finally");
				}
			});
			r.spawn((c) => {
				c.get(task);
			});
		});
		await settle();
		c.set(task, "written");
		await settle();
		expect(log).toEqual(["cleanup", "finally"]);
		expect(c.peek(last)).toBe("none");
		expect(c.peek(task)).toBe("written");
		c.dispose(r);
	});

	/** VERDICT: UNCLEAR. A c.cleanup(fn) made from a generator's finally
	 *  while a re-run tears the activation down is not run with that
	 *  teardown: it joins the NEW run's hooks and runs at the next
	 *  re-run, after that run's own cleanups (and on a disposal it runs at
	 *  once, so the two teardowns disagree). Not generator-specific: a
	 *  cleanup that registers a cleanup through an async run's c on a
	 *  re-run does the same (checked). Why it may be wrong: guide async.md
	 *  "A task's or spawn's c belongs to one run ... Code that kept the
	 *  old c ... can't reach the node's new run", and "c.cleanup(fn) ...
	 *  run fn at once" for an ended c. During the teardown the old c has
	 *  not ended yet (it ends "once its cleanups have run"), so the hook
	 *  lands on the node, whose list takeHooks() already detached. Root
	 *  cause: addHook() checks only FLAG_DISPOSED; the context is ended by
	 *  endContext() after the hooks run (clearRun/cleanupRun, supersede).
	 *  Options: run a hook added during the node's own teardown at once
	 *  (FLAG_CLEANING is set then?), or document it. Hot path? no.
	 *  SKEPTIC: CONFIRMED (upgrade from UNCLEAR) — addHook's own comment says a hook "added after them, in a hook of the teardown ... runs at once", but that only holds for disposal; on a re-run "late cleanup 0" runs at the NEXT re-run, after run 1's own cleanups (checked over two re-runs), i.e. the old run's hook is owned by a run it never belonged to. Same cause as the contexts.test.js teardown-hook tests. */
	test("a cleanup made in a generator's finally during a re-run belongs to the run that ended", async () => {
		const s = signal(0);
		const log = [];
		const sp = c.spawn(function* (c) {
			const n = c.get(s);
			try {
				yield new Promise(() => {});
			} finally {
				log.push("finally " + n);
				c.cleanup(() => log.push("late cleanup " + n));
			}
		});
		await settle();
		c.set(s, 1);
		expect(log).toEqual(["finally 0", "late cleanup 0"]);
		c.dispose(sp);
	});
});

describe("c.wait()", () => {
	/** FIXED (D13, 2026-11-28): startGen's step takes a yielded WAIT as
	 *  WAIT._input, and clears it. Originally:
	 *  VERDICT: DESIGN-QUESTION. `yield c.wait(x)` without the star (an
	 *  easy typo) yields anod's shared WAIT object itself: the generator
	 *  gets WAIT back as the value, not x's value, with no error, and
	 *  WAIT._input keeps a reference to x until the next c.wait(). The
	 *  types do not catch it: a bare yield takes unknown and gives any,
	 *  so `const v: number = yield c.wait(s)` type-checks (checked with
	 *  tsc --strict on types/index.d.ts). Why it may be wrong: the guide
	 *  (async.md §5) presents c.wait as "yield x, typed by x", and the
	 *  sane-input rule is to mask misuse the types cannot catch. Root
	 *  cause: TaskContextProto.wait returns WAIT, which suspend() takes as
	 *  a plain value (not a node, array or thenable). Option: in startGen's
	 *  step, a yielded value === WAIT means WAIT._input (and clears it):
	 *  one compare per yield, on the generator path only. Hot path? no.
	 *  SKEPTIC: DESIGN-QUESTION (agree) — not a broken promise (the guide only documents `yield* c.wait(x)`), but a silent wrong value plus a retained WAIT._input; the masking compare is cold and cheap, so it is the user's call between that and a doc line. */
	test("yield c.wait(x) without the star gives what yield x would", () => {
		const s = signal(5);
		const t = c.task(function* (c) {
			const v = yield c.wait(s);
			return v;
		});
		expect(c.peek(t)).toBe(5);
		c.dispose(t);
	});

	test("yield c.wait(p) without the star waits on a promise, as yield p would", async () => {
		const t = c.task(function* (c) {
			const v = yield c.wait(Promise.resolve(3));
			return v + 1;
		});
		await settle();
		expect(c.peek(t)).toBe(4);
		c.dispose(t);
	});
});

describe("pinned (passing)", () => {
	test("an errored task and a disposed one are thrown in at the yield as a Defect, and the generator goes on", async () => {
		const bad = c.task(() => {
			throw new Error("bad");
		});
		const loading = c.task(async (c) => c.suspend(new Promise(() => {})));
		const seen = [];
		const t = c.task(function* () {
			try {
				yield bad;
			} catch (err) {
				seen.push(err instanceof Defect ? err.error.message : "raw");
			}
			try {
				yield loading;
			} catch (err) {
				seen.push(err instanceof Defect && err.type === Defect.Panic ? "panic" : "other");
			}
			return (yield Promise.resolve(7)) + 1;
		});
		c.peek(t);
		c.dispose(loading);
		await settle();
		expect(seen).toEqual(["bad", "panic"]);
		expect(c.peek(t)).toBe(8);
		c.dispose(t);
		c.dispose(bad);
	});

	test("a thenable whose then() throws is thrown in at the yield", () => {
		const t = c.task(function* () {
			try {
				yield {
					then() {
						throw new Error("then threw");
					}
				};
				return "no";
			} catch (err) {
				return err instanceof Defect ? err.error.message : "raw";
			}
		});
		expect(c.peek(t)).toBe("then threw");
		c.dispose(t);
	});

	test("a teardown returns a delegated generator too: the inner finally runs first", async () => {
		const s = signal(0);
		const log = [];
		function* inner(n) {
			try {
				yield new Promise(() => {});
			} finally {
				log.push("inner " + n);
			}
		}
		const sp = c.spawn(function* (c) {
			const n = c.get(s);
			try {
				yield* inner(n);
			} finally {
				log.push("outer " + n);
			}
		});
		await settle();
		c.set(s, 1);
		c.dispose(sp);
		expect(log).toEqual(["inner 0", "outer 0", "inner 1", "outer 1"]);
	});

	test("a finally on a re-run sees the controller aborted and may still write through c", async () => {
		const s = signal(0);
		const out = signal("none");
		const seen = [];
		const sp = c.spawn(function* (c) {
			const n = c.get(s);
			const ctrl = c.controller();
			try {
				yield new Promise(() => {});
			} finally {
				seen.push(n + ":" + ctrl.signal.aborted);
				c.set(out, "finally " + n);
			}
		});
		await settle();
		c.set(s, 1);
		expect(seen).toEqual(["0:true"]);
		expect(c.peek(out)).toBe("finally 0");
		c.dispose(sp);
	});

	test("a write that takes the place of the load returns the generator once and drops its late value", async () => {
		const d = deferred();
		const log = [];
		const t = c.task(function* () {
			try {
				const v = yield d.promise;
				log.push("late " + v);
				return v;
			} finally {
				log.push("finally");
			}
		});
		const w = c.task(function* () {
			return "w:" + (yield t);
		});
		c.peek(w);
		c.set(t, "written");
		d.resolve("server");
		await settle();
		expect(log).toEqual(["finally"]);
		expect(c.peek(t)).toBe("written");
		expect(c.peek(w)).toBe("w:written");
		c.dispose(w);
		c.dispose(t);
	});

	test("an eager generator task returns its old generator at once on a dep change", () => {
		const s = signal(0);
		const log = [];
		const t = c.task(
			function* (c) {
				const n = c.get(s);
				try {
					yield new Promise(() => {});
				} finally {
					log.push("finally " + n);
				}
			},
			void 0,
			Mode.Eager
		);
		c.set(s, 1);
		expect(log).toEqual(["finally 0"]);
		c.dispose(t);
		expect(log).toEqual(["finally 0", "finally 1"]);
	});

	test("a stable generator task tracks a dep it reads after its first yield", async () => {
		const a = signal(1);
		const b = signal(10);
		const t = c.task(
			function* (c) {
				const x = c.get(a);
				yield Promise.resolve();
				return x + c.get(b);
			},
			void 0,
			Mode.Stable
		);
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe(11);
		c.set(b, 20);
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe(21);
		c.dispose(t);
	});

	test("a dep read before the yield in one run and after it in the next stays tracked", async () => {
		const flag = signal(true);
		const x = signal(0);
		let runs = 0;
		const t = c.task(
			function* (c) {
				runs++;
				const f = c.get(flag);
				if (f) {
					c.get(x);
				}
				yield Promise.resolve();
				if (!f) {
					c.get(x);
				}
				return runs;
			},
			void 0,
			Mode.Eager
		);
		await settle();
		c.set(flag, false);
		await settle();
		expect(runs).toBe(2);
		c.set(x, 1);
		await settle();
		expect(runs).toBe(3);
		c.dispose(t);
	});

	test("a shielded generator spawn: dispose() lets it finish, dispose(true) returns it at once", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const log = [];
		const a = c.spawn(function* (c) {
			c.shield(true);
			try {
				log.push("a got " + (yield d1.promise));
			} finally {
				log.push("a finally");
			}
		});
		const b = c.spawn(function* (c) {
			c.shield(true);
			try {
				log.push("b got " + (yield d2.promise));
			} finally {
				log.push("b finally");
			}
		});
		c.dispose(a);
		c.dispose(b, true);
		expect(log).toEqual(["b finally"]);
		expect(a.is(Status.Disposed)).toBe(false);
		d1.resolve(1);
		d2.resolve(2);
		await settle();
		expect(log).toEqual(["b finally", "a got 1", "a finally"]);
		expect(a.is(Status.Disposed)).toBe(true);
	});

	test("a long run of settled task and array yields runs in constant stack", () => {
		const done = c.task(() => 1);
		const s = signal(1);
		c.peek(done);
		const t = c.task(function* () {
			let n = 0;
			for (let i = 0; i < 20000; i++) {
				n += yield done;
				n += (yield [done, s])[1];
			}
			return n;
		});
		expect(c.peek(t)).toBe(40000);
		c.dispose(t);
		c.dispose(done);
	});

	test("c.wait whose argument runs another generator's c.wait synchronously keeps both values apart", async () => {
		const s = signal(1);
		const inner = c.task(function* (c) {
			const v = yield* c.wait(c.get(s) * 10);
			const w = yield* c.wait(v + 1);
			return w;
		});
		const outer = c.task(function* (c) {
			/** Pulling inner (stale) runs its steps, and their c.wait()s,
			 *  while this c.wait()'s argument is evaluated. */
			const a = yield* c.wait(c.get(inner));
			const b = yield* c.wait([inner, Promise.resolve("p")]);
			return a + ":" + b.join(",");
		});
		c.peek(outer);
		await settle();
		expect(c.peek(outer)).toBe("11:11,p");
		c.set(s, 2);
		c.peek(outer);
		await settle();
		expect(c.peek(outer)).toBe("21:21,p");
		c.dispose(outer);
		c.dispose(inner);
	});
});
