import { describe, describeSrc, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR, DEFER, DISPOSED, STABLE } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick).then(tick).then(tick);

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** A thenable that calls back at once, inside then(). */
function syncThenable(value) {
	return { then(res) { res(value); } };
}

/**
 * FAILS (first two). README 431: "While a save or a load is in flight,
 * is(LOADING) is true ... A save or a load that returns a value
 * synchronously settles at once." A thenable whose then() calls back at
 * once settles the load inside startAsync (runLoad, at idle, through
 * settleIdle), and then runLoad calls startLoading(), which sets
 * FLAG_LOADING again: the resource holds the loaded value but stays
 * loading for good, and a waiter never resumes. The save path sets
 * FLAG_LOADING before calling then(), so it is fine; so is a load run in
 * the drain (the settle is queued).
 */
describe("thenables that answer synchronously", () => {
	test("a loader returning a sync-resolving thenable ends loading", () => {
		const r = resource(0, () => syncThenable(5));
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("refresh() with a sync-resolving thenable ends loading", () => {
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 1 : syncThenable(7)));
		expect(r.get()).toBe(1);
		r.refresh();
		expect(r.get()).toBe(7);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a save returning a sync-resolving thenable ends loading", () => {
		const r = resource(0);
		r.set(1, () => syncThenable(2));
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a loader in a batch returning a sync-resolving thenable ends loading", () => {
		let r;
		batch(() => {
			r = resource(0, () => syncThenable(5));
		});
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("callback-form loaders", () => {
	test("a loader that suspends with a callback, then throws, fails; a later resolve is ignored", async () => {
		let res;
		const r = resource(0, (c) => {
			c.suspend((resolve) => { res = resolve; });
			throw new Error("boom");
		});
		expect(r.is(ERROR)).toBe(true);
		res(5);
		await settle();
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a callback loader resolved later settles, and a second load can suspend again", async () => {
		const resolvers = [];
		const r = resource(0, (c) => {
			c.suspend((resolve) => { resolvers.push(resolve); });
		});
		expect(r.is(LOADING)).toBe(true);
		resolvers[0](1);
		expect(r.get()).toBe(1);
		r.refresh();
		expect(r.is(LOADING)).toBe(true);
		resolvers[1](2);
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a callback loader superseded by a plain write; the next refresh suspends fine", async () => {
		const resolvers = [];
		const r = resource(0, (c) => {
			c.suspend((resolve) => { resolvers.push(resolve); });
		});
		r.set(3);
		expect(r.is(LOADING)).toBe(false);
		resolvers[0](9);
		expect(r.get()).toBe(3);
		r.refresh();
		resolvers[1](4);
		expect(r.get()).toBe(4);
	});

	test("a callback loader that rejects later fails the load; the server's value is kept for a failing save", async () => {
		let rej;
		const r = resource(0, (c) => {
			c.suspend((_, reject) => { rej = reject; });
		});
		r.set(5);
		r.refresh();
		rej(new Error("x"));
		expect(r.is(ERROR)).toBe(true);
		expect(() => r.get() && c.val).not.toThrow();
		r.set(6, () => { throw new Error("y"); });
		expect(r.get()).toBe(5);
	});
});

/**
 * FAILS (all but the control). README 1248: "A callback continues the run:
 * a c.suspend() made inside a callback is the run's next step, and the run
 * settles with the last step's result." Commit e462413 made a settle
 * delivered at idle a transaction (settleIdle), so a write in a step
 * callback is queued until the callback returns and the next step runs.
 * A resource only gets that for a promise/stream load. Every other way a
 * resource settles at idle reaches settleNotify() with IDLE still set, so
 * the callback's write flushes at once, re-runs the spawn inside its own
 * callback, and the step after it is dropped: log is [run 0, run 1].
 * Paths: deliverSave() (async/callback save settle and its revert),
 * ResourceProto.set -> writeResource()/runSave() (plain write, sync save),
 * ResourceProto.refresh -> runLoad() -> settleWrite() (sync load).
 */
describe("a settle delivered to callback waiters continues their run (as settleIdle does)", () => {
	/**
	 * README 1248: "A callback continues the run: a c.suspend() made inside
	 * a callback is the run's next step, and the run settles with the last
	 * step's result." Commit e462413 made a settle at idle a transaction, so
	 * a write in a step callback is queued until the callback returns.
	 */
	function spawnOn(r, log) {
		const s = signal(0);
		c.spawn((c) => {
			const v = c.val(s);
			log.push(["run", v]);
			if (v > 0) {
				return;
			}
			c.suspend(r, () => {
				c.set(s, 1);
				return c.suspend(1, () => {
					log.push(["step2 of run", v]);
				});
			});
		});
		return s;
	}

	test("control: a resource load settled by a promise", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const log = [];
		spawnOn(r, log);
		d.resolve(1);
		await settle();
		expect(log).toEqual([["run", 0], ["step2 of run", 0], ["run", 1]]);
	});

	test("an async save settled by its promise", async () => {
		const d = deferred();
		const r = resource(0);
		r.set(1, () => d.promise);
		const log = [];
		spawnOn(r, log);
		d.resolve(2);
		await settle();
		expect(log).toEqual([["run", 0], ["step2 of run", 0], ["run", 1]]);
	});

	test("an async save that fails, settling its waiters with the fallback", async () => {
		const d = deferred();
		const r = resource(0);
		r.set(1, () => d.promise);
		const log = [];
		spawnOn(r, log);
		d.reject(new Error("x"));
		await settle();
		expect(log).toEqual([["run", 0], ["step2 of run", 0], ["run", 1]]);
	});

	test("a plain write at idle that ends a load", async () => {
		const r = resource(0, () => new Promise(() => {}));
		const log = [];
		spawnOn(r, log);
		r.set(5);
		await settle();
		expect(log).toEqual([["run", 0], ["step2 of run", 0], ["run", 1]]);
	});

	test("a sync save at idle that ends a load", async () => {
		const r = resource(0, () => new Promise(() => {}));
		const log = [];
		spawnOn(r, log);
		r.set(() => 5);
		await settle();
		expect(log).toEqual([["run", 0], ["step2 of run", 0], ["run", 1]]);
	});

	test("a sync refresh at idle that ends a load", async () => {
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? new Promise(() => {}) : 5));
		const log = [];
		spawnOn(r, log);
		r.refresh();
		await settle();
		expect(log).toEqual([["run", 0], ["step2 of run", 0], ["run", 1]]);
	});

	test("a callback-form save resolved later", async () => {
		let res;
		const r = resource(0);
		r.set(1, (c) => { c.suspend((resolve) => { res = resolve; }); });
		const log = [];
		spawnOn(r, log);
		res(2);
		await settle();
		expect(log).toEqual([["run", 0], ["step2 of run", 0], ["run", 1]]);
	});
});

describe("ordering: saves, loads and writes", () => {
	test("save A in flight, a load settles, then A answers: the load's value stays", async () => {
		const a = deferred();
		const l = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : l.promise));
		r.set(1, () => a.promise);
		r.refresh();
		l.resolve(50);
		await settle();
		expect(r.get()).toBe(50);
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(50);
		expect(r.is(LOADING)).toBe(false);
		r.set(2, () => { throw new Error("x"); });
		expect(r.get()).toBe(50);
	});

	test("save A, refresh L, save B: L is dropped, A answers, B fails: falls back to A", async () => {
		const a = deferred();
		const l = deferred();
		const b = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : l.promise));
		r.set(1, () => a.promise);
		r.refresh();
		r.set(2, () => b.promise);
		l.resolve(50);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(2);
		b.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(10);
		expect(r.is(ERROR)).toBe(true);
	});

	test("a failed save's error is cleared by a refresh that answers the same value", async () => {
		const l = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : l.promise));
		r.set(1, () => Promise.reject(new Error("x")));
		await settle();
		expect(r.is(ERROR)).toBe(true);
		let seen = [];
		c.effect((c) => { seen.push([c.val(r), c.pending(r), !!c.rejected(r)]); });
		r.refresh();
		expect(r.is(ERROR)).toBe(false);
		l.resolve(0);
		await settle();
		expect(seen).toEqual([[0, false, true], [0, true, false], [0, false, false]]);
	});

	test("a sync save while a load is in flight ends loading and wins over the load", async () => {
		const l = deferred();
		const r = resource(0, () => l.promise);
		r.set(() => 4);
		expect(r.is(LOADING)).toBe(false);
		expect(r.get()).toBe(4);
		l.resolve(9);
		await settle();
		expect(r.get()).toBe(4);
	});

	test("a save resolving undefined after a newer save failed adopts the optimistic value it wrote", async () => {
		const a = deferred();
		const b = deferred();
		const r = resource(0);
		r.set(1, () => a.promise);
		r.set(2, () => b.promise);
		b.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(0);
		a.resolve(void 0);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(false);
	});

	test("an older save adopted after a newer failure tells waiters and c.rejected readers", async () => {
		const a = deferred();
		const b = deferred();
		const r = resource(0);
		r.set(1, () => a.promise);
		r.set(2, () => b.promise);
		b.reject(new Error("x"));
		await settle();
		const seen = [];
		c.effect((c) => { seen.push([c.val(r), !!c.rejected(r)]); });
		a.resolve(10);
		await settle();
		expect(seen).toEqual([[0, true], [10, false]]);
	});

	test("three overlapping saves, all failing in reverse order, end on the original server value", async () => {
		const ds = [deferred(), deferred(), deferred()];
		const r = resource(0);
		r.set(1, () => ds[0].promise);
		r.set(2, () => ds[1].promise);
		r.set(3, () => ds[2].promise);
		ds[2].reject(new Error("c"));
		ds[1].reject(new Error("b"));
		ds[0].reject(new Error("a"));
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a plain write between two saves: the older save's answer doesn't override the write's server value", async () => {
		const a = deferred();
		const b = deferred();
		const r = resource(0);
		r.set(1, () => a.promise);
		r.set(5);
		r.set(6, () => b.promise);
		a.resolve(1);
		await settle();
		b.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(5);
	});
});

