import { describe, test, expect } from "#test-runner";
import {
	signal,
	resource,
	root,
	batch,
	c,
	REFUSE,
	PANIC,
	Fatal,
	DEFER,
	STABLE,
	TRACKING,
	EAGER,
	DISPOSED,
	LOADING,
	ERROR
} from "#anod";

/**
 * Round 5 break-it suite: async receivers (tasks and spawns), every form
 * of c.suspend(), c.pending()/c.rejected(), c.defer(), c.controller(),
 * stale activations, waiters, cycles, iterables, STABLE/EAGER/DEFER and
 * bound async nodes.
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

/** A task that loads until the returned resolve/reject is called. */
function gate(r, opts) {
	let d = deferred();
	const task = r.task((cx) => cx.suspend(d.promise), void 0, opts);
	return {
		task,
		resolve: (v) => d.resolve(v),
		reject: (e) => d.reject(e)
	};
}

describe("callback rule", () => {
	/** BUG (CONFIRMED): a setup-form c.suspend((res, rej) => ...) made after a plain `await` in an async task gives the run two ends: the setup's resolve settles the task, then the fn's promise settles it again with the return value. README: "Use callbacks or await in a fn, not both. Callbacks settle the run in the same tick; a promise settles it a microtask later at the earliest, so a run that has both would have two ends. A fn that suspends with callbacks and returns a promise, as an async fn always does, fails its run with a PANIC ... and in each of them a callback suspend after an await throws." Cause: suspendWith() only throws when FLAG_SUSPEND is set; unlike suspendTo() it doesn't check `FLAG_LOADING && STEP !== node`, so after a plain await (no c.suspend, so no FLAG_SUSPEND) callbackFlags() returns FLAG_SUSPEND alone (node already loading), and resolvePromise()'s resolve goes straight to settleOrQueue(), settling the task; then startAsync()'s promise settles it a second time. */
	test("a setup-form suspend after a plain await in an async task does not settle the task twice", async () => {
		const seen = [];
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				await tick();
				cx.suspend((res) => res(5));
				return 1;
			});
			r.effect((cx) => {
				seen.push(cx.rejected(t) ? "err" : cx.val(t));
			});
		});
		await settle();
		/** Observed: [undefined, 5, 1]: the task settles twice. */
		expect(seen).toEqual([undefined, "err"]);
		expect(t.is(ERROR)).toBe(true);
		r.dispose();
	});

	/** BUG (CONFIRMED): same as above in a spawn: the setup-form suspend after a plain await does not throw; the setup's resolve ends the activation (finalizers run, deferred deps settle) while the async fn is still running, and the fn's promise ends it again. README: as above, "in each of them a callback suspend after an await throws". Cause: suspendWith() lacks the FLAG_LOADING/STEP check that suspendTo() has (see previous test). */
	test("a setup-form suspend after a plain await in an async spawn fails the run with a PANIC", async () => {
		const errs = [];
		const log = [];
		const r = root((r) => {
			r.spawn(async (cx) => {
				cx.recover((e) => {
					errs.push(e.error && e.error.message);
				});
				cx.finalize(() => log.push("finalize"));
				await tick();
				try {
					cx.suspend((res) => res());
				} catch (err) {
					log.push("threw");
					throw err;
				}
				await tick();
				log.push("after");
			});
		});
		await settle();
		/** Observed: errs [], log ["finalize", "after"]: the run ended before its fn did. */
		expect(log[0]).toBe("threw");
		expect(errs.length).toBe(1);
		r.dispose();
	});

	/** UNSURE: an async step callback that makes a callback suspend (the next step) and then returns its promise has two ends, but the promise is silently ignored: the step chain settles (11) while the async callback keeps running after its await (and a throw there would be an unhandled rejection no node sees). Why unsure: the fn-level rule (PANIC) is decided, and runStep's comment says "It suspended again: the new suspend is the run's next step, and the callback's return value is ignored", so ignoring the return may be deliberate; but README's reason for the PANIC ("a run that has both would have two ends") applies equally to a step. Asserts the PANIC I think is right. */
	test("an async step callback that makes a callback suspend before its first await fails, as an async fn does", async () => {
		let after = 0;
		let t;
		const r = root((r) => {
			const a = r.task(() => 1);
			t = r.task((cx) =>
				cx.suspend(Promise.resolve(0), async () => {
					cx.suspend(a, (v) => v + 10);
					await tick();
					after++;
					return 99;
				})
			);
			r.effect((cx) => {
				cx.rejected(t) || cx.val(t);
			});
		});
		await settle();
		/** Observed: t settles to 11, after === 1. */
		expect(t.is(ERROR)).toBe(true);
		r.dispose();
	});

	/** UNSURE: a sync fn that makes a promise suspend and then a callback suspend is let through, while the same fn with a task await in place of the promise throws "Cannot call suspend() with callbacks after a previous suspend()". The promise's `.then` continuation still runs after the run settled through the callback: two ends. Why unsure: suspendTo()'s own comment says "A promise suspend still waiting in the fn was its first suspend too", so throwing looks intended, but a promise suspend in a sync fn is only a guard and anod can't tell whether the fn uses it; asserts the throw (consistency with the task form). */
	test("a promise suspend followed by a callback suspend in a sync task fn throws, as a task await does", async () => {
		const g = deferred();
		let t;
		const r = root((r) => {
			const ok = r.task(() => 7);
			t = r.task((cx) => {
				cx.suspend(g.promise).then(() => {});
				return cx.suspend(ok, (v) => v + 1);
			});
		});
		g.resolve(1);
		await settle();
		/** Observed: settles to 8. */
		expect(t.is(ERROR)).toBe(true);
		r.dispose();
	});

	test("control: a task await followed by a callback suspend in a sync task fn throws", async () => {
		const g = deferred();
		let t;
		const r = root((r) => {
			const loading = r.task(async (cx) => await cx.suspend(g.promise));
			const ok = r.task(() => 7);
			t = r.task((cx) => {
				cx.suspend(loading);
				return cx.suspend(ok, (v) => v + 1);
			});
		});
		expect(t.is(ERROR)).toBe(true);
		g.resolve(1);
		await settle();
		r.dispose();
	});

	test("a sync task fn with a callback suspend that returns a plain value settles with the callback's value", () => {
		const t = c.task((cx) => {
			cx.suspend((res) => res(1));
			return 2;
		});
		expect(t.get()).toBe(1);
	});

	test("a sync spawn's setup resolve called twice in the same tick settles once", async () => {
		let runs = 0;
		let finals = 0;
		const s = signal(0);
		const r = root((r) => {
			r.spawn((cx) => {
				cx.val(s);
				runs++;
				cx.finalize(() => finals++);
				cx.suspend((res) => {
					res();
					res();
				});
			});
		});
		expect(runs).toBe(1);
		expect(finals).toBe(1);
		s.set(1);
		expect(runs).toBe(2);
		expect(finals).toBe(2);
		r.dispose();
	});

	test("a callback suspend after a fn throw is dropped, and the throw wins", () => {
		let t;
		let called = false;
		const r = root((r) => {
			r.recover(() => {});
			const ok = r.task(() => 1);
			t = r.task((cx) => {
				cx.suspend(ok, (v) => {
					called = true;
					return v + 1;
				});
				throw new Error("after");
			});
		});
		expect(t.is(ERROR)).toBe(true);
		expect(called).toBe(false);
		r.dispose();
	});

	test("onReject returning a promise is adopted, and the task settles with what it gives", async () => {
		let t;
		const r = root((r) => {
			const bad = r.task(async (cx) => {
				await cx.suspend(tick());
				throw new Error("bad");
			});
			t = r.task((cx) =>
				cx.suspend(
					bad,
					(v) => v,
					(e) => Promise.resolve("recovered:" + e.error.message)
				)
			);
			r.effect((cx) => cx.val(t));
		});
		await settle();
		expect(t.get()).toBe("recovered:bad");
		expect(t.is(LOADING)).toBe(false);
		r.dispose();
	});
});

