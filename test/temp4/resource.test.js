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

/** A thenable that rejects at once, inside then(). */
function syncRejecting(err) {
	return { then(_, rej) { rej(err); } };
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

/** Records [value | "ERR", loading, rejected?] without throwing. */
function watchSafe(r) {
	const seen = [];
	c.effect((c) => {
		const err = c.rejected(r);
		const loading = c.pending(r);
		let v;
		try {
			v = c.val(r);
		} catch (e) {
			v = "ERR";
		}
		seen.push([v, loading, err !== null]);
	});
	return seen;
}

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

/**
 * FAILS (first three). README 1203: the callback pair "settles once", and
 * a throw in the fn after c.suspend(setup) fails the run "as a throw in
 * the body would"; README 437: a failed load's value is the Defect, and
 * reading it throws. runLoad()'s catch (src/internal.js ~1006-1016)
 * clears FLAG_CALLBACK and the held delivery, but leaves FLAG_SUSPEND set
 * (a task's run clears it with dropStep). resolvePromise()'s resolve only
 * checks `node._flag & FLAG_SUSPEND` and the activation, which nothing
 * advanced, so a later resolve(5) reaches ResourceProto._settle(), which
 * clears LOADING but not ERROR: the resource stays is(ERROR) with 5 as
 * its value, c.val() throws the raw 5 and c.rejected() returns 5, not a
 * Defect. The same after a second c.suspend() threw SUSPEND_TWICE.
 * Pre-existing on a9865f8.
 */
describe("a callback loader that fails after suspending", () => {
	test("a later resolve doesn't settle the failed load: c.val() still throws the Defect", async () => {
		let res;
		const r = resource(0, (c) => {
			c.suspend((resolve) => { res = resolve; });
			throw new Error("boom");
		});
		expect(r.is(ERROR)).toBe(true);
		res(5);
		await settle();
		expect(r.get()).not.toBe(5);
		let thrown = null;
		c.effect((c) => {
			try {
				c.val(r);
			} catch (err) {
				thrown = err;
			}
		});
		expect(thrown).not.toBe(5);
		expect(thrown.error.message).toBe("boom");
	});

	test("a later resolve after a second callback suspend threw doesn't settle the failed load", async () => {
		let res;
		const r = resource(0, (c) => {
			c.suspend((resolve) => { res = resolve; });
			c.suspend(() => { });
		});
		expect(r.is(ERROR)).toBe(true);
		res(5);
		await settle();
		expect(r.get()).not.toBe(5);
		expect(r.is(ERROR)).toBe(true);
	});

	test("a reader of c.rejected(r) still gets a Defect after the late resolve", async () => {
		let res;
		let n = 0;
		const r = resource(0, (c) => {
			if (n++ === 0) return 1;
			c.suspend((resolve) => { res = resolve; });
			throw new Error("boom");
		});
		const errs = [];
		c.effect((c) => {
			errs.push(c.rejected(r));
		});
		r.refresh();
		res(7);
		await settle();
		const last = errs[errs.length - 1];
		expect(last).not.toBe(7);
		expect(last.error.message).toBe("boom");
	});

	test("control: a callback loader rejected synchronously ignores a later resolve", async () => {
		let res;
		const r = resource(0, (c) => {
			c.suspend((resolve, reject) => {
				res = resolve;
				reject(new Error("no"));
			});
		});
		expect(r.is(ERROR)).toBe(true);
		res(5);
		await settle();
		expect(r.is(ERROR)).toBe(true);
		expect(() => {
			c.effect((c) => { c.val(r); });
		}).toThrow();
	});

	test("control: a save whose fn throws after a callback suspend ignores a later resolve", async () => {
		let res;
		const r = resource(0);
		r.set(1, (c) => {
			c.suspend((resolve) => { res = resolve; });
			throw new Error("boom");
		});
		res(5);
		await settle();
		expect(r.get()).toBe(0);
	});

	test("control: the next refresh after the failed callback load suspends again and settles", async () => {
		const resolvers = [];
		let n = 0;
		const r = resource(0, (c) => {
			c.suspend((resolve) => { resolvers.push(resolve); });
			if (n++ === 0) throw new Error("boom");
		});
		r.refresh();
		resolvers[1](4);
		expect(r.get()).toBe(4);
		expect(r.is(ERROR)).toBe(false);
		expect(r.is(LOADING)).toBe(false);
	});
});

/**
 * FAILS (the three idle tests). README 441: "A plain write counts as a new
 * write however it is made: .set(), inside a batch, or c.set() from a
 * node"; README 391: a load's controller "is aborted when a newer load,
 * save or write replaces it"; transact() doc: user code anod runs at idle
 * on its own runs as a transaction. ResourceProto.set's plain path at idle
 * (src/internal.js ~2777) calls writeResource() outside any transaction,
 * and writeResource() -> abortLoad() (~924) aborts the controller before
 * it writes. abort() runs the listeners synchronously at idle: a signal
 * they write flushes at once, so readers run with the old value still
 * loading; a write they make to the resource lands first and the outer,
 * older write then overwrites it (value 5, _time of the 9); a save they
 * start is then marked not loading by the outer write's stale flags.
 * refresh() at idle and a batched write queue the listener's work (the
 * controls). Pre-existing on a9865f8 (the refresh control failed there
 * too, fixed by 523f001).
 */
describe("a load's controller aborted by a plain write at idle", () => {
	function abortable(onAbort) {
		let n = 0;
		return resource(0, (c) => {
			if (n++ === 0) return 0;
			c.controller().signal.addEventListener("abort", onAbort);
			return new Promise(() => { });
		}, DEFER);
	}

	test("control: in a batch, a write the abort listener makes to the resource comes after, and wins", () => {
		let r;
		r = abortable(() => r.set(9));
		r.refresh();
		r.refresh();
		batch(() => {
			r.set(5);
		});
		expect(r.get()).toBe(9);
	});

	test("at idle, a write the abort listener makes to the resource comes after, and wins", () => {
		let r;
		r = abortable(() => r.set(9));
		r.refresh();
		r.refresh();
		r.set(5);
		expect(r.get()).toBe(9);
		expect(r.version()).toBeGreaterThan(0);
	});

	test("at idle, a reader never sees the abort listener's write without the write that aborted", () => {
		const s = signal(0);
		let r;
		r = abortable(() => s.set(1));
		r.refresh();
		r.refresh();
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(r), c.pending(r), c.val(s)]);
		});
		const mark = seen.length;
		r.set(5);
		expect(seen.slice(mark)).toEqual([[5, false, 1]]);
	});

	test("control: refresh() at idle: the abort listener's write waits until the new load started", () => {
		const s = signal(0);
		let n = 0;
		const r = resource(0, (c) => {
			n++;
			if (n === 1) {
				c.controller().signal.addEventListener("abort", () => s.set(1));
			}
			return new Promise(() => { });
		});
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(r), c.pending(r), c.val(s)]);
		});
		const mark = seen.length;
		r.refresh();
		expect(seen.slice(mark)).toEqual([[0, true, 1]]);
	});

	test("at idle, a save the abort listener starts is newest, so the resource stays loading for it", () => {
		const d = deferred();
		let r;
		r = abortable(() => r.set(7, () => d.promise));
		r.refresh();
		r.refresh();
		r.set(5);
		expect(r.is(LOADING)).toBe(true);
	});
});

