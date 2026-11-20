import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR, DEFER } from "#anod";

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

/** A thenable that keeps its callbacks, for the test to call. */
function manualThenable() {
	const t = {
		res: null,
		rej: null,
		calls: 0,
		then(res, rej) {
			t.calls++;
			t.res = res;
			t.rej = rej;
		}
	};
	return t;
}

/** An async iterable whose next() answers are handed out by the test. */
function manualStream() {
	const pending = [];
	const s = {
		closed: false,
		push(value) {
			pending.shift().resolve({ value, done: false });
		},
		end(value) {
			pending.shift().resolve({ value, done: true });
		},
		fail(err) {
			pending.shift().reject(err);
		},
		get waiting() {
			return pending.length;
		},
		[Symbol.asyncIterator]() {
			return {
				next() {
					const d = deferred();
					pending.push(d);
					return d.promise;
				},
				return() {
					s.closed = true;
					return Promise.resolve({ done: true });
				}
			};
		}
	};
	return s;
}

/** Records [value, loading] each time an effect reading r runs. */
function watch(r) {
	const seen = [];
	c.effect((c) => {
		seen.push([c.val(r), c.pending(r)]);
	});
	return seen;
}

describe("sync loaders", () => {
	test("the loader gets the resource as its context and the current value as prev", () => {
		let ctx;
		let prevs = [];
		const r = resource(1, (c, prev) => {
			ctx = c;
			prevs.push(prev);
			return prev + 1;
		});
		expect(ctx).toBe(r);
		expect(r.get()).toBe(2);
		r.refresh();
		r.refresh();
		expect(prevs).toEqual([1, 2, 3]);
		expect(r.get()).toBe(4);
	});

	test("a refresh that answers the same value synchronously doesn't run readers", () => {
		const r = resource(0, () => 5);
		let runs = 0;
		c.effect((c) => {
			c.val(r);
			c.pending(r);
			runs++;
		});
		r.refresh();
		r.refresh();
		expect(runs).toBe(1);
		expect(r.is(LOADING)).toBe(false);
	});

	test("version() grows with each load, save and plain write", () => {
		const r = resource(0, () => 1);
		const v0 = r.version();
		r.refresh();
		const v1 = r.version();
		r.set(3);
		const v2 = r.version();
		r.set(4, () => {});
		const v3 = r.version();
		expect(v1).toBeGreaterThan(v0);
		expect(v2).toBeGreaterThan(v1);
		expect(v3).toBeGreaterThan(v2);
	});

	test("a loader that calls refresh() on itself: the queued second load wins", () => {
		let n = 0;
		const r = resource(0, (c) => {
			n++;
			if (n === 1) {
				c.refresh();
				return new Promise(() => {});
			}
			return 7;
		});
		expect(n).toBe(2);
		expect(r.get()).toBe(7);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a loader that starts a save on itself: the save runs after the load and is newest", async () => {
		const l = deferred();
		const s = deferred();
		const r = resource(0, (c) => {
			c.set(1, () => s.promise);
			return l.promise;
		});
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		l.resolve(50);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		s.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a loader that writes another signal: readers of both see the load and the write together", () => {
		const other = signal(0);
		let r;
		const seen = [];
		r = resource(0, () => {
			other.set(1);
			return 5;
		});
		c.effect((c) => {
			seen.push([c.val(r), c.val(other)]);
		});
		r.refresh();
		expect(seen).toEqual([[5, 1]]);
	});
});