describe("writes in a batch", () => {
	test("save, plain write, save in one batch: only the last save is current", async () => {
		const a = deferred();
		const b = deferred();
		const r = resource(0);
		batch(() => {
			r.set(1, () => a.promise);
			r.set(5);
			r.set(6, () => b.promise);
		});
		expect(r.get()).toBe(6);
		expect(r.is(LOADING)).toBe(true);
		a.resolve(100);
		await settle();
		expect(r.get()).toBe(6);
		b.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(ERROR)).toBe(true);
	});

	test("a refresh then a save in one batch: the load is aborted and dropped", async () => {
		let aborted = false;
		const l = deferred();
		let n = 0;
		const r = resource(0, (c) => {
			if (n++ === 0) return 0;
			c.controller().signal.addEventListener("abort", () => { aborted = true; });
			return l.promise;
		});
		const s = deferred();
		batch(() => {
			r.refresh();
			r.set(3, () => s.promise);
		});
		expect(aborted).toBe(true);
		l.resolve(99);
		await settle();
		expect(r.get()).toBe(3);
		s.resolve(4);
		await settle();
		expect(r.get()).toBe(4);
	});

	test("a save-only in a batch after an optimistic write sees the optimistic value", () => {
		const r = resource(0);
		let got;
		batch(() => {
			r.set(1, () => new Promise(() => {}));
			r.set((c, cur) => { got = cur; return cur + 1; });
		});
		expect(got).toBe(1);
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("readers in a batch see one run for a save that starts and settles synchronously", () => {
		const r = resource(0);
		const seen = [];
		c.effect((c) => { seen.push([c.val(r), c.pending(r)]); });
		batch(() => {
			r.set(1, () => 2);
		});
		expect(seen).toEqual([[0, false], [2, false]]);
	});

	test("a plain write from an effect during a flush, while a save is in flight, supersedes it", async () => {
		const s = signal(0);
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		c.effect((c) => {
			const v = c.val(s);
			if (v > 0) c.set(r, v * 10);
		});
		c.set(s, 2);
		expect(r.get()).toBe(20);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(1);
		await settle();
		expect(r.get()).toBe(20);
	});
});

describe("readers that await a resource", () => {
	test("a spawn awaiting a load that is refreshed twice resumes once, with the last load", async () => {
		const ds = [];
		const r = resource(0, () => {
			const d = deferred();
			ds.push(d);
			return d.promise;
		});
		const got = [];
		c.spawn(async (c) => { got.push(await c.suspend(r)); });
		r.refresh();
		r.refresh();
		ds[0].resolve(1);
		ds[1].resolve(2);
		await settle();
		expect(got).toEqual([]);
		ds[2].resolve(3);
		await settle();
		expect(got).toEqual([3]);
	});

	test("a spawn awaiting a resource re-runs on a later save and resumes with its answer", async () => {
		const r = resource(0);
		const got = [];
		c.spawn(async (c) => { got.push(await c.suspend(r)); });
		expect(got).toEqual([]);
		await settle();
		expect(got).toEqual([0]);
		const d = deferred();
		r.set(1, () => d.promise);
		d.resolve(5);
		await settle();
		expect(got[got.length - 1]).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a task awaiting a failed load fails; a refresh that succeeds recovers it", async () => {
		const ds = [];
		const r = resource(0, () => {
			const d = deferred();
			ds.push(d);
			return d.promise;
		});
		let t;
		root((rt) => {
			t = rt.task(async (c) => (await c.suspend(r)) + 1);
			rt.effect((c) => { c.rejected(t); c.pending(t); });
		});
		ds[0].reject(new Error("x"));
		await settle();
		expect(t.is(ERROR)).toBe(true);
		r.refresh();
		ds[1].resolve(10);
		await settle();
		expect(t.is(ERROR)).toBe(false);
		expect(t.get()).toBe(11);
	});

	test("c.suspend(r, onResolve, onReject) on a failed load gets the Defect in onReject", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const err = new Error("x");
		let t;
		root((rt) => {
			t = rt.task((c) => c.suspend(r, (v) => "ok", (e) => e.error === err ? "rejected" : "other"));
		});
		d.reject(err);
		await settle();
		expect(t.get()).toBe("rejected");
	});

	test("c.pending() with no argument in a task that awaited a resource being saved", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		const seen = [];
		c.effect((c) => {
			c.val(r);
			seen.push(c.pending());
		});
		d.resolve(1);
		await settle();
		expect(seen).toEqual([true, false]);
	});

	test("a task disposed while waiting on a resource doesn't run when it settles", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		let runs = 0;
		const rt = root((rt) => {
			rt.task(async (c) => {
				await c.suspend(r);
				runs++;
			});
		});
		rt.dispose();
		d.resolve(1);
		await settle();
		expect(runs).toBe(0);
		expect(r.get()).toBe(1);
		const got = [];
		c.spawn(async (c) => { got.push(await c.suspend(r)); });
		await settle();
		expect(got).toEqual([1]);
	});

	test("an effect that started a save via c.set(r, v, fn) is disposed: the save still lands", async () => {
		const r = resource(0);
		const d = deferred();
		const rt = root((rt) => {
			rt.effect((c) => { c.set(r, 1, () => d.promise); });
		});
		expect(r.get()).toBe(1);
		rt.dispose();
		d.resolve(7);
		await settle();
		expect(r.get()).toBe(7);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a spawn awaiting a resource in an array with a loading task resumes once both settle", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const r = resource(0, () => d1.promise);
		let got;
		root((rt) => {
			const t = rt.task(async (c) => await c.suspend(d2.promise));
			rt.spawn(async (c) => { got = await c.suspend([r, t]); });
		});
		d2.resolve("t");
		await settle();
		expect(got).toBe(void 0);
		d1.resolve("r");
		await settle();
		expect(got).toEqual(["r", "t"]);
	});

	test("an array await with a resource whose save fails gets the fallback, not a Defect", async () => {
		const d = deferred();
		const r = resource(0);
		r.set(1, () => d.promise);
		let got;
		let threw = false;
		c.spawn(async (c) => {
			try {
				got = await c.suspend([r, 5]);
			} catch (e) {
				threw = true;
			}
		});
		d.reject(new Error("x"));
		await settle();
		expect(threw).toBe(false);
		expect(got).toEqual([0, 5]);
	});
});

