import { describe, test, expect, msg, deferred } from "#test-runner";
import { c, Status } from "#anod";
import type { Defect, Task } from "#anod";

/**
 * Thenables in place of promises: what a fn or a step returns, a wait's
 * source, an array wait and a setup's resolve all adopt one. Also the
 * callback-step behaviour the async iterable tests pinned, from when
 * runs could stream.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};



describe("callback steps", () => {
	test("a read in a step subscribes the task, and its re-run does not crash on the link", async () => {
		const unit = c.signal("€");
		const d = deferred();
		let runs = 0;
		let t!: Task<string>;
		const r = c.root((r) => {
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
		const mode = c.signal(0);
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
		/** A bare thenable: its then takes only a fulfill callback, which PromiseLike does not type. */
		const later = <T,>(v: T): PromiseLike<T> => ({
			then(res: (value: T) => void) {
				setTimeout(() => res(v), 0);
			}
		} as unknown as PromiseLike<T>);
		let fromFn!: Task<number>, fromStep!: Task<number>, fromSetup!: Task<number>, resolve!: (value: number | PromiseLike<number>) => void;
		const got: (number | [number, string, string])[] = [];
		const r = c.root((r) => {
			fromFn = r.task(() => later(9));
			const a = r.task(() => 2);
			fromStep = r.task((c) => c.suspend(a, (v) => ({
				then(res: (value: number) => void) {
					res(v * 21);
				}
			}) as unknown as PromiseLike<number>));
			fromSetup = r.task<number>((c) => {
				c.suspend<number>((res) => {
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
		/** Timer rounds one after another: under load, a timer the last
		 *  round queued can be due after a fixed wait ends. */
		for (let i = 0; i < 5; i++) {
			await new Promise<void>((res) => setTimeout(res, 0));
			await settle();
		}
		expect(c.peek(fromFn)).toBe(9);
		expect(c.peek(fromStep)).toBe(42);
		expect(c.peek(fromSetup)).toBe(5);
		expect(got).toEqual([5, [2, "b", "c"]]);
		c.dispose(r);
	});

	/** Fixed with callbacks only: a wait adopts a thenable a thenable
	 *  fulfils with (listen), as .then() does. */
	test("a step's wait on a thenable that fulfils with a promise gets the promise's value", async () => {
		const got: number[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				c.suspend({
					then(res: (value: PromiseLike<number>) => void) {
						res(Promise.resolve(5));
					}
				} as unknown as PromiseLike<number>, (v) => {
					got.push(v);
				});
			});
		});
		await settle();
		expect(got).toEqual([5]);
		c.dispose(r);
	});

	/** Decided: a node's value is passed through as it is, a promise too.
	 *  Only what a fn or a step returns, or a wait's source, is adopted. */
	test("waiting on a signal whose value is a promise gives the promise itself", async () => {
		const p = Promise.resolve(5);
		const s = c.signal(p);
		let got = null;
		c.root((r) => {
			r.spawn((cx) => {
				// @ts-expect-error: waiting on a signal is a type error; this pins that its value is the signal itself
				cx.suspend(s, (v) => {
					got = v;
				});
			});
		});
		await settle();
		expect(got).toBe(p);
	});


	test("a thenable's first call wins, a sync reject fails the task, and a then() that throws reaches onReject as a Defect", async () => {
		let both!: Task<number>, rejects!: Task<unknown>, throws!: Task<string>, got: Defect<unknown> | null = null;
		const r = c.root((r) => {
			both = r.task(() => ({
				then(res: (value: number) => void, rej: (error: unknown) => void) {
					res(4);
					rej(new Error("late"));
				}
			}) as unknown as PromiseLike<number>);
			rejects = r.task(() => ({
				then(res, rej) {
					rej!(new Error("sync-reject"));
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
		expect(typeof got!.type).toBe("number");
		expect(c.peek(throws)).toBe("recovered");
		c.dispose(r);
	});
});
