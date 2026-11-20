import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, EAGER, WEAK, STABLE, DEFER, LOADING, ERROR, DISPOSED, PANIC, REFUSE } from "#anod";

/**
 * Round 4 exploratory suite: async. Line numbers in the FAILS comments are
 * src/internal.js as of 650360f, README line numbers as of the same commit.
 * "Pre-existing" means the same failure on a9865f8 (checked by importing
 * `git show a9865f8:src/internal.js`); a regression names the first commit
 * it fails on (checked commit by commit over a9865f8..HEAD).
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};
const macro = () => new Promise((r) => setTimeout(r, 0));

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Every [sender, slot] pair of a receiver's deps, as senders. */
function depsOf(node) {
	const out = [];
	if (node._dep1 !== null) {
		out.push(node._dep1);
	}
	if (node._deps !== null) {
		for (let i = 0; i < node._deps.length; i += 2) {
			out.push(node._deps[i]);
		}
	}
	return out;
}

/** How many times `receiver` sits in `sender`'s subscriber list. */
function subCount(sender, receiver) {
	let n = sender._sub1 === receiver ? 1 : 0;
	if (sender._subs !== null) {
		for (let i = 0; i < sender._subs.length; i += 2) {
			if (sender._subs[i] === receiver) {
				n++;
			}
		}
	}
	return n;
}

describe("deps a spawn reads across an await", () => {
	/**
	 * FAILS. README "Dependency tracking" (l.650): "On re-run, anod reconciles
	 * the dependency list: new deps are added, stale deps are removed, reused
	 * deps are kept in place", and l.654: "For nodes that read the same
	 * dependencies every run, they are re-used, and no additional objects are
	 * allocated." A read after an await subscribes again (_readAsync, l.1495),
	 * leaving a duplicate pair that settleDeps() is meant to drop ("Drops the
	 * duplicate deps that reads across awaits leave in _deps", l.5779). A task
	 * calls it on every settle (ComputeProto._settle, l.3012), but
	 * EffectProto._settle (l.3545) only calls it when there are c.defer() deps.
	 * patchDeps() then keeps both pairs on the next run, since both carry the
	 * run's stamp, so a spawn that reads x before and after its await gains one
	 * pair in its _deps and one in x's _subs on every run, for good.
	 * Pre-existing on a9865f8.
	 */
	test("a spawn reading a signal before and after its await keeps one link to it across runs", async () => {
		const x = signal(0);
		let sp;
		c.spawn(async (c) => {
			sp = c;
			c.val(x);
			await c.suspend(tick());
			c.val(x);
		});
		for (let i = 1; i <= 5; i++) {
			await settle();
			x.set(i);
		}
		await settle();
		expect(depsOf(sp).length).toBe(1);
		expect(subCount(x, sp)).toBe(1);
	});

	/**
	 * FAILS. Same culprit (EffectProto._settle, l.3545, skips settleDeps()
	 * without defers), through a step callback: it runs loading (runStep,
	 * l.5690), so its read subscribes again, and the settle of a spawn's run
	 * never drops the duplicate. Pre-existing on a9865f8.
	 */
	test("a sync spawn reading a signal in its fn and in its step callback keeps one link to it", () => {
		const x = signal(0);
		const t = c.task(() => 1);
		let sp;
		c.spawn((c) => {
			sp = c;
			c.val(x);
			c.suspend(t, () => {
				c.val(x);
			});
		});
		for (let i = 1; i <= 5; i++) {
			x.set(i);
		}
		expect(subCount(x, sp)).toBe(1);
		expect(depsOf(sp).filter((d) => d === x).length).toBe(1);
	});

	test("control: a task reading a signal before and after its await keeps one link to it", async () => {
		const x = signal(0);
		const t = c.task(async (c) => {
			c.val(x);
			await c.suspend(tick());
			return c.val(x);
		});
		const reader = c.effect((c) => {
			c.val(t);
		});
		for (let i = 1; i <= 5; i++) {
			await settle();
			x.set(i);
		}
		await settle();
		expect(t.get()).toBe(5);
		expect(subCount(x, t)).toBe(1);
		reader.dispose();
	});

	test("control: a spawn that reads a signal only after its await relinks it once per run", async () => {
		const x = signal(0);
		let sp;
		const seen = [];
		c.spawn(async (c) => {
			sp = c;
			await c.suspend(tick());
			seen.push(c.val(x));
		});
		for (let i = 1; i <= 3; i++) {
			await settle();
			x.set(i);
		}
		await settle();
		expect(seen).toEqual([0, 1, 2, 3]);
		expect(subCount(x, sp)).toBe(1);
	});
});

describe("STABLE nodes awaiting on a later run", () => {
	/**
	 * FAILS. README "STABLE" (l.836): "A stable node tracks its dependencies
	 * on its first run, and freezes them in place. Later runs read through
	 * c.val() without subscribing". _readAsync() honours this for a read after
	 * an await (l.1494), but _suspendTask()'s fast path for a settled task
	 * subscribes whenever the node is loading (l.2065), without the STABLE
	 * check: a later run that awaits a task it never read in its first run
	 * starts tracking it, and re-runs when it changes. Pre-existing on a9865f8.
	 */
	test("a STABLE task does not start tracking a settled task it first awaits after an await on a later run", async () => {
		const s = signal(0);
		const other = signal(10);
		const t2 = c.compute((c) => c.val(other));
		let runs = 0;
		const t = c.task(
			async (c) => {
				runs++;
				const v = c.val(s);
				await c.suspend(tick());
				return v > 0 ? v + c.suspend(t2) : v;
			},
			void 0,
			STABLE
		);
		await settle();
		s.set(1);
		t.get();
		await settle();
		expect(t.get()).toBe(11);
		expect(runs).toBe(2);
		other.set(20);
		t.get();
		await settle();
		expect(runs).toBe(2);
	});

	/**
	 * FAILS. Same culprit (_suspendTask's fast path, l.2065). A STABLE spawn
	 * never reconciles its deps after its first run, so each later run that
	 * awaits a settled task after an await links it once more: the task's
	 * subscriber list and the spawn's _deps grow by one pair per run. (Fixing
	 * the dedup of the test group above would hide the growth, but not the
	 * tracking.) Pre-existing on a9865f8.
	 */
	test("a STABLE spawn awaiting a settled task after an await on later runs does not link it again each run", async () => {
		const s = signal(0);
		const t2 = c.task(() => 5);
		let sp;
		let runs = 0;
		c.spawn(
			async (c) => {
				sp = c;
				runs++;
				c.val(s);
				await c.suspend(tick());
				if (runs > 1) {
					c.suspend(t2);
				}
			},
			STABLE
		);
		for (let i = 1; i <= 4; i++) {
			await settle();
			s.set(i);
		}
		await settle();
		expect(runs).toBe(5);
		expect(subCount(t2, sp)).toBe(0);
	});

	test("control: a STABLE task does not track a dep read through c.val() after an await on a later run", async () => {
		const s = signal(0);
		const other = signal(10);
		let runs = 0;
		const t = c.task(
			async (c) => {
				runs++;
				const v = c.val(s);
				await c.suspend(tick());
				return v > 0 ? v + c.val(other) : v;
			},
			void 0,
			STABLE
		);
		await settle();
		s.set(1);
		t.get();
		await settle();
		expect(t.get()).toBe(11);
		other.set(20);
		t.get();
		await settle();
		expect(runs).toBe(2);
	});
});