describe("promise loaders", () => {
	test("an older load resolving after a newer one is dropped", async () => {
		const ds = [deferred(), deferred()];
		let n = 0;
		const r = resource(0, () => ds[n++].promise);
		r.refresh();
		ds[1].resolve(2);
		await settle();
		ds[0].resolve(1);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("an older load rejecting after a newer one settled is dropped", async () => {
		const ds = [deferred(), deferred()];
		let n = 0;
		const r = resource(0, () => ds[n++].promise);
		r.refresh();
		ds[1].resolve(2);
		await settle();
		ds[0].reject(new Error("old"));
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(ERROR)).toBe(false);
	});

	test("refresh() aborts the previous load's controller, not the new one's", () => {
		const ctrls = [];
		const r = resource(0, (c) => {
			ctrls.push(c.controller());
			return new Promise(() => {});
		});
		r.refresh();
		expect(ctrls[0].signal.aborted).toBe(true);
		expect(ctrls[1].signal.aborted).toBe(false);
		expect(ctrls[0]).not.toBe(ctrls[1]);
	});

	test("a save aborts the load's controller, a plain write too", () => {
		const ctrls = [];
		const r = resource(0, (c) => {
			ctrls.push(c.controller());
			return new Promise(() => {});
		});
		r.set(1, () => new Promise(() => {}));
		expect(ctrls[0].signal.aborted).toBe(true);
		r.refresh();
		r.set(5);
		expect(ctrls[1].signal.aborted).toBe(true);
	});

	test("an async loader whose c.suspend() is superseded never continues", async () => {
		const d = deferred();
		let after = 0;
		let n = 0;
		const r = resource(0, async (c) => {
			if (n++ > 0) return 9;
			const v = await c.suspend(d.promise);
			after++;
			return v;
		});
		r.refresh();
		await settle();
		expect(r.get()).toBe(9);
		d.resolve(1);
		await settle();
		expect(after).toBe(0);
		expect(r.get()).toBe(9);
	});

	test("an async loader that writes itself after an await: the write wins, its return is dropped", async () => {
		const d = deferred();
		const r = resource(0, async (c) => {
			await c.suspend(d.promise);
			c.set(3);
			return 4;
		});
		d.resolve();
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("readers run once when a load starts and once when it settles", async () => {
		const d = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : d.promise));
		const seen = watch(r);
		r.refresh();
		d.resolve(1);
		await settle();
		expect(seen).toEqual([[0, false], [0, true], [1, false]]);
	});
});

describe("thenables", () => {
	test("a sync-resolving thenable on refresh: readers run once and never see loading", () => {
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : syncThenable(4)));
		const seen = watch(r);
		r.refresh();
		expect(seen).toEqual([[0, false], [4, false]]);
	});

	test("a sync-rejecting thenable fails the load", () => {
		const r = resource(0, () => ({ then(res, rej) { rej(new Error("no")); } }));
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		expect(() => r.get().error.message).not.toThrow();
	});

	test("a thenable that resolves twice settles once", async () => {
		const t = manualThenable();
		const r = resource(0, () => t);
		let runs = 0;
		c.effect((c) => {
			c.val(r);
			runs++;
		});
		t.res(1);
		t.res(2);
		t.rej(new Error("x"));
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(false);
		expect(runs).toBe(2);
	});

	test("a sync-resolving thenable from a refresh in a batch", () => {
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : syncThenable(8)));
		batch(() => {
			r.refresh();
		});
		expect(r.get()).toBe(8);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a sync-resolving thenable from a refresh made inside an effect", () => {
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : syncThenable(8)));
		const go = signal(false);
		c.effect((c) => {
			if (c.val(go)) r.refresh();
		});
		go.set(true);
		expect(r.get()).toBe(8);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a spawn waiting on a load resumes when a refresh answers with a sync thenable", async () => {
		const d = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? d.promise : syncThenable(6)));
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		r.refresh();
		await settle();
		expect(got).toEqual([6]);
		d.resolve(1);
		await settle();
		expect(r.get()).toBe(6);
	});

	test("a save whose sync thenable answers ends loading, and a later save works", async () => {
		const r = resource(0);
		r.set(1, () => syncThenable(2));
		expect(r.get()).toBe(2);
		const d = deferred();
		r.set(3, () => d.promise);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(4);
		await settle();
		expect(r.get()).toBe(4);
		expect(r.is(LOADING)).toBe(false);
	});
});

/** Every order of n items. */
function permutations(n) {
	if (n === 1) return [[0]];
	const out = [];
	for (const p of permutations(n - 1)) {
		for (let i = 0; i <= p.length; i++) {
			out.push([...p.slice(0, i), n - 1, ...p.slice(i)]);
		}
	}
	return out;
}

describe("last write wins: saves answering in every order", () => {
	/**
	 * README 433: "Only the newest save sets the value. What an older one
	 * returns still counts as the server's value, if no later activation
	 * confirmed one." Three optimistic saves, all succeeding, in all six
	 * orders: once the newest has started, readers only ever see its
	 * optimistic value or its answer.
	 */
	for (const order of permutations(3)) {
		test(`three saves answering in order ${order.join(",")}`, async () => {
			const r = resource(0);
			const seen = watch(r);
			const ds = [deferred(), deferred(), deferred()];
			r.set(1, () => ds[0].promise);
			r.set(2, () => ds[1].promise);
			r.set(3, () => ds[2].promise);
			const mark = seen.length;
			for (const i of order) {
				ds[i].resolve(10 + i);
				await settle();
			}
			for (const [v] of seen.slice(mark - 1)) {
				expect([3, 12]).toContain(v);
			}
			expect(r.get()).toBe(12);
			expect(r.is(LOADING)).toBe(false);
		});
	}

	/**
	 * Save, load, save, with the load and both saves answering in every
	 * order: the second save is the newest, and sets the value alone.
	 */
	for (const order of permutations(3)) {
		test(`save, refresh, save answering in order ${order.join(",")}`, async () => {
			const ds = [deferred(), deferred(), deferred()];
			let n = 0;
			const r = resource(0, () => (n++ === 0 ? 0 : ds[1].promise));
			const seen = watch(r);
			r.set(1, () => ds[0].promise);
			r.refresh();
			r.set(3, () => ds[2].promise);
			const mark = seen.length;
			for (const i of order) {
				ds[i].resolve(10 + i);
				await settle();
			}
			for (const [v] of seen.slice(mark - 1)) {
				expect([3, 12]).toContain(v);
			}
			expect(r.get()).toBe(12);
			expect(r.is(LOADING)).toBe(false);
		});
	}
});

