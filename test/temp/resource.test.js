import { describe, describeSrc, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR, DEFER } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick).then(tick).then(tick);
const macro = () => new Promise((r) => setTimeout(r, 0));

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** An async iterable whose steps are released by hand. */
function stream() {
	const queue = [];
	let waiting = null;
	let closed = false;
	const it = {
		closed: () => closed,
		push(v) {
			if (waiting) {
				const w = waiting;
				waiting = null;
				w.resolve({ value: v, done: false });
			} else {
				queue.push({ value: v, done: false });
			}
		},
		end(v) {
			if (waiting) {
				const w = waiting;
				waiting = null;
				w.resolve({ value: v, done: true });
			} else {
				queue.push({ value: v, done: true });
			}
		},
		fail(e) {
			if (waiting) {
				const w = waiting;
				waiting = null;
				w.reject(e);
			}
		},
		[Symbol.asyncIterator]() {
			return {
				next() {
					if (queue.length) {
						return Promise.resolve(queue.shift());
					}
					waiting = deferred();
					return waiting.promise;
				},
				return() {
					closed = true;
					return Promise.resolve({ value: void 0, done: true });
				}
			};
		}
	};
	return it;
}

describe("loader: plain writes made during the loader", () => {
	// README 441: "A plain write counts as a new write however it is made ... It
	// discards what a load in flight produces later ... A plain write to a
	// resource that is loading ... settles it with the written value ... so
	// is(LOADING) ... turn[s] false". A write made from inside the loader itself
	// supersedes that load: the promise the loader then returns must neither
	// leave the resource loading forever nor land.
	test("a loader that writes, then returns a promise, is not stuck loading", async () => {
		const d = deferred();
		let r;
		r = resource(0, () => {
			r.set(5);
			return d.promise;
		}, DEFER);
		r.refresh();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(9);
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	// README 441, as above: a waiter on the resource must resume. With the
	// loader-write bug, the resource stays LOADING and the spawn never resumes.
	test("a spawn awaiting a resource whose loader wrote and returned a promise resumes", async () => {
		const d = deferred();
		let r;
		r = resource(0, () => {
			r.set(5);
			return d.promise;
		}, DEFER);
		r.refresh();
		let got = "none";
		c.spawn(async (c) => {
			got = await c.suspend(r);
		});
		d.resolve(9);
		await settle();
		expect(got).toBe(5);
	});
});

describe("loader: supersession", () => {
	test("a plain write aborts the load's controller and drops its continuation", async () => {
		const d = deferred();
		let aborted = false;
		let after = false;
		const r = resource(0, async (c) => {
			c.controller().signal.addEventListener("abort", () => { aborted = true; });
			const v = await c.suspend(d.promise);
			after = true;
			return v;
		});
		r.set(3);
		expect(aborted).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(7);
		await settle();
		expect(after).toBe(false);
		expect(r.get()).toBe(3);
	});

	test("a plain write equal to the value while loading ends loading and notifies readers", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const seen = [];
		c.effect((c) => {
			seen.push([c.val(r), c.pending(r)]);
		});
		r.set(0);
		expect(r.is(LOADING)).toBe(false);
		expect(seen).toEqual([[0, true], [0, false]]);
		d.resolve(1);
		await settle();
		expect(r.get()).toBe(0);
		expect(seen.length).toBe(2);
	});

	test("a batched plain write equal to the value ends loading and resumes waiters", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		let got = "none";
		c.spawn(async (c) => {
			got = await c.suspend(r);
		});
		batch(() => {
			r.set(0);
		});
		expect(r.is(LOADING)).toBe(false);
		await settle();
		expect(got).toBe(0);
		d.resolve(1);
		await settle();
		expect(r.get()).toBe(0);
	});

	test("a callback-form loader's later resolve is discarded after a plain write", async () => {
		let done;
		const r = resource(0, (c) => {
			c.suspend((resolve) => { done = resolve; });
		});
		expect(r.is(LOADING)).toBe(true);
		r.set(2);
		done(8);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a callback-form loader resolved synchronously settles at once", () => {
		const r = resource(0, (c) => {
			c.suspend((resolve) => resolve(4));
		});
		expect(r.get()).toBe(4);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a callback-form loader rejected synchronously fails the load", () => {
		const r = resource(0, (c) => {
			c.suspend((_, reject) => reject("bad"));
		});
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
	});

	test("refresh() while a save is in flight: the save's late answer doesn't override the load", async () => {
		const save = deferred();
		let server = 10;
		const r = resource(0, () => server);
		r.set(1, () => save.promise);
		expect(r.is(LOADING)).toBe(true);
		server = 20;
		r.refresh();
		expect(r.get()).toBe(20);
		expect(r.is(LOADING)).toBe(false);
		save.resolve(1);
		await settle();
		expect(r.get()).toBe(20);
		// and a later failed save falls back to the load, not the old save
		r.set(30, () => { throw new Error("x"); });
		expect(r.get()).toBe(20);
	});

	test("a save that fails while a newer load is in flight changes nothing", async () => {
		const save = deferred();
		const load = deferred();
		let first = true;
		const r = resource(0, () => {
			if (first) {
				first = false;
				return 0;
			}
			return load.promise;
		});
		r.set(1, () => save.promise);
		r.refresh();
		save.reject(new Error("x"));
		await settle();
		expect(r.is(ERROR)).toBe(false);
		expect(r.is(LOADING)).toBe(true);
		load.resolve(5);
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("loader: failures", () => {
	test("a failed load keeps the server's value for a failing save to fall back to", async () => {
		let fail = false;
		const r = resource(0, () => {
			if (fail) {
				throw new Error("down");
			}
			return 3;
		});
		fail = true;
		r.refresh();
		expect(r.is(ERROR)).toBe(true);
		r.set(9, () => { throw new Error("nope"); });
		expect(r.get()).toBe(3);
		expect(r.is(ERROR)).toBe(true);
	});

	test("a loader that throws a Defect keeps its identity in c.rejected()", () => {
		root((rt) => {
			const bad = rt.compute((c) => c.refuse("nope"));
			let defect;
			rt.effect((c) => { defect = c.rejected(bad); });
			expect(defect).not.toBe(null);
			const r = resource(0, () => { throw defect; });
			let seen;
			rt.effect((c) => { seen = c.rejected(r); });
			expect(seen).toBe(defect);
		});
	});

	test("a task awaiting a load that fails fails too", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		let t;
		root((rt) => {
			t = rt.task(async (c) => await c.suspend(r));
		});
		d.reject(new Error("down"));
		await settle();
		expect(t.is(ERROR)).toBe(true);
	});

	test("a refresh after a failed save clears the error even when the value is unchanged", () => {
		const r = resource(1, () => 1);
		r.set(2, () => { throw new Error("x"); });
		expect(r.is(ERROR)).toBe(true);
		let seen;
		c.effect((c) => { seen = c.rejected(r); });
		r.refresh();
		expect(r.is(ERROR)).toBe(false);
		expect(seen).toBe(null);
	});
});

describe("loader: async iterables", () => {
	test("each yield settles the value; loading ends at the first", async () => {
		const s = stream();
		const r = resource(0, () => s);
		const seen = [];
		c.effect((c) => { seen.push([c.val(r), c.pending(r)]); });
		s.push(1);
		await settle();
		expect(r.is(LOADING)).toBe(false);
		s.push(2);
		await settle();
		s.push(3);
		await settle();
		expect(seen).toEqual([[0, true], [1, false], [2, false], [3, false]]);
	});

	test("a plain write discards the next yield and closes the iterator", async () => {
		const s = stream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		r.set(10);
		s.push(2);
		await settle();
		expect(r.get()).toBe(10);
		expect(s.closed()).toBe(true);
	});

	test("refresh() replaces the stream: the old one's yields are dropped", async () => {
		const streams = [];
		const r = resource(0, () => {
			const s = stream();
			streams.push(s);
			return s;
		});
		streams[0].push(1);
		await settle();
		r.refresh();
		streams[1].push(100);
		await settle();
		streams[0].push(2);
		await settle();
		expect(r.get()).toBe(100);
		expect(streams[0].closed()).toBe(true);
	});

	test("an async generator loader works too, and its finally runs when superseded", async () => {
		let finished = false;
		const gate = deferred();
		const r = resource(0, async function* () {
			try {
				yield 1;
				await gate.promise;
				yield 2;
			} finally {
				finished = true;
			}
		});
		await settle();
		expect(r.get()).toBe(1);
		r.set(50);
		gate.resolve();
		await macro();
		expect(r.get()).toBe(50);
		expect(finished).toBe(true);
	});

	test("a stream that throws after a yield fails the load; a refresh recovers", async () => {
		let n = 0;
		const streams = [];
		const r = resource(0, () => {
			n++;
			if (n > 1) {
				return 7;
			}
			const s = stream();
			streams.push(s);
			return s;
		});
		streams[0].push(1);
		await settle();
		streams[0].fail(new Error("cut"));
		await settle();
		expect(r.is(ERROR)).toBe(true);
		r.refresh();
		expect(r.is(ERROR)).toBe(false);
		expect(r.get()).toBe(7);
	});

	test("a stream that ends without yielding keeps the value and ends loading", async () => {
		const s = stream();
		const r = resource(4, () => s);
		s.end();
		await settle();
		expect(r.get()).toBe(4);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a stream that ends with a return value settles with it", async () => {
		const s = stream();
		const r = resource(4, () => s);
		s.push(5);
		await settle();
		s.end(6);
		await settle();
		expect(r.get()).toBe(6);
	});
});

describe("saves: ordering", () => {
	test("three saves answering C, A, B: the newest sets the value and the server's", async () => {
		const r = resource(0);
		const a = deferred();
		const b = deferred();
		const cc = deferred();
		r.set(1, () => a.promise);
		r.set(2, () => b.promise);
		r.set(3, () => cc.promise);
		cc.resolve(30);
		await settle();
		expect(r.get()).toBe(30);
		expect(r.is(LOADING)).toBe(false);
		a.resolve(10);
		await settle();
		b.resolve(20);
		await settle();
		expect(r.get()).toBe(30);
		r.set(4, () => { throw new Error("x"); });
		expect(r.get()).toBe(30);
	});

	test("three saves: B succeeds, A succeeds late, C fails: falls back to B", async () => {
		const r = resource(0);
		const a = deferred();
		const b = deferred();
		const cc = deferred();
		r.set(1, () => a.promise);
		r.set(2, () => b.promise);
		r.set(3, () => cc.promise);
		b.resolve(20);
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(true);
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(3);
		cc.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(20);
		expect(r.is(ERROR)).toBe(true);
	});

	test("the newest fails first, then an older one fails: still rejected with the newest's error", async () => {
		const r = resource(0);
		const a = deferred();
		const b = deferred();
		r.set(1, () => a.promise);
		r.set(2, () => b.promise);
		const errB = new Error("b");
		b.reject(errB);
		await settle();
		let seen;
		c.effect((c) => { seen = c.rejected(r); });
		expect(r.get()).toBe(0);
		a.reject(new Error("a"));
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		expect(seen.error).toBe(errB);
	});

	test("a save superseded by a plain write: its success later doesn't move the value", async () => {
		const r = resource(0);
		const a = deferred();
		r.set(1, () => a.promise);
		r.set(2);
		expect(r.is(LOADING)).toBe(false);
		a.resolve(1);
		await settle();
		expect(r.get()).toBe(2);
		r.set(3, () => { throw new Error("x"); });
		expect(r.get()).toBe(2);
	});

	test("a save superseded by a plain write: its failure later doesn't reject", async () => {
		const r = resource(0);
		const a = deferred();
		r.set(1, () => a.promise);
		r.set(2);
		a.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a save that writes the resource plainly from its fn is superseded", async () => {
		const r = resource(0);
		const a = deferred();
		r.set(1, () => {
			r.set(7);
			return a.promise;
		});
		expect(r.get()).toBe(7);
		expect(r.is(LOADING)).toBe(false);
		a.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(7);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a sync throw while an older save is in flight rejects and ends loading", async () => {
		const r = resource(0);
		const a = deferred();
		r.set(1, () => a.promise);
		r.set(2, () => { throw new Error("x"); });
		expect(r.is(LOADING)).toBe(false);
		expect(r.is(ERROR)).toBe(true);
		expect(r.get()).toBe(0);
	});

	test("version() in a save is the save's activation, even after newer writes", async () => {
		const r = resource(0);
		let ctx;
		const a = deferred();
		r.set(1, (c) => {
			ctx = c;
			return a.promise;
		});
		const v = ctx.version();
		r.set(2);
		r.set(3);
		expect(ctx.version()).toBe(v);
		expect(r.version()).toBeGreaterThan(v);
	});
});

describe("saves: readers", () => {
	test("an optimistic async save: readers see [opt, loading] once, then the settle", async () => {
		const r = resource(0);
		const seen = [];
		c.effect((c) => { seen.push([c.val(r), c.pending(r)]); });
		const d = deferred();
		r.set(1, () => d.promise);
		d.resolve(2);
		await settle();
		expect(seen).toEqual([[0, false], [1, true], [2, false]]);
	});

	test("a save-only async write: readers see the current value loading, then the settle", async () => {
		const r = resource(0);
		const seen = [];
		c.effect((c) => { seen.push([c.val(r), c.pending(r)]); });
		const d = deferred();
		r.set(() => d.promise);
		d.resolve(5);
		await settle();
		expect(seen).toEqual([[0, false], [0, true], [5, false]]);
	});

	test("a reader of c.pending(r) alone is told when a save starts and settles to an equal value", async () => {
		const r = resource(0);
		const seen = [];
		c.effect((c) => { seen.push(c.pending(r)); });
		const d = deferred();
		r.set(() => d.promise);
		d.resolve(0);
		await settle();
		expect(seen).toEqual([false, true, false]);
	});

	test("a reader of c.rejected(r) alone sees a failed save and its clearing", async () => {
		const r = resource(0);
		const seen = [];
		c.effect((c) => { seen.push(c.rejected(r) === null ? "ok" : "err"); });
		r.set(1, () => { throw new Error("x"); });
		r.set(0);
		expect(seen).toEqual(["ok", "err", "ok"]);
	});

	test("a sync save that confirms the optimistic value runs readers once", () => {
		const r = resource(0);
		let runs = 0;
		c.effect((c) => { c.val(r); runs++; });
		r.set(1, () => {});
		expect(r.get()).toBe(1);
		expect(runs).toBe(2);
	});

	test("a spawn awaiting a save resumes with the settled value", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		let got = "none";
		c.spawn(async (c) => { got = await c.suspend(r); });
		d.resolve(2);
		await settle();
		expect(got).toBe(2);
	});

	test("a spawn awaiting a save that a plain write supersedes resumes with the written value", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		let got = "none";
		c.spawn(async (c) => { got = await c.suspend(r); });
		r.set(6);
		await settle();
		expect(got).toBe(6);
	});

	test("a spawn suspending on a rejected resource gets the fallback value", async () => {
		const r = resource(0);
		r.set(1, () => { throw new Error("x"); });
		let got = "none";
		let threw = false;
		c.spawn(async (c) => {
			try {
				got = await c.suspend(r);
			} catch (e) {
				threw = true;
			}
		});
		await settle();
		expect(threw).toBe(false);
		expect(got).toBe(0);
	});

	test("a compute reading a rejected resource with c.val doesn't fail", () => {
		const r = resource(0);
		r.set(1, () => { throw new Error("x"); });
		let t;
		root((rt) => {
			t = rt.compute((c) => c.val(r) + 1);
		});
		expect(t.get()).toBe(1);
		expect(t.is(ERROR)).toBe(false);
	});
});

describe("saves: callback form", () => {
	test("resolve called twice: the first wins", async () => {
		const r = resource(0);
		let done;
		r.set(1, (c) => {
			c.suspend((resolve) => { done = resolve; });
		});
		done(5);
		done(6);
		await settle();
		expect(r.get()).toBe(5);
	});

	test("reject after resolve is ignored", async () => {
		const r = resource(0);
		let res;
		let rej;
		r.set(1, (c) => {
			c.suspend((resolve, reject) => { res = resolve; rej = reject; });
		});
		res(5);
		rej(new Error("x"));
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a reject later falls back to the server's value", async () => {
		const r = resource(0);
		let rej;
		r.set(1, (c) => {
			c.suspend((_, reject) => { rej = reject; });
		});
		expect(r.is(LOADING)).toBe(true);
		rej(new Error("x"));
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a resolve called from inside another node's run is applied after it", async () => {
		const r = resource(0);
		let done;
		r.set(1, (c) => {
			c.suspend((resolve) => { done = resolve; });
		});
		const s = signal(0);
		const seen = [];
		root((rt) => {
			rt.effect(s, (v) => {
				if (v === 1) {
					done(9);
					seen.push(r.get());
				}
			});
		});
		c.set(s, 1);
		expect(seen).toEqual([1]);
		expect(r.get()).toBe(9);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a save-only callback resolving with nothing confirms the current value", async () => {
		const r = resource(3);
		let done;
		r.set((c) => {
			c.suspend((resolve) => { done = resolve; });
		});
		done();
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("c.suspend(promise) inside a save is returned as it is", async () => {
		const r = resource(0);
		const p = Promise.resolve(1);
		let got;
		r.set(1, (c) => {
			got = c.suspend(p);
			return got;
		});
		expect(got).toBe(p);
		await settle();
		expect(r.get()).toBe(1);
	});

	test("a save's await still continues after a newer write (runs to completion)", async () => {
		const r = resource(0);
		const d = deferred();
		let after = false;
		r.set(1, async (c) => {
			await c.suspend(d.promise);
			after = true;
		});
		r.set(2);
		d.resolve();
		await settle();
		expect(after).toBe(true);
		expect(r.get()).toBe(2);
	});
});

describe("writes in batch and flush", () => {
	test("two saves in one batch: readers run once after it, and the second sets the value", async () => {
		const r = resource(0);
		const seen = [];
		c.effect((c) => { seen.push([c.val(r), c.pending(r)]); });
		const a = deferred();
		const b = deferred();
		batch(() => {
			r.set(1, () => a.promise);
			r.set(2, () => b.promise);
		});
		expect(seen).toEqual([[0, false], [2, true]]);
		b.resolve(20);
		await settle();
		a.resolve(10);
		await settle();
		expect(r.get()).toBe(20);
	});

	test("a save then a plain write in one batch: not loading after, the save's answer ignored", async () => {
		const r = resource(0);
		const a = deferred();
		batch(() => {
			r.set(1, () => a.promise);
			r.set(5);
		});
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
		a.resolve(1);
		await settle();
		expect(r.get()).toBe(5);
	});

	test("a plain write then a save-only write in one batch: the save sees the written value", () => {
		const r = resource(0);
		let cur;
		batch(() => {
			r.set(5);
			r.set((c, current) => { cur = current; });
		});
		expect(cur).toBe(5);
		expect(r.get()).toBe(5);
	});

	test("a sync-throwing save in a batch reverts and reports", () => {
		const r = resource(0);
		let seen;
		c.effect((c) => { seen = [c.val(r), c.rejected(r) !== null]; });
		batch(() => {
			r.set(1, () => { throw new Error("x"); });
		});
		expect(r.get()).toBe(0);
		expect(seen).toEqual([0, true]);
	});

	test("a plain write from an effect supersedes a load in flight", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const s = signal(0);
		root((rt) => {
			rt.effect(s, (v) => {
				if (v) {
					r.set(v);
				}
			});
		});
		c.set(s, 4);
		expect(r.get()).toBe(4);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(9);
		await settle();
		expect(r.get()).toBe(4);
	});

	test("refresh() from inside an effect runs the loader after the flush", () => {
		let runs = 0;
		const r = resource(0, () => ++runs);
		const s = signal(0);
		root((rt) => {
			rt.effect(s, (v) => {
				if (v) {
					r.refresh();
					expect(runs).toBe(1);
				}
			});
		});
		c.set(s, 1);
		expect(runs).toBe(2);
		expect(r.get()).toBe(2);
	});
});

describe("contextual writes", () => {
	test("c.set(r, v, fn): the writer is re-run by the save starting, and by its settle", async () => {
		const r = resource(0);
		const go = signal(false);
		const d = deferred();
		const seen = [];
		let wrote = false;
		root((rt) => {
			rt.effect((c) => {
				const g = c.val(go);
				seen.push([c.val(r), c.pending(r)]);
				if (g && !wrote) {
					wrote = true;
					c.set(r, 1, () => d.promise);
				}
			});
		});
		c.set(go, true);
		/** Changed 2026-11-23 (snapshot): no write guard, the writer re-runs on its own optimistic write. */
		expect(seen).toEqual([[0, false], [0, false], [1, true]]);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(2);
		await settle();
		expect(seen[seen.length - 1]).toEqual([2, false]);
	});

	test("c.set(r, v) plain from an effect while loading settles it; other readers see it", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const go = signal(false);
		const other = [];
		root((rt) => {
			rt.effect(go, (g, c) => {
				if (g) {
					c.set(r, 3);
				}
			});
			rt.effect((c) => { other.push([c.val(r), c.pending(r)]); });
		});
		c.set(go, true);
		expect(r.is(LOADING)).toBe(false);
		expect(other[other.length - 1]).toEqual([3, false]);
		d.resolve(9);
		await settle();
		expect(r.get()).toBe(3);
	});

	test("c.set(r, v, fn) after an await (at idle) starts a save", async () => {
		const r = resource(0);
		const d = deferred();
		c.spawn(async (c) => {
			await c.suspend(tick());
			c.set(r, 1, () => d.promise);
		});
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		d.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
	});
});

describe("DEFER", () => {
	test("a failed save before the first refresh falls back to the seed", () => {
		let loads = 0;
		const r = resource(5, () => { loads++; return 1; }, DEFER);
		r.set(6, () => { throw new Error("x"); });
		expect(r.get()).toBe(5);
		expect(loads).toBe(0);
	});

	test("reading a deferred resource doesn't load it, and it isn't pending", () => {
		let loads = 0;
		const r = resource(5, () => { loads++; return 1; }, DEFER);
		let p;
		c.effect((c) => { c.val(r); p = c.pending(r); });
		expect(p).toBe(false);
		expect(loads).toBe(0);
	});
});

describeSrc("disposal and waiter leaks", () => {
	test("a disposed spawn waiting on a loading resource is not resumed, and is unlisted", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		let resumed = false;
		const rt = root((rt) => {
			rt.spawn(async (c) => {
				await c.suspend(r);
				resumed = true;
			});
		});
		rt.dispose();
		expect(r._chan === null || r._chan._waiters === null).toBe(true);
		d.resolve(1);
		await settle();
		expect(resumed).toBe(false);
	});

	test("a spawn re-run while waiting on a resource keeps one waiter", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const s = signal(0);
		let resumes = 0;
		root((rt) => {
			rt.spawn(async (c) => {
				c.val(s);
				await c.suspend(r);
				resumes++;
			});
		});
		c.set(s, 1);
		c.set(s, 2);
		c.set(s, 3);
		expect(r._chan._waiters.length).toBe(3);
		d.resolve(1);
		await settle();
		expect(resumes).toBe(1);
	});

	test("a disposed effect reading a resource isn't run when a save settles", async () => {
		const r = resource(0);
		let runs = 0;
		const rt = root((rt) => {
			rt.effect((c) => { c.val(r); runs++; });
		});
		const d = deferred();
		r.set(1, () => d.promise);
		const before = runs;
		rt.dispose();
		d.resolve(2);
		await settle();
		expect(runs).toBe(before);
		expect(r._sub1).toBe(null);
	});
});

