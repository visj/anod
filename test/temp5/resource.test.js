import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR, DEFER, PANIC } from "#anod";

const tick = () => Promise.resolve();
const settle = async () => {
	for (let i = 0; i < 10; i++) {
		await tick();
	}
};

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** An async iterable whose next() answers are handed out by the test. */
function manualStream() {
	const pending = [];
	const s = {
		closed: false,
		requested: 0,
		push(value) {
			pending.shift().resolve({ value, done: false });
		},
		end(value) {
			pending.shift().resolve({ value, done: true });
		},
		fail(err) {
			pending.shift().reject(err);
		},
		[Symbol.asyncIterator]() {
			return {
				next() {
					s.requested++;
					const d = deferred();
					pending.push(d);
					return d.promise;
				},
				return() {
					s.closed = true;
					return Promise.resolve({ value: void 0, done: true });
				}
			};
		}
	};
	return s;
}

/** A loader whose every call is handed a fresh deferred the test settles. */
function manualLoader() {
	const calls = [];
	const loader = (c, prev) => {
		const d = deferred();
		const call = { d, prev, ctrl: c.controller(), version: c.version() };
		calls.push(call);
		return d.promise;
	};
	return { loader, calls };
}

/** A save fn that hands the test a deferred per call. */
function manualSaver() {
	const calls = [];
	const fn = (c, prev) => {
		const d = deferred();
		calls.push({ d, prev, version: c.version() });
		return d.promise;
	};
	return { fn, calls };
}