describe("a loading task re-run whose first step settles at once", () => {
	/**
	 * FAILS. README "Task" (l.482): "Readers of a task run when it starts
	 * loading again ... A task that re-runs while it is still loading doesn't
	 * tell them twice." ComputeProto._update stamps _ctime = time before it
	 * calls settleHeld() whenever the run started loading (l.3231: "Settled in
	 * the fn: it ends loading, a change whatever the value"), but the held
	 * first step may continue with a step that waits: the run did not end
	 * loading. settleHeld() then calls startedLoading() (426b26f), which rightly
	 * leaves _ctime alone for a node that was loading, but the stamp is
	 * already there, so every c.pending() reader runs again and sees the same
	 * `true`. Regression from 032a214 (passes on a9865f8 and bc714f2's parent).
	 */
	test("a c.pending() reader does not run again when a loading task re-runs and is still loading", async () => {
		const s = signal(1);
		const a = c.task(() => "a");
		const d = deferred();
		const b = c.task((c) => c.suspend(d.promise));
		const t = c.task((c) => {
			c.val(s);
			return c.suspend(a, (av) => c.suspend(b, (bv) => av + bv));
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t));
		});
		expect(seen).toEqual([true]);
		s.set(2);
		expect(seen).toEqual([true]);
		d.resolve("b");
		await settle();
		expect(seen).toEqual([true, false]);
		expect(t.get()).toBe("ab");
	});

	/**
	 * FAILS. Same culprit (the _ctime stamp at l.3231 before settleHeld), when
	 * the settled first step's callback returns a promise, which runStep()
	 * adopts (l.5707): the run is still loading. Regression from 032a214.
	 */
	test("a c.pending() reader does not run again when a loading task re-runs into a step that returns a promise", async () => {
		const s = signal(1);
		const a = c.task(() => "a");
		const ds = [];
		const t = c.task((c) => {
			c.val(s);
			return c.suspend(a, (av) => {
				const d = deferred();
				ds.push(d);
				return d.promise.then((v) => av + v);
			});
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t));
		});
		s.set(2);
		expect(seen).toEqual([true]);
		ds[1].resolve("!");
		await settle();
		expect(seen).toEqual([true, false]);
		expect(t.get()).toBe("a!");
	});

	test("control: a loading task re-run that waits on a promise again does not tell its reader twice", () => {
		const s = signal(1);
		const d = deferred();
		const t = c.task((c) => {
			c.val(s);
			return c.suspend(d.promise);
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t));
		});
		s.set(2);
		expect(seen).toEqual([true]);
	});

	test("control: a loading task re-run whose held chain ends synchronously tells its reader once, that it ended", () => {
		const s = signal(1);
		const d = deferred();
		const a = c.task(() => "a");
		const t = c.task((c) =>
			c.val(s) === 1 ? c.suspend(d.promise) : c.suspend(a, (av) => c.suspend(a, (av2) => av + av2))
		);
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(t));
		});
		s.set(2);
		expect(seen).toEqual([true, false]);
		expect(t.get()).toBe("aa");
	});
});

describe("an async fn that throws after a callback suspend", () => {
	/**
	 * FAILS. README "c.recover(), REFUSE, PANIC" (l.556): "anywhere: any
	 * other throw is a PANIC", and "c.panic()" (l.1005): "It throws, failing
	 * the current run". README l.1307 only forbids a callback suspend in an
	 * async fn after an await; one before the first await is allowed. A throw
	 * in an async fn rejects the promise it returns instead of throwing, and
	 * with FLAG_CALLBACK set ComputeProto._update (l.3219) ignores what the fn
	 * returned: settleHeld() runs the callback and the task settles with its
	 * value, while the rejection goes unhandled. 62fbe2c made a sync throw win
	 * over the callback; the async throw still loses. Pre-existing on a9865f8.
	 */
	test("a task whose async fn throws after a callback suspend on a settled task fails", async () => {
		const a = c.task(() => "a");
		const t = c.task(async (c) => {
			c.suspend(a, (v) => "cb:" + v);
			throw new Error("boom");
		});
		await settle();
		expect(t.is(ERROR)).toBe(true);
		expect(c.compute((c) => c.rejected(t)).get().error.message).toBe("boom");
	});

	/**
	 * FAILS. Same culprit for a spawn: EffectProto._update's callback branch
	 * (l.3459) ignores the async fn's promise, so c.panic() after a callback
	 * suspend never reaches the spawn's c.recover(); the run settles through
	 * the callback instead. Pre-existing on a9865f8.
	 */
	test("a spawn whose async fn panics after a callback suspend gets the panic in its recover", async () => {
		const d = deferred();
		const a = c.task((c) => c.suspend(d.promise));
		const seen = [];
		c.spawn(async (c) => {
			c.recover((e) => {
				seen.push("recover " + e.error);
			});
			c.suspend(a, (v) => {
				seen.push("cb " + v);
			});
			c.panic("boom");
		});
		d.resolve("x");
		await settle();
		expect(seen).toEqual(["recover boom"]);
	});

	test("control: a sync fn that throws after a callback suspend fails the task", () => {
		const a = c.task(() => "a");
		const t = c.task((c) => {
			c.suspend(a, (v) => "cb:" + v);
			throw new Error("boom");
		});
		expect(t.is(ERROR)).toBe(true);
	});

	test("control: an async fn whose callback suspend is its only work settles with the callback's value", async () => {
		const d = deferred();
		const a = c.task((c) => c.suspend(d.promise));
		const t = c.task(async (c) => c.suspend(a, (v) => "cb:" + v));
		expect(t.is(LOADING)).toBe(true);
		d.resolve("x");
		await settle();
		expect(t.get()).toBe("cb:x");
	});
});