describe("sync loaders and thenables", () => {
	/** Documents current behaviour, see the questions at the end. */
	test("a refresh whose callback resolves synchronously with an equal value runs readers once", () => {
		let n = 0;
		const r = resource(0, (c) => {
			n++;
			c.suspend((res) => res(5));
		});
		let runs = 0;
		c.effect((c) => {
			c.val(r);
			c.pending(r);
			runs++;
		});
		r.refresh();
		expect(n).toBe(2);
		expect(r.get()).toBe(5);
		expect(runs).toBe(2);
	});

	test("a refresh answering a sync-rejecting thenable: readers run once, failed, not loading", () => {
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 1 : syncRejecting(new Error("x"))));
		const seen = watchSafe(r);
		r.refresh();
		expect(seen).toEqual([[1, false, false], ["ERR", false, true]]);
	});

	test("a sync-rejecting thenable after a failed load: still failed, the server's value kept", () => {
		let n = 0;
		const r = resource(0, () => {
			n++;
			if (n === 1) return 3;
			return syncRejecting(new Error("x" + n));
		});
		r.refresh();
		r.refresh();
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		r.set(9, () => { throw new Error("save"); });
		expect(r.get()).toBe(3);
	});

	test("a loader that returns a resource returns it as the value", () => {
		const other = resource(4);
		const r = resource(0, () => other);
		expect(r.get()).toBe(other);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a loader gets the server's value as prev after a failed load, and keeps it when it returns nothing", () => {
		let n = 0;
		const prevs = [];
		const r = resource(1, (c, prev) => {
			prevs.push(prev);
			n++;
			if (n === 2) throw new Error("x");
		});
		r.refresh();
		expect(r.is(ERROR)).toBe(true);
		r.refresh();
		expect(prevs).toEqual([1, 1, 1]);
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a loader that throws a non-Error value: c.rejected() wraps it in a Defect", () => {
		const r = resource(0, () => { throw 42; });
		let err;
		c.effect((c) => { err = c.rejected(r); });
		expect(err).not.toBe(null);
		expect(err.error).toBe(42);
	});

	test("version() in a loader is the load's activation; a plain write made in it is newer", () => {
		const versions = [];
		let n = 0;
		const r = resource(0, (c) => {
			versions.push(c.version());
			if (n++ === 1) {
				r.set(9);
			}
			return n;
		}, DEFER);
		r.refresh();
		r.refresh();
		expect(versions[1]).toBeGreaterThan(versions[0]);
		expect(r.version()).toBeGreaterThan(versions[1]);
		expect(r.get()).toBe(9);
	});
});