function isDefect(v) {
	return v !== null && typeof v === "object" && v.constructor && v.constructor.name === "Defect";
}

describe("failed load: the Defect never reaches a reader as a value", () => {
	// README 437: "A load that fails is an error: the value is the Defect, and
	// reading it throws. The server's value is kept, and the next successful
	// load, save or write replaces the error." A refresh in flight has not
	// succeeded yet, so a reader must not receive the Defect as a plain value.
	test("while a refresh after a failed load is in flight", () => {
		let n = 0;
		const r = resource(1, () => {
			n++;
			if (n === 1) {
				throw new Error("down");
			}
			return new Promise(() => {});
		});
		const seen = [];
		c.effect((c) => {
			try {
				seen.push(c.val(r));
			} catch (e) {
				seen.push("threw");
			}
		});
		r.refresh();
		expect(seen.some(isDefect)).toBe(false);
	});

	// README 437, as above, and README 427: "r.set(fn), a save, runs fn(c,
	// current) with no optimistic value: the current value stays visible until
	// it settles." The current value after a failed load is an error; while
	// the save is in flight a reader must not get the Defect as a value.
	test("while a save-only write after a failed load is in flight", () => {
		const r = resource(1, () => { throw new Error("down"); });
		const seen = [];
		c.effect((c) => {
			try {
				seen.push(c.val(r));
			} catch (e) {
				seen.push("threw");
			}
		});
		r.set(() => new Promise(() => {}));
		expect(seen.some(isDefect)).toBe(false);
	});

	// README 437: a failed load keeps the server's value; an empty stream is a
	// load that delivered nothing. Engine comment on resolveIterator: "if it
	// never yielded, it settles to its current value (the seed or previous)",
	// and startValue(): "after a failed load, the value is the Defect, and the
	// server's value stands in for it". Settling on the Defect as a non-error
	// value leaves a Defect readable as data with is(ERROR) false.
	test("after a stream that ends without yielding, following a failed load", async () => {
		let n = 0;
		const s = stream();
		const r = resource(1, () => {
			n++;
			if (n === 1) {
				throw new Error("down");
			}
			return s;
		});
		r.refresh();
		s.end();
		await settle();
		expect(r.is(LOADING)).toBe(false);
		const v = r.is(ERROR) ? "error" : r.get();
		expect(isDefect(v)).toBe(false);
	});
});