describe("an array await's waits left behind after it ends", () => {
	/**
	 * FAILS. README "Array" (l.1177): "Returns when all of them have settled,
	 * with the values in the same order", and l.1248: "the run settles with
	 * the last step's result". waitArray's bind() (l.2256) binds one waiter
	 * per index, so a loading task listed twice gets two [node, onSettle,
	 * onFail] entries. Its settle detaches both and resumes them in turn: the
	 * first ends the array, whose callback continues with a step that waits,
	 * which sets FLAG_RELAY on the node; the second entry is then relayed by
	 * deliver() (l.5520) as if onSettle were the step's callback, and the task
	 * settles with what onSettle returns, undefined, before its real next step
	 * delivers. Regression from c32c808 (bind() binding every loading member;
	 * before it only the blocked one was bound, once).
	 */
	test("a task whose array lists a loading task twice and continues with a waiting step settles with that step", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise));
		const t1 = c.task((c) => c.suspend([t0, t0], (vals) => c.suspend(Promise.resolve(0), () => "v" + vals.join())));
		d.resolve(5);
		await settle();
		expect(t1.get()).toBe("v5,5");
	});

	/**
	 * FAILS. Same culprit without a duplicate: [t2, t0] where t2 is a step
	 * over t0. t0's settle resumes t2's step, which settles t2 and resumes
	 * the array from inside t0's settle; the array ends, its callback waits on
	 * a promise (FLAG_RELAY), and then t0's own, already detached entry for
	 * the array is delivered and relayed as the step. Regression from c32c808.
	 */
	test("a task whose array ends inside the settle of a member it also waits on settles with its next step", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise));
		const t2 = c.task((c) => c.suspend(t0, (v) => v + 1));
		const t4 = c.task((c) => c.suspend([t2, t0], ([a, b]) => c.suspend(Promise.resolve(0), () => a + b)));
		d.resolve(10);
		await settle();
		expect(t4.get()).toBe(21);
	});

	/**
	 * FAILS. Same culprit in a spawn: the stale entry is relayed as a step
	 * that returns, so the run settles early: its finalizers run before the
	 * next step it waits on delivers (README "c.finalize()" l.627: "A run
	 * that completes has run them already, so they always come before the
	 * teardown"; l.1248: "the run settles with the last step's result").
	 * Regression from c32c808.
	 */
	test("a spawn whose array lists a loading task twice runs its finalizer after its last step", async () => {
		const d = deferred();
		const d2 = deferred();
		const t0 = c.task((c) => c.suspend(d.promise));
		const log = [];
		c.spawn((c) => {
			c.finalize(() => log.push("fin"));
			c.suspend([t0, t0], () => c.suspend(d2.promise, (x) => {
				log.push("step " + x);
			}));
		});
		d.resolve(1);
		await settle();
		d2.resolve("x");
		await settle();
		expect(log).toEqual(["step x", "fin"]);
	});

	test("control: an array listing a loading task twice whose callback returns settles with both values", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise));
		const t1 = c.task((c) => c.suspend([t0, t0], (vals) => vals.join()));
		d.resolve(5);
		await settle();
		expect(t1.get()).toBe("5,5");
	});

	test("control: a spawn awaiting an array that lists a loading task twice resumes once", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise));
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([t0, t0]));
			got.push(await c.suspend(Promise.resolve("next")));
		});
		d.resolve(5);
		await settle();
		expect(got).toEqual([[5, 5], "next"]);
	});
});

describe("a step that settles a task whose dep changed", () => {
	/**
	 * FAILS. README "4. Task callbacks" (l.1248): a callback continues the
	 * run; "Stale activation safety" (l.1426): "an async run always sees a
	 * snapshot that was consistent at some point in time"; "Task" (l.1169):
	 * "If fetchTask re-runs, the spawn is notified and re-runs too." t2 reads
	 * t1 (a compute over t0) in its first step, then waits on t0. t0's settle
	 * marks t1 stale and t2 pending (its re-run is queued, as t3 waits on it),
	 * then relays t2's step: relay() (l.5544) settles t2 with t1's old value
	 * and t0's new one, with no isCurrent() check such as settleIf() makes for
	 * a promise (l.5113), and settleNotify() subscribes the waiting t3 then
	 * (pass 2, l.5317), after t2's pending notice went out. t2's queued re-run
	 * changes its value, but t3 was never marked, so it never runs again: it
	 * keeps the transient value next to the new one for good. Pre-existing on
	 * a9865f8.
	 */
	test("a task waiting on a task whose step settles with a stale read sees the value its re-run gives", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise), "seed");
		const t1 = c.compute((c) => "t1:" + c.val(t0));
		const t2 = c.task((c) => c.suspend(t1, (a) => c.suspend(t0, (b) => a + "|" + b)));
		const t3 = c.task(async (c) => {
			const x = await c.suspend(t2);
			return [x, c.val(t2)];
		});
		d.resolve("new");
		await settle();
		expect(t2.get()).toBe("t1:new|new");
		expect(t3.get()).toEqual(["t1:new|new", "t1:new|new"]);
	});

	/**
	 * FAILS. Same culprit (relay() settles a pending task, and the waiter is
	 * subscribed after the pending notice): a spawn awaiting t2 resumes with
	 * the transient value and is never told of the value t2's re-run gives.
	 * Pre-existing on a9865f8.
	 */
	test("a spawn awaiting a task whose step settles with a stale read runs again with the value its re-run gives", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise), "seed");
		const t1 = c.compute((c) => "t1:" + c.val(t0));
		const t2 = c.task((c) => c.suspend(t1, (a) => c.suspend(t0, (b) => a + "|" + b)));
		const seen = [];
		c.spawn(async (c) => {
			seen.push(await c.suspend(t2));
		});
		d.resolve("new");
		await settle();
		expect(seen[seen.length - 1]).toBe("t1:new|new");
	});

	/**
	 * FAILS. Same culprit (relay(), l.5544, runs a step of a node that the
	 * settle has just made pending, with no isCurrent() check): README l.1246
	 * "a read inside the callback sees the graph as it is after the settle",
	 * l.1426 "an async run always sees a snapshot that was consistent at some
	 * point in time". The spawn's step pairs t1's old value with t0's new one,
	 * a state the graph never had, and only then re-runs. The await form of
	 * the same chain drops the stale continuation (control below).
	 * Pre-existing on a9865f8.
	 */
	test("a spawn's step never pairs a read the settle made stale with the settled value", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise), "seed");
		const t1 = c.compute((c) => "t1:" + c.val(t0));
		const log = [];
		c.spawn((c) => {
			c.suspend(t1, (a) => c.suspend(t0, (b) => {
				log.push(a + "|" + b);
			}));
		});
		d.resolve("new");
		await settle();
		expect(log).toEqual(["t1:new|new"]);
	});

	test("control: the same chain written with awaits never settles with the stale read", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise), "seed");
		const t1 = c.compute((c) => "t1:" + c.val(t0));
		const values = [];
		const t2 = c.task(async (c) => {
			const a = await c.suspend(t1);
			const b = await c.suspend(t0);
			values.push(a + "|" + b);
			return a + "|" + b;
		});
		const seen = [];
		c.spawn(async (c) => {
			seen.push(await c.suspend(t2));
		});
		d.resolve("new");
		await settle();
		expect(seen).toEqual(["t1:new|new"]);
		expect(t2.get()).toBe("t1:new|new");
	});

	test("control: an array step over the compute and the task reads both fresh", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise), "seed");
		const t1 = c.compute((c) => "t1:" + c.val(t0));
		const t2 = c.task((c) => c.suspend([t1, t0], ([a, b]) => a + "|" + b));
		const seen = [];
		c.spawn(async (c) => {
			seen.push(await c.suspend(t2));
		});
		d.resolve("new");
		await settle();
		expect(seen).toEqual(["t1:new|new"]);
	});
});