describe("streams", () => {
	test("a refresh made mid-stream starts the loader from the last yield", async () => {
		const s = manualStream();
		const prevs = [];
		let n = 0;
		const r = resource(0, (c, prev) => {
			prevs.push(prev);
			return n++ === 0 ? s : prev + 100;
		});
		await settle();
		s.push(1);
		await settle();
		s.push(2);
		await settle();
		r.refresh();
		expect(prevs).toEqual([0, 2]);
		expect(r.get()).toBe(102);
		await settle();
		expect(s.closed).toBe(false);
		s.push(3);
		await settle();
		expect(s.closed).toBe(true);
		expect(r.get()).toBe(102);
	});

	test("an equal plain write mid-stream drops the next yield and closes the stream, running no readers", async () => {
		const s = manualStream();
		const r = resource(0, () => s);
		await settle();
		s.push(1);
		await settle();
		const seen = watch(r);
		expect(r.set(1)).toBe(false);
		s.push(2);
		await settle();
		expect(r.get()).toBe(1);
		expect(s.closed).toBe(true);
		expect(seen).toEqual([[1, false]]);
	});

	test("a stream that fails after yields: failed, and the next refresh starts from the last yield", async () => {
		const s = manualStream();
		const prevs = [];
		let n = 0;
		const r = resource(0, (c, prev) => {
			prevs.push(prev);
			return n++ === 0 ? s : void 0;
		});
		await settle();
		s.push(1);
		await settle();
		s.push(2);
		await settle();
		s.fail(new Error("x"));
		await settle();
		expect(r.is(ERROR)).toBe(true);
		let err;
		c.effect((c) => { err = c.rejected(r); });
		expect(err.error.message).toBe("x");
		r.refresh();
		expect(prevs).toEqual([0, 2]);
		expect(r.get()).toBe(2);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a waiter that starts awaiting mid-stream gets the current yield at once", async () => {
		const s = manualStream();
		const r = resource(0, () => s);
		await settle();
		s.push(1);
		await settle();
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		await settle();
		expect(got).toEqual([1]);
		s.push(2);
		await settle();
		expect(got).toEqual([1, 2]);
	});

	test("a stream that ends with a return value after a plain write is dropped", async () => {
		const s = manualStream();
		const r = resource(0, () => s);
		await settle();
		s.push(1);
		await settle();
		r.set(5);
		s.end(9);
		await settle();
		expect(r.get()).toBe(5);
	});
});

describe("waiters", () => {
	test("an array await naming the same loading resource twice resumes once with both values", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([r, r]));
		});
		d.resolve(3);
		await settle();
		expect(got).toEqual([[3, 3]]);
		r.set(4);
		await settle();
		expect(got).toEqual([[3, 3], [4, 4]]);
	});

	test("a callback array await naming the same loading resource twice", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const got = [];
		c.spawn((c) => {
			c.suspend([r, r], (vals) => { got.push(vals); });
		});
		d.resolve(3);
		await settle();
		expect(got).toEqual([[3, 3]]);
		r.set(4);
		expect(got).toEqual([[3, 3], [4, 4]]);
	});

	test("two spawns awaiting the same load: one's callback throws, the other still resumes", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const got = [];
		root((rt) => {
			rt.spawn((c) => {
				c.recover(() => true);
				c.suspend(r, () => { throw new Error("cb"); });
			});
			rt.spawn((c) => {
				c.suspend(r, (v) => { got.push(v); });
			});
		});
		d.resolve(5);
		await settle();
		expect(got).toEqual([5]);
	});

	test("a waiter on a resource resumed by a plain write in a batch with a later refresh waits for the refresh", async () => {
		const ds = [deferred(), deferred()];
		let n = 0;
		const r = resource(0, () => ds[n++].promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		batch(() => {
			r.set(1);
			r.refresh();
		});
		await settle();
		expect(r.is(LOADING)).toBe(true);
		ds[1].resolve(2);
		await settle();
		expect(got[got.length - 1]).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a task awaiting a resource re-runs and settles with each new value", async () => {
		const d = deferred();
		const r = resource(1, () => d.promise);
		const t = c.task(async (c) => (await c.suspend(r)) * 10);
		const seen = [];
		c.effect((c) => { seen.push([c.val(t), c.pending(t)]); });
		d.resolve(2);
		await settle();
		expect(t.get()).toBe(20);
		r.set(3);
		await settle();
		expect(t.get()).toBe(30);
		expect(t.is(LOADING)).toBe(false);
	});

	test("a task awaiting a resource whose load fails, then a plain write: the task recovers", async () => {
		const d = deferred();
		const r = resource(1, () => d.promise);
		const t = c.task(async (c) => (await c.suspend(r)) * 10);
		c.effect((c) => { c.rejected(t); });
		d.reject(new Error("x"));
		await settle();
		expect(t.is(ERROR)).toBe(true);
		r.set(4);
		await settle();
		expect(t.is(ERROR)).toBe(false);
		expect(t.get()).toBe(40);
	});

	test("a spawn awaiting a resource and a promise in an array, the resource superseded by a save meanwhile", async () => {
		const l = deferred();
		const s = deferred();
		const p = deferred();
		const r = resource(0, () => l.promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend([r, p.promise]));
		});
		r.set(1, () => s.promise);
		l.resolve(9);
		p.resolve("p");
		await settle();
		expect(got).toEqual([]);
		s.resolve(2);
		await settle();
		expect(got).toEqual([[2, "p"]]);
	});

	test("a waiter whose callback starts a save on the resource resumes again only when that settles", async () => {
		const d = deferred();
		const s = deferred();
		const r = resource(0, () => d.promise);
		const got = [];
		let saved = false;
		c.spawn((c) => {
			c.suspend(r, (v) => {
				got.push(v);
				if (!saved) {
					saved = true;
					c.set(r, v + 1, () => s.promise);
				}
			});
		});
		d.resolve(1);
		await settle();
		expect(got).toEqual([1]);
		expect(r.is(LOADING)).toBe(true);
		s.resolve(5);
		await settle();
		expect(got[got.length - 1]).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a callback load resolved in a batch settles in queue order: its waiter sees writes queued before it", () => {
		const resolvers = [];
		const r = resource(0, (c) => { c.suspend((a) => { resolvers.push(a); }); });
		const got = [];
		const s = signal(0);
		c.spawn((c) => {
			c.suspend(r, (v) => { got.push([v, s.get()]); });
		});
		batch(() => {
			resolvers[0](3);
			s.set(1);
		});
		r.refresh();
		batch(() => {
			s.set(2);
			resolvers[1](4);
		});
		expect(got).toEqual([[3, 0], [4, 2]]);
	});

	test("a spawn awaiting a deferred resource that was never loaded gets the seed at once", async () => {
		const r = resource(7, () => 1, DEFER);
		const got = [];
		c.spawn(async (c) => { got.push(await c.suspend(r)); });
		await settle();
		expect(got).toEqual([7]);
	});
});