describe("save adoption", () => {
	test("an older save answering while a newer load is in flight doesn't move the value", async () => {
		const a = deferred();
		const l = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : l.promise));
		r.set(1, () => a.promise);
		r.refresh();
		const seen = watch(r);
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		expect(seen).toEqual([[1, true]]);
		l.resolve(20);
		await settle();
		expect(r.get()).toBe(20);
	});

	test("an older save answering after a newer load settled is ignored entirely", async () => {
		const a = deferred();
		const l = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : l.promise));
		r.set(1, () => a.promise);
		r.refresh();
		l.resolve(20);
		await settle();
		const seen = watch(r);
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(20);
		expect(seen).toEqual([[20, false]]);
	});

	test("an older save resolving undefined after a newer sync save is ignored", async () => {
		const r = resource(0);
		const a = deferred();
		r.set(1, () => a.promise);
		r.set(2, () => 3);
		expect(r.get()).toBe(3);
		a.resolve();
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("an older callback save resolved from a newer save's fn in a batch doesn't set the value", () => {
		const r = resource(0);
		let resA;
		r.set(1, (c) => { c.suspend((res) => { resA = res; }); });
		const seen = watch(r);
		batch(() => {
			r.set(2, () => {
				resA(10);
				return new Promise(() => {});
			});
		});
		expect(r.get()).toBe(2);
		expect(seen.map(([v]) => v)).not.toContain(10);
	});

	test("an older callback save resolved from inside a reader's run, while a newer save is in flight", () => {
		const r = resource(0);
		let resA;
		r.set(1, (c) => { c.suspend((res) => { resA = res; }); });
		r.set(2, () => new Promise(() => {}));
		const go = signal(false);
		c.effect((c) => {
			if (c.val(go)) resA(10);
		});
		go.set(true);
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
	});

	test("an older save resolved from inside a loader running in a batch doesn't set the value", () => {
		let resA;
		let n = 0;
		const r = resource(0, () => {
			if (n++ === 0) return 0;
			resA(10);
			return new Promise(() => {});
		});
		r.set(1, (c) => { c.suspend((res) => { resA = res; }); });
		const seen = watch(r);
		batch(() => r.refresh());
		expect(seen).not.toContainEqual([10, false]);
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
	});
});

describe("save context", () => {
	test("a save's fn gets the optimistic value as prev, and a save-only the current one", () => {
		const r = resource(5);
		const prevs = [];
		r.set(6, (c, prev) => { prevs.push(prev); });
		r.set((c, prev) => { prevs.push(prev); });
		r.set((p) => p + 1, (c, prev) => { prevs.push(prev); });
		expect(prevs).toEqual([6, 6, 7]);
	});

	test("version() in a save is its own activation, also after newer writes", async () => {
		const r = resource(0);
		let ctx;
		const d = deferred();
		r.set(1, (c) => {
			ctx = c;
			return d.promise;
		});
		const v = ctx.version();
		r.set(2);
		r.refresh();
		expect(ctx.version()).toBe(v);
		expect(r.version()).toBeGreaterThan(v);
	});

	test("a save's callback resolved twice synchronously: the first wins", () => {
		const r = resource(0);
		r.set(1, (c) => {
			c.suspend((res) => {
				res(2);
				res(3);
			});
		});
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a save's second callback suspend throws, and the save fails", () => {
		const r = resource(0);
		r.set(1, (c) => {
			c.suspend(() => {});
			c.suspend(() => {});
		});
		expect(r.is(LOADING)).toBe(false);
		expect(r.is(ERROR)).toBe(true);
	});

	test("set() returns true for saves, and whether a plain write changed anything", () => {
		const r = resource(1);
		expect(r.set(1)).toBe(false);
		expect(r.set(2)).toBe(true);
		expect(r.set(2, () => {})).toBe(true);
		expect(r.set(() => {})).toBe(true);
	});
});

