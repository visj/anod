import { describe, describeSrc, test, expect, expectCollected, deferred } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { DefectType, Root, RootContext, Spawn, SpawnReader, Task, TaskReader } from "#anod";
import type { SenderFields } from "#anod-internal";

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};


/** A task that loads until the returned resolve/reject is called. */
function gate<T = unknown>(r: RootContext) {
	let d = deferred<T>();
	const task = r.task((cx) => cx.suspend(d.promise));
	return {
		task,
		resolve: (v: T) => d.resolve(v),
		reject: (e: unknown) => d.reject(e),
	};
}

describe("c.suspend(task, onResolve, onReject)", () => {
	test("a settled task calls onResolve once the fn returns, without a microtask", () => {
		const got: unknown[] = [];
		const r = c.root((r) => {
			const task = r.task((cx) => cx.suspend((resolve) => resolve(3)));
			r.spawn((cx) => {
				cx.suspend(task, (v) => {
					got.push("cb:" + v);
				});
				got.push("after");
			});
		});
		expect(got).toEqual(["after", "cb:3"]);
		c.dispose(r);
	});

	test("a loading task calls onResolve once it settles, without a microtask", async () => {
		const got: unknown[] = [];
		let g!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; };
		const r = c.root((r) => {
			g = gate(r);
			r.spawn((cx) => {
				cx.suspend(g.task, (v) => {
					got.push(v);
				});
			});
		});
		await settle();
		expect(got).toEqual([]);
		g.resolve(9);
		await settle();
		expect(got).toEqual([9]);
		c.dispose(r);
	});

	test("the callback runs in the same tick as the task settles", () => {
		const got: unknown[] = [];
		let resolveTask!: (value: unknown) => void;
		const r = c.root((r) => {
			const task = r.task((cx) => cx.suspend((resolve) => {
				resolveTask = resolve;
			}));
			r.spawn((cx) => {
				cx.suspend(task, (v) => {
					got.push(v);
				});
			});
		});
		resolveTask(4);
		expect(got).toEqual([4]);
		c.dispose(r);
	});

	test("a task settles with what onResolve returns, and is loading until then", async () => {
		let g!: ReturnType<typeof gate<number>>, doubled!: Task<number, undefined>;
		const r = c.root((r) => {
			g = gate<number>(r);
			doubled = r.task<number>((cx) => {
				cx.suspend(g.task, (v) => v * 2);
			});
		});
		expect(doubled.is(Status.Loading)).toBe(true);
		g.resolve(21);
		await settle();
		expect(doubled.is(Status.Loading)).toBe(false);
		expect(c.peek(doubled)).toBe(42);
		c.dispose(r);
	});

	test("a task over a settled task settles with onResolve's result in the same run", () => {
		let doubled!: Task<void>;
		const r = c.root((r) => {
			const task = r.task((cx) => cx.suspend((resolve) => resolve(5)));
			doubled = r.task((cx) => {
				cx.suspend(task, (v) => v * 2);
			});
		});
		expect(doubled.is(Status.Loading)).toBe(false);
		expect(c.peek(doubled)).toBe(10);
		c.dispose(r);
	});

	test("an error calls onReject with the error, and the task settles with its result", async () => {
		let g!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; }, safe!: Task<void>, seen!: Defect<unknown>;
		const r = c.root((r) => {
			g = gate(r);
			safe = r.task((cx) => {
				cx.suspend(
					g.task,
					(v) => v,
					(err) => {
						seen = err;
						return "fallback";
					}
				);
			});
		});
		g.reject("boom");
		await settle();
		expect(seen.type).toBe(Defect.Panic);
		expect(seen.error).toBe("boom");
		expect(safe.is(Status.Error)).toBe(false);
		expect(c.peek(safe)).toBe("fallback");
		c.dispose(r);
	});

	test("an error with no onReject fails the node with the same error", async () => {
		let src!: Task<never>, dst!: Task<void>;
		const r = c.root((r) => {
			let d = deferred();
			src = r.task((cx) => cx.suspend(d.promise, () => {
				throw new Defect("bad", Defect.Reject);
			}));
			dst = r.task((cx) => {
				cx.suspend(src, (v) => v);
			});
			d.resolve();
		});
		await settle();
		expect(dst.is(Status.Error)).toBe(true);
		expect(c.peek(dst)).toBe(c.peek(src));
		expect((c.peek(dst) as Defect).type).toBe(Defect.Reject);
		c.dispose(r);
	});

	test("an error with no onReject reaches the spawn's recover", async () => {
		let g!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; };
		const errors: unknown[] = [];
		const r = c.root((r) => {
			g = gate(r);
			r.spawn((cx) => {
				cx.recover((err) => {
					errors.push(err.error);
					return true;
				});
				cx.suspend(g.task, () => {});
			});
		});
		g.reject("nope");
		await settle();
		expect(errors).toEqual(["nope"]);
		c.dispose(r);
	});

	test("a throwing onResolve fails the node as PANIC", async () => {
		let g!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; }, dst!: Task<void>;
		const r = c.root((r) => {
			g = gate(r);
			dst = r.task((cx) => {
				cx.suspend(g.task, () => {
					throw new TypeError("oops");
				});
			});
		});
		g.resolve(1);
		await settle();
		expect(dst.is(Status.Error)).toBe(true);
		expect((c.peek(dst) as Defect).type).toBe(Defect.Panic);
		expect((c.peek(dst) as Defect).error).toBeInstanceOf(TypeError);
		c.dispose(r);
	});

	test("the node subscribes to the task and re-runs when it settles again", async () => {
		const s = c.signal(1);
		const got: unknown[] = [];
		const r = c.root((r) => {
			const task = r.task((cx) => {
				const v = cx.get(s);
				return cx.suspend(tick(), () => v);
			});
			r.spawn((cx) => {
				cx.suspend(task, (v) => {
					got.push(v);
				});
			});
		});
		await settle();
		expect(got).toEqual([1]);
		c.set(s, 2);
		await settle();
		expect(got).toEqual([1, 2]);
		c.dispose(r);
	});

	test("a re-run before the task settles drops the old callback", async () => {
		const s = c.signal("a");
		const got: unknown[] = [];
		let g!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; };
		const r = c.root((r) => {
			g = gate(r);
			r.spawn((cx) => {
				const tag = cx.get(s);
				cx.suspend(g.task, (v) => {
					got.push(tag + v);
				});
			});
		});
		c.set(s, "b");
		g.resolve(1);
		await settle();
		expect(got).toEqual(["b1"]);
		c.dispose(r);
	});

	test("disposing the waiting node before the task settles drops the callback", async () => {
		const got: unknown[] = [];
		let g!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; }, spawn;
		const r = c.root((r) => {
			g = gate(r);
			spawn = r.spawn((cx) => {
				cx.suspend(g.task, (v) => {
					got.push(v);
				});
			});
		});
		c.dispose(spawn);
		g.resolve(1);
		await settle();
		expect(got).toEqual([]);
		c.dispose(r);
	});

	test("disposing the awaited task fails a waiter with no onReject", async () => {
		const errors: unknown[] = [];
		let inner, task!: Task<unknown>;
		const r = c.root((r) => {
			inner = r.root((r2) => {
				task = r2.task((cx) => cx.suspend(new Promise(() => {})));
			});
			r.spawn((cx) => {
				cx.recover((err) => {
					errors.push((err.error as Error).message);
					return true;
				});
				cx.suspend(task, () => {});
			});
		});
		c.dispose(inner);
		await settle();
		expect(errors).toEqual(["Awaited task was disposed"]);
		c.dispose(r);
	});

	test("disposing the awaited task calls onReject with a PANIC Defect", async () => {
		const errors: ((string | DefectType)[])[] = [];
		let inner, task!: Task<unknown>;
		const r = c.root((r) => {
			inner = r.root((r2) => {
				task = r2.task((cx) => cx.suspend(new Promise(() => {})));
			});
			r.spawn((cx) => {
				cx.suspend(task, () => {}, (err) => {
					errors.push([err.type, (err.error as Error).message]);
				});
			});
		});
		c.dispose(inner);
		await settle();
		expect(errors).toEqual([[Defect.Panic, "Awaited task was disposed"]]);
		c.dispose(r);
	});

	test("reads in a deferred callback are tracked", async () => {
		const s = c.signal(1);
		const got: unknown[] = [];
		let g!: ReturnType<typeof gate<number>>;
		const r = c.root((r) => {
			g = gate<number>(r);
			r.spawn((cx) => {
				cx.suspend(g.task, (v) => {
					got.push(v + cx.get(s));
				});
			});
		});
		g.resolve(10);
		await settle();
		expect(got).toEqual([11]);
		c.set(s, 2);
		await settle();
		expect(got).toEqual([11, 12]);
		c.dispose(r);
	});

	test("a callback sees the task's dependents as updated", async () => {
		const s = c.signal(1);
		const got: number[][] = [];
		const r = c.root((r) => {
			const task = r.task((cx) => {
				const v = cx.get(s);
				return cx.suspend(tick(), () => v);
			});
			const tenfold = r.compute(task, (v) => v! * 10);
			r.spawn((cx) => {
				cx.suspend(task, (v) => {
					got.push([v, cx.get(tenfold)]);
				});
			});
		});
		await settle();
		c.set(s, 2);
		await settle();
		expect(got).toEqual([[1, 10], [2, 20]]);
		c.dispose(r);
	});

	test("a second suspend while one is pending throws", async () => {
		let g!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; }, h!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; }, caught;
		const r = c.root((r) => {
			g = gate(r);
			h = gate(r);
			r.spawn((cx) => {
				cx.suspend(g.task, () => {});
				try {
					cx.suspend(h.task, () => {});
				} catch (err) {
					caught = err;
				}
			});
		});
		expect(caught).toBeInstanceOf(Error);
		g.resolve(1);
		h.resolve(1);
		await settle();
		c.dispose(r);
	});

	test("a callback suspend after any other suspend in the fn throws: a promise, a settled task or a value", () => {
		const caught: unknown[] = [];
		const r = c.root((r) => {
			const done = r.task(() => 1);
			const never = new Promise(() => {});
			/** One per kind: suspend() has no overload for their union. */
			const firsts: ((cx: SpawnReader) => void)[] = [
				(cx) => cx.suspend(never),
				(cx) => cx.suspend(done),
				(cx) => cx.suspend(5),
			];
			for (const first of firsts) {
				r.spawn((cx) => {
					first(cx);
					try {
						cx.suspend(done, () => {});
					} catch (err) {
						caught.push(err.message);
					}
				});
			}
		});
		expect(caught).toEqual(Array(3).fill("Cannot call suspend() on a node that is already suspended"));
		c.dispose(r);
	});
});