describe("creation and the loader", () => {
	/** BUG (CONFIRMED): a resource created inside a running node is not loading at creation: its loader is queued until the run ends. README: "A loader runs at creation, as a task's fn does." Cause: load() calls schedule(node, null, runLoad) when !IDLE, so the loader only starts in the drain after the creating run. */
	test("a resource created inside an effect is loading at once, as a task is", () => {
		let loading;
		let taskLoading;
		root((c) => {
			c.effect((c) => {
				const r = resource(0, () => deferred().promise);
				const t = c.task(() => deferred().promise);
				loading = r.is(LOADING);
				taskLoading = t.is(LOADING);
			});
		});
		expect(taskLoading).toBe(true);
		expect(loading).toBe(true);
	});

	/** BUG (CONFIRMED): an effect that creates a resource and reads it re-runs forever (until "Cycle detected"), each run creating a new resource. README: "A loader runs at creation, as a task's fn does." Cause: load() queues runLoad while busy, so the effect reads the idle seed and subscribes; the queued runLoad's startLoading() then notifies the effect, which re-runs and creates a new resource whose load is queued again. */
	test("an effect that creates a resource and reads it runs once until the load settles", () => {
		let runs = 0;
		root((c) => {
			c.effect((c) => {
				runs++;
				if (runs > 10) {
					return;
				}
				const r = resource(0, () => deferred().promise);
				c.val(r);
			});
		});
		expect(runs).toBe(1);
	});

	/** BUG (CONFIRMED): a spawn that creates a resource and awaits it never gets the loaded value; the engine loops until "Cycle detected". README: "A loader runs at creation, as a task's fn does." Cause: same as above (load() queued while busy): c.suspend(r) sees an idle resource, returns the seed and subscribes, and the queued load's start re-runs the spawn, which creates another resource. */
	test("a spawn that creates a resource and awaits it gets the loaded value", async () => {
		const got = [];
		let error = null;
		try {
			root((c) => {
				c.spawn(async (c) => {
					const r = resource(0, async () => {
						await tick();
						return 5;
					});
					got.push(await c.suspend(r));
				});
			});
		} catch (err) {
			error = err;
		}
		await settle();
		expect(error).toBe(null);
		expect(got).toEqual([5]);
	});

	test("control: a resource created at idle is loading at once and settles", async () => {
		const r = resource(0, async () => {
			await tick();
			return 5;
		});
		expect(r.is(LOADING)).toBe(true);
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("control: a resource created in root()'s fn is loading at once", () => {
		let loading;
		root(() => {
			const r = resource(0, () => deferred().promise);
			loading = r.is(LOADING);
		});
		expect(loading).toBe(true);
	});

	test("a sync loader settles at once; returning nothing keeps the seed", () => {
		const a = resource(1, () => 7);
		const b = resource(1, () => {});
		expect(a.get()).toBe(7);
		expect(a.is(LOADING)).toBe(false);
		expect(b.get()).toBe(1);
		expect(b.is(LOADING)).toBe(false);
	});

	test("a DEFER resource: the seed is the server's value, a failed save falls back to it", async () => {
		let loads = 0;
		const r = resource(3, () => {
			loads++;
			return 9;
		}, DEFER);
		expect(loads).toBe(0);
		r.set(4, async () => {
			await tick();
			throw "no";
		});
		expect(r.get()).toBe(4);
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(ERROR)).toBe(true);
		r.refresh();
		expect(loads).toBe(1);
		expect(r.get()).toBe(9);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a loader that throws: the value is a Defect, c.val throws it, c.rejected returns it", () => {
		const r = resource(1, () => {
			throw "bad";
		});
		expect(r.is(ERROR)).toBe(true);
		let seen;
		let threw;
		root((c) => {
			c.effect((c) => {
				seen = c.rejected(r);
				try {
					c.val(r);
				} catch (e) {
					threw = e;
				}
			});
		});
		expect(seen.error).toBe("bad");
		expect(seen.type).toBe(PANIC);
		expect(threw).toBe(seen);
	});
});

describe("last write wins between loads", () => {
	test("two refreshes, the first answering last: the second wins and the first's controller is aborted", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		r.refresh();
		expect(calls.length).toBe(2);
		expect(calls[0].ctrl.signal.aborted).toBe(true);
		calls[1].d.resolve(2);
		await settle();
		expect(r.get()).toBe(2);
		calls[0].d.resolve(1);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a plain write supersedes a load: late result dropped, controller aborted, loading ends", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		const runs = [];
		root((c) => {
			c.effect((c) => {
				runs.push([c.val(r), c.pending(r)]);
			});
		});
		r.set(5);
		expect(calls[0].ctrl.signal.aborted).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		calls[0].d.resolve(1);
		await settle();
		expect(r.get()).toBe(5);
		expect(runs).toEqual([[0, true], [5, false]]);
	});

	test("a load's late rejection after a plain write is dropped", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		r.set(5);
		calls[0].d.reject("late");
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a save supersedes a load: the load is aborted and its late result ignored", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		const s = manualSaver();
		r.set(3, s.fn);
		expect(calls[0].ctrl.signal.aborted).toBe(true);
		calls[0].d.resolve(1);
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(true);
		s.calls[0].d.resolve(30);
		await settle();
		expect(r.get()).toBe(30);
		expect(r.is(LOADING)).toBe(false);
	});

	test("an older save answering during a newer load confirms the server's value but doesn't move the value", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader, DEFER);
		const s = manualSaver();
		r.set(1, s.fn);
		r.refresh();
		expect(calls[0].prev).toBe(1);
		s.calls[0].d.resolve(10);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		calls[0].d.resolve(20);
		await settle();
		expect(r.get()).toBe(20);
		/** The server's value is the load's: a failing save falls back to it. */
		r.set(99, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(20);
	});

	test("an older save whose newer load fails: the save's confirmed value is what a later failed save falls back to", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader, DEFER);
		const s = manualSaver();
		r.set(1, s.fn);
		r.refresh();
		s.calls[0].d.resolve(10);
		await settle();
		calls[0].d.reject("down");
		await settle();
		expect(r.is(ERROR)).toBe(true);
		r.set(2, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(10);
	});

	test("refresh() on a resource without a loader does nothing", () => {
		const r = resource(1);
		r.refresh();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("saves", () => {
	test("two saves, the newer answering first: the older's late answer changes nothing", async () => {
		const r = resource(0);
		const s = manualSaver();
		r.set(1, s.fn);
		r.set(2, s.fn);
		s.calls[1].d.resolve(20);
		await settle();
		expect(r.get()).toBe(20);
		expect(r.is(LOADING)).toBe(false);
		s.calls[0].d.resolve(10);
		await settle();
		expect(r.get()).toBe(20);
		/** The server's value stays the newer one's. */
		r.set(3, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(20);
	});

	test("first save succeeds, second fails, first answering first: ends on the first's count", async () => {
		const r = resource(0);
		const s = manualSaver();
		r.set(1, s.fn);
		r.set(2, s.fn);
		s.calls[0].d.resolve(1);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
		s.calls[1].d.reject("nope");
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(false);
		expect(r.is(ERROR)).toBe(true);
	});

	test("first save succeeds, second fails, second answering first: ends on the first's count", async () => {
		const r = resource(0);
		const s = manualSaver();
		r.set(1, s.fn);
		r.set(2, s.fn);
		s.calls[1].d.reject("nope");
		await settle();
		expect(r.get()).toBe(0);
		s.calls[0].d.resolve(1);
		await settle();
		expect(r.get()).toBe(1);
	});

	test("both saves fail, in either order: back to what the server held before either", async () => {
		for (const order of [[0, 1], [1, 0]]) {
			const r = resource(0);
			const s = manualSaver();
			r.set(1, s.fn);
			r.set(2, s.fn);
			s.calls[order[0]].d.reject("a");
			await settle();
			s.calls[order[1]].d.reject("b");
			await settle();
			expect(r.get()).toBe(0);
			expect(r.is(ERROR)).toBe(true);
			expect(r.is(LOADING)).toBe(false);
		}
	});

	test("a save returning nothing confirms the optimistic value as the server's", async () => {
		const r = resource(0);
		r.set(1, async () => {
			await tick();
		});
		await settle();
		expect(r.get()).toBe(1);
		r.set(2, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(1);
	});

	test("r.set(fn): the current value stays visible, loading, then the answer", async () => {
		const r = resource(4);
		const s = manualSaver();
		const runs = [];
		root((c) => {
			c.effect((c) => {
				runs.push([c.val(r), c.pending(r)]);
			});
		});
		r.set(s.fn);
		expect(s.calls[0].prev).toBe(4);
		expect(r.get()).toBe(4);
		s.calls[0].d.resolve(5);
		await settle();
		expect(runs).toEqual([[4, false], [4, true], [5, false]]);
	});

	test("a failed newest save: is(ERROR), c.rejected gives the error, c.val doesn't throw", async () => {
		const r = resource(1);
		let seen = [];
		root((c) => {
			c.effect((c) => {
				const err = c.rejected(r);
				seen.push([c.val(r), err === null ? null : err.error]);
			});
		});
		r.set(2, async () => {
			await tick();
			throw "fail";
		});
		await settle();
		expect(r.is(ERROR)).toBe(true);
		expect(seen[seen.length - 1]).toEqual([1, "fail"]);
		r.set(3);
		expect(r.is(ERROR)).toBe(false);
		expect(seen[seen.length - 1]).toEqual([3, null]);
	});

	test("a refresh clears a failed save's error", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader, DEFER);
		r.set(1, async () => {
			throw "x";
		});
		await settle();
		expect(r.is(ERROR)).toBe(true);
		r.refresh();
		expect(r.is(ERROR)).toBe(false);
		calls[0].d.resolve(7);
		await settle();
		expect(r.get()).toBe(7);
	});

	test("a save fn that throws synchronously reverts at once and aborts the load it replaced", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		r.set(1, () => {
			throw "sync";
		});
		expect(calls[0].ctrl.signal.aborted).toBe(true);
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		calls[0].d.resolve(5);
		await settle();
		expect(r.get()).toBe(0);
	});

	test("a plain write made in a save fn supersedes it: not loading for it, its answer ignored", async () => {
		const r = resource(0);
		const d = deferred();
		r.set(1, () => {
			r.set(2);
			return d.promise;
		});
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(10);
		await settle();
		expect(r.get()).toBe(2);
	});

	test("a refresh made in a save fn runs after it, and the load wins", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader, DEFER);
		const d = deferred();
		r.set(1, () => {
			r.refresh();
			return d.promise;
		});
		expect(calls.length).toBe(1);
		expect(calls[0].prev).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(10);
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		calls[0].d.resolve(20);
		await settle();
		expect(r.get()).toBe(20);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a save with the callback form, resolved later; a second resolve is ignored", async () => {
		const r = resource(0);
		let res;
		r.set(1, (c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		});
		expect(r.is(LOADING)).toBe(true);
		res(5);
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
		res(6);
		await settle();
		expect(r.get()).toBe(5);
	});

	test("a save with callbacks that also returns a promise fails with a PANIC and reverts", async () => {
		const r = resource(0);
		r.set(1, async (c) => {
			c.suspend((resolve) => resolve(9));
		});
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		let err;
		root((c) => {
			c.effect((c) => {
				err = c.rejected(r);
			});
		});
		expect(err.type).toBe(PANIC);
		expect(String(err.error.message)).toContain("callbacks");
	});

	test("a callback suspend after an await in a save throws, and the save fails", async () => {
		const r = resource(0);
		let threw = null;
		r.set(1, async (c) => {
			await tick();
			try {
				c.suspend((resolve) => resolve(9));
			} catch (e) {
				threw = e;
				throw e;
			}
		});
		await settle();
		expect(threw).not.toBe(null);
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
	});

	test("version(): each save gets its own number, and keeps it after newer writes", async () => {
		const r = resource(0);
		const versions = [];
		r.set(1, async (c) => {
			const v = c.version();
			await tick();
			await tick();
			versions.push([v, c.version()]);
		});
		r.set(2, async (c) => {
			versions.push([c.version(), c.version()]);
		});
		await settle();
		const [newer, older] = versions;
		expect(older[0]).toBe(older[1]);
		expect(newer[0]).toBeGreaterThan(older[0]);
	});

	test("an older save answering after a plain write changes nothing; a later failed save falls back to the plain write", async () => {
		const r = resource(0);
		const s = manualSaver();
		r.set(1, s.fn);
		r.set(5);
		s.calls[0].d.resolve(10);
		await settle();
		expect(r.get()).toBe(5);
		r.set(6, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(5);
	});

	test("a newer sync save settles at once; the older async one answering later changes nothing", async () => {
		const r = resource(0);
		const s = manualSaver();
		r.set(1, s.fn);
		r.set(2, () => 20);
		expect(r.get()).toBe(20);
		expect(r.is(LOADING)).toBe(false);
		s.calls[0].d.resolve(10);
		await settle();
		expect(r.get()).toBe(20);
	});

	test("an older save that fails after the newest succeeded changes nothing", async () => {
		const r = resource(0);
		const s = manualSaver();
		r.set(1, s.fn);
		r.set(2, s.fn);
		s.calls[1].d.resolve(2);
		await settle();
		s.calls[0].d.reject("old");
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(ERROR)).toBe(false);
	});

	test("an effect reading a resource runs once for the optimistic start and once for the settle", async () => {
		const r = resource(0);
		let runs = 0;
		root((c) => {
			c.effect((c) => {
				c.val(r);
				runs++;
			});
		});
		const d = deferred();
		r.set(1, () => d.promise);
		expect(runs).toBe(2);
		d.resolve(1);
		await settle();
		expect(runs).toBe(3);
	});

	test("a sync save returning the optimistic value at idle runs readers once", () => {
		const r = resource(0);
		let runs = 0;
		root((c) => {
			c.effect((c) => {
				c.val(r);
				runs++;
			});
		});
		r.set(1, (c, v) => v);
		expect(runs).toBe(2);
		expect(r.get()).toBe(1);
	});

	test("r.set(void 0) writes undefined; a load returning nothing does not", async () => {
		const r = resource(1, async () => {
			await tick();
		});
		await settle();
		expect(r.get()).toBe(1);
		r.set(void 0);
		expect(r.get()).toBe(undefined);
	});

	test("a save rejecting with undefined still reports a failure", async () => {
		const r = resource(1);
		r.set(2, () => Promise.reject(void 0));
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(true);
		let err = "unset";
		root((c) => {
			c.effect((c) => {
				err = c.rejected(r);
			});
		});
		expect(err).not.toBe(null);
		expect(err.error).toBe(undefined);
	});
});

