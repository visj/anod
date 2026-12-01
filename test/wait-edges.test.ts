import { describe, test, expect, deferred, msg } from "#test-runner";
import { c, Status } from "#anod";
import type { Defect, Spawn, Task } from "#anod";

/**
 * Waits at their edges: a soft-shielded waiter that reads what it waits
 * on, an array member disposed or settled in the tick another settles,
 * an array blocked on thenables alone, a waiter that reads a member as
 * well, a wait cycle an array closes, a step that settles another
 * task mid-walk, and a long chain of waiters.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};
const never = new Promise<never>(() => { });

describe("a soft-shielded waiter that reads the task it waits on", () => {
	/**
	 * The guide: docs/guide/async.md, c.shield(): "A change waits. It
	 * doesn't abort the run. The run settles as it would, and its readers
	 * and waiters see what it landed. Then the node runs once more on the
	 * latest values". And "Loading task: ... When the task settles, the step
	 * runs".
	 */
	test("runs its step when the task re-runs to a value at once, then runs again", async () => {
		const s = c.signal(0);
		const log: string[] = [];
		let w!: Spawn;
		c.root((r) => {
			const t = r.task<number>((c) => {
				const v = c.get(s);
				return v === 0 ? c.suspend(never) : v;
			});
			w = r.spawn((c) => {
				c.shield();
				log.push("run " + c.get(t));
				c.suspend(t, (v) => {
					log.push("step " + v);
				});
			});
		});
		c.set(s, 1);
		await settle();
		expect(log).toEqual(["run undefined", "step 1", "run 1", "step 1"]);
		expect(w.is(Status.Loading)).toBe(false);
	});

	/**
	 * The guide: as above.
	 */
	test("a soft-shielded task settles, and its reader sees the value", async () => {
		const s = c.signal(0);
		const seen: unknown[] = [];
		c.root((r) => {
			const t = r.task<number>((c) => {
				const v = c.get(s);
				return v === 0 ? c.suspend(never) : v;
			});
			const w = r.task<number>((c) => {
				c.shield();
				c.get(t);
				return c.suspend(t, (v) => v * 2);
			});
			r.effect((c) => {
				seen.push(c.get(w));
			});
		});
		c.set(s, 1);
		await settle();
		expect(seen[seen.length - 1]).toBe(2);
	});
});

describe("a disposed member of an array wait, another member settling in the same tick", () => {
	/**
	 * The guide: docs/guide/async.md, Stale activation safety: "When a task
	 * is disposed, the nodes waiting on it are rejected once the disposal
	 * has finished, with a Defect of type panic ("Awaited task was
	 * disposed") ... Every waiter gets the same value".
	 */
	test("the array waiter gets the disposal's PANIC, the same Defect as a single waiter", async () => {
		let single: Defect<unknown> | null = null;
		let array: Defect<unknown> | null = null;
		let x!: Task<number>, t!: Task<number>;
		c.root((r) => {
			x = r.task<number>(() => never);
			t = r.task<number>(() => never);
			r.spawn((c) => {
				c.suspend(t, () => { }, (e) => {
					single = e;
				});
			});
			r.spawn((c) => {
				c.suspend([x, t], () => { }, (e) => {
					array = e;
				});
			});
		});
		c.batch(() => {
			c.dispose(t);
			c.set(x, 1);
		});
		await settle();
		expect(msg(array)).toBe("Awaited task was disposed");
		expect(array).toBe(single);
	});
});

describe("an array wait blocked only on thenables", () => {
	/**
	 * The guide: docs/guide/async.md: "When a task is disposed, the nodes
	 * waiting on it are rejected once the disposal has finished, with a
	 * Defect of type panic ("Awaited task was disposed")". ArrayWait's own
	 * comment: "It is a waiter of each task, settled ones too, while the
	 * wait is live ... the disposal of any one rejects the wait with the
	 * disposal's PANIC".
	 */
	test("a settled member's disposal rejects the wait at once, without the thenable", async () => {
		const p = deferred<number>();
		let err: Defect<unknown> | null = null;
		let t!: Task<number>;
		c.root((r) => {
			t = r.task(() => 1);
			r.spawn((c) => {
				c.suspend([t, p.promise], () => { }, (e) => {
					err = e;
				});
			});
		});
		c.dispose(t);
		await settle();
		expect(msg(err)).toBe("Awaited task was disposed");
	});

	/**
	 * An array wait is a waiter of every task in it while it is live,
	 * settled ones too (test/suspend-array.test.ts "suspend([tasks])
	 * reloads side by side"), and a task with a waiter runs again as soon
	 * as its dep changes.
	 */
	test("a settled member reloads as soon as its dep changes, while the wait blocks on a thenable", async () => {
		const p = deferred<number>();
		const s = c.signal(0);
		const runs: number[] = [];
		c.root((r) => {
			const t = r.task((c) => {
				const v = c.get(s);
				runs.push(v);
				return v;
			});
			r.spawn((c) => {
				c.suspend([t, p.promise], () => { });
			});
		});
		c.set(s, 1);
		await settle();
		expect(runs).toEqual([0, 1]);
	});
});

