import { describe, test, expect, collectAsync, expectCollected } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Root, Signal, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

function capture(fn: () => object[]) {
	const nodes = fn();
	return nodes.map((n) => new WeakRef(n));
}

// ─── 1. Pull-flow: c.loading() + c.get() ────────────────────────────────────

describe("pull-flow: c.loading() with tasks", () => {
	test("effect waits for single task then reads value", async () => {
		let resolve!: (value?: unknown) => void;
		const taskA = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));
		let observed = null;
		let runs = 0;

		c.effect((cx) => {
			runs++;
			if (cx.loading(taskA)) {
				return;
			}
			observed = cx.get(taskA);
		});

		expect(runs).toBe(1);
		expect(observed).toBe(null);

		resolve(42);
		await settle();

		expect(runs).toBe(2);
		expect(observed).toBe(42);
	});

	test("effect waits for multiple tasks then combines values", async () => {
		let resolveA!: (value: number) => void, resolveB!: (value: number) => void, resolveC!: (value: number) => void;
		const taskA = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveA = r; }), (v) => v));
		const taskB = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveB = r; }), (v) => v));
		const taskC = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveC = r; }), (v) => v));
		let observed = null;
		let runs = 0;

		c.effect((cx) => {
			runs++;
			if (cx.loading([taskA, taskB, taskC])) {
				return;
			}
			observed = cx.get(taskA)! + cx.get(taskB)! + cx.get(taskC)!;
		});

		expect(runs).toBe(1);
		resolveA(10);
		await settle();
		expect(runs).toBe(2);
		expect(observed).toBe(null); // still pending (B, C)

		resolveB(20);
		await settle();
		expect(runs).toBe(3);
		expect(observed).toBe(null); // still pending (C)

		resolveC(30);
		await settle();
		expect(runs).toBe(4);
		expect(observed).toBe(60);
	});

	test("task re-runs when dep changes, effect re-waits", async () => {
		const s1 = c.signal(1);
		let taskRuns = 0;
		const taskA = c.task((cx) => {
			taskRuns++;
			const v = cx.get(s1);
			return cx.suspend(Promise.resolve(v * 10), (v) => v);
		});
		let observed = null;
		let effectRuns = 0;

		c.effect((cx) => {
			effectRuns++;
			if (cx.loading(taskA)) {
				return;
			}
			observed = cx.get(taskA);
		});

		await settle();
		expect(observed).toBe(10);
		expect(effectRuns).toBe(2); // first: pending, second: settled

		c.set(s1, 2);
		await settle();
		expect(observed).toBe(20);
		expect(taskRuns).toBe(2);
	});

	test("pending returns false immediately for already-settled task", async () => {
		const taskA = c.task((cx) => cx.suspend(Promise.resolve(99), (v) => v));
		await settle();

		let observed = null;
		let runs = 0;
		c.effect((cx) => {
			runs++;
			if (cx.loading(taskA)) {
				return;
			}
			observed = cx.get(taskA);
		});
		expect(runs).toBe(1);
		expect(observed).toBe(99);
	});

	test("pending subscribes: effect re-runs when task settles", async () => {
		let resolve!: (value?: unknown) => void;
		const taskA = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));
		let runs = 0;
		let observed = null;

		c.effect((cx) => {
			runs++;
			if (cx.loading(taskA)) {
				observed = "loading";
				return;
			}
			observed = cx.get(taskA);
		});
		expect(observed).toBe("loading");
		expect(runs).toBe(1);

		resolve(100);
		await settle();
		expect(observed).toBe(100);
		expect(runs).toBe(2);
	});

	test("compute uses pending to derive loading state", async () => {
		let resolve!: (value?: unknown) => void;
		const taskA = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));

		const status = c.compute((cx) => {
			if (cx.loading(taskA)) {
				return "loading";
			}
			return "value:" + cx.get(taskA);
		});

		expect(c.peek(status)).toBe("loading");

		resolve(42);
		await settle();
		expect(c.peek(status)).toBe("value:42");
	});

	test("loading suppresses downstream: effect not notified while task restarts", async () => {
		let resolveA!: (value: unknown) => void;
		const s1 = c.signal(1);
		const taskA = c.task((cx) => {
			cx.get(s1);
			return cx.suspend(new Promise((r) => { resolveA = r; }), (v) => v);
		});
		let effectRuns = 0;

		c.effect((cx) => {
			effectRuns++;
			if (cx.loading(taskA)) {
				return;
			}
			cx.get(taskA);
		});
		expect(effectRuns).toBe(1);

		// Changing s1 triggers task re-run, but loading suppresses downstream.
		// The effect should NOT re-run while the task is loading.
		c.set(s1, 2);
		await settle();
		expect(effectRuns).toBe(1);

		resolveA(99);
		await settle();
		expect(effectRuns).toBe(2); // settled — now effect runs
	});
});

// ─── 2. c.suspend(nativePromise) leak tests ─────────────────────────────────