describe("failed loads and saves", () => {
	test("a failed load, then a save: the save fn gets the server's value, not the Defect", async () => {
		const r = resource(3, () => {
			throw "down";
		});
		let prev;
		r.set(async (c, cur) => {
			prev = cur;
			await tick();
			return cur + 1;
		});
		expect(prev).toBe(3);
		expect(r.get()).toBe(3);
		await settle();
		expect(r.get()).toBe(4);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a failed load, then a failed save: falls back to the server's value, readable", async () => {
		const r = resource(3, () => {
			throw "down";
		});
		r.set(5, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(ERROR)).toBe(true);
		let v;
		root((c) => {
			c.effect((c) => {
				v = c.val(r);
			});
		});
		expect(v).toBe(3);
	});

	test("a reader never sees the Defect while a refresh after a failed load is in flight", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(3, loader);
		calls[0].d.reject("down");
		await settle();
		expect(r.is(ERROR)).toBe(true);
		const seen = [];
		root((c) => {
			c.effect((c) => {
				try {
					seen.push(c.val(r));
				} catch (e) {
					seen.push("threw");
				}
			});
		});
		r.refresh();
		expect(calls[1].prev).toBe(3);
		calls[1].d.resolve(8);
		await settle();
		expect(seen).toEqual(["threw", 3, 8]);
	});

	test("a failed load: a plain write of the server's value clears the error", async () => {
		const r = resource(3, () => {
			throw "down";
		});
		r.set(3);
		expect(r.is(ERROR)).toBe(false);
		expect(r.get()).toBe(3);
	});

	test("a contextual updater on a failed resource gets the server's value", () => {
		const r = resource(3, () => {
			throw "down";
		});
		const go = signal(0);
		root((c) => {
			c.effect(go, (g, c) => {
				if (g) {
					c.set(r, (prev) => prev + 1);
				}
			});
		});
		c.set(go, 1);
		expect(r.get()).toBe(4);
		expect(r.is(ERROR)).toBe(false);
	});
});