describe("disposed continuation", () => {
	/** BUG (CONFIRMED): a continuation that is still running after its node was disposed, and chains `.then()` on a suspend (`await c.suspend(p).then(f)`), resumes with undefined instead of stopping; `.catch()`/`.finally()` throw a TypeError. README: "a node that has been disposed never resumes, whatever it waits on" (Stale activation safety) and "c.suspend() ... guards the await boundary: if the node has been re-run or disposed ... the continuation silently stops". The type is Promise<T>, so chaining is legitimate. Cause: suspend() returns the bare REGRET object for a disposed node; REGRET.then is `function () {}`, which returns undefined rather than a thenable that never settles, so `.then(f)` evaluates to undefined and `await undefined` resumes. (The re-run case is fine: there suspend returns a real promise resolving to REGRET.) */
	test("a disposed spawn's continuation that chains .then() on suspend never resumes", async () => {
		const log = [];
		let r;
		r = root((r) => {
			r.spawn(async (cx) => {
				await cx.suspend(tick());
				/** Disposed while the continuation runs: its next suspend must stop it. */
				r.dispose();
				const v = await cx.suspend(Promise.resolve(1)).then((x) => x + 1);
				log.push("resumed:" + v);
			});
		});
		await settle();
		/** Observed: ["resumed:undefined"]. */
		expect(log).toEqual([]);
	});

	test("control: a stale (re-run) spawn's continuation that chains .then() on suspend never resumes", async () => {
		const log = [];
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const r = root((r) => {
			r.spawn(async (cx) => {
				const n = cx.val(s);
				const v = await cx.suspend(ds[n].promise).then((x) => x + 1);
				log.push(n + ":" + v);
			});
		});
		s.set(1);
		ds[0].resolve(10);
		ds[1].resolve(20);
		await settle();
		expect(log).toEqual(["1:21"]);
		r.dispose();
	});

	test("control: a disposed spawn's continuation stops at a plain suspend", async () => {
		const log = [];
		let r;
		r = root((r) => {
			r.spawn(async (cx) => {
				await cx.suspend(tick());
				r.dispose();
				await cx.suspend(Promise.resolve(1));
				log.push("resumed");
			});
		});
		await settle();
		expect(log).toEqual([]);
	});
});

