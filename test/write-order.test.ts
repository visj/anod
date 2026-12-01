import { describe, describeSrc, test, expect, thrown, errorsOf } from "#test-runner";
import { c, Status, Defect } from "#anod";
import type { Compute, Effect } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

/** A hand-made thenable: the test answers it, synchronously, through f or r. */
type Gate = PromiseLike<number> & { f: (v: number) => void; r: (e: unknown) => void };
function gate(): Gate {
	const g = {
		f: (_v: number) => {},
		r: (_e: unknown) => {},
		then(f: (v: number) => void, r: (e: unknown) => void) {
			g.f = f;
			g.r = r;
			return g;
		},
	};
	return g as unknown as Gate;
}

/*
 * One write queue: every write of a tick lands in the order it was made,
 * whatever it writes. A signal's, a compute's, a task's and a channel's
 * writes, a touch, and a post's place in its channel's log share it.
 * What a write sets off that runs user code (a waiter's step, a post's
 * request, a superseded load's cleanups) runs once every write of the
 * tick has landed.
 */

describe("a task's writes, in order with the tick's other writes", () => {
	test("a touch after a write to the task: fn gets the value the write left", async () => {
		const old = { n: 0 };
		const t = c.task(async () => old);
		await settle();
		const fresh = { n: 1 };
		let got: { n: number } | null = null;
		c.batch(() => {
			c.set(t, fresh);
			c.touch(t, (v) => {
				got = v;
				v.n += 10;
			});
		});
		expect(got).toBe(fresh);
		expect(c.peek(t)).toEqual({ n: 11 });
		expect(old).toEqual({ n: 0 });
	});

	test("from a run, a touch after an updater on the task: fn sees the updater's result", async () => {
		const t = c.task(async () => ({ n: 0 }));
		await settle();
		const go = c.signal(0);
		let got = -1;
		const r = c.root((r) => {
			r.effect(go, (v, c) => {
				if (v > 0) {
					c.set(t, (p) => ({ n: p.n + 1 }));
					c.touch(t, (p) => {
						got = p.n;
					});
				}
			});
		});
		c.set(go, 1);
		expect(got).toBe(1);
		c.dispose(r);
	});

	test("an updater of a signal written after the task sees the task's write", async () => {
		const t = c.task(async () => 1);
		await settle();
		const s = c.signal(0);
		let seen = -1;
		c.batch(() => {
			c.set(t, 5);
			c.set(s, () => {
				seen = c.peek(t) as number;
				return 1;
			});
		});
		expect(seen).toBe(5);
	});
});

describe("a post's place, in order with the tick's plain writes", () => {
	test("in one batch, c.set(ch, v) then a post that writes: the post's write shows, and stays when it settles", () => {
		const ch = c.channel(1);
		let answer!: () => void;
		c.batch(() => {
			c.set(ch, 5);
			c.post(ch, (p) => {
				p.set(ch, 9);
				p.suspend((res) => {
					answer = res;
				});
			});
		});
		expect(c.peek(ch)).toBe(9);
		answer();
		expect([c.peek(ch), ch.is(Status.Loading)]).toEqual([9, false]);
	});

	test("in one batch, a plain updater then a post's updater apply in that order", () => {
		const ch = c.channel(1);
		c.batch(() => {
			c.set(ch, (v) => v + 100);
			c.post(ch, (p) => {
				p.set(ch, (v) => v * 2);
			});
		});
		expect(c.peek(ch)).toBe(202);
	});

	test("in a root's fn, r.set(ch, v) then r.post(ch, ...) with no request: the post's write is the value", () => {
		const ch = c.channel(1);
		const r = c.root((r) => {
			r.set(ch, 5);
			r.post(ch, (p) => {
				p.set(ch, 9);
			});
		});
		expect([c.peek(ch), ch.is(Status.Loading)]).toEqual([9, false]);
		c.dispose(r);
	});

	test("a post made after a plain write, then another plain write: the channel shows the last", () => {
		const ch = c.channel(1);
		let answer!: () => void;
		c.batch(() => {
			c.set(ch, 5);
			c.post(ch, (p) => {
				p.set(ch, 9);
				p.suspend((res) => {
					answer = res;
				});
			});
			c.set(ch, 7);
		});
		expect(c.peek(ch)).toBe(7);
		answer();
		expect([c.peek(ch), ch.is(Status.Loading)]).toEqual([7, false]);
	});
});