describe("stable readers of a resource", () => {
	test("a stable spawn that awaits a loading resource on its first run re-runs when it changes", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const got = [];
		c.spawn(async (c) => { got.push(await c.suspend(r)); }, STABLE);
		d.resolve(1);
		await settle();
		expect(got).toEqual([1]);
		r.set(2);
		await settle();
		expect(got).toEqual([1, 2]);
	});

	test("a stable spawn tracks a signal read after awaiting a resource on its first run", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const s = signal("a");
		const got = [];
		c.spawn(async (c) => {
			const v = await c.suspend(r);
			got.push(v + c.val(s));
		}, STABLE);
		d.resolve(1);
		await settle();
		expect(got).toEqual(["1a"]);
		c.set(s, "b");
		await settle();
		expect(got).toEqual(["1a", "1b"]);
	});

	test("a stable spawn re-run before the resource settles resumes once, and is subscribed once", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const s = signal(0);
		const got = [];
		c.spawn(async (c) => {
			const n = c.val(s);
			const v = await c.suspend(r);
			got.push([n, v]);
		}, STABLE);
		c.set(s, 1);
		d.resolve(5);
		await settle();
		expect(got).toEqual([[1, 5]]);
		r.set(6);
		await settle();
		expect(got).toEqual([[1, 5], [1, 6]]);
	});
});

