import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR } from "#anod";

const tick = () => Promise.resolve();
const settle = async () => {
	for (let i = 0; i < 10; i++) {
		await tick();
	}
};
const macrotask = () => new Promise((r) => setTimeout(r, 0));

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * An async iterable whose values are pushed by the test. Values pushed
 * before next() asks for them are buffered; once return() closed it,
 * pushes are ignored.
 */
function stream() {
	const waiting = [];
	const buffer = [];
	const s = {
		closed: 0,
		push(value) {
			s.deliver({ value, done: false });
		},
		end(value) {
			s.deliver({ value, done: true });
		},
		fail(err) {
			s.deliver({ err });
		},
		deliver(item) {
			if (s.closed > 0) {
				return;
			}
			if (waiting.length > 0) {
				const d = waiting.shift();
				if ("err" in item) {
					d.reject(item.err);
				} else {
					d.resolve(item);
				}
			} else {
				buffer.push(item);
			}
		},
		[Symbol.asyncIterator]() {
			return {
				next() {
					if (buffer.length > 0) {
						const item = buffer.shift();
						return "err" in item ? Promise.reject(item.err) : Promise.resolve(item);
					}
					const d = deferred();
					waiting.push(d);
					return d.promise;
				},
				return() {
					s.closed++;
					return Promise.resolve({ value: void 0, done: true });
				}
			};
		}
	};
	return s;
}

/** Records [value | "E", loading, rejected] each time an effect over r runs. */
function watch(r) {
	const seen = [];
	root((c) => {
		c.effect((c) => {
			const err = c.rejected(r);
			const loading = c.pending(r);
			let value;
			try {
				value = c.val(r);
			} catch (e) {
				value = "E";
			}
			seen.push([value, loading, err !== null]);
		});
	});
	return seen;
}