describe("loader: more supersession", () => {
	// README 441: "A plain write ... discards what a load in flight produces
	// later". The loader's return value is produced after the write it made.
	test("a sync loader that writes, then returns a value: the write wins", () => {
		let r;
		r = resource(0, () => {
			r.set(5);
			return 9;
		}, DEFER);
		r.refresh();
		expect(r.get()).toBe(5);
	});

	test("a stream load mid-way, then a failed save: falls back to the last yield", async () => {
		const s = stream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		s.push(2);
		await settle();
		r.set(3, () => { throw new Error("x"); });
		expect(r.get()).toBe(2);
		expect(s.closed()).toBe(false);
		s.push(4);
		await settle();
		expect(r.get()).toBe(2);
		expect(s.closed()).toBe(true);
	});

	test("a new save clears a failed save's error at once, while loading", () => {
		const r = resource(0, (c, cur) => (cur === 0 ? 0 : new Promise(() => {})));
		r.set(1, () => { throw new Error("x"); });
		expect(r.is(ERROR)).toBe(true);
		r.set(2, () => { throw new Error("y"); });
		const seen = [];
		c.effect((c) => { seen.push([c.rejected(r) === null, c.pending(r)]); });
		r.set(() => new Promise(() => {}));
		expect(seen[seen.length - 1]).toEqual([true, true]);
	});

	test("a spawn waiting on a load resumes with a sync save's value", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		let got = "none";
		c.spawn(async (c) => { got = await c.suspend(r); });
		r.set(() => 7);
		await settle();
		expect(got).toBe(7);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a spawn waiting on a stream resumes at the first yield", async () => {
		const s = stream();
		const r = resource(0, () => s);
		let got = "none";
		c.spawn(async (c) => { got = await c.suspend(r); });
		s.push(1);
		await settle();
		expect(got).toBe(1);
	});
});