describe("loaders: streams and generators", () => {
	test("an async generator loader can await c.suspend() between yields", async () => {
		const d = deferred();
		const r = resource(0, async function* (c) {
			yield 1;
			const v = await c.suspend(d.promise);
			yield v;
		});
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
	});

	test("a save made while a generator loader is between yields drops the rest of the stream", async () => {
		const d = deferred();
		let after = false;
		const r = resource(0, async function* (c) {
			yield 1;
			await d.promise;
			after = true;
			yield 99;
		});
		await settle();
		expect(r.get()).toBe(1);
		const s = deferred();
		r.set(5, () => s.promise);
		d.resolve();
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(true);
		s.resolve(6);
		await settle();
		expect(r.get()).toBe(6);
	});

	test("a generator loader that throws before yielding fails the load and keeps the server's value", async () => {
		const r = resource(3, async function* () {
			throw new Error("x");
		});
		await settle();
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		expect(() => r.get()).not.toThrow();
		r.set(4, () => { throw new Error("y"); });
		expect(r.get()).toBe(3);
	});

	test("a waiter on a stream load that fails before its first yield rejects", async () => {
		const r = resource(0, async function* (c) {
			await c.suspend(Promise.resolve());
			throw new Error("x");
		});
		let caught = null;
		c.spawn(async (c) => {
			try {
				await c.suspend(r);
			} catch (e) {
				caught = e;
			}
		});
		await settle();
		await settle();
		expect(caught).not.toBe(null);
	});
});