describe("contextual writes", () => {
	test("c.set(r, v) from an effect while a save is in flight supersedes it; the save's answer is ignored", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		const go = signal(false);
		c.effect((c) => {
			if (c.val(go)) c.set(r, 5);
		});
		go.set(true);
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(9);
		await settle();
		expect(r.get()).toBe(5);
	});

	test("c.set(r, v, fn) from an effect reading r: not re-run by the start, re-run by the async settle", async () => {
		const r = resource(0);
		const d = deferred();
		const go = signal(0);
		const runs = [];
		let started = false;
		c.effect((c) => {
			const g = c.val(go);
			runs.push([g, c.val(r), c.pending(r)]);
			if (g === 1 && !started) {
				started = true;
				c.set(r, 1, () => d.promise);
			}
		});
		go.set(1);
		expect(runs).toEqual([[0, 0, false], [1, 0, false]]);
		d.resolve(2);
		await settle();
		expect(runs[runs.length - 1]).toEqual([1, 2, false]);
		expect(runs.length).toBe(3);
	});

	test("c.set(r, prev => next, fn) from an effect resolves the updater at drain time", () => {
		const r = resource(1);
		const go = signal(false);
		const prevs = [];
		c.effect((c) => {
			if (c.val(go)) {
				r.set(10);
				c.set(r, (p) => p + 1, (c, prev) => { prevs.push(prev); });
			}
		});
		go.set(true);
		expect(prevs).toEqual([11]);
		expect(r.get()).toBe(11);
	});

	test("c.set(r, v, fn) from a spawn after an await starts the save", async () => {
		const r = resource(0);
		const d = deferred();
		c.spawn(async (c) => {
			await c.suspend(tick());
			c.set(r, 1, () => d.promise);
		});
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	/**
	 * FAILS. README 433: "Only the newest save sets the value." The same
	 * case as "an older save resolved from inside a newer save's fn",
	 * which commit 523f001 fixed for r.set(v, fn) and r.set(fn) at idle by
	 * running the save as a transaction (saveNow/asyncRun). The idle path
	 * of a contextual save, contextSet() (src/internal.js 2918, lines 2932-2933:
	 * writeValue + runSave with IDLE still set), was left out: save A's
	 * callback, resolved from inside save B's fn, settles at once through
	 * deliverSave() -> transact(settleSave), finds the resource not
	 * FLAG_LOADING (beginWrite cleared it, startLoading hasn't run yet)
	 * and adopt()s 10, which stays the value while B is in flight; readers
	 * never see B's optimistic 2. Pre-existing on a9865f8 (every idle save
	 * did this); 523f001 fixed it for every path but this one.
	 */
	test("c.set(r, v, fn) after an await: an older save resolved from the new save's fn doesn't set the value", async () => {
		const r = resource(0);
		let resA;
		r.set(1, (c) => { c.suspend((res) => { resA = res; }); });
		const seen = watch(r);
		const go = signal(false);
		c.spawn(async (c) => {
			if (!c.val(go)) return;
			await c.suspend(tick());
			c.set(r, 2, () => {
				resA(10);
				return new Promise(() => {});
			});
		});
		go.set(true);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
		expect(seen.map(([v]) => v)).not.toContain(10);
	});

	/**
	 * FAILS. README 785: c.set(resource, value, asyncFn) "writes as
	 * resource.set(value, asyncFn) would". Since 523f001, r.set(v, fn) at
	 * idle runs as a transaction (saveNow), so a write made in the save's
	 * fn is queued until the save has started (the control below). The
	 * contextual save at idle doesn't: contextSet() (src/internal.js
	 * 2932-2933) calls writeValue + runSave with IDLE still set, so the
	 * fn's write flushes at once and its reader runs in the middle of the
	 * save's fn. Same culprit as above. Pre-existing on a9865f8 (r.set
	 * behaved the same then); missed by 523f001.
	 */
	test("c.set(r, v, fn) after an await: a write in the save's fn waits until the save has started", async () => {
		const r = resource(0);
		const other = signal(0);
		const log = [];
		c.effect((c) => {
			log.push(["reader", c.val(other)]);
		});
		const go = signal(false);
		c.spawn(async (c) => {
			if (!c.val(go)) return;
			await c.suspend(tick());
			c.set(r, 1, () => {
				other.set(1);
				log.push(["fn returns"]);
				return new Promise(() => {});
			});
		});
		go.set(true);
		await settle();
		expect(log).toEqual([["reader", 0], ["fn returns"], ["reader", 1]]);
	});

	test("control: r.set(v, fn) at idle: a write in the save's fn waits until the save has started", () => {
		const r = resource(0);
		const other = signal(0);
		const log = [];
		c.effect((c) => {
			log.push(["reader", c.val(other)]);
		});
		r.set(1, () => {
			other.set(1);
			log.push(["fn returns"]);
			return new Promise(() => {});
		});
		expect(log).toEqual([["reader", 0], ["fn returns"], ["reader", 1]]);
	});
});

/**
 * FAILS (all but the control). README 433: "Saves run to completion ...
 * Only the newest save sets the value", and README 692: an unhandled
 * error is thrown by "the write that caused it". The write does throw
 * here, but it also loses the save. runSave() (src/internal.js 1093, lines 1121
 * and 1136) calls startLoading() before it attaches the handlers to the
 * promise (or calls resolveIterator() for a stream), and startLoading()
 * flushes: at idle, inside transact(saveNow), the flush runs the readers
 * and throws a reader's unhandled error out of runSave. The promise never
 * gets its handlers, so the save's answer is never delivered: the
 * resource stays LOADING forever with the optimistic value, and a
 * spawn waiting on it never resumes. runLoad() attaches its handlers
 * first (startAsync, then startLoading), which is why the control
 * passes. Pre-existing on a9865f8 (same order in runSave).
 */
describe("a reader that throws when a save starts", () => {
	function throwingReader(r) {
		root((rt) => {
			rt.effect((c) => {
				if (c.pending(r)) throw new Error("reader failed");
			});
		});
	}

	test("an optimistic save still delivers its answer", async () => {
		const r = resource(0);
		throwingReader(r);
		const d = deferred();
		let thrown = null;
		try {
			r.set(1, () => d.promise);
		} catch (err) {
			thrown = err;
		}
		expect(thrown).not.toBe(null);
		d.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a streaming save still delivers its yields", async () => {
		const r = resource(0);
		throwingReader(r);
		const s = manualStream();
		try {
			r.set(() => s);
		} catch (err) { }
		await settle();
		expect(s.waiting).toBe(1);
		s.push(3);
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("control: a load still delivers its answer", async () => {
		const d = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : d.promise));
		throwingReader(r);
		try {
			r.refresh();
		} catch (err) { }
		d.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("waiters on a resource", () => {
	test("a spawn awaiting a load resumes once with a plain write's value, and the load's answer is dropped", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		r.set(4);
		await settle();
		d.resolve(9);
		await settle();
		expect(got).toEqual([4]);
		expect(r.get()).toBe(4);
	});

	test("a spawn awaiting a load that a save supersedes waits for the save", async () => {
		const l = deferred();
		const s = deferred();
		const r = resource(0, () => l.promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		r.set(1, () => s.promise);
		l.resolve(50);
		await settle();
		expect(got).toEqual([]);
		s.resolve(2);
		await settle();
		expect(got[0]).toBe(2);
		expect(got.length).toBe(1);
	});

	test("a task awaiting a resource through callbacks follows its saves", async () => {
		const r = resource(1);
		let t;
		root((rt) => {
			t = rt.task((c) => c.suspend(r, (v) => v * 10));
			rt.effect((c) => { c.val(t); });
		});
		expect(t.get()).toBe(10);
		const d = deferred();
		r.set(2, () => d.promise);
		expect(t.is(LOADING)).toBe(true);
		d.resolve(3);
		await settle();
		expect(t.get()).toBe(30);
		expect(t.is(LOADING)).toBe(false);
	});

	test("an array await over two loading resources resumes once both settle, in order", async () => {
		const a = deferred();
		const b = deferred();
		const r1 = resource(0, () => a.promise);
		const r2 = resource(0, () => b.promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([r1, r2]));
		});
		b.resolve(2);
		await settle();
		expect(got).toEqual([]);
		a.resolve(1);
		await settle();
		expect(got).toEqual([[1, 2]]);
	});

	test("a waiter whose callback writes the resource plainly: settles once, not stuck", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const calls = [];
		c.spawn((c) => {
			c.suspend(r, (v) => {
				calls.push(v);
				if (v === 1) r.set(2);
			});
		});
		d.resolve(1);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
		expect(calls[0]).toBe(1);
		expect(calls[calls.length - 1]).toBe(2);
	});

	test("a waiter whose callback refreshes the resource: resumes again with the new load", async () => {
		const ds = [deferred(), deferred()];
		let n = 0;
		const r = resource(0, () => ds[n++].promise);
		const calls = [];
		c.spawn((c) => {
			c.suspend(r, (v) => {
				calls.push(v);
				if (v === 1) r.refresh();
			});
		});
		ds[0].resolve(1);
		await settle();
		expect(r.is(LOADING)).toBe(true);
		ds[1].resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		expect(calls[0]).toBe(1);
		expect(calls[calls.length - 1]).toBe(2);
	});

	test("waiters resumed by a sync loader in a refresh made inside an effect", async () => {
		const d = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? d.promise : 7));
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		const go = signal(false);
		c.effect((c) => {
			if (c.val(go)) r.refresh();
		});
		go.set(true);
		await settle();
		expect(got).toEqual([7]);
		expect(r.is(LOADING)).toBe(false);
	});

	test("waiters resumed by an equal sync save made in a batch", async () => {
		const d = deferred();
		const r = resource(5, () => d.promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		batch(() => {
			r.set(() => 5);
		});
		await settle();
		expect(got).toEqual([5]);
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("resources in a batch", () => {
	test("refresh, then a plain write in one batch: not loading after, the load's answer dropped", async () => {
		const d = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : d.promise));
		const seen = watch(r);
		batch(() => {
			r.refresh();
			r.set(3);
		});
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(9);
		await settle();
		expect(r.get()).toBe(3);
		expect(seen).toEqual([[0, false], [3, false]]);
	});

	test("a plain write, then refresh in one batch: the loader starts from the written value", () => {
		const prevs = [];
		const r = resource(0, (c, prev) => {
			prevs.push(prev);
			return prev * 2;
		});
		batch(() => {
			r.set(4);
			r.refresh();
		});
		expect(prevs).toEqual([0, 4]);
		expect(r.get()).toBe(8);
	});

	test("an optimistic save then a save-only in one batch: both run, the second is newest", async () => {
		const r = resource(0);
		const a = deferred();
		const b = deferred();
		const prevs = [];
		batch(() => {
			r.set(1, () => a.promise);
			r.set((c, prev) => {
				prevs.push(prev);
				return b.promise;
			});
		});
		expect(prevs).toEqual([1]);
		b.resolve(5);
		await settle();
		expect(r.get()).toBe(5);
		a.resolve(7);
		await settle();
		expect(r.get()).toBe(5);
	});

	test("readers in a batch see a load that started and settled synchronously once, not loading", () => {
		let n = 0;
		const r = resource(0, () => n++);
		let runs = 0;
		const states = [];
		c.effect((c) => {
			runs++;
			states.push([c.val(r), c.pending(r)]);
		});
		batch(() => {
			r.refresh();
			r.refresh();
		});
		expect(runs).toBe(2);
		expect(states[1]).toEqual([2, false]);
	});

	test("a resource created in a batch loads after it; a reader created in the batch sees the seed first", async () => {
		const d = deferred();
		let r;
		const seen = [];
		batch(() => {
			r = resource(0, () => d.promise);
			c.effect((c) => { seen.push([c.val(r), c.pending(r)]); });
		});
		expect(r.is(LOADING)).toBe(true);
		d.resolve(1);
		await settle();
		expect(seen[seen.length - 1]).toEqual([1, false]);
		expect(seen.filter(([, p]) => p).length).toBeLessThanOrEqual(1);
	});

	test("a batch that throws after a save still starts the save", async () => {
		const r = resource(0);
		const d = deferred();
		expect(() => batch(() => {
			r.set(1, () => d.promise);
			throw new Error("batch failed");
		})).toThrow("batch failed");
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
	});
});

describe("resources inside running nodes", () => {
	test("a resource made in an effect: its load runs at creation, as a task's fn does", () => {
		const log = [];
		root((rt) => {
			rt.effect(() => {
				resource(0, () => {
					log.push("loader");
					return 1;
				});
				log.push("fn end");
			});
		});
		expect(log).toEqual(["loader", "fn end"]);
	});

	test("a resource made in a compute pulled at idle loads before get() returns", () => {
		let r;
		const comp = c.compute(() => {
			r = resource(0, () => 4);
			return 1;
		});
		expect(comp.get()).toBe(1);
		expect(r.get()).toBe(4);
	});

	test("a save started from inside a loader's sync callback resolve", () => {
		const r = resource(0, (c) => {
			c.suspend((res) => {
				res(1);
			});
			c.set(2, () => 3);
		});
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a loader's callback resolved from inside a reader's run settles after the run", () => {
		let res;
		let n = 0;
		const r = resource(0, (c) => {
			if (n++ === 0) return 0;
			c.suspend((r) => { res = r; });
		});
		r.refresh();
		const go = signal(false);
		const inRun = [];
		c.effect((c) => {
			if (c.val(go)) {
				res(5);
				inRun.push([r.get(), r.is(LOADING)]);
			}
		});
		go.set(true);
		expect(inRun).toEqual([[0, true]]);
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a save resolved from a waiter's callback while other waiters are being resumed", async () => {
		const l = deferred();
		const r = resource(0, () => l.promise);
		const other = resource(0);
		let resO;
		other.set(1, (c) => { c.suspend((res) => { resO = res; }); });
		const log = [];
		c.spawn((c) => {
			c.suspend(r, (v) => {
				resO(v * 100);
				log.push(["a", v, other.get()]);
			});
		});
		c.spawn((c) => {
			c.suspend(r, (v) => {
				log.push(["b", v, other.get()]);
			});
		});
		l.resolve(2);
		await settle();
		expect(other.get()).toBe(200);
		expect(other.is(LOADING)).toBe(false);
		expect(log.length).toBe(2);
	});
});

describe("streams", () => {
	test("a stream load: a refresh mid-stream closes it and its later yields are dropped", async () => {
		const s1 = manualStream();
		const s2 = manualStream();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? s1 : s2));
		await settle();
		s1.push(1);
		await settle();
		expect(r.get()).toBe(1);
		r.refresh();
		await settle();
		s1.push(2);
		await settle();
		expect(s1.closed).toBe(true);
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		s2.push(3);
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a stream load ending with a return value settles with it, then a save works", async () => {
		const s = manualStream();
		const r = resource(0, () => s);
		await settle();
		s.push(1);
		await settle();
		s.end(2);
		await settle();
		expect(r.get()).toBe(2);
		r.set(3, () => {});
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a streaming save sets the value per yield while it is the newest", async () => {
		const s = manualStream();
		const r = resource(0);
		const seen = watch(r);
		r.set(() => s);
		await settle();
		s.push(1);
		await settle();
		s.push(2);
		await settle();
		s.end();
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
		expect(seen.map(([v]) => v)).toEqual([0, 0, 1, 2]);
	});

	test("a stream that yields a value equal to the current one still ends loading and resumes waiters", async () => {
		const s = manualStream();
		const r = resource(5, () => s);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		await settle();
		s.push(5);
		await settle();
		expect(r.is(LOADING)).toBe(false);
		expect(got).toEqual([5]);
	});
});

describe("callback loaders", () => {
	test("resolve, then reject later: the first wins", async () => {
		let res;
		let rej;
		const r = resource(0, (c) => {
			c.suspend((a, b) => {
				res = a;
				rej = b;
			});
		});
		res(1);
		rej(new Error("late"));
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a stale callback loader's reject after a refresh is ignored", async () => {
		const rejs = [];
		let n = 0;
		const r = resource(0, (c) => {
			if (n++ === 1) return 3;
			c.suspend((a, b) => { rejs.push(b); });
		});
		r.refresh();
		rejs[0](new Error("stale"));
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a callback loader resolved from inside a save's fn of the same resource is dropped", () => {
		let res;
		const r = resource(0, (c) => {
			c.suspend((a) => { res = a; });
		});
		r.set(1, () => {
			res(50);
			return new Promise(() => {});
		});
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
	});
});

describe("DEFER", () => {
	test("a deferred resource isn't loaded until refresh(), and a save before that works", async () => {
		let calls = 0;
		const r = resource(1, () => {
			calls++;
			return 10;
		}, DEFER);
		expect(calls).toBe(0);
		const d = deferred();
		r.set(2, () => d.promise);
		d.resolve(3);
		await settle();
		expect(r.get()).toBe(3);
		expect(calls).toBe(0);
		r.refresh();
		expect(calls).toBe(1);
		expect(r.get()).toBe(10);
	});

	test("refresh() on a resource without a loader does nothing", () => {
		const r = resource(1);
		let runs = 0;
		c.effect((c) => {
			c.val(r);
			runs++;
		});
		const v = r.version();
		r.refresh();
		expect(runs).toBe(1);
		expect(r.version()).toBe(v);
	});
});

describe("c.pending() and c.rejected() on resources", () => {
	test("c.pending() with no argument sees a resource read before it loading", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const seen = [];
		c.effect((c) => {
			c.val(r);
			seen.push(c.pending());
		});
		d.resolve(1);
		await settle();
		expect(seen).toEqual([true, false]);
	});

	test("c.rejected(r) gives the load's Defect without throwing; c.val(r) throws it", () => {
		const r = resource(0, () => { throw new Error("load failed"); });
		let err;
		let threw = false;
		c.effect((c) => {
			err = c.rejected(r);
			try { c.val(r); } catch (e) { threw = true; }
		});
		expect(err.error.message).toBe("load failed");
		expect(threw).toBe(true);
	});

	test("a reader of c.pending(r) only sees a stream load end at its first yield", async () => {
		const s = manualStream();
		const r = resource(0, () => s);
		const seen = [];
		c.effect((c) => { seen.push(c.pending(r)); });
		await settle();
		s.push(1);
		await settle();
		s.push(2);
		await settle();
		expect(seen.slice(0, 2)).toEqual([true, false]);
		expect(seen.every((p, i) => i === 0 || p === false)).toBe(true);
	});

	test("a plain write equal to the value runs no readers, and an older save's answer stays ignored", async () => {
		const r = resource(0);
		const a = deferred();
		r.set(1, () => a.promise);
		r.set(2, () => 2);
		let runs = 0;
		c.effect((c) => {
			c.val(r);
			runs++;
		});
		expect(r.set(2)).toBe(false);
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(2);
		expect(runs).toBe(1);
	});
});