describe("waiting through callbacks and arrays", () => {
	// README 435: "Nodes waiting on it resume with that value."
	test("c.suspend(r, onResolve, onReject) on a save that fails calls onResolve with the fallback", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		let t;
		root((rt) => {
			t = rt.task((c) => c.suspend(r, (v) => "ok:" + v, (e) => "err"));
		});
		d.reject(new Error("x"));
		await settle();
		expect(t.get()).toBe("ok:0");
	});

	test("c.suspend(r, onResolve) on an already rejected resource gets the fallback", () => {
		const r = resource(0);
		r.set(1, () => { throw new Error("x"); });
		let t;
		root((rt) => {
			t = rt.task((c) => c.suspend(r, (v) => "ok:" + v, (e) => "err"));
		});
		expect(t.get()).toBe("ok:0");
	});

	test("an array await with a rejected resource returns its fallback", async () => {
		const r = resource(0);
		r.set(1, () => { throw new Error("x"); });
		const d = deferred();
		const r2 = resource(10);
		r2.set(11, () => d.promise);
		let got;
		c.spawn(async (c) => { got = await c.suspend([r, r2]); });
		d.resolve(12);
		await settle();
		expect(got).toEqual([0, 12]);
	});

	test("a task awaiting a save that fails resumes with the fallback", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => d.promise);
		let t;
		root((rt) => {
			t = rt.task(async (c) => (await c.suspend(r)) + 100);
		});
		d.reject(new Error("x"));
		await settle();
		expect(t.get()).toBe(100);
		expect(t.is(ERROR)).toBe(false);
	});

	test("c.pending([r1, r2]) is true while either loads", async () => {
		const r1 = resource(0);
		const r2 = resource(0);
		const seen = [];
		c.effect((c) => { seen.push(c.pending([r1, r2])); });
		const d = deferred();
		r2.set(1, () => d.promise);
		d.resolve(1);
		await settle();
		expect(seen).toEqual([false, true, false]);
	});
});