describe("DEFER", () => {
	test("a spawn awaiting a deferred resource gets the seed at once, and re-runs on its first load", async () => {
		const d = deferred();
		const r = resource("seed", () => d.promise, DEFER);
		const got = [];
		c.spawn(async (c) => { got.push(await c.suspend(r)); });
		await settle();
		expect(got).toEqual(["seed"]);
		r.refresh();
		d.resolve("loaded");
		await settle();
		expect(got[got.length - 1]).toBe("loaded");
	});

	test("a deferred resource: plain write then refresh: the loader gets the written value as current", () => {
		let cur;
		const r = resource(0, (c, prev) => { cur = prev; return prev + 1; }, DEFER);
		r.set(5);
		r.refresh();
		expect(cur).toBe(5);
		expect(r.get()).toBe(6);
	});

	test("a deferred resource's first load fails: a failing save falls back to the seed", async () => {
		const d = deferred();
		const r = resource("seed", () => d.promise, DEFER);
		r.refresh();
		d.reject(new Error("x"));
		await settle();
		expect(r.is(ERROR)).toBe(true);
		r.set("opt", () => Promise.reject(new Error("y")));
		await settle();
		expect(r.get()).toBe("seed");
	});
});

describe("loader inputs", () => {
	test("refresh() while an optimistic save is in flight: the loader starts from the optimistic value", () => {
		let cur;
		let n = 0;
		const r = resource(0, (c, prev) => {
			cur = prev;
			return n++ === 0 ? void 0 : new Promise(() => {});
		});
		r.set(1, () => new Promise(() => {}));
		r.refresh();
		expect(cur).toBe(1);
	});

	test("refresh() after a failed save: the loader starts from the server's value", () => {
		let cur;
		const r = resource(0, (c, prev) => { cur = prev; return new Promise(() => {}); }, DEFER);
		r.set(1, () => { throw new Error("x"); });
		r.refresh();
		expect(cur).toBe(0);
	});

	test("a resource made inside an effect: readers of c.pending(r) are told when its queued load starts", async () => {
		const d = deferred();
		let r;
		const seen = [];
		root((rt) => {
			r = resource(0, () => d.promise);
			rt.effect((c) => { seen.push(c.pending(r)); });
		});
		expect(r.is(LOADING)).toBe(true);
		expect(seen[seen.length - 1]).toBe(true);
		d.resolve(1);
		await settle();
		expect(seen[seen.length - 1]).toBe(false);
	});
});

/**
 * FAILS (first two). README 433: "Only the newest save sets the value."
 * settleSave() lets an older save move the value when the resource is not
 * FLAG_LOADING, taken to mean nothing newer is in flight. But beginWrite()
 * clears FLAG_LOADING and startLoading() only sets it after the new save's
 * fn (or loader) returns; deliverSave() at idle settles at once instead of
 * waiting. An older save resolved from inside that window is adopt()ed:
 * the newer save's optimistic value (2) is replaced by 10 and stays while
 * the newer save is in flight; with a loader, readers see [10, false].
 */