describe("suspend(promise): memory safety", () => {
	test("discarded promise does not retain spawn after re-run", async () => {
		const s1 = c.signal(1);
		const promises: WeakRef<Promise<number>>[] = [];

		const r = c.root((r) => {
			r.spawn((cx) => {
				const v = cx.get(s1);
				const p = new Promise<number>((resolve) => {
					// Intentionally never resolve some of these
					if (v > 3) {
						resolve(v);
					}
				});
				promises.push(new WeakRef(p));
				cx.suspend(p, () => {});
			});
		});

		await settle();
		// Trigger multiple re-runs to create abandoned promises
		c.set(s1, 2); await settle();
		c.set(s1, 3); await settle();
		c.set(s1, 4); await settle();
		c.set(s1, 5); await settle();

		c.dispose(r);
		await collectAsync();

		// The old promises should be collectible (not held by spawn)
		let collected = 0;
		for (const ref of promises) {
			if (!ref.deref()) {
				collected++;
			}
		}
		// At least the first few should be collected (never resolved, spawn moved on)
		expect(collected).toBe(promises.length);
	});

	test("rapid signal updates: spawn doesn't crash or hang", async () => {
		const s1 = c.signal(0);
		let runs = 0;

		const r = c.root((r) => {
			r.spawn((cx) => {
				runs++;
				cx.get(s1);
				cx.suspend(new Promise<void>((resolve) => setTimeout(resolve, 50)), () => {});
			});
		});

		// Fire off many re-runs rapidly
		for (let i = 1; i <= 10; i++) {
			c.set(s1, i);
			await tick();
		}
		await settle();
		// Should have re-run for each signal change (or at least several)
		expect(runs >= 5).toBe(true);

		c.dispose(r);
	});

	test("task: stale activation promise is discarded", async () => {
		let resolvers: { v: number; resolve: (value: number) => void }[] = [];
		const s1 = c.signal(1);

		const taskA = c.task((cx) => {
			const v = cx.get(s1);
			return cx.suspend(new Promise<number>((resolve) => {
				resolvers.push({ v, resolve });
			}), (v) => v);
		});

		// Subscribe an effect to make the task eager (FLAG_EAGER via suspend)
		let observed = null;
		c.spawn((cx) => {
			cx.suspend(taskA, (v) => {
				observed = v;
			});
		});

		await tick();
		expect(taskA.is(Status.Loading)).toBe(true);
		expect(resolvers.length).toBe(1);

		// Re-run the task by changing dep (task is eager due to awaiter)
		c.set(s1, 2);
		await settle();
		expect(resolvers.length).toBe(2);

		// Resolve the SECOND (current) promise first
		resolvers[1].resolve(222);
		await settle();

		expect(taskA.is(Status.Loading)).toBe(false);
		expect(c.peek(taskA)).toBe(222);

		// Resolving the first (stale) promise should be a no-op
		resolvers[0].resolve(111);
		await settle();
		expect(c.peek(taskA)).toBe(222); // unchanged
	});

	test("disposed spawn: pending promise resolution is a no-op", async () => {
		let resolve!: (value?: unknown) => void;
		let cleanupRan = false;

		const r = c.root((r) => {
			r.spawn((cx) => {
				cx.cleanup(() => { cleanupRan = true; });
				cx.suspend(new Promise((r2) => { resolve = r2; }), () => {});
			});
		});

		await settle();
		expect(cleanupRan).toBe(false);

		c.dispose(r);
		expect(cleanupRan).toBe(true);

		// Resolving after dispose should do nothing
		resolve(42);
		await settle();
		// No crash, no side effects
	});

	test("spawn re-run revokes the run in flight and clears old promise", async () => {
		const s1 = c.signal(1);
		const revoked: number[] = [];
		let runs = 0;

		const r = c.root((r) => {
			r.spawn((cx) => {
				const run = ++runs;
				cx.revoke(() => { revoked.push(run); });
				cx.get(s1);
				cx.suspend(new Promise(() => {}), () => {}); // never resolves
			});
		});

		await settle();
		expect(revoked).toEqual([]);
		expect(runs).toBe(1);

		c.set(s1, 2); // re-run spawn
		await settle();
		expect(revoked).toEqual([1]); // old run revoked
		expect(runs).toBe(2);

		c.dispose(r);
	});
});

// ─── 3. c.suspend(task) two-way binding leak tests ───────────────────────────