/**
 * FAILS (all but the control). README 748: c.set() writes "while
 * preventing the current node from re-triggering itself", and README
 * 785: "the node that writes is not run again by its own write" - only
 * by its own write. Here a different signal the writer reads changes
 * during the write, and the writer never runs for it: the effect saw
 * [0] while s is 7, an inconsistent graph. contextSet() at idle
 * (src/internal.js 2918-2942, release() 2846, unguard() 2816) pauses the receiver, then writes the
 * resource: writeResource() -> settleNotify() -> transact(resumeWaiters)
 * (or runSave -> _settle/startLoading) flushes inside the paused window,
 * so the change to s marks the paused writer stale without running it,
 * and release() -> unguard() then clears that FLAG_STALE as if it came
 * from the write itself. In the drain (guardedAssign) the writes are
 * queued until after unguard(), so the same case works (the control).
 * Pre-existing on a9865f8 (verified on the a9865f8 source).
 */
describe("a change made during an idle contextual write reaches the writer", () => {
	test("a waiter resumed by the write writes a signal the writer reads", async () => {
		const s = signal(0);
		const l = deferred();
		const r = resource(0, () => l.promise);
		c.spawn((c) => {
			c.suspend(r, (v) => { c.set(s, v); });
		});
		let ctx;
		const seen = [];
		c.effect((c) => {
			seen.push(c.val(s));
			ctx = c;
		});
		ctx.set(r, 7);
		await settle();
		expect(s.get()).toBe(7);
		expect(seen).toEqual([0, 7]);
	});

	test("a reader of the resource, run by a sync save's settle, writes a signal the writer reads", () => {
		const s = signal(0);
		const r = resource(0);
		c.effect((c) => {
			const v = c.val(r);
			if (v === 8) c.set(s, 1);
		});
		let ctx;
		const seen = [];
		c.effect((c) => {
			seen.push(c.val(s));
			ctx = c;
		});
		ctx.set(r, 7, () => 8);
		expect(s.get()).toBe(1);
		expect(seen).toEqual([0, 1]);
	});

	test("control: the same write made from inside the writer's run", async () => {
		const s = signal(0);
		const go = signal(false);
		const l = deferred();
		const r = resource(0, () => l.promise);
		c.spawn((c) => {
			c.suspend(r, (v) => { c.set(s, v); });
		});
		const seen = [];
		c.effect((c) => {
			seen.push(c.val(s));
			if (c.val(go)) c.set(r, 7);
		});
		go.set(true);
		await settle();
		expect(s.get()).toBe(7);
		expect(seen[seen.length - 1]).toBe(7);
	});
});