describe("generators and async iterables", () => {
	/** BUG (CONFIRMED): a generator task that reads c.val() in its body after its first yield (still its own activation: later yields still settle it) pushes a half-linked [sender, 0] pair into _deps; the next re-run crashes in patchDeps -> clearReceiver with "TypeError: null is not an object (evaluating 'subs.pop')", thrown to the writer. Same for any context kept past its activation (e.g. a spawn's c.val() in a setTimeout after its await settled). README: generators are only mentioned for resources, but the engine contract is that a read never corrupts the graph; "Reads inside the callback are tracked like reads after an await". Cause: val() (and track() via c.rejected/c.pending) on a TRACKING node that is neither LOADING (the first yield's _settle cleared it) nor running falls to the sync stamp path; with the sender's _stamp from another node's run, _read() pushes [sender, 0] onto _deps expecting patchDeps "after the run", which never comes. */
	test("a generator task that reads a signal after its first yield does not corrupt its deps", async () => {
		const s = signal(1);
		const s2 = signal(5);
		const g = deferred();
		const seen = [];
		let t;
		const r = root((r) => {
			/** Gives s a stamp from another node's run. */
			r.effect((cx) => {
				cx.val(s);
			});
			t = r.task(async function* (cx) {
				cx.val(s2);
				yield 0;
				await g.promise;
				yield cx.val(s) * 10;
			});
			r.effect((cx) => {
				seen.push(cx.val(t));
			});
		});
		await settle();
		g.resolve();
		await settle();
		expect(seen).toEqual([undefined, 0, 10]);
		/** A re-run of the task must not crash on a half-linked dep. */
		expect(() => s2.set(6)).not.toThrow();
		await settle();
		r.dispose();
	});

	test("a generator task re-run by a dep change closes the old iterator, and only the new yields land", async () => {
		const s = signal(0);
		const closed = [];
		const gates = [deferred(), deferred()];
		const seen = [];
		const r = root((r) => {
			const t = r.task(async function* (cx) {
				const n = cx.val(s);
				try {
					yield n * 10;
					await gates[n].promise;
					yield n * 10 + 1;
				} finally {
					closed.push(n);
				}
			});
			r.effect((cx) => {
				seen.push(cx.val(t));
			});
		});
		await settle();
		s.set(1);
		await settle();
		gates[0].resolve();
		gates[1].resolve();
		await settle();
		expect(seen).toEqual([undefined, 0, 0, 10, 11]);
		/** The old one is closed at its next yield, not at the re-run. */
		expect(closed.slice().sort()).toEqual([0, 1]);
		r.dispose();
	});

	test("a spawn awaiting a generator task that throws before its first yield gets the error", async () => {
		const errs = [];
		const r = root((r) => {
			const t = r.task(async function* () {
				await tick();
				throw new Error("gen");
			});
			r.spawn(async (cx) => {
				cx.recover((e) => {
					errs.push(e.error.message);
				});
				await cx.suspend(t);
			});
		});
		await settle();
		expect(errs).toEqual(["gen"]);
		r.dispose();
	});

	/** UNSURE: a task whose fn returns an async iterable that breaks the protocol (its [Symbol.asyncIterator]() throws, or next() throws or returns a non-promise) is left LOADING for good: the error escapes raw from the write that re-ran it (or from root() on a first run), the task never settles or fails, and its reader is never told. Why unsure: it is the async-iterable twin of the open question "a thenable whose then() throws synchronously"; such iterables are broken. Cause: ComputeProto._update calls startAsync() -> resolveIterator() with no try, after FLAG_LOADING is set. Asserts the failure I think is right. */
	test("a task whose returned async iterable throws from [Symbol.asyncIterator]() fails instead of staying loading", async () => {
		const s = signal(0);
		let t;
		const r = root((r) => {
			r.recover(() => {});
			t = r.task((cx) => {
				if (cx.val(s) === 1) {
					return {
						[Symbol.asyncIterator]() {
							throw new Error("boom");
						}
					};
				}
				return 5;
			});
			r.effect((cx) => {
				cx.rejected(t) || cx.val(t);
			});
		});
		try {
			s.set(1);
		} catch {}
		await settle();
		expect(t.is(LOADING)).toBe(false);
		expect(t.is(ERROR)).toBe(true);
		r.dispose();
	});

	test("an async generator task with a c.pending() reader sees loading end at the first yield", async () => {
		const g = deferred();
		const seen = [];
		const r = root((r) => {
			const t = r.task(async function* () {
				await g.promise;
				yield "a";
				yield "b";
			});
			r.effect((cx) => {
				seen.push(cx.pending(t) ? "loading" : cx.val(t));
			});
		});
		g.resolve();
		await settle();
		expect(seen).toEqual(["loading", "a", "b"]);
		r.dispose();
	});
});

describe("setup form and controller", () => {
	test("an abort listener that calls the old run's resolve does not settle the new run", () => {
		const s = signal(0);
		const seen = [];
		let t;
		const r = root((r) => {
			t = r.task((cx) => {
				const n = cx.val(s);
				cx.suspend((res) => {
					if (n === 0) {
						cx.controller().signal.addEventListener("abort", () => res("old"));
					}
				});
			});
			r.effect((cx) => {
				seen.push(cx.val(t));
			});
		});
		s.set(1);
		expect(t.is(LOADING)).toBe(true);
		expect(seen.includes("old")).toBe(false);
		r.dispose();
	});

	test("a controller taken after the run settled, from a kept context, is aborted on the next re-run", async () => {
		const s = signal(0);
		let ctx;
		const r = root((r) => {
			r.spawn(async (cx) => {
				cx.val(s);
				ctx = cx;
				await cx.suspend(tick());
			});
		});
		await settle();
		const ctl = ctx.controller();
		expect(ctl.signal.aborted).toBe(false);
		s.set(1);
		expect(ctl.signal.aborted).toBe(true);
		r.dispose();
	});

	test("an abort listener that writes a signal the task reads re-runs it once more, after the current run", async () => {
		const s = signal(0);
		const flag = signal(0);
		let runs = 0;
		const r = root((r) => {
			const t = r.task(async (cx) => {
				runs++;
				cx.val(s);
				cx.val(flag);
				const ctl = cx.controller();
				ctl.signal.addEventListener("abort", () => flag.set(1));
				return await cx.suspend(new Promise(() => {}));
			});
			r.effect((cx) => cx.val(t));
		});
		expect(runs).toBe(1);
		s.set(1);
		await settle();
		/** Run 2 from s; its abort of run 1 wrote flag=1 -> run 3; run 3's abort of run 2 writes 1 again: no change. */
		expect(runs).toBe(3);
		r.dispose();
	});

	test("a setup reject with a Defect from c.refuse keeps its identity", async () => {
		let d;
		let got;
		const r = root((r) => {
			const src = r.compute((cx) => (d = cx.refuse("nope")));
			const t = r.task((cx) => {
				cx.suspend((res, rej) => {
					setTimeout(() => rej(cx.rejected(src)), 0);
				});
			});
			r.spawn(async (cx) => {
				cx.recover((e) => {
					got = e;
				});
				await cx.suspend(t);
			});
		});
		await new Promise((r) => setTimeout(r, 5));
		await settle();
		expect(got.error).toBe("nope");
		r.dispose();
	});
});