describe("c.pending() and c.rejected()", () => {
	test("c.pending() of an empty array is false and subscribes to nothing", () => {
		let sp;
		c.effect((c) => {
			sp = c;
			expect(c.pending([])).toBe(false);
		});
		expect(depsOf(sp).length).toBe(0);
	});

	test("c.pending() over a signal is false, and a write still re-runs the reader", () => {
		const s = signal(1);
		const seen = [];
		c.effect((c) => {
			seen.push(c.pending(s));
		});
		s.set(2);
		expect(seen).toEqual([false, false]);
	});

	test("c.rejected() of a failed task that loads again keeps its Defect until the reload settles", async () => {
		const s = signal(0);
		const d = deferred();
		const t = c.task(s, (v, c) => (v === 0 ? c.refuse("bad") : c.suspend(d.promise)));
		const seen = [];
		c.effect((c) => {
			const err = c.rejected(t);
			seen.push([c.pending(t), err === null ? null : err.error]);
		});
		s.set(1);
		d.resolve("ok");
		await settle();
		expect(seen).toEqual([[false, "bad"], [true, "bad"], [false, null]]);
		expect(t.get()).toBe("ok");
	});

	test("zero-arg c.pending() after a callback suspend on a loading task is false: the wait is not a read", () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		let before;
		c.spawn((c) => {
			c.suspend(t, () => {});
			before = c.pending();
		});
		expect(before).toBe(false);
	});

	test("zero-arg c.pending() after an await of a task that settled sees nothing loading", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const seen = [];
		c.spawn(async (c) => {
			await c.suspend(t);
			seen.push(c.pending());
		});
		d.resolve(1);
		await settle();
		expect(seen).toEqual([false]);
	});

	test("c.pending() on a resource whose save is in flight is true for a spawn after an await", async () => {
		const r = resource(1);
		const d = deferred();
		const seen = [];
		c.spawn(async (c) => {
			await c.suspend(tick());
			seen.push(c.pending(r));
		});
		r.set(2, () => d.promise);
		await settle();
		d.resolve(3);
		await settle();
		expect(seen[0]).toBe(true);
		expect(seen[seen.length - 1]).toBe(false);
		expect(r.get()).toBe(3);
	});
});

describe("c.defer()", () => {
	test("a deferred dep read in a spawn's step callback re-runs the spawn when it changed before the settle", async () => {
		const tok = signal("a");
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const seen = [];
		c.spawn((c) => {
			c.suspend(t, (v) => {
				seen.push(v + ":" + c.defer(tok));
				return c.suspend(Promise.resolve(0), () => {});
			});
		});
		d.resolve("x");
		await settle(2);
		tok.set("b");
		await settle();
		expect(seen).toEqual(["x:a", "x:b"]);
	});

	test("a deferred dep that is a loading task reads its old value and re-runs when it settled meanwhile", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const src = c.task((c) => c.suspend(d1.promise), "old");
		let runs = 0;
		const t = c.task(async (c) => {
			runs++;
			const v = c.defer(src);
			await c.suspend(d2.promise);
			return v;
		});
		d1.resolve("new");
		await settle();
		d2.resolve();
		await settle();
		const reader = c.effect((c) => {
			c.val(t);
		});
		await settle();
		expect(runs).toBe(2);
		expect(t.is(LOADING)).toBe(false);
		expect(t.get()).toBe("new");
		reader.dispose();
	});

	test("c.defer() of a disposed task in an async task fails it, as c.val() does", async () => {
		const src = c.task(() => 1);
		src.dispose();
		const t = c.task(async (c) => c.defer(src));
		await settle();
		expect(t.is(ERROR)).toBe(true);
	});

	test("a deferred dep of a task whose sync re-run ends loading is subscribed and not re-run for", async () => {
		const s = signal(0);
		const tok = signal("a");
		const d = deferred();
		let runs = 0;
		const t = c.task(s, (v, c) => {
			runs++;
			const k = c.defer(tok);
			return v === 0 ? c.suspend(d.promise) : k + v;
		});
		s.set(1);
		expect(t.get()).toBe("a1");
		expect(runs).toBe(2);
		tok.set("b");
		expect(t.get()).toBe("b1");
		expect(runs).toBe(3);
	});
});