describe("streams", () => {
	test("a stream load settles value by value, loading only until its first yield", async () => {
		const s = manualStream();
		const r = resource(0, () => s);
		const runs = [];
		root((c) => {
			c.effect((c) => {
				runs.push([c.val(r), c.pending(r)]);
			});
		});
		s.push(1);
		await settle();
		s.push(2);
		await settle();
		s.end();
		await settle();
		expect(runs).toEqual([[0, true], [1, false], [2, false]]);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a save interrupts a stream: its next yield is dropped and the stream closed", async () => {
		const s = manualStream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		const d = deferred();
		r.set(5, () => d.promise);
		s.push(2);
		await settle();
		expect(r.get()).toBe(5);
		expect(s.closed).toBe(true);
		d.resolve();
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a stream failing after yields: ERROR, the server's value is the last yield", async () => {
		const s = manualStream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		s.fail("broken");
		await settle();
		expect(r.is(ERROR)).toBe(true);
		r.set(9, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(1);
	});

	test("a refresh mid-stream closes the old stream and its next yield is dropped", async () => {
		const streams = [];
		const r = resource(0, () => {
			const s = manualStream();
			streams.push(s);
			return s;
		});
		streams[0].push(1);
		await settle();
		r.refresh();
		streams[0].push(2);
		await settle();
		expect(r.get()).toBe(1);
		expect(streams[0].closed).toBe(true);
		streams[1].push(3);
		await settle();
		expect(r.get()).toBe(3);
	});

	test("a stream that ends with a return value settles with it", async () => {
		const s = manualStream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		s.end(4);
		await settle();
		expect(r.get()).toBe(4);
	});

	test("a stream that ends without yielding keeps the start value and stops loading", async () => {
		const s = manualStream();
		const r = resource(7, () => s);
		s.end();
		await settle();
		expect(r.get()).toBe(7);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a streaming save (undocumented) neither crashes nor hangs", async () => {
		const r = resource(0);
		r.set(1, async function* () {
			await tick();
			yield 2;
			await tick();
			yield 3;
		});
		await settle();
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a streaming save superseded by a plain write neither crashes nor hangs", async () => {
		const r = resource(0);
		const s = manualStream();
		r.set(1, () => s);
		s.push(2);
		await settle();
		r.set(9);
		s.push(3);
		await settle();
		expect(r.get()).toBe(9);
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("waiters", () => {
	test("a spawn awaiting a load that a refresh replaces waits for the refresh", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend(r));
			});
		});
		r.refresh();
		calls[0].d.resolve(1);
		await settle();
		expect(got).toEqual([]);
		calls[1].d.resolve(2);
		await settle();
		expect(got).toEqual([2]);
	});

	test("a spawn awaiting a load is resumed by a plain write", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend(r));
			});
		});
		r.set(7);
		await settle();
		expect(got).toEqual([7]);
		calls[0].d.resolve(1);
		await settle();
		expect(got).toEqual([7]);
	});

	test("a task awaiting a resource whose newest save fails resumes with the server's value", async () => {
		const r = resource(1);
		const d = deferred();
		r.set(2, () => d.promise);
		let t;
		root((c) => {
			t = c.task(async (c) => (await c.suspend(r)) * 10);
		});
		expect(t.is(LOADING)).toBe(true);
		d.reject("x");
		await settle();
		expect(t.get()).toBe(10);
		expect(t.is(LOADING)).toBe(false);
	});

	test("an array await over a failing save and a loading resource", async () => {
		const a = resource(1);
		const { loader, calls } = manualLoader();
		const b = resource(0, loader);
		const da = deferred();
		a.set(2, () => da.promise);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend([a, b]));
			});
		});
		da.reject("x");
		await settle();
		expect(got).toEqual([]);
		calls[0].d.resolve(5);
		await settle();
		expect(got).toEqual([[1, 5]]);
	});

	test("a callback waiter gets onReject with the Defect when the load fails", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		const got = [];
		root((c) => {
			c.spawn((c) => {
				c.suspend(
					r,
					(v) => got.push(["ok", v]),
					(e) => got.push(["err", e.error])
				);
			});
		});
		calls[0].d.reject("down");
		await settle();
		expect(got).toEqual([["err", "down"]]);
	});

	test("a spawn awaiting a resource after its newest save failed gets the server's value at once", async () => {
		const r = resource(1);
		r.set(2, async () => {
			throw "x";
		});
		await settle();
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend(r));
			});
		});
		await settle();
		expect(got).toEqual([1]);
	});
});

describe("batches and runs", () => {
	test("in a batch, a save then a plain write: the save fn runs, the plain write wins", async () => {
		const r = resource(0);
		let called = 0;
		const d = deferred();
		batch(() => {
			r.set(1, () => {
				called++;
				return d.promise;
			});
			r.set(2);
			expect(r.get()).toBe(0);
		});
		expect(called).toBe(1);
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
		d.resolve(10);
		await settle();
		expect(r.get()).toBe(2);
	});

	test("in a batch, a plain write then a save-only: the save fn gets the plain value", () => {
		const r = resource(0);
		let prev;
		batch(() => {
			r.set(4);
			r.set((c, cur) => {
				prev = cur;
				return cur * 2;
			});
		});
		expect(prev).toBe(4);
		expect(r.get()).toBe(8);
	});

	test("in a batch, a load in flight is aborted only at the batch's end", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		batch(() => {
			r.set(3);
			expect(calls[0].ctrl.signal.aborted).toBe(false);
			expect(r.is(LOADING)).toBe(true);
		});
		expect(calls[0].ctrl.signal.aborted).toBe(true);
		expect(r.is(LOADING)).toBe(false);
	});

	test("in a batch, a refresh then a plain write: the loader runs and is superseded", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader, DEFER);
		batch(() => {
			r.refresh();
			r.set(3);
		});
		expect(calls.length).toBe(1);
		expect(calls[0].ctrl.signal.aborted).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		calls[0].d.resolve(1);
		await settle();
		expect(r.get()).toBe(3);
	});

	test("an effect's r.set(v, fn) is queued: the fn runs after the run", async () => {
		const r = resource(0);
		const go = signal(0);
		const order = [];
		root((c) => {
			c.effect(go, (g) => {
				if (g) {
					r.set(1, async () => {
						order.push("fn");
					});
					order.push("after set");
				}
			});
		});
		c.set(go, 1);
		expect(order).toEqual(["after set", "fn"]);
		await settle();
		expect(r.get()).toBe(1);
	});

	test("c.set(r, v) plain from a spawn after an await supersedes the load in flight", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		root((c) => {
			c.spawn(async (c) => {
				await c.suspend(tick());
				c.set(r, 9);
			});
		});
		await settle();
		expect(r.get()).toBe(9);
		expect(calls[0].ctrl.signal.aborted).toBe(true);
		calls[0].d.resolve(1);
		await settle();
		expect(r.get()).toBe(9);
	});

	test("batch(): two optimistic saves with updaters chain on each other", async () => {
		const r = resource(1);
		const prevs = [];
		batch(() => {
			r.set((v) => v + 1, async (c, opt) => {
				prevs.push(opt);
			});
			r.set((v) => v * 10, async (c, opt) => {
				prevs.push(opt);
			});
		});
		expect(prevs).toEqual([2, 20]);
		expect(r.get()).toBe(20);
		await settle();
		expect(r.get()).toBe(20);
	});
});