describe("c.suspend(tasks, onResolve, onReject)", () => {
	test("settled tasks call onResolve once the fn returns, with every value", () => {
		const got: unknown[] = [];
		const r = c.root((r) => {
			const a = r.task((cx) => cx.suspend((resolve) => resolve(1)));
			const b = r.task((cx) => cx.suspend((resolve) => resolve(2)));
			r.spawn((cx) => {
				cx.suspend([a, b], (values) => {
					got.push(values);
				});
				got.push("after");
			});
		});
		expect(got).toEqual(["after", [1, 2]]);
		c.dispose(r);
	});

	test("loading tasks call onResolve once all have settled", async () => {
		const got: unknown[] = [];
		let a!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; }, b!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; };
		const r = c.root((r) => {
			a = gate(r);
			b = gate(r);
			r.spawn((cx) => {
				cx.suspend([a.task, b.task], (values) => {
					got.push(values);
				});
			});
		});
		b.resolve("b");
		await settle();
		expect(got).toEqual([]);
		a.resolve("a");
		await settle();
		expect(got).toEqual([["a", "b"]]);
		c.dispose(r);
	});

	test("a task settles with what onResolve returns for the snapshot", async () => {
		let a!: ReturnType<typeof gate<number>>, b!: ReturnType<typeof gate<number>>, sum!: Task<number, undefined>;
		const r = c.root((r) => {
			a = gate<number>(r);
			b = gate<number>(r);
			sum = r.task<number>((cx) => {
				cx.suspend([a.task, b.task], ([x, y]) => x + y);
			});
		});
		a.resolve(2);
		b.resolve(3);
		await settle();
		expect(c.peek(sum)).toBe(5);
		c.dispose(r);
	});

	test("a failing member calls onReject", async () => {
		let a!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; }, b!: { task: Task<unknown, undefined>; resolve: (v: unknown) => void; reject: (e: unknown) => void; };
		const errors: unknown[] = [];
		const r = c.root((r) => {
			a = gate(r);
			b = gate(r);
			r.spawn((cx) => {
				cx.suspend(
					[a.task, b.task],
					() => {},
					(err) => {
						errors.push(err.error);
					}
				);
			});
		});
		a.reject("first");
		await settle();
		expect(errors).toEqual(["first"]);
		c.dispose(r);
	});

	test("a settled failing member calls onReject synchronously", () => {
		const errors: unknown[] = [];
		const r = c.root((r) => {
			const a = r.task((cx) => cx.suspend((resolve, reject) => reject("bad")));
			r.spawn((cx) => {
				cx.suspend([a], () => {}, (err) => {
					errors.push(err.error);
				});
			});
		});
		expect(errors).toEqual(["bad"]);
		c.dispose(r);
	});
});