describe("what a write sets off runs once the tick's writes have landed", () => {
	test("a waiter resumed by a task write reads the whole batch", async () => {
		const t = c.task(() => new Promise<number>(() => {}), 0);
		const s = c.signal(0);
		const seen: string[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				c.suspend(t, (v) => {
					seen.push(v + "/" + c.peek(s));
				});
			});
		});
		c.batch(() => {
			c.set(t, 1);
			c.set(s, 2);
		});
		expect(seen).toEqual(["1/2"]);
		c.dispose(r);
	});
});

describe("a settle and what its waiters write reach a reader in one run", () => {
	/** A waiter's step runs in the write phase, before any effect,
	 *  whether the task settled by a resolve or by a write. */
	for (const how of ["a resolve", "a write"]) {
		test(`settled by ${how}`, () => {
			let answer!: (v: number) => void;
			const s = c.signal(0);
			const seen: number[][] = [];
			let t!: ReturnType<typeof c.task<number>>;
			const r = c.root((r) => {
				t = r.task<number>((c) => c.suspend((res: (v: number) => void) => {
					answer = res;
				}), 0);
				r.spawn((c) => {
					c.suspend(t, (v) => {
						c.set(s, v);
					});
				});
				r.effect((c) => {
					seen.push([c.get(t), c.get(s)]);
				});
			});
			if (how === "a resolve") {
				answer(1);
			} else {
				c.set(t, 1);
			}
			expect(seen).toEqual([[0, 0], [1, 1]]);
			c.dispose(r);
		});
	}
});

describe("a step that writes what its node reads, then throws", () => {
	/** Its value would wait behind its writes, which make the run stale,
	 *  and be dropped for the re-run. Its failure settles at once instead,
	 *  as a sync run's throw does. */
	test("its error reaches its recover handler, and the re-run follows", () => {
		const s = c.signal(0);
		const log: string[] = [];
		const g = gate();
		c.root((r) => {
			r.spawn((cx) => {
				const v = cx.get(s);
				log.push("run " + v);
				cx.recover((e) => {
					log.push("handler " + e.error);
				});
				if (v === 0) {
					cx.suspend(g, () => {
						cx.set(s, 1);
						throw "boom";
					});
				}
			});
		});
		g.f(1);
		expect(log).toEqual(["run 0", "handler boom", "run 1"]);
	});

	test("with no handler, the caller of resolve gets it", () => {
		const s = c.signal(0);
		const g = gate();
		c.root((r) => {
			r.spawn((cx) => {
				if (cx.get(s) === 0) {
					cx.suspend(g, () => {
						cx.set(s, 1);
						throw "boom";
					});
				}
			});
		});
		expect(errorsOf(thrown(() => g.f(1)))).toEqual(["boom"]);
	});
});

describe("c.touch(task, fn) on a failed task", () => {
	/**
	 * basics.md, c.touch(): "It lands as `c.set()` does, `fn` included:
	 * from outside any run, `fn` runs at once, on what a read gives; from a
	 * run, it is queued, and runs when the tick's writes land, on what the
	 * writes queued before it left." An updater on a failed task gets its
	 * last good value, and so does a touch's fn, wherever it is called:
	 * never the Defect a read gives.
	 */
	test("from outside any run, fn gets the value before the failure, as it does in a batch", async () => {
		const fail = c.signal(false);
		const t = c.task(async (c) => {
			if (c.get(fail)) {
				throw new Error("down");
			}
			return { n: 1 };
		});
		await settle();
		c.set(fail, true);
		c.peek(t);
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		const got: unknown[] = [];
		c.batch(() => c.touch(t, (v) => got.push(v)));
		c.touch(t, (v) => got.push(v));
		expect(got[0]).toEqual({ n: 1 });
		expect(got[1] instanceof Defect).toBe(false);
		expect(got[1]).toEqual({ n: 1 });
	});
});

describeSrc("a refresh and a dispose in one tick", () => {
	/** An effect is marked scheduled when its refresh is queued, and an
	 *  owner whose child was disposed is marked to have its owned list
	 *  compacted: the two marks share a bit, and neither may eat the other. */
	test("an effect refreshed in the tick its child is disposed runs again, and its owned list is compacted", () => {
		const s = c.signal(0);
		let runs = 0;
		let child!: Compute<number>;
		let e!: Effect;
		const r = c.root((r) => {
			e = r.effect((c) => {
				runs++;
				c.get(s);
				if (runs === 1) {
					child = c.compute(() => 1);
					c.compute(() => 2);
				}
			});
		});
		c.batch(() => {
			c.dispose(child);
			c.refresh(e);
		});
		expect(runs).toBe(2);
		expect(e._flag & 4).toBe(0);
		c.dispose(r);
	});
});