describe("kept contexts", () => {
	/** BUG (CONFIRMED): same root cause as the generator test above, through a kept context: a spawn's c.val() made after its async activation settled (e.g. from a timer) half-links the sender, and the spawn's next re-run crashes in patchDeps. README (Limitations): "reading through the wrong one, such as an outer c inside an inner callback, subscribes the wrong node", i.e. a misplaced read mis-subscribes, it does not corrupt the graph. Cause: val() on a TRACKING node that is neither LOADING nor running takes the sync stamp path, and _read() pushes an unconnected [sender, 0] pair for patchDeps to link "after the run". */
	test("a c.val() through a spawn's context after its async run settled does not crash its next re-run", async () => {
		const s = signal(1);
		const s2 = signal(1);
		let ctx;
		const r = root((r) => {
			r.effect((cx) => {
				cx.val(s);
			});
			r.spawn(async (cx) => {
				cx.val(s2);
				ctx = cx;
				await cx.suspend(tick());
			});
		});
		await settle();
		/** A context outside its activation cannot read. */
		expect(() => ctx.val(s)).toThrow("Cannot use a context outside its run");
		expect(() => s2.set(2)).not.toThrow();
		r.dispose();
	});
});

describe("bound, EAGER, DEFER and STABLE async nodes", () => {
	test("a bound task re-run mid-flight aborts the old controller and drops its result", async () => {
		const s = signal(1);
		const ds = {};
		const aborted = [];
		let t;
		const r = root((r) => {
			t = r.task(s, async (v, cx) => {
				cx.controller().signal.addEventListener("abort", () => aborted.push(v));
				ds[v] = deferred();
				return await cx.suspend(ds[v].promise);
			});
			r.effect((cx) => {
				cx.val(t);
			});
		});
		s.set(2);
		ds[1].resolve("one");
		await settle();
		expect(t.get()).toBe(void 0);
		expect(aborted).toEqual([1]);
		expect(t.is(LOADING)).toBe(true);
		ds[2].resolve("two");
		await settle();
		expect(t.get()).toBe("two");
		expect(t.is(LOADING)).toBe(false);
		r.dispose();
	});

	test("a bound spawn over a loading task runs with its seed, then with its value", async () => {
		const log = [];
		const g = deferred();
		const r = root((r) => {
			const t = r.task(async (cx) => await cx.suspend(g.promise), "seed");
			r.spawn(t, async (v) => {
				log.push(v);
			});
		});
		g.resolve("val");
		await settle();
		expect(log).toEqual(["seed", "val"]);
		r.dispose();
	});

	test("an EAGER task re-runs at once while a spawn waits on it, and the spawn gets only the new value", async () => {
		const s = signal(1);
		const ds = {};
		const log = [];
		let runs = 0;
		const r = root((r) => {
			const t = r.task(
				async (cx) => {
					const v = cx.val(s);
					runs++;
					ds[v] = deferred();
					return await cx.suspend(ds[v].promise);
				},
				void 0,
				EAGER
			);
			r.spawn(async (cx) => {
				log.push(await cx.suspend(t));
			});
		});
		s.set(2);
		expect(runs).toBe(2);
		ds[1].resolve("a");
		await settle();
		ds[2].resolve("b");
		await settle();
		expect(log).toEqual(["b"]);
		r.dispose();
	});

	test("a bound DEFER spawn waits for its dep's first change", async () => {
		const s = signal(1);
		const log = [];
		const r = root((r) => {
			r.spawn(
				s,
				async (v, cx) => {
					await cx.suspend(tick());
					log.push(v);
				},
				DEFER
			);
		});
		await settle();
		expect(log).toEqual([]);
		s.set(2);
		await settle();
		expect(log).toEqual([2]);
		r.dispose();
	});

	test("a STABLE task links the task it awaits in its first activation, and keeps listening", async () => {
		const s = signal(0);
		const a = signal("a");
		let runs = 0;
		let t;
		const r = root((r) => {
			const ta = r.task(async (cx) => {
				await cx.suspend(tick());
				return cx.val(a);
			});
			t = r.task(
				async (cx) => {
					runs++;
					const n = cx.val(s);
					const v = await cx.suspend(ta);
					return n + v;
				},
				void 0,
				STABLE
			);
			r.effect((cx) => cx.val(t));
		});
		await settle();
		expect(t.get()).toBe("0a");
		a.set("A");
		await settle();
		expect(t.get()).toBe("0A");
		s.set(1);
		await settle();
		expect(t.get()).toBe("1A");
		expect(runs).toBe(3);
		r.dispose();
	});

	test("c.defer() in a bound task reads without registering a deferred dep", async () => {
		const s = signal(1);
		const other = signal(10);
		let runs = 0;
		let t;
		const r = root((r) => {
			t = r.task(s, async (v, cx) => {
				runs++;
				const o = cx.defer(other);
				await cx.suspend(tick());
				return v + o;
			});
			r.effect((cx) => cx.val(t));
		});
		await settle();
		other.set(20);
		await settle();
		expect(t.get()).toBe(11);
		expect(runs).toBe(1);
		r.dispose();
	});

	test("a STABLE spawn whose first activation is a callback setup tracks a read made in the listener before resolve", () => {
		const s = signal(0);
		let fire;
		let runs = 0;
		const r = root((r) => {
			r.spawn(
				(cx) => {
					runs++;
					cx.suspend((res) => {
						fire = () => {
							cx.val(s);
							res();
						};
					});
				},
				STABLE
			);
		});
		fire();
		s.set(1);
		expect(runs).toBe(2);
		r.dispose();
	});
});