describe("settle order", () => {
	/**
	 * A task's waiters resume after its subscribers are marked stale, so
	 * an array await whose members depend on each other gets a snapshot
	 * from one moment.
	 */
	test("the callback form over dependent tasks sees one consistent snapshot", async () => {
		const s = c.signal(1);
		const seen: [number, number][] = [];
		const r = c.root((r) => {
			const t = r.task((cx) => {
				const v = cx.get(s);
				return cx.suspend(new Promise<void>((res) => setTimeout(res, 1)), () => v);
			});
			const d = r.task((cx) => Promise.resolve(cx.get(t)! * 10));
			r.spawn((cx) => {
				cx.suspend([t, d], (values) => {
					seen.push(values);
				});
			});
		});
		await new Promise<void>((res) => setTimeout(res, 20));
		expect(seen).toEqual([[1, 10]]);
		c.set(s, 2);
		await new Promise<void>((res) => setTimeout(res, 20));
		expect(seen).toEqual([[1, 10], [2, 20]]);
		c.dispose(r);
	});

	/** A callback waiter runs before the task's readers, so its write
	 *  and the settle reach a reader of both in one run. */
	test("a waiter's callback write and the settle reach an effect in one tick", async () => {
		const d = deferred();
		const s = c.signal(0);
		const seen: unknown[][] = [];
		const r = c.root((c) => {
			const t = c.task((c) => c.suspend(d.promise, (x) => x), 0);
			c.spawn((c) => {
				c.suspend(t, (v) => {
					c.set(s, v);
				});
			});
			c.effect((c) => {
				seen.push([c.get(t), c.get(s)]);
			});
		});
		d.resolve(1);
		await settle();
		expect(seen).toEqual([[0, 0], [1, 1]]);
		c.dispose(r);
	});

	/** Waiter 1 is a task, whose settle runs an effect that disposes
	 *  waiter 2's root. The waiters a settle resumes run before any
	 *  effect, as one tick with it: waiter 2 gets the value, and the
	 *  effect disposes it after. */
	test("the waiters a settle resumes all run before an effect that one of their settles sets off", () => {
		let resolveT!: (value: unknown) => void, t!: Task<void>;
		const log: string[] = [];
		const r1 = c.root((c) => {
			t = c.task((c) => {
				c.suspend((res) => {
					resolveT = res;
				});
			});
		});
		let r2!: Root;
		const r3 = c.root((c) => {
			const w1 = c.task((c) => c.suspend(t, (v) => "w1:" + v));
			c.effect((c) => {
				if (c.get(w1) !== void 0) {
					log.push("dispose r2");
					c.dispose(r2);
				}
			});
		});
		r2 = c.root((c) => {
			c.spawn((c) => {
				c.suspend(t, (v) => {
					log.push("w2 " + v);
				});
			});
		});
		resolveT(1);
		expect(log).toEqual(["w2 1", "dispose r2"]);
		expect(r2.is(Status.Disposed)).toBe(true);
		c.dispose(r3);
		c.dispose(r1);
	});
});