describe("plain writes during a loader", () => {
	test("a plain write in a sync loader supersedes the load: what it returns is dropped", () => {
		let mode = 0;
		const r = resource(0, (c) => {
			if (mode) {
				r.set(5);
				return 1;
			}
		}, DEFER);
		mode = 1;
		r.refresh();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a plain write in an async loader after an await supersedes it", async () => {
		const r = resource(0, async (c) => {
			await c.suspend(tick());
			r.set(5);
			return 1;
		});
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a callback loader resolved later; a refresh before it drops its late resolve", async () => {
		const resolves = [];
		const r = resource(0, (c) => {
			c.suspend((res) => resolves.push(res));
		});
		r.refresh();
		resolves[0](1);
		await settle();
		expect(r.get()).toBe(0);
		expect(r.is(LOADING)).toBe(true);
		resolves[1](2);
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a callback loader that also returns a promise fails with a PANIC", async () => {
		const r = resource(0, async (c) => {
			c.suspend((res) => res(1));
		});
		await settle();
		expect(r.is(ERROR)).toBe(true);
		expect(r.get().type).toBe(PANIC);
	});

	/** BUG (CONFIRMED): a loader superseded by a plain write that then makes a callback suspend after an (unguarded) await does not throw, and leaves a stale held delivery on the resource: the next callback load settles at once with the stale value. README: "The same holds for a resource's loader and for a save, and in each of them a callback suspend after an await throws." Cause: ResourceProto.suspend only throws SUSPEND_ASYNC while FLAG_LOADING; the plain write cleared it, so suspendWith() sets FLAG_CALLBACK|FLAG_SUSPEND on the idle resource with the *current* _time; the resolve reaches _settle(), isHolding() is true, and hold() pushes a HELD entry nobody drops; the next callback load's runLoad() finds it with findHeld() and settles with 99. */
	test("a stale loader's callback suspend after an await throws and doesn't leak into the next load", async () => {
		const gate = deferred();
		let mode = 1;
		let threw = null;
		let resolveLater;
		const r = resource(0, (c) => {
			if (mode === 1) {
				return (async () => {
					await gate.promise;
					try {
						c.suspend((res) => res(99));
					} catch (e) {
						threw = e;
					}
					return 1;
				})();
			}
			c.suspend((res) => {
				resolveLater = res;
			});
		});
		r.set(5);
		gate.resolve();
		await settle();
		expect(r.get()).toBe(5);
		mode = 2;
		r.refresh();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(true);
		resolveLater(7);
		await settle();
		expect(r.get()).toBe(7);
		expect(threw).not.toBe(null);
	});

	test("control: a current loader's callback suspend after an await throws", async () => {
		let threw = null;
		const r = resource(0, async (c) => {
			await tick();
			try {
				c.suspend((res) => res(99));
			} catch (e) {
				threw = e;
				throw e;
			}
		});
		await settle();
		expect(threw).not.toBe(null);
		expect(r.is(ERROR)).toBe(true);
	});
});