describe("contextual writes", () => {
	test("c.set(r, v) from a spawn after an await, while r loads: another waiter resumes, the writer doesn't re-run", async () => {
		const d = deferred();
		const p = deferred();
		const r = resource(0, () => d.promise);
		const got = [];
		let runs = 0;
		c.spawn(async (c) => {
			runs++;
			c.val(r);
			await c.suspend(p.promise);
			c.set(r, 5);
		});
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		p.resolve();
		await settle();
		expect(got).toEqual([5]);
		expect(runs).toBe(1);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(9);
		await settle();
		expect(r.get()).toBe(5);
	});

	test("c.set(r, v, fn) from an action reading r: the action isn't re-run by the start, the save lands", async () => {
		const d = deferred();
		const r = resource(0);
		const s = signal(0);
		let runs = 0;
		let once = false;
		root((rt) => {
			rt.action((c) => {
				runs++;
				c.val(r);
				if (c.val(s) === 1 && !once) {
					once = true;
					c.set(r, 1, () => d.promise);
				}
			});
		});
		s.set(1);
		expect(runs).toBe(2);
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("c.set(r, v) from a task's continuation: the task isn't re-run by its own write", async () => {
		const p = deferred();
		const r = resource(0);
		let runs = 0;
		const t = c.task(async (c) => {
			runs++;
			const v = c.val(r);
			await c.suspend(p.promise);
			c.set(r, v + 1);
			return v;
		});
		c.effect((c) => { c.val(t); });
		p.resolve();
		await settle();
		expect(r.get()).toBe(1);
		expect(runs).toBe(1);
		expect(t.get()).toBe(0);
	});

	/** A thenable that answers inside then() settles at once, as a sync value does (runSave). */
	test("c.set(r, v, fn) whose save answers through a sync thenable runs the writer as often as a sync value", () => {
		const r = resource(0);
		const s = signal(0);
		let runs = 0;
		let once = false;
		c.effect((c) => {
			runs++;
			c.val(r);
			if (c.val(s) === 1 && !once) {
				once = true;
				c.set(r, 1, () => syncThenable(2));
			}
		});
		s.set(1);
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
		expect(runs).toBe(2);

		const r2 = resource(0);
		const s2 = signal(0);
		let runs2 = 0;
		c.effect((c) => {
			runs2++;
			c.val(r2);
			if (c.val(s2) === 1) {
				c.set(r2, 1, () => 2);
			}
		});
		s2.set(1);
		expect(r2.get()).toBe(2);
		expect(runs2).toBe(2);
	});

	test("c.set(r, v) at idle from a spawn: a reader of a compute over r sees it in the same transaction", async () => {
		const p = deferred();
		const r = resource(1);
		const s = signal(1);
		const seen = [];
		const sum = c.compute((c) => c.val(r) + c.val(s));
		c.effect((c) => { seen.push(c.val(sum)); });
		c.spawn(async (c) => {
			await c.suspend(p.promise);
			c.set(r, 10);
			c.set(s, 20);
		});
		p.resolve();
		await settle();
		expect(seen).toEqual([2, 11, 30]);
	});

	test("two c.set(r, v, fn) from one effect run: both saves run, the second is newest", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const r = resource(0);
		const s = signal(0);
		c.effect((c) => {
			if (c.val(s) === 1) {
				c.set(r, 1, () => d1.promise);
				c.set(r, 2, () => d2.promise);
			}
		});
		s.set(1);
		expect(r.get()).toBe(2);
		d2.resolve(20);
		await settle();
		expect(r.get()).toBe(20);
		d1.resolve(10);
		await settle();
		expect(r.get()).toBe(20);
		expect(r.is(LOADING)).toBe(false);
	});

	test("c.set(r, prev => next) plain from an effect: the updater sees a save's optimistic value queued before it", () => {
		const r = resource(0);
		const s = signal(0);
		c.effect((c) => {
			if (c.val(s) === 1) {
				c.set(r, 5, () => new Promise(() => { }));
				c.set(r, (prev) => prev + 1);
			}
		});
		s.set(1);
		expect(r.get()).toBe(6);
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("batches", () => {
	test("save, plain write, refresh in one batch: loading for the refresh only, the save's answer kept as nothing", async () => {
		const sv = deferred();
		const ld = deferred();
		let n = 0;
		const r = resource(0, () => (n++ === 0 ? 0 : ld.promise));
		const seen = watch(r);
		batch(() => {
			r.set(1, () => sv.promise);
			r.set(2);
			r.refresh();
		});
		expect(seen).toEqual([[0, false], [2, true]]);
		sv.resolve(10);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
		ld.resolve(3);
		await settle();
		expect(r.get()).toBe(3);
		expect(seen[seen.length - 1]).toEqual([3, false]);
	});

	test("a batch that throws after a refresh still starts the load", () => {
		let n = 0;
		const r = resource(0, () => ++n, DEFER);
		expect(() => batch(() => {
			r.refresh();
			throw new Error("x");
		})).toThrow("x");
		expect(n).toBe(1);
		expect(r.get()).toBe(1);
	});

	test("a refresh queued in a batch reads writes queued after it? no: the loader gets the value at its turn", () => {
		const prevs = [];
		const r = resource(0, (c, prev) => { prevs.push(prev); }, DEFER);
		batch(() => {
			r.set(1);
			r.refresh();
			r.set(2);
		});
		expect(prevs).toEqual([1]);
		expect(r.get()).toBe(2);
	});

	test("nested batches: the inner batch doesn't flush the outer's writes early", () => {
		const r = resource(0);
		const seen = watch(r);
		batch(() => {
			r.set(1);
			batch(() => {
				r.set(2, () => 3);
			});
			expect(r.get()).toBe(0);
		});
		expect(seen).toEqual([[0, false], [3, false]]);
	});

	test("a resource read with get() in a batch after a queued plain write still has the old value", () => {
		const r = resource(0);
		let inside;
		batch(() => {
			r.set(4);
			inside = r.get();
		});
		expect(inside).toBe(0);
		expect(r.get()).toBe(4);
	});
});

/**
 * A model of README 382-441 for loads (that may fail), successful saves
 * and plain writes: only the newest activation sets the value, an older
 * save's answer is the server's value if nothing later confirmed one,
 * and moves the value only when nothing newer is in flight; a load that
 * fails makes the value its Defect and keeps the server's value.
 */
const LOADS = ["sync", "throw", "promise", "callback", "callbackSync", "thenable", "stream"];
const SAVES = ["sync", "promise", "callback", "thenable"];

function runScenario(seed, opts) {
	const rand = rng(seed * 2654435761);
	/** The model. */
	const m = { value: 0, err: false, server: 0, stime: 0, time: 0, loading: false };
	const begin = (prev) => {
		m.err = false;
		m.value = prev;
		m.time++;
		return m.time;
	};
	const confirm = (v, t) => {
		m.loading = false;
		m.err = false;
		m.value = v;
		m.server = v;
		m.stime = t;
	};

	const plan = [];
	const r = resource(0, (c, prev) => plan.shift()(c, prev), DEFER);
	const pending = [];
	const problems = [];
	const writer = signal(null);
	let answer = 0;

	/** Invariant reader: never a Defect as a value without ERROR. */
	c.effect((c) => {
		const loading = c.pending(r);
		const err = c.rejected(r);
		let v;
		let threw = false;
		try {
			v = c.val(r);
		} catch (e) {
			threw = true;
		}
		if (loading !== r.is(LOADING)) problems.push("pending mismatch");
		if (threw !== (err !== null)) problems.push("threw " + threw + " but rejected " + (err !== null));
		if (!threw && v !== null && typeof v === "object") problems.push("object value");
	});

	/** A waiter that resumes with every value. */
	const log = [];
	c.spawn((c) => {
		c.suspend(r, (v) => { log.push(v); }, () => { log.push("E"); });
	});

	/** Contextual writes come from this effect. */
	c.effect((c) => {
		const w = c.val(writer);
		if (w !== null) {
			if (w.fn) c.set(r, w.value, w.fn);
			else c.set(r, w.value);
		}
	});

	/** Refreshes from inside a running effect: queued into its flush. */
	const trig = signal(0);
	c.effect((c) => {
		if (c.val(trig) > 0) {
			r.refresh();
		}
	});

	function load(kind) {
		const a = ++answer * 10;
		const op = { name: "load:" + kind, t: 0 };
		plan.push((c) => {
			switch (kind) {
				case "sync": return a;
				case "throw": throw new Error("load " + a);
				case "promise": {
					const d = deferred();
					pending.push({ op, kind: "load", a, go: (fail) => (fail ? d.reject(new Error("x")) : d.resolve(a)) });
					return d.promise;
				}
				case "callback": {
					let res, rej;
					c.suspend((y, n) => { res = y; rej = n; });
					pending.push({ op, kind: "load", a, go: (fail) => (fail ? rej(new Error("x")) : res(a)) });
					return;
				}
				case "callbackSync": c.suspend((res) => res(a)); return;
				case "thenable": return syncThenable(a);
				case "stream": {
					const s = manualStream();
					pending.push({ op, kind: "stream", a, go: (fail) => (fail ? s.fail(new Error("x")) : s.push(a)) });
					return s;
				}
			}
		});
		op.run = () => r.refresh();
		op.apply = () => {
			op.t = begin(m.err ? m.server : m.value);
			if (kind === "sync" || kind === "callbackSync" || kind === "thenable") {
				confirm(a, op.t);
			} else if (kind === "throw") {
				m.err = true;
				m.loading = false;
			} else {
				m.loading = true;
			}
		};
		return op;
	}

	function save(kind, only) {
		const a = ++answer * 10;
		const opt = a - 1;
		const op = { name: "save:" + kind + (only ? ":only" : ""), t: 0 };
		const fn = (c) => {
			switch (kind) {
				case "sync": return a;
				case "thenable": return syncThenable(a);
				case "promise": {
					const d = deferred();
					pending.push({ op, kind: "save", a, go: () => d.resolve(a) });
					return d.promise;
				}
				case "callback": {
					let res;
					c.suspend((y) => { res = y; });
					pending.push({ op, kind: "save", a, go: () => res(a) });
					return;
				}
			}
		};
		op.run = () => (only ? r.set(fn) : r.set(opt, fn));
		op.ctx = only ? null : { value: opt, fn };
		op.apply = () => {
			op.t = begin(only ? (m.err ? m.server : m.value) : opt);
			if (kind === "sync" || kind === "thenable") {
				confirm(a, op.t);
			} else {
				m.loading = true;
			}
		};
		return op;
	}

	function write() {
		const v = ++answer * 10 + 5;
		const op = { name: "write:" + v };
		op.run = () => r.set(v);
		op.ctx = { value: v };
		op.apply = () => {
			m.time++;
			confirm(v, m.time);
		};
		return op;
	}

	function answerModel(p, fail) {
		const t = p.op.t;
		if (p.kind === "save") {
			if (t === m.time) {
				confirm(p.a, t);
			} else if (t > m.stime) {
				m.server = p.a;
				m.stime = t;
				if (!m.loading) {
					m.value = p.a;
					m.err = false;
				}
			}
		} else if (t === m.time) {
			if (fail) {
				m.err = true;
				m.loading = false;
			} else {
				confirm(p.a, t);
			}
		}
	}

	const trace = [];
	const check = (where) => {
		const err = c.compute((c) => {
			try {
				c.val(r);
				return false;
			} catch (e) {
				return true;
			}
		}).get();
		const want = { value: m.err ? "ERR" : m.value, loading: m.loading };
		const got = { value: err ? "ERR" : r.get(), loading: r.is(LOADING) };
		if (want.loading !== got.loading || (!m.loading && want.value !== got.value)) {
			problems.push(where + ": want " + JSON.stringify(want) + " got " + JSON.stringify(got));
		}
	};

	return (async () => {
		const steps = 3 + Math.floor(rand() * 7);
		for (let i = 0; i < steps; i++) {
			const mode = opts.modes[Math.floor(rand() * opts.modes.length)];
			const count = mode === "batch" ? 1 + Math.floor(rand() * 3) : 1;
			const ops = [];
			for (let k = 0; k < count; k++) {
				const x = rand();
				/** A sync-answering thenable queued in a drain settles late (see
				 *  "a sync-answering thenable in a batch"), so only at idle. */
				const loads = mode === "idle" ? LOADS : LOADS.filter((k) => k !== "thenable");
				const saves = mode === "idle" ? SAVES : SAVES.filter((k) => k !== "thenable");
				if (x < 0.4) {
					ops.push(load(loads[Math.floor(rand() * loads.length)]));
				} else if (x < 0.75) {
					ops.push(save(saves[Math.floor(rand() * saves.length)], rand() < 0.3));
				} else {
					ops.push(write());
				}
			}
			if (mode === "effect" && ops[0].name.startsWith("load")) {
				trace.push("effect " + ops[0].name);
				trig.set(trig.get() + 1);
				ops[0].apply();
			} else if (mode === "ctx" && ops[0].ctx) {
				trace.push("ctx " + ops[0].name);
				writer.set(ops[0].ctx);
				ops[0].apply();
			} else if (mode === "batch") {
				trace.push("batch " + ops.map((o) => o.name).join(","));
				batch(() => { for (const o of ops) o.run(); });
				for (const o of ops) o.apply();
			} else {
				trace.push(ops[0].name);
				ops[0].run();
				ops[0].apply();
			}
			check(trace[trace.length - 1]);
			while (pending.length > 0 && rand() < 0.5) {
				await deliverOne();
			}
		}
		while (pending.length > 0) {
			await deliverOne();
		}
		await settle();
		return { r, m, log, problems, trace };

		async function deliverOne() {
			const i = Math.floor(rand() * pending.length);
			const p = pending.splice(i, 1)[0];
			const fail = p.kind !== "save" && opts.failures && rand() < 0.3;
			/** A callback delivered in a batch with a write after it: the
			 *  settle is queued first, so it runs first. */
			if (opts.mixed && p.op.name.includes("callback") && rand() < 0.4) {
				const w = write();
				trace.push("batch deliver " + p.op.name + "@" + p.op.t + (fail ? " fail" : "") + "," + w.name);
				batch(() => {
					p.go(fail);
					w.run();
				});
				answerModel(p, fail);
				w.apply();
				await settle();
				check(trace[trace.length - 1]);
				return;
			}
			trace.push("deliver " + p.op.name + "@" + p.op.t + (fail ? " fail" : ""));
			p.go(fail);
			await settle();
			answerModel(p, fail);
			check(trace[trace.length - 1]);
		}
	})();
}

describe("random interleavings with failing loads, every loader kind, batches and contextual writes", () => {
	for (let seed = 1; seed <= 60; seed++) {
		test(`seed ${seed}`, async () => {
			const { r, m, log, problems, trace } = await runScenario(seed, {
				modes: ["idle", "idle", "batch", "ctx", "effect"],
				failures: true,
				mixed: true
			});
			if (problems.length > 0) {
				throw new Error(problems.join("\n") + "\ntrace:\n" + trace.join("\n"));
			}
			expect(r.is(LOADING)).toBe(false);
			expect(log[log.length - 1]).toBe(m.err ? "E" : m.value);
		});
	}
});

/**
 * FAILS (first two). README 431: "A save or a load that returns a value
 * synchronously settles at once", and README 376: inside a batch "the
 * updater runs at drain time, so it sees the writes queued before it".
 * A thenable that answers inside then() is meant to count as a sync
 * answer (4166667: "A loader's thenable that answers synchronously ends
 * loading"; the idle paths settle it before returning). In a drain it
 * doesn't: resolvePromise() -> settleOrQueue() (load) and deliverSave()
 * (save) queue the answer with postSettle() behind every op queued after
 * it in the same batch or flush, so the next op starts from the value
 * before the answer. A load's answer is then dropped as stale, and a
 * save's is treated as an older save's (only the server's value, or an
 * adoption after a newer failed load). A sync value, or a callback
 * resolved inside the fn, settles in place. Pre-existing on a9865f8.
 */
describe("a sync-answering thenable in a batch settles before the next queued op", () => {
	test("a refresh whose thenable answers at once: a save-only queued after it gets the answer as prev", () => {
		const prevs = [];
		const r = resource(0, () => syncThenable(5), DEFER);
		batch(() => {
			r.refresh();
			r.set((c, prev) => { prevs.push(prev); });
		});
		expect(prevs).toEqual([5]);
		expect(r.get()).toBe(5);
	});

	test("a save whose thenable answers at once: a load queued after it starts from the answer", async () => {
		const d = deferred();
		const prevs = [];
		const r = resource(0, (c, prev) => {
			prevs.push(prev);
			return d.promise;
		}, DEFER);
		batch(() => {
			r.set(1, () => syncThenable(2));
			r.refresh();
		});
		expect(prevs).toEqual([2]);
		d.resolve(void 0);
		await settle();
		expect(r.get()).toBe(2);
	});

	test("control: a refresh answering a sync value: the save-only after it gets the answer", () => {
		const prevs = [];
		const r = resource(0, () => 5, DEFER);
		batch(() => {
			r.refresh();
			r.set((c, prev) => { prevs.push(prev); });
		});
		expect(prevs).toEqual([5]);
	});

	test("control: a save answering through a callback resolved in its fn: the load after it starts from the answer", () => {
		const prevs = [];
		const r = resource(0, (c, prev) => {
			prevs.push(prev);
			return new Promise(() => { });
		}, DEFER);
		batch(() => {
			r.set(1, (c) => { c.suspend((res) => res(2)); });
			r.refresh();
		});
		expect(prevs).toEqual([2]);
	});
});

describe("more readers and waiters", () => {
	test("a task that c.defer()s a resource re-runs when the resource changed while it waited", async () => {
		const p = deferred();
		const r = resource(1);
		let runs = 0;
		const t = c.task(async (c) => {
			runs++;
			const v = c.defer(r);
			await c.suspend(runs === 1 ? p.promise : Promise.resolve());
			return v;
		});
		c.effect((c) => { c.val(t); });
		r.set(2);
		expect(runs).toBe(1);
		p.resolve();
		await settle();
		expect(runs).toBe(2);
		expect(t.get()).toBe(2);
	});

	test("a task that c.defer()s a resource that only started loading meanwhile doesn't re-run", async () => {
		const p = deferred();
		const r = resource(1, () => new Promise(() => { }), DEFER);
		let runs = 0;
		const t = c.task(async (c) => {
			runs++;
			const v = c.defer(r);
			await c.suspend(p.promise);
			return v;
		});
		c.effect((c) => { c.val(t); });
		r.refresh();
		p.resolve();
		await settle();
		expect(runs).toBe(1);
		expect(t.get()).toBe(1);
	});

	test("a waiter whose callback throws at an idle plain write: the write lands, the other waiter resumes", () => {
		let res;
		const r = resource(0, (c) => { c.suspend((a) => { res = a; }); });
		const got = [];
		root((rt) => {
			rt.spawn((c) => {
				c.suspend(r, () => { throw new Error("cb"); });
			});
			rt.spawn((c) => {
				c.suspend(r, (v) => { got.push(v); });
			});
		});
		try {
			r.set(5);
		} catch (err) { }
		expect(got).toEqual([5]);
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
		r.set(6);
		expect(got).toEqual([5, 6]);
		res(9);
		expect(r.get()).toBe(6);
	});

	test("c.pending([a, b]) and c.rejected on each: readers see a's failure and b's load together", async () => {
		const da = deferred();
		const db = deferred();
		const a = resource(0, () => da.promise);
		const b = resource(0, () => db.promise);
		const seen = [];
		c.effect((c) => {
			seen.push([c.pending([a, b]), c.rejected(a) !== null, c.rejected(b) !== null]);
		});
		da.reject(new Error("a"));
		await settle();
		expect(seen[seen.length - 1]).toEqual([true, true, false]);
		db.resolve(1);
		await settle();
		expect(seen[seen.length - 1]).toEqual([false, true, false]);
	});

	test("c.pending() with no argument: a resource read before it that starts loading re-runs the reader", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise, DEFER);
		const seen = [];
		c.effect((c) => {
			c.val(r);
			seen.push(c.pending());
		});
		r.refresh();
		d.resolve(1);
		await settle();
		expect(seen).toEqual([false, true, false]);
	});

	test("version() counts every queued op in a batch", () => {
		const r = resource(0, () => 1, DEFER);
		const v0 = r.version();
		batch(() => {
			r.set(1);
			r.refresh();
			r.set(2, () => 3);
			r.set(() => 4);
		});
		expect(r.version()).toBe(v0 + 4);
		expect(r.get()).toBe(4);
	});

	test("a spawn awaiting a resource in a loop over refreshes resumes once per load, in order", async () => {
		const ds = [deferred(), deferred(), deferred()];
		let n = 0;
		const r = resource(0, () => ds[n++].promise);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		ds[0].resolve(1);
		await settle();
		r.refresh();
		ds[1].resolve(2);
		await settle();
		r.refresh();
		ds[2].resolve(3);
		await settle();
		expect(got).toEqual([1, 2, 3]);
	});

	test("an effect that reads only c.rejected(r) runs when a failed load is replaced by a successful one", async () => {
		const ds = [deferred(), deferred()];
		let n = 0;
		const r = resource(0, () => ds[n++].promise);
		const seen = [];
		c.effect((c) => { seen.push(c.rejected(r) !== null); });
		ds[0].reject(new Error("x"));
		await settle();
		r.refresh();
		ds[1].resolve(1);
		await settle();
		expect(seen).toEqual([false, true, false, false]);
	});

	test("a compute over a failed resource, read with get(), holds the Defect; it recovers on a plain write", () => {
		const r = resource(0, () => { throw new Error("x"); });
		const comp = c.compute((c) => c.val(r) + 1);
		expect(comp.is(ERROR)).toBe(true);
		r.set(4);
		expect(comp.get()).toBe(5);
		expect(comp.is(ERROR)).toBe(false);
	});
});

describe("bound readers of a resource", () => {
	test("a bound compute over a resource whose load fails holds the Defect, and recovers on a plain write", () => {
		const r = resource(0, () => { throw new Error("x"); });
		const comp = c.compute(r, (v) => v + 1);
		expect(comp.is(ERROR)).toBe(true);
		r.set(4);
		expect(comp.get()).toBe(5);
	});

	test("a bound effect over a resource sees the optimistic value, then the save's answer", async () => {
		const d = deferred();
		const r = resource(0);
		const seen = [];
		c.effect(r, (v) => { seen.push(v); });
		r.set(1, () => d.promise);
		d.resolve(2);
		await settle();
		expect(seen).toEqual([0, 1, 2]);
	});

	test("a bound effect over a resource whose load fails goes to its owner's recover", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const errs = [];
		const seen = [];
		root((rt) => {
			rt.recover((e) => { errs.push(e.error.message); return true; });
			rt.effect(r, (v) => { seen.push(v); });
		});
		d.reject(new Error("x"));
		await settle();
		expect(errs).toEqual(["x"]);
	});

	test("a bound task over a resource re-runs on each settle", async () => {
		const d = deferred();
		const r = resource(1, () => d.promise);
		const t = c.task(r, async (v) => v * 10);
		c.effect((c) => { c.val(t); });
		d.resolve(2);
		await settle();
		expect(t.get()).toBe(20);
		r.set(3);
		await settle();
		expect(t.get()).toBe(30);
	});
});

/**
 * Documents current behaviour; each is an open question rather than a
 * confirmed bug.
 */
describe("documents current behaviour: questions", () => {
	/**
	 * README 1203: a resolve called before the fn returns "takes effect as
	 * soon as it returns, still in the same run", and README 431: a load
	 * that answers synchronously settles at once. A sync return equal to
	 * the value runs no readers (settleWrite only confirms); a callback
	 * resolved inside the loader with the same value always _settle()s
	 * (runLoad held path), so readers run once more.
	 */
	test("control for the question above: a sync return of an equal value runs no readers", () => {
		const r = resource(0, () => 5);
		let runs = 0;
		c.effect((c) => {
			c.val(r);
			c.pending(r);
			runs++;
		});
		r.refresh();
		expect(runs).toBe(1);
	});

	/**
	 * resolveIterator() calls next().then(onNext) itself and settles with
	 * transact() unconditionally. An iterator whose next() returns a
	 * thenable that answers inside then() recurses: each onNext asks for
	 * the next value before settling its own, so the values settle in
	 * reverse and the stream ends on its FIRST yield (1, not 3). transact()
	 * also runs while not idle there (inside runLoad's own transaction),
	 * and sets IDLE = true when it returns, in the middle of that
	 * transaction or a drain. Same with settleIdle on a9865f8. Async
	 * iterators by protocol return promises; are such thenables in scope?
	 * 	 */
	test("a stream whose next() answers synchronously ends on its first yield", () => {
		const iter = {
			[Symbol.asyncIterator]() {
				let i = 0;
				return {
					next() {
						return syncThenable(i < 3 ? { value: ++i, done: false } : { value: void 0, done: true });
					}
				};
			}
		};
		const seen = [];
		const r = resource(0, () => iter, DEFER);
		c.effect((c) => { seen.push(c.val(r)); });
		r.refresh();
		expect(r.get()).toBe(1);
	});

	/**
	 * 491b906 throws an async effect's unhandled error from the flush its
	 * settle runs in, "at idle, after an await, nobody did". A plain write
	 * made at idle resumes its waiters in transact(resumeWaiters), which is
	 * not FLUSHING, so the error of a waiter's callback is dropped, though
	 * r.set() is a sync call from user code. The same write in a batch
	 * runs in the drain and batch() throws it.
	 */
	test("a waiter callback's unhandled error: thrown from a batched write and an idle one alike", () => {
		function make() {
			const r = resource(0, (c) => { c.suspend(() => { }); });
			root((rt) => {
				rt.spawn((c) => {
					c.suspend(r, () => { throw new Error("cb"); });
				});
			});
			return r;
		}
		const a = make();
		expect(() => a.set(5)).toThrow();
		const b = make();
		expect(() => batch(() => b.set(5))).toThrow();
	});

	/**
	 * README 1139: c.suspend() "accepts a promise, a task or resource, or
	 * an array that mixes them", and README 404 says a loader "runs at
	 * creation, as a task's fn does". In a loader, c is the resource, whose
	 * suspend() only takes promises and callbacks: a task passed to it is
	 * Promise.resolve()d, so the await gives the task node itself, not its
	 * value, without an error. Should it throw, or is it documented?
	 */
	test("a loader awaiting a task gets the task node, not its value", async () => {
		const t = c.task(async () => 7);
		const r = resource(0, async (c) => await c.suspend(t));
		await settle();
		expect(r.get()).toBe(t);
	});
});