describe("an older save answering while a newer activation starts", () => {
	/**
	 * README 433: "Only the newest save sets the value. What an older one
	 * returns still counts as the server's value, if no later activation
	 * confirmed one." A queued API may answer an earlier request while the
	 * next one is being sent: here save A's callback resolves from inside
	 * save B's fn.
	 */
	test("an older save resolved from inside a newer save's fn doesn't set the value", () => {
		const r = resource(0);
		let resA;
		r.set(1, (c) => { c.suspend((res) => { resA = res; }); });
		const seen = [];
		c.effect((c) => { seen.push(c.val(r)); });
		r.set(2, () => {
			resA(10);
			return new Promise(() => {});
		});
		expect(r.get()).toBe(2);
		expect(seen).not.toContain(10);
	});

	test("an older save resolved from inside a loader doesn't set the value while the load runs", () => {
		let resA;
		let n = 0;
		const r = resource(0, () => {
			if (n++ === 0) return 0;
			resA(10);
			return new Promise(() => {});
		});
		r.set(1, (c) => { c.suspend((res) => { resA = res; }); });
		const seen = [];
		c.effect((c) => { seen.push([c.val(r), c.pending(r)]); });
		r.refresh();
		expect(seen).not.toContainEqual([10, false]);
		expect(r.is(LOADING)).toBe(true);
	});

	test("a sync save that throws while an older one is in flight; the older success is adopted", async () => {
		const r = resource(0);
		const a = deferred();
		r.set(1, () => a.promise);
		r.set(2, () => { throw new Error("x"); });
		expect(r.get()).toBe(0);
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(10);
		expect(r.is(ERROR)).toBe(false);
	});
});

describe("callback waiters and re-runs", () => {
	test("a spawn re-run three times while waiting on a save calls only the last run's callback", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		const s = signal(0);
		const calls = [];
		c.spawn((c) => {
			const n = c.val(s);
			c.suspend(r, (v) => { calls.push([n, v]); });
		});
		c.set(s, 1);
		c.set(s, 2);
		c.set(s, 3);
		d.resolve(5);
		await settle();
		expect(calls).toEqual([[3, 5]]);
	});

	test("a task waiting on a resource through callbacks, re-run by a write in its own onResolve, settles", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		let t;
		root((rt) => {
			t = rt.task((c) => c.suspend(r, (v) => v * 2));
			rt.effect((c) => { c.val(t); });
		});
		d.resolve(4);
		await settle();
		expect(t.get()).toBe(8);
		expect(t.is(LOADING)).toBe(false);
		r.set(5);
		expect(t.get()).toBe(10);
	});

	test("a waiter whose onResolve starts a new save on the same resource is not resumed twice", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		const calls = [];
		const d2 = deferred();
		c.spawn((c) => {
			c.suspend(r, (v) => {
				calls.push(v);
				if (v === 2) r.set(3, () => d2.promise);
			});
		});
		d.resolve(2);
		await settle();
		d2.resolve(4);
		await settle();
		expect(r.get()).toBe(4);
		expect(r.is(LOADING)).toBe(false);
		// once for 2; then the spawn re-runs on r's changes and sees 3 (loading) and 4
		expect(calls[0]).toBe(2);
		expect(calls[calls.length - 1]).toBe(4);
		expect(calls.filter((v) => v === 2).length).toBe(1);
	});
});

describe("notifications", () => {
	test("r.notify() on a resource runs its readers without changing loading or error", () => {
		const r = resource(0);
		r.set(1, () => { throw new Error("x"); });
		let runs = 0;
		c.effect((c) => { c.val(r); runs++; });
		r.notify();
		expect(runs).toBe(2);
		expect(r.is(ERROR)).toBe(true);
	});

	test("a plain write equal to the value after a failed save clears the error and runs c.rejected readers", () => {
		const r = resource(0);
		r.set(1, () => { throw new Error("x"); });
		const seen = [];
		c.effect((c) => { seen.push(!!c.rejected(r)); });
		r.set(0);
		expect(seen).toEqual([true, false]);
	});

	test("a batched equal plain write after a failed save clears the error", () => {
		const r = resource(0);
		r.set(1, () => { throw new Error("x"); });
		const seen = [];
		c.effect((c) => { seen.push(!!c.rejected(r)); });
		batch(() => { r.set(0); });
		expect(seen).toEqual([true, false]);
		expect(r.is(ERROR)).toBe(false);
	});

	test("an equal optimistic save after a failed save: c.rejected readers see the error clear when it starts", () => {
		const r = resource(0);
		r.set(1, () => { throw new Error("x"); });
		const seen = [];
		c.effect((c) => { seen.push([!!c.rejected(r), c.pending(r)]); });
		const d = deferred();
		r.set(0, () => d.promise);
		expect(seen).toEqual([[true, false], [false, true]]);
	});

	test("a sync-throwing save in a batch with a reader: one run, with the error", () => {
		const r = resource(0);
		const seen = [];
		c.effect((c) => { seen.push([c.val(r), !!c.rejected(r), c.pending(r)]); });
		batch(() => { r.set(1, () => { throw new Error("x"); }); });
		expect(seen).toEqual([[0, false, false], [0, true, false]]);
	});
});