describe("waiters", () => {
	test("Promise.all over two suspends of the same loading task resumes once with both values", async () => {
		const g = deferred();
		let runs = 0;
		const log = [];
		const r = root((r) => {
			const t = r.task(async (cx) => await cx.suspend(g.promise));
			r.spawn(async (cx) => {
				runs++;
				const [x, y] = await Promise.all([cx.suspend(t), cx.suspend(t)]);
				log.push(x + y);
			});
		});
		g.resolve(3);
		await settle();
		expect(log).toEqual([6]);
		expect(runs).toBe(1);
		r.dispose();
	});

	test("a spawn that caught an awaited task's failure re-runs when the task later succeeds", async () => {
		const s = signal(0);
		const log = [];
		const r = root((r) => {
			const t = r.task(async (cx) => {
				const n = cx.val(s);
				await cx.suspend(tick());
				if (n === 0) {
					throw new Error("x");
				}
				return n;
			});
			r.spawn(async (cx) => {
				try {
					log.push(await cx.suspend(t));
				} catch (e) {
					log.push("caught " + e.error.message);
				}
			});
		});
		await settle();
		s.set(1);
		await settle();
		expect(log).toEqual(["caught x", 1]);
		r.dispose();
	});

	test("a task that catches the disposal PANIC of a task in another root settles with its fallback", async () => {
		let inner;
		let outer;
		const g = deferred();
		const child = root((r2) => {
			inner = r2.task(async (cx) => await cx.suspend(g.promise));
		});
		const r = root((r) => {
			outer = r.task(async (cx) => {
				try {
					return await cx.suspend(inner);
				} catch (e) {
					return "fallback:" + (e.type === PANIC);
				}
			});
			r.effect((cx) => cx.val(outer));
		});
		child.dispose();
		await settle();
		expect(outer.get()).toBe("fallback:true");
		expect(outer.is(LOADING)).toBe(false);
		r.dispose();
	});

	test("a waiting spawn disposed by a reader of the task it awaits never resumes", async () => {
		const g = deferred();
		const log = [];
		const show = signal(true);
		const r = root((r) => {
			const t = r.task(async (cx) => await cx.suspend(g.promise));
			r.effect((cx) => {
				if (cx.val(show)) {
					cx.spawn(async (c2) => {
						log.push("got " + (await c2.suspend(t)));
					});
				}
			});
			r.effect((cx) => {
				if (cx.val(t) === 1) {
					show.set(false);
				}
			});
		});
		g.resolve(1);
		await settle();
		expect(log).toEqual([]);
		r.dispose();
	});

	test("a callback waiter that writes the task's dep in its callback moves the other waiters on to the new value", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		let t;
		const r = root((r) => {
			t = r.task(async (cx) => {
				const n = cx.val(s);
				return await cx.suspend(ds[n].promise);
			});
			r.spawn(async (cx) => {
				log.push("A" + (await cx.suspend(t)));
			});
			r.spawn((cx) => {
				cx.suspend(t, (v) => {
					log.push("B" + v);
					if (v === "x") {
						s.set(1);
					}
				});
			});
			r.spawn(async (cx) => {
				log.push("C" + (await cx.suspend(t)));
			});
		});
		ds[0].resolve("x");
		await settle();
		expect(log).toEqual(["Bx"]);
		expect(t.is(LOADING)).toBe(true);
		ds[1].resolve("y");
		await settle();
		expect(log.slice().sort()).toEqual(["Ay", "Bx", "By", "Cy"]);
		r.dispose();
	});

	/** UNSURE: an array await reads the caller's array lazily: mutating the array after c.suspend(arr) (here arr.pop()) makes the re-scan on settle crash with "undefined is not an object (evaluating 'tasks[i]._flag')" inside waitArray's onSettle, thrown into the promise chain, and the spawn hangs loading forever. Why unsure: Promise.all snapshots its input and README says the array await "Returns when all of them have settled, with the values in the same order", but anod may simply require the array not to change (copying costs an allocation on a path that avoids them); toSenders() already copies when it must, "so the caller's array is left as it was". Asserts the snapshot semantics. */
	test("an array await is not affected by the caller mutating its array afterwards", async () => {
		const ga = deferred();
		const gb = deferred();
		let got;
		const r = root((r) => {
			const a = r.task(async (cx) => await cx.suspend(ga.promise));
			const b = r.task(async (cx) => await cx.suspend(gb.promise));
			r.spawn(async (cx) => {
				const arr = [a, b];
				const p = cx.suspend(arr);
				arr.pop();
				got = await p;
			});
		});
		let thrown = null;
		const onErr = (e) => {
			thrown = e;
		};
		process.on("unhandledRejection", onErr);
		try {
			ga.resolve(1);
			gb.resolve(2);
			await settle();
		} catch (e) {
			thrown = e;
		}
		process.off("unhandledRejection", onErr);
		expect(got).toEqual([1, 2]);
		r.dispose();
	});

	/** UNSURE: zero-arg c.pending() does not count a sender read through c.defer() in the same run, even though it is loading. README: "c.pending() with no argument asks 'am I pending?': whether anything the node has read so far in this run is loading." A deferred read is a read. Why unsure: c.defer() deliberately does not subscribe until settle, and depsLoading() only walks the links; one could argue "read" means "tracked". Asserts true. */
	test("zero-arg c.pending() counts a loading task read through c.defer() in this run", async () => {
		const g = deferred();
		const seen = [];
		const r = root((r) => {
			const t = r.task(async (cx) => await cx.suspend(g.promise), 0);
			r.task(async (cx) => {
				cx.defer(t);
				seen.push(cx.pending());
				await cx.suspend(tick());
			});
		});
		expect(seen).toEqual([true]);
		g.resolve(1);
		await settle();
		r.dispose();
	});
});