describe("suspend(task): two-way binding lifecycle", () => {
	test("awaiter disposed while waiting: no retained references", async () => {
		let resolve!: (value?: unknown) => void;
		const taskA = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));

		const refs = capture(() => {
			const nodes: Root[] = [];
			const r = c.root((r) => {
				r.spawn((cx) => {
					cx.suspend(taskA, () => {});
				});
			});
			nodes.push(r);
			c.dispose(r);
			return nodes;
		});

		await expectCollected(refs);
		for (const ref of refs) {
			expect(ref.deref()).toBeUndefined();
		}

		// Resolve after disposal — should be a no-op
		resolve(42);
		await settle();
		expect(c.peek(taskA)).toBe(42);
	});

	test("responder disposed while awaiter waiting: awaiter freed", async () => {
		const refs = capture(() => {
			const nodes: (Root | Task<unknown>)[] = [];
			let taskA!: Task<unknown>;
			const r = c.root((r) => {
				taskA = r.task((cx) => cx.suspend(new Promise(() => {}), (v) => v)); // never resolves
				r.spawn((cx) => {
					cx.suspend(taskA, () => {});
				});
				nodes.push(taskA);
			});
			nodes.push(r);
			c.dispose(r); // disposes both task and spawn
			return nodes;
		});

		await expectCollected(refs);
		for (const ref of refs) {
			expect(ref.deref()).toBeUndefined();
		}
	});

	test("multiple awaiters on one task: all freed after dispose", async () => {
		let resolve!: (value?: unknown) => void;
		const taskA = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));

		const refs = capture(() => {
			const nodes: Root[] = [];
			const r = c.root((r) => {
				for (let i = 0; i < 5; i++) {
					r.spawn((cx) => {
						cx.suspend(taskA, () => {});
					});
				}
			});
			nodes.push(r);
			c.dispose(r);
			return nodes;
		});

		await expectCollected(refs);
		for (const ref of refs) {
			expect(ref.deref()).toBeUndefined();
		}

		resolve(99);
		await settle();
	});

	test("task settles, awaiter subscribes, then dep changes — full cycle", async () => {
		const s1 = c.signal(1);
		const taskA = c.task((cx) => cx.suspend(Promise.resolve(cx.get(s1) * 10), (v) => v));
		await settle();

		let observed = null;
		let runs = 0;
		const r = c.root((r) => {
			r.spawn((cx) => {
				runs++;
				cx.suspend(taskA, (v) => {
					observed = v;
				});
			});
		});
		await settle();
		expect(observed).toBe(10);
		expect(runs).toBe(1);

		// Update task dep — spawn should re-run
		c.set(s1, 2);
		await settle();
		expect(observed).toBe(20);
		expect(runs).toBe(2);

		c.dispose(r);
	});

	test("chained tasks: A awaits B awaits C — all freed on dispose", async () => {
		const refs = capture(() => {
			const nodes: (Root | Task<number, undefined>)[] = [];
			const r = c.root((r) => {
				const taskC = r.task((cx) => cx.suspend(Promise.resolve(1), (v) => v));
				const taskB = r.task((cx) => {
					return cx.suspend(taskC, (v) => cx.suspend(Promise.resolve(v + 1), (w) => w));
				});
				const taskA = r.task((cx) => {
					return cx.suspend(taskB, (v) => cx.suspend(Promise.resolve(v + 1), (w) => w));
				});
				nodes.push(taskA, taskB, taskC);
			});
			nodes.push(r);
			c.dispose(r);
			return nodes;
		});

		await expectCollected(refs);
		for (const ref of refs) {
			expect(ref.deref()).toBeUndefined();
		}
	});

	test("awaiter re-runs before task settles: channel cleaned up", async () => {
		let resolve!: (value?: unknown) => void;
		const taskA = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));

		const s1 = c.signal(1);
		let runs = 0;

		const r = c.root((r) => {
			r.spawn((cx) => {
				runs++;
				cx.get(s1);
				const next = () => {
					cx.suspend(tick(), () => {});
				};
				if (runs <= 3) {
					cx.suspend(taskA, next);
				} else {
					next();
				}
			});
		});
		await settle();
		expect(runs).toBe(1);

		// Force multiple re-runs while task is pending
		c.set(s1, 2); await settle();
		c.set(s1, 3); await settle();
		c.set(s1, 4); await settle();
		expect(runs).toBe(4);

		// Resolve the task — stale awaiters should be gone
		resolve(42);
		await settle();
		expect(c.peek(taskA)).toBe(42);

		c.dispose(r);
	});

	test("task value updates propagate to awaiter via dep subscription", async () => {
		const s1 = c.signal(1);
		const taskA = c.task((cx) => cx.suspend(Promise.resolve(cx.get(s1) * 100), (v) => v));
		await settle();
		expect(c.peek(taskA)).toBe(100);

		let observed = null;
		let runs = 0;
		const r = c.root((r) => {
			r.spawn((cx) => {
				runs++;
				cx.suspend(taskA, (v) => {
					observed = v;
				});
			});
		});

		await settle();
		expect(observed).toBe(100);
		expect(runs).toBe(1);

		// Updating s1 causes taskA to re-resolve, which should trigger
		// the spawn to re-run (since it subscribed to taskA via suspend)
		c.set(s1, 2);
		await settle();
		expect(observed).toBe(200);

		c.dispose(r);
	});
});

// ─── 4. Ownership + dispose deep patterns ───────────────────────────────────