describe("a resource created inside a root", () => {
	test("a plain write in the same root fn supersedes the queued async load", async () => {
		const d = deferred();
		let r;
		root(() => {
			r = resource(0, () => d.promise);
			r.set(5);
		});
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(9);
		await settle();
		expect(r.get()).toBe(5);
	});

	test("a save in the same root fn runs after the queued load", async () => {
		const d = deferred();
		let r;
		root(() => {
			r = resource(0, () => 1);
			r.set(() => d.promise);
		});
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
	});
});

describe("failed load: updaters start from the server's value", () => {
	// README 437: after a failed load "the server's value is kept"; the engine's
	// startValue() comment: "What a resource holds as its value for a load or a
	// save to start from: after a failed load, the value is the Defect, and the
	// server's value stands in for it." The save-only form already gets the
	// server's value (test/resource-server.test.js, "after a failed load, a save
	// that returns nothing confirms the server's value"); the optimistic
	// updater of r.set(updater, fn), typed (prev: T) => T, gets the Defect.
	test("r.set(prev => next, fn) after a failed load", async () => {
		const r = resource(1, () => { throw new Error("down"); });
		let prev;
		r.set((p) => { prev = p; return 2; }, async () => {});
		expect(isDefect(prev)).toBe(false);
		expect(prev).toBe(1);
	});
});