describe("stream loaders", () => {
	test("each yield settles the value; loading ends at the first", async () => {
		const s = stream();
		const r = resource(0, () => s);
		const seen = watch(r);
		s.push(1);
		await settle();
		expect(r.is(LOADING)).toBe(false);
		s.push(2);
		await settle();
		s.push(3);
		await settle();
		expect(seen).toEqual([[0, true, false], [1, false, false], [2, false, false], [3, false, false]]);
	});

	test("an effect, a compute, a waiting spawn and a task all follow a stream, yield by yield", async () => {
		const s = stream();
		const r = resource(0, () => s);
		const eff = [];
		const sp = [];
		const tk = [];
		root((c) => {
			const dbl = c.compute((c) => c.val(r) * 2);
			c.effect((c) => {
				eff.push([c.val(dbl), c.pending(r)]);
			});
			c.spawn(async (c) => {
				sp.push(await c.suspend(r));
			});
			const t = c.task(async (c) => (await c.suspend(r)) + 100);
			c.effect((c) => {
				if (!c.pending(t)) {
					tk.push(c.val(t));
				}
			});
		});
		s.push(1);
		await settle();
		s.push(2);
		await settle();
		s.push(3);
		await settle();
		expect(eff).toEqual([[0, true], [2, false], [4, false], [6, false]]);
		expect(sp).toEqual([1, 2, 3]);
		expect(tk).toEqual([101, 102, 103]);
	});

	test("a waiter that starts awaiting mid-stream gets the current yield at once", async () => {
		const s = stream();
		const r = resource(0, () => s);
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

	test("an async generator loader works, and can await c.suspend() between yields", async () => {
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

	test("an iterable returned again by a refresh is iterated afresh", async () => {
		let n = 0;
		const iterable = {
			[Symbol.asyncIterator]() {
				const start = ++n * 10;
				let i = 0;
				return {
					next() {
						i++;
						return Promise.resolve(i <= 2 ? { value: start + i, done: false } : { value: void 0, done: true });
					}
				};
			}
		};
		const r = resource(0, () => iterable);
		await settle();
		expect(r.get()).toBe(12);
		r.refresh();
		await settle();
		expect(r.get()).toBe(22);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a slow consumer of a stream: a yield that arrives meanwhile drops the run in progress", async () => {
		const s = stream();
		const r = resource(null, () => s);
		const work = [];
		const done = [];
		root((c) => {
			c.spawn(async (c) => {
				const v = await c.suspend(r);
				const d = deferred();
				work.push(d);
				await c.suspend(d.promise);
				done.push(v);
			});
		});
		s.push("a");
		await settle();
		s.push("b");
		await settle();
		work[0].resolve();
		work[1].resolve();
		await settle();
		expect(done).toEqual(["b"]);
	});
});

describe("stream loaders: equal and empty yields", () => {
	test("a first yield equal to the value still ends loading and resumes waiters", async () => {
		const s = stream();
		const r = resource(5, () => s);
		const got = [];
		c.spawn(async (c) => {
			got.push(await c.suspend(r));
		});
		s.push(5);
		await settle();
		expect(r.is(LOADING)).toBe(false);
		expect(got).toEqual([5]);
	});

	test("an equal yield after loading runs no effect, no c.pending() reader and no waiting spawn", async () => {
		const s = stream();
		const r = resource(0, () => s);
		let effRuns = 0;
		let pendRuns = 0;
		let spawnRuns = 0;
		root((c) => {
			c.effect((c) => {
				c.val(r);
				effRuns++;
			});
			c.effect((c) => {
				c.pending(r);
				pendRuns++;
			});
			c.spawn(async (c) => {
				spawnRuns++;
				await c.suspend(r);
			});
		});
		s.push(1);
		await settle();
		const counts = [effRuns, pendRuns, spawnRuns];
		s.push(1);
		await settle();
		expect([effRuns, pendRuns, spawnRuns]).toEqual(counts);
		s.push(2);
		await settle();
		expect(effRuns).toBe(counts[0] + 1);
	});

	test("a yield of undefined keeps the value: as the first yield, and after loading, running no readers", async () => {
		const s1 = stream();
		const r1 = resource(1, () => s1);
		s1.push(void 0);
		await settle();
		expect(r1.get()).toBe(1);
		expect(r1.is(LOADING)).toBe(false);

		const s = stream();
		const r = resource(0, () => s);
		let runs = 0;
		root((c) => {
			c.effect((c) => {
				c.val(r);
				runs++;
			});
		});
		s.push(1);
		await settle();
		expect(runs).toBe(2);
		s.push(void 0);
		await settle();
		expect(r.get()).toBe(1);
		expect(runs).toBe(2);
	});

	test("a stream that ends without yielding keeps the value, ends loading, and resumes waiters with it", async () => {
		const s = stream();
		const r = resource(3, () => s);
		const got = [];
		root((c) => {
			c.spawn(async (c) => {
				got.push(await c.suspend(r));
			});
		});
		s.end();
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
		expect(got).toEqual([3]);
	});

	test("an empty stream after a failed load settles to the server's value, not the Defect", async () => {
		let n = 0;
		const s = stream();
		const r = resource(1, () => {
			if (++n === 1) {
				throw new Error("down");
			}
			return s;
		});
		const seen = watch(r);
		r.refresh();
		s.end();
		await settle();
		expect(seen).toEqual([["E", false, true], [1, true, false], [1, false, false]]);
		expect(r.is(ERROR)).toBe(false);
		expect(r.get()).toBe(1);
	});
});

describe("stream loaders: return values and the server's value", () => {
	test("a stream that ends with a return value settles with it, and a failing save falls back to it", async () => {
		const s = stream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		s.end(2);
		await settle();
		expect(r.get()).toBe(2);
		r.set(5, () => {
			throw "no";
		});
		expect(r.get()).toBe(2);
		expect(r.is(ERROR)).toBe(true);
	});

	test("a stream that ends without a return value: a failing save falls back to its last yield", async () => {
		const s = stream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		s.push(4);
		await settle();
		s.end();
		await settle();
		r.set(5, () => {
			throw "no";
		});
		expect(r.get()).toBe(4);
	});

	test("a generator that returns its last yielded value runs no readers for the return", async () => {
		const r = resource(0, async function* () {
			yield 1;
			return 1;
		});
		let runs = 0;
		root((c) => {
			c.effect((c) => {
				c.val(r);
				runs++;
			});
		});
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(LOADING)).toBe(false);
		expect(runs).toBe(2);
	});

	test("a load or a save started mid-stream starts from the last yield", async () => {
		const s1 = stream();
		const prevs = [];
		let n = 0;
		const r1 = resource(0, (c, prev) => {
			prevs.push(prev);
			return n++ === 0 ? s1 : prev + 100;
		});
		s1.push(1);
		await settle();
		s1.push(2);
		await settle();
		r1.refresh();
		expect(prevs).toEqual([0, 2]);
		expect(r1.get()).toBe(102);

		const s2 = stream();
		const r2 = resource(0, () => s2);
		s2.push(1);
		await settle();
		let current;
		r2.set((c, cur) => {
			current = cur;
			return cur + 10;
		});
		expect(current).toBe(1);
		expect(r2.get()).toBe(11);
	});
});

describe("stream loaders: superseded", () => {
	test("a plain write aborts the controller at once; the next yield is dropped and the stream closed", async () => {
		let ctrl;
		const s = stream();
		const r = resource(0, (c) => {
			ctrl = c.controller();
			return s;
		});
		s.push(1);
		await settle();
		expect(ctrl.signal.aborted).toBe(false);
		r.set(9);
		expect(ctrl.signal.aborted).toBe(true);
		expect(s.closed).toBe(0);
		s.push(2);
		await settle();
		expect(r.get()).toBe(9);
		expect(s.closed).toBe(1);
	});

	test("a return value after a plain write is dropped too", async () => {
		const s = stream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		r.set(5);
		s.end(9);
		await settle();
		expect(r.get()).toBe(5);
	});

	test("an equal plain write mid-stream drops the next yield and closes the stream, running no readers", async () => {
		const s = stream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		const seen = watch(r);
		expect(r.set(1)).toBe(false);
		s.push(2);
		await settle();
		expect(r.get()).toBe(1);
		expect(s.closed).toBe(1);
		expect(seen).toEqual([[1, false, false]]);
	});

	test("refresh() mid-stream: the old controller aborts, readers follow the new stream, the old one is closed", async () => {
		const streams = [];
		const signals = [];
		const r = resource(0, (c) => {
			signals.push(c.controller().signal);
			const s = stream();
			streams.push(s);
			return s;
		});
		const seen = watch(r);
		streams[0].push(1);
		await settle();
		r.refresh();
		expect(signals[0].aborted).toBe(true);
		expect(signals[1].aborted).toBe(false);
		streams[0].push(99);
		streams[1].push(2);
		await settle();
		expect(streams[0].closed).toBe(1);
		expect(r.get()).toBe(2);
		expect(seen).toEqual([[0, true, false], [1, false, false], [1, true, false], [2, false, false]]);
	});

	test("a save interrupts a stream: its next yield is dropped, the stream closed, and the save lands", async () => {
		const s = stream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		const d = deferred();
		r.set(5, () => d.promise);
		s.push(2);
		await settle();
		expect(r.get()).toBe(5);
		expect(s.closed).toBe(1);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(6);
		await settle();
		expect(r.get()).toBe(6);
		expect(r.is(LOADING)).toBe(false);
	});

	test("a failed save mid-stream falls back to the last yield; the stream is closed at its next yield", async () => {
		const s = stream();
		const r = resource(0, () => s);
		s.push(1);
		await settle();
		s.push(2);
		await settle();
		r.set(3, () => {
			throw new Error("x");
		});
		expect(r.get()).toBe(2);
		expect(s.closed).toBe(0);
		s.push(4);
		await settle();
		expect(r.get()).toBe(2);
		expect(s.closed).toBe(1);
	});

	test("an async generator loader's finally runs when a write or a refresh replaces it", async () => {
		const log = [];
		let n = 0;
		const gates = [];
		const r = resource(0, async function* () {
			const id = ++n;
			try {
				while (true) {
					const d = deferred();
					gates.push(d);
					yield await d.promise;
				}
			} finally {
				log.push("closed " + id);
			}
		});
		await tick();
		gates[0].resolve(1);
		await settle();
		r.refresh();
		await settle();
		gates[1].resolve(2);
		await settle();
		expect(log).toEqual(["closed 1"]);
		expect(r.get()).toBe(1);
		r.set(50);
		gates[2].resolve(3);
		await macrotask();
		expect(log).toEqual(["closed 1", "closed 2"]);
		expect(r.get()).toBe(50);
	});

	test("a superseded stream without a return() method is dropped without throwing", async () => {
		const pending = [];
		const iterable = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						const d = deferred();
						pending.push(d);
						return d.promise;
					}
				};
			}
		};
		const r = resource(0, () => iterable);
		pending.shift().resolve({ value: 1, done: false });
		await settle();
		r.set(5);
		pending.shift().resolve({ value: 2, done: false });
		await settle();
		expect(r.get()).toBe(5);
		expect(pending.length).toBe(0);
	});
});