describe("EAGER tasks", () => {
	test("an EAGER task waiting on a loading task re-runs on its own dep change and waits again", async () => {
		const s = signal(1);
		const d = deferred();
		const src = c.task((c) => c.suspend(d.promise));
		let runs = 0;
		const e = c.task(
			s,
			async (v, c) => {
				runs++;
				return v + (await c.suspend(src));
			},
			void 0,
			EAGER
		);
		s.set(2);
		expect(runs).toBe(2);
		d.resolve(10);
		await settle();
		expect(e.get()).toBe(12);
		expect(runs).toBe(2);
	});

	test("an EAGER task with no readers starts its re-run when an awaited task re-settles", async () => {
		const s = signal(1);
		const src = c.task(s, async (v, c) => {
			await c.suspend(tick());
			return v;
		});
		const seen = [];
		const e = c.task(async (c) => {
			const v = await c.suspend(src);
			seen.push(v);
			return v;
		}, void 0, EAGER);
		await settle();
		s.set(2);
		await settle();
		expect(seen).toEqual([1, 2]);
		expect(e.get()).toBe(2);
	});

	test("an EAGER task disposed while loading rejects its waiter", async () => {
		const d = deferred();
		const e = c.task((c) => c.suspend(d.promise), void 0, EAGER);
		const errs = [];
		c.spawn(async (c) => {
			c.recover((err) => {
				errs.push(err.type);
			});
			await c.suspend(e);
		});
		e.dispose();
		await settle();
		expect(errs).toEqual([PANIC]);
	});

	test("an EAGER chain of tasks loads and settles in order with one reader run per change", async () => {
		const s = signal(1);
		const a = c.task(s, async (v, c) => {
			await c.suspend(tick());
			return v * 2;
		}, void 0, EAGER);
		const b = c.task(async (c) => (await c.suspend(a)) + 1, void 0, EAGER);
		const seen = [];
		c.effect((c) => {
			if (!c.pending(b)) {
				seen.push(c.val(b));
			}
		});
		await settle();
		s.set(5);
		await settle();
		expect(seen).toEqual([3, 11]);
	});
});

describe("controllers", () => {
	test("a task's controller taken in a held step is the run's, and is aborted by its re-run", () => {
		const s = signal(1);
		const a = c.task(() => "a");
		const ctrls = [];
		const t = c.task((c) => {
			c.val(s);
			ctrls.push(c.controller());
			return c.suspend(a, () => {
				ctrls.push(c.controller());
				return 1;
			});
		});
		expect(ctrls[0]).toBe(ctrls[1]);
		expect(ctrls[0].signal.aborted).toBe(false);
		s.set(2);
		t.get();
		expect(ctrls[0].signal.aborted).toBe(true);
		expect(ctrls[2].signal.aborted).toBe(false);
	});

	test("a spawn's controller is aborted when a task it waits on is disposed and its recover re-runs nothing", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		let ctrl;
		const seen = [];
		c.spawn(async (c) => {
			ctrl = c.controller();
			c.recover(() => {
				seen.push(ctrl.signal.aborted);
			});
			await c.suspend(t);
		});
		t.dispose();
		await settle();
		expect(seen).toEqual([false]);
	});

	test("an async generator task's controller is aborted when the task re-runs mid-iteration", async () => {
		const s = signal(1);
		const ctrls = [];
		const t = c.task(s, async function* (v, c) {
			ctrls.push(c.controller());
			yield v;
			await c.suspend(new Promise(() => {}));
		});
		await settle();
		expect(t.get()).toBe(1);
		s.set(2);
		t.get();
		await settle();
		expect(ctrls[0].signal.aborted).toBe(true);
		expect(ctrls[1].signal.aborted).toBe(false);
	});

	test("a controller taken in a spawn's continuation after its run was replaced is the new run's", async () => {
		const s = signal(1);
		const d = deferred();
		const ctrls = [];
		c.spawn(async (c) => {
			const v = c.val(s);
			if (v === 1) {
				await d.promise;
				ctrls.push(["stale", c.controller()]);
			} else {
				ctrls.push(["new", c.controller()]);
			}
		});
		s.set(2);
		d.resolve();
		await settle();
		expect(ctrls.map((x) => x[0])).toEqual(["new", "stale"]);
		expect(ctrls[1][1]).toBe(ctrls[0][1]);
	});
});

describe("shields with async work", () => {
	test("a shield taken in a step callback holds the owner's disposal until the chain delivers", async () => {
		const d = deferred();
		const d2 = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const log = [];
		const r = root((c) => {
			c.cleanup(() => log.push("root cleanup"));
			c.spawn((c) => {
				c.suspend(t, (v) => {
					c.shield();
					return c.suspend(d2.promise, (w) => {
						log.push("done " + v + w);
					});
				});
			});
		});
		d.resolve("a");
		await settle();
		r.dispose();
		expect(log).toEqual([]);
		d2.resolve("b");
		await settle();
		expect(log).toEqual(["done ab", "root cleanup"]);
	});

	test("a shielded spawn's setup resolve after dispose(true) is ignored", async () => {
		let res;
		const log = [];
		const r = root((c) => {
			c.spawn((c) => {
				c.shield();
				c.finalize(() => log.push("fin"));
				c.suspend((resolve) => {
					res = resolve;
				});
			});
		});
		r.dispose();
		r.dispose(true);
		expect(log).toEqual(["fin"]);
		res();
		await settle();
		expect(log).toEqual(["fin"]);
	});

	test("a shielded spawn that refreshes itself after an await re-runs once its run ends", async () => {
		let runs = 0;
		const d = deferred();
		let sp;
		c.spawn(async (c) => {
			sp = c;
			runs++;
			c.shield();
			if (runs === 1) {
				c.refresh();
				await c.suspend(d.promise);
			}
		});
		await settle();
		expect(runs).toBe(1);
		d.resolve();
		await settle();
		expect(runs).toBe(2);
		expect(sp.is(LOADING)).toBe(false);
	});

	test("a change during a shielded spawn's array await re-runs it once, with fresh values", async () => {
		const s = signal(1);
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const seen = [];
		c.spawn(async (c) => {
			const v = c.val(s);
			c.shield();
			const [x] = await c.suspend([t]);
			seen.push([v, x]);
		});
		s.set(2);
		s.set(3);
		expect(seen).toEqual([]);
		d.resolve("x");
		await settle();
		expect(seen).toEqual([[1, "x"], [3, "x"]]);
	});
});