/**
 * Documents current behaviour; each is an open question rather than a
 * confirmed bug.
 */
describe("documents current behaviour: questions", () => {
	/**
	 * Promise semantics turn a throwing then() into a rejection
	 * (Promise.resolve(thenable) would). runLoad() -> startAsync() ->
	 * resolvePromise() calls then() bare: the throw escapes refresh(),
	 * and the resource is left FLAG_LOADING for good, with readers told
	 * it started loading. Same in runSave(). Is a hostile thenable worth
	 * guarding?
	 */
	test("a loader returning a thenable whose then() throws: refresh() throws and the resource stays loading", () => {
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : { then() { throw new Error("bad then"); } }));
		expect(() => r.refresh()).toThrow("bad then");
		expect(r.is(LOADING)).toBe(true);
		expect(r.is(ERROR)).toBe(false);
	});

	/**
	 * A run ends through its callbacks or its promise, never both (as a
	 * task's or a spawn's): a loader or a save that suspends with
	 * callbacks and returns a promise fails, and the callback no longer
	 * counts. One that suspends with callbacks after an await throws there.
	 */
	test("a save's callback suspend after an await throws, and the save fails", async () => {
		let res = null;
		const r = resource(0);
		r.set(1, async (c) => {
			await tick();
			c.suspend((a) => { res = a; });
		});
		await settle();
		expect(res).toBe(null);
		expect(r.is(ERROR)).toBe(true);
		expect(r.get()).toBe(0);
	});

	test("a save that suspends with callbacks and returns a promise fails, and the callback is ignored", async () => {
		let res = null;
		const r = resource(0);
		r.set(1, async (c) => {
			c.suspend((a) => { res = a; });
			return 9;
		});
		expect(r.is(ERROR)).toBe(true);
		expect(r.get()).toBe(0);
		res(5);
		await settle();
		expect(r.get()).toBe(0);
	});

	test("a loader's callback suspend after an await throws, and the load fails once", async () => {
		let res = null;
		const r = resource(0, async (c) => {
			await c.suspend(tick());
			c.suspend((a) => { res = a; });
		});
		await settle();
		expect(res).toBe(null);
		expect(r.is(ERROR)).toBe(true);
	});

	test("a loader that suspends with callbacks and returns a promise fails, and the callback is ignored", async () => {
		let res = null;
		const r = resource(0, async (c) => {
			c.suspend((a) => { res = a; });
			return 7;
		});
		expect(r.is(ERROR)).toBe(true);
		res(5);
		await settle();
		expect(r.is(ERROR)).toBe(true);
	});

	/**
	 * README 433: "Saves run to completion ... anod doesn't drop it". A
	 * save whose fn returns an async iterable is treated as a stream
	 * (runSave -> resolveIterator), which a newer write closes with
	 * iterator.return(), as a load's. README doesn't mention streaming saves.
	 */
	test("a streaming save superseded by a newer write is closed", async () => {
		const s = manualStream();
		const r = resource(0);
		r.set(() => s);
		await settle();
		s.push(1);
		await settle();
		r.set(5);
		s.push(2);
		await settle();
		expect(s.closed).toBe(true);
		expect(r.get()).toBe(5);
	});

	/**
	 * README 1422: "a node that has been disposed never resumes, whatever
	 * it waits on". Since 4166667 the waiters of a settle at idle are
	 * resumed in a transaction, so b.dispose() from a's callback is
	 * queued, and b is still resumed in the same pass. On a9865f8 an idle
	 * settle (plain write or promise) did not resume b; a settle in a
	 * batch did, as it does now.
	 */
	test("a waiter disposed by an earlier waiter's callback in the same settle is still resumed", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const log = [];
		let b;
		root((rt) => {
			rt.spawn((c) => {
				c.suspend(r, (v) => {
					log.push(["a", v]);
					b.dispose();
				});
			});
			b = rt.spawn((c) => {
				c.suspend(r, (v) => { log.push(["b", v]); });
			});
		});
		d.resolve(5);
		await settle();
		expect(log).toEqual([["a", 5], ["b", 5]]);
	});

	/**
	 * README 431: "A save or a load that returns a value synchronously
	 * settles at once." A save whose thenable answers inside then() runs
	 * readers once, settled, as a load does (see "thenables" above):
	 * runSave attaches its handlers before startLoading() flushes.
	 */
	test("a save whose thenable answers inside then(): readers see it settled at once, as a load", () => {
		const r = resource(0);
		const seen = watch(r);
		r.set(1, () => syncThenable(2));
		expect(seen).toEqual([[0, false], [2, false]]);
	});
});

