import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/**
 * Async generators and async iterables a fn or a callback returns, and
 * thenables in place of promises.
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

/** The message of a Defect's error, or of an Error. */
function msg(err) {
	if (err === null || err === void 0) {
		return err;
	}
	const e = err.error !== void 0 ? err.error : err;
	return e instanceof Error ? e.message : e;
}

/** An async iterable fed by hand: push(v) yields v, closed tells whether return() was called. */
function feed() {
	const queue = [];
	const waiting = [];
	const state = { closed: false };
	const it = {
		[Symbol.asyncIterator]() {
			return {
				next() {
					if (queue.length) {
						return Promise.resolve(queue.shift());
					}
					return new Promise((res) => waiting.push(res));
				},
				return() {
					state.closed = true;
					while (waiting.length) {
						waiting.shift()({ value: void 0, done: true });
					}
					return Promise.resolve({ value: void 0, done: true });
				}
			};
		}
	};
	return {
		it,
		state,
		push: (v) => {
			const r = { value: v, done: false };
			if (waiting.length) {
				waiting.shift()(r);
			} else {
				queue.push(r);
			}
		}
	};
}

describe("async generators and iterables", () => {
	test("a generator task settles with each yield, then with its return value", async () => {
		const seen = [];
		const t = c.task(async function* (c) {
			yield 1;
			yield 2;
			return 3;
		}, 0);
		c.effect((c) => {
			seen.push([c.loading(t), c.get(t)]);
		});
		await settle(20);
		expect(c.peek(t)).toBe(3);
		expect(t.is(Status.Loading)).toBe(false);
		expect(seen[seen.length - 1]).toEqual([false, 3]);
		expect(seen.map((x) => x[1])).toContain(2);
	});

	test("an iterable that finishes without yielding settles to the task's seed", async () => {
		let t;
		const r = root((r) => {
			t = r.task(
				() => ({
					[Symbol.asyncIterator]() {
						return {
							next() {
								return Promise.resolve({ value: void 0, done: true });
							}
						};
					}
				}),
				7
			);
		});
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		expect(c.peek(t)).toBe(7);
		c.dispose(r);
	});

	test("a re-run closes the old iterator at once, even while it is idle, and its later values never land", async () => {
		const sym = signal("A");
		const feeds = { A: feed(), B: feed() };
		const log = [];
		const r = root((r) => {
			const prices = r.task(sym, (s) => feeds[s].it);
			r.effect((c) => {
				if (!c.loading(prices)) {
					log.push(c.get(prices));
				}
			});
		});
		feeds.A.push("a1");
		await settle();
		c.set(sym, "B");
		await settle();
		expect(feeds.A.state.closed).toBe(true);
		feeds.A.push("a2");
		await settle();
		feeds.B.push("b1");
		await settle();
		expect(log).toEqual(["a1", "b1"]);
		c.dispose(r);
	});

	test("a spawn that returns a feed is loading until the first yield, and its re-run closes the old feed", async () => {
		const n = signal(1);
		const feeds = [feed(), feed()];
		let s;
		const r = root((r) => {
			s = r.spawn((c) => feeds[c.get(n) - 1].it);
		});
		expect(s.is(Status.Loading)).toBe(true);
		feeds[0].push("a");
		await settle();
		expect(s.is(Status.Loading)).toBe(false);
		c.set(n, 2);
		expect(feeds[0].state.closed).toBe(true);
		c.dispose(r);
	});

	test("a generator task disposed while it waits for its next value runs its finally", async () => {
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
		expect(c.peek(t)).toBe(1);
		c.dispose(t);
		d.resolve();
		await settle();
		expect(log).toEqual(["finally"]);
	});

	test("a read after the first yield subscribes the task, and its re-run does not crash on the link", async () => {
		const unit = signal("€");
		const d = deferred();
		let runs = 0;
		let t;
		const r = root((r) => {
			/** Gives unit a stamp from another node's run. */
			r.effect((c) => {
				c.get(unit);
			});
			t = r.task(async function* (c) {
				runs++;
				yield "first";
				await d.promise;
				yield "price " + c.get(unit);
			});
			r.effect((c) => {
				c.get(t);
			});
		});
		await settle();
		d.resolve();
		await settle();
		expect(c.peek(t)).toBe("price €");
		expect(() => c.set(unit, "$")).not.toThrow();
		await settle();
		expect(runs).toBe(2);
		c.dispose(r);
	});

	test("a spawn awaiting a generator task resumes at its first yield, and runs again on the next", async () => {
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
		expect(seen).toEqual([1]);
		d.resolve();
		await settle();
		expect(seen).toEqual([1, 2]);
	});

	test("an equal value yielded again is no change for the readers", async () => {
		const d = deferred();
		const t = c.task(async function* () {
			yield 1;
			await d.promise;
			yield 1;
		});
		let runs = 0;
		c.effect((c) => {
			if (!c.loading(t)) {
				c.get(t);
				runs++;
			}
		});
		await settle();
		expect(runs).toBe(1);
		d.resolve();
		await settle();
		expect(runs).toBe(1);
	});

	test("a generator task that failed and reloads, then ends without a yield, does not keep the old error", async () => {
		const mode = signal(0);
		const t = c.task(async function* (c) {
			if (c.get(mode) === 0) {
				throw new Error("first");
			}
			await tick();
		});
		c.effect((c) => {
			c.error(t);
		});
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		c.set(mode, 1);
		expect(t.is(Status.Loading)).toBe(true);
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		expect(t.is(Status.Error)).toBe(false);
	});

	test("a step callback that returns an async generator settles the task with each yield", async () => {
		const seen = [];
		const t = c.task((c) =>
			c.suspend(1, (v) =>
				(async function* () {
					yield v + 1;
					await tick();
					yield v + 2;
				})()
			)
		);
		c.effect((c) => {
			if (!c.loading(t)) {
				seen.push(c.get(t));
			}
		});
		await settle();
		expect(seen).toEqual([2, 3]);
	});
});