describe("cycles", () => {
	test("a task awaiting a spawn that waits on it fails with Cycle detected", async () => {
		const d = deferred();
		const s = signal(0);
		let sp;
		const t = c.task(s, async (v, c) => {
			if (v === 1) {
				return await c.suspend(sp);
			}
			return await c.suspend(d.promise);
		});
		sp = c.spawn(async (c) => {
			await c.suspend(t);
		});
		s.set(1);
		t.get();
		await settle();
		expect(t.is(ERROR)).toBe(true);
		expect(c.compute((c) => c.rejected(t)).get().error.message).toBe("Cycle detected");
	});

	test("a callback-form array await that closes a cycle hands onReject the error and the task settles with it", async () => {
		const d = deferred();
		const s = signal(0);
		let b;
		const a = c.task(s, (v, c) => (v === 0 ? c.suspend(d.promise) : c.suspend([b], () => "never", (e) => "rej:" + e.error.message)));
		b = c.task(async (c) => await c.suspend(a));
		s.set(1);
		expect(a.get()).toBe("rej:Cycle detected");
	});

	test("awaiting a task that waits on a third task, which is unrelated, is not a cycle", async () => {
		const d = deferred();
		const t0 = c.task((c) => c.suspend(d.promise));
		const t1 = c.task(async (c) => await c.suspend(t0));
		const t2 = c.task(async (c) => (await c.suspend([t1, t0])).join());
		d.resolve(1);
		await settle();
		expect(t2.get()).toBe("1,1");
	});
});

describe("async generators", () => {
	test("a spawn awaiting a generator task resumes with the first yield and re-runs on the next", async () => {
		const d = deferred();
		const t = c.task(async function* (c) {
			yield 1;
			await c.suspend(d.promise);
			yield 2;
		});
		const seen = [];
		c.spawn(async (c) => {
			seen.push(await c.suspend(t));
		});
		await settle();
		d.resolve();
		await settle();
		expect(seen).toEqual([1, 2]);
	});

	test("a generator task disposed between yields closes its iterator and runs its finally", async () => {
		const d = deferred();
		const log = [];
		const t = c.task(async function* (c) {
			try {
				yield 1;
				await d.promise;
				yield 2;
			} finally {
				log.push("finally");
			}
		});
		await settle();
		t.dispose();
		d.resolve();
		await settle();
		expect(log).toEqual(["finally"]);
	});

	test("a generator task that yields an equal value twice notifies its readers once for it", async () => {
		const d = deferred();
		const t = c.task(async function* () {
			yield 1;
			await d.promise;
			yield 1;
		});
		const seen = [];
		c.effect((c) => {
			if (!c.pending(t)) {
				seen.push(c.val(t));
			}
		});
		await settle();
		d.resolve();
		await settle();
		expect(seen).toEqual([1]);
	});
});

describe("stale continuations", () => {
	test("a stale spawn's step callback on a promise never runs", async () => {
		const s = signal(1);
		const ds = [deferred(), deferred()];
		const seen = [];
		c.spawn((c) => {
			const v = c.val(s);
			c.suspend(ds[v - 1].promise, (x) => {
				seen.push(v + x);
			});
		});
		s.set(2);
		ds[0].resolve("a");
		ds[1].resolve("b");
		await settle();
		expect(seen).toEqual(["2b"]);
	});

	test("a stale task's later step never settles it, even after its re-run settled", async () => {
		const s = signal(1);
		const d1 = deferred();
		const t = c.task(s, (v, c) => (v === 1 ? c.suspend(d1.promise, (x) => "old" + x) : "new"));
		s.set(2);
		expect(t.get()).toBe("new");
		d1.resolve("!");
		await settle();
		expect(t.get()).toBe("new");
	});

	test("an await of a task inside a disposed spawn's continuation never resumes", async () => {
		const d = deferred();
		const t = c.task(() => 1);
		const seen = [];
		const sp = c.spawn(async (c) => {
			await d.promise;
			seen.push(await c.suspend(t));
		});
		sp.dispose();
		d.resolve();
		await settle();
		expect(seen).toEqual([]);
	});

	test("a setup resolve from a stale run is ignored even when the new run uses the setup form too", async () => {
		const s = signal(1);
		const res = [];
		const t = c.task(s, (v, c) => {
			c.suspend((r) => {
				res.push(r);
			});
		});
		s.set(2);
		t.get();
		res[0]("old");
		await settle();
		expect(t.is(LOADING)).toBe(true);
		res[1]("new");
		await settle();
		expect(t.get()).toBe("new");
	});
});

describe("waiters and subscribers", () => {
	test("a waiter is subscribed when the task settles, so a later settle re-runs it", async () => {
		const s = signal(1);
		const t = c.task(s, async (v, c) => {
			await c.suspend(tick());
			return v;
		});
		const seen = [];
		c.spawn(async (c) => {
			seen.push(await c.suspend(t));
		});
		await settle();
		s.set(2);
		await settle();
		expect(seen).toEqual([1, 2]);
	});

	test("a callback waiter disposed before the task settles never runs its callback", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const seen = [];
		const r = root((c) => {
			c.spawn((c) => {
				c.suspend(t, (v) => seen.push(v));
			});
		});
		r.dispose();
		d.resolve(1);
		await settle();
		expect(seen).toEqual([]);
		expect(t._chan._waiters).toBe(null);
	});

	test("a paused spawn still resumes its own run when the task it awaits settles", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise));
		const seen = [];
		const sp = c.spawn(async (c) => {
			seen.push(await c.suspend(t));
		});
		sp.pause();
		d.resolve(1);
		await settle();
		expect(seen).toEqual([1]);
	});

	test("a task waited on by a promise await and a callback await of one spawn settles both", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const a = c.task((c) => c.suspend(d1.promise));
		const b = c.task((c) => c.suspend(d2.promise));
		const seen = [];
		c.spawn(async (c) => {
			const p = c.suspend(b);
			seen.push(await c.suspend(a));
			seen.push(await p);
		});
		d2.resolve("b");
		await settle();
		d1.resolve("a");
		await settle();
		expect(seen).toEqual(["a", "b"]);
	});
});