describe("stale activations", () => {
	/** BUG (CONFIRMED): a callback waiter with no onReject is failed by its task's rejection even when a dep that changed in the same settle made its run stale; the stale activation's error reaches c.recover(), and then the re-run (which here takes a branch that does not fail at all) runs too. With an onReject, or on success, the stale callback is dropped. README (Stale activation safety): "This applies to both resolve and reject: if a promise rejects after the node was invalidated, the error is also discarded. You are never notified about errors from stale activations." relay()'s own comment: "A dep that changed in this settle made the run stale, as for a promise (settleIf): its re-run takes over". Cause: relay() handles `fn === null` (no onReject) with node._error(value) before its isCurrent(node, time) check, so the staleness test only guards the callback paths. Same for the array form (waitArray's end() -> deliver -> relay). */
	test("a callback waiter with no onReject whose run went stale in the same settle does not report the rejection", async () => {
		const g = deferred();
		const log = [];
		const r = root((r) => {
			const T = r.task(async (cx) => await cx.suspend(g.promise));
			const X = r.compute((cx) => (cx.rejected(T) ? "failed" : "ok"));
			r.spawn((cx) => {
				cx.recover((e) => {
					log.push("recover:" + e.error.message);
				});
				if (cx.val(X) === "failed") {
					log.push("fallback");
					return;
				}
				cx.suspend(T, (v) => log.push("v:" + v));
			});
		});
		g.reject(new Error("E"));
		await settle();
		/** Observed: ["recover:E", "fallback"]. */
		expect(log).toEqual(["fallback"]);
		r.dispose();
	});

	/** BUG (CONFIRMED): array form of the previous bug: c.suspend([T, U], onResolve) with no onReject, stale in the same settle, still fails the spawn with T's error. README and cause as above (waitArray end(reject=null) -> deliver -> relay(fn === null) -> _error before isCurrent). */
	test("an array callback waiter with no onReject whose run went stale in the same settle does not report the rejection", async () => {
		const g = deferred();
		const log = [];
		const r = root((r) => {
			const T = r.task(async (cx) => await cx.suspend(g.promise));
			const U = r.task(() => 1);
			const X = r.compute((cx) => (cx.rejected(T) ? "failed" : "ok"));
			r.spawn((cx) => {
				cx.recover((e) => {
					log.push("recover:" + e.error.message);
				});
				if (cx.val(X) === "failed") {
					log.push("fallback");
					return;
				}
				cx.suspend([T, U], (v) => log.push("v:" + v));
			});
		});
		g.reject(new Error("E"));
		await settle();
		/** Observed: ["recover:E", "fallback"]. */
		expect(log).toEqual(["fallback"]);
		r.dispose();
	});

	test("control: the same waiter with an onReject drops the stale rejection", async () => {
		const g = deferred();
		const log = [];
		const r = root((r) => {
			const T = r.task(async (cx) => await cx.suspend(g.promise));
			const X = r.compute((cx) => (cx.rejected(T) ? "failed" : "ok"));
			r.spawn((cx) => {
				cx.recover((e) => {
					log.push("recover:" + e.error.message);
				});
				if (cx.val(X) === "failed") {
					log.push("fallback");
					return;
				}
				cx.suspend(
					T,
					(v) => log.push("v:" + v),
					(e) => log.push("onReject:" + e.error.message)
				);
			});
		});
		g.reject(new Error("E"));
		await settle();
		expect(log).toEqual(["fallback"]);
		r.dispose();
	});

	test("control: a success callback whose run went stale in the same settle is dropped, and the re-run sees a consistent pair", async () => {
		const g = deferred();
		const log = [];
		const r = root((r) => {
			const T = r.task(async (cx) => await cx.suspend(g.promise));
			const X = r.compute((cx) => (cx.val(T) ? "has" : "none"));
			r.spawn((cx) => {
				const x = cx.val(X);
				log.push("run:" + x);
				cx.suspend(T, (v) => log.push("v:" + v + "/" + x));
			});
		});
		g.resolve(1);
		await settle();
		expect(log).toEqual(["run:none", "run:has", "v:1/has"]);
		r.dispose();
	});

	test("a stale spawn's step chain over promises never reaches its later steps", async () => {
		const s = signal(0);
		const log = [];
		const gates = [deferred(), deferred()];
		const r = root((r) => {
			r.spawn((cx) => {
				const n = cx.val(s);
				cx.suspend(gates[n].promise, (v) => {
					log.push(n + ":step1:" + v);
					return cx.suspend(Promise.resolve(v + 1), (w) => {
						log.push(n + ":step2:" + w);
					});
				});
			});
		});
		gates[0].resolve(10);
		await tick();
		s.set(1);
		gates[1].resolve(20);
		await settle();
		expect(log.filter((l) => l.startsWith("0:step2"))).toEqual([]);
		expect(log).toContain("1:step2:21");
		r.dispose();
	});
});

describe("pulls from an async continuation", () => {
	/** BUG (CONFIRMED): a stale compute pulled by c.val() after an await runs its fn at idle, outside any transaction, so a c.set() inside it flushes in the middle of the fn: an effect runs before the compute has its new value and sees an inconsistent pair (other=2 with X=10, where X=20 wrote other=2). README (Batching): "Inside a batch or a flush, the write is queued", and the engine's own rule (ComputeProto._settle, checkStale): "a fn must never run while idle" / "a fn must run inside a transaction, so at idle the check opens one, as the idle get() does". Cause: _readAsync() (also _suspendTask()'s fast path, defer(), and rejected()/pending() through _readAsync) calls sender._refresh() directly; in a microtask continuation IDLE is true and no transaction is opened, unlike ComputeProto.get() and checkStale(). */
	test("a stale compute pulled after an await queues the writes its fn makes until it returns", async () => {
		const s = signal(1);
		const other = signal(0);
		const log = [];
		const g = deferred();
		const r = root((r) => {
			const X = r.compute((cx) => {
				const v = cx.val(s);
				cx.set(other, v);
				return v * 10;
			});
			r.effect((cx) => {
				const o = cx.val(other);
				if (o === 2) {
					log.push("E other=" + o + " X=" + cx.val(X));
				}
			});
			r.spawn(async (cx) => {
				await cx.suspend(g.promise);
				log.push("W X=" + cx.val(X));
			});
		});
		/** X has no reader that pulls it now: it stays stale. */
		s.set(2);
		g.resolve();
		await settle();
		/** Observed: ["E other=2 X=10", "W X=20"]. */
		expect(log).toEqual(["E other=2 X=20", "W X=20"]);
		r.dispose();
	});

	test("control: the same compute pulled by get() at idle queues its write until it returns", () => {
		const s = signal(1);
		const other = signal(0);
		const log = [];
		let X;
		const r = root((r) => {
			X = r.compute((cx) => {
				const v = cx.val(s);
				cx.set(other, v);
				return v * 10;
			});
			r.effect((cx) => {
				const o = cx.val(other);
				if (o === 2) {
					log.push("E other=" + o + " X=" + cx.val(X));
				}
			});
		});
		s.set(2);
		X.get();
		expect(log).toEqual(["E other=2 X=20"]);
		r.dispose();
	});
});