describe("ownership: async nodes and disposal", () => {
	test("root dispose cancels all pending tasks and spawns", async () => {
		let taskResolved = false;
		let spawnResolved = false;

		const r = c.root((r) => {
			r.task((cx) => {
				return cx.suspend(new Promise<void>((resolve) => setTimeout(resolve, 100, 1)), (v) => {
					taskResolved = true;
					return v;
				});
			});
			r.spawn((cx) => {
				cx.suspend(new Promise<void>((resolve) => setTimeout(resolve, 100, 2)), () => {
					spawnResolved = true;
				});
			});
		});

		await settle();
		c.dispose(r);

		// Wait longer than the timeout
		await new Promise<void>((resolve) => setTimeout(resolve, 150));

		expect(taskResolved).toBe(false);
		expect(spawnResolved).toBe(false);
	});

	test("effect disposal clears owned async nodes", async () => {
		const s1 = c.signal(1);
		let innerRuns = 0;

		const r = c.root((r) => {
			r.effect((eff) => {
				eff.spawn((cx) => {
					innerRuns++;
					cx.suspend(Promise.resolve(cx.get(s1)), () => {});
				});
			});
		});

		await settle();
		expect(innerRuns).toBe(1);

		// Effect re-run disposes old spawn, creates new one
		c.set(s1, 2);
		await settle();
		expect(innerRuns).toBe(2);

		c.dispose(r);
	});

	test("nested roots with async: inner dispose doesn't affect outer", async () => {
		const s1 = c.signal(1);
		let outerRuns = 0;
		let innerRuns = 0;

		const outer = c.root((r) => {
			r.spawn((cx) => {
				outerRuns++;
				cx.get(s1);
				cx.suspend(tick(), () => {});
			});

			const inner = r.root((r2) => {
				r2.spawn((cx) => {
					innerRuns++;
					cx.get(s1);
					cx.suspend(tick(), () => {});
				});
			});
			r.dispose(inner);
		});

		await settle();
		expect(outerRuns).toBe(1);
		expect(innerRuns).toBe(1);

		c.set(s1, 2);
		await settle();
		expect(outerRuns).toBe(2);
		expect(innerRuns).toBe(1); // inner was disposed

		c.dispose(outer);
	});

	test("task settles after awaiter subscribes: awaiter gets value", async () => {
		let resolve!: (value?: unknown) => void;
		const taskA = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));

		let observed = null;
		const r = c.root((r) => {
			r.spawn((cx) => {
				cx.suspend(taskA, (v) => {
					observed = v;
				});
			});
		});
		await settle();
		expect(observed).toBe(null); // still waiting

		resolve(42);
		await settle();
		expect(observed).toBe(42);
		c.dispose(r);
	});

	test("GC: spawn with long promise chain — all freed after dispose", async () => {
		const refs = capture(() => {
			const nodes = [];
			const r = c.root((r) => {
				r.spawn((cx) => {
					cx.suspend(Promise.resolve(1), () => {
						cx.suspend(Promise.resolve(2), () => {
							cx.suspend(Promise.resolve(3), () => {
								cx.suspend(Promise.resolve(4), () => {
									cx.suspend(Promise.resolve(5), () => {});
								});
							});
						});
					});
				});
			});
			nodes.push(r);
			c.dispose(r);
			return nodes;
		});

		await expectCollected(refs);
		for (const ref of refs) {
			expect(ref.deref()).toBeUndefined();
		}
	});

	test("GC: task with dep + awaiter + revoke hook — all freed", async () => {
		const refs = capture(() => {
			const nodes: (Signal<number> | Task<number, undefined> | Root)[] = [];
			const r = c.root((r) => {
				const s1 = r.signal(1);
				const taskA = r.task((cx) => {
					cx.revoke(() => {});
					return cx.suspend(Promise.resolve(cx.get(s1)), (v) => v);
				});
				r.spawn((cx) => {
					cx.suspend(taskA, () => {});
				});
				nodes.push(s1, taskA);
			});
			nodes.push(r);
			c.dispose(r);
			return nodes;
		});

		await expectCollected(refs);
		for (const ref of refs) {
			expect(ref.deref()).toBeUndefined();
		}
	});

	test("GC: multiple spawns awaiting same task — all freed after resolve + dispose", async () => {
		const refs = capture(() => {
			const nodes: (Task<unknown> | Root)[] = [];
			let resolve!: (value?: unknown) => void;
			const r = c.root((r) => {
				const taskA = r.task((cx) => cx.suspend(new Promise((r2) => { resolve = r2; }), (v) => v));
				for (let i = 0; i < 5; i++) {
					r.spawn((cx) => {
						cx.suspend(taskA, () => {});
					});
				}
				nodes.push(taskA);
			});
			nodes.push(r);
			resolve(42);
			// settle synchronously won't work, but dispose should clean up
			c.dispose(r);
			return nodes;
		});

		await expectCollected(refs);
		for (const ref of refs) {
			expect(ref.deref()).toBeUndefined();
		}
	});
});

// ─── 5. c.suspend([...tasks]) — array of tasks ──────────────────────────────