describe("README examples", () => {
	test("the todos example (README 59-91) logs the four documented lines", async () => {
		const lines = [];
		const save = (todos) => new Promise((r) => setTimeout(() => r(todos), 20));
		root((c) => {
			const todos = resource([]);
			function add(text) {
				todos.set([...todos.get(), { text, saved: false }], async (c, optimistic) => {
					const saved = await c.suspend(save(optimistic));
					return saved.map((t) => ({ ...t, saved: true }));
				});
			}
			c.effect(todos, (list) => {
				const items = list.map((t) => (t.saved ? "✓ " : "… ") + t.text);
				lines.push((items.join(", ") || "(empty)") + (todos.is(LOADING) ? " (saving)" : ""));
			});
			add("Write docs");
			setTimeout(() => add("Ship it"), 10);
		});
		await new Promise((r) => setTimeout(r, 60));
		expect(lines).toEqual([
			"(empty)",
			"… Write docs (saving)",
			"… Write docs, … Ship it (saving)",
			"✓ Write docs, ✓ Ship it"
		]);
	});

	test("the resource section example (README 390-420): load, add, failed add, reload", async () => {
		const lines = [];
		const loads = [];
		const posts = [];
		let add;
		let reload;
		root((c) => {
			const todos = resource([], async (c) => {
				const d = deferred();
				loads.push(d);
				return await c.suspend(d.promise);
			});
			c.effect((c) => {
				const list = c.val(todos);
				const failed = c.rejected(todos);
				lines.push([list.join(","), c.pending(todos), !!failed]);
			});
			add = (text) => {
				todos.set((list) => [...list, text], async (c) => {
					const d = deferred();
					posts.push(d);
					await c.suspend(d.promise);
				});
			};
			reload = () => todos.refresh();
		});
		loads[0].resolve(["a"]);
		await settle();
		add("b");
		posts[0].resolve();
		await settle();
		add("c");
		posts[1].reject(new Error("down"));
		await settle();
		reload();
		loads[1].resolve(["a", "b", "z"]);
		await settle();
		expect(lines).toEqual([
			["", true, false],
			["a", false, false],
			["a,b", true, false],
			["a,b", false, false],
			["a,b,c", true, false],
			["a,b", false, true],
			["a,b", true, false],
			["a,b,z", false, false]
		]);
	});
});

describe("a node that writes and then awaits the resource", () => {
	test("a spawn that starts a save at idle and awaits it resumes once with the answer, without re-running", async () => {
		const r = resource(0);
		const d = deferred();
		const log = [];
		c.spawn(async (c) => {
			log.push("run");
			await c.suspend(Promise.resolve());
			c.set(r, 1, () => d.promise);
			const v = await c.suspend(r);
			log.push(v);
		});
		await settle();
		d.resolve(5);
		await settle();
		expect(log).toEqual(["run", 5]);
	});
});

/**
 * FAILS (first two).
 * 1. README 441: a plain write "discards what a load in flight produces
 *    later, including ... a later resolve." The write bumps _time before
 *    the loader calls c.suspend(fn), and suspendWith() captures the new
 *    _time, so the superseded load's later resolve still counts as current
 *    and settles the resource (5 -> 9).
 * 2. README 10 / 433 ("its late response never lands"; a load that returns
 *    synchronously settles at once). The loader's callback resolved during
 *    its fn is held (HELD), then a save started from the loader runs
 *    beginWrite(), which clears FLAG_SUSPEND but not FLAG_CALLBACK. runLoad
 *    then skips its FLAG_SUSPEND branch (the only place that drops the HELD
 *    entry and clears FLAG_CALLBACK) and returns on the _time check. The
 *    stale HELD entry stays: the next refresh's sync resolve is dropped by
 *    hold()'s first-wins check, and runLoad settles with the old load's
 *    "stale" value instead of "fresh".
 */