describe("c.equal() on async results", () => {
	test("c.equal(true) in a step callback delivered after the task loaded still notifies its readers", async () => {
		const d = deferred();
		const a = c.task((c) => c.suspend(d.promise));
		const t = c.task((c) =>
			c.suspend(a, (v) => {
				c.equal(true);
				return v;
			}),
			"seed"
		);
		const seen = [];
		c.effect((c) => {
			seen.push([c.pending(t), c.val(t)]);
		});
		d.resolve("seed");
		await settle();
		expect(seen).toEqual([[true, "seed"], [false, "seed"]]);
	});

	test("c.equal(false) on a sync task re-run returning the same object notifies readers", () => {
		const s = signal(0);
		const obj = {};
		const t = c.task(s, (v, c) => {
			c.equal(false);
			return obj;
		});
		let runs = 0;
		c.effect((c) => {
			c.val(t);
			runs++;
		});
		s.set(1);
		expect(runs).toBe(2);
	});
});

describe("questions: current behaviour", () => {
	/**
	 * Documents current behaviour (question). README l.1239/l.1307: one
	 * suspend per step. 6dd6d91 makes a callback suspend throw after a promise
	 * suspend that still waits in the same fn, but it checks only channel
	 * waits (suspendTo, l.2370): a raw promise suspend binds none, so a
	 * callback suspend after it is allowed, the task settles with the
	 * callback's value, and what `await p` gives is dropped. Should this throw
	 * too?
	 */
	test("a raw promise suspend followed by a callback suspend in one fn does not throw; the callback wins", async () => {
		const d = deferred();
		const t = c.task(async (c) => {
			const p = c.suspend(d.promise);
			c.suspend(5, (v) => v * 2);
			return await p;
		});
		expect(t.is(ERROR)).toBe(false);
		expect(t.get()).toBe(10);
		d.resolve(99);
		await settle();
		expect(t.get()).toBe(10);
	});

	/**
	 * Documents current behaviour (question). The reverse order: a promise
	 * suspend after a callback suspend in an async fn (before any await) does
	 * not throw (suspend()'s promise path has no FLAG_CALLBACK check, l.1987),
	 * the run settles through the callback, and the fn's code after the await
	 * still runs later, after its run has ended.
	 */
	test("a promise suspend after a callback suspend does not throw, and its continuation runs after the run settled", async () => {
		const d = deferred();
		const after = [];
		const t = c.task(async (c) => {
			c.suspend(5, (v) => v * 2);
			const x = await c.suspend(d.promise);
			after.push([x, t.is(LOADING)]);
			return x;
		});
		expect(t.get()).toBe(10);
		d.resolve(99);
		await settle();
		expect(after).toEqual([[99, false]]);
		expect(t.get()).toBe(10);
	});

	/**
	 * Documents current behaviour (question; sane input?). A fn returning a
	 * thenable whose then() throws synchronously: startAsync() (l.4980) calls
	 * then() directly, unlike suspend(), which adopts through
	 * Promise.resolve(), so the throw escapes the task's creation instead of
	 * failing the task as `await` would.
	 */
	test("a task fn returning a thenable whose then() throws makes the task's creation throw", () => {
		expect(() =>
			c.task(() => ({
				then() {
					throw new Error("x");
				}
			}))
		).toThrow("x");
	});
});

/**
 * A seeded random graph of tasks over signals and earlier tasks, read by
 * spawns, effects and callback spawns. Random writes, batches, refreshes,
 * pulls and promise resolutions in random order; once everything has
 * settled, every task must hold the value computed from scratch, and every
 * reader must have seen the final values. Kinds: 0 awaits in a loop, 2 sync,
 * 3 array await after an await, 5 c.defer(), 6 setup form, 7 async
 * generator. Adding the callback-array kind (array step then a waiting
 * step) finds the "waits left behind" bug above, and step chains over tasks
 * find the "stale read" bug, so they are left out here.
 */