/**
 * A settle delivers to its waiters as a transaction: a dispose made
 * from an earlier waiter's callback is queued, the later waiter still
 * gets the settle, and the drain disposes it afterwards.
 */
describe("a waiter disposed while a settle delivers to it", () => {
	test("a callback waiter disposed by an earlier waiter's callback is disposed once the settle has delivered", async () => {
		const seen: unknown[] = [];
		let resolveTask!: (value: number) => void;
		let other!: Root;
		const r = c.root((r) => {
			const task = r.task<number>((cx) => cx.suspend<number>((resolve) => {
				resolveTask = resolve;
			}));
			r.spawn((cx) => cx.suspend(task, () => {
				cx.dispose(other);
			}));
			other = r.root((r2) => {
				r2.spawn((cx) => cx.suspend(task, (v: unknown) => seen.push(v)));
			});
		});
		resolveTask(1);
		await settle();
		expect(seen).toEqual([1]);
		expect(other.is(Status.Disposed)).toBe(true);
		c.dispose(r);
	});

	test("a callback waiter without onReject, disposed by an earlier waiter's onReject during a failing settle: its recover takes the error, then it is disposed, and nothing escapes reject()", async () => {
		let rejectTask!: (error?: unknown) => void;
		let other!: Root;
		let spawn2!: Spawn;
		let thrown = null;
		const recovered: unknown[] = [];
		const r = c.root((r) => {
			const task = r.task((cx) => cx.suspend((resolve, reject) => {
				rejectTask = reject;
			}));
			r.spawn((cx) => {
				cx.recover(() => true);
				cx.suspend(task, () => { }, () => cx.dispose(other));
			});
			other = r.root((r2) => {
				spawn2 = r2.spawn((cx) => {
					cx.recover((e) => {
						recovered.push([e.type, e.error, spawn2.is(Status.Disposed)]);
						return true;
					});
					cx.suspend(task, () => { });
				});
			});
		});
		try {
			rejectTask("bad");
		} catch (err) {
			thrown = err;
		}
		await settle();
		expect(thrown).toBe(null);
		expect(recovered).toEqual([[Defect.Panic, "bad", false]]);
		expect(spawn2.is(Status.Disposed)).toBe(true);
		c.dispose(r);
	});

	test("an array waiter disposed by an earlier waiter's callback is disposed once the settle has delivered", async () => {
		const seen: unknown[] = [];
		let spawn2!: Spawn;
		let resolveTask!: (value: unknown) => void;
		let other!: Root;
		const r = c.root((r) => {
			const task = r.task((cx) => cx.suspend((resolve) => {
				resolveTask = resolve;
			}));
			r.spawn((cx) => cx.suspend(task, () => cx.dispose(other)));
			other = r.root((r2) => {
				spawn2 = r2.spawn((cx) => {
					cx.suspend([task], ([v]) => {
						seen.push({ resumed: v, spawnDisposed: spawn2.is(Status.Disposed) });
					});
				});
			});
		});
		resolveTask(1);
		await settle();
		expect(seen).toEqual([{ resumed: 1, spawnDisposed: false }]);
		expect(spawn2.is(Status.Disposed)).toBe(true);
		c.dispose(r);
	});
});