describe("more orderings", () => {
	test("a save made in a save fn is newer: it runs after, and wins", async () => {
		const r = resource(0);
		const d1 = deferred();
		const d2 = deferred();
		let prev2;
		r.set(1, () => {
			r.set(2, (c, p) => {
				prev2 = p;
				return d2.promise;
			});
			return d1.promise;
		});
		expect(prev2).toBe(2);
		expect(r.get()).toBe(2);
		d1.resolve(10);
		await settle();
		expect(r.get()).toBe(2);
		expect(r.is(LOADING)).toBe(true);
		d2.resolve(20);
		await settle();
		expect(r.get()).toBe(20);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a save fn that makes a plain write and then throws: the plain write stands, no error", () => {
		const r = resource(0);
		r.set(1, () => {
			r.set(2);
			throw "boom";
		});
		expect(r.get()).toBe(2);
		expect(r.is(ERROR)).toBe(false);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a spawn waiting on a load: a save that throws at once resumes it with the server's value", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend(r));
			});
		});
		r.set(1, () => {
			throw "x";
		});
		await settle();
		expect(got).toEqual([0]);
		calls[0].d.resolve(5);
		await settle();
		expect(got).toEqual([0]);
		expect(r.get()).toBe(0);
	});

	test("a spawn waiting on a load that a sync refresh replaces resumes with the sync value", async () => {
		let mode = 0;
		const pending = deferred();
		const r = resource(0, () => (mode ? 7 : pending.promise));
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend(r));
			});
		});
		mode = 1;
		r.refresh();
		await settle();
		expect(got).toEqual([7]);
		pending.resolve(1);
		await settle();
		expect(got).toEqual([7]);
		expect(r.get()).toBe(7);
	});

	test("a failed-save resource: an equal plain write clears the error and runs readers", async () => {
		const r = resource(1);
		r.set(2, async () => {
			throw "x";
		});
		await settle();
		let runs = 0;
		root((c) => {
			c.effect((c) => {
				c.val(r);
				runs++;
			});
		});
		expect(r.set(1)).toBe(true);
		expect(r.is(ERROR)).toBe(false);
		expect(runs).toBe(2);
	});

	test("an equal plain write on an idle resource runs no readers and returns false", () => {
		const r = resource(1);
		let runs = 0;
		root((c) => {
			c.effect((c) => {
				c.val(r);
				runs++;
			});
		});
		expect(r.set(1)).toBe(false);
		expect(runs).toBe(1);
	});

	test("a save callback rejected synchronously in the fn reverts", () => {
		const r = resource(0);
		r.set(1, (c) => {
			c.suspend((_, reject) => reject("no"));
		});
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a save callback resolved from inside another effect's run settles after that run", () => {
		const r = resource(0);
		let res;
		r.set(1, (c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		});
		const go = signal(0);
		const seen = [];
		root((c) => {
			c.effect(go, (g) => {
				if (g) {
					res(5);
					seen.push(r.get());
				}
			});
		});
		c.set(go, 1);
		expect(seen).toEqual([1]);
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a loader whose callback setup throws fails the load", () => {
		const r = resource(0, (c) => {
			c.suspend(() => {
				throw "setup";
			});
		});
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		expect(r.get().error).toBe("setup");
	});

	test("a save whose callback setup throws fails the save; a later resolve is ignored", async () => {
		const r = resource(0);
		let res;
		r.set(1, (c) => {
			c.suspend((resolve) => {
				res = resolve;
				throw "setup";
			});
		});
		expect(r.get()).toBe(0);
		expect(r.is(ERROR)).toBe(true);
		res(5);
		await settle();
		expect(r.get()).toBe(0);
	});

	test("a spawn that saves after an await, then awaits the resource, resumes with the save's answer", async () => {
		const r = resource(0);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				await c.suspend(tick());
				r.set(1, async () => {
					await tick();
					return 10;
				});
				got.push(await c.suspend(r));
			});
		});
		await settle();
		await settle();
		expect(got).toEqual([10]);
	});

	test("version() in a loader: a plain write during the await changes it (manual staleness)", async () => {
		const seen = [];
		const r = resource(0, async (c) => {
			const v = c.version();
			await tick();
			await tick();
			seen.push(c.version() === v);
			return 1;
		});
		r.set(2);
		await settle();
		expect(seen).toEqual([false]);
		expect(r.get()).toBe(2);
	});

	test("a save started in a loader's sync part supersedes the load", async () => {
		let mode = 0;
		const ld = deferred();
		let ctrl;
		const r = resource(0, (c) => {
			ctrl = c.controller();
			if (mode) {
				r.set(3, async () => 30);
			}
			return ld.promise;
		}, DEFER);
		mode = 1;
		r.refresh();
		expect(ctrl.signal.aborted).toBe(true);
		expect(r.get()).toBe(3);
		ld.resolve(1);
		await settle();
		expect(r.get()).toBe(30);
		expect(r.is(LOADING)).toBe(false);
	});

	test("an optimistic updater on a failed resource gets the server's value", async () => {
		const r = resource(3, () => {
			throw "down";
		});
		r.set((v) => v + 1, async () => {});
		expect(r.get()).toBe(4);
		await settle();
		expect(r.get()).toBe(4);
		expect(r.is(ERROR)).toBe(false);
	});

	test("save, refresh, then a sync-failing save: reverts; the first save answering later is adopted; the load dropped", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader, DEFER);
		const s = manualSaver();
		r.set(1, s.fn);
		r.refresh();
		r.set(2, () => {
			throw "x";
		});
		expect(calls[0].ctrl.signal.aborted).toBe(true);
		expect(r.get()).toBe(0);
		s.calls[0].d.resolve(10);
		await settle();
		expect(r.get()).toBe(10);
		calls[0].d.resolve(99);
		await settle();
		expect(r.get()).toBe(10);
	});

	test("a callback waiter on a resource whose newest save failed gets onResolve with the value", async () => {
		const r = resource(1);
		r.set(2, async () => {
			throw "x";
		});
		await settle();
		const got = [];
		root((c) => {
			c.spawn((c) => {
				c.suspend(r, (v) => got.push(["ok", v]), (e) => got.push(["err", e]));
			});
		});
		expect(got).toEqual([["ok", 1]]);
	});

	test("a spawn awaiting a failed load gets the Defect through recover", async () => {
		const r = resource(1, () => {
			throw "down";
		});
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				c.recover((e) => {
					got.push(e.error);
				});
				await c.suspend(r);
				got.push("resumed");
			});
		});
		await settle();
		expect(got).toEqual(["down"]);
	});

	test("a plain write between stream yields: the next yield is dropped, a waiter of a later refresh gets the new stream", async () => {
		const streams = [];
		const r = resource(0, () => {
			const s = manualStream();
			streams.push(s);
			return s;
		});
		streams[0].push(1);
		await settle();
		r.set(5);
		streams[0].push(2);
		await settle();
		expect(r.get()).toBe(5);
		expect(streams[0].closed).toBe(true);
		r.refresh();
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend(r));
			});
		});
		streams[1].push(8);
		await settle();
		expect(got).toEqual([8]);
	});

	/** Decided 2026-11-22, was UNSURE: a stream yielding a value equal (===) to the current one re-runs the readers. Why unsure: README says a signal write notifies only when not ===, and a task's readers run "when it settles, even to an equal value"; a stream past its first yield is not loading, so it is unclear which rule applies. Asserts the signal rule (no re-run). */
	test("a stream yielding an equal value after its first yield runs no readers", async () => {
		const s = manualStream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		let runs = 0;
		root((c) => {
			c.effect((c) => {
				c.val(r);
				runs++;
			});
		});
		s.push(1);
		await settle();
		expect(runs).toBe(1);
	});

	/** UNSURE: whether the newest save's failure stays reported (is(ERROR)) once an older save is adopted depends on arrival order: older-first keeps is(ERROR) true, newer-first then older clears it via adopt(). Why unsure: save failure semantics are on hold; README says "The next write or refresh clears the error", and an older save answering is neither, but adopt() is deliberate. Asserts the order-independent result (ERROR kept). */
	test("first save succeeds, second fails: is(ERROR) is the same whichever answers first", async () => {
		const results = [];
		for (const order of [[0, 1], [1, 0]]) {
			const r = resource(0);
			const s = manualSaver();
			r.set(1, s.fn);
			r.set(2, s.fn);
			for (const i of order) {
				if (i === 0) {
					s.calls[0].d.resolve(1);
				} else {
					s.calls[1].d.reject("no");
				}
				await settle();
			}
			results.push([r.get(), r.is(ERROR)]);
		}
		expect(results).toEqual([[1, true], [1, true]]);
	});
});