describe("suspend(tasks[]): concurrent task await", () => {
	test("all tasks already settled: returns array", async () => {
		const taskA = c.task((cx) => cx.suspend(Promise.resolve(10), (v) => v));
		const taskB = c.task((cx) => cx.suspend(Promise.resolve(20), (v) => v));
		const taskC = c.task((cx) => cx.suspend(Promise.resolve(30), (v) => v));
		await settle();

		let result = null;
		const r = c.root((r) => {
			r.spawn((cx) => {
				cx.suspend([taskA, taskB, taskC], (v) => {
					result = v;
				});
			});
		});
		await settle();
		expect(result).toEqual([10, 20, 30]);
		c.dispose(r);
	});

	test("all tasks loading: resolves when all settle", async () => {
		let resolveA!: (value: number) => void, resolveB!: (value: number) => void, resolveC!: (value: number) => void;
		const taskA = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveA = r; }), (v) => v));
		const taskB = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveB = r; }), (v) => v));
		const taskC = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveC = r; }), (v) => v));

		let result = null;
		const r = c.root((r) => {
			r.spawn((cx) => {
				cx.suspend([taskA, taskB, taskC], (v) => {
					result = v;
				});
			});
		});
		await settle();
		expect(result).toBe(null);

		resolveA(10); await settle();
		expect(result).toBe(null);

		resolveB(20); await settle();
		expect(result).toBe(null);

		resolveC(30); await settle();
		expect(result).toEqual([10, 20, 30]);
		c.dispose(r);
	});

	test("mixed settled and loading", async () => {
		const taskA = c.task((cx) => cx.suspend(Promise.resolve(10), (v) => v));
		await settle();

		let resolveB!: (value: unknown) => void;
		const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolveB = r; }), (v) => v));
		const taskC = c.task((cx) => cx.suspend(Promise.resolve(30), (v) => v));
		await settle();

		let result = null;
		const r = c.root((r) => {
			r.spawn((cx) => {
				cx.suspend([taskA, taskB, taskC], (v) => {
					result = v;
				});
			});
		});
		await settle();
		expect(result).toBe(null);

		resolveB(20); await settle();
		expect(result).toEqual([10, 20, 30]);
		c.dispose(r);
	});

	test("one task errors: rejects immediately", async () => {
		const taskA = c.task((cx) => cx.suspend(Promise.resolve(10), (v) => v));
		const taskB = c.task((cx) => cx.suspend(Promise.reject(new Error("boom")), (v) => v));
		const taskC = c.task((cx) => cx.suspend(Promise.resolve(30), (v) => v));
		await settle();

		let caught = null;
		const r = c.root((r) => {
			r.spawn((cx) => {
				cx.recover((err) => { caught = err; return true; });
				cx.suspend([taskA, taskB, taskC], () => {});
			});
		});
		await settle();
		expect(caught).not.toBeNull();
		c.dispose(r);
	});

	test("tasks settle in reverse order", async () => {
		let resolveA!: (value: number) => void, resolveB!: (value: number) => void, resolveC!: (value: number) => void;
		const taskA = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveA = r; }), (v) => v));
		const taskB = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveB = r; }), (v) => v));
		const taskC = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveC = r; }), (v) => v));

		let result = null;
		const r = c.root((r) => {
			r.spawn((cx) => {
				cx.suspend([taskA, taskB, taskC], (v) => {
					result = v;
				});
			});
		});
		await settle();

		resolveC(30); await settle();
		expect(result).toBe(null);
		resolveB(20); await settle();
		expect(result).toBe(null);
		resolveA(10); await settle();
		expect(result).toEqual([10, 20, 30]);
		c.dispose(r);
	});

	test("subscribes to all tasks after array completes", async () => {
		const s1 = c.signal(1);
		const taskA = c.task((cx) => cx.suspend(Promise.resolve(cx.get(s1) * 10), (v) => v));
		const taskB = c.task((cx) => cx.suspend(Promise.resolve(cx.get(s1) * 100), (v) => v));
		await settle();

		let result = null;
		let runs = 0;
		const r = c.root((r) => {
			r.spawn((cx) => {
				runs++;
				cx.suspend([taskA, taskB], (v) => {
					result = v;
				});
			});
		});
		await settle();
		expect(result).toEqual([10, 100]);
		expect(runs).toBe(1);

		// Changing s1 invalidates both tasks. Each settles independently,
		// which may cause 1-2 extra spawn re-runs depending on timing.
		c.set(s1, 2);
		await settle();
		expect(result).toEqual([20, 200]);
		expect(runs >= 2).toBe(true);
		c.dispose(r);
	});

	test("does not subscribe during walk (FLAG_BLOCKED)", async () => {
		let resolveA!: (value: unknown) => void, resolveB!: (value: unknown) => void;
		const s1 = c.signal(1);
		const taskA = c.task((cx) => {
			cx.get(s1);
			return cx.suspend(new Promise((r) => { resolveA = r; }), (v) => v);
		});
		const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolveB = r; }), (v) => v));

		let result = null;
		let runs = 0;
		const r = c.root((r) => {
			r.spawn((cx) => {
				runs++;
				cx.suspend([taskA, taskB], (v) => {
					result = v;
				});
			});
		});
		await settle();
		expect(runs).toBe(1);

		// Settle A — should NOT subscribe yet (blocked)
		resolveA(10); await settle();

		// Change s1 — taskA re-runs on next refresh
		c.set(s1, 2); await settle();
		expect(runs).toBe(1); // no premature re-run

		// Settle B — re-scan finds taskA stale, refreshes it,
		// taskA goes back to loading. Must wait for it.
		resolveB(20); await settle();
		expect(result).toBeNull();

		// Settle A again — now all settled with consistent snapshot
		resolveA(100); await settle();
		expect(result).toEqual([100, 20]);
		c.dispose(r);
	});

	test("dispose while awaiting array: cleanup runs", async () => {
		const taskA = c.task((cx) => cx.suspend(new Promise(() => {}), (v) => v));
		const taskB = c.task((cx) => cx.suspend(new Promise(() => {}), (v) => v));

		let cleanupRan = false;
		const r = c.root((r) => {
			r.spawn((cx) => {
				cx.cleanup(() => { cleanupRan = true; });
				cx.suspend([taskA, taskB], () => {});
			});
		});
		await settle();
		expect(cleanupRan).toBe(false);

		c.dispose(r);
		expect(cleanupRan).toBe(true);
	});

	test("empty array: returns empty array immediately", async () => {
		let result = null;
		const r = c.root((r) => {
			r.spawn((cx) => {
				cx.suspend([], (v) => {
					result = v;
				});
			});
		});
		await settle();
		expect(result).toEqual([]);
		c.dispose(r);
	});

});