describe("stream loaders: failures", () => {
	test("a stream that throws after a yield fails the load; readers see it, and a refresh reconnects", async () => {
		const streams = [];
		const r = resource(0, () => {
			const s = stream();
			streams.push(s);
			return s;
		});
		const seen = watch(r);
		streams[0].push(1);
		await settle();
		streams[0].fail(new Error("socket closed"));
		await settle();
		expect(r.is(ERROR)).toBe(true);
		r.refresh();
		streams[1].push(5);
		await settle();
		expect(seen).toEqual([
			[0, true, false],
			[1, false, false],
			["E", false, true],
			[1, true, false],
			[5, false, false]
		]);
	});

	test("after a stream fails, the last yield is the server's value: the next load starts from it", async () => {
		const s = stream();
		const prevs = [];
		let n = 0;
		const r = resource(0, (c, prev) => {
			prevs.push(prev);
			return n++ === 0 ? s : void 0;
		});
		s.push(1);
		await settle();
		s.push(2);
		await settle();
		s.fail(new Error("x"));
		await settle();
		let err;
		c.effect((c) => {
			err = c.rejected(r);
		});
		expect(err.error.message).toBe("x");
		r.refresh();
		expect(prevs).toEqual([0, 2]);
		expect(r.get()).toBe(2);
		expect(r.is(ERROR)).toBe(false);
	});

	test("a generator that throws before yielding fails the load, keeps the server's value, and rejects its waiter", async () => {
		const r = resource(3, async function* (c) {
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
		expect(r.is(ERROR)).toBe(true);
		expect(r.is(LOADING)).toBe(false);
		expect(caught.error.message).toBe("x");
		r.set(4, () => {
			throw new Error("y");
		});
		expect(r.get()).toBe(3);
	});

	test("an [Symbol.asyncIterator]() that throws fails the load; a refresh recovers", async () => {
		let n = 0;
		const r = resource(0, () => {
			if (++n === 1) {
				return {
					[Symbol.asyncIterator]() {
						throw "no iterator";
					}
				};
			}
			return 3;
		});
		await settle();
		expect(r.is(ERROR)).toBe(true);
		r.refresh();
		expect(r.is(ERROR)).toBe(false);
		expect(r.get()).toBe(3);
	});

	test("a callback suspend in a generator loader throws, before or after its first yield, and later yields still land", async () => {
		const threw = [];
		const before = resource(0, async function* (c) {
			try {
				c.suspend((res) => res(2));
			} catch (e) {
				threw.push("before");
			}
			yield 3;
		});
		const after = resource(0, async function* (c) {
			yield 1;
			await tick();
			try {
				c.suspend((res) => res(2));
			} catch (e) {
				threw.push("after");
			}
			yield 3;
			yield 4;
		});
		await settle();
		expect(threw.sort()).toEqual(["after", "before"]);
		expect(before.get()).toBe(3);
		expect(after.get()).toBe(4);
		expect(after.is(LOADING)).toBe(false);
	});
});

describe("streaming saves", () => {
	test("a save that returns an async iterable sets the value per yield while it is the newest", async () => {
		const s = stream();
		const r = resource(0);
		const seen = watch(r);
		r.set(() => s);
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

	test("a streaming save superseded by a plain write is closed, and not left loading", async () => {
		const s = stream();
		const r = resource(0);
		r.set(1, () => s);
		s.push(2);
		await settle();
		r.set(9);
		s.push(3);
		await settle();
		expect(s.closed).toBe(1);
		expect(r.get()).toBe(9);
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("streams in a batch", () => {
	test("a resource with a stream loader made in a batch is loading, flushes nothing early, and its first yield settles it", async () => {
		const s = stream();
		const other = signal(0);
		let r;
		batch(() => {
			c.set(other, 1);
			r = resource(0, () => s);
			expect(r.is(LOADING)).toBe(true);
			expect(other.get()).toBe(0);
		});
		expect(other.get()).toBe(1);
		s.push(3);
		await settle();
		expect(r.get()).toBe(3);
		expect(r.is(LOADING)).toBe(false);
	});
});