describe("thenables", () => {
	test("a thenable is adopted wherever a promise is: a fn's return, an await, an array, a step's return, a setup's resolve", async () => {
		const later = (v) => ({
			then(res) {
				setTimeout(() => res(v), 0);
			}
		});
		let fromFn, fromStep, fromSetup, resolve;
		const got = [];
		const r = root((r) => {
			fromFn = r.task(() => later(9));
			const a = r.task(() => 2);
			fromStep = r.task((c) => c.suspend(a, (v) => ({
				then(res) {
					res(v * 21);
				}
			})));
			fromSetup = r.task((c) => {
				c.suspend((res) => {
					resolve = res;
				});
			});
			r.spawn(async (c) => {
				got.push(await c.suspend({
					then(res) {
						res(Promise.resolve(5));
					}
				}));
				got.push(await c.suspend([a, later("b"), "c"]));
			});
		});
		expect(fromFn.is(Status.Loading)).toBe(true);
		resolve(Promise.resolve(5));
		await new Promise((res) => setTimeout(res, 10));
		expect(c.peek(fromFn)).toBe(9);
		expect(c.peek(fromStep)).toBe(42);
		expect(c.peek(fromSetup)).toBe(5);
		expect(got).toEqual([5, [2, "b", "c"]]);
		c.dispose(r);
	});

	test("awaiting a signal whose value is a promise gives the promise's value", async () => {
		const s = signal(Promise.resolve(5));
		let got = null;
		root((r) => {
			r.spawn(async (cx) => {
				got = await cx.suspend(s);
			});
		});
		await settle();
		expect(got).toBe(5);
	});

	test("a thenable's first call wins, a sync reject fails the task, and a then() that throws reaches onReject as a Defect", async () => {
		let both, rejects, throws, got = null;
		const r = root((r) => {
			both = r.task(() => ({
				then(res, rej) {
					res(4);
					rej(new Error("late"));
				}
			}));
			rejects = r.task(() => ({
				then(res, rej) {
					rej(new Error("sync-reject"));
				}
			}));
			throws = r.task((cx) =>
				cx.suspend(
					{
						then() {
							throw new Error("bad-then");
						}
					},
					() => "ok",
					(e) => {
						got = e;
						return "recovered";
					}
				)
			);
		});
		await settle();
		expect(both.is(Status.Error)).toBe(false);
		expect(c.peek(both)).toBe(4);
		expect(rejects.is(Status.Error)).toBe(true);
		expect(msg(c.peek(rejects))).toBe("sync-reject");
		expect(msg(got)).toBe("bad-then");
		expect(typeof got.type).toBe("number");
		expect(c.peek(throws)).toBe("recovered");
		c.dispose(r);
	});
});

describe("an iterator that breaks the protocol", () => {
	/** Records unhandled rejections while fn and a few ticks run. */
	async function unhandledDuring(fn) {
		const seen = [];
		const handler = (err) => {
			seen.push(err);
		};
		process.on("unhandledRejection", handler);
		try {
			await fn();
			await settle(20);
		} finally {
			process.off("unhandledRejection", handler);
		}
		return seen;
	}

	test("a next() that throws after a yield fails the task, and nothing is unhandled", async () => {
		let n = 0;
		let t;
		const unhandled = await unhandledDuring(async () => {
			t = c.task(() => ({
				[Symbol.asyncIterator]() {
					return {
						next() {
							if (n++ === 0) {
								return Promise.resolve({ value: 1, done: false });
							}
							throw new Error("next threw");
						}
					};
				}
			}), 0);
			c.peek(t);
		});
		expect(t.is(Status.Error)).toBe(true);
		expect(msg(c.peek(t))).toBe("next threw");
		expect(unhandled).toEqual([]);
		c.dispose(t);
	});

	test("a next() that gives no promise fails the task", async () => {
		const t = c.task(() => ({
			[Symbol.asyncIterator]() {
				return {
					next() {
						return { value: 7, done: false };
					}
				};
			}
		}), 0);
		c.peek(t);
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		c.dispose(t);
	});

	test("a return() that rejects when the stream is closed is let go", async () => {
		const unhandled = await unhandledDuring(async () => {
			const t = c.task(() => ({
				[Symbol.asyncIterator]() {
					return {
						next() {
							return new Promise(() => {});
						},
						return() {
							return Promise.reject(new Error("return rejected"));
						}
					};
				}
			}), 0);
			c.peek(t);
			c.dispose(t);
		});
		expect(unhandled).toEqual([]);
	});
});