describe("randomized: every activation ends exactly once", () => {
	function rng(seed) {
		let x = seed >>> 0 || 1;
		return () => {
			x ^= x << 13;
			x ^= x >>> 17;
			x ^= x << 5;
			return (x >>> 0) / 4294967296;
		};
	}

	for (const form of ["promise", "task", "callback", "setup", "array"]) {
		test(`spawn awaiting through the ${form} form: each run finalizes once, and only the newest run completes`, async () => {
			for (let seed = 1; seed <= 25; seed++) {
				const rand = rng(seed * 7919);
				const s = signal(0);
				const finals = new Map();
				const completed = [];
				const pending = [];
				let latest = -1;
				const r = root((r) => {
					/** One gated task per run, so the task form re-runs too. */
					const src = r.task(async (cx) => {
						const n = cx.val(s);
						const d = deferred();
						pending.push({ n, d, kind: "task" });
						return await cx.suspend(d.promise);
					});
					r.spawn((cx) => {
						const n = cx.val(s);
						latest = n;
						cx.finalize(() => finals.set(n, (finals.get(n) || 0) + 1));
						if (form === "promise") {
							const d = deferred();
							pending.push({ n, d, kind: "own" });
							return cx.suspend(d.promise).then((v) => {
								completed.push(n === latest ? n : "STALE" + n);
							});
						}
						if (form === "task") {
							return cx.suspend(src).then(() => {
								completed.push(n === latest ? n : "STALE" + n);
							});
						}
						if (form === "callback") {
							cx.suspend(src, () => {
								completed.push(n === latest ? n : "STALE" + n);
							});
							return;
						}
						if (form === "array") {
							const d = deferred();
							pending.push({ n, d, kind: "own" });
							cx.suspend([src, d.promise], () => {
								completed.push(n === latest ? n : "STALE" + n);
							});
							return;
						}
						cx.suspend((res) => {
							const d = deferred();
							pending.push({ n, d, kind: "own" });
							d.promise.then(() => {
								res();
							});
						});
						completed.push("sync" + n);
					});
				});
				for (let step = 0; step < 12; step++) {
					const roll = rand();
					if (roll < 0.35) {
						s.set(s.get() + 1);
					} else if (pending.length > 0) {
						const i = Math.floor(rand() * pending.length);
						const p = pending.splice(i, 1)[0];
						p.d.resolve(p.n);
					}
					/** Each action at quiescence: a write in the microtask between a
					 *  guard's check and its continuation is the window tested
					 *  separately below. */
					await settle();
				}
				while (pending.length > 0) {
					pending.shift().d.resolve(-1);
					await settle();
				}
				await settle();
				r.dispose();
				for (const [n, count] of finals) {
					expect(`seed ${seed} run ${n}: ${count}`).toBe(`seed ${seed} run ${n}: 1`);
				}
				/** A run completes only while it is the newest, and at most once. */
				const stale = completed.filter((x) => typeof x === "string" && x.startsWith("STALE"));
				expect(`seed ${seed}: ${stale}`).toBe(`seed ${seed}: `);
				const done = completed.filter((x) => typeof x === "number");
				expect(`seed ${seed}: ${done.length}`).toBe(`seed ${seed}: ${new Set(done).size}`);
			}
		});
	}
});