describe("re-entrancy", () => {
	test("a save's fn that refreshes: the load runs after the save starts and is newest", async () => {
		const l = deferred();
		const s = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : l.promise));
		r.set(1, (c) => {
			r.refresh();
			return s.promise;
		});
		expect(n).toBe(2);
		s.resolve(2);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		l.resolve(3);
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a spawn that waits on a save through callbacks and resolves it later in its own fn", () => {
		const r = resource(0);
		let resA;
		r.set(1, (c) => { c.suspend((res) => { resA = res; }); });
		const calls = [];
		c.spawn((c) => {
			c.suspend(r, (v) => { calls.push(v); });
			resA(5);
		});
		expect(calls).toEqual([5]);
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a reader that refreshes once when a load settles does not loop, and ends on the second load", async () => {
		const ds = [deferred(), deferred()];
		let n = 0;
		const r = resource(0, () => ds[n++].promise);
		let refreshed = false;
		c.effect((c) => {
			if (!c.pending(r) && !refreshed) {
				refreshed = true;
				r.refresh();
			}
		});
		ds[0].resolve(1);
		await settle();
		expect(n).toBe(2);
		ds[1].resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a reader that starts a save on every odd value converges", async () => {
		const r = resource(0);
		const seen = [];
		c.effect((c) => {
			const v = c.val(r);
			seen.push(v);
			if (v % 2 === 1 && !c.pending(r)) {
				c.set(r, v + 1, (c, prev) => Promise.resolve(prev));
			}
		});
		r.set(1);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});
});

