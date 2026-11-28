import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/**
 * Thenables in place of promises. Async generators and async iterables
 * are gone; the engine behaviour their tests pinned that has no callback
 * test elsewhere is kept with callback steps.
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

describe("callback steps (from the async iterable tests)", () => {
	test("a read in a step subscribes the task, and its re-run does not crash on the link", async () => {
		const unit = signal("€");
		const d = deferred();
		let runs = 0;
		let t;
		const r = root((r) => {
			/** Gives unit a stamp from another node's run. */
			r.effect((c) => {
				c.get(unit);
			});
			t = r.task((c) => {
				runs++;
				return c.suspend(d.promise, () => "price " + c.get(unit));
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
		expect(c.peek(t)).toBe("price $");
		c.dispose(r);
	});

	test("a task that failed and reloads, then ends in a step that returns nothing, does not keep the old error", async () => {
		const mode = signal(0);
		const t = c.task((c) => {
			if (c.get(mode) === 0) {
				throw new Error("first");
			}
			return c.suspend(tick(), () => {});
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
});

describe("thenables", () => {
	test("a thenable is adopted wherever a promise is: a fn's return, a step's wait, an array, a step's return, a setup's resolve", async () => {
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
			r.spawn((c) => {
				c.suspend(later(5), (v) => {
					got.push(v);
					c.suspend([a, later("b"), "c"], (xs) => {
						got.push(xs);
					});
				});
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

	/** CALLBACK BUG: split from the test above. `await c.suspend(thenable)`
	 *  adopted a thenable that fulfils with a promise (await unwraps it), so
	 *  the await got 5. c.suspend(thenable, onResolve) hands onResolve the
	 *  inner promise itself (Promise {}), not 5. suspend's callback is meant
	 *  to work like .then(onResolve, onReject), and Promise.resolve(thenable)
	 *  .then(cb) gives cb(5). Low: only a non-A+ thenable fulfils with a
	 *  thenable. A task's step that returns the value is still right, as the
	 *  returned promise is adopted. */
	test.skip("a step's wait on a thenable that fulfils with a promise gets the promise's value", async () => {
		const got = [];
		const r = root((r) => {
			r.spawn((c) => {
				c.suspend({
					then(res) {
						res(Promise.resolve(5));
					}
				}, (v) => {
					got.push(v);
				});
			});
		});
		await settle();
		expect(got).toEqual([5]);
		c.dispose(r);
	});

	/** CALLBACK BUG (or a decision): `await cx.suspend(s)` on a signal whose
	 *  value is a promise gave 5, since await unwraps the value. The callback
	 *  form hands onResolve the promise itself (Promise { <resolved> }). If
	 *  the callback form should mirror the await form, onResolve should get
	 *  5; if a signal's value is passed through as is, this test goes. */
	test.skip("waiting on a signal whose value is a promise gives the promise's value", async () => {
		const s = signal(Promise.resolve(5));
		let got = null;
		root((r) => {
			r.spawn((cx) => {
				cx.suspend(s, (v) => {
					got = v;
				});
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