describe("writes from nodes", () => {
	test("a spawn that plain-writes a loading resource and awaits it resumes with its own write", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				c.set(r, 5);
				got.push(await c.suspend(r));
			});
		});
		await settle();
		expect(got).toEqual([5]);
		expect(calls[0].ctrl.signal.aborted).toBe(true);
	});

	test("a spawn that reads, plain-writes and awaits a loading resource resumes once with its write", async () => {
		const { loader } = manualLoader();
		const r = resource(0, loader);
		const got = [];
		let runs = 0;
		root((c) => {
			c.spawn(async (c) => {
				runs++;
				c.val(r);
				if (runs === 1) {
					c.set(r, 5);
				}
				got.push(await c.suspend(r));
			});
		});
		await settle();
		expect(got).toEqual([5]);
		expect(runs).toBe(1);
	});

	test("a plain write inside an effect is queued: the resource is still loading during the run", () => {
		const { loader } = manualLoader();
		const r = resource(0, loader);
		const go = signal(0);
		const seen = [];
		root((c) => {
			c.effect(go, (g) => {
				if (g) {
					r.set(5);
					seen.push([r.get(), r.is(LOADING)]);
				}
			});
		});
		c.set(go, 1);
		expect(seen).toEqual([[0, true]]);
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a refresh inside an effect runs the loader after the run", () => {
		const calls = [];
		const r = resource(0, () => {
			calls.push("load");
			return 1;
		}, DEFER);
		const go = signal(0);
		root((c) => {
			c.effect(go, (g) => {
				if (g) {
					r.refresh();
					calls.push("after refresh");
				}
			});
		});
		c.set(go, 1);
		expect(calls).toEqual(["after refresh", "load"]);
		expect(r.get()).toBe(1);
	});

	test("a plain write in a save's continuation supersedes the save", async () => {
		const r = resource(0);
		r.set(1, async () => {
			await tick();
			r.set(5);
			return 10;
		});
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
		r.set(6, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(5);
	});

	test("a retry save started from a failing save's continuation is newest and wins", async () => {
		const r = resource(0);
		r.set(1, async () => {
			await tick();
			r.set(2, async () => {
				await tick();
				return 20;
			});
			throw "first failed";
		});
		await settle();
		await settle();
		expect(r.get()).toBe(20);
		expect(r.is(ERROR)).toBe(false);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a callback loader's controller is aborted by a plain write", () => {
		let ctrl;
		const r = resource(0, (c) => {
			ctrl = c.controller();
			c.suspend(() => {});
		});
		expect(r.is(LOADING)).toBe(true);
		r.set(1);
		expect(ctrl.signal.aborted).toBe(true);
		expect(r.is(LOADING)).toBe(false);
	});

	test("c.set(r, v, fn) from an effect that reads r: re-run by the start and by the settle", async () => {
		/** Changed 2026-11-23 (snapshot): the write guard is dropped: the optimistic write re-runs its writer. */
		const r = resource(0);
		const go = signal(0);
		const d = deferred();
		const seen = [];
		let wrote = false;
		root((c) => {
			c.effect((c) => {
				const g = c.val(go);
				seen.push([c.val(r), c.pending(r)]);
				if (g === 1 && !wrote) {
					wrote = true;
					c.set(r, 1, () => d.promise);
				}
			});
		});
		c.set(go, 1);
		expect(seen).toEqual([[0, false], [0, false], [1, true]]);
		d.resolve(10);
		await settle();
		expect(seen[seen.length - 1]).toEqual([10, false]);
	});

	test("c.set(r, v, fn) inside a batch: the fn runs at the batch's end", async () => {
		const r = resource(0);
		const go = signal(0);
		const order = [];
		root((c) => {
			c.effect(go, (g, c) => {
				if (g) {
					c.set(r, 1, async () => {
						order.push("fn");
						return 2;
					});
				}
			});
		});
		batch(() => {
			c.set(go, 1);
			order.push("in batch");
		});
		expect(order).toEqual(["in batch", "fn"]);
		await settle();
		expect(r.get()).toBe(2);
	});
});

describe("callbacks and batches", () => {
	test("a save's callback resolved in a batch before a plain write: the plain write wins", async () => {
		const r = resource(0);
		let res;
		r.set(1, (c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		});
		batch(() => {
			res(10);
			r.set(5);
		});
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
		r.set(6, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(5);
	});

	test("a save's callback resolved in a batch after a plain write changes nothing", async () => {
		const r = resource(0);
		let res;
		r.set(1, (c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		});
		batch(() => {
			r.set(5);
			res(10);
		});
		expect(r.get()).toBe(5);
		r.set(6, async () => {
			throw "x";
		});
		await settle();
		expect(r.get()).toBe(5);
	});

	test("a callback load resolved in a batch before a plain write: the plain write wins", () => {
		let res;
		const r = resource(0, (c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		});
		const seen = [];
		root((c) => {
			c.effect((c) => {
				seen.push(c.val(r));
			});
		});
		batch(() => {
			res(1);
			r.set(5);
		});
		expect(r.get()).toBe(5);
		expect(seen).toEqual([0, 5]);
	});

	test("a spawn waiting on a save, which a refresh whose loader throws replaces: the spawn gets the Defect", async () => {
		let mode = 0;
		const r = resource(0, () => {
			if (mode) {
				throw "load failed";
			}
		}, DEFER);
		const d = deferred();
		r.set(1, () => d.promise);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				c.recover((e) => {
					got.push(["err", e.error]);
				});
				got.push(["ok", await c.suspend(r)]);
			});
		});
		mode = 1;
		r.refresh();
		await settle();
		expect(got).toEqual([["err", "load failed"]]);
		d.resolve(10);
		await settle();
		/** The older save's answer is adopted: the load failed, nothing newer is in flight. */
		expect(r.get()).toBe(10);
	});

	test("a callback waiter of a save that fails gets onResolve with the server's value", async () => {
		const r = resource(1);
		const d = deferred();
		r.set(2, () => d.promise);
		const got = [];
		root((c) => {
			c.spawn((c) => {
				c.suspend(r, (v) => got.push(["ok", v]), (e) => got.push(["err", e.error]));
			});
		});
		d.reject("x");
		await settle();
		expect(got).toEqual([["ok", 1]]);
	});

	test("a waiter on a save that a newer save replaces waits for the newer one", async () => {
		const r = resource(0);
		const s = manualSaver();
		r.set(1, s.fn);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend(r));
			});
		});
		r.set(2, s.fn);
		s.calls[0].d.resolve(10);
		await settle();
		expect(got).toEqual([]);
		s.calls[1].d.resolve(20);
		await settle();
		expect(got).toEqual([20]);
	});

	test("a waiter on a save resumed by the newer save's failure re-runs when an older save is adopted", async () => {
		const r = resource(0);
		const s = manualSaver();
		r.set(1, s.fn);
		r.set(2, s.fn);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend(r));
			});
		});
		s.calls[1].d.reject("x");
		await settle();
		expect(got).toEqual([0]);
		s.calls[0].d.resolve(1);
		await settle();
		/** It subscribed by awaiting, so the adopted value re-runs it. */
		expect(got).toEqual([0, 1]);
		expect(r.get()).toBe(1);
	});

	test("an effect over a resource sees the adopted value of an older save", async () => {
		const r = resource(0);
		const s = manualSaver();
		const seen = [];
		root((c) => {
			c.effect((c) => {
				seen.push([c.val(r), c.pending(r)]);
			});
		});
		r.set(1, s.fn);
		r.set(2, s.fn);
		s.calls[1].d.reject("x");
		await settle();
		s.calls[0].d.resolve(1);
		await settle();
		expect(seen).toEqual([[0, false], [1, true], [2, true], [0, false], [1, false]]);
	});

	test("a task over a resource re-runs with the adopted value of an older save", async () => {
		const r = resource(0);
		const s = manualSaver();
		r.set(1, s.fn);
		r.set(2, s.fn);
		let t;
		root((c) => {
			t = c.task(async (c) => (await c.suspend(r)) + 100);
		});
		s.calls[1].d.reject("x");
		await settle();
		expect(t.get()).toBe(100);
		s.calls[0].d.resolve(1);
		await settle();
		/** A task is lazy: the read starts its re-run. */
		t.get();
		await settle();
		expect(t.get()).toBe(101);
	});
});