describe("a loader superseded by a write it makes itself", () => {
	// README 441: a plain write "discards what a load in flight produces
	// later, including the next yield of a generator or a later resolve."
	test("a loader that writes, then suspends with a callback: the later resolve is discarded", () => {
		let later;
		const r = resource(0, (c) => {
			r.set(5);
			c.suspend((res) => { later = res; });
		}, DEFER);
		r.refresh();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
		later(9);
		expect(r.get()).toBe(5);
	});

	test("a loader that resolves through a callback, then starts a save: the next refresh still settles", () => {
		let n = 0;
		const r = resource(0, (c) => {
			if (n++ === 0) {
				c.suspend((res) => res("stale"));
				r.set(1, () => new Promise(() => {}));
				return;
			}
			c.suspend((res) => res("fresh"));
		}, DEFER);
		r.refresh();
		expect(r.get()).toBe(1);
		r.refresh();
		expect(r.get()).toBe("fresh");
		expect(r.is(LOADING)).toBe(false);
	});

	test("a loader that resolves through a callback, then starts a save: the save settles the value", async () => {
		const d = deferred();
		const r = resource(0, (c) => {
			c.suspend((res) => res("stale"));
			r.set(1, () => d.promise);
		}, DEFER);
		r.refresh();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("contextual saves from async nodes", () => {
	test("c.set(r, v, fn) from a task's first run: the save starts after the run, and readers see it", async () => {
		const r = resource(0);
		const d = deferred();
		const seen = [];
		root((rt) => {
			rt.task((c) => {
				c.set(r, 1, () => d.promise);
				return 0;
			});
			rt.effect((c) => { seen.push([c.val(r), c.pending(r)]); });
		});
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		expect(seen[seen.length - 1]).toEqual([2, false]);
	});

	test("a spawn writing c.set(r, v, fn) on each change: overlapping saves end on the newest", async () => {
		const s = signal(1);
		const r = resource(0);
		const ds = [];
		c.spawn((c) => {
			const v = c.val(s);
			c.set(r, v, () => {
				const d = deferred();
				ds.push(d);
				return d.promise;
			});
		});
		c.set(s, 2);
		c.set(s, 3);
		expect(ds.length).toBe(3);
		ds[2].resolve(30);
		ds[0].resolve(10);
		ds[1].reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(30);
		expect(r.is(ERROR)).toBe(false);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a throwing save queued from an effect: readers see the fallback and the error", () => {
		const s = signal(0);
		const r = resource(0);
		const other = [];
		c.effect((c) => {
			if (c.val(s) > 0) c.set(r, 1, () => { throw new Error("x"); });
		});
		c.effect((c) => { other.push([c.val(r), !!c.rejected(r)]); });
		c.set(s, 1);
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		expect(other[other.length - 1]).toEqual([0, true]);
	});

	test("a compute chain over a resource reads the fallback after a failed save, without throwing", async () => {
		const r = resource(1);
		const d = deferred();
		const doubled = c.compute((c) => c.val(r) * 2);
		const label = c.compute((c) => "v=" + c.val(doubled));
		const seen = [];
		c.effect((c) => { seen.push(c.val(label)); });
		r.set(5, () => d.promise);
		d.reject(new Error("x"));
		await settle();
		expect(seen).toEqual(["v=2", "v=10", "v=2"]);
	});
});

describeSrc("waiter leaks", () => {
	const waiters = (r) => (r._chan === null || r._chan._waiters === null ? 0 : r._chan._waiters.length);

	test("a spawn re-run 50 times while waiting on a save through callbacks keeps one waiter entry", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		const s = signal(0);
		c.spawn((c) => {
			c.val(s);
			c.suspend(r, () => {});
		});
		const one = waiters(r);
		for (let i = 1; i <= 50; i++) c.set(s, i);
		expect(waiters(r)).toBe(one);
		d.resolve(2);
		await settle();
		expect(waiters(r)).toBe(0);
	});

	test("a spawn re-run 50 times while awaiting an array with a loading resource keeps one waiter entry", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		const s = signal(0);
		c.spawn(async (c) => {
			c.val(s);
			await c.suspend([r, 1]);
		});
		const one = waiters(r);
		for (let i = 1; i <= 50; i++) c.set(s, i);
		expect(waiters(r)).toBe(one);
		d.resolve(2);
		await settle();
		expect(waiters(r)).toBe(0);
	});

	test("waiters resumed by a revert are unlisted", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		root((rt) => {
			rt.spawn(async (c) => { await c.suspend(r); });
			rt.task((c) => c.suspend(r, (v) => v));
		});
		expect(waiters(r)).toBeGreaterThan(0);
		d.reject(new Error("x"));
		await settle();
		expect(waiters(r)).toBe(0);
	});
});