describe("a run that ends before its callbacks run", () => {
	test("a fn that throws after a callback suspend fails with its own error, and the callback never runs", async () => {
		const d = deferred();
		const p = deferred();
		const src = c.task((c) => c.suspend(d.promise));
		const log: string[] = [];
		let res!: (value?: unknown) => void;
		const onTask = c.task((c) => {
			c.suspend(src, (v) => {
				log.push("task cb " + v);
				return "cb:" + v;
			});
			throw new Error("boom");
		});
		const onPromise = c.task((c) => {
			c.suspend(p.promise, () => {
				log.push("promise cb");
			});
			throw new Error("boom");
		});
		const onSetup = c.task((c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
			throw new Error("boom");
		});
		const sp = c.spawn((c) => {
			c.recover((e) => {
				log.push("recover " + (e.error as Error).message);
			});
			c.suspend(src, (v) => {
				log.push("spawn cb " + v);
			});
			throw new Error("boom");
		});
		d.resolve(1);
		p.resolve(2);
		res("late");
		await settle();
		expect(log).toEqual(["recover boom"]);
		for (const t of [onTask, onPromise, onSetup]) {
			expect(t.is(Status.Error)).toBe(true);
			expect((c.peek(t) as Defect<Error>).error.message).toBe("boom");
		}
		expect(sp.is(Status.Loading)).toBe(false);
	});

	test("a throwing onResolve does not call onReject, and a throwing onReject fails the task with what it threw", async () => {
		const calls: string[] = [];
		const r = c.root((r) => {
			const ok = r.task(() => 1);
			const bad = r.task(() => {
				throw new Error("first");
			});
			const a = r.task((cx) =>
				cx.suspend(
					ok,
					() => {
						throw new Error("in resolve");
					},
					() => {
						calls.push("reject");
						return "fallback";
					}
				)
			);
			const b = r.task((cx) =>
				cx.suspend(
					bad,
					() => 1,
					() => {
						throw new Error("second");
					}
				)
			);
			expect(calls).toEqual([]);
			expect((c.peek(a) as Defect<Error>).error.message).toBe("in resolve");
			expect((c.peek(b) as Defect<Error>).error.message).toBe("second");
		});
		c.dispose(r);
	});

	test("a promise onReject returns is adopted, and the task settles with what it gives", async () => {
		let t!: Task<string>;
		const r = c.root((r) => {
			const bad = r.task((cx) => cx.suspend(tick(), () => {
				throw new Error("bad");
			}));
			t = r.task((cx) =>
				cx.suspend(
					bad,
					(v) => v,
					(e) => Promise.resolve("recovered:" + (e.error as Error).message)
				)
			);
			r.effect((cx) => cx.get(t));
		});
		await settle();
		expect(c.peek(t)).toBe("recovered:bad");
		expect(t.is(Status.Loading)).toBe(false);
		c.dispose(r);
	});

	test("a rejected task hands onReject its REJECT Defect; without one, a spawn's recover gets a PANIC and a task fails with the same Defect", async () => {
		const d = deferred();
		const t = c.task((c) => c.suspend(d.promise, () => c.reject("nope")));
		const seen: (unknown[] | string)[] = [];
		c.spawn((c) => {
			c.suspend(t, () => {}, (e) => {
				seen.push(["onReject", e.type, e.error]);
			});
		});
		c.spawn((c) => {
			c.recover((e) => {
				seen.push(["recover", e.type, e.error]);
			});
			c.suspend(t, () => seen.push("resolved"));
		});
		const w = c.task((c) => c.suspend(t, (v) => v));
		d.resolve();
		await settle();
		expect(seen).toEqual([["onReject", Defect.Reject, "nope"], ["recover", Defect.Panic, "nope"]]);
		expect(c.peek(w)).toBe(c.peek(t));
	});
});