describe("readers, writers and errors", () => {
	test("a spawn that awaits r and saves to it is re-run by its own write, and its new run gets the save's answer", async () => {
		/** Changed 2026-11-23 (snapshot): the write guard is dropped: the save's optimistic write lands at the step's end (its next suspend) and re-runs the spawn, which read r; the old run stops at that suspend. */
		const r = resource(0);
		const got = [];
		let runs = 0;
		root((c) => {
			c.spawn(async (c) => {
				runs++;
				const a = await c.suspend(r);
				if (runs === 1) {
					c.set(r, a + 1, async (c, v) => {
						await tick();
						return v * 10;
					});
				}
				const b = await c.suspend(r);
				got.push([a, b]);
			});
		});
		await settle();
		await settle();
		expect(got).toEqual([[10, 10]]);
		expect(runs).toBe(2);
		expect(r.get()).toBe(10);
	});

	test("a reader that throws when a save starts: the write throws it, and the save still settles", async () => {
		const r = resource(0);
		root((c) => {
			c.effect((c) => {
				if (c.pending(r)) {
					throw "reader";
				}
			});
		});
		const d = deferred();
		let thrown = null;
		try {
			r.set(1, () => d.promise);
		} catch (e) {
			thrown = e;
		}
		expect(thrown).not.toBe(null);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(10);
		await settle();
		expect(r.get()).toBe(10);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a reader that throws when a refresh starts: refresh() throws it, and the load still settles", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader, DEFER);
		root((c) => {
			c.effect((c) => {
				if (c.pending(r)) {
					throw "reader";
				}
			});
		});
		let thrown = null;
		try {
			r.refresh();
		} catch (e) {
			thrown = e;
		}
		expect(thrown).not.toBe(null);
		calls[0].d.resolve(5);
		await settle();
		expect(r.get()).toBe(5);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a batch that throws after a save: the save still starts", async () => {
		const r = resource(0);
		let called = 0;
		expect(() =>
			batch(() => {
				r.set(1, async () => {
					called++;
					return 2;
				});
				throw "x";
			})
		).toThrow();
		expect(called).toBe(1);
		await settle();
		expect(r.get()).toBe(2);
	});

	test("an effect that cancels a load by writing a cached value when it sees it loading", async () => {
		const { loader, calls } = manualLoader();
		const r = resource(0, loader, DEFER);
		const seen = [];
		root((c) => {
			c.effect((c) => {
				const v = c.val(r);
				const p = c.pending(r);
				seen.push([v, p]);
				if (p) {
					c.set(r, 42);
				}
			});
		});
		r.refresh();
		expect(calls[0].ctrl.signal.aborted).toBe(true);
		expect(r.get()).toBe(42);
		expect(r.is(LOADING)).toBe(false);
		calls[0].d.resolve(1);
		await settle();
		expect(r.get()).toBe(42);
		expect(seen[0]).toEqual([0, false]);
		expect(seen[1]).toEqual([0, true]);
	});

	test("c.rejected(r) in a compute follows a failed save and its recovery", async () => {
		const r = resource(0);
		let comp;
		root((c) => {
			comp = c.compute((c) => {
				const e = c.rejected(r);
				return e === null ? "ok" : "failed:" + e.error;
			});
		});
		r.set(1, async () => {
			throw "no";
		});
		await settle();
		expect(comp.get()).toBe("failed:no");
		r.set(2, async () => 2);
		expect(comp.get()).toBe("ok");
		await settle();
		expect(comp.get()).toBe("ok");
	});

	test("c.pending() with no argument sees a resource saving", async () => {
		const r = resource(0);
		const seen = [];
		root((c) => {
			c.effect((c) => {
				c.val(r);
				seen.push(c.pending());
			});
		});
		const d = deferred();
		r.set(1, () => d.promise);
		d.resolve();
		await settle();
		expect(seen).toEqual([false, true, false]);
	});
});

describe("callback suspend after an await in a stream loader", () => {
	/** BUG (CONFIRMED): in a current (not superseded) async-generator loader, a callback suspend after its first yield and an await neither throws nor fails the load, and every later yield is silently held: the value sticks at the first yield. README: "The same holds for a resource's loader and for a save, and in each of them a callback suspend after an await throws." Cause: ResourceProto.suspend only throws SUSPEND_ASYNC while FLAG_LOADING, which the first yield's settle cleared; suspendWith() then sets FLAG_CALLBACK|FLAG_SUSPEND on the resource, which nothing clears (only the loader path does), so isHolding() is true and _settle() hold()s each later yield instead of settling it. */
	test("a generator loader's callback suspend after a yield and an await throws, and later yields still land", async () => {
		let threw = null;
		const r = resource(0, async function* (c) {
			yield 1;
			await tick();
			try {
				c.suspend((res) => res(2));
			} catch (e) {
				threw = e;
			}
			yield 3;
			yield 4;
		});
		await settle();
		expect(threw).not.toBe(null);
		expect(r.get()).toBe(4);
		expect(r.is(LOADING)).toBe(false);
	});

	test("control: a generator loader's callback suspend before its first yield throws", async () => {
		let threw = null;
		const r = resource(0, async function* (c) {
			try {
				c.suspend((res) => res(2));
			} catch (e) {
				threw = e;
			}
			yield 3;
		});
		await settle();
		expect(threw).not.toBe(null);
		expect(r.get()).toBe(3);
	});
});