describe("the guard's microtask window", () => {
	test("a re-run in the microtask between a promise guard's check and its continuation waits for the continuation's step", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		const r = root((r) => {
			r.spawn(async (cx) => {
				const n = cx.val(s);
				log.push("start " + n);
				cx.cleanup(() => log.push("clean " + n));
				await cx.suspend(ds[n].promise);
				log.push("run " + n + " at s=" + cx.val(s));
			});
		});
		ds[0].resolve("a");
		Promise.resolve().then(() => s.set(1));
		await settle();
		ds[1].resolve("b");
		await settle();
		expect(log).toEqual(["start 0", "run 0 at s=1", "clean 0", "start 1", "run 1 at s=1"]);
		r.dispose();
	});

	test("a disposal in the microtask between a promise guard's check and its continuation waits for the continuation's step", async () => {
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
		Promise.resolve().then(() => r.dispose());
		await settle();
		expect(log).toEqual(["continued a", "clean"]);
		expect(sp.is(DISPOSED)).toBe(true);
	});

	test("a re-run in the microtask between a task await's guard and its continuation waits for the continuation's step", async () => {
		for (let delay = 0; delay < 7; delay++) {
			const s = signal(0);
			const g = deferred();
			const log = [];
			const r = root((r) => {
				const t = r.task(async (cx) => await cx.suspend(g.promise));
				r.spawn(async (cx) => {
					const n = cx.val(s);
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
			p.then(() => s.set(1));
			await settle();
			const ran = log.indexOf("run 0");
			expect(ran === -1 || ran < log.indexOf("start 1")).toBe(true);
			expect(log.slice(-1)).toEqual(["run 1"]);
			r.dispose();
		}
	});

	test("a shield made in a held step takes the hold over: the run goes on past its next await", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		const r = root((r) => {
			r.spawn(async (cx) => {
				const n = cx.val(s);
				await cx.suspend(ds[n].promise);
				cx.shield();
				await cx.suspend(tick());
				log.push("finished " + n);
			});
		});
		ds[0].resolve("a");
		Promise.resolve().then(() => s.set(1));
		await settle();
		ds[1].resolve("b");
		await settle();
		expect(log).toEqual(["finished 0", "finished 1"]);
		r.dispose();
	});

	test("a held step's own write that re-runs it ends the step at its next suspend, a settled one too", async () => {
		const s = signal(0);
		const g = deferred();
		const log = [];
		const r = root((r) => {
			const settled = r.task(() => 1);
			r.spawn(async (cx) => {
				const n = cx.val(s);
				log.push("start " + n);
				if (n === 0) {
					await cx.suspend(g.promise);
					s.set(1);
					log.push("wrote");
					await cx.suspend(settled);
					log.push("never");
				}
			});
		});
		g.resolve();
		await settle();
		expect(log).toEqual(["start 0", "wrote", "start 1"]);
		r.dispose();
	});

	test("unsupported: a reaction chained after the guard moves the continuation behind the step's release", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const log = [];
		const r = root((r) => {
			r.spawn(async (cx) => {
				const n = cx.val(s);
				log.push("start " + n);
				await cx.suspend(ds[n].promise).then((x) => x);
				log.push("run " + n);
			});
		});
		ds[0].resolve("a");
		Promise.resolve().then(() => s.set(1));
		await settle();
		expect(log).toEqual(["start 0", "start 1", "run 0"]);
		r.dispose();
	});

	test("control: a callback waiter has no window: whatever the microtask order, only a current run's callback runs", async () => {
		for (let delay = 0; delay < 6; delay++) {
			const s = signal(0);
			const g = deferred();
			const log = [];
			const r = root((r) => {
				const t = r.task(async (cx) => await cx.suspend(g.promise));
				r.spawn((cx) => {
					const n = cx.val(s);
					cx.suspend(t, () => log.push(n === s.get()));
				});
			});
			g.resolve("a");
			let p = Promise.resolve();
			for (let i = 0; i < delay; i++) {
				p = p.then(() => {});
			}
			p.then(() => s.set(1));
			await settle();
			expect(log.every((x) => x)).toBe(true);
			r.dispose();
		}
	});
});

describe("assorted", () => {
	test("refresh() on a task waiting on another task removes it from that task's waiters, and the new run waits again", async () => {
		const g = deferred();
		let runs = 0;
		let inner;
		let outer;
		const r = root((r) => {
			inner = r.task(async (cx) => await cx.suspend(g.promise));
			outer = r.task(async (cx) => {
				runs++;
				return (await cx.suspend(inner)) + 1;
			});
			r.effect((cx) => cx.val(outer));
		});
		outer.refresh();
		expect(runs).toBe(2);
		expect(inner._chan._waiters.length).toBe(3);
		g.resolve(1);
		await settle();
		expect(outer.get()).toBe(2);
		r.dispose();
	});

	test("c.pending([...]) over a loading task and a settled signal is true, then false once the task settles", async () => {
		const g = deferred();
		const seen = [];
		const s = signal(1);
		const r = root((r) => {
			const t = r.task(async (cx) => await cx.suspend(g.promise));
			r.effect((cx) => {
				seen.push(cx.pending([s, t]));
			});
		});
		g.resolve(1);
		await settle();
		expect(seen).toEqual([true, false]);
		r.dispose();
	});

	test("a setup-form task's c.version() is the same in the setup and in a resolve made later", async () => {
		const versions = [];
		let fire;
		const r = root((r) => {
			const t = r.task((cx) => {
				versions.push(cx.version());
				cx.suspend((res) => {
					fire = () => {
						versions.push(cx.version());
						res(1);
					};
				});
			});
			r.effect((cx) => cx.val(t));
		});
		fire();
		expect(versions[0]).toBe(versions[1]);
		r.dispose();
	});

	test("a spawn's controller is aborted with the run's teardown before a waiting continuation could resume", async () => {
		const s = signal(0);
		const g = deferred();
		const events = [];
		const r = root((r) => {
			r.spawn(async (cx) => {
				const n = cx.val(s);
				cx.controller().signal.addEventListener("abort", () => events.push("abort" + n));
				cx.cleanup(() => events.push("cleanup" + n));
				await cx.suspend(g.promise);
				events.push("resumed" + n);
			});
		});
		s.set(1);
		g.resolve();
		await settle();
		expect(events).toEqual(["abort0", "cleanup0", "resumed1"]);
		r.dispose();
	});

	test("a task awaited by two spawns through different forms resumes both with the same settled value", async () => {
		const g = deferred();
		const log = [];
		const r = root((r) => {
			const t = r.task(async (cx) => await cx.suspend(g.promise));
			r.spawn(async (cx) => {
				log.push("await:" + (await cx.suspend(t)));
			});
			r.spawn((cx) => {
				cx.suspend(t, (v) => log.push("cb:" + v));
			});
			r.spawn((cx) => {
				cx.suspend([t], ([v]) => log.push("arr:" + v));
			});
		});
		g.resolve("v");
		await settle();
		expect(log.slice().sort()).toEqual(["arr:v", "await:v", "cb:v"]);
		r.dispose();
	});

	test("a task's setup reject after its re-run is ignored, and the new run settles normally", async () => {
		const s = signal(0);
		const rejects = [];
		let t;
		const r = root((r) => {
			t = r.task((cx) => {
				const n = cx.val(s);
				cx.suspend((res, rej) => {
					rejects[n] = rej;
					if (n === 1) {
						Promise.resolve().then(() => res("ok1"));
					}
				});
			});
			r.effect((cx) => {
				cx.rejected(t) || cx.val(t);
			});
		});
		s.set(1);
		rejects[0](new Error("stale"));
		await settle();
		expect(t.is(ERROR)).toBe(false);
		expect(t.get()).toBe("ok1");
		r.dispose();
	});

	test("a DEFER task awaited through the callback form runs then, and the callback gets its value", async () => {
		const log = [];
		const r = root((r) => {
			const t = r.task(
				async (cx) => {
					await cx.suspend(tick());
					return "late";
				},
				void 0,
				DEFER
			);
			r.spawn((cx) => {
				cx.suspend(t, (v) => log.push(v));
			});
		});
		await settle();
		expect(log).toEqual(["late"]);
		r.dispose();
	});
});