describe("callback waiters across the task's re-runs", () => {
	test("a spawn that read a settled task through c.suspend() can suspend with callbacks in its next run", async () => {
		const s = c.signal(0);
		const log: string[] = [];
		const errs: unknown[] = [];
		let t2!: Task<number>;
		const r = c.root((r) => {
			const t = r.task(() => 7);
			r.spawn((cx) => {
				cx.recover((e) => {
					errs.push(e.error);
				});
				if (cx.get(s) === 0) {
					cx.suspend(t);
					log.push("sync");
				} else {
					cx.suspend(t, (v) => {
						log.push("cb " + v);
					});
				}
			});
			t2 = r.task((cx) => (cx.get(s) === 0 ? cx.suspend(t) : cx.suspend(t, (v) => v + 1)));
			r.effect((cx) => cx.get(t2));
		});
		c.set(s, 1);
		await settle();
		expect(errs).toEqual([]);
		expect(log).toEqual(["sync", "cb 7"]);
		expect(t2.is(Status.Error)).toBe(false);
		expect(c.peek(t2)).toBe(8);
		c.dispose(r);
	});

	/** Every waiter of one settle is resumed in one transaction, so a
	 *  write one of them makes lands after all have seen the value; then
	 *  each follows the task to its new value. */
	test("a callback waiter that writes the task's dep: every waiter sees the settled value, then all follow the task to the new one", async () => {
		const s = c.signal(0);
		const ds = [deferred(), deferred()];
		const log: string[] = [];
		let t!: Task<unknown>;
		const r = c.root((r) => {
			t = r.task((cx) => {
				const n = cx.get(s);
				return cx.suspend(ds[n].promise, (v) => v);
			});
			r.spawn((cx) => {
				cx.suspend(t, (v) => {
					log.push("A" + v);
				});
			});
			r.spawn((cx) => {
				cx.suspend(t, (v) => {
					log.push("B" + v);
					if (v === "x") {
						cx.set(s, 1);
					}
				});
			});
			r.spawn((cx) => {
				cx.suspend(t, (v) => {
					log.push("C" + v);
				});
			});
		});
		ds[0].resolve("x");
		await settle();
		expect(log).toEqual(["Ax", "Bx", "Cx"]);
		expect(t.is(Status.Loading)).toBe(true);
		ds[1].resolve("y");
		await settle();
		expect(log.slice().sort()).toEqual(["Ax", "Ay", "Bx", "By", "Cx", "Cy"]);
		c.dispose(r);
	});

	test("a waiter that also reads the task runs its callback once per settle, however the task ends loading", async () => {
		const shapes = [
			(c: TaskReader, v: number) => v,
			(c: TaskReader, v: number, src: Task<string>) => c.suspend(src, (x) => x + v)
		];
		for (const shape of shapes) {
			const s = c.signal(0);
			const src = c.task(() => "src");
			const t = c.task((c) => {
				const v = c.get(s);
				if (v === 0) {
					return c.suspend(new Promise(() => {}));
				}
				return shape(c, v, src);
			}, "seed");
			const log = [];
			c.spawn((c) => {
				const p = c.loading(t);
				c.suspend(t, (v) => {
					log.push([p, v]);
				});
			});
			c.set(s, 1);
			await settle();
			expect(log.length).toBe(1);
		}
	});
});