describe("writes from readers during a settle", () => {
	test("a reader that starts a new save when the last one settles", async () => {
		const r = resource(0);
		const d1 = deferred();
		const d2 = deferred();
		let started = false;
		root((rt) => {
			rt.effect((c) => {
				const v = c.val(r);
				if (v === 1 && !c.pending(r) && !started) {
					started = true;
					r.set(2, () => d2.promise);
				}
			});
		});
		r.set(1, () => d1.promise);
		d1.resolve(1);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
		d2.resolve(3);
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("two batched plain writes ending on the original value still end loading", async () => {
		const d = deferred();
		const r = resource(0, () => d.promise);
		const seen = [];
		c.effect((c) => { seen.push([c.val(r), c.pending(r)]); });
		batch(() => {
			r.set(5);
			r.set(0);
		});
		expect(r.is(LOADING)).toBe(false);
		expect(seen[seen.length - 1]).toEqual([0, false]);
	});
});

describeSrc("more ordering and notification", () => {
	test("save A, plain write, save B; A answers late, B fails: falls back to the write", async () => {
		const r = resource(0);
		const a = deferred();
		const b = deferred();
		r.set(1, () => a.promise);
		r.set(5);
		r.set(6, () => b.promise);
		a.resolve(1);
		await settle();
		expect(r.get()).toBe(6);
		b.reject(new Error("x"));
		await settle();
		expect(r.get()).toBe(5);
	});

	test("refresh() while already loading doesn't tell readers twice", async () => {
		const r = resource(0, () => new Promise(() => {}));
		let runs = 0;
		c.effect((c) => { c.pending(r); runs++; });
		r.refresh();
		r.refresh();
		expect(runs).toBe(1);
	});

	test("refresh() in a batch: readers see the load start once the batch ends", () => {
		const r = resource(0, (c, cur) => (cur === 0 ? 1 : new Promise(() => {})));
		const seen = [];
		c.effect((c) => { seen.push(c.pending(r)); });
		batch(() => {
			r.refresh();
		});
		expect(seen).toEqual([false, true]);
	});

	test("a waiter resumed by a plain write leaves no waiter behind", async () => {
		const r = resource(0, () => new Promise(() => {}));
		let got;
		c.spawn(async (c) => { got = await c.suspend(r); });
		expect(r._chan._waiters.length).toBe(3);
		r.set(1);
		await settle();
		expect(got).toBe(1);
		expect(r._chan._waiters).toBe(null);
	});

	test("a disposed task waiting on a resource is unlisted", () => {
		const r = resource(0, () => new Promise(() => {}));
		const rt = root((rt) => {
			rt.task(async (c) => await c.suspend(r));
		});
		expect(r._chan._waiters.length).toBe(3);
		rt.dispose();
		expect(r._chan._waiters).toBe(null);
	});
});

describe("loader: plain writes made during the loader (more)", () => {
	// README 441, as above: a sync throw after the loader's own write is
	// produced after that write, so it is dropped as a later result would be.
	test("a loader that writes, then throws: the write wins, no error", () => {
		let r;
		r = resource(0, () => {
			r.set(5);
			throw new Error("late");
		}, DEFER);
		r.refresh();
		expect(r.is(ERROR)).toBe(false);
		expect(r.get()).toBe(5);
	});

	// The superseded promise still gets handlers, so its rejection is
	// dropped rather than left unhandled, as a superseded load's is.
	test("a loader that writes, then returns a promise that rejects: the write wins", async () => {
		const d = deferred();
		let r;
		r = resource(0, () => {
			r.set(5);
			return d.promise;
		}, DEFER);
		r.refresh();
		d.reject(new Error("late"));
		await settle();
		expect(r.is(ERROR)).toBe(false);
		expect(r.is(LOADING)).toBe(false);
		expect(r.get()).toBe(5);
	});
});

describe("failed load: updaters start from the server's value (more)", () => {
	// Same rule as r.set(prev => next, fn): after a failed load, the updater
	// of a contextual plain write gets the server's value, not the Defect.
	test("c.set(r, prev => next) from an effect after a failed load", () => {
		const r = resource(1, () => { throw new Error("down"); });
		const go = signal(false);
		let prev;
		root((rt) => {
			rt.effect(go, (g, c) => {
				if (g) {
					c.set(r, (p) => { prev = p; return p + 1; });
				}
			});
		});
		c.set(go, true);
		expect(isDefect(prev)).toBe(false);
		expect(prev).toBe(1);
		expect(r.is(ERROR)).toBe(false);
		expect(r.get()).toBe(2);
	});

	test("c.set(r, prev => next, fn) from an effect after a failed load", () => {
		const r = resource(1, () => { throw new Error("down"); });
		const go = signal(false);
		let prev;
		root((rt) => {
			rt.effect(go, (g, c) => {
				if (g) {
					c.set(r, (p) => { prev = p; return p + 1; }, () => new Promise(() => {}));
				}
			});
		});
		c.set(go, true);
		expect(isDefect(prev)).toBe(false);
		expect(prev).toBe(1);
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
	});

	test("r.set(prev => next, fn) in a batch after a failed load", () => {
		const r = resource(1, () => { throw new Error("down"); });
		let prev;
		batch(() => {
			r.set((p) => { prev = p; return p + 1; }, () => new Promise(() => {}));
		});
		expect(isDefect(prev)).toBe(false);
		expect(prev).toBe(1);
		expect(r.get()).toBe(2);
	});

	test("c.set(r, prev => next) at idle (after an await) after a failed load", async () => {
		const r = resource(1, () => { throw new Error("down"); });
		let prev;
		c.spawn(async (c) => {
			await c.suspend(tick());
			c.set(r, (p) => { prev = p; return p + 1; });
		});
		await settle();
		expect(isDefect(prev)).toBe(false);
		expect(r.get()).toBe(2);
	});
});

describe("failed task: the Defect never reaches a reader as a value", () => {
	// README 482: "Readers of a task run when it starts loading again, while
	// it keeps its old value". README 1009: "A reader of a failed compute
	// either checks it, with c.rejected(x) ... or passes it on, with c.val(x),
	// which throws the same Defect." While a failed task reloads, its old
	// state is the failure; a reader must not get the Defect as a plain value.
	test("while a task that failed reloads", () => {
		const s = signal(0);
		let t;
		root((rt) => {
			t = rt.task((c) => {
				if (c.val(s) === 0) {
					throw new Error("down");
				}
				return new Promise(() => {});
			});
		});
		const seen = [];
		c.effect((c) => {
			try {
				seen.push(c.val(t));
			} catch (e) {
				seen.push("threw");
			}
		});
		expect(seen).toEqual(["threw"]);
		c.set(s, 1);
		expect(t.is(LOADING)).toBe(true);
		expect(seen.some(isDefect)).toBe(false);
	});
});

/**
 * DOCUMENTS CURRENT BEHAVIOR (discussion item 4a): save semantics when a
 * save fails. Types (Resource.set(fn)): "If it fails, the value is kept".
 * README 435: "When the newest save fails, the value falls back to the
 * server's value". These tests pin what the engine does today.
 */
describe("documents current behavior: failed saves", () => {
	test("save-only fails alone: value == server's value, so kept and fallback agree", async () => {
		const r = resource(0);
		r.set(5);
		r.set(async () => { throw new Error("x"); });
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(ERROR)).toBe(true);
	});

	test("save-only fails while an optimistic save is in flight: value drops from 1 to the server's 0", async () => {
		const r = resource(0);
		const a = deferred();
		r.set(1, () => a.promise);
		const b = deferred();
		r.set(() => b.promise);
		expect(r.get()).toBe(1);
		b.reject(new Error("x"));
		await settle();
		/** not "kept": the save-only failure reverts the optimistic 1 */
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		/** the older optimistic save then succeeds: adopted, error cleared */
		a.resolve(1);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(false);
	});

	test("optimistic save fails: falls back to the server's value", async () => {
		const r = resource(0);
		r.set(1, async () => { throw new Error("x"); });
		expect(r.get()).toBe(1);
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
	});

	test("an older save succeeds after a newer failed save: adopted, error cleared", async () => {
		const r = resource(0);
		const a = deferred();
		r.set(1, () => a.promise);
		r.set(2, async () => { throw new Error("x"); });
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		a.resolve(1);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(false);
	});

	test("an older save succeeds after a newer failed LOAD: adopted, the load's error is cleared", async () => {
		let fail = false;
		const r = resource(0, () => {
			if (fail) {
				throw new Error("down");
			}
			return 0;
		});
		const a = deferred();
		r.set(1, () => a.promise);
		fail = true;
		r.refresh();
		expect(r.is(ERROR)).toBe(true);
		expect(isDefect(r.get())).toBe(true);
		a.resolve(1);
		await settle();
		expect(r.is(ERROR)).toBe(false);
		expect(r.get()).toBe(1);
	});
});

/**
 * DOCUMENTS CURRENT BEHAVIOR (discussion item 4b): what `undefined` from a
 * loader or a save means.
 */
/**
 * Decided 2026-11-19: a load or a save that gives nothing keeps the value it
 * started from, in every form. Only r.set(void 0) writes undefined.
 */
describe("undefined from loaders and saves keeps the value", () => {
	test("a sync loader returning nothing keeps the value", () => {
		let n = 0;
		const r = resource(1, () => (++n === 1 ? 7 : void 0));
		expect(r.get()).toBe(7);
		r.refresh();
		expect(r.get()).toBe(7);
	});

	test("an async loader resolving undefined keeps the value", async () => {
		let n = 0;
		const r = resource(1, () => (++n === 1 ? 7 : Promise.resolve(void 0)));
		expect(r.get()).toBe(7);
		r.refresh();
		await settle();
		expect(r.get()).toBe(7);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a callback loader resolving undefined (sync or later) keeps the value", async () => {
		let n = 0;
		let later;
		const r = resource(1, (c) => {
			n++;
			if (n === 1) {
				return 7;
			}
			c.suspend((res) => {
				if (n === 2) {
					res(void 0);
				} else {
					later = res;
				}
			});
		});
		r.refresh();
		expect(r.get()).toBe(7);
		r.set(8);
		r.refresh();
		later(void 0);
		await settle();
		expect(r.get()).toBe(8);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a stream ending with no return value, or yielding undefined, keeps the value", async () => {
		const s1 = stream();
		const r = resource(1, () => s1);
		s1.end();
		await settle();
		expect(r.get()).toBe(1);
		const s2 = stream();
		const r2 = resource(1, () => s2);
		s2.push(void 0);
		await settle();
		expect(r2.get()).toBe(1);
	});

	test("a save returning nothing confirms the optimistic value, sync and async", async () => {
		const r = resource(0);
		r.set(1, () => {});
		expect(r.get()).toBe(1);
		r.set(2, () => Promise.resolve(void 0));
		await settle();
		expect(r.get()).toBe(2);
		/** both confirmed it: a failing save now falls back to 2 */
		r.set(3, async () => { throw new Error("x"); });
		await settle();
		expect(r.get()).toBe(2);
	});

	test("a plain write of undefined still writes it", () => {
		const r = resource(1, () => Promise.resolve(void 0));
		r.set(void 0);
		expect(r.get()).toBe(void 0);
	});

	test("a save-only callback resolving undefined confirms the current value", async () => {
		const r = resource(4);
		r.set((c) => { c.suspend((res) => setTimeout(() => res(void 0), 0)); });
		await macro();
		await settle();
		expect(r.get()).toBe(4);
		expect(r.is(LOADING)).toBe(false);
	});
});

/**
 * DOCUMENTS CURRENT BEHAVIOR (discussion item 4c): a server correction to
 * a contextual save reaches the writer only if it comes asynchronously.
 */
describe("documents current behavior: contextual save corrections", () => {
	test("c.set(r, v, fn) whose save corrects synchronously re-runs the writer", () => {
		const r = resource(0);
		const go = signal(false);
		const seen = [];
		root((rt) => {
			rt.effect((c) => {
				const g = c.val(go);
				seen.push(c.val(r));
				if (g && seen.length === 2) {
					c.set(r, 1, () => 2);
				}
			});
		});
		c.set(go, true);
		expect(r.get()).toBe(2);
		/** Changed 2026-11-23 (snapshot): no write guard, the writer re-runs and sees the correction. */
		expect(seen).toEqual([0, 0, 2]);
	});

	test("c.set(r, v, fn) whose save corrects asynchronously re-runs the writer", async () => {
		const r = resource(0);
		const go = signal(false);
		const seen = [];
		root((rt) => {
			rt.effect((c) => {
				const g = c.val(go);
				seen.push(c.val(r));
				if (g && seen.length === 2) {
					c.set(r, 1, async () => 2);
				}
			});
		});
		c.set(go, true);
		await settle();
		expect(r.get()).toBe(2);
		/** Changed 2026-11-23 (snapshot): no write guard, the writer re-runs on its own optimistic write too. */
		expect(seen).toEqual([0, 0, 1, 2]);
	});
});

describe("failed task: the Defect never reaches a reader as a value (more)", () => {
	// As for a resource: an empty stream settles to the value the task has;
	// after a failure that must not be the Defect, settled as a non-error.
	test("after a stream that ends without yielding, following a failure", async () => {
		const s = signal(0);
		const st = stream();
		let t;
		root((rt) => {
			t = rt.task((c) => {
				if (c.val(s) === 0) {
					throw new Error("down");
				}
				return st;
			});
		});
		const seen = [];
		c.effect((c) => {
			try {
				seen.push(c.val(t));
			} catch (e) {
				seen.push("threw");
			}
		});
		c.set(s, 1);
		st.end();
		await settle();
		expect(t.is(LOADING)).toBe(false);
		const v = t.is(ERROR) ? "error" : t.get();
		expect(isDefect(v)).toBe(false);
		expect(seen.some(isDefect)).toBe(false);
	});

	test("a callback-form task reloading after a failure", () => {
		const s = signal(0);
		let t;
		root((rt) => {
			t = rt.task((c) => {
				if (c.val(s) === 0) {
					throw new Error("down");
				}
				c.suspend(() => {});
			});
		});
		const seen = [];
		c.effect((c) => {
			try {
				seen.push(c.val(t));
			} catch (e) {
				seen.push("threw");
			}
		});
		c.set(s, 1);
		expect(t.is(LOADING)).toBe(true);
		expect(seen.some(isDefect)).toBe(false);
	});
});