describe("suspend(setupFn): callback constructor", () => {
	test("settles node when resolve is called", async () => {
		let result = null;
		const r = c.root((r) => {
			r.spawn((c) => {
				c.suspend((resolve) => {
					setTimeout(() => resolve(42), 1);
				});
			});
		});
		await new Promise((r) => setTimeout(r, 10));
		c.dispose(r);
	});

	test("sync spawn with callback suspend", async () => {
		let observed = null;
		const s = c.signal(0);
		const r = c.root((r) => {
			const t = r.task(s, (val, c) => {
				return c.suspend((resolve) => {
					setTimeout(() => resolve(val * 10), 1);
				});
			});
			r.spawn((c) => {
				c.suspend(t, (v) => {
					observed = v;
				});
			});
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(observed).toBe(0);
		c.dispose(r);
	});

	test("reject path calls error handler", async () => {
		let caught = null;
		const r = c.root((r) => {
			r.spawn((c) => {
				c.recover((err) => {
					caught = err;
					return true;
				});
				c.suspend((resolve, reject) => {
					setTimeout(() => reject(new Error("boom")), 1);
				});
			});
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(caught).not.toBeNull();
		expect(caught!.type).toBe(2);
		expect(caught!.error.message).toBe("boom");
		c.dispose(r);
	});

	test("stale activation: resolve is ignored after re-run", async () => {
		let staleResolve = null;
		let runs = 0;
		const trigger = c.signal(0);
		const r = c.root((r) => {
			r.spawn((c) => {
				runs++;
				c.get(trigger);
				c.suspend((resolve) => {
					staleResolve = resolve;
				});
			});
		});
		expect(runs).toBe(1);

		/** Re-run the spawn — old activation is stale. */
		c.set(trigger, 1);
		expect(runs).toBe(2);

		/** Call the old resolve — should be silently ignored. */
		staleResolve!(99);
		await settle();
		c.dispose(r);
	});

	test("throws on double suspend with callback", () => {
		expect(() => {
			c.root((r) => {
				r.spawn((c) => {
					c.suspend((resolve) => {});
					c.suspend((resolve) => {});
				});
			});
		}).toThrow();
	});

	test("websocket-style pattern: sync spawn with event callbacks", async () => {
		let opened = false;
		let closed = false;
		/** Simulate a WebSocket with events. */
		class FakeWS {
			_listeners: Record<string, () => void>;
    constructor() { this._listeners = {}; }
			addEventListener(name: string, fn: () => void) {
				this._listeners[name] = fn;
			}
			close() { closed = true; }
			_fire(name: string) { this._listeners[name]?.(); }
		}

		const url = c.signal("ws://localhost");
		let ws!: FakeWS;
		const r = c.root((r) => {
			r.spawn((c) => {
				ws = new FakeWS();
				c.cleanup(() => ws.close());
				c.get(url);
				c.suspend<void>((resolve) => {
					ws.addEventListener("open", () => {
						opened = true;
						resolve();
					});
				});
			});
		});
		expect(opened).toBe(false);
		ws._fire("open");
		await settle();
		expect(opened).toBe(true);

		/** Change url — spawn re-runs, old ws is closed. */
		opened = false;
		closed = false;
		c.set(url, "ws://other");
		expect(closed).toBe(true);
		expect(opened).toBe(false);

		/** New ws opens. */
		ws._fire("open");
		await settle();
		expect(opened).toBe(true);
		c.dispose(r);
	});
});

describe("suspend(setupFn): resolve and reject", () => {
	test("code after a setup that resolves at once runs first, and its reads are tracked", () => {
		const s = c.signal(1);
		const log: unknown[] = [];
		let self: Task<number> | null = null;
		const t = c.task((c) => {
			c.suspend((resolve) => {
				resolve("r");
				log.push("setup-after-resolve");
			});
			log.push(["after", self === null ? "creating" : c.peek(self)]);
			c.get(s);
		}, 0);
		self = t;
		expect(log).toEqual(["setup-after-resolve", ["after", "creating"]]);
		expect(c.peek(t)).toBe("r");
		let runs = 0;
		c.effect((c) => {
			c.get(t);
			runs++;
		});
		log.length = 0;
		c.set(s, 2);
		/** The task re-ran on s, and the code after suspend saw the old value. */
		expect(log).toEqual(["setup-after-resolve", ["after", "r"]]);
		expect(runs).toBe(1);
	});

	test("a sync fn that suspends and returns a value fails the run: the setup's resolve would settle it", () => {
		const t = c.task((cx) => {
			cx.suspend((res) => res(1));
			return 2;
		});
		expect(t.is(Status.Error)).toBe(true);
		expect((c.peek(t) as Defect<Error>).error.message).toBe("Cannot both suspend() and return a value");
	});

	test("the first call wins: a resolve after a reject does nothing, and a second resolve settles nothing more", async () => {
		let res!: (value: unknown) => void, rej!: (error: unknown) => void;
		const t = c.task((c) => {
			c.suspend((resolve, reject) => {
				res = resolve;
				rej = reject;
			});
		}, 0);
		rej(new Error("x"));
		res(5);
		await settle();
		expect(t.is(Status.Error)).toBe(true);

		const log: string[] = [];
		let resolve!: (value?: unknown) => void;
		const r = c.root((r) => {
			r.spawn((cx) => {
				cx.defer(() => log.push("end"));
				cx.suspend((res) => {
					resolve = res;
				});
				log.push("after");
			});
		});
		expect(log).toEqual(["after"]);
		resolve();
		resolve();
		expect(log).toEqual(["after", "end"]);
		c.dispose(r);
	});

	test("a reject fails the run with a PANIC holding what it was given, called later or before the fn returns", () => {
		let rej!: (error?: unknown) => void;
		const t = c.task((c) =>
			c.suspend((_, reject) => {
				rej = reject;
			})
		);
		expect(t.is(Status.Loading)).toBe(true);
		rej("bad");
		expect(t.is(Status.Error)).toBe(true);
		expect(c.peek(t).type).toBe(Defect.Panic);
		expect(c.peek(t).error).toBe("bad");

		const s = c.signal(0);
		const caught: unknown[][] = [];
		c.spawn((c) => {
			const v = c.get(s);
			c.recover((e) => {
				caught.push([e.type, e.error]);
				return true;
			});
			c.suspend((resolve, reject) => {
				if (v === 1) {
					reject("boom");
				}
			});
		});
		c.set(s, 1);
		expect(caught).toEqual([[Defect.Panic, "boom"]]);
	});

	test("a setup function that throws fails the task with its error instead of leaving it loading", () => {
		const t = c.task((cx) => {
			cx.suspend(() => {
				throw new Error("setup");
			});
		});
		expect(t.is(Status.Loading)).toBe(false);
		expect(t.is(Status.Error)).toBe(true);
		expect((c.peek(t) as Defect<Error>).error.message).toBe("setup");
	});

	test("a setup suspend made inside another setup throws, and fails the run", () => {
		const t = c.task((cx) => {
			cx.suspend((res) => {
				cx.suspend((res2) => res2(1));
				res(2);
			});
		});
		expect(t.is(Status.Error)).toBe(true);
		expect(t.is(Status.Loading)).toBe(false);
	});

	test("task: reject() called synchronously in the setup fn keeps the Defect as its value", () => {
		let t!: Task<void>;
		const r = c.root((r) => {
			t = r.task((c) => {
				c.suspend((res, rej) => rej("bad"));
			});
		});
		expect(t.is(Status.Error)).toBe(true);
		expect(c.peek(t)).toEqual(new Defect("bad", Defect.Panic));
		c.dispose(r);
	});

	test("a setup-form task that resolves to its seed value still resumes its waiters", async () => {
		let resolveCb!: (value: unknown) => void;
		let t!: Task<number>;
		const got: unknown[] = [];
		const r = c.root((r) => {
			t = r.task((c) => {
				c.suspend((res) => {
					resolveCb = res;
				});
			}, 0);
			r.spawn((c) => {
				c.suspend(t, (v) => {
					got.push(v);
				});
			});
		});
		expect(t.is(Status.Loading)).toBe(true);
		resolveCb(0);
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		expect(got).toEqual([0]);
		c.dispose(r);
	});

	/** Deferred fns of a run that resolves at once run after its body, on
	 *  the first run and on a re-run. */
	test("a callback that resolves synchronously in a re-run finishes that run", () => {
		const s = c.signal(0);
		const order: string[] = [];
		const r = c.root((r) => {
			r.spawn((cx) => {
				let v = cx.get(s);
				cx.defer(() => order.push("defer " + v));
				cx.suspend<void>((res) => res());
				order.push("body " + v);
			});
		});
		c.set(s, 1);
		expect(order).toEqual(["body 0", "defer 0", "body 1", "defer 1"]);
		c.dispose(r);
	});

	/** A throw wins over a resolve held in the same run, and the held
	 *  resolve is dropped, so it can't settle a later run. */
	test("a throw after a synchronous resolve drops the held resolve", () => {
		const s = c.signal(0);
		const t = c.task((cx) => {
			if (cx.get(s) === 0) {
				cx.suspend((res) => res(1));
				throw new Error("x");
			}
			cx.suspend(() => {});
		});
		expect(t.is(Status.Error)).toBe(true);
		c.set(s, 1);
		c.peek(t);
		expect(t.is(Status.Loading)).toBe(true);
	});

	/** The inner spawn holds its own resolve, then resolves the outer one
	 *  above it. Each run takes its own delivery when its fn returns. */
	test("nested runs each settle with their own held delivery", () => {
		const order: string[] = [];
		const sp = c.spawn((cx) => {
			cx.defer(() => order.push("outer defer"));
			cx.suspend<void>((res) => {
				cx.spawn((cy) => {
					cy.defer(() => order.push("inner defer"));
					cy.suspend<void>((res2) => res2());
					res();
					order.push("inner body");
				});
			});
			order.push("outer body");
		});
		expect(order).toEqual(["inner body", "inner defer", "outer body", "outer defer"]);
		c.dispose(sp);
	});
});

describe("suspend(setupFn): a resolve called while the engine is busy", () => {
	test("a resolve from inside another effect's run is queued until that run ends", () => {
		let res!: (value?: unknown) => void;
		const t = c.task((c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		}, 0);
		const trigger = c.signal(0);
		const log: ((string | number | boolean | Defect<unknown>)[] | (string | number | boolean)[])[] = [];
		c.effect((c) => {
			if (c.get(trigger) === 1) {
				res(7);
				log.push(["during", t.is(Status.Loading), c.peek(t)]);
			}
		});
		c.effect((c) => {
			log.push(["reader", c.loading(t), c.get(t)]);
		});
		log.length = 0;
		c.set(trigger, 1);
		expect(log).toEqual([["during", true, 0], ["reader", false, 7]]);
	});

	test("resolves inside batch() settle once it ends, and a common reader runs once with every value", () => {
		let ra!: (value: number) => void, rb!: (value: number) => void;
		const a = c.task((c) => {
			c.suspend((r) => {
				ra = r;
			});
		}, 0);
		const b = c.task((c) => {
			c.suspend((r) => {
				rb = r;
			});
		}, 0);
		const s = c.signal(0);
		const seen: ((number | boolean)[])[] = [];
		c.effect((c) => {
			seen.push([c.get(s), c.loading([a, b]), c.get(a), c.get(b)]);
		});
		c.batch(() => {
			ra(1);
			rb(2);
			c.set(s, 1);
		});
		expect(seen).toEqual([[0, true, 0, 0], [1, false, 1, 2]]);
	});

	test("a reader that resolves the task it reads runs again once, with the settled value", () => {
		let res!: (value?: unknown) => void;
		const t = c.task((c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		}, 0);
		const log: ((number | boolean)[] | (string | boolean)[])[] = [];
		let done = false;
		c.effect((c) => {
			const loading = c.loading(t);
			const v = c.get(t);
			log.push([loading, v]);
			if (!done) {
				done = true;
				res(3);
				log.push(["after", t.is(Status.Loading)]);
			}
		});
		expect(log).toEqual([[true, 0], ["after", true], [false, 3]]);
	});

	test("a resolve from a cleanup during a disposal settles the task", () => {
		let res!: (value?: unknown) => void;
		const t = c.task((c) => {
			c.suspend((resolve) => {
				res = resolve;
			});
		}, 0);
		const r = c.root((c) => {
			c.effect((c) => {
				c.cleanup(() => res(9));
			});
		});
		const seen: ((number | boolean)[])[] = [];
		c.effect((c) => {
			seen.push([c.loading(t), c.get(t)]);
		});
		c.dispose(r);
		expect(t.is(Status.Loading)).toBe(false);
		expect(c.peek(t)).toBe(9);
		expect(seen).toEqual([[true, 0], [false, 9]]);
	});

	test("a settle queued in a batch for a task disposed in the same batch never reaches its readers", async () => {
		let resolve!: (value: number) => void;
		let t!: Task<void>;
		const seen: unknown[] = [];
		const r = c.root((r) => {
			t = r.task((cx) => {
				cx.suspend((res) => {
					resolve = res;
				});
			});
			r.effect((cx) => {
				seen.push(cx.get(t));
			});
		});
		c.batch(() => {
			resolve(5);
			c.dispose(t);
		});
		await settle();
		expect(seen).not.toContain(5);
		expect(t.is(Status.Disposed)).toBe(true);
		c.dispose(r);
	});

	test("a task resolving synchronously inside batch() does not end the batch early", () => {
		const s = c.signal(0);
		let inside;
		const r = c.root((r) => {
			r.batch(() => {
				r.task((c) => {
					c.suspend((res) => res(1));
				});
				r.set(s, 1);
				inside = r.peek(s);
			});
		});
		expect(inside).toBe(0);
		expect(c.peek(s)).toBe(1);
		c.dispose(r);
	});

	/** The task settles while the flush that re-runs the effect is still going. */
	test("a task resolving synchronously while created inside an effect re-run settles cleanly", () => {
		const s = c.signal(0);
		let t!: Task<void>;
		const r = c.root((r) => {
			r.effect((c) => {
				c.get(s);
			});
			r.effect((c) => {
				if (c.get(s) === 1) {
					t = c.task((tc) => {
						tc.suspend((res) => res(1));
					});
				}
			});
		});
		c.set(s, 1);
		expect(t.is(Status.Error)).toBe(false);
		expect(c.peek(t)).toBe(1);
		c.dispose(r);
	});
});

describe("c.suspend() given an effect or a spawn", () => {
	/** Types reject it; at run time it holds no value to wait on, and is a
	 *  plain value, as any object that is not a sender. */
	test("the step gets the node itself, as a plain value", () => {
		let got: unknown = null;
		let sp: unknown = null;
		const r = c.root((r) => {
			sp = r.spawn(() => { });
			r.spawn((c) => {
				// @ts-expect-error a spawn is no sender to wait on
				c.suspend(sp, (v: unknown) => {
					got = v;
				});
			});
		});
		expect(got).toBe(sp);
		c.dispose(r);
	});
});