describeSrc("links a callback step leaves", () => {
	/** How many links a sender's subscriber lists hold. */
	const links = (s: Pick<SenderFields, "_sub1" | "_subs">) => (s._sub1 !== null ? 1 : 0) + (s._subs !== null ? s._subs.length / 2 : 0);

	test("a dep read by the fn and by its step's callback is linked once, however often the node runs", () => {
		const s = c.signal(0);
		const done = c.task(() => 5);
		c.peek(done);
		let seen = 0;
		const sp = c.spawn((cx) => {
			cx.get(s);
			cx.suspend(done, (v) => {
				seen = cx.get(s) + v;
			});
		});
		const t = c.task((cx) => {
			cx.get(s);
			return cx.suspend(done, (v) => cx.get(s) + v);
		});
		const ef = c.effect((cx) => {
			cx.get(t);
		});
		const first = links(s);
		for (let i = 1; i <= 5; i++) {
			c.set(s, i);
		}
		expect(seen).toBe(10);
		expect(c.peek(t)).toBe(10);
		expect(links(s)).toBe(first);
		expect(first).toBe(2);
		c.dispose(ef);
		c.dispose(sp);
	});

	/** A held callback runs after the run's deps are tracked, so a read
	 *  made only there re-runs the node, and links once. */
	test("reads in a held task callback re-run the node, without piling up links", () => {
		const s = c.signal(0);
		let runs = 0;
		const r = c.root((r) => {
			const t = r.task((cx) => cx.suspend((res) => res(1)));
			r.spawn((cx) => {
				runs++;
				cx.suspend(t, () => {
					cx.get(s);
				});
			});
		});
		expect(runs).toBe(1);
		c.set(s, 1);
		c.set(s, 2);
		expect(runs).toBe(3);
		expect(links(s)).toBe(1);
		c.dispose(r);
	});
});

describe("a callback suspend that a re-run drops", () => {
	test("lets go of its callbacks", async () => {
		const never = new Promise(() => { });
		const s = c.signal(0);
		let ref!: WeakRef<(v: unknown) => unknown>;
		const r = c.root((r) => {
			const t = r.task((c) => c.suspend(never));
			r.spawn((c) => {
				if (c.get(s) === 0) {
					(() => {
						const cb = (v: unknown) => v;
						ref = new WeakRef(cb);
						c.suspend(t, cb, (e) => e);
					})();
				}
			});
		});
		await settle();
		c.set(s, 1);
		await settle();
		await expectCollected([ref]);
		expect(ref.deref()).toBeUndefined();
		c.dispose(r);
	});
});