describe("a reader of a settled task that is also in the array it waits on", () => {
	/**
	 * The guide: docs/guide/async.md, Spawn: "It runs when created, runs
	 * again when what it reads changes". basics.md: "A dependency that
	 * changes after the write runs the fn again." Without `t` in the array,
	 * the same spawn runs again on the write.
	 */
	test("runs again when a write changes that task while the array waits on another", async () => {
		const runs: unknown[] = [];
		let t!: Task<number>;
		c.root((r) => {
			const x = r.task<number>(() => never);
			t = r.task(() => 1);
			r.spawn((c) => {
				runs.push(c.get(t));
				c.suspend([x, t], () => { });
			});
		});
		c.set(t, 2);
		await settle();
		expect(runs).toEqual([1, 2]);
	});
});

describe("a wait cycle closed by an array, through a task after a loading member", () => {
	/**
	 * The guide: docs/guide/async.md, Task: "A task that waits on a task
	 * which, directly or through other tasks, waits on it back would never
	 * settle. The c.suspend() that closes such a cycle throws "Cycle
	 * detected" instead, so the tasks fail rather than stay loading. The
	 * same goes for an array, and with callbacks, onReject receives the
	 * error."
	 */
	test("onReject gets Cycle detected at the suspend, though a member before it still loads", async () => {
		const gate = deferred<void>();
		let err: Defect<unknown> | null = null;
		let a!: Task<number>, b!: Task<string>;
		c.root((r) => {
			const x = r.task<number>(() => never);
			a = r.task<number>((c) => c.suspend(gate.promise, () => c.suspend([x, b], () => 1, (e) => {
				err = e;
				return -1;
			})));
			/** Bound to a, b waits for a's load. */
			b = r.task(a, (v) => "b" + v);
		});
		gate.resolve();
		await settle();
		expect(msg(err)).toBe("Cycle detected");
	});
});

describe("a step that settles another task mid-walk", () => {
	/** A waiter's step settles a second task with several waiters, one of
	 *  them still to be resumed by the first settle: every step runs once,
	 *  with its own task's value. */
	test("resumes each waiter once", async () => {
		const d = deferred<number>();
		const s = c.signal(0);
		const log: string[] = [];
		c.root((r) => {
			const t1 = r.task<number>(() => d.promise);
			const t2 = r.task<number>((c) => {
				const v = c.get(s);
				return v === 0 ? c.suspend(never) : v;
			});
			r.spawn((c) => {
				c.suspend(t1, (v) => {
					log.push("a1 " + v);
					c.suspend(t2, (w) => {
						log.push("a2 " + w);
					});
				});
			});
			r.spawn((c) => {
				c.suspend(t2, (w) => {
					log.push("x2 " + w);
				});
			});
			r.spawn((c) => {
				c.suspend(t1, (v) => {
					log.push("b1 " + v);
					c.set(s, 7);
				});
			});
			r.spawn((c) => {
				c.suspend([t1, t2], (v) => {
					log.push("c " + v.join(","));
				});
			});
		});
		d.resolve(5);
		await settle();
		expect(log.sort()).toEqual(["a1 5", "a2 7", "b1 5", "c 5,7", "x2 7"]);
	});
});

/*
 * A settle never resumes its waiters nested in itself: each waiter's
 * step is queued, and runs in the flush's write phase, one round per
 * link. A chain of waiters takes no stack, however it settles.
 */
describe("a long chain of tasks, each waiting on the one before", () => {
	function chain(n: number) {
		let resolve!: (v: number) => void;
		let head!: Task<number>;
		let last!: Task<number>;
		const r = c.root((r) => {
			head = r.task<number>((c) => c.suspend((res: (v: number) => void) => {
				resolve = res;
			}));
			let prev = head;
			for (let i = 0; i < n; i++) {
				const p = prev;
				prev = r.task<number>((c) => c.suspend(p, (v) => v + 1));
			}
			last = prev;
		});
		return { r, head, last, resolve: (v: number) => resolve(v) };
	}

	test("10,000 tasks settle when the head's setup resolves", () => {
		const { r, last, resolve } = chain(10000);
		resolve(0);
		expect(last.is(Status.Loading)).toBe(false);
		expect(c.peek(last)).toBe(10000);
		c.dispose(r);
	});

	test("10,000 tasks settle when the head is written", () => {
		const { r, head, last } = chain(10000);
		c.set(head, 5);
		expect(last.is(Status.Loading)).toBe(false);
		expect(c.peek(last)).toBe(10005);
		c.dispose(r);
	});
});