/** A small seeded random generator, so failures reproduce. */
function rng(seed) {
	let x = seed >>> 0 || 1;
	return () => {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		return (x >>> 0) / 4294967296;
	};
}

describe("random interleavings of saves, loads and plain writes (all succeeding)", () => {
	/**
	 * README 433 and 441: only the newest activation sets the value, and a
	 * plain write supersedes the work in flight. After the last operation,
	 * readers only see the value it left and its final answer, and the
	 * resource ends on that answer, not loading.
	 */
	for (let seed = 1; seed <= 20; seed++) {
		test(`seed ${seed}`, async () => {
			const rand = rng(seed * 7919);
			const loads = [];
			const r = resource(0, () => {
				if (rand() < 0.3) return 1000 + loads.length;
				const d = deferred();
				loads.push(d);
				return d.promise;
			}, DEFER);
			const seen = watch(r);
			const pending = [];
			const ops = 2 + Math.floor(rand() * 5);
			let expected;
			for (let i = 0; i < ops; i++) {
				const kind = rand();
				const answer = 100 * (i + 1);
				if (kind < 0.4) {
					if (rand() < 0.3) {
						r.set(answer - 1, () => answer);
					} else {
						const d = deferred();
						pending.push(() => d.resolve(answer));
						r.set(answer - 1, () => d.promise);
					}
					expected = answer;
				} else if (kind < 0.7) {
					const before = loads.length;
					r.refresh();
					if (loads.length > before) {
						const d = loads[before];
						pending.push(() => d.resolve(answer));
						expected = answer;
					} else {
						expected = r.get();
					}
				} else {
					r.set(answer);
					expected = answer;
				}
				if (rand() < 0.3 && pending.length > 0) {
					pending.splice(Math.floor(rand() * pending.length), 1)[0]();
					await settle();
				}
			}
			const mark = seen.length - 1;
			const after = r.get();
			while (pending.length > 0) {
				pending.splice(Math.floor(rand() * pending.length), 1)[0]();
				await settle();
			}
			expect(r.get()).toBe(expected);
			expect(r.is(LOADING)).toBe(false);
			for (const [v] of seen.slice(mark)) {
				expect([after, expected]).toContain(v);
			}
		});
	}
});