async function fuzz(seed) {
	let x = seed >>> 0 || 1;
	const R = () => {
		x ^= x << 13;
		x >>>= 0;
		x ^= x >>> 17;
		x ^= x << 5;
		x >>>= 0;
		return x / 4294967296;
	};
	const ri = (n) => Math.floor(R() * n);
	const pending = [];
	const delay = () => new Promise((res) => pending.push(res));
	const comb = (vals, id) => vals.reduce((a, b) => (a * 7 + b) % 100003, id);
	const KINDS = [0, 2, 3, 5, 6, 7];
	const NS = 2 + ri(3);
	const NT = 3 + ri(6);
	const sigs = [];
	for (let i = 0; i < NS; i++) {
		sigs.push(signal(ri(5)));
	}
	const specs = [];
	const recs = [];
	const errors = [];
	const r = root((rc) => {
		rc.recover((e) => {
			errors.push(e);
		});
		for (let i = 0; i < NT; i++) {
			const deps = [];
			const nd = 1 + ri(3);
			for (let k = 0; k < nd; k++) {
				const j = ri(NS + i);
				if (!deps.some((d) => d.idx === j)) {
					deps.push(j < NS ? { sig: true, n: sigs[j], idx: j } : { sig: false, n: specs[j - NS].node, idx: j });
				}
			}
			const kind = KINDS[ri(KINDS.length)];
			const opt = R() < 0.2 ? STABLE : R() < 0.2 ? EAGER : 0;
			const id = i + 1;
			let fn;
			if (kind === 0) {
				fn = async (c) => {
					const vals = [];
					for (const d of deps) {
						vals.push(d.sig ? c.val(d.n) : await c.suspend(d.n));
					}
					await c.suspend(delay());
					return comb(vals, id);
				};
			} else if (kind === 2) {
				fn = (c) => comb(deps.map((d) => c.val(d.n)), id);
			} else if (kind === 3) {
				fn = async (c) => {
					await c.suspend(delay());
					return comb(await c.suspend(deps.map((d) => d.n)), id);
				};
			} else if (kind === 5) {
				fn = async (c) => {
					const vals = deps.map((d) => (d.sig ? c.defer(d.n) : 0));
					await c.suspend(delay());
					const tasks = await c.suspend(deps.filter((d) => !d.sig).map((d) => d.n));
					let k = 0;
					return comb(deps.map((d, i) => (d.sig ? vals[i] : tasks[k++])), id);
				};
			} else if (kind === 6) {
				fn = (c) => {
					const vals = deps.map((d) => c.val(d.n));
					c.suspend((res) => {
						pending.push(() => res(comb(vals, id)));
					});
				};
			} else {
				fn = async function* (c) {
					const vals = [];
					for (const d of deps) {
						vals.push(d.sig ? c.val(d.n) : await c.suspend(d.n));
					}
					yield -1;
					await c.suspend(delay());
					yield comb(vals, id);
				};
			}
			specs.push({ node: rc.task(fn, void 0, opt), deps, id });
		}
		const NE = 1 + ri(3);
		for (let e = 0; e < NE; e++) {
			const a = specs[ri(NT)];
			const b = specs[ri(NT)];
			const rec = { a, b, last: null };
			recs.push(rec);
			const ek = ri(4);
			if (ek === 0) {
				rc.spawn(async (c) => {
					rec.last = await c.suspend([a.node, b.node]);
				});
			} else if (ek === 1) {
				rc.effect((c) => {
					rec.last = c.pending([a.node, b.node]) ? "pending" : [c.val(a.node), c.val(b.node)];
				});
			} else if (ek === 2) {
				rc.spawn((c) => {
					c.suspend([a.node, b.node], (v) => {
						rec.last = v;
					});
				});
			} else {
				rc.spawn(async (c) => {
					c.shield();
					await c.suspend(a.node);
					await c.suspend(delay());
					const bv = await c.suspend(b.node);
					rec.last = [c.val(a.node), bv];
				});
			}
		}
	});
	const steps = 20 + ri(40);
	for (let st = 0; st < steps; st++) {
		const a = ri(10);
		try {
			if (a < 3) {
				sigs[ri(NS)].set(ri(5));
			} else if (a < 4) {
				const j = ri(NS);
				const v = ri(5);
				const k = ri(NS);
				const w = ri(5);
				batch(() => {
					sigs[j].set(v);
					sigs[k].set(w);
				});
			} else if (a < 5) {
				specs[ri(NT)].node.refresh();
			} else if (a < 6) {
				specs[ri(NT)].node.get();
			} else if (pending.length) {
				pending.splice(ri(pending.length), 1)[0]();
			}
			if (R() < 0.5) {
				await settle(3);
			}
		} catch (e) {
			errors.push(e);
		}
	}
	for (let round = 0; round < 60; round++) {
		await macro();
		try {
			for (const s of specs) {
				s.node.get();
			}
		} catch (e) {
			errors.push(e);
		}
		await macro();
		if (pending.length === 0 && specs.every((s) => !s.node.is(LOADING))) {
			break;
		}
		while (pending.length) {
			pending.splice(ri(pending.length), 1)[0]();
			await settle(2);
		}
	}
	const exp = [];
	for (const s of specs) {
		exp.push(comb(s.deps.map((d) => (d.sig ? sigs[d.idx].get() : exp[d.idx - NS])), s.id));
	}
	const problems = [];
	specs.forEach((s, i) => {
		if (s.node.is(LOADING) || s.node.is(ERROR) || s.node.get() !== exp[i]) {
			problems.push(`T${i}`);
		}
	});
	recs.forEach((rec, k) => {
		const want = [exp[specs.indexOf(rec.a)], exp[specs.indexOf(rec.b)]];
		if (JSON.stringify(rec.last) !== JSON.stringify(want)) {
			problems.push(`E${k}`);
		}
	});
	if (errors.length) {
		problems.push("errors");
	}
	r.dispose();
	return problems;
}

describe("seeded random async graphs", () => {
	test("tasks, spawns and readers end consistent after random writes, refreshes and resolutions (seeds 1-120)", async () => {
		const bad = [];
		for (let seed = 1; seed <= 120; seed++) {
			const p = await fuzz(seed);
			if (p.length) {
				bad.push(seed + ": " + p.join(","));
			}
		}
		expect(bad).toEqual([]);
	}, 30000);
});

describe("more waits", () => {
	test("a WEAK task kept loading by a waiter after its last reader left settles and resumes the waiter", async () => {
		const d = deferred();
		const w = c.task((c) => c.suspend(d.promise), void 0, WEAK);
		const e = c.effect((c) => {
			c.val(w);
		});
		const seen = [];
		c.spawn(async (c) => {
			seen.push(await c.suspend(w));
		});
		e.dispose();
		d.resolve(7);
		await settle();
		expect(seen).toEqual([7]);
	});

	test("a task awaiting a loading resource settles with a plain write, and the late load is dropped", async () => {
		let res;
		const r = resource(0, () => new Promise((x) => (res = x)));
		const t = c.task(async (c) => (await c.suspend(r)) + 1);
		r.set(5);
		await settle();
		expect(t.get()).toBe(6);
		res(100);
		await settle();
		expect(t.get()).toBe(6);
		expect(r.get()).toBe(5);
	});

	test("refresh() of a task waiting with callbacks drops the old wait, and only the new run's callback settles it", async () => {
		const d = deferred();
		const a = c.task((c) => c.suspend(d.promise));
		let runs = 0;
		const t = c.task((c) => {
			runs++;
			const n = runs;
			return c.suspend(a, (v) => v + n);
		});
		t.refresh();
		t.get();
		expect(a._chan._waiters.length).toBe(3);
		d.resolve(10);
		await settle();
		expect(t.get()).toBe(12);
		expect(runs).toBe(2);
	});

	test("onReject of a step over a promise that rejects settles a task with its return", async () => {
		const t = c.task((c) => c.suspend(Promise.reject(new Error("no")), () => "yes", (e) => "rej:" + e.error.message));
		await settle();
		expect(t.get()).toBe("rej:no");
	});

	test("a spawn awaiting a task disposed by the spawn's own step callback gets the PANIC in onReject", async () => {
		const d = deferred();
		const a = c.task(() => "a");
		const b = c.task((c) => c.suspend(d.promise));
		const seen = [];
		c.spawn((c) => {
			c.suspend(a, () => {
				const step = c.suspend(b, () => seen.push("resolved"), (e) => seen.push(e.type + ":" + e.error.message));
				b.dispose();
				return step;
			});
		});
		await settle();
		expect(seen).toEqual([PANIC + ":Awaited task was disposed"]);
	});
});
